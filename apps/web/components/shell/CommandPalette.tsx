'use client';

import { normalizeSearch } from '@pc/i18n';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { get, qs } from '@/lib/client-api';
import { Icon, type IconName } from '../Icon';
import { useT } from '../i18n/I18nProvider';
import { OPEN_CMD_EVENT } from './FindButton';

interface CmdItem {
  id: string;
  label: string;
  hint: string;
  href: string;
  icon: IconName;
  keywords?: string;
  external?: boolean;
}
interface Group {
  key: string;
  title: string;
  items: CmdItem[];
}

interface PageOf<T> {
  items: T[];
}
interface MachineLite {
  id: string;
  name: string;
  kind: string;
  owner: { name: string } | null;
  agent: { name: string } | null;
}
interface MemberLite {
  userId: string;
  name: string;
  email: string;
}
interface AgentLite {
  id: string;
  name: string;
  tool: string;
}
interface HostLite {
  id: string;
  name: string;
  location: string;
}

/** Global ⌘K / Ctrl+K palette for the admin console: pages, actions and live object search. */
export function CommandPalette({ canManage, isOwner }: { canManage: boolean; isOwner: boolean }) {
  const { t, td, locale } = useT();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [sel, setSel] = useState(0);
  const [objects, setObjects] = useState<CmdItem[]>([]);
  const [searching, setSearching] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const listId = useId();
  const base = `/${locale}/app`;

  const show = useCallback(() => {
    openerRef.current = document.activeElement as HTMLElement | null;
    setQ('');
    setSel(0);
    setObjects([]);
    setOpen(true);
  }, []);
  const hide = useCallback(() => {
    setOpen(false);
    openerRef.current?.focus?.();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setOpen((v) => {
          if (!v) {
            openerRef.current = document.activeElement as HTMLElement | null;
            setQ('');
            setSel(0);
            setObjects([]);
          }
          return !v;
        });
      }
    };
    const onOpen = () => show();
    window.addEventListener('keydown', onKey);
    window.addEventListener(OPEN_CMD_EVENT, onOpen);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener(OPEN_CMD_EVENT, onOpen);
    };
  }, [show]);

  useEffect(() => {
    if (open) {
      const prev = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
      inputRef.current?.focus();
      return () => {
        document.body.style.overflow = prev;
      };
    }
  }, [open]);

  // Live object search (debounced, cancellable).
  useEffect(() => {
    if (!open) return;
    const term = q.trim();
    if (term.length < 2) {
      setObjects([]);
      setSearching(false);
      return;
    }
    const ctl = new AbortController();
    setSearching(true);
    const h = setTimeout(async () => {
      const query = qs({ q: term, limit: 5 });
      const safe = <T,>(p: Promise<PageOf<T>>) => p.then((r) => r.items).catch(() => [] as T[]);
      const [ms, ps, as, hs] = await Promise.all([
        safe(get<PageOf<MachineLite>>(`/machines${query}`, { signal: ctl.signal })),
        safe(get<PageOf<MemberLite>>(`/members${query}`, { signal: ctl.signal })),
        safe(get<PageOf<AgentLite>>(`/agents${query}`, { signal: ctl.signal })),
        safe(get<PageOf<HostLite>>(`/hosts${query}`, { signal: ctl.signal })),
      ]);
      if (ctl.signal.aborted) return;
      setObjects([
        ...ms.map((m) => ({
          id: `m-${m.id}`,
          label: m.name,
          hint: `${t('cmd.kindMachine')} · ${m.owner?.name ?? m.agent?.name ?? td(`common.kind.${m.kind}`)}`,
          href: `${base}/machines/${m.id}`,
          icon: 'monitor' as const,
        })),
        ...ps.map((p) => ({
          id: `p-${p.userId}`,
          label: p.name,
          hint: `${t('cmd.kindPerson')} · ${p.email}`,
          href: `${base}/people/${p.userId}`,
          icon: 'user' as const,
        })),
        ...as.map((a) => ({
          id: `a-${a.id}`,
          label: a.name,
          hint: `${t('cmd.kindAgent')} · ${a.tool}`,
          href: `${base}/agents/${a.id}`,
          icon: 'ai' as const,
        })),
        ...hs.map((h2) => ({
          id: `h-${h2.id}`,
          label: h2.name,
          hint: `${t('cmd.kindHost')}${h2.location ? ` · ${h2.location}` : ''}`,
          href: `${base}/hosts/${h2.id}`,
          icon: 'server' as const,
        })),
      ]);
      setSearching(false);
    }, 160);
    return () => {
      clearTimeout(h);
      ctl.abort();
    };
  }, [q, open, base, t, td]);

  const groups: Group[] = useMemo(() => {
    const actions: CmdItem[] = [
      ...(canManage
        ? [
            {
              id: 'a-prov',
              label: t('cmd.provision'),
              hint: t('nav.machines'),
              href: `${base}/machines?new=1`,
              icon: 'plus' as const,
              keywords: 'vm may tao',
            },
            {
              id: 'a-inv',
              label: t('cmd.invite'),
              hint: t('nav.people'),
              href: `${base}/people?invite=1`,
              icon: 'mail' as const,
            },
            {
              id: 'a-host',
              label: t('cmd.connectHost'),
              hint: t('nav.hosts'),
              href: `${base}/hosts?connect=1`,
              icon: 'server' as const,
            },
            {
              id: 'a-agent',
              label: t('cmd.addAgent'),
              hint: t('nav.agents'),
              href: `${base}/agents?new=1`,
              icon: 'ai' as const,
            },
            {
              id: 'a-stop',
              label: t('cmd.stopAll'),
              hint: t('cmd.emergency'),
              href: `${base}/agents?stopall=1`,
              icon: 'stop' as const,
            },
          ]
        : []),
      {
        id: 'a-csv',
        label: t('cmd.exportCsv'),
        hint: t('nav.audit'),
        href: '/api/v1/audit/export.csv',
        icon: 'download',
        external: true,
      },
      { id: 'a-me', label: t('cmd.myMachines'), hint: t('cmd.page'), href: `/${locale}/me`, icon: 'user' },
    ];
    const pages: CmdItem[] = [
      { id: 'p-home', label: t('nav.overview'), hint: t('cmd.page'), href: base, icon: 'home' },
      { id: 'p-m', label: t('nav.machines'), hint: t('cmd.page'), href: `${base}/machines`, icon: 'monitor' },
      {
        id: 'p-tpl',
        label: t('cmd.templates'),
        hint: t('cmd.page'),
        href: `${base}/machines?view=templates`,
        icon: 'layers',
      },
      { id: 'p-h', label: t('nav.hosts'), hint: t('cmd.page'), href: `${base}/hosts`, icon: 'server' },
      { id: 'p-p', label: t('nav.people'), hint: t('cmd.page'), href: `${base}/people`, icon: 'users' },
      { id: 'p-a', label: t('nav.agents'), hint: t('cmd.page'), href: `${base}/agents`, icon: 'ai' },
      { id: 'p-b', label: t('nav.backups'), hint: t('cmd.page'), href: `${base}/backups`, icon: 'backup' },
      { id: 'p-l', label: t('nav.audit'), hint: t('cmd.page'), href: `${base}/audit`, icon: 'log' },
      { id: 'p-s', label: t('nav.settings'), hint: t('cmd.page'), href: `${base}/settings`, icon: 'settings' },
      {
        id: 'p-sec',
        label: t('cmd.security'),
        hint: t('nav.settings'),
        href: `${base}/settings/security`,
        icon: 'shield',
      },
      {
        id: 'p-ses',
        label: t('cmd.sessionPolicy'),
        hint: t('nav.settings'),
        href: `${base}/settings/session`,
        icon: 'lock',
      },
      { id: 'p-ai', label: t('cmd.aiPolicy'), hint: t('nav.settings'), href: `${base}/settings/ai`, icon: 'ai' },
      ...(isOwner
        ? [
            {
              id: 'p-bill',
              label: t('cmd.billing'),
              hint: t('nav.settings'),
              href: `${base}/settings/billing`,
              icon: 'card' as const,
            },
          ]
        : []),
    ];
    const n = normalizeSearch(q.trim());
    const match = (it: CmdItem) => !n || normalizeSearch(`${it.label} ${it.hint} ${it.keywords ?? ''}`).includes(n);
    const out: Group[] = [
      { key: 'actions', title: t('cmd.actions'), items: actions.filter(match) },
      { key: 'pages', title: t('cmd.goTo'), items: pages.filter(match) },
      { key: 'objects', title: t('cmd.objects'), items: objects },
    ];
    return out.filter((g) => g.items.length > 0);
  }, [q, objects, canManage, isOwner, base, locale, t]);

  const flat = useMemo(() => groups.flatMap((g) => g.items), [groups]);
  useEffect(() => {
    setSel((s) => Math.min(s, Math.max(0, flat.length - 1)));
  }, [flat.length]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-run when the selection moves
  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    el?.scrollIntoView({ block: 'nearest' });
  }, [sel]);

  const go = (it: CmdItem | undefined) => {
    if (!it) return;
    setOpen(false);
    if (it.external) window.location.assign(it.href);
    else router.push(it.href);
  };

  if (!open || typeof document === 'undefined') return null;
  let idx = -1;
  return createPortal(
    // biome-ignore lint/a11y/noStaticElementInteractions: clicking the backdrop closes (Esc is the keyboard equivalent)
    <div
      className="ovl"
      style={{ paddingTop: 96 }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) hide();
      }}
    >
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-label={t('nav.find')}
        style={{ maxWidth: 640, overflow: 'hidden' }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            padding: '0 12px 0 16px',
            borderBottom: '1px solid var(--g400)',
            color: 'var(--g900)',
          }}
        >
          <Icon name="search" size={18} />
          <input
            ref={inputRef}
            className="input cmd-input"
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={flat[sel] ? `cmd-${flat[sel]?.id}` : undefined}
            aria-label={t('nav.find')}
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setSel(0);
            }}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setSel((s) => (flat.length ? (s + 1) % flat.length : 0));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setSel((s) => (flat.length ? (s - 1 + flat.length) % flat.length : 0));
              } else if (e.key === 'Enter') {
                e.preventDefault();
                go(flat[sel]);
              } else if (e.key === 'Escape') {
                e.preventDefault();
                hide();
              } else if (e.key === 'Tab') {
                e.preventDefault();
              }
            }}
            placeholder={t('cmd.placeholder')}
            style={{ boxShadow: 'none', height: 56, padding: 0, fontSize: 16 }}
          />
          {searching ? <span className="spin" aria-hidden="true" /> : null}
          <button type="button" className="kbd" onClick={hide} style={{ border: 0, cursor: 'pointer', height: 24 }}>
            Esc
          </button>
        </div>
        <div
          ref={listRef}
          id={listId}
          role="listbox"
          aria-label={t('nav.find')}
          style={{ maxHeight: 420, overflow: 'auto', padding: 8 }}
        >
          {groups.map((g) => (
            // biome-ignore lint/a11y/useSemanticElements: listbox group (ARIA combobox pattern)
            <div key={g.key} role="group" aria-label={g.title}>
              <div className="cmd-g" aria-hidden="true">
                {g.title}
              </div>
              {g.items.map((it) => {
                idx += 1;
                const i = idx;
                return (
                  <div
                    key={it.id}
                    id={`cmd-${it.id}`}
                    role="option"
                    tabIndex={-1}
                    aria-selected={i === sel}
                    className="cmd-i"
                    onMouseMove={() => setSel(i)}
                    onClick={() => go(it)}
                    onKeyDown={() => {}}
                  >
                    <span className="muted" style={{ display: 'inline-flex' }}>
                      <Icon name={it.icon} />
                    </span>
                    <span
                      style={{
                        flex: 1,
                        minWidth: 0,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {it.label}
                    </span>
                    <span className="xs muted" style={{ whiteSpace: 'nowrap' }}>
                      {it.hint}
                    </span>
                  </div>
                );
              })}
            </div>
          ))}
          {flat.length === 0 && !searching ? (
            <div className="empty">
              <div className="h3">{t('cmd.emptyTitle')}</div>
              <div className="small muted">{t('cmd.emptyHint')}</div>
            </div>
          ) : null}
        </div>
        <div
          style={{
            display: 'flex',
            gap: 16,
            flexWrap: 'wrap',
            padding: '10px 16px',
            borderTop: '1px solid var(--g400)',
            background: 'var(--bg2)',
            fontSize: 12,
            color: 'var(--g900)',
          }}
          aria-hidden="true"
        >
          <span>
            <span className="kbd">↑</span> <span className="kbd">↓</span> {t('cmd.select')}
          </span>
          <span>
            <span className="kbd">Enter</span> {t('cmd.open')}
          </span>
          <span>
            <span className="kbd">Esc</span> {t('cmd.close')}
          </span>
        </div>
      </div>
    </div>,
    document.body,
  );
}
