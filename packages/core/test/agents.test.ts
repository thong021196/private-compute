import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { agents, machines, orgs } from '../src/index';
import { one } from '../src/lib/sql';
import {
  agentCtx,
  auditRows,
  createAgentRow,
  createTestDb,
  type SeededOrg,
  seedOrg,
  type TestDb,
} from '../src/testing';
import { expectCode } from './helpers/expect';

let t: TestDb;
let o: SeededOrg;
let other: SeededOrg;
beforeAll(async () => {
  t = await createTestDb();
  o = await seedOrg(t.db, { machines: true, agents: true });
  other = await seedOrg(t.db, { machines: true, agents: true });
});
afterAll(async () => {
  await t?.drop();
});

describe('create agents', () => {
  it('token shown once (only hash stored), default least-privilege scopes, audited', async () => {
    const r = await agents.createAgent(o.ctx.admin, {
      name: 'Trợ lý Đơn hàng',
      tool: 'ChatGPT',
      ownerUserId: o.member2.userId,
      placement: 'new_machine',
      hostId: o.hostIds[0],
      task: 'Gửi báo giá',
    });
    expect(r.token).toMatch(/^pc_live_/);
    expect(r.agent).toMatchObject({
      name: 'Trợ lý Đơn hàng',
      slug: 'tro-ly-don-hang',
      tool: 'ChatGPT',
      owner: { userId: o.member2.userId, name: 'Phạm Thu' },
      machine: { name: 'AI-Trợ lý Đơn hàng' },
      status: 'active',
      onEmployeeMachine: false,
      task: 'Gửi báo giá',
    });
    expect(r.agent.scopes).toEqual({
      folders: [],
      web: [],
      hours: 'always',
      screen: true,
      shell: false,
    });
    expect(r.agent.mcpUrl).toMatch(new RegExp(`/v1/mcp/${r.agent.id}$`));
    const raw = await one<{ n: number }>(
      t.db,
      sql`select count(*)::int as n from ai_agents where token_hash = ${r.token}`,
    );
    expect(raw?.n).toBe(0);
    const auth = await agents.authenticateAgent(t.db, r.token);
    expect(auth).toMatchObject({
      agentId: r.agent.id,
      orgId: o.orgId,
      status: 'active',
      machineId: r.agent.machine?.id,
      label: 'Trợ lý Đơn hàng',
    });
    expect(await agents.authenticateAgent(t.db, 'pc_live_nope')).toBeNull();
    expect(await agents.authenticateAgent(t.db, 'garbage')).toBeNull();
    // Unique slugs per org.
    const r2 = await agents.createAgent(o.ctx.admin, {
      name: 'Trợ lý Đơn hàng',
      tool: 'Claude',
      ownerUserId: o.member2.userId,
      placement: 'new_machine',
      hostId: o.hostIds[0],
    });
    expect(r2.agent.slug).toBe('tro-ly-don-hang-2');
    expect((await auditRows(t.db, o.orgId, 'agent.create')).length).toBe(2);
  });

  it('new_machine provisions an agent machine from the default agent template', async () => {
    const r = await agents.createAgent(o.ctx.owner, {
      name: 'Bot báo cáo',
      tool: 'Hermes',
      ownerUserId: o.admin.userId,
      placement: 'new_machine',
      hostId: o.hostIds[0],
      scopes: { folders: [{ path: '/srv/baocao/', mode: 'write' }], shell: true },
    });
    expect(r.agent.machine?.name).toBe('AI-Bot báo cáo');
    expect(r.agent.scopes.folders).toEqual([{ path: '/srv/baocao', mode: 'write' }]);
    const m = await machines.getMachine(o.ctx.admin, r.agent.machine?.id as string);
    expect(m).toMatchObject({ kind: 'agent', status: 'creating', agent: { id: r.agent.id } });
    await expectCode(
      agents.createAgent(o.ctx.owner, {
        name: 'X',
        tool: 'Claude',
        ownerUserId: o.admin.userId,
        placement: 'new_machine',
      }),
      'VALIDATION',
    );
  });

  it('employees attach their own AI to their own machine (policy + max per machine)', async () => {
    const x = await seedOrg(t.db, { machines: true });
    const r = await agents.createAgent(x.ctx.member, {
      name: 'Trợ lý của Lan',
      tool: 'Claude Code',
      ownerUserId: x.member.userId,
      placement: 'employee_machine',
      machineId: x.machineIds.member,
    });
    expect(r.agent).toMatchObject({ onEmployeeMachine: true, machine: { id: x.machineIds.member } });
    await expectCode(
      agents.createAgent(x.ctx.member, {
        name: 'Second',
        tool: 'Codex',
        ownerUserId: x.member.userId,
        placement: 'employee_machine',
        machineId: x.machineIds.member,
      }),
      'POLICY',
    );
    await expectCode(
      agents.createAgent(x.ctx.member, {
        name: 'Other',
        tool: 'Codex',
        ownerUserId: x.member.userId,
        placement: 'employee_machine',
        machineId: x.machineIds.owner,
      }),
      'NOT_FOUND',
    );
    await expectCode(
      agents.createAgent(x.ctx.member, {
        name: 'Bot',
        tool: 'Codex',
        ownerUserId: x.member.userId,
        placement: 'new_machine',
        hostId: x.hostIds[0],
      }),
      'FORBIDDEN',
    );
    await expectCode(
      agents.createAgent(x.ctx.member, {
        name: 'Bot',
        tool: 'Codex',
        ownerUserId: x.member2.userId,
        placement: 'employee_machine',
        machineId: x.machineIds.member,
      }),
      'FORBIDDEN',
    );
    await expectCode(
      agents.createAgent(x.ctx.admin, {
        name: 'Mismatch',
        tool: 'Codex',
        ownerUserId: x.member2.userId,
        placement: 'employee_machine',
        machineId: x.machineIds.member,
      }),
      'VALIDATION',
    );
    await orgs.updatePolicies(x.ctx.owner, { ai: { employeeAttach: false } });
    await expectCode(
      agents.createAgent(x.ctx.member, {
        name: 'Nope',
        tool: 'Codex',
        ownerUserId: x.member.userId,
        placement: 'employee_machine',
        machineId: x.machineIds.member,
      }),
      'POLICY',
    );
    await expectCode(
      agents.createAgent(x.ctx.admin, {
        name: 'Y',
        tool: 'Claude',
        ownerUserId: other.member.userId,
        placement: 'new_machine',
        hostId: x.hostIds[0],
      }),
      'NOT_FOUND',
    );
    await expectCode(
      agents.createAgent(x.ctx.admin, {
        name: '',
        tool: 'Claude',
        ownerUserId: x.member.userId,
        placement: 'new_machine',
        hostId: x.hostIds[0],
      }),
      'VALIDATION',
    );
    await expectCode(
      agents.createAgent(x.ctx.admin, {
        name: 'Bad scope',
        tool: 'Claude',
        ownerUserId: x.member.userId,
        placement: 'new_machine',
        hostId: x.hostIds[0],
        scopes: { folders: [{ path: 'relative\\x', mode: 'read' }] },
      }),
      'VALIDATION',
    );
  });
});

describe('list / get', () => {
  it('staff see all, members see the agents they own; filters and search', async () => {
    const all = await agents.listAgents(o.ctx.support, {});
    expect(all.total).toBeGreaterThanOrEqual(1);
    const mine = await agents.listAgents(o.ctx.member, {});
    expect(mine.items.map((a) => a.name)).toEqual(['Trợ lý Kế toán']);
    expect((await agents.listAgents(o.ctx.admin, { q: 'tro ly ke toan' })).items.map((a) => a.name)).toEqual([
      'Trợ lý Kế toán',
    ]);
    expect((await agents.listAgents(o.ctx.admin, { q: 'tran lan' })).items.map((a) => a.name)).toEqual([
      'Trợ lý Kế toán',
    ]); // owner
    expect(
      (await agents.listAgents(o.ctx.admin, { status: 'not_active' })).items.every((a) => a.status !== 'active'),
    ).toBe(true);
    expect((await agents.getAgent(o.ctx.member, o.agentId as string)).machine?.id).toBe(o.machineIds.agent);
    await expectCode(agents.getAgent(o.ctx.member2, o.agentId as string), 'NOT_FOUND');
    await expectCode(agents.getAgent(o.ctx.admin, other.agentId as string), 'NOT_FOUND');
    expect((await agents.listForMachine(o.ctx.admin, o.machineIds.agent as string)).map((a) => a.id)).toEqual([
      o.agentId,
    ]);
  });
});

describe('scopes, status, tokens', () => {
  it('updateScopes is admin-only and validated', async () => {
    const a = await agents.updateScopes(o.ctx.admin, o.agentId as string, {
      web: ['*.MinhAn.vn', 'hoadondientu.gdt.gov.vn'],
      hours: 'office',
    });
    expect(a.scopes.web).toEqual(['*.minhan.vn', 'hoadondientu.gdt.gov.vn']);
    expect(a.scopes.hours).toBe('office');
    expect(a.scopes.folders).toHaveLength(2); // untouched
    await expectCode(agents.updateScopes(o.ctx.member, o.agentId as string, { shell: true }), 'FORBIDDEN');
    await expectCode(agents.updateScopes(o.ctx.admin, o.agentId as string, { shell: 'yes' } as never), 'VALIDATION');
    await expectCode(agents.updateScopes(o.ctx.admin, o.agentId as string, { root: true } as never), 'VALIDATION');
    await expectCode(agents.updateScopes(o.ctx.admin, other.agentId as string, { shell: true }), 'NOT_FOUND');
    await agents.updateScopes(o.ctx.admin, o.agentId as string, { hours: 'always' });
    expect((await auditRows(t.db, o.orgId, 'agent.scopes'))[0]?.meta.changed).toEqual(['web', 'hours']);
  });

  it('setStatus: admins any, members their own agent, support cannot', async () => {
    expect((await agents.setStatus(o.ctx.member, o.agentId as string, 'paused')).status).toBe('paused');
    expect((await agents.setStatus(o.ctx.admin, o.agentId as string, 'active')).status).toBe('active');
    await expectCode(agents.setStatus(o.ctx.support, o.agentId as string, 'stopped'), 'FORBIDDEN');
    await expectCode(agents.setStatus(o.ctx.member2, o.agentId as string, 'stopped'), 'NOT_FOUND');
    await expectCode(agents.setStatus(o.ctx.admin, o.agentId as string, 'resting' as never), 'VALIDATION');
    expect((await auditRows(t.db, o.orgId, 'agent.status')).length).toBe(2);
  });

  it('rotateToken invalidates the old token', async () => {
    const x = await seedOrg(t.db, { machines: true, agents: true });
    const { token } = await agents.rotateToken(x.ctx.member, x.agentId as string);
    expect(await agents.authenticateAgent(t.db, x.agentToken as string)).toBeNull();
    expect((await agents.authenticateAgent(t.db, token))?.agentId).toBe(x.agentId);
    await expectCode(agents.rotateToken(x.ctx.support, x.agentId as string), 'FORBIDDEN');
    await expectCode(agents.rotateToken(x.ctx.member2, x.agentId as string), 'NOT_FOUND');
    expect((await auditRows(t.db, x.orgId, 'agent.token_rotate')).length).toBe(1);
  });

  it('stopAll / resumeAll: emergency stop blocks every agent, resume restores previous statuses', async () => {
    const x = await seedOrg(t.db, { machines: true, agents: true });
    const paused = await createAgentRow(t.db, x.orgId, {
      name: 'Paused one',
      ownerUserId: x.admin.userId,
      status: 'paused',
    });
    const resting = await createAgentRow(t.db, x.orgId, {
      name: 'Resting one',
      ownerUserId: x.admin.userId,
      status: 'resting',
    });
    await expectCode(agents.stopAll(x.ctx.support), 'FORBIDDEN');
    expect(await agents.stopAll(x.ctx.admin)).toEqual({ stopped: 3 });
    expect((await agents.authenticateAgent(t.db, x.agentToken as string))?.status).toBe('stopped');
    const actx = await agentCtx(t.db, x.agentId as string);
    expect(await agents.authorizeAction(actx, { tool: 'screenshot' })).toEqual({
      allowed: false,
      reason: 'org_agents_stopped',
    });
    expect(await agents.resumeAll(x.ctx.admin)).toEqual({ resumed: 3 });
    const st = async (id: string) =>
      (await one<{ s: string }>(t.db, sql`select status as s from ai_agents where id = ${id}`))?.s;
    expect(await st(x.agentId as string)).toBe('active');
    expect(await st(paused.agentId)).toBe('paused');
    expect(await st(resting.agentId)).toBe('resting');
    expect(await agents.authorizeAction(actx, { tool: 'screenshot' })).toEqual({ allowed: true });
    // Individually resuming during an emergency stop lifts the org halt; others stay stopped.
    await agents.stopAll(x.ctx.admin);
    await agents.setStatus(x.ctx.admin, x.agentId as string, 'active');
    expect(await agents.authorizeAction(actx, { tool: 'screenshot' })).toEqual({ allowed: true });
    expect(await st(paused.agentId)).toBe('stopped');
    expect((await auditRows(t.db, x.orgId, 'agent.stop_all')).length).toBe(2);
    expect((await auditRows(t.db, x.orgId, 'agent.resume_all')).length).toBe(1);
  });
});

describe('authorizeAction', () => {
  it('enforces folders (with traversal protection), URLs, shell and status; audits every decision', async () => {
    const x = await seedOrg(t.db, { machines: true, agents: true });
    const ctx = await agentCtx(t.db, x.agentId as string, { ip: '10.1.1.1' });
    const cases: [Parameters<typeof agents.authorizeAction>[1], boolean, string?][] = [
      [{ tool: 'list_files', path: 'D:\\KeToan\\2025' }, true],
      [{ tool: 'read_file', path: 'D:\\KeToan\\MauBieu\\mau.docx' }, true],
      [{ tool: 'write_file', path: 'D:\\KeToan\\MauBieu\\mau.docx' }, false, 'folder_read_only'],
      [{ tool: 'read_file', path: 'D:\\KeToan\\..\\Secret' }, false, 'path_not_in_scope'],
      [{ tool: 'read_file', path: 'D:\\KeToan\\2025\\..\\..\\Secret\\luong.xlsx' }, false, 'path_not_in_scope'],
      [{ tool: 'read_file', path: '/sandbox/a/../../etc' }, false, 'path_not_in_scope'],
      [{ tool: 'move_to_trash', path: 'd:\\ketoan\\2025\\dup.xlsx' }, true],
      [{ tool: 'open_url', url: 'https://hoadondientu.gdt.gov.vn/tra-cuu' }, true],
      [{ tool: 'open_url', url: 'https://erp.minhan.vn' }, true],
      [{ tool: 'open_url', url: 'https://minhan.vn' }, false, 'url_not_in_allowlist'],
      [{ tool: 'open_url', url: 'https://tygia.example.vn' }, false, 'url_not_in_allowlist'],
      [{ tool: 'run_command' }, false, 'shell_not_allowed'],
      [{ tool: 'click' }, true],
      [{ tool: 'rm_rf' }, false, 'unknown_tool'],
    ];
    for (const [action, ok, reason] of cases) {
      const r = await agents.authorizeAction(ctx, action);
      expect(r, JSON.stringify(action)).toEqual(ok ? { allowed: true } : { allowed: false, reason });
    }
    const ev = await auditRows(t.db, x.orgId, 'agent.action');
    expect(ev).toHaveLength(cases.length);
    expect(ev.filter((e) => e.result === 'blocked')).toHaveLength(cases.filter((c) => !c[1]).length);
    expect(ev.every((e) => e.actorType === 'agent' && e.actorId === x.agentId)).toBe(true);
    expect(ev[3]?.meta).toMatchObject({ tool: 'read_file', reason: 'path_not_in_scope' });

    await agents.updateScopes(x.ctx.admin, x.agentId as string, { shell: true });
    expect(await agents.authorizeAction(ctx, { tool: 'run_command' })).toEqual({ allowed: true });
    await agents.setStatus(x.ctx.member, x.agentId as string, 'paused');
    expect(await agents.authorizeAction(ctx, { tool: 'screenshot' })).toEqual({
      allowed: false,
      reason: 'agent_paused',
    });
    await agents.setStatus(x.ctx.member, x.agentId as string, 'stopped');
    expect(await agents.authorizeAction(ctx, { tool: 'screenshot' })).toEqual({
      allowed: false,
      reason: 'agent_stopped',
    });
    await expectCode(agents.authorizeAction(x.ctx.admin, { tool: 'screenshot' }), 'FORBIDDEN');
    // An agent context cannot reach another org's agent.
    const forged = {
      ...ctx,
      actor: { type: 'agent' as const, agentId: other.agentId as string, orgId: x.orgId, label: 'forged' },
    };
    expect(await agents.authorizeAction(forged, { tool: 'screenshot' })).toEqual({
      allowed: false,
      reason: 'agent_not_found',
    });
  });
});
