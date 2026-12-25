import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dueSlot, runScheduledBackups } from '../src/index';
import { one, rows } from '../src/lib/sql';
import { auditRows, createHost, createMachine, createTestDb, seedOrg, type TestDb } from '../src/testing';

let t: TestDb;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(() => t?.drop());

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

  it('starts each slot once, only on online servers', async () => {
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

    // A gateway that was down all night does not start a stale run 7 hours later.
    const late = await seedOrg(t.db, { machines: true });
    await runScheduledBackups(t.db, new Date('2026-12-20T23:10:00Z')); // 06:10 local
    expect((await rows(t.db, sql`select 1 from backup_runs where org_id = ${late.orgId}`)).length).toBe(0);
    await createHost(t.db, late.orgId);
  });
});
