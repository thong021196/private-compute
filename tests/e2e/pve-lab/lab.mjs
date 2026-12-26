/**
 * A stand-in for a Proxmox VE server on a machine that has QEMU but no Proxmox VE: the few `qm`/`pvesh` commands our
 * installer uses and the REST calls our agent makes, carried out with real virtual machines. What it proves is that a
 * computer made from our template boots, takes its account, shows its desktop and obeys AI agents; it says nothing
 * about Proxmox VE itself. See README.md next to this file.
 *
 *   lab.mjs qm|pvesh ARGS…     the commands (run.sh puts wrappers with these names on PATH)
 *   lab.mjs serve PORT         the REST API, http
 */
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';

const DIR = process.env.LAB_DIR ?? '/srv/pve-lab';
const BRIDGE = process.env.LAB_BRIDGE ?? 'vmbr0';
const MAX_MB = Number(process.env.LAB_MAX_MB ?? 2048); // the computer may be smaller than what is asked for
const at = (id, f) => path.join(DIR, String(id), f);
const ids = () =>
  fs
    .readdirSync(DIR)
    .filter((f) => /^\d+$/.test(f))
    .map(Number)
    .sort((a, b) => a - b);
const load = (id) => JSON.parse(fs.readFileSync(at(id, 'config.json'), 'utf8'));
const save = (id, c) => fs.writeFileSync(at(id, 'config.json'), JSON.stringify(c, null, 1));
const nextId = () => {
  let id = 100;
  while (ids().includes(id)) id++;
  return id;
};
const img = (args) => execFileSync('qemu-img', args, { encoding: 'utf8' });
const sizeOf = (id) =>
  `${Math.round(JSON.parse(img(['info', '-U', '--output=json', at(id, 'disk.qcow2')]))['virtual-size'] / 2 ** 30)}G`;

const pidOf = (id) => {
  try {
    const pid = Number(fs.readFileSync(at(id, 'pid'), 'utf8'));
    process.kill(pid, 0);
    return pid;
  } catch {
    return null;
  }
};

// ---------- commands ----------
function options(args) {
  const o = {};
  for (let i = 0; i < args.length; i += 2) {
    if (!args[i].startsWith('--')) throw new Error(`unexpected ${args[i]}`);
    o[args[i].slice(2)] = args[i + 1];
  }
  return o;
}

function apply(id, o) {
  const c = { ...load(id), ...o };
  const from = /import-from=([^,]+)/.exec(o.scsi0 ?? '')?.[1];
  if (from) {
    img(['convert', '-O', 'qcow2', from, at(id, 'disk.qcow2')]);
    c.scsi0 = `local-lvm:vm-${id}-disk-0,size=${sizeOf(id)}`;
  }
  save(id, c);
}

function qm([cmd, ...args]) {
  if (cmd === 'list') {
    console.log('      VMID NAME                 STATUS     MEM(MB)    BOOTDISK(GB) PID');
    for (const id of ids()) console.log(`       ${id} ${load(id).name} stopped 4096 24.00 0`);
    return;
  }
  const [id, ...rest] = args;
  if (cmd === 'create') {
    fs.mkdirSync(path.join(DIR, id), { recursive: true });
    save(id, {});
    apply(id, options(rest));
  } else if (cmd === 'set') apply(id, options(rest));
  else if (cmd === 'template') save(id, { ...load(id), template: 1 });
  else if (cmd === 'destroy') fs.rmSync(path.join(DIR, id), { recursive: true });
  else throw new Error(`qm ${cmd}: not in the lab`);
}

// ---------- virtual machines ----------
function start(id) {
  if (pidOf(id)) return;
  const c = load(id);
  const mac = `52:54:00:77:00:${(id % 256).toString(16).padStart(2, '0')}`;
  const seed = at(id, 'seed');
  fs.mkdirSync(seed, { recursive: true });
  fs.writeFileSync(path.join(seed, 'meta-data'), `instance-id: lab-${id}\n`);
  fs.writeFileSync(path.join(seed, 'user-data'), `#cloud-config\nhostname: ${c.name}\nmanage_etc_hosts: true\n`);
  fs.writeFileSync(
    path.join(seed, 'network-config'),
    `version: 2\nethernets:\n  nic:\n    match: { macaddress: "${mac}" }\n    dhcp4: true\n`,
  );
  execFileSync('genisoimage', ['-quiet', '-V', 'cidata', '-J', '-r', '-o', at(id, 'seed.iso'), seed]);
  const log = fs.openSync(at(id, 'console.log'), 'a');
  const p = spawn(
    'qemu-system-x86_64',
    [
      ...['-name', c.name, '-accel', fs.existsSync('/dev/kvm') ? 'kvm' : 'tcg,thread=multi', '-cpu', 'max'],
      ...['-smp', String(c.cores), '-m', String(Math.min(Number(c.memory), MAX_MB)), '-display', 'none', '-no-reboot'],
      // The kernel is handed over, so that the test image needs no boot loader; a real cloud image has one.
      ...['-kernel', process.env.LAB_KERNEL, '-initrd', process.env.LAB_INITRD],
      ...['-append', 'root=LABEL=cloudimg-rootfs ro console=ttyS0', '-serial', 'stdio'],
      ...['-drive', `file=${at(id, 'disk.qcow2')},if=virtio,cache=unsafe`, '-cdrom', at(id, 'seed.iso')],
      ...['-netdev', `bridge,id=n,br=${BRIDGE}`, '-device', `virtio-net-pci,netdev=n,mac=${mac}`],
      ...['-device', 'virtio-serial', '-chardev', `socket,id=ga,path=${at(id, 'ga.sock')},server=on,wait=off`],
      ...['-device', 'virtserialport,chardev=ga,name=org.qemu.guest_agent.0'],
    ],
    { detached: true, stdio: ['ignore', log, log] },
  );
  p.unref();
  fs.writeFileSync(at(id, 'pid'), String(p.pid));
}

const until = async (ok, ms) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 200)))
    if (ok()) return true;
  return false;
};

async function stop(id) {
  const pid = pidOf(id);
  if (!pid) return;
  await agent(id, 'guest-shutdown', {}, 2000).catch(() => undefined);
  if (!(await until(() => !pidOf(id), 60_000))) process.kill(pid, 'SIGKILL');
  await until(() => !pidOf(id), 5000);
}

/** One call to the QEMU guest agent, the way Proxmox VE makes them. */
function agent(id, execute, args = {}, ms = 10_000) {
  return new Promise((resolve, reject) => {
    const s = net.connect(at(id, 'ga.sock'));
    const sync = Math.floor(Math.random() * 2 ** 31);
    let text = '';
    let synced = false;
    const t = setTimeout(() => done(new Error('QEMU guest agent is not running')), ms);
    const done = (e, v) => {
      clearTimeout(t);
      s.destroy();
      e ? reject(e) : resolve(v);
    };
    s.on('error', done);
    s.on('data', (d) => {
      text += d;
      for (let nl = text.indexOf('\n'); nl >= 0; nl = text.indexOf('\n')) {
        const line = text.slice(0, nl);
        text = text.slice(nl + 1);
        const m = JSON.parse(line.replace(/^\xff+/, '') || '{}');
        if (!synced) {
          synced = m.return === sync;
          if (synced) s.write(`${JSON.stringify({ execute, arguments: args })}\n`);
        } else if (m.error) done(new Error(m.error.desc));
        else done(null, m.return);
      }
    });
    s.write(`${JSON.stringify({ execute: 'guest-sync', arguments: { id: sync } })}\n`);
  });
}

// ---------- REST ----------
const tasks = new Map();
function task(work) {
  const upid = `UPID:lab:${randomUUID()}:`;
  tasks.set(upid, { status: 'running' });
  work()
    .then(() => tasks.set(upid, { status: 'stopped', exitstatus: 'OK' }))
    .catch((e) => tasks.set(upid, { status: 'stopped', exitstatus: e.message }));
  return upid;
}
const ascii = (s) => {
  if ([...s].some((c) => c > '~')) throw new Error('Wide character in subroutine entry'); // what Proxmox VE does
  return Buffer.from(s, 'latin1').toString('base64');
};

async function rest(method, p, q) {
  if (p === '/version') return { version: 'lab' };
  if (p === '/cluster/nextid') return String(nextId());
  const t = /^\/nodes\/lab\/tasks\/(.+)\/status$/.exec(p);
  if (t) return tasks.get(decodeURIComponent(t[1]));
  if (p === '/nodes/lab/status')
    return { cpu: 0.1, cpuinfo: { cpus: 8 }, memory: { total: 32 * 2 ** 30, used: 2 ** 30 } };
  if (/^\/nodes\/lab\/storage\/[^/]+\/status$/.test(p)) return { total: 1000 * 2 ** 30, used: 50 * 2 ** 30 };
  if (p === '/nodes/lab/qemu')
    return ids().map((id) => {
      const c = load(id);
      return {
        vmid: id,
        name: c.name,
        status: pidOf(id) ? 'running' : 'stopped',
        ...(c.template ? { template: 1 } : {}),
      };
    });
  const [, vmid, sub] = /^\/nodes\/lab\/qemu\/(\d+)(\/.*)?$/.exec(p) ?? [];
  const id = Number(vmid);
  if (!ids().includes(id)) throw Object.assign(new Error(`VM ${vmid} does not exist`), { status: 404 });
  if (sub === '/config' && method === 'GET') return load(id);
  if (sub === '/config') return task(async () => apply(id, Object.fromEntries(q)));
  if (sub === '/clone') {
    const to = Number(q.get('newid'));
    fs.mkdirSync(path.join(DIR, String(to)));
    const { template, ...c } = load(id);
    save(to, { ...c, name: q.get('name'), scsi0: c.scsi0.replace(`vm-${id}-`, `vm-${to}-`) });
    return task(async () => fs.copyFileSync(at(id, 'disk.qcow2'), at(to, 'disk.qcow2')));
  }
  if (sub === '/resize')
    return task(async () => {
      img(['resize', '-q', at(id, 'disk.qcow2'), q.get('size')]);
      apply(id, { scsi0: load(id).scsi0.replace(/size=.*/, `size=${sizeOf(id)}`) });
    });
  if (sub === '/status/current') return { status: pidOf(id) ? 'running' : 'stopped' };
  if (sub === '/status/start') return task(async () => start(id));
  if (sub === '/status/stop' || sub === '/status/shutdown') return task(() => stop(id));
  if (sub === '/status/reboot') return task(() => stop(id).then(() => start(id)));
  if (!sub && method === 'DELETE')
    return task(async () => {
      if (pidOf(id)) process.kill(pidOf(id), 'SIGKILL');
      fs.rmSync(path.join(DIR, String(id)), { recursive: true });
    });
  if (sub === '/agent/ping') return { result: await agent(id, 'guest-ping', {}, 3000) };
  if (sub === '/agent/network-get-interfaces') return { result: await agent(id, 'guest-network-get-interfaces') };
  if (sub === '/agent/exec') {
    const [cmd, ...arg] = q.getAll('command');
    const input = q.get('input-data');
    if (input?.length > 64 * 1024) throw new Error('input-data: value may only be 65536 characters long');
    return agent(id, 'guest-exec', {
      path: cmd,
      arg,
      'capture-output': true,
      ...(input === null ? {} : { 'input-data': ascii(input) }),
    });
  }
  if (sub === '/agent/exec-status') {
    const r = await agent(id, 'guest-exec-status', { pid: Number(q.get('pid')) });
    const text = (k) => (r[k] ? { [k]: Buffer.from(r[k], 'base64').toString('latin1') } : {});
    return { ...r, exited: r.exited ? 1 : 0, ...text('out-data'), ...text('err-data') };
  }
  throw Object.assign(new Error(`${method} ${p}: not in the lab`), { status: 501 });
}

function serve(port) {
  http
    .createServer(async (req, res) => {
      const url = new URL(req.url, 'http://lab');
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const q = new URLSearchParams(chunks.length ? Buffer.concat(chunks).toString() : url.search);
      const answer = (status, body) =>
        res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      if (req.headers.authorization !== 'PVEAPIToken=pc-host@pve!agent=lab')
        return answer(401, { message: 'no ticket' });
      rest(req.method, url.pathname.replace('/api2/json', ''), q).then(
        (data) => answer(200, { data: data ?? null }),
        (e) => answer(e.status ?? 500, { data: null, message: e.message }),
      );
    })
    .listen(port, '127.0.0.1');
}

fs.mkdirSync(DIR, { recursive: true });
const [what, ...args] = process.argv.slice(2);
if (what === 'qm') qm(args);
else if (what === 'pvesh' && args.join(' ') === 'get /cluster/nextid') console.log(nextId());
else if (what === 'serve') serve(Number(args[0]));
else throw new Error(`${what} ${args.join(' ')}: not in the lab`);
