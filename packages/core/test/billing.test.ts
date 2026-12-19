import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  billing,
  checkAllCloudCaps,
  checkCloudCap,
  cloudPrices,
  dueSlot,
  estimateCloudSpend,
  machines,
  orgs,
  runScheduledBackups,
  setCloudPrices,
} from '../src/index';
import { one, rows } from '../src/lib/sql';
import {
  auditRows,
  createHost,
  createMachine,
  createTestDb,
  type SeededOrg,
  seedOrg,
  type TestDb,
} from '../src/testing';
import { expectCode } from './helpers/expect';

let t: TestDb;
let o: SeededOrg;
let other: SeededOrg;
const GB = 1e9;

async function setOffsiteGb(orgId: string, machineId: string, gb: number) {
  await t.db.execute(
    sql`insert into backups (id, org_id, machine_id, started_at, finished_at, size_bytes, offsite, status, location)
        values (${`bak_${Math.random().toString(36).slice(2, 12)}`}, ${orgId}, ${machineId}, now(), now(), ${Math.round(gb * GB)}, true, 'ok', 'x')`,
  );
}

beforeAll(async () => {
  t = await createTestDb();
  o = await seedOrg(t.db, { machines: true, agents: true });
  other = await seedOrg(t.db, { machines: true });
});
afterEach(() => setCloudPrices(undefined));
afterAll(async () => {
  setCloudPrices(undefined);
  await t?.drop();
});

describe('prices are placeholders until configured', () => {
  it('reads unit prices from the environment only (no invented defaults)', () => {
    const prev = { ...process.env };
    delete process.env.PRICE_CLOUD_BACKUP_VND_PER_GB;
    delete process.env.PRICE_CLOUD_FAILOVER_VND_PER_HOUR;
    expect(cloudPrices()).toBeNull();
    process.env.PRICE_CLOUD_BACKUP_VND_PER_GB = '1200';
    expect(cloudPrices()).toBeNull(); // both are needed
    process.env.PRICE_CLOUD_FAILOVER_VND_PER_HOUR = '5000';
    expect(cloudPrices()).toEqual({ backupGb: 1200, failoverHour: 5000 });
    process.env.PRICE_CLOUD_FAILOVER_VND_PER_HOUR = '-1';
    expect(cloudPrices()).toBeNull();
    process.env = prev;
  });

  it('without prices the estimate is null, nothing blocks and no alert is sent', async () => {
    setCloudPrices(null);
    await setOffsiteGb(o.orgId, o.machineIds.owner as string, 50);
    const spend = await estimateCloudSpend(t.db, o.orgId);
    expect(spend).toMatchObject({ priced: false, estimatedVnd: null });
    expect(spend.cloudBackupGb).toBeGreaterThanOrEqual(50);
    const cap = await billing.setCloudCap(o.ctx.owner, { cloudCapVnd: 1, onCap: 'stop_new_backups' });
    expect(cap).toMatchObject({ usedPct: null, blocking: false, alertsSent: [] });
    await expect(machines.backupNow(o.ctx.admin, [o.machineIds.owner as string])).resolves.toBeTruthy();
  });
});

describe('billing.getCloudCap / setCloudCap', () => {
  it('owner only; admins and members are refused; PATCH /org/policies cannot change billing', async () => {
    await expectCode(billing.getCloudCap(o.ctx.admin), 'FORBIDDEN');
    await expectCode(billing.setCloudCap(o.ctx.member, { cloudCapVnd: 1, onCap: 'notify' }), 'FORBIDDEN');
    await expectCode(
      orgs.updatePolicies(o.ctx.owner, { billing: { cloudCapVnd: 5 } } as never),
      'FORBIDDEN',
      'billing_owner_only',
    );
    await expectCode(billing.setCloudCap(o.ctx.owner, { cloudCapVnd: -5, onCap: 'notify' }), 'VALIDATION');
    await expectCode(billing.setCloudCap(o.ctx.owner, { cloudCapVnd: 1.5, onCap: 'notify' }), 'VALIDATION');
    await expectCode(billing.setCloudCap(o.ctx.owner, { cloudCapVnd: 10, onCap: 'stop' as never }), 'VALIDATION');
  });

  it('saves the cap in the policy document (tenant-scoped) and audits the change', async () => {
    setCloudPrices({ backupGb: 1000, failoverHour: 20000 });
    const r = await billing.setCloudCap(o.ctx.owner, { cloudCapVnd: 10_000_000, onCap: 'notify' });
    expect(r).toMatchObject({ cloudCapVnd: 10_000_000, onCap: 'notify', blocking: false });
    expect(r.spend.priced).toBe(true);
    expect((await orgs.getOrg(o.ctx.owner)).policies.billing).toEqual({ cloudCapVnd: 10_000_000, onCap: 'notify' });
    expect((await orgs.getOrg(other.ctx.owner)).policies.billing).toEqual({ cloudCapVnd: null, onCap: 'notify' });
    const a = (await auditRows(t.db, o.orgId, 'billing.cap_update')).at(-1);
    expect(a?.meta).toMatchObject({ capVnd: 10_000_000, onCap: 'notify' });
    // Saving the same values again writes nothing new.
    const before = (await auditRows(t.db, o.orgId, 'billing.cap_update')).length;
    await billing.setCloudCap(o.ctx.owner, { cloudCapVnd: 10_000_000, onCap: 'notify' });
    expect((await auditRows(t.db, o.orgId, 'billing.cap_update')).length).toBe(before);
  });
});

describe('alerts at 50 / 80 / 100 % (once per month each)', () => {
  it('emails owners once per threshold per month', async () => {
    const x = await seedOrg(t.db, { machines: true, locale: 'en' });
    setCloudPrices({ backupGb: 1000, failoverHour: 0 });
    await setOffsiteGb(x.orgId, x.machineIds.owner as string, 60); // 60 GB × 1000 = 60,000 VND
    await billing.setCloudCap(x.ctx.owner, { cloudCapVnd: 100_000, onCap: 'notify' }); // 60 % → 50 % alert
    let sent = await rows<{ to: string; subject: string; meta: Record<string, unknown> }>(
      t.db,
      sql`select "to", subject, meta from outbox where meta->>'kind' = 'spend_cap' and meta->>'orgId' = ${x.orgId} order by created_at`,
    );
    expect(sent).toHaveLength(1);
    expect(sent[0]?.to).toBe(x.owner.email);
    expect(sent[0]?.subject).toContain('50%');
    expect((await checkCloudCap(t.db, x.orgId)).sent).toEqual([]); // not again
    await setOffsiteGb(x.orgId, x.machineIds.member as string, 25); // 85 GB → 85 %
    expect((await checkCloudCap(t.db, x.orgId)).sent).toEqual([80]);
    await setOffsiteGb(x.orgId, x.machineIds.shared as string, 30); // 115 GB → 115 %
    const r = await checkCloudCap(t.db, x.orgId);
    expect(r.sent).toEqual([100]);
    expect(r.usedPct).toBeCloseTo(115, 0);
    sent = await rows(
      t.db,
      sql`select "to", subject, meta from outbox where meta->>'kind' = 'spend_cap' and meta->>'orgId' = ${x.orgId} order by created_at`,
    );
    expect(sent.map((s) => s.meta.threshold)).toEqual([50, 80, 100]);
    expect(sent[2]?.subject).toContain('cap reached');
    // Next month starts fresh.
    const nextMonth = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 3));
    expect((await checkCloudCap(t.db, x.orgId, nextMonth)).sent).toEqual([50, 80, 100]);
    expect((await auditRows(t.db, x.orgId, 'billing.cap_alert')).length).toBe(4);
    const sweep = await checkAllCloudCaps(t.db);
    expect(sweep.orgs).toBeGreaterThanOrEqual(1);
  });
});

describe("enforcement: onCap = 'stop_new_backups'", () => {
  it('refuses new cloud backups once the estimate reaches the cap; local backups continue', async () => {
    const x = await seedOrg(t.db, { machines: true });
    const local = await createMachine(t.db, x.orgId, {
      name: 'Máy chỉ sao lưu tại chỗ',
      kind: 'shared',
      hostId: x.hostIds[0],
      backupMode: 'local',
    });
    setCloudPrices({ backupGb: 1000, failoverHour: 0 });
    await setOffsiteGb(x.orgId, x.machineIds.owner as string, 10); // 10,000 VND
    await billing.setCloudCap(x.ctx.owner, { cloudCapVnd: 10_000, onCap: 'notify' });
    // notify only → still allowed
    await expect(machines.backupNow(x.ctx.admin, [x.machineIds.member as string])).resolves.toMatchObject({
      jobIds: [expect.any(String)],
    });
    const cap = await billing.setCloudCap(x.ctx.owner, { cloudCapVnd: 10_000, onCap: 'stop_new_backups' });
    expect(cap.blocking).toBe(true);
    await expectCode(machines.backupNow(x.ctx.admin, [x.machineIds.member as string]), 'POLICY', 'spend_cap_reached');
    await expect(machines.backupNow(x.ctx.admin, [local])).resolves.toMatchObject({ jobIds: [expect.any(String)] });
    const all = await machines.backupNow(x.ctx.admin);
    expect(all.jobIds).toHaveLength(1); // only the local machine
    expect(all.skippedForCap).toBe(4);
    // Raising the cap lifts the block.
    await billing.setCloudCap(x.ctx.owner, { cloudCapVnd: 1_000_000, onCap: 'stop_new_backups' });
    await expect(machines.backupNow(x.ctx.admin, [x.machineIds.member as string])).resolves.toBeTruthy();
  });

  it('a company using its own S3 is never blocked by the Private Compute cloud cap', async () => {
    const x = await seedOrg(t.db, { machines: true });
    setCloudPrices({ backupGb: 1000, failoverHour: 0 });
    await setOffsiteGb(x.orgId, x.machineIds.owner as string, 10);
    await billing.setCloudCap(x.ctx.owner, { cloudCapVnd: 0, onCap: 'stop_new_backups' });
    await orgs.updatePolicies(x.ctx.owner, {
      backup: {
        offsite: 's3',
        s3: { endpoint: 'https://s3.example.com', bucket: 'bkt-1', accessKeyId: 'AK', objectLock: true },
      },
    });
    await expect(machines.backupNow(x.ctx.admin, [x.machineIds.member as string])).resolves.toBeTruthy();
  });
});

describe('scheduled backups', () => {
  it('computes the due slot in the org timezone', () => {
    // 2026-12-18 16:30Z = 23:30 in Ho Chi Minh City
    expect(dueSlot(new Date('2026-12-18T16:30:00Z'), 'Asia/Ho_Chi_Minh', 'daily_2300')).toEqual({
      slot: '2026-12-18T23:00',
      minutesAgo: 30,
    });
    // 05:10 local → yesterday's 23:00, 370 min ago
    expect(dueSlot(new Date('2026-12-18T22:10:00Z'), 'Asia/Ho_Chi_Minh', 'daily_2300')).toEqual({
      slot: '2026-12-18T23:00',
      minutesAgo: 370,
    });
    expect(dueSlot(new Date('2026-12-18T04:15:00Z'), 'Asia/Ho_Chi_Minh', 'twice_daily')).toEqual({
      slot: '2026-12-18T11:00',
      minutesAgo: 15,
    });
  });

  it('starts each slot once, only on online servers, and skips cloud backups over the cap', async () => {
    const x = await seedOrg(t.db, { machines: true, hosts: [{}, { status: 'offline' }] });
    await createMachine(t.db, x.orgId, { name: 'Trên máy chủ tắt', kind: 'shared', hostId: x.hostIds[1] });
    const at = new Date('2026-12-18T16:20:00Z'); // 23:20 local
    const r1 = await runScheduledBackups(t.db, at);
    expect(r1.started).toBeGreaterThanOrEqual(1);
    const run = await one<{ machines: number }>(
      t.db,
      sql`select machines from backup_runs where org_id = ${x.orgId} and slot = '2026-12-18T23:00'`,
    );
    expect(run?.machines).toBe(4); // the machine on the offline server is not included
    const jobs = await rows<{ type: string; payload: Record<string, unknown> }>(
      t.db,
      sql`select type, payload from jobs where org_id = ${x.orgId} and type = 'backup'`,
    );
    expect(jobs).toHaveLength(4);
    expect(jobs[0]?.payload.scheduled).toBe('2026-12-18T23:00');
    const again = await runScheduledBackups(t.db, new Date('2026-12-18T16:40:00Z'));
    expect((await rows(t.db, sql`select 1 from jobs where org_id = ${x.orgId} and type = 'backup'`)).length).toBe(4);
    expect(again.jobs).toBe(0);
    const audit = (await auditRows(t.db, x.orgId, 'backup.run')).at(-1);
    expect(audit).toMatchObject({ actorType: 'system', result: 'ok' });

    // Next night, over the cap with stop_new_backups: cloud machines are skipped and the run is audited as warn.
    setCloudPrices({ backupGb: 1000, failoverHour: 0 });
    await setOffsiteGb(x.orgId, x.machineIds.owner as string, 20);
    await billing.setCloudCap(x.ctx.owner, { cloudCapVnd: 1000, onCap: 'stop_new_backups' });
    const local = await createMachine(t.db, x.orgId, {
      name: 'Tại chỗ',
      kind: 'shared',
      hostId: x.hostIds[0],
      backupMode: 'local',
    });
    await runScheduledBackups(t.db, new Date('2026-12-19T16:05:00Z'));
    const night2 = await one<{ machines: number; skipped: number }>(
      t.db,
      sql`select machines, skipped_for_cap as skipped from backup_runs where org_id = ${x.orgId} and slot = '2026-12-19T23:00'`,
    );
    expect(night2).toEqual({ machines: 1, skipped: 4 });
    const j2 = await rows<{ machineId: string }>(
      t.db,
      sql`select machine_id as "machineId" from jobs where org_id = ${x.orgId} and type = 'backup' and payload->>'scheduled' = '2026-12-19T23:00'`,
    );
    expect(j2.map((j) => j.machineId)).toEqual([local]);
    expect((await auditRows(t.db, x.orgId, 'backup.run')).at(-1)).toMatchObject({ result: 'warn' });
    // A gateway that was down all night does not start a stale run 7 hours later.
    const late = await seedOrg(t.db, { machines: true });
    await runScheduledBackups(t.db, new Date('2026-12-20T23:10:00Z')); // 06:10 local
    expect((await rows(t.db, sql`select 1 from backup_runs where org_id = ${late.orgId}`)).length).toBe(0);
    await createHost(t.db, late.orgId);
  });
});
