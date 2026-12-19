/**
 * Open-model load test (same method as k6's `constant-arrival-rate` executor).
 *
 * Requests start on a fixed schedule independent of response times, so latency is measured from the
 * scheduled start (no coordinated omission) and arrivals are not synchronised in bursts the way a
 * closed pool of connections firing on one timer is. Uses the same request mix as run.ts (25 % SSR pages).
 *
 * Phases: warm-up 100 req/s · peak 200 req/s (20 % of 10,000 users online, 1 request / 10 s) ·
 * 2× peak 400 req/s. Gate (peak, the 10,000-user target): p95 ≤ 300 ms, p99 ≤ 800 ms, no 5xx, errors or timeouts.
 * The 2× phase measures headroom and is reported against the same thresholds; it does not fail the run, because on
 * a single 2-vCPU box that also runs Postgres and this generator it sits at the CPU saturation knee.
 *
 *   BASE_URL=http://127.0.0.1:3100 DATABASE_URL=postgres://pc@127.0.0.1:54329/pc_load tsx tests/load/open.ts
 *   ARRIVALS=poisson for exponential inter-arrival times instead of evenly spaced.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { attachMachines, type Endpoint, type Session, SSR_SHARE, sessions, WEIGHTED } from './mix';

const HERE = dirname(fileURLToPath(import.meta.url));
const BASE = new URL(process.env.BASE_URL ?? 'http://127.0.0.1:3100');
const DB = process.env.DATABASE_URL ?? 'postgres://pc@127.0.0.1:54329/pc_load';
const DURATION = Number(process.env.DURATION ?? 60);
const PEAK = Number(process.env.PEAK_RATE ?? 200);
const ARRIVALS = process.env.ARRIVALS === 'poisson' ? 'poisson' : 'constant';
const TIMEOUT_MS = 10_000;

const agent = new http.Agent({ keepAlive: true, maxSockets: 512 });
let seed = 424242;
const rnd = () => {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed / 0x7fffffff;
};

type Sample = { name: string; ms: number; status: number; error?: string };

function fire(e: Endpoint, s: Session): Promise<Omit<Sample, 'ms'> & { end: number }> {
  const spec = e.build(s) ?? { method: 'GET' as const, path: '/api/v1/health' };
  return new Promise((resolve) => {
    const req = http.request(
      {
        host: BASE.hostname,
        port: BASE.port,
        method: spec.method,
        path: spec.path,
        agent,
        timeout: TIMEOUT_MS,
        headers: {
          cookie: `pc_session=${s.token}`,
          origin: BASE.origin,
          'accept-language': 'vi',
          ...(spec.body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(spec.body) } : {}),
        },
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve({ name: e.name, status: res.statusCode ?? 0, end: performance.now() }));
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (err) => resolve({ name: e.name, status: 0, error: err.message, end: performance.now() }));
    if (spec.body) req.write(spec.body);
    req.end();
  });
}

async function phase(rate: number, seconds: number): Promise<Sample[]> {
  const samples: Sample[] = [];
  const inflight: Promise<void>[] = [];
  const t0 = performance.now();
  const total = Math.round(rate * seconds);
  let at = 0;
  for (let n = 0; n < total; n++) {
    at += ARRIVALS === 'poisson' ? -Math.log(1 - rnd()) * (1000 / rate) : 1000 / rate;
    const scheduled = t0 + at;
    const wait = scheduled - performance.now();
    if (wait > 1) await new Promise((r) => setTimeout(r, wait));
    const e = WEIGHTED[Math.floor(rnd() * WEIGHTED.length)] as Endpoint;
    const s = sessions[Math.floor(rnd() * sessions.length)] as Session;
    inflight.push(
      fire(e, s).then((r) => {
        samples.push({ name: r.name, status: r.status, error: r.error, ms: r.end - scheduled });
      }),
    );
  }
  await Promise.all(inflight);
  return samples;
}

const pct = (sorted: number[], p: number) =>
  sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] ?? 0;
function summarize(samples: Sample[], rate: number, seconds: number) {
  const ms = samples.map((s) => s.ms).sort((a, b) => a - b);
  const status: Record<string, number> = {};
  for (const s of samples) status[String(s.status)] = (status[String(s.status)] ?? 0) + 1;
  const byName: Record<string, { n: number; p95: number }> = {};
  for (const name of new Set(samples.map((s) => s.name))) {
    const xs = samples
      .filter((s) => s.name === name)
      .map((s) => s.ms)
      .sort((a, b) => a - b);
    byName[name] = { n: xs.length, p95: Math.round(pct(xs, 95)) };
  }
  const r = (x: number) => Math.round(x);
  return {
    offeredRate: rate,
    seconds,
    requests: samples.length,
    p50: r(pct(ms, 50)),
    p90: r(pct(ms, 90)),
    p95: r(pct(ms, 95)),
    p99: r(pct(ms, 99)),
    max: r(ms[ms.length - 1] ?? 0),
    server5xx: samples.filter((s) => s.status >= 500).length,
    errors: samples.filter((s) => s.status === 0).length,
    status,
    perEndpointP95: byName,
  };
}

async function main() {
  const health = await fetch(new URL('/api/v1/health', BASE)).catch(() => null);
  if (!health?.ok) throw new Error(`Server not reachable at ${BASE.origin}`);
  await attachMachines(DB);
  console.log(
    `open model · ${ARRIVALS} arrivals · SSR share ${(SSR_SHARE * 100).toFixed(0)} % · ${sessions.length} sessions`,
  );
  await phase(100, 15); // warm-up
  if (process.env.RATE) {
    // Probe mode: one phase at RATE, print the summary, no gate.
    const probe = summarize(await phase(Number(process.env.RATE), DURATION), Number(process.env.RATE), DURATION);
    console.log(JSON.stringify(probe, null, 1));
    agent.destroy();
    return;
  }
  const peak = summarize(await phase(PEAK, DURATION), PEAK, DURATION);
  console.log('peak', JSON.stringify({ ...peak, perEndpointP95: undefined, status: undefined }));
  const double = summarize(await phase(PEAK * 2, DURATION), PEAK * 2, DURATION);
  console.log('2x peak', JSON.stringify({ ...double, perEndpointP95: undefined, status: undefined }));
  const ok = (x: ReturnType<typeof summarize>) => x.p95 <= 300 && x.p99 <= 800 && x.server5xx === 0 && x.errors === 0;
  const result = {
    at: new Date().toISOString(),
    base: BASE.origin,
    method: `open model, ${ARRIVALS} arrivals (k6 constant-arrival-rate equivalent); latency from scheduled start`,
    model: '10,000 users, 20 % online at peak, 1 request per 10 s each = 200 req/s; tested at 1× and 2× peak',
    ssrShare: SSR_SHARE,
    peak,
    doublePeak: double,
    gate: { phase: 'peak', p95Ms: 300, p99Ms: 800, server5xx: 0, errors: 0 },
    pass: { peak: ok(peak), doublePeak: ok(double) },
    cpus: (await import('node:os')).availableParallelism(),
  };
  mkdirSync(join(HERE, 'results'), { recursive: true });
  writeFileSync(join(HERE, 'results', `api-open-${ARRIVALS}.json`), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result.pass));
  agent.destroy();
  if (!result.pass.peak) process.exit(2);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
