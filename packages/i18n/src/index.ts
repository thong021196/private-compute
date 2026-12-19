/**
 * @pc/i18n — messages and formatting for the Private Compute UI.
 *
 * - `getMessages(locale)` returns the full dictionary for `vi` or `en`.
 * - `createT(messages, locale)` returns `t(key, vars?)` with `{var}` interpolation and
 *   a small ICU subset for plurals: `{count, plural, =0 {none} one {# item} other {# items}}`.
 * - Format helpers render dates in the organisation's timezone and numbers with
 *   vi-VN / en-US grouping.
 */
import en from '../messages/en.json';
import vi from '../messages/vi.json';

export const locales = ['vi', 'en'] as const;
export type Locale = (typeof locales)[number];
export const defaultLocale: Locale = 'vi';

export type Messages = typeof en;
type Leaves<T, P extends string = ''> = {
  [K in keyof T & string]: T[K] extends string ? `${P}${K}` : Leaves<T[K], `${P}${K}.`>;
}[keyof T & string];
/** Every valid message key, e.g. "machines.title". Checked at compile time. */
export type MessageKey = Leaves<Messages>;
export type Namespace = keyof Messages;
export type Vars = Record<string, string | number | null | undefined>;
export type TFunction = (key: MessageKey, vars?: Vars) => string;

const dictionaries: Record<Locale, Messages> = { en, vi: vi as Messages };

export function isLocale(value: unknown): value is Locale {
  return value === 'vi' || value === 'en';
}

export function getMessages(locale: Locale): Messages {
  return dictionaries[locale] ?? dictionaries[defaultLocale];
}

/** Picks a subset of namespaces (used to ship only what a client component needs). */
export function pickMessages(messages: Messages, namespaces: readonly Namespace[]): Partial<Messages> {
  const out: Record<string, unknown> = {};
  for (const ns of namespaces) out[ns] = messages[ns];
  return out as Partial<Messages>;
}

/** Locale → BCP 47 tag used by Intl. */
export function intlTag(locale: Locale): string {
  return locale === 'vi' ? 'vi-VN' : 'en-US';
}

function lookup(messages: unknown, key: string): string | undefined {
  let cur: unknown = messages;
  for (const part of key.split('.')) {
    if (cur && typeof cur === 'object' && part in (cur as Record<string, unknown>)) {
      cur = (cur as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }
  return typeof cur === 'string' ? cur : undefined;
}

/** Finds the matching closing brace for the brace at `open`. */
function matchBrace(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    const c = s[i];
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function parsePluralOptions(body: string): Map<string, string> {
  const opts = new Map<string, string>();
  let i = 0;
  while (i < body.length) {
    while (i < body.length && /\s/.test(body[i] ?? '')) i++;
    const start = i;
    while (i < body.length && body[i] !== '{' && !/\s/.test(body[i] ?? '')) i++;
    const sel = body.slice(start, i);
    while (i < body.length && /\s/.test(body[i] ?? '')) i++;
    if (body[i] !== '{') break;
    const end = matchBrace(body, i);
    if (end < 0) break;
    opts.set(sel, body.slice(i + 1, end));
    i = end + 1;
  }
  return opts;
}

const pluralRulesCache = new Map<string, Intl.PluralRules>();
function pluralCategory(locale: Locale, n: number): string {
  const tag = intlTag(locale);
  let pr = pluralRulesCache.get(tag);
  if (!pr) {
    pr = new Intl.PluralRules(tag);
    pluralRulesCache.set(tag, pr);
  }
  return pr.select(n);
}

/** Formats a message template with variables (exported for tests). */
export function formatMessage(template: string, vars: Vars | undefined, locale: Locale): string {
  let out = '';
  let i = 0;
  while (i < template.length) {
    const c = template[i];
    if (c !== '{') {
      out += c;
      i++;
      continue;
    }
    const end = matchBrace(template, i);
    if (end < 0) {
      out += template.slice(i);
      break;
    }
    const inner = template.slice(i + 1, end);
    const comma = inner.indexOf(',');
    if (comma < 0) {
      const name = inner.trim();
      const v = vars?.[name];
      out += v === undefined || v === null ? `{${name}}` : typeof v === 'number' ? formatNumber(v, locale) : String(v);
    } else {
      const name = inner.slice(0, comma).trim();
      const rest = inner.slice(comma + 1);
      const comma2 = rest.indexOf(',');
      const kind = rest.slice(0, comma2).trim();
      const body = rest.slice(comma2 + 1);
      const raw = vars?.[name];
      const n = typeof raw === 'number' ? raw : Number(raw ?? 0);
      if (kind === 'plural') {
        const opts = parsePluralOptions(body);
        const chosen = opts.get(`=${n}`) ?? opts.get(pluralCategory(locale, n)) ?? opts.get('other') ?? '';
        out += formatMessage(chosen.replace(/#/g, formatNumber(n, locale)), vars, locale);
      } else if (kind === 'select') {
        const opts = parsePluralOptions(body);
        out += formatMessage(opts.get(String(raw)) ?? opts.get('other') ?? '', vars, locale);
      } else {
        out += String(raw ?? '');
      }
    }
    i = end + 1;
  }
  return out;
}

/** Creates a translator bound to a dictionary. Missing keys render as the key itself. */
export function createT(messages: Partial<Messages> | Messages, locale: Locale = defaultLocale): TFunction {
  return (key, vars) => {
    const tpl = lookup(messages, key);
    if (tpl === undefined) return key;
    return formatMessage(tpl, vars, locale);
  };
}

/** True when the dictionary has the key (for dynamic keys such as error codes). */
export function hasMessage(messages: Partial<Messages> | Messages, key: string): key is MessageKey {
  return lookup(messages, key) !== undefined;
}

/** Placeholder variable names used by a template, e.g. "{name} has {count, plural, …}" → ["count","name"]. */
export function placeholders(template: string): string[] {
  const set = new Set<string>();
  const walk = (tpl: string) => {
    let i = 0;
    while (i < tpl.length) {
      if (tpl[i] !== '{') {
        i++;
        continue;
      }
      const end = matchBrace(tpl, i);
      if (end < 0) return;
      const inner = tpl.slice(i + 1, end);
      const comma = inner.indexOf(',');
      if (comma < 0) {
        const name = inner.trim();
        if (/^[A-Za-z_]\w*$/.test(name)) set.add(name);
      } else {
        const name = inner.slice(0, comma).trim();
        if (/^[A-Za-z_]\w*$/.test(name)) set.add(name);
        const rest = inner.slice(comma + 1);
        const comma2 = rest.indexOf(',');
        if (comma2 >= 0) for (const body of parsePluralOptions(rest.slice(comma2 + 1)).values()) walk(body);
      }
      i = end + 1;
    }
  };
  walk(template);
  return [...set].sort();
}

/** Flattens a nested dictionary into dotted keys. */
export function flatten(obj: unknown, prefix = '', out: Record<string, string> = {}): Record<string, string> {
  if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      const key = prefix ? `${prefix}.${k}` : k;
      if (typeof v === 'string') out[key] = v;
      else flatten(v, key, out);
    }
  }
  return out;
}

// ---------------------------------------------------------------- formatting
const nfCache = new Map<string, Intl.NumberFormat>();
function nf(locale: Locale, opts?: Intl.NumberFormatOptions): Intl.NumberFormat {
  const k = `${locale}|${JSON.stringify(opts ?? {})}`;
  let f = nfCache.get(k);
  if (!f) {
    f = new Intl.NumberFormat(intlTag(locale), opts);
    nfCache.set(k, f);
  }
  return f;
}

/** 3000 → "3.000" (vi) / "3,000" (en). */
export function formatNumber(n: number, locale: Locale, opts?: Intl.NumberFormatOptions): string {
  return nf(locale, opts).format(n);
}

/** 1.64 → "1,64" (vi) / "1.64" (en); `digits` fraction digits max. */
export function formatDecimal(n: number, locale: Locale, digits = 1): string {
  return nf(locale, { maximumFractionDigits: digits, minimumFractionDigits: 0 }).format(n);
}

export function formatPercent(ratio: number, locale: Locale): string {
  return nf(locale, { style: 'percent', maximumFractionDigits: 0 }).format(ratio);
}

/** Bytes → "4,2 GB" / "4.2 GB". */
export function formatBytes(bytes: number, locale: Locale): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let i = 0;
  let v = bytes;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${formatDecimal(v, locale, v >= 100 || i === 0 ? 0 : 1)} ${units[i]}`;
}

/** Megabytes → "12 GB". */
export function formatRam(mb: number, locale: Locale): string {
  const gb = mb / 1024;
  return `${formatDecimal(gb, locale, gb >= 10 ? 0 : 1)} GB`;
}

/** Gigabytes → "360 GB" or "1,64 TB". */
export function formatDisk(gb: number, locale: Locale): string {
  if (gb >= 1000) return `${formatDecimal(gb / 1000, locale, 2)} TB`;
  return `${formatNumber(Math.round(gb), locale)} GB`;
}

type DateInput = Date | string | number;
const toDate = (d: DateInput) => (d instanceof Date ? d : new Date(d));

const dfCache = new Map<string, Intl.DateTimeFormat>();
function df(locale: Locale, timeZone: string, opts: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const k = `${locale}|${timeZone}|${JSON.stringify(opts)}`;
  let f = dfCache.get(k);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat(intlTag(locale), { ...opts, timeZone });
    } catch {
      f = new Intl.DateTimeFormat(intlTag(locale), { ...opts, timeZone: 'UTC' });
    }
    dfCache.set(k, f);
  }
  return f;
}

function parts(d: Date, timeZone: string): { y: number; m: number; d: number; hh: string; mm: string } {
  const p = df('en', timeZone, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(d);
  const get = (t: string) => p.find((x) => x.type === t)?.value ?? '0';
  return { y: Number(get('year')), m: Number(get('month')), d: Number(get('day')), hh: get('hour'), mm: get('minute') };
}

const pad = (n: number) => String(n).padStart(2, '0');

/** "10:24" in the org timezone. */
export function formatTime(d: DateInput, locale: Locale, timeZone: string): string {
  const p = parts(toDate(d), timeZone);
  void locale;
  return `${p.hh}:${p.mm}`;
}

/** "19/12/2026" (vi) / "Dec 19, 2026" (en). */
export function formatDate(d: DateInput, locale: Locale, timeZone: string): string {
  const date = toDate(d);
  if (locale === 'vi') {
    const p = parts(date, timeZone);
    return `${pad(p.d)}/${pad(p.m)}/${p.y}`;
  }
  return df(locale, timeZone, { year: 'numeric', month: 'short', day: 'numeric' }).format(date);
}

/** "19/12 23:04" (vi) / "Dec 19, 23:04" (en). */
export function formatShortDateTime(d: DateInput, locale: Locale, timeZone: string): string {
  const date = toDate(d);
  const p = parts(date, timeZone);
  if (locale === 'vi') return `${pad(p.d)}/${pad(p.m)} ${p.hh}:${p.mm}`;
  return `${df(locale, timeZone, { month: 'short', day: 'numeric' }).format(date)}, ${p.hh}:${p.mm}`;
}

/** "19/12/2026 10:24" (vi) / "Dec 19, 2026, 10:24" (en). */
export function formatDateTime(d: DateInput, locale: Locale, timeZone: string): string {
  const date = toDate(d);
  const p = parts(date, timeZone);
  return `${formatDate(date, locale, timeZone)}${locale === 'vi' ? ' ' : ', '}${p.hh}:${p.mm}`;
}

/** "Thứ Bảy, 19/12/2026" / "Saturday, December 19, 2026". */
export function formatLongDate(d: DateInput, locale: Locale, timeZone: string): string {
  const date = toDate(d);
  if (locale === 'vi') {
    const wd = df('vi', timeZone, { weekday: 'long' }).format(date);
    const cap = wd.charAt(0).toUpperCase() + wd.slice(1);
    return `${cap}, ${formatDate(date, locale, timeZone)}`;
  }
  return df(locale, timeZone, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }).format(date);
}

/**
 * Relative calendar label: "Hôm nay 10:12" / "Today 10:12", "Hôm qua 22:00" / "Yesterday 22:00",
 * otherwise a short date-time.
 */
export function formatCalendar(d: DateInput, locale: Locale, timeZone: string, now: Date = new Date()): string {
  const date = toDate(d);
  const a = parts(date, timeZone);
  const b = parts(now, timeZone);
  const dayIndex = (p: { y: number; m: number; d: number }) => Date.UTC(p.y, p.m - 1, p.d) / 86_400_000;
  const diff = dayIndex(b) - dayIndex(a);
  const time = `${a.hh}:${a.mm}`;
  if (diff === 0) return `${locale === 'vi' ? 'Hôm nay' : 'Today'} ${time}`;
  if (diff === 1) return `${locale === 'vi' ? 'Hôm qua' : 'Yesterday'} ${time}`;
  return formatShortDateTime(date, locale, timeZone);
}

/** "3 phút trước" / "3 minutes ago". */
export function formatRelative(d: DateInput, locale: Locale, now: Date = new Date()): string {
  const diffSec = Math.round((toDate(d).getTime() - now.getTime()) / 1000);
  const rtf = new Intl.RelativeTimeFormat(intlTag(locale), { numeric: 'auto' });
  const abs = Math.abs(diffSec);
  if (abs < 60) return rtf.format(diffSec, 'second');
  if (abs < 3600) return rtf.format(Math.round(diffSec / 60), 'minute');
  if (abs < 86_400) return rtf.format(Math.round(diffSec / 3600), 'hour');
  return rtf.format(Math.round(diffSec / 86_400), 'day');
}

/** Removes Vietnamese diacritics and lowercases (for client-side matching). */
export function normalizeSearch(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase();
}
