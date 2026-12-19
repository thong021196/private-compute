import { readFileSync } from 'node:fs';
import { JOB_ERROR_CODES as CORE_CODES, machines as machinesSvc, setBackupBrowser, setCloudPrices } from '@pc/core';
import { createSession, type SeededOrg, seedOrg, type TestDb } from '@pc/core/testing';
import { getMessages } from '@pc/i18n';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as manifest from '@/app/[locale]/manifest.webmanifest/route';
import * as jobs from '@/app/api/v1/jobs/route';
import * as files from '@/app/api/v1/machines/[id]/backups/[backupId]/files/route';
import * as desktop from '@/app/api/v1/machines/[id]/desktop/route';
import * as restore from '@/app/api/v1/machines/[id]/restore/route';
import * as restoreFile from '@/app/api/v1/machines/[id]/restore-file/route';
import * as targets from '@/app/api/v1/machines/[id]/restore-targets/route';
import * as cap from '@/app/api/v1/org/billing/cap/route';
import * as policies from '@/app/api/v1/org/policies/route';
import { jobErrorMessage, JOB_ERROR_CODES as WEB_CODES } from '@/lib/job-errors';
import { call, useTestDb } from './helpers';

let t: TestDb;
let o: SeededOrg;
let other: SeededOrg;
let backupId: string;
const sid: Record<string, string> = {};

beforeAll(async () => {
  t = await useTestDb();
  o = await seedOrg(t.db, { machines: true, agents: true });
  other = await seedOrg(t.db, { machines: true });
  for (const k of ['owner', 'admin', 'support', 'member', 'member2'] as const)
    sid[k] = await createSession(t.db, o[k].userId, { orgId: o.orgId });
  sid.other = await createSession(t.db, other.admin.userId, { orgId: other.orgId });
  backupId = `bak_${Math.random().toString(36).slice(2, 10)}`;
  await t.db.execute(
    sql`insert into backups (id, org_id, machine_id, started_at, finished_at, size_bytes, offsite, status, location)
        values (${backupId}, ${o.orgId}, ${o.machineIds.member as string}, now(), now(), 4096, true, 'ok', 'local://vm-1/2026')`,
  );
  setBackupBrowser(async (req) => ({
    path: req.path,
    entries:
      req.path === '/'
        ? [{ name: 'C:', type: 'dir', size: 0, modifiedAt: null, path: 'C:\\' }]
        : [{ name: 'Báo cáo.xlsx', type: 'file', size: 10, modifiedAt: null }],
  }));
});
afterAll(async () => {
  setBackupBrowser(null);
  setCloudPrices(undefined);
  await t?.drop();
});

const mid = () => o.machineIds.member as string;

describe('GET /machines/:id/backups/:backupId/files', () => {
  it('admins and the machine user browse; other members 404, support 403, other orgs 404, anonymous 401', async () => {
    const top = await call(files, 'GET', 'x', { cookie: sid.member, params: { id: mid(), backupId } });
    expect(top.status).toBe(200);
    expect(top.json).toMatchObject({ path: '/', parent: null, entries: [{ name: 'C:', path: 'C:\\' }] });
    const docs = await call(files, 'GET', 'x', {
      cookie: sid.admin,
      params: { id: mid(), backupId },
      query: { path: 'C:\\Users\\lan' },
    });
    expect(docs.json.entries[0]).toMatchObject({ name: 'Báo cáo.xlsx', path: 'C:\\Users\\lan\\Báo cáo.xlsx' });
    expect((await call(files, 'GET', 'x', { cookie: sid.member2, params: { id: mid(), backupId } })).status).toBe(404);
    const sup = await call(files, 'GET', 'x', { cookie: sid.support, params: { id: mid(), backupId } });
    expect(sup.status).toBe(403);
    expect(sup.json.error.details.reason).toBe('restore_owner_or_admin');
    expect((await call(files, 'GET', 'x', { cookie: sid.other, params: { id: mid(), backupId } })).status).toBe(404);
    expect((await call(files, 'GET', 'x', { params: { id: mid(), backupId } })).status).toBe(401);
  });
});

describe('POST /machines/:id/restore-file', () => {
  it('queues a restore job (201) visible in /jobs with errorCode; CSRF and validation enforced', async () => {
    const r = await call(restoreFile, 'POST', 'x', {
      cookie: sid.member,
      params: { id: mid() },
      body: { backupId, path: 'C:\\Users\\lan\\Báo cáo.xlsx' },
    });
    expect(r.status).toBe(201);
    expect(r.json.folderName).toMatch(/^Đã khôi phục /);
    const j = await call(jobs, 'GET', 'x', { cookie: sid.member, query: { batchId: r.json.batchId } });
    expect(j.json.items[0]).toMatchObject({ type: 'restore_file', status: 'queued', errorCode: null });
    const csrf = await call(restoreFile, 'POST', 'x', {
      cookie: sid.member,
      params: { id: mid() },
      origin: 'https://evil.example',
      body: { backupId, path: 'C:\\a' },
    });
    expect(csrf.status).toBe(403);
    const bad = await call(restoreFile, 'POST', 'x', { cookie: sid.admin, params: { id: mid() }, body: { backupId } });
    expect(bad.status).toBe(400);
    const root = await call(restoreFile, 'POST', 'x', {
      cookie: sid.admin,
      params: { id: mid() },
      body: { backupId, path: 'C:\\' },
    });
    expect(root.json.error.details.reason).toBe('backup_path_invalid');
  });
});

describe('POST /machines/:id/restore + GET /restore-targets', () => {
  it('owners/admins only; targets show capacity; copy creates a new machine; in place needs the typed name', async () => {
    const tg = await call(targets, 'GET', 'x', { cookie: sid.admin, params: { id: mid() }, query: { backupId } });
    expect(tg.status).toBe(200);
    expect(tg.json.items[0]).toMatchObject({ hostId: o.hostIds[0], fits: true, holdsBackup: true });
    const member = await call(restore, 'POST', 'x', {
      cookie: sid.member,
      params: { id: mid() },
      body: { mode: 'in_place', backupId, confirmName: 'Máy của Lan' },
    });
    expect(member.status).toBe(403);
    expect(member.json.error.details.reason).toBe('restore_machine_admin_only');
    expect((await call(targets, 'GET', 'x', { cookie: sid.member, params: { id: mid() } })).status).toBe(403);
    const wrong = await call(restore, 'POST', 'x', {
      cookie: sid.admin,
      params: { id: mid() },
      body: { mode: 'in_place', backupId, confirmName: 'nope' },
    });
    expect(wrong.status).toBe(400);
    expect(wrong.json.error.details.reason).toBe('confirm_name');
    const copy = await call(restore, 'POST', 'x', {
      cookie: sid.owner,
      params: { id: mid() },
      body: { mode: 'copy', backupId, hostId: o.hostIds[0] },
    });
    expect(copy.status).toBe(201);
    expect(copy.json.machineId).toMatch(/^mch_/);
    expect(copy.json.name).toBe('Máy của Lan (khôi phục)');
    // A queued file restore blocks replacing the disk until it ends.
    const blocked = await call(restore, 'POST', 'x', {
      cookie: sid.admin,
      params: { id: mid() },
      body: { mode: 'in_place', backupId, confirmName: 'Máy của Lan' },
    });
    expect(blocked.json.error.details.reason).toBe('restore_in_progress');
    await t.db.execute(sql`update jobs set status = 'succeeded' where machine_id = ${mid()} and type = 'restore_file'`);
    const inPlace = await call(restore, 'POST', 'x', {
      cookie: sid.admin,
      params: { id: mid() },
      body: { mode: 'in_place', backupId, confirmName: 'Máy của Lan' },
    });
    expect(inPlace.status).toBe(201);
    const again = await call(restore, 'POST', 'x', {
      cookie: sid.admin,
      params: { id: mid() },
      body: { mode: 'in_place', backupId, confirmName: 'Máy của Lan' },
    });
    expect(again.status).toBe(409);
    expect(again.json.error.details.reason).toBe('restore_in_progress');
    const otherOrg = await call(restore, 'POST', 'x', {
      cookie: sid.other,
      params: { id: mid() },
      body: { mode: 'copy', backupId, hostId: other.hostIds[0] },
    });
    expect(otherOrg.status).toBe(404);
  });
});

describe('/org/billing/cap', () => {
  it('owner reads and saves the cap; admins are refused; PATCH /org/policies cannot change billing', async () => {
    setCloudPrices({ backupGb: 1000, failoverHour: 0 });
    const get = await call(cap, 'GET', 'x', { cookie: sid.owner });
    expect(get.status).toBe(200);
    expect(get.json).toMatchObject({ cloudCapVnd: null, onCap: 'notify', spend: { priced: true } });
    expect((await call(cap, 'GET', 'x', { cookie: sid.admin })).status).toBe(403);
    const put = await call(cap, 'PUT', 'x', {
      cookie: sid.owner,
      body: { cloudCapVnd: 5_000_000, onCap: 'stop_new_backups' },
    });
    expect(put.status).toBe(200);
    expect(put.json).toMatchObject({ cloudCapVnd: 5_000_000, onCap: 'stop_new_backups', blocking: false });
    expect(typeof put.json.usedPct).toBe('number');
    expect((await call(cap, 'PUT', 'x', { cookie: sid.admin, body: { cloudCapVnd: 1, onCap: 'notify' } })).status).toBe(
      403,
    );
    expect(
      (await call(cap, 'PUT', 'x', { cookie: sid.owner, body: { cloudCapVnd: -1, onCap: 'notify' } })).status,
    ).toBe(400);
    const csrf = await call(cap, 'PUT', 'x', {
      cookie: sid.owner,
      origin: 'https://evil.example',
      body: { cloudCapVnd: 1, onCap: 'notify' },
    });
    expect(csrf.status).toBe(403);
    const sneaky = await call(policies, 'PATCH', 'x', { cookie: sid.owner, body: { billing: { cloudCapVnd: 1 } } });
    expect(sneaky.status).toBe(403);
    expect(sneaky.json.error.details.reason).toBe('billing_owner_only');
    // Reaching the cap with stop_new_backups refuses new cloud backups with a stable reason.
    await call(cap, 'PUT', 'x', { cookie: sid.owner, body: { cloudCapVnd: 0, onCap: 'stop_new_backups' } });
    await expect(machinesSvc.backupNow(o.ctx.admin, [mid()])).rejects.toMatchObject({
      code: 'POLICY',
      details: { reason: 'spend_cap_reached' },
    });
    await call(cap, 'PUT', 'x', { cookie: sid.owner, body: { cloudCapVnd: null, onCap: 'notify' } });
  });
});

describe('POST /machines/:id/desktop with mode (live view)', () => {
  it('view grant for staff on an agent machine, control refused; the agent owner may take control', async () => {
    const agentMid = o.machineIds.agent as string;
    const v = await call(desktop, 'POST', 'x', { cookie: sid.admin, params: { id: agentMid }, body: { mode: 'view' } });
    expect(v.status).toBe(200);
    expect(v.json.mode).toBe('view');
    const c = await call(desktop, 'POST', 'x', {
      cookie: sid.admin,
      params: { id: agentMid },
      body: { mode: 'control' },
    });
    expect(c.status).toBe(403);
    expect(c.json.error.details.reason).toBe('control_not_allowed');
    const own = await call(desktop, 'POST', 'x', {
      cookie: sid.member,
      params: { id: agentMid },
      body: { mode: 'control' },
    });
    expect(own.json.mode).toBe('control');
    const ownView = await call(desktop, 'POST', 'x', {
      cookie: sid.member,
      params: { id: agentMid },
      body: { mode: 'view' },
    });
    expect(ownView.json.mode).toBe('view');
    expect(
      (await call(desktop, 'POST', 'x', { cookie: sid.member, params: { id: agentMid }, body: { mode: 'admin' } }))
        .status,
    ).toBe(400);
  });
});

describe('job error codes in the UI', () => {
  it('web, core and protocol share the code list; every code has EN + VI copy', () => {
    expect([...WEB_CODES]).toEqual([...CORE_CODES]);
    for (const locale of ['en', 'vi'] as const) {
      const m = getMessages(locale) as unknown as { errors: { job: Record<string, string> } };
      for (const code of WEB_CODES) expect(m.errors.job[code], `${locale} ${code}`).toBeTruthy();
      expect(m.errors.job.unknown).toBeTruthy();
    }
    const td = (k: string) => k;
    expect(jobErrorMessage(td, { errorCode: 'DISK_FULL' })).toBe('errors.job.DISK_FULL');
    expect(jobErrorMessage(td, { errorCode: null })).toBe('errors.job.unknown');
    expect(jobErrorMessage(td, { errorCode: 'SOMETHING' })).toBe('errors.job.unknown');
  });
});

describe('PWA', () => {
  it('serves a localized web app manifest (standalone, icons, start on My computers)', async () => {
    for (const locale of ['vi', 'en']) {
      const res = await manifest.GET(new Request(`http://localhost:3000/${locale}/manifest.webmanifest`), {
        params: Promise.resolve({ locale }),
      });
      expect(res.headers.get('content-type')).toContain('application/manifest+json');
      const m = await res.json();
      expect(m).toMatchObject({
        display: 'standalone',
        start_url: `/${locale}/me?source=pwa`,
        scope: '/',
        lang: locale,
      });
      expect(m.icons.map((i: { sizes: string }) => i.sizes)).toEqual(expect.arrayContaining(['192x192', '512x512']));
      expect(m.icons.some((i: { purpose: string }) => i.purpose === 'maskable')).toBe(true);
    }
    const sw = readFileSync(new URL('../../public/sw.js', import.meta.url), 'utf8');
    expect(sw).toContain("url.pathname.startsWith('/api/')"); // never caches API responses
    expect(sw).toContain('/vi/offline');
  });
});
