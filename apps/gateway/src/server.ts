/**
 * Gateway composition: Fastify HTTP routes (registration, MCP, health, metrics) and the raw
 * WebSocket upgrades (/v1/agent for host agents, /v1/desktop for the guacamole tunnel).
 */
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { CLOSE_CODES, RELAY_PATH } from '@pc/protocol';
import Fastify, { type FastifyInstance, type FastifyServerOptions, LogController } from 'fastify';
import { WebSocketServer } from 'ws';
import { z } from 'zod';
import { handleHostSocket } from './agent-socket';
import { ComputerBackupStore } from './computer-backups';
import type { GatewayConfig } from './config';
import type { CoreAdapter, MailTransport } from './core-adapter';
import { createDesktopTunnel, type DesktopTunnel } from './desktop';
import { JobDispatcher } from './dispatcher';
import { registerDownloadRoutes } from './downloads';
import { HeartbeatCoalescer } from './heartbeats';
import { Hub } from './hub';
import { registerInternalRoutes } from './internal';
import { FailureLimiter } from './limits';
import { errInfo, type Log, redactUrl } from './log';
import { Maintenance, OutboxDelivery } from './maintenance';
import { registerMcpRoutes } from './mcp';
import { Metrics } from './metrics';
import { Peers } from './peers';
import { RelayManager } from './relay';
import { OfflineSweeper } from './sweeper';

export interface Gateway {
  app: FastifyInstance;
  hub: Hub;
  coalescer: HeartbeatCoalescer;
  dispatcher: JobDispatcher;
  sweeper: OfflineSweeper;
  maintenance: Maintenance;
  mail: OutboxDelivery;
  metrics: Metrics;
  desktop: DesktopTunnel | null;
  config: GatewayConfig;
  /** Starts background loops and listens; returns the bound address (e.g. http://127.0.0.1:4000). */
  listen(): Promise<string>;
  close(): Promise<void>;
}

const registerBody = z.object({
  code: z.string().min(4).max(64),
  name: z.string().trim().min(1).max(100),
  platform: z.enum(['hyperv', 'proxmox', 'incus', 'mock', 'pc']),
  os: z.string().max(200).default(''),
  cpuCores: z.number().int().min(1).max(4096),
  ramMb: z
    .number()
    .int()
    .min(256)
    .max(64 * 1024 * 1024),
  diskGb: z.number().int().min(1).max(10_000_000),
  agentVersion: z.string().min(1).max(50),
});

const STATUS_FOR: Record<string, number> = {
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  VALIDATION: 400,
  CONFLICT: 409,
  RATE_LIMITED: 429,
  CAPACITY: 409,
  POLICY: 403,
};

export function loggerOptions(level: string): FastifyServerOptions['logger'] {
  if (level === 'silent') return false;
  return {
    level,
    base: { svc: 'gateway' },
    redact: { paths: ['req.headers.authorization', 'req.headers.cookie', '*.token', 'token'], censor: '[redacted]' },
    serializers: {
      req: (req: { method?: string; url?: string; ip?: string; id?: string }) => ({
        id: req.id,
        method: req.method,
        url: redactUrl(req.url),
        ip: req.ip,
      }),
    },
  };
}

function clientIp(req: IncomingMessage, trustProxy: boolean): string | null {
  if (trustProxy) {
    const xff = req.headers['x-forwarded-for'];
    const first = (Array.isArray(xff) ? xff[0] : xff)?.split(',')[0]?.trim();
    if (first) return first;
  }
  return req.socket.remoteAddress ?? null;
}

function refuse(socket: Duplex, status: number, text: string) {
  if (!socket.writable) return socket.destroy();
  socket.end(
    `HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${text.length}\r\n\r\n${text}`,
  );
}

export async function createGateway(deps: {
  core: CoreAdapter;
  config: GatewayConfig;
  logger?: FastifyServerOptions['logger'];
  /** SMTP transport for outbox delivery (null/undefined → delivery off). */
  mailTransport?: MailTransport | null;
}): Promise<Gateway> {
  const { core, config } = deps;
  const app = Fastify({
    logger: deps.logger ?? loggerOptions(config.logLevel),
    trustProxy: config.trustProxy,
    bodyLimit: 64 * 1024,
    logController: new LogController({ disableRequestLogging: true }),
    forceCloseConnections: true,
    return503OnClosing: true,
  });
  const log: Log = app.log;
  const metrics = new Metrics();
  const hub = new Hub(log, metrics);
  const peers = new Peers({ self: config.nodeUrl, core, hub, log });
  const coalescer = new HeartbeatCoalescer((beats) => core.recordHeartbeats(beats), {
    intervalMs: config.flushIntervalMs,
    log,
    metrics,
  });
  /** Rights changed in the database: end the screens (and drop the servers) that lost them. */
  const onDesktopNotice = (payload: string) => {
    const ended = desktop?.revoke(payload) ?? 0;
    if (ended) log.info({ notice: payload.split(':')[0], ended }, 'desktops closed: access ended');
    if (payload.startsWith('host:')) hub.get(payload.slice(5))?.ws.close(CLOSE_CODES.UNAUTHORIZED, 'removed');
  };
  /** Safety net for notices missed while LISTEN was down. */
  const recheckDesktops = async () => {
    const open = desktop?.list() ?? [];
    if (open.length) desktop?.end(await core.lostDesktops(open));
  };
  const recheckTimer = setInterval(
    () => void recheckDesktops().catch((e) => log.warn(errInfo(e), 'desktop recheck failed')),
    config.desktopRecheckMs,
  );
  recheckTimer.unref();
  const dispatcher = new JobDispatcher(core, hub, {
    onDesktopNotice,
    pollIntervalMs: config.pollIntervalMs,
    maxJobsPerClaim: config.maxJobsPerClaim,
    log,
    metrics,
  });
  const sweeper = new OfflineSweeper(core, {
    intervalMs: config.sweepIntervalMs,
    offlineAfterMs: config.offlineAfterMs,
    staleJobMs: config.staleJobMs,
    log,
    metrics,
  });
  const computerBackups =
    config.computerBackups && core.computerBackups
      ? new ComputerBackupStore(core.computerBackups, config.computerBackups, log, metrics)
      : null;
  const maintenance = new Maintenance(core, {
    intervalMs: config.maintenanceIntervalMs,
    computerBackups,
    log,
    metrics,
  });
  const mail = new OutboxDelivery(core, {
    transport: deps.mailTransport ?? null,
    intervalMs: config.mailIntervalMs,
    log,
    metrics,
  });
  const relays = new RelayManager({ hub, log, metrics, advertiseHost: config.relayHost });
  const desktop = config.desktopTokenKey
    ? createDesktopTunnel({
        key: config.desktopTokenKey,
        guacd: config.guacd,
        relays,
        accountOf: (machineId) => core.guestAccount(machineId),
        driveDir: config.guacdDriveDir,
        log,
        metrics,
      })
    : null;
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 10 * 1024 * 1024,
    perMessageDeflate: false,
    clientTracking: false,
  });
  const relayWss = new WebSocketServer({
    noServer: true,
    maxPayload: 16 * 1024 * 1024,
    perMessageDeflate: false,
    clientTracking: false,
  });
  const startedAt = Date.now();
  const authFailures = new FailureLimiter(config.authFailuresPerMin);
  let closing = false;

  metrics.gauge('pc_gateway_connected_hosts', 'Host agents connected to this gateway', () => hub.size);
  metrics.gauge('pc_gateway_ready_hosts', 'Host agents that completed hello', () => hub.readyCount);
  metrics.gauge('pc_gateway_messages_per_second', 'Messages received per second (10 s average)', () =>
    metrics.messagesPerSecond(),
  );
  metrics.gauge('pc_gateway_pending_heartbeats', 'Heartbeats waiting for the next flush', () => coalescer.size);
  metrics.gauge('pc_gateway_pending_actions', 'Agent actions waiting for a host answer', () => hub.pendingCount);
  metrics.gauge('pc_gateway_desktop_sessions_active', 'Open desktop tunnel sessions', () => desktop?.active ?? 0);
  metrics.gauge('pc_gateway_desktop_relays_active', 'Screens carried from servers right now', () => relays.active);
  metrics.gauge('pc_gateway_job_listener_up', '1 when LISTEN pc_jobs is active', () => (dispatcher.listening ? 1 : 0));
  metrics.gauge('process_resident_memory_bytes', 'Resident memory size in bytes', () => process.memoryUsage.rss());
  metrics.gauge('process_heap_used_bytes', 'V8 heap used in bytes', () => process.memoryUsage().heapUsed);
  metrics.gauge('process_cpu_seconds_total', 'User + system CPU time in seconds', () => {
    const u = process.cpuUsage();
    return (u.user + u.system) / 1e6;
  });
  metrics.gauge('process_uptime_seconds', 'Gateway uptime in seconds', () => (Date.now() - startedAt) / 1000);

  // ---------- HTTP ----------
  app.setErrorHandler((err, req, reply) => {
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status < 500) {
      return reply.code(status).send({ error: { code: 'VALIDATION', message: (err as Error).message, details: null } });
    }
    req.log.error(errInfo(err), 'unhandled error');
    return reply.code(500).send({ error: { code: 'INTERNAL', message: 'Internal error', details: null } });
  });

  app.get('/health', async (_req, reply) => {
    const body = {
      status: closing ? 'closing' : 'ok',
      version: config.version,
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      hosts: hub.size,
      jobListener: dispatcher.listening,
    };
    return reply.code(closing ? 503 : 200).send(body);
  });

  app.get('/metrics', async (_req, reply) =>
    reply.type('text/plain; version=0.0.4; charset=utf-8').send(metrics.render()),
  );

  const registerHits = new Map<string, { start: number; count: number }>();
  app.post('/v1/hosts/register', async (req, reply) => {
    const ip = req.ip ?? 'unknown';
    const now = Date.now();
    const w = registerHits.get(ip);
    if (!w || now - w.start > 60_000) registerHits.set(ip, { start: now, count: 1 });
    else if (++w.count > config.registerRateLimitPerMin) {
      return reply
        .code(429)
        .header('Retry-After', '60')
        .send({ error: { code: 'RATE_LIMITED', message: 'Too many attempts', details: null } });
    }
    const parsed = registerBody.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: {
          code: 'VALIDATION',
          message: 'Invalid registration request',
          details: { issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) },
        },
      });
    }
    try {
      const res = await core.registerHost({ ...parsed.data, code: parsed.data.code.trim().toUpperCase(), ip });
      metrics.inc('pc_gateway_host_registrations_total', 'Hosts registered');
      req.log.info({ hostId: res.hostId, orgId: res.orgId, platform: parsed.data.platform, ip }, 'host registered');
      return reply.code(200).send({ hostId: res.hostId, orgId: res.orgId, token: res.token });
    } catch (e) {
      const code = (e as { code?: string }).code;
      const status = code ? STATUS_FOR[code] : undefined;
      if (status) {
        return reply.code(status).send({
          error: { code, message: (e as Error).message, details: (e as { details?: unknown }).details ?? null },
        });
      }
      req.log.error(errInfo(e), 'registerHost failed');
      return reply.code(500).send({ error: { code: 'INTERNAL', message: 'Internal error', details: null } });
    }
  });

  registerDownloadRoutes(app, config.downloads);

  computerBackups?.registerRoutes(app);

  registerInternalRoutes(app, {
    hub,
    peers,
    computerBackups,
    log,
    metrics,
    desktopTokenKey: config.desktopTokenKey,
    authFailures,
    timeoutMs: Math.min(config.actionTimeoutMs, 25_000),
  });

  registerMcpRoutes(app, {
    core,
    hub,
    peers,
    metrics,
    log,
    actionTimeoutMs: config.actionTimeoutMs,
    rateLimitPerMin: config.mcpRateLimitPerMin,
    authFailures,
    version: config.version,
  });

  // ---------- WebSocket upgrades ----------
  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => socket.destroy());
    const pathname = (req.url ?? '/').split('?')[0];
    const ip = clientIp(req, config.trustProxy);
    if (closing) return refuse(socket, 503, 'Service Unavailable');
    if (pathname === '/v1/agent' || pathname === RELAY_PATH) {
      const limitKey = ip ?? 'unknown';
      if (authFailures.blocked(limitKey)) {
        metrics.inc('pc_gateway_host_auth_failures_total', 'Host upgrades rejected', { reason: 'rate_limited' });
        return refuse(socket, 429, 'Too Many Requests');
      }
      const token = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')?.[1]?.trim();
      if (!token) {
        authFailures.fail(limitKey);
        metrics.inc('pc_gateway_host_auth_failures_total', 'Host upgrades rejected', { reason: 'missing' });
        return refuse(socket, 401, 'Unauthorized');
      }
      core.authenticateHost(token).then(
        (auth) => {
          if (!auth) {
            authFailures.fail(limitKey);
            metrics.inc('pc_gateway_host_auth_failures_total', 'Host upgrades rejected', { reason: 'invalid' });
            log.warn({ ip }, 'host token rejected');
            return refuse(socket, 401, 'Unauthorized');
          }
          if (closing || socket.destroyed) return refuse(socket, 503, 'Service Unavailable');
          if (pathname === RELAY_PATH) {
            if (relays.accept(relayWss, auth.hostId, req, socket, head)) return;
            peers.other(req, auth).then(
              (node) => (node ? peers.passUpgrade(node, req, socket, head) : refuse(socket, 404, 'Not Found')),
              () => refuse(socket, 503, 'Service Unavailable'),
            );
            return;
          }
          wss.handleUpgrade(req, socket, head, (ws) => {
            handleHostSocket(ws, auth, ip, {
              core,
              hub,
              coalescer,
              dispatcher,
              peers,
              metrics,
              log,
              heartbeatSec: config.heartbeatSec,
              handshakeTimeoutMs: config.handshakeTimeoutMs,
            });
          });
        },
        (e) => {
          log.error(errInfo(e), 'authenticateHost failed');
          refuse(socket, 503, 'Service Unavailable');
        },
      );
      return;
    }
    if (pathname === '/v1/desktop') {
      if (!desktop) return refuse(socket, 503, 'Service Unavailable');
      const hostId = desktop.hostOf(req);
      const here = () => desktop.handleUpgrade(req, socket, head, ip);
      if (!hostId) return here();
      peers.other(req, { hostId }).then(
        (node) => (node ? peers.passUpgrade(node, req, socket, head) : here()),
        () => refuse(socket, 503, 'Service Unavailable'),
      );
      return;
    }
    refuse(socket, 404, 'Not Found');
  };
  app.server.on('upgrade', onUpgrade);

  let started = false;
  return {
    app,
    hub,
    coalescer,
    dispatcher,
    sweeper,
    maintenance,
    mail,
    metrics,
    desktop,
    config,
    async listen() {
      if (!started) {
        started = true;
        coalescer.start();
        sweeper.start();
        maintenance.start();
        mail.start();
        hub.startPing(config.pingIntervalMs);
        await dispatcher.start();
      }
      const address = await app.listen({ host: config.host, port: config.port, backlog: 8192 });
      log.info({ address, desktop: Boolean(desktop) }, 'gateway listening');
      return address;
    },
    async close() {
      if (closing) return;
      closing = true;
      log.info({ hosts: hub.size }, 'gateway shutting down');
      app.server.off('upgrade', onUpgrade);
      clearInterval(recheckTimer);
      await dispatcher.stop();
      await sweeper.stop();
      await maintenance.stop();
      await mail.stop();
      hub.stopPing();
      const conns = [...hub.all()];
      await hub.closeAll(CLOSE_CODES.GOING_AWAY, 'gateway restarting');
      await coalescer.stop();
      // Let in-flight job updates reach core.
      await Promise.race([
        Promise.allSettled(conns.map((c) => c.chain)),
        new Promise((r) => setTimeout(r, 2000).unref()),
      ]);
      desktop?.close();
      relayWss.close();
      wss.close();
      await app.close();
    },
  };
}
