/**
 * Nightly backup schedule (policy `backup.schedule`): daily at 23:00, or twice a day at 11:00 and 23:00, in each
 * organisation's timezone. The gateway's maintenance loop calls `runScheduledBackups` every few minutes; a slot is
 * started at most once per organisation (`backup_runs` primary key), within 6 hours of its time (a gateway that was
 * down longer does not start a stale run). Only machines on online servers are included, and the spend cap
 * (billing.onCap = stop_new_backups) holds back backups that would go to the Private Compute cloud.
 */
import { sql } from 'drizzle-orm';
import type { Db } from '../db';
import { newId } from '../ids';
import { readPolicies } from '../lib/policies';
import { rows } from '../lib/sql';
import { dbTx } from '../lib/tx';
import { writeAudit } from './audit';
import { splitBackupsForCap } from './billing';
import { createJobs } from './machines';

export const SCHEDULE_HOURS: Record<'daily_2300' | 'twice_daily', number[]> = {
  daily_2300: [23],
  twice_daily: [11, 23],
};
const CATCH_UP_MINUTES = 6 * 60;

interface LocalTime {
  date: string; // YYYY-MM-DD
  minutes: number; // since local midnight
}

function localTime(now: Date, timeZone: string): LocalTime {
  let parts: Record<string, string>;
  try {
    parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      })
        .formatToParts(now)
        .map((p) => [p.type, p.value]),
    );
  } catch {
    return localTime(now, 'UTC');
  }
  return { date: `${parts.year}-${parts.month}-${parts.day}`, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

const prevDate = (d: string) => {
  const t = new Date(`${d}T12:00:00Z`);
  t.setUTCDate(t.getUTCDate() - 1);
  return t.toISOString().slice(0, 10);
};

/** The most recent slot at or before `now` (local), e.g. "2026-12-18T23:00", and how many minutes ago it was. */
export function dueSlot(
  now: Date,
  timeZone: string,
  schedule: 'daily_2300' | 'twice_daily',
): { slot: string; minutesAgo: number } {
  const lt = localTime(now, timeZone);
  const hours = [...(SCHEDULE_HOURS[schedule] ?? [23])].sort((a, b) => b - a);
  for (const h of hours) {
    if (lt.minutes >= h * 60)
      return { slot: `${lt.date}T${String(h).padStart(2, '0')}:00`, minutesAgo: lt.minutes - h * 60 };
  }
  const last = hours[0] ?? 23;
  return {
    slot: `${prevDate(lt.date)}T${String(last).padStart(2, '0')}:00`,
    minutesAgo: lt.minutes + 1440 - last * 60,
  };
}

export interface ScheduleReport {
  orgs: number;
  started: number;
  jobs: number;
  skippedForCap: number;
}

/** Starts due scheduled backups for every organisation. Safe to call concurrently (one winner per slot). */
export async function runScheduledBackups(db: Db, now = new Date()): Promise<ScheduleReport> {
  const orgRows = await rows<{ id: string; name: string; timezone: string; settings: unknown }>(
    db,
    sql`select id, name, timezone, settings from orgs where deleted_at is null`,
  );
  const report: ScheduleReport = { orgs: orgRows.length, started: 0, jobs: 0, skippedForCap: 0 };
  for (const o of orgRows) {
    const policies = readPolicies(o.settings, o.id);
    const { slot, minutesAgo } = dueSlot(now, o.timezone, policies.backup.schedule);
    if (minutesAgo > CATCH_UP_MINUTES) continue;
    await dbTx(db, async (tx) => {
      const won = await rows<{ orgId: string }>(
        tx,
        sql`insert into backup_runs (org_id, slot) values (${o.id}, ${slot}) on conflict do nothing returning org_id as "orgId"`,
      );
      if (won.length === 0) return;
      report.started++;
      const ms = await rows<{
        id: string;
        name: string;
        hostId: string;
        externalRef: string | null;
        backupMode: string;
      }>(
        tx,
        sql`select m.id, m.name, m.host_id as "hostId", m.external_ref as "externalRef", m.backup_mode as "backupMode"
            from machines m join hosts h on h.id = m.host_id
            where m.org_id = ${o.id} and m.kind <> 'physical' and m.status in ('running', 'stopped')
              and m.backup_mode in ('cloud', 'local') and h.status = 'online'
            order by m.created_at`,
      );
      const split = await splitBackupsForCap(tx, o.id, policies, ms, now);
      const eligible = split.allowed;
      report.skippedForCap += split.blocked.length;
      if (eligible.length > 0) {
        const immutableUntil = new Date(now.getTime() + policies.backup.immutableDays * 86_400_000);
        const backupIds = eligible.map(() => newId('bak'));
        await tx.execute(
          sql`insert into backups (id, org_id, machine_id, offsite, immutable_until, status) values ${sql.join(
            eligible.map(
              (m, i) =>
                sql`(${backupIds[i]}, ${o.id}, ${m.id}, ${m.backupMode === 'cloud'}, ${immutableUntil}, 'running')`,
            ),
            sql`, `,
          )}`,
        );
        const batchId = newId('bat');
        const jobIds = await createJobs(
          tx,
          eligible.map((m, i) => ({
            orgId: o.id,
            hostId: m.hostId,
            machineId: m.id,
            batchId,
            type: 'backup' as const,
            payload: {
              machineId: m.id,
              externalRef: m.externalRef,
              backupId: backupIds[i],
              offsite: m.backupMode === 'cloud',
              immutableDays: policies.backup.immutableDays,
              scheduled: slot,
            },
            createdBy: null,
          })),
        );
        report.jobs += jobIds.length;
      }
      await tx.execute(
        sql`update backup_runs set machines = ${eligible.length}, skipped_for_cap = ${split.blocked.length}
            where org_id = ${o.id} and slot = ${slot}`,
      );
      if (eligible.length > 0 || split.blocked.length > 0) {
        await writeAudit(tx, [
          {
            orgId: o.id,
            actorType: 'system',
            actorId: null,
            actorLabel: 'system',
            action: 'backup.run',
            targetType: 'org',
            targetId: o.id,
            targetLabel: o.name,
            result: split.blocked.length > 0 ? 'warn' : 'ok',
            meta: {
              scheduled: true,
              slot,
              count: eligible.length,
              ...(split.blocked.length ? { skippedForCap: split.blocked.length, reason: 'spend_cap_reached' } : {}),
            },
          },
        ]);
      }
    });
  }
  return report;
}
