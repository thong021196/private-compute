/**
 * Short-lived signed requests from the web/API process to the gateway's internal endpoints
 * (e.g. `POST /v1/internal/backup-files`). HMAC-SHA256 with a key derived from DESKTOP_TOKEN_KEY, which web and
 * gateway already share. Tokens name their audience, expire within seconds and carry the org/host they target,
 * so a leaked token can neither be replayed against another endpoint nor reach another tenant's server.
 */
import { createHmac } from 'node:crypto';
import { safeEqual } from './crypto';
import { desktopTokenKey } from './env';

export const INTERNAL_TOKEN_TTL_MS = 30_000;

export interface InternalTokenPayload {
  aud: string;
  orgId: string;
  hostId: string;
  exp: number;
  [k: string]: unknown;
}

const b64u = (b: Buffer | string) => Buffer.from(b).toString('base64url');

export function internalKey(base: Buffer = desktopTokenKey()): Buffer {
  return createHmac('sha256', base).update('pc-internal-request-v1').digest();
}

export function signInternalToken(
  payload: Omit<InternalTokenPayload, 'exp'> & { exp?: number },
  key: Buffer = internalKey(),
  now = Date.now(),
): string {
  const body = b64u(JSON.stringify({ ...payload, exp: payload.exp ?? now + INTERNAL_TOKEN_TTL_MS }));
  const sig = createHmac('sha256', key).update(body).digest('base64url');
  return `${body}.${sig}`;
}

/** Returns the payload when the signature, audience and expiry are valid; otherwise null. */
export function verifyInternalToken(
  token: string,
  aud: string,
  {
    key = internalKey(),
    now = Date.now(),
    maxTtlMs = 5 * 60_000,
  }: { key?: Buffer; now?: number; maxTtlMs?: number } = {},
): InternalTokenPayload | null {
  if (typeof token !== 'string' || token.length > 8192) return null;
  const dot = token.indexOf('.');
  if (dot <= 0 || dot !== token.lastIndexOf('.')) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = createHmac('sha256', key).update(body).digest('base64url');
  if (!safeEqual(sig, expected)) return null;
  let p: unknown;
  try {
    p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!p || typeof p !== 'object') return null;
  const o = p as Record<string, unknown>;
  if (o.aud !== aud || typeof o.orgId !== 'string' || typeof o.hostId !== 'string') return null;
  if (typeof o.exp !== 'number' || o.exp <= now || o.exp > now + maxTtlMs) return null;
  return o as InternalTokenPayload;
}
