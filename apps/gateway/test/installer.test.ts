/**
 * End-to-end check of the Linux installer (deploy/install-host-agent.sh) against a running gateway:
 * the gateway serves the script and the single-file agent, the script verifies the checksum, installs
 * the `pc-host` wrapper, registers with a code (as an unprivileged service user) and the installed
 * agent connects. systemd is skipped (--no-service); the unit file is covered by review + `sh -n`.
 */
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENT_VERSION } from '@pc/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Gateway } from '../src/server';
import { FakeCore } from './fake-core';
import { startGateway, tempDir, until } from './helpers';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../..');
const has = (cmd: string) => {
  try {
    execFileSync('sh', ['-c', `command -v ${cmd}`], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};
const canRun = process.getuid?.() === 0 && has('runuser') && has('sha256sum') && has('curl');

/** Async exec: the gateway under test lives in this process, so the event loop must keep running. */
function run(
  cmd: string,
  args: string[],
  opts: { input?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env: opts.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d: string) => {
      stdout += d;
    });
    child.stderr.setEncoding('utf8').on('data', (d: string) => {
      stderr += d;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
    child.stdin.end(opts.input ?? '');
  });
}

describe.skipIf(!canRun)('Linux installer (install-host-agent.sh)', () => {
  let core: FakeCore;
  let gw: Gateway;
  let url: string;
  let dir: string;
  let bundle: string;
  const cleanEnv = () => {
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: '/root',
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
    };
    return {
      ...env,
      PC_PREFIX: path.join(dir, 'opt'),
      PC_CONFIG_DIR: path.join(dir, 'etc'),
      PC_STATE_DIR: path.join(dir, 'var'),
      PC_BIN_DIR: path.join(dir, 'bin'),
      PC_USE_SYSTEM_NODE: '1',
      PC_SERVICE_USER: 'nobody',
    };
  };

  beforeAll(async () => {
    dir = await tempDir('pc-install-');
    fs.chmodSync(dir, 0o755);
    execFileSync('npx', ['tsup', '-d', path.join(dir, 'build')], {
      cwd: path.join(repo, 'apps/host-agent'),
      stdio: 'ignore',
    });
    bundle = path.join(dir, 'build', 'cli.js');
    core = new FakeCore();
    core.codes.set('PCR-AAAA-BBBB-CCCC', 'org_1');
    ({ gw, url } = await startGateway(core, {
      downloads: { publicUrl: null, installDir: path.join(repo, 'deploy'), windowsSetupPath: null, bundlePath: bundle },
    }));
  }, 60_000);

  afterAll(async () => {
    await gw?.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('serves the installers with the gateway URL filled in, and the bundle with its checksum', async () => {
    const sh = await fetch(`${url}/install/linux`);
    expect(sh.status).toBe(200);
    expect(sh.headers.get('cache-control')).toBe('no-store');
    const body = await sh.text();
    expect(body).toContain(`PC_SERVER="\${PC_SERVER:-${url}}"`);
    expect(body).not.toContain('__PC_DEFAULT_SERVER__');
    const ps = await (await fetch(`${url}/install/win`)).text();
    expect(ps).toContain(`$script:PcDefaultServer = '${url}'`);
    const sum = await (await fetch(`${url}/downloads/pc-host.mjs.sha256`)).text();
    const expected = createHash('sha256').update(fs.readFileSync(bundle)).digest('hex');
    expect(sum).toBe(`${expected}  pc-host.mjs\n`);
    const js = await fetch(`${url}/downloads/pc-host.mjs`);
    expect(js.headers.get('x-checksum-sha256')).toBe(expected);
    expect((await js.text()).startsWith('#!/usr/bin/env node')).toBe(true);
  });

  it('installs, registers with a code as the service user and the installed agent connects', async () => {
    const script = await (await fetch(`${url}/install/linux`)).text();
    const res = await run(
      'sh',
      ['-s', '--', '--code', 'pcr-aaaa-bbbb-cccc', '--platform', 'mock', '--name', 'Installer test', '--no-service'],
      {
        input: script,
        env: cleanEnv(),
      },
    );
    expect(res.stderr).toBe('');
    expect(res.code).toBe(0);
    const out = res.stdout;
    expect(out).toContain(`Installed pc-host ${AGENT_VERSION}`);
    expect(out).toContain('This server is connected');
    const cfgPath = path.join(dir, 'etc', 'config.json');
    const st = fs.statSync(cfgPath);
    expect(st.mode & 0o777).toBe(0o600);
    const nobody = Number(execFileSync('id', ['-u', 'nobody'], { encoding: 'utf8' }).trim());
    expect(st.uid).toBe(nobody);
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    expect(cfg).toMatchObject({
      server: url,
      platform: 'mock',
      name: 'Installer test',
      hostId: expect.stringMatching(/^hst_/),
    });
    // wrapper defaults come from the installer (server, platform, config)
    const wrapper = fs.readFileSync(path.join(dir, 'bin', 'pc-host'), 'utf8');
    expect(wrapper).toContain(`export PC_SERVER='${url}'`);
    const status = (await run(path.join(dir, 'bin', 'pc-host'), ['status', '--json'], { env: cleanEnv() })).stdout;
    expect(JSON.parse(status)).toMatchObject({ hostId: cfg.hostId, gateway: 'reachable' });
    // run the installed agent like the systemd unit would
    const child = spawn(path.join(dir, 'bin', 'pc-host'), ['run'], {
      env: cleanEnv(),
      detached: true,
      stdio: 'ignore',
    });
    try {
      await until(() => gw.hub.get(cfg.hostId)?.ready, 10_000);
      await until(() => core.hosts.get(cfg.hostId)?.status === 'online', 5000);
    } finally {
      process.kill(-(child.pid as number), 'SIGTERM');
    }
    await until(() => gw.hub.size === 0, 10_000);
  }, 60_000);

  it('re-runs as an upgrade without a code and uninstalls cleanly', { timeout: 60_000 }, async () => {
    const script = fs
      .readFileSync(path.join(repo, 'deploy/install-host-agent.sh'), 'utf8')
      .replaceAll('__PC_DEFAULT_SERVER__', url);
    const again = await run('sh', ['-s', '--', '--platform', 'mock', '--no-service'], {
      input: script,
      env: cleanEnv(),
    });
    expect(again.code).toBe(0);
    expect(again.stdout).toContain('Already registered');
    const bad = await run(
      'sh',
      ['-s', '--', '--server', "https://x.example/'; touch /tmp/pwned; '", '--platform', 'mock', '--no-service'],
      { input: script, env: cleanEnv() },
    );
    expect(bad.code).toBe(1);
    expect(bad.stderr).toMatch(/invalid --server URL/);
    expect(fs.existsSync('/tmp/pwned')).toBe(false);
    const un = await run('sh', ['-s', '--', '--uninstall', '--purge'], { input: script, env: cleanEnv() });
    expect(un.code).toBe(0);
    expect(fs.existsSync(path.join(dir, 'bin', 'pc-host'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'etc'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'opt'))).toBe(false);
  });
});
