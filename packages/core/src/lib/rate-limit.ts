import { sql } from 'drizzle-orm';
import type { Db } from '../db';
import { AppError } from '../errors';
import { one } from './sql';

/**
 * Fixed-window counter. Increments and returns the new count atomically (single upsert).
 * IMPORTANT: call with a non-transactional Db so the increment survives a later rollback.
 */
export async function hit(db: Db, key: string, windowSec: number): Promise<number> {
  const r = await one<{ count: number }>(
    db,
    sql`insert into rate_limits (key, window_start, count) values (${key}, now(), 1)
        on conflict (key) do update set
          count = case when rate_limits.window_start < now() - make_interval(secs => ${windowSec}) then 1 else rate_limits.count + 1 end,
          window_start = case when rate_limits.window_start < now() - make_interval(secs => ${windowSec}) then now() else rate_limits.window_start end
        returning count`,
  );
  return r?.count ?? 1;
}

/** Throws RATE_LIMITED when the post-increment count exceeds `limit`. */
export async function limit(db: Db, key: string, max: number, windowSec: number): Promise<void> {
  const n = await hit(db, key, windowSec);
  if (n > max) throw new AppError('RATE_LIMITED', 'Too many attempts, try again later', { retryAfterSec: windowSec });
}

export async function resetLimit(db: Db, key: string): Promise<void> {
  await db.execute(sql`delete from rate_limits where key = ${key}`);
}
