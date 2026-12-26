import { sql } from 'drizzle-orm';
import type { Db } from '../db';
import { newId } from '../ids';
import { env } from './env';

/**
 * Transactional email copy (EN + VI), plain text + simple HTML. Emails are queued in `outbox` inside the same
 * transaction as the action that caused them; `deliverOutbox` (services/mailer.ts) relays them over SMTP.
 * Kept in core because emails are produced by services, not by the UI.
 */
export type MailLang = 'en' | 'vi';
export const mailLang = (l: string | null | undefined): MailLang => (l === 'en' ? 'en' : 'vi');

export interface MailContent {
  subject: string;
  /** Plain-text body (always sent). */
  body: string;
  /** HTML alternative. */
  html: string;
}

const esc = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);

/** Minimal, accessible, monochrome layout (Geist-like system font stack, one black button). */
export function renderHtml(
  lang: MailLang,
  p: { title: string; lines: string[]; code?: string; action?: { label: string; url: string }; footer: string },
): string {
  const lines = p.lines.map(
    (l) => `<p style="margin:0 0 12px;font-size:15px;line-height:22px;color:#171717">${esc(l)}</p>`,
  );
  const code = p.code
    ? `<p style="margin:8px 0 20px;font:600 32px/40px ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:6px;color:#000">${esc(p.code)}</p>`
    : '';
  const action = p.action
    ? `<p style="margin:8px 0 20px"><a href="${esc(p.action.url)}" style="display:inline-block;background:#000;color:#fff;text-decoration:none;font-weight:600;font-size:14px;padding:10px 18px;border-radius:6px">${esc(p.action.label)}</a></p>
<p style="margin:0 0 12px;font-size:12px;line-height:18px;color:#666;word-break:break-all">${esc(p.action.url)}</p>`
    : '';
  return `<!doctype html>
<html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(p.title)}</title></head>
<body style="margin:0;padding:0;background:#fafafa;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Geist,Roboto,Helvetica,Arial,sans-serif">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#fafafa;padding:32px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#fff;border:1px solid #eaeaea;border-radius:8px;padding:32px">
<tr><td>
<p style="margin:0 0 24px;font-size:13px;font-weight:600;color:#000">▲ compute.kong.ltd</p>
<h1 style="margin:0 0 16px;font-size:20px;line-height:28px;font-weight:600;color:#000">${esc(p.title)}</h1>
${lines.join('\n')}
${code}${action}
<p style="margin:24px 0 0;padding-top:16px;border-top:1px solid #eaeaea;font-size:12px;line-height:18px;color:#666">${esc(p.footer)}</p>
</td></tr></table></td></tr></table></body></html>`;
}

function build(
  lang: MailLang,
  subject: string,
  p: { title: string; lines: string[]; code?: string; action?: { label: string; url: string }; footer: string },
): MailContent {
  const text = [
    ...p.lines,
    ...(p.code ? ['', p.code, ''] : []),
    ...(p.action ? [`${p.action.label}: ${p.action.url}`] : []),
    '',
    p.footer,
  ].join('\n');
  return { subject, body: text, html: renderHtml(lang, { ...p }) };
}

const FOOTER = {
  en: 'compute.kong.ltd — your company computers, opened from any browser.',
  vi: 'compute.kong.ltd — máy tính của công ty bạn, mở từ mọi trình duyệt.',
};
/** Shared footer for templates built outside this file (e.g. spend-cap alerts in services/billing.ts). */
export const MAIL_FOOTER: Readonly<Record<MailLang, string>> = FOOTER;

export const MAIL = {
  emailCode: (l: string, code: string): MailContent => {
    const lang = mailLang(l);
    return lang === 'en'
      ? build(lang, `${code} is your compute.kong.ltd code`, {
          title: 'Your sign-in code',
          lines: [
            `Your sign-in code is ${code}.`,
            'It expires in 10 minutes. If you did not ask for it, ignore this email.',
          ],
          code,
          footer: FOOTER.en,
        })
      : build(lang, `${code} là mã đăng nhập compute.kong.ltd`, {
          title: 'Mã đăng nhập của bạn',
          lines: [
            `Mã đăng nhập của bạn là ${code}.`,
            'Mã hết hạn sau 10 phút. Nếu bạn không yêu cầu, hãy bỏ qua email này.',
          ],
          code,
          footer: FOOTER.vi,
        });
  },
  invite: (l: string, orgName: string, inviter: string, url: string): MailContent => {
    const lang = mailLang(l);
    return lang === 'en'
      ? build(lang, `${inviter} invited you to ${orgName} on compute.kong.ltd`, {
          title: `Join ${orgName}`,
          lines: [`${inviter} invited you to join ${orgName}.`, 'The link expires in 7 days.'],
          action: { label: 'Accept the invitation', url },
          footer: FOOTER.en,
        })
      : build(lang, `${inviter} mời bạn vào ${orgName} trên compute.kong.ltd`, {
          title: `Tham gia ${orgName}`,
          lines: [`${inviter} mời bạn tham gia ${orgName}.`, 'Đường dẫn hết hạn sau 7 ngày.'],
          action: { label: 'Nhận lời mời', url },
          footer: FOOTER.vi,
        });
  },
  machineReady: (l: string, orgName: string, machine: string, url: string): MailContent => {
    const lang = mailLang(l);
    return lang === 'en'
      ? build(lang, `Your computer at ${orgName} is ready`, {
          title: `“${machine}” is ready`,
          lines: ['Open it in any browser, on any device. There is nothing to install and no password to remember.'],
          action: { label: 'Open my computers', url },
          footer: FOOTER.en,
        })
      : build(lang, `Máy tính của bạn ở ${orgName} đã sẵn sàng`, {
          title: `“${machine}” đã sẵn sàng`,
          lines: ['Mở máy bằng trình duyệt trên bất kỳ thiết bị nào. Không cần cài gì, không phải nhớ mật khẩu máy.'],
          action: { label: 'Mở máy của tôi', url },
          footer: FOOTER.vi,
        });
  },
  viewRequest: (
    l: string,
    p: { requester: string; machine: string; mode: 'view' | 'control'; reason: string; url: string },
  ): MailContent => {
    const lang = mailLang(l);
    if (lang === 'en') {
      const what = p.mode === 'control' ? 'see and control' : 'see';
      return build(lang, `${p.requester} asks to ${what} your screen`, {
        title: `${p.requester} asks to ${what} your screen`,
        lines: [
          `${p.requester} wants to ${what} the screen of “${p.machine}”.`,
          ...(p.reason ? [`Reason: ${p.reason}`] : []),
          'Nothing happens unless you accept. The request expires in 5 minutes.',
        ],
        action: { label: 'Review the request', url: p.url },
        footer: FOOTER.en,
      });
    }
    const what = p.mode === 'control' ? 'xem và điều khiển' : 'xem';
    return build(lang, `${p.requester} xin ${what} màn hình của bạn`, {
      title: `${p.requester} xin ${what} màn hình của bạn`,
      lines: [
        `${p.requester} muốn ${what} màn hình “${p.machine}”.`,
        ...(p.reason ? [`Lý do: ${p.reason}`] : []),
        'Không có gì xảy ra nếu bạn không đồng ý. Yêu cầu hết hạn sau 5 phút.',
      ],
      action: { label: 'Xem yêu cầu', url: p.url },
      footer: FOOTER.vi,
    });
  },
  hostOffline: (l: string, p: { host: string; orgName: string; lastSeenAt: string; url: string }): MailContent => {
    const lang = mailLang(l);
    return lang === 'en'
      ? build(lang, `Server “${p.host}” is offline`, {
          title: `Server “${p.host}” is offline`,
          lines: [
            `${p.orgName}: the server “${p.host}” stopped responding (last seen ${p.lastSeenAt} UTC).`,
            'Machines on it cannot be opened until it is back. Check its power and network connection.',
          ],
          action: { label: 'Open the server', url: p.url },
          footer: FOOTER.en,
        })
      : build(lang, `Máy chủ “${p.host}” mất kết nối`, {
          title: `Máy chủ “${p.host}” mất kết nối`,
          lines: [
            `${p.orgName}: máy chủ “${p.host}” không còn phản hồi (lần cuối ${p.lastSeenAt} UTC).`,
            'Các máy tính trên đó tạm thời không mở được. Hãy kiểm tra nguồn điện và mạng của máy chủ.',
          ],
          action: { label: 'Mở máy chủ', url: p.url },
          footer: FOOTER.vi,
        });
  },
};

/** Kinds whose body carries a secret (login code / invite link); the relay redacts them once delivered. */
export const SENSITIVE_MAIL_KINDS = new Set(['email_code', 'invite']);

export async function queueEmail(
  db: Db,
  m: { to: string; subject: string; body: string; html?: string | null; meta?: Record<string, unknown> },
): Promise<string> {
  const id = newId('out');
  await db.execute(
    sql`insert into outbox (id, "to", subject, body, html, meta)
        values (${id}, ${m.to}, ${m.subject}, ${m.body}, ${m.html ?? null}, ${JSON.stringify({ from: env.mailFrom, ...(m.meta ?? {}) })}::jsonb)`,
  );
  return id;
}
