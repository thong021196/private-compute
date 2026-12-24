/**
 * Restore + error codes through the gateway, with the in-memory core (FakeCore) and a real host agent (mock driver):
 * capability-gated dispatch of restore jobs, errorCode passthrough, the internal backup-browse API (auth, tenancy,
 * offline/old agents, success) and the maintenance hooks (backup schedule, spend caps).
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { JOB_ERROR_CODES as CORE_CODES, internalKey, signInternalToken } from '@pc/core';
import type { HostAgent } from '@pc/host-agent';
import { encodeHostMessage, JOB_ERROR_CODES as PROTOCOL_CODES } from '@pc/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { Maintenance } from '../src/maintenance';
import { Metrics } from '../src/metrics';
import type { Gateway } from '../src/server';
import { FakeCore } from './fake-core';
import { startAgent, startGateway, tempDir, until, waitForEvent } from './helpers';

const KEY = Buffer.alloc(32, 7);
let core: FakeCore;
let gw: Gateway;
let url: string;
let dir: string;
const agents: HostAgent[] = [];

beforeEach(async () => {
  core = new FakeCore();
  dir = await tempDir('pc-gw-restore-');
  ({ gw, url } = await startGateway(core, { desktopTokenKey: KEY }));
});
afterEach(async () => {
  await Promise.all(agents.splice(0).map((a) => a.stop()));
  await gw?.close();
  await fs.rm(dir, { recursive: true, force: true });
});

async function connectedAgent(hostId: string, token: string) {
  core.addHost(token, hostId);
  const a = startAgent({ url, hostId, token, dataDir: path.join(dir, hostId), stepMs: 1 });
  agents.push(a);
  await waitForEvent(a, 'connected');
  await until(() => gw.hub.get(hostId)?.ready);
  return a;
}

async function runJob(
  hostId: string,
  type: string,
  payload: Record<string, unknown>,
  machineId: string | null = 'mch_1',
) {
  const job = core.addJob({ hostId, type, machineId, payload });
  await gw.dispatcher.dispatch(hostId);
  await until(() => job.status === 'succeeded' || job.status === 'failed', 8000);
  return job;
}

/** Creates a VM with a file and a backup of it on the mock host; returns refs. */
async function vmWithBackup(hostId: string) {
  const vm = await runJob(hostId, 'create_vm', { name: 'Máy của Lan', os: 'Windows 11 Pro' });
  const ref = String(vm.result?.externalRef);
  const conn = gw.hub.get(hostId);
  if (!conn) throw new Error('no conn');
  const w = await gw.hub.request(
    hostId,
    ref,
    'write_file',
    { path: 'C:\\Users\\agent\\Documents\\Q4.xlsx', content: 'q4' },
    3000,
  );
  expect(w.ok).toBe(true);
  const b = await runJob(hostId, 'backup', { externalRef: ref, offsite: true });
  return { ref, location: String(b.result?.location) };
}

const browse = (token: string | null) =>
  fetch(`${url}/v1/internal/backup-files`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: '{}',
  });

const tokenFor = (p: Record<string, unknown>) =>
  signInternalToken({ aud: 'backup_list', orgId: 'org_1', hostId: 'hst_a', ...p }, internalKey(KEY));

describe('error codes', () => {
  it('core and protocol declare the same stable codes', () => {
    expect([...CORE_CODES]).toEqual([...PROTOCOL_CODES]);
  });

  it('passes errorCode from the host agent to core and sets HOST_OFFLINE/UNSUPPORTED itself', async () => {
    await connectedAgent('hst_a', 'tok_a');
    const failed = await runJob('hst_a', 'start', { externalRef: 'mock-404' });
    expect(failed).toMatchObject({ status: 'failed', errorCode: 'NOT_FOUND' });
    // A job type this gateway cannot encode is failed with UNSUPPORTED instead of being sent.
    const weird = core.addJob({ hostId: 'hst_a', type: 'format_c', payload: {} });
    await gw.dispatcher.dispatch('hst_a');
    await until(() => weird.status === 'failed');
    expect(weird.errorCode).toBe('UNSUPPORTED');
  });
});

describe('restore jobs', () => {
  it('runs restore_file and restore_vm on an agent that announced the capability', async () => {
    await connectedAgent('hst_a', 'tok_a');
    expect([...(gw.hub.get('hst_a')?.features ?? [])]).toEqual([
      'restore',
      'backup_browse',
      'error_codes',
      'desktop_relay',
    ]);
    const { ref, location } = await vmWithBackup('hst_a');
    const rf = await runJob('hst_a', 'restore_file', {
      externalRef: ref,
      location,
      path: 'C:\\Users\\agent\\Documents\\Q4.xlsx',
      folderName: 'Đã khôi phục 18-12-2026 23-04',
    });
    expect(rf).toMatchObject({
      status: 'succeeded',
      result: { restoredTo: 'C:\\Users\\agent\\Documents\\Đã khôi phục 18-12-2026 23-04\\Q4.xlsx' },
    });
    expect(rf.updates.map((u) => u.step)).toEqual(expect.arrayContaining(['preparing', 'copying_files', 'done']));
    const rv = await runJob(
      'hst_a',
      'restore_vm',
      { mode: 'copy', location, sourceRef: ref, name: 'Copy' },
      'mch_copy',
    );
    expect(rv).toMatchObject({
      status: 'succeeded',
      result: { mode: 'copy', externalRef: expect.stringMatching(/^mock-/) },
    });
  });

  it('fails restore jobs for an older agent without the capability (UNSUPPORTED) instead of sending them', async () => {
    core.addHost('tok_old', 'hst_old');
    const ws = new WebSocket(`${url.replace('http', 'ws')}/v1/agent`, { headers: { authorization: 'Bearer tok_old' } });
    const frames: string[] = [];
    ws.on('message', (d) => frames.push(String(d)));
    await new Promise((r) => ws.once('open', r));
    ws.send(
      encodeHostMessage({
        type: 'hello',
        hostId: 'hst_old',
        agentVersion: '0.9.0',
        capacity: { cpuCores: 4, ramMb: 8192, diskGb: 100, diskUsedGb: 10 },
        inventory: [],
      }),
    );
    await until(() => gw.hub.get('hst_old')?.ready);
    const job = core.addJob({ hostId: 'hst_old', type: 'restore_file', payload: { externalRef: 'x' } });
    await gw.dispatcher.dispatch('hst_old');
    await until(() => job.status === 'failed');
    expect(job).toMatchObject({ errorCode: 'UNSUPPORTED', step: 'queued' });
    expect(frames.some((f) => f.includes('run_job'))).toBe(false);
    ws.close();
  });
});

describe('POST /v1/internal/backup-files', () => {
  it('rejects missing, forged, expired and wrong-audience tokens', async () => {
    expect((await browse(null)).status).toBe(401);
    expect((await browse('abc.def')).status).toBe(401);
    const other = signInternalToken(
      { aud: 'backup_list', orgId: 'org_1', hostId: 'hst_a' },
      internalKey(Buffer.alloc(32, 9)),
    );
    expect((await browse(other)).status).toBe(401);
    const aud = signInternalToken({ aud: 'desktop', orgId: 'org_1', hostId: 'hst_a' }, internalKey(KEY));
    expect((await browse(aud)).status).toBe(401);
    const old = signInternalToken(
      { aud: 'backup_list', orgId: 'org_1', hostId: 'hst_a', exp: Date.now() - 1 },
      internalKey(KEY),
    );
    expect((await browse(old)).status).toBe(401);
  });

  it('lists a backup folder through the host agent', async () => {
    await connectedAgent('hst_a', 'tok_a');
    const { ref, location } = await vmWithBackup('hst_a');
    const res = await browse(tokenFor({ externalRef: ref, location, path: 'C:\\Users\\agent\\Documents' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      path: 'C:\\Users\\agent\\Documents',
      entries: [
        {
          name: 'Q4.xlsx',
          type: 'file',
          size: 2,
          modifiedAt: expect.any(String),
          path: 'C:\\Users\\agent\\Documents\\Q4.xlsx',
        },
      ],
    });
    const top = (await (await browse(tokenFor({ externalRef: ref, location, path: '/' }))).json()) as {
      entries: { name: string }[];
    };
    expect(top.entries.map((e) => e.name)).toEqual(['C:', 'D:']);
    const missing = await browse(tokenFor({ externalRef: ref, location: 'local://mock-1-aaaaaa/none', path: '/' }));
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as { error: { code: string } }).error.code).toBe('NOT_FOUND');
  });

  it('never reaches a host of another org, an offline host or an agent too old to browse', async () => {
    await connectedAgent('hst_a', 'tok_a');
    const wrongOrg = signInternalToken(
      { aud: 'backup_list', orgId: 'org_2', hostId: 'hst_a', externalRef: 'x', location: 'local://x/y' },
      internalKey(KEY),
    );
    const r1 = await browse(wrongOrg);
    expect(r1.status).toBe(409);
    expect(((await r1.json()) as { error: { code: string } }).error.code).toBe('HOST_OFFLINE');
    const r2 = await browse(tokenFor({ hostId: 'hst_gone', externalRef: 'x', location: 'local://x/y' }));
    expect(((await r2.json()) as { error: { code: string } }).error.code).toBe('HOST_OFFLINE');
    const conn = gw.hub.get('hst_a');
    conn?.features.delete('backup_browse');
    const r3 = await browse(tokenFor({ externalRef: 'x', location: 'local://x/y' }));
    expect(((await r3.json()) as { error: { code: string } }).error.code).toBe('UNSUPPORTED');
  });

  it('is disabled without a desktop token key', async () => {
    await gw.close();
    ({ gw, url } = await startGateway(core, { desktopTokenKey: null }));
    expect((await browse(tokenFor({}))).status).toBe(503);
  });
});

describe('maintenance hooks', () => {
  it('runs the backup schedule and the spend-cap check when core provides them', async () => {
    const calls: string[] = [];
    const c = Object.assign(new FakeCore(), {
      runBackupSchedule: async () => {
        calls.push('schedule');
        return { started: 1, jobs: 3, skippedForCap: 2 };
      },
      checkSpendCaps: async () => {
        calls.push('caps');
        return { orgs: 2, alerts: 1 };
      },
    });
    const log = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never;
    const m = new Maintenance(c, { intervalMs: 60_000, log, metrics: new Metrics() });
    const r = await m.run();
    expect(r).toMatchObject({ ran: true, errors: 0, scheduledBackups: 3 });
    expect(calls).toEqual(['schedule', 'caps']);
    // Older cores without the hooks keep working.
    const r2 = await new Maintenance(new FakeCore(), { intervalMs: 60_000, log, metrics: new Metrics() }).run();
    expect(r2).toMatchObject({ ran: true, errors: 0 });
    expect(r2.scheduledBackups).toBeUndefined();
  });
});
