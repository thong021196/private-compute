/**
 * "This PC" driver: the agent runs on one computer (Windows Pro or higher, or an Ubuntu/Debian desktop) and shares
 * exactly that computer. It reports the hardware, carries the screen and, on Ubuntu, passes an AI agent's actions to the
 * person's own account (desktop/). The computer is reached on loopback, so its remote desktop port never has to be open on the network.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import {
  type BackupRepository,
  type BackupResult,
  type Capacity,
  type InventoryItem,
  RDP_PORT,
  type RestoreFileResult,
  type ToolName,
} from '@pc/protocol';
import { askDesktop } from '../desktop/socket';
import { type Driver, DriverError } from './types';

/** Must match PC_REF in @pc/core (services/hosts.ts). */
export const THIS_PC = 'this-pc';

export interface PcOptions {
  /** Port of the local remote desktop service (default 3389). */
  rdpPort?: number;
}

const GB = 1024 ** 3;
const unsupported = async (): Promise<never> => {
  throw new DriverError('UNSUPPORTED', 'An office PC is managed on site: this is not available for it.');
};

function cpuTimes() {
  let idle = 0;
  let total = 0;
  for (const c of os.cpus()) {
    idle += c.times.idle;
    total += c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq;
  }
  return { idle, total };
}

export class PcDriver implements Driver {
  readonly platform = 'pc' as const;
  private last = cpuTimes();
  private rdpPort: number | null;

  constructor(opts: PcOptions = {}) {
    this.rdpPort = opts.rdpPort ?? null;
  }

  async describeOs(): Promise<string> {
    if (process.platform === 'win32') return os.version(); // "Windows 11 Pro"
    const release = await fs.readFile('/etc/os-release', 'utf8').catch(() => '');
    return /^PRETTY_NAME="?([^"\n]+)/m.exec(release)?.[1] ?? `${os.type()} ${os.release()}`; // "Ubuntu 24.04.5 LTS"
  }

  async capacity(): Promise<Capacity> {
    const st = await fs
      .statfs(process.platform === 'win32' ? `${process.env.SystemDrive ?? 'C:'}\\` : '/')
      .catch(() => null);
    const diskGb = st ? Math.max(1, Math.round((st.blocks * st.bsize) / GB)) : 1;
    return {
      cpuCores: Math.max(1, os.cpus().length),
      ramMb: Math.max(256, Math.round(os.totalmem() / 1024 ** 2)),
      diskGb,
      diskUsedGb: st ? Math.min(diskGb, Math.round(((st.blocks - st.bfree) * st.bsize) / GB)) : 0,
    };
  }

  async cpuPct(): Promise<number> {
    const now = cpuTimes();
    const total = now.total - this.last.total;
    const idle = now.idle - this.last.idle;
    this.last = now;
    return total > 0 ? Math.max(0, Math.min(100, Math.round((1 - idle / total) * 100))) : 0;
  }

  async inventory(): Promise<InventoryItem[]> {
    return [{ externalRef: THIS_PC, status: 'running' }];
  }

  async templates() {
    return [];
  }

  /** IT departments sometimes move RDP to another port: read it from the registry, once. */
  private async localRdpPort(): Promise<number> {
    if (this.rdpPort) return this.rdpPort;
    let port = RDP_PORT;
    if (process.platform === 'win32') {
      const out = await new Promise<string>((resolve) =>
        execFile(
          'reg.exe',
          [
            'query',
            'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Terminal Server\\WinStations\\RDP-Tcp',
            '/v',
            'PortNumber',
          ],
          { windowsHide: true, timeout: 5000 },
          (_e, stdout) => resolve(String(stdout ?? '')),
        ),
      );
      const n = Number.parseInt(/PortNumber\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(out)?.[1] ?? '', 16);
      if (n > 0 && n < 65536) port = n;
    }
    this.rdpPort = port;
    return port;
  }

  async desktopTarget(ref: string) {
    if (ref !== THIS_PC) throw new DriverError('NOT_FOUND', 'This agent only shares the computer it runs on.');
    return { host: '127.0.0.1', port: await this.localRdpPort() };
  }

  async action(ref: string, tool: ToolName, args: Record<string, unknown>) {
    if (ref !== THIS_PC) throw new DriverError('NOT_FOUND', 'This agent only shares the computer it runs on.');
    if (process.platform !== 'linux')
      throw new DriverError('UNSUPPORTED', 'AI agents can use Ubuntu computers, not Windows PCs yet.');
    return askDesktop({ do: 'action', tool, args });
  }

  /** The files of the person who uses this computer. */
  async backup(_ref: string, repository?: BackupRepository) {
    if (!repository) return unsupported();
    return (await askDesktop({ do: 'backup', repository })) as BackupResult;
  }

  async restoreFile(
    _ref: string,
    { repository, ...input }: { location: string; path: string; folderName: string; repository?: BackupRepository },
  ) {
    if (!repository) return unsupported();
    return (await askDesktop({ do: 'restore', repository, ...input })) as RestoreFileResult;
  }

  createVm = unsupported;
  start = unsupported;
  stop = unsupported;
  restart = unsupported;
  resize = unsupported;
  delete = unsupported;
  listBackupFiles = unsupported;
  restoreVm = unsupported;
}
