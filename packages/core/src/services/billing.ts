/**
 * Spend cap for Private Compute cloud usage (Settings › Billing, owner only).
 *
 * - Policy `billing.cloudCapVnd` (null = no cap) and `billing.onCap` ('notify' | 'stop_new_backups').
 * - The month's estimated cloud spend = stored off-site backup GB × unit price + cloud failover hours × unit price.
 *   Unit prices are NOT part of this release (the UI shows [PRICE] placeholders): they come from the operator's
 *   environment (PRICE_CLOUD_BACKUP_VND_PER_GB, PRICE_CLOUD_FAILOVER_VND_PER_HOUR). Without them the estimate is
 *   null, nothing is blocked and no alert is sent — we never invent a price.
 * - Owners get one email per month at 50 %, 80 % and 100 % (billing_alerts keeps what was sent).
 * - 'stop_new_backups': new backups that would go to the Private Compute cloud are not started (backupNow refuses
 *   them, the nightly schedule skips them); local copies keep running so machines stay protected on site.
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { BillingService, CloudCapDto, CloudSpendDto, Ctx, OrgPolicies } from '../contracts';
import type { Db } from '../db';
import { AppError } from '../errors';
import { env } from '../lib/env';
import { parse } from '../lib/errors';
import { MAIL_FOOTER, type MailContent, mailLang, queueEmail, renderHtml } from '../lib/mail';
import { applyPolicyPatch, diffKeys, MAX_CLOUD_CAP_VND, readPolicies } from '../lib/policies';
import { orgOf, requireRole } from '../lib/rbac';
import { arr, one, rows } from '../lib/sql';
import { inTx } from '../lib/tx';
import { recordAudit, writeAudit } from './audit';

export const CAP_THRESHOLDS = [50, 80, 100] as const;
export const PRICE_ENV = {
  backupGb: 'PRICE_CLOUD_BACKUP_VND_PER_GB',
  failoverHour: 'PRICE_CLOUD_FAILOVER_VND_PER_HOUR',
} as const;

export interface CloudPrices {
  /** VND per GB stored off-site per month. */
  backupGb: number;
  /** VND per machine-hour of cloud failover. */
  failoverHour: number;
}

let priceOverride: CloudPrices | null | undefined;

/** Tests (and an operator console later) can inject prices; `undefined` goes back to the environment. */
export function setCloudPrices(p: CloudPrices | null | undefined): void {
  priceOverride = p;
}

/** Configured unit prices, or null while prices are placeholders. */
export function cloudPrices(): CloudPrices | null {
  if (priceOverride !== undefined) return priceOverride;
  const num = (name: string) => {
    const raw = process.env[name];
    if (raw === undefined || raw.trim() === '') return null;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : null;
  };
  const backupGb = num(PRICE_ENV.backupGb);
  const failoverHour = num(PRICE_ENV.failoverHour);
  return backupGb === null || failoverHour === null ? null : { backupGb, failoverHour };
}

function monthOf(now: Date) {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  const period = `${start.getUTCFullYear()}-${String(start.getUTCMonth() + 1).padStart(2, '0')}`;
  return { start, end, period };
}

/** The month's cloud usage and (when prices are configured) its estimated cost. */
export async function estimateCloudSpend(db: Db, orgId: string, now = new Date()): Promise<CloudSpendDto> {
  const { start, end, period } = monthOf(now);
  const r = await one<{ bytes: string | null }>(
    db,
    sql`select coalesce(sum(b.size_bytes), 0)::text as bytes from (
          select distinct on (machine_id) size_bytes from backups
          where org_id = ${orgId} and offsite and status in ('ok', 'verified')
          order by machine_id, started_at desc) b`,
  );
  const cloudBackupGb = Math.round((Number(r?.bytes ?? 0) / 1e9) * 10) / 10;
  // Cloud failover is not metered in this release (always 0 hours, see docs/progress/core.md).
  const failoverHours = 0;
  const prices = cloudPrices();
  return {
    periodStart: start.toISOString(),
    periodEnd: end.toISOString(),
    period,
    cloudBackupGb,
    failoverHours,
    estimatedVnd: prices ? Math.round(cloudBackupGb * prices.backupGb + failoverHours * prices.failoverHour) : null,
    priced: prices !== null,
  };
}

export interface CapState {
  spend: CloudSpendDto;
  usedPct: number | null;
  /** The estimate has reached the cap. */
  reached: boolean;
  /** New cloud backups are refused (reached + onCap = stop_new_backups). */
  blocking: boolean;
}

export function capFromPolicies(p: OrgPolicies): NonNullable<OrgPolicies['billing']> {
  return p.billing ?? { cloudCapVnd: null, onCap: 'notify' };
}

export async function capState(db: Db, orgId: string, policies: OrgPolicies, now = new Date()): Promise<CapState> {
  const cap = capFromPolicies(policies);
  const spend = await estimateCloudSpend(db, orgId, now);
  if (cap.cloudCapVnd === null || spend.estimatedVnd === null)
    return { spend, usedPct: null, reached: false, blocking: false };
  const usedPct =
    cap.cloudCapVnd === 0
      ? spend.estimatedVnd > 0
        ? 100
        : 0
      : Math.round((spend.estimatedVnd / cap.cloudCapVnd) * 1000) / 10;
  const reached = spend.estimatedVnd >= cap.cloudCapVnd;
  return { spend, usedPct, reached, blocking: reached && cap.onCap === 'stop_new_backups' };
}

/**
 * Splits machines about to be backed up into those allowed and those refused by the cap. Only backups that go to
 * the Private Compute cloud are refused; local-only machines and companies using their own S3 are never affected.
 */
export async function splitBackupsForCap<T extends { backupMode: string }>(
  db: Db,
  orgId: string,
  policies: OrgPolicies,
  machines: T[],
  now = new Date(),
): Promise<{ allowed: T[]; blocked: T[]; state: CapState | null }> {
  const cap = capFromPolicies(policies);
  if (cap.cloudCapVnd === null || cap.onCap !== 'stop_new_backups' || policies.backup.offsite !== 'pc_cloud') {
    return { allowed: machines, blocked: [], state: null };
  }
  const cloud = machines.filter((m) => m.backupMode === 'cloud');
  if (cloud.length === 0) return { allowed: machines, blocked: [], state: null };
  const state = await capState(db, orgId, policies, now);
  if (!state.blocking) return { allowed: machines, blocked: [], state };
  return { allowed: machines.filter((m) => m.backupMode !== 'cloud'), blocked: cloud, state };
}

const fmtVnd = (lang: 'en' | 'vi', n: number) =>
  `${new Intl.NumberFormat(lang === 'en' ? 'en-US' : 'vi-VN').format(n)} VND`;

/** Owner email for a crossed threshold. */
export function capAlertMail(
  l: string,
  p: { orgName: string; threshold: number; estimatedVnd: number; capVnd: number; stops: boolean; url: string },
): MailContent {
  const lang = mailLang(l);
  const est = fmtVnd(lang, p.estimatedVnd);
  const cap = fmtVnd(lang, p.capVnd);
  const reached = p.threshold >= 100;
  const subject =
    lang === 'en'
      ? reached
        ? `${p.orgName}: cloud spending cap reached`
        : `${p.orgName}: ${p.threshold}% of the cloud spending cap used`
      : reached
        ? `${p.orgName}: đã chạm hạn mức chi cho cloud`
        : `${p.orgName}: đã dùng ${p.threshold}% hạn mức chi cho cloud`;
  const lines =
    lang === 'en'
      ? [
          `Estimated cloud spending this month is ${est}, against a cap of ${cap}.`,
          reached
            ? p.stops
              ? 'New cloud backups are paused until next month or until you raise the cap. Local backups keep running.'
              : 'Nothing was stopped: cloud backup and failover keep running.'
            : 'This is an early warning; nothing has changed.',
        ]
      : [
          `Chi phí cloud ước tính tháng này là ${est}, hạn mức ${cap}.`,
          reached
            ? p.stops
              ? 'Sao lưu mới lên cloud tạm dừng đến tháng sau hoặc đến khi bạn nâng hạn mức. Sao lưu tại chỗ vẫn chạy.'
              : 'Không có gì bị dừng: sao lưu và chạy dự phòng trên cloud vẫn hoạt động.'
            : 'Đây là cảnh báo sớm, chưa có gì thay đổi.',
        ];
  const action = { label: lang === 'en' ? 'Open billing' : 'Mở mục thanh toán', url: p.url };
  return {
    subject,
    body: [...lines, '', `${action.label}: ${action.url}`, '', MAIL_FOOTER[lang]].join('\n'),
    html: renderHtml(lang, { title: subject, lines, action, footer: MAIL_FOOTER[lang] }),
  };
}

/** Sends owner alerts for newly crossed thresholds this month (one email for the highest new one). */
export async function checkCloudCap(
  db: Db,
  orgId: string,
  now = new Date(),
): Promise<{ sent: number[]; usedPct: number | null; blocking: boolean }> {
  const org = await one<{ name: string; settings: unknown; deleted: boolean }>(
    db,
    sql`select name, settings, deleted_at is not null as deleted from orgs where id = ${orgId}`,
  );
  if (!org || org.deleted) return { sent: [], usedPct: null, blocking: false };
  const policies = readPolicies(org.settings, orgId);
  const cap = capFromPolicies(policies);
  const state = await capState(db, orgId, policies, now);
  if (state.usedPct === null || cap.cloudCapVnd === null) return { sent: [], usedPct: state.usedPct, blocking: false };
  const crossed = CAP_THRESHOLDS.filter((t) => (state.usedPct ?? 0) >= t);
  if (crossed.length === 0) return { sent: [], usedPct: state.usedPct, blocking: state.blocking };
  const inserted = await rows<{ threshold: number }>(
    db,
    sql`insert into billing_alerts (org_id, period, threshold, estimated_vnd)
        select ${orgId}, ${state.spend.period}, t, ${state.spend.estimatedVnd ?? 0}
        from unnest(${arr(crossed)}::int[]) as t
        on conflict do nothing returning threshold`,
  );
  const sent = inserted.map((r) => r.threshold).sort((a, b) => a - b);
  const top = sent.at(-1);
  if (top !== undefined) {
    const owners = await rows<{ email: string; locale: string }>(
      db,
      sql`select u.email, u.locale from memberships m join users u on u.id = m.user_id
          where m.org_id = ${orgId} and m.role = 'owner' and m.status = 'active'`,
    );
    for (const o of owners) {
      const lang = mailLang(o.locale);
      const mail = capAlertMail(lang, {
        orgName: org.name,
        threshold: top,
        estimatedVnd: state.spend.estimatedVnd ?? 0,
        capVnd: cap.cloudCapVnd,
        stops: cap.onCap === 'stop_new_backups',
        url: `${env.appUrl}/${lang}/app/settings/billing`,
      });
      await queueEmail(db, {
        to: o.email,
        ...mail,
        meta: { kind: 'spend_cap', orgId, threshold: top, period: state.spend.period },
      });
    }
    await writeAudit(db, [
      {
        orgId,
        actorType: 'system',
        actorId: null,
        actorLabel: 'system',
        action: 'billing.cap_alert',
        targetType: 'org',
        targetId: orgId,
        targetLabel: org.name,
        result: top >= 100 ? 'warn' : 'ok',
        meta: {
          threshold: top,
          thresholds: sent,
          usedPct: state.usedPct,
          estimatedVnd: state.spend.estimatedVnd,
          capVnd: cap.cloudCapVnd,
          period: state.spend.period,
          owners: owners.length,
        },
      },
    ]);
  }
  return { sent, usedPct: state.usedPct, blocking: state.blocking };
}

/** Sweeper: checks every org that has a cap (one query + one check per capped org). */
export async function checkAllCloudCaps(db: Db, now = new Date()): Promise<{ orgs: number; alerts: number }> {
  if (!cloudPrices()) return { orgs: 0, alerts: 0 };
  const capped = await rows<{ id: string }>(
    db,
    sql`select id from orgs where deleted_at is null and jsonb_typeof(settings->'billing'->'cloudCapVnd') = 'number'`,
  );
  let alerts = 0;
  for (const o of capped) alerts += (await checkCloudCap(db, o.id, now)).sent.length > 0 ? 1 : 0;
  return { orgs: capped.length, alerts };
}

const capInput = z.strictObject({
  cloudCapVnd: z.number().int().min(0).max(MAX_CLOUD_CAP_VND).nullable(),
  onCap: z.enum(['notify', 'stop_new_backups']),
});

async function toDto(db: Db, orgId: string, policies: OrgPolicies, now: Date): Promise<CloudCapDto> {
  const cap = capFromPolicies(policies);
  const state = await capState(db, orgId, policies, now);
  const sent = await rows<{ threshold: number }>(
    db,
    sql`select threshold from billing_alerts where org_id = ${orgId} and period = ${state.spend.period} order by threshold`,
  );
  return {
    cloudCapVnd: cap.cloudCapVnd,
    onCap: cap.onCap,
    spend: state.spend,
    usedPct: state.usedPct,
    blocking: state.blocking,
    alertsSent: sent.map((s) => s.threshold).filter((t): t is 50 | 80 | 100 => t === 50 || t === 80 || t === 100),
  };
}

const nowOfCtx = (ctx: Ctx) => (ctx.now ? ctx.now() : new Date());

export const billing: BillingService = {
  async getCloudCap(ctx) {
    requireRole(ctx, 'owner');
    const orgId = orgOf(ctx);
    const row = await one<{ settings: unknown }>(ctx.db, sql`select settings from orgs where id = ${orgId}`);
    if (!row) throw new AppError('NOT_FOUND', 'Organisation not found');
    return toDto(ctx.db, orgId, readPolicies(row.settings, orgId), nowOfCtx(ctx));
  },

  async setCloudCap(ctx, input) {
    requireRole(ctx, 'owner');
    const orgId = orgOf(ctx);
    const p = parse(capInput, input);
    const next = await inTx(ctx, async (c) => {
      const row = await one<{ settings: unknown; name: string }>(
        c.db,
        sql`select settings, name from orgs where id = ${orgId} for update`,
      );
      if (!row) throw new AppError('NOT_FOUND', 'Organisation not found');
      const current = readPolicies(row.settings, orgId);
      const updated = applyPolicyPatch(current, { billing: p }, { allowBilling: true });
      const changed = diffKeys(current, updated);
      if (changed.length === 0) return current;
      await c.db.execute(sql`update orgs set settings = ${JSON.stringify(updated)}::jsonb where id = ${orgId}`);
      await recordAudit(c, {
        action: 'billing.cap_update',
        targetType: 'org',
        targetId: orgId,
        targetLabel: row.name,
        meta: {
          changed,
          capVnd: p.cloudCapVnd,
          onCap: p.onCap,
          fromCapVnd: capFromPolicies(current).cloudCapVnd,
          fromOnCap: capFromPolicies(current).onCap,
        },
      });
      return updated;
    });
    // A lower cap may already be crossed: alert right away (outside the policy transaction).
    await checkCloudCap(ctx.db, orgId, nowOfCtx(ctx));
    return toDto(ctx.db, orgId, next, nowOfCtx(ctx));
  },

  checkCloudCap,
};
