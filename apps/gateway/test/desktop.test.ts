/**
 * Screens over the outbound relay: browser ⇄ gateway ⇄ guacd ⇄ relay ⇄ agent ⇄ computer, with a scripted guacd that
 * really dials the address it is given. (The same path with real guacd, RDP and Chrome: tests/e2e/desktop.sh.)
 */
import { randomBytes } from 'node:crypto';
import net from 'node:net';
import { HostAgent, PcDriver } from '@pc/host-agent';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { encryptDesktopToken } from '../src/desktop';
import { windowsSetupName } from '../src/downloads';
import { decode, enc, InstructionSplitter, negotiateVersion, opcodeOf } from '../src/guac';
import type { Gateway } from '../src/server';
import { FakeCore } from './fake-core';
import { startGateway, until, waitForEvent } from './helpers';

const listen = (s: net.Server) =>
  new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as net.AddressInfo).port)));

/** Speaks the guacd side: select → args → connect, dials the RDP address, says who asked for what. */
class FakeGuacd {
  selected: string[] = [];
  connects: Record<string, string>[] = [];
  fromBrowser: string[][] = [];
  sockets = new Set<net.Socket>();
  /** Real guacd does this now and then: the first size goes out before the first browser is on its list. */
  loseSize = false;
  /** Connections that die, or answer garbage, before the handshake. */
  badStarts: ('garbage' | 'close')[] = [];
  server = net.createServer((s) => {
    this.sockets.add(s);
    const split = new InstructionSplitter();
    let ready = false;
    s.on('error', () => undefined);
    s.on('close', () => this.sockets.delete(s));
    s.on('data', (d) => {
      for (const ins of split.push(d)) {
        const [op = '', ...a] = decode(ins);
        if (ready) {
          this.fromBrowser.push([op, ...a]);
          continue;
        }
        if (op === 'select') {
          const bad = this.badStarts.shift();
          if (bad) return void (bad === 'garbage' ? s.write('G') : s.destroy());
          this.selected.push(a[0] ?? '');
          s.write(enc('args', ...ARGS));
        }
        if (op === 'connect') {
          const v = Object.fromEntries(ARGS.map((n, i) => [n, a[i] ?? '']));
          this.connects.push(v);
          ready = true;
          const joining = this.selected.at(-1)?.startsWith('$');
          if (joining) s.write(enc('size', -1, 32, 32) + enc('img', 1, 12, -1, 'image/png', 0, 0)); // the pointer first
          if (joining || !this.loseSize) s.write(enc('size', 0, 1280, 800)); // before `ready`, like real guacd
          s.write(enc('ready', `$conn-${this.connects.length}`));
          s.write(enc('img', 1, 14, 0, 'image/png', 0, 0) + enc('sync', 1));
          if (joining) return;
          const rdp = net.connect(Number(v.port), v.hostname, () => rdp.write('ping'));
          rdp.on('data', (x) => s.write(enc('name', `computer said ${x}`)));
          rdp.on('error', () => undefined);
          rdp.on('close', () => s.destroy());
          s.on('close', () => rdp.destroy());
        }
      }
    });
  });
}
const ARGS = ['VERSION_1_5_0', 'hostname', 'port', 'username', 'password', 'domain', 'read-only', 'drive-path'];

let core: FakeCore;
let gw: Gateway;
let url: string;
let guacd: FakeGuacd;
let guacd2: FakeGuacd;
let computer: net.Server;
let agent: HostAgent | null;
const key = randomBytes(32);

beforeEach(async () => {
  core = new FakeCore();
  core.addHost('t1', 'hst_1', 'org_1');
  guacd = new FakeGuacd();
  guacd2 = new FakeGuacd();
  computer = net.createServer((s) => {
    s.on('error', () => undefined);
    s.on('data', (d) => s.write(d.toString() === 'ping' ? 'pong' : d));
  });
  const rdpPort = await listen(computer);
  ({ gw, url } = await startGateway(core, {
    desktopTokenKey: key,
    guacd: [
      { host: '127.0.0.1', port: await listen(guacd.server) },
      { host: '127.0.0.1', port: await listen(guacd2.server) },
    ],
    desktopRecheckMs: 200,
  }));
  agent = new HostAgent({ server: url, hostId: 'hst_1', token: 't1', driver: new PcDriver({ rdpPort }) });
  agent.start();
  await waitForEvent(agent, 'connected');
});
afterEach(async () => {
  await agent?.stop();
  await gw.close();
  for (const g of [guacd, guacd2]) {
    for (const s of g.sockets) s.destroy();
    g.server.close();
  }
  computer.close();
});

const token = (over: Record<string, unknown> = {}) =>
  encryptDesktopToken(
    {
      connection: { type: 'rdp', settings: { hostname: 'relay.invalid', port: 3389, 'enable-drive': true } },
      machineId: 'mch_1',
      machineRef: 'this-pc',
      hostId: 'hst_1',
      orgId: 'org_1',
      userId: 'usr_1',
      mode: 'use',
      sid: 'sid_1',
      viewRequestId: null,
      until: null,
      joinOnly: false,
      exp: Date.now() + 60_000,
      jti: randomBytes(6).toString('hex'),
      ...over,
    },
    key,
  );

function browser(over: Record<string, unknown> = {}, signIn = true) {
  const ws = new WebSocket(`${url.replace('http', 'ws')}/v1/desktop?token=${encodeURIComponent(token(over))}`, [
    'guacamole',
  ]);
  const got: string[][] = [];
  const split = new InstructionSplitter();
  ws.on('error', () => undefined);
  ws.on('message', (d: Buffer) => {
    for (const ins of split.push(d)) {
      const x = decode(ins);
      got.push(x);
      if (x[0] === 'required' && signIn)
        for (const [i, n] of x.slice(1).entries()) {
          ws.send(enc('argv', i, 'text/plain', n));
          ws.send(
            enc(
              'blob',
              i,
              Buffer.from(n === 'password' ? 'mật khẩu' : n === 'username' ? 'lan' : '').toString('base64'),
            ),
          );
          ws.send(enc('end', i));
        }
    }
  });
  const has = (op: string, v?: string) => got.some((x) => x[0] === op && (v === undefined || x[1] === v));
  return { ws, got, has, closed: new Promise((r) => ws.once('close', r)) };
}

describe('screen relay', () => {
  it('reaches a computer only through its agent; sign-in and early drawing arrive; nothing is lost', async () => {
    const b = browser();
    await until(() => b.has('name', 'computer said pong'));
    const c = guacd.connects[0];
    expect(c).toMatchObject({ username: 'lan', password: 'mật khẩu', hostname: '127.0.0.1' });
    expect(c?.['drive-path']).toMatch(/^\/tmp\/pc-drive-[0-9a-f-]{36}$/);
    // Regression: what guacd draws before `ready` (the screen size!) must reach the browser, after the id.
    const ops = b.got.map((x) => x[0]);
    expect(ops.indexOf('size')).toBeGreaterThan(ops.indexOf('required'));
    // The tunnel's own ping is answered by the gateway, never forwarded.
    b.ws.send(enc('', 'ping', 123));
    await until(() => b.got.some((x) => x[0] === '' && x[1] === 'ping'));
    b.ws.send(enc('key', 65, 1));
    await until(() => guacd.fromBrowser.some((x) => x[0] === 'key'));
    expect(guacd.fromBrowser.some((x) => x[0] === '')).toBe(false);
    b.ws.close();
    await until(() => gw.desktop?.active === 0);
    await until(() => gw.metrics.render().includes('pc_gateway_desktop_relays_active 0'));
  });

  it('signs in to a computer the system created by itself, and asks when that account did not work', async () => {
    core.accounts.set('mch_1', { username: 'pc', password: 'Pc1-secret' });
    const b = browser();
    await until(() => b.has('name', 'computer said pong'));
    expect(b.has('required')).toBe(false);
    expect(JSON.stringify(b.got)).not.toContain('Pc1-secret');
    expect(guacd.connects[0]).toMatchObject({ username: 'pc', password: 'Pc1-secret' });
    b.ws.close();
    await until(() => gw.desktop?.active === 0);
    const typed = browser({ askSignIn: true });
    await until(() => typed.has('name', 'computer said pong'));
    expect([...guacd.connects, ...guacd2.connects].map((c) => c.username).sort()).toEqual(['lan', 'pc']);
    typed.ws.close();
  });

  it('closes a screen nobody touches; touching it keeps it open', async () => {
    const minutes = 0.4 / 60;
    const b = browser({ idleMinutes: minutes });
    const used = browser({ idleMinutes: minutes, machineId: 'mch_2', userId: 'usr_2' });
    const hand = setInterval(() => used.ws.send(enc('mouse', 1, 1, 0)), 100);
    await b.closed;
    expect(b.has('error', 'IDLE')).toBe(true);
    expect(used.has('error')).toBe(false);
    clearInterval(hand);
    await used.closed;
    expect(used.has('error', 'IDLE')).toBe(true);
  });

  it('a screen size that guacd lost is recovered before anything is drawn', async () => {
    guacd.loseSize = true;
    const b = browser();
    await until(() => b.has('name', 'computer said pong'));
    const ops = b.got.map((x) => x[0]);
    expect(b.got.find((x) => x[0] === 'size')).toEqual(['size', '0', '1280', '800']);
    expect(ops.indexOf('size')).toBeLessThan(ops.indexOf('img'));
    expect(ops.indexOf('img')).toBeLessThan(ops.indexOf('sync'));
    expect(guacd.selected).toEqual(['rdp', '$conn-1']);
    expect(guacd.connects[1]?.['read-only']).toBe('true');
    await until(() => guacd.sockets.size === 1); // the question did not leave a viewer behind
    b.ws.close();
  });

  it('a guacd process that fails on the first bytes is replaced without the person noticing', async () => {
    guacd.badStarts = ['garbage', 'close'];
    const b = browser();
    await until(() => b.has('name', 'computer said pong'));
    expect(guacd.connects).toHaveLength(1);
    b.ws.close();
    guacd.badStarts = ['close', 'close', 'close'];
    guacd2.badStarts = ['close', 'close', 'close'];
    const down = browser();
    await down.closed;
    expect(down.has('error', 'SERVICE_DOWN')).toBe(true);
  });

  it('spreads screens over the guacd servers, and a broken one is passed over', async () => {
    const all = [1, 2, 3, 4].map((i) => browser({ machineId: `mch_${i}`, userId: `usr_${i}` }));
    await until(() => all.every((b) => b.has('name', 'computer said pong')));
    expect([guacd.connects.length, guacd2.connects.length]).toEqual([2, 2]);
    // Whoever watches is sent to the server that has that screen.
    const v = browser({ machineId: 'mch_2', userId: 'usr_9', mode: 'view', viewRequestId: 'v', joinOnly: true });
    await until(() => v.has('sync'));
    expect([guacd, guacd2].map((g) => g.selected.filter((x) => x.startsWith('$')).length).sort()).toEqual([0, 1]);
    for (const b of [...all, v]) b.ws.close();
    await until(() => gw.desktop?.active === 0);
    guacd.badStarts = ['close', 'close', 'close'];
    const b = browser();
    await until(() => b.has('name', 'computer said pong'));
    expect(guacd2.connects.at(-1)?.username).toBe('lan');
    b.ws.close();
  });

  it('the listener for guacd serves nobody else, and relay ids work once, for their own host only', async () => {
    const b = browser();
    await until(() => b.has('name', 'computer said pong'));
    const status = (t: string, id: string) =>
      new Promise<number>((r) => {
        const w = new WebSocket(`${url.replace('http', 'ws')}/v1/agent/relay?id=${id}`, {
          headers: { authorization: `Bearer ${t}` },
        });
        w.once('unexpected-response', (_q, res) => r(res.statusCode ?? 0));
        w.once('open', () => r(101));
        w.once('error', () => undefined);
      });
    expect(await status('t1', 'x'.repeat(32))).toBe(404);
    expect(await status('wrong', 'x'.repeat(32))).toBe(401);
    b.ws.close();
  });

  it('says why when the server is away, belongs to another company, or the desktop is off', async () => {
    const other = browser({ orgId: 'org_2' });
    await other.closed;
    expect(other.has('error', 'HOST_OFFLINE')).toBe(true);
    computer.close();
    const off = browser();
    await off.closed;
    expect(off.has('error', 'DESKTOP_OFF')).toBe(true);
    await agent?.stop();
    agent = null;
    const away = browser();
    await away.closed;
    expect(away.has('error', 'HOST_OFFLINE')).toBe(true);
    expect(away.has('required')).toBe(false); // told before being asked for a password
  });

  it('a consented viewer joins the live session, cannot type, and is out the moment consent ends', async () => {
    const view = { userId: 'usr_2', sid: 'sid_2', mode: 'view', viewRequestId: 'vrq_1', joinOnly: true };
    const early = browser(view);
    await early.closed;
    expect(early.has('error', 'NOT_IN_USE')).toBe(true);
    const owner = browser();
    await until(() => owner.has('name', 'computer said pong'));
    const v = browser(view);
    await until(() => v.has('sync'));
    expect(guacd.selected).toEqual(['rdp', '$conn-1']);
    expect(guacd.connects.at(-1)?.['read-only']).toBe('true');
    guacd.fromBrowser.length = 0;
    v.ws.send(enc('key', 65, 1) + enc('mouse', 1, 1, 1) + enc('clipboard', 0, 'text/plain') + enc('sync', 5));
    await until(() => guacd.fromBrowser.length > 0);
    expect(guacd.fromBrowser.map((x) => x[0])).toEqual(['sync']);
    expect(gw.desktop?.revoke('view:vrq_1')).toBe(1);
    await v.closed;
    expect(v.has('error', 'ENDED')).toBe(true);
    expect(owner.ws.readyState).toBe(WebSocket.OPEN);
    owner.ws.close();
  });

  it('every way of losing access closes the screen; a rotated session id is followed', async () => {
    for (const notice of ['sid:sid_new', 'user:org_1:usr_1', 'machine:mch_1', 'access:mch_1:usr_1', 'org:org_1']) {
      const b = browser();
      await until(() => b.has('name', 'computer said pong'));
      expect(gw.desktop?.revoke('rot:sid_1:sid_new')).toBe(0);
      for (const other of ['sid:sid_1', 'user:org_1:usr_9', 'role:org_1:usr_1', 'machine:mch_9', 'nonsense'])
        expect(gw.desktop?.revoke(other)).toBe(0);
      expect(gw.desktop?.revoke(notice)).toBe(1);
      await b.closed;
      expect(b.has('error', 'ENDED')).toBe(true);
    }
  });

  it('consent that expires ends the view, and the periodic check catches a missed notice', async () => {
    const b = browser({ until: Date.now() + 300 });
    await b.closed;
    expect(b.has('error', 'ENDED')).toBe(true);
    const c = browser();
    await until(() => c.has('name', 'computer said pong'));
    core.lost = gw.desktop?.list().map((d) => d.id) ?? [];
    await c.closed;
    expect(c.has('error', 'ENDED')).toBe(true);
  });
});

describe('guacamole framing', () => {
  it('splits at any byte, counts code points, keeps bytes, refuses garbage', () => {
    const text = enc('name', 'Tiếng Việt 😀', '') + enc('sync', 1) + enc('');
    const bytes = Buffer.from(text);
    for (let cut = 0; cut <= bytes.length; cut++) {
      const s = new InstructionSplitter();
      const out = [...s.push(bytes.subarray(0, cut)), ...s.push(bytes.subarray(cut))];
      expect(Buffer.concat(out).equals(bytes)).toBe(true);
      expect(out.map(opcodeOf)).toEqual(['name', 'sync', '']);
      expect(decode(out[0] as Buffer)).toEqual(['name', 'Tiếng Việt 😀', '']);
    }
    expect(() => new InstructionSplitter().push(Buffer.from('GET / HTTP/1.1'))).toThrow();
    expect(() => new InstructionSplitter().push(Buffer.from('99999999999.x'))).toThrow();
    expect(() => new InstructionSplitter(100).push(Buffer.from(`900.${'x'.repeat(200)}`))).toThrow();
  });

  it('negotiates the newest version both sides know', () => {
    expect(['VERSION_1_1_0', 'VERSION_1_3_0', 'VERSION_1_5_0', 'VERSION_1_6_0', 'x'].map(negotiateVersion)).toEqual([
      'VERSION_1_1_0',
      'VERSION_1_3_0',
      'VERSION_1_5_0',
      'VERSION_1_5_0',
      'VERSION_1_0_0',
    ]);
  });
});

describe('Windows installer name', () => {
  it('carries the gateway and the code', () => {
    const c = 'PCR-AAAA-BBBB-CCCC';
    expect(windowsSetupName('https://gw.example.com', c)).toBe(`PrivateCompute-Setup_gw.example.com_${c}.exe`);
    expect(windowsSetupName('https://gw.example.com:8443', c)).toBe(
      `PrivateCompute-Setup_gw.example.com~8443_${c}.exe`,
    );
    expect(windowsSetupName('http://10.0.0.1:4000', c)).toBe(`PrivateCompute-Setup_http~~10.0.0.1~4000_${c}.exe`);
    expect(windowsSetupName('https://gw.example.com', null)).toBe('PrivateCompute-Setup.exe');
  });
});
