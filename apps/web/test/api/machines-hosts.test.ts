import { type DesktopTokenPayload, decryptDesktopToken, hosts as hostsSvc, machines as machinesSvc } from '@pc/core';
import { createSession, type SeededOrg, seedOrg, type TestDb } from '@pc/core/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as backupsOffsite from '@/app/api/v1/backups/offsite/route';
import * as backupsRun from '@/app/api/v1/backups/run/route';
import * as backupsStatus from '@/app/api/v1/backups/status/route';
import * as host from '@/app/api/v1/hosts/[id]/route';
import * as regCodes from '@/app/api/v1/hosts/registration-codes/route';
import * as hostsRoute from '@/app/api/v1/hosts/route';
import * as jobs from '@/app/api/v1/jobs/route';
import * as access from '@/app/api/v1/machines/[id]/access/route';
import * as mBackups from '@/app/api/v1/machines/[id]/backups/route';
import * as desktop from '@/app/api/v1/machines/[id]/desktop/route';
import * as resize from '@/app/api/v1/machines/[id]/resize/route';
import * as machine from '@/app/api/v1/machines/[id]/route';
import * as viewReqs from '@/app/api/v1/machines/[id]/view-requests/route';
import * as pcCode from '@/app/api/v1/machines/physical/codes/[id]/route';
import * as pcCodes from '@/app/api/v1/machines/physical/codes/route';
import * as power from '@/app/api/v1/machines/power/route';
import * as provision from '@/app/api/v1/machines/provision/route';
import * as machinesRoute from '@/app/api/v1/machines/route';
import * as templates from '@/app/api/v1/templates/route';
import * as vrDecide from '@/app/api/v1/view-requests/[id]/decide/route';
import * as vrEnd from '@/app/api/v1/view-requests/[id]/end/route';
import * as vrGet from '@/app/api/v1/view-requests/[id]/route';
import * as vrPending from '@/app/api/v1/view-requests/pending/route';
import { call, useTestDb } from './helpers';

let t: TestDb;
let o: SeededOrg;
let other: SeededOrg;
const sid: Record<string, string> = {};
beforeAll(async () => {
  t = await useTestDb();
  o = await seedOrg(t.db, { machines: true, agents: true });
  other = await seedOrg(t.db, { machines: true });
  for (const k of ['owner', 'admin', 'support', 'member', 'member2'] as const)
    sid[k] = await createSession(t.db, o[k].userId, { orgId: o.orgId });
});
afterAll(async () => {
  await t?.drop();
});

describe('/hosts', () => {
  it('registration code (201), list, get, patch, delete with conflict', async () => {
    const c = await call(regCodes, 'POST', '/api/v1/hosts/registration-codes', { cookie: sid.admin });
    expect(c.status).toBe(201);
    expect(c.json.code).toMatch(/^PCR-/);
    expect((await call(regCodes, 'POST', '/api/v1/hosts/registration-codes', { cookie: sid.support })).status).toBe(
      403,
    );
    const reg = await hostsSvc.registerHost(t.db, {
      code: c.json.code,
      name: 'Máy chủ mới',
      platform: 'mock',
      os: 'Mock',
      cpuCores: 8,
      ramMb: 32768,
      diskGb: 1000,
      agentVersion: '2.4.1',
    });
    const l = await call(hostsRoute, 'GET', '/api/v1/hosts', { cookie: sid.support, query: { limit: 100 } });
    expect(l.json.total).toBe(2);
    const g = await call(host, 'GET', '/x', { cookie: sid.admin, params: { id: reg.hostId } });
    expect(g.json).toMatchObject({ name: 'Máy chủ mới', status: 'registering' });
    expect(
      (await call(host, 'GET', '/x', { cookie: sid.admin, params: { id: other.hostIds[0] as string } })).status,
    ).toBe(404);
    const p = await call(host, 'PATCH', '/x', {
      cookie: sid.admin,
      params: { id: reg.hostId },
      body: { location: 'Tầng 2' },
    });
    expect(p.json.location).toBe('Tầng 2');
    const busy = await call(host, 'DELETE', '/x', { cookie: sid.admin, params: { id: o.hostIds[0] as string } });
    expect(busy.status).toBe(409);
    expect(busy.json.error.details).toMatchObject({ reason: 'host_has_machines', machineCount: 4 });
    expect((await call(host, 'DELETE', '/x', { cookie: sid.admin, params: { id: reg.hostId } })).status).toBe(200);
  });
});

describe('/machines', () => {
  it('lists with filters and counts; members see their own', async () => {
    const all = await call(machinesRoute, 'GET', '/api/v1/machines', {
      cookie: sid.admin,
      query: { kind: 'employee' },
    });
    expect(all.status).toBe(200);
    expect(all.json.total).toBe(2);
    expect(all.json.counts.all).toBe(4);
    const s = await call(machinesRoute, 'GET', '/api/v1/machines', { cookie: sid.admin, query: { q: 'may cua lan' } });
    expect(s.json.items.map((m: { name: string }) => m.name)).toEqual(['Máy của Lan']);
    const mine = await call(machinesRoute, 'GET', '/api/v1/machines', { cookie: sid.owner, query: { mine: 'true' } });
    expect(mine.json.items.map((m: { name: string }) => m.name)).toEqual(['Máy của Minh']);
    const mem = await call(machinesRoute, 'GET', '/api/v1/machines', { cookie: sid.member2 });
    expect(mem.json.items.map((m: { name: string }) => m.name)).toEqual(['Máy quầy bán hàng']);
    expect(
      (await call(machinesRoute, 'GET', '/api/v1/machines', { cookie: sid.admin, query: { kind: 'vm' } })).status,
    ).toBe(400);
    expect(
      (await call(machinesRoute, 'GET', '/api/v1/machines', { cookie: sid.admin, query: { cursor: 'zzz' } })).status,
    ).toBe(400);
  });

  it('provision (201) with capacity errors as 409 CAPACITY + details', async () => {
    const r = await call(provision, 'POST', '/api/v1/machines/provision', {
      cookie: sid.admin,
      body: {
        target: { type: 'user', userId: o.member2.userId },
        templateId: o.templateIds[0],
        size: 'medium',
        hostId: o.hostIds[0],
      },
    });
    expect(r.status).toBe(201);
    expect(r.json.machineIds).toHaveLength(1);
    const j = await call(jobs, 'GET', '/api/v1/jobs', { cookie: sid.admin, query: { batchId: r.json.batchId } });
    expect(j.json.items[0]).toMatchObject({ type: 'create_vm', status: 'queued' });
    const cap = await call(provision, 'POST', '/api/v1/machines/provision', {
      cookie: sid.admin,
      body: {
        target: { type: 'shared', name: 'Big', userIds: [] },
        templateId: o.templateIds[0],
        size: 'large',
        hostId: o.hostIds[0],
      },
    });
    // 64 GB host: 4×4 + 8 = 24 GB used → large (16 GB) still fits; force a failure with many provisions.
    expect([201, 409]).toContain(cap.status);
    await t.db.$client.query('update hosts set ram_mb = 1024 where id = $1', [o.hostIds[0]]);
    const full = await call(provision, 'POST', '/api/v1/machines/provision', {
      cookie: sid.admin,
      body: {
        target: { type: 'user', userId: o.member.userId },
        templateId: o.templateIds[0],
        size: 'small',
        hostId: o.hostIds[0],
      },
    });
    expect(full.status).toBe(409);
    expect(full.json.error.code).toBe('CAPACITY');
    expect(full.json.error.details).toHaveProperty('freeRamMb');
    expect(full.json.error.details).toHaveProperty('freeDiskGb');
    await t.db.$client.query('update hosts set ram_mb = 65536 where id = $1', [o.hostIds[0]]);
    const forbidden = await call(provision, 'POST', '/api/v1/machines/provision', {
      cookie: sid.member,
      body: {
        target: { type: 'user', userId: o.member.userId },
        templateId: o.templateIds[0],
        size: 'small',
        hostId: o.hostIds[0],
      },
    });
    expect(forbidden.status).toBe(403);
    const invalid = await call(provision, 'POST', '/api/v1/machines/provision', {
      cookie: sid.admin,
      body: { target: { type: 'robot' } },
    });
    expect(invalid.status).toBe(400);
  });

  it('power, rename, resize, access, delete', async () => {
    const pw = await call(power, 'POST', '/api/v1/machines/power', {
      cookie: sid.member,
      body: { machineIds: [o.machineIds.member], action: 'restart' },
    });
    expect(pw.status).toBe(200);
    expect(pw.json.jobIds).toHaveLength(1);
    expect(
      (
        await call(power, 'POST', '/api/v1/machines/power', {
          cookie: sid.member,
          body: { machineIds: [o.machineIds.owner], action: 'stop' },
        })
      ).status,
    ).toBe(404);
    const rn = await call(machine, 'PATCH', '/x', {
      cookie: sid.admin,
      params: { id: o.machineIds.member as string },
      body: { name: 'Máy kế toán Lan' },
    });
    expect(rn.json.name).toBe('Máy kế toán Lan');
    const rs = await call(resize, 'POST', '/x', {
      cookie: sid.admin,
      params: { id: o.machineIds.member as string },
      body: { size: 'medium_plus' },
    });
    expect(rs.status).toBe(200);
    expect(rs.json.jobId).toBeTruthy();
    const acc = await call(access, 'PUT', '/x', {
      cookie: sid.admin,
      params: { id: o.machineIds.shared as string },
      body: { userIds: [o.member.userId, o.member2.userId] },
    });
    expect(acc.status).toBe(200);
    expect(
      (await call(access, 'GET', '/x', { cookie: sid.admin, params: { id: o.machineIds.shared as string } })).json
        .items,
    ).toHaveLength(2);
    expect(
      (
        await call(access, 'PUT', '/x', {
          cookie: sid.admin,
          params: { id: o.machineIds.member as string },
          body: { userIds: [] },
        })
      ).status,
    ).toBe(400);
    const g = await call(machine, 'GET', '/x', { cookie: sid.member2, params: { id: o.machineIds.member as string } });
    expect(g.status).toBe(404);
    const delWrong = await call(machine, 'DELETE', '/x', {
      cookie: sid.admin,
      params: { id: o.machineIds.agent as string },
      body: { confirmName: 'nope' },
    });
    expect(delWrong.status).toBe(400);
    const del = await call(machine, 'DELETE', '/x', {
      cookie: sid.admin,
      params: { id: o.machineIds.agent as string },
      body: { confirmName: 'AI-KeToan-01' },
    });
    expect(del.status).toBe(200);
    expect(del.json.jobId).toBeTruthy();
  });

  it('physical PCs (201), templates ({ items }, 201)', async () => {
    const p = await call(pcCodes, 'POST', '/api/v1/machines/physical/codes', { cookie: sid.member, body: {} });
    expect(p.status).toBe(201);
    expect(p.json.code).toMatch(/^PCR-/);
    const st = await call(pcCode, 'GET', '/x', { cookie: sid.member, params: { id: p.json.id } });
    expect(st.json).toEqual({ machine: null, expired: false });
    const l = await call(templates, 'GET', '/api/v1/templates', { cookie: sid.member });
    expect(l.json.items.length).toBeGreaterThanOrEqual(5);
    const c = await call(templates, 'POST', '/api/v1/templates', {
      cookie: sid.admin,
      body: { name: 'Thiết kế', os: 'Windows 11 Pro', apps: 'Figma' },
    });
    expect(c.status).toBe(201);
    expect(
      (await call(templates, 'POST', '/api/v1/templates', { cookie: sid.member, body: { name: 'x', os: 'y' } })).status,
    ).toBe(403);
  });
});

describe('consent: view requests and desktop grants', () => {
  it('requires consent (403 CONSENT_REQUIRED) until the owner accepts', async () => {
    const mid = o.machineIds.member as string;
    const denied = await call(desktop, 'POST', '/x', { cookie: sid.support, params: { id: mid }, body: {} });
    expect(denied.status).toBe(403);
    expect(denied.json.error.code).toBe('CONSENT_REQUIRED');
    const vr = await call(viewReqs, 'POST', '/x', {
      cookie: sid.support,
      params: { id: mid },
      body: { mode: 'view', reason: 'Hỗ trợ' },
    });
    expect(vr.status).toBe(201);
    const pend = await call(vrPending, 'GET', '/api/v1/view-requests/pending', { cookie: sid.member });
    expect(pend.json.items.map((r: { id: string }) => r.id)).toContain(vr.json.id);
    expect((await call(vrGet, 'GET', '/x', { cookie: sid.support, params: { id: vr.json.id } })).json.status).toBe(
      'pending',
    );
    expect((await call(vrGet, 'GET', '/x', { cookie: sid.member2, params: { id: vr.json.id } })).status).toBe(404);
    expect(
      (
        await call(vrDecide, 'POST', '/x', {
          cookie: sid.support,
          params: { id: vr.json.id },
          body: { decision: 'accept' },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call(vrDecide, 'POST', '/x', {
          cookie: sid.member,
          params: { id: vr.json.id },
          body: { decision: 'maybe' },
        })
      ).status,
    ).toBe(400);
    const acc = await call(vrDecide, 'POST', '/x', {
      cookie: sid.member,
      params: { id: vr.json.id },
      body: { decision: 'accept' },
    });
    expect(acc.json.status).toBe('accepted');
    const g = await call(desktop, 'POST', '/x', {
      cookie: sid.support,
      params: { id: mid },
      body: { viewRequestId: vr.json.id },
    });
    expect(g.status).toBe(200);
    expect(g.json.mode).toBe('view');
    expect(decryptDesktopToken<DesktopTokenPayload>(g.json.token).connection.settings['read-only']).toBe(true);
    expect((await call(vrEnd, 'POST', '/x', { cookie: sid.member, params: { id: vr.json.id } })).status).toBe(200);
    expect(
      (
        await call(desktop, 'POST', '/x', {
          cookie: sid.support,
          params: { id: mid },
          body: { viewRequestId: vr.json.id },
        })
      ).status,
    ).toBe(403);
    const own = await call(desktop, 'POST', '/x', { cookie: sid.member, params: { id: mid }, body: {} });
    expect(own.json.mode).toBe('use');
  });
});

describe('/backups', () => {
  it('status (staff), run and offsite (admins), machine backups list', async () => {
    const st = await call(backupsStatus, 'GET', '/api/v1/backups/status', { cookie: sid.support });
    expect(st.status).toBe(200);
    expect(st.json).toHaveProperty('rule32110');
    expect((await call(backupsStatus, 'GET', '/api/v1/backups/status', { cookie: sid.member })).status).toBe(403);
    const run = await call(backupsRun, 'POST', '/api/v1/backups/run', {
      cookie: sid.admin,
      body: { machineIds: [o.machineIds.owner] },
    });
    expect(run.json.jobIds).toHaveLength(1);
    expect(
      (
        await call(backupsOffsite, 'POST', '/api/v1/backups/offsite', {
          cookie: sid.admin,
          body: { machineIds: [o.machineIds.shared] },
        })
      ).status,
    ).toBe(200);
    expect(
      (await call(backupsOffsite, 'POST', '/api/v1/backups/offsite', { cookie: sid.admin, body: { machineIds: [] } }))
        .status,
    ).toBe(400);
    const list = await call(mBackups, 'GET', '/x', { cookie: sid.owner, params: { id: o.machineIds.owner as string } });
    expect(list.json.items[0]).toMatchObject({ status: 'running' });
    expect(typeof machinesSvc.listBackups).toBe('function');
  });
});
