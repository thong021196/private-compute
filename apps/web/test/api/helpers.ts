import { setDb } from '@pc/core';
import { createTestDb, type TestDb } from '@pc/core/testing';

export const APP = 'http://localhost:3000';

type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
type RouteModule = Partial<
  Record<Method, (req: Request, ctx?: { params: Promise<Record<string, string>> }) => Promise<Response>>
>;

export interface CallOptions {
  body?: unknown;
  rawBody?: string;
  cookie?: string | null;
  origin?: string | null;
  params?: Record<string, string>;
  query?: Record<string, string | number | boolean>;
  headers?: Record<string, string>;
}

// biome-ignore lint/suspicious/noExplicitAny: tests read arbitrary JSON shapes
export interface CallResult<T = any> {
  status: number;
  json: T;
  text: string;
  headers: Headers;
  setCookie: string[];
}

/** Invokes a route handler module like Next.js would. Non-GET requests carry the app Origin by default. */
// biome-ignore lint/suspicious/noExplicitAny: tests read arbitrary JSON shapes
export async function call<T = any>(
  mod: RouteModule,
  method: Method,
  path: string,
  opts: CallOptions = {},
): Promise<CallResult<T>> {
  const url = new URL(path, APP);
  for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, String(v));
  const headers = new Headers(opts.headers ?? {});
  if (opts.body !== undefined || opts.rawBody !== undefined) headers.set('content-type', 'application/json');
  if (opts.cookie) headers.set('cookie', `theme=dark; pc_session=${opts.cookie}`);
  const origin = opts.origin === undefined ? APP : opts.origin;
  if (method !== 'GET' && origin) headers.set('origin', origin);
  const req = new Request(url, {
    method,
    headers,
    body: opts.rawBody ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body)),
  });
  const fn = mod[method];
  if (!fn) throw new Error(`route has no ${method}`);
  const res = await fn(req, { params: Promise.resolve(opts.params ?? {}) });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, json: json as T, text, headers: res.headers, setCookie: res.headers.getSetCookie() };
}

export function cookieValue(setCookie: string[]): string | null {
  for (const c of setCookie) {
    const m = /^pc_session=([^;]*)/.exec(c);
    if (m) return m[1] || null;
  }
  return null;
}

/** Fresh test DB wired into the process-wide getDb() used by route handlers. */
export async function useTestDb(): Promise<TestDb> {
  const t = await createTestDb();
  setDb(t.db);
  return t;
}
