import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { agents, audit, hosts, machines, members } from '../src/index';
import { createTestDb, type SeededOrg, seedOrg, type TestDb } from '../src/testing';
import { expectCode } from './helpers/expect';

let t: TestDb;
let a: SeededOrg;
let b: SeededOrg;
let bViewRequest: string;
beforeAll(async () => {
  t = await createTestDb();
  a = await seedOrg(t.db, { machines: true, agents: true });
  b = await seedOrg(t.db, { machines: true, agents: true });
  bViewRequest = (await machines.requestView(b.ctx.admin, b.machineIds.member as string, { mode: 'view', reason: '' }))
    .id;
});
afterAll(async () => {
  await t?.drop();
});

describe('tenant isolation: ids from another org are NOT_FOUND (never FORBIDDEN)', () => {
  it('machines, jobs, backups, view requests', async () => {
    const ctx = a.ctx.owner;
    const m = b.machineIds.member as string;
    const calls: [string, () => Promise<unknown>][] = [
      ['getMachine', () => machines.getMachine(ctx, m)],
      ['power', () => machines.power(ctx, [m], 'stop')],
      ['power mixed', () => machines.power(ctx, [a.machineIds.member as string, m], 'stop')],
      ['resize', () => machines.resize(ctx, m, 'large')],
      ['rename', () => machines.rename(ctx, m, 'x')],
      ['remove', () => machines.remove(ctx, m, 'Máy của Lan')],
      ['setAccess', () => machines.setAccess(ctx, b.machineIds.shared as string, [])],
      ['getAccess', () => machines.getAccess(ctx, b.machineIds.shared as string)],
      ['grantDesktop', () => machines.grantDesktop(ctx, m)],
      ['requestView', () => machines.requestView(ctx, m, { mode: 'view', reason: '' })],
      ['decideView', () => machines.decideView(ctx, bViewRequest, 'accept')],
      ['endView', () => machines.endView(ctx, bViewRequest)],
      ['getViewRequest', () => machines.getViewRequest(ctx, bViewRequest)],
      ['listBackups', () => machines.listBackups(ctx, m)],
      ['backupNow', () => machines.backupNow(ctx, [m])],
      [
        'provision: foreign template',
        () =>
          machines.provision(ctx, {
            target: { type: 'user', userId: a.member.userId },
            templateId: b.templateIds[0] as string,
            size: 'small',
            hostId: a.hostIds[0] as string,
          }),
      ],
      [
        'provision: foreign host',
        () =>
          machines.provision(ctx, {
            target: { type: 'user', userId: a.member.userId },
            templateId: a.templateIds[0] as string,
            size: 'small',
            hostId: b.hostIds[0] as string,
          }),
      ],
      [
        'provision: foreign user',
        () =>
          machines.provision(ctx, {
            target: { type: 'user', userId: b.member.userId },
            templateId: a.templateIds[0] as string,
            size: 'small',
            hostId: a.hostIds[0] as string,
          }),
      ],
      [
        'provision: foreign agent',
        () =>
          machines.provision(ctx, {
            target: { type: 'agent', agentId: b.agentId as string },
            templateId: a.templateIds[0] as string,
            size: 'small',
            hostId: a.hostIds[0] as string,
          }),
      ],
    ];
    for (const [name, fn] of calls) {
      const e = await expectCode(fn(), 'NOT_FOUND').catch((err) => {
        throw new Error(`${name}: ${err}`);
      });
      expect(e.code, name).toBe('NOT_FOUND');
    }
    expect((await machines.listJobs(ctx, { machineId: m })).total).toBe(0);
    expect((await machines.listMachines(ctx, { hostId: b.hostIds[0] as string })).total).toBe(0);
    expect((await audit.list(ctx, { targetId: m })).total).toBe(0);
  });

  it('hosts, members, agents, groups', async () => {
    const ctx = a.ctx.admin;
    const calls: [string, () => Promise<unknown>][] = [
      ['getHost', () => hosts.getHost(ctx, b.hostIds[0] as string)],
      ['updateHost', () => hosts.updateHost(ctx, b.hostIds[0] as string, { name: 'x' })],
      ['removeHost', () => hosts.removeHost(ctx, b.hostIds[0] as string)],
      ['getMember', () => members.getMember(ctx, b.member.userId)],
      ['updateMember', () => members.updateMember(ctx, b.member.userId, { role: 'admin' })],
      ['offboard', () => members.offboard(ctx, b.member.userId, { machine: 'keep_off' })],
      ['reactivate', () => members.reactivate(ctx, b.member.userId)],
      ['offboardPreview', () => members.offboardPreview(ctx, b.member.userId)],
      [
        'offboard transferTo foreign',
        () => members.offboard(ctx, a.member.userId, { machine: 'transfer', transferTo: b.member.userId }),
      ],
      ['getAgent', () => agents.getAgent(ctx, b.agentId as string)],
      ['updateScopes', () => agents.updateScopes(ctx, b.agentId as string, { shell: true })],
      ['setStatus', () => agents.setStatus(ctx, b.agentId as string, 'stopped')],
      ['rotateToken', () => agents.rotateToken(ctx, b.agentId as string)],
      [
        'createAgent foreign owner',
        () =>
          agents.createAgent(ctx, {
            name: 'x',
            tool: 'y',
            ownerUserId: b.member.userId,
            placement: 'new_machine',
            hostId: a.hostIds[0],
          }),
      ],
      [
        'createGroup foreign template',
        () => members.createGroup(ctx, { name: 'g', templateId: b.templateIds[0] as string }),
      ],
      [
        'invite foreign group',
        () => members.invite(ctx, { emails: ['z@example.test'], role: 'member', groupId: 'grp_nope' }),
      ],
    ];
    for (const [name, fn] of calls) {
      const err = await fn().then(
        () => null,
        (e: { code?: string }) => e,
      );
      // offboard-transfer validates the target as an active member of this org → VALIDATION is also acceptable (no leak).
      const allowed = name === 'offboard transferTo foreign' ? ['NOT_FOUND', 'VALIDATION'] : ['NOT_FOUND'];
      expect(allowed, `${name} → ${err?.code}`).toContain(err?.code);
    }
    expect((await agents.listAgents(ctx, { ownerUserId: b.member.userId })).total).toBe(0);
    expect((await members.listMembers(ctx, { q: b.member.email })).total).toBe(0);
  });
});
