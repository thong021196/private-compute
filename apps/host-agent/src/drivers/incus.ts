/**
 * One Ubuntu server, also a rented VPS, shared out as a computer per person: system containers of Incus, which need no
 * virtualization by the processor. Set up by install-host-agent.sh --platform incus, which also makes the template.
 *
 * The agent has a certificate for one Incus project only. That project refuses containers that are privileged, nested or
 * use anything of the server itself (`restricted.*`), so neither a person in a computer nor this agent can become root
 * of the server. What is set here (a range of user ids of its own, limits, network filters) is on top of that.
 */

import net from 'node:net';
import os from 'node:os';
import type {
  BackupRepository,
  BackupResult,
  Capacity,
  InventoryItem,
  RestoreFileResult,
  TemplateItem,
  ToolName,
} from '@pc/protocol';
import { PROVISION_STEPS, RDP_PORT } from '@pc/protocol';
import WebSocket from 'ws';
import type { GuestRequest } from '../desktop/guest';
import { openAnswer } from '../desktop/socket';
import { httpRequest } from '../http';
import { dnsName } from './proxmox';
import { cpuMeter, osName } from './this-server';
import { type Driver, DriverError, type GuestAccount, type ProgressFn, sleep, type VmSpec } from './types';

export interface IncusOptions {
  /** The agent's certificate and key, and the certificate Incus itself shows (PEM). */
  cert: string;
  key: string;
  ca: string;
  url?: string;
  /** On a server that also does other work: all the memory computers may have together. They also stand back for it. */
  besideRamMb?: number;
  bootTimeoutMs?: number;
}

/** Names chosen by install-host-agent.sh. */
const PROJECT = 'private-compute';
const POOL = 'private-compute';
const NETWORK = 'pcbr0';

/** For the server's own work: its system, Incus and the cache of its file system. Not given to computers. */
const RESERVED_RAM_MB = 1536;
/** ZFS gets slow and cannot even delete any more when it is completely full. */
const USABLE_DISK = 0.95;
/** What the template takes of a small storage. */
const TEMPLATE_GB = 2;
const GiB = 1024 ** 3;
const MAX_PROCESSES = 4000;
/** Set once a computer is complete. One without it is what an interrupted attempt left. */
const READY = 'user.ready';

interface Instance {
  name: string;
  status: string;
  config: Record<string, string>;
  devices: Record<string, Record<string, string>>;
}
interface Operation {
  id: string;
  status_code: number;
  err?: string;
  metadata?: { fds?: Record<string, string>; return?: number };
}
type Reply = { type: 'sync' | 'async' | 'error'; error?: string; error_code?: number; metadata: unknown };

const unsupported = async (): Promise<never> => {
  throw new DriverError('UNSUPPORTED', 'computers on this server are backed up file by file');
};

export class IncusDriver implements Driver {
  readonly platform = 'incus' as const;
  readonly describeOs = osName;
  private readonly cpu = cpuMeter();
  private readonly url: string;
  private readonly bootTimeoutMs: number;
  private readonly besideRamMb?: number;
  private readonly tls: { cert: string; key: string; ca: string };

  constructor({ url = 'https://127.0.0.1:8443', bootTimeoutMs = 5 * 60_000, besideRamMb, ...tls }: IncusOptions) {
    this.url = url;
    this.bootTimeoutMs = bootTimeoutMs;
    this.besideRamMb = besideRamMb;
    this.tls = tls;
  }

  // ---------- API ----------
  private async call(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown,
    timeoutMs = 60_000,
  ): Promise<Reply> {
    const url = `${this.url}/1.0${path}${path.includes('?') ? '&' : '?'}project=${PROJECT}`;
    const res = await httpRequest(url, {
      method,
      timeoutMs,
      ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
      ...this.tls,
    }).catch((e: Error) => {
      throw new DriverError('BACKEND', `Incus on this server does not answer: ${e.message}`);
    });
    let r: Reply;
    try {
      r = JSON.parse(res.body) as Reply;
    } catch {
      throw new DriverError('BACKEND', `Incus answered with status ${res.status}`);
    }
    if (r.type === 'error')
      throw new DriverError(r.error_code === 404 ? 'NOT_FOUND' : 'BACKEND', r.error || `Incus error ${r.error_code}`);
    return r;
  }

  private async get<T>(path: string): Promise<T> {
    return (await this.call('GET', path)).metadata as T;
  }

  /** Waits for what a request started. Asked again every minute, so that a lost connection is noticed. */
  private async finish(started: Reply, timeoutMs: number): Promise<Operation> {
    let op = started.metadata as Operation;
    if (started.type === 'sync') return op;
    const deadline = Date.now() + timeoutMs;
    while (op.status_code < 200) {
      if (Date.now() > deadline) throw new DriverError('TIMEOUT', 'the server took too long');
      const r = await this.call('GET', `/operations/${op.id}/wait?timeout=60`, undefined, 90_000).catch((e) => {
        // Not the operation's own error: this is how Incus says that it is still running after those 60 seconds.
        if (e instanceof DriverError && e.message === 'context deadline exceeded') return null;
        throw e;
      });
      if (r) op = r.metadata as Operation;
    }
    if (op.status_code !== 200) throw new DriverError('BACKEND', op.err || 'the server could not do it');
    return op;
  }

  private async change(method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown, timeoutMs = 600_000) {
    return this.finish(await this.call(method, path, body), timeoutMs);
  }

  private path(ref: string, suffix = '') {
    if (!/^pc-[a-z0-9-]{1,60}$/.test(ref)) throw new DriverError('INVALID', `invalid computer "${ref}"`);
    return `/instances/${ref}${suffix}`;
  }

  /** Runs a program as root inside a computer. */
  private async exec(ref: string, command: string[], input: string, timeoutMs: number) {
    const started = await this.call('POST', this.path(ref, '/exec'), {
      command,
      interactive: false,
      'wait-for-websocket': true,
    });
    const op = started.metadata as Operation;
    const fds = op.metadata?.fds ?? {};
    const out = { stdout: '', stderr: '' };
    const open = (fd: string) =>
      new WebSocket(`${this.url.replace(/^http/, 'ws')}/1.0/operations/${op.id}/websocket?secret=${fds[fd]}`, this.tls);
    const sockets = { stdin: open('0'), stdout: open('1'), stderr: open('2'), control: open('control') };
    const all = Object.values(sockets);
    // What goes wrong with a connection shows in how the program ends.
    for (const s of all) s.on('error', () => undefined);
    const collect = (name: 'stdout' | 'stderr') =>
      new Promise<void>((resolve) => {
        const parts: Buffer[] = [];
        const end = () => {
          out[name] = Buffer.concat(parts).toString('utf8');
          resolve();
        };
        // An empty text message is how Incus marks the end.
        sockets[name].on('message', (d: Buffer, binary) => (binary ? parts.push(d) : end()));
        sockets[name].on('close', end);
      });
    const collected = Promise.all([collect('stdout'), collect('stderr')]);
    sockets.stdin.on('open', () => {
      sockets.stdin.send(Buffer.from(input));
      sockets.stdin.send('');
    });
    try {
      const done = await this.finish(started, timeoutMs);
      await collected;
      return { exitCode: done.metadata?.return ?? 1, ...out };
    } catch (e) {
      if (e instanceof DriverError && e.code === 'TIMEOUT' && sockets.control.readyState === WebSocket.OPEN)
        sockets.control.send(JSON.stringify({ command: 'signal', signal: 9 }));
      throw e;
    } finally {
      for (const s of all) s.close();
    }
  }

  /** Asks the Private Compute service inside a computer (`pc-host guest`, part of the template). */
  private async askGuest(ref: string, request: GuestRequest, timeoutMs = 60_000): Promise<unknown> {
    const { status } = await this.get<Instance>(this.path(ref));
    if (status !== 'Running') throw new DriverError('NOT_RUNNING', 'The computer is not running.');
    const input = Buffer.from(JSON.stringify(request)).toString('base64');
    const r = await this.exec(ref, ['/usr/local/bin/pc-host', 'guest'], input, timeoutMs);
    if (r.exitCode !== 0) throw new DriverError('BACKEND', r.stderr.trim().slice(0, 300) || `exit code ${r.exitCode}`);
    return openAnswer(Buffer.from(r.stdout, 'base64').toString('utf8'));
  }

  // ---------- server ----------
  private instances() {
    return this.get<Instance[]>('/instances?recursion=1');
  }

  async capacity(): Promise<Capacity> {
    const { space } = await this.get<{ space: { total: number; used: number } }>(`/storage-pools/${POOL}/resources`);
    const diskGb = Math.max(
      0,
      Math.floor((space.total * USABLE_DISK) / GiB) - (this.besideRamMb === undefined ? 0 : TEMPLATE_GB),
    );
    return {
      cpuCores: os.cpus().length,
      ramMb: this.besideRamMb ?? Math.max(0, Math.floor(os.totalmem() / 1024 ** 2) - RESERVED_RAM_MB),
      diskGb,
      diskUsedGb: Math.min(diskGb, Math.ceil(space.used / GiB)),
    };
  }

  async cpuPct(): Promise<number> {
    return this.cpu();
  }

  async inventory(): Promise<InventoryItem[]> {
    return (await this.instances()).map((i) => ({
      externalRef: i.name,
      status: i.status === 'Running' ? 'running' : 'stopped',
    }));
  }

  async templates(): Promise<TemplateItem[]> {
    const images =
      await this.get<{ aliases: { name: string }[]; properties: Record<string, string> }[]>('/images?recursion=1');
    return images.flatMap(({ aliases, properties }) => {
      const ref = aliases[0]?.name;
      return ref ? [{ ref, name: ref, os: 'Ubuntu', apps: properties.apps ?? '' }] : [];
    });
  }

  private async address(ref: string): Promise<string | null> {
    const { network } = await this.get<{
      network: Record<string, { addresses: { family: string; address: string; scope: string }[] }> | null;
    }>(this.path(ref, '/state'));
    return network?.eth0?.addresses.find((a) => a.family === 'inet' && a.scope === 'global')?.address ?? null;
  }

  async desktopTarget(ref: string) {
    const { status } = await this.get<Instance>(this.path(ref));
    if (status !== 'Running') throw new DriverError('NOT_RUNNING', 'The computer is not running.');
    const host = await this.address(ref);
    if (!host) throw new DriverError('TIMEOUT', 'The computer has no network address yet. It may still be starting.');
    return { host, port: RDP_PORT };
  }

  // ---------- computers ----------
  private limits(size: { vcpu: number; ramMb: number }) {
    return {
      'limits.cpu': String(Math.min(size.vcpu, os.cpus().length)),
      'limits.memory': `${size.ramMb}MiB`,
    };
  }

  private disk(diskGb: number) {
    return { type: 'disk', path: '/', pool: POOL, size: `${diskGb}GiB` };
  }

  async createVm(spec: VmSpec, onProgress: ProgressFn) {
    const [reserve, disk, boot, user] = PROVISION_STEPS;
    onProgress(reserve.key, reserve.progress);
    const name = dnsName('pc-', spec.machineId ?? spec.name);
    const instances = await this.instances();
    const before = instances.find((i) => i.name === name);
    if (before?.config[READY]) return { externalRef: name, ip: (await this.address(name)) ?? undefined };
    if (before) {
      await this.delete(name);
      instances.splice(instances.indexOf(before), 1);
    }
    // The space of the other computers is set aside for them, used or not: nobody can fill up somebody else's.
    const promised = instances.reduce((sum, i) => sum + (Number.parseInt(i.devices.root?.size ?? '', 10) || 0), 0);
    if (spec.diskGb + promised > (await this.capacity()).diskGb)
      throw new DriverError('CAPACITY', 'not enough free disk space on this server');

    onProgress(disk.key, disk.progress);
    try {
      await this.change('POST', '/instances', {
        name,
        type: 'container',
        source: { type: 'image', alias: spec.templateRef },
        profiles: [],
        config: {
          ...this.limits(spec),
          'limits.processes': String(MAX_PROCESSES),
          // When everything wants the processor or the disk at once, the server's other work goes first.
          ...(this.besideRamMb === undefined ? {} : { 'limits.cpu.allowance': '20%', 'limits.disk.priority': '1' }),
          'security.idmap.isolated': 'true',
        },
        devices: {
          root: this.disk(spec.diskGb),
          eth0: {
            type: 'nic',
            name: 'eth0',
            network: NETWORK,
            // Its own address only, and no way to the computers next to it.
            'security.mac_filtering': 'true',
            'security.ipv4_filtering': 'true',
            'security.port_isolation': 'true',
          },
        },
      });
      onProgress(boot.key, boot.progress);
      await this.start(name);
      const ip = await this.waitForDesktop(name);
      onProgress(user.key, user.progress);
      if (spec.account) await this.setAccount(name, spec.account);
      await this.change('PATCH', this.path(name), { config: { [READY]: 'true' } });
      return { externalRef: name, ip };
    } catch (e) {
      await this.delete(name).catch(() => undefined);
      if (e instanceof DriverError && e.code === 'NOT_FOUND')
        throw new DriverError('NOT_FOUND', 'this server does not have that template', 'TEMPLATE_MISSING');
      throw e;
    }
  }

  private async setAccount(ref: string, account: GuestAccount) {
    await this.askGuest(ref, { do: 'account', ...account });
  }

  /** Until it has an address and answers on it. */
  private async waitForDesktop(ref: string): Promise<string> {
    const deadline = Date.now() + this.bootTimeoutMs;
    for (;;) {
      const host = await this.address(ref);
      if (host && (await answers(host, RDP_PORT))) return host;
      if (Date.now() > deadline)
        throw new DriverError(
          'TIMEOUT',
          host ? 'the desktop of the new computer did not start' : 'the new computer got no network address',
        );
      await sleep(1000);
    }
  }

  private async power(ref: string, action: 'start' | 'stop' | 'restart') {
    // People's programs get two minutes to close; then it is switched off.
    const state = (force: boolean) =>
      this.change('PUT', this.path(ref, '/state'), { action, timeout: force ? 30 : 120, force });
    const { status } = await this.get<Instance>(this.path(ref));
    if (status === (action === 'stop' ? 'Stopped' : action === 'start' ? 'Running' : '')) return;
    if (action === 'start') await state(false);
    else await state(false).catch(() => state(true));
  }

  start = (ref: string) => this.power(ref, 'start');
  stop = (ref: string) => this.power(ref, 'stop');
  restart = (ref: string) => this.power(ref, 'restart');

  /** Takes effect while the computer goes on running. */
  async resize(ref: string, size: { vcpu: number; ramMb: number; diskGb: number }) {
    const { devices } = await this.get<Instance>(this.path(ref));
    await this.change('PATCH', this.path(ref), {
      config: this.limits(size),
      devices: { ...devices, root: this.disk(size.diskGb) },
    });
  }

  async delete(ref: string) {
    const found = (await this.instances()).find((i) => i.name === ref);
    if (!found) return;
    if (found.status !== 'Stopped')
      await this.change('PUT', this.path(ref, '/state'), { action: 'stop', timeout: 30, force: true });
    await this.change('DELETE', this.path(ref));
  }

  /** The person's files, encrypted inside the computer and kept away from this server. */
  async backup(ref: string, repository?: BackupRepository): Promise<BackupResult> {
    if (!repository) return unsupported();
    return (await this.askGuest(ref, { do: 'backup', repository }, 12 * 3_600_000)) as BackupResult;
  }

  async restoreFile(
    ref: string,
    { repository, ...input }: { location: string; path: string; folderName: string; repository?: BackupRepository },
  ): Promise<RestoreFileResult> {
    if (!repository) return unsupported();
    return (await this.askGuest(ref, { do: 'restore', repository, ...input }, 12 * 3_600_000)) as RestoreFileResult;
  }

  /** The gateway lists the files itself, and there are no copies of whole computers. */
  listBackupFiles = unsupported;
  restoreVm = unsupported;

  async action(ref: string, tool: ToolName, args: Record<string, unknown>): Promise<unknown> {
    const limit = tool === 'run_command' ? (Number(args.timeoutSec) || 30) * 1000 + 15_000 : 60_000;
    return this.askGuest(ref, { do: 'action', tool, args }, limit);
  }
}

const answers = (host: string, port: number) =>
  new Promise<boolean>((resolve) => {
    const s = net.connect({ host, port, timeout: 3000 });
    const done = (ok: boolean) => {
      s.destroy();
      resolve(ok);
    };
    s.on('connect', () => done(true));
    s.on('timeout', () => done(false));
    s.on('error', () => done(false));
  });
