/**
 * Periodic housekeeping (default every 10 minutes):
 *  - machines.purgeScheduledDeletions — machines of offboarded members after the 30-day grace
 *    period (creates delete jobs, which the dispatcher then sends to the hosts);
 *  - auth.purgeExpired — expired sessions, email codes, passkey challenges, rate-limit windows.
 * Guarded twice: one run at a time in this process, and a PostgreSQL advisory lock so only one
 * gateway replica runs it at a time.
 */

import type { ComputerBackupStore } from './computer-backups';
import { type CoreAdapter, MAIL_LOCK, MAINTENANCE_LOCK, type MailReport, type MailTransport } from './core-adapter';
import { errInfo, type Log } from './log';
import type { Metrics } from './metrics';

export interface MaintenanceResult {
  ran: boolean;
  purgedMachines: number;
  errors: number;
  /** Backup jobs started by the nightly schedule in this pass. */
  scheduledBackups?: number;
}

export class Maintenance {
  private timer: NodeJS.Timeout | null = null;
  private firstRun: NodeJS.Timeout | null = null;
  private running: Promise<MaintenanceResult> | null = null;

  constructor(
    private readonly core: CoreAdapter,
    private readonly opts: {
      intervalMs: number;
      initialDelayMs?: number;
      computerBackups?: ComputerBackupStore | null;
      log: Log;
      metrics: Metrics;
    },
  ) {}

  start(): void {
    if (this.timer) return;
    this.firstRun = setTimeout(() => void this.run(), this.opts.initialDelayMs ?? 30_000);
    this.firstRun.unref();
    this.timer = setInterval(() => void this.run(), this.opts.intervalMs);
    this.timer.unref();
  }

  /** Runs one maintenance pass (concurrent calls share the pass in progress). */
  run(): Promise<MaintenanceResult> {
    if (this.running) return this.running;
    this.running = this.pass().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async pass(): Promise<MaintenanceResult> {
    const { log, metrics } = this.opts;
    const result: MaintenanceResult = { ran: false, purgedMachines: 0, errors: 0 };
    try {
      const ran = await this.core.withAdvisoryLock(MAINTENANCE_LOCK, async () => {
        try {
          const { machineIds } = await this.core.purgeScheduledDeletions();
          result.purgedMachines = machineIds.length;
          if (machineIds.length) {
            log.info(
              { machines: machineIds.length },
              'scheduled machine deletions started (offboarding grace period over)',
            );
            metrics.inc(
              'pc_gateway_machines_purged_total',
              'Machines deleted after the offboarding grace period',
              {},
              machineIds.length,
            );
          }
        } catch (e) {
          result.errors++;
          log.error(errInfo(e), 'purgeScheduledDeletions failed');
        }
        try {
          await this.core.purgeExpired();
        } catch (e) {
          result.errors++;
          log.error(errInfo(e), 'purgeExpired failed');
        }
        if (this.core.runBackupSchedule) {
          try {
            const r = await this.core.runBackupSchedule();
            result.scheduledBackups = r.jobs;
            if (r.started) log.info(r, 'scheduled backups started');
            if (r.jobs)
              metrics.inc('pc_gateway_scheduled_backups_total', 'Backup jobs started by the schedule', {}, r.jobs);
          } catch (e) {
            result.errors++;
            log.error(errInfo(e), 'runBackupSchedule failed');
          }
        }
      });
      if (this.core.computerBackups && ran) {
        try {
          const { jobs } = await this.core.computerBackups.start();
          if (jobs) log.info({ jobs }, 'file backups of added computers started');
        } catch (e) {
          result.errors++;
          log.error(errInfo(e), 'starting file backups failed');
        }
        void this.opts.computerBackups?.tidy(); // may take long
      }
      result.ran = ran;
      metrics.inc('pc_gateway_maintenance_runs_total', 'Maintenance passes', {
        result: !ran ? 'skipped' : result.errors ? 'error' : 'ok',
      });
    } catch (e) {
      result.errors++;
      log.error(errInfo(e), 'maintenance failed');
    }
    return result;
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    if (this.firstRun) clearTimeout(this.firstRun);
    this.timer = this.firstRun = null;
    if (this.running) await this.running;
  }
}

export interface MailRunResult {
  ran: boolean;
  report: MailReport | null;
  error: boolean;
}

/**
 * Outgoing email: every ~2 s (people wait for sign-in codes), due outbox rows are sent through SMTP (core's deliverOutbox claims rows with
 * SKIP LOCKED + a lease, so it is safe anywhere; an advisory lock additionally keeps one sender per cluster).
 * Without SMTP_URL nothing runs and mail stays queued in the outbox.
 */
export class OutboxDelivery {
  private timer: NodeJS.Timeout | null = null;
  private started = false;
  private running: Promise<MailRunResult> | null = null;

  constructor(
    private readonly core: CoreAdapter,
    private readonly opts: { transport: MailTransport | null; intervalMs: number; log: Log; metrics: Metrics },
  ) {}

  get enabled(): boolean {
    return this.opts.transport !== null;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    if (!this.opts.transport) {
      this.opts.log.info({}, 'SMTP_URL is not set: email delivery is off, messages stay in the outbox');
      return;
    }
    this.timer = setInterval(() => void this.run(), this.opts.intervalMs);
    this.timer.unref();
  }

  run(): Promise<MailRunResult> {
    if (this.running) return this.running;
    this.running = this.pass().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async pass(): Promise<MailRunResult> {
    const transport = this.opts.transport;
    if (!transport) return { ran: false, report: null, error: false };
    const { log, metrics } = this.opts;
    let report: MailReport | null = null;
    try {
      const ran = await this.core.withAdvisoryLock(MAIL_LOCK, async () => {
        report = await this.core.deliverOutbox(transport);
      });
      const r = report as MailReport | null;
      if (r) {
        if (r.sent) metrics.inc('pc_gateway_mail_sent_total', 'Emails accepted by the SMTP server', {}, r.sent);
        if (r.retried) metrics.inc('pc_gateway_mail_retried_total', 'Emails scheduled for retry', {}, r.retried);
        if (r.failed) metrics.inc('pc_gateway_mail_failed_total', 'Emails dead-lettered', {}, r.failed);
        if (r.claimed) log.info({ ...r }, 'outbox delivery');
      }
      return { ran, report: r, error: false };
    } catch (e) {
      metrics.inc('pc_gateway_mail_errors_total', 'Outbox delivery passes that failed');
      log.error(errInfo(e), 'outbox delivery failed');
      return { ran: true, report: null, error: true };
    }
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.running) await this.running;
  }
}
