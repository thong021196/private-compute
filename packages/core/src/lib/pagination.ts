import { type SQL, sql } from 'drizzle-orm';
import { AppError } from '../errors';

export function clampLimit(limit: number | undefined | null): number {
  if (limit === undefined || limit === null || Number.isNaN(limit)) return 25;
  return Math.min(100, Math.max(1, Math.trunc(limit)));
}

/** Opaque keyset cursor: base64url(JSON [sortKeyText, id]). sortKeyText keeps microsecond precision. */
export function encodeCursor(sortKey: string, id: string | number): string {
  return Buffer.from(JSON.stringify([sortKey, id]), 'utf8').toString('base64url');
}

export function decodeCursor(cursor: string | null | undefined): { key: string; id: string } | null {
  if (!cursor) return null;
  try {
    const v = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (
      Array.isArray(v) &&
      v.length === 2 &&
      typeof v[0] === 'string' &&
      (typeof v[1] === 'string' || typeof v[1] === 'number')
    ) {
      if (!/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}(:?\d{2})?)?$/.test(v[0]))
        throw new Error('bad date');
      return { key: v[0], id: String(v[1]) };
    }
  } catch {
    /* fallthrough */
  }
  throw new AppError('VALIDATION', 'Invalid cursor', { field: 'cursor' });
}

/** `(tsCol, idCol) < (cursor)` for `order by tsCol desc, idCol desc`. */
export function keysetBefore(
  tsCol: SQL,
  idCol: SQL,
  cursor: { key: string; id: string } | null,
  idType: 'text' | 'bigint' = 'text',
): SQL | undefined {
  if (!cursor) return undefined;
  return idType === 'bigint'
    ? sql`(${tsCol}, ${idCol}) < (${cursor.key}::timestamptz, ${cursor.id}::bigint)`
    : sql`(${tsCol}, ${idCol}) < (${cursor.key}::timestamptz, ${cursor.id})`;
}

/** Builds a Page from `limit + 1` fetched rows that carry `_ck` (cursor key text) and an id field. */
export function toPage<R extends { _ck: string }, T>(
  fetched: R[],
  limit: number,
  idOf: (r: R) => string | number,
  map: (r: R) => T,
  total: number,
): { items: T[]; nextCursor: string | null; total: number } {
  const hasMore = fetched.length > limit;
  const pageRows = hasMore ? fetched.slice(0, limit) : fetched;
  const last = pageRows[pageRows.length - 1];
  return {
    items: pageRows.map(map),
    nextCursor: hasMore && last ? encodeCursor(last._ck, idOf(last)) : null,
    total,
  };
}
