/**
 * Web load test (JSON API + server-rendered pages) against a production build on the seeded scale dataset
 * (`npm start -w @pc/web` = Node cluster, see apps/web/server.mjs).
 *
 * Model: 10,000 users, peak 20 % online (2,000), one request every 10 s each → 200 req/s.
 * We test at 2× peak (400 req/s) with 200 concurrent connections for 60 s, then measure the
 * saturation point (no rate limit) for headroom reporting.
 *
 * Gate (mixed run): p97.5 ≤ 300 ms, p99 ≤ 800 ms, no 5xx, no errors, no timeouts.
 *
 * Usage: BASE_URL=http://127.0.0.1:3100 DATABASE_URL=postgres://pc@127.0.0.1:54329/pc_load tsx tests/load/run.ts
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import autocannon from 'autocannon';
import {
  attachMachines,
  ENDPOINTS,
  type Endpoint,
  type Session,
  SSR_SHARE,
  sessions,
  WEIGHTED,
} from './mix';

const HERE = dirname(fileURLToPath(import.meta.url));
const BASE = process.env.BASE_URL ?? 'http://127.0.0.1:3100';
const DB = process.env.DATABASE_URL ?? 'postgres://pc@127.0.0.1:54329/pc_load';
const RATE = Number(process.env.RATE ?? 400);
const CONNECTIONS = Number(process.env.CONNECTIONS ?? 200);
const DURATION = Number(process.env.DURATION ?? 60);

function run(opts: {
  title: string;
  rate?: number;
  connections: number;
  duration: number;
  only?: string;
}): Promise<autocannon.Result> {
  const pool = opts.only ? ENDPOINTS.filter((e) => e.name === opts.only) : WEIGHTED;
  let k = 0;
  // Endpoint choice is independent of the session (users browse different pages); deterministic for comparability.
  let seed = 20261219;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  return new Promise((resolve, reject) => {
    const inst = autocannon(
      {
        url: BASE,
        connections: opts.connections,
        duration: opts.duration,
        overallRate: opts.rate,
        timeout: 10,
        requests: [
          {
            setupRequest: (req) => {
              for (let tries = 0; tries < 5; tries++) {
                const s = sessions[k++ % sessions.length] as Session;
                const e = pool[Math.floor(rand() * pool.length)] as Endpoint;
                const spec = e.build(s);
                if (!spec) continue;
                return {
                  ...req,
                  method: spec.method,
                  path: spec.path,
                  body: spec.body,
                  headers: {
                    cookie: `pc_session=${s.token}`,
                    origin: BASE,
                    'content-type': 'application/json',
                    'accept-language': 'vi',
                  },
                };
              }
              return { ...req, method: 'GET', path: '/api/v1/health' };
            },
          },
        ],
      },
      (err, res) => (err ? reject(err) : resolve(res)),
    );
    autocannon.track(inst, { renderProgressBar: false, renderResultsTable: false, renderLatencyTable: false });
  });
}

const summarize = (r: autocannon.Result) => ({
  requests: r.requests.total,
  rps: Math.round(r.requests.average),
  p50: r.latency.p50,
  p90: r.latency.p90,
  p97_5: r.latency.p97_5,
  p99: r.latency.p99,
  max: r.latency.max,
  non2xx: r.non2xx,
  errors: r.errors,
  timeouts: r.timeouts,
  status: r.statusCodeStats,
});

async function main() {
  const health = await fetch(`${BASE}/api/v1/health`).catch(() => null);
  if (!health?.ok) throw new Error(`Server not reachable at ${BASE}`);
  await attachMachines(DB);
  const results: Record<string, unknown> = {
    base: BASE,
    at: new Date().toISOString(),
    sessions: sessions.length,
    mix: {
      ssrShare: SSR_SHARE,
      weights: Object.fromEntries(ENDPOINTS.map((e) => [e.name, e.weight])),
      roles: sessions.reduce<Record<string, number>>((m, s) => {
        m[s.role] = (m[s.role] ?? 0) + 1;
        return m;
      }, {}),
    },
  };
  if (SSR_SHARE < 0.25) throw new Error(`SSR share ${SSR_SHARE} is below 25 %`);

  // Warm-up (JIT, connection pools, Next route compilation caches).
  await run({ title: 'warmup', connections: 50, duration: 10, rate: 200 });

  const mixed = await run({ title: 'mixed', rate: RATE, connections: CONNECTIONS, duration: DURATION });
  results.mixed = { rate: RATE, connections: CONNECTIONS, duration: DURATION, ...summarize(mixed) };

  const per: Record<string, unknown> = {};
  for (const e of ENDPOINTS) {
    const r = await run({ title: e.name, connections: 20, duration: 8, rate: 100, only: e.name });
    per[e.name] = summarize(r);
  }
  results.perEndpoint = per;

  const sat = await run({ title: 'saturation', connections: CONNECTIONS, duration: 20 });
  results.saturation = summarize(sat);

  mkdirSync(join(HERE, 'results'), { recursive: true });
  const m = results.mixed as ReturnType<typeof summarize>;
  const p95approx = m.p97_5; // autocannon reports p97.5; we gate on it (stricter than p95)
  const pass =
    p95approx <= 300 &&
    m.p99 <= 800 &&
    Object.entries(mixed.statusCodeStats ?? {}).every(([code, v]) => Number(code) < 500 || !v?.count) &&
    m.errors === 0 &&
    m.timeouts === 0;
  results.pass = pass;
  writeFileSync(join(HERE, 'results', 'api-load.json'), JSON.stringify(results, null, 2));
  console.log(
    JSON.stringify(
      { mixed: m, ssrShare: SSR_SHARE, saturationRps: (results.saturation as { rps: number }).rps, pass },
      null,
      2,
    ),
  );
  if (!pass) process.exit(2);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
