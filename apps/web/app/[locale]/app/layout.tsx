import type { ReactNode } from 'react';
import { I18nProvider } from '@/components/i18n/I18nProvider';
import { CommandPalette } from '@/components/shell/CommandPalette';
import { Sidebar } from '@/components/shell/Sidebar';
import { loadAdminShell } from '@/lib/data';
import { clientMessages, resolveLocale, serverT } from '@/lib/i18n';
import { canManage, requireStaff } from '@/lib/server';

export default async function AdminLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: Promise<{ locale: string }>;
}) {
  const locale = await resolveLocale(params);
  const { t } = serverT(locale);
  const { role, label } = await requireStaff(locale, `/${locale}/app`);
  // One query for the whole shell (org, my orgs, my name, sidebar totals); pages reuse it via React cache.
  const { org, orgs: myOrgs, me, counts } = await loadAdminShell();
  const planKey = (['standard', 'business', 'enterprise', 'trial'] as const).find((p) => p === org.plan);
  const planLabel = planKey ? t(`nav.planName.${planKey}`) : org.plan;
  return (
    <I18nProvider locale={locale} timeZone={org.timezone} messages={clientMessages(locale, ['cmd'])}>
      <div className="app">
        <div className="shell">
          <div className="side">
            <Sidebar
              variant="admin"
              org={{ id: org.id, name: org.name, sub: t('nav.plan', { plan: planLabel }) }}
              orgs={myOrgs.map((o) => ({ id: o.id, name: o.name, role: o.role }))}
              user={{ name: me.name || label, sub: t(`common.role.${role}`) }}
              counts={counts ?? {}}
              crossLink="me"
            />
          </div>
          <div className="main">{children}</div>
        </div>
      </div>
      <CommandPalette canManage={canManage(role)} isOwner={role === 'owner'} />
    </I18nProvider>
  );
}
