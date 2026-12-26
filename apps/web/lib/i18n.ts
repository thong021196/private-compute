import 'server-only';
import {
  createT,
  formatBytes,
  formatCalendar,
  formatDate,
  formatDateTime,
  formatDecimal,
  formatDisk,
  formatNumber,
  formatRam,
  formatShortDateTime,
  formatTime,
  getMessages,
  hasMessage,
  isLocale,
  type Locale,
  type Messages,
  type Namespace,
  pickMessages,
  type TFunction,
} from '@pc/i18n';
import { notFound } from 'next/navigation';

export type { Locale, TFunction };

/** Resolves `params.locale` (404 on anything other than vi/en). */
export async function resolveLocale(params: Promise<{ locale: string }> | { locale: string }): Promise<Locale> {
  const { locale } = await params;
  if (!isLocale(locale)) notFound();
  return locale;
}

export type TD = (key: string, vars?: Record<string, string | number>, fallback?: string) => string;

export function serverT(locale: Locale): { t: TFunction; td: TD; messages: Messages } {
  const messages = getMessages(locale);
  const t = createT(messages, locale);
  const td: TD = (key, vars, fallback) => (hasMessage(messages, key) ? t(key, vars) : (fallback ?? key));
  return { t, td, messages };
}

/** Formatting bound to a locale + org timezone (server side). */
export function serverFmt(locale: Locale, timeZone: string) {
  return {
    num: (n: number) => formatNumber(n, locale),
    dec: (n: number, d = 1) => formatDecimal(n, locale, d),
    bytes: (n: number) => formatBytes(n, locale),
    ram: (mb: number) => formatRam(mb, locale),
    disk: (gb: number) => formatDisk(gb, locale),
    date: (d: string | Date) => formatDate(d, locale, timeZone),
    dateTime: (d: string | Date) => formatDateTime(d, locale, timeZone),
    short: (d: string | Date) => formatShortDateTime(d, locale, timeZone),
    time: (d: string | Date) => formatTime(d, locale, timeZone),
    cal: (d: string | Date) => formatCalendar(d, locale, timeZone),
  };
}
export type Fmt = ReturnType<typeof serverFmt>;

const clientMessageJson = new Map<string, string>();
/**
 * Dictionary subset for client components, as a JSON string (memoised per locale + namespaces).
 * Passing one string through the RSC payload instead of a nested object is far cheaper to serialise, parse
 * and inline: measured 13.7 → 7.7 ms of server CPU for /me and −1.1 ms on every page (docs/scale-report.md).
 * I18nProvider parses it once per distinct text.
 */
export function clientMessages(locale: Locale, namespaces: readonly Namespace[]): string {
  const key = `${locale}:${namespaces.join(',')}`;
  let json = clientMessageJson.get(key);
  if (json === undefined) {
    json = JSON.stringify(pickMessages(getMessages(locale), namespaces));
    if (process.env.NODE_ENV === 'production') clientMessageJson.set(key, json); // dev: message edits show up
  }
  return json;
}
