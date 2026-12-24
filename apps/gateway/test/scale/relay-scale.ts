/**
 * Screens at scale: many people working on their computers at once through ONE gateway process.
 *
 *   SCALE_SCREENS=1000 npm run scale:screens -w @pc/gateway
 *
 * browser (this process) ⇄ gateway (dist/main.js) ⇄ guacd stand-in ⇄ relay ⇄ agents (dist/cli.js) ⇄ computers
 *
 * guacd and the computers are stand-ins in a child process: they produce the traffic of office work (picture updates
 * of 4 KB) but do not decode RDP, so guacd's own CPU is NOT part of the result. Each screen also types: the time
 * from a key press to the computer's answer in the browser covers the gateway four times and the agent twice.
 * Fails when a screen does not open, drops, or answers slowly.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTestDb } from '@pc/core/testing';
import WebSocket from 'ws';
import { encryptDesktopToken } from '../../src/desktop';
import { decode, enc, InstructionSplitter, opcodeOf } from '../../src/guac';

const SCREENS = Number(process.env.SCALE_SCREENS ?? 1000);
const HOSTS = Number(process.env.SCALE_HOSTS ?? 10);
const SECONDS = Number(process.env.SCALE_DURATION_SEC ?? 45);
const UPDATES_PER_SEC = Number(process.env.SCALE_UPDATES ?? 4);
const TARGETS = { dropped: 0, keyP95Ms: 100, rssMaxMb: 1024 };
const FRAME = 3000; // bytes; 4 KB as base64 in the browser
const self = fileURLToPath(import.meta.url);
const gatewayDir = path.resolve(path.dirname(self), '../..');
const root = path.resolve(gatewayDir, '../..');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const listen = (s: net.Server) =>
  new Promise<number>((r) => s.listen(0, '127.0.0.1', 4096, () => r((s.address() as net.AddressInfo).port)));
const pct = (v: number[], p: number) =>
  [...v].sort((a, b) => a - b)[Math.max(0, Math.ceil((p / 100) * v.length) - 1)] ?? 0;

/** Child process: every computer and the guacd stand-in. */
async function standIns() {
  const frame = (type: string) => Buffer.concat([Buffer.from(type), randomBytes(FRAME - 1)]);
  const computers = net.createServer({ noDelay: true }, (s) => {
    s.on('error', () => undefined);
    let h: NodeJS.Timeout | undefined;
    const first = setTimeout(
      () => {
        h = setInterval(() => s.write(frame('U')), 1000 / UPDATES_PER_SEC);
      },
      Math.random() * (1000 / UPDATES_PER_SEC),
    );
    s.on('data', () => s.write(frame('K')));
    s.on('close', () => {
      clearTimeout(first);
      clearInterval(h);
    });
  });
  const names = ['VERSION_1_5_0', 'hostname', 'port', 'username', 'password', 'domain'];
  let n = 0;
  const guacd = net.createServer({ noDelay: true }, (s) => {
    s.on('error', () => undefined);
    const split = new InstructionSplitter();
    let rdp: net.Socket | null = null;
    s.on('data', (d) => {
      for (const ins of split.push(d)) {
        const op = opcodeOf(ins);
        if (op === 'select') s.write(enc('args', ...names));
        else if (op === 'connect' && !rdp) {
          const v = decode(ins).slice(1);
          rdp = net.connect({ port: Number(v[2]), host: v[1], noDelay: true });
          rdp.on('error', () => undefined);
          rdp.on('close', () => s.destroy());
          let buf = Buffer.alloc(0);
          rdp.on('data', (x) => {
            buf = Buffer.concat([buf, x]);
            for (; buf.length >= FRAME; buf = buf.subarray(FRAME))
              s.write(enc(buf[0] === 0x4b ? 'pong' : 'blob', 1, buf.subarray(0, FRAME).toString('base64')));
          });
          s.write(enc('ready', `$c${++n}`));
        } else if (op === 'key') rdp?.write('k');
      }
    });
    s.on('close', () => rdp?.destroy());
  });
  process.send?.({ computers: await listen(computers), guacd: await listen(guacd) });
}

function proc(pid: number) {
  const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const rss = /VmRSS:\s+(\d+)/.exec(fs.readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1];
  return { rssMb: Number(rss) / 1024, cpu: (Number(f[11]) + Number(f[12])) / 100 };
}

async function main() {
  const t = await createTestDb();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-screens-'));
  const kids: ChildProcess[] = [];
  process.once('exit', () => {
    for (const k of kids) k.kill('SIGKILL');
  });
  const q = (s: string, v: unknown[] = []) => t.db.$client.query(s, v);
  await q(`insert into orgs (id, name, slug) values ('org_s', 'Screens', 'screens')`);
  await q(
    `insert into users (id, email, name) select 'usr_' || i, 'u' || i || '@s.vn', 'U' from generate_series(1, $1::int) i`,
    [SCREENS],
  );
  await q(
    `insert into memberships (org_id, user_id, role, status) select 'org_s', 'usr_' || i, 'member', 'active' from generate_series(1, $1::int) i`,
    [SCREENS],
  );
  const pair = spawn(process.execPath, ['--import', 'tsx', self, 'stand-ins'], {
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    cwd: gatewayDir,
  });
  kids.push(pair);
  const ports = await new Promise<{ computers: number; guacd: number }>((r) =>
    pair.once('message', (m) => r(m as { computers: number; guacd: number })),
  );
  const key = randomBytes(32);
  const free = net.createServer();
  const port = await listen(free);
  await new Promise((r) => free.close(r));
  const log = fs.openSync(path.join(os.tmpdir(), 'pc-gateway-screens.log'), 'w');
  const gw = spawn(process.execPath, ['dist/main.js'], {
    cwd: gatewayDir,
    stdio: ['ignore', log, log],
    env: {
      ...process.env,
      NODE_ENV: 'production',
      DATABASE_URL: t.url,
      GATEWAY_HOST: '127.0.0.1',
      GATEWAY_PORT: String(port),
      GUACD_HOST: '127.0.0.1',
      GUACD_PORT: String(ports.guacd),
      GATEWAY_DESKTOP_RECHECK_MS: '3600000', // these people have no real sign-in session
      DESKTOP_TOKEN_KEY: key.toString('hex'),
      DATA_ENC_KEY: randomBytes(32).toString('hex'),
      LOG_LEVEL: 'warn',
    },
  });
  kids.push(gw);
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    if (
      await fetch(`${base}/health`).then(
        (r) => r.ok,
        () => false,
      )
    )
      break;
    await sleep(100);
  }
  for (let i = 0; i < HOSTS; i++) {
    const token = `pch_${randomBytes(24).toString('base64url')}`;
    await q(
      `insert into hosts (id, org_id, name, platform, kind, status, os, cpu_cores, ram_mb, disk_gb, disk_used_gb, agent_version, token_hash)
       values ($1, 'org_s', $1, 'pc', 'pc', 'registering', 'x', 4, 8192, 100, 1, '1.0.0', $2)`,
      [`hst_${i}`, createHash('sha256').update(token).digest('hex')],
    );
    const file = path.join(dir, `${i}.json`);
    fs.writeFileSync(
      file,
      JSON.stringify({
        server: base,
        hostId: `hst_${i}`,
        token,
        platform: 'pc',
        name: `h${i}`,
        driver: { pc: { rdpPort: ports.computers } },
      }),
      { mode: 0o600 },
    );
    kids.push(
      spawn(process.execPath, [path.join(root, 'apps/host-agent/dist/cli.js'), 'run', '--config', file], {
        stdio: 'ignore',
        env: { ...process.env, PC_LOG_LEVEL: 'error' },
      }),
    );
  }
  for (let i = 0; i < 200; i++) {
    const r = await q(`select count(*)::int as n from hosts where status = 'online'`);
    if (r.rows[0].n === HOSTS) break;
    await sleep(200);
  }
  const idle = proc(gw.pid as number);

  let opened = 0;
  let dropped = 0;
  let bytes = 0;
  let ending = false;
  const openMs: number[] = [];
  const keyMs: number[] = [];
  const errors = new Map<string, number>();
  const sockets: WebSocket[] = [];
  const open = (i: number) =>
    new Promise<void>((resolve) => {
      const token = encryptDesktopToken(
        {
          connection: { type: 'rdp', settings: { hostname: 'relay.invalid', port: 3389 } },
          machineId: `mch_${i}`,
          machineRef: 'this-pc',
          hostId: `hst_${i % HOSTS}`,
          orgId: 'org_s',
          userId: `usr_${i + 1}`,
          mode: 'use',
          sid: `sid_${i}`,
          viewRequestId: null,
          until: null,
          joinOnly: false,
          exp: Date.now() + 60_000,
          jti: randomBytes(9).toString('hex'),
        },
        key,
      );
      const t0 = performance.now();
      const ws = new WebSocket(`${base.replace('http', 'ws')}/v1/desktop?token=${encodeURIComponent(token)}`, [
        'guacamole',
      ]);
      sockets.push(ws);
      const split = new InstructionSplitter();
      let live = false;
      let sent = 0;
      let timer: NodeJS.Timeout | undefined;
      ws.on('error', () => undefined);
      ws.on('message', (d: Buffer) => {
        bytes += d.length;
        for (const ins of split.push(d)) {
          const op = opcodeOf(ins);
          if (op === 'required') {
            for (const [k, v] of ['lan', 'pw', ''].entries())
              ws.send(
                enc('argv', k, 'text/plain', ['username', 'password', 'domain'][k] as string) +
                  (v ? enc('blob', k, Buffer.from(v).toString('base64')) : '') +
                  enc('end', k),
              );
          } else if (op === 'blob' && !live) {
            live = true;
            opened++;
            openMs.push(performance.now() - t0);
            const type = () => {
              sent = performance.now();
              ws.send(enc('key', 97, 1));
            };
            timer = setTimeout(() => {
              type();
              timer = setInterval(type, 1000);
            }, Math.random() * 1000);
            resolve();
          } else if (op === 'pong') keyMs.push(performance.now() - sent);
          else if (op === 'error') {
            const e = decode(ins)[1] ?? '';
            errors.set(e, (errors.get(e) ?? 0) + 1);
          }
        }
      });
      ws.on('close', () => {
        clearInterval(timer);
        if (!ending) dropped++;
        resolve();
      });
    });
  const t0 = Date.now();
  let next = 0;
  await Promise.all(
    Array.from({ length: 25 }, async () => {
      while (next < SCREENS) await open(next++);
    }),
  );
  const openAllMs = Date.now() - t0;
  await sleep(2000);
  keyMs.length = 0;
  bytes = 0;
  const a = proc(gw.pid as number);
  let rssMax = a.rssMb;
  for (let i = 0; i < SECONDS; i++) {
    await sleep(1000);
    rssMax = Math.max(rssMax, proc(gw.pid as number).rssMb);
  }
  const b = proc(gw.pid as number);
  const result = {
    at: new Date().toISOString(),
    cpus: os.cpus().length,
    screens: SCREENS,
    agents: HOSTS,
    opened,
    dropped,
    errors: Object.fromEntries(errors),
    openAllMs,
    openP95Ms: Math.round(pct(openMs, 95)),
    keySamples: keyMs.length,
    keyP50Ms: Math.round(pct(keyMs, 50) * 10) / 10,
    keyP95Ms: Math.round(pct(keyMs, 95) * 10) / 10,
    keyP99Ms: Math.round(pct(keyMs, 99) * 10) / 10,
    toBrowsersMbitPerSec: Math.round((bytes * 8) / 1e6 / SECONDS),
    gatewayCpuPct: Math.round(((b.cpu - a.cpu) / SECONDS) * 100),
    gatewayRssMb: { idle: Math.round(idle.rssMb), max: Math.round(rssMax) },
    targets: TARGETS,
  };
  ending = true;
  for (const w of sockets) w.close();
  const cleanupAt = Date.now();
  let left = -1;
  while (Date.now() - cleanupAt < 15_000 && left !== 0) {
    await sleep(200);
    left = Number(/^pc_gateway_desktop_relays_active (\d+)/m.exec(await (await fetch(`${base}/metrics`)).text())?.[1]);
  }
  const pass =
    opened === SCREENS &&
    dropped === 0 &&
    left === 0 &&
    result.keyP95Ms <= TARGETS.keyP95Ms &&
    rssMax <= TARGETS.rssMaxMb;
  const out = { ...result, relaysLeftAfterClose: left, pass };
  console.log(JSON.stringify(out, null, 2));
  fs.writeFileSync(
    process.env.SCALE_RESULTS_FILE ?? path.join(root, 'tests/load/results/gateway-screens.json'),
    `${JSON.stringify(out, null, 2)}\n`,
  );
  for (const k of kids) k.kill('SIGTERM');
  await sleep(1500);
  await t.drop();
  fs.rmSync(dir, { recursive: true, force: true });
  process.exit(pass ? 0 : 1);
}

if (process.argv[2] === 'stand-ins') void standIns();
else
  main().catch((e) => {
    console.error(e);
    process.exit(2);
  });
