/**
 * Mock hypervisor: in-memory VMs with realistic (configurable) delays. File actions operate
 * on a real per-VM sandbox directory so agent scope enforcement is testable end-to-end, and
 * screenshots are generated PNGs. Used for demos, CI and the scale test.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  type BackupListResult,
  type BackupResult,
  type Capacity,
  type InventoryItem,
  normalizeAgentPath,
  PROVISION_STEPS,
  RESTORE_STEPS,
  type RestoreFileResult,
  type RestoreVmResult,
  type TemplateItem,
  type ToolName,
} from '@pc/protocol';
import { renderDesktop } from '../png';
import { Sandbox, SandboxError } from '../sandbox';
import { type Driver, DriverError, type ProgressFn, type RestoreVmInput, sleep, type VmSpec } from './types';

export interface MockDriverOptions {
  /** Directory holding VM sandboxes and state (default: $TMPDIR/pc-host-mock). */
  dataDir?: string;
  /** Delay per provisioning step / power action in ms (default 400). */
  stepMs?: number;
  capacity?: Partial<Omit<Capacity, 'diskUsedGb'>>;
  /** Persist VM state to dataDir/state.json (default true). */
  persist?: boolean;
  /** Fail createVm at this step (testing). */
  failAtStep?: string | null;
  /** "host:port" of a real RDP server shown as every VM's desktop (demos, end-to-end tests). */
  desktop?: string;
}

interface MockVm {
  ref: string;
  machineId: string | null;
  name: string;
  os: string;
  status: 'running' | 'stopped';
  vcpu: number;
  ramMb: number;
  diskGb: number;
  ip: string;
  account: string | null;
  browserUrl: string | null;
  lastClick: { x: number; y: number } | null;
  typed: string;
  createdAt: string;
}

const isWindowsOs = (osName: string) => /windows/i.test(osName);
const safeRef = (ref: string) => ref.replace(/[^a-zA-Z0-9_-]/g, '_');
const LOCATION_RE = /^local:\/\/([A-Za-z0-9_-]{1,100})\/([A-Za-z0-9_.-]{1,100})$/;

interface BackupMeta {
  ref: string;
  name: string;
  os: string;
  vcpu: number;
  ramMb: number;
  diskGb: number;
  createdAt: string;
}

/** Joins an agent-style path (Windows or POSIX) with a child name. */
function joinAgent(dir: string, name: string): string {
  if (/^[A-Za-z]:/.test(dir)) return dir.endsWith('\\') ? `${dir}${name}` : `${dir}\\${name}`;
  return dir.endsWith('/') ? `${dir}${name}` : `${dir}/${name}`;
}

/** Recursively copies regular files and folders (symlinks and special files are skipped). */
async function copyTree(src: string, dest: string): Promise<{ bytes: number; items: number }> {
  const st = await fs.lstat(src);
  if (st.isSymbolicLink()) return { bytes: 0, items: 0 };
  if (st.isFile()) {
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.copyFile(src, dest, fs.constants.COPYFILE_EXCL);
    return { bytes: st.size, items: 1 };
  }
  if (!st.isDirectory()) return { bytes: 0, items: 0 };
  await fs.mkdir(dest, { recursive: true });
  let bytes = 0;
  let items = 1;
  for (const e of await fs.readdir(src)) {
    const r = await copyTree(path.join(src, e), path.join(dest, e));
    bytes += r.bytes;
    items += r.items;
  }
  return { bytes, items };
}

export class MockDriver implements Driver {
  readonly platform = 'mock' as const;
  readonly dataDir: string;
  private readonly stepMs: number;
  private readonly desktop: string | undefined;
  private readonly cap: Omit<Capacity, 'diskUsedGb'>;
  private readonly persist: boolean;
  private failAtStep: string | null;
  private vms = new Map<string, MockVm>();
  private loaded = false;
  private seq = 0;

  constructor(opts: MockDriverOptions = {}) {
    this.dataDir = path.resolve(opts.dataDir ?? path.join(os.tmpdir(), 'pc-host-mock'));
    this.stepMs = opts.stepMs ?? 400;
    this.cap = { cpuCores: 32, ramMb: 131072, diskGb: 4000, ...opts.capacity };
    this.persist = opts.persist ?? true;
    this.desktop = opts.desktop;
    this.failAtStep = opts.failAtStep ?? null;
  }

  setFailAtStep(step: string | null) {
    this.failAtStep = step;
  }

  private statePath() {
    return path.join(this.dataDir, 'state.json');
  }

  private async load() {
    if (this.loaded) return;
    this.loaded = true;
    await fs.mkdir(this.dataDir, { recursive: true });
    if (!this.persist) return;
    try {
      const raw = JSON.parse(await fs.readFile(this.statePath(), 'utf8')) as { vms: MockVm[]; seq: number };
      for (const vm of raw.vms) this.vms.set(vm.ref, vm);
      this.seq = raw.seq ?? this.vms.size;
    } catch {
      /* first run */
    }
  }

  private async save() {
    if (!this.persist) return;
    const tmp = `${this.statePath()}.tmp`;
    await fs.writeFile(tmp, JSON.stringify({ seq: this.seq, vms: [...this.vms.values()] }));
    await fs.rename(tmp, this.statePath());
  }

  private sandbox(ref: string) {
    return new Sandbox(path.join(this.dataDir, 'vms', ref.replace(/[^a-zA-Z0-9_-]/g, '_')));
  }

  private async vm(ref: string): Promise<MockVm> {
    await this.load();
    const vm = this.vms.get(ref);
    if (!vm) throw new DriverError('NOT_FOUND', `machine ${ref} not found on this server`);
    return vm;
  }

  async describeOs(): Promise<string> {
    return `Mock hypervisor (${os.type()} ${os.release()})`;
  }

  async capacity(): Promise<Capacity> {
    await this.load();
    let used = 40;
    for (const vm of this.vms.values()) used += Math.round(vm.diskGb * 0.35);
    return { ...this.cap, diskUsedGb: Math.min(used, this.cap.diskGb) };
  }

  async cpuPct(): Promise<number> {
    await this.load();
    let running = 0;
    for (const vm of this.vms.values()) if (vm.status === 'running') running++;
    const base = Math.min(95, 3 + running * 4);
    return Math.max(0, Math.min(100, Math.round(base + (Math.random() * 6 - 3))));
  }

  async inventory(): Promise<InventoryItem[]> {
    await this.load();
    return [...this.vms.values()].map((vm) => ({ externalRef: vm.ref, status: vm.status, ip: vm.ip }));
  }

  async templates(): Promise<TemplateItem[]> {
    return [
      { ref: 'mock-office', name: 'Office', os: 'Windows 11', apps: 'Office, Zalo, Chrome' },
      { ref: 'mock-accounting', name: 'Accounting', os: 'Windows 11', apps: 'MISA, Excel' },
      { ref: 'mock-ubuntu', name: 'Ubuntu', os: 'Ubuntu', apps: 'Chrome, LibreOffice' },
    ];
  }

  /** The mock has no guest OS: with `desktop` ("host:port") every running VM shows that real desktop. */
  async desktopTarget(ref: string) {
    await this.load();
    const vm = this.vms.get(ref);
    if (!vm) throw new DriverError('NOT_FOUND', 'machine not found');
    if (vm.status !== 'running') throw new DriverError('NOT_RUNNING', 'The computer is not running.');
    const m = /^(.+):(\d+)$/.exec(this.desktop ?? '');
    if (!m) throw new DriverError('UNSUPPORTED', 'The mock hypervisor has no desktop (start it with --mock-desktop).');
    return { host: m[1] as string, port: Number(m[2]) };
  }

  private async step(key: string, progress: number, onProgress: ProgressFn) {
    onProgress(key, progress);
    await sleep(this.stepMs);
    if (this.failAtStep === key) throw new DriverError('BACKEND', `simulated failure at ${key}`);
  }

  async createVm(spec: VmSpec, onProgress: ProgressFn) {
    await this.load();
    const [reserve, disk, boot, user] = PROVISION_STEPS;
    // 1. reserve resources
    onProgress(reserve.key, reserve.progress);
    let ramUsed = 0;
    for (const v of this.vms.values()) ramUsed += v.ramMb;
    const cap = await this.capacity();
    if (ramUsed + spec.ramMb > this.cap.ramMb || cap.diskUsedGb + spec.diskGb > this.cap.diskGb) {
      throw new DriverError('CAPACITY', 'not enough RAM or disk on this server');
    }
    await sleep(this.stepMs);
    if (this.failAtStep === reserve.key) throw new DriverError('BACKEND', `simulated failure at ${reserve.key}`);
    // 2. disk from template
    this.seq++;
    const ref = `mock-${this.seq}-${randomBytes(3).toString('hex')}`;
    const sb = this.sandbox(ref);
    const win = isWindowsOs(spec.os);
    await this.step(disk.key, disk.progress, onProgress);
    await sb.init(
      win
        ? ['C:\\Users\\agent\\Documents', 'C:\\Users\\agent\\Desktop', 'C:\\Users\\agent\\Downloads', 'D:\\Share']
        : ['/home/agent/Documents', '/home/agent/Downloads', '/data', '/tmp'],
    );
    const vm: MockVm = {
      ref,
      machineId: spec.machineId,
      name: spec.name,
      os: spec.os,
      status: 'stopped',
      vcpu: spec.vcpu,
      ramMb: spec.ramMb,
      diskGb: spec.diskGb,
      ip: `10.20.${Math.floor(this.seq / 250) % 250}.${(this.seq % 250) + 2}`,
      account: null,
      browserUrl: null,
      lastClick: null,
      typed: '',
      createdAt: new Date().toISOString(),
    };
    this.vms.set(ref, vm);
    await this.save();
    try {
      // 3. boot + connector
      await this.step(boot.key, boot.progress, onProgress);
      vm.status = 'running';
      // 4. user account
      await this.step(user.key, user.progress, onProgress);
      vm.account = spec.account?.username ?? null;
      await this.save();
    } catch (e) {
      this.vms.delete(ref);
      await sb.destroy();
      await this.save();
      throw e;
    }
    return { externalRef: ref, ip: vm.ip };
  }

  async start(ref: string) {
    const vm = await this.vm(ref);
    await sleep(this.stepMs);
    vm.status = 'running';
    await this.save();
  }

  async stop(ref: string) {
    const vm = await this.vm(ref);
    await sleep(this.stepMs);
    vm.status = 'stopped';
    await this.save();
  }

  async restart(ref: string) {
    const vm = await this.vm(ref);
    vm.status = 'stopped';
    await sleep(this.stepMs);
    vm.status = 'running';
    await this.save();
  }

  async resize(ref: string, size: { vcpu: number; ramMb: number; diskGb: number }) {
    const vm = await this.vm(ref);
    if (size.diskGb < vm.diskGb) throw new DriverError('INVALID', 'disks can only grow');
    await sleep(this.stepMs);
    Object.assign(vm, size);
    await this.save();
  }

  async delete(ref: string) {
    await this.vm(ref);
    await sleep(this.stepMs);
    this.vms.delete(ref);
    await this.sandbox(ref).destroy();
    await this.save();
  }

  /** Backups are real snapshots of the VM's sandbox, kept per backup under dataDir/backups/<ref>/<stamp>. */
  async backup(ref: string): Promise<BackupResult> {
    const vm = await this.vm(ref);
    await sleep(this.stepMs);
    const sb = this.sandbox(ref);
    const stamp = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(2).toString('hex')}`;
    const dest = path.join(this.dataDir, 'backups', safeRef(ref), stamp);
    await fs.mkdir(dest, { recursive: true });
    await fs.mkdir(sb.fsRoot, { recursive: true });
    await copyTree(sb.fsRoot, path.join(dest, 'fs'));
    const meta: BackupMeta = {
      ref,
      name: vm.name,
      os: vm.os,
      vcpu: vm.vcpu,
      ramMb: vm.ramMb,
      diskGb: vm.diskGb,
      createdAt: new Date().toISOString(),
    };
    await fs.writeFile(path.join(dest, 'meta.json'), JSON.stringify(meta));
    const bytes = (await sb.sizeBytes()) + vm.diskGb * 1024 * 1024; // pretend image overhead
    return { sizeBytes: bytes, location: `local://${ref}/${stamp}` };
  }

  /** Opens a backup snapshot by location; NOT_FOUND when it is not on this server. */
  private async snapshot(location: string): Promise<{ snap: Sandbox; meta: BackupMeta }> {
    await this.load();
    const m = LOCATION_RE.exec(location);
    if (!m) throw new DriverError('NOT_FOUND', 'backup not found on this server');
    const root = path.join(this.dataDir, 'backups', safeRef(m[1] ?? ''), m[2] ?? '');
    let meta: BackupMeta;
    try {
      meta = JSON.parse(await fs.readFile(path.join(root, 'meta.json'), 'utf8')) as BackupMeta;
    } catch {
      throw new DriverError('NOT_FOUND', 'backup not found on this server');
    }
    return { snap: new Sandbox(root), meta };
  }

  private sandboxErr(e: unknown): never {
    if (e instanceof SandboxError) {
      throw new DriverError(
        e.code === 'NOT_FOUND' ? 'NOT_FOUND' : e.code === 'ESCAPE' ? 'DENIED' : 'INVALID',
        e.message,
      );
    }
    throw e;
  }

  async listBackupFiles(_ref: string, q: { location: string; path: string }): Promise<BackupListResult> {
    const { snap, meta } = await this.snapshot(q.location);
    try {
      if (q.path === '/' || q.path === '') {
        const win = isWindowsOs(meta.os);
        const names = (await fs.readdir(snap.fsRoot, { withFileTypes: true })).filter((d) => d.isDirectory());
        return {
          path: '/',
          entries: names
            .filter((d) => !win || /^[A-Z]$/.test(d.name))
            .map((d) => ({
              name: win ? `${d.name}:` : d.name,
              path: win ? `${d.name}:\\` : `/${d.name}`,
              type: 'dir' as const,
              size: 0,
              modifiedAt: null,
            }))
            .sort((a, b) => a.name.localeCompare(b.name)),
        };
      }
      const entries = await snap.list(q.path);
      return {
        path: q.path,
        entries: entries.map((e) => ({ ...e, path: joinAgent(q.path, e.name) })),
      };
    } catch (e) {
      return this.sandboxErr(e);
    }
  }

  async restoreFile(
    ref: string,
    input: { location: string; path: string; folderName: string },
    onProgress: ProgressFn,
  ): Promise<RestoreFileResult> {
    const vm = await this.vm(ref);
    if (vm.status !== 'running') throw new DriverError('NOT_RUNNING', 'machine is not running');
    onProgress(RESTORE_STEPS.opening_backup, 15);
    const { snap } = await this.snapshot(input.location);
    try {
      const src = await snap.resolve(input.path);
      const norm = normalizeAgentPath(input.path);
      const parent = norm.style === 'win' ? path.win32.dirname(norm.path) : path.posix.dirname(norm.path);
      const base = norm.style === 'win' ? path.win32.basename(norm.path) : path.posix.basename(norm.path);
      if (!base) throw new DriverError('INVALID', 'pick a file or a folder inside the backup');
      await sleep(this.stepMs);
      onProgress(RESTORE_STEPS.copying_files, 40);
      const sb = this.sandbox(ref);
      await fs.mkdir(sb.fsRoot, { recursive: true });
      // Never overwrite: "Restored …", then "Restored … (2)", "(3)" …
      let folder = joinAgent(parent, input.folderName);
      for (let n = 2; n < 1000; n++) {
        const host = await sb.resolve(folder, { forCreate: true });
        try {
          await fs.lstat(host);
          folder = joinAgent(parent, `${input.folderName} (${n})`);
        } catch {
          break;
        }
      }
      const folderHost = await sb.resolve(folder, { forCreate: true });
      await fs.mkdir(folderHost, { recursive: true });
      const copied = await copyTree(src, path.join(folderHost, path.basename(src)));
      await sleep(this.stepMs);
      return { restoredTo: joinAgent(folder, base), bytes: copied.bytes, items: copied.items };
    } catch (e) {
      return this.sandboxErr(e);
    }
  }

  async restoreVm(input: RestoreVmInput, onProgress: ProgressFn): Promise<RestoreVmResult> {
    onProgress(RESTORE_STEPS.opening_backup, 10);
    const { snap, meta } = await this.snapshot(input.location);
    if (input.mode === 'in_place') {
      const vm = await this.vm(input.sourceRef);
      onProgress(RESTORE_STEPS.stopping, 20);
      vm.status = 'stopped';
      await this.save();
      await sleep(this.stepMs);
      onProgress(RESTORE_STEPS.replacing_disk, 45);
      const sb = this.sandbox(vm.ref);
      await fs.rm(sb.fsRoot, { recursive: true, force: true });
      await copyTree(snap.fsRoot, sb.fsRoot);
      await fs.mkdir(sb.trashRoot, { recursive: true });
      await sleep(this.stepMs);
      onProgress(RESTORE_STEPS.starting, 85);
      vm.status = 'running';
      vm.typed = '';
      vm.browserUrl = null;
      await this.save();
      return { externalRef: vm.ref, ip: vm.ip };
    }
    // Copy: a new VM from the snapshot (capacity checked like createVm).
    onProgress(RESTORE_STEPS.creating_copy, 30);
    let ramUsed = 0;
    for (const v of this.vms.values()) ramUsed += v.ramMb;
    const cap = await this.capacity();
    if (ramUsed + input.ramMb > this.cap.ramMb || cap.diskUsedGb + input.diskGb > this.cap.diskGb) {
      throw new DriverError('CAPACITY', 'not enough RAM or disk on this server');
    }
    this.seq++;
    const ref = `mock-${this.seq}-${randomBytes(3).toString('hex')}`;
    const sb = this.sandbox(ref);
    await copyTree(snap.fsRoot, sb.fsRoot);
    await fs.mkdir(sb.trashRoot, { recursive: true });
    const vm: MockVm = {
      ref,
      machineId: input.machineId,
      name: input.name,
      os: meta.os,
      status: 'stopped',
      vcpu: input.vcpu,
      ramMb: input.ramMb,
      diskGb: input.diskGb,
      ip: `10.20.${Math.floor(this.seq / 250) % 250}.${(this.seq % 250) + 2}`,
      account: null,
      browserUrl: null,
      lastClick: null,
      typed: '',
      createdAt: new Date().toISOString(),
    };
    this.vms.set(ref, vm);
    await this.save();
    await sleep(this.stepMs);
    onProgress(RESTORE_STEPS.starting, 85);
    vm.status = 'running';
    await this.save();
    return { externalRef: ref, ip: vm.ip };
  }

  async action(ref: string, tool: ToolName, args: Record<string, unknown>): Promise<unknown> {
    const vm = await this.vm(ref);
    if (vm.status !== 'running') throw new DriverError('NOT_RUNNING', 'machine is not running');
    const sb = this.sandbox(ref);
    try {
      switch (tool) {
        case 'screenshot': {
          const png = renderDesktop({
            width: 320,
            height: 200,
            seed: vm.typed.length * 2654435761 + (vm.browserUrl?.length ?? 0),
            cursor: vm.lastClick,
          });
          return { mimeType: 'image/png', width: 320, height: 200, data: png.toString('base64') };
        }
        case 'click': {
          vm.lastClick = { x: Number(args.x), y: Number(args.y) };
          return { clicked: { ...vm.lastClick, button: (args.button as string | undefined) ?? 'left' } };
        }
        case 'type_text': {
          const text = String(args.text);
          vm.typed = (vm.typed + text).slice(-10_000);
          return { typed: text.length };
        }
        case 'press_keys':
          return { pressed: args.keys };
        case 'list_files':
          return { path: String(args.path), entries: await sb.list(String(args.path)) };
        case 'read_file': {
          const r = await sb.read(String(args.path));
          return { path: String(args.path), ...r };
        }
        case 'write_file': {
          const r = await sb.write(String(args.path), String(args.content));
          return { path: String(args.path), ...r };
        }
        case 'move_to_trash': {
          const r = await sb.trash(String(args.path));
          return { path: String(args.path), ...r };
        }
        case 'run_command':
          return this.simulateCommand(vm, String(args.command));
        case 'open_url': {
          vm.browserUrl = String(args.url);
          return { opened: vm.browserUrl };
        }
        default:
          throw new DriverError('UNSUPPORTED', `unknown tool ${String(tool)}`);
      }
    } catch (e) {
      if (e instanceof SandboxError) {
        throw new DriverError(
          e.code === 'NOT_FOUND' ? 'NOT_FOUND' : e.code === 'ESCAPE' ? 'DENIED' : 'INVALID',
          e.message,
        );
      }
      throw e;
    }
  }

  /** The mock never executes anything on the real host: commands are simulated. */
  private simulateCommand(vm: MockVm, command: string) {
    const [cmd, ...rest] = command.trim().split(/\s+/);
    const out = (stdout: string, exitCode = 0, stderr = '') => ({ exitCode, stdout, stderr });
    switch (cmd) {
      case 'echo':
        return out(`${rest.join(' ')}\n`);
      case 'hostname':
        return out(`${vm.name}\n`);
      case 'whoami':
        return out(isWindowsOs(vm.os) ? 'pc\\agent\n' : 'agent\n');
      case 'pwd':
        return out(isWindowsOs(vm.os) ? 'C:\\Users\\agent\n' : '/home/agent\n');
      case 'uname':
        return out('Linux\n');
      default:
        return out('', 127, `${cmd}: command not found\n`);
    }
  }
}
