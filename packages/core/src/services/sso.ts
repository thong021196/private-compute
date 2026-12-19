import { resolveTxt } from 'node:dns/promises';
import { domainToASCII } from 'node:url';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type {
  Ctx,
  Role,
  SsoConnectionDto,
  SsoDomainDto,
  SsoLoginResult,
  SsoProvider,
  SsoService,
  SsoTestResult,
} from '../contracts';
import type { Db } from '../db';
import { AppError } from '../errors';
import { newId } from '../ids';
import { randomToken, safeEqual, sha256 } from '../lib/crypto';
import { env } from '../lib/env';
import { isUniqueViolation, notFound, parse } from '../lib/errors';
import { exchangeCode, fetchJwks, OidcError, discover as oidcDiscover, pkcePair, verifyIdToken } from '../lib/oidc';
import { limit } from '../lib/rate-limit';
import { orgOf, requireAdmin } from '../lib/rbac';
import { decryptSecret, encryptSecret, SECRET_CONTEXT } from '../lib/secret-box';
import { one, rows } from '../lib/sql';
import { cleanName, normalizeEmail } from '../lib/text';
import { dbTx, inTx } from '../lib/tx';
import { recordAudit, writeAudit } from './audit';
import { createSession } from './auth';
import { acceptPendingInviteForUser } from './members';

/**
 * Enterprise SSO over OpenID Connect (Google Workspace, Microsoft Entra ID, any OIDC provider).
 *
 * Security model
 * - SSO replaces the emailed code as the FIRST factor only; the org's mandatory MFA still applies (pre-MFA session).
 * - A connection only signs people into its own organisation: SSO sessions are pinned to that org
 *   (auth.switchOrg refuses others), so a misconfigured / hostile IdP can never reach another tenant.
 * - Existing active members may always use their org's connection. Pending invitations are accepted and unknown
 *   people are auto-created (`jitProvision`) only for DNS-verified domains (TXT `_pc-verification.<domain>`):
 *   the IdP is trusted to assert an email address only where the org proved it controls the domain.
 * - Authorization code + PKCE (S256) + state + nonce; state/nonce are stored hashed, the PKCE verifier encrypted,
 *   10 min, single use, and bound to the browser that started the login (HttpOnly cookie) against login CSRF.
 * - ID token: JWKS signature (asymmetric algorithms only), iss, aud/azp, exp/iat, nonce, email_verified, allowed domain.
 */

const STATE_TTL_MS = 10 * 60_000;
const idSchema = z.string().min(1).max(64);
const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DOMAIN_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
export const SSO_TXT_PREFIX = '_pc-verification';
export const SSO_TXT_VALUE_PREFIX = 'private-compute-verification=';

/** Consumer mailbox providers can never be claimed by an organisation. */
export const PUBLIC_EMAIL_DOMAINS = new Set([
  'gmail.com',
  'googlemail.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'msn.com',
  'yahoo.com',
  'yahoo.com.vn',
  'ymail.com',
  'icloud.com',
  'me.com',
  'mac.com',
  'aol.com',
  'proton.me',
  'protonmail.com',
  'gmx.com',
  'gmx.net',
  'mail.com',
  'yandex.com',
  'yandex.ru',
  'zoho.com',
  'qq.com',
  '163.com',
]);

const PROVIDER_LABEL: Record<SsoProvider, string> = {
  google: 'Google Workspace',
  microsoft: 'Microsoft Entra ID',
  oidc: 'OpenID Connect',
};

// ---------------------------------------------------------------------------------------------
// DNS TXT resolver (injectable for tests)
// ---------------------------------------------------------------------------------------------
type TxtResolver = (name: string) => Promise<string[][]>;
let txtResolver: TxtResolver = (name) => resolveTxt(name);
/** Tests: replace the DNS TXT lookup (pass null to restore the system resolver). */
export function setTxtResolver(fn: TxtResolver | null): void {
  txtResolver = fn ?? ((name) => resolveTxt(name));
}

export const redirectUri = (): string => `${env.appUrl}/api/v1/auth/sso/callback`;

export function issuerFor(provider: SsoProvider, p: { issuer?: string | null; tenantId?: string | null }): string {
  if (provider === 'google') return 'https://accounts.google.com';
  if (provider === 'microsoft') return `https://login.microsoftonline.com/${(p.tenantId ?? '').toLowerCase()}/v2.0`;
  return (p.issuer ?? '').trim();
}

/** Issuer values accepted in ID tokens (Google historically omits the scheme). */
function acceptedIssuers(provider: SsoProvider, issuer: string): string[] {
  return provider === 'google' ? [issuer, 'accounts.google.com'] : [issuer];
}

export function normalizeDomain(input: string): string | null {
  const raw = String(input ?? '')
    .trim()
    .toLowerCase()
    .replace(/^@/, '')
    .replace(/\.$/, '');
  if (!raw || raw.length > 253) return null;
  const ascii = domainToASCII(raw);
  return ascii && DOMAIN_RE.test(ascii) ? ascii : null;
}

const domainsSchema = z
  .array(z.string().max(253))
  .min(1)
  .max(50)
  .transform((list, c) => {
    const out: string[] = [];
    for (const d of list) {
      const n = normalizeDomain(d);
      if (!n) {
        c.addIssue({
          code: 'custom',
          message: `Invalid domain: ${String(d).slice(0, 80)}`,
          params: { reason: 'invalid_domain' },
        });
        return z.NEVER;
      }
      if (PUBLIC_EMAIL_DOMAINS.has(n)) {
        c.addIssue({
          code: 'custom',
          message: `${n} is a public email provider`,
          params: { reason: 'public_email_domain' },
        });
        return z.NEVER;
      }
      if (!out.includes(n)) out.push(n);
    }
    return out;
  });

const urlSchema = z
  .string()
  .trim()
  .max(300)
  .refine((v) => {
    try {
      const u = new URL(v);
      if (u.search || u.hash || u.username || u.password) return false;
      if (u.protocol === 'https:') return true;
      return u.protocol === 'http:' && !env.isProduction && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
    } catch {
      return false;
    }
  }, 'Use the https issuer URL of your identity provider');

const clientIdSchema = z.string().trim().min(1).max(255).regex(/^\S+$/, 'No spaces');
const clientSecretSchema = z.string().min(1).max(1024);
const nameSchema = z.string().transform(cleanName).pipe(z.string().max(80));

const createSchema = z.object({
  provider: z.enum(['google', 'microsoft', 'oidc']),
  name: nameSchema.optional(),
  issuer: urlSchema.optional(),
  tenantId: z.string().trim().regex(GUID_RE, 'Use the directory (tenant) ID, a GUID').optional(),
  clientId: clientIdSchema,
  clientSecret: clientSecretSchema,
  allowedDomains: domainsSchema,
  enabled: z.boolean().optional(),
  jitProvision: z.boolean().optional(),
});

const patchSchema = z.strictObject({
  name: nameSchema.optional(),
  issuer: urlSchema.optional(),
  tenantId: z.string().trim().regex(GUID_RE, 'Use the directory (tenant) ID, a GUID').optional(),
  clientId: clientIdSchema.optional(),
  clientSecret: clientSecretSchema.optional(),
  allowedDomains: domainsSchema.optional(),
  enabled: z.boolean().optional(),
  jitProvision: z.boolean().optional(),
});

// ---------------------------------------------------------------------------------------------
// Rows / DTOs
// ---------------------------------------------------------------------------------------------
type ConnRow = {
  id: string;
  orgId: string;
  provider: SsoProvider;
  name: string;
  issuer: string;
  clientId: string;
  clientSecretEnc: string;
  tenantId: string | null;
  allowedDomains: string[];
  enabled: boolean;
  jitProvision: boolean;
  createdAt: Date;
  updatedAt: Date;
  lastTestedAt: Date | null;
  lastTestOk: boolean | null;
  lastLoginAt: Date | null;
};

const connCols = sql`id, org_id as "orgId", provider, name, issuer, client_id as "clientId", client_secret_enc as "clientSecretEnc",
  tenant_id as "tenantId", allowed_domains as "allowedDomains", enabled, jit_provision as "jitProvision",
  created_at as "createdAt", updated_at as "updatedAt", last_tested_at as "lastTestedAt", last_test_ok as "lastTestOk",
  last_login_at as "lastLoginAt"`;

type DomainRow = { domain: string; token: string; verifiedAt: Date | null };

const txtName = (domain: string) => `${SSO_TXT_PREFIX}.${domain}`;
const toDomainDto = (d: DomainRow): SsoDomainDto => ({
  domain: d.domain,
  verified: !!d.verifiedAt,
  verifiedAt: d.verifiedAt?.toISOString() ?? null,
  txtName: txtName(d.domain),
  txtValue: `${SSO_TXT_VALUE_PREFIX}${d.token}`,
});

function toDto(r: ConnRow, domains: DomainRow[]): SsoConnectionDto {
  const byDomain = new Map(domains.map((d) => [d.domain, d]));
  return {
    id: r.id,
    provider: r.provider,
    name: r.name,
    issuer: r.issuer,
    clientId: r.clientId,
    clientSecretSet: !!r.clientSecretEnc,
    tenantId: r.tenantId,
    allowedDomains: r.allowedDomains,
    domains: r.allowedDomains.flatMap((d) => {
      const row = byDomain.get(d);
      return row ? [toDomainDto(row)] : [];
    }),
    enabled: r.enabled,
    jitProvision: r.jitProvision,
    redirectUri: redirectUri(),
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
    lastTestedAt: r.lastTestedAt?.toISOString() ?? null,
    lastTestOk: r.lastTestOk,
    lastLoginAt: r.lastLoginAt?.toISOString() ?? null,
  };
}

async function orgDomains(db: Db, orgId: string): Promise<DomainRow[]> {
  return rows<DomainRow>(
    db,
    sql`select domain, token, verified_at as "verifiedAt" from sso_domains where org_id = ${orgId}`,
  );
}

async function loadConn(db: Db, orgId: string, id: string, lock = false): Promise<ConnRow> {
  const r = await one<ConnRow>(
    db,
    lock
      ? sql`select ${connCols} from sso_connections where id = ${id} and org_id = ${orgId} for update`
      : sql`select ${connCols} from sso_connections where id = ${id} and org_id = ${orgId}`,
  );
  if (!r) throw notFound('SSO connection');
  return r;
}

/** Ensures a claim row (with a random TXT token) exists for each domain; removes claims no connection references. */
async function syncDomains(db: Db, orgId: string): Promise<void> {
  const missing = await rows<{ d: string }>(
    db,
    sql`select distinct d from (select unnest(allowed_domains) as d from sso_connections where org_id = ${orgId}) x
        where not exists (select 1 from sso_domains sd where sd.org_id = ${orgId} and sd.domain = x.d)`,
  );
  if (missing.length) {
    await db.execute(
      sql`insert into sso_domains (org_id, domain, token) values ${sql.join(
        missing.map((m) => sql`(${orgId}, ${m.d}, ${randomToken(18)})`),
        sql`, `,
      )} on conflict (org_id, domain) do nothing`,
    );
  }
  await db.execute(
    sql`delete from sso_domains sd where sd.org_id = ${orgId}
          and not exists (select 1 from sso_connections c where c.org_id = ${orgId} and sd.domain = any(c.allowed_domains))`,
  );
}

function validateProviderFields(provider: SsoProvider, p: { issuer?: string; tenantId?: string }): void {
  if (provider === 'oidc' && !p.issuer) {
    throw new AppError('VALIDATION', 'Enter the issuer URL of your identity provider', { field: 'issuer' });
  }
  if (provider === 'microsoft' && !p.tenantId) {
    throw new AppError('VALIDATION', 'Enter the directory (tenant) ID of your Microsoft Entra ID', {
      field: 'tenantId',
      reason: 'tenant_required',
    });
  }
}

/** Zod issue → VALIDATION with the domain reason surfaced. */
function parseInput<T>(schema: z.ZodType<T>, input: unknown): T {
  const r = schema.safeParse(input);
  if (r.success) return r.data;
  const reason = r.error.issues
    .map((i) => (i as { params?: { reason?: string } }).params?.reason)
    .find((x): x is string => !!x);
  throw new AppError('VALIDATION', r.error.issues[0]?.message ?? 'Invalid input', {
    ...(reason ? { reason } : {}),
    issues: r.error.issues.map((i) => ({ path: i.path.map(String).join('.'), code: i.code, message: i.message })),
  });
}

// ---------------------------------------------------------------------------------------------
// Login helpers
// ---------------------------------------------------------------------------------------------
function loginError(
  reason: string,
  locale: 'en' | 'vi' | null,
  status: 'UNAUTHENTICATED' | 'FORBIDDEN' = 'UNAUTHENTICATED',
) {
  return new AppError(status, 'Single sign-on failed', { reason, ...(locale ? { locale } : {}) });
}

const oidcReason = (e: unknown): string => (e instanceof OidcError ? `sso_${e.reason}` : 'sso_provider_unreachable');

/** Email from ID token claims, per provider. Microsoft: `email` only when verified (xms_edov), else the UPN. */
export function emailFromClaims(
  provider: SsoProvider,
  c: Record<string, unknown>,
): { email: string | null; verified: boolean } {
  const email = typeof c.email === 'string' ? c.email : null;
  const verified = c.email_verified === true || c.email_verified === 'true';
  if (provider === 'microsoft') {
    if (email && (verified || c.xms_edov === true || c.xms_edov === 'true' || c.xms_edov === 1)) {
      return { email, verified: true };
    }
    const upn = typeof c.preferred_username === 'string' ? c.preferred_username : null;
    // In a pinned single tenant the UPN is administrator-managed (not user-editable like `email`).
    return upn?.includes('@') ? { email: upn, verified: true } : { email, verified: false };
  }
  return { email, verified };
}

async function auditLogin(
  db: Db,
  e: {
    orgId: string | null;
    userId?: string | null;
    label: string;
    result: 'ok' | 'failed';
    ip?: string | null;
    meta: Record<string, unknown>;
  },
): Promise<void> {
  await writeAudit(db, [
    {
      orgId: e.orgId,
      actorType: 'user',
      actorId: e.userId ?? null,
      actorLabel: e.label,
      action: 'auth.sso_login',
      targetType: 'user',
      targetId: e.userId ?? null,
      targetLabel: e.label,
      result: e.result,
      ip: e.ip ?? null,
      meta: e.meta,
    },
  ]).catch(() => {});
}

// ---------------------------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------------------------
export const sso: SsoService = {
  async listConnections(ctx) {
    requireAdmin(ctx);
    const orgId = orgOf(ctx);
    const [list, domains] = await Promise.all([
      rows<ConnRow>(
        ctx.db,
        sql`select ${connCols} from sso_connections where org_id = ${orgId} order by created_at, id`,
      ),
      orgDomains(ctx.db, orgId),
    ]);
    return list.map((r) => toDto(r, domains));
  },

  async createConnection(ctx, input) {
    const actor = requireAdmin(ctx);
    const orgId = orgOf(ctx);
    const p = parseInput(createSchema, input);
    validateProviderFields(p.provider, p);
    const issuer = issuerFor(p.provider, p);
    const id = newId('sso');
    return inTx(ctx, async (c) => {
      const count = await one<{ n: number }>(
        c.db,
        sql`select count(*)::int as n from sso_connections where org_id = ${orgId}`,
      );
      if ((count?.n ?? 0) >= 10)
        throw new AppError('CONFLICT', 'At most 10 SSO connections per organisation', { reason: 'too_many' });
      await c.db.execute(
        sql`insert into sso_connections (id, org_id, provider, name, issuer, client_id, client_secret_enc, tenant_id, allowed_domains, enabled, jit_provision, created_by)
            values (${id}, ${orgId}, ${p.provider}, ${p.name || PROVIDER_LABEL[p.provider]}, ${issuer}, ${p.clientId},
                    ${encryptSecret(p.clientSecret, SECRET_CONTEXT.ssoClientSecret(id))},
                    ${p.provider === 'microsoft' ? (p.tenantId ?? '').toLowerCase() : null},
                    ${`{${p.allowedDomains.join(',')}}`}::text[], ${p.enabled ?? false}, ${p.jitProvision ?? false}, ${actor.userId})`,
      );
      await syncDomains(c.db, orgId);
      const row = await loadConn(c.db, orgId, id);
      await recordAudit(c, {
        action: 'sso.create',
        targetType: 'sso_connection',
        targetId: id,
        targetLabel: row.name,
        meta: { provider: p.provider, domains: p.allowedDomains, enabled: row.enabled, jitProvision: row.jitProvision },
      });
      return toDto(row, await orgDomains(c.db, orgId));
    });
  },

  async updateConnection(ctx, connectionId, patch) {
    requireAdmin(ctx);
    const orgId = orgOf(ctx);
    const id = parse(idSchema, connectionId);
    const p = parseInput(patchSchema, patch ?? {});
    return inTx(ctx, async (c) => {
      const cur = await loadConn(c.db, orgId, id, true);
      const changed: string[] = [];
      const next = { ...cur };
      if (p.name !== undefined && p.name !== cur.name) {
        next.name = p.name || PROVIDER_LABEL[cur.provider];
        changed.push('name');
      }
      if (p.issuer !== undefined && cur.provider === 'oidc' && p.issuer !== cur.issuer) {
        next.issuer = p.issuer;
        changed.push('issuer');
      }
      if (p.tenantId !== undefined && cur.provider === 'microsoft' && p.tenantId.toLowerCase() !== cur.tenantId) {
        next.tenantId = p.tenantId.toLowerCase();
        next.issuer = issuerFor('microsoft', { tenantId: next.tenantId });
        changed.push('tenantId');
      }
      if (p.clientId !== undefined && p.clientId !== cur.clientId) {
        next.clientId = p.clientId;
        changed.push('clientId');
      }
      if (p.clientSecret !== undefined) {
        next.clientSecretEnc = encryptSecret(p.clientSecret, SECRET_CONTEXT.ssoClientSecret(id));
        changed.push('clientSecret');
      }
      if (p.allowedDomains !== undefined && p.allowedDomains.join(',') !== cur.allowedDomains.join(',')) {
        next.allowedDomains = p.allowedDomains;
        changed.push('allowedDomains');
      }
      if (p.enabled !== undefined && p.enabled !== cur.enabled) {
        next.enabled = p.enabled;
        changed.push('enabled');
      }
      if (p.jitProvision !== undefined && p.jitProvision !== cur.jitProvision) {
        next.jitProvision = p.jitProvision;
        changed.push('jitProvision');
      }
      if (changed.length) {
        const testInvalidated = changed.some((k) => ['issuer', 'tenantId', 'clientId', 'clientSecret'].includes(k));
        await c.db.execute(
          sql`update sso_connections set name = ${next.name}, issuer = ${next.issuer}, tenant_id = ${next.tenantId},
                client_id = ${next.clientId}, client_secret_enc = ${next.clientSecretEnc},
                allowed_domains = ${`{${next.allowedDomains.join(',')}}`}::text[], enabled = ${next.enabled},
                jit_provision = ${next.jitProvision}, updated_at = now()
                ${testInvalidated ? sql`, last_tested_at = null, last_test_ok = null` : sql``}
              where id = ${id}`,
        );
        if (changed.includes('allowedDomains')) await syncDomains(c.db, orgId);
        await recordAudit(c, {
          action: 'sso.update',
          targetType: 'sso_connection',
          targetId: id,
          targetLabel: next.name,
          meta: { changed },
        });
      }
      return toDto(await loadConn(c.db, orgId, id), await orgDomains(c.db, orgId));
    });
  },

  async deleteConnection(ctx, connectionId) {
    requireAdmin(ctx);
    const orgId = orgOf(ctx);
    const id = parse(idSchema, connectionId);
    await inTx(ctx, async (c) => {
      const cur = await loadConn(c.db, orgId, id, true);
      await c.db.execute(sql`delete from sso_connections where id = ${id}`);
      await syncDomains(c.db, orgId);
      // Directory sync needs SSO: switch SCIM off with the last enabled connection.
      const left = await one<{ n: number }>(
        c.db,
        sql`select count(*)::int as n from sso_connections where org_id = ${orgId} and enabled`,
      );
      if ((left?.n ?? 0) === 0) await c.db.execute(sql`delete from scim_tokens where org_id = ${orgId}`);
      await recordAudit(c, {
        action: 'sso.delete',
        targetType: 'sso_connection',
        targetId: id,
        targetLabel: cur.name,
        meta: { provider: cur.provider },
      });
    });
  },

  async testConnection(ctx, connectionId): Promise<SsoTestResult> {
    requireAdmin(ctx);
    const orgId = orgOf(ctx);
    const id = parse(idSchema, connectionId);
    const cur = await loadConn(ctx.db, orgId, id);
    let result: SsoTestResult;
    try {
      const doc = await oidcDiscover(cur.issuer, { fresh: true });
      await fetchJwks(doc.jwks_uri, true);
      result = {
        ok: true,
        issuer: doc.issuer,
        authorizationEndpoint: doc.authorization_endpoint,
        tokenEndpoint: doc.token_endpoint,
        jwksUri: doc.jwks_uri,
      };
    } catch (e) {
      result = { ok: false, error: e instanceof OidcError ? e.reason : 'discovery_failed' };
    }
    await inTx(ctx, async (c) => {
      await c.db.execute(
        sql`update sso_connections set last_tested_at = now(), last_test_ok = ${result.ok} where id = ${id}`,
      );
      await recordAudit(c, {
        action: 'sso.test',
        targetType: 'sso_connection',
        targetId: id,
        targetLabel: cur.name,
        result: result.ok ? 'ok' : 'failed',
        meta: result.ok ? {} : { error: result.error },
      });
    });
    return result;
  },

  async verifyDomain(ctx, connectionId, domain) {
    requireAdmin(ctx);
    const orgId = orgOf(ctx);
    const id = parse(idSchema, connectionId);
    const d = normalizeDomain(domain);
    if (!d) throw new AppError('VALIDATION', 'Invalid domain', { field: 'domain', reason: 'invalid_domain' });
    const cur = await loadConn(ctx.db, orgId, id);
    if (!cur.allowedDomains.includes(d)) throw notFound('Domain');
    await limit(ctx.db, `sso_verify:${orgId}`, 30, 3600);
    const claim = await one<DomainRow>(
      ctx.db,
      sql`select domain, token, verified_at as "verifiedAt" from sso_domains where org_id = ${orgId} and domain = ${d}`,
    );
    if (!claim) throw notFound('Domain');
    if (claim.verifiedAt) return toDomainDto(claim);
    let records: string[] = [];
    try {
      records = (await txtResolver(txtName(d))).map((chunks) => chunks.join(''));
    } catch {
      records = [];
    }
    const expected = `${SSO_TXT_VALUE_PREFIX}${claim.token}`;
    if (!records.some((r) => safeEqual(r.trim(), expected))) {
      throw new AppError('VALIDATION', 'The DNS record was not found yet. DNS changes can take a few minutes.', {
        reason: 'dns_record_missing',
        txtName: txtName(d),
        txtValue: expected,
      });
    }
    return inTx(ctx, async (c) => {
      try {
        await c.db.execute(sql`savepoint verify_domain`);
        await c.db.execute(
          sql`update sso_domains set verified_at = now() where org_id = ${orgId} and domain = ${d} and verified_at is null`,
        );
        await c.db.execute(sql`release savepoint verify_domain`);
      } catch (e) {
        if (isUniqueViolation(e)) {
          throw new AppError('CONFLICT', 'Another organisation already verified this domain', {
            reason: 'domain_verified_elsewhere',
          });
        }
        throw e;
      }
      await recordAudit(c, {
        action: 'sso.domain_verify',
        targetType: 'sso_connection',
        targetId: id,
        targetLabel: cur.name,
        meta: { domain: d },
      });
      const r = await one<DomainRow>(
        c.db,
        sql`select domain, token, verified_at as "verifiedAt" from sso_domains where org_id = ${orgId} and domain = ${d}`,
      );
      if (!r) throw notFound('Domain');
      return toDomainDto(r);
    });
  },

  async discover(db, input) {
    const p = parse(z.object({ email: z.email().max(254), ip: z.string().max(100).nullish() }), input);
    if (p.ip) await limit(db, `sso_discover_ip:${p.ip}`, 300, 15 * 60);
    const email = normalizeEmail(p.email);
    const domain = normalizeDomain(email.split('@')[1] ?? '');
    if (!domain || PUBLIC_EMAIL_DOMAINS.has(domain)) return { sso: false };
    const list = await rows<{
      id: string;
      orgId: string;
      provider: SsoProvider;
      name: string;
      orgName: string;
      verified: boolean;
    }>(
      db,
      sql`select c.id, c.org_id as "orgId", c.provider, c.name, o.name as "orgName", (d.verified_at is not null) as verified
          from sso_connections c
          join orgs o on o.id = c.org_id and o.deleted_at is null
          left join sso_domains d on d.org_id = c.org_id and d.domain = ${domain}
          where c.enabled and c.allowed_domains @> array[${domain}]::text[]
          order by verified desc, c.created_at asc, c.id asc limit 20`,
    );
    const first = list[0];
    if (!first) return { sso: false };
    // A verified claim wins; unverified claims are used only when a single organisation makes them.
    if (!first.verified && new Set(list.map((l) => l.orgId)).size > 1) return { sso: false };
    return { sso: true, connectionId: first.id, provider: first.provider, name: first.name, orgName: first.orgName };
  },

  async startLogin(db, input) {
    const p = parse(
      z.object({
        connectionId: idSchema,
        locale: z.enum(['en', 'vi']).optional(),
        emailHint: z.email().max(254).optional(),
        ip: z.string().max(100).nullish(),
      }),
      input,
    );
    const locale = p.locale ?? 'vi';
    if (p.ip) await limit(db, `sso_start_ip:${p.ip}`, 200, 15 * 60);
    const conn = await one<ConnRow>(
      db,
      sql`select ${connCols} from sso_connections c
          where c.id = ${p.connectionId} and c.enabled and exists (select 1 from orgs o where o.id = c.org_id and o.deleted_at is null)`,
    );
    if (!conn) throw loginError('sso_connection_unavailable', locale);
    let authorizationEndpoint: string;
    try {
      authorizationEndpoint = (await oidcDiscover(conn.issuer)).authorization_endpoint;
    } catch (e) {
      throw loginError(oidcReason(e), locale);
    }
    const state = randomToken(32);
    const nonce = randomToken(32);
    const browserBinding = randomToken(32);
    const pkce = pkcePair();
    const stateId = sha256(state);
    const expiresAt = new Date(Date.now() + STATE_TTL_MS);
    await db.execute(
      sql`insert into sso_states (id, connection_id, org_id, nonce_hash, code_verifier_enc, browser_hash, locale, email_hint, expires_at)
          values (${stateId}, ${conn.id}, ${conn.orgId}, ${sha256(nonce)}, ${encryptSecret(pkce.verifier, SECRET_CONTEXT.ssoCodeVerifier(stateId))},
                  ${sha256(browserBinding)}, ${locale}, ${p.emailHint ? normalizeEmail(p.emailHint) : null}, ${expiresAt})`,
    );
    const url = new URL(authorizationEndpoint);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', conn.clientId);
    url.searchParams.set('redirect_uri', redirectUri());
    url.searchParams.set('scope', 'openid email profile');
    url.searchParams.set('state', state);
    url.searchParams.set('nonce', nonce);
    url.searchParams.set('code_challenge', pkce.challenge);
    url.searchParams.set('code_challenge_method', 'S256');
    if (p.emailHint) url.searchParams.set('login_hint', normalizeEmail(p.emailHint));
    if (conn.provider === 'google' && conn.allowedDomains.length === 1 && conn.allowedDomains[0]) {
      url.searchParams.set('hd', conn.allowedDomains[0]);
    }
    if (conn.provider !== 'oidc') url.searchParams.set('prompt', 'select_account');
    return { redirectUrl: url.toString(), browserBinding, expiresAt: expiresAt.toISOString() };
  },

  async completeLogin(db, input): Promise<SsoLoginResult> {
    const p = parse(
      z.object({
        code: z.string().max(4096).optional(),
        state: z.string().max(200).optional(),
        error: z.string().max(200).optional(),
        browserBinding: z.string().max(200).nullable(),
        ip: z.string().max(100).nullish(),
        userAgent: z.string().max(1000).nullish(),
      }),
      input,
    );
    if (p.ip) await limit(db, `sso_callback_ip:${p.ip}`, 200, 15 * 60);
    if (!p.state) throw loginError('sso_state_missing', null);
    // Single use: the state row is deleted whatever happens next.
    const st = await one<{
      connectionId: string;
      orgId: string;
      nonceHash: string;
      codeVerifierEnc: string;
      browserHash: string;
      locale: string;
      expiresAt: Date;
      id: string;
    }>(
      db,
      sql`delete from sso_states where id = ${sha256(p.state)}
          returning id, connection_id as "connectionId", org_id as "orgId", nonce_hash as "nonceHash",
                    code_verifier_enc as "codeVerifierEnc", browser_hash as "browserHash", locale, expires_at as "expiresAt"`,
    );
    if (!st || st.expiresAt.getTime() <= Date.now()) {
      throw loginError('sso_state_invalid', st ? (st.locale === 'en' ? 'en' : 'vi') : null);
    }
    const locale: 'en' | 'vi' = st.locale === 'en' ? 'en' : 'vi';
    const fail = async (
      reason: string,
      extra: { email?: string | null; userId?: string | null } = {},
      forbidden = false,
    ) => {
      await auditLogin(db, {
        orgId: st.orgId,
        userId: extra.userId ?? null,
        label: extra.email ?? '',
        result: 'failed',
        ip: p.ip,
        meta: { reason, connectionId: st.connectionId, ...(extra.email ? { email: extra.email } : {}) },
      });
      return loginError(reason, locale, forbidden ? 'FORBIDDEN' : 'UNAUTHENTICATED');
    };

    if (!p.browserBinding || !safeEqual(sha256(p.browserBinding), st.browserHash))
      throw await fail('sso_browser_mismatch');
    if (p.error) throw await fail(p.error === 'access_denied' ? 'sso_denied' : 'sso_provider_error');
    if (!p.code) throw await fail('sso_code_missing');
    const conn = await one<ConnRow>(
      db,
      sql`select ${connCols} from sso_connections where id = ${st.connectionId} and org_id = ${st.orgId} and enabled`,
    );
    if (!conn) throw await fail('sso_connection_unavailable');

    let claims: Record<string, unknown>;
    try {
      const doc = await oidcDiscover(conn.issuer);
      const { idToken } = await exchangeCode(doc, {
        code: p.code,
        redirectUri: redirectUri(),
        clientId: conn.clientId,
        clientSecret: decryptSecret(conn.clientSecretEnc, SECRET_CONTEXT.ssoClientSecret(conn.id)),
        codeVerifier: decryptSecret(st.codeVerifierEnc, SECRET_CONTEXT.ssoCodeVerifier(st.id)),
      });
      claims = await verifyIdToken(doc, idToken, {
        issuers: acceptedIssuers(conn.provider, conn.issuer),
        clientId: conn.clientId,
        nonceHash: st.nonceHash,
      });
    } catch (e) {
      throw await fail(oidcReason(e));
    }
    if (
      conn.provider === 'microsoft' &&
      conn.tenantId &&
      typeof claims.tid === 'string' &&
      claims.tid !== conn.tenantId
    ) {
      throw await fail('sso_issuer_mismatch');
    }
    const ex = emailFromClaims(conn.provider, claims);
    if (!ex.email || !z.email().safeParse(ex.email).success) throw await fail('sso_email_missing');
    const email = normalizeEmail(ex.email);
    if (!ex.verified) throw await fail('sso_email_unverified', { email });
    const domain = normalizeDomain(email.split('@')[1] ?? '');
    if (!domain || !conn.allowedDomains.includes(domain)) throw await fail('sso_domain_not_allowed', { email }, true);

    type Outcome =
      | { ok: true; userId: string; role: Role; needsMfaSetup: boolean; token: string; joined: string | null }
      | { ok: false; reason: string; userId: string | null };
    const outcome: Outcome = await dbTx(db, async (tx): Promise<Outcome> => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`sso_user:${email}`}))`);
      const verified = await one<{ ok: boolean }>(
        tx,
        sql`select exists(select 1 from sso_domains where org_id = ${conn.orgId} and domain = ${domain} and verified_at is not null) as ok`,
      );
      const domainVerified = !!verified?.ok;
      let user = await one<{ id: string; name: string }>(tx, sql`select id, name from users where email = ${email}`);
      let m = user
        ? await one<{ role: Role; status: string }>(
            tx,
            sql`select role, status from memberships where org_id = ${conn.orgId} and user_id = ${user.id} for update`,
          )
        : undefined;
      let joined: string | null = null;
      if (m?.status === 'suspended') return { ok: false, reason: 'sso_account_suspended', userId: user?.id ?? null };
      if (m?.status === 'invited') {
        if (!domainVerified || !user) return { ok: false, reason: 'sso_invite_pending', userId: user?.id ?? null };
        const accepted = await acceptPendingInviteForUser(tx, conn.orgId, user.id).catch((e) => {
          if (e instanceof AppError) return null;
          throw e;
        });
        if (!accepted) return { ok: false, reason: 'sso_invite_pending', userId: user.id };
        joined = 'invite';
        m = await one<{ role: Role; status: string }>(
          tx,
          sql`select role, status from memberships where org_id = ${conn.orgId} and user_id = ${user.id}`,
        );
      }
      if (!m) {
        if (!conn.jitProvision || !domainVerified)
          return { ok: false, reason: 'sso_not_a_member', userId: user?.id ?? null };
        if (!user) {
          const id = newId('usr');
          const claimName = typeof claims.name === 'string' ? cleanName(claims.name).slice(0, 100) : '';
          await tx.execute(
            sql`insert into users (id, email, name, locale) values (${id}, ${email}, ${claimName || email.split('@')[0] || email}, ${locale})
                on conflict (email) do nothing`,
          );
          user = await one<{ id: string; name: string }>(tx, sql`select id, name from users where email = ${email}`);
          if (!user) throw new AppError('INTERNAL', 'User creation failed');
          await writeAudit(tx, [
            {
              orgId: null,
              actorType: 'user',
              actorId: user.id,
              actorLabel: user.name,
              action: 'auth.signup',
              targetType: 'user',
              targetId: user.id,
              targetLabel: email,
              ip: p.ip ?? null,
              meta: { method: 'sso' },
            },
          ]);
        }
        await tx.execute(
          sql`insert into memberships (org_id, user_id, role, status, last_seen_at, provisioned_by)
              values (${conn.orgId}, ${user.id}, 'member', 'active', now(), 'sso_jit')`,
        );
        await writeAudit(tx, [
          {
            orgId: conn.orgId,
            actorType: 'user',
            actorId: user.id,
            actorLabel: user.name,
            action: 'member.join',
            targetType: 'user',
            targetId: user.id,
            targetLabel: user.name,
            ip: p.ip ?? null,
            meta: { via: 'sso_jit', connectionId: conn.id, role: 'member' },
          },
        ]);
        joined = 'jit';
        m = { role: 'member', status: 'active' };
      }
      if (!user || m.status !== 'active') return { ok: false, reason: 'sso_not_a_member', userId: user?.id ?? null };
      const factors = await one<{ n: number }>(
        tx,
        sql`select ((select count(*) from totp_secrets where user_id = ${user.id} and confirmed_at is not null)
                  + (select count(*) from webauthn_credentials where user_id = ${user.id}))::int as n`,
      );
      const sess = await createSession(tx, {
        userId: user.id,
        mfaPassed: false,
        ip: p.ip,
        userAgent: p.userAgent,
        authMethod: 'sso',
        pinnedOrgId: conn.orgId,
      });
      await tx.execute(sql`update sso_connections set last_login_at = now() where id = ${conn.id}`);
      await writeAudit(tx, [
        {
          orgId: conn.orgId,
          actorType: 'user',
          actorId: user.id,
          actorLabel: user.name,
          action: 'auth.sso_login',
          targetType: 'user',
          targetId: user.id,
          targetLabel: user.name,
          ip: p.ip ?? null,
          meta: { connectionId: conn.id, provider: conn.provider, ...(joined ? { joined } : {}) },
        },
      ]);
      return {
        ok: true,
        userId: user.id,
        role: m.role,
        needsMfaSetup: (factors?.n ?? 0) === 0,
        token: sess.token,
        joined,
      };
    });
    if (!outcome.ok) throw await fail(outcome.reason, { email, userId: outcome.userId }, true);
    const next = `/${locale}/${outcome.role === 'member' ? 'me' : 'app'}`;
    return {
      sessionToken: outcome.token,
      userId: outcome.userId,
      orgId: conn.orgId,
      locale,
      needsMfaSetup: outcome.needsMfaSetup,
      next,
      redirect: `/${locale}/login?mfa=${outcome.needsMfaSetup ? 'setup' : '1'}&next=${encodeURIComponent(next)}`,
    };
  },
};

/** True when the org has at least one enabled SSO connection (SCIM prerequisite, overview setup). */
export async function orgHasSso(db: Db, orgId: string): Promise<boolean> {
  const r = await one<{ ok: boolean }>(
    db,
    sql`select exists(select 1 from sso_connections where org_id = ${orgId} and enabled) as ok`,
  );
  return !!r?.ok;
}

export type { Ctx };
