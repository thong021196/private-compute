'use client';

import { useEffect, useState } from 'react';
import Link from '@/components/ui/Link';
import { get } from '@/lib/client-api';
import { Icon } from '../Icon';
import { useT } from '../i18n/I18nProvider';
import { usePopover } from '../ui/usePopover';

interface PendingView {
  id: string;
  machineId: string;
  requester: { name: string };
}

/** Notifications: pending screen-view requests addressed to the current user (loaded after paint). */
export function Bell() {
  const { t, locale } = useT();
  const pop = usePopover();
  const [items, setItems] = useState<PendingView[]>([]);
  useEffect(() => {
    const ctl = new AbortController();
    const run = () =>
      get<PendingView[] | { items: PendingView[] }>('/view-requests/pending', { signal: ctl.signal })
        .then((r) => setItems(Array.isArray(r) ? r : (r.items ?? [])))
        .catch(() => {});
    const w = window as Window & { requestIdleCallback?: (cb: () => void) => number };
    const h = w.requestIdleCallback ? w.requestIdleCallback(run) : window.setTimeout(run, 300);
    return () => {
      ctl.abort();
      if (!w.requestIdleCallback) clearTimeout(h);
    };
  }, []);
  return (
    <div className="pop" ref={pop.root}>
      <button
        ref={pop.trigger}
        type="button"
        className="btn btn-ghost icon-btn"
        aria-label={items.length ? `${t('nav.notifications')} (${items.length})` : t('nav.notifications')}
        aria-haspopup="menu"
        aria-expanded={pop.open}
        onClick={pop.toggle}
        style={{ position: 'relative' }}
      >
        <Icon name="bell" />
        {items.length ? (
          <span
            aria-hidden="true"
            style={{
              position: 'absolute',
              top: 7,
              right: 7,
              width: 7,
              height: 7,
              borderRadius: '50%',
              background: 'var(--red)',
            }}
          />
        ) : null}
      </button>
      {pop.open ? (
        <div className="menu" role="menu" style={{ top: 40, right: 0, width: 320 }}>
          <div className="menu-h">{t('nav.notifications')}</div>
          {items.length === 0 ? (
            <div className="small muted" style={{ padding: '6px 10px 10px' }}>
              {t('nav.noNotifications')}
            </div>
          ) : (
            items.map((it) => (
              <Link
                key={it.id}
                href={`/${locale}/me`}
                role="menuitem"
                className="menu-i"
                style={{ alignItems: 'flex-start', padding: '8px 10px' }}
              >
                <span className="dot d-red" style={{ marginTop: 6 }} aria-hidden="true" />
                <span style={{ flex: 1, minWidth: 0, whiteSpace: 'normal' }}>
                  {t('nav.viewRequest', { name: it.requester.name })}
                </span>
              </Link>
            ))
          )}
        </div>
      ) : null}
    </div>
  );
}
