import { headers } from 'next/headers';
import { Icon } from '@/components/Icon';
import Link from '@/components/ui/Link';
import { serverT } from '@/lib/i18n';

export default async function NotFound() {
  const h = await headers();
  const lang = (h.get('accept-language') ?? '').toLowerCase().startsWith('en') ? 'en' : 'vi';
  const { t } = serverT(lang);
  return (
    <main id="main" className="app" style={{ display: 'grid', placeItems: 'center', minHeight: '100vh', padding: 24 }}>
      <div className="empty" style={{ maxWidth: 420 }}>
        <span className="otile lg">
          <Icon name="search" size={22} />
        </span>
        <h1 className="h2">{t('errors.notFoundTitle')}</h1>
        <p className="small muted" style={{ margin: 0 }}>
          {t('errors.notFoundBody')}
        </p>
        <Link href={`/${lang}`} className="btn btn-secondary btn-sm">
          {t('errors.goHome')}
        </Link>
      </div>
    </main>
  );
}
