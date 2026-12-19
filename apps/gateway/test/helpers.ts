import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { HostAgent, MockDriver } from '@pc/host-agent';
import { type GatewayConfig, loadConfig } from '../src/config';
import type { CoreAdapter, MailTransport } from '../src/core-adapter';
import { createGateway, type Gateway } from '../src/server';

export async function startGateway(
  core: CoreAdapter,
  overrides: Partial<GatewayConfig> = {},
  extra: { mailTransport?: MailTransport | null } = {},
): Promise<{ gw: Gateway; url: string }> {
  const config = loadConfig(
    {},
    {
      host: '127.0.0.1',
      port: 0,
      heartbeatSec: 1,
      flushIntervalMs: 100,
      sweepIntervalMs: 60_000,
      pollIntervalMs: 200,
      actionTimeoutMs: 2000,
      handshakeTimeoutMs: 2000,
      pingIntervalMs: 60_000,
      logLevel: 'silent',
      ...overrides,
    },
  );
  const gw = await createGateway({ core, config, logger: false, mailTransport: extra.mailTransport ?? null });
  const url = await gw.listen();
  return { gw, url };
}

export async function tempDir(prefix = 'pc-gw-'): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

export function startAgent(opts: { url: string; hostId: string; token: string; dataDir: string; stepMs?: number }) {
  const agent = new HostAgent({
    server: opts.url,
    hostId: opts.hostId,
    token: opts.token,
    driver: new MockDriver({ dataDir: opts.dataDir, stepMs: opts.stepMs ?? 2 }),
    backoff: { baseMs: 20, maxMs: 200 },
  });
  agent.start();
  return agent;
}

export const waitForEvent = (a: HostAgent, ev: string) => new Promise<void>((r) => a.once(ev, () => r()));

export async function until<T>(fn: () => T | Promise<T>, timeoutMs = 5000, stepMs = 20): Promise<NonNullable<T>> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

export async function mcpClient(url: string, agentId: string, token: string): Promise<Client> {
  const client = new Client({ name: 'test-agent', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${url}/v1/mcp/${agentId}`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return client;
}

export function textOf(result: unknown): string {
  const c = (result as { content?: { type: string; text?: string }[] }).content ?? [];
  return c.map((x) => x.text ?? '').join('\n');
}
