'use client';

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
  hasMessage,
  type Locale,
  type MessageKey,
  type Messages,
  type TFunction,
  type Vars,
} from '@pc/i18n';
import { createContext, type ReactNode, useContext, useMemo } from 'react';

interface I18nValue {
  locale: Locale;
  timeZone: string;
  messages: Partial<Messages>;
}

/** Parsed dictionaries by JSON text: one JSON.parse per distinct subset (server renders and client navigations). */
const parsed = new Map<string, Partial<Messages>>();
function parseMessages(json: string): Partial<Messages> {
  let m = parsed.get(json);
  if (!m) {
    m = JSON.parse(json) as Partial<Messages>;
    if (parsed.size >= 64) parsed.clear();
    parsed.set(json, m);
  }
  return m;
}

const Ctx = createContext<I18nValue>({ locale: 'vi', timeZone: 'Asia/Ho_Chi_Minh', messages: {} });

/** Provides a dictionary subset to client components. Nested providers merge namespaces. */
export function I18nProvider({
  locale,
  timeZone,
  messages,
  children,
}: {
  locale: Locale;
  timeZone?: string;
  /** A dictionary subset, or the same as a JSON string (what `clientMessages()` returns — see lib/i18n.ts). */
  messages: Partial<Messages> | string;
  children: ReactNode;
}) {
  const parent = useContext(Ctx);
  const own = typeof messages === 'string' ? parseMessages(messages) : messages;
  const value = useMemo<I18nValue>(
    () => ({
      locale,
      timeZone: timeZone ?? parent.timeZone,
      messages: { ...parent.messages, ...own },
    }),
    [locale, timeZone, own, parent],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export interface UseT {
  t: TFunction;
  /** Translates a dynamic key, falling back to `fallback` (or the key) when missing. */
  td: (key: string, vars?: Vars, fallback?: string) => string;
  locale: Locale;
  timeZone: string;
  fmt: {
    num: (n: number) => string;
    dec: (n: number, digits?: number) => string;
    bytes: (n: number) => string;
    ram: (mb: number) => string;
    disk: (gb: number) => string;
    date: (d: string | Date) => string;
    dateTime: (d: string | Date) => string;
    short: (d: string | Date) => string;
    time: (d: string | Date) => string;
    cal: (d: string | Date) => string;
  };
}

export function useT(): UseT {
  const { locale, timeZone, messages } = useContext(Ctx);
  return useMemo(() => {
    const t = createT(messages, locale);
    return {
      t,
      td: (key, vars, fallback) => (hasMessage(messages, key) ? t(key as MessageKey, vars) : (fallback ?? key)),
      locale,
      timeZone,
      fmt: {
        num: (n) => formatNumber(n, locale),
        dec: (n, d = 1) => formatDecimal(n, locale, d),
        bytes: (n) => formatBytes(n, locale),
        ram: (mb) => formatRam(mb, locale),
        disk: (gb) => formatDisk(gb, locale),
        date: (d) => formatDate(d, locale, timeZone),
        dateTime: (d) => formatDateTime(d, locale, timeZone),
        short: (d) => formatShortDateTime(d, locale, timeZone),
        time: (d) => formatTime(d, locale, timeZone),
        cal: (d) => formatCalendar(d, locale, timeZone),
      },
    };
  }, [locale, timeZone, messages]);
}
