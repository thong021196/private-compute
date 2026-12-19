/**
 * In-process fake OpenID Connect provider for tests (discovery, JWKS, token endpoint signing RS256 ID tokens).
 * Exported through `@pc/core/testing`. Never used by production code.
 */
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type CryptoKey, exportJWK, generateKeyPair, type JWK, SignJWT } from 'jose';

export interface IdTokenTamper {
  /** Sign with a key that is not in the JWKS (signature check must fail). */
  signWithOtherKey?: boolean;
  /** Flip one character of the signature. */
  corruptSignature?: boolean;
  aud?: string | string[];
  azp?: string;
  iss?: string;
  nonce?: string | null;
  /** Seconds from now (negative = already expired). */
  expIn?: number;
  /** Seconds from now for iat. */
  iatIn?: number;
}

export interface FakeOidc {
  issuer: string;
  clientId: string;
  clientSecret: string;
  /** Simulates a successful sign-in at the IdP for the authorization URL our app redirected to. */
  authorize(
    authorizationUrl: string,
    claims: Record<string, unknown>,
    tamper?: IdTokenTamper,
  ): { code: string; state: string };
  /** Calls seen by the provider (path + method), for assertions. */
  calls: { method: string; path: string; auth?: string; body?: Record<string, string> }[];
  /** Replace the signing key (old one leaves the JWKS). */
  rotateKeys(): Promise<void>;
  setDiscoveryIssuer(issuer: string | null): void;
  close(): Promise<void>;
}

interface PendingCode {
  claims: Record<string, unknown>;
  tamper: IdTokenTamper;
  nonce: string | null;
  challenge: string | null;
  redirectUri: string;
  clientId: string;
  used: boolean;
}

export async function startFakeOidc(
  opts: { clientId?: string; clientSecret?: string; authMethods?: string[] } = {},
): Promise<FakeOidc> {
  const clientId = opts.clientId ?? `client-${randomBytes(4).toString('hex')}`;
  const clientSecret = opts.clientSecret ?? `secret-${randomBytes(12).toString('hex')}`;
  let key = await generateKeyPair('RS256', { extractable: true });
  let kid = randomBytes(6).toString('hex');
  const other = await generateKeyPair('RS256', { extractable: true });
  const codes = new Map<string, PendingCode>();
  const calls: FakeOidc['calls'] = [];
  let discoveryIssuer: string | null = null;
  let issuer = '';

  const jwk = async (): Promise<JWK> => ({ ...(await exportJWK(key.publicKey)), kid, alg: 'RS256', use: 'sig' });

  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  const readBody = (req: IncomingMessage): Promise<string> =>
    new Promise((resolve) => {
      let data = '';
      req.on('data', (c) => {
        data += c;
      });
      req.on('end', () => resolve(data));
    });

  async function idToken(p: PendingCode): Promise<string> {
    const t = p.tamper;
    const now = Math.floor(Date.now() / 1000);
    const claims: Record<string, unknown> = { ...p.claims };
    const nonce = t.nonce === undefined ? p.nonce : t.nonce;
    if (nonce !== null) claims.nonce = nonce;
    if (t.azp) claims.azp = t.azp;
    const signer = new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: t.signWithOtherKey ? 'other-key' : kid, typ: 'JWT' })
      .setIssuer(t.iss ?? issuer)
      .setAudience(t.aud ?? clientId)
      .setSubject(String(claims.sub ?? `sub-${randomBytes(4).toString('hex')}`))
      .setIssuedAt(now + (t.iatIn ?? 0))
      .setExpirationTime(now + (t.expIn ?? 300));
    let jwt = await signer.sign((t.signWithOtherKey ? other.privateKey : key.privateKey) as CryptoKey);
    if (t.corruptSignature) {
      const i = jwt.length - 5;
      jwt = jwt.slice(0, i) + (jwt[i] === 'A' ? 'B' : 'A') + jwt.slice(i + 1);
    }
    return jwt;
  }

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const raw = req.method === 'POST' ? await readBody(req) : '';
    const body = Object.fromEntries(new URLSearchParams(raw));
    calls.push({ method: req.method ?? 'GET', path: url.pathname, auth: req.headers.authorization, body });
    if (url.pathname === '/.well-known/openid-configuration') {
      return send(res, 200, {
        issuer: discoveryIssuer ?? issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/jwks`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: opts.authMethods ?? ['client_secret_basic', 'client_secret_post'],
      });
    }
    if (url.pathname === '/jwks') return send(res, 200, { keys: [await jwk()] });
    if (url.pathname === '/token' && req.method === 'POST') {
      let id = body.client_id;
      let secret = body.client_secret;
      const basic = /^Basic (.+)$/.exec(req.headers.authorization ?? '');
      if (basic?.[1]) {
        const [u, p] = Buffer.from(basic[1], 'base64').toString('utf8').split(':');
        id = decodeURIComponent((u ?? '').replace(/\+/g, ' '));
        secret = decodeURIComponent((p ?? '').replace(/\+/g, ' '));
      }
      if (id !== clientId || secret !== clientSecret) return send(res, 401, { error: 'invalid_client' });
      if (body.grant_type !== 'authorization_code') return send(res, 400, { error: 'unsupported_grant_type' });
      const pending = codes.get(body.code ?? '');
      if (!pending || pending.used) return send(res, 400, { error: 'invalid_grant' });
      pending.used = true;
      if (pending.redirectUri !== body.redirect_uri) return send(res, 400, { error: 'invalid_grant' });
      const challenge = createHash('sha256')
        .update(body.code_verifier ?? '')
        .digest('base64url');
      if (!pending.challenge || challenge !== pending.challenge) return send(res, 400, { error: 'invalid_grant' });
      return send(res, 200, {
        access_token: randomBytes(16).toString('hex'),
        token_type: 'Bearer',
        expires_in: 3600,
        id_token: await idToken(pending),
      });
    }
    send(res, 404, { error: 'not_found' });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    issuer,
    clientId,
    clientSecret,
    calls,
    authorize(authorizationUrl, claims, tamper = {}) {
      const u = new URL(authorizationUrl);
      if (`${u.origin}` !== issuer || u.pathname !== '/authorize') throw new Error('not this provider');
      const code = randomBytes(16).toString('hex');
      codes.set(code, {
        claims,
        tamper,
        nonce: u.searchParams.get('nonce'),
        challenge: u.searchParams.get('code_challenge_method') === 'S256' ? u.searchParams.get('code_challenge') : null,
        redirectUri: u.searchParams.get('redirect_uri') ?? '',
        clientId: u.searchParams.get('client_id') ?? '',
        used: false,
      });
      return { code, state: u.searchParams.get('state') ?? '' };
    },
    async rotateKeys() {
      key = await generateKeyPair('RS256', { extractable: true });
      kid = randomBytes(6).toString('hex');
    },
    setDiscoveryIssuer(i) {
      discoveryIssuer = i;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
