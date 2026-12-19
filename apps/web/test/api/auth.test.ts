import { createSession, createUser, latestEmailCode, seedOrg, type TestDb, totpCode } from '@pc/core/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as emailCode from '@/app/api/v1/auth/email-code/route';
import * as logout from '@/app/api/v1/auth/logout/route';
import * as pkLoginOpts from '@/app/api/v1/auth/passkey/login/options/route';
import * as pkLoginVerify from '@/app/api/v1/auth/passkey/login/verify/route';
import * as pkRegOpts from '@/app/api/v1/auth/passkey/register/options/route';
import * as pkRegVerify from '@/app/api/v1/auth/passkey/register/verify/route';
import * as recovery from '@/app/api/v1/auth/recovery/route';
import * as totpConfirm from '@/app/api/v1/auth/totp/confirm/route';
import * as totpSetup from '@/app/api/v1/auth/totp/setup/route';
import * as totpVerify from '@/app/api/v1/auth/totp/verify/route';
import * as verify from '@/app/api/v1/auth/verify/route';
import * as health from '@/app/api/v1/health/route';
import * as me from '@/app/api/v1/me/route';
import * as orgsRoute from '@/app/api/v1/orgs/route';
import * as orgSwitch from '@/app/api/v1/orgs/switch/route';
import { call, cookieValue, useTestDb } from './helpers';

let t: TestDb;
beforeAll(async () => {
  t = await useTestDb();
});
afterAll(async () => {
  await t?.drop();
});

describe('health', () => {
  it('reports the database', async () => {
    const r = await call(health, 'GET', '/api/v1/health');
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ ok: true, db: 'ok' });
  });
});

describe('sign-up → MFA → org (cookie flow)', () => {
  it('runs the whole flow through the REST API', async () => {
    const email = `api.${Date.now()}@example.test`;
    const sent = await call(emailCode, 'POST', '/api/v1/auth/email-code', { body: { email, purpose: 'signup' } });
    expect(sent.status).toBe(200);
    expect(sent.json).toEqual({ sent: true });

    const code = await latestEmailCode(t.db, email);
    const v = await call(verify, 'POST', '/api/v1/auth/verify', {
      body: { email, code, name: 'Nguyễn Văn API', locale: 'vi' },
    });
    expect(v.status).toBe(200);
    expect(v.json).toMatchObject({ isNew: true, needsMfaSetup: true, mfaPassed: false });
    expect(v.text).not.toMatch(/sessionToken/); // token only in the HttpOnly cookie
    const cookie = v.setCookie.find((c) => c.startsWith('pc_session='));
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Lax/);
    expect(cookie).toMatch(/Path=\//);
    expect(cookie).not.toMatch(/Secure/); // not production, http APP_URL
    let sid = cookieValue(v.setCookie) as string;

    const pre = await call(me, 'GET', '/api/v1/me', { cookie: sid });
    expect(pre.status).toBe(200);
    expect(pre.json).toMatchObject({
      user: { email, name: 'Nguyễn Văn API' },
      session: { mfaPassed: false, orgId: null },
      mfa: { totp: false, passkeys: 0 },
      orgs: [],
      org: null,
    });

    // Org creation requires MFA.
    const early = await call(orgsRoute, 'POST', '/api/v1/orgs', {
      cookie: sid,
      body: { name: 'Công ty API', slug: `api-${Date.now()}` },
    });
    expect(early.status).toBe(401);
    expect(early.json.error.code).toBe('MFA_REQUIRED');

    const setup = await call(totpSetup, 'POST', '/api/v1/auth/totp/setup', { cookie: sid });
    expect(setup.status).toBe(200);
    expect(setup.json.otpauthUrl).toMatch(/^otpauth:/);
    const bad = await call(totpConfirm, 'POST', '/api/v1/auth/totp/confirm', { cookie: sid, body: { code: '000000' } });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toMatchObject({ code: 'VALIDATION', details: { reason: 'code_invalid' } });
    const ok = await call(totpConfirm, 'POST', '/api/v1/auth/totp/confirm', {
      cookie: sid,
      body: { code: await totpCode(setup.json.secret) },
    });
    expect(ok.status).toBe(200);
    expect(ok.json.recoveryCodes).toHaveLength(10);
    // MFA completion rotates the session id: the pre-MFA cookie dies, the browser keeps the new one.
    const preMfa = sid;
    sid = cookieValue(ok.setCookie) as string;
    expect(sid).toBeTruthy();
    expect(sid).not.toBe(preMfa);
    expect((await call(me, 'GET', '/api/v1/me', { cookie: preMfa })).status).toBe(401);

    const slug = `api-${Date.now()}`;
    const created = await call(orgsRoute, 'POST', '/api/v1/orgs', {
      cookie: sid,
      body: { name: 'Công ty API', slug, locale: 'vi' },
    });
    expect(created.status).toBe(201);
    expect(created.json).toMatchObject({ name: 'Công ty API', slug, locale: 'vi' });

    const after = await call(me, 'GET', '/api/v1/me', { cookie: sid });
    expect(after.json).toMatchObject({
      session: { mfaPassed: true, orgId: created.json.id },
      role: 'owner',
      org: { id: created.json.id },
      pendingViewRequests: [],
    });
    expect(after.json.orgs).toHaveLength(1);

    // Recovery codes work through the API too (new login).
    await call(emailCode, 'POST', '/api/v1/auth/email-code', { body: { email, purpose: 'login' } });
    const v2 = await call(verify, 'POST', '/api/v1/auth/verify', {
      body: { email, code: await latestEmailCode(t.db, email) },
    });
    const sid2 = cookieValue(v2.setCookie) as string;
    const rec = await call(recovery, 'POST', '/api/v1/auth/recovery', {
      cookie: sid2,
      body: { code: ok.json.recoveryCodes[0] },
    });
    expect(rec.status).toBe(200);
    const sid3 = cookieValue(rec.setCookie) as string;
    expect(sid3).toBeTruthy();
    // TOTP verify route with a wrong code maps to 400.
    const tv = await call(totpVerify, 'POST', '/api/v1/auth/totp/verify', { cookie: sid3, body: { code: '123456' } });
    expect(tv.status).toBe(400);

    const out = await call(logout, 'POST', '/api/v1/auth/logout', { cookie: sid });
    expect(out.status).toBe(200);
    expect(out.setCookie.some((c) => /^pc_session=;.*Max-Age=0/.test(c))).toBe(true);
    const gone = await call(me, 'GET', '/api/v1/me', { cookie: sid });
    expect(gone.status).toBe(401);
    expect(gone.setCookie.some((c) => c.includes('Max-Age=0'))).toBe(true); // dead cookie cleared
  });

  it('switching org requires membership (404 otherwise)', async () => {
    const a = await seedOrg(t.db);
    const b = await seedOrg(t.db);
    const sid = await createSession(t.db, a.owner.userId, { orgId: a.orgId });
    const r = await call(orgSwitch, 'POST', '/api/v1/orgs/switch', { cookie: sid, body: { orgId: b.orgId } });
    expect(r.status).toBe(404);
    expect(r.json.error.code).toBe('NOT_FOUND');
    const dup = await call(orgsRoute, 'POST', '/api/v1/orgs', { cookie: sid, body: { name: 'Dup', slug: a.slug } });
    expect(dup.status).toBe(409);
  });
});

describe('CSRF, input and rate-limit error mapping', () => {
  it('rejects state-changing requests without the app Origin', async () => {
    const none = await call(emailCode, 'POST', '/api/v1/auth/email-code', {
      body: { email: 'x@example.test', purpose: 'login' },
      origin: null,
    });
    expect(none.status).toBe(403);
    expect(none.json.error).toMatchObject({ code: 'FORBIDDEN', details: { reason: 'csrf' } });
    const evil = await call(emailCode, 'POST', '/api/v1/auth/email-code', {
      body: { email: 'x@example.test', purpose: 'login' },
      origin: 'https://evil.example',
    });
    expect(evil.status).toBe(403);
    const u = await createUser(t.db, { name: 'Csrf' });
    const sid = await createSession(t.db, u.userId);
    const lo = await call(logout, 'POST', '/api/v1/auth/logout', {
      cookie: sid,
      origin: 'http://localhost:3000.evil.example',
    });
    expect(lo.status).toBe(403);
    // Session survived the blocked request.
    expect((await call(me, 'GET', '/api/v1/me', { cookie: sid })).status).toBe(200);
  });

  it('maps bad JSON / schema errors to 400 with issues', async () => {
    const bad = await call(emailCode, 'POST', '/api/v1/auth/email-code', { rawBody: '{nope' });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toMatchObject({ code: 'VALIDATION', details: { reason: 'invalid_json' } });
    const schema = await call(emailCode, 'POST', '/api/v1/auth/email-code', { body: { email: 42 } });
    expect(schema.status).toBe(400);
    expect(schema.json.error.details.issues[0].path).toBe('email');
    const svc = await call(emailCode, 'POST', '/api/v1/auth/email-code', {
      body: { email: 'not-an-email', purpose: 'login' },
    });
    expect(svc.status).toBe(400);
  });

  it('returns 429 with Retry-After when rate limited', async () => {
    const email = `rl.${Date.now()}@example.test`;
    for (let i = 0; i < 5; i++)
      await call(emailCode, 'POST', '/api/v1/auth/email-code', { body: { email, purpose: 'login' } });
    const r = await call(emailCode, 'POST', '/api/v1/auth/email-code', { body: { email, purpose: 'login' } });
    expect(r.status).toBe(429);
    expect(r.json.error.code).toBe('RATE_LIMITED');
    expect(r.headers.get('retry-after')).toBe('900');
  });

  it('401 without a session on protected routes', async () => {
    const r = await call(me, 'GET', '/api/v1/me');
    expect(r.status).toBe(401);
    expect(r.json.error.code).toBe('UNAUTHENTICATED');
    expect(r.headers.get('cache-control')).toBe('no-store');
  });
});

describe('passkey routes', () => {
  it('registration options need a session; login options are public and do not leak existence', async () => {
    const noSess = await call(pkRegOpts, 'POST', '/api/v1/auth/passkey/register/options');
    expect(noSess.status).toBe(401);
    const u = await createUser(t.db, { name: 'Pk' });
    const sid = await createSession(t.db, u.userId, { mfaPassed: false });
    const o = await call(pkRegOpts, 'POST', '/api/v1/auth/passkey/register/options', { cookie: sid });
    expect(o.status).toBe(200);
    expect(o.json).toMatchObject({ rp: { id: 'localhost' }, user: { name: u.email } });
    const lo = await call(pkLoginOpts, 'POST', '/api/v1/auth/passkey/login/options', {
      body: { email: 'ghost@example.test' },
    });
    expect(lo.status).toBe(200);
    expect(lo.json.allowCredentials).toEqual([]);
    const badVerify = await call(pkRegVerify, 'POST', '/api/v1/auth/passkey/register/verify', {
      cookie: sid,
      body: { response: { id: 'x' } },
    });
    expect(badVerify.status).toBe(400);
    const badLogin = await call(pkLoginVerify, 'POST', '/api/v1/auth/passkey/login/verify', {
      body: { email: u.email, response: { id: 'nope' } },
    });
    expect([400, 401]).toContain(badLogin.status);
  });
});
