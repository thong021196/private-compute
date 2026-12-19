/**
 * Proxmox VE driver (REST API, API-token auth `PVEAPIToken=user@realm!tokenid=secret`).
 *
 * VM lifecycle: clone template → set cores/memory → grow disk → start → wait for the QEMU
 * guest agent → create the user through the in-guest connector. Asynchronous calls return a
 * UPID which is polled at /nodes/{node}/tasks/{upid}/status until `status=stopped`.
 * Agent actions use the guest agent (file-read/file-write/exec) and `sendkey`.
 */
import {
  type BackupResult,
  type Capacity,
  type InventoryItem,
  MAX_FILE_CONTENT,
  PROVISION_STEPS,
  type ToolName,
} from '@pc/protocol';
import { formEncode, httpRequest } from '../http';
import { type Driver, DriverError, type ProgressFn, sleep, type VmSpec } from './types';

export interface ProxmoxOptions {
  baseUrl: string; // https://pve.example:8006
  node: string;
  tokenId: string; // user@realm!tokenid
  tokenSecret: string;
  storage?: string; // VM disk storage (default local-lvm)
  backupStorage?: string; // vzdump target (default local)
  defaultTemplate?: string; // template vmid used when the job carries none
  namePrefix?: string; // default "pc-"
  ca?: string;
  insecureTls?: boolean;
  pollMs?: number; // task poll interval (default 1000)
  taskTimeoutMs?: number; // default 30 min
  guestAgentTimeoutMs?: number; // default 5 min
  connectorPath?: { linux: string; windows: string };
  /** Disk bus/slot that is grown on resize (default scsi0). */
  disk?: string;
}

type Params = Record<string, string | number | boolean | (string | number)[] | undefined>;

const KEY_MAP: Record<string, string> = {
  ctrl: 'ctrl',
  control: 'ctrl',
  alt: 'alt',
  shift: 'shift',
  meta: 'meta_l',
  win: 'meta_l',
  cmd: 'meta_l',
  super: 'meta_l',
  enter: 'ret',
  return: 'ret',
  esc: 'esc',
  escape: 'esc',
  tab: 'tab',
  space: 'spc',
  backspace: 'backspace',
  delete: 'delete',
  del: 'delete',
  insert: 'insert',
  home: 'home',
  end: 'end',
  pageup: 'pgup',
  pagedown: 'pgdn',
  up: 'up',
  down: 'down',
  left: 'left',
  right: 'right',
};

/** Maps ["ctrl","s"] → "ctrl-s" (qemu key names). */
export function toQemuKeys(keys: string[]): string {
  return keys
    .map((k) => {
      const l = k.toLowerCase();
      if (KEY_MAP[l]) return KEY_MAP[l];
      if (/^[a-z0-9]$/.test(l)) return l;
      if (/^f([1-9]|1[0-2])$/.test(l)) return l;
      throw new DriverError('INVALID', `unsupported key "${k}"`);
    })
    .join('-');
}

/** Parses the node name out of a UPID (UPID:node:pid:pstart:starttime:type:id:user:). */
export function upidNode(upid: string): string | null {
  const parts = upid.split(':');
  return parts[0] === 'UPID' && parts[1] ? parts[1] : null;
}

/** Parses "local-lvm:vm-105-disk-0,size=32G" → 32 (GiB). */
export function parseDiskSizeGb(spec: string | undefined): number | null {
  if (!spec) return null;
  const m = /(?:^|,)size=(\d+(?:\.\d+)?)([KMGT])?/.exec(spec);
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2] ?? 'G';
  const factor = unit === 'T' ? 1024 : unit === 'G' ? 1 : unit === 'M' ? 1 / 1024 : 1 / (1024 * 1024);
  return n * factor;
}

export function dnsName(prefix: string, raw: string): string {
  const slug = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63 - prefix.length);
  return `${prefix}${slug || 'vm'}`.replace(/-+$/g, '');
}

export class ProxmoxDriver implements Driver {
  readonly platform = 'proxmox' as const;
  private readonly o: Required<Omit<ProxmoxOptions, 'ca' | 'defaultTemplate'>> &
    Pick<ProxmoxOptions, 'ca' | 'defaultTemplate'>;
  private ips = new Map<string, string>();
  private osType = new Map<string, string>();

  constructor(opts: ProxmoxOptions) {
    this.o = {
      storage: 'local-lvm',
      backupStorage: 'local',
      namePrefix: 'pc-',
      insecureTls: false,
      pollMs: 1000,
      taskTimeoutMs: 30 * 60_000,
      guestAgentTimeoutMs: 5 * 60_000,
      connectorPath: {
        linux: '/usr/local/bin/pc-connector',
        windows: 'C:\\Program Files\\PrivateCompute\\pc-connector.exe',
      },
      disk: 'scsi0',
      ...opts,
      baseUrl: opts.baseUrl.replace(/\/+$/, ''),
    };
  }

  // ---------- HTTP ----------
  async api<T = unknown>(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, params: Params = {}): Promise<T> {
    const body = method === 'POST' || method === 'PUT' ? formEncode(params) : undefined;
    const qs = method === 'GET' || method === 'DELETE' ? formEncode(params) : '';
    const url = `${this.o.baseUrl}/api2/json${path}${qs ? `?${qs}` : ''}`;
    let res: Awaited<ReturnType<typeof httpRequest>>;
    try {
      res = await httpRequest(url, {
        method,
        body,
        headers: {
          authorization: `PVEAPIToken=${this.o.tokenId}=${this.o.tokenSecret}`,
          accept: 'application/json',
          ...(body !== undefined ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
        },
        ca: this.o.ca,
        rejectUnauthorized: !this.o.insecureTls,
      });
    } catch (e) {
      throw new DriverError('BACKEND', `Proxmox API unreachable: ${(e as Error).message}`);
    }
    let json: { data?: T; errors?: Record<string, string>; message?: string } = {};
    try {
      json = res.body ? JSON.parse(res.body) : {};
    } catch {
      /* non-JSON error page */
    }
    if (res.status === 401) throw new DriverError('DENIED', 'Proxmox rejected the API token');
    if (res.status >= 400) {
      const detail = json.errors
        ? Object.entries(json.errors)
            .map(([k, v]) => `${k}: ${v}`)
            .join('; ')
        : json.message;
      const missing = res.status === 404 || /does not exist|no such (vm|guest)/i.test(detail ?? '');
      throw new DriverError(
        missing ? 'NOT_FOUND' : 'BACKEND',
        `Proxmox ${method} ${path} failed (${res.status})${detail ? `: ${detail}` : ''}`,
      );
    }
    return json.data as T;
  }

  private nodePath(suffix = '') {
    return `/nodes/${encodeURIComponent(this.o.node)}${suffix}`;
  }

  private vmPath(vmid: string, suffix = '') {
    if (!/^\d{1,9}$/.test(vmid)) throw new DriverError('INVALID', `invalid Proxmox vmid "${vmid}"`);
    return this.nodePath(`/qemu/${vmid}${suffix}`);
  }

  /** Waits for a UPID task to finish; throws with the task exit status on failure. */
  async waitTask(upid: unknown, timeoutMs = this.o.taskTimeoutMs): Promise<void> {
    if (typeof upid !== 'string' || !upid.startsWith('UPID:')) return; // synchronous call
    const node = upidNode(upid) ?? this.o.node;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const st = await this.api<{ status: string; exitstatus?: string }>(
        'GET',
        `/nodes/${encodeURIComponent(node)}/tasks/${encodeURIComponent(upid)}/status`,
      );
      if (st.status === 'stopped') {
        if (st.exitstatus === 'OK' || st.exitstatus?.startsWith('WARNINGS')) return;
        throw new DriverError('BACKEND', `Proxmox task failed: ${st.exitstatus ?? 'unknown error'}`);
      }
      if (Date.now() > deadline) throw new DriverError('TIMEOUT', 'Proxmox task timed out');
      await sleep(this.o.pollMs);
    }
  }

  // ---------- host ----------
  async describeOs(): Promise<string> {
    const v = await this.api<{ version: string }>('GET', '/version');
    return `Proxmox VE ${v.version}`;
  }

  private async nodeStatus() {
    return this.api<{ cpu: number; cpuinfo: { cpus: number }; memory: { total: number; used: number } }>(
      'GET',
      this.nodePath('/status'),
    );
  }

  async capacity(): Promise<Capacity> {
    const [node, storage] = await Promise.all([
      this.nodeStatus(),
      this.api<{ total: number; used: number }>(
        'GET',
        this.nodePath(`/storage/${encodeURIComponent(this.o.storage)}/status`),
      ),
    ]);
    const GiB = 1024 ** 3;
    return {
      cpuCores: node.cpuinfo.cpus,
      ramMb: Math.floor(node.memory.total / 1024 / 1024),
      diskGb: Math.floor(storage.total / GiB),
      diskUsedGb: Math.ceil(storage.used / GiB),
    };
  }

  async cpuPct(): Promise<number> {
    const node = await this.nodeStatus();
    return Math.max(0, Math.min(100, Math.round(node.cpu * 1000) / 10));
  }

  async inventory(): Promise<InventoryItem[]> {
    const list = await this.api<{ vmid: number; name?: string; status: string; template?: number }[]>(
      'GET',
      this.nodePath('/qemu'),
    );
    return list
      .filter((v) => !v.template && (v.name ?? '').startsWith(this.o.namePrefix))
      .map((v) => {
        const ref = String(v.vmid);
        const ip = this.ips.get(ref);
        return { externalRef: ref, status: v.status === 'running' ? 'running' : 'stopped', ...(ip ? { ip } : {}) };
      });
  }

  // ---------- lifecycle ----------
  private async vmStatus(vmid: string) {
    return this.api<{ status: string }>('GET', this.vmPath(vmid, '/status/current'));
  }

  private async growDisk(vmid: string, diskGb: number) {
    const cfg = await this.api<Record<string, string | number>>('GET', this.vmPath(vmid, '/config'));
    const current = parseDiskSizeGb(String(cfg[this.o.disk] ?? ''));
    if (current !== null && diskGb < current) throw new DriverError('INVALID', 'disks can only grow');
    if (current === null || diskGb > current) {
      await this.waitTask(
        await this.api('PUT', this.vmPath(vmid, '/resize'), { disk: this.o.disk, size: `${diskGb}G` }),
      );
    }
  }

  async createVm(spec: VmSpec, onProgress: ProgressFn) {
    const [reserve, disk, boot, user] = PROVISION_STEPS;
    const template = spec.templateRef && /^\d+$/.test(spec.templateRef) ? spec.templateRef : this.o.defaultTemplate;
    if (!template) throw new DriverError('INVALID', 'no Proxmox template configured for this machine');

    onProgress(reserve.key, reserve.progress);
    const cap = await this.capacity();
    const node = await this.nodeStatus();
    const freeRamMb = Math.floor((node.memory.total - node.memory.used) / 1024 / 1024);
    if (spec.ramMb > freeRamMb || spec.diskGb > cap.diskGb - cap.diskUsedGb) {
      throw new DriverError('CAPACITY', 'not enough RAM or disk on this server');
    }

    onProgress(disk.key, disk.progress);
    const vmid = String(await this.api<string | number>('GET', '/cluster/nextid'));
    const name = dnsName(this.o.namePrefix, spec.machineId ?? spec.name);
    await this.waitTask(
      await this.api('POST', this.vmPath(template, '/clone'), {
        newid: vmid,
        name,
        full: 1,
        storage: this.o.storage,
        description: `Private Compute machine ${spec.machineId ?? ''}`.trim(),
      }),
    );
    try {
      await this.waitTask(
        await this.api('POST', this.vmPath(vmid, '/config'), { cores: spec.vcpu, memory: spec.ramMb }),
      );
      await this.growDisk(vmid, spec.diskGb);

      onProgress(boot.key, boot.progress);
      await this.waitTask(await this.api('POST', this.vmPath(vmid, '/status/start')));
      await this.waitForGuestAgent(vmid);
      const ip = await this.guestIp(vmid);
      if (ip) this.ips.set(vmid, ip);

      onProgress(user.key, user.progress);
      if (spec.userEmail) {
        const res = await this.exec(vmid, [
          await this.connector(vmid),
          'add-user',
          '--email',
          spec.userEmail,
          '--name',
          spec.userName ?? spec.userEmail,
        ]);
        if (res.exitCode !== 0)
          throw new DriverError('BACKEND', `could not create the user account: ${res.stderr.trim()}`);
      }
      return { externalRef: vmid, ...(ip ? { ip } : {}) };
    } catch (e) {
      await this.delete(vmid).catch(() => undefined); // best-effort cleanup of the half-created VM
      throw e;
    }
  }

  async waitForGuestAgent(vmid: string): Promise<void> {
    const deadline = Date.now() + this.o.guestAgentTimeoutMs;
    for (;;) {
      try {
        await this.api('POST', this.vmPath(vmid, '/agent/ping'));
        return;
      } catch (e) {
        if (Date.now() > deadline) throw new DriverError('TIMEOUT', 'the machine did not report back (guest agent)');
        if (e instanceof DriverError && e.code === 'DENIED') throw e;
      }
      await sleep(this.o.pollMs);
    }
  }

  private async guestIp(vmid: string): Promise<string | null> {
    try {
      const r = await this.api<{
        result: { name: string; 'ip-addresses'?: { 'ip-address': string; 'ip-address-type': string }[] }[];
      }>('GET', this.vmPath(vmid, '/agent/network-get-interfaces'));
      for (const nic of r.result ?? []) {
        if (nic.name === 'lo' || /loopback/i.test(nic.name)) continue;
        const v4 = nic['ip-addresses']?.find(
          (a) => a['ip-address-type'] === 'ipv4' && !a['ip-address'].startsWith('127.'),
        );
        if (v4) return v4['ip-address'];
      }
    } catch {
      /* agent without network info */
    }
    return null;
  }

  async start(ref: string) {
    await this.waitTask(await this.api('POST', this.vmPath(ref, '/status/start')));
  }

  async stop(ref: string) {
    await this.waitTask(await this.api('POST', this.vmPath(ref, '/status/shutdown'), { timeout: 120, forceStop: 1 }));
  }

  async restart(ref: string) {
    await this.waitTask(await this.api('POST', this.vmPath(ref, '/status/reboot'), { timeout: 120 }));
  }

  async resize(ref: string, size: { vcpu: number; ramMb: number; diskGb: number }) {
    const wasRunning = (await this.vmStatus(ref)).status === 'running';
    if (wasRunning) await this.stop(ref);
    await this.waitTask(await this.api('POST', this.vmPath(ref, '/config'), { cores: size.vcpu, memory: size.ramMb }));
    await this.growDisk(ref, size.diskGb);
    if (wasRunning) await this.start(ref);
  }

  async delete(ref: string) {
    const st = await this.vmStatus(ref).catch((e) => {
      if (e instanceof DriverError && e.code === 'NOT_FOUND') return null;
      throw e;
    });
    if (!st) return; // already gone
    if (st.status === 'running') await this.waitTask(await this.api('POST', this.vmPath(ref, '/status/stop')));
    await this.waitTask(await this.api('DELETE', this.vmPath(ref), { purge: 1, 'destroy-unreferenced-disks': 1 }));
    this.ips.delete(ref);
  }

  async backup(ref: string, opts: { offsite: boolean }): Promise<BackupResult> {
    this.vmPath(ref); // validates vmid
    await this.waitTask(
      await this.api('POST', this.nodePath('/vzdump'), {
        vmid: ref,
        storage: this.o.backupStorage,
        mode: 'snapshot',
        compress: 'zstd',
        'notes-template': `Private Compute {{guestname}}${opts.offsite ? ' (offsite)' : ''}`,
      }),
    );
    const content = await this.api<{ volid: string; size: number; ctime: number; vmid?: number }[]>(
      'GET',
      this.nodePath(`/storage/${encodeURIComponent(this.o.backupStorage)}/content`),
      { content: 'backup', vmid: ref },
    );
    const newest = content.filter((c) => String(c.vmid ?? ref) === ref).sort((a, b) => b.ctime - a.ctime)[0];
    if (!newest) throw new DriverError('BACKEND', 'backup finished but no archive was found');
    return { sizeBytes: newest.size, location: newest.volid };
  }

  // ---------- guest agent ----------
  private async isWindows(vmid: string): Promise<boolean> {
    let t = this.osType.get(vmid);
    if (!t) {
      const cfg = await this.api<{ ostype?: string }>('GET', this.vmPath(vmid, '/config'));
      t = cfg.ostype ?? 'l26';
      this.osType.set(vmid, t);
    }
    return /^(win|w2k)/.test(t);
  }

  private async connector(vmid: string) {
    return (await this.isWindows(vmid)) ? this.o.connectorPath.windows : this.o.connectorPath.linux;
  }

  async exec(
    vmid: string,
    command: string[],
    opts: { input?: string; timeoutMs?: number } = {},
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const { pid } = await this.api<{ pid: number }>('POST', this.vmPath(vmid, '/agent/exec'), {
      command,
      'input-data': opts.input,
    });
    const deadline = Date.now() + (opts.timeoutMs ?? 30_000);
    for (;;) {
      const st = await this.api<{
        exited: number | boolean;
        exitcode?: number;
        'out-data'?: string;
        'err-data'?: string;
      }>('GET', this.vmPath(vmid, '/agent/exec-status'), { pid });
      if (st.exited === 1 || st.exited === true) {
        return { exitCode: st.exitcode ?? 0, stdout: st['out-data'] ?? '', stderr: st['err-data'] ?? '' };
      }
      if (Date.now() > deadline) throw new DriverError('TIMEOUT', 'command timed out');
      await sleep(Math.min(this.o.pollMs, 250));
    }
  }

  async action(ref: string, tool: ToolName, args: Record<string, unknown>): Promise<unknown> {
    const st = await this.vmStatus(ref);
    if (st.status !== 'running') throw new DriverError('NOT_RUNNING', 'machine is not running');
    const win = await this.isWindows(ref);
    const conn = win ? this.o.connectorPath.windows : this.o.connectorPath.linux;
    const run = async (cmd: string[], input?: string, timeoutMs?: number) => {
      const r = await this.exec(ref, cmd, { input, timeoutMs });
      if (r.exitCode !== 0) throw new DriverError('BACKEND', r.stderr.trim() || `exit code ${r.exitCode}`);
      return r.stdout;
    };
    switch (tool) {
      case 'screenshot': {
        const b64 = (await run([conn, 'screenshot', '--format', 'png-base64'])).trim();
        return { mimeType: 'image/png', data: b64 };
      }
      case 'click':
        await run([
          conn,
          'click',
          String(args.x),
          String(args.y),
          String(args.button ?? 'left'),
          args.double ? '2' : '1',
        ]);
        return { clicked: { x: args.x, y: args.y, button: args.button ?? 'left' } };
      case 'type_text':
        await run([conn, 'type', '--stdin'], String(args.text));
        return { typed: String(args.text).length };
      case 'press_keys': {
        const key = toQemuKeys(args.keys as string[]);
        await this.api('PUT', this.vmPath(ref, '/sendkey'), { key });
        return { pressed: args.keys };
      }
      case 'list_files': {
        const p = String(args.path);
        const out = await run(
          win ? [conn, 'list', p] : ['find', p, '-mindepth', '1', '-maxdepth', '1', '-printf', '%y\\t%s\\t%T@\\t%f\\n'],
        );
        if (win) return { path: p, entries: JSON.parse(out || '[]') };
        const entries = out
          .split('\n')
          .filter(Boolean)
          .map((line) => {
            const [t, size, mtime, ...name] = line.split('\t');
            return {
              name: name.join('\t'),
              type: t === 'd' ? 'dir' : t === 'f' ? 'file' : 'other',
              size: Number(size) || 0,
              modifiedAt: new Date(Number(mtime) * 1000).toISOString(),
            };
          })
          .sort((a, b) => a.name.localeCompare(b.name));
        return { path: p, entries };
      }
      case 'read_file': {
        const r = await this.api<{ content: string; truncated?: number | boolean }>(
          'GET',
          this.vmPath(ref, '/agent/file-read'),
          {
            file: String(args.path),
          },
        );
        if (r.truncated || Buffer.byteLength(r.content) > MAX_FILE_CONTENT) {
          throw new DriverError('INVALID', 'file is larger than 1 MiB');
        }
        return { path: args.path, content: r.content, size: Buffer.byteLength(r.content) };
      }
      case 'write_file': {
        const content = String(args.content);
        if (Buffer.byteLength(content) > 60 * 1024) {
          // The guest agent caps file-write at 60 KiB per call: stream larger files through the connector.
          await run([conn, 'write', String(args.path)], content, 60_000);
        } else {
          await this.api('POST', this.vmPath(ref, '/agent/file-write'), { file: String(args.path), content });
        }
        return { path: args.path, bytes: Buffer.byteLength(content) };
      }
      case 'move_to_trash':
        await run(win ? [conn, 'trash', String(args.path)] : ['gio', 'trash', '--', String(args.path)]);
        return { path: args.path, trashed: true };
      case 'run_command': {
        const cmd = win ? ['cmd.exe', '/d', '/c', String(args.command)] : ['/bin/sh', '-c', String(args.command)];
        return this.exec(ref, cmd, { timeoutMs: (Number(args.timeoutSec) || 30) * 1000 });
      }
      case 'open_url':
        await run(
          win ? ['rundll32.exe', 'url.dll,FileProtocolHandler', String(args.url)] : ['xdg-open', String(args.url)],
        );
        return { opened: args.url };
      default:
        throw new DriverError('UNSUPPORTED', `unknown tool ${String(tool)}`);
    }
  }
}
