/**
 * Gateway scale harness — SPEC §0.4: 4,200 concurrent host-agent WebSockets, heartbeat every 5 s,
 * 0 unexpected disconnects, heartbeat→DB lag ≤ 10 s, gateway RSS ≤ 512 MB.
 *
 *   npm run scale -w @pc/gateway            (builds dist/ first)
 *   SCALE_HOSTS=4200 SCALE_DURATION_SEC=60 SCALE_HEARTBEAT_SEC=5 npm run scale -w @pc/gateway
 *
 * What it does:
 *  1. creates a fresh database from the migrated template (createTestDb) and seeds 3,000 orgs and
 *     4,200 hosts directly with known tokens (token_hash = sha256(token));
 *  2. starts the production gateway build (`node dist/main.js`) as a separate process so its RSS and
 *     CPU are measured on their own (from /proc);
 *  3. opens 4,200 lightweight `ws` clients from this single process (at most 250 handshakes in
 *     flight), each sending hello and then a heartbeat every 5 s with a random phase;
 *  4. polls `hosts.last_seen_at` every 500 ms and computes heartbeat→DB lag per host as
 *     (time the new value was observed) − (send time of the newest heartbeat ≤ last_seen_at);
 *  5. scrapes /metrics every second (flush duration, batch size, gateway-side lag);
 *  6. disconnects every client, checks the gateway released them, stops the gateway (SIGTERM) and
 *     writes tests/load/results/gateway-scale.json. Exit code 1 when a target is missed.
 *
 * File descriptors: each client and each server socket uses one descriptor; this process and the
 * gateway each need > 4,200 (+ DB connections). Raise the limit first if needed: `ulimit -n 20000`.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTestDb, type TestDb } from '@pc/core/testing';
import WebSocket from 'ws';

const HOSTS = Number(process.env.SCALE_HOSTS ?? 4200);
const ORGS = Math.min(Number(process.env.SCALE_ORGS ?? 3000), HOSTS);
const DURATION_SEC = Number(process.env.SCALE_DURATION_SEC ?? 60);
const HEARTBEAT_SEC = Number(process.env.SCALE_HEARTBEAT_SEC ?? 5);
const CONNECT_CONCURRENCY = Number(process.env.SCALE_CONNECT_CONCURRENCY ?? 250);
const TARGETS = { unexpectedDisconnects: 0, lagMaxMs: 10_000, rssMaxMb: 512 };

const here = path.dirname(fileURLToPath(import.meta.url));
const gatewayDir = path.resolve(here, '../..');
const repoRoot = path.resolve(gatewayDir, '../..');
const resultsFile = process.env.SCALE_RESULTS_FILE ?? path.join(repoRoot, 'tests/load/results/gateway-scale.json');

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (msg: string, extra: Record<string, unknown> = {}) =>
  process.stdout.write(`${JSON.stringify({ t: new Date().toISOString(), msg, ...extra })}\n`);

function pct(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)] ?? 0;
}
const round = (n: number, d = 1) => Math.round(n * 10 ** d) / 10 ** d;
/** Max without spreading (spreading 100k+ samples overflows the call stack). */
const maxOf = (values: number[]): number => values.reduce((m, v) => Math.max(m, v), 0);

function fdLimit(): number | null {
  try {
    const line = fs
      .readFileSync('/proc/self/limits', 'utf8')
      .split('\n')
      .find((l) => l.startsWith('Max open files'));
    return line ? Number(line.split(/\s+/)[3]) : null;
  } catch {
    return null;
  }
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

// ---------------------------------------------------------------- process sampling (/proc)
const CLK_TCK = 100;
function procSample(pid: number): { rssMb: number; cpuSec: number } | null {
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const rssKb = Number(/VmRSS:\s+(\d+)/.exec(status)?.[1] ?? 0);
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const utime = Number(fields[11]);
    const stime = Number(fields[12]);
    return { rssMb: rssKb / 1024, cpuSec: (utime + stime) / CLK_TCK };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- seeding
async function seed(t: TestDb): Promise<{ ids: string[]; tokens: string[] }> {
  const started = Date.now();
  const tag = randomBytes(3).toString('hex');
  const orgIds = Array.from({ length: ORGS }, (_, i) => `org_scale${tag}${i}`);
  await t.db.$client.query(
    `insert into orgs (id, name, slug) select id, 'Scale Org ' || ord, 'scale-${tag}-' || ord
       from unnest($1::text[]) with ordinality as x(id, ord)`,
    [orgIds],
  );
  const ids: string[] = [];
  const tokens: string[] = [];
  const hashes: string[] = [];
  const owners: string[] = [];
  for (let i = 0; i < HOSTS; i++) {
    const token = `pch_scale_${i}_${randomBytes(16).toString('base64url')}`;
    ids.push(`hst_scale${tag}${i}`);
    tokens.push(token);
    hashes.push(sha256(token));
    owners.push(orgIds[i % ORGS] as string);
  }
  await t.db.$client.query(
    `insert into hosts (id, org_id, name, platform, status, os, cpu_cores, ram_mb, disk_gb, disk_used_gb, agent_version, token_hash)
     select id, org, 'Scale host ' || ord, 'mock', 'registering', 'Mock', 16, 65536, 2000, 100, '1.0.0', hash
       from unnest($1::text[], $2::text[], $3::text[]) with ordinality as x(id, org, hash, ord)`,
    [ids, owners, hashes],
  );
  log('seeded', { orgs: ORGS, hosts: HOSTS, ms: Date.now() - started });
  return { ids, tokens };
}

// ---------------------------------------------------------------- clients
interface Client {
  i: number;
  hostId: string;
  ws: WebSocket | null;
  startedAt: number;
  welcomeAt: number | null;
  closing: boolean;
  closed: boolean;
  timer: NodeJS.Timeout | null;
  sends: number[]; // recent heartbeat send times (ring, newest last)
  beatsSent: number;
}

async function main() {
  const limit = fdLimit();
  if (limit !== null && limit < HOSTS + 1000) {
    log('WARNING: open-file limit too low; run `ulimit -n 20000` first', { limit });
  }
  const t = await createTestDb();
  let gateway: ChildProcess | null = null;
  const clients: Client[] = [];
  // Never leave the gateway process or the database behind, even if a sampler throws.
  process.once('exit', () => gateway?.kill('SIGKILL'));
  process.once('uncaughtException', (e) => {
    log('scale harness crashed', { error: e.stack ?? String(e) });
    gateway?.kill('SIGKILL');
    void t.drop().finally(() => process.exit(2));
  });
  try {
    const { ids, tokens } = await seed(t);
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const gwLog = fs.createWriteStream(path.join(os.tmpdir(), 'pc-gateway-scale.log'));
    gateway = spawn(process.execPath, ['dist/main.js'], {
      cwd: gatewayDir,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        DATABASE_URL: t.url,
        GATEWAY_HOST: '127.0.0.1',
        GATEWAY_PORT: String(port),
        GATEWAY_HEARTBEAT_SEC: String(HEARTBEAT_SEC),
        LOG_LEVEL: 'warn',
        DESKTOP_TOKEN_KEY: randomBytes(32).toString('hex'),
        DATA_ENC_KEY: randomBytes(32).toString('hex'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    gateway.stdout?.pipe(gwLog);
    gateway.stderr?.pipe(gwLog);
    const gwPid = gateway.pid as number;
    for (let i = 0; i < 100; i++) {
      try {
        if ((await fetch(`${base}/health`)).ok) break;
      } catch {
        /* starting */
      }
      await sleep(100);
    }
    const idle = procSample(gwPid);
    log('gateway started', { pid: gwPid, port, rssMb: round(idle?.rssMb ?? 0) });

    // ------------------------------------------------ samplers
    const rss: number[] = [];
    const cpu: { t: number; pct: number }[] = [];
    let lastCpu = procSample(gwPid);
    let lastCpuAt = Date.now();
    const procTimer = setInterval(() => {
      const s = procSample(gwPid);
      if (!s) return;
      rss.push(s.rssMb);
      const now = Date.now();
      if (lastCpu) cpu.push({ t: now, pct: ((s.cpuSec - lastCpu.cpuSec) / ((now - lastCpuAt) / 1000)) * 100 });
      lastCpu = s;
      lastCpuAt = now;
    }, 1000);

    const flushMs: number[] = [];
    const batch: number[] = [];
    const gwLag: number[] = [];
    let lastFlushes = 0;
    const scrape = async () => {
      try {
        const text = await (await fetch(`${base}/metrics`)).text();
        const val = (name: string) => Number(new RegExp(`^${name} ([0-9.e+-]+)$`, 'm').exec(text)?.[1] ?? Number.NaN);
        const flushes = val('pc_gateway_heartbeat_flushes_total');
        if (Number.isFinite(flushes) && flushes > lastFlushes) {
          lastFlushes = flushes;
          flushMs.push(val('pc_gateway_heartbeat_flush_seconds') * 1000);
          batch.push(val('pc_gateway_heartbeat_flush_batch_size'));
          gwLag.push(val('pc_gateway_heartbeat_lag_seconds') * 1000);
        }
        return { text, val };
      } catch {
        return null;
      }
    };
    const metricsTimer = setInterval(() => void scrape(), 1000);

    // DB lag sampler
    const byId = new Map<string, Client>();
    const lastSeen = new Map<string, number>();
    const lags: number[] = [];
    let maxStaleMs = 0;
    let measuring = false;
    let polling = false;
    const pollDb = async () => {
      if (polling) return;
      polling = true;
      try {
        const r = await t.db.$client.query<{ id: string; ls: string | null }>(
          'select id, (extract(epoch from last_seen_at) * 1000)::float8 as ls from hosts where id = any($1::text[])',
          [ids],
        );
        const observedAt = Date.now();
        for (const row of r.rows) {
          if (row.ls === null) continue;
          const ls = Number(row.ls);
          const prev = lastSeen.get(row.id);
          const c = byId.get(row.id);
          if (measuring && c?.welcomeAt && !c.closing) maxStaleMs = Math.max(maxStaleMs, observedAt - ls);
          if (prev === ls) continue;
          lastSeen.set(row.id, ls);
          if (!c) continue;
          let sentAt = -1;
          for (const s of c.sends) if (s <= ls + 1 && s > sentAt) sentAt = s;
          if (sentAt > 0) lags.push(observedAt - sentAt);
        }
      } finally {
        polling = false;
      }
    };
    const dbTimer = setInterval(() => void pollDb(), 500);

    // ------------------------------------------------ connect
    let unexpected = 0;
    const unexpectedCodes: Record<string, number> = {};
    let errors = 0;
    let failedConnects = 0;
    const wsBase = `ws://127.0.0.1:${port}/v1/agent`;
    const capacity = { cpuCores: 16, ramMb: 65536, diskGb: 2000, diskUsedGb: 100 };
    const connectOne = (c: Client) =>
      new Promise<void>((resolve) => {
        c.startedAt = Date.now();
        const ws = new WebSocket(wsBase, {
          headers: { authorization: `Bearer ${tokens[c.i]}` },
          perMessageDeflate: false,
          handshakeTimeout: 30_000,
        });
        c.ws = ws;
        let settled = false;
        const done = () => {
          if (!settled) {
            settled = true;
            resolve();
          }
        };
        ws.on('open', () => {
          c.sends.push(Date.now());
          ws.send(
            JSON.stringify({ v: 1, type: 'hello', hostId: c.hostId, agentVersion: '1.0.0', capacity, inventory: [] }),
          );
        });
        ws.on('message', (data) => {
          const msg = JSON.parse(data.toString()) as { type: string; heartbeatSec?: number };
          if (msg.type === 'welcome' && !c.welcomeAt) {
            c.welcomeAt = Date.now();
            const hb = JSON.stringify({
              v: 1,
              type: 'heartbeat',
              cpuPct: 5 + (c.i % 60),
              diskUsedGb: 100 + (c.i % 50),
            });
            const beat = () => {
              if (ws.readyState !== WebSocket.OPEN) return;
              const now = Date.now();
              c.sends.push(now);
              if (c.sends.length > 6) c.sends.shift();
              c.beatsSent++;
              ws.send(hb);
            };
            c.timer = setTimeout(
              () => {
                beat();
                c.timer = setInterval(beat, HEARTBEAT_SEC * 1000);
              },
              Math.random() * HEARTBEAT_SEC * 1000,
            );
            done();
          }
        });
        ws.on('unexpected-response', (_req, res) => {
          failedConnects++;
          log('connect refused', { host: c.i, status: res.statusCode });
          done();
        });
        ws.on('error', () => {
          errors++;
          if (!c.welcomeAt) failedConnects++;
          done();
        });
        ws.on('close', (code) => {
          c.closed = true;
          if (c.timer) clearInterval(c.timer);
          if (!c.closing) {
            unexpected++;
            unexpectedCodes[String(code)] = (unexpectedCodes[String(code)] ?? 0) + 1;
          }
          done();
        });
      });

    for (let i = 0; i < HOSTS; i++) {
      const c: Client = {
        i,
        hostId: ids[i] as string,
        ws: null,
        startedAt: 0,
        welcomeAt: null,
        closing: false,
        closed: false,
        timer: null,
        sends: [],
        beatsSent: 0,
      };
      clients.push(c);
      byId.set(c.hostId, c);
    }
    const connectStarted = Date.now();
    let next = 0;
    await Promise.all(
      Array.from({ length: CONNECT_CONCURRENCY }, async () => {
        while (next < clients.length) {
          const c = clients[next++] as Client;
          await connectOne(c);
        }
      }),
    );
    const connectTotalMs = Date.now() - connectStarted;
    const connectTimes = clients.filter((c) => c.welcomeAt).map((c) => (c.welcomeAt as number) - c.startedAt);
    const afterConnect = procSample(gwPid);
    log('all clients connected', {
      connected: connectTimes.length,
      failed: failedConnects,
      totalMs: connectTotalMs,
      p95Ms: pct(connectTimes, 95),
      gatewayRssMb: round(afterConnect?.rssMb ?? 0),
    });

    // ------------------------------------------------ steady state
    lags.length = 0; // measure lag in steady state only (connect storm reported separately below)
    const connectPhaseFlushMs = [...flushMs];
    flushMs.length = 0;
    batch.length = 0;
    gwLag.length = 0;
    const rssSteadyStart = rss.length;
    const cpuSteadyStart = cpu.length;
    measuring = true;
    const steadyStart = Date.now();
    const progressTimer = setInterval(() => {
      const s = procSample(gwPid);
      log('steady', {
        elapsedSec: Math.round((Date.now() - steadyStart) / 1000),
        open: clients.filter((c) => c.ws?.readyState === WebSocket.OPEN).length,
        unexpected,
        lagP99Ms: pct(lags, 99),
        lagMaxMs: maxOf(lags),
        rssMb: round(s?.rssMb ?? 0),
        cpuPct: round(cpu.at(-1)?.pct ?? 0),
      });
    }, 10_000);
    await sleep(DURATION_SEC * 1000);
    clearInterval(progressTimer);
    measuring = false;
    await pollDb();
    const steadyMetrics = await scrape();

    const fresh = await t.db.$client.query<{ online: number; fresh: number }>(
      `select count(*) filter (where status = 'online')::int as online,
              count(*) filter (where last_seen_at > now() - interval '10 seconds')::int as fresh
         from hosts where id = any($1::text[])`,
      [ids],
    );
    const beatsSent = clients.reduce((n, c) => n + c.beatsSent, 0);

    // ------------------------------------------------ disconnect
    const discStart = Date.now();
    for (const c of clients) {
      c.closing = true;
      if (c.timer) clearInterval(c.timer);
      c.ws?.close(1000, 'scale test done');
    }
    await (async () => {
      for (let i = 0; i < 300; i++) {
        if (clients.every((c) => c.closed || !c.ws)) return;
        await sleep(100);
      }
    })();
    let remaining = Number.NaN;
    for (let i = 0; i < 100; i++) {
      const m = await scrape();
      remaining = m ? m.val('pc_gateway_connected_hosts') : Number.NaN;
      if (remaining === 0) break;
      await sleep(100);
    }
    const disconnectMs = Date.now() - discStart;
    clearInterval(procTimer);
    clearInterval(metricsTimer);
    clearInterval(dbTimer);
    log('all clients disconnected', { ms: disconnectMs, remaining });

    // graceful stop of the gateway
    const stopStart = Date.now();
    const exitCode = await new Promise<number | null>((resolve) => {
      gateway?.once('exit', (code) => resolve(code));
      gateway?.kill('SIGTERM');
      setTimeout(() => {
        gateway?.kill('SIGKILL');
        resolve(null);
      }, 20_000).unref();
    });
    const stopMs = Date.now() - stopStart;
    gateway = null;

    // ------------------------------------------------ report
    const steadyRss = rss.slice(rssSteadyStart);
    const steadyCpu = cpu.slice(cpuSteadyStart).map((c) => c.pct);
    const lagMax = maxOf(lags);
    const rssMax = maxOf(rss);
    const result = {
      generatedAt: new Date().toISOString(),
      machine: {
        cpus: os.cpus().length,
        cpuModel: os.cpus()[0]?.model ?? '',
        memTotalMb: Math.round(os.totalmem() / 1024 / 1024),
        node: process.version,
        fdLimit: limit,
      },
      config: {
        hosts: HOSTS,
        orgs: ORGS,
        heartbeatSec: HEARTBEAT_SEC,
        durationSec: DURATION_SEC,
        flushIntervalMs: 2000,
        connectConcurrency: CONNECT_CONCURRENCY,
        gatewayBuild: 'apps/gateway/dist/main.js (NODE_ENV=production)',
      },
      connect: {
        connected: connectTimes.length,
        failed: failedConnects,
        totalMs: connectTotalMs,
        p50Ms: pct(connectTimes, 50),
        p95Ms: pct(connectTimes, 95),
        p99Ms: pct(connectTimes, 99),
        maxMs: maxOf(connectTimes),
      },
      heartbeats: { sentInSteadyState: beatsSent, expectedApprox: Math.floor((HOSTS * DURATION_SEC) / HEARTBEAT_SEC) },
      unexpectedDisconnects: unexpected,
      unexpectedCloseCodes: unexpectedCodes,
      socketErrors: errors,
      heartbeatToDbLag: {
        method:
          'observed(hosts.last_seen_at changed, polled every 500 ms) − send time of newest heartbeat ≤ last_seen_at',
        samples: lags.length,
        p50Ms: pct(lags, 50),
        p95Ms: pct(lags, 95),
        p99Ms: pct(lags, 99),
        maxMs: lagMax,
        gatewayReceiveToCommitMaxMs: round(maxOf(gwLag)),
        gatewayReceiveToCommitMaxSinceStartMs: round(
          (steadyMetrics?.val('pc_gateway_heartbeat_lag_max_seconds') ?? 0) * 1000,
        ),
      },
      maxHostStalenessMs: maxStaleMs,
      flush: {
        steadyCount: flushMs.length,
        avgMs: round(flushMs.reduce((a, b) => a + b, 0) / Math.max(1, flushMs.length)),
        p95Ms: round(pct(flushMs, 95)),
        maxMs: round(maxOf(flushMs)),
        avgBatch: Math.round(batch.reduce((a, b) => a + b, 0) / Math.max(1, batch.length)),
        maxBatch: maxOf(batch),
        connectPhaseMaxMs: round(maxOf(connectPhaseFlushMs)),
      },
      gateway: {
        rssIdleMb: round(idle?.rssMb ?? 0),
        rssAfterConnectMb: round(afterConnect?.rssMb ?? 0),
        rssSteadyAvgMb: round(steadyRss.reduce((a, b) => a + b, 0) / Math.max(1, steadyRss.length)),
        rssMaxMb: round(rssMax),
        cpuSteadyAvgPct: round(steadyCpu.reduce((a, b) => a + b, 0) / Math.max(1, steadyCpu.length)),
        cpuSteadyMaxPct: round(maxOf(steadyCpu)),
        cpuConnectPhaseMaxPct: round(maxOf(cpu.slice(0, cpuSteadyStart).map((c) => c.pct))),
        messagesPerSecond: steadyMetrics?.val('pc_gateway_messages_per_second') ?? null,
        gracefulStopMs: stopMs,
        exitCode,
      },
      database: { hostsOnline: fresh.rows[0]?.online ?? 0, hostsSeenWithin10s: fresh.rows[0]?.fresh ?? 0 },
      disconnect: { totalMs: disconnectMs, connectedAfter: remaining },
      targets: TARGETS,
      checks: {
        allConnected: connectTimes.length === HOSTS,
        unexpectedDisconnects: unexpected <= TARGETS.unexpectedDisconnects,
        lag: lags.length > 0 && lagMax <= TARGETS.lagMaxMs,
        rss: rssMax <= TARGETS.rssMaxMb,
        allHostsFreshInDb: (fresh.rows[0]?.fresh ?? 0) === HOSTS,
        allReleased: remaining === 0,
      },
      pass: false,
    };
    result.pass = Object.values(result.checks).every(Boolean);
    fs.mkdirSync(path.dirname(resultsFile), { recursive: true });
    fs.writeFileSync(resultsFile, `${JSON.stringify(result, null, 2)}\n`);
    log(result.pass ? 'PASS' : 'FAIL', { results: resultsFile, checks: result.checks });
    process.exitCode = result.pass ? 0 : 1;
  } finally {
    for (const c of clients) {
      c.closing = true;
      if (c.timer) clearInterval(c.timer);
      c.ws?.terminate();
    }
    if (gateway) gateway.kill('SIGKILL');
    await t.drop().catch(() => undefined);
  }
}

main().then(
  () => process.exit(process.exitCode ?? 0),
  (e) => {
    log('scale harness crashed', { error: (e as Error).stack ?? String(e) });
    process.exit(2);
  },
);
