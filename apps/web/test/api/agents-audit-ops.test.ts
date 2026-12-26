import { agents as agentsSvc } from '@pc/core';
import { agentCtx, createSession, createUser, type SeededOrg, seedOrg, type TestDb } from '@pc/core/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as rotate from '@/app/api/v1/agents/[id]/rotate-token/route';
import * as agent from '@/app/api/v1/agents/[id]/route';
import * as scopes from '@/app/api/v1/agents/[id]/scopes/route';
import * as status from '@/app/api/v1/agents/[id]/status/route';
import * as resumeAll from '@/app/api/v1/agents/resume-all/route';
import * as agentsRoute from '@/app/api/v1/agents/route';
import * as stopAll from '@/app/api/v1/agents/stop-all/route';
import * as exportCsv from '@/app/api/v1/audit/export.csv/route';
import * as auditRoute from '@/app/api/v1/audit/route';
import * as opsOrgs from '@/app/api/v1/ops/orgs/route';
import * as opsStats from '@/app/api/v1/ops/stats/route';
import { call, useTestDb } from './helpers';

let t: TestDb;
let o: SeededOrg;
let other: SeededOrg;
const sid: Record<string, string> = {};
beforeAll(async () => {
  t = await useTestDb();
  o = await seedOrg(t.db, { machines: true, agents: true });
  other = await seedOrg(t.db, { machines: true, agents: true });
  for (const k of ['owner', 'admin', 'support', 'member', 'member2'] as const)
    sid[k] = await createSession(t.db, o[k].userId, { orgId: o.orgId });
});
afterAll(async () => {
  await t?.drop();
});

describe('/agents', () => {
  it('create (201, token once), list, get, scopes, status, rotate, stop/resume all', async () => {
    const c = await call(agentsRoute, 'POST', '/api/v1/agents', {
      cookie: sid.admin,
      body: {
        name: 'Trợ lý Đơn hàng',
        tool: 'ChatGPT',
        ownerUserId: o.member2.userId,
        placement: 'new_machine',
        hostId: o.hostIds[0],
        scopes: { web: ['*.minhan.vn'] },
      },
    });
    expect(c.status).toBe(201);
    expect(c.json.token).toMatch(/^pc_live_/);
    expect(c.json.agent.scopes.web).toEqual(['*.minhan.vn']);
    const id = c.json.agent.id as string;
    const l = await call(agentsRoute, 'GET', '/api/v1/agents', {
      cookie: sid.support,
      query: { status: 'active', limit: 100 },
    });
    expect(l.json.total).toBe(2);
    const mine = await call(agentsRoute, 'GET', '/api/v1/agents', { cookie: sid.member2 });
    expect(mine.json.items.map((a: { id: string }) => a.id)).toEqual([id]);
    expect(JSON.stringify((await call(agent, 'GET', '/x', { cookie: sid.admin, params: { id } })).json)).not.toContain(
      'pc_live_',
    );
    expect(
      (await call(agent, 'GET', '/x', { cookie: sid.admin, params: { id: other.agentId as string } })).status,
    ).toBe(404);
    const sc = await call(scopes, 'PATCH', '/x', {
      cookie: sid.admin,
      params: { id },
      body: { folders: [{ path: 'D:\\DonHang', mode: 'write' }], shell: false },
    });
    expect(sc.json.scopes.folders).toEqual([{ path: 'D:\\DonHang', mode: 'write' }]);
    expect(
      (await call(scopes, 'PATCH', '/x', { cookie: sid.member2, params: { id }, body: { shell: true } })).status,
    ).toBe(403);
    expect(
      (
        await call(scopes, 'PATCH', '/x', {
          cookie: sid.admin,
          params: { id },
          body: { folders: [{ path: 'rel', mode: 'write' }] },
        })
      ).status,
    ).toBe(400);
    expect(
      (await call(status, 'POST', '/x', { cookie: sid.member2, params: { id }, body: { status: 'paused' } })).json
        .status,
    ).toBe('paused');
    expect(
      (await call(status, 'POST', '/x', { cookie: sid.support, params: { id }, body: { status: 'active' } })).status,
    ).toBe(403);
    const r = await call(rotate, 'POST', '/x', { cookie: sid.member2, params: { id } });
    expect(r.json.token).toMatch(/^pc_live_/);
    expect(await agentsSvc.authenticateAgent(t.db, c.json.token)).toBeNull();

    const stop = await call(stopAll, 'POST', '/api/v1/agents/stop-all', { cookie: sid.owner });
    expect(stop.json.stopped).toBeGreaterThanOrEqual(1);
    const actx = await agentCtx(t.db, o.agentId as string);
    expect((await agentsSvc.authorizeAction(actx, { tool: 'screenshot' })).allowed).toBe(false);
    expect((await call(stopAll, 'POST', '/api/v1/agents/stop-all', { cookie: sid.member })).status).toBe(403);
    const resume = await call(resumeAll, 'POST', '/api/v1/agents/resume-all', { cookie: sid.owner });
    expect(resume.json.resumed).toBeGreaterThanOrEqual(1);
    expect((await agentsSvc.authorizeAction(actx, { tool: 'screenshot' })).allowed).toBe(true);
  });

  it('employee attaches own AI to own machine', async () => {
    const r = await call(agentsRoute, 'POST', '/api/v1/agents', {
      cookie: sid.member,
      body: {
        name: 'Trợ lý của Lan',
        tool: 'Claude Code',
        ownerUserId: o.member.userId,
        placement: 'employee_machine',
        machineId: o.machineIds.member,
      },
    });
    expect(r.status).toBe(201);
    expect(r.json.agent.onEmployeeMachine).toBe(true);
    const bad = await call(agentsRoute, 'POST', '/api/v1/agents', {
      cookie: sid.member,
      body: { name: 'x', tool: 'y', ownerUserId: o.member.userId, placement: 'teleport' },
    });
    expect(bad.status).toBe(400);
  });
});

describe('/audit', () => {
  it('lists with filters; members see own events; CSV export with download headers', async () => {
    const l = await call(auditRoute, 'GET', '/api/v1/audit', {
      cookie: sid.support,
      query: { limit: 5, action: 'agent.' },
    });
    expect(l.status).toBe(200);
    expect(l.json.items.length).toBeGreaterThan(0);
    expect(l.json.items.every((e: { action: string }) => e.action.startsWith('agent.'))).toBe(true);
    if (l.json.total > 5) expect(l.json.nextCursor).toBeTruthy();
    const mine = await call(auditRoute, 'GET', '/api/v1/audit', { cookie: sid.member2, query: { limit: 100 } });
    expect(mine.json.items.every((e: { actorLabel: string }) => e.actorLabel === 'Phạm Thu')).toBe(true);
    expect(
      (await call(auditRoute, 'GET', '/api/v1/audit', { cookie: sid.admin, query: { actorType: 'robot' } })).status,
    ).toBe(400);
    const csv = await call(exportCsv, 'GET', '/api/v1/audit/export.csv', { cookie: sid.admin });
    expect(csv.status).toBe(200);
    expect(csv.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect(csv.headers.get('content-disposition')).toMatch(/^attachment; filename="audit-\d{4}-\d{2}-\d{2}\.csv"$/);
    expect(csv.text.split('\r\n')[0]).toContain('id,at,actor_type');
    expect((await call(exportCsv, 'GET', '/api/v1/audit/export.csv')).status).toBe(401);
  });
});

describe('/ops', () => {
  it('operators only', async () => {
    expect((await call(opsStats, 'GET', '/api/v1/ops/stats', { cookie: sid.owner })).status).toBe(403);
    expect((await call(opsStats, 'GET', '/api/v1/ops/stats')).status).toBe(401);
    const op = await createUser(t.db, { name: 'Ops', isOperator: true });
    const opSid = await createSession(t.db, op.userId);
    const s = await call(opsStats, 'GET', '/api/v1/ops/stats', { cookie: opSid });
    expect(s.status).toBe(200);
    expect(s.json.orgs).toBe(2);
    const l = await call(opsOrgs, 'GET', '/api/v1/ops/orgs', { cookie: opSid, query: { limit: 1 } });
    expect(l.json.total).toBe(2);
    expect(l.json.nextCursor).toBeTruthy();
    expect((await call(opsOrgs, 'GET', '/api/v1/ops/orgs', { cookie: opSid, query: { filter: 'bogus' } })).status).toBe(
      400,
    );
    const preMfa = await createSession(t.db, op.userId, { mfaPassed: false });
    const pm = await call(opsStats, 'GET', '/api/v1/ops/stats', { cookie: preMfa });
    expect(pm.status).toBe(401);
    expect(pm.json.error.code).toBe('MFA_REQUIRED');
  });
});
