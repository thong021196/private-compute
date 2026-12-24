/**
 * Gateway side of the screen relay. guacd needs a TCP address to connect to; the computers live behind their
 * company's firewall. So each desktop session gets a private listener that only our guacd may use, and every
 * connection to it is carried to the computer's server, whose agent dials out to RELAY_PATH and connects locally.
 *
 *   guacd ──TCP──▶ session listener ──▶ gateway ◀──WebSocket (outbound)── agent ──TCP──▶ computer
 */
import { randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import { AGENT_FEATURES, type DesktopService } from '@pc/protocol';
import { createWebSocketStream, type WebSocket, type WebSocketServer } from 'ws';
import { ActionError, type Hub } from './hub';
import { errInfo, type Log } from './log';
import type { Metrics } from './metrics';

/** Stable reasons shown to the person opening the computer (i18n session.err.<CODE>). */
export type RelayFailure = 'HOST_OFFLINE' | 'AGENT_OLD' | 'DESKTOP_OFF' | 'NOT_READY' | 'TIMEOUT';

export class RelayError extends Error {
  constructor(public code: RelayFailure) {
    super(code);
  }
}

interface Waiting {
  hostId: string;
  resolve: (ws: WebSocket) => void;
}

export interface SessionRelay {
  host: string;
  port: number;
  /** Why the last connection to the computer failed, if it did. */
  failure(): RelayFailure | null;
  close(): void;
}

/** RDP negotiation may reconnect a few times; anything beyond this is not a desktop session. */
const MAX_CONNECTIONS = 12;
const plainIp = (a: string | undefined) => (a ?? '').replace(/^::ffff:/, '');

export class RelayManager {
  private readonly waiting = new Map<string, Waiting>();
  active = 0;

  constructor(
    private readonly o: { hub: Hub; log: Log; metrics: Metrics; timeoutMs?: number; advertiseHost?: string | null },
  ) {}

  /** Throws RelayError when the server cannot carry a screen right now. */
  assertReady(hostId: string, orgId: string): void {
    const conn = this.o.hub.get(hostId);
    if (!conn?.ready || !conn.open || conn.orgId !== orgId) throw new RelayError('HOST_OFFLINE');
    if (!conn.features.has(AGENT_FEATURES.desktopRelay)) throw new RelayError('AGENT_OLD');
  }

  /** `guacd` is the live connection to guacd: its two ends tell where guacd can reach us and who may connect. */
  async open(
    target: { hostId: string; orgId: string; machineRef: string; service: DesktopService },
    guacd: net.Socket,
  ): Promise<SessionRelay> {
    this.assertReady(target.hostId, target.orgId);
    const allowed = plainIp(guacd.remoteAddress);
    const bind = plainIp(guacd.localAddress) || '127.0.0.1';
    const links = new Set<{ close(): void }>();
    let failure: RelayFailure | null = null;
    let count = 0;
    const server = net.createServer({ pauseOnConnect: true, noDelay: true }, (tcp) => {
      tcp.on('error', () => tcp.destroy());
      if (plainIp(tcp.remoteAddress) !== allowed || ++count > MAX_CONNECTIONS) return tcp.destroy();
      this.link(target, tcp).then(
        (l) => {
          failure = null;
          links.add(l);
          tcp.once('close', () => links.delete(l));
        },
        (e) => {
          failure = e instanceof RelayError ? e.code : 'HOST_OFFLINE';
          this.o.metrics.inc('pc_gateway_desktop_relay_failures_total', 'Screens that could not be reached', {
            reason: failure,
          });
          tcp.destroy();
        },
      );
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, this.o.advertiseHost ? undefined : bind, resolve);
    });
    server.on('error', (e) => this.o.log.warn(errInfo(e), 'relay listener error'));
    return {
      host: this.o.advertiseHost ?? bind,
      port: (server.address() as net.AddressInfo).port,
      failure: () => failure,
      close: () => {
        server.close();
        for (const l of links) l.close();
      },
    };
  }

  /** Asks the agent for one connection to the computer and joins it to guacd's connection. */
  private async link(
    t: { hostId: string; machineRef: string; service: DesktopService },
    tcp: net.Socket,
  ): Promise<{ close(): void }> {
    const relayId = randomBytes(24).toString('base64url');
    const timeoutMs = this.o.timeoutMs ?? 15_000;
    let timer: NodeJS.Timeout | undefined;
    const arrived = new Promise<WebSocket>((resolve, reject) => {
      this.waiting.set(relayId, { hostId: t.hostId, resolve });
      timer = setTimeout(() => reject(new RelayError('TIMEOUT')), timeoutMs);
    });
    arrived.catch(() => undefined);
    let ws: WebSocket;
    try {
      const r = await this.o.hub.request(
        t.hostId,
        t.machineRef,
        'desktop_connect',
        { relayId, service: t.service },
        timeoutMs,
      );
      if (!r.ok) {
        this.o.log.info({ hostId: t.hostId, error: r.error, errorCode: r.errorCode }, 'computer not reachable');
        throw new RelayError(
          r.errorCode === 'UNSUPPORTED' ? 'AGENT_OLD' : r.errorCode === 'TIMEOUT' ? 'NOT_READY' : 'DESKTOP_OFF',
        );
      }
      ws = await arrived;
    } catch (e) {
      if (e instanceof ActionError) throw new RelayError(e.code === 'TIMEOUT' ? 'TIMEOUT' : 'HOST_OFFLINE');
      throw e;
    } finally {
      clearTimeout(timer);
      this.waiting.delete(relayId);
    }
    const stream = createWebSocketStream(ws);
    let closed = false;
    this.active++;
    const close = () => {
      if (closed) return;
      closed = true;
      this.active--;
      tcp.destroy();
      stream.destroy();
      ws.close(1000);
    };
    for (const s of [tcp, stream]) {
      s.on('error', close);
      s.on('close', close);
      s.on('end', close);
    }
    if (tcp.destroyed) close();
    else {
      tcp.pipe(stream);
      stream.pipe(tcp);
    }
    return { close };
  }

  /** Upgrade on RELAY_PATH after the host token was checked. The id must be one we just asked this host for. */
  accept(wss: WebSocketServer, hostId: string, req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    const id = new URL(req.url ?? '/', 'http://gateway').searchParams.get('id') ?? '';
    const w = this.waiting.get(id);
    if (!w || w.hostId !== hostId) return false;
    this.waiting.delete(id);
    wss.handleUpgrade(req, socket, head, (ws) => w.resolve(ws));
    return true;
  }
}
