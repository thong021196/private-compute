/**
 * Performance-workstream additions: one-statement shell / overview / counts queries, page + total in one round trip,
 * prepared statement naming, policy validation cache. Behaviour must match the multi-query versions they replace.
 */
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { agents, audit, auth, hosts, machines, members, orgs } from '../src/index';
import { readPolicies } from '../src/lib/policies';
import { statementName } from '../src/lib/sql';
import {
  createSession,
  createTestDb,
  operatorCtx,
  type SeededOrg,
  seedOrg,
  type TestDb,
  totpCode,
  userCtx,
} from '../src/testing';
import { expectCode } from './helpers/expect';

let t: TestDb;
let x: SeededOrg;
let y: SeededOrg;
beforeAll(async () => {
  t = await createTestDb();
  x = await seedOrg(t.db, { machines: true, agents: true });
  y = await seedOrg(t.db, { machines: true });
});
afterAll(async () => {
  await t?.drop();
});

describe('orgs.shell', () => {
  it('returns the current org, my orgs, my name/email and (opt-in) the sidebar totals in one call', async () => {
    const s = await orgs.shell(x.ctx.admin, { counts: true });
    expect(s.org).toEqual(await orgs.getOrg(x.ctx.admin));
    expect(s.orgs).toEqual(await orgs.listMyOrgs(t.db, x.admin.userId));
    expect(s.me).toEqual({ userId: x.admin.userId, name: x.admin.name, email: x.admin.email });
    const ov = await orgs.overview(x.ctx.admin);
    expect(s.counts).toEqual({
      machines: ov.machines.total,
      hosts: ov.hosts.total,
      people: ov.members.total,
      agents: ov.agents.total,
    });
    expect(s.account).toBeNull();
    expect((await orgs.shell(x.ctx.admin)).counts).toBeNull();
  });

  it('lists every org of a multi-org user, sorted by name, and only the ctx org as current', async () => {
    await t.db.execute(
      sql`insert into memberships (org_id, user_id, role, status) values (${y.orgId}, ${x.member.userId}, 'member', 'active')`,
    );
    const s = await orgs.shell(x.ctx.member);
    expect(s.org.id).toBe(x.orgId);
    expect(s.orgs.map((o) => o.id).sort()).toEqual([x.orgId, y.orgId].sort());
    expect(s.orgs).toEqual(await orgs.listMyOrgs(t.db, x.member.userId));
  });

  it('account card: factors as whoami and devices as listSessions (own org only)', async () => {
    const token = await createSession(t.db, x.member2.userId, { orgId: x.orgId });
    await createSession(t.db, x.member2.userId, { orgId: y.orgId }); // other org: not listed
    const { secret } = await auth.beginTotpSetup(t.db, x.member2.userId);
    const pre = await createSession(t.db, x.member2.userId, { orgId: x.orgId, mfaPassed: false });
    await auth.confirmTotp(t.db, pre, await totpCode(secret));
    const s = await orgs.shell(x.ctx.member2, { account: true });
    const who = await auth.whoami(t.db, token);
    expect(s.account?.mfa).toEqual(who.mfa);
    expect(s.account?.sessions).toEqual(await members.listSessions(x.ctx.member2, x.member2.userId));
    expect(s.account?.sessions.length).toBeGreaterThanOrEqual(2);
  });

  it('needs a user context and a live org', async () => {
    await expectCode(orgs.shell(operatorCtx(t.db, x.owner.userId)), 'FORBIDDEN');
    const z = await seedOrg(t.db);
    const ctx = await userCtx(t.db, z.orgId, z.owner.userId);
    await t.db.execute(sql`update orgs set deleted_at = now() where id = ${z.orgId}`);
    await expectCode(orgs.shell(ctx), 'NOT_FOUND');
  });
});

describe('orgs.overview options', () => {
  it('adds the newest hosts and today’s desktop sessions, equal to the separate list calls', async () => {
    await audit.record(x.ctx.member, {
      action: 'desktop.open',
      targetType: 'machine',
      targetId: x.machineIds.member,
      targetLabel: 'Máy của Lan',
      meta: { mode: 'use' },
    });
    const since = new Date(Date.now() - 12 * 3600_000).toISOString();
    const ov = await orgs.overview(x.ctx.owner, { topHosts: 3, desktopSessionsSince: since, desktopSessionsLimit: 6 });
    expect(ov.topHosts).toEqual((await hosts.listHosts(x.ctx.owner, { limit: 3 })).items);
    expect(ov.desktopSessions).toEqual(
      (await audit.list(x.ctx.owner, { since, action: 'desktop.open', limit: 6 })).items,
    );
    expect(ov.desktopSessions?.length).toBe(1);
    const plain = await orgs.overview(x.ctx.owner);
    expect(plain.topHosts).toBeUndefined();
    expect(plain.desktopSessions).toBeUndefined();
    const { topHosts: _h, desktopSessions: _d, ...rest } = ov;
    expect(rest).toEqual(plain);
  });

  it('stays staff-only and validates options', async () => {
    await expectCode(orgs.overview(x.ctx.member, { topHosts: 3 }), 'FORBIDDEN');
    await expectCode(orgs.overview(x.ctx.owner, { topHosts: 500 }), 'VALIDATION');
    await expectCode(orgs.overview(x.ctx.owner, { desktopSessionsSince: 'yesterday' }), 'VALIDATION');
  });
});

describe('grouped counts', () => {
  it('members.countMembers equals the per-filter list totals (staff only)', async () => {
    const c = await members.countMembers(x.ctx.support);
    const total = async (q: Parameters<typeof members.listMembers>[1]) =>
      (await members.listMembers(x.ctx.support, { limit: 1, ...q })).total;
    expect(c).toEqual({
      all: await total({}),
      admin: await total({ role: 'admin_any' }),
      staff: await total({ role: 'member' }),
      invited: await total({ status: 'invited' }),
    });
    await expectCode(members.countMembers(x.ctx.member), 'FORBIDDEN');
  });

  it('agents.countAgents equals the per-filter list totals with the same visibility', async () => {
    for (const ctx of [x.ctx.owner, x.ctx.member, x.ctx.member2]) {
      const c = await agents.countAgents(ctx);
      const total = async (q: Parameters<typeof agents.listAgents>[1]) =>
        (await agents.listAgents(ctx, { limit: 1, ...q })).total;
      expect(c).toEqual({
        all: await total({}),
        active: await total({ status: 'active' }),
        notActive: await total({ status: 'not_active' }),
        employee: await total({ onEmployeeMachine: true }),
      });
    }
    expect((await agents.countAgents(x.ctx.member2)).all).toBe(0);
    expect((await agents.countAgents(y.ctx.owner)).all).toBe(0); // tenancy
  });
});

describe('page + total in one round trip', () => {
  it('listMachines returns per-kind counts and the running total of the same filter', async () => {
    const all = await machines.listMachines(x.ctx.owner, { limit: 2 });
    const running = await machines.listMachines(x.ctx.owner, { status: 'running', limit: 1 });
    expect(all.items).toHaveLength(2);
    expect(all.total).toBe(all.counts.all);
    expect(all.running).toBe(running.total);
    // An empty kind still reports the counts of the other kinds.
    const phys = await machines.listMachines(x.ctx.owner, { kind: 'physical' });
    expect(phys.items).toEqual([]);
    expect(phys.counts).toEqual(all.counts);
    expect(phys.total).toBe(0);
  });

  it('totals survive an empty page after a cursor', async () => {
    let cursor: string | null = null;
    const seen: string[] = [];
    let total = -1;
    do {
      const p = await members.listMembers(x.ctx.owner, { limit: 2, cursor });
      seen.push(...p.items.map((m) => m.userId));
      total = p.total;
      cursor = p.nextCursor;
    } while (cursor);
    expect(seen).toHaveLength(total);
    expect(new Set(seen).size).toBe(total);
    const page = await members.listMembers(x.ctx.owner, { limit: 100 });
    const last = page.items[page.items.length - 1];
    // A cursor past the last row: no items, total still correct.
    const lastCursor = Buffer.from(JSON.stringify(['1970-01-01 00:00:00+00', last?.userId ?? ''])).toString(
      'base64url',
    );
    const empty = await members.listMembers(x.ctx.owner, { limit: 10, cursor: lastCursor });
    expect(empty.items).toEqual([]);
    expect(empty.total).toBe(total);
    const audits = await audit.list(x.ctx.owner, { limit: 1 });
    expect(audits.total).toBeGreaterThan(0);
    const hostPage = await hosts.listHosts(x.ctx.owner, { q: 'no-such-host-anywhere' });
    expect(hostPage).toEqual({ items: [], nextCursor: null, total: 0 });
  });
});

describe('prepared statements', () => {
  it('names statements by their text, skips big parameter lists and honours DB_PREPARE=0', () => {
    const a = statementName('select 1 where $1 = $1', 1);
    expect(a).toMatch(/^pc_[\w-]{22}$/);
    expect(statementName('select 1 where $1 = $1', 1)).toBe(a);
    expect(statementName('select 2 where $1 = $1', 1)).not.toBe(a);
    expect(statementName('select 3', 65)).toBeUndefined();
    process.env.DB_PREPARE = '0';
    try {
      expect(statementName('select 1 where $1 = $1', 1)).toBeUndefined();
    } finally {
      delete process.env.DB_PREPARE;
    }
  });

  it('work across pooled connections and concurrent calls', async () => {
    const results = await Promise.all(
      Array.from({ length: 30 }, (_, i) => machines.listMachines(i % 2 ? x.ctx.owner : x.ctx.member, { limit: 5 })),
    );
    for (const [i, r] of results.entries()) expect(r.total).toBe(results[i % 2]?.total);
  });
});

describe('policy validation cache', () => {
  it('returns independent copies (callers may mutate) and follows changes of the stored JSON', async () => {
    const row = await t.db.execute(sql`select settings from orgs where id = ${x.orgId}`);
    const settings = (row.rows[0] as { settings: unknown }).settings;
    const a = readPolicies(settings, x.orgId);
    a.session.watermark = !a.session.watermark;
    const b = readPolicies(settings, x.orgId);
    expect(b.session.watermark).not.toBe(a.session.watermark);
    const changed = JSON.parse(JSON.stringify(settings));
    changed.session.idleLockMinutes = 30;
    expect(readPolicies(changed, x.orgId).session.idleLockMinutes).toBe(30);
    expect(readPolicies(settings, x.orgId).session.idleLockMinutes).toBe(b.session.idleLockMinutes);
  });
});
