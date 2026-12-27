/**
 * Gateway ⇄ host agent over real WebSockets, with an in-memory core (FakeCore).
 */

import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import type { HostAgent } from '@pc/host-agent';
import { AGENT_VERSION, encodeHostMessage } from '@pc/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { encryptDesktopToken } from '../src/desktop';
import type { Gateway } from '../src/server';
import { defaultScopes, FakeCore } from './fake-core';
import { mcpClient, startAgent, startGateway, tempDir, textOf, until, waitForEvent } from './helpers';

let core: FakeCore;
let gw: Gateway;
let url: string;
let dir: string;
const agents: HostAgent[] = [];

beforeEach(async () => {
  core = new FakeCore();
  dir = await tempDir();
});
afterEach(async () => {
  await Promise.all(agents.splice(0).map((a) => a.stop()));
  await gw?.close();
  await fs.rm(dir, { recursive: true, force: true });
});

async function boot(overrides = {}) {
  ({ gw, url } = await startGateway(core, overrides));
}

function agentFor(hostId: string, token: string, stepMs = 2) {
  const a = startAgent({ url, hostId, token, dataDir: path.join(dir, hostId), stepMs });
  agents.push(a);
  return a;
}

function rawSocket(token?: string): Promise<{ ws: WebSocket; status?: number }> {
  return new Promise((resolve) => {
    const ws = new WebSocket(
      `${url.replace('http', 'ws')}/v1/agent`,
      token ? { headers: { authorization: `Bearer ${token}` } } : {},
    );
    ws.once('open', () => resolve({ ws }));
    ws.once('unexpected-response', (_req, res) => resolve({ ws, status: res.statusCode }));
    ws.once('error', () => undefined);
  });
}

const closeCode = (ws: WebSocket) => new Promise<number>((r) => ws.once('close', (c) => r(c)));

describe('host registration (POST /v1/hosts/register)', () => {
  it('exchanges a registration code for a host token', async () => {
    await boot();
    core.codes.set('PCR-7F3K-92QD-LM8X', 'org_1');
    const body = {
      code: 'pcr-7f3k-92qd-lm8x',
      name: 'HN-01',
      platform: 'mock',
      os: 'Mock',
      cpuCores: 16,
      ramMb: 65536,
      diskGb: 2000,
      agentVersion: AGENT_VERSION,
    };
    const res = await fetch(`${url}/v1/hosts/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { hostId: string; token: string };
    expect(json.hostId).toMatch(/^hst_/);
    expect(await core.authenticateHost(json.token)).toMatchObject({ hostId: json.hostId, orgId: 'org_1' });
    // single use
    const again = await fetch(`${url}/v1/hosts/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(again.status).toBe(404);
    expect(((await again.json()) as { error: { code: string } }).error.code).toBe('NOT_FOUND');
  });

  it('validates the body and rate-limits per IP', async () => {
    await boot({ registerRateLimitPerMin: 3 });
    const post = (b: unknown) =>
      fetch(`${url}/v1/hosts/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(b),
      });
    const bad = await post({ code: 'x', platform: 'vmware' });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: { code: string } }).error.code).toBe('VALIDATION');
    await post({});
    await post({});
    expect((await post({})).status).toBe(429);
  });
});

describe('host agent WebSocket (/v1/agent)', () => {
  it('rejects missing and invalid tokens with 401', async () => {
    await boot();
    expect((await rawSocket()).status).toBe(401);
    expect((await rawSocket('nope')).status).toBe(401);
  });

  it('refuses further token attempts from an IP after repeated failures (429, no DB lookups)', async () => {
    await boot({ authFailuresPerMin: 3 });
    core.addHost('t1', 'hst_1');
    let lookups = 0;
    const orig = core.authenticateHost.bind(core);
    core.authenticateHost = async (t) => {
      lookups++;
      return orig(t);
    };
    for (let i = 0; i < 3; i++) expect((await rawSocket(`bad${i}`)).status).toBe(401);
    expect((await rawSocket('bad4')).status).toBe(429);
    expect((await rawSocket('t1')).status).toBe(429); // even a valid token waits for the window
    expect(lookups).toBe(3);
    const mcp = await fetch(`${url}/v1/mcp/agt_1`, {
      method: 'POST',
      headers: { authorization: 'Bearer x', 'content-type': 'application/json' },
      body: '{}',
    });
    expect(mcp.status).toBe(429);
  });

  it('closes with 4400 on invalid frames and 4403 on a foreign host id', async () => {
    await boot();
    core.addHost('t1', 'hst_1');
    const a = await rawSocket('t1');
    const c1 = closeCode(a.ws);
    a.ws.send('{"v":1,"type":"heartbeat","cpuPct":"lots"}');
    expect(await c1).toBe(4400);
    const b = await rawSocket('t1');
    const c2 = closeCode(b.ws);
    b.ws.send(
      encodeHostMessage({
        type: 'hello',
        hostId: 'hst_other',
        agentVersion: '1',
        capacity: { cpuCores: 1, ramMb: 1024, diskGb: 10, diskUsedGb: 1 },
        inventory: [],
      }),
    );
    expect(await c2).toBe(4403);
    const c = await rawSocket('t1');
    const c3 = closeCode(c.ws);
    c.ws.send(encodeHostMessage({ type: 'heartbeat', cpuPct: 1, diskUsedGb: 1 })); // before hello
    expect(await c3).toBe(4400);
    const d = await rawSocket('t1');
    const c4 = closeCode(d.ws);
    d.ws.send(Buffer.from([1, 2, 3]), { binary: true });
    expect(await c4).toBe(4400);
    expect(gw.metrics.value('pc_gateway_invalid_messages_total')).toBe(4);
  });

  it('closes with 4408 when no hello arrives', async () => {
    await boot({ handshakeTimeoutMs: 150 });
    core.addHost('t1', 'hst_1');
    const a = await rawSocket('t1');
    expect(await closeCode(a.ws)).toBe(4408);
  });

  it('stores the host hardware on every hello (updateCapacity)', async () => {
    await boot();
    core.addHost('t1', 'hst_1');
    const a = agentFor('hst_1', 't1');
    await waitForEvent(a, 'connected');
    await until(() => core.capacityCalls.length === 1);
    expect(core.capacityCalls[0]).toEqual({
      hostId: 'hst_1',
      input: {
        cpuCores: 32,
        ramMb: 131072,
        diskGb: 4000,
        diskUsedGb: 40,
        agentVersion: AGENT_VERSION,
        os: expect.stringMatching(/^Mock hypervisor/),
      },
    });
    gw.hub.get('hst_1')?.ws.terminate(); // reconnect → second hello → second call
    await until(() => core.capacityCalls.length === 2, 5000);
  });

  it('replaces an older connection of the same host (4409)', async () => {
    await boot();
    core.addHost('t1', 'hst_1');
    const first = await rawSocket('t1');
    const closed = closeCode(first.ws);
    await rawSocket('t1');
    expect(await closed).toBe(4409);
    expect(gw.hub.size).toBe(1);
  });

  it('coalesces heartbeats of many hosts into one batched write per flush', async () => {
    await boot({ flushIntervalMs: 300 });
    for (let i = 1; i <= 5; i++) core.addHost(`t${i}`, `hst_${i}`);
    const as = [1, 2, 3, 4, 5].map((i) => agentFor(`hst_${i}`, `t${i}`));
    await Promise.all(as.map((a) => waitForEvent(a, 'connected')));
    await until(() => core.beatCalls.some((call) => call.length === 5), 4000);
    // every write is a single call carrying at most one beat per host
    for (const call of core.beatCalls) expect(new Set(call.map((b) => b.hostId)).size).toBe(call.length);
    expect([...core.hosts.values()].every((h) => h.status === 'online')).toBe(true);
    await until(() => [...core.hosts.values()].every((h) => h.cpuPct > 0 || h.lastSeen), 3000);
    expect(gw.coalescer.stats.flushes).toBe(core.beatCalls.length);
    expect(gw.coalescer.stats.maxLagMs).toBeLessThan(2000);
  });

  it('dispatches queued jobs on hello, on NOTIFY and by fallback poll; job_update reaches core', async () => {
    await boot({ pollIntervalMs: 150 });
    core.addHost('t1', 'hst_1');
    core.machines.set('mch_1', { orgId: 'org_1', hostId: 'hst_1', externalRef: null, status: 'creating' });
    const j1 = core.addJob({
      hostId: 'hst_1',
      type: 'create_vm',
      machineId: 'mch_1',
      payload: { name: 'Máy của Lan', os: 'Windows 11', userEmail: 'lan@minhan.vn' },
    });
    const a = agentFor('hst_1', 't1');
    await waitForEvent(a, 'connected');
    await until(() => j1.status === 'succeeded');
    expect(j1.updates.map((u) => u.step)).toEqual([
      'reserve_resources',
      'create_disk',
      'start_computer',
      'create_user',
      'notify',
    ]);
    expect(j1.updates.map((u) => u.progress)).toEqual([10, 35, 65, 85, 100]);
    expect(core.machines.get('mch_1')).toMatchObject({
      status: 'running',
      externalRef: expect.stringMatching(/^mock-/),
    });

    // NOTIFY path (poll disabled in effect by making it slow is not needed: notify triggers immediately)
    const j2 = core.addJob({ hostId: 'hst_1', type: 'restart', machineId: 'mch_1' });
    core.notify?.('hst_1');
    await until(() => j2.status === 'succeeded');
    // externalRef was filled in by the gateway from the machine row
    expect(j2.updates.at(-1)).toMatchObject({ status: 'succeeded', result: { status: 'running' } });

    // fallback poll path (no notification)
    const j3 = core.addJob({ hostId: 'hst_1', type: 'stop', machineId: 'mch_1' });
    await until(() => j3.status === 'succeeded', 3000);
    expect(gw.metrics.value('pc_gateway_jobs_dispatched_total', { type: 'create_vm' })).toBe(1);
  });

  it('keeps working when LISTEN is unavailable (poll only)', async () => {
    core.listenFails = true;
    await boot({ pollIntervalMs: 100 });
    expect(gw.dispatcher.listening).toBe(false);
    core.addHost('t1', 'hst_1');
    const a = agentFor('hst_1', 't1');
    await waitForEvent(a, 'connected');
    core.machines.set('m', { orgId: 'org_1', hostId: 'hst_1', externalRef: null, status: 'creating' });
    const j = core.addJob({ hostId: 'hst_1', type: 'create_vm', machineId: 'm' });
    await until(() => j.status === 'succeeded', 3000);
  });

  it('fails jobs it cannot deliver instead of leaving them running', async () => {
    await boot();
    core.addHost('t1', 'hst_1');
    const a = agentFor('hst_1', 't1');
    await waitForEvent(a, 'connected');
    const j = core.addJob({ hostId: 'hst_1', type: 'start', machineId: null, payload: { externalRef: 'x' } });
    const conn = gw.hub.get('hst_1');
    if (!conn) throw new Error('no conn');
    const orig = conn.send.bind(conn);
    conn.send = (m, metrics) => (m.type === 'run_job' ? false : orig(m, metrics));
    await gw.dispatcher.dispatch('hst_1');
    expect(j).toMatchObject({ status: 'failed', error: expect.stringMatching(/disconnected/) });
  });

  it('serves /health and /metrics', async () => {
    await boot();
    core.addHost('t1', 'hst_1');
    const a = agentFor('hst_1', 't1');
    await waitForEvent(a, 'connected');
    const h = await fetch(`${url}/health`);
    expect(h.status).toBe(200);
    expect(await h.json()).toMatchObject({ status: 'ok', hosts: 1, jobListener: true });
    const m = await (await fetch(`${url}/metrics`)).text();
    expect(m).toContain('pc_gateway_connected_hosts 1');
    expect(m).toMatch(/process_resident_memory_bytes \d+/);
    expect(m).toContain('pc_gateway_messages_received_total{type="hello"} 1');
    expect(m).toContain('pc_gateway_messages_per_second');
  });

  it('shuts down gracefully: hosts get 1001 and reconnect to a new gateway', async () => {
    await boot();
    core.addHost('t1', 'hst_1');
    const a = agentFor('hst_1', 't1');
    await waitForEvent(a, 'connected');
    const port = Number(new URL(url).port);
    const disconnected = new Promise<number>((r) => a.once('disconnected', (code: number) => r(code)));
    await gw.close();
    expect(await disconnected).toBe(1001);
    ({ gw, url } = await startGateway(core, { port }));
    await waitForEvent(a, 'connected');
    expect(gw.hub.size).toBe(1);
  });
});

describe('MCP endpoint (/v1/mcp/:agentId) with a real host agent', () => {
  async function setup(status = 'active', scopes = defaultScopes()) {
    await boot();
    core.addHost('t1', 'hst_1');
    core.machines.set('mch_ai', { orgId: 'org_1', hostId: 'hst_1', externalRef: null, status: 'creating' });
    const a = agentFor('hst_1', 't1');
    await waitForEvent(a, 'connected');
    const job = core.addJob({
      hostId: 'hst_1',
      type: 'create_vm',
      machineId: 'mch_ai',
      payload: { os: 'Ubuntu 24.04' },
    });
    core.notify?.('hst_1');
    await until(() => job.status === 'succeeded');
    core.agentTokens.set('agt_tok', {
      agentId: 'agt_1',
      orgId: 'org_1',
      status,
      scopes,
      machineId: 'mch_ai',
      label: 'Bot báo cáo',
    });
    return a;
  }

  it('lists the ten tools and runs allowed file actions inside scope', async () => {
    await setup();
    const client = await mcpClient(url, 'agt_1', 'agt_tok');
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name).sort()).toEqual([
      'click',
      'list_files',
      'move_to_trash',
      'open_url',
      'press_keys',
      'read_file',
      'run_command',
      'screenshot',
      'type_text',
      'write_file',
    ]);
    const w = await client.callTool({
      name: 'write_file',
      arguments: { path: '/data/reports/q4.txt', content: 'Doanh thu Q4: 1,2 tỷ' },
    });
    expect(w.isError).toBeFalsy();
    const r = await client.callTool({ name: 'read_file', arguments: { path: '/data/reports/./q4.txt' } });
    expect(textOf(r)).toBe('Doanh thu Q4: 1,2 tỷ');
    const l = await client.callTool({ name: 'list_files', arguments: { path: '/data/reports' } });
    expect(textOf(l)).toContain('q4.txt');
    const shot = await client.callTool({ name: 'screenshot', arguments: {} });
    expect((shot.content as { type: string; mimeType: string }[])[0]).toMatchObject({
      type: 'image',
      mimeType: 'image/png',
    });
    const url1 = await client.callTool({ name: 'open_url', arguments: { url: 'https://crm.minhan.vn/deals' } });
    expect(url1.isError).toBeFalsy();
    await client.close();
    expect(core.audits.filter((a) => a.action === 'agent.action' && a.result === 'ok').length).toBe(5);
  });

  it('blocks traversal, out-of-scope paths, sites and shell — with audit and without reaching the host', async () => {
    await setup();
    const client = await mcpClient(url, 'agt_1', 'agt_tok');
    const sent = () => gw.metrics.value('pc_gateway_messages_sent_total', { type: 'action' });
    const before = sent();
    const t = await client.callTool({ name: 'read_file', arguments: { path: '/data/reports/../../etc/passwd' } });
    expect(t.isError).toBe(true);
    expect(textOf(t)).toMatch(/Blocked: \/etc\/passwd is outside the allowed folders/);
    expect(core.audits.at(-1)).toMatchObject({ result: 'blocked', path: '/etc/passwd' });
    const rel = await client.callTool({ name: 'read_file', arguments: { path: 'reports/x' } });
    expect(textOf(rel)).toMatch(/Blocked/);
    const web = await client.callTool({ name: 'open_url', arguments: { url: 'https://evil.example.com' } });
    expect(textOf(web)).toMatch(/not on the allowlist/);
    const sh = await client.callTool({ name: 'run_command', arguments: { command: 'cat /etc/shadow' } });
    expect(textOf(sh)).toMatch(/shell is not allowed/);
    expect(sent()).toBe(before);
    expect(core.audits.filter((a) => a.result === 'blocked').length).toBe(4);
    await client.close();
  });

  it('refuses paused and stopped agents (tool error, audited)', async () => {
    await setup('paused');
    const client = await mcpClient(url, 'agt_1', 'agt_tok');
    const r = await client.callTool({ name: 'list_files', arguments: { path: '/data/reports' } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/paused/);
    expect(core.audits.at(-1)).toMatchObject({ action: 'agent.action', result: 'blocked' });
    await client.close();
  });

  it('defends in depth when core allows a stopped agent', async () => {
    await setup('stopped');
    core.authorizeAction = async () => ({ allowed: true });
    const client = await mcpClient(url, 'agt_1', 'agt_tok');
    const r = await client.callTool({ name: 'screenshot', arguments: {} });
    expect(textOf(r)).toMatch(/Blocked: this agent is stopped/);
    await client.close();
  });

  it('reports a stopped machine, a missing machine and an offline host as tool errors', async () => {
    const a = await setup();
    const client = await mcpClient(url, 'agt_1', 'agt_tok');
    const m = core.machines.get('mch_ai');
    if (!m) throw new Error('machine');
    m.status = 'stopped';
    expect(textOf(await client.callTool({ name: 'screenshot', arguments: {} }))).toMatch(/machine is stopped/);
    m.status = 'running';
    const agent = core.agentTokens.get('agt_tok');
    if (!agent) throw new Error('agent');
    agent.machineId = null;
    expect(textOf(await client.callTool({ name: 'screenshot', arguments: {} }))).toMatch(/no machine yet/);
    agent.machineId = 'mch_ai';
    await a.stop();
    agents.splice(agents.indexOf(a), 1);
    await until(() => gw.hub.size === 0);
    expect(textOf(await client.callTool({ name: 'screenshot', arguments: {} }))).toMatch(/offline/);
    await client.close();
  });

  it('times out actions the host never answers', async () => {
    await boot({ actionTimeoutMs: 200 });
    core.addHost('t1', 'hst_1');
    const raw = await rawSocket('t1');
    raw.ws.send(
      encodeHostMessage({
        type: 'hello',
        hostId: 'hst_1',
        agentVersion: '1',
        capacity: { cpuCores: 1, ramMb: 1024, diskGb: 10, diskUsedGb: 1 },
        inventory: [],
      }),
    );
    await until(() => gw.hub.get('hst_1')?.ready);
    core.machines.set('m1', { orgId: 'org_1', hostId: 'hst_1', externalRef: 'vm-1', status: 'running' });
    core.agentTokens.set('tok', {
      agentId: 'agt_9',
      orgId: 'org_1',
      status: 'active',
      scopes: defaultScopes(),
      machineId: 'm1',
      label: 'x',
    });
    const client = await mcpClient(url, 'agt_9', 'tok');
    const r = await client.callTool({ name: 'screenshot', arguments: {} });
    expect(textOf(r)).toMatch(/did not answer/);
    expect(gw.hub.pendingCount).toBe(0);
    await client.close();
    raw.ws.close();
  });

  it('authenticates every request: 401 for bad or foreign tokens, 405 for GET, 429 over the rate limit', async () => {
    await boot({ mcpRateLimitPerMin: 2 });
    core.agentTokens.set('tok', {
      agentId: 'agt_1',
      orgId: 'org_1',
      status: 'active',
      scopes: defaultScopes(),
      machineId: null,
      label: 'x',
    });
    const init = {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } },
    };
    const post = (agentId: string, token?: string) =>
      fetch(`${url}/v1/mcp/${agentId}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(init),
      });
    const none = await post('agt_1');
    expect(none.status).toBe(401);
    expect(none.headers.get('www-authenticate')).toMatch(/Bearer/);
    expect((await post('agt_1', 'wrong')).status).toBe(401);
    expect((await post('agt_other', 'tok')).status).toBe(401); // token of another agent
    const ok = await post('agt_1', 'tok');
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { result: { serverInfo: { name: string } } }).result.serverInfo.name).toBe(
      'private-compute',
    );
    const get = await fetch(`${url}/v1/mcp/agt_1`, { headers: { authorization: 'Bearer tok' } });
    expect(get.status).toBe(405);
    expect((await post('agt_1', 'tok')).status).toBe(429);
  });
});

describe('desktop tunnel (/v1/desktop)', () => {
  it('refuses invalid, expired and replayed tokens before reaching guacd, and proxies valid ones', async () => {
    const key = randomBytes(32);
    // Fake guacd: records the handshake it receives.
    const received: string[] = [];
    const guacd = net.createServer((s) => {
      s.on('data', (d) => {
        received.push(d.toString());
        if (d.toString().includes('6.select')) s.write('4.args,13.VERSION_1_5_0,8.hostname,4.port;');
      });
      s.on('error', () => undefined);
    });
    await new Promise<void>((r) => guacd.listen(0, '127.0.0.1', r));
    const guacdPort = (guacd.address() as net.AddressInfo).port;
    await boot({ desktopTokenKey: key, guacd: [{ host: '127.0.0.1', port: guacdPort }] });
    const wsUrl = `${url.replace('http', 'ws')}/v1/desktop`;
    const tryOpen = (token: string) =>
      new Promise<number | 'open'>((resolve) => {
        const ws = new WebSocket(`${wsUrl}?token=${encodeURIComponent(token)}`);
        ws.once('open', () => {
          resolve('open');
          setTimeout(() => ws.close(), 100);
        });
        ws.once('unexpected-response', (_q, res) => resolve(res.statusCode ?? 0));
        ws.once('error', () => undefined);
      });
    const payload = (exp: number) => ({
      connection: { type: 'rdp', settings: { hostname: '10.0.0.5', port: '3389' } },
      machineId: 'mch_1',
      machineRef: 'vm-1',
      hostId: 'hst_1',
      orgId: 'org_1',
      userId: 'usr_1',
      mode: 'use',
      expiresAt: exp,
    });
    expect(await tryOpen('garbage')).toBe(401);
    expect(await tryOpen(encryptDesktopToken(payload(Date.now() - 1), key))).toBe(401);
    expect(received).toEqual([]); // nothing reached guacd
    const good = encryptDesktopToken(payload(Date.now() + 60_000), key);
    expect(await tryOpen(good)).toBe('open');
    expect(await tryOpen(good)).toBe(401); // single use
    expect(gw.metrics.value('pc_gateway_desktop_rejected_total', { reason: 'replayed' })).toBe(1);
    guacd.close();
  });

  it('answers 503 when no desktop key is configured and 404 for unknown upgrade paths', async () => {
    await boot({ desktopTokenKey: null });
    const status = (p: string) =>
      new Promise<number>((resolve) => {
        const ws = new WebSocket(`${url.replace('http', 'ws')}${p}`);
        ws.once('unexpected-response', (_q, res) => resolve(res.statusCode ?? 0));
        ws.once('error', () => undefined);
      });
    expect(await status('/v1/desktop?token=x')).toBe(503);
    expect(await status('/v1/nope')).toBe(404);
  });
});
