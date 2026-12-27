/**
 * `pc-host` command implementations (register | run | status | version | help).
 * Kept separate from the bin entry so tests can call runCli() in-process.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { text } from 'node:stream/consumers';
import { parseArgs } from 'node:util';
import { AGENT_VERSION } from '@pc/protocol';
import { HostAgent } from './agent';
import { defaultConfigPath, type HostConfig, loadConfig, saveConfig, statusPathFor } from './config';
import { answerGuest } from './desktop/guest';
import { serveDesktop } from './desktop/socket';
import { createDriver, type DriverConfig, type IncusOptions, PLATFORMS } from './drivers';
import type { Platform } from './drivers/types';
import { httpRequest } from './http';
import { createLogger, type Logger } from './log';
import { normalizeServer, registerHost } from './register';

export interface CliIo {
  out: (line: string) => void;
  err: (line: string) => void;
  env: NodeJS.ProcessEnv;
  /** Resolves when the process should shut down (SIGINT/SIGTERM). Injected by tests. */
  shutdownSignal?: Promise<void>;
  logger?: Logger;
}

export const HELP = `pc-host ${AGENT_VERSION} — compute.kong.ltd host agent

Usage:
  pc-host register --server <url> --code <PCR-XXXX-XXXX-XXXX> --platform proxmox|hyperv|incus|pc|mock [--name <name>] [--config <path>]
  pc-host run      [--config <path>]
  pc-host status   [--config <path>] [--json]
  pc-host desktop  (started by systemd on an Ubuntu computer: carries out an AI agent's actions as this account)
  pc-host guest    (started by the server's agent inside an Ubuntu virtual computer)
  pc-host version

Proxmox options (register):
  --pve-url <https://pve:8006>  --pve-node <node>  --pve-token-id <user@realm!id>
  --pve-token-secret <secret> (or env PVE_TOKEN_SECRET)  --pve-storage <local-lvm>
  --pve-backup-storage <local>  --pve-ca-file </etc/pve/pve-root-ca.pem>
  --pve-insecure (self-signed lab certificates only)

Defaults: --server from $PC_SERVER, --platform from $PC_PLATFORM, --config from $PC_HOST_CONFIG
(the installers set them, so on an installed server "pc-host register --code PCR-…" is enough).

Hyper-V options (register):
  --vm-path <dir>  --vhd-path <dir>  --switch <name>  --backup-path <dir>  --template-path <dir with the .vhdx templates>

Ubuntu server options (register --platform incus):
  --incus-dir <dir with client.crt, client.key and server.crt>
  --beside-ram <MB>  (the server also does other work: memory for all computers together)

Mock options (register):
  --data-dir <dir>  --mock-step-ms <ms>  --mock-desktop <host:port of a real RDP server>

Office PC (register --platform pc): shares only this computer. The Windows installer does this for you.
`;

const options = {
  server: { type: 'string' },
  code: { type: 'string' },
  platform: { type: 'string' },
  name: { type: 'string' },
  config: { type: 'string' },
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  'pve-url': { type: 'string' },
  'pve-node': { type: 'string' },
  'pve-token-id': { type: 'string' },
  'pve-token-secret': { type: 'string' },
  'pve-storage': { type: 'string' },
  'pve-backup-storage': { type: 'string' },
  'pve-insecure': { type: 'boolean' },
  'pve-ca-file': { type: 'string' },
  'vm-path': { type: 'string' },
  'vhd-path': { type: 'string' },
  switch: { type: 'string' },
  'backup-path': { type: 'string' },
  'template-path': { type: 'string' },
  'incus-dir': { type: 'string' },
  'beside-ram': { type: 'string' },
  'data-dir': { type: 'string' },
  'mock-step-ms': { type: 'string' },
  'mock-desktop': { type: 'string' },
  'rdp-port': { type: 'string' },
} as const;

type Values = ReturnType<typeof parseArgs<{ options: typeof options; allowPositionals: true }>>['values'];

async function driverConfigFrom(platform: Platform, v: Values, env: NodeJS.ProcessEnv): Promise<DriverConfig> {
  if (platform === 'mock') {
    return {
      mock: {
        ...(v['data-dir'] ? { dataDir: v['data-dir'] } : {}),
        ...(v['mock-step-ms'] ? { stepMs: Number(v['mock-step-ms']) } : {}),
        ...(v['mock-desktop'] ? { desktop: v['mock-desktop'] } : {}),
      },
    };
  }
  if (platform === 'pc') return { pc: v['rdp-port'] ? { rdpPort: Number(v['rdp-port']) } : {} };
  if (platform === 'incus') {
    const dir = v['incus-dir'];
    if (!dir) throw new Error('--incus-dir is needed: the folder with client.crt, client.key and server.crt');
    const [cert, key, ca] = await Promise.all(
      ['client.crt', 'client.key', 'server.crt'].map((f) => fs.readFile(path.join(dir, f), 'utf8')),
    );
    const besideRamMb = Number(v['beside-ram']);
    return { incus: { cert, key, ca, ...(besideRamMb > 0 ? { besideRamMb } : {}) } as IncusOptions };
  }
  if (platform === 'proxmox') {
    const baseUrl = v['pve-url'] ?? env.PVE_URL;
    const node = v['pve-node'] ?? env.PVE_NODE;
    const tokenId = v['pve-token-id'] ?? env.PVE_TOKEN_ID;
    const tokenSecret = v['pve-token-secret'] ?? env.PVE_TOKEN_SECRET;
    if (!baseUrl || !node || !tokenId || !tokenSecret) {
      throw new Error(
        'Proxmox needs --pve-url, --pve-node, --pve-token-id and --pve-token-secret (or PVE_* environment variables)',
      );
    }
    return {
      proxmox: {
        baseUrl,
        node,
        tokenId,
        tokenSecret,
        ...(v['pve-storage'] ? { storage: v['pve-storage'] } : {}),
        ...(v['pve-backup-storage'] ? { backupStorage: v['pve-backup-storage'] } : {}),
        ...(v['pve-insecure'] ? { insecureTls: true } : {}),
        ...(v['pve-ca-file'] ? { ca: await fs.readFile(v['pve-ca-file'], 'utf8') } : {}),
      },
    };
  }
  return {
    hyperv: {
      ...(v['vm-path'] ? { vmPath: v['vm-path'] } : {}),
      ...(v['vhd-path'] ? { vhdPath: v['vhd-path'] } : {}),
      ...(v.switch ? { switchName: v.switch } : {}),
      ...(v['backup-path'] ? { backupPath: v['backup-path'] } : {}),
      ...(v['template-path'] ? { templatePath: v['template-path'] } : {}),
    },
  };
}

export async function runCli(argv: string[], io: CliIo): Promise<number> {
  let parsed: { values: Values; positionals: string[] };
  try {
    parsed = parseArgs({ args: argv, options, allowPositionals: true, strict: true });
  } catch (e) {
    io.err((e as Error).message);
    io.err('Run "pc-host help" for usage.');
    return 2;
  }
  const { values: v, positionals } = parsed;
  const cmd = positionals[0] ?? 'help';
  const configPath = v.config ?? (io.env.PC_HOST_CONFIG || defaultConfigPath());
  const server = v.server ?? io.env.PC_SERVER;
  const platformArg = v.platform ?? io.env.PC_PLATFORM;
  const log = io.logger ?? createLogger({ base: { svc: 'pc-host' } });

  try {
    switch (cmd) {
      case 'help':
      case '--help':
        io.out(HELP);
        return 0;
      case 'version':
        io.out(AGENT_VERSION);
        return 0;
      case 'register': {
        if (!server || !v.code || !platformArg) {
          io.err('register needs --server, --code and --platform');
          return 2;
        }
        if (!PLATFORMS.includes(platformArg as Platform)) {
          io.err(`--platform must be one of ${PLATFORMS.join(', ')}`);
          return 2;
        }
        const platform = platformArg as Platform;
        const serverUrl = normalizeServer(server);
        const u = new URL(serverUrl);
        if (u.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) {
          io.err('Warning: the server URL is not https; the host token would travel unencrypted.');
        }
        const driverCfg = await driverConfigFrom(platform, v, io.env);
        const driver = createDriver(platform, driverCfg);
        const name = v.name ?? os.hostname();
        const res = await registerHost({ server: serverUrl, code: v.code, name, driver });
        const cfg: HostConfig = {
          server: serverUrl,
          hostId: res.hostId,
          ...(res.orgId ? { orgId: res.orgId } : {}),
          token: res.token,
          platform,
          name,
          driver: driverCfg,
          registeredAt: new Date().toISOString(),
        };
        await saveConfig(configPath, cfg);
        io.out(`Registered "${name}" as ${res.hostId}.`);
        io.out(`Configuration saved to ${configPath} (readable by this account only).`);
        io.out('Start the agent with: pc-host run');
        return 0;
      }
      case 'run': {
        const cfg = await loadConfig(configPath);
        const driver = createDriver(cfg.platform, cfg.driver);
        const agent = new HostAgent({
          server: cfg.server,
          hostId: cfg.hostId,
          token: cfg.token,
          driver,
          logger: log.child({ hostId: cfg.hostId }),
          statusFile: statusPathFor(configPath),
        });
        agent.start();
        log.info('pc-host running', {
          hostId: cfg.hostId,
          platform: cfg.platform,
          server: cfg.server,
          version: AGENT_VERSION,
        });
        const signal =
          io.shutdownSignal ??
          new Promise<void>((resolve) => {
            process.once('SIGINT', () => resolve());
            process.once('SIGTERM', () => resolve());
            // Windows service wrapper: Windows has no SIGTERM for console-less children, so the
            // wrapper writes "stop" on stdin to request a graceful shutdown.
            if (io.env.PC_STOP_ON_STDIN === '1') {
              process.stdin.setEncoding('utf8');
              process.stdin.on('data', (d: string) => {
                if (/\bstop\b/.test(d)) resolve();
              });
              process.stdin.on('end', () => resolve());
            }
          });
        await signal;
        log.info('shutting down');
        await agent.stop();
        return 0;
      }
      case 'desktop':
        serveDesktop({ fd: 3 });
        await (io.shutdownSignal ?? new Promise<void>((resolve) => process.once('SIGTERM', () => resolve())));
        return 0;
      case 'guest':
        io.out(await answerGuest(await text(process.stdin)));
        return 0;
      case 'status': {
        const cfg = await loadConfig(configPath);
        let agentStatus: Record<string, unknown> | null = null;
        try {
          agentStatus = JSON.parse(await fs.readFile(statusPathFor(configPath), 'utf8'));
        } catch {
          /* agent never ran */
        }
        let gateway: string;
        try {
          const r = await httpRequest(`${cfg.server}/health`, { timeoutMs: 5000 });
          gateway = r.status === 200 ? 'reachable' : `HTTP ${r.status}`;
        } catch (e) {
          gateway = `unreachable (${(e as Error).message})`;
        }
        const summary = {
          hostId: cfg.hostId,
          name: cfg.name,
          platform: cfg.platform,
          server: cfg.server,
          config: configPath,
          gateway,
          agent: agentStatus ?? { state: 'not running' },
          version: AGENT_VERSION,
        };
        if (v.json) io.out(JSON.stringify(summary, null, 2));
        else {
          io.out(`Server     ${summary.name} (${summary.hostId})`);
          io.out(`Platform   ${summary.platform}`);
          io.out(`Gateway    ${summary.server} — ${gateway}`);
          const a = summary.agent as { state?: string; lastHeartbeatAt?: string | null; activeJobs?: number };
          io.out(
            `Agent      ${a.state ?? 'unknown'}${a.lastHeartbeatAt ? `, last heartbeat ${a.lastHeartbeatAt}` : ''}`,
          );
          if (typeof a.activeJobs === 'number') io.out(`Jobs       ${a.activeJobs} running`);
          io.out(`Config     ${configPath}`);
        }
        return 0;
      }
      default:
        io.err(`Unknown command "${cmd}".`);
        io.out(HELP);
        return 2;
    }
  } catch (e) {
    io.err(`Error: ${(e as Error).message}`);
    return 1;
  }
}
