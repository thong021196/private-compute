import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from './schema';

export type Db = NodePgDatabase<typeof schema> & { $client: pg.Pool };

// int8 (count(*), bigint sums) → JS number when safe; ids stay text because we cast explicitly.
pg.types.setTypeParser(20, (v) => {
  const n = Number(v);
  return Number.isSafeInteger(n) ? n : v;
});

/**
 * The singleton lives on globalThis: bundlers (Next.js) may instantiate this module more than once per process
 * (React Server Components vs route handlers are separate module graphs). One pool per process keeps the total
 * number of PostgreSQL connections at `workers × DB_POOL_MAX`.
 */
const SHARED = Symbol.for('pc.core.db');
type Holder = { [SHARED]?: Db | null };
const holder = globalThis as unknown as Holder;

/** Creates a pooled Drizzle client. `max` defaults to 20 connections per process. */
export function createDb(url = process.env.DATABASE_URL ?? 'postgres://pc@127.0.0.1:54329/pc', max = 20): Db {
  const pool = new pg.Pool({ connectionString: url, max, idleTimeoutMillis: 30_000 });
  // An idle client error must not crash the process (e.g. the server restarts).
  pool.on('error', (err) => console.error('[pc/core] idle pg client error:', err.message));
  return drizzle(pool, { schema }) as Db;
}

/** Process-wide singleton used by apps (web, gateway). Tests create their own. */
export function getDb(): Db {
  let db = holder[SHARED];
  if (!db) {
    db = createDb(undefined, Number(process.env.DB_POOL_MAX ?? 20));
    holder[SHARED] = db;
  }
  return db;
}

/** Overrides the process-wide Db (tests of route handlers / gateway). Pass null to reset. */
export function setDb(db: Db | null): void {
  holder[SHARED] = db;
}
