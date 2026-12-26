/**
 * Two gateways behind a load balancer that ignores who is connected where, one database: everything works whichever
 * gateway is asked, and goes on when one of them is gone.
 */
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { agents, audit, auth, deliverOutbox, desktopTokenKey, hosts, machines } from '@pc/core';
import {
  createAgentRow,
  createHost,
  createMachine,
  createTestDb,
  type SeededOrg,
  seedOrg,
  type TestDb,
} from '@pc/core/testing';
import type { HostAgent } from '@pc/host-agent';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createCoreAdapter } from '../src/core-adapter';
import type { Gateway } from '../src/server';
import { mcpClient, startAgent, startGateway, tempDir, textOf, until } from './helpers';

let t: TestDb;
let org: SeededOrg;
let gateways: { gw: Gateway; url: string }[];
let balancer: net.Server;
let url: string;
let agent: HostAgent;
let hostId: string;
let token: string;
let ai: { agentId: string; token: string };
/** Where the balancer sends the next connections; empty: in turn. */
let send: number[] = [];
let turn = 0;

const freePort = async () => {
  const s = net.createServer().listen(0, '127.0.0.1');
  await new Promise((r) => s.once('listening', r));
  const { port } = s.address() as net.AddressInfo;
  await new Promise((r) => s.close(r));
  return port;
};
const holder = async () => {
  const r = await t.db.$client.query('select gateway_url from hosts where id = $1', [hostId]);
  return gateways.findIndex((g) => g.url === r.rows[0]?.gateway_url);
};

beforeAll(async () => {
  t = await createTestDb();
  org = await seedOrg(t.db, {});
  const core = createCoreAdapter(t.db, { auth, hosts, machines, agents, audit, deliverOutbox });
  gateways = [];
  for (let i = 0; i < 2; i++) {
    const port = await freePort();
    const nodeUrl = `http://127.0.0.1:${port}`;
    gateways.push(await startGateway(core, { port, nodeUrl, trustProxy: true, desktopTokenKey: desktopTokenKey() }));
  }
  balancer = net.createServer((s) => {
    const g = gateways[send.length ? (send.shift() as number) : turn++ % 2];
    const up = net.connect(Number(new URL(g?.url ?? '').port), '127.0.0.1');
    for (const [a, b] of [
      [s, up],
      [up, s],
    ] as const) {
      a.on('error', () => b.destroy());
      a.on('close', () => b.destroy());
      a.pipe(b);
    }
  });
  await new Promise<void>((r) => balancer.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(balancer.address() as net.AddressInfo).port}`;
  const h = await createHost(t.db, org.orgId, { name: 'Máy chủ' });
  hostId = h.hostId;
  token = h.token;
  agent = startAgent({ url, hostId, token, dataDir: path.join(await tempDir(), 'mock') });
  await until(async () => (await holder()) >= 0);
  ai = await createAgentRow(t.db, org.orgId, {
    name: 'Bot',
    ownerUserId: org.member.userId,
    scopes: { folders: [{ path: '/data', mode: 'write' }] },
  });
  const [tpl] = org.templateIds.slice(4);
  await until(
    async () => (await t.db.$client.query("select 1 from host_templates where source_ref = 'mock-ubuntu'")).rows[0],
  );
  const { machineIds } = await machines.provision(org.ctx.admin, {
    target: { type: 'agent', agentId: ai.agentId },
    templateId: tpl as string,
    size: 'small',
    hostId,
  });
  await until(async () => (await machines.getMachine(org.ctx.admin, machineIds[0] as string)).status === 'running');
}, 60_000);

afterAll(async () => {
  await agent?.stop();
  balancer?.close();
  for (const { gw } of gateways ?? []) await gw.close();
  await t?.drop();
});

const works = async (through: number) => {
  const client = await mcpClient(gateways[through]?.url as string, ai.agentId, ai.token);
  const text = `qua ${through}: ${'ộ'.repeat(200_000)}`;
  await client.callTool({ name: 'write_file', arguments: { path: '/data/a.txt', content: text } });
  const r = await client.callTool({ name: 'read_file', arguments: { path: '/data/a.txt' } });
  expect(textOf(r)).toBe(text);
  await client.close();
};

describe('two gateways', () => {
  it('an AI agent works through either of them', async () => {
    await works(0);
    await works(1);
  });

  it('does not pass a request on twice, and a wrong token is refused where it lands', async () => {
    const away = 1 - (await holder());
    const post = (headers: Record<string, string>) =>
      new Promise<number>((resolve, reject) => {
        const req = http.request(
          `${gateways[away]?.url}/v1/mcp/${ai.agentId}`,
          { method: 'POST', headers: { ...headers, 'content-type': 'application/json' } },
          (r) => {
            r.resume();
            resolve(r.statusCode ?? 0);
          },
        );
        req.on('error', reject);
        req.end('{}');
      });
    expect(await post({ authorization: 'Bearer pc_live_wrong' })).toBe(401);
    expect(await post({ authorization: 'Bearer pc_live_wrong', 'x-pc-via': 'http://elsewhere' })).toBe(401);
  });

  it('a screen opens on the gateway that has the server, whichever the browser reaches', async () => {
    const id = await createMachine(t.db, org.orgId, {
      name: 'Máy của Lan',
      kind: 'employee',
      hostId,
      ownerUserId: org.member.userId,
    });
    const has = await holder();
    const { token: screen } = await machines.grantDesktop(org.ctx.member, id);
    const ws = new WebSocket(
      `${gateways[1 - has]?.url.replace('http', 'ws')}/v1/desktop?token=${encodeURIComponent(screen)}`,
      ['guacamole'],
    );
    const first = await new Promise<string>((resolve, reject) => {
      ws.once('message', (d) => resolve(String(d)));
      ws.once('error', reject);
    });
    expect(first).not.toBe('');
    expect(gateways[has]?.gw.desktop?.active).toBe(1);
    expect(gateways[1 - has]?.gw.desktop?.active).toBe(0);
    ws.close();
  });

  it('goes on when the gateway that had the server stops', async () => {
    const has = await holder();
    send = Array(50).fill(1 - has);
    await gateways[has]?.gw.close();
    await until(async () => (await holder()) === 1 - has, 10_000);
    await until(() => gateways[1 - has]?.gw.hub.get(hostId)?.ready, 10_000);
    await works(1 - has);
  });
});
