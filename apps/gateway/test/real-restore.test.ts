/**
 * Restore end to end with the real core + PostgreSQL + gateway + host agent (mock driver):
 * backup → browse the backup through core's signed internal request → restore one file into a "Restored …" folder
 * → restore the whole machine in place and as a copy → job error codes reach the jobs table.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  agents,
  audit,
  auth,
  deliverOutbox,
  desktopTokenKey,
  hosts,
  machines,
  restores,
  runScheduledBackups,
  setBackupBrowser,
} from '@pc/core';
import { createHost, createTestDb, type SeededOrg, seedOrg, type TestDb } from '@pc/core/testing';
import { type HostAgent, Sandbox } from '@pc/host-agent';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCoreAdapter } from '../src/core-adapter';
import type { Gateway } from '../src/server';
import { startAgent, startGateway, tempDir, until } from './helpers';

let t: TestDb;
let org: SeededOrg;
let gw: Gateway;
let url: string;
let dir: string;
let agent: HostAgent;
let hostId: string;
let prevGateway: string | undefined;

const q = async <T>(text: string, params: unknown[] = []) => (await t.db.$client.query(text, params)).rows as T[];
/** A template the mock server reported after it connected. */
const templateOn = async (host: string, os: string) =>
  (
    await until(async () => {
      const r = await q<{ id: string }>(
        `select t.id from templates t join host_templates ht on ht.template_id = t.id
         where ht.host_id = $1 and ht.source_ref like 'mock-%' and t.os like $2 limit 1`,
        [host, `${os}%`],
      );
      return r[0];
    })
  ).id;
const jobDone = (jobId: string) =>
  until(async () => {
    const [j] = await q<{
      status: string;
      error: string | null;
      error_code: string | null;
      result: Record<string, unknown> | null;
    }>('select status, error, error_code, result from jobs where id = $1', [jobId]);
    return j && (j.status === 'succeeded' || j.status === 'failed') ? j : null;
  }, 15_000);

beforeAll(async () => {
  t = await createTestDb();
  org = await seedOrg(t.db, { hosts: [] });
  dir = await tempDir('pc-real-restore-');
  const core = createCoreAdapter(t.db, {
    auth,
    hosts,
    machines,
    agents,
    audit,
    deliverOutbox,
    runScheduledBackups,
  });
  ({ gw, url } = await startGateway(core, { desktopTokenKey: desktopTokenKey(), pollIntervalMs: 300 }));
  prevGateway = process.env.GATEWAY_URL;
  process.env.GATEWAY_URL = url; // core's default transport for backup browsing
  setBackupBrowser(null);
  const h = await createHost(t.db, org.orgId, { name: 'Máy chủ HN', status: 'online' });
  hostId = h.hostId;
  agent = startAgent({ url, hostId, token: h.token, dataDir: path.join(dir, 'mock'), stepMs: 2 });
  await until(() => gw.hub.get(hostId)?.ready, 10_000);
}, 60_000);

afterAll(async () => {
  if (prevGateway === undefined) delete process.env.GATEWAY_URL;
  else process.env.GATEWAY_URL = prevGateway;
  await agent?.stop();
  await gw?.close();
  await t?.drop();
  if (dir) await fs.rm(dir, { recursive: true, force: true });
});

describe('restore through the real stack', () => {
  let machineId: string;
  let ref: string;
  let backupId: string;
  const sandbox = () => new Sandbox(path.join(dir, 'mock', 'vms', ref));

  it('backs up a machine and keeps the archive location', async () => {
    const p = await machines.provision(org.ctx.admin, {
      target: { type: 'user', userId: org.member.userId },
      templateId: await templateOn(hostId, 'Windows'),
      size: 'small',
      hostId,
    });
    machineId = p.machineIds[0] as string;
    expect((await jobDone(p.jobIds[0] as string)).status).toBe('succeeded');
    ref = (await q<{ external_ref: string }>('select external_ref from machines where id = $1', [machineId]))[0]
      ?.external_ref as string;
    await sandbox().write('C:\\Users\\agent\\Documents\\Báo cáo Q4.xlsx', 'số liệu gốc');
    const b = await machines.backupNow(org.ctx.admin, [machineId]);
    expect((await jobDone(b.jobIds[0] as string)).status).toBe('succeeded');
    const list = await machines.listBackups(org.ctx.admin, machineId);
    expect(list[0]).toMatchObject({ status: 'ok', restorable: true });
    backupId = list[0]?.id as string;
  });

  it('browses the backup (core → signed internal request → gateway → host agent)', async () => {
    const top = await restores.browseBackup(org.ctx.member, machineId, backupId);
    expect(top.entries.map((e) => e.path)).toEqual(['C:\\', 'D:\\']);
    const docs = await restores.browseBackup(org.ctx.member, machineId, backupId, 'C:\\Users\\agent\\Documents');
    expect(docs.parent).toBe('C:\\Users\\agent');
    expect(docs.entries.map((e) => e.name)).toEqual(['Báo cáo Q4.xlsx']);
  });

  it('restores one file into a dated folder next to it, never overwriting the current file', async () => {
    await sandbox().write('C:\\Users\\agent\\Documents\\Báo cáo Q4.xlsx', 'bị ghi đè nhầm');
    const r = await restores.restoreFile(org.ctx.member, machineId, {
      backupId,
      path: 'C:\\Users\\agent\\Documents\\Báo cáo Q4.xlsx',
    });
    const j = await jobDone(r.jobId);
    expect(j).toMatchObject({ status: 'succeeded', error_code: null });
    const restoredTo = String(j.result?.restoredTo);
    expect(restoredTo).toBe(`C:\\Users\\agent\\Documents\\${r.folderName}\\Báo cáo Q4.xlsx`);
    expect((await sandbox().read(restoredTo)).content).toBe('số liệu gốc');
    expect((await sandbox().read('C:\\Users\\agent\\Documents\\Báo cáo Q4.xlsx')).content).toBe('bị ghi đè nhầm');
  });

  it('restores the whole machine in place (admin, typed name) and the machine runs again', async () => {
    await sandbox().write('C:\\Users\\agent\\Desktop\\DECRYPT-ME.txt', 'pay');
    const name = (await machines.getMachine(org.ctx.admin, machineId)).name;
    const r = await restores.restoreMachine(org.ctx.admin, machineId, {
      backupId,
      mode: 'in_place',
      confirmName: name,
    });
    expect((await jobDone(r.jobId)).status).toBe('succeeded');
    expect((await machines.getMachine(org.ctx.admin, machineId)).status).toBe('running');
    await expect(sandbox().read('C:\\Users\\agent\\Desktop\\DECRYPT-ME.txt')).rejects.toBeTruthy();
    expect((await sandbox().read('C:\\Users\\agent\\Documents\\Báo cáo Q4.xlsx')).content).toBe('số liệu gốc');
  });

  it('restores as a new copy on a server with room; the copy becomes a running machine', async () => {
    const targets = await restores.restoreTargets(org.ctx.admin, machineId, backupId);
    expect(targets[0]).toMatchObject({ hostId, fits: true, holdsBackup: true });
    const r = await restores.restoreMachine(org.ctx.admin, machineId, { backupId, mode: 'copy', hostId });
    expect((await machines.getMachine(org.ctx.admin, r.machineId)).status).toBe('creating');
    expect((await jobDone(r.jobId)).status).toBe('succeeded');
    const copy = await machines.getMachine(org.ctx.admin, r.machineId);
    expect(copy.status).toBe('running');
    const [row] = await q<{ external_ref: string }>('select external_ref from machines where id = $1', [r.machineId]);
    expect(row?.external_ref).toMatch(/^mock-/);
    expect(row?.external_ref).not.toBe(ref);
  });

  it('stores the host error code of a failed job (restore from a backup that is gone)', async () => {
    await q("update backups set location = 'local://mock-0-000000/gone' where id = $1", [backupId]);
    const r = await restores.restoreFile(org.ctx.admin, machineId, { backupId, path: 'C:\\Users\\agent\\x.txt' });
    const j = await jobDone(r.jobId);
    expect(j).toMatchObject({ status: 'failed', error_code: 'NOT_FOUND' });
    const page = await machines.listJobs(org.ctx.admin, { batchId: r.batchId });
    expect(page.items[0]?.errorCode).toBe('NOT_FOUND');
    await expect(restores.browseBackup(org.ctx.admin, machineId, backupId)).rejects.toMatchObject({
      code: 'NOT_FOUND',
      details: { reason: 'backup_missing' },
    });
  });
});
