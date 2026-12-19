/**
 * Desktop tunnel (/v1/desktop?token=…): guacamole-lite between the browser and guacd.
 *
 * Tokens are guacamole-lite tokens (AES-256-CBC, base64 JSON `{ iv, value }`) minted by core's
 * grantDesktop. guacamole-lite 1.2 still opens the guacd connection when its own settings callback
 * rejects a token, so the gateway validates every token *before* the upgrade reaches it:
 * decrypt, structure, expiry (60 s), and single use per gateway instance.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { createRequire } from 'node:module';
import type { Duplex } from 'node:stream';
import type { WebSocketServer } from 'ws';
import { errInfo, type Log } from './log';
import type { Metrics } from './metrics';

export interface DesktopTokenPayload {
  connection: { type: 'rdp' | 'vnc' | 'ssh'; settings: Record<string, unknown> };
  machineId?: string;
  userId?: string;
  mode?: string;
  expiresAt?: string | number;
  exp?: number;
  [k: string]: unknown;
}

/** JSON with every non-ASCII character escaped, because guacamole-lite decodes tokens as ASCII. */
export function asciiJson(value: unknown): string {
  return JSON.stringify(value).replace(
    /[\u007f-\uffff]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

export function encryptDesktopToken(payload: unknown, key: Buffer): string {
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-cbc', key, iv);
  const value = Buffer.concat([cipher.update(asciiJson(payload), 'utf8'), cipher.final()]);
  return Buffer.from(JSON.stringify({ iv: iv.toString('base64'), value: value.toString('base64') })).toString('base64');
}

export function decryptDesktopToken(token: string, key: Buffer): unknown {
  const outer = JSON.parse(Buffer.from(token, 'base64').toString('utf8')) as { iv?: unknown; value?: unknown };
  if (typeof outer.iv !== 'string' || typeof outer.value !== 'string') throw new Error('malformed token');
  const iv = Buffer.from(outer.iv, 'base64');
  if (iv.length !== 16) throw new Error('malformed token');
  const decipher = createDecipheriv('aes-256-cbc', key, iv);
  const text = Buffer.concat([decipher.update(Buffer.from(outer.value, 'base64')), decipher.final()]).toString('utf8');
  return JSON.parse(text);
}

function expiryOf(p: DesktopTokenPayload): number | null {
  const candidates = [
    p.expiresAt,
    p.exp,
    p.connection?.settings?.expiresAt,
    (p.meta as { expiresAt?: unknown } | undefined)?.expiresAt,
  ];
  for (const c of candidates) {
    if (typeof c === 'number') return c < 1e12 ? c * 1000 : c; // seconds or ms
    if (typeof c === 'string' && c) {
      const t = Date.parse(c);
      if (!Number.isNaN(t)) return t;
    }
  }
  return null;
}

export type TokenCheck = { ok: true; payload: DesktopTokenPayload } | { ok: false; reason: string };

/** Validates a desktop token: decrypts, checks the connection block and the expiry. */
export function validateDesktopToken(token: string | null, key: Buffer, now = Date.now()): TokenCheck {
  if (!token) return { ok: false, reason: 'missing token' };
  if (token.length > 16_384) return { ok: false, reason: 'token too large' };
  let payload: DesktopTokenPayload;
  try {
    payload = decryptDesktopToken(token, key) as DesktopTokenPayload;
  } catch {
    return { ok: false, reason: 'invalid token' };
  }
  const type = payload?.connection?.type;
  if (type !== 'rdp' && type !== 'vnc' && type !== 'ssh') return { ok: false, reason: 'invalid connection type' };
  if (!payload.connection.settings || typeof payload.connection.settings !== 'object') {
    return { ok: false, reason: 'missing connection settings' };
  }
  const exp = expiryOf(payload);
  if (exp === null) return { ok: false, reason: 'token has no expiry' };
  if (exp < now) return { ok: false, reason: 'token expired' };
  if (exp > now + 10 * 60_000) return { ok: false, reason: 'token lifetime too long' };
  return { ok: true, payload };
}

interface GuacServer {
  webSocketServer: WebSocketServer;
  on(ev: 'open' | 'close' | 'error', fn: (...args: unknown[]) => void): void;
  close(): void;
}

export interface DesktopTunnel {
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, ip: string | null): void;
  readonly active: number;
  close(): void;
}

function refuse(socket: Duplex, status: number, text: string) {
  socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

export function createDesktopTunnel(opts: {
  key: Buffer;
  guacd: { host: string; port: number };
  log: Log;
  metrics: Metrics;
  maxInactivityMs?: number;
}): DesktopTunnel {
  const require = createRequire(import.meta.url);
  const GuacamoleLite = require('guacamole-lite') as new (
    ws: object,
    guacd: object,
    client: object,
    callbacks?: object,
  ) => GuacServer;
  const used = new Map<string, number>(); // sha256(token) → expiry, for single use
  let active = 0;
  const logFn = (...args: unknown[]) =>
    opts.log.debug({ guac: args.map(String).join(' ').slice(0, 300) }, 'guacamole-lite');
  const server = new GuacamoleLite(
    { server: undefined, noServer: true, perMessageDeflate: false },
    { host: opts.guacd.host, port: opts.guacd.port },
    {
      crypt: { cypher: 'AES-256-CBC', key: opts.key },
      maxInactivityTime: opts.maxInactivityMs ?? 30_000,
      log: { level: 'ERRORS', stdLog: logFn, errorLog: logFn },
    },
  );
  server.on('open', () => {
    active++;
    opts.metrics.inc('pc_gateway_desktop_sessions_total', 'Desktop tunnel sessions opened');
  });
  server.on('close', () => {
    active = Math.max(0, active - 1);
  });
  server.on('error', (_conn, err) => opts.log.warn(errInfo(err), 'desktop tunnel error'));

  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [k, exp] of used) if (exp < now) used.delete(k);
  }, 60_000);
  sweep.unref();

  return {
    get active() {
      return active;
    },
    handleUpgrade(req, socket, head, ip) {
      const url = new URL(req.url ?? '/', 'http://gateway');
      const token = url.searchParams.get('token');
      const check = validateDesktopToken(token, opts.key);
      if (!check.ok) {
        opts.metrics.inc('pc_gateway_desktop_rejected_total', 'Desktop tunnel upgrades rejected', {
          reason: check.reason,
        });
        opts.log.warn({ reason: check.reason, ip }, 'desktop tunnel refused');
        return refuse(socket, 401, 'Unauthorized');
      }
      const digest = createHash('sha256')
        .update(token ?? '')
        .digest('hex');
      if (used.has(digest)) {
        opts.metrics.inc('pc_gateway_desktop_rejected_total', 'Desktop tunnel upgrades rejected', {
          reason: 'replayed',
        });
        return refuse(socket, 401, 'Unauthorized');
      }
      used.set(digest, (expiryOf(check.payload) ?? Date.now()) + 60_000);
      opts.log.info(
        { machineId: check.payload.machineId, userId: check.payload.userId, mode: check.payload.mode, ip },
        'desktop tunnel opening',
      );
      server.webSocketServer.handleUpgrade(req, socket, head, (ws) => {
        server.webSocketServer.emit('connection', ws, req);
      });
    },
    close() {
      clearInterval(sweep);
      server.close();
    },
  };
}
