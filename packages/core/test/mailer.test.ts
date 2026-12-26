import type { AddressInfo } from 'node:net';
import { sql } from 'drizzle-orm';
import { SMTPServer } from 'smtp-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  auth,
  createSmtpTransport,
  deliverOutbox,
  hosts,
  MAIL,
  type MailTransport,
  machines,
  mailRetryDelaySec,
  members,
} from '../src/index';
import { queueEmail } from '../src/lib/mail';
import { one, rows } from '../src/lib/sql';
import { createTestDb, type SeededOrg, seedOrg, type TestDb } from '../src/testing';

interface Received {
  from: string;
  to: string[];
  raw: string;
}
let t: TestDb;
let x: SeededOrg;
let server: SMTPServer;
let port = 0;
const inbox: Received[] = [];
let rejectNext: { code: number; message: string; count: number } | null = null;

/** Decodes RFC 2047 encoded-words in a header value. */
function decodeHeader(v: string): string {
  return v.replace(/=\?utf-8\?([bq])\?([^?]*)\?=\s*/gi, (_m, enc: string, text: string) =>
    enc.toLowerCase() === 'b'
      ? Buffer.from(text, 'base64').toString('utf8')
      : Buffer.from(
          text
            .replace(/_/g, ' ')
            .replace(/=([0-9a-f]{2})/gi, (_x, h: string) => String.fromCharCode(Number.parseInt(h, 16))),
          'latin1',
        ).toString('utf8'),
  );
}
function header(raw: string, name: string): string {
  const head = raw.split(/\r?\n\r?\n/)[0] ?? '';
  const unfolded = head.replace(/\r?\n[ \t]+/g, ' ');
  const m = new RegExp(`^${name}:\\s*(.*)$`, 'im').exec(unfolded);
  return m?.[1] ? decodeHeader(m[1].trim()) : '';
}
/** Decodes quoted-printable / base64 parts enough to search the text. */
function bodyText(raw: string): string {
  const qp = raw
    .replace(/=\r?\n/g, '')
    .replace(/=([0-9A-F]{2})/g, (_m, h: string) => String.fromCharCode(Number.parseInt(h, 16)));
  const b64 = [...raw.matchAll(/Content-Transfer-Encoding: base64\r?\n(?:.*\r?\n)*?\r?\n([A-Za-z0-9+/=\r\n]+)/g)]
    .map((m) => Buffer.from((m[1] ?? '').replace(/\s+/g, ''), 'base64').toString('utf8'))
    .join('\n');
  return `${Buffer.from(qp, 'latin1').toString('utf8')}\n${b64}`;
}

beforeAll(async () => {
  t = await createTestDb();
  x = await seedOrg(t.db, { machines: true });
  server = new SMTPServer({
    authOptional: true,
    disabledCommands: ['STARTTLS'],
    logger: false,
    onRcptTo(_addr, _session, cb) {
      if (rejectNext && rejectNext.count > 0) {
        rejectNext.count--;
        const err = new Error(rejectNext.message) as Error & { responseCode: number };
        err.responseCode = rejectNext.code;
        return cb(err);
      }
      cb();
    },
    onData(stream, session, cb) {
      const chunks: Buffer[] = [];
      stream.on('data', (c: Buffer) => chunks.push(c));
      stream.on('end', () => {
        inbox.push({
          from: session.envelope.mailFrom ? session.envelope.mailFrom.address : '',
          to: session.envelope.rcptTo.map((r) => r.address),
          raw: Buffer.concat(chunks).toString('latin1'),
        });
        cb();
      });
    },
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.server.address() as AddressInfo).port;
});
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await t?.drop();
});
beforeEach(async () => {
  inbox.length = 0;
  rejectNext = null;
  // Each test controls its own outbox.
  await t.db.execute(sql`update outbox set sent_at = now() where sent_at is null`);
});

const smtp = () => createSmtpTransport(`smtp://127.0.0.1:${port}`);

describe('bilingual templates', () => {
  it('render plain text + HTML in Vietnamese and English with escaping', () => {
    const vi = MAIL.emailCode('vi', '123456');
    expect(vi.subject).toBe('123456 là mã đăng nhập compute.kong.ltd');
    expect(vi.body).toContain('Mã hết hạn sau 10 phút');
    expect(vi.html).toContain('<html lang="vi">');
    expect(vi.html).toContain('123456');
    const en = MAIL.invite('en', 'Acme <Corp>', 'Jane', 'https://app.example/en/invite/tok');
    expect(en.subject).toBe('Jane invited you to Acme <Corp> on compute.kong.ltd');
    expect(en.html).toContain('Acme &lt;Corp&gt;');
    expect(en.html).toContain('href="https://app.example/en/invite/tok"');
    expect(en.body).toContain('Accept the invitation: https://app.example/en/invite/tok');
    const vr = MAIL.viewRequest('vi', {
      requester: 'Khoa',
      machine: 'Máy của Lan',
      mode: 'control',
      reason: 'Sửa máy in',
      url: 'u',
    });
    expect(vr.subject).toBe('Khoa xin xem và điều khiển màn hình của bạn');
    expect(vr.body).toContain('Lý do: Sửa máy in');
    const ho = MAIL.hostOffline('en', { host: 'HN-01', orgName: 'Minh An', lastSeenAt: '2026-12-19 10:00', url: 'u' });
    expect(ho.subject).toBe('Server “HN-01” is offline');
    expect(MAIL.hostOffline('vi', { host: 'HN-01', orgName: 'Minh An', lastSeenAt: 'x', url: 'u' }).subject).toBe(
      'Máy chủ “HN-01” mất kết nối',
    );
  });

  it('services queue them in the recipient / org language', async () => {
    await t.db.execute(sql`update users set locale = 'en' where id = ${x.member.userId}`);
    await machines.requestView(x.ctx.support, x.machineIds.member as string, { mode: 'view', reason: 'printer' });
    const vr = await one<{ subject: string; html: string; meta: Record<string, unknown> }>(
      t.db,
      sql`select subject, html, meta from outbox where "to" = ${x.member.email} order by created_at desc limit 1`,
    );
    expect(vr).toMatchObject({
      subject: 'Support Khoa asks to see your screen',
      meta: { kind: 'view_request', orgId: x.orgId },
    });
    expect(vr?.html).toContain('/en/me?request=vrq_');
    // Host offline → owners/admins, once per 6 h per host.
    const hostId = x.hostIds[0] as string;
    await t.db.execute(
      sql`update hosts set last_seen_at = now() - interval '10 minutes', status = 'online' where id = ${hostId}`,
    );
    await hosts.markStaleHostsOffline(t.db, 120_000);
    const offline = await rows<{ to: string; subject: string }>(
      t.db,
      sql`select "to", subject from outbox where meta->>'kind' = 'host_offline' and meta->>'hostId' = ${hostId}`,
    );
    expect(offline.map((o) => o.to).sort()).toEqual([x.owner.email, x.admin.email].sort());
    expect(offline[0]?.subject).toMatch(/^Máy chủ “.+” mất kết nối$/);
    await t.db.execute(
      sql`update hosts set last_seen_at = now() - interval '10 minutes', status = 'online' where id = ${hostId}`,
    );
    await hosts.markStaleHostsOffline(t.db, 120_000);
    const again = await one<{ n: number }>(
      t.db,
      sql`select count(*)::int as n from outbox where meta->>'kind' = 'host_offline' and meta->>'hostId' = ${hostId}`,
    );
    expect(again?.n).toBe(2);
  });
});

describe('deliverOutbox (SMTP relay)', () => {
  it('sends pending mail over SMTP, marks it sent and redacts secrets once delivered', async () => {
    await auth.requestEmailCode(t.db, { email: 'nguoi.dung@example.test', purpose: 'login' });
    await members.invite(x.ctx.owner, { emails: ['new.hire@example.test'], role: 'member', provisionMachine: false });
    const transport = await smtp();
    try {
      const r = await deliverOutbox(t.db, transport);
      expect(r).toEqual({ claimed: 2, sent: 2, retried: 0, failed: 0 });
    } finally {
      transport.close();
    }
    expect(inbox.map((m) => m.to[0]).sort()).toEqual(['new.hire@example.test', 'nguoi.dung@example.test']);
    const codeMail = inbox.find((m) => m.to[0] === 'nguoi.dung@example.test') as Received;
    expect(header(codeMail.raw, 'Subject')).toMatch(/^\d{6} là mã đăng nhập compute.kong.ltd$/);
    expect(header(codeMail.raw, 'From')).toContain('no-reply@privatecompute.example');
    expect(header(codeMail.raw, 'Message-ID')).toMatch(/^<out_[a-z0-9]+@privatecompute\.example>$/);
    expect(header(codeMail.raw, 'Auto-Submitted')).toBe('auto-generated');
    expect(codeMail.raw).toMatch(/Content-Type: multipart\/alternative/i);
    expect(bodyText(codeMail.raw)).toContain('Mã đăng nhập của bạn là');
    const sent = await rows<{ body: string; html: string | null; sentAt: Date | null; kind: string }>(
      t.db,
      sql`select body, html, sent_at as "sentAt", meta->>'kind' as kind from outbox where "to" in ('nguoi.dung@example.test', 'new.hire@example.test')`,
    );
    for (const s of sent) {
      expect(s.sentAt).not.toBeNull();
      expect(s.body).toBe('[redacted after delivery]');
      expect(s.html).toBeNull();
    }
    // Nothing left: a second run is a no-op (idempotent).
    const transport2 = await smtp();
    try {
      expect(await deliverOutbox(t.db, transport2)).toEqual({ claimed: 0, sent: 0, retried: 0, failed: 0 });
    } finally {
      transport2.close();
    }
    expect(inbox).toHaveLength(2);
  });

  it('retries transient failures with backoff and dead-letters permanent ones', async () => {
    const a = await queueEmail(t.db, {
      to: 'temp@example.test',
      ...MAIL.hostOffline('en', { host: 'h', orgName: 'o', lastSeenAt: 'x', url: 'u' }),
      meta: { kind: 'host_offline' },
    });
    rejectNext = { code: 451, message: 'Try again later', count: 1 };
    const transport = await smtp();
    try {
      expect(await deliverOutbox(t.db, transport)).toEqual({ claimed: 1, sent: 0, retried: 1, failed: 0 });
      const row = await one<{ attempts: number; next: Date; err: string; sentAt: Date | null }>(
        t.db,
        sql`select attempts, next_attempt_at as next, last_error as err, sent_at as "sentAt" from outbox where id = ${a}`,
      );
      expect(row?.attempts).toBe(1);
      expect(row?.sentAt).toBeNull();
      expect(row?.err).toMatch(/^451/);
      expect((row?.next.getTime() ?? 0) - Date.now()).toBeGreaterThan(20_000);
      // Not due yet → not claimed.
      expect((await deliverOutbox(t.db, transport)).claimed).toBe(0);
      await t.db.execute(sql`update outbox set next_attempt_at = now() where id = ${a}`);
      expect(await deliverOutbox(t.db, transport)).toMatchObject({ sent: 1 });
      // Non-sensitive kinds keep their body.
      const kept = await one<{ body: string }>(t.db, sql`select body from outbox where id = ${a}`);
      expect(kept?.body).toContain('stopped responding');

      const b = await queueEmail(t.db, {
        to: 'gone@example.test',
        subject: 's',
        body: 'b',
        meta: { kind: 'view_request' },
      });
      rejectNext = { code: 550, message: 'No such user', count: 1 };
      expect(await deliverOutbox(t.db, transport)).toMatchObject({ failed: 1, sent: 0 });
      const dead = await one<{ failedAt: Date | null; err: string }>(
        t.db,
        sql`select failed_at as "failedAt", last_error as err from outbox where id = ${b}`,
      );
      expect(dead?.failedAt).not.toBeNull();
      expect(dead?.err).toMatch(/^550/);
      expect((await deliverOutbox(t.db, transport)).claimed).toBe(0);
    } finally {
      transport.close();
    }
  });

  it('gives up after maxAttempts and never double-sends under concurrency', async () => {
    const flaky: MailTransport = {
      async sendMail() {
        throw Object.assign(new Error('connection reset'), { code: 'ECONNRESET' });
      },
    };
    const id = await queueEmail(t.db, { to: 'flaky@example.test', subject: 's', body: 'b', meta: { kind: 'x' } });
    for (let i = 0; i < 3; i++) {
      await t.db.execute(sql`update outbox set next_attempt_at = now() where id = ${id}`);
      await deliverOutbox(t.db, flaky, { maxAttempts: 3 });
    }
    const row = await one<{ attempts: number; failedAt: Date | null }>(
      t.db,
      sql`select attempts, failed_at as "failedAt" from outbox where id = ${id}`,
    );
    expect(row).toMatchObject({ attempts: 3 });
    expect(row?.failedAt).not.toBeNull();

    for (let i = 0; i < 30; i++) await queueEmail(t.db, { to: `bulk${i}@example.test`, subject: `s${i}`, body: 'b' });
    const seen: string[] = [];
    const slow: MailTransport = {
      async sendMail(m) {
        seen.push(m.to);
        await new Promise((r) => setTimeout(r, 5));
      },
    };
    const results = await Promise.all([
      deliverOutbox(t.db, slow, { batchSize: 12 }),
      deliverOutbox(t.db, slow, { batchSize: 12 }),
      deliverOutbox(t.db, slow, { batchSize: 12 }),
    ]);
    const more = await deliverOutbox(t.db, slow, { batchSize: 50 });
    expect(results.reduce((n, r) => n + r.sent, 0) + more.sent).toBe(30);
    expect(new Set(seen).size).toBe(30);
    expect(seen).toHaveLength(30);
  });

  it('backoff grows exponentially with jitter and is capped', () => {
    expect(mailRetryDelaySec(1, () => 0)).toBe(30);
    expect(mailRetryDelaySec(2, () => 0)).toBe(60);
    expect(mailRetryDelaySec(5, () => 0)).toBe(480);
    expect(mailRetryDelaySec(30, () => 0)).toBe(6 * 3600);
    expect(mailRetryDelaySec(1, () => 1)).toBe(36);
  });

  it('createSmtpTransport validates SMTP_URL', async () => {
    await expect(createSmtpTransport('')).rejects.toThrow(/SMTP_URL is not set/);
    await expect(createSmtpTransport('http://mail.example')).rejects.toThrow(/smtp:\/\//);
  });
});
