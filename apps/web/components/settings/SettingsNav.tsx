import Link from '@/components/ui/Link';
import type { TFunction } from '@/lib/i18n';

export type SettingsKey = 'general' | 'security' | 'session' | 'remote' | 'ai' | 'billing';

export function SettingsNav({
  t,
  locale,
  active,
  isOwner,
}: {
  t: TFunction;
  locale: string;
  active: SettingsKey;
  isOwner: boolean;
}) {
  const base = `/${locale}/app/settings`;
  const items: [SettingsKey | 'danger', string, string][] = [
    ['general', t('settings.nav.general'), base],
    ['security', t('settings.nav.security'), `${base}/security`],
    ['session', t('settings.nav.session'), `${base}/session`],
    ['remote', t('settings.nav.remote'), `${base}/remote`],
    ['ai', t('settings.nav.ai'), `${base}/ai`],
    ...(isOwner
      ? ([['billing', t('settings.nav.billing'), `${base}/billing`]] as [SettingsKey, string, string][])
      : []),
    ['danger', t('settings.nav.danger'), `${base}#danger`],
  ];
  return (
    <nav aria-label={t('settings.nav.label')} className="setnav">
      {items.map(([k, label, href]) => (
        <Link key={k} href={href} aria-current={k === active ? 'page' : undefined}>
          {label}
        </Link>
      ))}
    </nav>
  );
}
