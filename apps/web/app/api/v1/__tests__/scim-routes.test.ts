import { sso } from '@pc/core';
import { createSession, type SeededOrg, seedOrg, type TestDb } from '@pc/core/testing';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as scimRotate from '@/app/api/v1/org/scim/rotate/route';
import * as scimAdmin from '@/app/api/v1/org/scim/route';
import * as resourceTypes from '@/app/api/v1/scim/v2/ResourceTypes/route';
import * as schemas from '@/app/api/v1/scim/v2/Schemas/route';
import * as spc from '@/app/api/v1/scim/v2/ServiceProviderConfig/route';
import * as userItem from '@/app/api/v1/scim/v2/Users/[id]/route';
import * as users from '@/app/api/v1/scim/v2/Users/route';
import { call, useTestDb } from '@/test/api/helpers';

let t: TestDb;
let x: SeededOrg;
let ownerSid: string;
let token: string;
const bearer = (tok: string) => ({ authorization: `Bearer ${tok}` });

beforeAll(async () => {
  t = await useTestDb();
  x = await seedOrg(t.db);
  ownerSid = await createSession(t.db, x.owner.userId, { orgId: x.orgId });
});
afterAll(async () => {
  await t?.drop();
});

describe('/api/v1/org/scim (admin)', () => {
  it('needs SSO first, then returns the token once; rotate replaces it', async () => {
    const early = await call(scimAdmin, 'POST', '/api/v1/org/scim', { cookie: ownerSid });
    expect(early.status).toBe(409);
    expect(early.json.error.details.reason).toBe('sso_required');
    await sso.createConnection(x.ctx.owner, {
      provider: 'google',
      clientId: 'g',
      clientSecret: 's',
      allowedDomains: ['scim-api.vn'],
      enabled: true,
    });
    const on = await call(scimAdmin, 'POST', '/api/v1/org/scim', { cookie: ownerSid });
    expect(on.status).toBe(201);
    token = on.json.token;
    expect(token).toMatch(/^pc_scim_/);
    expect(on.json.config).toMatchObject({ enabled: true, baseUrl: 'http://localhost:3000/api/v1/scim/v2' });
    const cfg = await call(scimAdmin, 'GET', '/api/v1/org/scim', { cookie: ownerSid });
    expect(cfg.text).not.toContain(token);
    const memberSid = await createSession(t.db, x.member.userId, { orgId: x.orgId });
    expect((await call(scimAdmin, 'GET', '/api/v1/org/scim', { cookie: memberSid })).status).toBe(403);
    const rot = await call(scimRotate, 'POST', '/api/v1/org/scim/rotate', { cookie: ownerSid });
    expect(rot.status).toBe(200);
    const old = token;
    token = rot.json.token;
    expect((await call(users, 'GET', '/api/v1/scim/v2/Users', { headers: bearer(old) })).status).toBe(401);
  });
});

describe('/api/v1/scim/v2 (RFC 7644)', () => {
  it('requires the bearer token (cookies are not accepted) and answers in application/scim+json', async () => {
    const none = await call(users, 'GET', '/api/v1/scim/v2/Users');
    expect(none.status).toBe(401);
    expect(none.headers.get('content-type')).toBe('application/scim+json; charset=utf-8');
    expect(none.headers.get('www-authenticate')).toMatch(/^Bearer/);
    expect(none.json).toEqual({
      schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'],
      status: '401',
      detail: 'Invalid or missing bearer token',
    });
    expect((await call(users, 'GET', '/api/v1/scim/v2/Users', { cookie: ownerSid })).status).toBe(401);
    expect((await call(users, 'GET', '/api/v1/scim/v2/Users', { headers: bearer('pc_scim_nope') })).status).toBe(401);
  });

  it('creates, filters, patches, replaces and deletes users', async () => {
    const created = await call(users, 'POST', '/api/v1/scim/v2/Users', {
      headers: { ...bearer(token), 'content-type': 'application/scim+json' },
      origin: null, // IdPs send no Origin; bearer auth has no CSRF surface
      body: {
        schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
        userName: 'mai.tran@scim-api.vn',
        name: { givenName: 'Mai', familyName: 'Trần' },
        active: true,
      },
    });
    expect(created.status).toBe(201);
    expect(created.headers.get('location')).toBe(`http://localhost:3000/api/v1/scim/v2/Users/${created.json.id}`);
    expect(created.json).toMatchObject({ userName: 'mai.tran@scim-api.vn', displayName: 'Mai Trần', active: true });
    const id = created.json.id as string;
    const dup = await call(users, 'POST', '/api/v1/scim/v2/Users', {
      headers: bearer(token),
      body: { userName: 'mai.tran@scim-api.vn' },
    });
    expect(dup.status).toBe(409);
    expect(dup.json).toMatchObject({ status: '409', scimType: 'uniqueness' });

    const found = await call(users, 'GET', '/api/v1/scim/v2/Users', {
      headers: bearer(token),
      query: { filter: 'userName eq "mai.tran@scim-api.vn"' },
    });
    expect(found.json).toMatchObject({ totalResults: 1, Resources: [{ id }] });
    const badFilter = await call(users, 'GET', '/api/v1/scim/v2/Users', {
      headers: bearer(token),
      query: { filter: 'title pr' },
    });
    expect(badFilter.status).toBe(400);
    expect(badFilter.json.scimType).toBe('invalidFilter');

    const got = await call(userItem, 'GET', `/api/v1/scim/v2/Users/${id}`, { headers: bearer(token), params: { id } });
    expect(got.json.id).toBe(id);
    const off = await call(userItem, 'PATCH', `/api/v1/scim/v2/Users/${id}`, {
      headers: bearer(token),
      params: { id },
      origin: 'https://idp.example',
      body: {
        schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
        Operations: [{ op: 'Replace', path: 'active', value: 'False' }],
      },
    });
    expect(off.status).toBe(200);
    expect(off.json.active).toBe(false);
    const status = await t.db.execute(
      sql`select status from memberships where org_id = ${x.orgId} and user_id = ${id}`,
    );
    expect(status.rows[0]).toMatchObject({ status: 'suspended' });
    const put = await call(userItem, 'PUT', `/api/v1/scim/v2/Users/${id}`, {
      headers: bearer(token),
      params: { id },
      body: { userName: 'mai.tran@scim-api.vn', displayName: 'Mai T.', active: true },
    });
    expect(put.json).toMatchObject({ displayName: 'Mai T.', active: true });
    const del = await call(userItem, 'DELETE', `/api/v1/scim/v2/Users/${id}`, {
      headers: bearer(token),
      params: { id },
    });
    expect(del.status).toBe(204);
    expect(del.text).toBe('');
    const raw = await call(users, 'POST', '/api/v1/scim/v2/Users', { headers: bearer(token), rawBody: '{oops' });
    expect(raw.status).toBe(400);
    expect(raw.json.scimType).toBe('invalidSyntax');
    // Another org's token never reaches this org's people.
    const other = await seedOrg(t.db);
    await sso.createConnection(other.ctx.owner, {
      provider: 'google',
      clientId: 'g',
      clientSecret: 's',
      allowedDomains: ['other-scim.vn'],
      enabled: true,
    });
    const otherSid = await createSession(t.db, other.owner.userId, { orgId: other.orgId });
    const otherToken = (await call(scimAdmin, 'POST', '/api/v1/org/scim', { cookie: otherSid })).json.token as string;
    const cross = await call(userItem, 'GET', `/api/v1/scim/v2/Users/${id}`, {
      headers: bearer(otherToken),
      params: { id },
    });
    expect(cross.status).toBe(404);
  });

  it('publishes ServiceProviderConfig, Schemas and ResourceTypes', async () => {
    const s = await call(spc, 'GET', '/api/v1/scim/v2/ServiceProviderConfig', { headers: bearer(token) });
    expect(s.json).toMatchObject({ patch: { supported: true }, authenticationSchemes: [{ type: 'oauthbearertoken' }] });
    expect((await call(schemas, 'GET', '/api/v1/scim/v2/Schemas', { headers: bearer(token) })).json.totalResults).toBe(
      1,
    );
    expect(
      (await call(resourceTypes, 'GET', '/api/v1/scim/v2/ResourceTypes', { headers: bearer(token) })).json.Resources[0]
        .id,
    ).toBe('User');
  });

  it('rate limits per organisation with a SCIM 429', async () => {
    await t.db.execute(
      sql`insert into rate_limits (key, window_start, count) values (${`scim:${x.orgId}`}, now(), 1200)
          on conflict (key) do update set count = 1200, window_start = now()`,
    );
    const r = await call(users, 'GET', '/api/v1/scim/v2/Users', { headers: bearer(token) });
    expect(r.status).toBe(429);
    expect(r.headers.get('retry-after')).toBe('60');
    expect(r.json).toMatchObject({ status: '429' });
    await t.db.execute(sql`delete from rate_limits where key = ${`scim:${x.orgId}`}`);
  });
});
