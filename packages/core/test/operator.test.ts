import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { operator } from '../src/index';
import { createHost, createTestDb, createUser, operatorCtx, seedOrg, type TestDb } from '../src/testing';
import { expectCode } from './helpers/expect';

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t?.drop();
});

describe('operator', () => {
  it('platform stats and org list with filters; tenant users are refused', async () => {
    const a = await seedOrg(t.db, { name: 'Công ty Ánh Dương', machines: true, agents: true });
    const b = await seedOrg(t.db, { name: 'Beta Trading', hosts: [{ status: 'offline', agentVersion: '2.3.0' }] });
    await createHost(t.db, a.orgId, { agentVersion: '2.10.0' });
    const c = await seedOrg(t.db, { name: 'Gamma Trial' });
    await t.db.execute(sql`update orgs set plan = 'trial' where id = ${c.orgId}`);
    const op = await createUser(t.db, { name: 'Ops', isOperator: true });
    const ctx = operatorCtx(t.db, op.userId);

    const s = await operator.platformStats(ctx);
    expect(s).toMatchObject({ orgs: 3, agents: 1, hosts: 4, hostsOffline: 1, machines: 4 });
    expect(s.users).toBeGreaterThanOrEqual(16);

    const all = await operator.listOrgs(ctx, {});
    expect(all.total).toBe(3);
    const row = all.items.find((x) => x.id === a.orgId);
    expect(row).toMatchObject({ users: 5, agents: 1, hosts: 2, hostsOffline: 0, agentVersion: '2.4.1' });
    expect((await operator.listOrgs(ctx, { filter: 'issue' })).items.map((x) => x.id)).toEqual([b.orgId]);
    // 2.3.0 and 2.4.1 are older than the newest 2.10.0 (numeric, not lexicographic).
    expect((await operator.listOrgs(ctx, { filter: 'old_agent' })).items.map((x) => x.id).sort()).toEqual(
      [a.orgId, b.orgId, c.orgId].sort(),
    );
    expect((await operator.listOrgs(ctx, { filter: 'trial' })).items.map((x) => x.id)).toEqual([c.orgId]);
    expect((await operator.listOrgs(ctx, { q: 'anh duong' })).items.map((x) => x.id)).toEqual([a.orgId]);
    const p1 = await operator.listOrgs(ctx, { limit: 2 });
    const p2 = await operator.listOrgs(ctx, { limit: 2, cursor: p1.nextCursor });
    expect([...p1.items, ...p2.items].map((x) => x.id).sort()).toEqual([a.orgId, b.orgId, c.orgId].sort());

    await expectCode(operator.platformStats(a.ctx.owner), 'FORBIDDEN');
    await expectCode(operator.listOrgs(a.ctx.owner, {}), 'FORBIDDEN');
  });
});
