import { agents, members, orgs } from '@pc/core';
import type { Metadata } from 'next';
import Link from 'next/link';
import { Suspense } from 'react';
import { AddAgentLauncher, ResumeAllButton, StopAllButton } from '@/components/agents/AgentsClient';
import { Icon } from '@/components/Icon';
import { I18nProvider } from '@/components/i18n/I18nProvider';
import { Header } from '@/components/shell/Header';
import { Chips, Pager, SearchBox } from '@/components/ui/ListControls';
import { Status } from '@/components/ui/Status';
import { agentTone } from '@/lib/agent-ui';
import { clientMessages, resolveLocale, serverFmt, serverT } from '@/lib/i18n';
import { canManage, listParams, requireStaff, type SearchParams, soft } from '@/lib/server';

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const { t } = serverT(await resolveLocale(params));
  return { title: t('meta.agents') };
}

type F = 'all' | 'active' | 'not_active' | 'employee';
const FS: F[] = ['all', 'active', 'not_active', 'employee'];
const fq = (f: F) =>
  f === 'active'
    ? { status: 'active' as const }
    : f === 'not_active'
      ? { status: 'not_active' as const }
      : f === 'employee'
        ? { onEmployeeMachine: true }
        : {};

export default async function AgentsPage({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string }>;
  searchParams: SearchParams;
}) {
  const locale = await resolveLocale(params);
  const { t } = serverT(locale);
  const { ctx, role, userId, label } = await requireStaff(locale, `/${locale}/app/agents`);
  const sp = await searchParams;
  const { q, cursor, limit, one } = listParams(sp);
  const fp = one('f') as F | undefined;
  const filter: F = fp && FS.includes(fp) ? fp : 'all';
  const manage = canManage(role);
  const base = `/${locale}/app`;
  const [org, page, counts, notActive, me] = await Promise.all([
    orgs.getOrg(ctx),
    agents.listAgents(ctx, { q, cursor, limit, ...fq(filter) }),
    Promise.all(
      FS.map((f) =>
        soft(
          agents.listAgents(ctx, { limit: 1, ...fq(f) }).then((r) => r.total),
          0,
          'count',
        ),
      ),
    ),
    soft(agents.listAgents(ctx, { status: 'not_active', limit: 100 }), null, 'notActive'),
    soft(members.getMember(ctx, userId), null, 'me'),
  ]);
  const fmt = serverFmt(locale, org.timezone);
  const total = counts[0] ?? 0;
  const allStopped =
    total > 0 &&
    (counts[1] ?? 0) === 0 &&
    !!notActive &&
    notActive.total === total &&
    notActive.items.every((a) => a.status === 'stopped');
  return (
    <I18nProvider locale={locale} timeZone={org.timezone} messages={clientMessages(locale, ['agents', 'provision'])}>
      <Header t={t} crumbs={[{ label: org.name, href: base }, { label: t('nav.agents') }]} />
      {allStopped ? (
        <div
          role="status"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            flexWrap: 'wrap',
            padding: '10px 32px',
            background: 'var(--red-bg)',
            color: '#7a1418',
            fontSize: 14,
          }}
        >
          <span className="st">
            <Icon name="stop" />
            {t('agents.allStoppedBanner')}
          </span>
          {manage ? <ResumeAllButton /> : null}
        </div>
      ) : null}
      <main id="main" className="wrap">
        <div className="ph">
          <div>
            <h1 className="h1">{t('agents.title')}</h1>
            <p className="sub">{t('agents.sub')}</p>
          </div>
          {manage ? (
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <Suspense fallback={null}>
                <StopAllButton activeCount={counts[1] ?? 0} />
                <AddAgentLauncher me={{ userId, name: me?.name ?? label, email: me?.email ?? '' }} />
              </Suspense>
            </div>
          ) : null}
        </div>
        <div className="toolbar">
          <Suspense fallback={null}>
            <SearchBox label={t('agents.search')} placeholder={t('agents.searchPh')} />
            <Chips
              label={t('agents.col.status')}
              param="f"
              options={FS.map((f, i) => ({ value: f, label: t(`agents.f.${f}`), count: fmt.num(counts[i] ?? 0) }))}
            />
          </Suspense>
        </div>
        <div className="tbl">
          <table className="t">
            <thead>
              <tr>
                <th scope="col" style={{ width: '30%' }}>
                  {t('agents.col.agent')}
                </th>
                <th scope="col" style={{ width: '13%' }}>
                  {t('agents.col.tool')}
                </th>
                <th scope="col" style={{ width: '13%' }}>
                  {t('agents.col.owner')}
                </th>
                <th scope="col" style={{ width: '18%' }}>
                  {t('agents.col.runsOn')}
                </th>
                <th scope="col" style={{ width: '13%' }}>
                  {t('agents.col.access')}
                </th>
                <th scope="col" style={{ width: '13%' }}>
                  {t('agents.col.status')}
                </th>
              </tr>
            </thead>
            <tbody>
              {page.items.map((a) => (
                <tr key={a.id}>
                  <td>
                    <Link
                      href={`${base}/agents/${a.id}`}
                      className="row-link"
                      style={{ display: 'flex', gap: 10, alignItems: 'center' }}
                    >
                      <span className="av ai" style={{ width: 28, height: 28 }} aria-hidden="true">
                        <Icon name="ai" />
                      </span>
                      <span style={{ minWidth: 0 }}>
                        <span className="cell-main" style={{ display: 'block' }}>
                          {a.name}
                        </span>
                        <span className="cell-sub">{a.task || t('agents.noTask')}</span>
                      </span>
                    </Link>
                  </td>
                  <td>{a.tool}</td>
                  <td>{a.owner.name}</td>
                  <td className="small">
                    {a.machine
                      ? a.onEmployeeMachine
                        ? t('agents.onEmployee', { name: a.machine.name })
                        : a.machine.name
                      : t('agents.noScreen')}
                  </td>
                  <td className="small muted">
                    {a.machine
                      ? a.onEmployeeMachine
                        ? t('agents.access.onMachine')
                        : t('agents.access.screenMcp')
                      : t('agents.access.mcp')}
                  </td>
                  <td>
                    <Status tone={agentTone(a.status)}>{t(`common.agentStatus.${a.status}`)}</Status>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {page.items.length === 0 ? (
            <div className="empty">
              <div className="h3">{q || filter !== 'all' ? t('agents.emptyFilterT') : t('agents.emptyT')}</div>
              <div className="small muted">{q || filter !== 'all' ? t('agents.emptyFilterD') : t('agents.emptyD')}</div>
            </div>
          ) : null}
        </div>
        {page.total > page.items.length || cursor ? (
          <Suspense fallback={null}>
            <Pager
              shown={page.items.length}
              total={page.total}
              nextCursor={page.nextCursor}
              unit={t('agents.unit')}
              limit={limit}
            />
          </Suspense>
        ) : null}
        <div className="grid g3" style={{ marginTop: 24 }}>
          <div className="note">
            <Icon name="lock" />
            <span>
              <strong>{t('agents.p1T')}</strong> {t('agents.p1D')}
            </span>
          </div>
          <div className="note">
            <Icon name="stop" />
            <span>
              <strong>{t('agents.p2T')}</strong> {t('agents.p2D')}
            </span>
          </div>
          <div className="note">
            <Icon name="eye" />
            <span>
              <strong>{t('agents.p3T')}</strong> {t('agents.p3D')}
            </span>
          </div>
        </div>
      </main>
    </I18nProvider>
  );
}
