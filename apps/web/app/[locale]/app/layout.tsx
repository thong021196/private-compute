import { members, orgs } from '@pc/core';
import type { ReactNode } from 'react';
import { I18nProvider } from '@/components/i18n/I18nProvider';
import { CommandPalette } from '@/components/shell/CommandPalette';
import { Sidebar } from '@/components/shell/Sidebar';
import { clientMessages, resolveLocale, serverT } from '@/lib/i18n';
import { canManage, requireStaff, soft } from '@/lib/server';

export default async function AdminLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: Promise<{ locale: string }>;
}) {
  const locale = await resolveLocale(params);
  const { t } = serverT(locale);
  const { ctx, userId, role, label } = await requireStaff(locale, `/${locale}/app`);
  const [org, overview, myOrgs, me] = await Promise.all([
    orgs.getOrg(ctx),
    soft(orgs.overview(ctx), null, 'overview'),
    soft(orgs.listMyOrgs(ctx.db, userId), [], 'listMyOrgs'),
    soft(members.getMember(ctx, userId), null, 'getMember(self)'),
  ]);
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
              user={{ name: me?.name ?? label, sub: t(`common.role.${role}`) }}
              counts={
                overview
                  ? {
                      machines: overview.machines.total,
                      hosts: overview.hosts.total,
                      people: overview.members.total,
                      agents: overview.agents.total,
                    }
                  : {}
              }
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
