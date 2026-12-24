/**
 * Minimal Guacamole protocol support: instruction framing on raw bytes, and the guacd handshake.
 * An instruction is `<len>.<value>,<len>.<value>,…;` where len counts Unicode code points, not bytes.
 */
import net from 'node:net';

export const enc = (...parts: (string | number | boolean | null | undefined)[]): string =>
  `${parts
    .map((p) => {
      const s = p === null || p === undefined ? '' : String(p);
      return `${[...s].length}.${s}`;
    })
    .join(',')};`;

export class GuacProtocolError extends Error {}

const DOT = 0x2e;
const COMMA = 0x2c;
const SEMI = 0x3b;

/** Splits a byte stream into complete instructions. Values are never re-encoded, so bytes pass through unchanged. */
export class InstructionSplitter {
  private buf: Buffer = Buffer.alloc(0);

  constructor(private readonly maxBytes = 8 * 1024 * 1024) {}

  /** Returns the complete instructions in `chunk` (plus what was pending); keeps the unfinished tail. */
  push(chunk: Buffer): Buffer[] {
    const b = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const out: Buffer[] = [];
    let start = 0;
    let pos = 0;
    scan: for (;;) {
      // one element: digits '.' value (',' | ';')
      let len = 0;
      let i = pos;
      for (; ; i++) {
        if (i >= b.length) break scan;
        const c = b[i] as number;
        if (c === DOT) break;
        if (c < 0x30 || c > 0x39 || i - pos > 7) throw new GuacProtocolError('bad element length');
        len = len * 10 + (c - 0x30);
      }
      if (i === pos) throw new GuacProtocolError('missing element length');
      let p = i + 1;
      // skip `len` code points: count every byte that is not a UTF-8 continuation byte
      for (let n = 0; n < len; ) {
        if (p >= b.length) break scan;
        p++;
        n++;
        while (p < b.length && ((b[p] as number) & 0xc0) === 0x80) p++;
      }
      if (p >= b.length) break;
      const term = b[p] as number;
      if (term === SEMI) {
        out.push(b.subarray(start, p + 1));
        start = p + 1;
        pos = start;
      } else if (term === COMMA) pos = p + 1;
      else throw new GuacProtocolError('bad element terminator');
    }
    this.buf = start < b.length ? Buffer.from(b.subarray(start)) : Buffer.alloc(0);
    if (this.buf.length > this.maxBytes) throw new GuacProtocolError('instruction too large');
    return out;
  }
}

/** Decodes one complete instruction. */
export function decode(ins: Buffer): string[] {
  const cp = [...ins.toString('utf8')];
  const out: string[] = [];
  let i = 0;
  while (i < cp.length) {
    let n = 0;
    while (cp[i] !== '.') n = n * 10 + Number(cp[i++]);
    out.push(cp.slice(i + 1, i + 1 + n).join(''));
    i += n + 2;
  }
  return out;
}

export function opcodeOf(ins: Buffer): string {
  const dot = ins.indexOf(DOT);
  return ins.toString('latin1', dot + 1, dot + 1 + Number(ins.toString('latin1', 0, dot)));
}

/** Newest protocol both sides know. 1.3+ is what lets guacd ask the person for the Windows password. */
export function negotiateVersion(offered: string): string {
  const v = /^VERSION_(\d+)_(\d+)_(\d+)$/.exec(offered);
  if (!v) return 'VERSION_1_0_0';
  const minor = Number(v[1]) > 1 ? 99 : Number(v[2]);
  return minor > 5 ? 'VERSION_1_5_0' : offered;
}

export interface Handshake {
  settings: Record<string, unknown>;
  width: number;
  height: number;
  dpi: number;
  timezone: string;
  images: string[];
  userName: string;
}

export function dialGuacd(addr: { host: string; port: number }, timeoutMs = 5000): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host: addr.host, port: addr.port, noDelay: true });
    const t = setTimeout(() => s.destroy(new Error('guacd did not answer in time')), timeoutMs);
    s.once('error', (e) => {
      clearTimeout(t);
      reject(e);
    });
    s.once('connect', () => {
      clearTimeout(t);
      s.removeAllListeners('error');
      resolve(s);
    });
  });
}

/**
 * Opens a guacd connection and selects a protocol (or a running session). Tries again when guacd fails before it has
 * done anything: on a loaded server its new process can die, or answer garbage, on the first bytes.
 */
export async function selectGuacd(
  addr: { host: string; port: number },
  what: string,
  opts: { tries?: number; timeoutMs?: number } = {},
): Promise<{ socket: net.Socket; args: string[] }> {
  const timeoutMs = opts.timeoutMs ?? 5000;
  for (let left = (opts.tries ?? 3) - 1; ; left--) {
    let s: net.Socket | null = null;
    try {
      const sock = await dialGuacd(addr, timeoutMs);
      s = sock;
      const args = await new Promise<string[]>((resolve, reject) => {
        const split = new InstructionSplitter();
        const timer = setTimeout(() => settle(new Error('guacd did not answer in time')), timeoutMs);
        const settle = (r: Error | string[]) => {
          clearTimeout(timer);
          sock.removeAllListeners();
          sock.pause();
          sock.on('error', () => undefined);
          if (r instanceof Error) reject(r);
          else resolve(r);
        };
        sock.on('error', settle);
        sock.on('close', () => settle(new Error('guacd closed the connection')));
        sock.on('data', (d: Buffer) => {
          try {
            const [first] = split.push(d);
            if (!first) return;
            const [op, ...rest] = decode(first);
            settle(op === 'args' ? rest : new GuacProtocolError(`unexpected answer: ${op}`));
          } catch (e) {
            settle(e as Error);
          }
        });
        sock.write(enc('select', what));
      });
      return { socket: sock, args };
    } catch (e) {
      s?.destroy();
      if (left <= 0) throw e;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

/** The replies to guacd's `args`: what to connect to and what this browser can show. */
export function handshakeReply(args: string[], h: Handshake): string {
  let version = 'VERSION_1_0_0';
  const values = args.map((name) => {
    if (name.startsWith('VERSION_')) {
      version = negotiateVersion(name);
      return version;
    }
    const v = h.settings[name];
    return v === undefined || v === null ? '' : String(v);
  });
  const minor = Number(version.split('_')[2]);
  return [
    enc('size', h.width, h.height, h.dpi),
    enc('audio', 'audio/L16', 'audio/L8'),
    enc('video'),
    enc('image', ...h.images),
    ...(minor >= 1 ? [enc('timezone', h.timezone)] : []),
    ...(minor >= 5 ? [enc('name', h.userName)] : []),
    enc('connect', ...values),
  ].join('');
}

/** Joins a running session just long enough to read the current size of its screen. */
export async function screenSizeOf(
  addr: { host: string; port: number },
  guacId: string,
  timeoutMs = 4000,
): Promise<{ width: number; height: number }> {
  const { socket: s, args } = await selectGuacd(addr, guacId, { timeoutMs });
  return new Promise((resolve, reject) => {
    const split = new InstructionSplitter();
    const settle = (r: Error | { width: number; height: number }) => {
      clearTimeout(timer);
      s.removeAllListeners();
      s.on('error', () => undefined);
      s.end(enc('disconnect'));
      setTimeout(() => s.destroy(), 500).unref();
      if (r instanceof Error) reject(r);
      else resolve(r);
    };
    const timer = setTimeout(() => settle(new Error('guacd did not say the screen size')), timeoutMs);
    s.on('error', settle);
    s.on('close', () => settle(new Error('guacd closed the connection')));
    s.on('data', (chunk: Buffer) => {
      try {
        for (const ins of split.push(chunk)) {
          if (opcodeOf(ins) !== 'size') continue;
          const [, layer, width, height] = decode(ins).map(Number);
          if (layer === 0 && width && height) return settle({ width, height });
        }
      } catch (e) {
        settle(e as Error);
      }
    });
    const settings = { 'read-only': 'true' };
    s.write(
      handshakeReply(args, {
        settings,
        width: 1280,
        height: 800,
        dpi: 96,
        timezone: '',
        images: ['image/png'],
        userName: '',
      }),
    );
    s.resume();
  });
}
