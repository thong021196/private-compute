import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { AGENT_VERSION } from '@pc/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/commands';
import { loadConfig, saveConfig } from '../src/config';
import { silentLogger } from '../src/log';
import { normalizeCode, normalizeServer } from '../src/register';

let dir: string;
let server: http.Server;
let url: string;
let lastBody: Record<string, unknown> | null;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pc-cli-'));
  lastBody = null;
  server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/hosts/register') {
      lastBody = JSON.parse(Buffer.concat(chunks).toString());
      if (lastBody?.code === 'PCR-AAAA-BBBB-CCCC') {
        res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ hostId: 'hst_new', token: 'pch_supersecret' }));
      } else {
        res
          .writeHead(404, { 'content-type': 'application/json' })
          .end(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'code' } }));
      }
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  await fs.rm(dir, { recursive: true, force: true });
});

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: { out: (l: string) => out.push(l), err: (l: string) => err.push(l), env: {}, logger: silentLogger },
  };
}

describe('pc-host CLI', () => {
  it('registers with a code, sends capacity and stores the token in a 0600 config file', async () => {
    const cfg = path.join(dir, 'conf', 'config.json');
    const t = io();
    const code = await runCli(
      [
        'register',
        '--server',
        url,
        '--code',
        'pcr-aaaa-bbbb-cccc',
        '--platform',
        'mock',
        '--name',
        'HN-01',
        '--config',
        cfg,
        '--data-dir',
        path.join(dir, 'mock'),
      ],
      t.io,
    );
    expect(t.err.filter((l) => !l.startsWith('Warning'))).toEqual([]);
    expect(code).toBe(0);
    expect(lastBody).toMatchObject({
      code: 'PCR-AAAA-BBBB-CCCC',
      name: 'HN-01',
      platform: 'mock',
      cpuCores: 32,
      ramMb: 131072,
      diskGb: 4000,
      agentVersion: AGENT_VERSION,
    });
    expect(String(lastBody?.os)).toMatch(/Mock hypervisor/);
    const st = await fs.stat(cfg);
    expect(st.mode & 0o777).toBe(0o600);
    expect((await fs.stat(path.dirname(cfg))).mode & 0o777).toBe(0o700);
    const saved = await loadConfig(cfg);
    expect(saved).toMatchObject({
      server: url,
      hostId: 'hst_new',
      token: 'pch_supersecret',
      platform: 'mock',
      name: 'HN-01',
    });
    expect(t.out.join('\n')).toContain('Registered "HN-01" as hst_new');
    expect(t.out.join('\n')).not.toContain('pch_supersecret');
  });

  it('takes --server, --platform and --config from the installer environment', async () => {
    const cfg = path.join(dir, 'env', 'config.json');
    const out: string[] = [];
    const code = await runCli(['register', '--code', 'PCR-AAAA-BBBB-CCCC', '--data-dir', path.join(dir, 'mock')], {
      out: (l) => out.push(l),
      err: () => {},
      env: { PC_SERVER: url, PC_PLATFORM: 'mock', PC_HOST_CONFIG: cfg },
      logger: silentLogger,
    });
    expect(code).toBe(0);
    expect(await loadConfig(cfg)).toMatchObject({ server: url, platform: 'mock', hostId: 'hst_new' });
  });

  it('explains invalid codes and bad arguments', async () => {
    const t = io();
    expect(
      await runCli(
        [
          'register',
          '--server',
          url,
          '--code',
          'PCR-ZZZZ-ZZZZ-ZZZZ',
          '--platform',
          'mock',
          '--config',
          path.join(dir, 'c.json'),
        ],
        t.io,
      ),
    ).toBe(1);
    expect(t.err.join('\n')).toMatch(/invalid, expired or already used/);
    const t2 = io();
    expect(
      await runCli(
        ['register', '--server', url, '--code', 'hello', '--platform', 'mock', '--config', path.join(dir, 'c.json')],
        t2.io,
      ),
    ).toBe(1);
    expect(t2.err.join('\n')).toMatch(/PCR-XXXX-XXXX-XXXX/);
    const t3 = io();
    expect(
      await runCli(['register', '--server', url, '--code', 'PCR-AAAA-BBBB-CCCC', '--platform', 'vmware'], t3.io),
    ).toBe(2);
    const t4 = io();
    expect(
      await runCli(
        [
          'register',
          '--server',
          url,
          '--code',
          'PCR-AAAA-BBBB-CCCC',
          '--platform',
          'proxmox',
          '--config',
          path.join(dir, 'c.json'),
        ],
        t4.io,
      ),
    ).toBe(1);
    expect(t4.err.join('\n')).toMatch(/--pve-url/);
    const t5 = io();
    expect(await runCli(['--bogus'], t5.io)).toBe(2);
    const t6 = io();
    expect(await runCli(['run', '--config', path.join(dir, 'missing.json')], t6.io)).toBe(1);
    expect(t6.err.join('\n')).toMatch(/Register this server first/);
    expect(await runCli(['version'], io().io)).toBe(0);
    const h = io();
    expect(await runCli([], h.io)).toBe(0);
    expect(h.out.join('\n')).toContain('pc-host register');
  });

  it('runs until the shutdown signal and reports status', async () => {
    const cfg = path.join(dir, 'config.json');
    await saveConfig(cfg, {
      server: url,
      hostId: 'hst_x',
      token: 't',
      platform: 'mock',
      name: 'HN-02',
      driver: { mock: { dataDir: path.join(dir, 'mock'), stepMs: 1 } },
      registeredAt: new Date().toISOString(),
    });
    let stop!: () => void;
    const shutdownSignal = new Promise<void>((r) => {
      stop = r;
    });
    const t = io();
    const running = runCli(['run', '--config', cfg], { ...t.io, shutdownSignal });
    await new Promise((r) => setTimeout(r, 100));
    stop();
    expect(await running).toBe(0);
    const s = io();
    expect(await runCli(['status', '--config', cfg, '--json'], s.io)).toBe(0);
    const status = JSON.parse(s.out.join('\n'));
    expect(status).toMatchObject({
      hostId: 'hst_x',
      platform: 'mock',
      gateway: 'reachable',
      agent: { state: 'stopped' },
    });
    const s2 = io();
    await runCli(['status', '--config', cfg], s2.io);
    expect(s2.out.join('\n')).toContain('HN-02 (hst_x)');
  });

  it('heals widened config permissions on load', async () => {
    const cfg = path.join(dir, 'config.json');
    await saveConfig(cfg, {
      server: url,
      hostId: 'h',
      token: 't',
      platform: 'mock',
      name: 'n',
      driver: {},
      registeredAt: '',
    });
    await fs.chmod(cfg, 0o644);
    await loadConfig(cfg);
    expect((await fs.stat(cfg)).mode & 0o777).toBe(0o600);
  });

  it('normalises codes and server URLs', () => {
    expect(normalizeCode(' pcr-7f3k-92qd-lm8x ')).toBe('PCR-7F3K-92QD-LM8X');
    expect(() => normalizeCode('PCR-7F3K')).toThrow();
    expect(normalizeServer('https://gw.example.com/')).toBe('https://gw.example.com');
    expect(() => normalizeServer('ftp://x')).toThrow(/https/);
    expect(() => normalizeServer('not a url')).toThrow(/not a valid/);
  });
});
