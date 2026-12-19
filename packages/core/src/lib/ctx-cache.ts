/**
 * In-process cache of session → request context (auth.ctxFromSession), for web servers.
 *
 * Every API call and page render used to start with the session lookup query. With the cache enabled a
 * session's context is reused for at most `ttlMs` (≤ 5 s). It stays correct because:
 *
 * - It is off unless a server calls `enableCtxCache(db)` (the web app does at start-up; tests and the gateway
 *   keep reading live from the database).
 * - Explicit invalidation in this process: logout, logout everywhere, session id rotation (MFA completion, org
 *   switch, privilege change), role changes, offboarding, ownership transfer, org deletion.
 * - Invalidation across processes: triggers on sessions / memberships / users / orgs (migration 0006) send
 *   `NOTIFY pc_ctx` on every change that can alter a context (session deleted or rotated, role or status changed,
 *   org deleted or network policy changed, …). Each process LISTENs on a dedicated connection. While that
 *   connection is down the cache is bypassed (and emptied on reconnect, since notifications may have been missed).
 * - A read that raced with an invalidation is not stored (generation counter), so a stale row read just before a
 *   commit cannot outlive the notification.
 * - Entries never outlive the session's own expiry; only fully valid contexts are cached (no errors, no pre-MFA).
 *
 * The state lives on globalThis: Next.js may load this module more than once per process (RSC and route-handler
 * bundles), and they must share one cache and one listener.
 */
import pg from 'pg';
import type { Role } from '../contracts';
import type { Db } from '../db';

export const CTX_CACHE_CHANNEL = 'pc_ctx';
export const CTX_CACHE_MAX_TTL_MS = 5_000;
const MAX_ENTRIES = 50_000;

export interface CachedCtx {
  /** sessions.id = sha256(cookie token). */
  sid: string;
  userId: string;
  orgId: string;
  role: Role;
  label: string;
  netFrom: string | null;
  netCidrs: unknown;
  rotate: boolean;
  /** Session expiry (ms epoch). */
  sessionExpiresAt: number;
}

interface Entry extends CachedCtx {
  cachedUntil: number;
}

interface State {
  db: Db | null;
  ttlMs: number;
  listen: boolean;
  /** LISTEN connection is up (or listening is disabled). */
  ready: boolean;
  generation: number;
  entries: Map<string, Entry>;
  listener: pg.Client | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  backoffMs: number;
  stopped: boolean;
  stats: { hits: number; misses: number; invalidations: number; notifications: number };
}

const KEY = Symbol.for('pc.core.ctxCache');
type Holder = { [KEY]?: State };
const holder = globalThis as unknown as Holder;

function state(): State {
  let s = holder[KEY];
  if (!s) {
    s = {
      db: null,
      ttlMs: 0,
      listen: false,
      ready: false,
      generation: 0,
      entries: new Map(),
      listener: null,
      reconnectTimer: null,
      backoffMs: 500,
      stopped: true,
      stats: { hits: 0, misses: 0, invalidations: 0, notifications: 0 },
    };
    holder[KEY] = s;
  }
  return s;
}

export interface CtxCacheOptions {
  /** Time to live in ms, capped at 5,000. Default: env SESSION_CACHE_TTL_MS or 5,000. 0 disables. */
  ttlMs?: number;
  /** LISTEN for cross-process invalidations (default true). Without it only TTL + local invalidation apply. */
  listen?: boolean;
}

/** Turns the cache on for `db` (one database per process). Resolves once the LISTEN connection is up. */
export async function enableCtxCache(db: Db, opts: CtxCacheOptions = {}): Promise<void> {
  const s = state();
  await disableCtxCache();
  const envTtl = Number(process.env.SESSION_CACHE_TTL_MS ?? CTX_CACHE_MAX_TTL_MS);
  const ttl = Math.max(0, Math.min(CTX_CACHE_MAX_TTL_MS, opts.ttlMs ?? (Number.isFinite(envTtl) ? envTtl : 0)));
  if (ttl === 0) return;
  s.db = db;
  s.ttlMs = ttl;
  s.listen = opts.listen ?? true;
  s.stopped = false;
  s.ready = !s.listen;
  s.backoffMs = 500;
  if (s.listen) await connectListener(s);
}

/** Turns the cache off and closes the LISTEN connection. */
export async function disableCtxCache(): Promise<void> {
  const s = state();
  s.stopped = true;
  s.db = null;
  s.ttlMs = 0;
  s.ready = false;
  if (s.reconnectTimer) clearTimeout(s.reconnectTimer);
  s.reconnectTimer = null;
  clearAll(s);
  const l = s.listener;
  s.listener = null;
  if (l) await l.end().catch(() => {});
}

export function ctxCacheEnabledFor(db: Db): boolean {
  const s = state();
  return s.ttlMs > 0 && s.db === db;
}

export function ctxCacheStats() {
  const s = state();
  return { ...s.stats, size: s.entries.size, ready: s.ready, ttlMs: s.ttlMs };
}

/** Current generation; pass it back to `putCtx` so a read that raced with an invalidation is dropped. */
export function ctxCacheGeneration(): number {
  return state().generation;
}

export function getCachedCtx(db: Db, sid: string): CachedCtx | null {
  const s = state();
  if (s.ttlMs === 0 || s.db !== db || !s.ready) return null;
  const e = s.entries.get(sid);
  const now = Date.now();
  if (!e || e.cachedUntil <= now || e.sessionExpiresAt <= now) {
    if (e) s.entries.delete(sid);
    s.stats.misses++;
    return null;
  }
  s.stats.hits++;
  return e;
}

export function putCachedCtx(db: Db, v: CachedCtx, generation: number): void {
  const s = state();
  if (s.ttlMs === 0 || s.db !== db || !s.ready || generation !== s.generation) return;
  if (s.entries.size >= MAX_ENTRIES) {
    // Map keeps insertion order: drop the oldest tenth.
    let n = Math.ceil(MAX_ENTRIES / 10);
    for (const k of s.entries.keys()) {
      s.entries.delete(k);
      if (--n <= 0) break;
    }
  }
  s.entries.delete(v.sid);
  s.entries.set(v.sid, { ...v, cachedUntil: Date.now() + s.ttlMs });
}

function bump(s: State): void {
  s.generation++;
  s.stats.invalidations++;
}

function clearAll(s: State): void {
  s.entries.clear();
  bump(s);
}

/** Drops cached contexts. Cheap no-op when the cache is off. */
export function invalidateCtx(what: { sid?: string; userId?: string; orgId?: string; all?: boolean }): void {
  const s = state();
  if (s.ttlMs === 0 && s.entries.size === 0) return;
  bump(s);
  if (what.all) {
    s.entries.clear();
    return;
  }
  if (what.sid) s.entries.delete(what.sid);
  if (what.userId || what.orgId) {
    for (const [k, e] of s.entries) {
      if ((what.userId && e.userId === what.userId) || (what.orgId && e.orgId === what.orgId)) s.entries.delete(k);
    }
  }
}

/** Payloads sent by the pc_ctx_notify() trigger: `s:<session id>`, `u:<user id>`, `o:<org id>`, `*`. */
export function applyCtxNotification(payload: string): void {
  const s = state();
  s.stats.notifications++;
  const kind = payload.slice(0, 2);
  const id = payload.slice(2);
  if (kind === 's:' && id) invalidateCtx({ sid: id });
  else if (kind === 'u:' && id) invalidateCtx({ userId: id });
  else if (kind === 'o:' && id) invalidateCtx({ orgId: id });
  else invalidateCtx({ all: true });
}

async function connectListener(s: State): Promise<void> {
  const db = s.db;
  if (!db || s.stopped) return;
  const opts = (db.$client as unknown as { options: pg.ClientConfig }).options;
  const client = new pg.Client({ ...opts, application_name: 'pc-ctx-cache' });
  const fail = (why: string) => {
    if (s.listener !== client) return;
    s.listener = null;
    s.ready = false;
    clearAll(s);
    client.end().catch(() => {});
    if (s.stopped) return;
    console.warn(`[pc/core] session cache listener ${why}; bypassing the cache until it reconnects`);
    s.reconnectTimer = setTimeout(() => {
      s.reconnectTimer = null;
      void connectListener(s);
    }, s.backoffMs);
    s.backoffMs = Math.min(10_000, s.backoffMs * 2);
  };
  s.listener = client;
  client.on('error', (e) => fail(`error (${e.message})`));
  client.on('end', () => fail('closed'));
  client.on('notification', (m) => {
    if (m.channel === CTX_CACHE_CHANNEL) applyCtxNotification(m.payload ?? '*');
  });
  try {
    await client.connect();
    await client.query(`LISTEN ${CTX_CACHE_CHANNEL}`);
    if (s.listener !== client || s.stopped) return;
    // Anything cached before (re)connecting may have missed notifications.
    clearAll(s);
    s.ready = true;
    s.backoffMs = 500;
  } catch (e) {
    fail(`could not connect (${(e as Error).message})`);
  }
}
