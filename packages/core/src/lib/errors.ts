import type { ZodType } from 'zod';
import { AppError } from '../errors';

/** Parses with Zod and converts failures into AppError('VALIDATION', …, { issues }). */
export function parse<T>(schema: ZodType<T>, input: unknown): T {
  const r = schema.safeParse(input);
  if (!r.success) {
    throw new AppError('VALIDATION', 'Invalid input', {
      issues: r.error.issues.map((i) => ({ path: i.path.map(String).join('.'), code: i.code, message: i.message })),
    });
  }
  return r.data;
}

export const notFound = (what = 'resource'): AppError => new AppError('NOT_FOUND', `${what} not found`);
export const forbidden = (why = 'forbidden'): AppError => new AppError('FORBIDDEN', why);
export const invalid = (message: string, details?: Record<string, unknown>): AppError =>
  new AppError('VALIDATION', message, details);
export const conflict = (message: string, details?: Record<string, unknown>): AppError =>
  new AppError('CONFLICT', message, details);

/** Postgres unique_violation → CONFLICT. */
export function isUniqueViolation(e: unknown, constraint?: string): boolean {
  const err = e as { code?: string; constraint?: string; cause?: { code?: string; constraint?: string } };
  const c = err?.code === '23505' ? err : err?.cause?.code === '23505' ? err.cause : null;
  if (!c) return false;
  return constraint ? c.constraint === constraint : true;
}
