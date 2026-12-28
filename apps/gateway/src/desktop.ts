/**
 * Desktop tunnel (/v1/desktop?token=…): browser (guacamole-common-js) ⇄ guacd ⇄ relay ⇄ the computer.
 *
 * Tokens (AES-256-CBC, base64 JSON `{ iv, value }`) are minted by core's grantDesktop. Each is checked before the
 * upgrade: decrypt, structure, expiry (60 s), single use per gateway instance. A token names a machine and its
 * server, never a network address, so it cannot be used to reach anything else.
 *
 * Someone watching with the owner's consent joins the owner's own live session: they see exactly what the owner
 * sees, the owner is not signed out, and the view ends with the owner's session, on "End", or when the consent
 * expires. Every other way of losing access (sign-out, offboarding, removal) also closes the screen (`revoke`).
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type net from 'node:net';
import type { Duplex } from 'node:stream';
import { type WebSocket, WebSocketServer } from 'ws';
import { decode, enc, handshakeReply, InstructionSplitter, opcodeOf, screenSizeOf, selectGuacd } from './guac';
import { errInfo, type Log } from './log';
import type { Metrics } from './metrics';
import { RelayError, type RelayFailure, type RelayManager, type SessionRelay } from './relay';

export interface DesktopTokenPayload {
  connection: { type: 'rdp'; settings: Record<string, unknown> };
  machineId?: string;
  machineRef?: string;
  hostId?: string | null;
  orgId?: string;
  userId?: string;
  mode?: string;
  sid?: string | null;
  viewRequestId?: string | null;
  until?: number | null;
  idleMinutes?: number | null;
  joinOnly?: boolean;
  askSignIn?: boolean;
  expiresAt?: string | number;
  exp?: number;
  [k: string]: unknown;
}

/** JSON with every non-ASCII character escaped, so tokens stay ASCII whatever decodes them. */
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
  if (type !== 'rdp') return { ok: false, reason: 'invalid connection type' };
  if (!payload.connection.settings || typeof payload.connection.settings !== 'object') {
    return { ok: false, reason: 'missing connection settings' };
  }
  if (!payload.hostId || !payload.machineRef || !payload.machineId || !payload.userId || !payload.orgId)
    return { ok: false, reason: 'incomplete token' };
  const exp = expiryOf(payload);
  if (exp === null) return { ok: false, reason: 'token has no expiry' };
  if (exp < now) return { ok: false, reason: 'token expired' };
  if (exp > now + 10 * 60_000) return { ok: false, reason: 'token lifetime too long' };
  return { ok: true, payload };
}

/** Shown to the person (i18n session.err.<CODE>). ENDED: the right to this screen ended while it was open. */
type EndCode = RelayFailure | 'ENDED' | 'IDLE' | 'NOT_IN_USE' | 'SERVICE_DOWN';

/** Guacamole status codes that match each reason (the browser client expects one). */
const STATUS_OF: Record<EndCode, number> = {
  HOST_OFFLINE: 0x0208,
  AGENT_OLD: 0x0208,
  DESKTOP_OFF: 0x0207,
  NOT_READY: 0x0202,
  TIMEOUT: 0x0202,
  ENDED: 0x020b,
  IDLE: 0x020b,
  NOT_IN_USE: 0x0207,
  SERVICE_DOWN: 0x0200,
};

/** What a view-only screen may send: display upkeep, never input, clipboard or files. */
type GuacdAddr = { host: string; port: number };
/** What guacd sends once a screen is being painted. */
const DRAWING = new Set(['img', 'rect', 'cfill', 'copy', 'transfer', 'sync']);
const VIEW_ONLY_OPCODES = new Set(['sync', 'ack', 'nop', 'disconnect', 'size']);

export interface OpenDesktop {
  id: string;
  machineId: string;
  userId: string;
  orgId: string;
  hostId: string;
  mode: string;
  viewRequestId: string | null;
  sid: string | null;
}

interface Live extends OpenDesktop {
  guacId: string | null;
  /** The guacd server this screen runs on. */
  server: GuacdAddr | null;
  end(code: EndCode): void;
}

export interface DesktopTunnel {
  /** The server that a request with a valid token is about. */
  hostOf(req: IncomingMessage): string | null;
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, ip: string | null): void;
  readonly active: number;
  /** Applies a `pc_desktop` notification (see migration 0007): ends the screens it is about. */
  revoke(payload: string): number;
  list(): OpenDesktop[];
  end(ids: string[]): void;
  close(): void;
}

function refuse(socket: Duplex, status: number, text: string) {
  socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

const CREDENTIALS = ['username', 'password', 'domain'] as const;

/** Collects the browser's answer to `required`: one text stream (argv, blob…, end) per value. */
class CredentialQuestion {
  private readonly open = new Map<string, { name: string; text: string }>();
  private readonly got: Record<string, string> = {};
  private settle: ((v: Record<string, string>) => void) | null = null;

  answer(timeoutMs: number): Promise<Record<string, string>> {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new RelayError('TIMEOUT')), timeoutMs);
      t.unref();
      this.settle = (v) => {
        clearTimeout(t);
        resolve(v);
      };
    });
  }

  receive([op, stream = '', a = '', b = '']: string[]): void {
    if (op === 'argv') {
      if ((CREDENTIALS as readonly string[]).includes(b)) this.open.set(stream, { name: b, text: '' });
      return;
    }
    const s = this.open.get(stream);
    if (!s) return;
    if (op === 'blob') {
      s.text += a;
      if (s.text.length > 4096) throw new Error('answer too long');
      return;
    }
    this.open.delete(stream);
    this.got[s.name] = Buffer.from(s.text, 'base64').toString('utf8');
    if (CREDENTIALS.every((c) => c in this.got)) this.settle?.(this.got);
  }
}

const HIGH_WATER = 4 * 1024 * 1024;
const clampInt = (v: string | null, min: number, max: number, def: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.max(min, Math.min(max, Math.round(n))) : def;
};

const tokenOf = (req: IncomingMessage) => new URL(req.url ?? '/', 'http://gateway').searchParams.get('token');

export function createDesktopTunnel(opts: {
  key: Buffer;
  guacd: GuacdAddr[];
  relays: RelayManager;
  /** The account of a computer Private Compute created; null: ask the person. */
  accountOf(machineId: string): Promise<{ username: string; password: string } | null>;
  /** Existing folder on the guacd machine for files being transferred; each session gets its own subfolder. */
  driveDir: string;
  /** How long the Windows sign-in form may stay open. */
  signInTimeoutMs?: number;
  log: Log;
  metrics: Metrics;
}): DesktopTunnel {
  const used = new Map<string, number>(); // sha256(token) → expiry, for single use
  const live = new Map<string, Live>();
  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    clientTracking: false,
    maxPayload: 16 * 1024 * 1024,
    handleProtocols: (p) => (p.has('guacamole') ? 'guacamole' : false),
  });
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [k, exp] of used) if (exp < now) used.delete(k);
  }, 60_000);
  sweep.unref();

  /** The live session of the person who uses this machine (the one others may watch). */
  const ownerSession = (machineId: string) => {
    let found: Live | undefined;
    for (const l of live.values()) if (l.machineId === machineId && l.mode === 'use' && l.guacId) found = l;
    return found;
  };

  /** Starts on the guacd server with the fewest screens; when that one is down, on the next. */
  async function newScreen(claim: (a: GuacdAddr | null) => void) {
    const load = new Map(opts.guacd.map((a) => [a, 0]));
    for (const l of live.values()) if (l.server) load.set(l.server, (load.get(l.server) ?? 0) + 1);
    let failure: unknown = new Error('no guacd server configured');
    for (const [addr] of [...load].sort((a, b) => a[1] - b[1])) {
      claim(addr); // at once, so that people arriving together spread out
      try {
        return await selectGuacd(addr, 'rdp');
      } catch (e) {
        failure = e;
        opts.log.warn({ ...errInfo(e), guacd: `${addr.host}:${addr.port}` }, 'guacd does not answer');
      }
    }
    claim(null);
    throw failure;
  }

  async function run(ws: WebSocket, p: DesktopTokenPayload, q: URLSearchParams): Promise<void> {
    const id = randomUUID();
    let guacd: net.Socket | null = null;
    let relay: SessionRelay | null = null;
    let until: NodeJS.Timeout | null = null;
    let idle: NodeJS.Timeout | null = null;
    let done = false;
    let ready = false;
    const early: Buffer[] = []; // sent by the browser before guacd is ready
    const send = (data: string | Buffer) => {
      if (ws.readyState === ws.OPEN) ws.send(data, { binary: false });
    };
    const finish = (code?: EndCode) => {
      if (done) return;
      done = true;
      live.delete(id);
      if (until) clearTimeout(until);
      if (idle) clearTimeout(idle);
      if (code) {
        send(enc('error', code, STATUS_OF[code]));
        opts.metrics.inc('pc_gateway_desktop_ended_total', 'Desktop sessions ended by the gateway', { reason: code });
      }
      // Tell guacd the person left, so it frees the session now instead of after its own timeout.
      if (guacd && !guacd.destroyed) {
        if (ready) guacd.write(enc('disconnect'));
        guacd.end();
        const g = guacd;
        setTimeout(() => g.destroy(), 1000).unref();
      }
      relay?.close();
      // Give the browser the reason before the socket goes away.
      if (ws.readyState === ws.OPEN) ws.close(1000);
      opts.log.info({ machineId: p.machineId, userId: p.userId, reason: code ?? 'closed' }, 'desktop closed');
    };
    const me: Live = {
      id,
      machineId: String(p.machineId),
      userId: String(p.userId),
      orgId: String(p.orgId),
      hostId: String(p.hostId),
      mode: String(p.mode),
      viewRequestId: typeof p.viewRequestId === 'string' ? p.viewRequestId : null,
      sid: typeof p.sid === 'string' ? p.sid : null,
      guacId: null,
      server: null,
      end: finish,
    };
    live.set(id, me);
    if (typeof p.until === 'number') {
      until = setTimeout(() => finish('ENDED'), Math.max(0, Math.min(p.until - Date.now(), 2 ** 31 - 1)));
    }
    // Moving the mouse a pixel is enough to stay; the browser alone sends only upkeep.
    if (p.idleMinutes) idle = setTimeout(() => finish('IDLE'), p.idleMinutes * 60_000);
    ws.on('close', (wsCode) => {
      if (!done && wsCode !== 1000 && wsCode !== 1001)
        opts.log.info({ machineId: p.machineId, wsCode }, 'browser connection lost');
      finish();
    });
    ws.on('error', (e) => {
      opts.log.warn({ ...errInfo(e), machineId: p.machineId }, 'browser connection error');
      finish();
    });

    let asking: CredentialQuestion | null = null;
    const fromBrowser = new InstructionSplitter();
    ws.on('message', (data: Buffer) => {
      if (done) return;
      try {
        for (const ins of fromBrowser.push(data)) {
          const op = opcodeOf(ins);
          if (op === '') {
            send(ins); // the client's tunnel ping: answered here, not by guacd
            continue;
          }
          if (op === 'mouse' || op === 'key' || op === 'touch') idle?.refresh();
          if (asking && (op === 'argv' || op === 'blob' || op === 'end')) {
            asking.receive(decode(ins));
            continue;
          }
          if (me.mode === 'view' && !VIEW_ONLY_OPCODES.has(op)) continue;
          if (ready) guacd?.write(ins);
          else if (early.length < 200) early.push(Buffer.from(ins));
        }
      } catch {
        finish('ENDED');
      }
    });

    try {
      const owner = me.mode === 'use' ? undefined : ownerSession(me.machineId);
      if (p.joinOnly && !owner) return finish('NOT_IN_USE');
      let signIn: Record<string, string> = {};
      if (!owner) {
        opts.relays.assertReady(me.hostId, me.orgId);
        // Windows wants the user name and password before it shows anything (network-level authentication), and
        // guacd only tries that when it has both. So get them first. They live in this function and nowhere else.
        const account = p.askSignIn ? null : await opts.accountOf(me.machineId);
        if (done) return;
        if (account) signIn = { ...account };
        else {
          send(enc('', id));
          asking = new CredentialQuestion();
          send(enc('required', ...CREDENTIALS));
          signIn = await asking.answer(opts.signInTimeoutMs ?? 5 * 60_000);
          asking = null;
          if (done) return;
        }
      }
      const selected = owner?.server
        ? await selectGuacd(owner.server, owner.guacId ?? '')
        : await newScreen((a) => {
            me.server = a;
          });
      guacd = selected.socket;
      if (done) {
        guacd.destroy();
        return;
      }
      guacd.on('error', (e) => {
        opts.log.warn(errInfo(e), 'guacd connection error');
        finish('SERVICE_DOWN');
      });
      guacd.on('close', () => {
        if (!done) opts.log.info({ machineId: p.machineId }, 'guacd closed the session');
        finish(relay?.failure() ?? undefined);
      });
      const settings: Record<string, unknown> = { ...p.connection.settings, ...signIn };
      if (owner) {
        settings['read-only'] = me.mode === 'view' ? 'true' : 'false';
      } else {
        relay = await opts.relays.open({ hostId: me.hostId, orgId: me.orgId, machineRef: String(p.machineRef) }, guacd);
        if (done) return relay.close();
        settings.hostname = relay.host;
        settings.port = relay.port;
        if (settings['enable-drive']) {
          settings['drive-path'] = `${opts.driveDir}/pc-drive-${id}`;
          settings['create-drive-path'] = 'true';
          settings['drive-name'] = 'compute.kong.ltd';
        }
      }
      const width = clampInt(q.get('width'), 320, 8192, 1280);
      const height = clampInt(q.get('height'), 240, 8192, 800);
      // guacd announces the screen size from the session's own thread, at times before it has listed this browser as
      // a receiver (about 1 in 300, more on a busy server). Without it nothing drawn afterwards is visible. So: if
      // drawing starts and no size came, hold the picture, ask guacd for the size, and put it in front.
      let sized = !!owner; // someone joining a session is sent its whole current state
      let held: Buffer[] | null = null;
      const deliver = (batch: Buffer[]) => {
        if (held) return void held.push(...batch);
        for (let i = 0; !sized && i < batch.length; i++) {
          const ins = batch[i] as Buffer;
          const op = opcodeOf(ins);
          if (op === 'size' && decode(ins)[1] === '0') sized = true;
          else if (DRAWING.has(op)) {
            sized = true;
            held = batch.splice(i);
            screenSizeOf(me.server as GuacdAddr, me.guacId ?? '')
              .catch((e) => {
                opts.log.warn(errInfo(e), 'guacd did not repeat the screen size');
                return { width, height };
              })
              .then((z) => {
                const rest = held ?? [];
                held = null;
                opts.metrics.inc('pc_gateway_desktop_size_recovered_total', 'Screens whose lost size was recovered');
                send(Buffer.concat([Buffer.from(enc('size', 0, z.width, z.height)), ...rest]));
              });
          }
        }
        if (batch.length) send(batch.length === 1 ? (batch[0] as Buffer) : Buffer.concat(batch));
      };
      const fromGuacd = new InstructionSplitter();
      const beforeReady: Buffer[] = [];
      const sock = guacd;
      sock.on('data', (chunk: Buffer) => {
        try {
          const batch: Buffer[] = [];
          for (const ins of fromGuacd.push(chunk)) {
            if (!ready) {
              const [op, ...args] = decode(ins);
              if (op === 'ready') {
                ready = true;
                me.guacId = args[0] ?? null;
                send(enc('', id));
                for (const e of early.splice(0)) sock.write(e);
                batch.push(...beforeReady.splice(0));
              } else if (op === 'error') {
                return finish(relay?.failure() ?? 'SERVICE_DOWN');
              } else {
                // guacd starts the desktop before it says `ready`, so the first drawing can arrive early: keep it.
                // (Losing it leaves the whole session without a picture.)
                beforeReady.push(ins);
              }
              continue;
            }
            const op = ins.length < 4096 ? opcodeOf(ins) : '';
            if (op === 'error') {
              const why = relay?.failure();
              if (why) return finish(why);
              // A viewer's screen ends with the owner's session: that is not a fault.
              if (owner && !live.has(owner.id)) return finish('ENDED');
              // guacd says "refused, wrong security type?" when Windows turns the sign-in down. The relay reached the
              // computer, so ask for the password again (0x0301 = unauthorized).
              if (relay && decode(ins)[2] === '519') {
                send(enc('error', 'SIGN_IN', 0x0301));
                return finish();
              }
            }
            batch.push(ins);
          }
          deliver(batch);
          if (ws.bufferedAmount > HIGH_WATER) {
            sock.pause();
            const wait = setInterval(() => {
              if (done || ws.bufferedAmount < HIGH_WATER / 4) {
                clearInterval(wait);
                sock.resume();
              }
            }, 20);
          }
        } catch (e) {
          opts.log.warn(errInfo(e), 'unexpected answer from guacd');
          finish('SERVICE_DOWN');
        }
      });
      sock.write(
        handshakeReply(selected.args, {
          settings,
          width,
          height,
          dpi: clampInt(q.get('dpi'), 48, 400, 96),
          timezone: (q.get('timezone') ?? '').slice(0, 64),
          images: ['image/png', 'image/jpeg', 'image/webp'],
          userName: '',
        }),
      );
      sock.resume();
      opts.metrics.inc('pc_gateway_desktop_sessions_total', 'Desktop tunnel sessions opened');
    } catch (e) {
      if (e instanceof RelayError) return finish(e.code);
      opts.log.warn(errInfo(e), 'desktop could not be opened');
      finish('SERVICE_DOWN');
    }
  }

  const endWhere = (match: (l: Live) => boolean): number => {
    let n = 0;
    for (const l of [...live.values()])
      if (match(l)) {
        n++;
        l.end('ENDED');
      }
    return n;
  };

  return {
    get active() {
      return live.size;
    },
    list: () => [...live.values()].map(({ guacId: _g, server: _s, end: _e, ...l }) => l),
    end(ids) {
      const set = new Set(ids);
      endWhere((l) => set.has(l.id));
    },
    revoke(payload) {
      const [kind, a = '', b = ''] = payload.split(':');
      switch (kind) {
        case 'view':
          return endWhere((l) => l.viewRequestId === a);
        case 'user':
          return endWhere((l) => l.orgId === a && l.userId === b);
        case 'role': // what someone may watch depends on the role; their own computer does not
          return endWhere((l) => l.orgId === a && l.userId === b && l.mode !== 'use');
        case 'sid':
          return endWhere((l) => l.sid === a);
        case 'rot':
          for (const l of live.values()) if (l.sid === a) l.sid = b;
          return 0;
        case 'machine':
          return endWhere((l) => l.machineId === a);
        case 'access':
          return endWhere((l) => l.machineId === a && l.userId === b);
        case 'host':
          return endWhere((l) => l.hostId === a);
        case 'org':
          return endWhere((l) => l.orgId === a);
        default:
          return 0;
      }
    },
    hostOf(req) {
      const check = validateDesktopToken(tokenOf(req), opts.key);
      return check.ok ? (check.payload.hostId ?? null) : null;
    },
    handleUpgrade(req, socket, head, ip) {
      const url = new URL(req.url ?? '/', 'http://gateway');
      const token = tokenOf(req);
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
      wss.handleUpgrade(req, socket, head, (ws) => void run(ws, check.payload, url.searchParams));
    },
    close() {
      clearInterval(sweep);
      for (const l of [...live.values()]) l.end('SERVICE_DOWN');
      wss.close();
    },
  };
}
