import 'server-only';
import {
  createT,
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

export function clientMessages(locale: Locale, namespaces: readonly Namespace[]) {
  return pickMessages(getMessages(locale), namespaces);
}
