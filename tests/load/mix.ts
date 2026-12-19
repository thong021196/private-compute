/** Shared request mix for the load tests (closed-model run.ts and open-model open.ts). */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const HERE = dirname(fileURLToPath(import.meta.url));
export type Session = { token: string; userId: string; orgId: string; role: string; machineId?: string };
export const sessions: Session[] = JSON.parse(readFileSync(join(HERE, 'results', 'sessions.json'), 'utf8'));

const SEARCH = ['pc', 'shared', 'ai', 'nguyen', 'tran', 'server', 'desk'];
let i = 0;
const next = <T>(a: T[]): T => a[i++ % a.length] as T;

export type Endpoint = {
  name: string;
  weight: number;
  /** Full server-rendered page load (HTML) — counted in the SSR share of the mix. */
  ssr?: boolean;
  build: (s: Session) => { method: 'GET' | 'POST'; path: string; body?: string } | null;
};
const staff = (s: Session) => s.role !== 'member';
/**
 * Realistic web-app mix (weights = % of requests). 25 % are full server-rendered page loads, by role: staff open the
 * admin console (overview, machines, people, activity log, AI agents — EN and VI), members their portal (/me).
 * The rest are the JSON calls the pages make (lists, search, overview refresh, /me, power actions).
 */
export const ENDPOINTS: Endpoint[] = [
  // --- SSR page loads (25 %) -------------------------------------------------------------------------------
  {
    name: 'page.overview',
    weight: 7,
    ssr: true,
    build: (s) => ({ method: 'GET', path: staff(s) ? '/vi/app' : '/vi/me' }),
  },
  {
    name: 'page.machines',
    weight: 5,
    ssr: true,
    build: (s) => ({ method: 'GET', path: staff(s) ? '/en/app/machines' : '/en/me' }),
  },
  {
    name: 'page.people',
    weight: 5,
    ssr: true,
    build: (s) => ({ method: 'GET', path: staff(s) ? '/vi/app/people' : '/vi/me' }),
  },
  {
    name: 'page.audit',
    weight: 4,
    ssr: true,
    build: (s) => ({ method: 'GET', path: staff(s) ? '/vi/app/audit' : '/en/me' }),
  },
  {
    name: 'page.agents',
    weight: 4,
    ssr: true,
    build: (s) => ({ method: 'GET', path: staff(s) ? '/en/app/agents' : '/vi/me' }),
  },
  // --- JSON API (75 %) -------------------------------------------------------------------------------------
  {
    name: 'overview',
    weight: 15,
    build: (s) => ({ method: 'GET', path: staff(s) ? '/api/v1/org/overview' : '/api/v1/view-requests/pending' }),
  },
  { name: 'machines.list', weight: 18, build: () => ({ method: 'GET', path: '/api/v1/machines?limit=25' }) },
  {
    name: 'machines.search',
    weight: 8,
    build: () => ({ method: 'GET', path: `/api/v1/machines?limit=25&q=${next(SEARCH)}` }),
  },
  {
    name: 'members.list',
    weight: 8,
    build: (s) => ({ method: 'GET', path: staff(s) ? '/api/v1/members?limit=25' : '/api/v1/machines?limit=25&mine=1' }),
  },
  { name: 'agents.list', weight: 5, build: () => ({ method: 'GET', path: '/api/v1/agents?limit=25' }) },
  { name: 'audit.page', weight: 8, build: () => ({ method: 'GET', path: '/api/v1/audit?limit=50' }) },
  { name: 'me', weight: 8, build: () => ({ method: 'GET', path: '/api/v1/me' }) },
  {
    name: 'machines.power',
    weight: 5,
    build: (s) =>
      s.machineId
        ? {
            method: 'POST',
            path: '/api/v1/machines/power',
            body: JSON.stringify({ machineIds: [s.machineId], action: 'restart' }),
          }
        : null,
  },
];
export const TOTAL_WEIGHT = ENDPOINTS.reduce((n, e) => n + e.weight, 0);
export const SSR_SHARE = ENDPOINTS.filter((e) => e.ssr).reduce((n, e) => n + e.weight, 0) / TOTAL_WEIGHT;
export const WEIGHTED = ENDPOINTS.flatMap((e) => Array.from({ length: e.weight }, () => e));

export async function attachMachines(DB: string) {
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
