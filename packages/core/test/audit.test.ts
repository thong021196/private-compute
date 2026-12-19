import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { audit } from '../src/index';
import { one } from '../src/lib/sql';
import { writeAudit } from '../src/services/audit';
import { createTestDb, type SeededOrg, seedOrg, systemCtx, type TestDb } from '../src/testing';
import { expectCode } from './helpers/expect';

let t: TestDb;
let o: SeededOrg;
let other: SeededOrg;
beforeAll(async () => {
  t = await createTestDb();
  o = await seedOrg(t.db);
  other = await seedOrg(t.db);
  const base = Date.now() - 3_600_000;
  // 60 events with identical timestamps in pairs to exercise (at, id) keyset ties.
  await writeAudit(
    t.db,
    Array.from({ length: 60 }, (_, i) => ({
      orgId: o.orgId,
      actorType: i % 3 === 0 ? ('agent' as const) : ('user' as const),
      actorId: i % 3 === 0 ? 'agt_x' : i % 2 ? o.member.userId : o.admin.userId,
      actorLabel: i % 3 === 0 ? 'Trợ lý Kế toán' : i % 2 ? 'Trần Lan' : 'Admin Hoàng',
      action: i % 5 === 0 ? 'machine.power' : 'desktop.open',
      targetType: 'machine',
      targetId: i % 4 === 0 ? 'mch_target' : 'mch_other',
      targetLabel: i % 4 === 0 ? 'Máy của Lan' : 'Máy quầy',
      result: i % 7 === 0 ? ('blocked' as const) : ('ok' as const),
      at: new Date(base + Math.floor(i / 2) * 1000),
    })),
  );
  await writeAudit(t.db, [
    { orgId: other.orgId, actorType: 'user', actorId: other.owner.userId, actorLabel: 'Other', action: 'secret.thing' },
  ]);
});
afterAll(async () => {
  await t?.drop();
});

describe('audit log', () => {
  it('is append-only: UPDATE, DELETE and TRUNCATE are rejected by the database', async () => {
    const fails = async (q: ReturnType<typeof sql>) => {
      const err = (await t.db.execute(q).then(
        () => null,
        (e: unknown) => e,
      )) as { message: string; cause?: { message: string; code?: string } } | null;
      expect(err).not.toBeNull();
      expect(err?.cause?.message ?? err?.message).toMatch(/append-only/);
      expect(err?.cause?.code).toBe('42501');
    };
    await fails(sql`update audit_events set action = 'tampered'`);
    await fails(sql`delete from audit_events`);
    await fails(sql`truncate audit_events`);
    const n = await one<{ n: number }>(
      t.db,
      sql`select count(*)::int as n from audit_events where action = 'tampered'`,
    );
    expect(n?.n).toBe(0);
  });

  it('record writes the actor, org and ip from the context', async () => {
    await audit.record(
      { ...o.ctx.admin, ip: '203.0.113.5' },
      { action: 'test.thing', targetType: 'org', targetId: o.orgId, meta: { a: 1 } },
    );
    const r = await one<{ actorId: string; ip: string; orgId: string; meta: unknown }>(
      t.db,
      sql`select actor_id as "actorId", ip, org_id as "orgId", meta from audit_events where action = 'test.thing'`,
    );
    expect(r).toEqual({ actorId: o.admin.userId, ip: '203.0.113.5', orgId: o.orgId, meta: { a: 1 } });
    await audit.record(systemCtx(t.db), { action: 'system.thing', orgId: o.orgId });
    expect((await audit.list(o.ctx.owner, { action: 'system.thing' })).items[0]?.actorType).toBe('system');
  });

  it('keyset pagination over (at, id) returns every row exactly once, newest first', async () => {
    const ids: number[] = [];
    let cursor: string | null = null;
    let total = 0;
    do {
      const p: Awaited<ReturnType<typeof audit.list>> = await audit.list(o.ctx.support, {
        limit: 7,
        cursor,
        actorType: 'user',
      });
      ids.push(...p.items.map((i) => i.id));
      total = p.total;
      cursor = p.nextCursor;
    } while (cursor);
    expect(ids).toHaveLength(total);
    expect(new Set(ids).size).toBe(total);
    const expected = await one<{ n: number }>(
      t.db,
      sql`select count(*)::int as n from audit_events where org_id = ${o.orgId} and actor_type = 'user'`,
    );
    expect(total).toBe(expected?.n);
    expect(total).toBeGreaterThanOrEqual(40);
    const first = await audit.list(o.ctx.owner, { limit: 3 });
    expect(new Date(first.items[0]?.at ?? 0).getTime()).toBeGreaterThanOrEqual(
      new Date(first.items[2]?.at ?? 0).getTime(),
    );
  });

  it('filters by actor type, target, action prefix, result, since and diacritic-insensitive text', async () => {
    expect((await audit.list(o.ctx.owner, { actorType: 'agent', limit: 100 })).total).toBe(20);
    expect((await audit.list(o.ctx.owner, { targetId: 'mch_target', limit: 100 })).total).toBe(15);
    expect((await audit.list(o.ctx.owner, { action: 'machine.', limit: 100 })).total).toBe(12);
    expect((await audit.list(o.ctx.owner, { result: 'blocked', limit: 100 })).total).toBe(9);
    expect((await audit.list(o.ctx.owner, { q: 'may cua lan', limit: 100 })).total).toBe(15);
    expect((await audit.list(o.ctx.owner, { q: 'tro ly', limit: 100 })).total).toBe(20);
    expect((await audit.list(o.ctx.owner, { since: new Date(Date.now() + 60_000).toISOString() })).total).toBe(0);
    await expectCode(audit.list(o.ctx.owner, { since: 'yesterday' }), 'VALIDATION');
    await expectCode(audit.list(o.ctx.owner, { cursor: 'bad' }), 'VALIDATION');
  });

  it('members see only their own events; tenants never see each other', async () => {
    const mine = await audit.list(o.ctx.member, { limit: 100 });
    expect(mine.total).toBeGreaterThan(0);
    expect(mine.items.every((e) => e.actorLabel === 'Trần Lan')).toBe(true);
    expect((await audit.list(o.ctx.owner, { q: 'secret', limit: 100 })).total).toBe(0);
    expect((await audit.list(other.ctx.owner, { limit: 100 })).items.map((e) => e.action)).toContain('secret.thing');
  });

  it('exports CSV with formula-injection protection, and audits the export', async () => {
    await writeAudit(t.db, [
      {
        orgId: o.orgId,
        actorType: 'user',
        actorId: o.admin.userId,
        actorLabel: '=HYPERLINK("http://evil")',
        action: 'csv.test',
        targetLabel: 'a,"b"',
      },
    ]);
    const csv = await audit.exportCsv(o.ctx.admin, {});
    const lines = csv
      .replace(/^\uFEFF/, '')
      .trim()
      .split('\r\n');
    expect(lines[0]).toBe('id,at,actor_type,actor_id,actor,action,target_type,target_id,target,result,ip,meta');
    const row = lines.find((l) => l.includes('csv.test')) as string;
    expect(row).toContain(`"'=HYPERLINK(""http://evil"")"`);
    expect(row).toContain('"a,""b"""');
    expect(csv).not.toContain('secret.thing');
    expect((await audit.list(o.ctx.owner, { action: 'audit.export' })).total).toBe(1);
    const memberCsv = await audit.exportCsv(o.ctx.member, {});
    expect(memberCsv).not.toContain('Admin Hoàng');
  });
});
