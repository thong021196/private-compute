/**
 * The part of the Incus REST API the driver uses: envelopes, operations that finish later, instances, images and
 * `exec` over four WebSockets with an empty text message as the end mark. What runs inside is a function of the test.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { type WebSocket, WebSocketServer } from 'ws';

export interface FakeInstance {
  name: string;
  status: 'Running' | 'Stopped';
  config: Record<string, string>;
  devices: Record<string, Record<string, string>>;
  source?: unknown;
}
type Guest = (request: { do: string } & Record<string, unknown>, name: string) => unknown;

export class FakeIncus {
  url = '';
  instances = new Map<string, FakeInstance>();
  poolGb = 200;
  usedGb = 6;
  /** Requests that changed something: "PUT /instances/pc-a/state". */
  changes: string[] = [];
  states: Record<string, unknown>[] = [];
  /** The error of the next operation whose request matches. */
  failNext: { match: RegExp; error: string } | null = null;
  /** How many times to answer "still running" first. */
  slow = 0;
  guest: Guest = () => null;
  private ops = new Map<string, Promise<Record<string, unknown>>>();
  private execs = new Map<string, (fd: string, s: WebSocket) => void>();
  private server = http.createServer((req, res) => void this.answer(req, res));
  private wss = new WebSocketServer({ server: this.server });

  async start() {
    this.wss.on('connection', (s, req) => {
      const u = new URL(req.url ?? '', 'http://x');
      this.execs.get(u.pathname.split('/')[3] ?? '')?.(u.searchParams.get('secret') ?? '', s);
    });
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  stop() {
    this.wss.close();
    this.server.closeAllConnections();
    this.server.close();
  }

  private operation(what: string, work: () => void, metadata: object = {}) {
    const id = `op-${this.ops.size}`;
    const failed = this.failNext?.match.test(what) ? this.failNext.error : null;
    if (failed) this.failNext = null;
    this.ops.set(
      id,
      new Promise((resolve) =>
        setTimeout(() => {
          if (!failed) work();
          resolve(failed ? { id, status_code: 400, err: failed } : { id, status_code: 200, metadata });
        }, 5),
      ),
    );
    return { type: 'async', metadata: { id, status_code: 103, metadata } };
  }

  private exec(name: string, command: string[]) {
    const id = `op-${this.ops.size}`;
    let done: (v: Record<string, unknown>) => void = () => undefined;
    this.ops.set(id, new Promise((r) => (done = r)));
    const sockets = new Map<string, WebSocket>();
    this.execs.set(id, (fd, s) => {
      sockets.set(fd, s);
      if (fd !== 'in') return;
      const parts: Buffer[] = [];
      s.on('message', (d: Buffer, binary) => {
        if (binary) return void parts.push(d);
        const request = JSON.parse(Buffer.from(Buffer.concat(parts).toString(), 'base64').toString('utf8'));
        const answer = this.guest(request, name) as object;
        const reply = answer && 'ok' in answer ? answer : { ok: true, data: answer };
        const text = Buffer.from(Buffer.from(JSON.stringify(reply)).toString('base64'));
        // In two parts, and the end of the program known before its output has arrived.
        done({ id, status_code: 200, metadata: { return: 0 } });
        setTimeout(() => {
          const out = sockets.get('out');
          out?.send(text.subarray(0, 10));
          out?.send(text.subarray(10));
          for (const x of [out, sockets.get('err')]) x?.send('');
        }, 20);
      });
    });
    this.changes.push(`exec ${name} ${command.join(' ')}`);
    return {
      type: 'async',
      metadata: { id, status_code: 103, metadata: { fds: { 0: 'in', 1: 'out', 2: 'err', control: 'c' } } },
    };
  }

  private async answer(req: http.IncomingMessage, res: http.ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const u = new URL(req.url ?? '', 'http://x');
    const path = u.pathname.replace('/1.0', '');
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
    const reply =
      u.searchParams.get('project') === 'private-compute'
        ? await this.route(req.method ?? 'GET', path, body)
        : { type: 'error', error_code: 403, error: 'User does not have permissions for this project' };
    res.end(JSON.stringify(reply ?? { type: 'error', error_code: 404, error: 'Instance not found' }));
  }

  private async route(method: string, path: string, body: Record<string, unknown>): Promise<unknown> {
    const sync = (metadata: unknown) => ({ type: 'sync', metadata });
    const what = `${method} ${path}`;
    if (method !== 'GET' && !path.endsWith('/exec')) this.changes.push(what);
    const GiB = 1024 ** 3;
    if (path === '/storage-pools/private-compute/resources')
      return sync({ space: { total: this.poolGb * GiB, used: this.usedGb * GiB } });
    if (path === '/images')
      return sync([
        { aliases: [{ name: 'ubuntu-desktop' }], properties: { apps: 'Google Chrome' } },
        { aliases: [], properties: {} },
      ]);
    const op = /^\/operations\/(.+)\/wait$/.exec(path);
    if (op && this.slow-- > 0) return { type: 'error', error_code: 500, error: 'context deadline exceeded' };
    if (op) return sync(await this.ops.get(op[1] as string));
    if (path === '/instances' && method === 'GET') return sync([...this.instances.values()]);
    if (path === '/instances')
      return this.operation(what, () => {
        const i = body as unknown as FakeInstance;
        this.instances.set(i.name, { ...i, status: 'Stopped' });
      });
    const [, name = '', sub] = /^\/instances\/([^/]+)(\/.+)?$/.exec(path) ?? [];
    const i = this.instances.get(name);
    if (!i) return null;
    if (sub === '/exec') return this.exec(name, body.command as string[]);
    if (sub === '/state' && method === 'GET')
      return sync({
        network:
          i.status === 'Running'
            ? { eth0: { addresses: [{ family: 'inet', scope: 'global', address: '127.0.0.1' }] } }
            : null,
      });
    if (sub === '/state') {
      this.states.push(body);
      return this.operation(`${body.action}${body.force ? ' forced' : ''}`, () => {
        i.status = body.action === 'stop' ? 'Stopped' : 'Running';
      });
    }
    if (method === 'GET') return sync(i);
    if (method === 'PATCH') {
      Object.assign(i.config, body.config);
      Object.assign(i, body.devices ? { devices: body.devices } : {});
      return sync({});
    }
    if (method === 'DELETE') return this.operation(what, () => void this.instances.delete(name));
    return null;
  }
}
