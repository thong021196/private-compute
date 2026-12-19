/**
 * Heartbeat coalescing: the latest beat per host is kept in memory and all of them are written
 * with ONE batched core call every flush interval (SPEC §8). A failed flush re-queues its beats
 * (unless a newer beat for the same host arrived meanwhile) so nothing is lost on a DB blip.
 */
import type { Beat } from './core-adapter';
import { errInfo, type Log } from './log';
import type { Metrics } from './metrics';

export interface CoalescerStats {
  flushes: number;
  failures: number;
  beatsWritten: number;
  lastBatchSize: number;
  lastFlushMs: number;
  maxFlushMs: number;
  /** receive → committed lag of the oldest beat in the last batch. */
  lastMaxLagMs: number;
  maxLagMs: number;
}

export class HeartbeatCoalescer {
  private pending = new Map<string, Beat>();
  private timer: NodeJS.Timeout | null = null;
  private flushing: Promise<void> | null = null;
  readonly stats: CoalescerStats = {
    flushes: 0,
    failures: 0,
    beatsWritten: 0,
    lastBatchSize: 0,
    lastFlushMs: 0,
    maxFlushMs: 0,
    lastMaxLagMs: 0,
    maxLagMs: 0,
  };

  constructor(
    private readonly write: (beats: Beat[]) => Promise<void>,
    private readonly opts: { intervalMs: number; log: Log; metrics: Metrics },
  ) {}

  get size(): number {
    return this.pending.size;
  }

  add(beat: Beat): void {
    const prev = this.pending.get(beat.hostId);
    // Keep the inventory from an earlier beat in the same window if the newer one has none.
    if (prev?.vms && !beat.vms) this.pending.set(beat.hostId, { ...beat, vms: prev.vms });
    else this.pending.set(beat.hostId, beat);
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.flush(), this.opts.intervalMs);
    this.timer.unref();
  }

  /** Flushes now; concurrent calls share the in-flight flush. */
  flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    if (this.pending.size === 0) return Promise.resolve();
    const batch = this.pending;
    this.pending = new Map();
    this.flushing = this.writeBatch(batch).finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  private async writeBatch(batch: Map<string, Beat>): Promise<void> {
    const beats = [...batch.values()];
    const started = Date.now();
    try {
      await this.write(beats);
      const done = Date.now();
      let oldest = done;
      for (const b of beats) if (b.at.getTime() < oldest) oldest = b.at.getTime();
      const s = this.stats;
      s.flushes++;
      s.beatsWritten += beats.length;
      s.lastBatchSize = beats.length;
      s.lastFlushMs = done - started;
      s.maxFlushMs = Math.max(s.maxFlushMs, s.lastFlushMs);
      s.lastMaxLagMs = done - oldest;
      s.maxLagMs = Math.max(s.maxLagMs, s.lastMaxLagMs);
      const m = this.opts.metrics;
      m.inc('pc_gateway_heartbeat_flushes_total', 'Batched heartbeat writes');
      m.inc('pc_gateway_heartbeats_written_total', 'Heartbeats written to the database', {}, beats.length);
      m.set('pc_gateway_heartbeat_flush_seconds', 'Duration of the last batched heartbeat write', s.lastFlushMs / 1000);
      m.set('pc_gateway_heartbeat_flush_batch_size', 'Beats in the last batched write', beats.length);
      m.set(
        'pc_gateway_heartbeat_lag_seconds',
        'Receive→commit lag of the oldest beat in the last batch',
        s.lastMaxLagMs / 1000,
      );
      m.set(
        'pc_gateway_heartbeat_flush_max_seconds',
        'Longest batched heartbeat write since start',
        s.maxFlushMs / 1000,
      );
      m.set(
        'pc_gateway_heartbeat_lag_max_seconds',
        'Largest receive→commit heartbeat lag since start',
        s.maxLagMs / 1000,
      );
    } catch (e) {
      this.stats.failures++;
      this.opts.metrics.inc('pc_gateway_heartbeat_flush_failures_total', 'Failed batched heartbeat writes');
      this.opts.log.error({ ...errInfo(e), beats: beats.length }, 'heartbeat flush failed, will retry');
      for (const b of beats) if (!this.pending.has(b.hostId)) this.pending.set(b.hostId, b);
    }
  }

  /** Stops the timer and writes whatever is pending (graceful shutdown). */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.flushing) await this.flushing;
    await this.flush();
  }
}
