import { sql } from 'drizzle-orm';
import { generate } from 'otplib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppError, auth, orgs } from '../src/index';
import { one } from '../src/lib/sql';
import {
  addMember,
  createSession,
  createTestDb,
  createUser,
  latestEmailCode,
  latestOutbox,
  seedOrg,
  type TestDb,
  totpCode,
} from '../src/testing';
import { SoftAuthenticator } from './helpers/webauthn';

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t?.drop();
});

const expectCode = async (p: Promise<unknown>, code: string, reason?: string) => {
  const e = await p.then(
    () => null,
    (err: unknown) => err,
  );
  expect(e, `expected ${code}`).toBeInstanceOf(AppError);
  expect((e as AppError).code).toBe(code);
  if (reason) expect((e as AppError).details?.reason).toBe(reason);
  return e as AppError;
};

let n = 0;
const email = () => `user${++n}.${Date.now()}@example.test`;

async function signup(name = 'Nguyễn Văn A') {
  const e = email();
  await auth.requestEmailCode(t.db, { email: e, purpose: 'signup' });
  const code = await latestEmailCode(t.db, e);
  const v = await auth.verifyEmailCode(t.db, { email: e, code, name, ip: '10.0.0.1', userAgent: 'vitest' });
  return { email: e, ...v };
}

async function enrolTotp(sessionToken: string, userId: string) {
  const { secret } = await auth.beginTotpSetup(t.db, userId);
  const { recoveryCodes } = await auth.confirmTotp(t.db, sessionToken, await totpCode(secret));
  return { secret, recoveryCodes };
}

describe('email codes', () => {
  it('signup creates the user, session is pre-MFA, MFA setup required', async () => {
    const s = await signup('  Trần   Lan ');
    expect(s.isNew).toBe(true);
    expect(s.needsMfaSetup).toBe(true);
    const u = await one<{ name: string; email: string }>(
      t.db,
      sql`select name, email from users where id = ${s.userId}`,
    );
    expect(u).toEqual({ name: 'Trần Lan', email: s.email });
    const sess = await auth.getSession(t.db, s.sessionToken);
    expect(sess?.mfaPassed).toBe(false);
    expect((sess?.expiresAt.getTime() ?? 0) - Date.now()).toBeLessThanOrEqual(15 * 60_000 + 1000);
    await expectCode(auth.ctxFromSession(t.db, s.sessionToken), 'MFA_REQUIRED');
  });

  it('outbox carries the code (non-production) and the stored hash is not the code', async () => {
    const e = email();
    await auth.requestEmailCode(t.db, { email: e.toUpperCase(), purpose: 'login' });
    const m = await latestOutbox(t.db, e, 'email_code');
    expect(m?.meta.code).toMatch(/^\d{6}$/);
    expect(m?.body).toContain(String(m?.meta.code));
    const row = await one<{ codeHash: string }>(
      t.db,
      sql`select code_hash as "codeHash" from email_codes where email = ${e}`,
    );
    expect(row?.codeHash).not.toContain(String(m?.meta.code));
  });

  it('rate limits to 5 codes per 15 minutes per email', async () => {
    const e = email();
    for (let i = 0; i < 5; i++) await auth.requestEmailCode(t.db, { email: e, purpose: 'login' });
    await expectCode(auth.requestEmailCode(t.db, { email: e, purpose: 'login' }), 'RATE_LIMITED');
  });

  it('rate limits code requests per IP', async () => {
    for (let i = 0; i < 30; i++)
      await auth.requestEmailCode(t.db, { email: email(), purpose: 'login', ip: '203.0.113.9' });
    await expectCode(
      auth.requestEmailCode(t.db, { email: email(), purpose: 'login', ip: '203.0.113.9' }),
      'RATE_LIMITED',
    );
  });

  it('wrong code → VALIDATION with attemptsLeft; 5 attempts then RATE_LIMITED even with the right code', async () => {
    const e = email();
    await auth.requestEmailCode(t.db, { email: e, purpose: 'login' });
    const code = await latestEmailCode(t.db, e);
    const wrong = code === '000000' ? '111111' : '000000';
    const err = await expectCode(auth.verifyEmailCode(t.db, { email: e, code: wrong }), 'VALIDATION', 'code_invalid');
    expect(err.details?.attemptsLeft).toBe(4);
    for (let i = 0; i < 4; i++) await expectCode(auth.verifyEmailCode(t.db, { email: e, code: wrong }), 'VALIDATION');
    await expectCode(auth.verifyEmailCode(t.db, { email: e, code }), 'RATE_LIMITED', 'code_attempts');
  });

  it('any of the 3 latest codes works, one success uses them all up, expired codes fail', async () => {
    const e = email();
    await auth.requestEmailCode(t.db, { email: e, purpose: 'login' });
    const first = await latestEmailCode(t.db, e);
    await auth.requestEmailCode(t.db, { email: e, purpose: 'login' });
    const second = await latestEmailCode(t.db, e);
    // The first email may be read after a second code was asked for: it still signs the person in.
    const ok = await auth.verifyEmailCode(t.db, { email: e, code: first });
    expect(ok.sessionToken).toBeTruthy();
    await expectCode(auth.verifyEmailCode(t.db, { email: e, code: second }), 'VALIDATION', 'code_expired');

    await auth.requestEmailCode(t.db, { email: e, purpose: 'login' });
    const third = await latestEmailCode(t.db, e);
    await t.db.execute(sql`update email_codes set expires_at = now() - interval '1 second' where email = ${e}`);
    await expectCode(auth.verifyEmailCode(t.db, { email: e, code: third }), 'VALIDATION', 'code_expired');
  });

  it('a fourth code retires the first, and wrong guesses are shared by all live codes', async () => {
    const e = email();
    const codes: string[] = [];
    for (let i = 0; i < 4; i++) {
      await auth.requestEmailCode(t.db, { email: e, purpose: 'signup' });
      codes.push(await latestEmailCode(t.db, e));
    }
    const [first = '', second = ''] = codes;
    if (!codes.slice(1).includes(first))
      await expectCode(auth.verifyEmailCode(t.db, { email: e, code: first }), 'VALIDATION', 'code_invalid');
    const wrong = ['000000', '111111', '222222', '333333', '444444'].find((c) => !codes.includes(c)) ?? '555555';
    for (let i = 0; i < 4; i++) await expectCode(auth.verifyEmailCode(t.db, { email: e, code: wrong }), 'VALIDATION');
    await expectCode(auth.verifyEmailCode(t.db, { email: e, code: second }), 'RATE_LIMITED', 'code_attempts');
  });

  it('SIGNUP_ALLOWED: only listed people create accounts and companies; members still sign in', async () => {
    const member = email();
    const login = async (e: string, purpose: 'login' | 'signup') => {
      await auth.requestEmailCode(t.db, { email: e, purpose });
      return auth.verifyEmailCode(t.db, { email: e, code: await latestEmailCode(t.db, e) });
    };
    const { userId } = await login(member, 'signup');
    process.env.SIGNUP_ALLOWED = ' Boss@Other.vn, @minhan-group.vn ';
    try {
      await login('boss@other.vn', 'signup');
      await login(`new-${member.split('@')[0]}@minhan-group.vn`, 'signup');
      for (const e of [member, 'stranger@evil-minhan-group.vn', 'x@sub.minhan-group.vn'])
        await expectCode(auth.requestEmailCode(t.db, { email: e, purpose: 'signup' }), 'FORBIDDEN', 'signup_closed');
      expect((await login(member, 'login')).userId).toBe(userId);
      // A stranger on the sign-in page gets the usual answer, but no email and no account.
      const stranger = email();
      expect(await auth.requestEmailCode(t.db, { email: stranger, purpose: 'login' })).toEqual({ sent: true });
      const q = await t.db.$client.query('select 1 from email_codes where email = $1', [stranger]);
      expect(q.rowCount).toBe(0);
      await expectCode(
        orgs.createOrg(t.db, {
          ownerUserId: userId,
          name: 'Side company',
          slug: `side-${userId.slice(-8).toLowerCase()}`,
        }),
        'FORBIDDEN',
        'signup_closed',
      );
    } finally {
      delete process.env.SIGNUP_ALLOWED;
    }
  });

  it('rejects malformed input', async () => {
    await expectCode(auth.requestEmailCode(t.db, { email: 'not-an-email', purpose: 'login' }), 'VALIDATION');
    await expectCode(auth.verifyEmailCode(t.db, { email: email(), code: '12ab56' }), 'VALIDATION');
  });
});

describe('TOTP', () => {
  it('setup → confirm passes MFA, issues 10 recovery codes, extends the session', async () => {
    const s = await signup();
    const { secret, otpauthUrl } = await auth.beginTotpSetup(t.db, s.userId);
    expect(otpauthUrl).toMatch(/^otpauth:\/\/totp\//);
    await expectCode(auth.confirmTotp(t.db, s.sessionToken, '000000'), 'VALIDATION', 'code_invalid');
    const { recoveryCodes } = await auth.confirmTotp(t.db, s.sessionToken, await totpCode(secret));
    expect(recoveryCodes).toHaveLength(10);
    expect(new Set(recoveryCodes).size).toBe(10);
    const sess = await auth.getSession(t.db, s.sessionToken);
    expect(sess?.mfaPassed).toBe(true);
    expect((sess?.expiresAt.getTime() ?? 0) - Date.now()).toBeGreaterThan(11 * 3_600_000);
    // No org yet → FORBIDDEN, not MFA_REQUIRED.
    await expectCode(auth.ctxFromSession(t.db, s.sessionToken), 'FORBIDDEN', 'no_active_org');
    // Cannot re-run setup once confirmed (would let a pre-MFA session replace the factor).
    await expectCode(auth.beginTotpSetup(t.db, s.userId), 'CONFLICT', 'totp_enabled');
  });

  it('login with TOTP: verify, reject replay of the same step, accept ±1 step, rate limit failures', async () => {
    const s = await signup();
    const { secret } = await enrolTotp(s.sessionToken, s.userId);
    await auth.requestEmailCode(t.db, { email: s.email, purpose: 'login' });
    const v = await auth.verifyEmailCode(t.db, { email: s.email, code: await latestEmailCode(t.db, s.email) });
    expect(v.isNew).toBe(false);
    expect(v.needsMfaSetup).toBe(false);
    const next = await totpCode(secret, 1);
    expect(await auth.verifyTotp(t.db, v.sessionToken, next)).toEqual({ ok: true });
    // Replay of the same (or older) step fails.
    await expectCode(auth.verifyTotp(t.db, v.sessionToken, next), 'VALIDATION');
    await expectCode(auth.verifyTotp(t.db, v.sessionToken, await totpCode(secret, 0)), 'VALIDATION');
    // Far-away codes fail.
    await expectCode(
      auth.verifyTotp(t.db, v.sessionToken, await generate({ secret, epoch: Math.floor(Date.now() / 1000) + 300 })),
      'VALIDATION',
    );
    // 10 attempts per window → RATE_LIMITED.
    for (let i = 0; i < 7; i++) await expectCode(auth.verifyTotp(t.db, v.sessionToken, '123456'), 'VALIDATION');
    await expectCode(auth.verifyTotp(t.db, v.sessionToken, '123456'), 'RATE_LIMITED');
  });

  it('verifyTotp without a session / without TOTP enabled', async () => {
    await expectCode(auth.verifyTotp(t.db, 'nope', '123456'), 'UNAUTHENTICATED');
    const s = await signup();
    await expectCode(auth.verifyTotp(t.db, s.sessionToken, '123456'), 'VALIDATION', 'totp_not_enabled');
  });

  it('recovery code works exactly once', async () => {
    const s = await signup();
    const { recoveryCodes } = await enrolTotp(s.sessionToken, s.userId);
    await auth.requestEmailCode(t.db, { email: s.email, purpose: 'login' });
    const v = await auth.verifyEmailCode(t.db, { email: s.email, code: await latestEmailCode(t.db, s.email) });
    await expectCode(auth.useRecoveryCode(t.db, v.sessionToken, 'AAAA-BBBB'), 'VALIDATION', 'code_invalid');
    const rc = recoveryCodes[0] as string;
    expect(await auth.useRecoveryCode(t.db, v.sessionToken, rc.toLowerCase().replace('-', ' '))).toEqual({ ok: true });
    expect((await auth.getSession(t.db, v.sessionToken))?.mfaPassed).toBe(true);
    await expectCode(auth.useRecoveryCode(t.db, v.sessionToken, rc), 'VALIDATION', 'code_invalid');
    const who = await auth.whoami(t.db, v.sessionToken);
    expect(who.mfa).toEqual({ totp: true, passkeys: 0, recoveryCodesLeft: 9 });
  });
});

describe('passkeys', () => {
  const rpId = 'localhost';
  const origin = 'http://localhost:3000';

  it('generates registration options with a stored 5-minute challenge', async () => {
    const s = await signup('Passkey Person');
    const opts = (await auth.passkeyRegistrationOptions(t.db, s.userId, rpId, origin)) as {
      challenge: string;
      rp: { id: string };
      user: { name: string };
    };
    expect(opts.rp.id).toBe(rpId);
    expect(opts.user.name).toBe(s.email);
    const ch = await one<{ secs: number }>(
      t.db,
      sql`select extract(epoch from expires_at - now())::int as secs from webauthn_challenges where user_id = ${s.userId} and challenge = ${opts.challenge}`,
    );
    expect(ch?.secs).toBeGreaterThan(280);
    expect(ch?.secs).toBeLessThanOrEqual(300);
  });

  it('full register + passwordless login with a software authenticator', async () => {
    const s = await signup('Passkey Person');
    const authr = new SoftAuthenticator();
    const ro = (await auth.passkeyRegistrationOptions(t.db, s.userId, rpId, origin)) as { challenge: string };
    const reg = await auth.passkeyRegistrationVerify(
      t.db,
      s.sessionToken,
      authr.register({ challenge: ro.challenge, rpId, origin }),
      rpId,
      origin,
    );
    expect(reg.ok).toBe(true);
    expect(reg.recoveryCodes).toHaveLength(10);
    expect((await auth.getSession(t.db, s.sessionToken))?.mfaPassed).toBe(true);
    // Challenge is single-use.
    await expectCode(
      auth.passkeyRegistrationVerify(
        t.db,
        s.sessionToken,
        authr.register({ challenge: ro.challenge, rpId, origin }),
        rpId,
        origin,
      ),
      'VALIDATION',
      'challenge_expired',
    );

    const ao = (await auth.passkeyAuthOptions(t.db, s.email, rpId)) as {
      challenge: string;
      allowCredentials: { id: string }[];
    };
    expect(ao.allowCredentials.map((c) => c.id)).toEqual([authr.id]);
    const login = await auth.passkeyAuthVerify(
      t.db,
      s.email,
      authr.authenticate({ challenge: ao.challenge, rpId, origin }),
      rpId,
      origin,
      { ip: '10.0.0.2' },
    );
    expect(login.userId).toBe(s.userId);
    expect((await auth.getSession(t.db, login.sessionToken))?.mfaPassed).toBe(true);

    // Wrong origin is rejected.
    const ao2 = (await auth.passkeyAuthOptions(t.db, s.email, rpId)) as { challenge: string };
    await expectCode(
      auth.passkeyAuthVerify(
        t.db,
        s.email,
        authr.authenticate({ challenge: ao2.challenge, rpId, origin: 'https://evil.example' }),
        rpId,
        origin,
        {},
      ),
      'UNAUTHENTICATED',
    );
    // A user who has a passkey cannot add TOTP from a pre-MFA session.
    await auth.requestEmailCode(t.db, { email: s.email, purpose: 'login' });
    const pre = await auth.verifyEmailCode(t.db, { email: s.email, code: await latestEmailCode(t.db, s.email) });
    const { secret } = await auth.beginTotpSetup(t.db, s.userId);
    await expectCode(auth.confirmTotp(t.db, pre.sessionToken, await totpCode(secret)), 'MFA_REQUIRED');
  });

  it('auth options for an unknown email do not reveal existence', async () => {
    const ao = (await auth.passkeyAuthOptions(t.db, 'nobody@example.test', rpId)) as {
      allowCredentials: unknown[];
      challenge: string;
    };
    expect(ao.allowCredentials).toEqual([]);
    expect(ao.challenge).toBeTruthy();
  });
});

describe('sessions and context', () => {
  it('ctxFromSession: UNAUTHENTICATED / MFA_REQUIRED / FORBIDDEN / ok, and switchOrg', async () => {
    await expectCode(auth.ctxFromSession(t.db, ''), 'UNAUTHENTICATED');
    await expectCode(auth.ctxFromSession(t.db, 'garbage-token'), 'UNAUTHENTICATED');
    const o1 = await seedOrg(t.db);
    const o2 = await seedOrg(t.db);
    const pre = await createSession(t.db, o1.member.userId, { orgId: o1.orgId, mfaPassed: false });
    await expectCode(auth.ctxFromSession(t.db, pre), 'MFA_REQUIRED');
    const tok = await createSession(t.db, o1.member.userId, { orgId: o1.orgId });
    const ctx = await auth.ctxFromSession(t.db, tok, '1.2.3.4');
    expect(ctx.actor).toEqual({
      type: 'user',
      userId: o1.member.userId,
      orgId: o1.orgId,
      role: 'member',
      label: o1.member.name,
    });
    expect(ctx.ip).toBe('1.2.3.4');
    // Not a member of o2 → NOT_FOUND (no probing).
    await expectCode(auth.switchOrg(t.db, tok, o2.orgId), 'NOT_FOUND');
    await addMember(t.db, o2.orgId, o1.member.userId, 'support');
    await auth.switchOrg(t.db, tok, o2.orgId);
    expect((await auth.ctxFromSession(t.db, tok)).actor).toMatchObject({ orgId: o2.orgId, role: 'support' });
    expect((await orgs.listMyOrgs(t.db, o1.member.userId)).map((o) => o.id).sort()).toEqual(
      [o1.orgId, o2.orgId].sort(),
    );
    // Pre-MFA session cannot switch.
    await expectCode(auth.switchOrg(t.db, pre, o2.orgId), 'MFA_REQUIRED');
    // Suspended membership → FORBIDDEN.
    await t.db.execute(
      sql`update memberships set status = 'suspended' where org_id = ${o2.orgId} and user_id = ${o1.member.userId}`,
    );
    await expectCode(auth.ctxFromSession(t.db, tok), 'FORBIDDEN');
    // Expired session → UNAUTHENTICATED.
    await t.db.execute(sql`update sessions set expires_at = now() - interval '1 second'`);
    await expectCode(auth.ctxFromSession(t.db, tok), 'UNAUTHENTICATED');
    expect(await auth.getSession(t.db, tok)).toBeNull();
  });

  it('logout deletes the session; sessions store sha256(token) only', async () => {
    const u = await createUser(t.db, { name: 'Logout' });
    const tok = await createSession(t.db, u.userId);
    const raw = await one<{ n: number }>(t.db, sql`select count(*)::int as n from sessions where id = ${tok}`);
    expect(raw?.n).toBe(0);
    await auth.logout(t.db, tok);
    expect(await auth.getSession(t.db, tok)).toBeNull();
  });

  it('operatorCtxFromSession requires is_operator and MFA', async () => {
    const op = await createUser(t.db, { name: 'Ops', isOperator: true });
    const normal = await createUser(t.db, { name: 'Normal' });
    const tok = await createSession(t.db, op.userId);
    expect((await auth.operatorCtxFromSession(t.db, tok)).actor).toMatchObject({ type: 'operator', userId: op.userId });
    await expectCode(auth.operatorCtxFromSession(t.db, await createSession(t.db, normal.userId)), 'FORBIDDEN');
    await expectCode(
      auth.operatorCtxFromSession(t.db, await createSession(t.db, op.userId, { mfaPassed: false })),
      'MFA_REQUIRED',
    );
  });

  it('auth.login is audited in the session org when MFA passes', async () => {
    const o = await seedOrg(t.db);
    const s = await createSession(t.db, o.member.userId, { orgId: o.orgId, mfaPassed: false });
    const { secret } = await auth.beginTotpSetup(t.db, o.member.userId);
    await auth.confirmTotp(t.db, s, await totpCode(secret));
    const a = await one<{ n: number }>(
      t.db,
      sql`select count(*)::int as n from audit_events where org_id = ${o.orgId} and action = 'auth.login' and actor_id = ${o.member.userId}`,
    );
    expect(a?.n).toBe(1);
  });

  it('purgeExpired removes stale rows', async () => {
    const u = await createUser(t.db, { name: 'Purge' });
    const tok = await createSession(t.db, u.userId, { hours: -1 });
    await auth.purgeExpired(t.db);
    const r = await one<{ n: number }>(t.db, sql`select count(*)::int as n from sessions where user_id = ${u.userId}`);
    expect(r?.n).toBe(0);
    expect(tok).toBeTruthy();
  });
});

describe('auth audit trail', () => {
  it('records signup, MFA enrolment, org switch and logout', async () => {
    const s = await signup('Audit Person');
    const { secret } = await auth.beginTotpSetup(t.db, s.userId);
    await auth.confirmTotp(t.db, s.sessionToken, await totpCode(secret));
    const o = await seedOrg(t.db);
    await addMember(t.db, o.orgId, s.userId, 'member');
    await auth.switchOrg(t.db, s.sessionToken, o.orgId);
    await auth.logout(t.db, s.sessionToken);
    await auth.logout(t.db, s.sessionToken); // idempotent, no second event
    const ev = await one<{ actions: string[] }>(
      t.db,
      sql`select array_agg(action order by id) as actions from audit_events where actor_id = ${s.userId}`,
    );
    expect(ev?.actions).toEqual(['auth.signup', 'auth.mfa_enrol', 'auth.login', 'auth.switch_org', 'auth.logout']);
    const sw = await one<{ orgId: string }>(
      t.db,
      sql`select org_id as "orgId" from audit_events where actor_id = ${s.userId} and action = 'auth.switch_org'`,
    );
    expect(sw?.orgId).toBe(o.orgId);
  });
});
