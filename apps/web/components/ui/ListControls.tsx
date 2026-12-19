'use client';

import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useRef, useState, useTransition } from 'react';
import { Icon } from '../Icon';
import { useT } from '../i18n/I18nProvider';

/** Returns a function that rewrites the current URL's query (resetting pagination by default). */
export function useQueryNav() {
  const router = useRouter();
  const pathname = usePathname();
  const sp = useSearchParams();
  const [pending, start] = useTransition();
  const go = (patch: Record<string, string | null>, opts: { keepPage?: boolean; push?: boolean } = {}) => {
    const next = new URLSearchParams(sp.toString());
    for (const [k, v] of Object.entries(patch)) {
      if (v === null || v === '') next.delete(k);
      else next.set(k, v);
    }
    if (!opts.keepPage) {
      next.delete('cursor');
      next.delete('cs');
    }
    const s = next.toString();
    start(() => {
      const url = s ? `${pathname}?${s}` : pathname;
      if (opts.push) router.push(url, { scroll: false });
      else router.replace(url, { scroll: false });
    });
  };
  return { go, pending, sp };
}

export function SearchBox({ label, placeholder, param = 'q' }: { label: string; placeholder: string; param?: string }) {
  const { go, pending, sp } = useQueryNav();
  const initial = sp.get(param) ?? '';
  const [value, setValue] = useState(initial);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const last = useRef(initial);
  useEffect(() => {
    const v = sp.get(param) ?? '';
    if (v !== last.current) {
      last.current = v;
      setValue(v);
    }
  }, [sp, param]);
  return (
    <div className="search">
      <Icon name="search" />
      <input
        className="input"
        type="search"
        aria-label={label}
        placeholder={placeholder}
        value={value}
        onChange={(e) => {
          const v = e.target.value;
          setValue(v);
          if (timer.current) clearTimeout(timer.current);
          timer.current = setTimeout(() => {
            last.current = v.trim();
            go({ [param]: v.trim() || null });
          }, 250);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && value) {
            e.preventDefault();
            setValue('');
            last.current = '';
            go({ [param]: null });
          }
        }}
      />
      {pending ? (
        <span className="spin muted" aria-hidden="true" style={{ position: 'absolute', right: 12, top: 13 }} />
      ) : null}
    </div>
  );
}

/** Filter chips that write a query param (counts shown in mono). */
export function Chips({
  label,
  param,
  options,
}: {
  label: string;
  param: string;
  options: { value: string; label: string; count?: number | string }[];
}) {
  const { go, sp } = useQueryNav();
  const current = sp.get(param) ?? options[0]?.value ?? '';
  return (
    <fieldset className="chips" style={{ border: 0, padding: 0, margin: 0 }}>
      <legend className="sr-only">{label}</legend>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          className={`chip${current === o.value ? ' on' : ''}`}
          aria-pressed={current === o.value}
          onClick={() => go({ [param]: o.value === options[0]?.value ? null : o.value })}
        >
          {o.label}
          {o.count !== undefined ? <span className="n">{o.count}</span> : null}
        </button>
      ))}
    </fieldset>
  );
}

/** Select that writes a query param. */
export function QuerySelect({
  label,
  param,
  options,
  width = 150,
}: {
  label: string;
  param: string;
  options: { value: string; label: string }[];
  width?: number;
}) {
  const { go, sp } = useQueryNav();
  const current = sp.get(param) ?? options[0]?.value ?? '';
  return (
    <select
      className="input"
      aria-label={label}
      style={{ width }}
      value={current}
      onChange={(e) => go({ [param]: e.target.value === options[0]?.value ? null : e.target.value })}
    >
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  );
}

/** Keyset pager. The URL carries `cursor` (current page) and `cs` (stack of previous cursors). */
export function Pager({
  shown,
  total,
  nextCursor,
  unit,
  limit,
  perPage = true,
  extra,
}: {
  shown: number;
  total: number;
  nextCursor: string | null;
  unit: string;
  limit: number;
  perPage?: boolean;
  extra?: React.ReactNode;
}) {
  const { t, fmt } = useT();
  const { go, sp, pending } = useQueryNav();
  const stack = (sp.get('cs') ?? '').split(',').filter(Boolean);
  const cursor = sp.get('cursor');
  const from = shown === 0 ? 0 : stack.length * limit + 1;
  const to = shown === 0 ? 0 : from + shown - 1;
  return (
    <div className="pager">
      <span>
        {t('common.showing', {
          range: shown === 0 ? '0' : `${fmt.num(from)}–${fmt.num(to)}`,
          total: fmt.num(total),
          unit,
        })}
      </span>
      {extra}
      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        {perPage ? (
          <select
            className="input"
            aria-label={t('common.perPageLabel')}
            style={{ height: 32, width: 'auto', fontSize: 13 }}
            value={String(limit)}
            onChange={(e) => go({ limit: e.target.value === '25' ? null : e.target.value })}
          >
            {[25, 50, 100].map((n) => (
              <option key={n} value={n}>
                {t('common.perPage', { n })}
              </option>
            ))}
          </select>
        ) : null}
        <button
          type="button"
          className="btn btn-secondary btn-sm icon-btn"
          aria-label={t('common.prevPage')}
          disabled={pending || (!cursor && stack.length === 0)}
          onClick={() => {
            const prev = [...stack];
            const back = prev.pop();
            go(
              { cursor: back && back !== '_' ? back : null, cs: prev.length ? prev.join(',') : null },
              { keepPage: true },
            );
          }}
        >
          <Icon name="left" />
        </button>
        <button
          type="button"
          className="btn btn-secondary btn-sm icon-btn"
          aria-label={t('common.nextPage')}
          disabled={pending || !nextCursor}
          onClick={() => {
            if (!nextCursor) return;
            go({ cursor: nextCursor, cs: [...stack, cursor ?? '_'].join(',') }, { keepPage: true });
          }}
        >
          <Icon name="right" />
        </button>
      </div>
    </div>
  );
}
