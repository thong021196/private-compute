/**
 * CPU cost per request, by endpoint: sends N requests per endpoint at low concurrency and reads the CPU
 * time the web workers and Postgres backends used (/proc/<pid>/stat), giving CPU-ms per request.
 * Used to find what to optimise; not a gate.
 */
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { attachMachines, ENDPOINTS, type Session, sessions } from './mix';

const BASE = process.env.BASE_URL ?? 'http://127.0.0.1:3100';
const DB = process.env.DATABASE_URL ?? 'postgres://pc@127.0.0.1:54329/pc_load';
const N = Number(process.env.N ?? 200);
const TICK = 100; // USER_HZ

function cpuMs(pattern: string): number {
  const pids = execSync(`pgrep -f '${pattern}' || true`).toString().trim().split('\n').filter(Boolean);
  let ticks = 0;
  for (const pid of pids) {
    try {
      const f = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]?.split(' ') ?? [];
      ticks += Number(f[11]) + Number(f[12]);
    } catch {}
  }
  return (ticks * 1000) / TICK;
}
const total = () => ({ web: cpuMs('apps/web/server.mjs'), pg: cpuMs('postgres: pc pc_load') });

async function main() {
  await attachMachines(DB);
  const out: Record<string, { webMs: number; pgMs: number; wallMs: number }> = {};
  for (const e of ENDPOINTS) {
    const before = total();
    const t0 = performance.now();
    let k = 0;
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        while (k < N) {
          const s = sessions[k++ % sessions.length] as Session;
          const spec = e.build(s) ?? { method: 'GET' as const, path: '/api/v1/health' };
          const r = await fetch(BASE + spec.path, {
            method: spec.method,
            body: spec.body,
            headers: { cookie: `pc_session=${s.token}`, origin: BASE, 'content-type': 'application/json' },
          });
          await r.arrayBuffer();
        }
      }),
    );
    const after = total();
    out[e.name] = {
      webMs: +((after.web - before.web) / N).toFixed(2),
      pgMs: +((after.pg - before.pg) / N).toFixed(2),
      wallMs: +((performance.now() - t0) / N).toFixed(2),
    };
  }
  console.table(out);
}
main();
