import { type OverviewDto, orgs } from '@pc/core';
import { formatLongDate } from '@pc/i18n';
import type { Metadata } from 'next';
import { ResendInvite } from '@/components/admin/ResendInvite';
import { SetupCard, type SetupStep } from '@/components/admin/SetupCard';
import { Icon } from '@/components/Icon';
import { I18nProvider } from '@/components/i18n/I18nProvider';
import { Header } from '@/components/shell/Header';
import Link from '@/components/ui/Link';
import { initials, MeterRow, Status } from '@/components/ui/Status';
import { auditSentence } from '@/lib/audit-text';
import { loadAdminShell } from '@/lib/data';
import { clientMessages, resolveLocale, serverFmt, serverT } from '@/lib/i18n';
import { canManage, requireStaff } from '@/lib/server';

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const { t } = serverT(await resolveLocale(params));
  return { title: t('meta.overview') };
}

const str = (v: unknown, d = '') => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : d);
const num = (v: unknown, d = 0) =>
  typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v)) ? Number(v) : d;

export default async function Overview({ params }: { params: Promise<{ locale: string }> }) {
  const locale = await resolveLocale(params);
  const { t, td } = serverT(locale);
  const { ctx, role, orgId } = await requireStaff(locale, `/${locale}/app`);
  const startOfDay = new Date(Date.now() - 12 * 3600_000).toISOString();
  // Overview, newest hosts and today's desktop sessions in one query (orgs.overview options).
  const [{ org }, ov] = await Promise.all([
    loadAdminShell(),
    orgs.overview(ctx, { topHosts: 3, desktopSessionsSince: startOfDay, desktopSessionsLimit: 6 }),
  ]);
  const hostPage = { items: ov.topHosts ?? [] };
  const fmt = serverFmt(locale, org.timezone);
  const manage = canManage(role);
  const base = `/${locale}/app`;
  const sessions = ov.desktopSessions ?? [];
  const attention = ov.attention;
  const today = formatLongDate(new Date(), locale, org.timezone);
  const allRunning = ov.hosts.online === ov.hosts.total;
  const summary =
    attention.length === 0
      ? t('overview.subAllGood', { date: today })
      : t('overview.sub', {
          date: today,
          count: attention.length,
          state: allRunning ? t('overview.stateOk') : t('overview.stateIssue'),
        });

  const setup: SetupStep[] = (
    [
      ['hostConnected', `${base}/hosts?connect=1`],
      ['templateCreated', `${base}/machines?view=templates`],
      ['memberInvited', `${base}/people?invite=1`],
      ['agentAdded', `${base}/agents?new=1`],
      ['backupOffsite', `${base}/backups`],
      ['ssoConnected', `${base}/settings/security`],
    ] as [keyof OverviewDto['setup'], string][]
  ).map(([key, href]) => ({
    key,
    done: ov.setup[key],
    label: t(`overview.setup.steps.${key}.label`),
    title: t(`overview.setup.steps.${key}.title`),
    desc: t(`overview.setup.steps.${key}.desc`),
    href,
  }));

  return (
    <>
      <Header t={t} crumbs={[{ label: org.name }]} />
      {/* One dictionary for every client island of the page (setup card, resend-invite actions). */}
      <I18nProvider locale={locale} messages={clientMessages(locale, ['overview'])}>
        <main id="main" className="wrap">
          <div className="ph">
            <div>
              <h1 className="h1">{t('overview.title')}</h1>
              <p className="sub">{summary}</p>
            </div>
            {manage ? (
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <Link href={`${base}/people?invite=1`} className="btn btn-secondary">
                  {t('overview.invite')}
                </Link>
                <Link href={`${base}/machines?new=1`} className="btn btn-primary">
                  <Icon name="plus" />
                  {t('machines.provision')}
                </Link>
              </div>
            ) : null}
          </div>

          {manage ? <SetupCard orgId={orgId} steps={setup} /> : null}

          <div className="grid g4" style={{ marginBottom: 24 }}>
            <Link href={`${base}/machines`} className="card stat" style={{ textDecoration: 'none', color: 'inherit' }}>
              <div className="k">
                <Icon name="monitor" />
                {t('nav.machines')}
              </div>
              <div className="v">{fmt.num(ov.machines.total)}</div>
              <div className="s">
                {t('overview.stat.machines', { running: ov.machines.running, stopped: ov.machines.stopped })}
              </div>
            </Link>
            <Link href={`${base}/people`} className="card stat" style={{ textDecoration: 'none', color: 'inherit' }}>
              <div className="k">
                <Icon name="users" />
                {t('nav.people')}
              </div>
              <div className="v">{fmt.num(ov.members.total)}</div>
              <div className="s">
                {ov.members.invited
                  ? t('overview.stat.invited', { count: ov.members.invited })
                  : t('overview.stat.allJoined')}
              </div>
            </Link>
            <Link href={`${base}/agents`} className="card stat" style={{ textDecoration: 'none', color: 'inherit' }}>
              <div className="k">
                <Icon name="ai" />
                {t('nav.agents')}
              </div>
              <div className="v">{fmt.num(ov.agents.total)}</div>
              <div className="s">
                {t('overview.stat.agents', { active: ov.agents.active, resting: ov.agents.resting })}
              </div>
            </Link>
            <Link href={`${base}/hosts`} className="card stat" style={{ textDecoration: 'none', color: 'inherit' }}>
              <div className="k">
                <Icon name="server" />
                {t('nav.hosts')}
              </div>
              <div className="v">
                {fmt.num(ov.hosts.online)}
                <span className="muted" style={{ fontSize: 20 }}>
                  /{fmt.num(ov.hosts.total)}
                </span>
              </div>
              <div className="s">
                {ov.hosts.total === 0
                  ? t('overview.stat.noHosts')
                  : allRunning
                    ? t('overview.stat.hostsOk')
                    : t('overview.stat.hostsOff', { count: ov.hosts.total - ov.hosts.online })}
              </div>
            </Link>
          </div>

          <div className="split">
            <div className="col">
              <section className="card" aria-labelledby="attn-h">
                <div className="card-h">
                  <h2 id="attn-h" className="h2">
                    {t('overview.attn.title')}
                  </h2>
                  <span className="badge">{fmt.num(attention.length)}</span>
                </div>
                <div className="list">
                  {attention.length === 0 ? (
                    <div className="li">
                      <span className="ok">
                        <Icon name="check" />
                      </span>
                      <div className="small muted">{t('overview.attn.empty')}</div>
                    </div>
                  ) : (
                    attention.slice(0, 6).map((a, i) => {
                      const d = a.data;
                      const tone = a.severity === 'error' ? 'd-red' : a.severity === 'warn' ? 'd-amber' : 'd-gray';
                      let title = '';
                      let desc = '';
                      let action: React.ReactNode = null;
                      if (a.kind === 'disk') {
                        title = t('overview.attn.diskT', {
                          name: str(d.hostName ?? d.name),
                          pct: num(d.usedPct ?? d.pct),
                        });
                        desc = t('overview.attn.diskD', { free: fmt.disk(num(d.freeGb)) });
                        action = (
                          <Link href={`${base}/hosts/${a.targetId}`} className="btn btn-secondary btn-sm">
                            {t('overview.attn.viewHost')}
                          </Link>
                        );
                      } else if (a.kind === 'backup') {
                        title = t('overview.attn.backupT', { count: num(d.count, 1) });
                        desc = t('overview.attn.backupD', { names: str(d.names) });
                        action = (
                          <Link href={`${base}/backups`} className="btn btn-secondary btn-sm">
                            {t('overview.attn.enableBackup')}
                          </Link>
                        );
                      } else if (a.kind === 'invite') {
                        const who = str(d.name) || str(d.email);
                        title = t('overview.attn.inviteT', { who });
                        desc = t('overview.attn.inviteD', {
                          days: num(d.sentDaysAgo ?? d.days),
                          left: num(d.expiresInDays ?? d.left, 7),
                        });
                        action = manage && str(d.email) ? <ResendInvite email={str(d.email)} label={who} /> : null;
                      } else {
                        title = t('overview.attn.offlineT', { name: str(d.hostName ?? d.name) });
                        desc = t('overview.attn.offlineD', {
                          minutes: d.lastSeenAt
                            ? Math.max(1, Math.round((Date.now() - new Date(str(d.lastSeenAt)).getTime()) / 60_000))
                            : num(d.minutes),
                        });
                        action = (
                          <Link href={`${base}/hosts/${a.targetId}`} className="btn btn-secondary btn-sm">
                            {t('overview.attn.viewHost')}
                          </Link>
                        );
                      }
                      return (
                        // biome-ignore lint/suspicious/noArrayIndexKey: attention items have no stable id beyond target+kind
                        <div className="li" key={`${a.kind}-${a.targetId}-${i}`}>
                          <span className={`dot ${tone}`} aria-hidden="true" />
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div style={{ fontWeight: 500 }}>{title}</div>
                            <div className="small muted">{desc}</div>
                          </div>
                          {action}
                        </div>
                      );
                    })
                  )}
                </div>
                {attention.length > 6 ? (
                  <div className="card-f">
                    <span>{t('overview.attn.more', { count: attention.length - 6 })}</span>
                    <Link href={`${base}/hosts`} className="link">
                      {t('nav.hosts')}
                    </Link>
                  </div>
                ) : null}
              </section>

              <section className="card" aria-labelledby="ai-h">
                <div className="card-h">
                  <h2 id="ai-h" className="h2">
                    {t('overview.ai.title')}
                  </h2>
                  <Link href={`${base}/agents`} className="link small">
                    {t('common.viewAll')}
                  </Link>
                </div>
                <div className="list">
                  {ov.activeAgents.length === 0 ? (
                    <div className="li small muted">{t('overview.ai.empty')}</div>
                  ) : (
                    ov.activeAgents.slice(0, 5).map((a) => (
                      <div className="li" key={a.id}>
                        <span className="av ai" aria-hidden="true">
                          <Icon name="ai" />
                        </span>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ fontWeight: 500 }}>{a.task || t('agents.noTask')}</div>
                          <div className="small muted">
                            {a.onEmployeeMachine && a.machine
                              ? t('overview.ai.lineOnMachine', { name: a.name, tool: a.tool, machine: a.machine.name })
                              : t('overview.ai.line', { name: a.name, tool: a.tool, owner: a.owner.name })}
                          </div>
                        </div>
                        <Status
                          tone={
                            a.status === 'active'
                              ? 'green'
                              : a.status === 'paused'
                                ? 'amber'
                                : a.status === 'stopped'
                                  ? 'red'
                                  : 'gray'
                          }
                          className="small"
                        >
                          {t(`common.agentStatus.${a.status}`)}
                        </Status>
                        <Link href={`${base}/agents/${a.id}`} className="btn btn-secondary btn-sm">
                          <Icon name="eye" />
                          {t('common.view')}
                        </Link>
                      </div>
                    ))
                  )}
                </div>
              </section>

              <section aria-labelledby="ses-h">
                <div
                  style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}
                >
                  <h2 id="ses-h" className="h2">
                    {t('overview.sessions.title')}
                  </h2>
                  <span className="small muted">{t('overview.sessions.count', { count: sessions.length })}</span>
                </div>
                <div className="tbl">
                  <table className="t">
                    <thead>
                      <tr>
                        <th scope="col" style={{ width: '30%' }}>
                          {t('overview.sessions.who')}
                        </th>
                        <th scope="col" style={{ width: '30%' }}>
                          {t('overview.sessions.machine')}
                        </th>
                        <th scope="col" style={{ width: '24%' }}>
                          {t('overview.sessions.how')}
                        </th>
                        <th scope="col" style={{ width: '16%' }} className="r">
                          {t('overview.sessions.since')}
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {sessions.length === 0 ? (
                        <tr>
                          <td colSpan={4} className="small muted">
                            {t('overview.sessions.empty')}
                          </td>
                        </tr>
                      ) : (
                        sessions.map((s) => (
                          <tr key={s.id}>
                            <td>
                              <span className="st">
                                <span className={`av${s.actorType === 'agent' ? ' ai' : ''}`} aria-hidden="true">
                                  {s.actorType === 'agent' ? 'AI' : initials(s.actorLabel)}
                                </span>
                                {s.actorLabel}
                              </span>
                            </td>
                            <td>{s.targetLabel}</td>
                            <td className="muted">
                              {td(
                                `overview.sessions.mode.${typeof s.meta?.mode === 'string' ? s.meta.mode : 'use'}`,
                                undefined,
                                t('overview.sessions.mode.use'),
                              )}
                            </td>
                            <td className="r num">{fmt.time(s.at)}</td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </section>
            </div>

            <div className="rail">
              <section className="card" aria-labelledby="res-h">
                <div className="card-h">
                  <h2 id="res-h" className="h2">
                    {t('overview.res.title')}
                  </h2>
                  <Link href={`${base}/hosts`} className="link small">
                    {t('common.details')}
                  </Link>
                </div>
                <div className="card-b" style={{ display: 'grid', gap: 20 }}>
                  {hostPage.items.length === 0 ? (
                    <div className="small muted">
                      {t('overview.res.empty')}{' '}
                      {manage ? (
                        <Link className="link" href={`${base}/hosts?connect=1`}>
                          {t('hosts.connect')}
                        </Link>
                      ) : null}
                    </div>
                  ) : (
                    hostPage.items.map((h) => {
                      const diskRatio = h.diskGb ? h.diskUsedGb / h.diskGb : 0;
                      return (
                        <div key={h.id}>
                          <div
                            style={{
                              fontWeight: 500,
                              marginBottom: 10,
                              display: 'flex',
                              justifyContent: 'space-between',
                              gap: 8,
                            }}
                          >
                            <Link href={`${base}/hosts/${h.id}`} className="row-link">
                              <span className="cell-main">{h.name}</span>
                            </Link>
                            {h.status !== 'online' ? (
                              <Status tone="red" className="small">
                                {t(`common.hostStatus.${h.status}`)}
                              </Status>
                            ) : null}
                          </div>
                          <div style={{ display: 'grid', gap: 10 }}>
                            <MeterRow label="CPU" value={`${h.cpuPct}%`} ratio={h.cpuPct / 100} />
                            <MeterRow
                              label={t('overview.res.ram')}
                              value={`${fmt.dec(h.ramAllocatedMb / 1024, 0)} / ${fmt.ram(h.ramMb)}`}
                              ratio={h.ramMb ? h.ramAllocatedMb / h.ramMb : 0}
                            />
                            <MeterRow
                              label={t('overview.res.disk')}
                              value={`${fmt.disk(h.diskUsedGb)} / ${fmt.disk(h.diskGb)}`}
                              ratio={diskRatio}
                              warn={diskRatio >= 0.8}
                            />
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </section>

              <section className="card" aria-labelledby="act-h">
                <div className="card-h">
                  <h2 id="act-h" className="h2">
                    {t('common.recentActivity')}
                  </h2>
                  <Link href={`${base}/audit`} className="link small">
                    {t('nav.audit')}
                  </Link>
                </div>
                <div className="list">
                  {ov.recentAudit.length === 0 ? (
                    <div className="li small muted">{t('common.noActivity')}</div>
                  ) : (
                    ov.recentAudit.slice(0, 6).map((e) => (
                      <div key={e.id} className="li small" style={{ alignItems: 'flex-start' }}>
                        <span className="num muted" style={{ width: 44, flex: 'none' }}>
                          {fmt.time(e.at)}
                        </span>
                        <span className={e.actorType === 'agent' ? 'ai-t' : undefined}>{auditSentence(e, td)}</span>
                      </div>
                    ))
                  )}
                </div>
              </section>
            </div>
          </div>
        </main>
      </I18nProvider>
    </>
  );
}
