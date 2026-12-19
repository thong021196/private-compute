'use client';

import { useEffect } from 'react';
import { Icon } from '@/components/Icon';
import { useT } from '@/components/i18n/I18nProvider';

export default function ErrorPage({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const { t, locale } = useT();
  useEffect(() => {
    console.error(error);
  }, [error]);
  return (
    <main id="main" className="wrap" style={{ display: 'grid', placeItems: 'center', minHeight: '60vh' }}>
      <div className="empty" style={{ maxWidth: 440 }} role="alert">
        <span className="otile lg">
          <Icon name="alert" size={22} />
        </span>
        <h1 className="h2">{t('errors.errorTitle')}</h1>
        <p className="small muted" style={{ margin: 0 }}>
          {t('errors.errorBody')}
        </p>
        {error.digest ? <p className="xs muted mono">{error.digest}</p> : null}
        <div style={{ display: 'flex', gap: 8 }}>
          <button type="button" className="btn btn-primary btn-sm" onClick={reset}>
            {t('common.retry')}
          </button>
          <a href={`/${locale}/app`} className="btn btn-secondary btn-sm">
            {t('nav.overview')}
          </a>
        </div>
      </div>
    </main>
  );
}
