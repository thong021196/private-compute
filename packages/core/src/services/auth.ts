import {
  type AuthenticationResponseJSON,
  generateAuthenticationOptions,
  generateRegistrationOptions,
  type RegistrationResponseJSON,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import { sql } from 'drizzle-orm';
import { generateSecret, generateURI, verify as verifyOtp } from 'otplib';
import { z } from 'zod';
import type { AuthService, Ctx, OrgPolicies, Role } from '../contracts';
import type { Db } from '../db';
import { AppError } from '../errors';
import { newId } from '../ids';
import { ipInCidrs } from '../lib/cidr';
import { CODE_ALPHABET, randomDigits, randomFrom, randomToken, safeEqual, sha256 } from '../lib/crypto';
import { type CachedCtx, ctxCacheGeneration, getCachedCtx, invalidateCtx, putCachedCtx } from '../lib/ctx-cache';
import { env } from '../lib/env';
import { parse } from '../lib/errors';
import { MAIL, queueEmail } from '../lib/mail';
import { readPolicies } from '../lib/policies';
import { limit, resetLimit } from '../lib/rate-limit';
import { encryptSecret, openSecret, SECRET_CONTEXT } from '../lib/secret-box';
import { one, rows } from '../lib/sql';
import { cleanName, normalizeEmail } from '../lib/text';
import { dbTx } from '../lib/tx';
import { writeAudit } from './audit';

const EMAIL_CODE_TTL_MS = 10 * 60_000;
const EMAIL_CODE_MAX_PER_WINDOW = 5;
const EMAIL_CODE_WINDOW_SEC = 15 * 60;
const EMAIL_CODE_MAX_ATTEMPTS = 5;
/** Emails can arrive late or out of order, so this many of the latest codes stay usable until they expire. */
const EMAIL_CODE_LIVE = 3;
const PRE_MFA_SESSION_MS = 15 * 60_000;
const CHALLENGE_TTL_MS = 5 * 60_000;
const MFA_ATTEMPTS = 10; // per user per 15 minutes
const MFA_WINDOW_SEC = 15 * 60;
const LAST_SEEN_THROTTLE_SEC = 300;
const ROTATION_GRACE_SEC = 60;

const emailSchema = z.email().max(254);

export const SESSION_COOKIE = 'pc_session';

export interface SessionRow {
  id: string;
  userId: string;
  orgId: string | null;
  mfaPassed: boolean;
  expiresAt: Date;
  authMethod: 'email' | 'passkey' | 'sso';
  pinnedOrgId: string | null;
}

export type AuthMethod = SessionRow['authMethod'];

const validToken = (token: unknown): token is string =>
  typeof token === 'string' && token.length > 0 && token.length <= 200;

async function sessionRow(db: Db, token: string): Promise<SessionRow | undefined> {
  if (!validToken(token)) return undefined;
  return one<SessionRow>(
    db,
    sql`select id, user_id as "userId", org_id as "orgId", mfa_passed as "mfaPassed", expires_at as "expiresAt",
               auth_method as "authMethod", pinned_org_id as "pinnedOrgId"
        from sessions where id = ${sha256(token)} and expires_at > now()`,
  );
}

async function requireSession(db: Db, token: string): Promise<SessionRow> {
  const s = await sessionRow(db, token);
  if (!s) throw new AppError('UNAUTHENTICATED', 'Session missing or expired');
  return s;
}

async function userFactors(db: Db, userId: string): Promise<{ totp: boolean; passkeys: number }> {
  const r = await one<{ totp: boolean; passkeys: number }>(
    db,
    sql`select exists(select 1 from totp_secrets t where t.user_id = ${userId} and t.confirmed_at is not null) as totp,
               (select count(*)::int from webauthn_credentials w where w.user_id = ${userId}) as passkeys`,
  );
  return r ?? { totp: false, passkeys: 0 };
}

async function defaultOrgFor(db: Db, userId: string): Promise<string | null> {
  const r = await one<{ orgId: string }>(
    db,
    sql`select m.org_id as "orgId" from memberships m join orgs o on o.id = m.org_id
        where m.user_id = ${userId} and m.status = 'active' and o.deleted_at is null
        order by m.last_seen_at desc nulls last, m.created_at asc limit 1`,
  );
  return r?.orgId ?? null;
}

async function sessionHoursFor(db: Db, orgId: string | null): Promise<number> {
  if (!orgId) return 12;
  const r = await one<{ settings: unknown }>(db, sql`select settings from orgs where id = ${orgId}`);
  return r ? readPolicies(r.settings, orgId).login.sessionHours : 12;
}

export async function createSession(
  db: Db,
  input: {
    userId: string;
    mfaPassed: boolean;
    ip?: string | null;
    userAgent?: string | null;
    authMethod?: AuthMethod;
    /** SSO: the session is pinned to this org (switchOrg refuses others). */
    pinnedOrgId?: string | null;
  },
): Promise<{ token: string; orgId: string | null }> {
  const token = randomToken(32);
  const orgId = input.pinnedOrgId ?? (await defaultOrgFor(db, input.userId));
  const ms = input.mfaPassed ? (await sessionHoursFor(db, orgId)) * 3_600_000 : PRE_MFA_SESSION_MS;
  await db.execute(
    sql`insert into sessions (id, user_id, org_id, mfa_passed, ip, user_agent, expires_at, auth_method, pinned_org_id)
        values (${sha256(token)}, ${input.userId}, ${orgId}, ${input.mfaPassed}, ${input.ip ?? null},
                ${input.userAgent ? input.userAgent.slice(0, 300) : null}, ${new Date(Date.now() + ms)},
                ${input.authMethod ?? 'email'}, ${input.pinnedOrgId ?? null})`,
  );
  return { token, orgId };
}

/** Replaces a session id in place (same transaction as the privilege change). Returns the new cookie token. */
async function rotateSessionId(db: Db, sessionId: string): Promise<string> {
  const token = randomToken(32);
  const r = await one<{ id: string }>(
    db,
    sql`update sessions set id = ${sha256(token)}, rotate_required = false where id = ${sessionId} returning id`,
  );
  if (!r) throw new AppError('UNAUTHENTICATED', 'Session missing or expired');
  invalidateCtx({ sid: sessionId });
  return token;
}

/** Reads a TOTP seed (encrypted at rest); legacy plaintext / old-key rows are re-encrypted on the way. */
async function readTotpSecret(db: Db, userId: string, stored: string): Promise<string> {
  let opened: { plaintext: string; rewrap: string | null };
  try {
    opened = openSecret(stored, SECRET_CONTEXT.totp(userId));
  } catch (e) {
    // Wrong / missing DATA_ENC_KEY for this database. Never log the value itself.
    console.error(
      `[pc/core] TOTP secret of ${userId} cannot be decrypted (${(e as Error).message}); check DATA_ENC_KEY`,
    );
    throw new AppError('INTERNAL', 'Stored authenticator secret cannot be read', { reason: 'secret_key_mismatch' });
  }
  const { plaintext, rewrap } = opened;
  if (rewrap) {
    await db.execute(sql`update totp_secrets set secret = ${rewrap} where user_id = ${userId} and secret = ${stored}`);
  }
  return plaintext;
}

function networkStatus(
  from: string | null,
  cidrs: unknown,
  ip: string | null | undefined,
): { from: OrgPolicies['session']['from']; allowed: boolean } {
  const f: OrgPolicies['session']['from'] = from === 'office' || from === 'office_vpn' ? from : 'anywhere';
  if (f === 'anywhere') return { from: f, allowed: true };
  const list = Array.isArray(cidrs) ? cidrs.filter((c): c is string => typeof c === 'string') : [];
  return { from: f, allowed: ipInCidrs(ip, list) };
}

/** Request context from a (possibly cached) session row; the network check uses this request's IP. */
function ctxFromCached(db: Db, c: CachedCtx, ip: string | null | undefined): Ctx {
  return {
    db,
    actor: { type: 'user', userId: c.userId, orgId: c.orgId, role: c.role, label: c.label },
    ip: ip ?? null,
    network: networkStatus(c.netFrom, c.netCidrs, ip),
    sessionId: c.sid,
    ...(c.rotate ? { sessionRotationDue: true } : {}),
  };
}

/** Marks the session MFA-complete and extends it to the org's session length. */
async function passMfa(db: Db, s: SessionRow, method: string, ip?: string | null): Promise<void> {
  const hours = await sessionHoursFor(db, s.orgId);
  await db.execute(
    sql`update sessions set mfa_passed = true, expires_at = ${new Date(Date.now() + hours * 3_600_000)} where id = ${s.id}`,
  );
  const u = await one<{ name: string }>(db, sql`select name from users where id = ${s.userId}`);
  await writeAudit(db, [
    {
      orgId: s.orgId,
      actorType: 'user',
      actorId: s.userId,
      actorLabel: u?.name ?? '',
      action: 'auth.login',
      targetType: 'user',
      targetId: s.userId,
      targetLabel: u?.name ?? '',
      ip: ip ?? null,
      meta: { method },
    },
  ]);
}

async function auditMfaEnrol(db: Db, s: SessionRow, method: 'totp' | 'passkey'): Promise<void> {
  const u = await one<{ name: string }>(db, sql`select name from users where id = ${s.userId}`);
  await writeAudit(db, [
    {
      orgId: s.orgId,
      actorType: 'user',
      actorId: s.userId,
      actorLabel: u?.name ?? '',
      action: 'auth.mfa_enrol',
      targetType: 'user',
      targetId: s.userId,
      targetLabel: u?.name ?? '',
      meta: { method },
    },
  ]);
}

function newRecoveryCodes(): string[] {
  return Array.from({ length: 10 }, () => `${randomFrom(CODE_ALPHABET, 4)}-${randomFrom(CODE_ALPHABET, 4)}`);
}
const normRecovery = (c: string): string => c.toUpperCase().replace(/[^0-9A-Z]/g, '');

async function replaceRecoveryCodes(db: Db, userId: string): Promise<string[]> {
  const codes = newRecoveryCodes();
  await db.execute(sql`delete from recovery_codes where user_id = ${userId} and used_at is null`);
  await db.execute(
    sql`insert into recovery_codes (id, user_id, code_hash) values ${sql.join(
      codes.map((c) => sql`(${newId('rcv')}, ${userId}, ${sha256(normRecovery(c))})`),
      sql`, `,
    )}`,
  );
  return codes;
}

/** A user who already has a factor must have passed MFA in this session before adding another. */
async function assertMayEnrol(db: Db, s: SessionRow): Promise<void> {
  const f = await userFactors(db, s.userId);
  if ((f.totp || f.passkeys > 0) && !s.mfaPassed)
    throw new AppError('MFA_REQUIRED', 'Verify your existing factor first');
}

const b64urlToBytes = (s: string) => Uint8Array.from(Buffer.from(s, 'base64url'));

/** RFC 6238 time step of a successful verification (30 s periods). */
const stepOf = (r: object): number => {
  const x = r as { epoch?: number; timeStep?: number };
  return typeof x.timeStep === 'number' ? x.timeStep : Math.floor((x.epoch ?? Date.now() / 1000) / 30);
};

async function takeChallenge(
  db: Db,
  where: { kind: 'register'; userId: string } | { kind: 'login'; email: string },
): Promise<string> {
  const r = await one<{ challenge: string }>(
    db,
    where.kind === 'register'
      ? sql`delete from webauthn_challenges where id = (
              select id from webauthn_challenges where kind = 'register' and user_id = ${where.userId} and expires_at > now()
              order by created_at desc limit 1) returning challenge`
      : sql`delete from webauthn_challenges where id = (
              select id from webauthn_challenges where kind = 'login' and email = ${where.email} and expires_at > now()
              order by created_at desc limit 1) returning challenge`,
  );
  if (!r) throw new AppError('VALIDATION', 'Passkey challenge expired, try again', { reason: 'challenge_expired' });
  return r.challenge;
}

export const auth: AuthService = {
  async requestEmailCode(db, input) {
    const p = parse(
      z.object({ email: emailSchema, purpose: z.enum(['signup', 'login']), ip: z.string().max(100).optional() }),
      input,
    );
    const email = normalizeEmail(p.email);
    if (p.ip) await limit(db, `email_code_ip:${p.ip}`, 30, EMAIL_CODE_WINDOW_SEC);
    if (!env.maySignUp(email)) {
      // The same answer whether or not the address has an account, so nobody can probe who is registered.
      if (p.purpose === 'signup') throw new AppError('FORBIDDEN', 'Sign-up is closed', { reason: 'signup_closed' });
      if (!(await one(db, sql`select 1 from users where email = ${email}`))) return { sent: true };
    }
    const code = randomDigits(6);
    const id = newId('ecd');
    await dbTx(db, async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`email_code:${email}`}))`);
      const recent = await one<{ n: number }>(
        tx,
        sql`select count(*)::int as n from email_codes where email = ${email} and created_at > now() - make_interval(secs => ${EMAIL_CODE_WINDOW_SEC})`,
      );
      if ((recent?.n ?? 0) >= EMAIL_CODE_MAX_PER_WINDOW) {
        throw new AppError('RATE_LIMITED', 'Too many codes requested, try again later', {
          retryAfterSec: EMAIL_CODE_WINDOW_SEC,
        });
      }
      await tx.execute(
        sql`insert into email_codes (id, email, code_hash, purpose, expires_at)
            values (${id}, ${email}, ${sha256(`${id}:${code}`)}, ${p.purpose}, ${new Date(Date.now() + EMAIL_CODE_TTL_MS)})`,
      );
      const u = await one<{ locale: string }>(tx, sql`select locale from users where email = ${email}`);
      const m = MAIL.emailCode(u?.locale ?? 'vi', code);
      await queueEmail(tx, {
        to: email,
        ...m,
        meta: { kind: 'email_code', purpose: p.purpose, ...(env.isProduction ? {} : { code }) },
      });
    });
    return { sent: true };
  },

  async verifyEmailCode(db, input) {
    const p = parse(
      z.object({
        email: emailSchema,
        code: z
          .string()
          .trim()
          .regex(/^\d{6}$/),
        name: z.string().max(100).optional(),
        locale: z.enum(['en', 'vi']).optional(),
        ip: z.string().max(100).optional(),
        userAgent: z.string().max(1000).optional(),
      }),
      input,
    );
    const email = normalizeEmail(p.email);
    if (p.ip) await limit(db, `verify_ip:${p.ip}`, 60, EMAIL_CODE_WINDOW_SEC);
    const live = await rows<{ id: string; codeHash: string }>(
      db,
      sql`select id, code_hash as "codeHash" from email_codes
          where email = ${email} and consumed_at is null and expires_at > now()
          order by created_at desc limit ${EMAIL_CODE_LIVE}`,
    );
    const newest = live[0];
    if (!newest) {
      throw new AppError('VALIDATION', 'Code is invalid or expired', { reason: 'code_expired' });
    }
    // Count the attempt first (committed even if verification fails), on the newest code: all live codes share it.
    const att = await one<{ attempts: number }>(
      db,
      sql`update email_codes set attempts = attempts + 1 where id = ${newest.id} and attempts < ${EMAIL_CODE_MAX_ATTEMPTS} returning attempts`,
    );
    if (!att) throw new AppError('RATE_LIMITED', 'Too many attempts, request a new code', { reason: 'code_attempts' });
    const match = live.find((c) => safeEqual(sha256(`${c.id}:${p.code}`), c.codeHash));
    if (!match) {
      throw new AppError('VALIDATION', 'Code is invalid or expired', {
        reason: 'code_invalid',
        attemptsLeft: EMAIL_CODE_MAX_ATTEMPTS - att.attempts,
      });
    }
    // One success uses up every code sent to this address.
    const consumed = await rows<{ id: string }>(
      db,
      sql`update email_codes set consumed_at = now() where email = ${email} and consumed_at is null returning id`,
    );
    if (!consumed.some((c) => c.id === match.id))
      throw new AppError('VALIDATION', 'Code is invalid or expired', { reason: 'code_used' });

    return dbTx(db, async (tx) => {
      let user = await one<{ id: string }>(tx, sql`select id from users where email = ${email}`);
      let isNew = false;
      const name = p.name ? cleanName(p.name) : '';
      if (!user) {
        isNew = true;
        const id = newId('usr');
        await tx.execute(
          sql`insert into users (id, email, name, locale) values (${id}, ${email}, ${name || email.split('@')[0] || email}, ${p.locale ?? 'vi'})
              on conflict (email) do nothing`,
        );
        user = await one<{ id: string }>(tx, sql`select id from users where email = ${email}`);
        if (!user) throw new AppError('INTERNAL', 'User creation failed');
        await writeAudit(tx, [
          {
            orgId: null,
            actorType: 'user',
            actorId: user.id,
            actorLabel: name || email,
            action: 'auth.signup',
            targetType: 'user',
            targetId: user.id,
            targetLabel: email,
            ip: p.ip ?? null,
          },
        ]);
      }
      const f = await userFactors(tx, user.id);
      const needsMfaSetup = !f.totp && f.passkeys === 0;
      if (!isNew && name && needsMfaSetup) {
        // Invited users name themselves on first sign-in.
        await tx.execute(sql`update users set name = ${name} where id = ${user.id}`);
      }
      const s = await createSession(tx, { userId: user.id, mfaPassed: false, ip: p.ip, userAgent: p.userAgent });
      return { sessionToken: s.token, userId: user.id, isNew, needsMfaSetup };
    });
  },

  async beginTotpSetup(db, userId) {
    const u = await one<{ email: string }>(db, sql`select email from users where id = ${userId}`);
    if (!u) throw new AppError('NOT_FOUND', 'User not found');
    const existing = await one<{ confirmed: boolean }>(
      db,
      sql`select confirmed_at is not null as confirmed from totp_secrets where user_id = ${userId}`,
    );
    if (existing?.confirmed)
      throw new AppError('CONFLICT', 'Authenticator app already enabled', { reason: 'totp_enabled' });
    const secret = generateSecret();
    const stored = encryptSecret(secret, SECRET_CONTEXT.totp(userId));
    await db.execute(
      sql`insert into totp_secrets (user_id, secret) values (${userId}, ${stored})
          on conflict (user_id) do update set secret = excluded.secret, confirmed_at = null, last_step = 0`,
    );
    return { secret, otpauthUrl: generateURI({ issuer: env.rpName, label: u.email, secret }) };
  },

  async confirmTotp(db, sessionToken, code, opts) {
    const s = await requireSession(db, sessionToken);
    await assertMayEnrol(db, s);
    await limit(db, `mfa:${s.userId}`, MFA_ATTEMPTS, MFA_WINDOW_SEC);
    const row = await one<{ secret: string }>(
      db,
      sql`select secret from totp_secrets where user_id = ${s.userId} and confirmed_at is null`,
    );
    if (!row) throw new AppError('VALIDATION', 'Start authenticator setup first', { reason: 'no_pending_setup' });
    const secret = await readTotpSecret(db, s.userId, row.secret);
    const res = await verifyOtp({ secret, token: String(code ?? '').trim(), epochTolerance: 30 }).catch(() => ({
      valid: false as const,
    }));
    if (!res.valid) throw new AppError('VALIDATION', 'Code is invalid', { reason: 'code_invalid' });
    const out = await dbTx(db, async (tx) => {
      const upd = await one<{ userId: string }>(
        tx,
        sql`update totp_secrets set confirmed_at = now(), last_step = ${stepOf(res)}
            where user_id = ${s.userId} and confirmed_at is null returning user_id as "userId"`,
      );
      if (!upd) throw new AppError('CONFLICT', 'Authenticator app already enabled', { reason: 'totp_enabled' });
      const c = await replaceRecoveryCodes(tx, s.userId);
      await auditMfaEnrol(tx, s, 'totp');
      await passMfa(tx, s, 'totp_setup');
      const rotated = opts?.rotate ? await rotateSessionId(tx, s.id) : undefined;
      return { recoveryCodes: c, ...(rotated ? { sessionToken: rotated } : {}) };
    });
    await resetLimit(db, `mfa:${s.userId}`);
    return out;
  },

  async verifyTotp(db, sessionToken, code, opts) {
    const s = await requireSession(db, sessionToken);
    await limit(db, `mfa:${s.userId}`, MFA_ATTEMPTS, MFA_WINDOW_SEC);
    const row = await one<{ secret: string; lastStep: number }>(
      db,
      sql`select secret, last_step as "lastStep" from totp_secrets where user_id = ${s.userId} and confirmed_at is not null`,
    );
    if (!row) throw new AppError('VALIDATION', 'Authenticator app is not enabled', { reason: 'totp_not_enabled' });
    const secret = await readTotpSecret(db, s.userId, row.secret);
    const res = await verifyOtp({
      secret,
      token: String(code ?? '').trim(),
      epochTolerance: 30,
      afterTimeStep: Number(row.lastStep) || undefined,
    }).catch(() => ({ valid: false as const }));
    if (!res.valid) throw new AppError('VALIDATION', 'Code is invalid', { reason: 'code_invalid' });
    const rotated = await dbTx(db, async (tx) => {
      const ok = await one<{ u: string }>(
        tx,
        sql`update totp_secrets set last_step = ${stepOf(res)} where user_id = ${s.userId} and last_step < ${stepOf(res)} returning user_id as u`,
      );
      if (!ok) throw new AppError('VALIDATION', 'Code already used', { reason: 'code_replayed' });
      await passMfa(tx, s, 'totp', null);
      return opts?.rotate ? await rotateSessionId(tx, s.id) : undefined;
    });
    await resetLimit(db, `mfa:${s.userId}`);
    return rotated ? { ok: true, sessionToken: rotated } : { ok: true };
  },

  async useRecoveryCode(db, sessionToken, code, opts) {
    const s = await requireSession(db, sessionToken);
    await limit(db, `mfa:${s.userId}`, MFA_ATTEMPTS, MFA_WINDOW_SEC);
    const wanted = sha256(normRecovery(String(code ?? '')));
    const candidates = await rows<{ id: string; codeHash: string }>(
      db,
      sql`select id, code_hash as "codeHash" from recovery_codes where user_id = ${s.userId} and used_at is null`,
    );
    let match: string | null = null;
    for (const c of candidates) if (safeEqual(c.codeHash, wanted)) match = c.id;
    if (!match) throw new AppError('VALIDATION', 'Recovery code is invalid', { reason: 'code_invalid' });
    const rotated = await dbTx(db, async (tx) => {
      const used = await one<{ id: string }>(
        tx,
        sql`update recovery_codes set used_at = now() where id = ${match} and used_at is null returning id`,
      );
      if (!used) throw new AppError('VALIDATION', 'Recovery code is invalid', { reason: 'code_used' });
      await passMfa(tx, s, 'recovery_code');
      return opts?.rotate ? await rotateSessionId(tx, s.id) : undefined;
    });
    await resetLimit(db, `mfa:${s.userId}`);
    return rotated ? { ok: true, sessionToken: rotated } : { ok: true };
  },

  async passkeyRegistrationOptions(db, userId, rpId, _origin) {
    const u = await one<{ email: string; name: string }>(db, sql`select email, name from users where id = ${userId}`);
    if (!u) throw new AppError('NOT_FOUND', 'User not found');
    const creds = await rows<{ id: string; transports: string[] }>(
      db,
      sql`select id, transports from webauthn_credentials where user_id = ${userId}`,
    );
    const options = await generateRegistrationOptions({
      rpName: env.rpName,
      rpID: rpId,
      userName: u.email,
      userDisplayName: u.name,
      userID: new TextEncoder().encode(userId),
      attestationType: 'none',
      excludeCredentials: creds.map((c) => ({ id: c.id, transports: c.transports })),
      authenticatorSelection: { residentKey: 'preferred', userVerification: 'preferred' },
      timeout: CHALLENGE_TTL_MS,
    });
    await db.execute(
      sql`insert into webauthn_challenges (id, kind, user_id, challenge, expires_at)
          values (${newId('wch')}, 'register', ${userId}, ${options.challenge}, ${new Date(Date.now() + CHALLENGE_TTL_MS)})`,
    );
    return options;
  },

  async passkeyRegistrationVerify(db, sessionToken, response, rpId, origin, opts) {
    const s = await requireSession(db, sessionToken);
    await assertMayEnrol(db, s);
    await limit(db, `passkey_reg:${s.userId}`, MFA_ATTEMPTS, MFA_WINDOW_SEC);
    const challenge = await takeChallenge(db, { kind: 'register', userId: s.userId });
    let verified: Awaited<ReturnType<typeof verifyRegistrationResponse>>;
    try {
      verified = await verifyRegistrationResponse({
        response: response as RegistrationResponseJSON,
        expectedChallenge: challenge,
        expectedOrigin: origin,
        expectedRPID: rpId,
        requireUserVerification: false,
      });
    } catch {
      throw new AppError('VALIDATION', 'Passkey could not be verified', { reason: 'passkey_invalid' });
    }
    if (!verified.verified)
      throw new AppError('VALIDATION', 'Passkey could not be verified', { reason: 'passkey_invalid' });
    const cred = verified.registrationInfo.credential;
    const out = await dbTx(db, async (tx) => {
      await tx.execute(
        sql`insert into webauthn_credentials (id, user_id, public_key, counter, transports)
            values (${cred.id}, ${s.userId}, ${Buffer.from(cred.publicKey).toString('base64url')}, ${cred.counter},
                    ${JSON.stringify(cred.transports ?? [])}::jsonb)
            on conflict (id) do nothing`,
      );
      const left = await one<{ n: number }>(
        tx,
        sql`select count(*)::int as n from recovery_codes where user_id = ${s.userId} and used_at is null`,
      );
      const codes = (left?.n ?? 0) === 0 ? await replaceRecoveryCodes(tx, s.userId) : [];
      await auditMfaEnrol(tx, s, 'passkey');
      if (!s.mfaPassed) await passMfa(tx, s, 'passkey_setup');
      const rotated = opts?.rotate && !s.mfaPassed ? await rotateSessionId(tx, s.id) : undefined;
      return { codes, rotated };
    });
    return out.rotated
      ? { ok: true, recoveryCodes: out.codes, sessionToken: out.rotated }
      : { ok: true, recoveryCodes: out.codes };
  },

  async passkeyAuthOptions(db, email, rpId) {
    const e = normalizeEmail(parse(emailSchema, email));
    await limit(db, `passkey_opts:${e}`, 30, MFA_WINDOW_SEC);
    const creds = await rows<{ id: string; transports: string[] }>(
      db,
      sql`select w.id, w.transports from webauthn_credentials w join users u on u.id = w.user_id where u.email = ${e}`,
    );
    const options = await generateAuthenticationOptions({
      rpID: rpId,
      allowCredentials: creds.map((c) => ({ id: c.id, transports: c.transports })),
      userVerification: 'preferred',
      timeout: CHALLENGE_TTL_MS,
    });
    await db.execute(
      sql`insert into webauthn_challenges (id, kind, email, challenge, expires_at)
          values (${newId('wch')}, 'login', ${e}, ${options.challenge}, ${new Date(Date.now() + CHALLENGE_TTL_MS)})`,
    );
    return options;
  },

  async passkeyAuthVerify(db, email, response, rpId, origin, meta) {
    const e = normalizeEmail(parse(emailSchema, email));
    await limit(db, `passkey_auth:${e}`, MFA_ATTEMPTS, MFA_WINDOW_SEC);
    const challenge = await takeChallenge(db, { kind: 'login', email: e });
    const resp = response as AuthenticationResponseJSON;
    const cred = await one<{ id: string; userId: string; publicKey: string; counter: number; transports: string[] }>(
      db,
      sql`select w.id, w.user_id as "userId", w.public_key as "publicKey", w.counter, w.transports
          from webauthn_credentials w join users u on u.id = w.user_id
          where u.email = ${e} and w.id = ${typeof resp?.id === 'string' ? resp.id : ''}`,
    );
    if (!cred) throw new AppError('UNAUTHENTICATED', 'Passkey not recognised');
    let result: Awaited<ReturnType<typeof verifyAuthenticationResponse>>;
    try {
      result = await verifyAuthenticationResponse({
        response: resp,
        expectedChallenge: challenge,
        expectedOrigin: origin,
        expectedRPID: rpId,
        credential: {
          id: cred.id,
          publicKey: b64urlToBytes(cred.publicKey),
          counter: cred.counter,
          transports: cred.transports,
        },
        requireUserVerification: false,
      });
    } catch {
      throw new AppError('UNAUTHENTICATED', 'Passkey could not be verified');
    }
    if (!result.verified) throw new AppError('UNAUTHENTICATED', 'Passkey could not be verified');
    return dbTx(db, async (tx) => {
      await tx.execute(
        sql`update webauthn_credentials set counter = ${result.authenticationInfo.newCounter} where id = ${cred.id}`,
      );
      const sess = await createSession(tx, {
        userId: cred.userId,
        mfaPassed: true,
        ip: meta.ip,
        userAgent: meta.userAgent,
        authMethod: 'passkey',
      });
      const u = await one<{ name: string }>(tx, sql`select name from users where id = ${cred.userId}`);
      await writeAudit(tx, [
        {
          orgId: sess.orgId,
          actorType: 'user',
          actorId: cred.userId,
          actorLabel: u?.name ?? '',
          action: 'auth.login',
          targetType: 'user',
          targetId: cred.userId,
          targetLabel: u?.name ?? '',
          ip: meta.ip ?? null,
          meta: { method: 'passkey' },
        },
      ]);
      await resetLimit(tx, `passkey_auth:${e}`);
      return { sessionToken: sess.token, userId: cred.userId };
    });
  },

  async getSession(db, sessionToken) {
    // A context cached for this session (MFA passed, live, ≤ 5 s old, invalidated like ctxFromSession) answers too.
    const cached = validToken(sessionToken) ? getCachedCtx(db, sha256(sessionToken)) : null;
    if (cached) {
      return {
        userId: cached.userId,
        orgId: cached.orgId,
        mfaPassed: true,
        expiresAt: new Date(cached.sessionExpiresAt),
      };
    }
    const s = await sessionRow(db, sessionToken);
    return s ? { userId: s.userId, orgId: s.orgId, mfaPassed: s.mfaPassed, expiresAt: s.expiresAt } : null;
  },

  async switchOrg(db, sessionToken, orgId, opts) {
    const s = await requireSession(db, sessionToken);
    if (!s.mfaPassed) throw new AppError('MFA_REQUIRED', 'Complete two-step sign-in first');
    if (s.pinnedOrgId && s.pinnedOrgId !== orgId) {
      throw new AppError('FORBIDDEN', 'This sign-in only covers the organisation of your company account', {
        reason: 'sso_session_pinned',
      });
    }
    const m = await one<{ name: string }>(
      db,
      sql`select o.name from memberships m join orgs o on o.id = m.org_id
          where m.user_id = ${s.userId} and m.org_id = ${String(orgId ?? '')} and m.status = 'active' and o.deleted_at is null`,
    );
    if (!m) throw new AppError('NOT_FOUND', 'Organisation not found');
    return dbTx(db, async (tx) => {
      await tx.execute(sql`update sessions set org_id = ${orgId} where id = ${s.id}`);
      invalidateCtx({ sid: s.id });
      await tx.execute(
        sql`update memberships set last_seen_at = now() where org_id = ${orgId} and user_id = ${s.userId}`,
      );
      const u = await one<{ name: string }>(tx, sql`select name from users where id = ${s.userId}`);
      // Creating an organisation already signs this session in to it: nothing changed, nothing to log.
      if (s.orgId !== orgId)
        await writeAudit(tx, [
          {
            orgId,
            actorType: 'user',
            actorId: s.userId,
            actorLabel: u?.name ?? '',
            action: 'auth.switch_org',
            targetType: 'org',
            targetId: orgId,
            targetLabel: m.name,
            meta: { from: s.orgId },
          },
        ]);
      return opts?.rotate ? { sessionToken: await rotateSessionId(tx, s.id) } : {};
    });
  },

  async logout(db, sessionToken) {
    if (!validToken(sessionToken)) return;
    invalidateCtx({ sid: sha256(sessionToken) });
    await dbTx(db, async (tx) => {
      const gone = await one<{ userId: string; orgId: string | null; name: string }>(
        tx,
        sql`with d as (delete from sessions where id = ${sha256(sessionToken)} returning user_id, org_id)
            select d.user_id as "userId", d.org_id as "orgId", u.name from d join users u on u.id = d.user_id`,
      );
      if (gone) {
        await writeAudit(tx, [
          {
            orgId: gone.orgId,
            actorType: 'user',
            actorId: gone.userId,
            actorLabel: gone.name,
            action: 'auth.logout',
            targetType: 'user',
            targetId: gone.userId,
            targetLabel: gone.name,
          },
        ]);
      }
    });
    invalidateCtx({ sid: sha256(sessionToken) });
  },

  async ctxFromSession(db, sessionToken, ip) {
    if (!validToken(sessionToken)) {
      throw new AppError('UNAUTHENTICATED', 'Sign in required');
    }
    const sid = sha256(sessionToken);
    // Web servers cache the resolved session for ≤ 5 s (lib/ctx-cache.ts: explicit + LISTEN-based invalidation).
    const cached = getCachedCtx(db, sid);
    if (cached) return ctxFromCached(db, cached, ip);
    const generation = ctxCacheGeneration();
    const r = await one<{
      userId: string;
      orgId: string | null;
      mfaPassed: boolean;
      name: string;
      role: Role | null;
      status: string | null;
      deletedAt: Date | null;
      stale: boolean | null;
      rotate: boolean;
      netFrom: string | null;
      netCidrs: unknown;
      expiresAt: Date;
    }>(
      db,
      sql`select s.user_id as "userId", s.org_id as "orgId", s.mfa_passed as "mfaPassed", u.name,
                 m.role, m.status, o.deleted_at as "deletedAt", s.rotate_required as rotate,
                 o.settings->'session'->>'from' as "netFrom", o.settings->'session'->'officeCidrs' as "netCidrs",
                 (m.last_seen_at is null or m.last_seen_at < now() - make_interval(secs => ${LAST_SEEN_THROTTLE_SEC})) as stale,
                 s.expires_at as "expiresAt"
          from sessions s
          join users u on u.id = s.user_id
          left join memberships m on m.org_id = s.org_id and m.user_id = s.user_id
          left join orgs o on o.id = s.org_id
          where s.id = ${sid} and s.expires_at > now()`,
    );
    if (!r) throw new AppError('UNAUTHENTICATED', 'Sign in required');
    if (!r.mfaPassed) throw new AppError('MFA_REQUIRED', 'Complete two-step sign-in first');
    if (!r.orgId || !r.role || r.status !== 'active' || r.deletedAt) {
      throw new AppError('FORBIDDEN', 'No active organisation for this session', { reason: 'no_active_org' });
    }
    if (r.stale) {
      await db.execute(
        sql`update memberships set last_seen_at = now() where org_id = ${r.orgId} and user_id = ${r.userId}`,
      );
    }
    const entry: CachedCtx = {
      sid,
      userId: r.userId,
      orgId: r.orgId,
      role: r.role,
      label: r.name,
      netFrom: r.netFrom,
      netCidrs: r.netCidrs,
      rotate: r.rotate,
      sessionExpiresAt: r.expiresAt.getTime(),
    };
    putCachedCtx(db, entry, generation);
    return ctxFromCached(db, entry, ip);
  },

  async operatorCtxFromSession(db, sessionToken, ip) {
    const s = await requireSession(db, sessionToken);
    if (!s.mfaPassed) throw new AppError('MFA_REQUIRED', 'Complete two-step sign-in first');
    const u = await one<{ name: string; isOperator: boolean }>(
      db,
      sql`select name, is_operator as "isOperator" from users where id = ${s.userId}`,
    );
    if (!u?.isOperator) throw new AppError('FORBIDDEN', 'Operator access required');
    return { db, actor: { type: 'operator', userId: s.userId, label: u.name }, ip: ip ?? null };
  },

  async whoami(db, sessionToken) {
    if (!validToken(sessionToken)) throw new AppError('UNAUTHENTICATED', 'Session missing or expired');
    // Session + user + factors in one round trip (was three queries).
    const r = await one<
      SessionRow & {
        email: string;
        name: string;
        locale: string;
        isOperator: boolean;
        totp: boolean;
        passkeys: number;
        recovery: number;
      }
    >(
      db,
      sql`select s.id, s.user_id as "userId", s.org_id as "orgId", s.mfa_passed as "mfaPassed", s.expires_at as "expiresAt",
                 s.auth_method as "authMethod", s.pinned_org_id as "pinnedOrgId",
                 u.email, u.name, u.locale, u.is_operator as "isOperator",
                 exists(select 1 from totp_secrets t where t.user_id = s.user_id and t.confirmed_at is not null) as totp,
                 (select count(*)::int from webauthn_credentials w where w.user_id = s.user_id) as passkeys,
                 (select count(*)::int from recovery_codes rc where rc.user_id = s.user_id and rc.used_at is null) as recovery
          from sessions s join users u on u.id = s.user_id
          where s.id = ${sha256(sessionToken)} and s.expires_at > now()`,
    );
    if (!r) throw new AppError('UNAUTHENTICATED', 'Session missing or expired');
    const s = r;
    const u = { id: r.userId, email: r.email, name: r.name, locale: r.locale, isOperator: r.isOperator };
    const f = { totp: r.totp, passkeys: r.passkeys, recovery: r.recovery };
    return {
      user: {
        id: u.id,
        email: u.email,
        name: u.name,
        locale: u.locale === 'en' ? 'en' : 'vi',
        isOperator: u.isOperator,
      },
      session: {
        orgId: s.orgId,
        mfaPassed: s.mfaPassed,
        expiresAt: s.expiresAt.toISOString(),
        authMethod: s.authMethod,
        pinnedOrgId: s.pinnedOrgId,
      },
      mfa: { totp: f?.totp ?? false, passkeys: f?.passkeys ?? 0, recoveryCodesLeft: f?.recovery ?? 0 },
    };
  },

  async purgeExpired(db) {
    await db.execute(sql`delete from sessions where expires_at < now()`);
    await db.execute(sql`delete from email_codes where expires_at < now() - interval '1 day'`);
    await db.execute(sql`delete from webauthn_challenges where expires_at < now()`);
    await db.execute(sql`delete from rate_limits where window_start < now() - interval '1 day'`);
    await db.execute(sql`delete from sso_states where expires_at < now()`);
    await db.execute(
      sql`delete from outbox where (sent_at < now() - interval '30 days') or (failed_at < now() - interval '30 days')`,
    );
  },

  async rotateSession(db, sessionToken) {
    const s = await requireSession(db, sessionToken);
    return { sessionToken: await rotateSessionId(db, s.id) };
  },

  async rotateSessionIfDue(db, sessionToken, graceSec = ROTATION_GRACE_SEC) {
    if (!validToken(sessionToken)) return null;
    const token = randomToken(32);
    const grace = Math.max(0, Math.min(300, Math.floor(graceSec)));
    // One statement: only the first concurrent request rotates (rotate_required flips under the row lock); the old
    // id stays valid for `grace` seconds (same user/org/MFA state), the new one keeps the original expiry.
    const r = await one<{ id: string }>(
      db,
      sql`with cur as (
            select id, user_id, org_id, mfa_passed, ip, user_agent, created_at, expires_at, auth_method, pinned_org_id
            from sessions where id = ${sha256(sessionToken)} and expires_at > now() and rotate_required for update
          ), old as (
            update sessions s set rotate_required = false, expires_at = least(s.expires_at, now() + make_interval(secs => ${grace}))
            from cur where s.id = cur.id returning s.id
          )
          insert into sessions (id, user_id, org_id, mfa_passed, ip, user_agent, created_at, expires_at, auth_method, pinned_org_id)
          select ${sha256(token)}, user_id, org_id, mfa_passed, ip, user_agent, created_at, expires_at, auth_method, pinned_org_id
          from cur where exists (select 1 from old)
          returning id`,
    );
    if (r) {
      invalidateCtx({ sid: sha256(sessionToken) });
      // The desktops opened with the old id now belong to the new one (the gateway follows pc_desktop).
      await db.execute(sql`select pg_notify('pc_desktop', ${`rot:${sha256(sessionToken)}:${sha256(token)}`})`);
    }
    return r ? { sessionToken: token } : null;
  },

  async logoutEverywhere(db, sessionToken) {
    const s = await requireSession(db, sessionToken);
    invalidateCtx({ userId: s.userId });
    return dbTx(db, async (tx) => {
      const gone = await rows<{ orgId: string | null }>(
        tx,
        sql`delete from sessions where user_id = ${s.userId} returning org_id as "orgId"`,
      );
      invalidateCtx({ userId: s.userId });
      const u = await one<{ name: string }>(tx, sql`select name from users where id = ${s.userId}`);
      await writeAudit(tx, [
        {
          orgId: s.orgId,
          actorType: 'user',
          actorId: s.userId,
          actorLabel: u?.name ?? '',
          action: 'auth.logout_all',
          targetType: 'user',
          targetId: s.userId,
          targetLabel: u?.name ?? '',
          meta: { ended: gone.length },
        },
      ]);
      await tx.execute(
        sql`select pg_notify('pc_sessions', ${JSON.stringify({ userId: s.userId, change: 'logout_all' })})`,
      );
      return { ended: gone.length };
    });
  },
};
