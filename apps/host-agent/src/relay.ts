/**
 * Screen relay: carries one remote desktop connection between a computer behind this server and the gateway.
 *
 * Both legs are dialled from here (TCP to the computer, then an outbound WebSocket to the gateway), so the customer
 * never opens an inbound port. This is the same shape as Azure Virtual Desktop's reverse connect or Citrix's Cloud
 * Connector. The bytes are the desktop protocol itself; nothing is stored or inspected.
 */
import net from 'node:net';
import { RELAY_PATH } from '@pc/protocol';
import WebSocket, { type ClientOptions, createWebSocketStream } from 'ws';
import { agentWsUrl } from './config';
import { DriverError } from './drivers/types';

export interface RelayOptions {
  server: string;
  token: string;
  relayId: string;
  target: { host: string; port: number };
  connectTimeoutMs?: number;
  wsOptions?: ClientOptions;
  onClose?: () => void;
}

export function relayWsUrl(server: string, relayId: string): string {
  const u = new URL(agentWsUrl(server));
  u.pathname = u.pathname.replace(/\/v1\/agent$/, RELAY_PATH);
  u.searchParams.set('id', relayId);
  return u.toString();
}

function dial(target: { host: string; port: number }, timeoutMs: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host: target.host, port: target.port, noDelay: true, keepAlive: true });
    const timer = setTimeout(() => s.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })), timeoutMs);
    s.once('connect', () => {
      clearTimeout(timer);
      s.removeAllListeners('error');
      resolve(s);
    });
    s.once('error', (e: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(
        new DriverError(
          'NOT_RUNNING',
          e.code === 'ECONNREFUSED'
            ? 'Remote desktop is turned off on this computer.'
            : 'This computer does not answer on its remote desktop port.',
        ),
      );
    });
  });
}

/** Opens both legs and starts copying. Resolves once the desktop is reachable from the gateway. */
export async function openRelay(o: RelayOptions): Promise<{ close(): void }> {
  const timeoutMs = o.connectTimeoutMs ?? 8000;
  const tcp = await dial(o.target, timeoutMs);
  tcp.on('error', () => undefined); // the stream wiring below closes the other leg
  let ws: WebSocket;
  try {
    ws = await new Promise<WebSocket>((resolve, reject) => {
      const w = new WebSocket(relayWsUrl(o.server, o.relayId), {
        headers: { authorization: `Bearer ${o.token}` },
        handshakeTimeout: timeoutMs,
        perMessageDeflate: false,
        ...o.wsOptions,
      });
      w.once('open', () => {
        w.removeAllListeners('error');
        resolve(w);
      });
      w.once('unexpected-response', (_q, res) => {
        res.resume();
        reject(new DriverError('BACKEND', `the gateway refused the screen connection (HTTP ${res.statusCode})`));
        w.on('error', () => undefined);
        w.terminate();
      });
      w.once('error', (e) => reject(new DriverError('BACKEND', `no screen connection to the gateway: ${e.message}`)));
    });
  } catch (e) {
    tcp.destroy();
    throw e;
  }
  const stream = createWebSocketStream(ws);
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    tcp.destroy();
    stream.destroy();
    if (ws.readyState === WebSocket.OPEN) ws.close(1000);
    o.onClose?.();
  };
  for (const s of [tcp, stream]) {
    s.on('error', close);
    s.on('close', close);
    s.on('end', close);
  }
  stream.pipe(tcp);
  tcp.pipe(stream);
  return { close };
}
