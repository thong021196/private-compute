import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Ctx, OrgDto, OrgPolicies, OrgService, OverviewDto, Role, UsageDto } from '../contracts';
import type { Db } from '../db';
import { AppError } from '../errors';
import { newId } from '../ids';
import { invalidateCtx } from '../lib/ctx-cache';
import { isUniqueViolation, parse } from '../lib/errors';
import { applyPolicyPatch, defaultPolicies, diffKeys, readPolicies } from '../lib/policies';
import { orgOf, requireAdmin, requireRole, requireStaff, userOf } from '../lib/rbac';
import { one, rows } from '../lib/sql';
import { cleanName } from '../lib/text';
import { dbTx, inTx } from '../lib/tx';
import { agentSelect, toAgentDto } from './agents';
import { recordAudit, writeAudit } from './audit';
import { hostFromJson, newestHostsJson } from './hosts';
import { deleteOrgSecret, ORG_SECRET, setOrgSecret } from './security';

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const RESERVED_SLUGS = new Set([
  'app',
  'api',
  'ops',
  'me',
  'www',
  'admin',
  'login',
  'signup',
  'invite',
  'session',
  'static',
  'en',
  'vi',
]);

export const slugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(SLUG_RE, 'Use 2–40 lowercase letters, digits or hyphens')
  .refine((s) => s.length >= 2 && !RESERVED_SLUGS.has(s), 'This address is reserved');

export const orgNameSchema = z.string().transform(cleanName).pipe(z.string().min(2).max(80));

/** The 5 starter templates, stored in the org locale (SPEC §4). */
export function starterTemplates(
  locale: 'en' | 'vi',
): { name: string; os: string; apps: string; forAgents: boolean }[] {
  const vi = locale === 'vi';
  return [
    {
      name: vi ? 'Văn phòng chuẩn' : 'Office standard',
      os: 'Windows 11 Pro',
      apps: vi ? 'Office, Zalo, Chrome, máy in văn phòng' : 'Office, Zalo, Chrome, office printer',
      forAgents: false,
    },
    {
      name: vi ? 'Kế toán chuẩn' : 'Accounting standard',
      os: 'Windows 11 Pro',
      apps: vi ? 'MISA, Excel, chữ ký số, máy in hoá đơn' : 'MISA, Excel, digital signature, invoice printer',
      forAgents: false,
    },
    {
      name: vi ? 'Bán hàng' : 'Sales',
      os: 'Windows 11 Pro',
      apps: vi ? 'Phần mềm bán hàng, máy in nhiệt, đầu đọc mã vạch' : 'Point of sale, thermal printer, barcode scanner',
      forAgents: false,
    },
    {
      name: 'AI agent Windows',
      os: 'Windows 11 Pro',
      apps: vi
        ? 'Trình duyệt, Python, cổng MCP, không cài ứng dụng chat'
        : 'Browser, Python, MCP gateway, no chat apps',
      forAgents: true,
    },
    {
      name: 'AI agent Linux',
      os: 'Ubuntu 24.04',
      apps: vi ? 'Không màn hình, chỉ SSH và MCP' : 'Headless, SSH and MCP only',
      forAgents: true,
    },
  ];
}

type OrgRow = {
  id: string;
  name: string;
  slug: string;
  plan: string;
  locale: string;
  timezone: string;
  settings: unknown;
  createdAt: Date;
};

const orgCols = sql`id, name, slug, plan, locale, timezone, settings, created_at as "createdAt"`;

export function toOrgDto(r: OrgRow): OrgDto {
  return {
    id: r.id,
    name: r.name,
    slug: r.slug,
    plan: r.plan,
    locale: r.locale === 'en' ? 'en' : 'vi',
    timezone: r.timezone,
    policies: readPolicies(r.settings, r.id),
    createdAt: r.createdAt.toISOString(),
  };
}

export async function loadOrg(db: Db, orgId: string): Promise<OrgRow> {
  const r = await one<OrgRow>(db, sql`select ${orgCols} from orgs where id = ${orgId} and deleted_at is null`);
  if (!r) throw new AppError('NOT_FOUND', 'Organisation not found');
  return r;
}

export async function loadPolicies(db: Db, orgId: string): Promise<OrgPolicies> {
  const r = await one<{ settings: unknown }>(db, sql`select settings from orgs where id = ${orgId}`);
  return readPolicies(r?.settings ?? {}, orgId);
}

function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export const orgs: OrgService = {
  async createOrg(db, input) {
    const p = parse(
      z.object({
        ownerUserId: z.string().min(1),
        name: orgNameSchema,
        slug: slugSchema,
        locale: z.enum(['en', 'vi']).optional(),
      }),
      input,
    );
    const locale = p.locale ?? 'vi';
    const id = newId('org');
    try {
      return await dbTx(db, async (tx) => {
        const owner = await one<{ name: string }>(tx, sql`select name from users where id = ${p.ownerUserId}`);
        if (!owner) throw new AppError('NOT_FOUND', 'User not found');
        await tx.execute(
          sql`insert into orgs (id, name, slug, locale, settings) values (${id}, ${p.name}, ${p.slug}, ${locale}, ${JSON.stringify(defaultPolicies(id))}::jsonb)`,
        );
        await tx.execute(
          sql`insert into memberships (org_id, user_id, role, status, last_seen_at) values (${id}, ${p.ownerUserId}, 'owner', 'active', now())`,
        );
        await tx.execute(
          sql`insert into templates (id, org_id, name, os, apps, for_agents, created_at) values ${sql.join(
            starterTemplates(locale).map(
              (t, i) =>
                sql`(${newId('tpl')}, ${id}, ${t.name}, ${t.os}, ${t.apps}, ${t.forAgents}, now() + ${i} * interval '1 millisecond')`,
            ),
            sql`, `,
          )}`,
        );
        await writeAudit(tx, [
          {
            orgId: id,
            actorType: 'user',
            actorId: p.ownerUserId,
            actorLabel: owner.name,
            action: 'org.create',
            targetType: 'org',
            targetId: id,
            targetLabel: p.name,
            meta: { slug: p.slug, locale },
          },
        ]);
        return toOrgDto(await loadOrg(tx, id));
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new AppError('CONFLICT', 'This address is already taken', { field: 'slug' });
      throw e;
    }
  },

  async getOrg(ctx) {
    return toOrgDto(await loadOrg(ctx.db, orgOf(ctx)));
  },

  async updateOrg(ctx, patch) {
    requireAdmin(ctx);
    const p = parse(
      z.strictObject({
        name: orgNameSchema.optional(),
        slug: slugSchema.optional(),
        locale: z.enum(['en', 'vi']).optional(),
        timezone: z.string().max(64).refine(isValidTimezone, 'Unknown time zone').optional(),
      }),
      patch ?? {},
    );
    const orgId = orgOf(ctx);
    try {
      return await inTx(ctx, async (c) => {
        const before = await loadOrg(c.db, orgId);
        await c.db.execute(
          sql`update orgs set name = ${p.name ?? before.name}, slug = ${p.slug ?? before.slug}, locale = ${p.locale ?? before.locale},
                timezone = ${p.timezone ?? before.timezone} where id = ${orgId}`,
        );
        const changed = Object.keys(p).filter(
          (k) => (p as Record<string, unknown>)[k] !== (before as Record<string, unknown>)[k],
        );
        await recordAudit(c, {
          action: 'org.update',
          targetType: 'org',
          targetId: orgId,
          targetLabel: p.name ?? before.name,
          meta: { changed },
        });
        return toOrgDto(await loadOrg(c.db, orgId));
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new AppError('CONFLICT', 'This address is already taken', { field: 'slug' });
      throw e;
    }
  },

  async updatePolicies(ctx, patch) {
    requireAdmin(ctx);
    const orgId = orgOf(ctx);
    return inTx(ctx, async (c) => {
      const row = await one<{ settings: unknown; name: string }>(
        c.db,
        sql`select settings, name from orgs where id = ${orgId} for update`,
      );
      if (!row) throw new AppError('NOT_FOUND', 'Organisation not found');
      const current = readPolicies(row.settings, orgId);
      // Write-only S3 secret access key: encrypted into org_secrets, never part of the policy document.
      const rawSecret = (patch as { backup?: { s3?: { secretAccessKey?: unknown } } })?.backup?.s3?.secretAccessKey;
      const next = applyPolicyPatch(current, patch);
      let secretChanged = false;
      if (rawSecret !== undefined) {
        if (rawSecret === null || rawSecret === '') {
          await deleteOrgSecret(c.db, orgId, ORG_SECRET.s3SecretAccessKey);
          if (next.backup.s3) next.backup.s3.secretKeySet = false;
          secretChanged = true;
        } else {
          if (typeof rawSecret !== 'string' || rawSecret.length > 256 || /\s/.test(rawSecret)) {
            throw new AppError('VALIDATION', 'Invalid secret key', { field: 'backup.s3.secretAccessKey' });
          }
          if (!next.backup.s3) {
            throw new AppError('VALIDATION', 'Set the storage address, bucket and access key first', {
              field: 'backup.s3',
            });
          }
          await setOrgSecret(c.db, orgId, ORG_SECRET.s3SecretAccessKey, rawSecret);
          next.backup.s3.secretKeySet = true;
          secretChanged = true;
        }
      }
      const changed = diffKeys(current, next);
      if (secretChanged && !changed.includes('backup.s3.secretAccessKey')) changed.push('backup.s3.secretAccessKey');
      if (changed.length === 0) return current;
      await c.db.execute(sql`update orgs set settings = ${JSON.stringify(next)}::jsonb where id = ${orgId}`);
      invalidateCtx({ orgId }); // ctx.network (session.from / officeCidrs)
      await recordAudit(c, {
        action: 'policy.update',
        targetType: 'org',
        targetId: orgId,
        targetLabel: row.name,
        meta: { changed },
      });
      return next;
    });
  },

  async shell(ctx, opts) {
    const u = userOf(ctx);
    const orgId = orgOf(ctx);
    const withCounts = !!opts?.counts;
    const withAccount = !!opts?.account;
    const r = await one<
      OrgRow & {
        myOrgs: { id: string; name: string; slug: string; role: Role }[];
        meName: string;
        meEmail: string;
        cMachines: number | null;
        cHosts: number | null;
        cPeople: number | null;
        cAgents: number | null;
        aTotp: boolean | null;
        aPasskeys: number | null;
        aRecovery: number | null;
        aSessions:
          | {
              id: string;
              createdAt: string;
              expiresAt: string;
              ip: string | null;
              userAgent: string | null;
              mfaPassed: boolean;
            }[]
          | null;
      }
    >(
      ctx.db,
      sql`select o.id, o.name, o.slug, o.plan, o.locale, o.timezone, o.settings, o.created_at as "createdAt",
                 (select coalesce(json_agg(x order by x.name), '[]') from (
                    select o2.id, o2.name, o2.slug, m.role from memberships m join orgs o2 on o2.id = m.org_id
                    where m.user_id = ${u.userId} and m.status = 'active' and o2.deleted_at is null) x) as "myOrgs",
                 me.name as "meName", me.email as "meEmail",
                 ${
                   withCounts
                     ? sql`(select count(*)::int from machines where org_id = o.id) as "cMachines",
                 (select count(*)::int from hosts where org_id = o.id and kind = 'server') as "cHosts",
                 (select (count(*) filter (where status <> 'suspended'))::int from memberships where org_id = o.id) as "cPeople",
                 (select count(*)::int from ai_agents where org_id = o.id) as "cAgents"`
                     : sql`null::int as "cMachines", null::int as "cHosts", null::int as "cPeople", null::int as "cAgents"`
                 },
                 ${
                   withAccount
                     ? sql`exists(select 1 from totp_secrets t where t.user_id = me.id and t.confirmed_at is not null) as "aTotp",
                 (select count(*)::int from webauthn_credentials w where w.user_id = me.id) as "aPasskeys",
                 (select count(*)::int from recovery_codes rc where rc.user_id = me.id and rc.used_at is null) as "aRecovery",
                 (select coalesce(json_agg(x order by x."createdAt" desc), '[]') from (
                    select left(id, 12) as id, created_at as "createdAt", expires_at as "expiresAt", ip, user_agent as "userAgent",
                           mfa_passed as "mfaPassed"
                    from sessions where user_id = me.id and org_id = o.id and expires_at > now()
                    order by created_at desc limit 50) x) as "aSessions"`
                     : sql`null::boolean as "aTotp", null::int as "aPasskeys", null::int as "aRecovery", null::json as "aSessions"`
                 }
          from orgs o, users me
          where o.id = ${orgId} and o.deleted_at is null and me.id = ${u.userId}`,
    );
    if (!r) throw new AppError('NOT_FOUND', 'Organisation not found');
    return {
      org: toOrgDto(r),
      orgs: r.myOrgs,
      me: { userId: u.userId, name: r.meName, email: r.meEmail },
      counts: withCounts
        ? {
            machines: r.cMachines ?? 0,
            hosts: r.cHosts ?? 0,
            people: r.cPeople ?? 0,
            agents: r.cAgents ?? 0,
          }
        : null,
      account: withAccount
        ? {
            mfa: { totp: !!r.aTotp, passkeys: r.aPasskeys ?? 0, recoveryCodesLeft: r.aRecovery ?? 0 },
            sessions: (r.aSessions ?? []).map((x) => ({
              ...x,
              createdAt: new Date(x.createdAt).toISOString(),
              expiresAt: new Date(x.expiresAt).toISOString(),
            })),
          }
        : null,
    };
  },

  async listMyOrgs(db, userId) {
    return rows<{ id: string; name: string; slug: string; role: 'owner' | 'admin' | 'support' | 'member' }>(
      db,
      sql`select o.id, o.name, o.slug, m.role from memberships m join orgs o on o.id = m.org_id
          where m.user_id = ${userId} and m.status = 'active' and o.deleted_at is null
          order by o.name asc`,
    );
  },

  async overview(ctx, opts): Promise<OverviewDto> {
    requireStaff(ctx);
    const orgId = orgOf(ctx);
    const now = Date.now();
    const o = parse(
      z
        .object({
          topHosts: z.number().int().min(1).max(25).optional(),
          desktopSessionsSince: z.iso.datetime({ offset: true }).optional(),
          desktopSessionsLimit: z.number().int().min(1).max(50).optional(),
        })
        .optional(),
      opts,
    );
    type AuditJson = {
      id: string;
      at: string;
      actorType: 'user' | 'agent' | 'system' | 'host';
      actorLabel: string;
      action: string;
      targetType: string | null;
      targetLabel: string;
      result: 'ok' | 'blocked' | 'warn' | 'failed';
      ip: string | null;
      meta: Record<string, unknown>;
    };
    // One round trip (was 7 parallel queries): scalar counts as columns, lists as JSON.
    const r = await one<{
      mTotal: number;
      mRunning: number;
      mStopped: number;
      mPhysical: number;
      pTotal: number;
      pInvited: number;
      aTotal: number;
      aActive: number;
      aResting: number;
      hTotal: number;
      hOnline: number;
      hostRows: {
        id: string;
        name: string;
        status: string;
        diskGb: number;
        diskUsedGb: number;
        lastSeenAt: string | null;
      }[];
      backupGaps: { id: string; name: string }[];
      invites: { userId: string | null; name: string | null; email: string; createdAt: string; expiresAt: string }[];
      activeAgents: (Omit<Parameters<typeof toAgentDto>[0], 'createdAt' | 'tokenCreatedAt'> & {
        createdAt: string;
        tokenCreatedAt: string;
      })[];
      recent: {
        id: string;
        at: string;
        actorType: 'user' | 'agent' | 'system' | 'host';
        actorLabel: string;
        action: string;
        targetType: string | null;
        targetLabel: string;
        result: 'ok' | 'blocked' | 'warn' | 'failed';
        ip: string | null;
        meta: Record<string, unknown>;
      }[];
      topHosts: Parameters<typeof hostFromJson>[0][] | null;
      desktopSessions: AuditJson[] | null;
      sHosts: boolean;
      sTemplates: boolean;
      sMembers: boolean;
      sAgents: boolean;
      sCloud: boolean;
      sSso: boolean;
      settings: unknown;
    }>(
      ctx.db,
      sql`select m.*, p.*, a.*, h.*,
            (select coalesce(json_agg(x order by x.name), '[]') from (
               select id, name, status, disk_gb as "diskGb", disk_used_gb as "diskUsedGb", last_seen_at as "lastSeenAt"
               from hosts where org_id = ${orgId} and kind = 'server' and (status = 'offline' or (disk_gb > 0 and disk_used_gb * 100 >= disk_gb * 80))) x) as "hostRows",
            (select coalesce(json_agg(x order by x.name), '[]') from (
               select id, name from machines where org_id = ${orgId} and kind <> 'physical' and status <> 'deleting' and backup_mode <> 'cloud'
               order by name limit 50) x) as "backupGaps",
            (select coalesce(json_agg(x order by x."createdAt"), '[]') from (
               select u.id as "userId", u.name, i.email, i.created_at as "createdAt", i.expires_at as "expiresAt"
               from invites i left join users u on u.email = i.email
               where i.org_id = ${orgId} and i.accepted_at is null and i.expires_at > now()
               order by i.created_at asc limit 10) x) as invites,
            (select coalesce(json_agg(x order by x."createdAt" desc, x.id desc), '[]') from (
               ${agentSelect} where a.org_id = ${orgId} and a.status = 'active' order by a.created_at desc, a.id desc limit 5) x) as "activeAgents",
            (select coalesce(json_agg(x order by x.at desc, x.id desc), '[]') from (
               select id::text as id, at, actor_type as "actorType", actor_label as "actorLabel", action, target_type as "targetType",
                      target_label as "targetLabel", result, ip, meta
               from audit_events where org_id = ${orgId} order by at desc, id desc limit 8) x) as recent,
            ${o?.topHosts ? newestHostsJson(orgId, o.topHosts) : sql`null::json`} as "topHosts",
            ${
              o?.desktopSessionsSince
                ? sql`(select coalesce(json_agg(x order by x.at desc, x.id desc), '[]') from (
               select id::text as id, at, actor_type as "actorType", actor_label as "actorLabel", action, target_type as "targetType",
                      target_label as "targetLabel", result, ip, meta
               from audit_events where org_id = ${orgId} and at >= ${o.desktopSessionsSince}::timestamptz and action = 'desktop.open'
               order by at desc, id desc limit ${o.desktopSessionsLimit ?? 6}) x)`
                : sql`null::json`
            } as "desktopSessions",
            exists(select 1 from hosts where org_id = ${orgId} and kind = 'server') as "sHosts",
            exists(select 1 from templates where org_id = ${orgId} and source_ref <> '') as "sTemplates",
            (exists(select 1 from memberships where org_id = ${orgId} and role <> 'owner') or exists(select 1 from invites where org_id = ${orgId})) as "sMembers",
            exists(select 1 from ai_agents where org_id = ${orgId}) as "sAgents",
            exists(select 1 from machines where org_id = ${orgId} and backup_mode = 'cloud') as "sCloud",
            exists(select 1 from sso_connections where org_id = ${orgId} and enabled) as "sSso",
            (select settings from orgs where id = ${orgId}) as settings
          from
            (select count(*)::int as "mTotal", (count(*) filter (where status = 'running'))::int as "mRunning",
                    (count(*) filter (where status = 'stopped'))::int as "mStopped", (count(*) filter (where kind = 'physical'))::int as "mPhysical"
               from machines where org_id = ${orgId}) m,
            (select (count(*) filter (where status <> 'suspended'))::int as "pTotal", (count(*) filter (where status = 'invited'))::int as "pInvited"
               from memberships where org_id = ${orgId}) p,
            (select count(*)::int as "aTotal", (count(*) filter (where status = 'active'))::int as "aActive",
                    (count(*) filter (where status = 'resting'))::int as "aResting"
               from ai_agents where org_id = ${orgId}) a,
            (select count(*)::int as "hTotal", (count(*) filter (where status = 'online'))::int as "hOnline"
               from hosts where org_id = ${orgId} and kind = 'server') h`,
    );
    const counts = r;
    const hostRows = (r?.hostRows ?? []).map((h) => ({
      ...h,
      lastSeenAt: h.lastSeenAt ? new Date(h.lastSeenAt) : null,
    }));
    const backupGaps = r?.backupGaps ?? [];
    const invites = (r?.invites ?? []).map((i) => ({
      ...i,
      createdAt: new Date(i.createdAt),
      expiresAt: new Date(i.expiresAt),
    }));
    const activeAgents = (r?.activeAgents ?? []).map((a) => ({
      ...a,
      createdAt: new Date(a.createdAt),
      tokenCreatedAt: new Date(a.tokenCreatedAt),
    }));
    const recent = (r?.recent ?? []).map((e) => ({ ...e, at: new Date(e.at) }));
    const setup = r
      ? {
          hosts: r.sHosts,
          templates: r.sTemplates,
          members: r.sMembers,
          agents: r.sAgents,
          cloud: r.sCloud,
          sso: r.sSso,
          settings: r.settings,
        }
      : undefined;
    const attention: OverviewDto['attention'] = [];
    for (const h of hostRows) {
      if (h.status === 'offline') {
        attention.push({
          kind: 'host_offline',
          severity: 'error',
          targetId: h.id,
          data: { hostName: h.name, lastSeenAt: h.lastSeenAt?.toISOString() ?? '' },
        });
      }
      if (h.diskGb > 0 && h.diskUsedGb * 100 >= h.diskGb * 80) {
        const pct = Math.round((h.diskUsedGb / h.diskGb) * 100);
        attention.push({
          kind: 'disk',
          severity: pct >= 90 ? 'error' : 'warn',
          targetId: h.id,
          data: { hostName: h.name, usedPct: pct, freeGb: Math.max(0, h.diskGb - h.diskUsedGb) },
        });
      }
    }
    const firstGap = backupGaps[0];
    if (firstGap) {
      attention.push({
        kind: 'backup',
        severity: 'warn',
        targetId: firstGap.id,
        data: {
          count: backupGaps.length,
          names: backupGaps
            .slice(0, 3)
            .map((m) => m.name)
            .join(', '),
        },
      });
    }
    for (const i of invites) {
      attention.push({
        kind: 'invite',
        severity: 'info',
        targetId: i.userId ?? i.email,
        data: {
          name: i.name ?? i.email,
          email: i.email,
          sentDaysAgo: Math.max(0, Math.floor((now - i.createdAt.getTime()) / 86_400_000)),
          expiresInDays: Math.max(0, Math.ceil((i.expiresAt.getTime() - now) / 86_400_000)),
        },
      });
    }
    const policies = readPolicies(setup?.settings ?? {}, orgId);
    const c = counts ?? {
      mTotal: 0,
      mRunning: 0,
      mStopped: 0,
      mPhysical: 0,
      pTotal: 0,
      pInvited: 0,
      aTotal: 0,
      aActive: 0,
      aResting: 0,
      hTotal: 0,
      hOnline: 0,
    };
    return {
      machines: { total: c.mTotal, running: c.mRunning, stopped: c.mStopped, physical: c.mPhysical },
      members: { total: c.pTotal, invited: c.pInvited },
      agents: { total: c.aTotal, active: c.aActive, resting: c.aResting },
      hosts: { total: c.hTotal, online: c.hOnline },
      attention,
      activeAgents: activeAgents.map(toAgentDto),
      recentAudit: recent.map((r) => ({ ...r, id: Number(r.id), at: r.at.toISOString(), meta: r.meta ?? {} })),
      ...(r?.topHosts ? { topHosts: r.topHosts.map(hostFromJson) } : {}),
      ...(r?.desktopSessions
        ? {
            desktopSessions: r.desktopSessions.map((e) => ({
              ...e,
              id: Number(e.id),
              at: new Date(e.at).toISOString(),
              meta: e.meta ?? {},
            })),
          }
        : {}),
      setup: {
        hostConnected: !!setup?.hosts,
        templateCreated: !!setup?.templates,
        memberInvited: !!setup?.members,
        agentAdded: !!setup?.agents,
        backupOffsite: !!setup?.cloud || (policies.backup.offsite === 's3' && !!policies.backup.s3),
        ssoConnected: !!setup?.sso,
      },
    };
  },

  async usage(ctx): Promise<UsageDto> {
    requireAdmin(ctx);
    const orgId = orgOf(ctx);
    const now = ctx.now ? ctx.now() : new Date();
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
    const r = await one<{ users: number; agents: number; bytes: string | null }>(
      ctx.db,
      sql`select (select count(*)::int from memberships where org_id = ${orgId} and status = 'active') as users,
                 (select count(*)::int from ai_agents where org_id = ${orgId} and status <> 'stopped') as agents,
                 (select coalesce(sum(b.size_bytes), 0)::text from (
                    select distinct on (machine_id) size_bytes from backups
                    where org_id = ${orgId} and offsite and status in ('ok', 'verified')
                    order by machine_id, started_at desc) b) as bytes`,
    );
    return {
      periodStart: start.toISOString(),
      periodEnd: end.toISOString(),
      users: r?.users ?? 0,
      agents: r?.agents ?? 0,
      cloudBackupGb: Math.round((Number(r?.bytes ?? 0) / 1e9) * 10) / 10,
      failoverHours: 0,
    };
  },

  async transferOwnership(ctx, toUserId) {
    const me = requireRole(ctx, 'owner');
    const orgId = orgOf(ctx);
    const to = parse(z.string().min(1).max(64), toUserId);
    if (to === me.userId) throw new AppError('VALIDATION', 'You already own this organisation', { field: 'userId' });
    await inTx(ctx, async (c) => {
      const target = await one<{ name: string; status: string }>(
        c.db,
        sql`select u.name, m.status from memberships m join users u on u.id = m.user_id
            where m.org_id = ${orgId} and m.user_id = ${to} for update of m`,
      );
      if (!target) throw new AppError('NOT_FOUND', 'Member not found');
      if (target.status !== 'active')
        throw new AppError('VALIDATION', 'The new owner must be an active member', { field: 'userId' });
      await c.db.execute(sql`update memberships set role = 'admin' where org_id = ${orgId} and user_id = ${me.userId}`);
      await c.db.execute(sql`update memberships set role = 'owner' where org_id = ${orgId} and user_id = ${to}`);
      // Privilege change: both parties' sessions in this org get a fresh id on their next request.
      await c.db.execute(
        sql`update sessions set rotate_required = true where org_id = ${orgId} and user_id in (${me.userId}, ${to})`,
      );
      invalidateCtx({ userId: me.userId });
      invalidateCtx({ userId: to });
      await recordAudit(c, {
        action: 'org.transfer_ownership',
        targetType: 'user',
        targetId: to,
        targetLabel: target.name,
        meta: { from: me.userId },
      });
    });
  },

  async deleteOrg(ctx, confirmName) {
    requireRole(ctx, 'owner');
    const orgId = orgOf(ctx);
    await inTx(ctx, async (c) => {
      const org = await loadOrg(c.db, orgId);
      if (typeof confirmName !== 'string' || cleanName(confirmName) !== org.name) {
        throw new AppError('VALIDATION', 'Type the organisation name to confirm', { field: 'confirmName' });
      }
      // Free the slug so it can be reused; keep the row (audit history references it).
      await c.db.execute(sql`update orgs set deleted_at = now(), slug = ${`deleted-${orgId}`} where id = ${orgId}`);
      await c.db.execute(sql`update sessions set org_id = null where org_id = ${orgId}`);
      invalidateCtx({ orgId });
      await c.db.execute(sql`update ai_agents set status = 'stopped' where org_id = ${orgId}`);
      await recordAudit(c, { action: 'org.delete', targetType: 'org', targetId: orgId, targetLabel: org.name });
    });
  },
};

export type { Ctx };
