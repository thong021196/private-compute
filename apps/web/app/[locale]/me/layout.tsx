import { agents, machines, members, orgs } from '@pc/core';
import type { ReactNode } from 'react';
import { I18nProvider } from '@/components/i18n/I18nProvider';
import { Sidebar } from '@/components/shell/Sidebar';
import { clientMessages, resolveLocale, serverT } from '@/lib/i18n';
import { requireUser, soft } from '@/lib/server';

export default async function MeLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: Promise<{ locale: string }>;
}) {
  const locale = await resolveLocale(params);
  const { t } = serverT(locale);
  const { ctx, userId, role, label } = await requireUser(locale, `/${locale}/me`);
  const [org, myOrgs, me, mine, myAgents] = await Promise.all([
    orgs.getOrg(ctx),
    soft(orgs.listMyOrgs(ctx.db, userId), [], 'listMyOrgs'),
    soft(members.getMember(ctx, userId), null, 'me'),
    soft(
      machines
        .listMachines(ctx, { mine: true, limit: 100 })
        .then((r) => r.items.filter((m) => m.kind !== 'agent').length),
      0,
      'mine',
    ),
    soft(
      agents.listAgents(ctx, { ownerUserId: userId, limit: 1 }).then((r) => r.total),
      0,
      'myAgents',
    ),
  ]);
  return (
    <I18nProvider
      locale={locale}
      timeZone={org.timezone}
      messages={clientMessages(locale, ['me', 'agents', 'machines', 'provision'])}
    >
      <div className="app">
        <div className="shell">
          <div className="side">
            <Sidebar
              variant="employee"
              org={{ id: org.id, name: org.name, sub: t(`common.role.${role}`) }}
              orgs={myOrgs.map((o) => ({ id: o.id, name: o.name, role: o.role }))}
              user={{ name: me?.name ?? label, sub: me?.email ?? '' }}
              counts={{ mine, myai: myAgents }}
              crossLink={role === 'member' ? null : 'admin'}
            />
          </div>
          <div className="main">{children}</div>
        </div>
      </div>
    </I18nProvider>
  );
}
