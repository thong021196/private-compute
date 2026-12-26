/**
 * Shared REST helpers for /api/v1 route handlers.
 *
 *   export const GET = handler({ query: listQuery }, ({ ctx, query }) => machines.listMachines(ctx, query));
 *
 * - Auth modes: 'ctx' (default — session + MFA + active org), 'operator', 'mfa' (session with MFA, org optional),
 *   'session' (any live session, pre-MFA allowed — MFA enrolment), 'none' (public).
 * - CSRF: every non-GET/HEAD/OPTIONS request must carry `Origin` equal to APP_URL (or one of EXTRA_ORIGINS).
 * - Zod-validated body (JSON) and query; AppError → `{ error: { code, message, details } }` + AppError.status.
 * - Handlers only use the standard Request/Response so they are unit-testable by calling GET/POST directly.
 */
import { AppError, assertSecurityConfig, auth, type Ctx, type Db, getDb, isAppError, ScimError, scim } from '@pc/core';
import { type ZodType, z } from 'zod';

export const SESSION_COOKIE = 'pc_session';
const SESSION_COOKIE_MAX_AGE = 24 * 3600;
const MAX_BODY_BYTES = 1_000_000;
/** Binds an SSO login to the browser that started it (login-CSRF protection). */
export const SSO_STATE_COOKIE = 'pc_sso_state';
const SSO_COOKIE_PATH = '/api/v1/auth/sso';

export type RouteContext = { params: Promise<Record<string, string | string[] | undefined>> };
export type RouteHandler = (req: Request, context?: RouteContext) => Promise<Response>;

export interface SessionInfo {
  token: string;
  userId: string;
  orgId: string | null;
  mfaPassed: boolean;
  expiresAt: Date;
}

interface BaseArgs<B, Q> {
  req: Request;
  db: Db;
  body: B;
  query: Q;
  params: Record<string, string>;
  ip: string | null;
  userAgent: string | null;
  /** Raw session cookie value, if any. */
  token: string | null;
}
export type CtxArgs<B, Q> = BaseArgs<B, Q> & { ctx: Ctx };
export type SessionArgs<B, Q> = BaseArgs<B, Q> & { session: SessionInfo };

interface Opts<B, Q> {
  body?: ZodType<B>;
  query?: ZodType<Q>;
}

/** Explicit reply: status, cookie changes, extra headers. Plain return values become `200 JSON`. */
export class ApiReply {
  constructor(
    public data: unknown,
    public init: {
      status?: number;
      setSession?: string;
      clearSession?: boolean;
      headers?: Record<string, string>;
    } = {},
  ) {}
}
export const reply = (data: unknown, init?: ApiReply['init']): ApiReply => new ApiReply(data, init);

// ---------------------------------------------------------------------------------------------
// Request helpers
// ---------------------------------------------------------------------------------------------
export function readCookie(req: Request, name: string): string | null {
  const header = req.headers.get('cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) {
      const v = part.slice(i + 1).trim();
      try {
        return decodeURIComponent(v);
      } catch {
        return v;
      }
    }
  }
  return null;
}

/**
 * Client IP: the right-most X-Forwarded-For entry (appended by our own reverse proxy — a client can only
 * prepend), then X-Real-IP.
 */
export function clientIp(headers: Headers): string | null {
  const xff = headers.get('x-forwarded-for');
  if (xff) {
    const parts = xff
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const last = parts[parts.length - 1];
    if (last) return last.slice(0, 100);
  }
  return headers.get('x-real-ip')?.trim().slice(0, 100) || null;
}

function appOrigin(): string {
  return new URL(process.env.APP_URL ?? 'http://localhost:3000').origin;
}

export function allowedOrigins(): Set<string> {
  const extra = (process.env.EXTRA_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      try {
        return new URL(s).origin;
      } catch {
        return null;
      }
    })
    .filter((s): s is string => !!s);
  return new Set([appOrigin(), ...extra]);
}

function isSecureCookie(): boolean {
  return process.env.NODE_ENV === 'production' || appOrigin().startsWith('https:');
}

export function ssoStateCookie(binding: string, maxAgeSec = 600): string {
  return `${SSO_STATE_COOKIE}=${binding}; Path=${SSO_COOKIE_PATH}; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${isSecureCookie() ? '; Secure' : ''}`;
}
export function clearSsoStateCookie(): string {
  return `${SSO_STATE_COOKIE}=; Path=${SSO_COOKIE_PATH}; HttpOnly; SameSite=Lax; Max-Age=0${isSecureCookie() ? '; Secure' : ''}`;
}

/** Absolute URL on this app for a server-built path (never user input). */
export function appUrl(path: string): string {
  return `${appOrigin()}${path.startsWith('/') ? path : `/${path}`}`;
}

/** 302 to an app path with optional Set-Cookie headers. */
export function redirectTo(path: string, cookies: string[] = []): Response {
  const res = new Response(null, {
    status: 302,
    headers: { location: appUrl(path), 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' },
  });
  for (const c of cookies) res.headers.append('set-cookie', c);
  return res;
}

let securityChecked = false;
/** Production refuses to serve the API without DATA_ENC_KEY / DESKTOP_TOKEN_KEY (checked once per process). */
function ensureSecurityConfig(): void {
  if (securityChecked) return;
  assertSecurityConfig();
  securityChecked = true;
}

export function sessionCookie(token: string): string {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_COOKIE_MAX_AGE}${isSecureCookie() ? '; Secure' : ''}`;
}
export function clearSessionCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${isSecureCookie() ? '; Secure' : ''}`;
}

const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);

function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...headers,
    },
  });
}

/** A failed query's own message lists its values (addresses, hashes): log what the database said instead. */
function describe(e: unknown): unknown {
  if (!(e instanceof Error)) return e;
  const frames = e.stack?.match(/^ {4}at .*$/gm)?.join('\n') ?? '';
  return `${e.cause instanceof Error ? e.cause.message : e.message}\n${frames}`;
}

export function errorResponse(e: unknown, req?: Request): Response {
  if (isAppError(e)) {
    const headers: Record<string, string> = {};
    const retry = e.details?.retryAfterSec;
    if (e.code === 'RATE_LIMITED' && typeof retry === 'number') headers['retry-after'] = String(retry);
    return json(e.toJSON(), e.status, headers);
  }
  const pgCode = (e as { code?: string; cause?: { code?: string } })?.cause?.code ?? (e as { code?: string })?.code;
  if (pgCode === '23505') return json(new AppError('CONFLICT', 'Already exists').toJSON(), 409);
  if (pgCode === '22P02' || pgCode === '22007' || pgCode === '22008')
    return json(new AppError('VALIDATION', 'Invalid value').toJSON(), 400);
  // Never log request bodies or headers (may contain codes / tokens).
  const where = req ? `${req.method} ${new URL(req.url).pathname}` : '';
  console.error(`[api] ${where} failed:`, describe(e));
  return json(new AppError('INTERNAL', 'Something went wrong').toJSON(), 500);
}

function zodIssues(err: z.ZodError) {
  return err.issues.map((i) => ({ path: i.path.map(String).join('.'), code: i.code, message: i.message }));
}

async function readBody(req: Request): Promise<unknown> {
  if (SAFE.has(req.method)) return {};
  const len = Number(req.headers.get('content-length') ?? 0);
  if (len > MAX_BODY_BYTES) throw new AppError('VALIDATION', 'Request body too large', { reason: 'body_too_large' });
  const text = await req.text();
  if (text.length > MAX_BODY_BYTES)
    throw new AppError('VALIDATION', 'Request body too large', { reason: 'body_too_large' });
  if (!text.trim()) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new AppError('VALIDATION', 'Body must be JSON', { reason: 'invalid_json' });
  }
}

function queryObject(url: URL): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of url.searchParams) out[k] = v;
  return out;
}

async function readParams(context?: RouteContext): Promise<Record<string, string>> {
  const raw = context?.params ? await context.params : {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw ?? {})) if (typeof v === 'string') out[k] = v;
  return out;
}

// ---------------------------------------------------------------------------------------------
// handler()
// ---------------------------------------------------------------------------------------------
type AuthMode = 'ctx' | 'operator' | 'mfa' | 'session' | 'none';

export function handler<B = Record<string, never>, Q = Record<string, never>>(
  fn: (a: CtxArgs<B, Q>) => unknown,
): RouteHandler;
export function handler<B = Record<string, never>, Q = Record<string, never>>(
  opts: Opts<B, Q> & { auth?: 'ctx' | 'operator' },
  fn: (a: CtxArgs<B, Q>) => unknown,
): RouteHandler;
export function handler<B = Record<string, never>, Q = Record<string, never>>(
  opts: Opts<B, Q> & { auth: 'mfa' | 'session' },
  fn: (a: SessionArgs<B, Q>) => unknown,
): RouteHandler;
export function handler<B = Record<string, never>, Q = Record<string, never>>(
  opts: Opts<B, Q> & { auth: 'none' },
  fn: (a: BaseArgs<B, Q>) => unknown,
): RouteHandler;
export function handler(
  optsOrFn: (Opts<unknown, unknown> & { auth?: AuthMode }) | ((a: never) => unknown),
  maybeFn?: (a: never) => unknown,
): RouteHandler {
  const opts = (typeof optsOrFn === 'function' ? {} : optsOrFn) as Opts<unknown, unknown> & { auth?: AuthMode };
  const fn = (typeof optsOrFn === 'function' ? optsOrFn : maybeFn) as (a: Record<string, unknown>) => unknown;
  const mode: AuthMode = opts.auth ?? 'ctx';

  return async (req: Request, context?: RouteContext): Promise<Response> => {
    let rotated: string | null = null;
    try {
      try {
        ensureSecurityConfig();
      } catch (e) {
        console.error('[api] refusing to serve:', e instanceof Error ? e.message : e);
        return json(new AppError('INTERNAL', 'Server is not configured').toJSON(), 503);
      }
      if (!SAFE.has(req.method)) {
        const origin = req.headers.get('origin');
        if (!origin || !allowedOrigins().has(origin)) {
          throw new AppError('FORBIDDEN', 'Cross-site request blocked', { reason: 'csrf' });
        }
      }
      const url = new URL(req.url);
      const db = getDb();
      const ip = clientIp(req.headers);
      const userAgent = req.headers.get('user-agent');
      const token = readCookie(req, SESSION_COOKIE);
      const params = await readParams(context);

      const args: Record<string, unknown> = { req, db, params, ip, userAgent, token };
      if (mode === 'ctx') {
        const ctx = await auth.ctxFromSession(db, token ?? '', ip);
        // Privilege changed (role / ownership): issue a fresh session id; the old one lives 60 s for parallel calls.
        if (ctx.sessionRotationDue && token) rotated = (await auth.rotateSessionIfDue(db, token))?.sessionToken ?? null;
        args.ctx = ctx;
      } else if (mode === 'operator') {
        if (!token) throw new AppError('UNAUTHENTICATED', 'Sign in required');
        args.ctx = await auth.operatorCtxFromSession(db, token, ip);
      } else if (mode === 'session' || mode === 'mfa') {
        const s = token ? await auth.getSession(db, token) : null;
        if (!s || !token) throw new AppError('UNAUTHENTICATED', 'Sign in required');
        if (mode === 'mfa' && !s.mfaPassed) throw new AppError('MFA_REQUIRED', 'Complete two-step sign-in first');
        args.session = { token, ...s } satisfies SessionInfo;
      }

      const rawBody = await readBody(req);
      if (opts.body) {
        const r = opts.body.safeParse(rawBody);
        if (!r.success) throw new AppError('VALIDATION', 'Invalid input', { issues: zodIssues(r.error) });
        args.body = r.data;
      } else {
        args.body = rawBody;
      }
      if (opts.query) {
        const r = opts.query.safeParse(queryObject(url));
        if (!r.success) throw new AppError('VALIDATION', 'Invalid query', { issues: zodIssues(r.error) });
        args.query = r.data;
      } else {
        args.query = {};
      }

      const out = await fn(args);
      if (out instanceof Response) return withRotation(out, rotated);
      if (out instanceof ApiReply) {
        const headers: Record<string, string> = { ...(out.init.headers ?? {}) };
        const res = json(out.data ?? { ok: true }, out.init.status ?? 200, headers);
        if (out.init.setSession) res.headers.append('set-cookie', sessionCookie(out.init.setSession));
        if (out.init.clearSession) res.headers.append('set-cookie', clearSessionCookie());
        return out.init.setSession || out.init.clearSession ? res : withRotation(res, rotated);
      }
      return withRotation(json(out === undefined ? { ok: true } : out), rotated);
    } catch (e) {
      const res = withRotation(errorResponse(e, req), rotated);
      // A dead session cookie is cleared so the browser stops sending it.
      if (mode !== 'none' && isAppError(e) && e.code === 'UNAUTHENTICATED' && readCookie(req, SESSION_COOKIE)) {
        res.headers.append('set-cookie', clearSessionCookie());
      }
      return res;
    }
  };
}

function withRotation(res: Response, rotated: string | null): Response {
  if (rotated) res.headers.append('set-cookie', sessionCookie(rotated));
  return res;
}

// ---------------------------------------------------------------------------------------------
// SCIM 2.0 routes (bearer token, no cookies → no CSRF surface)
// ---------------------------------------------------------------------------------------------
const SCIM_JSON = 'application/scim+json; charset=utf-8';

function scimJson(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(data === null ? null : JSON.stringify(data), {
    status,
    headers: {
      'content-type': SCIM_JSON,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...headers,
    },
  });
}

export interface ScimArgs {
  req: Request;
  db: Db;
  orgId: string;
  params: Record<string, string>;
  query: Record<string, string>;
  body: unknown;
  ip: string | null;
}

/**
 * SCIM handler: `Authorization: Bearer pc_scim_…` → org; JSON body (application/scim+json or application/json);
 * ScimError / AppError → RFC 7644 error document. Return `{ status, data }` or plain data (200).
 */
export function scimHandler(
  fn: (a: ScimArgs) => Promise<unknown> | unknown,
): (req: Request, context?: RouteContext) => Promise<Response> {
  return async (req, context) => {
    try {
      try {
        ensureSecurityConfig();
      } catch {
        return scimJson(new ScimError(503, 'Server is not configured').toJSON(), 503);
      }
      const authz = req.headers.get('authorization') ?? '';
      const m = /^Bearer\s+(\S+)$/i.exec(authz.trim());
      const db = getDb();
      const found = m?.[1] ? await scim.authenticate(db, m[1]) : null;
      if (!found) {
        return scimJson(new ScimError(401, 'Invalid or missing bearer token').toJSON(), 401, {
          'www-authenticate': 'Bearer realm="scim"',
        });
      }
      let body: unknown = {};
      if (!SAFE.has(req.method) && req.method !== 'DELETE') {
        const text = await req.text();
        if (text.length > MAX_BODY_BYTES) throw new ScimError(413, 'Request body too large');
        try {
          body = text.trim() ? (JSON.parse(text) as unknown) : {};
        } catch {
          throw new ScimError(400, 'Body must be JSON', 'invalidSyntax');
        }
      }
      const out = await fn({
        req,
        db,
        orgId: found.orgId,
        params: await readParams(context),
        query: queryObject(new URL(req.url)),
        body,
        ip: clientIp(req.headers),
      });
      if (out instanceof Response) return out;
      if (out && typeof out === 'object' && 'scimStatus' in out) {
        const o = out as { scimStatus: number; data: unknown; headers?: Record<string, string> };
        return scimJson(o.data, o.scimStatus, o.headers);
      }
      return scimJson(out ?? null, out === undefined ? 204 : 200);
    } catch (e) {
      if (e instanceof ScimError) {
        const headers: Record<string, string> = e.status === 429 ? { 'retry-after': '60' } : {};
        return scimJson(e.toJSON(), e.status, headers);
      }
      if (isAppError(e)) {
        const status = e.code === 'RATE_LIMITED' ? 429 : e.status;
        return scimJson(new ScimError(status, e.message).toJSON(), status);
      }
      console.error(`[scim] ${req.method} ${new URL(req.url).pathname} failed:`, e instanceof Error ? e.message : e);
      return scimJson(new ScimError(500, 'Something went wrong').toJSON(), 500);
    }
  };
}

export const scimReply = (scimStatus: number, data: unknown, headers?: Record<string, string>) => ({
  scimStatus,
  data,
  headers,
});

// ---------------------------------------------------------------------------------------------
// Shared Zod pieces for query strings
// ---------------------------------------------------------------------------------------------
export const qBool = z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1');
export const qLimit = z.coerce.number().int().min(1).max(100).optional();
export const listQuery = z.object({
  q: z.string().max(200).optional(),
  cursor: z.string().max(500).optional(),
  limit: qLimit,
});
export const id = z.string().min(1).max(64);
