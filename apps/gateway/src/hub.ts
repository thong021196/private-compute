/**
 * Registry of connected host agents plus the per-host request/response map for agent actions.
 * Sends are backpressure-aware: a peer whose socket buffer exceeds the limit is disconnected
 * (4429) rather than letting the gateway's memory grow without bound.
 */
import { randomUUID } from 'node:crypto';
import {
  type ActionResult,
  CLOSE_CODES,
  encodeGatewayMessage,
  FrameTooLargeError,
  type GatewayMessage,
  type WithoutVersion,
} from '@pc/protocol';
import WebSocket from 'ws';
import type { Log } from './log';
import type { Metrics } from './metrics';

export const MAX_SOCKET_BUFFER = 4 * 1024 * 1024;

export class HostConnection {
  readonly connectedAt = Date.now();
  ready = false;
  alive = true;
  agentVersion: string | null = null;
  /** Capability flags from hello.features (AGENT_FEATURES); empty for older agents. */
  features = new Set<string>();
  lastMessageAt = Date.now();
  /** Serialises job_update processing so updates for a job reach core in order. */
  chain: Promise<void> = Promise.resolve();

  constructor(
    readonly hostId: string,
    readonly orgId: string,
    readonly ws: WebSocket,
    readonly ip: string | null,
  ) {}

  get open(): boolean {
    return this.ws.readyState === WebSocket.OPEN;
  }

  /** Returns false when the message could not be queued (socket closed or overloaded). */
  send(msg: WithoutVersion<GatewayMessage>, metrics?: Metrics): boolean {
    if (!this.open) return false;
    if (this.ws.bufferedAmount > MAX_SOCKET_BUFFER) {
      metrics?.inc('pc_gateway_backpressure_disconnects_total', 'Host sockets closed because they stopped reading');
      this.ws.close(CLOSE_CODES.BACKPRESSURE, 'send buffer overflow');
      return false;
    }
    let text: string;
    try {
      text = encodeGatewayMessage(msg);
    } catch (e) {
      if (e instanceof FrameTooLargeError) return false;
      throw e;
    }
    this.ws.send(text);
    metrics?.inc('pc_gateway_messages_sent_total', 'Messages sent to host agents', { type: msg.type });
    return true;
  }
}

interface Pending {
  hostId: string;
  resolve: (r: ActionResult) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

export class ActionError extends Error {
  constructor(
    public code: 'HOST_OFFLINE' | 'TIMEOUT' | 'SEND_FAILED' | 'DISCONNECTED',
    message: string,
  ) {
    super(message);
    this.name = 'ActionError';
  }
}

export class Hub {
  private readonly conns = new Map<string, HostConnection>();
  private readonly pending = new Map<string, Pending>();
  private pingTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly log: Log,
    private readonly metrics: Metrics,
  ) {}

  get size(): number {
    return this.conns.size;
  }

  get readyCount(): number {
    let n = 0;
    for (const c of this.conns.values()) if (c.ready) n++;
    return n;
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  /** Registers a connection; an older connection for the same host is closed (4409). */
  add(conn: HostConnection): void {
    const old = this.conns.get(conn.hostId);
    if (old && old !== conn) {
      this.log.info({ hostId: conn.hostId }, 'host reconnected, closing previous connection');
      old.ws.close(CLOSE_CODES.REPLACED, 'replaced by a newer connection');
      this.failPendingForHost(conn.hostId, 'host reconnected');
    }
    this.conns.set(conn.hostId, conn);
  }

  /** Removes the connection if it is still the current one for its host. */
  remove(conn: HostConnection): boolean {
    if (this.conns.get(conn.hostId) !== conn) return false;
    this.conns.delete(conn.hostId);
    this.failPendingForHost(conn.hostId, 'host disconnected');
    return true;
  }

  get(hostId: string): HostConnection | undefined {
    return this.conns.get(hostId);
  }

  readyHostIds(): string[] {
    const ids: string[] = [];
    for (const c of this.conns.values()) if (c.ready && c.open) ids.push(c.hostId);
    return ids;
  }

  all(): IterableIterator<HostConnection> {
    return this.conns.values();
  }

  /** Sends an `action` to the host and waits for the matching `action_result`. */
  request(
    hostId: string,
    machineRef: string,
    tool: string,
    args: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<ActionResult> {
    const conn = this.conns.get(hostId);
    if (!conn?.ready)
      return Promise.reject(new ActionError('HOST_OFFLINE', 'The server that runs this machine is offline.'));
    const reqId = randomUUID();
    return new Promise<ActionResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        this.metrics.inc('pc_gateway_actions_total', 'Agent actions forwarded to hosts', { result: 'timeout' });
        reject(new ActionError('TIMEOUT', `The machine did not answer within ${Math.round(timeoutMs / 1000)} s.`));
      }, timeoutMs);
      this.pending.set(reqId, { hostId, resolve, reject, timer });
      if (!conn.send({ type: 'action', reqId, machineRef, tool, args }, this.metrics)) {
        clearTimeout(timer);
        this.pending.delete(reqId);
        reject(new ActionError('SEND_FAILED', 'Could not reach the server that runs this machine.'));
      }
    });
  }

  /** Called for every action_result; ignores results from another host or unknown ids. */
  resolveAction(hostId: string, msg: ActionResult): boolean {
    const p = this.pending.get(msg.reqId);
    if (!p || p.hostId !== hostId) return false;
    clearTimeout(p.timer);
    this.pending.delete(msg.reqId);
    this.metrics.inc('pc_gateway_actions_total', 'Agent actions forwarded to hosts', {
      result: msg.ok ? 'ok' : 'error',
    });
    p.resolve(msg);
    return true;
  }

  failPendingForHost(hostId: string, reason: string): void {
    for (const [id, p] of this.pending) {
      if (p.hostId !== hostId) continue;
      clearTimeout(p.timer);
      this.pending.delete(id);
      p.reject(new ActionError('DISCONNECTED', `The machine's server disconnected (${reason}).`));
    }
  }

  /** WebSocket-level ping every interval; peers that missed the previous pong are terminated. */
  startPing(intervalMs: number): void {
    this.pingTimer = setInterval(() => {
      for (const c of this.conns.values()) {
        if (!c.alive) {
          this.metrics.inc('pc_gateway_ping_timeouts_total', 'Host sockets terminated after a missed pong');
          c.ws.terminate();
          continue;
        }
        c.alive = false;
        if (c.open) c.ws.ping();
      }
    }, intervalMs);
    this.pingTimer.unref();
  }

  stopPing(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
  }

  /** Closes every host socket (graceful shutdown) and waits until they are gone. */
  async closeAll(code: number, reason: string, timeoutMs = 3000): Promise<void> {
    const sockets = [...this.conns.values()].map((c) => c.ws);
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new ActionError('DISCONNECTED', 'The gateway is restarting.'));
      this.pending.delete(id);
    }
    await Promise.all(
      sockets.map(
        (ws) =>
          new Promise<void>((resolve) => {
            if (ws.readyState === WebSocket.CLOSED) return resolve();
            const t = setTimeout(() => {
              ws.terminate();
              resolve();
            }, timeoutMs);
            ws.once('close', () => {
              clearTimeout(t);
              resolve();
            });
            ws.close(code, reason);
          }),
      ),
    );
    this.conns.clear();
  }
}
