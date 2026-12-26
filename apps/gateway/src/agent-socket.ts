/**
 * Per-connection logic of the host-agent WebSocket (/v1/agent). The token was verified during the
 * HTTP upgrade; the first frame must be `hello` with the same host id. Any invalid frame closes the
 * socket with 4400.
 */
import { CLOSE_CODES, decodeHostMessage, type HostMessage, normalizeJobErrorCode } from '@pc/protocol';
import type WebSocket from 'ws';
import type { CoreAdapter, HostAuth } from './core-adapter';
import type { JobDispatcher } from './dispatcher';
import type { HeartbeatCoalescer } from './heartbeats';
import { HostConnection, type Hub } from './hub';
import { errInfo, type Log } from './log';
import type { Metrics } from './metrics';
import type { Peers } from './peers';

export interface AgentSocketDeps {
  core: CoreAdapter;
  hub: Hub;
  coalescer: HeartbeatCoalescer;
  dispatcher: JobDispatcher;
  peers: Peers;
  metrics: Metrics;
  log: Log;
  heartbeatSec: number;
  handshakeTimeoutMs: number;
}

export function handleHostSocket(ws: WebSocket, auth: HostAuth, ip: string | null, d: AgentSocketDeps): HostConnection {
  const conn = new HostConnection(auth.hostId, auth.orgId, ws, ip);
  const log = d.log;
  d.hub.add(conn);
  d.metrics.inc('pc_gateway_host_connections_total', 'Host agent WebSocket connections accepted');

  const handshake = setTimeout(() => {
    if (!conn.ready) {
      d.metrics.inc('pc_gateway_handshake_timeouts_total', 'Host sockets closed for not sending hello');
      ws.close(CLOSE_CODES.HANDSHAKE_TIMEOUT, 'hello expected');
    }
  }, d.handshakeTimeoutMs);
  handshake.unref();

  const reject = (code: number, reason: string, detail?: string) => {
    d.metrics.inc('pc_gateway_invalid_messages_total', 'Invalid frames received from host agents');
    log.warn({ hostId: auth.hostId, code, detail }, `closing host socket: ${reason}`);
    ws.close(code, reason);
  };

  const onMessage = (msg: HostMessage) => {
    switch (msg.type) {
      case 'hello': {
        if (conn.ready) return reject(CLOSE_CODES.INVALID_MESSAGE, 'duplicate hello');
        if (msg.hostId !== auth.hostId) return reject(CLOSE_CODES.FORBIDDEN, 'host id mismatch');
        clearTimeout(handshake);
        conn.ready = true;
        conn.agentVersion = msg.agentVersion;
        conn.features = new Set(msg.features ?? []);
        conn.send({ type: 'welcome', heartbeatSec: d.heartbeatSec }, d.metrics);
        d.coalescer.add({
          hostId: auth.hostId,
          cpuPct: 0,
          diskUsedGb: msg.capacity.diskUsedGb,
          at: new Date(),
          vms: msg.inventory.map((v) => ({ externalRef: v.externalRef, status: v.status })),
        });
        d.core
          .updateCapacity(auth.hostId, {
            cpuCores: msg.capacity.cpuCores,
            ramMb: msg.capacity.ramMb,
            diskGb: msg.capacity.diskGb,
            diskUsedGb: msg.capacity.diskUsedGb,
            agentVersion: msg.agentVersion,
            ...(msg.os ? { os: msg.os } : {}),
          })
          .then(({ changed }) => {
            if (changed.length) log.info({ hostId: auth.hostId, changed }, 'host capacity changed');
          })
          .catch((e) => log.error({ ...errInfo(e), hostId: auth.hostId }, 'updateCapacity failed'));
        log.info(
          { hostId: auth.hostId, agentVersion: msg.agentVersion, vms: msg.inventory.length, ip },
          'host connected',
        );
        d.peers.claim(auth.hostId).catch((e) => log.error({ ...errInfo(e), hostId: auth.hostId }, 'claim failed'));
        void d.dispatcher.dispatch(auth.hostId);
        return;
      }
      case 'heartbeat':
        if (!conn.ready) return reject(CLOSE_CODES.INVALID_MESSAGE, 'hello expected');
        d.coalescer.add({
          hostId: auth.hostId,
          cpuPct: Math.round(msg.cpuPct),
          diskUsedGb: msg.diskUsedGb,
          at: new Date(),
          ...(msg.inventory
            ? { vms: msg.inventory.map((v) => ({ externalRef: v.externalRef, status: v.status })) }
            : {}),
        });
        if (msg.templates)
          d.core
            .syncTemplates(auth.hostId, msg.templates)
            .catch((e) => log.error({ ...errInfo(e), hostId: auth.hostId }, 'syncTemplates failed'));
        return;
      case 'job_update': {
        if (!conn.ready) return reject(CLOSE_CODES.INVALID_MESSAGE, 'hello expected');
        const { jobId, status, progress, step, error, errorCode, result } = msg;
        conn.chain = conn.chain
          .then(() =>
            d.core.updateJobFromHost(auth.hostId, {
              jobId,
              status,
              progress,
              step,
              ...(error !== undefined ? { error } : {}),
              ...(errorCode !== undefined ? { errorCode: normalizeJobErrorCode(errorCode) ?? undefined } : {}),
              ...(result !== undefined ? { result } : {}),
            }),
          )
          .then(() => {
            if (status !== 'running') {
              log.info({ hostId: auth.hostId, jobId, status, error, errorCode }, 'job finished');
              d.metrics.inc('pc_gateway_jobs_finished_total', 'Jobs finished by host agents', { status });
            }
          })
          .catch((e) => log.error({ ...errInfo(e), hostId: auth.hostId, jobId }, 'updateJobFromHost failed'));
        return;
      }
      case 'action_result':
        if (!conn.ready) return reject(CLOSE_CODES.INVALID_MESSAGE, 'hello expected');
        if (!d.hub.resolveAction(auth.hostId, msg))
          log.debug({ hostId: auth.hostId, reqId: msg.reqId }, 'late or unknown action_result');
        return;
    }
  };

  ws.on('message', (data, isBinary) => {
    conn.lastMessageAt = Date.now();
    conn.alive = true;
    if (isBinary) return reject(CLOSE_CODES.INVALID_MESSAGE, 'binary frames are not allowed');
    const decoded = decodeHostMessage(data as Buffer);
    if (!decoded.ok) return reject(CLOSE_CODES.INVALID_MESSAGE, 'invalid message', decoded.error);
    d.metrics.messageReceived(decoded.msg.type);
    try {
      onMessage(decoded.msg);
    } catch (e) {
      log.error({ ...errInfo(e), hostId: auth.hostId }, 'error handling host message');
    }
  });
  ws.on('pong', () => {
    conn.alive = true;
  });
  ws.on('error', (e) => log.warn({ ...errInfo(e), hostId: auth.hostId }, 'host socket error'));
  ws.on('close', (code) => {
    clearTimeout(handshake);
    const current = d.hub.remove(conn);
    d.metrics.inc('pc_gateway_host_disconnects_total', 'Host agent sockets closed', { code: String(code) });
    if (!current) return;
    log.info({ hostId: auth.hostId, code }, 'host disconnected');
    d.peers.release(auth.hostId).catch((e) => log.warn({ ...errInfo(e), hostId: auth.hostId }, 'release failed'));
  });
  return conn;
}
