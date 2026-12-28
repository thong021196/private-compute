import { sql } from 'drizzle-orm';
import type { Db } from '../db';
import { env } from '../lib/env';
import { renderHtml, SENSITIVE_MAIL_KINDS } from '../lib/mail';
import { rows } from '../lib/sql';

/**
 * SMTP relay for the `outbox` table.
 *
 *   const transport = await createSmtpTransport();          // SMTP_URL, e.g. smtps://user:pass@smtp.example.com:465
 *   await deliverOutbox(db, transport);                     // call every few seconds from the gateway sweeper
 *
 * Delivery semantics: rows are claimed with `FOR UPDATE SKIP LOCKED` and leased (next_attempt_at pushed forward) in
 * one statement, so concurrent workers never send the same row twice at the same time. A crash between SMTP
 * acceptance and `sent_at` re-sends after the lease (at-least-once); the stable `Message-ID` lets receivers dedupe.
 * Transient failures retry with exponential backoff + jitter; 5xx SMTP replies or too many attempts dead-letter
 * the row (`failed_at`). Bodies of sensitive kinds (login codes, invite links) are redacted once delivered, and so is the code in the subject.
 * Nothing secret is logged: only outbox ids, attempt counts and SMTP status codes.
 */
export interface OutgoingMail {
  from: string;
  to: string;
  subject: string;
  text: string;
  html?: string;
  messageId?: string;
  headers: Record<string, string>;
}

/** Anything with nodemailer's `sendMail` shape (a nodemailer Transporter, or a test double). */
export interface MailTransport {
  sendMail(mail: OutgoingMail): Promise<unknown>;
}

export interface DeliverOptions {
  /** Rows claimed per call (default 50). */
  batchSize?: number;
  /** Attempts before a row is dead-lettered (default 8). */
  maxAttempts?: number;
  /** Lease while a row is being sent (default 300 s). */
  leaseSec?: number;
  /** Parallel SMTP sends (default 4). */
  concurrency?: number;
}

export interface DeliverReport {
  claimed: number;
  sent: number;
  retried: number;
  failed: number;
}

const REDACTED = '[redacted after delivery]';

/** Backoff after the n-th failed attempt: 30 s, 1 min, 2 min … capped at 6 h, plus up to 20 % jitter. */
export function mailRetryDelaySec(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(6 * 3600, 30 * 2 ** Math.max(0, attempt - 1));
  return Math.round(base * (1 + 0.2 * random()));
}

function fromDomain(from: string): string {
  const m = /@([A-Za-z0-9.-]+)>?\s*$/.exec(from);
  return m?.[1] ?? 'privatecompute.local';
}

function isPermanent(e: unknown): boolean {
  const code = Number((e as { responseCode?: unknown })?.responseCode);
  return Number.isFinite(code) && code >= 500 && code < 600;
}

function errorSummary(e: unknown): string {
  const x = e as { code?: unknown; responseCode?: unknown; message?: unknown };
  const parts = [x?.responseCode, x?.code].filter((p) => p !== undefined && p !== null).map(String);
  const msg = typeof x?.message === 'string' ? x.message.replace(/\s+/g, ' ').slice(0, 300) : 'send failed';
  return `${parts.join(' ')} ${msg}`.trim().slice(0, 500);
}

const looksLikeHtml = (s: string | null): s is string => !!s && /<html[\s>]/i.test(s);

export async function deliverOutbox(
  db: Db,
  transport: MailTransport,
  opts: DeliverOptions = {},
): Promise<DeliverReport> {
  const batch = Math.max(1, Math.min(500, opts.batchSize ?? 50));
  const maxAttempts = Math.max(1, opts.maxAttempts ?? 8);
  const lease = Math.max(10, opts.leaseSec ?? 300);
  const concurrency = Math.max(1, Math.min(16, opts.concurrency ?? 4));
  const claimed = await rows<{
    id: string;
    to: string;
    subject: string;
    body: string;
    html: string | null;
    meta: Record<string, unknown> | null;
    attempts: number;
  }>(
    db,
    sql`with c as (
          select id from outbox
          where sent_at is null and failed_at is null and next_attempt_at <= now()
          order by next_attempt_at, id limit ${batch}
          for update skip locked
        )
        update outbox o set attempts = o.attempts + 1, next_attempt_at = now() + make_interval(secs => ${lease})
        from c where o.id = c.id
        returning o.id, o."to", o.subject, o.body, o.html, o.meta, o.attempts`,
  );
  const report: DeliverReport = { claimed: claimed.length, sent: 0, retried: 0, failed: 0 };
  if (claimed.length === 0) return report;
  const from = env.mailFrom;
  const domain = fromDomain(from);

  let next = 0;
  const worker = async () => {
    for (;;) {
      const row = claimed[next++];
      if (!row) return;
      const kind = typeof row.meta?.kind === 'string' ? row.meta.kind : 'message';
      const lang = row.meta?.lang === 'en' ? 'en' : 'vi';
      const html = looksLikeHtml(row.html)
        ? row.html
        : renderHtml(lang, {
            title: row.subject,
            lines: row.body.split('\n').filter(Boolean),
            footer: 'compute.kong.ltd',
          });
      try {
        await transport.sendMail({
          from,
          to: row.to,
          subject: row.subject,
          text: row.body,
          html,
          messageId: `<${row.id}@${domain}>`,
          headers: { 'Auto-Submitted': 'auto-generated', 'X-PC-Outbox-Id': row.id, 'X-PC-Kind': kind },
        });
        const redact = SENSITIVE_MAIL_KINDS.has(kind);
        await db.execute(
          sql`update outbox set sent_at = now(), last_error = null,
                subject = case when ${redact} then regexp_replace(subject, '[0-9]{6}', '••••••') else subject end,
                body = case when ${redact} then ${REDACTED} else body end,
                html = case when ${redact} then null else html end
              where id = ${row.id} and sent_at is null`,
        );
        report.sent++;
      } catch (e) {
        const permanent = isPermanent(e);
        const dead = permanent || row.attempts >= maxAttempts;
        const summary = errorSummary(e);
        if (dead) {
          await db.execute(
            sql`update outbox set failed_at = now(), last_error = ${summary} where id = ${row.id} and sent_at is null`,
          );
          report.failed++;
        } else {
          await db.execute(
            sql`update outbox set next_attempt_at = now() + make_interval(secs => ${mailRetryDelaySec(row.attempts)}),
                  last_error = ${summary}
                where id = ${row.id} and sent_at is null`,
          );
          report.retried++;
        }
        console.warn(
          `[pc/mail] outbox ${row.id} attempt ${row.attempts} ${dead ? 'dead-lettered' : 'will retry'}: ${summary.split(' ')[0] ?? ''}`,
        );
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, claimed.length) }, worker));
  return report;
}

/**
 * nodemailer SMTP transport from `SMTP_URL` (smtp:// = STARTTLS when offered, smtps:// = implicit TLS).
 * nodemailer is imported lazily so web bundles that never send mail do not load it.
 */
export async function createSmtpTransport(url = process.env.SMTP_URL): Promise<MailTransport & { close(): void }> {
  if (!url) throw new Error('[pc/core] SMTP_URL is not set');
  if (!/^smtps?:\/\//i.test(url)) throw new Error('[pc/core] SMTP_URL must start with smtp:// or smtps://');
  const nodemailer = await import('nodemailer');
  const t = nodemailer.createTransport({
    url,
    pool: true,
    maxConnections: 4,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 30_000,
    // Production: STARTTLS is mandatory on smtp:// (opt out with SMTP_ALLOW_PLAINTEXT=1 for a local relay).
    ...(env.isProduction && url.toLowerCase().startsWith('smtp://') && process.env.SMTP_ALLOW_PLAINTEXT !== '1'
      ? { requireTLS: true }
      : {}),
  });
  return {
    sendMail: (mail) => t.sendMail(mail),
    close: () => t.close(),
  };
}
