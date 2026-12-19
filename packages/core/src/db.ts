import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from './schema';

export type Db = NodePgDatabase<typeof schema> & { $client: pg.Pool };

let shared: Db | null = null;

/** Creates a pooled Drizzle client. `max` defaults to 20 connections per process. */
export function createDb(url = process.env.DATABASE_URL ?? 'postgres://pc@127.0.0.1:54329/pc', max = 20): Db {
  const pool = new pg.Pool({ connectionString: url, max, idleTimeoutMillis: 30_000 });
  return drizzle(pool, { schema }) as Db;
}

/** Process-wide singleton used by apps (web, gateway). Tests create their own. */
export function getDb(): Db {
  if (!shared) shared = createDb();
  return shared;
}
