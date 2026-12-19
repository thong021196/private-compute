import { expect } from 'vitest';
import { AppError } from '../../src/errors';

/** Awaits a promise that must reject with AppError(code[, details.reason]). */
export async function expectCode(p: Promise<unknown>, code: string, reason?: string): Promise<AppError> {
  const e = await p.then(
    () => null,
    (err: unknown) => err,
  );
  expect(e, `expected AppError ${code}`).toBeInstanceOf(AppError);
  expect((e as AppError).code, (e as Error).message).toBe(code);
  if (reason) expect((e as AppError).details?.reason).toBe(reason);
  return e as AppError;
}

/** Like expectCode, matching a subset of `details`. */
export async function expectAppError(
  p: Promise<unknown>,
  code: string,
  details?: Record<string, unknown>,
): Promise<AppError> {
  const e = await expectCode(p, code);
  if (details) expect(e.details ?? {}).toMatchObject(details);
  return e;
}
