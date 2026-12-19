/**
 * Server-side session helpers for React Server Components (Next.js `cookies()` / `headers()`).
 * Each helper is memoised per request with React `cache`.
 */
import 'server-only';
import { AppError, auth, type Ctx, getDb, type WhoAmI } from '@pc/core';
import { cookies, headers } from 'next/headers';
import { cache } from 'react';
import { clientIp, SESSION_COOKIE } from './api';

export const getSessionToken = cache(
  async (): Promise<string | null> => (await cookies()).get(SESSION_COOKIE)?.value ?? null,
);

const requestIp = async (): Promise<string | null> => clientIp(await headers());

/** Ctx for the signed-in user's current org. Throws AppError UNAUTHENTICATED / MFA_REQUIRED / FORBIDDEN (no org). */
export const getCtx = cache(async (): Promise<Ctx> => {
  const token = await getSessionToken();
  if (!token) throw new AppError('UNAUTHENTICATED', 'Sign in required');
  return auth.ctxFromSession(getDb(), token, await requestIp());
});

/** Like getCtx but returns null instead of throwing. */
export const getOptionalCtx = cache(async (): Promise<Ctx | null> => {
  try {
    return await getCtx();
  } catch {
    return null;
  }
});

/** Operator console context (users.is_operator + MFA). Throws AppError otherwise. */
export const getOperatorCtx = cache(async (): Promise<Ctx> => {
  const token = await getSessionToken();
  if (!token) throw new AppError('UNAUTHENTICATED', 'Sign in required');
  return auth.operatorCtxFromSession(getDb(), token, await requestIp());
});

/** User + session facts (works before MFA and without an org); null when signed out. */
export const getWhoAmI = cache(async (): Promise<WhoAmI | null> => {
  const token = await getSessionToken();
  if (!token) return null;
  try {
    return await auth.whoami(getDb(), token);
  } catch {
    return null;
  }
});
