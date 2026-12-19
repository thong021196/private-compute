import type { Metadata } from 'next';
import { Icon } from '@/components/Icon';
import { resolveLocale, serverT } from '@/lib/i18n';

/** Offline fallback served by the service worker when a page can't load (no data, no session needed). */
export const dynamic = 'force-static';

export function generateStaticParams() {
  return [{ locale: 'vi' }, { locale: 'en' }];
}

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const { t } = serverT(await resolveLocale(params));
  return { title: t('meta.offline'), robots: { index: false } };
}

export default async function OfflinePage({ params }: { params: Promise<{ locale: string }> }) {
  const locale = await resolveLocale(params);
  const { t } = serverT(locale);
  return (
    <main id="main" className="wrap" style={{ minHeight: '100dvh', display: 'grid', placeItems: 'center' }}>
      <div className="card empty" style={{ maxWidth: 420 }}>
        <span className="otile lg">
          <Icon name="wifi" size={22} />
        </span>
        <h1 className="h3">{t('me.apps.offlineT')}</h1>
        <p className="small muted" style={{ margin: 0 }}>
          {t('me.apps.offlineD')}
        </p>
        <a href={`/${locale}/me`} className="btn btn-primary">
          {t('me.apps.retry')}
        </a>
      </div>
    </main>
  );
}
