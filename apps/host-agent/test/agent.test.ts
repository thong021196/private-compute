import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  decodeHostMessage,
  encodeGatewayMessage,
  type GatewayMessage,
  type HostMessage,
  type WithoutVersion,
} from '@pc/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { HostAgent } from '../src/agent';
import { Backoff } from '../src/backoff';
import { agentWsUrl } from '../src/config';
import { MockDriver } from '../src/drivers/mock';
import { executeJob } from '../src/jobs';

/** Minimal gateway: checks the bearer token, records messages, lets the test push frames. */
class FakeGateway {
  server = http.createServer();
  wss = new WebSocketServer({ noServer: true });
  sockets: WebSocket[] = [];
  received: HostMessage[] = [];
  connections = 0;
  rejectNext = 0;
  autoWelcome = true;
  url = '';
  private waiters: { pred: (m: HostMessage) => boolean; resolve: (m: HostMessage) => void }[] = [];

  constructor(public token: string) {
    this.server.on('upgrade', (req, socket, head) => {
      if (req.url !== '/v1/agent' || req.headers.authorization !== `Bearer ${this.token}` || this.rejectNext > 0) {
        if (this.rejectNext > 0) this.rejectNext--;
        socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.connections++;
        this.sockets.push(ws);
        ws.on('message', (data) => {
          const d = decodeHostMessage(data as Buffer);
          if (!d.ok) {
            ws.close(4400);
            return;
          }
          this.received.push(d.msg);
          if (d.msg.type === 'hello' && this.autoWelcome) this.send(ws, { type: 'welcome', heartbeatSec: 1 });
          this.waiters = this.waiters.filter((w) => {
            if (w.pred(d.msg)) {
              w.resolve(d.msg);
              return false;
            }
            return true;
          });
        });
      });
    });
  }

  async start() {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  get last(): WebSocket {
    const ws = this.sockets.at(-1);
    if (!ws) throw new Error('no socket');
    return ws;
  }

  send(ws: WebSocket, msg: WithoutVersion<GatewayMessage>) {
    ws.send(encodeGatewayMessage(msg));
  }

  waitFor<T extends HostMessage>(pred: (m: HostMessage) => boolean, timeoutMs = 5000): Promise<T> {
    const found = this.received.find(pred);
    if (found) return Promise.resolve(found as T);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('timeout waiting for message')), timeoutMs);
      this.waiters.push({
        pred,
        resolve: (m) => {
          clearTimeout(t);
          resolve(m as T);
        },
      });
    });
  }

  async stop() {
    for (const ws of this.sockets) ws.terminate();
    this.wss.close();
    this.server.closeAllConnections();
    await new Promise<void>((r) => this.server.close(() => r()));
  }
}

let dir: string;
let gw: FakeGateway;
let agent: HostAgent | null = null;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pc-agent-'));
  gw = new FakeGateway('tok_secret');
  await gw.start();
});
afterEach(async () => {
  await agent?.stop();
  agent = null;
  await gw.stop();
  await fs.rm(dir, { recursive: true, force: true });
});

function makeAgent(over: Partial<ConstructorParameters<typeof HostAgent>[0]> = {}) {
  agent = new HostAgent({
    server: gw.url,
    hostId: 'hst_1',
    token: 'tok_secret',
    driver: new MockDriver({ dataDir: dir, stepMs: 2 }),
    backoff: { baseMs: 20, maxMs: 200 },
    statusFile: path.join(dir, 'status.json'),
    ...over,
  });
  return agent;
}

const once = (a: HostAgent, ev: string) => new Promise<void>((r) => a.once(ev, () => r()));

describe('Backoff', () => {
  it('grows exponentially with equal jitter, caps at max and resets', () => {
    const b = new Backoff({ baseMs: 1000, maxMs: 8000, random: () => 0 });
    expect([b.next(), b.next(), b.next(), b.next(), b.next()]).toEqual([500, 1000, 2000, 4000, 4000]);
    const hi = new Backoff({ baseMs: 1000, maxMs: 8000, random: () => 0.999999 });
    expect(hi.next()).toBe(1000);
    expect(hi.max()).toBe(8000);
    b.reset();
    expect(b.attempts).toBe(0);
    expect(b.next()).toBe(500);
  });
});

describe('agentWsUrl', () => {
  it('derives the WebSocket endpoint from the server URL', () => {
    expect(agentWsUrl('https://gw.example.com')).toBe('wss://gw.example.com/v1/agent');
    expect(agentWsUrl('http://localhost:4000/')).toBe('ws://localhost:4000/v1/agent');
    expect(agentWsUrl('https://example.com/pc/')).toBe('wss://example.com/pc/v1/agent');
  });
});

describe('HostAgent ⇄ gateway', () => {
  it('authenticates, says hello with capacity + inventory and heartbeats on the welcome interval', async () => {
    const a = makeAgent();
    a.start();
    const hello = await gw.waitFor((m) => m.type === 'hello');
    expect(hello).toMatchObject({
      v: 1,
      type: 'hello',
      hostId: 'hst_1',
      os: expect.stringMatching(/^Mock hypervisor/),
      capacity: { cpuCores: 32 },
      inventory: [],
    });
    await once(a, 'connected');
    expect(a.status.state).toBe('connected');
    const hb = await gw.waitFor((m) => m.type === 'heartbeat', 3000);
    expect(hb).toMatchObject({ type: 'heartbeat', diskUsedGb: expect.any(Number), cpuPct: expect.any(Number) });
    const status = JSON.parse(await fs.readFile(path.join(dir, 'status.json'), 'utf8'));
    expect(status).toMatchObject({ hostId: 'hst_1', heartbeatSec: 1 });
  });

  it('runs a create_vm job and reports every provisioning step then success', async () => {
    const a = makeAgent();
    a.start();
    await once(a, 'connected');
    gw.send(gw.last, {
      type: 'run_job',
      job: {
        id: 'job_1',
        type: 'create_vm',
        machineId: 'mch_1',
        payload: { name: 'Lan', os: 'Windows 11' },
      },
    });
    const done = await gw.waitFor((m) => m.type === 'job_update' && m.status !== 'running');
    expect(done).toMatchObject({
      jobId: 'job_1',
      status: 'succeeded',
      progress: 100,
      step: 'notify',
      result: { externalRef: expect.stringMatching(/^mock-/) },
    });
    const steps = gw.received.filter((m) => m.type === 'job_update').map((m) => (m as { step: string }).step);
    expect(steps).toEqual(['reserve_resources', 'create_disk', 'start_computer', 'create_user', 'notify']);
    // a re-dispatch of the same job repeats the outcome instead of creating a second VM
    const before = gw.received.length;
    gw.send(gw.last, { type: 'run_job', job: { id: 'job_1', type: 'create_vm', machineId: 'mch_1', payload: {} } });
    await gw.waitFor((m) => gw.received.indexOf(m) >= before && m.type === 'job_update');
    expect((await (a as unknown as { o: { driver: MockDriver } }).o.driver.inventory()).length).toBe(1);
  });

  it('sends its templates once per connection and again when they change', async () => {
    const driver = new MockDriver({ dataDir: dir, stepMs: 1 });
    let list = [{ ref: '9000', name: 'Office', os: 'Windows 11', apps: '' }];
    driver.templates = async () => list;
    const a = makeAgent({ driver, stateRefreshMs: 0 });
    a.start();
    await once(a, 'connected');
    const sent = () => gw.received.flatMap((m) => (m.type === 'heartbeat' && m.templates ? [m.templates] : []));
    for (let i = 0; i < 3; i++) await a.heartbeat();
    list = [];
    await a.heartbeat();
    driver.templates = async () => {
      throw new Error('the hypervisor is busy'); // not the same as having none
    };
    await a.heartbeat();
    await gw.waitFor((m) => m.type === 'heartbeat' && m.templates?.length === 0);
    expect(sent().map((t) => t.length)).toEqual([1, 0]);
  });

  it('reads CPU every beat but caches capacity + inventory between jobs', async () => {
    const driver = new MockDriver({ dataDir: dir, stepMs: 1 });
    const calls = { cpu: 0, cap: 0, inv: 0 };
    const wrap = <K extends 'cpuPct' | 'capacity' | 'inventory'>(k: K, counter: keyof typeof calls) => {
      const orig = driver[k].bind(driver) as () => Promise<unknown>;
      (driver as unknown as Record<string, unknown>)[k] = () => {
        calls[counter]++;
        return orig();
      };
    };
    wrap('cpuPct', 'cpu');
    wrap('capacity', 'cap');
    wrap('inventory', 'inv');
    const a = makeAgent({ driver, stateRefreshMs: 60_000 });
    a.start();
    await once(a, 'connected');
    const base = { ...calls };
    for (let i = 0; i < 3; i++) await a.heartbeat();
    expect(calls.cpu - base.cpu).toBe(3);
    expect(calls.cap - base.cap).toBeLessThanOrEqual(1);
    gw.send(gw.last, { type: 'run_job', job: { id: 'job_c', type: 'create_vm', machineId: 'mch_c', payload: {} } });
    await gw.waitFor((m) => m.type === 'job_update' && m.jobId === 'job_c' && m.status === 'succeeded');
    await new Promise((r) => setTimeout(r, 10));
    const before = calls.inv;
    await a.heartbeat();
    expect(calls.inv).toBe(before + 1); // refreshed after the job
    const hb = await gw.waitFor((m) => m.type === 'heartbeat' && (m.inventory?.length ?? 0) === 1);
    expect(hb).toMatchObject({ inventory: [{ status: 'running' }] });
  });

  it('a report read while a job was changing the server is not sent; the next one has the truth', async () => {
    const driver = new MockDriver({ dataDir: dir, stepMs: 1 });
    const a = makeAgent({ driver });
    a.start();
    await once(a, 'connected');
    const real = driver.inventory.bind(driver);
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    driver.inventory = async () => {
      driver.inventory = real;
      await gate; // a slow hypervisor: what it answers is already old
      return [{ externalRef: 'vm-old', status: 'stopped' }];
    };
    (a as unknown as { stateDirty: boolean }).stateDirty = true;
    const beat = a.heartbeat();
    gw.send(gw.last, { type: 'run_job', job: { id: 'job_e', type: 'create_vm', machineId: 'mch_e', payload: {} } });
    await gw.waitFor((m) => m.type === 'job_update' && m.jobId === 'job_e' && m.status === 'succeeded');
    await new Promise((r) => setTimeout(r, 10));
    release();
    await beat;
    const refs = () =>
      gw.received.flatMap((m) => (m.type === 'heartbeat' ? (m.inventory ?? []).map((v) => v.externalRef) : []));
    expect(refs()).not.toContain('vm-old');
    await a.heartbeat();
    await gw.waitFor((m) => m.type === 'heartbeat' && (m.inventory?.[0]?.status ?? '') === 'running');
    expect(refs()).not.toContain('vm-old');
  });

  it('re-sends progress of long jobs as a keepalive', async () => {
    const a = makeAgent({ driver: new MockDriver({ dataDir: dir, stepMs: 150 }), jobKeepaliveMs: 40 });
    a.start();
    await once(a, 'connected');
    gw.send(gw.last, {
      type: 'run_job',
      job: { id: 'job_k', type: 'backup', machineId: null, payload: { externalRef: 'mock-x' } },
    });
    await gw.waitFor((m) => m.type === 'job_update' && m.jobId === 'job_k' && m.status === 'failed', 3000);
    gw.send(gw.last, { type: 'run_job', job: { id: 'job_k2', type: 'create_vm', machineId: 'mch_k', payload: {} } });
    await gw.waitFor((m) => m.type === 'job_update' && m.jobId === 'job_k2' && m.status === 'succeeded', 5000);
    const steps = gw.received
      .filter((m) => m.type === 'job_update' && m.jobId === 'job_k2')
      .map((m) => (m as { step: string }).step);
    // the same running step was repeated by the keepalive while the step was in progress
    expect(steps.length).toBeGreaterThan(5);
    expect(steps.at(-1)).toBe('notify');
  });

  it('reports failures with the step that failed', async () => {
    const driver = new MockDriver({ dataDir: dir, stepMs: 1, failAtStep: 'create_disk' });
    const a = makeAgent({ driver });
    a.start();
    await once(a, 'connected');
    gw.send(gw.last, { type: 'run_job', job: { id: 'job_f', type: 'create_vm', machineId: null, payload: {} } });
    const fail = await gw.waitFor((m) => m.type === 'job_update' && m.status === 'failed');
    expect(fail).toMatchObject({ jobId: 'job_f', step: 'create_disk', error: 'simulated failure at create_disk' });
  });

  it('answers actions, validates arguments and reports driver errors', async () => {
    const a = makeAgent();
    a.start();
    await once(a, 'connected');
    gw.send(gw.last, {
      type: 'run_job',
      job: { id: 'job_2', type: 'create_vm', machineId: 'mch_2', payload: { os: 'Ubuntu' } },
    });
    const done = (await gw.waitFor((m) => m.type === 'job_update' && m.status === 'succeeded')) as unknown as {
      result: { externalRef: string };
    };
    const ref = done.result.externalRef;
    gw.send(gw.last, {
      type: 'action',
      reqId: 'r1',
      machineRef: ref,
      tool: 'write_file',
      args: { path: '/data/a.txt', content: 'hi' },
    });
    expect(await gw.waitFor((m) => m.type === 'action_result' && m.reqId === 'r1')).toMatchObject({
      ok: true,
      data: { bytes: 2 },
    });
    gw.send(gw.last, {
      type: 'action',
      reqId: 'r2',
      machineRef: ref,
      tool: 'read_file',
      args: { path: '/data/a.txt' },
    });
    expect(await gw.waitFor((m) => m.type === 'action_result' && m.reqId === 'r2')).toMatchObject({
      ok: true,
      data: { content: 'hi' },
    });
    gw.send(gw.last, { type: 'action', reqId: 'r3', machineRef: ref, tool: 'click', args: { x: -5, y: 1 } });
    expect(await gw.waitFor((m) => m.type === 'action_result' && m.reqId === 'r3')).toMatchObject({
      ok: false,
      error: 'invalid arguments',
    });
    gw.send(gw.last, { type: 'action', reqId: 'r4', machineRef: ref, tool: 'format_disk', args: {} });
    expect(await gw.waitFor((m) => m.type === 'action_result' && m.reqId === 'r4')).toMatchObject({
      ok: false,
      error: 'unknown tool format_disk',
    });
    gw.send(gw.last, { type: 'action', reqId: 'r5', machineRef: 'mock-nope', tool: 'screenshot', args: {} });
    expect(await gw.waitFor((m) => m.type === 'action_result' && m.reqId === 'r5')).toMatchObject({
      ok: false,
      error: expect.stringMatching(/not found/),
    });
  });

  it('reconnects with backoff after the gateway drops and flushes updates produced offline', async () => {
    const driver = new MockDriver({ dataDir: dir, stepMs: 40 });
    const a = makeAgent({ driver });
    a.start();
    await once(a, 'connected');
    gw.send(gw.last, { type: 'run_job', job: { id: 'job_3', type: 'create_vm', machineId: 'mch_3', payload: {} } });
    await gw.waitFor((m) => m.type === 'job_update' && m.jobId === 'job_3');
    gw.last.terminate(); // network blip while the job is running
    await once(a, 'connected');
    expect(gw.connections).toBe(2);
    const done = await gw.waitFor(
      (m) => m.type === 'job_update' && m.jobId === 'job_3' && m.status === 'succeeded',
      5000,
    );
    expect(done).toMatchObject({ step: 'notify' });
    expect(a.status.reconnects).toBeGreaterThanOrEqual(1);
  });

  it('keeps retrying when the token is rejected (HTTP 401) and recovers', async () => {
    gw.rejectNext = 2;
    const a = makeAgent({ backoff: { baseMs: 10, maxMs: 50 } });
    a.start();
    await once(a, 'connected');
    expect(a.status.reconnects).toBeGreaterThanOrEqual(2);
  });

  it('closes with 4400 on an invalid gateway frame, then reconnects', async () => {
    const a = makeAgent();
    a.start();
    await once(a, 'connected');
    const closed = new Promise<number>((r) => gw.last.once('close', (code) => r(code)));
    gw.last.send('{"v":1,"type":"self_destruct"}');
    expect(await closed).toBe(4400);
    await once(a, 'connected');
  });

  it('times out the handshake when no welcome arrives', async () => {
    gw.autoWelcome = false;
    const a = makeAgent({ handshakeTimeoutMs: 100 });
    a.start();
    await gw.waitFor((m) => m.type === 'hello');
    await new Promise((r) => setTimeout(r, 400));
    expect(gw.connections).toBeGreaterThanOrEqual(2);
  });

  it('shuts down gracefully: waits for running jobs and closes with 1001', async () => {
    const a = makeAgent({ driver: new MockDriver({ dataDir: dir, stepMs: 30 }) });
    a.start();
    await once(a, 'connected');
    gw.send(gw.last, { type: 'run_job', job: { id: 'job_4', type: 'create_vm', machineId: 'mch_4', payload: {} } });
    await gw.waitFor((m) => m.type === 'job_update' && m.jobId === 'job_4');
    const closed = new Promise<number>((r) => gw.last.once('close', (code) => r(code)));
    await a.stop();
    agent = null;
    expect(await closed).toBe(1001);
    expect(gw.received.some((m) => m.type === 'job_update' && m.jobId === 'job_4' && m.status === 'succeeded')).toBe(
      true,
    );
    expect(JSON.parse(await fs.readFile(path.join(dir, 'status.json'), 'utf8')).state).toBe('stopped');
  });
});

describe('restore over the wire (features, backup_list, error codes)', () => {
  it('announces its features in hello', async () => {
    const a = makeAgent();
    a.start();
    await once(a, 'connected');
    const hello = await gw.waitFor((m) => m.type === 'hello');
    expect(hello).toMatchObject({ features: ['restore', 'backup_browse', 'error_codes', 'desktop_relay'] });
  });

  it('answers the backup_list system tool, runs restore jobs and reports errorCode', async () => {
    const a = makeAgent();
    a.start();
    await once(a, 'connected');
    gw.send(gw.last, {
      type: 'run_job',
      job: { id: 'job_c', type: 'create_vm', machineId: 'mch_9', payload: { os: 'Ubuntu 24.04' } },
    });
    const done = (await gw.waitFor(
      (m) => m.type === 'job_update' && m.jobId === 'job_c' && m.status === 'succeeded',
    )) as unknown as {
      result: { externalRef: string };
    };
    const ref = done.result.externalRef;
    gw.send(gw.last, {
      type: 'action',
      reqId: 'w1',
      machineRef: ref,
      tool: 'write_file',
      args: { path: '/data/q4.txt', content: 'Q4' },
    });
    await gw.waitFor((m) => m.type === 'action_result' && m.reqId === 'w1');
    gw.send(gw.last, {
      type: 'run_job',
      job: { id: 'job_b', type: 'backup', machineId: 'mch_9', payload: { externalRef: ref } },
    });
    const b = (await gw.waitFor(
      (m) => m.type === 'job_update' && m.jobId === 'job_b' && m.status === 'succeeded',
    )) as unknown as {
      result: { location: string };
    };
    gw.send(gw.last, {
      type: 'action',
      reqId: 'l1',
      machineRef: ref,
      tool: 'backup_list',
      args: { location: b.result.location, path: '/data' },
    });
    expect(await gw.waitFor((m) => m.type === 'action_result' && m.reqId === 'l1')).toMatchObject({
      ok: true,
      data: { path: '/data', entries: [{ name: 'q4.txt', type: 'file', path: '/data/q4.txt' }] },
    });
    gw.send(gw.last, {
      type: 'action',
      reqId: 'l2',
      machineRef: ref,
      tool: 'backup_list',
      args: { location: 'local://mock-0-000000/x' },
    });
    expect(await gw.waitFor((m) => m.type === 'action_result' && m.reqId === 'l2')).toMatchObject({
      ok: false,
      errorCode: 'NOT_FOUND',
    });
    gw.send(gw.last, { type: 'action', reqId: 'l3', machineRef: ref, tool: 'backup_list', args: {} });
    expect(await gw.waitFor((m) => m.type === 'action_result' && m.reqId === 'l3')).toMatchObject({
      ok: false,
      errorCode: 'INVALID_REQUEST',
    });
    gw.send(gw.last, {
      type: 'run_job',
      job: {
        id: 'job_r',
        type: 'restore_file',
        machineId: 'mch_9',
        payload: {
          externalRef: ref,
          location: b.result.location,
          path: '/data/q4.txt',
          folderName: 'Restored 2026-12-19 08-00',
        },
      },
    });
    expect(
      await gw.waitFor((m) => m.type === 'job_update' && m.jobId === 'job_r' && m.status === 'succeeded'),
    ).toMatchObject({
      result: { restoredTo: '/data/Restored 2026-12-19 08-00/q4.txt', items: 1 },
    });
    gw.send(gw.last, {
      type: 'run_job',
      job: {
        id: 'job_x',
        type: 'restore_vm',
        machineId: 'mch_9',
        payload: { mode: 'in_place', location: 'local://mock-0-000000/x', sourceRef: ref },
      },
    });
    expect(
      await gw.waitFor((m) => m.type === 'job_update' && m.jobId === 'job_x' && m.status === 'failed'),
    ).toMatchObject({
      errorCode: 'NOT_FOUND',
    });
    gw.send(gw.last, { type: 'action', reqId: 'u1', machineRef: ref, tool: 'format_disk', args: {} });
    expect(await gw.waitFor((m) => m.type === 'action_result' && m.reqId === 'u1')).toMatchObject({
      ok: false,
      errorCode: 'UNSUPPORTED',
    });
  });
});

describe('executeJob', () => {
  it('runs power/resize/backup/delete jobs and fails invalid payloads', async () => {
    const d = new MockDriver({ dataDir: dir, stepMs: 1 });
    const { externalRef } = await d.createVm(
      {
        machineId: 'm',
        name: 'n',
        os: 'Ubuntu',
        vcpu: 2,
        ramMb: 4096,
        diskGb: 80,
        templateRef: null,
        account: null,
      },
      () => {},
    );
    const run = async (type: string, payload: Record<string, unknown>) => {
      const updates: { status: string; result?: unknown; error?: string }[] = [];
      await executeJob(d, { id: `job_${type}`, type: type as 'start', machineId: 'm', payload }, (u) =>
        updates.push(u),
      );
      return updates.at(-1);
    };
    expect(await run('stop', { externalRef })).toMatchObject({ status: 'succeeded', result: { status: 'stopped' } });
    expect(await run('start', { externalRef })).toMatchObject({ status: 'succeeded' });
    expect(await run('restart', { externalRef })).toMatchObject({ status: 'succeeded' });
    expect(await run('resize', { externalRef, vcpu: 4, ramMb: 8192, diskGb: 120 })).toMatchObject({
      status: 'succeeded',
      result: { vcpu: 4 },
    });
    expect(await run('backup', { externalRef })).toMatchObject({
      status: 'succeeded',
      result: { location: expect.stringMatching(/^local/) },
    });
    expect(await run('agent_action', { externalRef, tool: 'run_command', args: { command: 'echo x' } })).toMatchObject({
      status: 'succeeded',
      result: { data: { stdout: 'x\n' } },
    });
    expect(await run('restore', { externalRef })).toMatchObject({ status: 'failed' });
    expect(await run('start', {})).toMatchObject({ status: 'failed', error: 'invalid job payload' });
    expect(await run('delete', { externalRef })).toMatchObject({ status: 'succeeded' });
    expect(await run('start', { externalRef })).toMatchObject({
      status: 'failed',
      error: expect.stringMatching(/not found/),
    });
  });
});

// keep WebSocket import used for typing in older TS configs
void WebSocket;
