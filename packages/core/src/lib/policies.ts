import { z } from 'zod';
import type { DeepPartial, OrgPolicies } from '../contracts';
import { AppError } from '../errors';
import { normalizeCidr } from './cidr';
import { sha256 } from './crypto';
import { parse } from './errors';

export const MAX_OFFICE_CIDRS = 100;

/** SPEC §4 default policies. keyFingerprint is derived per org at creation. */
export function defaultPolicies(orgId = ''): OrgPolicies {
  return {
    login: { requireMfa: true, passkey: true, totp: true, sms: false, sessionHours: 12 },
    session: {
      clipboardOut: false,
      clipboardIn: true,
      download: true,
      upload: true,
      print: false,
      watermark: true,
      from: 'anywhere',
      idleLockMinutes: 15,
      selfAddPhysical: true,
      officeCidrs: [],
    },
    remote: { alwaysAsk: true, banner: true, audit: true, vendorSupportUntil: null },
    ai: { employeeAttach: true, maxPerMachine: 1, keepOn: true, blockWeb: true, recordDays: 30 },
    backup: {
      offsite: 'pc_cloud',
      schedule: 'daily_2300',
      keepDaily: 14,
      keepWeekly: 8,
      keepMonthly: 12,
      immutableDays: 30,
      autoFailover: true,
      keyFingerprint: fingerprint(orgId),
    },
    billing: { cloudCapVnd: null, onCap: 'notify' },
  };
}

/** Largest accepted monthly cap (VND). */
export const MAX_CLOUD_CAP_VND = 1_000_000_000_000;

function fingerprint(orgId: string): string {
  const h = sha256(`pc-backup-key:${orgId}`).toUpperCase();
  return `SHA256:${h.slice(0, 4)} ${h.slice(4, 8)} ${h.slice(8, 12)} ${h.slice(12, 16)}`;
}

const policiesSchema = z.strictObject({
  login: z.strictObject({
    requireMfa: z.literal(true),
    passkey: z.boolean(),
    totp: z.boolean(),
    sms: z.boolean(),
    sessionHours: z.union([z.literal(8), z.literal(12), z.literal(24)]),
  }),
  session: z.strictObject({
    clipboardOut: z.boolean(),
    clipboardIn: z.boolean(),
    download: z.boolean(),
    upload: z.boolean(),
    print: z.boolean(),
    watermark: z.boolean(),
    from: z.enum(['anywhere', 'office', 'office_vpn']),
    idleLockMinutes: z.union([z.literal(15), z.literal(30), z.literal(60)]),
    selfAddPhysical: z.boolean(),
    officeCidrs: z.array(z.string().max(64)).max(MAX_OFFICE_CIDRS),
  }),
  remote: z.strictObject({
    alwaysAsk: z.literal(true),
    banner: z.literal(true),
    audit: z.literal(true),
    vendorSupportUntil: z.iso.datetime({ offset: true }).nullable(),
  }),
  ai: z.strictObject({
    employeeAttach: z.boolean(),
    maxPerMachine: z.union([z.literal(1), z.literal(2), z.literal(3)]),
    keepOn: z.boolean(),
    blockWeb: z.literal(true),
    recordDays: z.union([z.literal(0), z.literal(30)]),
  }),
  backup: z.strictObject({
    offsite: z.enum(['pc_cloud', 's3']),
    s3: z
      .strictObject({
        endpoint: z.url().max(300),
        bucket: z.string().min(3).max(63),
        accessKeyId: z.string().min(1).max(128),
        objectLock: z.boolean(),
        /** Server-managed: an encrypted secret access key is stored in org_secrets. */
        secretKeySet: z.boolean().optional(),
      })
      .optional(),
    schedule: z.enum(['daily_2300', 'twice_daily']),
    keepDaily: z.number().int().min(1).max(90),
    keepWeekly: z.number().int().min(0).max(52),
    keepMonthly: z.number().int().min(0).max(120),
    immutableDays: z.union([z.literal(30), z.literal(90)]),
    autoFailover: z.boolean(),
    keyFingerprint: z.string().max(80),
  }),
  billing: z.strictObject({
    cloudCapVnd: z.number().int().min(0).max(MAX_CLOUD_CAP_VND).nullable(),
    onCap: z.enum(['notify', 'stop_new_backups']),
  }),
});

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function deepMerge(base: unknown, patch: unknown): unknown {
  if (!isPlainObject(base) || !isPlainObject(patch)) return patch === undefined ? base : patch;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    out[k] = v === undefined ? base[k] : deepMerge(base[k], v);
  }
  return out;
}

/**
 * Validated policies by org + stored JSON: every page render reads the org row, and the merge + full schema
 * validation cost more than the query itself. Bounded; values are cloned on the way out (callers may mutate).
 */
const policyCache = new Map<string, OrgPolicies>();
const POLICY_CACHE_MAX = 5_000;

/** Stored settings merged over defaults (new keys appear for old orgs). */
export function readPolicies(settings: unknown, orgId: string): OrgPolicies {
  const key = `${orgId}\u0000${JSON.stringify(settings ?? null)}`;
  const hit = policyCache.get(key);
  if (hit) return structuredClone(hit);
  const merged = deepMerge(defaultPolicies(orgId), isPlainObject(settings) ? settings : {});
  const r = policiesSchema.safeParse(merged);
  const value = r.success ? (r.data as OrgPolicies) : defaultPolicies(orgId);
  if (policyCache.size >= POLICY_CACHE_MAX) policyCache.clear();
  policyCache.set(key, structuredClone(value));
  return value;
}

/**
 * Applies a deep-partial patch and validates the full result (VALIDATION on any bad value).
 * `billing` is owner-only and changes only through billing.setCloudCap (`opts.allowBilling`).
 */
export function applyPolicyPatch(
  current: OrgPolicies,
  patch: DeepPartial<OrgPolicies>,
  opts: { allowBilling?: boolean } = {},
): OrgPolicies {
  if (!isPlainObject(patch)) parse(policiesSchema, null);
  if ('billing' in patch && patch.billing !== undefined && !opts.allowBilling) {
    throw new AppError('FORBIDDEN', 'The spending cap is changed in Settings › Billing by the owner', {
      reason: 'billing_owner_only',
      field: 'billing',
    });
  }
  // keyFingerprint and s3.secretKeySet are server-managed; s3.secretAccessKey is handled by orgs.updatePolicies.
  const p = { ...(patch as Record<string, Record<string, unknown> | undefined>) };
  if (p.backup && isPlainObject(p.backup)) {
    const { keyFingerprint: _ignored, ...rest } = p.backup;
    if (isPlainObject(rest.s3)) {
      const { secretKeySet: _s, secretAccessKey: _k, ...s3 } = rest.s3;
      rest.s3 = s3;
    }
    p.backup = rest;
  }
  if (p.session && isPlainObject(p.session) && 'officeCidrs' in p.session) {
    p.session = { ...p.session, officeCidrs: normalizeCidrList(p.session.officeCidrs) };
  }
  const next = parse(policiesSchema, deepMerge(current, p)) as OrgPolicies;
  if (current.backup.s3?.secretKeySet && next.backup.s3) next.backup.s3.secretKeySet = true;
  if (next.session.from !== 'anywhere' && next.session.officeCidrs.length === 0) {
    throw new AppError('VALIDATION', 'Add at least one office network before restricting access to it', {
      reason: 'office_cidrs_required',
      field: 'session.officeCidrs',
    });
  }
  return next;
}

/** Validates + canonicalises office networks (IPv4/IPv6 CIDR or single address). VALIDATION on bad entries. */
export function normalizeCidrList(input: unknown): string[] {
  if (!Array.isArray(input)) {
    throw new AppError('VALIDATION', 'Office networks must be a list', {
      reason: 'invalid_cidr',
      field: 'session.officeCidrs',
    });
  }
  if (input.length > MAX_OFFICE_CIDRS) {
    throw new AppError('VALIDATION', `At most ${MAX_OFFICE_CIDRS} office networks`, {
      reason: 'too_many_cidrs',
      field: 'session.officeCidrs',
    });
  }
  const out: string[] = [];
  const invalid: { index: number; value: string }[] = [];
  input.forEach((v, index) => {
    const c = typeof v === 'string' ? normalizeCidr(v) : null;
    if (!c) invalid.push({ index, value: typeof v === 'string' ? v.slice(0, 64) : String(v) });
    else if (!out.includes(c)) out.push(c);
  });
  if (invalid.length) {
    throw new AppError('VALIDATION', 'Use IPv4 or IPv6 networks such as 203.0.113.0/24 or 2001:db8::/48', {
      reason: 'invalid_cidr',
      field: 'session.officeCidrs',
      invalid,
    });
  }
  return out;
}

/** Lists dotted keys whose values differ (for audit meta). */
export function diffKeys(a: unknown, b: unknown, prefix = ''): string[] {
  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    return [...keys].flatMap((k) => diffKeys(a[k], b[k], prefix ? `${prefix}.${k}` : k));
  }
  return JSON.stringify(a) === JSON.stringify(b) ? [] : [prefix];
}
