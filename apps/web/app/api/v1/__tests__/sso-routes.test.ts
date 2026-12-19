import { resetOidcCaches, setTxtResolver } from '@pc/core';
import {
  createSession,
  type FakeOidc,
  type SeededOrg,
  seedOrg,
  startFakeOidc,
  type TestDb,
  totpCode,
} from '@pc/core/testing';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as callback from '@/app/api/v1/auth/sso/callback/route';
import * as discover from '@/app/api/v1/auth/sso/discover/route';
import * as start from '@/app/api/v1/auth/sso/start/route';
import * as totpConfirm from '@/app/api/v1/auth/totp/confirm/route';
import * as totpSetup from '@/app/api/v1/auth/totp/setup/route';
import * as me from '@/app/api/v1/me/route';
import * as overview from '@/app/api/v1/org/overview/route';
import * as ssoItem from '@/app/api/v1/org/sso/[id]/route';
import * as ssoTest from '@/app/api/v1/org/sso/[id]/test/route';
import * as ssoVerify from '@/app/api/v1/org/sso/[id]/verify-domain/route';
import * as ssoList from '@/app/api/v1/org/sso/route';
import * as orgsRoute from '@/app/api/v1/orgs/route';
import * as orgSwitch from '@/app/api/v1/orgs/switch/route';
import { call, cookieValue, useTestDb } from '@/test/api/helpers';

const DOMAIN = 'sso-api.vn';
let t: TestDb;
let idp: FakeOidc;
let x: SeededOrg;
let ownerSid: string;
let connId: string;

function stateCookie(setCookie: string[]): string | null {
  for (const c of setCookie) {
    const m = /^pc_sso_state=([^;]*)/.exec(c);
    if (m) return m[1] || null;
  }
  return null;
}

beforeAll(async () => {
  t = await useTestDb();
  idp = await startFakeOidc();
  resetOidcCaches();
  x = await seedOrg(t.db);
  await t.db.execute(sql`update users set email = ${`lan@${DOMAIN}`} where id = ${x.member.userId}`);
  ownerSid = await createSession(t.db, x.owner.userId, { orgId: x.orgId });
});
afterAll(async () => {
  setTxtResolver(null);
  await idp?.close();
  await t?.drop();
});

describe('/api/v1/org/sso (admin)', () => {
  it('creates, lists, updates, tests, verifies and deletes connections; members are refused', async () => {
    const memberSid = await createSession(t.db, x.member.userId, { orgId: x.orgId });
    expect((await call(ssoList, 'GET', '/api/v1/org/sso', { cookie: memberSid })).status).toBe(403);
    const bad = await call(ssoList, 'POST', '/api/v1/org/sso', {
      cookie: ownerSid,
      body: { provider: 'google', clientId: 'a', clientSecret: 'b', allowedDomains: ['gmail.com'] },
    });
    expect(bad.status).toBe(400);
    expect(bad.json.error.details.reason).toBe('public_email_domain');
    const created = await call(ssoList, 'POST', '/api/v1/org/sso', {
      cookie: ownerSid,
      body: {
        provider: 'oidc',
        name: 'Okta',
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
        allowedDomains: [DOMAIN],
        enabled: true,
      },
    });
    expect(created.status).toBe(201);
    expect(created.text).not.toContain(idp.clientSecret);
    expect(created.json).toMatchObject({ provider: 'oidc', enabled: true, clientSecretSet: true });
    connId = created.json.id;
    const list = await call(ssoList, 'GET', '/api/v1/org/sso', { cookie: ownerSid });
    expect(list.json.items).toHaveLength(1);
    const tested = await call(ssoTest, 'POST', `/api/v1/org/sso/${connId}/test`, {
      cookie: ownerSid,
      params: { id: connId },
    });
    expect(tested.json).toMatchObject({ ok: true, issuer: idp.issuer });
    const patched = await call(ssoItem, 'PATCH', `/api/v1/org/sso/${connId}`, {
      cookie: ownerSid,
      params: { id: connId },
      body: { name: 'Okta công ty' },
    });
    expect(patched.json.name).toBe('Okta công ty');
    const txt = created.json.domains[0];
    setTxtResolver(async () => [[txt.txtValue]]);
    const verified = await call(ssoVerify, 'POST', `/api/v1/org/sso/${connId}/verify-domain`, {
      cookie: ownerSid,
      params: { id: connId },
      body: { domain: DOMAIN },
    });
    expect(verified.json).toMatchObject({ domain: DOMAIN, verified: true });
    const ov = await call(overview, 'GET', '/api/v1/org/overview', { cookie: ownerSid });
    expect(ov.json.setup.ssoConnected).toBe(true);
    const extra = await call(ssoList, 'POST', '/api/v1/org/sso', {
      cookie: ownerSid,
      body: { provider: 'google', clientId: 'g', clientSecret: 's', allowedDomains: ['other-sso.vn'] },
    });
    const del = await call(ssoItem, 'DELETE', `/api/v1/org/sso/${extra.json.id}`, {
      cookie: ownerSid,
      params: { id: extra.json.id },
    });
    expect(del.json).toEqual({ ok: true });
  });
});

describe('SSO browser flow (discover → start → IdP → callback → MFA)', () => {
  it('runs end to end with HttpOnly state binding and a pinned pre-MFA session', async () => {
    const d = await call(discover, 'POST', '/api/v1/auth/sso/discover', { body: { email: `lan@${DOMAIN}` } });
    expect(d.json).toMatchObject({ sso: true, connectionId: connId, provider: 'oidc', name: 'Okta công ty' });
    const csrf = await call(discover, 'POST', '/api/v1/auth/sso/discover', {
      body: { email: `lan@${DOMAIN}` },
      origin: null,
    });
    expect(csrf.status).toBe(403);

    const s = await call(start, 'GET', '/api/v1/auth/sso/start', {
      query: { connection: connId, locale: 'en', email: `lan@${DOMAIN}` },
    });
    expect(s.status).toBe(302);
    const location = s.headers.get('location') as string;
    expect(location.startsWith(`${idp.issuer}/authorize?`)).toBe(true);
    const bindCookie = s.setCookie.find((c) => c.startsWith('pc_sso_state='));
    expect(bindCookie).toMatch(/HttpOnly/);
    expect(bindCookie).toMatch(/SameSite=Lax/);
    expect(bindCookie).toMatch(/Path=\/api\/v1\/auth\/sso/);
    expect(bindCookie).toMatch(/Max-Age=600/);
    const binding = stateCookie(s.setCookie) as string;

    const { code, state } = idp.authorize(location, { sub: 's1', email: `lan@${DOMAIN}`, email_verified: true });
    const cb = await call(callback, 'GET', '/api/v1/auth/sso/callback', {
      query: { code, state },
      headers: { cookie: `pc_sso_state=${binding}` },
    });
    expect(cb.status).toBe(302);
    expect(cb.headers.get('location')).toBe('http://localhost:3000/en/login?mfa=setup&next=%2Fen%2Fme');
    const sid = cookieValue(cb.setCookie) as string;
    expect(sid).toBeTruthy();
    expect(cb.setCookie.find((c) => c.startsWith('pc_session='))).toMatch(/HttpOnly; SameSite=Lax/);
    expect(cb.setCookie.some((c) => /^pc_sso_state=;.*Max-Age=0/.test(c))).toBe(true);

    // Replay of the same callback URL → error redirect (state is single use).
    const replay = await call(callback, 'GET', '/api/v1/auth/sso/callback', {
      query: { code, state },
      headers: { cookie: `pc_locale=en; pc_sso_state=${binding}` },
    });
    expect(replay.headers.get('location')).toBe('http://localhost:3000/en/login?sso_error=sso_state_invalid');
    expect(cookieValue(replay.setCookie)).toBeNull();

    const pre = await call(me, 'GET', '/api/v1/me', { cookie: sid });
    expect(pre.json.session).toMatchObject({ mfaPassed: false, authMethod: 'sso', pinnedOrgId: x.orgId });
    // Mandatory MFA still applies: set up an authenticator, which rotates the session id.
    const setup = await call(totpSetup, 'POST', '/api/v1/auth/totp/setup', { cookie: sid });
    const confirm = await call(totpConfirm, 'POST', '/api/v1/auth/totp/confirm', {
      cookie: sid,
      body: { code: await totpCode(setup.json.secret) },
    });
    expect(confirm.status).toBe(200);
    const full = cookieValue(confirm.setCookie) as string;
    expect(full).not.toBe(sid);
    const after = await call(me, 'GET', '/api/v1/me', { cookie: full });
    expect(after.json).toMatchObject({ session: { mfaPassed: true }, role: 'member', org: { id: x.orgId } });
    // Pinned: only this org is listed and switching away is refused.
    const other = await seedOrg(t.db);
    await t.db.execute(
      sql`insert into memberships (org_id, user_id, role, status) values (${other.orgId}, ${x.member.userId}, 'member', 'active')`,
    );
    const again = await call(me, 'GET', '/api/v1/me', { cookie: full });
    expect(again.json.orgs.map((o: { id: string }) => o.id)).toEqual([x.orgId]);
    const sw = await call(orgSwitch, 'POST', '/api/v1/orgs/switch', { cookie: full, body: { orgId: other.orgId } });
    expect(sw.status).toBe(403);
    expect(sw.json.error.details.reason).toBe('sso_session_pinned');
    const slug = `pinned-${Date.now()}`;
    const create = await call(orgsRoute, 'POST', '/api/v1/orgs', {
      cookie: full,
      body: { name: 'Side business', slug },
    });
    expect(create.status).toBe(403);
    expect(create.json.error.details.reason).toBe('sso_session_pinned');
    const exists = await t.db.execute(sql`select 1 from orgs where slug = ${slug}`);
    expect(exists.rows).toHaveLength(0);
  });

  it('redirects failures to the login page with a stable reason', async () => {
    const unknown = await call(start, 'GET', '/api/v1/auth/sso/start', { query: { connection: 'sso_nope' } });
    expect(unknown.status).toBe(302);
    expect(unknown.headers.get('location')).toBe('http://localhost:3000/vi/login?sso_error=sso_connection_unavailable');
    const s = await call(start, 'GET', '/api/v1/auth/sso/start', { query: { connection: connId } });
    const { code, state } = idp.authorize(s.headers.get('location') as string, {
      sub: 's1',
      email: `lan@${DOMAIN}`,
      email_verified: true,
    });
    // No binding cookie (link opened in another browser / login CSRF attempt).
    const noCookie = await call(callback, 'GET', '/api/v1/auth/sso/callback', { query: { code, state } });
    expect(noCookie.headers.get('location')).toBe('http://localhost:3000/vi/login?sso_error=sso_browser_mismatch');
    expect(cookieValue(noCookie.setCookie)).toBeNull();
    const missing = await call(callback, 'GET', '/api/v1/auth/sso/callback', { query: { error: 'access_denied' } });
    expect(missing.headers.get('location')).toBe('http://localhost:3000/vi/login?sso_error=sso_state_missing');
    // Tampered ID token.
    const s2 = await call(start, 'GET', '/api/v1/auth/sso/start', { query: { connection: connId } });
    const tampered = idp.authorize(
      s2.headers.get('location') as string,
      { sub: 's1', email: `lan@${DOMAIN}`, email_verified: true },
      { corruptSignature: true },
    );
    const bad = await call(callback, 'GET', '/api/v1/auth/sso/callback', {
      query: tampered,
      headers: { cookie: `pc_sso_state=${stateCookie(s2.setCookie)}` },
    });
    expect(bad.headers.get('location')).toBe('http://localhost:3000/vi/login?sso_error=sso_id_token_invalid');
  });
});
