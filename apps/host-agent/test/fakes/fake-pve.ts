/**
 * In-process fake of the Proxmox VE REST API (subset used by the driver), faithful to the real
 * wire format: /api2/json prefix, `PVEAPIToken=` auth header, form-encoded POST/PUT bodies with
 * repeated keys for arrays, `{ data }` envelopes, async operations returning a UPID that is polled
 * at /nodes/{node}/tasks/{upid}/status (running → stopped + exitstatus).
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface FakeVm {
  vmid: number;
  name: string;
  status: 'running' | 'stopped';
  template: boolean;
  config: Record<string, string | number>;
  agentReadyAt: number | null; // ms timestamp when the guest agent answers
  ip: string;
  fs: Map<string, string>;
}

interface Task {
  upid: string;
  node: string;
  pollsLeft: number;
  exitstatus: string;
  onDone?: () => void;
}

export interface RecordedRequest {
  method: string;
  path: string;
  params: Record<string, string | string[]>;
}

export interface FakePveOptions {
  node?: string;
  tokenId?: string;
  tokenSecret?: string;
  /** Number of status polls a task stays "running" (default 1). */
  taskPolls?: number;
  /** Guest agent becomes ready this many ms after start (default 0). */
  agentDelayMs?: number;
}

export class FakePve {
  readonly node: string;
  readonly tokenId: string;
  readonly tokenSecret: string;
  readonly vms = new Map<number, FakeVm>();
  readonly tasks = new Map<string, Task>();
  readonly requests: RecordedRequest[] = [];
  readonly execs: { vmid: number; command: string[]; input?: string }[] = [];
  readonly sentKeys: { vmid: number; key: string }[] = [];
  readonly backups: {
    volid: string;
    size: number;
    ctime: number;
    vmid: number;
    format: string;
    content: string;
    /** Snapshot of the guest files and config at backup time (used by file-restore and qmrestore). */
    files?: Map<string, string>;
    config?: Record<string, string | number>;
  }[] = [];
  readonly restores: { vmid: number; archive: string; force: boolean; unique: boolean }[] = [];
  /** Prefix under which guest files appear in file-restore listings (disk image / partition). */
  readonly fileRestoreRoot = '/drive-scsi0.img.fidx/part/1';
  failNextTask: string | null = null;
  private readonly taskPolls: number;
  private readonly agentDelayMs: number;
  private execResults = new Map<number, { exitcode: number; out: string; err: string }>();
  private pidSeq = 1000;
  private taskSeq = 0;
  private server: http.Server | null = null;
  url = '';

  constructor(opts: FakePveOptions = {}) {
    this.node = opts.node ?? 'pve1';
    this.tokenId = opts.tokenId ?? 'pc@pve!host';
    this.tokenSecret = opts.tokenSecret ?? '11111111-2222-3333-4444-555555555555';
    this.taskPolls = opts.taskPolls ?? 1;
    this.agentDelayMs = opts.agentDelayMs ?? 0;
    // Templates
    this.addVm({
      vmid: 9000,
      name: 'tpl-win11',
      template: true,
      config: { ostype: 'win11', cores: 2, memory: 4096, scsi0: 'local-lvm:base-9000-disk-0,size=64G' },
    });
    this.addVm({
      vmid: 9001,
      name: 'tpl-ubuntu',
      template: true,
      config: { ostype: 'l26', cores: 2, memory: 2048, scsi0: 'local-lvm:base-9001-disk-0,size=32G' },
    });
  }

  addVm(v: Partial<FakeVm> & { vmid: number; name: string }): FakeVm {
    const vm: FakeVm = {
      status: 'stopped',
      template: false,
      config: { cores: 2, memory: 4096, ostype: 'l26', scsi0: `local-lvm:vm-${v.vmid}-disk-0,size=32G` },
      agentReadyAt: null,
      ip: `10.10.0.${(v.vmid % 200) + 10}`,
      fs: new Map(),
      ...v,
    };
    this.vms.set(vm.vmid, vm);
    return vm;
  }

  async start(): Promise<string> {
    this.server = http.createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((r) => this.server?.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this.url;
  }

  async stop(): Promise<void> {
    const closed = new Promise<void>((r) => this.server?.close(() => r()));
    this.server?.closeAllConnections();
    await closed;
  }

  private newTask(type: string, id: string, onDone?: () => void): string {
    const hex = (n: number) => n.toString(16).toUpperCase().padStart(8, '0');
    const upid = `UPID:${this.node}:${hex(4000 + ++this.taskSeq)}:${hex(123456)}:${hex(Math.floor(Date.now() / 1000))}:${type}:${id}:${this.tokenId}:`;
    const exitstatus = this.failNextTask ?? 'OK';
    this.failNextTask = null;
    this.tasks.set(upid, {
      upid,
      node: this.node,
      pollsLeft: this.taskPolls,
      exitstatus,
      onDone: exitstatus === 'OK' ? onDone : undefined,
    });
    return upid;
  }

  private sendRaw(res: http.ServerResponse, status: number, body: Buffer) {
    res.writeHead(status, { 'content-type': 'application/octet-stream', 'content-length': body.length });
    res.end(body);
  }

  private send(res: http.ServerResponse, status: number, body: unknown) {
    const text = JSON.stringify(body);
    res.writeHead(status, {
      'content-type': 'application/json;charset=UTF-8',
      'content-length': Buffer.byteLength(text),
    });
    res.end(text);
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const u = new URL(req.url ?? '/', 'http://x');
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const params: Record<string, string | string[]> = {};
    const addAll = (sp: URLSearchParams) => {
      for (const [k, v] of sp) {
        const cur = params[k];
        params[k] = cur === undefined ? v : Array.isArray(cur) ? [...cur, v] : [cur, v];
      }
    };
    addAll(u.searchParams);
    if (raw) {
      if (!(req.headers['content-type'] ?? '').startsWith('application/x-www-form-urlencoded')) {
        return this.send(res, 400, { data: null, errors: { body: 'expected application/x-www-form-urlencoded' } });
      }
      addAll(new URLSearchParams(raw));
    }
    const method = req.method ?? 'GET';
    if (!u.pathname.startsWith('/api2/json/')) return this.send(res, 404, { data: null });
    const p = u.pathname.slice('/api2/json'.length);
    this.requests.push({ method, path: p, params });
    if (req.headers.authorization !== `PVEAPIToken=${this.tokenId}=${this.tokenSecret}`) {
      return this.send(res, 401, { data: null, message: 'authentication failure' });
    }
    try {
      const out = this.route(method, decodeURIComponent(p), params);
      if (Buffer.isBuffer(out)) return this.sendRaw(res, 200, out);
      if (out && typeof out === 'object' && 'status' in out && 'error' in out) {
        return this.send(res, out.status as number, { data: null, ...(out.error as object) });
      }
      return this.send(res, 200, { data: out ?? null });
    } catch (e) {
      return this.send(res, 500, { data: null, message: (e as Error).message });
    }
  }

  private err(status: number, error: Record<string, unknown>) {
    return { status, error };
  }

  private one(v: string | string[] | undefined): string | undefined {
    return Array.isArray(v) ? v[0] : v;
  }

  private route(method: string, p: string, q: Record<string, string | string[]>): unknown {
    const n = this.node;
    if (method === 'GET' && p === '/version') return { version: '8.2.4', release: '8.2', repoid: 'faa83925' };
    if (method === 'GET' && p === '/cluster/nextid') {
      let id = 100;
      while (this.vms.has(id)) id++;
      return String(id);
    }
    const m = /^\/nodes\/([^/]+)\/(.*)$/.exec(p);
    if (m === null) return this.err(404, { message: 'no such path' });
    if (m[1] !== n) return this.err(500, { message: `hostname lookup '${m[1]}' failed` });
    const rest = m[2] ?? '';

    if (method === 'GET' && rest === 'status') {
      let used = 2 * 1024 ** 3;
      for (const vm of this.vms.values()) if (vm.status === 'running') used += Number(vm.config.memory) * 1024 * 1024;
      return {
        cpu: 0.0731,
        cpuinfo: { cpus: 32, model: 'AMD EPYC', sockets: 1 },
        memory: { total: 128 * 1024 ** 3, used, free: 128 * 1024 ** 3 - used },
        uptime: 1000,
      };
    }
    if (/^storage\/([^/]+)\/status$/.test(rest) && method === 'GET') {
      let used = 100 * 1024 ** 3;
      for (const vm of this.vms.values())
        used += (Number(/size=(\d+)G/.exec(String(vm.config.scsi0))?.[1]) || 0) * 1024 ** 3;
      return { total: 4000 * 1024 ** 3, used, avail: 4000 * 1024 ** 3 - used, active: 1, enabled: 1 };
    }
    const fr = /^storage\/([^/]+)\/file-restore\/(list|download)$/.exec(rest);
    if (fr && method === 'GET') {
      if (fr[1] !== 'pbs')
        return this.err(500, { message: `storage '${fr[1]}' is not a Proxmox Backup Server storage` });
      const b = this.backups.find((x) => x.volid === this.one(q.volume));
      if (!b?.files) return this.err(500, { message: `volume '${this.one(q.volume)}' does not exist` });
      const fp = Buffer.from(this.one(q.filepath) ?? '', 'base64').toString('utf8') || '/';
      return fr[2] === 'list' ? this.fileList(b.files, fp) : this.fileDownload(b.files, fp);
    }
    if (rest === 'qemu' && method === 'POST' && q.archive) {
      const vmid = Number(this.one(q.vmid));
      const archive = this.one(q.archive) ?? '';
      const force = this.one(q.force) === '1';
      const b = this.backups.find((x) => x.volid === archive);
      if (!b) return this.err(500, { message: `volume '${archive}' does not exist` });
      const existing = this.vms.get(vmid);
      if (existing && !force)
        return this.err(500, { message: `unable to restore VM ${vmid} - VM ${vmid} already exists on node '${n}'` });
      if (existing?.status === 'running')
        return this.err(500, { message: `VM ${vmid} is running - unable to restore` });
      this.restores.push({ vmid, archive, force, unique: this.one(q.unique) === '1' });
      return this.newTask('qmrestore', String(vmid), () => {
        const cfg = { ...(b.config ?? { cores: 2, memory: 4096, ostype: 'l26' }) };
        cfg.scsi0 = String(cfg.scsi0 ?? `local-lvm:vm-${vmid}-disk-0,size=32G`).replace(/(base|vm)-\d+/, `vm-${vmid}`);
        const fsCopy = new Map(b.files ?? []);
        if (existing) {
          existing.config = cfg;
          existing.fs = fsCopy;
          existing.status = 'stopped';
        } else this.addVm({ vmid, name: `restore-${vmid}`, config: cfg, fs: fsCopy });
      });
    }
    if (/^storage\/([^/]+)\/content$/.test(rest) && method === 'GET') {
      return this.backups.filter(
        (b) => (!q.content || b.content === q.content) && (!q.vmid || String(b.vmid) === this.one(q.vmid)),
      );
    }
    if (method === 'GET' && rest === 'qemu') {
      return [...this.vms.values()].map((v) => ({
        vmid: v.vmid,
        name: v.name,
        status: v.status,
        ...(v.template ? { template: 1 } : {}),
        maxmem: Number(v.config.memory) * 1024 * 1024,
        cpus: v.config.cores,
      }));
    }
    const tm = /^tasks\/(.+)\/status$/.exec(rest);
    if (tm && method === 'GET') {
      const t = this.tasks.get(tm[1] ?? '');
      if (!t) return this.err(500, { message: 'no such task' });
      if (t.pollsLeft > 0) {
        t.pollsLeft--;
        return { upid: t.upid, status: 'running', node: n, type: t.upid.split(':')[5] };
      }
      if (t.onDone) {
        t.onDone();
        t.onDone = undefined;
      }
      return { upid: t.upid, status: 'stopped', exitstatus: t.exitstatus, node: n };
    }
    if (rest === 'vzdump' && method === 'POST') {
      const vmid = Number(this.one(q.vmid));
      if (!this.vms.has(vmid)) return this.err(500, { message: `guest ${vmid} does not exist` });
      const storage = this.one(q.storage) ?? 'local';
      const src = this.vms.get(vmid);
      return this.newTask('vzdump', String(vmid), () => {
        const ctime = Math.floor(Date.now() / 1000) + this.backups.length;
        this.backups.push({
          files: new Map(src?.fs ?? []),
          config: { ...(src?.config ?? {}) },
          volid: `${storage}:backup/vzdump-qemu-${vmid}-${ctime}.vma.zst`,
          size: 5_368_709_120,
          ctime,
          vmid,
          format: 'vma.zst',
          content: 'backup',
        });
      });
    }

    const qm = /^qemu\/(\d+)(?:\/(.*))?$/.exec(rest);
    if (qm === null) return this.err(404, { message: 'no such path' });
    const vmid = Number(qm[1]);
    const sub = qm[2] ?? '';
    const vm = this.vms.get(vmid);
    if (!vm)
      return this.err(500, { message: `Configuration file 'nodes/${n}/qemu-server/${vmid}.conf' does not exist` });

    if (sub === '' && method === 'DELETE') {
      if (vm.status === 'running') return this.err(500, { message: `VM ${vmid} is running - destroy failed` });
      return this.newTask('qmdestroy', String(vmid), () => this.vms.delete(vmid));
    }
    if (sub === 'clone' && method === 'POST') {
      const newid = Number(this.one(q.newid));
      if (!newid) return this.err(400, { errors: { newid: 'property is missing and it is not optional' } });
      if (this.vms.has(newid))
        return this.err(500, { message: `unable to create VM ${newid}: config file already exists` });
      if (!vm.template && this.one(q.full) !== '1')
        return this.err(500, { message: 'linked clone requires a template' });
      return this.newTask('qmclone', String(vmid), () => {
        const cfg: Record<string, string | number> = {
          ...vm.config,
          scsi0: String(vm.config.scsi0).replace(/(base|vm)-\d+/, `vm-${newid}`),
        };
        if (q.description) cfg.description = this.one(q.description) ?? '';
        this.addVm({ vmid: newid, name: this.one(q.name) ?? `Copy-of-VM-${vm.name}`, config: cfg });
      });
    }
    if (sub === 'config') {
      if (method === 'GET') return { ...vm.config, name: vm.name };
      const patch: Record<string, string | number> = {};
      for (const [k, v] of Object.entries(q))
        patch[k] = k === 'cores' || k === 'memory' ? Number(this.one(v)) : (this.one(v) ?? '');
      if (patch.cores !== undefined && (!Number.isInteger(patch.cores) || (patch.cores as number) < 1))
        return this.err(400, { errors: { cores: 'invalid' } });
      const apply = () => {
        const { name, ...cfg } = patch;
        Object.assign(vm.config, cfg);
        if (typeof name === 'string' && name) vm.name = name; // `name` is a config property shown by /qemu
      };
      if (method === 'POST') return this.newTask('qmconfig', String(vmid), apply);
      apply();
      return null;
    }
    if (sub === 'resize' && method === 'PUT') {
      const disk = this.one(q.disk) ?? '';
      const size = this.one(q.size) ?? '';
      const cur = Number(/size=(\d+)G/.exec(String(vm.config[disk] ?? ''))?.[1]);
      if (!vm.config[disk]) return this.err(500, { message: `disk '${disk}' does not exist` });
      const target = size.startsWith('+') ? cur + Number(size.slice(1, -1)) : Number(size.slice(0, -1));
      if (target < cur) return this.err(500, { message: 'shrinking disks is not supported' });
      return this.newTask('resize', String(vmid), () => {
        vm.config[disk] = String(vm.config[disk]).replace(/size=\d+G/, `size=${target}G`);
      });
    }
    if (sub === 'status/current' && method === 'GET')
      return { vmid, status: vm.status, name: vm.name, qmpstatus: vm.status };
    const sm = /^status\/(start|stop|shutdown|reboot)$/.exec(sub);
    if (sm && method === 'POST') {
      const action = sm[1];
      if (vm.template) return this.err(500, { message: "you can't start a vm if it's a template" });
      return this.newTask(`qm${action}`, String(vmid), () => {
        if (action === 'start' || action === 'reboot') {
          vm.status = 'running';
          vm.agentReadyAt = Date.now() + this.agentDelayMs;
        } else {
          vm.status = 'stopped';
          vm.agentReadyAt = null;
        }
      });
    }
    if (sub.startsWith('agent/')) {
      if (vm.status !== 'running' || vm.agentReadyAt === null || Date.now() < vm.agentReadyAt) {
        return this.err(500, { message: 'QEMU guest agent is not running' });
      }
      const cmd = sub.slice('agent/'.length);
      if (cmd === 'ping' && method === 'POST') return { result: {} };
      if (cmd === 'network-get-interfaces' && method === 'GET') {
        return {
          result: [
            { name: 'lo', 'ip-addresses': [{ 'ip-address': '127.0.0.1', 'ip-address-type': 'ipv4', prefix: 8 }] },
            {
              name: 'eth0',
              'hardware-address': 'bc:24:11:00:00:01',
              'ip-addresses': [
                { 'ip-address': 'fe80::1', 'ip-address-type': 'ipv6', prefix: 64 },
                { 'ip-address': vm.ip, 'ip-address-type': 'ipv4', prefix: 24 },
              ],
            },
          ],
        };
      }
      if (cmd === 'exec' && method === 'POST') {
        const command = Array.isArray(q.command) ? q.command : q.command ? [q.command] : [];
        if (command.length === 0)
          return this.err(400, { errors: { command: 'property is missing and it is not optional' } });
        const input = this.one(q['input-data']);
        this.execs.push({ vmid, command, ...(input !== undefined ? { input } : {}) });
        const pid = ++this.pidSeq;
        this.execResults.set(pid, this.simulateExec(vm, command, input));
        return { pid };
      }
      if (cmd === 'exec-status' && method === 'GET') {
        const r = this.execResults.get(Number(this.one(q.pid)));
        if (!r) return this.err(500, { message: 'pid not found' });
        return {
          exited: 1,
          exitcode: r.exitcode,
          ...(r.out ? { 'out-data': r.out } : {}),
          ...(r.err ? { 'err-data': r.err } : {}),
        };
      }
      if (cmd === 'file-read' && method === 'GET') {
        const f = this.one(q.file) ?? '';
        const c = vm.fs.get(f);
        if (c === undefined) return this.err(500, { message: `can't open file: No such file or directory` });
        return { content: c, bytes: Buffer.byteLength(c) };
      }
      if (cmd === 'file-write' && method === 'POST') {
        const content = this.one(q.content) ?? '';
        if (Buffer.byteLength(content) > 61440)
          return this.err(400, { errors: { content: 'value may only be 61440 characters long' } });
        vm.fs.set(this.one(q.file) ?? '', content);
        return null;
      }
    }
    if (sub === 'sendkey' && method === 'PUT') {
      const key = this.one(q.key) ?? '';
      if (!/^[a-z0-9_-]+$/.test(key)) return this.err(400, { errors: { key: 'invalid format' } });
      this.sentKeys.push({ vmid, key });
      return null;
    }
    return this.err(501, { message: `Method '${method} /nodes/${n}/qemu/${vmid}/${sub}' not implemented` });
  }

  /** file-restore/list: children of `fp` (guest files appear under fileRestoreRoot). */
  private fileList(files: Map<string, string>, fp: string) {
    const b64 = (x: string) => Buffer.from(x, 'utf8').toString('base64');
    const dir = fp === '/' ? '' : fp.replace(/\/$/, '');
    const out = new Map<
      string,
      { filepath: string; text: string; type: string; leaf: number; size?: number; mtime: number }
    >();
    for (const [guest, content] of files) {
      const full = `${this.fileRestoreRoot}${guest}`;
      if (!full.startsWith(`${dir}/`)) continue;
      const restPath = full.slice(dir.length + 1);
      const name = restPath.split('/')[0] ?? '';
      const isFile = !restPath.includes('/');
      const type = isFile ? 'f' : dir === '' ? 'v' : 'd';
      out.set(name, {
        filepath: b64(`${dir}/${name}`),
        text: name,
        type,
        leaf: isFile ? 1 : 0,
        ...(isFile ? { size: Buffer.byteLength(content) } : {}),
        mtime: 1734567890,
      });
    }
    if (out.size === 0 && dir !== '') return this.err(500, { message: `path '${fp}' not found in archive` });
    return [...out.values()];
  }

  /** file-restore/download?tar=1: a fake "tar" (JSON of relative path → content) of a file or folder. */
  private fileDownload(
    files: Map<string, string>,
    fp: string,
  ): Buffer | { status: number; error: Record<string, unknown> } {
    const entries: Record<string, string> = {};
    const base = fp.replace(/\/$/, '');
    const parent = base.slice(0, base.lastIndexOf('/'));
    for (const [guest, content] of files) {
      const full = `${this.fileRestoreRoot}${guest}`;
      if (full === base || full.startsWith(`${base}/`)) entries[full.slice(parent.length + 1)] = content;
    }
    if (Object.keys(entries).length === 0) return this.err(500, { message: `path '${fp}' not found in archive` });
    return Buffer.from(`FAKETAR${JSON.stringify(entries)}`, 'utf8');
  }

  private simulateExec(vm: FakeVm, command: string[], input?: string): { exitcode: number; out: string; err: string } {
    const [exe, ...args] = command;
    if (exe?.endsWith('pc-connector') || exe?.endsWith('pc-connector.exe')) {
      if (args[0] === 'add-user') return { exitcode: 0, out: 'user created\n', err: '' };
      if (args[0] === 'append-file' && args[1] === '--base64') {
        const f = args[2] ?? '';
        const prev = Buffer.from(vm.fs.get(f) ?? '', 'base64');
        vm.fs.set(f, Buffer.concat([prev, Buffer.from(input ?? '', 'base64')]).toString('base64'));
        return { exitcode: 0, out: '', err: '' };
      }
      if (args[0] === 'restore-archive') {
        const opt = (k: string) => args[args.indexOf(k) + 1] ?? '';
        const archive = Buffer.from(vm.fs.get(opt('--archive')) ?? '', 'base64').toString('utf8');
        if (!archive.startsWith('FAKETAR')) return { exitcode: 2, out: '', err: 'not an archive\n' };
        vm.fs.delete(opt('--archive'));
        const entries = JSON.parse(archive.slice(7)) as Record<string, string>;
        const source = opt('--source');
        const guestParent = source.slice(this.fileRestoreRoot.length, source.lastIndexOf('/')) || '/';
        let folder = `${guestParent.replace(/\/$/, '')}/${opt('--folder')}`;
        for (let i = 2; [...vm.fs.keys()].some((k) => k.startsWith(`${folder}/`)); i++)
          folder = `${guestParent.replace(/\/$/, '')}/${opt('--folder')} (${i})`;
        let bytes = 0;
        for (const [rel, content] of Object.entries(entries)) {
          vm.fs.set(`${folder}/${rel}`, content);
          bytes += Buffer.byteLength(content);
        }
        const restoredTo = `${folder}/${source.slice(source.lastIndexOf('/') + 1)}`;
        return { exitcode: 0, out: JSON.stringify({ restoredTo, bytes, items: Object.keys(entries).length }), err: '' };
      }
      if (args[0] === 'screenshot') return { exitcode: 0, out: 'iVBORw0KGgo=\n', err: '' };
      if (args[0] === 'write') {
        vm.fs.set(args[1] ?? '', input ?? '');
        return { exitcode: 0, out: '', err: '' };
      }
      return { exitcode: 0, out: '', err: '' };
    }
    if (exe === 'find') {
      const dir = (args[0] ?? '').replace(/\/$/, '');
      const lines: string[] = [];
      for (const [f, c] of vm.fs) {
        if (f.startsWith(`${dir}/`) && !f.slice(dir.length + 1).includes('/'))
          lines.push(`f\t${Buffer.byteLength(c)}\t1734567890.5\t${f.slice(dir.length + 1)}`);
      }
      return { exitcode: 0, out: lines.length ? `${lines.join('\n')}\n` : '', err: '' };
    }
    if (exe === 'gio' && args[0] === 'trash') {
      const f = args[2] ?? '';
      if (!vm.fs.delete(f)) return { exitcode: 1, out: '', err: `gio: file://${f}: No such file or directory\n` };
      return { exitcode: 0, out: '', err: '' };
    }
    if (exe === '/bin/sh' && args[0] === '-c') {
      const c = args[1] ?? '';
      if (c.startsWith('echo ')) return { exitcode: 0, out: `${c.slice(5)}\n`, err: '' };
      return { exitcode: 127, out: '', err: `sh: 1: ${c.split(' ')[0]}: not found\n` };
    }
    if (exe === 'xdg-open' || exe === 'rundll32.exe') return { exitcode: 0, out: '', err: '' };
    if (exe === 'cmd.exe') return { exitcode: 0, out: ' Volume in drive C has no label.\r\n', err: '' };
    return { exitcode: 127, out: '', err: `${exe}: not found\n` };
  }
}
