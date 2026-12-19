import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { createLocalJWKSet, type JSONWebKeySet, type JWTPayload, errors as joseErrors, jwtVerify } from 'jose';
import { isPrivateIp } from './cidr';
import { randomToken, safeEqual } from './crypto';

/**
 * Minimal, strict OpenID Connect relying-party helpers (authorization code + PKCE S256).
 * Network rules for admin-supplied issuers (SSRF): production requires https and refuses hosts that resolve to
 * private / loopback / link-local addresses (override with SSO_ALLOW_PRIVATE_NETWORKS=1 for on-prem IdPs reachable
 * over https on a LAN). Development and tests also allow http on loopback. Redirects are never followed; responses
 * are size-limited and time out after 8 s.
 */
export interface OidcDiscovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  token_endpoint_auth_methods_supported?: string[];
  code_challenge_methods_supported?: string[];
  id_token_signing_alg_values_supported?: string[];
}

export class OidcError extends Error {
  constructor(
    public reason: string,
    message?: string,
  ) {
    super(message ?? reason);
    this.name = 'OidcError';
  }
}

const FETCH_TIMEOUT_MS = 8_000;
const MAX_BYTES = 512 * 1024;
const DISCOVERY_TTL_MS = 10 * 60_000;
const JWKS_TTL_MS = 10 * 60_000;
const JWKS_REFRESH_COOLDOWN_MS = 30_000;
export const ID_TOKEN_ALGS = ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512', 'EdDSA'];

const discoveryCache = new Map<string, { at: number; doc: OidcDiscovery }>();
const jwksCache = new Map<string, { at: number; forcedAt: number; jwks: JSONWebKeySet }>();

/** Clears discovery/JWKS caches (tests, key rotation drills). */
export function resetOidcCaches(): void {
  discoveryCache.clear();
  jwksCache.clear();
}

const isProd = () => process.env.NODE_ENV === 'production';
const allowPrivate = () => process.env.SSO_ALLOW_PRIVATE_NETWORKS === '1';
const isLoopbackHost = (h: string) => h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1';

/** Throws OidcError('insecure_url' | 'private_network') when `raw` may not be fetched server-side. */
export async function assertFetchableUrl(raw: string): Promise<URL> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new OidcError('invalid_url', 'Invalid URL');
  }
  if (u.username || u.password) throw new OidcError('invalid_url', 'Credentials in URL are not allowed');
  const host = u.hostname.toLowerCase();
  if (u.protocol === 'http:') {
    if (isProd() || !isLoopbackHost(host)) throw new OidcError('insecure_url', 'The identity provider must use https');
    return u;
  }
  if (u.protocol !== 'https:') throw new OidcError('insecure_url', 'The identity provider must use https');
  if (!isProd() || allowPrivate()) return u;
  const bare = host.startsWith('[') ? host.slice(1, -1) : host;
  const addrs = isIP(bare) ? [bare] : (await lookup(bare, { all: true }).catch(() => [])).map((a) => a.address);
  if (addrs.length === 0) throw new OidcError('unreachable', 'The identity provider could not be resolved');
  if (addrs.some((a) => isPrivateIp(a)))
    throw new OidcError('private_network', 'Private network addresses are not allowed');
  return u;
}

async function readLimited(res: Response): Promise<string> {
  const len = Number(res.headers.get('content-length') ?? 0);
  if (len > MAX_BYTES) throw new OidcError('response_too_large');
  const reader = res.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BYTES) {
      await reader.cancel().catch(() => {});
      throw new OidcError('response_too_large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function fetchJson(url: string, init: RequestInit = {}): Promise<{ status: number; json: unknown }> {
  await assertFetchableUrl(url);
  let res: Response;
  try {
    res = await fetch(url, {
      ...init,
      redirect: 'error',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { accept: 'application/json', ...(init.headers ?? {}) },
    });
  } catch {
    throw new OidcError('unreachable', 'The identity provider did not respond');
  }
  const text = await readLimited(res);
  try {
    return { status: res.status, json: text ? (JSON.parse(text) as unknown) : null };
  } catch {
    throw new OidcError('invalid_response', 'The identity provider returned invalid JSON');
  }
}

const isStr = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 2000;

export function discoveryUrl(issuer: string): string {
  return `${issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`;
}

/** Fetches (and caches 10 min) the discovery document; `issuer` must match exactly (`acceptIssuers` for aliases). */
export async function discover(issuer: string, opts: { fresh?: boolean } = {}): Promise<OidcDiscovery> {
  const hit = discoveryCache.get(issuer);
  if (!opts.fresh && hit && Date.now() - hit.at < DISCOVERY_TTL_MS) return hit.doc;
  const { status, json } = await fetchJson(discoveryUrl(issuer));
  if (status !== 200 || !json || typeof json !== 'object') throw new OidcError('discovery_failed');
  const d = json as Record<string, unknown>;
  if (!isStr(d.issuer) || !isStr(d.authorization_endpoint) || !isStr(d.token_endpoint) || !isStr(d.jwks_uri)) {
    throw new OidcError('invalid_discovery');
  }
  if (d.issuer !== issuer)
    throw new OidcError('issuer_mismatch', `Discovery issuer is ${String(d.issuer).slice(0, 200)}`);
  for (const ep of [d.authorization_endpoint, d.token_endpoint, d.jwks_uri]) await assertFetchableUrl(ep);
  const doc: OidcDiscovery = {
    issuer: d.issuer,
    authorization_endpoint: d.authorization_endpoint,
    token_endpoint: d.token_endpoint,
    jwks_uri: d.jwks_uri,
    token_endpoint_auth_methods_supported: Array.isArray(d.token_endpoint_auth_methods_supported)
      ? d.token_endpoint_auth_methods_supported.filter(isStr)
      : undefined,
    code_challenge_methods_supported: Array.isArray(d.code_challenge_methods_supported)
      ? d.code_challenge_methods_supported.filter(isStr)
      : undefined,
    id_token_signing_alg_values_supported: Array.isArray(d.id_token_signing_alg_values_supported)
      ? d.id_token_signing_alg_values_supported.filter(isStr)
      : undefined,
  };
  discoveryCache.set(issuer, { at: Date.now(), doc });
  return doc;
}

/** JWKS (cached 10 min; `refresh` — on an unknown `kid` — re-fetches at most once per 30 s per URI). */
export async function fetchJwks(uri: string, refresh = false): Promise<JSONWebKeySet> {
  const hit = jwksCache.get(uri);
  const now = Date.now();
  if (hit) {
    if (!refresh && now - hit.at < JWKS_TTL_MS) return hit.jwks;
    if (refresh && now - hit.forcedAt < JWKS_REFRESH_COOLDOWN_MS) return hit.jwks;
  }
  const { status, json } = await fetchJson(uri);
  const keys = (json as { keys?: unknown } | null)?.keys;
  if (status !== 200 || !Array.isArray(keys)) throw new OidcError('jwks_failed');
  const jwks = { keys: keys.filter((k) => k && typeof k === 'object') } as JSONWebKeySet;
  jwksCache.set(uri, { at: now, forcedAt: refresh ? now : (hit?.forcedAt ?? 0), jwks });
  return jwks;
}

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomToken(48); // 64 chars, RFC 7636 §4.1 (43–128)
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

const formEncode = (s: string) => encodeURIComponent(s).replace(/%20/g, '+');

/** Authorization-code exchange (client_secret_basic by default, client_secret_post when that is all the IdP offers). */
export async function exchangeCode(
  doc: OidcDiscovery,
  p: { code: string; redirectUri: string; clientId: string; clientSecret: string; codeVerifier: string },
): Promise<{ idToken: string }> {
  const methods = doc.token_endpoint_auth_methods_supported ?? ['client_secret_basic'];
  const usePost = !methods.includes('client_secret_basic') && methods.includes('client_secret_post');
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code: p.code,
    redirect_uri: p.redirectUri,
    code_verifier: p.codeVerifier,
  });
  const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded' };
  if (usePost) {
    form.set('client_id', p.clientId);
    form.set('client_secret', p.clientSecret);
  } else {
    form.set('client_id', p.clientId);
    headers.authorization = `Basic ${Buffer.from(`${formEncode(p.clientId)}:${formEncode(p.clientSecret)}`).toString('base64')}`;
  }
  const { status, json } = await fetchJson(doc.token_endpoint, { method: 'POST', headers, body: form.toString() });
  const idToken = (json as { id_token?: unknown } | null)?.id_token;
  if (status !== 200 || !isStr(idToken)) throw new OidcError('token_exchange_failed');
  return { idToken };
}

/**
 * Verifies an ID token: signature (JWKS, asymmetric algorithms only), iss, aud (+ azp when several audiences),
 * exp/iat (60 s leeway, max age 15 min), and the nonce (compared by sha256).
 */
export async function verifyIdToken(
  doc: OidcDiscovery,
  idToken: string,
  p: { issuers: string[]; clientId: string; nonceHash: string },
): Promise<JWTPayload & Record<string, unknown>> {
  const options = {
    issuer: p.issuers,
    audience: p.clientId,
    algorithms: ID_TOKEN_ALGS,
    clockTolerance: 60,
    maxTokenAge: '15m',
    requiredClaims: ['exp', 'iat', 'sub'],
  };
  let payload: JWTPayload;
  try {
    try {
      payload = (await jwtVerify(idToken, createLocalJWKSet(await fetchJwks(doc.jwks_uri)), options)).payload;
    } catch (e) {
      if (!(e instanceof joseErrors.JWKSNoMatchingKey)) throw e;
      payload = (await jwtVerify(idToken, createLocalJWKSet(await fetchJwks(doc.jwks_uri, true)), options)).payload;
    }
  } catch (e) {
    if (e instanceof OidcError) throw e;
    if (e instanceof joseErrors.JWTExpired) throw new OidcError('token_expired');
    if (e instanceof joseErrors.JWTClaimValidationFailed) {
      if (e.claim === 'aud') throw new OidcError('audience_mismatch');
      if (e.claim === 'iss') throw new OidcError('issuer_mismatch');
      throw new OidcError('id_token_invalid', `claim ${e.claim}`);
    }
    throw new OidcError('id_token_invalid');
  }
  if (Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== p.clientId) {
    throw new OidcError('audience_mismatch');
  }
  const nonce = payload.nonce;
  if (typeof nonce !== 'string' || !safeEqual(createHash('sha256').update(nonce).digest('hex'), p.nonceHash)) {
    throw new OidcError('nonce_mismatch');
  }
  return payload as JWTPayload & Record<string, unknown>;
}
