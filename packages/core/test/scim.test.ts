import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { auth, members, ScimError, scim, sso } from '../src/index';
import { sha256 } from '../src/lib/crypto';
import { one } from '../src/lib/sql';
import {
  addMember,
  auditRows,
  createSession,
  createTestDb,
  type SeededOrg,
  seedOrg,
  type TestDb,
} from '../src/testing';
import { expectAppError, expectCode } from './helpers/expect';

let t: TestDb;
let x: SeededOrg;
let token: string;

async function scimErr(p: Promise<unknown>, status: number, scimType?: string): Promise<ScimError> {
  const e = await p.then(
    () => null,
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(ScimError);
  expect((e as ScimError).status).toBe(status);
  if (scimType) expect((e as ScimError).scimType).toBe(scimType);
  return e as ScimError;
}

beforeAll(async () => {
  t = await createTestDb();
  x = await seedOrg(t.db, { machines: true });
});
afterAll(async () => {
  await t?.drop();
});

describe('SCIM admin', () => {
  it('can only be turned on after SSO; owner/admin only', async () => {
    expect(await scim.getConfig(x.ctx.owner)).toMatchObject({
      enabled: false,
      ssoReady: false,
      baseUrl: 'http://localhost:3000/api/v1/scim/v2',
    });
    await expectAppError(scim.enable(x.ctx.owner), 'CONFLICT', { reason: 'sso_required' });
    await sso.createConnection(x.ctx.owner, {
      provider: 'google',
      clientId: 'g',
      clientSecret: 's',
      allowedDomains: ['minhan-scim.vn'],
      enabled: true,
    });
    await expectCode(scim.enable(x.ctx.support), 'FORBIDDEN');
    await expectCode(scim.getConfig(x.ctx.member), 'FORBIDDEN');
    const r = await scim.enable(x.ctx.admin);
    token = r.token;
    expect(token).toMatch(/^pc_scim_[A-Za-z0-9_-]{43}$/);
    expect(r.config).toMatchObject({
      enabled: true,
      ssoReady: true,
      tokenHint: `…${token.slice(-4)}`,
      lastUsedAt: null,
    });
    const row = await one<{ h: string }>(t.db, sql`select token_hash as h from scim_tokens where org_id = ${x.orgId}`);
    expect(row?.h).toBe(sha256(token));
    expect(await scim.authenticate(t.db, token)).toEqual({ orgId: x.orgId });
    expect((await scim.getConfig(x.ctx.owner)).lastUsedAt).not.toBeNull();
    expect(await scim.authenticate(t.db, 'pc_scim_wrong')).toBeNull();
    expect(await scim.authenticate(t.db, 'Bearer junk')).toBeNull();
  });

  it('rotates (old token dies) and disables; audited', async () => {
    const old = token;
    const r = await scim.rotate(x.ctx.owner);
    token = r.token;
    expect(await scim.authenticate(t.db, old)).toBeNull();
    expect(await scim.authenticate(t.db, token)).toEqual({ orgId: x.orgId });
    await scim.disable(x.ctx.owner);
    expect(await scim.authenticate(t.db, token)).toBeNull();
    await expectCode(scim.rotate(x.ctx.owner), 'NOT_FOUND');
    token = (await scim.enable(x.ctx.owner)).token;
    expect((await auditRows(t.db, x.orgId)).filter((a) => a.action.startsWith('scim.')).map((a) => a.action)).toEqual([
      'scim.enable',
      'scim.rotate',
      'scim.disable',
      'scim.enable',
    ]);
  });
});

describe('SCIM Users', () => {
  let userId: string;

  it('creates an active member without an invite (409 on duplicates)', async () => {
    const u = await scim.createUser(t.db, x.orgId, {
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
      userName: 'Hoa.Nguyen@minhan-scim.vn',
      name: { givenName: 'Hoa', familyName: 'Nguyễn' },
      externalId: '00u1abcd',
      active: true,
    });
    userId = u.id;
    expect(u).toMatchObject({
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
      userName: 'hoa.nguyen@minhan-scim.vn',
      displayName: 'Hoa Nguyễn',
      externalId: '00u1abcd',
      active: true,
      emails: [{ value: 'hoa.nguyen@minhan-scim.vn', primary: true, type: 'work' }],
      meta: { resourceType: 'User', location: `http://localhost:3000/api/v1/scim/v2/Users/${u.id}` },
    });
    const m = await members.getMember(x.ctx.owner, u.id);
    expect(m).toMatchObject({ status: 'active', role: 'member', email: 'hoa.nguyen@minhan-scim.vn' });
    const row = await one<{ by: string }>(
      t.db,
      sql`select provisioned_by as by from memberships where org_id = ${x.orgId} and user_id = ${u.id}`,
    );
    expect(row?.by).toBe('scim');
    expect((await auditRows(t.db, x.orgId, 'member.join')).at(-1)).toMatchObject({
      actorType: 'system',
      targetId: u.id,
      meta: { via: 'scim' },
    });
    await scimErr(scim.createUser(t.db, x.orgId, { userName: 'hoa.nguyen@minhan-scim.vn' }), 409, 'uniqueness');
    await scimErr(scim.createUser(t.db, x.orgId, { userName: 'not-an-email' }), 400, 'invalidValue');
    await scimErr(scim.createUser(t.db, x.orgId, ['array']), 400, 'invalidSyntax');
    // Email in emails[] when userName is not an address (some IdPs).
    const viaEmails = await scim.createUser(t.db, x.orgId, {
      userName: 'EMP-42',
      emails: [{ value: 'emp42@minhan-scim.vn', primary: true }],
      displayName: 'Nhân viên 42',
    });
    expect(viaEmails.userName).toBe('emp42@minhan-scim.vn');
  });

  it('lists with filters and pagination', async () => {
    const all = await scim.listUsers(t.db, x.orgId, {});
    expect(all.schemas).toEqual(['urn:ietf:params:scim:api:messages:2.0:ListResponse']);
    expect(all.totalResults).toBe(7); // 5 seeded + 2 created
    const byName = await scim.listUsers(t.db, x.orgId, { filter: 'userName eq "HOA.NGUYEN@minhan-scim.vn"' });
    expect(byName).toMatchObject({ totalResults: 1, itemsPerPage: 1, startIndex: 1 });
    expect(byName.Resources[0]?.id).toBe(userId);
    expect((await scim.listUsers(t.db, x.orgId, { filter: 'externalId eq "00u1abcd"' })).totalResults).toBe(1);
    expect(
      (await scim.listUsers(t.db, x.orgId, { filter: 'emails.value eq "emp42@minhan-scim.vn"' })).totalResults,
    ).toBe(1);
    expect((await scim.listUsers(t.db, x.orgId, { filter: 'userName eq "nobody@x.vn"' })).totalResults).toBe(0);
    const page = await scim.listUsers(t.db, x.orgId, { startIndex: '3', count: '2' });
    expect(page).toMatchObject({ totalResults: 7, startIndex: 3, itemsPerPage: 2 });
    expect((await scim.listUsers(t.db, x.orgId, { count: 0 })).Resources).toEqual([]);
    await scimErr(scim.listUsers(t.db, x.orgId, { filter: 'name.familyName co "N"' }), 400, 'invalidFilter');
  });

  it('PATCH active=false offboards (keep_off); Entra-style "True" reopens', async () => {
    const sid = await createSession(t.db, userId, { orgId: x.orgId });
    const off = await scim.patchUser(t.db, x.orgId, userId, {
      schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
      Operations: [{ op: 'replace', value: { active: false } }],
    });
    expect(off.active).toBe(false);
    expect((await members.getMember(x.ctx.owner, userId)).status).toBe('suspended');
    expect(await auth.getSession(t.db, sid)).toBeNull(); // sessions ended
    const offAudit = (await auditRows(t.db, x.orgId, 'member.offboard')).at(-1);
    expect(offAudit).toMatchObject({ actorType: 'system', targetId: userId, meta: { machine: 'keep_off' } });
    // Idempotent.
    expect(
      (await scim.patchUser(t.db, x.orgId, userId, { Operations: [{ op: 'Replace', path: 'active', value: 'False' }] }))
        .active,
    ).toBe(false);
    const on = await scim.patchUser(t.db, x.orgId, userId, {
      Operations: [{ op: 'Replace', path: 'active', value: 'True' }],
    });
    expect(on.active).toBe(true);
    expect((await members.getMember(x.ctx.owner, userId)).status).toBe('active');
    // Names + externalId.
    const renamed = await scim.patchUser(t.db, x.orgId, userId, {
      Operations: [
        { op: 'replace', path: 'name.givenName', value: 'Hoà' },
        { op: 'replace', path: 'name.familyName', value: 'Nguyễn Thị' },
        { op: 'add', path: 'externalId', value: '00u9' },
        { op: 'add', path: 'phoneNumbers', value: [{ value: '+84' }] },
      ],
    });
    expect(renamed).toMatchObject({ displayName: 'Hoà Nguyễn Thị', externalId: '00u9' });
    await scimErr(scim.patchUser(t.db, x.orgId, userId, { Operations: [] }), 400, 'invalidSyntax');
    await scimErr(
      scim.patchUser(t.db, x.orgId, userId, { Operations: [{ op: 'move', path: 'active' }] }),
      400,
      'invalidSyntax',
    );
    await scimErr(
      scim.patchUser(t.db, x.orgId, userId, { Operations: [{ op: 'replace', path: 'active', value: 'maybe' }] }),
      400,
      'invalidValue',
    );
    await scimErr(
      scim.patchUser(t.db, x.orgId, userId, {
        Operations: [{ op: 'replace', path: 'userName', value: 'other@minhan-scim.vn' }],
      }),
      400,
      'mutability',
    );
  });

  it('PUT replaces profile/active; DELETE suspends; owner is protected; global names stay global', async () => {
    const put = await scim.replaceUser(t.db, x.orgId, userId, {
      userName: 'hoa.nguyen@minhan-scim.vn',
      displayName: 'Hoa N.',
      active: false,
    });
    expect(put).toMatchObject({ displayName: 'Hoa N.', active: false });
    await scimErr(scim.replaceUser(t.db, x.orgId, userId, { userName: 'changed@minhan-scim.vn' }), 400, 'mutability');
    await scim.replaceUser(t.db, x.orgId, userId, { userName: 'hoa.nguyen@minhan-scim.vn', active: true });
    await scim.deleteUser(t.db, x.orgId, userId);
    expect((await scim.getUser(t.db, x.orgId, userId)).active).toBe(false);
    await scim.deleteUser(t.db, x.orgId, userId); // idempotent
    await scimErr(scim.deleteUser(t.db, x.orgId, x.owner.userId), 403);
    await scimErr(
      scim.patchUser(t.db, x.orgId, x.owner.userId, { Operations: [{ op: 'replace', path: 'active', value: false }] }),
      403,
    );
    // Someone who also belongs to another org keeps their display name.
    const other = await seedOrg(t.db);
    await addMember(t.db, other.orgId, x.member.userId, 'member');
    const r = await scim.patchUser(t.db, x.orgId, x.member.userId, {
      Operations: [{ op: 'replace', path: 'displayName', value: 'Renamed By Directory' }],
    });
    expect(r.displayName).toBe(x.member.name);
  });

  it('is tenant-isolated and reports 404s in SCIM form', async () => {
    const other = await seedOrg(t.db);
    await scimErr(scim.getUser(t.db, x.orgId, other.member.userId), 404);
    await scimErr(scim.getUser(t.db, other.orgId, userId), 404);
    await scimErr(
      scim.patchUser(t.db, other.orgId, userId, { Operations: [{ op: 'replace', path: 'active', value: false }] }),
      404,
    );
    expect(new ScimError(404, 'User not found').toJSON()).toEqual({
      schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'],
      status: '404',
      detail: 'User not found',
    });
  });

  it('deleting the last enabled SSO connection turns directory sync off', async () => {
    const [c] = await sso.listConnections(x.ctx.owner);
    await sso.deleteConnection(x.ctx.owner, c?.id as string);
    expect(await scim.authenticate(t.db, token)).toBeNull();
    expect((await scim.getConfig(x.ctx.owner)).enabled).toBe(false);
  });

  it('describes itself (ServiceProviderConfig, Schemas, ResourceTypes)', () => {
    expect(scim.serviceProviderConfig()).toMatchObject({
      patch: { supported: true },
      filter: { supported: true },
      bulk: { supported: false },
    });
    expect(scim.schemas().Resources[0]?.id).toBe('urn:ietf:params:scim:schemas:core:2.0:User');
    expect(scim.resourceTypes().Resources[0]).toMatchObject({ id: 'User', endpoint: '/Users' });
  });
});
