/**
 * Offline sweeper: every interval, hosts silent for longer than `offlineAfterMs` are marked
 * offline by core and a `host.offline` audit event is written for each.
 */
import type { CoreAdapter, HostAuth } from './core-adapter';
import { errInfo, type Log } from './log';
import type { Metrics } from './metrics';

export class OfflineSweeper {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<HostAuth[]> | null = null;

  constructor(
    private readonly core: CoreAdapter,
    private readonly opts: {
      intervalMs: number;
      offlineAfterMs: number;
      staleJobMs?: number;
      log: Log;
      metrics: Metrics;
    },
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.sweep(), this.opts.intervalMs);
    this.timer.unref();
  }

  sweep(): Promise<HostAuth[]> {
    if (this.running) return this.running;
    this.running = (async () => {
      try {
        const stale = await this.core.markStaleHostsOffline(this.opts.offlineAfterMs);
        for (const h of stale) {
          this.opts.log.warn({ hostId: h.hostId, orgId: h.orgId }, 'host offline (no heartbeat)');
          await this.core
            .auditHostOffline(h)
            .catch((e) => this.opts.log.error({ ...errInfo(e), hostId: h.hostId }, 'audit host.offline failed'));
        }
        if (stale.length)
          this.opts.metrics.inc(
            'pc_gateway_hosts_marked_offline_total',
            'Hosts marked offline by the sweeper',
            {},
            stale.length,
          );
        if (this.opts.staleJobMs) {
          const requeued = await this.core.requeueStaleJobs(this.opts.staleJobMs).catch((e) => {
            this.opts.log.error(errInfo(e), 'requeueStaleJobs failed');
            return 0;
          });
          if (requeued) {
            this.opts.log.warn({ requeued }, 're-queued jobs that stopped reporting progress');
            this.opts.metrics.inc(
              'pc_gateway_jobs_requeued_total',
              'Stuck jobs re-queued by the sweeper',
              {},
              requeued,
            );
          }
        }
        return stale;
      } catch (e) {
        this.opts.log.error(errInfo(e), 'offline sweep failed');
        return [];
      } finally {
        this.running = null;
      }
    })();
    return this.running;
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.running) await this.running;
  }
}
