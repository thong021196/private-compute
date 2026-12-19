import { readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { auth, decryptSecret, getOrgSecret, ORG_SECRET, SECRET_CONTEXT } from '@pc/core';
import { createSession, createUser, type SeededOrg, seedOrg, type TestDb, totpCode } from '@pc/core/testing';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as logoutAll from '@/app/api/v1/auth/logout-all/route';
import * as discover from '@/app/api/v1/auth/sso/discover/route';
import * as totpVerify from '@/app/api/v1/auth/totp/verify/route';
import * as verify from '@/app/api/v1/auth/verify/route';
import * as desktop from '@/app/api/v1/machines/[id]/desktop/route';
import * as machinesList from '@/app/api/v1/machines/route';
import * as me from '@/app/api/v1/me/route';
import * as member from '@/app/api/v1/members/[userId]/route';
import * as network from '@/app/api/v1/org/network/route';
import * as policies from '@/app/api/v1/org/policies/route';
import { clearSessionCookie, sessionCookie, ssoStateCookie } from '@/lib/api';
import { call, cookieValue, useTestDb } from '@/test/api/helpers';

type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
type Mod = Partial<
  Record<Method, (req: Request, ctx?: { params: Promise<Record<string, string>> }) => Promise<Response>>
>;

let t: TestDb;
let x: SeededOrg;
let ownerSid: string;
const ENV = { ...process.env };
/** Next's types make NODE_ENV read-only; tests flip it deliberately. */
const env = process.env as Record<string, string | undefined>;
afterEach(() => {
  env.APP_URL = ENV.APP_URL;
  env.NODE_ENV = ENV.NODE_ENV;
});

beforeAll(async () => {
  t = await useTestDb();
  x = await seedOrg(t.db, { machines: true });
  ownerSid = await createSession(t.db, x.owner.userId, { orgId: x.orgId });
});
afterAll(async () => {
  await t?.drop();
});

/** Every route module under app/api/v1 with its URL path (dynamic segments filled with dummy values). */
function routeFiles(): { file: string; path: string }[] {
  const root = join(__dirname, '..');
  const out: { file: string; path: string }[] = [];
  const walk = (d: string) => {
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      if (statSync(p).isDirectory()) {
        if (f !== '__tests__') walk(p);
      } else if (f === 'route.ts') {
        const rel = relative(root, d).split(sep).join('/');
        out.push({ file: p, path: `/api/v1/${rel}`.replace(/\[(\w+)\]/g, 'x_$1') });
      }
    }
  };
  walk(root);
  return out.sort((a, b) => a.path.localeCompare(b.path));
}
const params = { id: 'x_id', userId: 'x_userId', token: 'x_token' };

describe('cookie flags', () => {
  it('session + SSO state cookies are HttpOnly, SameSite=Lax, Path-scoped; Secure on https / production', () => {
    expect(sessionCookie('tok')).toBe('pc_session=tok; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400');
    expect(clearSessionCookie()).toBe('pc_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
    expect(ssoStateCookie('b')).toBe('pc_sso_state=b; Path=/api/v1/auth/sso; HttpOnly; SameSite=Lax; Max-Age=600');
    process.env.APP_URL = 'https://app.example.vn';
    expect(sessionCookie('tok')).toMatch(/; Secure$/);
    expect(clearSessionCookie()).toMatch(/; Secure$/);
    expect(ssoStateCookie('b')).toMatch(/; Secure$/);
    process.env.APP_URL = ENV.APP_URL;
    env.NODE_ENV = 'production';
    expect(sessionCookie('tok')).toMatch(/; Secure$/);
  });

  it('the session token never appears in a JSON body', async () => {
    const u = await createUser(t.db, { name: 'Body Check' });
    await auth.requestEmailCode(t.db, { email: u.email, purpose: 'login' });
    const code = (
      await t.db.execute(
        sql`select meta->>'code' as c from outbox where "to" = ${u.email} order by created_at desc limit 1`,
      )
    ).rows[0] as { c: string };
    const v = await call(verify, 'POST', '/api/v1/auth/verify', { body: { email: u.email, code: code.c } });
    const sid = cookieValue(v.setCookie) as string;
    expect(sid.length).toBeGreaterThanOrEqual(43);
    expect(v.text).not.toContain(sid);
  });
});

describe('CSRF + authentication on every route group', () => {
  it('every non-GET route rejects a foreign or missing Origin (SCIM uses bearer tokens instead)', async () => {
    const files = routeFiles();
    expect(files.length).toBeGreaterThan(70);
    let checked = 0;
    for (const { file, path } of files) {
      const mod = (await import(file)) as Mod;
      for (const method of ['POST', 'PATCH', 'PUT', 'DELETE'] as const) {
        if (!mod[method]) continue;
        for (const origin of ['https://evil.example', null]) {
          const r = await call(mod, method, path, { cookie: ownerSid, origin, params, body: {} });
          if (path.startsWith('/api/v1/scim/')) {
            expect(r.status, `${method} ${path}`).toBe(401); // cookies are ignored; bearer required
          } else {
            expect(r.status, `${method} ${path} origin=${origin}`).toBe(403);
            expect(r.json?.error?.details?.reason, `${method} ${path}`).toBe('csrf');
          }
        }
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(50);
    // The owner session survived every blocked request.
    expect((await call(me, 'GET', '/api/v1/me', { cookie: ownerSid })).status).toBe(200);
  });

  it('every GET route needs a session unless it is deliberately public', async () => {
    const publicGets = new Map<string, number[]>([
      ['/api/v1/health', [200]],
      ['/api/v1/invites/x_token', [400, 404]], // public preview: the token is the secret
      ['/api/v1/auth/sso/start', [302]],
      ['/api/v1/auth/sso/callback', [302]],
    ]);
    for (const { file, path } of routeFiles()) {
      const mod = (await import(file)) as Mod;
      if (!mod.GET) continue;
      const r = await call(mod, 'GET', path, { params });
      const expected = publicGets.get(path) ?? [401];
      expect(expected, `GET ${path} → ${r.status}`).toContain(r.status);
    }
  });
});

describe('rate limits', () => {
  const ip = '198.51.100.23';
  const fill = (key: string, count: number) =>
    t.db.execute(
      sql`insert into rate_limits (key, window_start, count) values (${key}, now(), ${count})
          on conflict (key) do update set count = ${count}, window_start = now()`,
    );

  it('SSO discovery and code verification are limited per IP (429 + Retry-After)', async () => {
    await fill(`sso_discover_ip:${ip}`, 300);
    const d = await call(discover, 'POST', '/api/v1/auth/sso/discover', {
      body: { email: 'a@b.vn' },
      headers: { 'x-forwarded-for': ip },
    });
    expect(d.status).toBe(429);
    expect(d.headers.get('retry-after')).toBe('900');
    expect((await call(discover, 'POST', '/api/v1/auth/sso/discover', { body: { email: 'a@b.vn' } })).status).toBe(200);
    await fill(`verify_ip:${ip}`, 60);
    const v = await call(verify, 'POST', '/api/v1/auth/verify', {
      body: { email: 'a@b.vn', code: '123456' },
      headers: { 'x-forwarded-for': ip },
    });
    expect(v.status).toBe(429);
  });

  it('second-factor attempts are limited per user (10 / 15 min)', async () => {
    const u = await createUser(t.db, { name: 'Brute Force' });
    const pre = await createSession(t.db, u.userId, { mfaPassed: false });
    const { secret } = await auth.beginTotpSetup(t.db, u.userId);
    await auth.confirmTotp(t.db, pre, await totpCode(secret));
    const sid = await createSession(t.db, u.userId, { mfaPassed: false });
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) {
      statuses.push(
        (await call(totpVerify, 'POST', '/api/v1/auth/totp/verify', { cookie: sid, body: { code: '000000' } })).status,
      );
    }
    expect(statuses.slice(0, 10).every((s) => s === 400)).toBe(true);
    expect(statuses[10]).toBe(429);
    // Even the right code is refused while limited.
    const ok = await call(totpVerify, 'POST', '/api/v1/auth/totp/verify', {
      cookie: sid,
      body: { code: await totpCode(secret, 1) },
    });
    expect(ok.status).toBe(429);
  });
});

describe('session rotation on privilege change', () => {
  it('a role change rotates the member session id on their next API call (old id has a short grace)', async () => {
    const sid = await createSession(t.db, x.member2.userId, { orgId: x.orgId });
    const first = await call(machinesList, 'GET', '/api/v1/machines', { cookie: sid });
    expect(first.status).toBe(200);
    expect(cookieValue(first.setCookie)).toBeNull();
    const patched = await call(member, 'PATCH', `/api/v1/members/${x.member2.userId}`, {
      cookie: ownerSid,
      params: { userId: x.member2.userId },
      body: { role: 'support' },
    });
    expect(patched.json.role).toBe('support');
    const next = await call(machinesList, 'GET', '/api/v1/machines', { cookie: sid });
    expect(next.status).toBe(200);
    const fresh = cookieValue(next.setCookie) as string;
    expect(fresh).toBeTruthy();
    expect(fresh).not.toBe(sid);
    expect(next.setCookie.find((c) => c.startsWith('pc_session='))).toMatch(/HttpOnly; SameSite=Lax/);
    // New id works and is not rotated again; the old one still works during the grace window only.
    const viaNew = await call(machinesList, 'GET', '/api/v1/machines', { cookie: fresh });
    expect(viaNew.status).toBe(200);
    expect(cookieValue(viaNew.setCookie)).toBeNull();
    expect((await call(machinesList, 'GET', '/api/v1/machines', { cookie: sid })).status).toBe(200);
    await t.db.execute(
      sql`update sessions set expires_at = now() - interval '1 second' where expires_at < now() + interval '2 minutes' and user_id = ${x.member2.userId}`,
    );
    const dead = await call(machinesList, 'GET', '/api/v1/machines', { cookie: sid });
    expect(dead.status).toBe(401);
    expect(dead.setCookie.some((c) => /^pc_session=;.*Max-Age=0/.test(c))).toBe(true);
    expect((await call(me, 'GET', '/api/v1/me', { cookie: fresh })).json.role).toBe('support');
  });

  it('logout-all ends every session of the user and clears the cookie', async () => {
    const a = await createSession(t.db, x.admin.userId, { orgId: x.orgId });
    const b = await createSession(t.db, x.admin.userId, { orgId: x.orgId });
    const blocked = await call(logoutAll, 'POST', '/api/v1/auth/logout-all', {
      cookie: a,
      origin: 'https://evil.example',
    });
    expect(blocked.status).toBe(403);
    const r = await call(logoutAll, 'POST', '/api/v1/auth/logout-all', { cookie: a });
    expect(r.status).toBe(200);
    expect(r.json.ended).toBeGreaterThanOrEqual(2);
    expect(r.setCookie.some((c) => /^pc_session=;.*Max-Age=0/.test(c))).toBe(true);
    expect((await call(me, 'GET', '/api/v1/me', { cookie: b })).status).toBe(401);
  });
});

describe('network policy through the API', () => {
  const office = '203.0.113.20';
  const home = '198.51.100.99';

  it('desktops open only from the office; owners can still change settings from anywhere', async () => {
    const memberSid = await createSession(t.db, x.member.userId, { orgId: x.orgId });
    const p = await call(policies, 'PATCH', '/api/v1/org/policies', {
      cookie: ownerSid,
      headers: { 'x-forwarded-for': home },
      body: { session: { from: 'office', officeCidrs: ['203.0.113.0/24'] } },
    });
    expect(p.status).toBe(200);
    expect(p.json.session).toMatchObject({ from: 'office', officeCidrs: ['203.0.113.0/24'] });
    const id = x.machineIds.member as string;
    const outside = await call(desktop, 'POST', `/api/v1/machines/${id}/desktop`, {
      cookie: memberSid,
      params: { id },
      body: {},
      headers: { 'x-forwarded-for': home },
    });
    expect(outside.status).toBe(403);
    expect(outside.json.error).toMatchObject({ code: 'POLICY', details: { reason: 'network', from: 'office' } });
    const inside = await call(desktop, 'POST', `/api/v1/machines/${id}/desktop`, {
      cookie: memberSid,
      params: { id },
      body: {},
      headers: { 'x-forwarded-for': `10.9.9.9, ${office}` }, // right-most hop is ours
    });
    expect(inside.status).toBe(200);
    expect(inside.json.mode).toBe('use');
    const meOut = await call(me, 'GET', '/api/v1/me', { cookie: memberSid, headers: { 'x-forwarded-for': home } });
    expect(meOut.json.network).toEqual({ from: 'office', allowed: false });
    const net = await call(network, 'GET', '/api/v1/org/network', {
      cookie: ownerSid,
      headers: { 'x-forwarded-for': home },
    });
    expect(net.json).toEqual({
      ip: home,
      from: 'office',
      officeCidrs: ['203.0.113.0/24'],
      inOffice: false,
      desktopAllowed: false,
    });
    expect((await call(network, 'GET', '/api/v1/org/network', { cookie: memberSid })).status).toBe(403);
    const invalid = await call(policies, 'PATCH', '/api/v1/org/policies', {
      cookie: ownerSid,
      body: { session: { officeCidrs: ['192.168.1.0/33'] } },
    });
    expect(invalid.status).toBe(400);
    expect(invalid.json.error.details).toMatchObject({
      reason: 'invalid_cidr',
      invalid: [{ index: 0, value: '192.168.1.0/33' }],
    });
    await call(policies, 'PATCH', '/api/v1/org/policies', {
      cookie: ownerSid,
      body: { session: { from: 'anywhere' } },
    });
  });
});

describe('S3 backup secret key', () => {
  it('is write-only and encrypted at rest', async () => {
    const r = await call(policies, 'PATCH', '/api/v1/org/policies', {
      cookie: ownerSid,
      body: {
        backup: {
          offsite: 's3',
          s3: {
            endpoint: 'https://s3.example.vn',
            bucket: 'minhan-backup',
            accessKeyId: 'AKIAEXAMPLE',
            objectLock: true,
            secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
          },
        },
      },
    });
    expect(r.status).toBe(200);
    expect(r.text).not.toContain('wJalrXUtnFEMI');
    expect(r.json.backup.s3).toMatchObject({ bucket: 'minhan-backup', secretKeySet: true });
    const got = await call(policies, 'GET', '/api/v1/org/policies', { cookie: ownerSid });
    expect(got.text).not.toContain('wJalrXUtnFEMI');
    expect(got.json.backup.s3.secretKeySet).toBe(true);
    const row = (
      await t.db.execute(
        sql`select value_enc as v from org_secrets where org_id = ${x.orgId} and name = ${ORG_SECRET.s3SecretAccessKey}`,
      )
    ).rows[0] as { v: string };
    expect(row.v).toMatch(/^v1:/);
    expect(decryptSecret(row.v, SECRET_CONTEXT.orgSecret(x.orgId, ORG_SECRET.s3SecretAccessKey))).toBe(
      'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    );
    expect(await getOrgSecret(t.db, x.orgId, ORG_SECRET.s3SecretAccessKey)).toBe(
      'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    );
    // Changing another field keeps the secret; clients cannot fake secretKeySet.
    const again = await call(policies, 'PATCH', '/api/v1/org/policies', {
      cookie: ownerSid,
      body: { backup: { s3: { bucket: 'minhan-backup-2', secretKeySet: false } } },
    });
    expect(again.json.backup.s3).toMatchObject({ bucket: 'minhan-backup-2', secretKeySet: true });
    const cleared = await call(policies, 'PATCH', '/api/v1/org/policies', {
      cookie: ownerSid,
      body: { backup: { s3: { secretAccessKey: null } } },
    });
    expect(cleared.json.backup.s3.secretKeySet).toBe(false);
    expect(await getOrgSecret(t.db, x.orgId, ORG_SECRET.s3SecretAccessKey)).toBeNull();
  });
});
