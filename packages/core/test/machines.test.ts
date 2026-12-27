import { sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type DesktopTokenPayload, decryptDesktopToken, hosts, machines, orgs } from '../src/index';
import { one, rows } from '../src/lib/sql';
import {
  addMember,
  auditRows,
  createAgentRow,
  createHost,
  createMachine,
  createTestDb,
  createUser,
  type SeededOrg,
  seedOrg,
  type TestDb,
  userCtx,
} from '../src/testing';
import { expectCode } from './helpers/expect';

let t: TestDb;
let o: SeededOrg;
let other: SeededOrg;
beforeAll(async () => {
  t = await createTestDb();
  o = await seedOrg(t.db, { machines: true, agents: true });
  other = await seedOrg(t.db, { machines: true });
});
afterAll(async () => {
  await t?.drop();
});

const host = () => o.hostIds[0] as string;
const tpl = (i = 0) => o.templateIds[i] as string;

describe('listMachines / getMachine', () => {
  it('staff see all with counts; members see own + granted + agent-owned; diacritic search', async () => {
    const all = await machines.listMachines(o.ctx.support, {});
    expect(all.counts).toEqual({ all: 4, employee: 2, shared: 1, agent: 1, physical: 0 });
    const lan = all.items.find((m) => m.name === 'Máy của Lan');
    expect(lan).toMatchObject({
      kind: 'employee',
      status: 'running',
      owner: { userId: o.member.userId, name: 'Trần Lan' },
      hostId: host(),
      vcpu: 2,
      ramMb: 4096,
    });
    const agentM = all.items.find((m) => m.kind === 'agent');
    expect(agentM?.agent).toMatchObject({ id: o.agentId, name: 'Trợ lý Kế toán' });
    const shared = all.items.find((m) => m.kind === 'shared');
    expect(shared?.accessCount).toBe(1);

    const mine = await machines.listMachines(o.ctx.member, {});
    expect(mine.items.map((m) => m.name).sort()).toEqual(['AI-KeToan-01', 'Máy của Lan']);
    const m2 = await machines.listMachines(o.ctx.member2, {});
    expect(m2.items.map((m) => m.name)).toEqual(['Máy quầy bán hàng']);
    expect((await machines.listMachines(o.ctx.owner, { mine: true })).items.map((m) => m.name)).toEqual([
      'Máy của Minh',
    ]);

    expect((await machines.listMachines(o.ctx.admin, { q: 'may cua lan' })).items.map((m) => m.name)).toEqual([
      'Máy của Lan',
    ]);
    expect((await machines.listMachines(o.ctx.admin, { q: 'TRAN' })).items.map((m) => m.name)).toEqual(['Máy của Lan']); // owner name
    const k = await machines.listMachines(o.ctx.admin, { kind: 'shared' });
    expect(k.total).toBe(1);
    expect(k.counts.all).toBe(4);
    const p1 = await machines.listMachines(o.ctx.admin, { limit: 3 });
    const p2 = await machines.listMachines(o.ctx.admin, { limit: 3, cursor: p1.nextCursor });
    expect(p1.items).toHaveLength(3);
    expect(p2.items).toHaveLength(1);
    expect(p2.nextCursor).toBeNull();
    expect(new Set([...p1.items, ...p2.items].map((m) => m.id)).size).toBe(4);

    expect((await machines.getMachine(o.ctx.member, o.machineIds.member as string)).name).toBe('Máy của Lan');
    await expectCode(machines.getMachine(o.ctx.member, o.machineIds.owner as string), 'NOT_FOUND');
    await expectCode(machines.getMachine(o.ctx.admin, other.machineIds.member as string), 'NOT_FOUND');
  });
});

describe('provision', () => {
  it('provisions for a user with capacity reservation, a create_vm job, NOTIFY pc_jobs and audit', async () => {
    const listener = new pg.Client({ connectionString: t.url });
    listener.on('error', () => {});
    await listener.connect();
    const notes: string[] = [];
    listener.on('notification', (n) => notes.push(String(n.payload)));
    await listener.query('listen pc_jobs');
    const r = await machines.provision(o.ctx.admin, {
      target: { type: 'user', userId: o.member2.userId },
      templateId: tpl(),
      size: 'medium',
      hostId: host(),
    });
    expect(r.machineIds).toHaveLength(1);
    expect(r.jobIds).toHaveLength(1);
    const m = await machines.getMachine(o.ctx.admin, r.machineIds[0] as string);
    expect(m).toMatchObject({
      name: 'Máy của Thu',
      kind: 'employee',
      status: 'creating',
      vcpu: 4,
      ramMb: 8192,
      diskGb: 120,
      os: 'Windows 11',
    });
    const job = await one<{ type: string; status: string; batchId: string; payload: Record<string, unknown> }>(
      t.db,
      sql`select type, status, batch_id as "batchId", payload from jobs where id = ${r.jobIds[0]}`,
    );
    expect(job).toMatchObject({ type: 'create_vm', status: 'queued', batchId: r.batchId });
    expect(job?.payload).toMatchObject({ machineId: m.id, vcpu: 4, ramMb: 8192, diskGb: 120 });
    await new Promise((res) => setTimeout(res, 100));
    expect(notes).toContain(host());
    await listener.end();
    const a = await auditRows(t.db, o.orgId, 'machine.provision');
    expect(a.at(-1)).toMatchObject({ targetId: m.id, actorId: o.admin.userId });
  });

  it('shared and agent targets', async () => {
    const s = await machines.provision(o.ctx.owner, {
      target: { type: 'shared', name: 'Máy kế toán dùng chung', userIds: [o.member.userId, o.member2.userId] },
      templateId: tpl(1),
      size: 'small',
      hostId: host(),
    });
    expect((await machines.getMachine(o.ctx.admin, s.machineIds[0] as string)).accessCount).toBe(2);
    expect((await machines.getAccess(o.ctx.admin, s.machineIds[0] as string)).map((u) => u.name).sort()).toEqual([
      'Phạm Thu',
      'Trần Lan',
    ]);
    const ag = await createAgentRow(t.db, o.orgId, { name: 'Bot báo cáo', ownerUserId: o.admin.userId });
    const a = await machines.provision(o.ctx.owner, {
      target: { type: 'agent', agentId: ag.agentId },
      templateId: tpl(4),
      size: 'small',
      hostId: host(),
    });
    const am = await machines.getMachine(o.ctx.admin, a.machineIds[0] as string);
    expect(am).toMatchObject({ kind: 'agent', name: 'AI-Bot báo cáo', agent: { id: ag.agentId }, os: 'Ubuntu' });
    await expectCode(
      machines.provision(o.ctx.owner, {
        target: { type: 'agent', agentId: ag.agentId },
        templateId: tpl(4),
        size: 'small',
        hostId: host(),
      }),
      'CONFLICT',
      'agent_has_machine',
    );
  });

  it('CAPACITY with free RAM/disk details; RBAC; tenancy; validation', async () => {
    const x = await seedOrg(t.db, { hosts: [{ ramMb: 8192, diskGb: 500, diskUsedGb: 100 }] });
    const h = x.hostIds[0] as string;
    await machines.provision(x.ctx.admin, {
      target: { type: 'user', userId: x.member.userId },
      templateId: x.templateIds[0] as string,
      size: 'small',
      hostId: h,
    });
    const e = await expectCode(
      machines.provision(x.ctx.admin, {
        target: { type: 'user', userId: x.member2.userId },
        templateId: x.templateIds[0] as string,
        size: 'medium',
        hostId: h,
      }),
      'CAPACITY',
    );
    expect(e.details).toMatchObject({ freeRamMb: 4096, freeDiskGb: 320 });
    // Disk is also enforced (free = disk - used - pending creates).
    await t.db.execute(sql`update hosts set ram_mb = 65536, disk_used_gb = 400 where id = ${h}`);
    const d = await expectCode(
      machines.provision(x.ctx.admin, {
        target: { type: 'user', userId: x.member2.userId },
        templateId: x.templateIds[0] as string,
        size: 'small',
        hostId: h,
      }),
      'CAPACITY',
    );
    expect(d.details?.freeDiskGb).toBe(20);
    const target = { type: 'user' as const, userId: x.member.userId };
    await expectCode(
      machines.provision(x.ctx.support, { target, templateId: x.templateIds[0] as string, size: 'small', hostId: h }),
      'FORBIDDEN',
    );
    await expectCode(
      machines.provision(x.ctx.member, { target, templateId: x.templateIds[0] as string, size: 'small', hostId: h }),
      'FORBIDDEN',
    );
    await expectCode(
      machines.provision(x.ctx.admin, { target, templateId: other.templateIds[0] as string, size: 'small', hostId: h }),
      'NOT_FOUND',
    );
    await expectCode(
      machines.provision(x.ctx.admin, {
        target,
        templateId: x.templateIds[0] as string,
        size: 'small',
        hostId: other.hostIds[0] as string,
      }),
      'NOT_FOUND',
    );
    await expectCode(
      machines.provision(x.ctx.admin, {
        target: { type: 'user', userId: other.member.userId },
        templateId: x.templateIds[0] as string,
        size: 'small',
        hostId: h,
      }),
      'NOT_FOUND',
    );
    await expectCode(
      machines.provision(x.ctx.admin, {
        target,
        templateId: x.templateIds[0] as string,
        size: 'huge' as never,
        hostId: h,
      }),
      'VALIDATION',
    );
    await expectCode(
      machines.provision(x.ctx.admin, {
        target: { type: 'shared', name: '', userIds: [] },
        templateId: x.templateIds[0] as string,
        size: 'small',
        hostId: h,
      }),
      'VALIDATION',
    );
  });
});

describe('jobs: claim / update / requeue', () => {
  it('claims with SKIP LOCKED (parallel claims are disjoint), oldest first, per host', async () => {
    const x = await seedOrg(t.db, { machines: true, hosts: [{}, {}] });
    const [h1, h2] = x.hostIds as [string, string];
    const ids = Object.values(x.machineIds) as string[];
    const r = await machines.power(x.ctx.admin, ids, 'restart');
    await machines.provision(x.ctx.admin, {
      target: { type: 'user', userId: x.member2.userId },
      templateId: x.templateIds[0] as string,
      size: 'small',
      hostId: h2,
    });
    const [a, b] = await Promise.all([machines.claimJobsForHost(t.db, h1, 3), machines.claimJobsForHost(t.db, h1, 3)]);
    const claimed = [...a, ...b].map((j) => j.id);
    expect(new Set(claimed).size).toBe(claimed.length);
    expect(claimed.sort()).toEqual([...r.jobIds].sort());
    expect(a.every((j) => j.type === 'restart')).toBe(true);
    expect(await machines.claimJobsForHost(t.db, h1, 10)).toEqual([]);
    const other = await machines.claimJobsForHost(t.db, h2, 10);
    expect(other.map((j) => j.type)).toEqual(['create_vm']);
    // requeue of silent running jobs
    await t.db.execute(sql`update jobs set updated_at = now() - interval '10 minutes' where host_id = ${h2}`);
    expect(await machines.requeueStaleJobs(t.db, 60_000)).toBeGreaterThanOrEqual(1);
    expect((await machines.claimJobsForHost(t.db, h2, 10)).map((j) => j.type)).toEqual(['create_vm']);
  });

  it('updateJobFromHost moves machine status, is idempotent, checks host ownership, audits terminal results', async () => {
    const x = await seedOrg(t.db);
    const h = x.hostIds[0] as string;
    const p = await machines.provision(x.ctx.admin, {
      target: { type: 'user', userId: x.member.userId },
      templateId: x.templateIds[0] as string,
      size: 'small',
      hostId: h,
    });
    const [job] = await machines.claimJobsForHost(t.db, h, 5);
    expect(job?.payload).toMatchObject({ machineId: p.machineIds[0] });
    const other2 = await createHost(t.db, x.orgId);
    await expectCode(
      machines.updateJobFromHost(t.db, other2.hostId, {
        jobId: job?.id as string,
        status: 'running',
        progress: 10,
        step: 'x',
      }),
      'NOT_FOUND',
    );
    await machines.updateJobFromHost(t.db, h, {
      jobId: job?.id as string,
      status: 'running',
      progress: 40,
      step: 'Cloning template',
    });
    const mid = (await machines.listJobs(x.ctx.admin, { batchId: p.batchId })).items[0];
    expect(mid).toMatchObject({ status: 'running', progress: 40, step: 'Cloning template' });
    expect((await auditRows(t.db, x.orgId, 'job.create_vm')).length).toBe(0);
    await machines.updateJobFromHost(t.db, h, {
      jobId: job?.id as string,
      status: 'succeeded',
      progress: 100,
      step: 'Ready',
      result: { externalRef: 'vmid-101' },
    });
    const m = await one<{ status: string; ref: string }>(
      t.db,
      sql`select status, external_ref as ref from machines where id = ${p.machineIds[0]}`,
    );
    expect(m).toEqual({ status: 'running', ref: 'vmid-101' });
    await machines.updateJobFromHost(t.db, h, {
      jobId: job?.id as string,
      status: 'failed',
      progress: 0,
      step: 'late',
      error: 'ignored',
    });
    expect((await machines.listJobs(x.ctx.admin, {})).items[0]?.status).toBe('succeeded');
    expect((await auditRows(t.db, x.orgId, 'job.create_vm'))[0]).toMatchObject({
      actorType: 'host',
      actorId: h,
      result: 'ok',
    });

    // Failure path → machine error.
    const p2 = await machines.provision(x.ctx.admin, {
      target: { type: 'user', userId: x.member2.userId },
      templateId: x.templateIds[0] as string,
      size: 'small',
      hostId: h,
    });
    const [j2] = await machines.claimJobsForHost(t.db, h, 5);
    await machines.updateJobFromHost(t.db, h, {
      jobId: j2?.id as string,
      status: 'failed',
      progress: 30,
      step: 'Clone',
      error: 'disk full',
    });
    expect((await machines.getMachine(x.ctx.admin, p2.machineIds[0] as string)).status).toBe('error');
    expect((await machines.listJobs(x.ctx.admin, { status: 'failed' })).items[0]?.error).toBe('disk full');
  });
});

describe('power / resize / rename / remove', () => {
  it('power: staff any, member own only, physical/busy refused, stop job success stops the machine', async () => {
    const x = await seedOrg(t.db, { machines: true });
    const h = x.hostIds[0] as string;
    const r = await machines.power(x.ctx.support, [x.machineIds.owner as string], 'stop');
    expect(r.jobIds).toHaveLength(1);
    expect((await machines.power(x.ctx.member, [x.machineIds.member as string], 'restart')).jobIds).toHaveLength(1);
    expect((await machines.power(x.ctx.member2, [x.machineIds.shared as string], 'restart')).jobIds).toHaveLength(1); // granted shared
    await expectCode(machines.power(x.ctx.member, [x.machineIds.owner as string], 'stop'), 'NOT_FOUND');
    await expectCode(machines.power(x.ctx.admin, [other.machineIds.member as string], 'stop'), 'NOT_FOUND');
    await expectCode(machines.power(x.ctx.admin, [], 'stop'), 'VALIDATION');
    await expectCode(machines.power(x.ctx.admin, [x.machineIds.owner as string], 'explode' as never), 'VALIDATION');
    const phys = await createMachine(t.db, x.orgId, { name: 'PC', kind: 'physical', ownerUserId: x.member.userId });
    await expectCode(machines.power(x.ctx.admin, [phys], 'start'), 'VALIDATION', 'physical');
    const busy = await createMachine(t.db, x.orgId, { name: 'Busy', kind: 'employee', hostId: h, status: 'creating' });
    await expectCode(machines.power(x.ctx.admin, [busy], 'start'), 'CONFLICT', 'machine_creating');
    const [j] = (await machines.claimJobsForHost(t.db, h, 10)).filter((jj) => jj.id === r.jobIds[0]);
    await machines.updateJobFromHost(t.db, h, {
      jobId: j?.id as string,
      status: 'succeeded',
      progress: 100,
      step: 'Stopped',
    });
    expect((await machines.getMachine(x.ctx.admin, x.machineIds.owner as string)).status).toBe('stopped');
    expect((await auditRows(t.db, x.orgId, 'machine.power')).length).toBe(3);
  });

  it('resize: admin only, capacity-checked on the delta, disks never shrink, failure reverts', async () => {
    const x = await seedOrg(t.db, { machines: true, hosts: [{ ramMb: 24576, diskGb: 1000, diskUsedGb: 0 }] });
    const h = x.hostIds[0] as string;
    const id = x.machineIds.member as string;
    // 4 machines × 4 GB = 16 GB allocated; 8 GB free.
    await expectCode(machines.resize(x.ctx.admin, id, 'large'), 'CAPACITY');
    const { jobId } = await machines.resize(x.ctx.admin, id, 'medium_plus');
    expect(await machines.getMachine(x.ctx.admin, id)).toMatchObject({ vcpu: 4, ramMb: 12288, diskGb: 120 });
    const back = await machines.resize(x.ctx.admin, id, 'small');
    expect((await machines.getMachine(x.ctx.admin, id)).diskGb).toBe(120); // never shrinks
    const claimed = await machines.claimJobsForHost(t.db, h, 10);
    expect(claimed.find((j) => j.id === jobId)?.payload).toMatchObject({ ramMb: 12288, prev: { ramMb: 4096 } });
    await machines.updateJobFromHost(t.db, h, {
      jobId: back.jobId,
      status: 'failed',
      progress: 0,
      step: '',
      error: 'hypervisor refused',
    });
    expect((await machines.getMachine(x.ctx.admin, id)).ramMb).toBe(12288); // reverted to the spec before that resize
    await expectCode(machines.resize(x.ctx.member, id, 'small'), 'FORBIDDEN');
    await expectCode(machines.resize(x.ctx.admin, id, 'gigantic' as never), 'VALIDATION');
    const phys = await createMachine(t.db, x.orgId, { name: 'PC', kind: 'physical', ownerUserId: x.member.userId });
    await expectCode(machines.resize(x.ctx.admin, phys, 'small'), 'VALIDATION', 'physical');
    expect((await auditRows(t.db, x.orgId, 'machine.resize')).length).toBe(2);
  });

  it('rename: admin or the owner; validated; audited', async () => {
    const x = await seedOrg(t.db, { machines: true });
    expect((await machines.rename(x.ctx.member, x.machineIds.member as string, '  Máy   kế toán ')).name).toBe(
      'Máy kế toán',
    );
    await expectCode(machines.rename(x.ctx.member, x.machineIds.owner as string, 'x'), 'NOT_FOUND');
    await expectCode(machines.rename(x.ctx.support, x.machineIds.member as string, 'x'), 'FORBIDDEN');
    await expectCode(machines.rename(x.ctx.admin, x.machineIds.member as string, 'x'.repeat(41)), 'VALIDATION');
    await machines.rename(x.ctx.admin, x.machineIds.owner as string, 'Máy giám đốc');
    expect((await auditRows(t.db, x.orgId, 'machine.rename')).length).toBe(2);
  });

  it('remove: typed name required; VMs go through a delete job; physical / never-created removed at once', async () => {
    const x = await seedOrg(t.db, { machines: true, agents: true });
    const h = x.hostIds[0] as string;
    await expectCode(machines.remove(x.ctx.admin, x.machineIds.agent as string, 'wrong'), 'VALIDATION');
    await expectCode(machines.remove(x.ctx.support, x.machineIds.agent as string, 'AI-KeToan-01'), 'FORBIDDEN');
    const r = await machines.remove(x.ctx.admin, x.machineIds.agent as string, 'AI-KeToan-01');
    expect(r.jobId).toBeTruthy();
    expect((await machines.getMachine(x.ctx.admin, x.machineIds.agent as string)).status).toBe('deleting');
    await expectCode(
      machines.remove(x.ctx.admin, x.machineIds.agent as string, 'AI-KeToan-01'),
      'CONFLICT',
      'machine_deleting',
    );
    const agent = await one<{ machineId: string | null }>(
      t.db,
      sql`select machine_id as "machineId" from ai_agents where id = ${x.agentId}`,
    );
    expect(agent?.machineId).toBeNull();
    await machines.claimJobsForHost(t.db, h, 10);
    await machines.updateJobFromHost(t.db, h, {
      jobId: r.jobId as string,
      status: 'succeeded',
      progress: 100,
      step: 'Deleted',
    });
    await expectCode(machines.getMachine(x.ctx.admin, x.machineIds.agent as string), 'NOT_FOUND');
    const phys = await createMachine(t.db, x.orgId, {
      name: 'PC thật',
      kind: 'physical',
      ownerUserId: x.member.userId,
    });
    expect(await machines.remove(x.ctx.owner, phys, 'PC thật')).toEqual({ jobId: null });
    const p = await machines.provision(x.ctx.admin, {
      target: { type: 'user', userId: x.member2.userId },
      templateId: x.templateIds[0] as string,
      size: 'small',
      hostId: h,
    });
    expect(await machines.remove(x.ctx.admin, p.machineIds[0] as string, 'Máy của Thu')).toEqual({ jobId: null });
    const cancelled = await one<{ status: string }>(t.db, sql`select status from jobs where id = ${p.jobIds[0]}`);
    expect(cancelled?.status).toBe('cancelled');
    expect((await auditRows(t.db, x.orgId, 'machine.delete')).length).toBe(3);
  });

  it('setAccess: shared machines only, members validated, audit lists added/removed', async () => {
    const x = await seedOrg(t.db, { machines: true });
    await machines.setAccess(x.ctx.admin, x.machineIds.shared as string, [x.member.userId, x.admin.userId]);
    expect((await machines.getAccess(x.ctx.admin, x.machineIds.shared as string)).map((u) => u.userId).sort()).toEqual(
      [x.member.userId, x.admin.userId].sort(),
    );
    const a = await auditRows(t.db, x.orgId, 'machine.access');
    expect(a[0]?.meta).toMatchObject({
      added: expect.arrayContaining([x.member.userId, x.admin.userId]),
      removed: [x.member2.userId],
    });
    await expectCode(machines.setAccess(x.ctx.admin, x.machineIds.member as string, []), 'VALIDATION', 'not_shared');
    await expectCode(
      machines.setAccess(x.ctx.admin, x.machineIds.shared as string, [other.member.userId]),
      'NOT_FOUND',
    );
    await expectCode(machines.setAccess(x.ctx.support, x.machineIds.shared as string, []), 'FORBIDDEN');
    await machines.setAccess(x.ctx.admin, x.machineIds.shared as string, []);
    expect(await machines.getAccess(x.ctx.admin, x.machineIds.shared as string)).toEqual([]);
  });
});

describe('templates and physical PCs', () => {
  it('templates are what the servers report, shared by name between servers', async () => {
    const x = await seedOrg(t.db, { hosts: [{}, {}] });
    const [h1, h2] = x.hostIds as [string, string];
    const names = async () => (await machines.listTemplates(x.ctx.member)).map((m) => m.name);
    expect(await names()).toHaveLength(5);
    expect((await machines.listTemplates(x.ctx.member)).find((m) => m.name === 'Ubuntu')).toMatchObject({
      id: x.templateIds[4],
      aiCapable: true,
      hostIds: expect.arrayContaining([h1, h2]),
    });
    await hosts.syncTemplates(t.db, h1, [{ ref: '9000', name: 'Thiết kế', os: 'Windows 11', apps: 'Photoshop' }]);
    expect(await names()).toHaveLength(6); // the other server still has the five
    const design = (await machines.listTemplates(x.ctx.member)).find((m) => m.name === 'Thiết kế');
    expect(design).toMatchObject({ apps: 'Photoshop', aiCapable: false, hostIds: [h1], usedBy: 0 });
    const target = { type: 'user' as const, userId: x.member.userId };
    await expectCode(
      machines.provision(x.ctx.admin, { target, templateId: design?.id as string, size: 'small', hostId: h2 }),
      'VALIDATION',
    );
    await hosts.syncTemplates(t.db, h2, []);
    expect(await names()).toEqual(['Thiết kế']);
  });

  it('a created computer gets an account whose password only the server and the gateway receive', async () => {
    const x = await seedOrg(t.db, {});
    const hostId = x.hostIds[0] as string;
    const target = { type: 'user' as const, userId: x.member.userId };
    const templateId = x.templateIds[0] as string;
    const { machineIds } = await machines.provision(x.ctx.admin, { target, templateId, size: 'small', hostId });
    const account = await machines.guestAccount(t.db, machineIds[0] as string);
    expect(account).toEqual({ username: 'pc', password: expect.stringMatching(/^Pc1-.{32}$/) });
    const [job] = await machines.claimJobsForHost(t.db, hostId, 1);
    expect(job?.payload).toMatchObject({ templateRef: 'ref-Kho', account, timeZone: 'Asia/Ho_Chi_Minh' });
    const dump = await rows<{ x: string }>(
      t.db,
      sql`select payload::text as x from jobs union all select to_jsonb(m)::text from machines m`,
    );
    expect(dump.some((r) => r.x.includes(account?.password as string))).toBe(false);
  });

  it('refuses an AI agent on a Windows template', async () => {
    const x = await seedOrg(t.db, {});
    const p = {
      target: { type: 'agent' as const, name: 'AI' },
      size: 'small' as const,
      hostId: x.hostIds[0] as string,
    };
    await expectCode(machines.provision(x.ctx.admin, { ...p, templateId: x.templateIds[0] as string }), 'VALIDATION');
    await machines.provision(x.ctx.admin, { ...p, templateId: x.templateIds[4] as string });
  });
});

describe('office PCs (Windows installer)', () => {
  const callsIn = (hostId: string, at = new Date()) =>
    hosts.recordHeartbeats(t.db, [{ hostId, cpuPct: 1, diskUsedGb: 1, at }]);
  const pc = (code: string, name = 'MINHAN-PC-07') => ({
    code,
    name,
    platform: 'pc' as const,
    os: 'Windows 11 Pro',
    cpuCores: 6,
    ramMb: 16384,
    diskGb: 512,
    agentVersion: '1.0.0',
  });

  it('an employee adds their own PC: code → installer registers → it is theirs and opens', async () => {
    const x = await seedOrg(t.db);
    const c = await hosts.createPcCode(x.ctx.member);
    expect(c.code).toMatch(/^PCR-/);
    expect(await hosts.pcCodeStatus(x.ctx.member, c.id)).toEqual({ machine: null, expired: false });
    const r = await hosts.registerHost(t.db, pc(c.code));
    expect(await hosts.pcCodeStatus(x.ctx.member, c.id)).toEqual({ machine: null, expired: false }); // not called in yet
    await callsIn(r.hostId);
    const st = await hosts.pcCodeStatus(x.ctx.member, c.id);
    expect(st.machine).toMatchObject({
      name: 'MINHAN-PC-07',
      kind: 'physical',
      status: 'running',
      linked: true,
      hostId: null,
      backupMode: 'na',
      vcpu: 6,
      owner: { userId: x.member.userId },
    });
    // The PC is a computer, not a server: it never shows among the servers.
    expect((await hosts.listHosts(x.ctx.admin)).items.map((h) => h.id)).not.toContain(r.hostId);
    await expectCode(hosts.getHost(x.ctx.admin, r.hostId), 'NOT_FOUND');
    await expectCode(hosts.removeHost(x.ctx.admin, r.hostId), 'NOT_FOUND');
    const g = await machines.grantDesktop(x.ctx.member, st.machine?.id as string);
    const p = decryptDesktopToken<DesktopTokenPayload>(g.token);
    expect(p).toMatchObject({ hostId: r.hostId, machineRef: 'this-pc', joinOnly: false });
    expect(p.connection.settings.hostname).toBe('relay.invalid');
    // Codes work once, only for their kind, and only their author can follow them.
    await expectCode(hosts.registerHost(t.db, pc(c.code)), 'UNAUTHENTICATED');
    const server = await hosts.createRegistrationCode(x.ctx.admin);
    await expectCode(hosts.registerHost(t.db, pc(server.code)), 'UNAUTHENTICATED');
    const c2 = await hosts.createPcCode(x.ctx.member);
    await expectCode(hosts.registerHost(t.db, { ...pc(c2.code), platform: 'hyperv' }), 'UNAUTHENTICATED');
    await expectCode(hosts.pcCodeStatus(x.ctx.admin, c2.id), 'NOT_FOUND');
    expect((await auditRows(t.db, x.orgId, 'machine.add_physical')).length).toBe(1);
  });

  it('policy, roles and assignment', async () => {
    const x = await seedOrg(t.db, { machines: true });
    await expectCode(hosts.createPcCode(x.ctx.member, { ownerUserId: x.admin.userId }), 'FORBIDDEN');
    await expectCode(hosts.createPcCode(x.ctx.member, { ownerUserId: null }), 'FORBIDDEN');
    await expectCode(hosts.createPcCode(x.ctx.admin, { ownerUserId: 'usr_nope' }), 'NOT_FOUND');
    await orgs.updatePolicies(x.ctx.owner, { session: { selfAddPhysical: false } });
    await expectCode(hosts.createPcCode(x.ctx.member), 'POLICY');
    const c = await hosts.createPcCode(x.ctx.admin, { ownerUserId: null });
    await callsIn((await hosts.registerHost(t.db, pc(c.code, 'LE-TAN'))).hostId);
    const id = (await hosts.pcCodeStatus(x.ctx.admin, c.id)).machine?.id as string;
    // Nobody can open it until a person is chosen, not even the admin who added it.
    await expectCode(machines.grantDesktop(x.ctx.admin, id), 'CONSENT_REQUIRED');
    await expectCode(machines.assignOwner(x.ctx.member, id, x.member.userId), 'FORBIDDEN');
    await expectCode(machines.assignOwner(x.ctx.admin, x.machineIds.member as string, null), 'VALIDATION');
    expect((await machines.assignOwner(x.ctx.admin, id, x.member.userId)).owner?.userId).toBe(x.member.userId);
    expect((await machines.grantDesktop(x.ctx.member, id)).mode).toBe('use');
    // Another person takes over: a consent given by the previous one does not carry over.
    const vr = await machines.requestView(x.ctx.admin, id, { mode: 'view', reason: '' });
    await machines.decideView(x.ctx.member, vr.id, 'accept');
    const g = await machines.grantDesktop(x.ctx.admin, id, { viewRequestId: vr.id });
    expect(decryptDesktopToken<DesktopTokenPayload>(g.token).joinOnly).toBe(true);
    await machines.assignOwner(x.ctx.admin, id, x.owner.userId);
    await expectCode(machines.grantDesktop(x.ctx.admin, id, { viewRequestId: vr.id }), 'CONSENT_REQUIRED');
    await expectCode(machines.grantDesktop(x.ctx.member, id), 'NOT_FOUND');
  });

  it('switched off → shown as off without alarms; on again → on; removed → its token stops working', async () => {
    const x = await seedOrg(t.db);
    const c = await hosts.createPcCode(x.ctx.member);
    const r = await hosts.registerHost(t.db, pc(c.code));
    await callsIn(r.hostId, new Date(Date.now() - 900_000));
    const id = (await hosts.pcCodeStatus(x.ctx.member, c.id)).machine?.id as string;
    const beat = (at: Date) =>
      hosts.recordHeartbeats(t.db, [
        { hostId: r.hostId, cpuPct: 3, diskUsedGb: 9, at, vms: [{ externalRef: 'this-pc', status: 'running' }] },
      ]);
    await beat(new Date(Date.now() - 600_000));
    await hosts.markStaleHostsOffline(t.db, 120_000);
    expect((await machines.getMachine(x.ctx.member, id)).status).toBe('stopped');
    expect((await auditRows(t.db, x.orgId, 'host.offline')).length).toBe(0);
    await expectCode(machines.grantDesktop(x.ctx.member, id), 'CONFLICT');
    await beat(new Date());
    expect((await machines.getMachine(x.ctx.member, id)).status).toBe('running');
    await machines.remove(x.ctx.admin, id, 'MINHAN-PC-07');
    expect(await hosts.authenticateHost(t.db, r.token)).toBeNull();
  });
});

describe('what a server reports about its computers', () => {
  it('a report older than the last job result does not undo it; a newer one counts', async () => {
    const x = await seedOrg(t.db, { machines: true });
    const id = x.machineIds.member as string;
    const [m] = (
      await t.db.$client.query(
        'select host_id as "hostId", external_ref as ref, org_id as "orgId" from machines where id = $1',
        [id],
      )
    ).rows;
    await t.db.$client.query(
      "insert into jobs (id, org_id, host_id, machine_id, type, status) values ('job_order_test', $1, $2, $3, 'start', 'succeeded')",
      [m.orgId, m.hostId, id],
    );
    const report = (at: Date) =>
      hosts.recordHeartbeats(t.db, [
        { hostId: m.hostId, cpuPct: 1, diskUsedGb: 1, at, vms: [{ externalRef: m.ref, status: 'stopped' }] },
      ]);
    await report(new Date(Date.now() - 3000)); // batched before, written after
    expect((await machines.getMachine(x.ctx.admin, id)).status).toBe('running');
    await report(new Date(Date.now() + 1000));
    expect((await machines.getMachine(x.ctx.admin, id)).status).toBe('stopped');
  });
});

describe('desktop access and consent', () => {
  it('owner uses own machine; token reflects the policies and names no address', async () => {
    const g = await machines.grantDesktop(o.ctx.member, o.machineIds.member as string);
    expect(g.mode).toBe('use');
    expect(g.wsUrl).toMatch(/\/v1\/desktop$/);
    expect(new Date(g.expiresAt).getTime() - Date.now()).toBeLessThanOrEqual(60_000);
    expect(g.watermark).toContain('Trần Lan');
    const p = decryptDesktopToken<DesktopTokenPayload>(g.token);
    expect(p).toMatchObject({ machineId: o.machineIds.member, userId: o.member.userId, mode: 'use', orgId: o.orgId });
    expect(p.connection.type).toBe('rdp');
    expect(p.connection.settings).toMatchObject({
      'disable-copy': true,
      'disable-paste': false,
      'disable-download': false,
      'enable-printing': false,
    });
    expect(p.connection.settings['read-only']).toBeUndefined();
    expect(p.exp).toBe(new Date(g.expiresAt).getTime());
    expect((await auditRows(t.db, o.orgId, 'desktop.open')).at(-1)?.meta).toMatchObject({
      mode: 'use',
      consent: 'owner',
    });
  });

  it("staff need an accepted view request on an employee's machine; only that requester may use it", async () => {
    const mid = o.machineIds.member as string;
    await expectCode(machines.grantDesktop(o.ctx.admin, mid), 'CONSENT_REQUIRED');
    await expectCode(machines.grantDesktop(o.ctx.support, mid, { viewRequestId: 'vrq_nope' }), 'CONSENT_REQUIRED');
    await expectCode(machines.grantDesktop(o.ctx.member2, mid), 'NOT_FOUND');
    const vr = await machines.requestView(o.ctx.support, mid, { mode: 'control', reason: 'Hỗ trợ lỗi MISA' });
    expect(vr).toMatchObject({
      status: 'pending',
      mode: 'control',
      requester: { userId: o.support.userId },
      machineName: 'Máy của Lan',
    });
    await expectCode(machines.grantDesktop(o.ctx.support, mid, { viewRequestId: vr.id }), 'CONSENT_REQUIRED');
    expect((await machines.listPendingViewRequestsForMe(o.ctx.member)).map((r) => r.id)).toContain(vr.id);
    expect(await machines.listPendingViewRequestsForMe(o.ctx.support)).toEqual([]);
    expect(await machines.listPendingViewRequestsForMe(o.ctx.support, { active: true })).toEqual([]);
    await expectCode(machines.decideView(o.ctx.support, vr.id, 'accept'), 'FORBIDDEN');
    await expectCode(machines.decideView(o.ctx.member2, vr.id, 'accept'), 'NOT_FOUND');
    const acc = await machines.decideView(o.ctx.member, vr.id, 'accept');
    expect(acc.status).toBe('accepted');
    expect((await machines.listPendingViewRequestsForMe(o.ctx.member)).map((r) => r.id)).not.toContain(vr.id);
    expect(
      (await machines.listPendingViewRequestsForMe(o.ctx.member, { active: true })).find((r) => r.id === vr.id)?.status,
    ).toBe('accepted'); // the open screen keeps showing who is watching
    await expectCode(machines.decideView(o.ctx.member, vr.id, 'deny'), 'CONFLICT', 'request_accepted');
    const g = await machines.grantDesktop(o.ctx.support, mid, { viewRequestId: vr.id });
    expect(g.mode).toBe('control');
    expect(decryptDesktopToken<DesktopTokenPayload>(g.token).viewRequestId).toBe(vr.id);
    await expectCode(machines.grantDesktop(o.ctx.admin, mid, { viewRequestId: vr.id }), 'CONSENT_REQUIRED');
    // End → no longer usable.
    await expectCode(machines.endView(o.ctx.member2, vr.id), 'NOT_FOUND');
    await machines.endView(o.ctx.member, vr.id);
    expect(
      (await machines.listPendingViewRequestsForMe(o.ctx.member, { active: true })).map((r) => r.id),
    ).not.toContain(vr.id);
    await expectCode(machines.grantDesktop(o.ctx.support, mid, { viewRequestId: vr.id }), 'CONSENT_REQUIRED');
    const actions = (await auditRows(t.db, o.orgId)).map((a) => a.action);
    expect(actions).toEqual(expect.arrayContaining(['view.request', 'view.accept', 'view.end']));
  });

  it('view mode is read-only; deny; expiry via injected clock', async () => {
    const mid = o.machineIds.owner as string; // owner's machine, admin asks
    const vr = await machines.requestView(o.ctx.admin, mid, { mode: 'view', reason: '' });
    const acc = await machines.decideView(o.ctx.owner, vr.id, 'accept');
    expect(acc.status).toBe('accepted');
    const g = await machines.grantDesktop(o.ctx.admin, mid, { viewRequestId: vr.id });
    expect(g.mode).toBe('view');
    expect(decryptDesktopToken<DesktopTokenPayload>(g.token).connection.settings['read-only']).toBe(true);
    const later = { ...o.ctx.admin, now: () => new Date(Date.now() + 3 * 3_600_000) };
    await expectCode(machines.grantDesktop(later, mid, { viewRequestId: vr.id }), 'CONSENT_REQUIRED');

    const vr2 = await machines.requestView(o.ctx.admin, mid, { mode: 'view', reason: 'x' });
    expect((await machines.decideView(o.ctx.owner, vr2.id, 'deny')).status).toBe('denied');
    await expectCode(machines.grantDesktop(o.ctx.admin, mid, { viewRequestId: vr2.id }), 'CONSENT_REQUIRED');

    const vr3 = await machines.requestView(o.ctx.admin, mid, { mode: 'view', reason: 'x' });
    const ownerLater = { ...o.ctx.owner, now: () => new Date(Date.now() + 6 * 60_000) };
    await expectCode(machines.decideView(ownerLater, vr3.id, 'accept'), 'CONFLICT', 'request_expired');
    expect((await auditRows(t.db, o.orgId, 'view.deny')).length).toBe(1);
  });

  it('view requests only for other people’s employee/physical machines; members cannot request', async () => {
    await expectCode(
      machines.requestView(o.ctx.admin, o.machineIds.shared as string, { mode: 'view', reason: '' }),
      'VALIDATION',
      'no_consent_needed',
    );
    await expectCode(
      machines.requestView(o.ctx.owner, o.machineIds.owner as string, { mode: 'view', reason: '' }),
      'VALIDATION',
      'no_consent_needed',
    );
    await expectCode(
      machines.requestView(o.ctx.member2, o.machineIds.member as string, { mode: 'view', reason: '' }),
      'FORBIDDEN',
    );
    await expectCode(
      machines.requestView(o.ctx.admin, other.machineIds.member as string, { mode: 'view', reason: '' }),
      'NOT_FOUND',
    );
  });

  it('shared and agent machines: granted users use, staff view without consent, agent owner takes control', async () => {
    expect((await machines.grantDesktop(o.ctx.member2, o.machineIds.shared as string)).mode).toBe('use');
    expect((await machines.grantDesktop(o.ctx.support, o.machineIds.shared as string)).mode).toBe('view');
    await expectCode(machines.grantDesktop(o.ctx.member, o.machineIds.shared as string), 'NOT_FOUND');
    expect((await machines.grantDesktop(o.ctx.admin, o.machineIds.agent as string)).mode).toBe('view');
    expect((await machines.grantDesktop(o.ctx.member, o.machineIds.agent as string)).mode).toBe('control');
    await expectCode(machines.grantDesktop(o.ctx.member2, o.machineIds.agent as string), 'NOT_FOUND');
    const stopped = await createMachine(t.db, o.orgId, {
      name: 'Tắt',
      kind: 'employee',
      hostId: host(),
      ownerUserId: o.member.userId,
      status: 'stopped',
    });
    await expectCode(machines.grantDesktop(o.ctx.member, stopped), 'CONFLICT', 'machine_stopped');
  });
});

describe('jobs list and backups', () => {
  it('listJobs: staff see all, members only jobs of their machines', async () => {
    const x = await seedOrg(t.db, { machines: true });
    await machines.power(x.ctx.admin, [x.machineIds.owner as string, x.machineIds.member as string], 'restart');
    expect((await machines.listJobs(x.ctx.support, {})).total).toBe(2);
    const mine = await machines.listJobs(x.ctx.member, {});
    expect(mine.items.map((j) => j.machineId)).toEqual([x.machineIds.member]);
    expect((await machines.listJobs(x.ctx.admin, { machineId: x.machineIds.owner as string })).total).toBe(1);
    expect((await machines.listJobs(x.ctx.admin, { limit: 1 })).nextCursor).toBeTruthy();
  });

  it('backupNow → job → status; listBackups', async () => {
    const x = await seedOrg(t.db, { machines: true });
    const h = x.hostIds[0] as string;
    const st0 = await machines.backupStatus(x.ctx.support);
    expect(st0.lastRunAt).toBeNull();
    expect(st0.perMachine.map((m) => m.status)).toEqual(['none', 'none', 'none', 'none']);
    const { jobIds } = await machines.backupNow(x.ctx.admin);
    expect(jobIds).toHaveLength(4);
    for (const j of await machines.claimJobsForHost(t.db, h, 10)) {
      await machines.updateJobFromHost(t.db, h, {
        jobId: j.id,
        status: 'succeeded',
        progress: 100,
        step: 'Done',
        result: { sizeBytes: 4_200_000_000 },
      });
    }
    const list = await machines.listBackups(x.ctx.member, x.machineIds.member as string);
    expect(list[0]).toMatchObject({ status: 'ok', sizeBytes: 4_200_000_000 });
    await expectCode(machines.listBackups(x.ctx.member, x.machineIds.owner as string), 'NOT_FOUND');
    const st = await machines.backupStatus(x.ctx.admin);
    expect(st.lastRunAt).toBeTruthy();
    expect(st.perMachine.map((m) => m.status)).toEqual(['ok', 'ok', 'ok', 'ok']);
    const phys = await createMachine(t.db, x.orgId, { name: 'PC', kind: 'physical', ownerUserId: x.member.userId });
    await expectCode(machines.backupNow(x.ctx.admin, [phys]), 'VALIDATION', 'not_eligible');
    await expectCode(machines.backupNow(x.ctx.support), 'FORBIDDEN');
    await expectCode(machines.backupStatus(x.ctx.member), 'FORBIDDEN');
    await expectCode(machines.backupNow(x.ctx.admin, [other.machineIds.member as string]), 'NOT_FOUND');
    expect((await auditRows(t.db, x.orgId, 'backup.run')).length).toBe(1);
    const lm = await one<{ last: Date | null }>(
      t.db,
      sql`select last_backup_at as last from machines where id = ${x.machineIds.member}`,
    );
    expect(lm?.last).toBeTruthy();
  });
});

describe('invited users can be provisioned for', () => {
  it('provision for an invited member works; for a stranger fails', async () => {
    const u = await createUser(t.db, { name: 'Hoàng Mai' });
    await addMember(t.db, o.orgId, u.userId, 'member', 'invited');
    const r = await machines.provision(o.ctx.admin, {
      target: { type: 'user', userId: u.userId },
      templateId: tpl(),
      size: 'small',
      hostId: host(),
    });
    expect((await machines.getMachine(o.ctx.admin, r.machineIds[0] as string)).name).toBe('Máy của Mai');
    const ctx = await userCtx(t.db, o.orgId, o.member.userId);
    expect(ctx.actor.type).toBe('user');
    const stranger = await createUser(t.db, { name: 'Stranger' });
    await expectCode(
      machines.provision(o.ctx.admin, {
        target: { type: 'user', userId: stranger.userId },
        templateId: tpl(),
        size: 'small',
        hostId: host(),
      }),
      'NOT_FOUND',
    );
    expect((await rows(t.db, sql`select 1 from machines where owner_user_id = ${stranger.userId}`)).length).toBe(0);
  });
});

describe('scheduled deletions (offboarding grace period)', () => {
  it('deletes machines whose delete_after has passed; VMs via a delete job', async () => {
    const x = await seedOrg(t.db, { machines: true, agents: true });
    const phys = await createMachine(t.db, x.orgId, { name: 'PC', kind: 'physical', ownerUserId: x.member.userId });
    await t.db.execute(
      sql`update machines set delete_after = now() - interval '1 minute' where id in (${x.machineIds.member}, ${phys})`,
    );
    await t.db.execute(
      sql`update machines set delete_after = now() + interval '10 days' where id = ${x.machineIds.owner}`,
    );
    const r = await machines.purgeScheduledDeletions(t.db);
    expect(r.machineIds.sort()).toEqual([x.machineIds.member, phys].sort());
    expect((await machines.getMachine(x.ctx.admin, x.machineIds.member as string)).status).toBe('deleting');
    await expectCode(machines.getMachine(x.ctx.admin, phys), 'NOT_FOUND');
    expect((await machines.getMachine(x.ctx.admin, x.machineIds.owner as string)).status).toBe('running');
    const ev = await auditRows(t.db, x.orgId, 'machine.delete');
    expect(ev.map((e) => e.actorType)).toEqual(['system', 'system']);
    expect((await machines.purgeScheduledDeletions(t.db)).machineIds).toEqual([]);
  });
});
