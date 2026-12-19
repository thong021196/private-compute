import { createHash } from 'node:crypto';
import { type SQL, sql } from 'drizzle-orm';
import type { Db } from '../db';
import { escapeLike, searchTokens } from './text';

type Queryable = {
  query: (cfg: { text: string; values: unknown[]; name?: string }) => Promise<{ rows: unknown[] }>;
};
type Internals = {
  session: { client: Queryable };
  dialect: { sqlToQuery(q: SQL): { sql: string; params: unknown[] } };
};

/**
 * Server-side prepared statements. Parsing + planning is most of PostgreSQL's CPU time for our short OLTP
 * queries (measured on the scale dataset: session lookup 0.65 ms unnamed vs 0.05 ms prepared), so every
 * statement run through rows()/one() gets a stable name derived from its text; node-postgres parses it once
 * per pooled connection and afterwards only binds + executes. Statement texts are templates (values are
 * always parameters), so the set is small; a per-process cap and a parameter-count limit keep statements
 * with variable shapes (multi-row inserts) from growing the per-connection cache without bound.
 * `DB_PREPARE=0` turns it off (e.g. behind a transaction-pooling PgBouncer without prepared-statement support).
 */
const MAX_PREPARED = 500;
const MAX_PREPARED_PARAMS = 64;
const statementNames = new Map<string, string>();

export function statementName(text: string, paramCount: number): string | undefined {
  if (process.env.DB_PREPARE === '0' || paramCount > MAX_PREPARED_PARAMS || text.length > 20_000) return undefined;
  let name = statementNames.get(text);
  if (name === undefined) {
    if (statementNames.size >= MAX_PREPARED) return undefined;
    name = `pc_${createHash('sha1').update(text).digest('base64url').slice(0, 22)}`;
    statementNames.set(text, name);
  }
  return name;
}

/**
 * Runs a raw query and returns typed rows. Works with a Db or a transaction cast to Db.
 * Executes on drizzle's underlying pg client (pool or transaction client) so node-postgres' default
 * type parsers apply: timestamptz → Date, json → object, int8 → number (see db.ts).
 * (drizzle's own execute() returns timestamps as strings.)
 */
export async function rows<T>(db: Db, q: SQL): Promise<T[]> {
  const d = db as unknown as Internals;
  const built = d.dialect.sqlToQuery(q);
  const name = statementName(built.sql, built.params.length);
  const r = await d.session.client.query(
    name ? { name, text: built.sql, values: built.params } : { text: built.sql, values: built.params },
  );
  return r.rows as T[];
}

export async function one<T>(db: Db, q: SQL): Promise<T | undefined> {
  const r = await rows<T>(db, q);
  return r[0];
}

/** Binds a JS array as ONE parameter (for `= any(...)` / unnest). drizzle would otherwise expand it into a list. */
export const arr = (values: readonly unknown[]): SQL => sql`${sql.param(values)}`;

/** AND-joins defined conditions; returns TRUE when empty. */
export function where(...parts: (SQL | undefined | null | false)[]): SQL {
  const defined = parts.filter((p): p is SQL => !!p);
  if (defined.length === 0) return sql`true`;
  return sql.join(defined, sql` and `);
}

/**
 * Diacritic-insensitive search. Every whitespace-separated token must appear in `haystack`
 * (an expression that is already pc_fold()-ed, e.g. a generated `search` column).
 */
export function searchWhere(haystack: SQL, q: string | undefined | null): SQL | undefined {
  const tokens = searchTokens(q);
  if (tokens.length === 0) return undefined;
  return sql.join(
    tokens.map((t) => sql`${haystack} like '%' || pc_fold(${escapeLike(t)}) || '%' escape '\\'`),
    sql` and `,
  );
}
