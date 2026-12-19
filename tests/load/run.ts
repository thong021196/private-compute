/**
 * API load test against a production build (`next start`) on the seeded scale dataset.
 *
 * Model: 10,000 users, peak 20 % online (2,000), one request every 10 s each → 200 req/s.
 * We test at 2× peak (400 req/s) with 200 concurrent connections for 60 s, then measure the
 * saturation point (no rate limit) for headroom reporting.
 *
 * Usage: BASE_URL=http://127.0.0.1:3100 DATABASE_URL=postgres://pc@127.0.0.1:54329/pc_load tsx tests/load/run.ts
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import autocannon from 'autocannon';
import pg from 'pg';

const HERE = dirname(fileURLToPath(import.meta.url));
const BASE = process.env.BASE_URL ?? 'http://127.0.0.1:3100';
const DB = process.env.DATABASE_URL ?? 'postgres://pc@127.0.0.1:54329/pc_load';
const RATE = Number(process.env.RATE ?? 400);
const CONNECTIONS = Number(process.env.CONNECTIONS ?? 200);
const DURATION = Number(process.env.DURATION ?? 60);

type Session = { token: string; userId: string; orgId: string; role: string; machineId?: string };
const sessions: Session[] = JSON.parse(readFileSync(join(HERE, 'results', 'sessions.json'), 'utf8'));

const SEARCH = ['pc', 'shared', 'ai', 'nguyen', 'tran', 'server', 'desk'];
let i = 0;
const next = <T>(a: T[]): T => a[i++ % a.length] as T;

type Endpoint = {
  name: string;
  weight: number;
  build: (s: Session) => { method: 'GET' | 'POST'; path: string; body?: string } | null;
};
const ENDPOINTS: Endpoint[] = [
  {
    name: 'overview',
    weight: 20,
    build: (s) => ({ method: 'GET', path: s.role === 'member' ? '/api/v1/view-requests/pending' : '/api/v1/org/overview' }),
  },
  { name: 'machines.list', weight: 22, build: () => ({ method: 'GET', path: '/api/v1/machines?limit=25' }) },
  {
    name: 'machines.search',
    weight: 10,
    build: () => ({ method: 'GET', path: `/api/v1/machines?limit=25&q=${next(SEARCH)}` }),
  },
  {
    name: 'members.list',
    weight: 10,
    build: (s) => ({ method: 'GET', path: s.role === 'member' ? '/api/v1/machines?limit=25&mine=1' : '/api/v1/members?limit=25' }),
  },
  { name: 'agents.list', weight: 6, build: () => ({ method: 'GET', path: '/api/v1/agents?limit=25' }) },
  { name: 'audit.page', weight: 10, build: () => ({ method: 'GET', path: '/api/v1/audit?limit=50' }) },
  { name: 'me', weight: 8, build: () => ({ method: 'GET', path: '/api/v1/me' }) },
  {
    name: 'machines.power',
    weight: 8,
    build: (s) =>
      s.machineId
        ? {
            method: 'POST',
            path: '/api/v1/machines/power',
            body: JSON.stringify({ machineIds: [s.machineId], action: 'restart' }),
          }
        : null,
  },
  { name: 'page.app', weight: 6, build: (s) => ({ method: 'GET', path: s.role === 'member' ? '/vi/me' : '/vi/app' }) },
];
const WEIGHTED = ENDPOINTS.flatMap((e) => Array.from({ length: e.weight }, () => e));

async function attachMachines() {
  const pool = new pg.Pool({ connectionString: DB, max: 2 });
  const ids = sessions.map((s) => s.userId);
  const r = await pool.query<{ owner_user_id: string; id: string }>(
    "SELECT DISTINCT ON (owner_user_id) owner_user_id, id FROM machines WHERE owner_user_id = ANY($1) AND kind = 'employee' ORDER BY owner_user_id, id",
    [ids],
  );
  const byUser = new Map(r.rows.map((x) => [x.owner_user_id, x.id]));
  for (const s of sessions) s.machineId = byUser.get(s.userId);
  await pool.end();
}

function run(opts: {
  title: string;
  rate?: number;
  connections: number;
  duration: number;
  only?: string;
}): Promise<autocannon.Result> {
  const pool = opts.only ? ENDPOINTS.filter((e) => e.name === opts.only) : WEIGHTED;
  let k = 0;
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
                const e = pool[(k * 7919) % pool.length] as Endpoint;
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
  await attachMachines();
  const results: Record<string, unknown> = { base: BASE, at: new Date().toISOString(), sessions: sessions.length };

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
  writeFileSync(join(HERE, 'results', 'api-load.json'), JSON.stringify(results, null, 2));
  const m = results.mixed as ReturnType<typeof summarize>;
  const p95approx = m.p97_5; // autocannon reports p97.5; we gate on it (stricter than p95)
  const pass =
    p95approx <= 300 &&
    m.p99 <= 800 &&
    Object.entries(mixed.statusCodeStats ?? {}).every(([code, v]) => Number(code) < 500 || !v?.count) &&
    m.errors === 0;
  console.log(JSON.stringify({ mixed: m, saturationRps: (results.saturation as { rps: number }).rps, pass }, null, 2));
  if (!pass) process.exit(2);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
