'use client';

import { usePathname, useSearchParams } from 'next/navigation';
import Link from '@/components/ui/Link';
import { useT } from '../i18n/I18nProvider';

/** EN / VI switcher that keeps the current path and query. */
export function LangSwitch({ className }: { className?: string }) {
  const pathname = usePathname() ?? '/';
  const sp = useSearchParams();
  const { locale, t } = useT();
  const rest = pathname.replace(/^\/(vi|en)(?=\/|$)/, '');
  const q = sp.toString();
  const href = (l: string) => `/${l}${rest}${q ? `?${q}` : ''}`;
  return (
    <nav className={`lang${className ? ` ${className}` : ''}`} aria-label={t('nav.language')}>
      <Link
        href={href('vi')}
        hrefLang="vi"
        lang="vi"
        aria-current={locale === 'vi' ? 'true' : undefined}
        prefetch={false}
      >
        VI
      </Link>
      <Link
        href={href('en')}
        hrefLang="en"
        lang="en"
        aria-current={locale === 'en' ? 'true' : undefined}
        prefetch={false}
      >
        EN
      </Link>
    </nav>
  );
}
