import { operator } from '@pc/core';
import type { ReactNode } from 'react';
import { I18nProvider } from '@/components/i18n/I18nProvider';
import { Sidebar } from '@/components/shell/Sidebar';
import { clientMessages, resolveLocale, serverT } from '@/lib/i18n';
import { requireOperator, soft } from '@/lib/server';

export default async function OpsLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: Promise<{ locale: string }>;
}) {
  const locale = await resolveLocale(params);
  const { t } = serverT(locale);
  const { ctx, label } = await requireOperator(locale);
  const stats = await soft(operator.platformStats(ctx), null, 'platformStats');
  return (
    <I18nProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={clientMessages(locale, ['ops'])}>
      <div className="app">
        <div className="shell">
          <div className="side">
            <Sidebar
              variant="operator"
              org={{ id: 'platform', name: t('meta.brand'), sub: t('nav.operatorOrg') }}
              orgs={[]}
              user={{ name: label, sub: t('nav.operatorUser') }}
              counts={stats ? { orgs: stats.orgs, fleet: stats.hosts } : {}}
            />
          </div>
          <div className="main">{children}</div>
        </div>
      </div>
    </I18nProvider>
  );
}
