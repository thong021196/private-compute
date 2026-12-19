'use client';

import { useEffect, useState } from 'react';
import Link from '@/components/ui/Link';
import { Icon } from '../Icon';
import { useT } from '../i18n/I18nProvider';

export interface SetupStep {
  key: string;
  done: boolean;
  label: string;
  title: string;
  desc: string;
  href: string;
}

/** "Finish setup" card. Hidden per browser once dismissed or when everything is done. */
export function SetupCard({ orgId, steps }: { orgId: string; steps: SetupStep[] }) {
  const { t } = useT();
  const storageKey = `pc:setup-hidden:${orgId}`;
  const [hidden, setHidden] = useState(false);
  useEffect(() => {
    try {
      if (localStorage.getItem(storageKey) === '1') setHidden(true);
    } catch {
      /* private mode */
    }
  }, [storageKey]);
  const done = steps.filter((s) => s.done);
  const next = steps.find((s) => !s.done);
  if (hidden || !next) return null;
  return (
    <section className="card" aria-labelledby="setup-h" style={{ marginBottom: 16 }}>
      <div className="card-b" style={{ display: 'flex', gap: 24, alignItems: 'center', flexWrap: 'wrap' }}>
        <div style={{ flex: '1 1 280px', minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <h2 id="setup-h" className="h3">
              {t('overview.setup.title')}
            </h2>
            <span className="badge">
              {done.length}/{steps.length}
            </span>
          </div>
          <div className="steps" style={{ marginTop: 10, maxWidth: 360 }} aria-hidden="true">
            {steps.map((s) => (
              <span key={s.key} className={s.done ? 'on' : ''} />
            ))}
          </div>
          <div className="small muted" style={{ marginTop: 10 }}>
            {done.length
              ? t('overview.setup.done', { list: done.map((s) => s.label).join(', ') })
              : t('overview.setup.none')}
          </div>
        </div>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 12,
            flex: '1 1 320px',
            justifyContent: 'flex-end',
            flexWrap: 'wrap',
          }}
        >
          <div style={{ minWidth: 0 }}>
            <div style={{ fontWeight: 500 }}>{t('overview.setup.next', { step: next.title })}</div>
            <div className="small muted">{next.desc}</div>
          </div>
          <Link href={next.href} className="btn btn-secondary btn-sm">
            {t('overview.setup.go')}
          </Link>
          <button
            type="button"
            className="btn btn-ghost btn-sm icon-btn"
            aria-label={t('overview.setup.hide')}
            onClick={() => {
              setHidden(true);
              try {
                localStorage.setItem(storageKey, '1');
              } catch {
                /* ignore */
              }
            }}
          >
            <Icon name="x" />
          </button>
        </div>
      </div>
    </section>
  );
}
