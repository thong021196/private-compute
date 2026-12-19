'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { get, qs } from '@/lib/client-api';
import { Icon } from '../Icon';
import { useT } from '../i18n/I18nProvider';
import { initials } from './Status';

export interface Person {
  userId: string;
  name: string;
  email: string;
  machineCount?: number;
}

/**
 * Searchable people picker backed by GET /api/v1/members?q= (diacritic-insensitive on the server).
 * Single mode replaces the selection; multi mode adds chips.
 */
export function PersonPicker({
  label,
  help,
  value,
  onChange,
  multi = false,
  exclude = [],
  autoFocus,
  hint,
}: {
  label: string;
  help?: string;
  value: Person[];
  onChange: (v: Person[]) => void;
  multi?: boolean;
  exclude?: string[];
  autoFocus?: boolean;
  hint?: (p: Person) => string | null;
}) {
  const { t } = useT();
  const id = useId();
  const [q, setQ] = useState('');
  const [items, setItems] = useState<Person[]>([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [loading, setLoading] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const ctl = new AbortController();
    setLoading(true);
    const h = setTimeout(() => {
      get<{ items: Person[] }>(`/members${qs({ q: q.trim(), limit: 8, status: 'active' })}`, { signal: ctl.signal })
        .then((r) => {
          setItems(r.items.filter((p) => !exclude.includes(p.userId) && !value.some((v) => v.userId === p.userId)));
          setActive(0);
        })
        .catch(() => {})
        .finally(() => setLoading(false));
    }, 150);
    return () => {
      clearTimeout(h);
      ctl.abort();
    };
  }, [q, open, exclude, value]);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, []);

  const pick = (p: Person) => {
    onChange(multi ? [...value, p] : [p]);
    setQ('');
    setOpen(multi);
  };

  return (
    <div className="field" ref={boxRef} style={{ position: 'relative' }}>
      <label className="lbl" htmlFor={id}>
        {label}
      </label>
      {value.length > 0 ? (
        <div className="chips" style={{ marginBottom: 8 }}>
          {value.map((p) => (
            <span key={p.userId} className="badge" style={{ height: 28, paddingRight: 4 }}>
              <span className="av" style={{ width: 18, height: 18, fontSize: 9 }} aria-hidden="true">
                {initials(p.name)}
              </span>
              {p.name}
              <button
                type="button"
                className="btn btn-ghost btn-sm icon-btn"
                style={{ height: 20, width: 20 }}
                aria-label={t('common.remove', { name: p.name })}
                onClick={() => onChange(value.filter((v) => v.userId !== p.userId))}
              >
                <Icon name="x" size={12} />
              </button>
            </span>
          ))}
        </div>
      ) : null}
      {multi || value.length === 0 ? (
        <input
          id={id}
          className="input"
          role="combobox"
          aria-expanded={open}
          aria-controls={`${id}-list`}
          aria-autocomplete="list"
          aria-activedescendant={open && items[active] ? `${id}-${items[active]?.userId}` : undefined}
          autoComplete="off"
          // biome-ignore lint/a11y/noAutofocus: used as the first field inside a dialog step
          autoFocus={autoFocus}
          placeholder={t('common.searchPeople')}
          value={q}
          onFocus={() => setOpen(true)}
          onChange={(e) => {
            setQ(e.target.value);
            setOpen(true);
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              setActive((a) => Math.min(a + 1, items.length - 1));
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              setActive((a) => Math.max(a - 1, 0));
            } else if (e.key === 'Enter' && open && items[active]) {
              e.preventDefault();
              pick(items[active] as Person);
            } else if (e.key === 'Escape' && open) {
              e.stopPropagation();
              setOpen(false);
            }
          }}
        />
      ) : (
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => onChange([])}
          style={{ justifySelf: 'start' }}
        >
          {t('common.change')}
        </button>
      )}
      {open && (multi || value.length === 0) ? (
        <div
          id={`${id}-list`}
          role="listbox"
          aria-label={label}
          className="menu"
          style={{ top: '100%', left: 0, right: 0, marginTop: 4, maxHeight: 280, overflow: 'auto' }}
        >
          {items.length === 0 ? (
            <div className="small muted" style={{ padding: '8px 10px' }}>
              {loading ? t('common.loading') : t('common.noPeopleFound')}
            </div>
          ) : (
            items.map((p, i) => (
              <div
                key={p.userId}
                id={`${id}-${p.userId}`}
                role="option"
                tabIndex={-1}
                aria-selected={i === active}
                className="menu-i"
                onMouseMove={() => setActive(i)}
                onMouseDown={(e) => {
                  e.preventDefault();
                  pick(p);
                }}
                onKeyDown={() => {}}
              >
                <span className="av" aria-hidden="true">
                  {initials(p.name)}
                </span>
                <span style={{ flex: 1, minWidth: 0 }}>
                  <span style={{ display: 'block', fontWeight: 500 }}>{p.name}</span>
                  <span className="xs muted">{p.email}</span>
                </span>
                {hint?.(p) ? <span className="xs muted">{hint(p)}</span> : null}
              </div>
            ))
          )}
        </div>
      ) : null}
      {help ? <span className="help">{help}</span> : null}
    </div>
  );
}
