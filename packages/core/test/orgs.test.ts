import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { auth, orgs } from '../src/index';
import { one, rows } from '../src/lib/sql';
import {
  auditRows,
  createSession,
  createTestDb,
  createUser,
  type SeededOrg,
  seedOrg,
  type TestDb,
} from '../src/testing';
import { expectCode } from './helpers/expect';

let t: TestDb;
let o: SeededOrg;
let other: SeededOrg;
beforeAll(async () => {
  t = await createTestDb();
  o = await seedOrg(t.db, { machines: true, agents: true });
  other = await seedOrg(t.db);
});
afterAll(async () => {
  await t?.drop();
});

describe('createOrg', () => {
  it('creates org, owner membership, default policies and 5 localized templates, audited', async () => {
    const u = await createUser(t.db, { name: 'Jane Doe', locale: 'en' });
    const org = await orgs.createOrg(t.db, {
      ownerUserId: u.userId,
      name: '  Acme   Corp ',
      slug: 'Acme-Corp',
      locale: 'en',
    });
    expect(org).toMatchObject({ name: 'Acme Corp', slug: 'acme-corp', locale: 'en', plan: 'standard' });
    expect(org.policies.login).toEqual({ requireMfa: true, passkey: true, totp: true, sms: false, sessionHours: 12 });
    expect(org.policies.session).toMatchObject({
      clipboardOut: false,
      clipboardIn: true,
      watermark: true,
      idleLockMinutes: 15,
      selfAddPhysical: true,
    });
    expect(org.policies.ai).toEqual({
      employeeAttach: true,
      maxPerMachine: 1,
      keepOn: true,
      blockWeb: true,
      recordDays: 30,
    });
    expect(org.policies.backup).toMatchObject({
      offsite: 'pc_cloud',
      schedule: 'daily_2300',
      keepDaily: 14,
      keepWeekly: 8,
      keepMonthly: 12,
      immutableDays: 30,
      autoFailover: true,
    });
    const tpls = await rows<{ name: string; forAgents: boolean }>(
      t.db,
      sql`select name, for_agents as "forAgents" from templates where org_id = ${org.id} order by name`,
    );
    expect(tpls.map((x) => x.name).sort()).toEqual(
      ['AI agent Linux', 'AI agent Windows', 'Accounting standard', 'Office standard', 'Sales'].sort(),
    );
    expect(tpls.filter((x) => x.forAgents)).toHaveLength(2);
    const vi = await rows<{ name: string }>(t.db, sql`select name from templates where org_id = ${o.orgId}`);
    expect(vi.map((x) => x.name)).toContain('Văn phòng chuẩn');
    expect((await auditRows(t.db, org.id, 'org.create')).length).toBe(1);
    const m = await one<{ role: string }>(
      t.db,
      sql`select role from memberships where org_id = ${org.id} and user_id = ${u.userId}`,
    );
    expect(m?.role).toBe('owner');
  });

  it('rejects taken, reserved and malformed slugs', async () => {
    const u = await createUser(t.db, { name: 'X' });
    await expectCode(orgs.createOrg(t.db, { ownerUserId: u.userId, name: 'Dup', slug: o.slug }), 'CONFLICT');
    await expectCode(orgs.createOrg(t.db, { ownerUserId: u.userId, name: 'Res', slug: 'api' }), 'VALIDATION');
    await expectCode(orgs.createOrg(t.db, { ownerUserId: u.userId, name: 'Bad', slug: 'no spaces!' }), 'VALIDATION');
    await expectCode(orgs.createOrg(t.db, { ownerUserId: u.userId, name: 'B', slug: 'ok-slug' }), 'VALIDATION');
    await expectCode(
      orgs.createOrg(t.db, { ownerUserId: 'usr_missing', name: 'Missing', slug: 'missing-owner' }),
      'NOT_FOUND',
    );
  });
});

describe('get/update org', () => {
  it('any member reads; only owner/admin update; audited', async () => {
    expect((await orgs.getOrg(o.ctx.member)).id).toBe(o.orgId);
    await expectCode(orgs.updateOrg(o.ctx.member, { name: 'Hack' }), 'FORBIDDEN');
    await expectCode(orgs.updateOrg(o.ctx.support, { name: 'Hack' }), 'FORBIDDEN');
    const u = await orgs.updateOrg(o.ctx.admin, { name: 'Công ty Mới', timezone: 'Asia/Bangkok' });
    expect(u).toMatchObject({ name: 'Công ty Mới', timezone: 'Asia/Bangkok' });
    await expectCode(orgs.updateOrg(o.ctx.admin, { timezone: 'Mars/Olympus' }), 'VALIDATION');
    await expectCode(orgs.updateOrg(o.ctx.admin, { slug: other.slug }), 'CONFLICT');
    await expectCode(orgs.updateOrg(o.ctx.admin, { plan: 'enterprise' } as never), 'VALIDATION');
    const a = await auditRows(t.db, o.orgId, 'org.update');
    expect(a[0]?.meta.changed).toEqual(expect.arrayContaining(['name', 'timezone']));
  });
});

describe('policies', () => {
  it('deep-merges, validates, keeps literal-true guarantees, audits changed keys', async () => {
    const p = await orgs.updatePolicies(o.ctx.owner, {
      session: { clipboardOut: true, idleLockMinutes: 30 },
      ai: { maxPerMachine: 2 },
    });
    expect(p.session.clipboardOut).toBe(true);
    expect(p.session.idleLockMinutes).toBe(30);
    expect(p.session.download).toBe(true); // untouched
    expect(p.ai.maxPerMachine).toBe(2);
    const a = await auditRows(t.db, o.orgId, 'policy.update');
    expect(a.at(-1)?.meta.changed).toEqual(
      expect.arrayContaining(['session.clipboardOut', 'session.idleLockMinutes', 'ai.maxPerMachine']),
    );
    await expectCode(orgs.updatePolicies(o.ctx.owner, { login: { requireMfa: false as never } }), 'VALIDATION');
    await expectCode(orgs.updatePolicies(o.ctx.owner, { remote: { alwaysAsk: false as never } }), 'VALIDATION');
    await expectCode(orgs.updatePolicies(o.ctx.owner, { ai: { blockWeb: false as never } }), 'VALIDATION');
    await expectCode(orgs.updatePolicies(o.ctx.owner, { login: { sessionHours: 5 as never } }), 'VALIDATION');
    await expectCode(orgs.updatePolicies(o.ctx.owner, { session: { evil: true } as never }), 'VALIDATION');
    await expectCode(orgs.updatePolicies(o.ctx.support, { session: { print: true } }), 'FORBIDDEN');
    await expectCode(orgs.updatePolicies(o.ctx.member, { session: { print: true } }), 'FORBIDDEN');
    // keyFingerprint is server-managed.
    const before = (await orgs.getOrg(o.ctx.owner)).policies.backup.keyFingerprint;
    const after = await orgs.updatePolicies(o.ctx.owner, { backup: { keyFingerprint: 'x', schedule: 'twice_daily' } });
    expect(after.backup.keyFingerprint).toBe(before);
    expect(after.backup.schedule).toBe('twice_daily');
    // S3 target validates.
    await expectCode(
      orgs.updatePolicies(o.ctx.owner, {
        backup: { offsite: 's3', s3: { endpoint: 'nope', bucket: 'b', accessKeyId: 'k', objectLock: true } },
      }),
      'VALIDATION',
    );
    const s3 = await orgs.updatePolicies(o.ctx.owner, {
      backup: {
        offsite: 's3',
        s3: { endpoint: 'https://s3.example.com', bucket: 'pc-backups', accessKeyId: 'AKIA', objectLock: true },
      },
    });
    expect(s3.backup.s3?.bucket).toBe('pc-backups');
    // No-op patch writes no audit.
    const n = (await auditRows(t.db, o.orgId, 'policy.update')).length;
    await orgs.updatePolicies(o.ctx.owner, { session: { clipboardOut: true } });
    expect((await auditRows(t.db, o.orgId, 'policy.update')).length).toBe(n);
  });
});

describe('overview and usage', () => {
  it('overview is staff-only with aggregated counts', async () => {
    const ov = await orgs.overview(o.ctx.support);
    expect(ov.machines).toEqual({ total: 4, running: 4, stopped: 0, physical: 0 });
    expect(ov.members.total).toBe(5);
    expect(ov.agents).toEqual({ total: 1, active: 1, resting: 0 });
    expect(ov.hosts).toEqual({ total: 1, online: 1 });
    expect(ov.activeAgents[0]?.name).toBe('Trợ lý Kế toán');
    expect(ov.recentAudit.length).toBeGreaterThan(0);
    await expectCode(orgs.overview(o.ctx.member), 'FORBIDDEN');
  });

  it('flags offline hosts and nearly-full disks', async () => {
    const x = await seedOrg(t.db, {
      hosts: [
        { name: 'Full', diskGb: 1000, diskUsedGb: 950 },
        { name: 'Down', status: 'offline' },
      ],
    });
    const ov = await orgs.overview(x.ctx.owner);
    expect(ov.attention.find((a) => a.kind === 'disk')).toMatchObject({
      severity: 'error',
      data: { hostName: 'Full', usedPct: 95, freeGb: 50 },
    });
    expect(ov.attention.find((a) => a.kind === 'host_offline')).toMatchObject({
      severity: 'error',
      data: { hostName: 'Down' },
    });
  });

  it('usage is owner/admin only', async () => {
    const u = await orgs.usage(o.ctx.admin);
    expect(u.users).toBe(5);
    expect(u.agents).toBe(1);
    expect(new Date(u.periodEnd).getTime()).toBeGreaterThan(new Date(u.periodStart).getTime());
    await expectCode(orgs.usage(o.ctx.support), 'FORBIDDEN');
  });
});

describe('deleteOrg', () => {
  it('owner only, requires the exact name, frees the slug, ends org sessions, audited', async () => {
    const x = await seedOrg(t.db);
    const tok = await createSession(t.db, x.member.userId, { orgId: x.orgId });
    await expectCode(orgs.deleteOrg(x.ctx.admin, x.name), 'FORBIDDEN');
    await expectCode(orgs.deleteOrg(x.ctx.owner, 'wrong name'), 'VALIDATION');
    await orgs.deleteOrg(x.ctx.owner, ` ${x.name} `);
    await expectCode(auth.ctxFromSession(t.db, tok), 'FORBIDDEN');
    expect(await orgs.listMyOrgs(t.db, x.owner.userId)).toEqual([]);
    await expectCode(orgs.getOrg(x.ctx.owner), 'NOT_FOUND');
    const u = await createUser(t.db, { name: 'Reuse' });
    expect((await orgs.createOrg(t.db, { ownerUserId: u.userId, name: 'Reused', slug: x.slug })).slug).toBe(x.slug);
    expect((await auditRows(t.db, x.orgId, 'org.delete')).length).toBe(1);
  });
});

describe('transferOwnership', () => {
  it('owner hands over to an active member and becomes admin; audited; guarded', async () => {
    const x = await seedOrg(t.db);
    await expectCode(orgs.transferOwnership(x.ctx.admin, x.member.userId), 'FORBIDDEN');
    await expectCode(orgs.transferOwnership(x.ctx.owner, x.owner.userId), 'VALIDATION');
    await expectCode(orgs.transferOwnership(x.ctx.owner, other.member.userId), 'NOT_FOUND');
    await t.db.execute(
      sql`update memberships set status = 'invited' where org_id = ${x.orgId} and user_id = ${x.member2.userId}`,
    );
    await expectCode(orgs.transferOwnership(x.ctx.owner, x.member2.userId), 'VALIDATION');
    await orgs.transferOwnership(x.ctx.owner, x.member.userId);
    const roles = await rows<{ userId: string; role: string }>(
      t.db,
      sql`select user_id as "userId", role from memberships where org_id = ${x.orgId} and role in ('owner', 'admin') order by role`,
    );
    expect(roles.find((r) => r.role === 'owner')?.userId).toBe(x.member.userId);
    expect(roles.filter((r) => r.role === 'admin').map((r) => r.userId)).toContain(x.owner.userId);
    expect((await auditRows(t.db, x.orgId, 'org.transfer_ownership')).length).toBe(1);
    const tok = await createSession(t.db, x.owner.userId, { orgId: x.orgId });
    expect((await auth.ctxFromSession(t.db, tok)).actor).toMatchObject({ role: 'admin' });
  });
});
