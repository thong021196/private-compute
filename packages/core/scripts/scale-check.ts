/**
 * Scale check for core queries (SPEC §11 dataset): 3,000 orgs / 10,000 users / ~4,200 hosts / ~13,000 machines /
 * ~1,800 agents / 500,000 audit events, generated with set-based SQL in a throw-away test database.
 * Prints the latency of the hot service calls. Run: `npx tsx packages/core/scripts/scale-check.ts`.
 */
import { sql } from 'drizzle-orm';
import { agents, audit, auth, hosts, machines, members, operator, orgs } from '../src/index';
import { one, rows } from '../src/lib/sql';
import { createSession, createTestDb, operatorCtx, userCtx } from '../src/testing';

async function time<T>(label: string, fn: () => Promise<T>, runs = 20): Promise<T> {
  let out: T | undefined;
  await fn(); // warm
  const ts: number[] = [];
  for (let i = 0; i < runs; i++) {
    const s = performance.now();
    out = await fn();
    ts.push(performance.now() - s);
  }
  ts.sort((a, b) => a - b);
  const p50 = ts[Math.floor(ts.length * 0.5)] ?? 0;
  const p95 = ts[Math.floor(ts.length * 0.95)] ?? 0;
  console.log(`${label.padEnd(48)} p50 ${p50.toFixed(1).padStart(6)} ms   p95 ${p95.toFixed(1).padStart(6)} ms`);
  return out as T;
}

const t = await createTestDb();
const db = t.db;
const t0 = Date.now();
await db.execute(sql`
  insert into orgs (id, name, slug, settings, created_at)
  select 'org_s' || g, 'Công ty Số ' || g, 'org-s-' || g, '{}'::jsonb, now() - (g || ' minutes')::interval from generate_series(1, 3000) g;
  insert into users (id, email, name, created_at)
  select 'usr_s' || g, 'user' || g || '@scale.test', (array['Nguyễn','Trần','Lê','Phạm','Vũ','Đỗ','Bùi','Hoàng'])[1 + g % 8] || ' Văn ' || g, now() - (g || ' seconds')::interval
  from generate_series(1, 10000) g;
  -- org 1 is big (400 members); the rest share the remaining users round-robin.
  insert into memberships (org_id, user_id, role, status, created_at)
  select case when g <= 400 then 'org_s1' else 'org_s' || (2 + (g % 2999)) end, 'usr_s' || g,
         (case when g % 50 = 1 then 'owner' when g % 10 = 2 then 'admin' when g % 10 = 3 then 'support' else 'member' end)::role,
         (case when g % 40 = 0 then 'invited' else 'active' end)::member_status, now() - (g || ' seconds')::interval
  from generate_series(1, 10000) g;
  insert into templates (id, org_id, name, os, for_agents)
  select 'tpl_s' || g || '_' || k, 'org_s' || g, 'Template ' || k, 'Windows 11 Pro', k > 3 from generate_series(1, 3000) g, generate_series(1, 5) k;
  insert into hosts (id, org_id, name, platform, status, os, cpu_cores, ram_mb, disk_gb, disk_used_gb, agent_version, token_hash, last_seen_at, created_at)
  select 'hst_s' || g, 'org_s' || (1 + (g % 3000)), 'Máy chủ ' || g, 'mock', (case when g % 97 = 0 then 'offline' else 'online' end)::host_status, 'Mock',
         16, 65536, 2000, 500, case when g % 13 = 0 then '2.3.0' else '2.4.1' end, 'tok_s' || g, now(), now() - (g || ' seconds')::interval
  from generate_series(1, 4200) g;
  insert into machines (id, org_id, name, kind, host_id, owner_user_id, os, vcpu, ram_mb, disk_gb, status, backup_mode, external_ref, created_at)
  select 'mch_s' || g, m.org_id, 'Máy của ' || split_part(u.name, ' ', 3), (case when g % 11 = 0 then 'shared' else 'employee' end)::machine_kind,
         (select h.id from hosts h where h.org_id = m.org_id limit 1), m.user_id, 'Windows 11 Pro', 2, 4096, 80,
         (case when g % 4 = 0 then 'stopped' else 'running' end)::machine_status, 'local', 'vm-' || g, now() - (g || ' seconds')::interval
  from generate_series(1, 13000) g
  join memberships m on m.user_id = 'usr_s' || (1 + (g % 10000))
  join users u on u.id = m.user_id;
  insert into ai_agents (id, org_id, name, slug, tool, owner_user_id, status, token_hash, scopes, created_at)
  select 'agt_s' || g, m.org_id, 'Trợ lý ' || g, 'tro-ly-' || g, 'Claude', m.user_id, (case when g % 5 = 0 then 'resting' else 'active' end)::agent_status,
         'atok_s' || g, '{}'::jsonb, now() - (g || ' seconds')::interval
  from generate_series(1, 1800) g join memberships m on m.user_id = 'usr_s' || (1 + (g * 5 % 10000));
  insert into jobs (id, org_id, host_id, machine_id, type, status, created_at)
  select 'job_s' || g, mc.org_id, mc.host_id, mc.id, 'restart', (case when g % 10 = 0 then 'queued' else 'succeeded' end)::job_status, now() - (g || ' seconds')::interval
  from generate_series(1, 20000) g join machines mc on mc.id = 'mch_s' || (1 + (g % 13000));
`);
// 500k audit events: 40k for the big org, the rest spread.
await db.execute(sql`
  insert into audit_events (org_id, at, actor_type, actor_id, actor_label, action, target_type, target_id, target_label, result, meta)
  select case when g <= 40000 then 'org_s1' else 'org_s' || (2 + (g % 2999)) end,
         now() - (g || ' seconds')::interval,
         (case when g % 7 = 0 then 'agent' else 'user' end)::actor_type,
         'usr_s' || (1 + (g % 400)), 'Nguyễn Văn ' || (g % 400), (array['desktop.open','machine.power','auth.login','agent.action','view.accept'])[1 + g % 5],
         'machine', 'mch_s' || (1 + g % 13000), 'Máy của Lan ' || (g % 100), (case when g % 31 = 0 then 'blocked' else 'ok' end)::audit_result, '{}'::jsonb
  from generate_series(1, 500000) g;
  analyze;
`);
console.log(`seeded in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
const counts = await one(
  db,
  sql`select (select count(*) from orgs) orgs, (select count(*) from users) users, (select count(*) from hosts) hosts,
  (select count(*) from machines) machines, (select count(*) from ai_agents) agents, (select count(*) from audit_events) audit`,
);
console.log(counts);

const owner = await one<{ userId: string }>(
  db,
  sql`select user_id as "userId" from memberships where org_id = 'org_s1' and role = 'owner' limit 1`,
);
const ctx = await userCtx(db, 'org_s1', owner?.userId as string);
const small = await one<{ userId: string; orgId: string }>(
  db,
  sql`select user_id as "userId", org_id as "orgId" from memberships where org_id = 'org_s777' limit 1`,
);
const sctx = await userCtx(db, small?.orgId as string, small?.userId as string);
await db.execute(
  sql`update memberships set role = 'owner' where org_id = ${small?.orgId} and user_id = ${small?.userId}`,
);
const sctxOwner = await userCtx(db, small?.orgId as string, small?.userId as string);
const token = await createSession(db, owner?.userId as string, { orgId: 'org_s1' });
const op = operatorCtx(db, 'usr_s1');

await time('auth.ctxFromSession', () => auth.ctxFromSession(db, token));
await time('orgs.overview (big org)', () => orgs.overview(ctx));
await time('orgs.overview (small org)', () => orgs.overview(sctxOwner));
await time('machines.listMachines (big org)', () => machines.listMachines(ctx, {}));
await time('machines.listMachines q="may cua" (big)', () => machines.listMachines(ctx, { q: 'may cua' }));
await time('machines.listMachines member view (small)', () => machines.listMachines(sctx, {}));
await time('members.listMembers (big org)', () => members.listMembers(ctx, {}));
await time('members.listMembers q="nguyen van 1"', () => members.listMembers(ctx, { q: 'nguyen van 1' }));
await time('hosts.listHosts (big org)', () => hosts.listHosts(ctx, {}));
await time('agents.listAgents (big org)', () => agents.listAgents(ctx, {}));
const page1 = await time('audit.list page 1 (40k-event org)', () => audit.list(ctx, {}));
await time('audit.list page 2 (cursor)', () => audit.list(ctx, { cursor: page1.nextCursor }));
await time('audit.list q="may cua lan" (40k org)', () => audit.list(ctx, { q: 'may cua lan' }));
await time('audit.list actorType=agent (40k org)', () => audit.list(ctx, { actorType: 'agent' }));
await time('audit.list targetId (40k org)', () => audit.list(ctx, { targetId: 'mch_s5' }));
await time('machines.listJobs (big org)', () => machines.listJobs(ctx, {}));
await time('operator.platformStats', () => operator.platformStats(op), 10);
await time('operator.listOrgs', () => operator.listOrgs(op, {}), 10);
await time('operator.listOrgs filter=issue', () => operator.listOrgs(op, { filter: 'issue' }), 10);
await time('operator.listOrgs filter=old_agent', () => operator.listOrgs(op, { filter: 'old_agent' }), 10);
await time('operator.listOrgs q="cong ty so 29"', () => operator.listOrgs(op, { q: 'cong ty so 29' }), 10);
const hostIds = (await rows<{ id: string }>(db, sql`select id from hosts`)).map((h) => h.id);
await time(
  'hosts.recordHeartbeats x4200 (one UPDATE)',
  () =>
    hosts.recordHeartbeats(
      db,
      hostIds.map((id) => ({ hostId: id, cpuPct: 30, diskUsedGb: 500, at: new Date() })),
    ),
  10,
);
await time('hosts.markStaleHostsOffline', () => hosts.markStaleHostsOffline(db, 120_000), 10);
await time('machines.claimJobsForHost', () => machines.claimJobsForHost(db, 'hst_s5', 10));
await time('machines.power (1 machine, tx + audit)', () => machines.power(ctx, ['mch_s399'], 'restart'));

await t.drop();
process.exit(0);
