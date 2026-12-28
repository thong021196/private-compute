/**
 * Proxmox VE driver (REST API, API-token auth `PVEAPIToken=user@realm!tokenid=secret`).
 *
 * VM lifecycle: clone template → set cores/memory → grow disk → start → wait for the QEMU
 * guest agent → set the account's password. Asynchronous calls return a
 * UPID which is polled at /nodes/{node}/tasks/{upid}/status until `status=stopped`.
 * Inside Ubuntu computers `pc-host guest` does the work (see install-host-agent.sh --template); on Windows, PowerShell.
 */
import { randomBytes } from 'node:crypto';
import {
  type BackupEntry,
  type BackupListResult,
  type BackupResult,
  type Capacity,
  type InventoryItem,
  PROVISION_STEPS,
  RDP_PORT,
  RESTORE_STEPS,
  type RestoreFileResult,
  type RestoreVmResult,
  type TemplateItem,
  type ToolName,
} from '@pc/protocol';
import type { GuestRequest } from '../desktop/guest';
import { openAnswer } from '../desktop/socket';
import { formEncode, httpRequest } from '../http';
import {
  type Driver,
  DriverError,
  type GuestAccount,
  type ProgressFn,
  type RestoreVmInput,
  sleep,
  type VmSpec,
} from './types';
import { windowsAccountScript, windowsUnpackScript } from './windows-guest';

export interface ProxmoxOptions {
  baseUrl: string; // https://pve.example:8006
  node: string;
  tokenId: string; // user@realm!tokenid
  tokenSecret: string;
  storage?: string; // VM disk storage (default local-lvm)
  backupStorage?: string; // vzdump target (default local)
  namePrefix?: string; // default "pc-"
  ca?: string;
  insecureTls?: boolean;
  pollMs?: number; // task poll interval (default 1000)
  taskTimeoutMs?: number; // default 30 min
  guestAgentTimeoutMs?: number; // default 5 min
  /** Disk bus/slot that is grown on resize (default scsi0). */
  disk?: string;
  /** Largest single-file/folder restore streamed into a guest (default 64 MiB; restore the machine for more). */
  maxFileRestoreBytes?: number;
}

type Params = Record<string, string | number | boolean | (string | number)[] | undefined>;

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

/** Storage id of a volume id ("pbs:backup/vm/101/2026-12-18T16:04:00Z" → "pbs"). */
export function volumeStorage(volid: string): string {
  const i = volid.indexOf(':');
  const storage = i > 0 ? volid.slice(0, i) : '';
  if (!/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(storage)) throw new DriverError('NOT_FOUND', 'unknown backup volume');
  return storage;
}

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
const PVE_TYPE: Record<string, BackupEntry['type']> = { d: 'dir', v: 'dir', f: 'file' };
const NOT_PBS_RE =
  /not .*proxmox backup server|not a pbs|file.restore.*(not|un)supported|no such (method|path)|not implemented/i;

/** The guest agent accepts 64 KiB of input per command. */
const CHUNK = 60_000;
const GUEST = '/usr/local/bin/pc-host';

/** "/drive-scsi0.img.fidx/part/1/home/pc/a.txt" → "/home/pc/a.txt" on the disk that holds it. */
export function guestPathOf(p: string): string {
  const m = /^\/[^/]+\.fidx\/(?:part\/\d+|lvm\/[^/]+\/[^/]+|zpool\/[^/]+|raw)(\/.+)$/.exec(p);
  if (!m) throw new DriverError('INVALID', 'pick a file or a folder inside the backup');
  return m[1] as string;
}

const OS_NAME: Record<string, string> = { win11: 'Windows 11', win10: 'Windows 10', l26: 'Ubuntu' };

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
  private readonly o: Required<Omit<ProxmoxOptions, 'ca'>> & Pick<ProxmoxOptions, 'ca'>;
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
      disk: 'scsi0',
      maxFileRestoreBytes: 64 * 1024 * 1024,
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
    if (res.status === 401) throw new DriverError('DENIED', 'Proxmox rejected the API token', 'AUTH_FAILED');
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

  /** Every Proxmox template that has the guest agent switched on: without it a new computer cannot be set up. */
  async templates(): Promise<TemplateItem[]> {
    const list = await this.api<{ vmid: number; template?: number }[]>('GET', this.nodePath('/qemu'));
    const found: TemplateItem[] = [];
    for (const { vmid, template } of list) {
      if (!template) continue;
      const cfg = await this.api<{ name?: string; ostype?: string; agent?: string | number; description?: string }>(
        'GET',
        this.vmPath(String(vmid), '/config'),
      );
      if (!/^(1|enabled=1)/.test(String(cfg.agent ?? ''))) continue;
      const ostype = cfg.ostype ?? 'l26';
      found.push({
        ref: String(vmid),
        name: (cfg.name ?? `Template ${vmid}`).slice(0, 100),
        os: OS_NAME[ostype] ?? (/^w/.test(ostype) ? 'Windows' : 'Linux'),
        apps: (cfg.description ?? '').trim().split('\n')[0]?.slice(0, 200) ?? '',
      });
    }
    return found;
  }

  async desktopTarget(ref: string) {
    const st = await this.vmStatus(ref);
    if (st.status !== 'running') throw new DriverError('NOT_RUNNING', 'The computer is not running.');
    const ip = await this.guestIp(ref); // live: the address can change while the agent runs
    if (!ip) throw new DriverError('TIMEOUT', 'The computer has no network address yet. It may still be starting.');
    this.ips.set(ref, ip);
    return { host: ip, port: RDP_PORT };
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
    const template = spec.templateRef ?? '';
    if (!/^\d+$/.test(template)) throw new DriverError('INVALID', 'this template has no VM number', 'TEMPLATE_MISSING');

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
    try {
      await this.waitTask(
        await this.api('POST', this.vmPath(template, '/clone'), {
          newid: vmid,
          name,
          full: 1,
          storage: this.o.storage,
          description: `compute.kong.ltd machine ${spec.machineId ?? ''}`.trim(),
        }),
      );
    } catch (e) {
      if (e instanceof DriverError && e.code === 'NOT_FOUND')
        throw new DriverError(
          'NOT_FOUND',
          `the template ${template} does not exist on this server`,
          'TEMPLATE_MISSING',
        );
      throw e;
    }
    try {
      await this.waitTask(
        await this.api('POST', this.vmPath(vmid, '/config'), { cores: spec.vcpu, memory: spec.ramMb }),
      );
      await this.growDisk(vmid, spec.diskGb);

      onProgress(boot.key, boot.progress);
      await this.waitTask(await this.api('POST', this.vmPath(vmid, '/status/start')));
      const ip = await this.waitForBoot(vmid);

      onProgress(user.key, user.progress);
      if (spec.account) await this.setAccount(vmid, spec.account);
      return { externalRef: vmid, ip };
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
        if (e instanceof DriverError && (e.code === 'DENIED' || e.errorCode === 'AUTH_FAILED')) throw e;
      }
      await sleep(this.o.pollMs);
    }
  }

  /** Until the computer can be opened: its guest agent answers and it has an address. */
  private async waitForBoot(vmid: string): Promise<string> {
    await this.waitForGuestAgent(vmid);
    const deadline = Date.now() + this.o.guestAgentTimeoutMs;
    for (;;) {
      const ip = await this.guestIp(vmid);
      if (ip) {
        this.ips.set(vmid, ip);
        return ip;
      }
      if (Date.now() > deadline)
        throw new DriverError('TIMEOUT', 'the machine got no network address (is there a DHCP server on its network?)');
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

  async backup(ref: string): Promise<BackupResult> {
    this.vmPath(ref); // validates vmid
    await this.waitTask(
      await this.api('POST', this.nodePath('/vzdump'), {
        vmid: ref,
        storage: this.o.backupStorage,
        mode: 'snapshot',
        compress: 'zstd',
        'notes-template': 'compute.kong.ltd {{guestname}}',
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

  // ---------- restore ----------
  /**
   * Lists a folder of a backup through the PVE file-restore API (Proxmox Backup Server storages). Paths are PVE's own
   * archive paths (e.g. /drive-scsi0.img.fidx/part/2/Users/lan); vzdump archives on plain storages cannot be
   * browsed file by file (UNSUPPORTED → restore the whole machine as a copy instead).
   */
  async listBackupFiles(_ref: string, q: { location: string; path: string }): Promise<BackupListResult> {
    const storage = volumeStorage(q.location);
    const filepath = !q.path || q.path === '\\' ? '/' : q.path;
    let list: {
      filepath: string;
      text: string;
      type: string;
      leaf?: number | boolean;
      size?: number;
      mtime?: number;
    }[];
    try {
      list = await this.api('GET', this.nodePath(`/storage/${encodeURIComponent(storage)}/file-restore/list`), {
        volume: q.location,
        filepath: b64(filepath),
      });
    } catch (e) {
      throw this.fileRestoreError(e);
    }
    return {
      path: filepath,
      entries: (list ?? []).map((e) => ({
        name: e.text,
        path: Buffer.from(e.filepath, 'base64').toString('utf8'),
        type: PVE_TYPE[e.type] ?? 'other',
        size: Number(e.size) || 0,
        modifiedAt: e.mtime ? new Date(e.mtime * 1000).toISOString() : null,
      })),
    };
  }

  private fileRestoreError(e: unknown): unknown {
    if (e instanceof DriverError && (e.code === 'BACKEND' || e.code === 'NOT_FOUND') && NOT_PBS_RE.test(e.message)) {
      return new DriverError(
        'UNSUPPORTED',
        'single-file restore needs a Proxmox Backup Server storage; restore the whole machine instead',
      );
    }
    return e;
  }

  /** Downloads an archive (tar) of a file or folder from the backup — binary, not a JSON envelope. */
  async downloadFromBackup(location: string, filepath: string): Promise<Buffer> {
    const storage = volumeStorage(location);
    const qs = formEncode({ volume: location, filepath: b64(filepath), tar: 1 });
    const url = `${this.o.baseUrl}/api2/json${this.nodePath(`/storage/${encodeURIComponent(storage)}/file-restore/download`)}?${qs}`;
    let res: Awaited<ReturnType<typeof httpRequest>>;
    try {
      res = await httpRequest(url, {
        headers: { authorization: `PVEAPIToken=${this.o.tokenId}=${this.o.tokenSecret}` },
        ca: this.o.ca,
        rejectUnauthorized: !this.o.insecureTls,
        maxBytes: this.o.maxFileRestoreBytes,
        timeoutMs: 10 * 60_000,
      });
    } catch (e) {
      if (/too large/.test((e as Error).message))
        throw new DriverError('INVALID', 'this item is too large to restore as a file; restore the whole machine');
      throw new DriverError('BACKEND', `Proxmox API unreachable: ${(e as Error).message}`);
    }
    if (res.status === 401) throw new DriverError('DENIED', 'Proxmox rejected the API token', 'AUTH_FAILED');
    if (res.status >= 400) {
      let msg = '';
      try {
        msg = (JSON.parse(res.body) as { message?: string }).message ?? '';
      } catch {
        /* binary or empty */
      }
      throw this.fileRestoreError(
        new DriverError(
          res.status === 404 ? 'NOT_FOUND' : 'BACKEND',
          `file-restore download failed (${res.status}) ${msg}`.trim(),
        ),
      );
    }
    return res.raw;
  }

  /**
   * Restores a file or folder into the running guest: the archive is copied in through the guest agent and unpacked
   * into "<folderName>" (or "<folderName> (2)" …) next to the original; nothing is overwritten.
   */
  async restoreFile(
    ref: string,
    input: { location: string; path: string; folderName: string },
    onProgress: ProgressFn,
  ): Promise<RestoreFileResult> {
    const st = await this.vmStatus(ref);
    if (st.status !== 'running') throw new DriverError('NOT_RUNNING', 'machine is not running');
    onProgress(RESTORE_STEPS.opening_backup, 15);
    const archive = await this.downloadFromBackup(input.location, input.path);
    onProgress(RESTORE_STEPS.copying_files, 40);
    const archive64 = archive.toString('base64');
    const sent = (share: number) => onProgress(RESTORE_STEPS.copying_files, 40 + Math.round(share * 45));
    const guestPath = guestPathOf(input.path);
    if (!(await this.isWindows(ref))) {
      const file = await this.upload(ref, archive64, sent);
      return (await this.askGuest(
        ref,
        { do: 'unpack', file, path: guestPath, folderName: input.folderName },
        10 * 60_000,
      )) as RestoreFileResult;
    }
    const file = `C:\\Windows\\Temp\\pc-${randomBytes(8).toString('hex')}`;
    for (let at = 0; at < archive64.length; at += CHUNK) {
      await this.powershell(
        ref,
        `[IO.File]::AppendAllText('${file}', [Console]::In.ReadToEnd())`,
        archive64.slice(at, at + CHUNK),
      );
      sent(Math.min(1, (at + CHUNK) / archive64.length));
    }
    const answer = await this.powershell(
      ref,
      windowsUnpackScript,
      b64(JSON.stringify({ file, path: guestPath, folderName: input.folderName })),
      10 * 60_000,
    );
    return JSON.parse(Buffer.from(answer, 'base64').toString('utf8')) as RestoreFileResult;
  }

  /**
   * Whole-machine restore from a vzdump/PBS archive with `POST /nodes/{node}/qemu` (archive=<volid>):
   * in place → stop, restore over the same vmid (force=1), start; copy → next free vmid with unique=1 (new MAC),
   * named like provisioned machines so inventory finds it, then start.
   */
  async restoreVm(input: RestoreVmInput, onProgress: ProgressFn): Promise<RestoreVmResult> {
    onProgress(RESTORE_STEPS.opening_backup, 10);
    volumeStorage(input.location);
    if (input.mode === 'in_place') {
      const vmid = input.sourceRef;
      const st = await this.vmStatus(vmid);
      onProgress(RESTORE_STEPS.stopping, 20);
      if (st.status === 'running') await this.waitTask(await this.api('POST', this.vmPath(vmid, '/status/stop')));
      onProgress(RESTORE_STEPS.replacing_disk, 45);
      await this.waitTask(
        await this.api('POST', this.nodePath('/qemu'), {
          vmid,
          archive: input.location,
          storage: this.o.storage,
          force: 1,
        }),
      );
      onProgress(RESTORE_STEPS.starting, 85);
      await this.start(vmid);
      const ip = await this.waitForBoot(vmid);
      this.osType.delete(vmid);
      return { externalRef: vmid, ...(ip ? { ip } : {}) };
    }
    onProgress(RESTORE_STEPS.creating_copy, 30);
    const cap = await this.capacity();
    const node = await this.nodeStatus();
    const freeRamMb = Math.floor((node.memory.total - node.memory.used) / 1024 / 1024);
    if (input.ramMb > freeRamMb || input.diskGb > cap.diskGb - cap.diskUsedGb) {
      throw new DriverError('CAPACITY', 'not enough RAM or disk on this server');
    }
    const vmid = String(await this.api<string | number>('GET', '/cluster/nextid'));
    await this.waitTask(
      await this.api('POST', this.nodePath('/qemu'), {
        vmid,
        archive: input.location,
        storage: this.o.storage,
        unique: 1,
      }),
    );
    try {
      await this.waitTask(
        await this.api('POST', this.vmPath(vmid, '/config'), {
          name: dnsName(this.o.namePrefix, input.machineId ?? input.name),
          cores: input.vcpu,
          memory: input.ramMb,
          description: `compute.kong.ltd machine ${input.machineId ?? ''} (restored from backup)`.trim(),
        }),
      );
      onProgress(RESTORE_STEPS.starting, 85);
      await this.start(vmid);
      const ip = await this.waitForBoot(vmid);
      return { externalRef: vmid, ip };
    } catch (e) {
      await this.delete(vmid).catch(() => undefined);
      throw e;
    }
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

  /**
   * Asks the Private Compute service inside an Ubuntu computer (`pc-host guest`, which the template contains). Requests
   * and answers are base64: the guest agent interface is only reliable for ASCII, and takes 64 KiB at a time.
   */
  private async askGuest(ref: string, request: GuestRequest, timeoutMs = 60_000): Promise<unknown> {
    const input = b64(JSON.stringify(request));
    let r: Awaited<ReturnType<typeof this.exec>>;
    if (input.length <= CHUNK) r = await this.exec(ref, [GUEST, 'guest'], { input, timeoutMs });
    else {
      const file = await this.upload(ref, input);
      r = await this.exec(ref, ['/bin/sh', '-c', `${GUEST} guest <"$0"; rc=$?; rm -f "$0"; exit $rc`, file], {
        timeoutMs,
      });
    }
    if (r.exitCode === 127) throw new DriverError('UNSUPPORTED', 'this computer was not made from an Ubuntu template');
    if (r.exitCode !== 0) throw new DriverError('BACKEND', r.stderr.trim().slice(0, 300) || `exit code ${r.exitCode}`);
    return openAnswer(Buffer.from(r.stdout, 'base64').toString('utf8'));
  }

  /** Writes text into a new root-only file of an Ubuntu computer. */
  private async upload(ref: string, text: string, onSent?: (share: number) => void): Promise<string> {
    const file = `/run/pc-${randomBytes(8).toString('hex')}`;
    for (let at = 0; at < text.length; at += CHUNK) {
      const input = text.slice(at, at + CHUNK);
      const r = await this.exec(ref, ['/bin/sh', '-c', 'umask 077; cat >>"$0"', file], { input });
      if (r.exitCode !== 0) throw new DriverError('BACKEND', r.stderr.trim() || 'could not copy into the computer');
      onSent?.(Math.min(1, (at + CHUNK) / text.length));
    }
    return file;
  }

  /** Windows needs nothing installed: every Windows has PowerShell. */
  private async powershell(ref: string, script: string, input: string, timeoutMs = 120_000): Promise<string> {
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const r = await this.exec(ref, ['powershell.exe', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      input,
      timeoutMs,
    });
    if (r.exitCode !== 0) throw new DriverError('BACKEND', r.stderr.trim().slice(0, 300) || `exit code ${r.exitCode}`);
    return r.stdout.trim();
  }

  private async setAccount(ref: string, account: GuestAccount) {
    if (await this.isWindows(ref)) await this.powershell(ref, windowsAccountScript, JSON.stringify(account));
    else await this.askGuest(ref, { do: 'account', ...account });
  }

  /** AI agents work on the desktop of Ubuntu computers. */
  async action(ref: string, tool: ToolName, args: Record<string, unknown>): Promise<unknown> {
    const st = await this.vmStatus(ref);
    if (st.status !== 'running') throw new DriverError('NOT_RUNNING', 'machine is not running');
    if (await this.isWindows(ref)) throw new DriverError('UNSUPPORTED', 'AI agents can use Ubuntu computers only');
    const limit = tool === 'run_command' ? (Number(args.timeoutSec) || 30) * 1000 + 15_000 : 60_000;
    return this.askGuest(ref, { do: 'action', tool, args }, limit);
  }
}
