import type { Ctx } from '../contracts';
import type { Db } from '../db';

/** Runs fn in a transaction (or a savepoint when already inside one) with ctx.db bound to it. */
export function inTx<T>(ctx: Ctx, fn: (ctx: Ctx) => Promise<T>): Promise<T> {
  return ctx.db.transaction((t) => fn({ ...ctx, db: t as unknown as Db }));
}

export function dbTx<T>(db: Db, fn: (db: Db) => Promise<T>): Promise<T> {
  return db.transaction((t) => fn(t as unknown as Db));
}
