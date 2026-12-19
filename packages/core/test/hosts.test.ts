import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hosts, normalizeRegistrationCode } from '../src/index';
import { one } from '../src/lib/sql';
import { auditRows, createMachine, createTestDb, type SeededOrg, seedOrg, type TestDb } from '../src/testing';
import { expectCode } from './helpers/expect';

let t: TestDb;
let o: SeededOrg;
let other: SeededOrg;
beforeAll(async () => {
  t = await createTestDb();
  o = await seedOrg(t.db);
  other = await seedOrg(t.db);
});
afterAll(async () => {
  await t?.drop();
});

const reg = (code: string, ip = '198.51.100.1') =>
  hosts.registerHost(t.db, {
    code,
    name: 'Máy chủ Đà Nẵng',
    platform: 'mock',
    os: 'Mock OS',
    cpuCores: 16,
    ramMb: 65536,
    diskGb: 2000,
    agentVersion: '2.4.1',
    ip,
  });

describe('registration', () => {
  it('normalises codes', () => {
    expect(normalizeRegistrationCode(' pcr-7f3k 92qd-lm8x ')).toBe('PCR-7F3K-92QD-LM8X');
    expect(normalizeRegistrationCode('7F3K92QDLM8X')).toBe('PCR-7F3K-92QD-LM8X');
    expect(normalizeRegistrationCode('PCR-123')).toBe('');
  });

  it('admin creates a single-use 24h code; host registers and authenticates with its token', async () => {
    const { code, expiresAt } = await hosts.createRegistrationCode(o.ctx.admin);
    expect(code).toMatch(/^PCR-[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}$/);
    expect(new Date(expiresAt).getTime() - Date.now()).toBeGreaterThan(23.9 * 3_600_000);
    const stored = await one<{ n: number }>(
      t.db,
      sql`select count(*)::int as n from registration_codes where code_hash = ${code}`,
    );
    expect(stored?.n).toBe(0); // only the hash is stored
    const r = await reg(code.toLowerCase());
    expect(r.orgId).toBe(o.orgId);
    expect(r.token).toMatch(/^pch_/);
    expect(await hosts.authenticateHost(t.db, r.token)).toEqual({ hostId: r.hostId, orgId: o.orgId });
    expect(await hosts.authenticateHost(t.db, 'pch_wrong')).toBeNull();
    expect(await hosts.authenticateHost(t.db, 'not-a-token')).toBeNull();
    await expectCode(reg(code), 'UNAUTHENTICATED', 'invalid_registration_code');
    const h = await hosts.getHost(o.ctx.admin, r.hostId);
    expect(h).toMatchObject({
      status: 'registering',
      cpuCores: 16,
      ramMb: 65536,
      ramAllocatedMb: 0,
      machineCount: 0,
      platform: 'mock',
    });
    expect((await auditRows(t.db, o.orgId, 'host.register'))[0]).toMatchObject({
      actorType: 'host',
      actorId: r.hostId,
    });
    expect((await auditRows(t.db, o.orgId, 'host.registration_code')).length).toBe(1);
  });

  it('expired / unknown codes and RBAC', async () => {
    const { code } = await hosts.createRegistrationCode(o.ctx.owner);
    await t.db.execute(
      sql`update registration_codes set expires_at = now() - interval '1 second' where used_at is null`,
    );
    await expectCode(reg(code), 'UNAUTHENTICATED');
    await expectCode(reg('PCR-AAAA-BBBB-CCCC'), 'UNAUTHENTICATED');
    await expectCode(reg('short'), 'UNAUTHENTICATED');
    await expectCode(hosts.createRegistrationCode(o.ctx.support), 'FORBIDDEN');
    await expectCode(hosts.createRegistrationCode(o.ctx.member), 'FORBIDDEN');
    await expectCode(
      hosts.registerHost(t.db, {
        code,
        name: '',
        platform: 'vmware' as never,
        os: '',
        cpuCores: -1,
        ramMb: 0,
        diskGb: 0,
        agentVersion: '',
      }),
      'VALIDATION',
    );
  });

  it('rate limits registration attempts per IP', async () => {
    for (let i = 0; i < 20; i++) await expectCode(reg('PCR-AAAA-BBBB-CCCC', '192.0.2.77'), 'UNAUTHENTICATED');
    await expectCode(reg('PCR-AAAA-BBBB-CCCC', '192.0.2.77'), 'RATE_LIMITED');
  });
});

describe('heartbeats and offline sweeper', () => {
  it('records a batch in one statement, keeps the newest beat, marks online, audits returns from offline', async () => {
    const x = await seedOrg(t.db, { hosts: [{ status: 'registering' }, { status: 'offline' }, {}] });
    const [h1, h2, h3] = x.hostIds as [string, string, string];
    const now = Date.now();
    const m = await createMachine(t.db, x.orgId, { name: 'VM', kind: 'employee', hostId: h3, status: 'running' });
    const ref = (await one<{ ref: string }>(t.db, sql`select external_ref as ref from machines where id = ${m}`))
      ?.ref as string;
    await hosts.recordHeartbeats(t.db, [
      { hostId: h1, cpuPct: 10, diskUsedGb: 100, at: new Date(now - 2000) },
      { hostId: h1, cpuPct: 55, diskUsedGb: 120, at: new Date(now) },
      { hostId: h2, cpuPct: 250, diskUsedGb: -5, at: new Date(now) },
      { hostId: h3, cpuPct: 5, diskUsedGb: 300, at: new Date(now), vms: [{ externalRef: ref, status: 'stopped' }] },
      { hostId: 'hst_unknown', cpuPct: 1, diskUsedGb: 1, at: new Date(now) },
    ]);
    const a = await hosts.getHost(x.ctx.admin, h1);
    expect(a).toMatchObject({ status: 'online', cpuPct: 55, diskUsedGb: 120 });
    const b = await hosts.getHost(x.ctx.admin, h2);
    expect(b).toMatchObject({ status: 'online', cpuPct: 100, diskUsedGb: 0 });
    expect((await auditRows(t.db, x.orgId, 'host.online')).map((r) => r.targetId)).toEqual([h2]);
    const ms = await one<{ status: string }>(t.db, sql`select status from machines where id = ${m}`);
    expect(ms?.status).toBe('stopped');
    await hosts.recordHeartbeats(t.db, []);
  });

  it('markStaleHostsOffline flips silent hosts and audits host.offline', async () => {
    const x = await seedOrg(t.db, { hosts: [{}, {}] });
    const [h1, h2] = x.hostIds as [string, string];
    await t.db.execute(sql`update hosts set last_seen_at = now() - interval '5 minutes' where id = ${h1}`);
    const r = await hosts.markStaleHostsOffline(t.db, 120_000);
    expect(r.filter((h) => h.orgId === x.orgId)).toEqual([{ hostId: h1, orgId: x.orgId }]);
    expect((await hosts.getHost(x.ctx.admin, h1)).status).toBe('offline');
    expect((await hosts.getHost(x.ctx.admin, h2)).status).toBe('online');
    const ev = await auditRows(t.db, x.orgId, 'host.offline');
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ actorType: 'system', targetId: h1 });
    expect((await hosts.markStaleHostsOffline(t.db, 120_000)).filter((h) => h.orgId === x.orgId)).toEqual([]);
  });
});

describe('list / get / update / remove', () => {
  it('lists with allocation aggregates; staff only; tenancy', async () => {
    const x = await seedOrg(t.db, { machines: true, hosts: [{ name: 'Máy chủ Hà Nội' }, { name: 'Phòng kế toán' }] });
    const list = await hosts.listHosts(x.ctx.support, {});
    expect(list.total).toBe(2);
    const hn = list.items.find((h) => h.name === 'Máy chủ Hà Nội');
    expect(hn).toMatchObject({ machineCount: 4, ramAllocatedMb: 4 * 4096 });
    expect((await hosts.listHosts(x.ctx.admin, { q: 'may chu ha noi' })).items.map((h) => h.name)).toEqual([
      'Máy chủ Hà Nội',
    ]);
    expect((await hosts.listHosts(x.ctx.admin, { limit: 1 })).nextCursor).toBeTruthy();
    await expectCode(hosts.listHosts(x.ctx.member, {}), 'FORBIDDEN');
    await expectCode(hosts.getHost(x.ctx.admin, other.hostIds[0] as string), 'NOT_FOUND');
  });

  it('update (admin, audited) and remove (refuses while machines exist)', async () => {
    const x = await seedOrg(t.db, { machines: true, hosts: [{}, {}] });
    const [busy, empty] = x.hostIds as [string, string];
    const u = await hosts.updateHost(x.ctx.admin, busy, { name: '  Máy chủ   mới ', location: 'Tầng 3' });
    expect(u).toMatchObject({ name: 'Máy chủ mới', location: 'Tầng 3' });
    await expectCode(hosts.updateHost(x.ctx.support, busy, { name: 'x' }), 'FORBIDDEN');
    await expectCode(hosts.updateHost(x.ctx.admin, other.hostIds[0] as string, { name: 'x' }), 'NOT_FOUND');
    const e = await expectCode(hosts.removeHost(x.ctx.admin, busy), 'CONFLICT', 'host_has_machines');
    expect(e.details?.machineCount).toBe(4);
    await hosts.removeHost(x.ctx.owner, empty);
    await expectCode(hosts.getHost(x.ctx.admin, empty), 'NOT_FOUND');
    await expectCode(hosts.removeHost(x.ctx.owner, empty), 'NOT_FOUND');
    expect((await auditRows(t.db, x.orgId, 'host.remove')).length).toBe(1);
    expect((await auditRows(t.db, x.orgId, 'host.update')).length).toBe(1);
  });
});
