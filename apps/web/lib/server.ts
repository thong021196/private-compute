import 'server-only';
import { type Ctx, isAppError, type Role } from '@pc/core';
import { redirect } from 'next/navigation';
import { getCtx, getOperatorCtx } from '@/lib/session';
import type { Locale } from './i18n';

export interface UserCtx {
  ctx: Ctx;
  userId: string;
  orgId: string;
  role: Role;
  label: string;
}

/**
 * Resolves the signed-in user's Ctx for server components.
 * Missing/expired session or unfinished MFA → login; signed in without an organisation → signup (org step).
 */
export async function requireUser(locale: Locale, nextPath?: string): Promise<UserCtx> {
  let ctx: Ctx | null = null;
  let code: string | null = null;
  try {
    ctx = await getCtx();
  } catch (e) {
    if (isAppError(e)) code = e.code;
    else throw e;
  }
  const next = nextPath ? `?next=${encodeURIComponent(nextPath)}` : '';
  if (!ctx) {
    if (code === 'FORBIDDEN' || code === 'NOT_FOUND') redirect(`/${locale}/signup?step=org`);
    if (code === 'MFA_REQUIRED') redirect(`/${locale}/login${next ? `${next}&` : '?'}mfa=1`);
    redirect(`/${locale}/login${next}`);
  }
  const a = ctx.actor;
  if (a.type === 'operator') redirect(`/${locale}/ops`);
  if (a.type !== 'user') redirect(`/${locale}/login${next}`);
  return { ctx, userId: a.userId, orgId: a.orgId, role: a.role, label: a.label };
}

/** Admin console guard: members go to their own portal. */
export async function requireStaff(locale: Locale, nextPath?: string): Promise<UserCtx> {
  const u = await requireUser(locale, nextPath);
  if (u.role === 'member') redirect(`/${locale}/me`);
  return u;
}

export const canManage = (role: Role) => role === 'owner' || role === 'admin';

/** Runs a read and returns `fallback` on failure (logged), so one failing panel doesn't break a page. */
export async function soft<T>(p: Promise<T> | (() => Promise<T>), fallback: T, label = 'read'): Promise<T> {
  try {
    return await (typeof p === 'function' ? p() : p);
  } catch (e) {
    if (isAppError(e) && (e.code === 'UNAUTHENTICATED' || e.code === 'MFA_REQUIRED')) throw e;
    console.error(`[web] ${label} failed:`, isAppError(e) ? `${e.code} ${e.message}` : e);
    return fallback;
  }
}

/** Parses list query params shared by every list page. */
export function listParams(sp: Record<string, string | string[] | undefined>) {
  const one = (k: string) => {
    const v = sp[k];
    return Array.isArray(v) ? v[0] : v;
  };
  const limitRaw = Number(one('limit') ?? 25);
  const limit = [25, 50, 100].includes(limitRaw) ? limitRaw : 25;
  return { q: one('q')?.trim() || undefined, cursor: one('cursor') || null, limit, one };
}

export type SearchParams = Promise<Record<string, string | string[] | undefined>>;

/** Operator console guard: operator Ctx from core (users.is_operator + MFA). */
export async function requireOperator(locale: Locale): Promise<{ ctx: Ctx; label: string }> {
  let ctx: Ctx | null = null;
  let code: string | null = null;
  try {
    ctx = await getOperatorCtx();
  } catch (e) {
    if (isAppError(e)) code = e.code;
    else throw e;
  }
  const next = encodeURIComponent(`/${locale}/ops`);
  if (!ctx) {
    if (code === 'FORBIDDEN') redirect(`/${locale}/app`);
    if (code === 'MFA_REQUIRED') redirect(`/${locale}/login?mfa=1&next=${next}`);
    redirect(`/${locale}/login?next=${next}`);
  }
  return { ctx, label: ctx.actor.label };
}
