import { Suspense } from 'react';
import Link from '@/components/ui/Link';
import type { Locale, TFunction } from '@/lib/i18n';
import { Icon } from '../Icon';
import { LangSwitch } from '../ui/LangSwitch';

export function TopBar({ locale, t, minimal }: { locale: Locale; t: TFunction; minimal?: boolean }) {
  return (
    <header className="topbar">
      <div style={{ display: 'flex', alignItems: 'center', gap: 28, flexWrap: 'wrap' }}>
        <Link href={`/${locale}`} className="brand">
          <span className="brand-mark">
            <Icon name="logo" />
          </span>
          {t('meta.brand')}
        </Link>
        {minimal ? null : (
          <nav className="pub-nav" aria-label={t('landing.navLabel')}>
            <a href={`/${locale}#product`}>{t('landing.nav.product')}</a>
            <a href={`/${locale}#security`}>{t('landing.nav.security')}</a>
            <a href={`/${locale}#pricing`}>{t('landing.nav.pricing')}</a>
            <Link href={`/${locale}/docs`}>{t('landing.nav.docs')}</Link>
          </nav>
        )}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <Suspense fallback={null}>
          <LangSwitch />
        </Suspense>
        <Link href={`/${locale}/login`} className="btn btn-secondary btn-sm" style={{ height: 36 }}>
          {t('landing.login')}
        </Link>
        <Link href={`/${locale}/signup`} className="btn btn-primary btn-sm hide-sm" style={{ height: 36 }}>
          {t('landing.createOrg')}
        </Link>
      </div>
    </header>
  );
}
