import { cookies, headers } from 'next/headers';
import { Icon } from '@/components/Icon';
import Link from '@/components/ui/Link';
import { serverT } from '@/lib/i18n';

export default async function NotFound() {
  // The proxy keeps the language of the address in this cookie; not-found pages get no params.
  const chosen = (await cookies()).get('pc_locale')?.value;
  const accept = (await headers()).get('accept-language') ?? '';
  const lang = chosen === 'en' || (chosen !== 'vi' && accept.toLowerCase().startsWith('en')) ? 'en' : 'vi';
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
