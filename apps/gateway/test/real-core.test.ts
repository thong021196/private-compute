/**
 * Full integration: real @pc/core services + PostgreSQL (fresh DB per file via createTestDb),
 * real gateway, real host agent (mock driver) over WebSockets, MCP via the official SDK client.
 */

import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { agents, audit, auth, deliverOutbox, desktopTokenKey, hosts, machines } from '@pc/core';
import {
  auditRows,
  createAgentRow,
  createHost,
  createSession,
  createTestDb,
  type SeededOrg,
  seedOrg,
  type TestDb,
} from '@pc/core/testing';
import { HostAgent, loadConfig, MockDriver, runCli, silentLogger } from '@pc/host-agent';
import { AGENT_VERSION } from '@pc/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createCoreAdapter, MAINTENANCE_LOCK } from '../src/core-adapter';
import { validateDesktopToken } from '../src/desktop';
import type { Gateway } from '../src/server';
import { mcpClient, startGateway, tempDir, textOf, until } from './helpers';

let t: TestDb;
let org: SeededOrg;
let gw: Gateway;
let url: string;
let dir: string;
let agent: HostAgent;
let hostId: string;
let guacd: net.Server;
const guacdData: string[] = [];
const mails: { to: string; subject: string; messageId: string }[] = [];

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

beforeAll(async () => {
  t = await createTestDb();
  org = await seedOrg(t.db, { hosts: [] });
  dir = await tempDir('pc-real-');
  guacd = net.createServer((s) => {
    s.on('data', (d) => {
      guacdData.push(d.toString());
      if (d.toString().includes('6.select')) s.write('4.args,13.VERSION_1_5_0,8.hostname,4.port;');
    });
    s.on('error', () => undefined);
  });
  await new Promise<void>((r) => guacd.listen(0, '127.0.0.1', r));
  const core = createCoreAdapter(t.db, { auth, hosts, machines, agents, audit, deliverOutbox });
  ({ gw, url } = await startGateway(
    core,
    {
      desktopTokenKey: desktopTokenKey(),
      guacd: [{ host: '127.0.0.1', port: (guacd.address() as net.AddressInfo).port }],
      flushIntervalMs: 200,
      pollIntervalMs: 500,
    },
    {
      mailTransport: {
        sendMail: async (m) => {
          mails.push({ to: m.to, subject: m.subject, messageId: m.messageId });
          return { messageId: m.messageId };
        },
      },
    },
  ));
}, 60_000);

afterAll(async () => {
  await agent?.stop();
  await gw?.close();
  guacd?.close();
  await t?.drop();
  if (dir) await fs.rm(dir, { recursive: true, force: true });
});

describe('real core + PostgreSQL', () => {
  it('registers a host with a code from hosts.createRegistrationCode (pc-host register)', async () => {
    const { code } = await hosts.createRegistrationCode(org.ctx.admin);
    const cfgPath = path.join(dir, 'pc-host.json');
    const out: string[] = [];
    const err: string[] = [];
    const exit = await runCli(
      [
        'register',
        '--server',
        url,
        '--code',
        code,
        '--platform',
        'mock',
        '--name',
        'HN-Rack-01',
        '--config',
        cfgPath,
        '--data-dir',
        path.join(dir, 'mock'),
        '--mock-step-ms',
        '5',
      ],
      { out: (l) => out.push(l), err: (l) => err.push(l), env: {}, logger: silentLogger },
    );
    expect(err.filter((l) => !l.startsWith('Warning'))).toEqual([]);
    expect(exit).toBe(0);
    const cfg = await loadConfig(cfgPath);
    hostId = cfg.hostId;
    expect(cfg.token).toMatch(/^pch_/);
    const [row] = await q<{ org_id: string; status: string; platform: string; ram_mb: number }>(
      'select org_id, status, platform, ram_mb from hosts where id = $1',
      [hostId],
    );
    expect(row).toMatchObject({ org_id: org.orgId, status: 'registering', platform: 'mock', ram_mb: 131072 });
    expect((await auditRows(t.db, org.orgId, 'host.register')).length).toBe(1);
    // the code is single use
    const again = await runCli(
      [
        'register',
        '--server',
        url,
        '--code',
        code,
        '--platform',
        'mock',
        '--config',
        path.join(dir, 'x.json'),
        '--data-dir',
        path.join(dir, 'mock2'),
      ],
      {
        out: () => {},
        err: (l) => err.push(l),
        env: {},
        logger: silentLogger,
      },
    );
    expect(again).toBe(1);
    expect(err.at(-1)).toMatch(/invalid, expired or already used/);

    agent = new HostAgent({
      server: cfg.server,
      hostId: cfg.hostId,
      token: cfg.token,
      driver: new MockDriver({ dataDir: path.join(dir, 'mock'), stepMs: 5 }),
      backoff: { baseMs: 20, maxMs: 200 },
    });
    agent.start();
    await new Promise<void>((r) => agent.once('connected', () => r()));
  });

  it('writes heartbeats to the database in batched flushes', async () => {
    const row = await until(async () => {
      const [r] = await q<{ status: string; last_seen_at: Date | null; disk_used_gb: number }>(
        'select status, last_seen_at, disk_used_gb from hosts where id = $1',
        [hostId],
      );
      return r?.status === 'online' && r.last_seen_at ? r : null;
    }, 5000);
    expect(Date.now() - (row.last_seen_at as Date).getTime()).toBeLessThan(5000);
    expect(row.disk_used_gb).toBeGreaterThan(0);
    await agent.heartbeat();
    await until(() => gw.coalescer.stats.flushes >= 2, 3000);
    expect(gw.coalescer.stats.failures).toBe(0);
  });

  it('provisions a machine end to end: machines.provision → NOTIFY → run_job → mock VM → machine running', async () => {
    const res = await machines.provision(org.ctx.admin, {
      target: { type: 'user', userId: org.member.userId },
      templateId: await templateOn(hostId, 'Windows'),
      size: 'small',
      hostId,
    });
    const machineId = res.machineIds[0] as string;
    const jobId = res.jobIds[0] as string;
    const job = await until(async () => {
      const [j] = await q<{ status: string; step: string; progress: number; error: string | null }>(
        'select status, step, progress, error from jobs where id = $1',
        [jobId],
      );
      return j && (j.status === 'succeeded' || j.status === 'failed') ? j : null;
    }, 10_000);
    expect(job).toMatchObject({ status: 'succeeded', step: 'notify', progress: 100, error: null });
    const [m] = await q<{ status: string; external_ref: string }>(
      'select status, external_ref from machines where id = $1',
      [machineId],
    );
    expect(m?.status).toBe('running');
    expect(m?.external_ref).toMatch(/^mock-/);
    expect((await agent.status).activeJobs).toBe(0);
    const audits = await auditRows(t.db, org.orgId, 'job.create_vm');
    expect(audits.at(-1)).toMatchObject({ result: 'ok', actorType: 'host', targetId: machineId });
    // power action goes through the same pipeline and the gateway resolves externalRef
    const p = await machines.power(org.ctx.admin, [machineId], 'stop');
    await until(
      async () =>
        (await q<{ status: string }>('select status from machines where id = $1', [machineId]))[0]?.status ===
        'stopped',
      10_000,
    );
    expect(p.jobIds).toHaveLength(1);
    await machines.power(org.ctx.admin, [machineId], 'start');
    await until(
      async () =>
        (await q<{ status: string }>('select status from machines where id = $1', [machineId]))[0]?.status ===
        'running',
      10_000,
    );
  });

  it('stores the host hardware on hello and audits capacity changes', async () => {
    const [row] = await q<{ os: string; agent_version: string; cpu_cores: number }>(
      'select os, agent_version, cpu_cores from hosts where id = $1',
      [hostId],
    );
    expect(row).toMatchObject({ agent_version: AGENT_VERSION, cpu_cores: 32 });
    expect(row?.os).toMatch(/^Mock hypervisor/);
    // the hardware changes while the agent is away; the next hello writes the real values back
    await t.db.$client.query('update hosts set cpu_cores = 8 where id = $1', [hostId]);
    const reconnected = new Promise<void>((r) => agent.once('connected', () => r()));
    gw.hub.get(hostId)?.ws.terminate();
    await reconnected;
    await until(
      async () =>
        (await q<{ cpu_cores: number }>('select cpu_cores from hosts where id = $1', [hostId]))[0]?.cpu_cores === 32,
      5000,
    );
    const changes = (await auditRows(t.db, org.orgId, 'host.capacity_change')).filter((a) => a.targetId === hostId);
    expect(changes.length).toBe(1);
    expect(JSON.stringify(changes[0]?.meta)).toContain('cpuCores');
  });

  it('delivers queued email through the SMTP transport (outbox)', async () => {
    await t.db.$client.query(
      `insert into outbox (id, "to", subject, body, meta) values ('out_gwtest1', 'lan@minhan.vn', 'Mã đăng nhập Private Compute', 'Mã của bạn: 123456', '{"kind":"email_code","lang":"vi"}')`,
    );
    const r = await gw.mail.run();
    expect(r.ran).toBe(true);
    // The other one tells the person whose computer was created above that it is ready.
    expect(r.report).toMatchObject({ claimed: 2, sent: 2, failed: 0 });
    expect(mails.map((m) => m.subject).sort()).toEqual([
      expect.stringMatching(/^Máy tính của bạn ở .* đã sẵn sàng$/),
      'Mã đăng nhập Private Compute',
    ]);
    const [row] = await q<{ sent_at: Date | null; body: string }>('select sent_at, body from outbox where id = $1', [
      'out_gwtest1',
    ]);
    expect(row?.sent_at).not.toBeNull();
    expect(row?.body).not.toContain('123456'); // login codes are redacted after delivery
    expect((await gw.mail.run()).report).toMatchObject({ claimed: 0 });
  });

  it('marks silent hosts offline with an audit event (sweeper)', async () => {
    const stale = await createHost(t.db, org.orgId, { name: 'Silent host', status: 'online' });
    await t.db.$client.query("update hosts set last_seen_at = now() - interval '5 minutes' where id = $1", [
      stale.hostId,
    ]);
    const swept = await gw.sweeper.sweep();
    expect(swept.map((h) => h.hostId)).toEqual([stale.hostId]);
    const [row] = await q<{ status: string }>('select status from hosts where id = $1', [stale.hostId]);
    expect(row?.status).toBe('offline');
    const offline = await auditRows(t.db, org.orgId, 'host.offline');
    expect(offline.filter((a) => a.targetId === stale.hostId)).toHaveLength(1); // written once (by core)
    // the connected host keeps heartbeating and stays online
    expect((await q<{ status: string }>('select status from hosts where id = $1', [hostId]))[0]?.status).toBe('online');
  });

  describe('MCP tool calls through the gateway to the agent machine', () => {
    let agentId: string;
    let token: string;

    beforeAll(async () => {
      const a = await createAgentRow(t.db, org.orgId, {
        name: 'Bot báo cáo',
        ownerUserId: org.member.userId,
        scopes: { folders: [{ path: '/data/reports', mode: 'write' }], web: ['*.minhan.vn'], shell: false },
      });
      agentId = a.agentId;
      token = a.token;
      const res = await machines.provision(org.ctx.admin, {
        target: { type: 'agent', agentId },
        templateId: await templateOn(hostId, 'Ubuntu'),
        size: 'small',
        hostId,
      });
      await until(
        async () =>
          (await q<{ status: string }>('select status from machines where id = $1', [res.machineIds[0]]))[0]?.status ===
          'running',
        10_000,
      );
    });

    it('allows list_files/read_file/write_file inside scope and audits ok', async () => {
      const client = await mcpClient(url, agentId, token);
      expect((await client.listTools()).tools).toHaveLength(10);
      const w = await client.callTool({
        name: 'write_file',
        arguments: { path: '/data/reports/bao-cao-q4.txt', content: 'Doanh thu quý 4' },
      });
      expect(w.isError).toBeFalsy();
      expect(
        textOf(await client.callTool({ name: 'read_file', arguments: { path: '/data/reports/bao-cao-q4.txt' } })),
      ).toBe('Doanh thu quý 4');
      expect(textOf(await client.callTool({ name: 'list_files', arguments: { path: '/data/reports' } }))).toContain(
        'bao-cao-q4.txt',
      );
      await client.close();
      const rows = (await auditRows(t.db, org.orgId, 'agent.action')).filter((r) => r.actorId === agentId);
      expect(rows.map((r) => r.result)).toEqual(['ok', 'ok', 'ok']);
    });

    it('blocks traversal outside the scope (audited blocked, never reaches the host)', async () => {
      const client = await mcpClient(url, agentId, token);
      const before = gw.metrics.value('pc_gateway_messages_sent_total', { type: 'action' });
      const r = await client.callTool({ name: 'read_file', arguments: { path: '/data/reports/../../etc/passwd' } });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toMatch(/^Blocked/);
      const w = await client.callTool({
        name: 'write_file',
        arguments: { path: '/data/../root/.ssh/authorized_keys', content: 'x' },
      });
      expect(w.isError).toBe(true);
      const u = await client.callTool({ name: 'open_url', arguments: { url: 'https://evil.example.com/' } });
      expect(u.isError).toBe(true);
      expect(gw.metrics.value('pc_gateway_messages_sent_total', { type: 'action' })).toBe(before);
      await client.close();
      const blocked = (await auditRows(t.db, org.orgId, 'agent.action')).filter(
        (x) => x.actorId === agentId && x.result === 'blocked',
      );
      expect(blocked.length).toBe(3);
    });

    it('refuses a paused agent and an org-wide emergency stop', async () => {
      await agents.setStatus(org.ctx.admin, agentId, 'paused');
      const client = await mcpClient(url, agentId, token);
      const r = await client.callTool({ name: 'list_files', arguments: { path: '/data/reports' } });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toMatch(/Blocked/);
      await agents.setStatus(org.ctx.admin, agentId, 'active');
      expect((await client.callTool({ name: 'list_files', arguments: { path: '/data/reports' } })).isError).toBeFalsy();
      await agents.stopAll(org.ctx.admin);
      const s = await client.callTool({ name: 'list_files', arguments: { path: '/data/reports' } });
      expect(s.isError).toBe(true);
      expect(textOf(s)).toMatch(/Blocked/);
      await agents.resumeAll(org.ctx.admin);
      await client.close();
    });

    it('rejects a token for another agent id', async () => {
      const res = await fetch(`${url}/v1/mcp/agt_someoneelse`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      expect(res.status).toBe(401);
    });
  });

  it('maintenance deletes machines past the offboarding grace period and purges expired sessions', async () => {
    const res = await machines.provision(org.ctx.admin, {
      target: { type: 'user', userId: org.member2.userId },
      templateId: await templateOn(hostId, 'Windows'),
      size: 'small',
      hostId,
    });
    const machineId = res.machineIds[0] as string;
    await until(
      async () =>
        (await q<{ status: string }>('select status from machines where id = $1', [machineId]))[0]?.status ===
        'running',
      10_000,
    );
    const [{ external_ref: ref } = { external_ref: '' }] = await q<{ external_ref: string }>(
      'select external_ref from machines where id = $1',
      [machineId],
    );
    expect((await agent.status).state).toBe('connected');
    await t.db.$client.query("update machines set delete_after = now() - interval '1 minute' where id = $1", [
      machineId,
    ]);
    await createSession(t.db, org.member2.userId, { orgId: org.orgId, hours: -1 }); // already expired
    const expiredBefore = await q<{ n: number }>('select count(*)::int as n from sessions where expires_at < now()');
    expect(expiredBefore[0]?.n).toBeGreaterThan(0);

    // another replica holding the lock → this pass is skipped
    const other = await t.db.$client.connect();
    await other.query('select pg_advisory_lock($1)', [MAINTENANCE_LOCK]);
    expect((await gw.maintenance.run()).ran).toBe(false);
    await other.query('select pg_advisory_unlock($1)', [MAINTENANCE_LOCK]);
    other.release();

    const r = await gw.maintenance.run();
    expect(r).toEqual({ ran: true, purgedMachines: 1, errors: 0 });
    expect((await q<{ n: number }>('select count(*)::int as n from sessions where expires_at < now()'))[0]?.n).toBe(0);
    // the delete job reaches the host agent, the mock VM is removed and core deletes the row
    await until(
      async () => (await q<{ id: string }>('select id from machines where id = $1', [machineId])).length === 0,
      10_000,
    );
    const inv = await new MockDriver({ dataDir: path.join(dir, 'mock'), stepMs: 1 }).inventory();
    expect(inv.some((v) => v.externalRef === ref)).toBe(false);
  });

  it('desktop token from machines.grantDesktop round-trips and opens the tunnel once', async () => {
    const [m] = await q<{ id: string }>(
      "select id from machines where org_id = $1 and owner_user_id = $2 and status = 'running' limit 1",
      [org.orgId, org.member.userId],
    );
    const grant = await machines.grantDesktop(org.ctx.member, m?.id as string);
    expect(grant.mode).toBe('use');
    const check = validateDesktopToken(grant.token, desktopTokenKey());
    expect(check.ok).toBe(true);
    if (check.ok)
      expect(check.payload).toMatchObject({
        machineId: m?.id,
        userId: org.member.userId,
        connection: { type: 'rdp' },
      });
    const open = (tok: string) =>
      new Promise<number | 'open'>((resolve) => {
        const ws = new WebSocket(`${url.replace('http', 'ws')}/v1/desktop?token=${encodeURIComponent(tok)}`);
        ws.once('open', () => {
          resolve('open');
          setTimeout(() => ws.close(), 100);
        });
        ws.once('unexpected-response', (_q, res) => resolve(res.statusCode ?? 0));
        ws.once('error', () => undefined);
      });
    expect(await open(grant.token)).toBe('open');
    expect(await open(grant.token)).toBe(401);
  });
});
