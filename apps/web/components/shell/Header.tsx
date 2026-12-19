import type { ReactNode } from 'react';
import Link from '@/components/ui/Link';
import type { TFunction } from '@/lib/i18n';
import { Bell } from './Bell';
import { FindButton } from './FindButton';

export interface Crumb {
  label: string;
  href?: string;
}

/** Page header: breadcrumbs on the left, ⌘K search + notifications on the right. */
export function Header({
  t,
  crumbs,
  right,
  find = true,
  bell = true,
}: {
  t: TFunction;
  crumbs: Crumb[];
  right?: ReactNode;
  find?: boolean;
  bell?: boolean;
}) {
  return (
    <header className="hdr">
      <nav className="crumbs" aria-label={t('nav.breadcrumbs')}>
        {crumbs.map((c, i) => {
          const last = i === crumbs.length - 1;
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: crumbs are positional
            <span key={`${c.label}-${i}`} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              {i > 0 ? (
                <span className="sep" aria-hidden="true">
                  /
                </span>
              ) : null}
              {last ? (
                <span className="here" aria-current="page">
                  {c.label}
                </span>
              ) : c.href ? (
                <Link href={c.href}>{c.label}</Link>
              ) : (
                <span>{c.label}</span>
              )}
            </span>
          );
        })}
      </nav>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        {right}
        {find ? <FindButton /> : null}
        {bell ? <Bell /> : null}
      </div>
    </header>
  );
}
