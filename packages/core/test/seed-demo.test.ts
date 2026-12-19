import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { agents, auth, hosts, machines, members, orgs } from '../src/index';
import { DEMO_TOTP_SECRET, seedDemo } from '../src/seed-demo';
import { createTestDb, latestEmailCode, type TestDb, totpCode } from '../src/testing';

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t?.drop();
});

describe('seed-demo', () => {
  it('creates Công ty Minh An matching the design numbers and is idempotent', async () => {
    const r = await seedDemo(t.db);
    expect(r.created).toBe(true);
    const again = await seedDemo(t.db);
    expect(again.created).toBe(false);
    expect(again.orgId).toBe(r.orgId);

    // Owner signs in with email code + known TOTP secret.
    await auth.requestEmailCode(t.db, { email: 'minh@minhan.vn', purpose: 'login' });
    const code = await latestEmailCode(t.db, 'minh@minhan.vn');
    const v = await auth.verifyEmailCode(t.db, { email: 'minh@minhan.vn', code });
    expect(v.needsMfaSetup).toBe(false);
    await auth.verifyTotp(t.db, v.sessionToken, await totpCode(DEMO_TOTP_SECRET));
    const ctx = await auth.ctxFromSession(t.db, v.sessionToken);
    expect(ctx.actor).toMatchObject({ type: 'user', role: 'owner', orgId: r.orgId });

    const ov = await orgs.overview(ctx);
    expect(ov.machines).toEqual({ total: 13, running: 10, stopped: 3, physical: 1 });
    expect(ov.members).toEqual({ total: 8, invited: 1 });
    expect(ov.agents).toEqual({ total: 4, active: 3, resting: 1 });
    expect(ov.hosts).toEqual({ total: 2, online: 2 });
    expect(ov.attention.map((a) => a.kind).sort()).toEqual(['backup', 'disk', 'invite']);
    expect(ov.setup).toMatchObject({
      hostConnected: true,
      templateCreated: true,
      memberInvited: true,
      agentAdded: true,
      backupOffsite: true,
      ssoConnected: false,
    });

    const list = await machines.listMachines(ctx, { q: 'may cua lan' });
    expect(list.items.map((m) => m.name)).toEqual(['Máy của Lan']);
    expect(list.counts).toEqual({ all: 1, employee: 1, shared: 0, agent: 0, physical: 0 });
    const all = await machines.listMachines(ctx, { limit: 100 });
    expect(all.counts).toEqual({ all: 13, employee: 7, shared: 2, agent: 3, physical: 1 });

    const hs = await hosts.listHosts(ctx, {});
    const hn = hs.items.find((h) => h.name === 'Máy chủ văn phòng Hà Nội');
    expect(hn?.ramAllocatedMb).toBe(52 * 1024);
    expect(hn?.machineCount).toBe(9);

    expect((await agents.listAgents(ctx, {})).total).toBe(4);
    expect((await members.listMembers(ctx, { q: 'do ha' })).items.map((m) => m.name)).toEqual(['Đỗ Hà']);
  });
});
