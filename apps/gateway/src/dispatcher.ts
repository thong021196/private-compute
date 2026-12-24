/**
 * Job dispatch: when a host says hello, when Postgres notifies `pc_jobs`, and on a fallback poll
 * (one query for all connected hosts), queued jobs are claimed with claimJobsForHost
 * (FOR UPDATE SKIP LOCKED in core) and sent as `run_job`. Dispatch is serialised per host.
 */
import { AGENT_FEATURES, jobTypeSchema, RESTORE_JOB_TYPES } from '@pc/protocol';
import type { CoreAdapter, JobListener } from './core-adapter';
import type { Hub } from './hub';
import { errInfo, type Log } from './log';
import type { Metrics } from './metrics';

export class JobDispatcher {
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly again = new Set<string>();
  private pollTimer: NodeJS.Timeout | null = null;
  private listener: JobListener | null = null;
  private relistenTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private polling: Promise<void> | null = null;
  listening = false;

  constructor(
    private readonly core: CoreAdapter,
    private readonly hub: Hub,
    private readonly opts: {
      pollIntervalMs: number;
      maxJobsPerClaim: number;
      log: Log;
      metrics: Metrics;
      /** Rights to open screens changed (channel pc_desktop). */
      onDesktopNotice?: (payload: string) => void;
    },
  ) {}

  async start(): Promise<void> {
    this.stopped = false;
    await this.listen();
    this.pollTimer = setInterval(() => void this.poll(), this.opts.pollIntervalMs);
    this.pollTimer.unref();
  }

  private async listen(): Promise<void> {
    if (this.stopped) return;
    try {
      this.listener = await this.core.listenJobs(
        (hostId) => {
          this.opts.metrics.inc('pc_gateway_job_notifications_total', 'pc_jobs notifications received');
          if (hostId) {
            if (this.hub.get(hostId)?.ready) void this.dispatch(hostId);
          } else void this.poll();
        },
        (err) => {
          this.listening = false;
          this.listener = null;
          this.opts.log.warn(errInfo(err), 'LISTEN pc_jobs connection lost, retrying');
          this.scheduleRelisten();
        },
        (payload) => this.opts.onDesktopNotice?.(payload),
      );
      this.listening = true;
    } catch (e) {
      this.listening = false;
      this.opts.log.warn(errInfo(e), 'LISTEN pc_jobs failed, relying on polling');
      this.scheduleRelisten();
    }
  }

  private scheduleRelisten() {
    if (this.stopped || this.relistenTimer) return;
    this.relistenTimer = setTimeout(() => {
      this.relistenTimer = null;
      void this.listen();
    }, 5000);
    this.relistenTimer.unref();
  }

  /** Claims and sends queued jobs for one host. Calls while a dispatch runs are coalesced. */
  dispatch(hostId: string): Promise<void> {
    const running = this.inFlight.get(hostId);
    if (running) {
      this.again.add(hostId);
      return running;
    }
    const p = this.run(hostId).finally(() => {
      this.inFlight.delete(hostId);
      if (this.again.delete(hostId) && !this.stopped) void this.dispatch(hostId);
    });
    this.inFlight.set(hostId, p);
    return p;
  }

  private async run(hostId: string): Promise<void> {
    for (let round = 0; round < 20 && !this.stopped; round++) {
      const conn = this.hub.get(hostId);
      if (!conn?.ready || !conn.open) return;
      let jobs: Awaited<ReturnType<CoreAdapter['claimJobsForHost']>>;
      try {
        jobs = await this.core.claimJobsForHost(hostId, this.opts.maxJobsPerClaim);
      } catch (e) {
        this.opts.log.error({ ...errInfo(e), hostId }, 'claimJobsForHost failed');
        return;
      }
      for (const job of jobs) {
        const type = jobTypeSchema.safeParse(job.type);
        const payload = { ...job.payload };
        if (!payload.externalRef && job.machineId && job.type !== 'create_vm') {
          const loc = await this.core.locateMachine(conn.orgId, job.machineId).catch(() => null);
          if (loc?.externalRef) payload.externalRef = loc.externalRef;
        }
        const live = this.hub.get(hostId);
        // Restore jobs go only to agents that announced the capability; older agents would drop the frame.
        const needsRestore = (RESTORE_JOB_TYPES as readonly string[]).includes(job.type);
        if (type.success && needsRestore && !conn.features.has(AGENT_FEATURES.restore)) {
          this.opts.log.warn({ hostId, jobId: job.id, type: job.type }, 'host agent too old for restore jobs');
          await this.core
            .updateJobFromHost(hostId, {
              jobId: job.id,
              status: 'failed',
              progress: 0,
              step: 'queued',
              error: 'The server agent is too old for restores; update pc-host on this server.',
              errorCode: 'UNSUPPORTED',
            })
            .catch((e) => this.opts.log.error({ ...errInfo(e), jobId: job.id }, 'could not fail unsupported job'));
          continue;
        }
        const sent =
          type.success &&
          live === conn &&
          conn.send(
            { type: 'run_job', job: { id: job.id, type: type.data, machineId: job.machineId, payload } },
            this.opts.metrics,
          );
        if (sent) {
          this.opts.metrics.inc('pc_gateway_jobs_dispatched_total', 'Jobs sent to host agents', { type: job.type });
          this.opts.log.info({ hostId, jobId: job.id, type: job.type }, 'job dispatched');
        } else {
          const error = type.success
            ? 'The server disconnected before the job could be sent. Try again.'
            : `Unsupported job type ${job.type}`;
          this.opts.log.warn({ hostId, jobId: job.id }, 'job could not be sent');
          await this.core
            .updateJobFromHost(hostId, {
              jobId: job.id,
              status: 'failed',
              progress: 0,
              step: 'queued',
              error,
              errorCode: type.success ? 'HOST_OFFLINE' : 'UNSUPPORTED',
            })
            .catch((e) => this.opts.log.error({ ...errInfo(e), jobId: job.id }, 'could not fail undeliverable job'));
        }
      }
      if (jobs.length < this.opts.maxJobsPerClaim) return;
    }
  }

  /** Fallback: one query finds which connected hosts have queued work. */
  poll(): Promise<void> {
    if (this.polling) return this.polling;
    this.polling = (async () => {
      const ids = this.hub.readyHostIds();
      if (ids.length === 0) return;
      try {
        const withJobs = await this.core.hostsWithQueuedJobs(ids);
        await Promise.all(withJobs.map((id) => this.dispatch(id)));
      } catch (e) {
        this.opts.log.error(errInfo(e), 'job poll failed');
      }
    })().finally(() => {
      this.polling = null;
    });
    return this.polling;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.relistenTimer) clearTimeout(this.relistenTimer);
    this.pollTimer = this.relistenTimer = null;
    await this.listener?.close().catch(() => undefined);
    this.listener = null;
    this.listening = false;
    await Promise.allSettled([...this.inFlight.values(), this.polling]);
  }
}
