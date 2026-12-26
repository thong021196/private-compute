/**
 * Host agent connection loop: connects to the gateway (`Authorization: Bearer <host token>`),
 * sends hello (capacity + inventory), heartbeats on the interval from welcome, runs jobs with
 * bounded concurrency, answers agent actions, and reconnects with exponential backoff + jitter.
 * Job updates produced while disconnected are kept (latest per job) and flushed after reconnect.
 */
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import {
  type Action,
  AGENT_FEATURES,
  type BackupListArgs,
  CLOSE_CODES,
  type DesktopConnectArgs,
  decodeGatewayMessage,
  encodeHostMessage,
  type HostMessage,
  type InventoryItem,
  isSystemTool,
  isToolName,
  type JobSpec,
  type JobUpdate,
  SYSTEM_TOOLS,
  type TemplateItem,
  toolSchemas,
  toolTimeoutMs,
  type WithoutVersion,
} from '@pc/protocol';
import WebSocket, { type ClientOptions } from 'ws';
import { Backoff, type BackoffOptions } from './backoff';
import { agentWsUrl } from './config';
import { type Driver, DriverError, errorCodeOf } from './drivers/types';
import { errorMessage, executeJob } from './jobs';
import { type Logger, silentLogger } from './log';
import { openRelay } from './relay';
import { AGENT_VERSION } from './version';

export interface HostAgentOptions {
  server: string;
  hostId: string;
  token: string;
  driver: Driver;
  logger?: Logger;
  agentVersion?: string;
  backoff?: BackoffOptions;
  maxConcurrentJobs?: number;
  actionTimeoutMs?: number;
  handshakeTimeoutMs?: number;
  /** Send inventory with heartbeats at least this often (ms) even if unchanged. */
  inventoryEveryMs?: number;
  /** Re-read capacity + inventory from the hypervisor at most this often (ms) unless a job finished. */
  stateRefreshMs?: number;
  /** Treat the connection as dead after this long without any frame from the gateway. */
  idleTimeoutMs?: number;
  drainTimeoutMs?: number;
  /** Re-send the last progress of long-running jobs this often so core does not consider them stuck. */
  jobKeepaliveMs?: number;
  statusFile?: string | null;
  wsOptions?: ClientOptions;
}

export interface AgentStatus {
  pid: number;
  hostId: string;
  server: string;
  platform: string;
  state: 'connecting' | 'connected' | 'disconnected' | 'stopped';
  connectedSince: string | null;
  lastHeartbeatAt: string | null;
  heartbeatSec: number | null;
  reconnects: number;
  activeJobs: number;
  queuedJobs: number;
  lastError: string | null;
  updatedAt: string;
}

const MAX_BUFFERED = 8 * 1024 * 1024;
const MAX_RELAYS = 500;

export class HostAgent extends EventEmitter {
  private readonly o: Required<Omit<HostAgentOptions, 'logger' | 'backoff' | 'wsOptions' | 'statusFile'>> &
    Pick<HostAgentOptions, 'wsOptions'> & { statusFile: string | null };
  private readonly log: Logger;
  private readonly backoff: Backoff;
  private ws: WebSocket | null = null;
  private stopping = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private handshakeTimer: NodeJS.Timeout | null = null;
  private lastRx = 0;
  private heartbeatSec: number | null = null;
  private heartbeatBusy = false;
  private lastInventoryKey = '';
  private lastInventoryAt = 0;
  /** What the gateway knows of this server's templates, on this connection. */
  private lastTemplatesKey = '';
  private cachedState: {
    at: number;
    cap: Awaited<ReturnType<Driver['capacity']>>;
    inventory: InventoryItem[];
    templates: TemplateItem[] | null;
  } | null = null;
  private stateDirty = true;
  /** Grows with every finished job. */
  private epoch = 0;
  private osDescription: string | null = null;
  private readonly pendingUpdates = new Map<string, WithoutVersion<JobUpdate>>();
  private readonly active = new Map<string, Promise<void>>();
  private readonly queue: JobSpec[] = [];
  private readonly finished = new Map<string, WithoutVersion<JobUpdate>>();
  private readonly lastRunning = new Map<string, WithoutVersion<JobUpdate>>();
  private readonly relays = new Map<string, { close(): void }>();
  private keepaliveTimer: NodeJS.Timeout | null = null;
  private statusState: AgentStatus;
  private statusWrite: Promise<void> = Promise.resolve();

  constructor(opts: HostAgentOptions) {
    super();
    this.o = {
      agentVersion: AGENT_VERSION,
      maxConcurrentJobs: 4,
      actionTimeoutMs: 25_000,
      handshakeTimeoutMs: 15_000,
      inventoryEveryMs: 60_000,
      stateRefreshMs: 30_000,
      idleTimeoutMs: 90_000,
      drainTimeoutMs: 20_000,
      jobKeepaliveMs: 60_000,
      ...opts,
      statusFile: opts.statusFile ?? null,
    };
    this.log = opts.logger ?? silentLogger;
    this.backoff = new Backoff(opts.backoff);
    this.statusState = {
      pid: process.pid,
      hostId: opts.hostId,
      server: opts.server,
      platform: opts.driver.platform,
      state: 'disconnected',
      connectedSince: null,
      lastHeartbeatAt: null,
      heartbeatSec: null,
      reconnects: 0,
      activeJobs: 0,
      queuedJobs: 0,
      lastError: null,
      updatedAt: new Date().toISOString(),
    };
  }

  get status(): AgentStatus {
    return { ...this.statusState, activeJobs: this.active.size, queuedJobs: this.queue.length };
  }

  get connected(): boolean {
    return this.statusState.state === 'connected';
  }

  start(): void {
    this.stopping = false;
    this.connect();
    this.keepaliveTimer = setInterval(() => {
      if (!this.connected) return;
      for (const u of this.lastRunning.values()) this.send(u);
    }, this.o.jobKeepaliveMs);
    this.keepaliveTimer.unref?.();
  }

  // ---------- connection ----------
  private connect(): void {
    if (this.stopping) return;
    this.setStatus({ state: 'connecting' });
    const url = agentWsUrl(this.o.server);
    const ws = new WebSocket(url, {
      headers: { authorization: `Bearer ${this.o.token}`, 'user-agent': `pc-host/${this.o.agentVersion}` },
      handshakeTimeout: this.o.handshakeTimeoutMs,
      maxPayload: 4 * 1024 * 1024,
      perMessageDeflate: false,
      ...this.o.wsOptions,
    });
    this.ws = ws;
    let rejectedStatus: number | null = null;

    ws.on('unexpected-response', (_req, res) => {
      rejectedStatus = res.statusCode ?? 0;
      this.log.error('gateway refused the connection', { status: rejectedStatus });
      this.setStatus({ lastError: `gateway answered HTTP ${rejectedStatus}` });
      res.resume();
      ws.terminate();
    });

    ws.on('open', () => {
      this.lastRx = Date.now();
      this.log.info('connected to gateway', { url });
      this.handshakeTimer = setTimeout(() => {
        this.log.warn('no welcome from gateway, reconnecting');
        ws.terminate();
      }, this.o.handshakeTimeoutMs);
      void this.sendHello();
      this.startIdleWatch();
    });

    ws.on('ping', () => {
      this.lastRx = Date.now();
    });

    ws.on('message', (data, isBinary) => {
      this.lastRx = Date.now();
      if (isBinary) return this.protocolError('binary frame');
      const decoded = decodeGatewayMessage(data as Buffer);
      if (!decoded.ok) return this.protocolError(decoded.error);
      const msg = decoded.msg;
      switch (msg.type) {
        case 'welcome':
          this.onWelcome(msg.heartbeatSec);
          break;
        case 'run_job':
          this.enqueueJob(msg.job);
          break;
        case 'action':
          void this.onAction(msg);
          break;
        case 'ping':
          break;
      }
    });

    ws.on('error', (err) => {
      this.setStatus({ lastError: err.message });
      this.log.warn('connection error', { error: err.message });
    });

    ws.on('close', (code, reason) => {
      if (this.ws === ws) this.ws = null;
      this.clearTimers();
      const wasConnected = this.statusState.state === 'connected';
      this.setStatus({ state: this.stopping ? 'stopped' : 'disconnected', connectedSince: null });
      if (wasConnected) this.emit('disconnected', code);
      this.log.info('disconnected', { code, reason: reason.toString() });
      if (this.stopping) return;
      const delay =
        rejectedStatus === 401 || rejectedStatus === 403 || code === CLOSE_CODES.UNAUTHORIZED
          ? this.backoff.max()
          : this.backoff.next();
      this.statusState.reconnects++;
      this.log.info('reconnecting', { inMs: delay });
      this.reconnectTimer = setTimeout(() => this.connect(), delay);
    });
  }

  private protocolError(error: string) {
    this.log.warn('invalid message from gateway', { error });
    this.ws?.close(CLOSE_CODES.INVALID_MESSAGE, 'invalid message');
  }

  private startIdleWatch() {
    this.idleTimer = setInterval(
      () => {
        if (Date.now() - this.lastRx > this.o.idleTimeoutMs) {
          this.log.warn('gateway silent, reconnecting');
          this.ws?.terminate();
        }
      },
      Math.min(10_000, this.o.idleTimeoutMs / 3),
    );
    this.idleTimer.unref?.();
  }

  private clearTimers() {
    for (const t of [this.heartbeatTimer, this.idleTimer, this.handshakeTimer]) if (t) clearTimeout(t);
    this.heartbeatTimer = this.idleTimer = this.handshakeTimer = null;
  }

  private send(msg: WithoutVersion<HostMessage>): boolean {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    if (ws.bufferedAmount > MAX_BUFFERED) {
      this.log.warn('send buffer full, dropping message', { type: msg.type });
      return false;
    }
    try {
      ws.send(encodeHostMessage(msg));
      return true;
    } catch (e) {
      this.log.error('could not encode message', { type: msg.type, error: (e as Error).message });
      return false;
    }
  }

  private async sendHello() {
    try {
      const [capacity, inventory] = await Promise.all([this.o.driver.capacity(), this.o.driver.inventory()]);
      if (this.osDescription === null) {
        this.osDescription = await this.o.driver.describeOs().catch(() => '');
      }
      this.rememberInventory(inventory);
      this.lastTemplatesKey = '';
      this.send({
        type: 'hello',
        hostId: this.o.hostId,
        agentVersion: this.o.agentVersion,
        ...(this.osDescription ? { os: this.osDescription.slice(0, 200) } : {}),
        features: Object.values(AGENT_FEATURES),
        capacity,
        inventory,
      });
    } catch (e) {
      this.log.error('could not read hypervisor state for hello', { error: errorMessage(e) });
      this.setStatus({ lastError: errorMessage(e) });
      this.ws?.close(CLOSE_CODES.GOING_AWAY, 'hypervisor unavailable');
    }
  }

  private onWelcome(heartbeatSec: number) {
    if (this.handshakeTimer) clearTimeout(this.handshakeTimer);
    this.handshakeTimer = null;
    this.heartbeatSec = heartbeatSec;
    this.backoff.reset();
    this.setStatus({ state: 'connected', connectedSince: new Date().toISOString(), heartbeatSec, lastError: null });
    this.emit('connected');
    // Flush updates produced while offline (terminal states included) in order.
    for (const [jobId, u] of this.pendingUpdates) {
      if (!this.send(u)) break;
      this.pendingUpdates.delete(jobId);
    }
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = setInterval(() => void this.heartbeat(), heartbeatSec * 1000);
  }

  private rememberInventory(inv: InventoryItem[]) {
    this.lastInventoryKey = JSON.stringify(inv);
    this.lastInventoryAt = Date.now();
  }

  async heartbeat(): Promise<void> {
    if (this.heartbeatBusy || !this.connected) return;
    this.heartbeatBusy = true;
    try {
      // CPU every beat; capacity + inventory are cached (each read can spawn PowerShell or hit the PVE API).
      const fresh = !this.stateDirty && this.cachedState && Date.now() - this.cachedState.at < this.o.stateRefreshMs;
      const epoch = this.epoch;
      if (!fresh) this.stateDirty = false; // a job that ends while we read sets it again
      const [cpuPct, state] = await Promise.all([
        this.o.driver.cpuPct(),
        fresh && this.cachedState
          ? Promise.resolve(this.cachedState)
          : Promise.all([
              this.o.driver.capacity(),
              this.o.driver.inventory(),
              this.o.driver.templates().catch((e) => {
                this.log.warn('could not read the templates', { error: errorMessage(e) });
                return null;
              }),
            ]).then(([cap, inventory, templates]) => {
              this.cachedState = { at: Date.now(), cap, inventory, templates };
              return this.cachedState;
            }),
      ]);
      const { cap, inventory, templates } = state;
      const templatesKey = JSON.stringify(templates);
      const includeTemplates = templates !== null && templatesKey !== this.lastTemplatesKey;
      const key = JSON.stringify(inventory);
      // Read before a job changed something: that report would undo the job's result. The next beat has the truth.
      const includeInventory =
        epoch === this.epoch &&
        (key !== this.lastInventoryKey || Date.now() - this.lastInventoryAt > this.o.inventoryEveryMs);
      if (
        this.send({
          type: 'heartbeat',
          cpuPct,
          diskUsedGb: cap.diskUsedGb,
          ...(includeInventory ? { inventory } : {}),
          ...(includeTemplates ? { templates } : {}),
        })
      ) {
        if (includeInventory) this.rememberInventory(inventory);
        if (includeTemplates) this.lastTemplatesKey = templatesKey;
        this.setStatus({ lastHeartbeatAt: new Date().toISOString() });
        this.emit('heartbeat');
      }
    } catch (e) {
      this.stateDirty = true;
      this.log.warn('heartbeat failed', { error: errorMessage(e) });
    } finally {
      this.heartbeatBusy = false;
    }
  }

  // ---------- jobs ----------
  private enqueueJob(job: JobSpec) {
    const done = this.finished.get(job.id);
    if (done) {
      this.emitUpdate(done); // gateway re-dispatched a job we already finished: repeat the outcome
      return;
    }
    if (this.active.has(job.id) || this.queue.some((j) => j.id === job.id)) return;
    this.queue.push(job);
    this.pump();
  }

  private pump() {
    while (!this.stopping && this.active.size < this.o.maxConcurrentJobs && this.queue.length > 0) {
      const job = this.queue.shift() as JobSpec;
      this.log.info('job started', { jobId: job.id, type: job.type });
      const p = executeJob(this.o.driver, job, (u) => {
        const msg = { type: 'job_update' as const, ...u };
        if (u.status === 'running') this.lastRunning.set(job.id, msg);
        else this.lastRunning.delete(job.id);
        if (u.status !== 'running') {
          this.finished.set(job.id, msg);
          if (this.finished.size > 500) this.finished.delete(this.finished.keys().next().value as string);
          this.log.info('job finished', { jobId: job.id, status: u.status, error: u.error });
        }
        this.emitUpdate(msg);
      }).finally(() => {
        this.epoch++;
        this.stateDirty = true; // VMs may have been created, resized or removed
        this.active.delete(job.id);
        this.emit('job', job.id);
        this.pump();
      });
      this.active.set(job.id, p);
    }
  }

  private emitUpdate(u: WithoutVersion<JobUpdate>) {
    if (!this.connected || !this.send(u)) {
      this.pendingUpdates.delete(u.jobId); // keep insertion order = latest
      this.pendingUpdates.set(u.jobId, u);
    }
  }

  // ---------- actions ----------
  private async onAction(msg: Action) {
    const reply = (r: { ok: true; data: unknown } | { ok: false; error: string; errorCode?: string }) =>
      this.send({ type: 'action_result', reqId: msg.reqId, ...r });
    let run: () => Promise<unknown>;
    let limitMs = this.o.actionTimeoutMs;
    if (isSystemTool(msg.tool)) {
      // Gateway-only system tools (never reachable from MCP): read backup archives for the restore browser.
      const parsed = SYSTEM_TOOLS[msg.tool].safeParse(msg.args);
      if (!parsed.success) return reply({ ok: false, error: 'invalid arguments', errorCode: 'INVALID_REQUEST' });
      if (msg.tool === 'desktop_connect') {
        const a = parsed.data as DesktopConnectArgs;
        run = () => this.connectDesktop(msg.machineRef, a);
      } else {
        const a = parsed.data as BackupListArgs;
        run = () => this.o.driver.listBackupFiles(msg.machineRef, { location: a.location, path: a.path });
      }
    } else {
      if (!isToolName(msg.tool))
        return reply({ ok: false, error: `unknown tool ${msg.tool}`, errorCode: 'UNSUPPORTED' });
      const tool = msg.tool;
      const parsed = toolSchemas[tool].safeParse(msg.args);
      if (!parsed.success) return reply({ ok: false, error: 'invalid arguments', errorCode: 'INVALID_REQUEST' });
      limitMs = toolTimeoutMs(tool, parsed.data, limitMs);
      run = () => this.o.driver.action(msg.machineRef, tool, parsed.data as Record<string, unknown>);
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      const data = await Promise.race([
        run(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new DriverError('TIMEOUT', 'action timed out')), limitMs);
        }),
      ]);
      reply({ ok: true, data });
    } catch (e) {
      reply({ ok: false, error: errorMessage(e), errorCode: errorCodeOf(e) });
    } finally {
      clearTimeout(timer);
    }
  }

  /** Opens the computer's screen towards the gateway (see relay.ts). The address always comes from the driver. */
  private async connectDesktop(ref: string, a: DesktopConnectArgs): Promise<{ connected: true }> {
    if (this.relays.size >= MAX_RELAYS) throw new DriverError('BACKEND', 'too many open screens on this server');
    const target = await this.o.driver.desktopTarget(ref);
    const relay = await openRelay({
      server: this.o.server,
      token: this.o.token,
      relayId: a.relayId,
      target,
      wsOptions: this.o.wsOptions,
      onClose: () => this.relays.delete(a.relayId),
    });
    this.relays.set(a.relayId, relay);
    this.log.info('screen opened', { machineRef: ref, service: a.service, open: this.relays.size });
    return { connected: true };
  }

  // ---------- status / shutdown ----------
  private setStatus(patch: Partial<AgentStatus>) {
    Object.assign(this.statusState, patch, { updatedAt: new Date().toISOString() });
    const file = this.o.statusFile;
    if (!file) return;
    const snapshot = JSON.stringify(this.status);
    this.statusWrite = this.statusWrite
      .then(() => fs.writeFile(file, snapshot, { mode: 0o600 }))
      .catch(() => undefined);
  }

  /** Graceful shutdown: stop taking work, let running jobs finish (bounded), then close. */
  async stop(): Promise<void> {
    this.stopping = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
    this.queue.length = 0;
    for (const r of this.relays.values()) r.close();
    if (this.active.size > 0) {
      this.log.info('waiting for running jobs', { count: this.active.size });
      await Promise.race([
        Promise.allSettled([...this.active.values()]),
        new Promise((r) => setTimeout(r, this.o.drainTimeoutMs).unref?.()),
      ]);
    }
    const ws = this.ws;
    this.clearTimers();
    if (ws && ws.readyState !== WebSocket.CLOSED) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(() => {
          ws.terminate();
          resolve();
        }, 2000);
        ws.once('close', () => {
          clearTimeout(t);
          resolve();
        });
        if (ws.readyState === WebSocket.OPEN) ws.close(CLOSE_CODES.GOING_AWAY, 'agent shutting down');
        else ws.terminate();
      });
    }
    this.setStatus({ state: 'stopped' });
    await this.statusWrite;
    await this.o.driver.close?.();
  }
}
