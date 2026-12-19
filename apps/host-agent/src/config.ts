/**
 * Host agent configuration: `{ server, hostId, token, platform, name, driver }`.
 * The file holds the long-lived host token, so it is written atomically with mode 0600 inside a
 * 0700 directory (on Windows the installer restricts the folder ACL to SYSTEM and Administrators).
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { DriverConfig } from './drivers';
import type { Platform } from './drivers/types';

export interface HostConfig {
  server: string;
  hostId: string;
  orgId?: string;
  token: string;
  platform: Platform;
  name: string;
  driver: DriverConfig;
  registeredAt: string;
}

export function defaultConfigPath(): string {
  if (process.env.PC_HOST_CONFIG) return process.env.PC_HOST_CONFIG;
  if (process.platform === 'win32') {
    return path.join(process.env.ProgramData ?? 'C:\\ProgramData', 'PrivateCompute', 'pc-host.json');
  }
  if (typeof process.getuid === 'function' && process.getuid() === 0) return '/etc/pc-host/config.json';
  return path.join(os.homedir(), '.config', 'pc-host', 'config.json');
}

export function statusPathFor(configPath: string): string {
  return path.join(path.dirname(configPath), 'status.json');
}

export async function saveConfig(file: string, cfg: HostConfig): Promise<void> {
  const dir = path.dirname(file);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
  await fs.chmod(tmp, 0o600); // umask may have widened it
  await fs.rename(tmp, file);
}

export async function loadConfig(file: string): Promise<HostConfig> {
  let raw: string;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(
        `No configuration at ${file}. Register this server first: pc-host register --server <url> --code <code> --platform <platform>`,
      );
    }
    throw e;
  }
  const cfg = JSON.parse(raw) as Partial<HostConfig>;
  for (const k of ['server', 'hostId', 'token', 'platform'] as const) {
    if (!cfg[k]) throw new Error(`Configuration ${file} is missing "${k}"`);
  }
  if (process.platform !== 'win32') {
    const st = await fs.stat(file);
    if (st.mode & 0o077) {
      await fs.chmod(file, 0o600); // self-heal permissions that were widened by hand
    }
  }
  return { name: os.hostname(), driver: {}, registeredAt: '', ...cfg } as HostConfig;
}

/** Turns https://gw.example.com → wss://gw.example.com/v1/agent */
export function agentWsUrl(server: string): string {
  const u = new URL(server);
  u.protocol = u.protocol === 'https:' ? 'wss:' : u.protocol === 'http:' ? 'ws:' : u.protocol;
  u.pathname = `${u.pathname.replace(/\/+$/, '')}/v1/agent`;
  u.search = '';
  u.hash = '';
  return u.toString();
}
