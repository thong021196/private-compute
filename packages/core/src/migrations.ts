import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type { Db } from './db';

/** Folder with drizzle-kit migrations (packages/core/drizzle). Resolved lazily (bundlers may rewrite import.meta). */
export function migrationsDir(): string {
  if (process.env.PC_MIGRATIONS_DIR) return process.env.PC_MIGRATIONS_DIR;
  return join(dirname(fileURLToPath(import.meta.url)), '..', 'drizzle');
}

/** Hash of all migration files — used to detect a stale test template database. */
export function migrationsHash(): string {
  const h = createHash('sha256');
  for (const f of readdirSync(migrationsDir())
    .filter((f) => f.endsWith('.sql'))
    .sort()) {
    h.update(f).update(readFileSync(join(migrationsDir(), f)));
  }
  h.update(readFileSync(join(migrationsDir(), 'meta', '_journal.json')));
  return h.digest('hex').slice(0, 16);
}

/**
 * Applies pending migrations. Safe to call concurrently from several processes
 * (serialised with a session-level advisory lock on a dedicated connection).
 */
export async function runMigrations(db: Db): Promise<void> {
  const client = await db.$client.connect();
  try {
    await client.query('select pg_advisory_lock(727274001)');
    try {
      await migrate(db, { migrationsFolder: migrationsDir() });
    } finally {
      await client.query('select pg_advisory_unlock(727274001)');
    }
  } finally {
    client.release();
  }
}
