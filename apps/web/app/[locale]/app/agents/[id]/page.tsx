import { type AgentDto, agents, audit, machines } from '@pc/core';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { AgentControls, LivePanel, RotateToken, ScopesEditor } from '@/components/agents/AgentsClient';
import { Icon } from '@/components/Icon';
import { I18nProvider } from '@/components/i18n/I18nProvider';
import { Header } from '@/components/shell/Header';
import Link from '@/components/ui/Link';
import { LinkTabs } from '@/components/ui/LinkTabs';
import { Status } from '@/components/ui/Status';
import { agentBadge } from '@/lib/agent-ui';
import { auditLabel, resultTone } from '@/lib/audit-text';
import { loadAdminShell } from '@/lib/data';
import { clientMessages, resolveLocale, serverFmt, serverT } from '@/lib/i18n';
import { canManage, requireStaff, type SearchParams, soft } from '@/lib/server';

const TABS = ['live', 'perms', 'conn', 'log'] as const;
type Tab = (typeof TABS)[number];

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const { t } = serverT(await resolveLocale(params));
  return { title: t('meta.agents') };
}

export default async function AgentDetail({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string; id: string }>;
  searchParams: SearchParams;
}) {
  const locale = await resolveLocale(params);
  const { id } = await params;
  const { t, td } = serverT(locale);
  const { ctx, role, userId } = await requireStaff(locale, `/${locale}/app/agents/${id}`);
  const sp = await searchParams;
  const tabParam = typeof sp.tab === 'string' ? sp.tab : 'live';
  const tab: Tab = (TABS as readonly string[]).includes(tabParam) ? (tabParam as Tab) : 'live';
  let a: AgentDto;
  try {
    a = await agents.getAgent(ctx, id);
  } catch {
    notFound();
  }
  const [org, machine, log] = await Promise.all([
    loadAdminShell().then((s) => s.org),
    a.machine ? soft(machines.getMachine(ctx, a.machine.id), null, 'getMachine') : Promise.resolve(null),
    soft(
      audit.list(ctx, { targetId: id, limit: tab === 'log' ? 50 : 4 }),
      { items: [], nextCursor: null, total: 0 },
      'audit',
    ),
  ]);
  const fmt = serverFmt(locale, org.timezone);
  const base = `/${locale}/app`;
  const manage = canManage(role);
  const ident = `${a.slug}@agents.${org.slug}`;
  const runsOn = a.machine
    ? a.onEmployeeMachine
      ? t('agents.onEmployee', { name: a.machine.name })
      : a.machine.name
    : t('agents.noScreen');
  return (
    <I18nProvider locale={locale} timeZone={org.timezone} messages={clientMessages(locale, ['agents', 'session'])}>
      <Header
        t={t}
        crumbs={[
          { label: org.name, href: base },
          { label: t('nav.agents'), href: `${base}/agents` },
          { label: a.name },
        ]}
      />
      <main id="main" className="wrap">
        <div className="oh">
          <div className="oh-l">
            <span className="otile lg ai">
              <Icon name="ai" size={22} />
            </span>
            <div style={{ minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <h1 className="h1">{a.name}</h1>
                <span className={agentBadge(a.status)}>{t(`common.agentStatus.${a.status}`)}</span>
              </div>
            </div>
          </div>
          {manage ? <AgentControls agent={a} /> : null}
        </div>
        <p className="oh-meta">
          <span>{a.tool}</span>
          <span>{t('agents.d.inCharge', { name: a.owner.name })}</span>
          <span>{runsOn}</span>
          <span className="mono">{ident}</span>
        </p>
        <LinkTabs
          label={a.name}
          current={tab}
          tabs={TABS.map((k) => ({
            key: k,
            label: t(`agents.tabs.${k}`),
            href: k === 'live' ? `${base}/agents/${a.id}` : `${base}/agents/${a.id}?tab=${k}`,
          }))}
        />

        {tab === 'live' ? (
          <div className="split">
            <div className="col">
              <LivePanel
                agent={a}
                machineStatus={machine?.status ?? null}
                locale={locale}
                canView={role !== 'member'}
                canControl={a.owner.userId === userId}
                canManage={manage || a.owner.userId === userId}
              />
            </div>
            <div className="rail">
              <section className="card" aria-labelledby="task-h">
                <div className="card-h">
                  <h2 id="task-h" className="h2">
                    {t('agents.d.doing')}
                  </h2>
                </div>
                <div className="card-b">
                  <div style={{ fontWeight: 500 }}>{a.task || t('agents.noTask')}</div>
                  <div className="small muted" style={{ marginTop: 4 }}>
                    {t('agents.d.assignedBy', { name: a.owner.name })}
                  </div>
                </div>
                <div className="list">
                  {log.items.slice(0, 4).map((e) => (
                    <div key={e.id} className="li small">
                      <span className="num muted" style={{ width: 44, flex: 'none' }}>
                        {fmt.time(e.at)}
                      </span>
                      <span className={e.result === 'blocked' ? 'err-t' : undefined}>
                        {auditLabel(e, td)}
                        {e.result === 'blocked' ? ` · ${t('common.result.blocked')}` : ''}
                      </span>
                    </div>
                  ))}
                </div>
              </section>
              {a.scopes.trashOnly ? (
                <div className="note ai">
                  <Icon name="info" />
                  <span>{t('agents.d.trashNote')}</span>
                </div>
              ) : null}
            </div>
          </div>
        ) : null}

        {tab === 'perms' ? <ScopesEditor agentId={a.id} scopes={a.scopes} canEdit={manage} /> : null}

        {tab === 'conn' ? (
          <div className="grid g2">
            <section className="card" aria-labelledby="id-h">
              <div className="card-h">
                <h2 id="id-h" className="h2">
                  {t('agents.conn.identity')}
                </h2>
              </div>
              <div className="card-b">
                <dl className="kv">
                  <dt>{t('agents.conn.account')}</dt>
                  <dd className="mono">{ident}</dd>
                  <dt>{t('agents.conn.type')}</dt>
                  <dd>{t('agents.conn.typeV')}</dd>
                  <dt>{t('agents.conn.signIn')}</dt>
                  <dd>{t('agents.conn.signInV')}</dd>
                  <dt>{t('agents.conn.created')}</dt>
                  <dd>{fmt.date(a.createdAt)}</dd>
                </dl>
              </div>
            </section>
            <section className="card" aria-labelledby="mcp-h">
              <div className="card-h">
                <h2 id="mcp-h" className="h2">
                  {t('agents.conn.mcp')}
                </h2>
              </div>
              <div className="card-b">
                <div className="field">
                  <span className="lbl">{t('agents.conn.url')}</span>
                  <div className="code">{a.mcpUrl}</div>
                </div>
                <div className="field" style={{ marginTop: 12 }}>
                  <span className="lbl">{t('agents.conn.token')}</span>
                  <div className="code">pc_live_••••••••••••••••</div>
                  <span className="help">{t('agents.conn.tokenHidden')}</span>
                </div>
              </div>
              <div className="card-f">
                <span>{t('agents.conn.rotateHint')}</span>
                {manage ? <RotateToken agent={a} /> : null}
              </div>
            </section>
          </div>
        ) : null}

        {tab === 'log' ? (
          <>
            <div className="tbl">
              <table className="t">
                <thead>
                  <tr>
                    <th scope="col" style={{ width: '18%' }}>
                      {t('audit.col.at')}
                    </th>
                    <th scope="col" style={{ width: '42%' }}>
                      {t('audit.col.action')}
                    </th>
                    <th scope="col" style={{ width: '22%' }}>
                      {t('audit.col.target')}
                    </th>
                    <th scope="col" style={{ width: '18%' }}>
                      {t('audit.col.result')}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {log.items.map((e) => (
                    <tr key={e.id}>
                      <td className="num small">{fmt.cal(e.at)}</td>
                      <td>{auditLabel(e, td)}</td>
                      <td className="mono small">
                        {typeof e.meta?.path === 'string'
                          ? e.meta.path
                          : typeof e.meta?.url === 'string'
                            ? e.meta.url
                            : e.targetLabel}
                      </td>
                      <td>
                        <Status tone={resultTone(e.result)}>{t(`common.result.${e.result}`)}</Status>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {log.items.length === 0 ? (
                <div className="empty">
                  <div className="h3">{t('common.noActivity')}</div>
                  <div className="small muted">{t('agents.d.logEmpty')}</div>
                </div>
              ) : null}
            </div>
            <div className="pager">
              <span>{t('common.auditKept')}</span>
              <Link href={`${base}/audit?target=${a.id}`} className="link">
                {t('common.openInAudit')}
              </Link>
            </div>
          </>
        ) : null}
      </main>
    </I18nProvider>
  );
}
