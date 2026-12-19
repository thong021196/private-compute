import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Ctx, Role, ScimConfigDto } from '../contracts';
import type { Db } from '../db';
import { AppError } from '../errors';
import { newId } from '../ids';
import { randomToken, sha256 } from '../lib/crypto';
import { env } from '../lib/env';
import { parse } from '../lib/errors';
import { limit } from '../lib/rate-limit';
import { orgOf, requireAdmin } from '../lib/rbac';
import { one, rows } from '../lib/sql';
import { cleanName, normalizeEmail } from '../lib/text';
import { dbTx, inTx } from '../lib/tx';
import { recordAudit } from './audit';
import { offboardMember, reactivateMember } from './members';
import { orgHasSso } from './sso';

/**
 * SCIM 2.0 directory sync (RFC 7643 / 7644), Users only — "auto-create and lock accounts from the company directory".
 * Bearer token per org (sha256 stored, shown once). Created people become active members (no invite); deactivation
 * (PATCH active=false, PUT active=false or DELETE) offboards with `keep_off` (machines stopped, kept 30+ days,
 * reversible); reactivation reopens the membership. Global identity fields (email) are immutable through SCIM, and a
 * display-name change is applied only when the person belongs to this organisation alone.
 */
export const SCIM_TOKEN_PREFIX = 'pc_scim_';
export const SCIM = {
  user: 'urn:ietf:params:scim:schemas:core:2.0:User',
  list: 'urn:ietf:params:scim:api:messages:2.0:ListResponse',
  patch: 'urn:ietf:params:scim:api:messages:2.0:PatchOp',
  error: 'urn:ietf:params:scim:api:messages:2.0:Error',
  spc: 'urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig',
  schema: 'urn:ietf:params:scim:schemas:core:2.0:Schema',
  resourceType: 'urn:ietf:params:scim:schemas:core:2.0:ResourceType',
} as const;
const ACTOR_LABEL = 'Directory sync (SCIM)';
const MAX_COUNT = 200;

/** RFC 7644 §3.12 error. */
export class ScimError extends Error {
  constructor(
    public status: number,
    public detail: string,
    public scimType?: string,
  ) {
    super(detail);
    this.name = 'ScimError';
  }
  toJSON() {
    return {
      schemas: [SCIM.error],
      status: String(this.status),
      ...(this.scimType ? { scimType: this.scimType } : {}),
      detail: this.detail,
    };
  }
}

export interface ScimUser {
  schemas: string[];
  id: string;
  externalId?: string;
  userName: string;
  name: { formatted: string };
  displayName: string;
  emails: { value: string; type: 'work'; primary: true }[];
  active: boolean;
  meta: { resourceType: 'User'; created: string; lastModified: string; location: string };
}

export interface ScimListResponse {
  schemas: string[];
  totalResults: number;
  startIndex: number;
  itemsPerPage: number;
  Resources: ScimUser[];
}

export const scimBaseUrl = (): string => `${env.appUrl}/api/v1/scim/v2`;

type MemberRow = {
  userId: string;
  email: string;
  name: string;
  role: Role;
  status: 'active' | 'invited' | 'suspended';
  externalId: string | null;
  createdAt: Date;
  offboardedAt: Date | null;
  orgCount: number;
};

const memberCols = sql`m.user_id as "userId", u.email, u.name, m.role, m.status, m.scim_external_id as "externalId",
  m.created_at as "createdAt", m.offboarded_at as "offboardedAt",
  (select count(*)::int from memberships x where x.user_id = m.user_id) as "orgCount"`;

function toScim(r: MemberRow): ScimUser {
  return {
    schemas: [SCIM.user],
    id: r.userId,
    ...(r.externalId ? { externalId: r.externalId } : {}),
    userName: r.email,
    name: { formatted: r.name },
    displayName: r.name,
    emails: [{ value: r.email, type: 'work', primary: true }],
    active: r.status !== 'suspended',
    meta: {
      resourceType: 'User',
      created: r.createdAt.toISOString(),
      lastModified: (r.offboardedAt ?? r.createdAt).toISOString(),
      location: `${scimBaseUrl()}/Users/${r.userId}`,
    },
  };
}

async function loadMember(db: Db, orgId: string, userId: string, lock = false): Promise<MemberRow> {
  if (typeof userId !== 'string' || userId.length > 64) throw new ScimError(404, 'User not found');
  const r = await one<MemberRow>(
    db,
    lock
      ? sql`select ${memberCols} from memberships m join users u on u.id = m.user_id where m.org_id = ${orgId} and m.user_id = ${userId} for update of m`
      : sql`select ${memberCols} from memberships m join users u on u.id = m.user_id where m.org_id = ${orgId} and m.user_id = ${userId}`,
  );
  if (!r) throw new ScimError(404, 'User not found');
  return r;
}

const systemCtx = (db: Db, ip?: string | null): Ctx => ({
  db,
  actor: { type: 'system', label: ACTOR_LABEL },
  ip: ip ?? null,
});

/** SCIM booleans arrive as true / "True" / "false" (Entra ID sends strings). */
function scimBool(v: unknown): boolean | undefined {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string' && /^(true|false)$/i.test(v)) return v.toLowerCase() === 'true';
  return undefined;
}

const str = (v: unknown, max = 200): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined;

function nameFrom(body: Record<string, unknown>): string | undefined {
  const n = (body.name ?? {}) as Record<string, unknown>;
  const joined = [str(n.givenName), str(n.familyName)].filter(Boolean).join(' ');
  const v = str(body.displayName) ?? str(n.formatted) ?? (joined || undefined);
  return v ? cleanName(v).slice(0, 100) : undefined;
}

function emailFrom(body: Record<string, unknown>): string | undefined {
  const userName = str(body.userName, 254);
  if (userName && z.email().safeParse(userName).success) return normalizeEmail(userName);
  const emails = Array.isArray(body.emails) ? (body.emails as Record<string, unknown>[]) : [];
  const primary = emails.find((e) => e?.primary === true) ?? emails[0];
  const v = str(primary?.value, 254);
  return v && z.email().safeParse(v).success ? normalizeEmail(v) : undefined;
}

function asObject(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new ScimError(400, 'Body must be a JSON object', 'invalidSyntax');
  return body as Record<string, unknown>;
}

/** Applies an active flag: false → offboard (keep_off), true → reopen. No-op when unchanged. */
async function applyActive(c: Ctx, orgId: string, m: MemberRow, active: boolean): Promise<void> {
  const isActive = m.status !== 'suspended';
  if (active === isActive) return;
  if (!active) {
    if (m.role === 'owner') throw new ScimError(403, 'The organisation owner cannot be deactivated from the directory');
    await offboardMember(c, orgId, m.userId, { machine: 'keep_off', agentsTo: null }, null);
  } else {
    await reactivateMember(c, orgId, m.userId, { force: true });
  }
}

async function applyProfile(
  c: Ctx,
  orgId: string,
  m: MemberRow,
  p: { name?: string; externalId?: string | null },
): Promise<void> {
  const meta: Record<string, unknown> = { via: 'scim' };
  if (p.externalId !== undefined && p.externalId !== m.externalId) {
    await c.db.execute(
      sql`update memberships set scim_external_id = ${p.externalId} where org_id = ${orgId} and user_id = ${m.userId}`,
    );
    meta.externalId = true;
  }
  // Names are global: change them only for people who belong to this organisation alone.
  if (p.name && p.name !== m.name && m.orgCount <= 1) {
    await c.db.execute(sql`update users set name = ${p.name} where id = ${m.userId}`);
    meta.name = true;
  }
  if (Object.keys(meta).length > 1) {
    await recordAudit(c, {
      orgId,
      action: 'member.update',
      targetType: 'user',
      targetId: m.userId,
      targetLabel: p.name ?? m.name,
      meta,
    });
  }
}

const FILTER_RE =
  /^\s*(userName|externalId|id|emails(?:\.value)?|emails\[type eq "work"\]\.value)\s+eq\s+"((?:[^"\\]|\\.){0,254})"\s*$/i;

async function withScimErrors<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof ScimError) throw e;
    if (e instanceof AppError) {
      if (e.code === 'NOT_FOUND') throw new ScimError(404, e.message);
      if (e.code === 'FORBIDDEN') throw new ScimError(403, e.message);
      if (e.code === 'CONFLICT') throw new ScimError(409, e.message, 'uniqueness');
      if (e.code === 'VALIDATION') throw new ScimError(400, e.message, 'invalidValue');
      if (e.code === 'RATE_LIMITED') throw new ScimError(429, 'Too many requests');
    }
    throw e;
  }
}

export const scim = {
  // ------------------------------------------------------------------ admin (session Ctx)
  async getConfig(ctx: Ctx): Promise<ScimConfigDto> {
    requireAdmin(ctx);
    const orgId = orgOf(ctx);
    const r = await one<{ tokenHint: string; createdAt: Date; lastUsedAt: Date | null }>(
      ctx.db,
      sql`select token_hint as "tokenHint", created_at as "createdAt", last_used_at as "lastUsedAt" from scim_tokens where org_id = ${orgId}`,
    );
    return {
      enabled: !!r,
      baseUrl: scimBaseUrl(),
      tokenHint: r ? `…${r.tokenHint}` : null,
      createdAt: r?.createdAt.toISOString() ?? null,
      lastUsedAt: r?.lastUsedAt?.toISOString() ?? null,
      ssoReady: await orgHasSso(ctx.db, orgId),
    };
  },

  /** Turns directory sync on (or rotates the token when already on). The token is returned once. */
  async enable(ctx: Ctx): Promise<{ token: string; config: ScimConfigDto }> {
    const actor = requireAdmin(ctx);
    const orgId = orgOf(ctx);
    if (!(await orgHasSso(ctx.db, orgId))) {
      throw new AppError('CONFLICT', 'Connect single sign-on before turning on directory sync', {
        reason: 'sso_required',
      });
    }
    const token = `${SCIM_TOKEN_PREFIX}${randomToken(32)}`;
    await inTx(ctx, async (c) => {
      const had = await one<{ ok: number }>(
        c.db,
        sql`select 1 as ok from scim_tokens where org_id = ${orgId} for update`,
      );
      await c.db.execute(
        sql`insert into scim_tokens (org_id, token_hash, token_hint, created_by) values (${orgId}, ${sha256(token)}, ${token.slice(-4)}, ${actor.userId})
            on conflict (org_id) do update set token_hash = excluded.token_hash, token_hint = excluded.token_hint,
              created_by = excluded.created_by, created_at = now(), last_used_at = null`,
      );
      await recordAudit(c, { action: had ? 'scim.rotate' : 'scim.enable', targetType: 'org', targetId: orgId });
    });
    return { token, config: await scim.getConfig(ctx) };
  },

  async rotate(ctx: Ctx): Promise<{ token: string; config: ScimConfigDto }> {
    requireAdmin(ctx);
    const r = await one(ctx.db, sql`select 1 as ok from scim_tokens where org_id = ${orgOf(ctx)}`);
    if (!r) throw new AppError('NOT_FOUND', 'Directory sync is off');
    return scim.enable(ctx);
  },

  async disable(ctx: Ctx): Promise<void> {
    requireAdmin(ctx);
    const orgId = orgOf(ctx);
    await inTx(ctx, async (c) => {
      const gone = await one(c.db, sql`delete from scim_tokens where org_id = ${orgId} returning org_id`);
      if (gone) await recordAudit(c, { action: 'scim.disable', targetType: 'org', targetId: orgId });
    });
  },

  // ------------------------------------------------------------------ SCIM protocol (bearer token)
  /** Resolves a bearer token to its org (null when unknown or SSO is no longer enabled). Rate limited per org. */
  async authenticate(db: Db, token: string): Promise<{ orgId: string } | null> {
    if (typeof token !== 'string' || !token.startsWith(SCIM_TOKEN_PREFIX) || token.length > 200) return null;
    const r = await one<{ orgId: string; stale: boolean }>(
      db,
      sql`select t.org_id as "orgId", (t.last_used_at is null or t.last_used_at < now() - interval '60 seconds') as stale
          from scim_tokens t join orgs o on o.id = t.org_id and o.deleted_at is null
          where t.token_hash = ${sha256(token)}`,
    );
    if (!r) return null;
    await withScimErrors(() => limit(db, `scim:${r.orgId}`, 1200, 60));
    if (r.stale) await db.execute(sql`update scim_tokens set last_used_at = now() where org_id = ${r.orgId}`);
    return { orgId: r.orgId };
  },

  async listUsers(
    db: Db,
    orgId: string,
    q: { filter?: string; startIndex?: string | number; count?: string | number },
  ): Promise<ScimListResponse> {
    const startIndex = Math.max(1, Math.floor(Number(q.startIndex ?? 1)) || 1);
    const countRaw = q.count === undefined ? 100 : Math.floor(Number(q.count));
    const count = Number.isFinite(countRaw) ? Math.max(0, Math.min(MAX_COUNT, countRaw)) : 100;
    let cond = sql`true`;
    if (q.filter) {
      const m = FILTER_RE.exec(q.filter);
      if (!m?.[1])
        throw new ScimError(
          400,
          'Supported filters: userName eq "…", externalId eq "…", emails eq "…"',
          'invalidFilter',
        );
      const attr = m[1].toLowerCase();
      const value = (m[2] ?? '').replace(/\\(.)/g, '$1');
      if (attr === 'username' || attr.startsWith('emails')) cond = sql`u.email = ${normalizeEmail(value)}`;
      else if (attr === 'externalid') cond = sql`m.scim_external_id = ${value}`;
      else cond = sql`m.user_id = ${value}`;
    }
    const [total, list] = await Promise.all([
      one<{ n: number }>(
        db,
        sql`select count(*)::int as n from memberships m join users u on u.id = m.user_id where m.org_id = ${orgId} and ${cond}`,
      ),
      count === 0
        ? Promise.resolve([] as MemberRow[])
        : rows<MemberRow>(
            db,
            sql`select ${memberCols} from memberships m join users u on u.id = m.user_id
                where m.org_id = ${orgId} and ${cond}
                order by m.created_at, m.user_id limit ${count} offset ${startIndex - 1}`,
          ),
    ]);
    return {
      schemas: [SCIM.list],
      totalResults: total?.n ?? 0,
      startIndex,
      itemsPerPage: list.length,
      Resources: list.map(toScim),
    };
  },

  async getUser(db: Db, orgId: string, userId: string): Promise<ScimUser> {
    return toScim(await loadMember(db, orgId, userId));
  },

  async createUser(db: Db, orgId: string, input: unknown, meta: { ip?: string | null } = {}): Promise<ScimUser> {
    const body = asObject(input);
    const email = emailFrom(body);
    if (!email) throw new ScimError(400, 'userName must be an email address', 'invalidValue');
    const name = nameFrom(body) ?? email.split('@')[0] ?? email;
    const externalId = str(body.externalId, 200) ?? null;
    const active = scimBool(body.active) ?? true;
    return withScimErrors(() =>
      dbTx(db, async (tx) => {
        const c = systemCtx(tx, meta.ip);
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`scim_user:${orgId}:${email}`}))`);
        const org = await one<{ locale: string }>(
          tx,
          sql`select locale from orgs where id = ${orgId} and deleted_at is null`,
        );
        if (!org) throw new ScimError(404, 'Organisation not found');
        let user = await one<{ id: string }>(tx, sql`select id from users where email = ${email}`);
        if (user) {
          const existing = await one(
            tx,
            sql`select 1 as ok from memberships where org_id = ${orgId} and user_id = ${user.id}`,
          );
          if (existing) throw new ScimError(409, 'A user with this userName already exists', 'uniqueness');
        } else {
          const id = newId('usr');
          await tx.execute(
            sql`insert into users (id, email, name, locale) values (${id}, ${email}, ${name}, ${org.locale === 'en' ? 'en' : 'vi'})`,
          );
          user = { id };
          await recordAudit(c, {
            orgId,
            action: 'auth.signup',
            targetType: 'user',
            targetId: id,
            targetLabel: email,
            meta: { method: 'scim' },
          });
        }
        await tx.execute(
          sql`insert into memberships (org_id, user_id, role, status, provisioned_by, scim_external_id, offboarded_at, offboard)
              values (${orgId}, ${user.id}, 'member', ${active ? 'active' : 'suspended'}::member_status, 'scim', ${externalId},
                      ${active ? null : new Date()}, ${JSON.stringify(active ? {} : { machine: 'keep_off', previousStatus: 'active' })}::jsonb)`,
        );
        await recordAudit(c, {
          orgId,
          action: 'member.join',
          targetType: 'user',
          targetId: user.id,
          targetLabel: name,
          meta: { via: 'scim', role: 'member', active },
        });
        return toScim(await loadMember(tx, orgId, user.id));
      }),
    );
  },

  async replaceUser(
    db: Db,
    orgId: string,
    userId: string,
    input: unknown,
    meta: { ip?: string | null } = {},
  ): Promise<ScimUser> {
    const body = asObject(input);
    return withScimErrors(() =>
      dbTx(db, async (tx) => {
        const c = systemCtx(tx, meta.ip);
        const m = await loadMember(tx, orgId, userId, true);
        const email = emailFrom(body);
        if (email && email !== m.email) throw new ScimError(400, 'userName cannot be changed', 'mutability');
        await applyProfile(c, orgId, m, {
          name: nameFrom(body),
          externalId: 'externalId' in body ? (str(body.externalId, 200) ?? null) : undefined,
        });
        const active = scimBool(body.active);
        if (active !== undefined) await applyActive(c, orgId, m, active);
        return toScim(await loadMember(tx, orgId, userId));
      }),
    );
  },

  async patchUser(
    db: Db,
    orgId: string,
    userId: string,
    input: unknown,
    meta: { ip?: string | null } = {},
  ): Promise<ScimUser> {
    const body = asObject(input);
    const ops = body.Operations;
    if (!Array.isArray(ops) || ops.length === 0 || ops.length > 50) {
      throw new ScimError(400, 'Operations must be a non-empty array', 'invalidSyntax');
    }
    let active: boolean | undefined;
    let userName: string | undefined;
    const profile: { name?: string; externalId?: string | null } = {};
    const given: { givenName?: string; familyName?: string } = {};
    for (const raw of ops) {
      const op = asObject(raw);
      const kind = String(op.op ?? '').toLowerCase();
      if (!['add', 'replace', 'remove'].includes(kind))
        throw new ScimError(400, `Unsupported op: ${String(op.op).slice(0, 20)}`, 'invalidSyntax');
      const path = typeof op.path === 'string' ? op.path.trim() : '';
      const entries: [string, unknown][] = path
        ? [[path, op.value]]
        : op.value && typeof op.value === 'object' && !Array.isArray(op.value)
          ? Object.entries(op.value as Record<string, unknown>)
          : [];
      if (entries.length === 0) throw new ScimError(400, 'Operation needs a path or an object value', 'noTarget');
      for (const [p, v] of entries) {
        const key = p.toLowerCase().replace(/^urn:ietf:params:scim:schemas:core:2\.0:user:/, '');
        if (key === 'active') {
          const b = kind === 'remove' ? false : scimBool(v);
          if (b === undefined) throw new ScimError(400, 'active must be a boolean', 'invalidValue');
          active = b;
        } else if (key === 'displayname' || key === 'name.formatted') {
          const n = str(v);
          if (n) profile.name = cleanName(n).slice(0, 100);
        } else if (key === 'name.givenname') given.givenName = str(v);
        else if (key === 'name.familyname') given.familyName = str(v);
        else if (key === 'name' && v && typeof v === 'object') {
          const n = nameFrom({ name: v });
          if (n) profile.name = n;
        } else if (key === 'externalid') profile.externalId = kind === 'remove' ? null : (str(v, 200) ?? null);
        else if (key === 'username' && typeof v === 'string' && v.trim()) userName = normalizeEmail(v);
        // Other attributes (emails, phoneNumbers, enterprise extension…) are accepted and ignored.
      }
    }
    if (!profile.name && (given.givenName || given.familyName)) {
      profile.name = cleanName([given.givenName, given.familyName].filter(Boolean).join(' ')).slice(0, 100);
    }
    return withScimErrors(() =>
      dbTx(db, async (tx) => {
        const c = systemCtx(tx, meta.ip);
        const m = await loadMember(tx, orgId, userId, true);
        if (userName && userName !== m.email) throw new ScimError(400, 'userName cannot be changed', 'mutability');
        await applyProfile(c, orgId, m, { name: profile.name, externalId: profile.externalId });
        if (active !== undefined) await applyActive(c, orgId, m, active);
        return toScim(await loadMember(tx, orgId, userId));
      }),
    );
  },

  /** DELETE = suspend (offboard keep_off). Idempotent for already-suspended people. */
  async deleteUser(db: Db, orgId: string, userId: string, meta: { ip?: string | null } = {}): Promise<void> {
    await withScimErrors(() =>
      dbTx(db, async (tx) => {
        const c = systemCtx(tx, meta.ip);
        const m = await loadMember(tx, orgId, userId, true);
        await applyActive(c, orgId, m, false);
      }),
    );
  },

  serviceProviderConfig() {
    return {
      schemas: [SCIM.spc],
      documentationUri: `${env.appUrl}/docs/scim`,
      patch: { supported: true },
      bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
      filter: { supported: true, maxResults: MAX_COUNT },
      changePassword: { supported: false },
      sort: { supported: false },
      etag: { supported: false },
      authenticationSchemes: [
        {
          type: 'oauthbearertoken',
          name: 'Bearer token',
          description: 'Token from Settings → Security → Directory sync',
          primary: true,
        },
      ],
      meta: { resourceType: 'ServiceProviderConfig', location: `${scimBaseUrl()}/ServiceProviderConfig` },
    };
  },

  resourceTypes() {
    const items = [
      {
        schemas: [SCIM.resourceType],
        id: 'User',
        name: 'User',
        endpoint: '/Users',
        schema: SCIM.user,
        meta: { resourceType: 'ResourceType', location: `${scimBaseUrl()}/ResourceTypes/User` },
      },
    ];
    return {
      schemas: [SCIM.list],
      totalResults: items.length,
      startIndex: 1,
      itemsPerPage: items.length,
      Resources: items,
    };
  },

  schemas() {
    const attr = (name: string, type: string, extra: Record<string, unknown> = {}) => ({
      name,
      type,
      multiValued: false,
      required: false,
      caseExact: false,
      mutability: 'readWrite',
      returned: 'default',
      uniqueness: 'none',
      ...extra,
    });
    const user = {
      schemas: [SCIM.schema],
      id: SCIM.user,
      name: 'User',
      description: 'User account',
      attributes: [
        attr('userName', 'string', { required: true, uniqueness: 'server', mutability: 'immutable' }),
        attr('externalId', 'string', { caseExact: true }),
        attr('displayName', 'string'),
        attr('name', 'complex', {
          subAttributes: [attr('formatted', 'string'), attr('givenName', 'string'), attr('familyName', 'string')],
        }),
        attr('emails', 'complex', {
          multiValued: true,
          mutability: 'readOnly',
          subAttributes: [attr('value', 'string'), attr('type', 'string'), attr('primary', 'boolean')],
        }),
        attr('active', 'boolean'),
      ],
      meta: { resourceType: 'Schema', location: `${scimBaseUrl()}/Schemas/${SCIM.user}` },
    };
    return { schemas: [SCIM.list], totalResults: 1, startIndex: 1, itemsPerPage: 1, Resources: [user] };
  },
};

/** Validated `?startIndex=&count=&filter=` (strings from the URL). */
export const scimListQuery = z.object({
  filter: z.string().max(500).optional(),
  startIndex: z.string().max(10).optional(),
  count: z.string().max(10).optional(),
});

export const parseScimListQuery = (q: unknown) => parse(scimListQuery, q);
