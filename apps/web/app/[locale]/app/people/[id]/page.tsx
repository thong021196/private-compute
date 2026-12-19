import { agents, audit, type MemberDto, machines, members, type SessionDto } from '@pc/core';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { Icon } from '@/components/Icon';
import { I18nProvider } from '@/components/i18n/I18nProvider';
import { EditMember, MemberSessionActions, OffboardWizard, ReactivateButton } from '@/components/people/PeopleClient';
import { Header } from '@/components/shell/Header';
import Link from '@/components/ui/Link';
import { LinkTabs } from '@/components/ui/LinkTabs';
import { initials, Status } from '@/components/ui/Status';
import { auditSentence } from '@/lib/audit-text';
import { loadAdminShell } from '@/lib/data';
import { clientMessages, resolveLocale, serverFmt, serverT } from '@/lib/i18n';
import { statusTone } from '@/lib/machine-ui';
import { memberTone, mfaKey } from '@/lib/member-ui';
import { canManage, requireStaff, type SearchParams, soft } from '@/lib/server';
import { describeUserAgent } from '@/lib/ua';

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const { t } = serverT(await resolveLocale(params));
  return { title: t('meta.people') };
}

export default async function MemberDetail({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string; id: string }>;
  searchParams: SearchParams;
}) {
  const locale = await resolveLocale(params);
  const { id } = await params;
  const { t, td } = serverT(locale);
  const { ctx, role, userId } = await requireStaff(locale, `/${locale}/app/people/${id}`);
  const sp = await searchParams;
  const tab = sp.tab === 'activity' ? 'activity' : 'overview';
  let p: MemberDto;
  try {
    p = await members.getMember(ctx, id);
  } catch {
    notFound();
  }
  const manage = canManage(role);
  const self = p.userId === userId;
  const [org, preview, groups, activity, theirMachines, theirAgents, sessions] = await Promise.all([
    loadAdminShell().then((s) => s.org),
    manage
      ? soft(members.offboardPreview(ctx, id), { machines: [], agents: [] }, 'offboardPreview')
      : Promise.resolve({ machines: [], agents: [] }),
    soft(members.listGroups(ctx), [], 'listGroups'),
    tab === 'activity'
      ? soft(audit.list(ctx, { targetId: id, limit: 30 }), { items: [], nextCursor: null, total: 0 }, 'audit')
      : Promise.resolve({ items: [], nextCursor: null, total: 0 }),
    soft(
      machines.listMachines(ctx, { ownerUserId: id, limit: 50 }).then((r) => r.items),
      [],
      'listMachines(owner)',
    ),
    soft(
      agents.listAgents(ctx, { ownerUserId: id, limit: 50 }).then((r) => r.items),
      [],
      'listAgents(owner)',
    ),
    manage || self
      ? soft(members.listSessions(ctx, id), [] as SessionDto[], 'listSessions')
      : Promise.resolve([] as SessionDto[]),
  ]);
  const fmt = serverFmt(locale, org.timezone);
  const base = `/${locale}/app`;
  const groupIds = groups.filter((g) => p.groups.includes(g.name) || p.groups.includes(g.id)).map((g) => g.id);
  const suspended = p.status === 'suspended';
  const canSignOut = manage && !self && p.role !== 'owner';
  const canReset = canSignOut && (p.role !== 'admin' || role === 'owner') && p.status !== 'invited';

  return (
    <I18nProvider locale={locale} timeZone={org.timezone} messages={clientMessages(locale, ['people'])}>
      <Header
        t={t}
        crumbs={[
          { label: org.name, href: base },
          { label: t('nav.people'), href: `${base}/people` },
          { label: p.name },
        ]}
      />
      <main id="main" className="wrap">
        <div className="oh">
          <div className="oh-l">
            <span className="av" style={{ width: 48, height: 48, fontSize: 16 }} aria-hidden="true">
              {initials(p.name)}
            </span>
            <div style={{ minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <h1 className="h1">{p.name}</h1>
                <span
                  className={`badge ${p.status === 'active' ? 'b-green' : p.status === 'invited' ? 'b-amber' : 'b-red'}`}
                >
                  {t(`common.memberStatus.${p.status}`)}
                </span>
              </div>
            </div>
          </div>
          {manage && !self && p.role !== 'owner' ? (
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {suspended ? (
                <ReactivateButton userId={p.userId} name={p.name} />
              ) : (
                <OffboardWizard userId={p.userId} name={p.name} machines={preview.machines} agents={preview.agents} />
              )}
            </div>
          ) : null}
        </div>
        <p className="oh-meta">
          <span>{p.email}</span>
          <span>{t(`common.role.${p.role}`)}</span>
          {p.groups.length ? <span>{t('people.d.groupLine', { groups: p.groups.join(', ') })}</span> : null}
          <span>{t(`common.mfa.${mfaKey(p.mfa)}`)}</span>
        </p>
        <LinkTabs
          label={p.name}
          current={tab}
          tabs={[
            { key: 'overview', label: t('people.d.tabOverview'), href: `${base}/people/${p.userId}` },
            { key: 'activity', label: t('people.d.tabActivity'), href: `${base}/people/${p.userId}?tab=activity` },
          ]}
        />
        {tab === 'overview' ? (
          <div className="split">
            <div className="col">
              <section className="card" aria-labelledby="pm-h">
                <div className="card-h">
                  <h2 id="pm-h" className="h2">
                    {t('nav.machines')}
                  </h2>
                  {manage && !suspended ? (
                    <Link href={`${base}/machines?new=1`} className="link small">
                      {t('people.d.provisionMore')}
                    </Link>
                  ) : null}
                </div>
                <div className="links">
                  {theirMachines.length === 0 ? (
                    <div className="li small muted">
                      {p.machineCount
                        ? t('people.d.machinesCount', { count: p.machineCount })
                        : t('people.d.noMachines')}
                    </div>
                  ) : (
                    theirMachines.map((m) => (
                      <Link key={m.id} href={`${base}/machines/${m.id}`} className="lnk">
                        <span className="otile">
                          <Icon name={m.kind === 'physical' ? 'pc' : 'monitor'} />
                        </span>
                        <span style={{ flex: 1, minWidth: 0 }}>
                          <span className="t1" style={{ display: 'block' }}>
                            {m.name}
                          </span>
                          <span className="t2">
                            {td(`common.kind.${m.kind}`, undefined, m.kind)}
                            {m.kind === 'physical'
                              ? ''
                              : ` · ${t('common.spec', { vcpu: m.vcpu, ram: fmt.ram(m.ramMb) })}${m.hostName ? ` · ${m.hostName}` : ''}`}
                          </span>
                        </span>
                        <Status tone={statusTone(m.status)} className="small">
                          {td(`common.machineStatus.${m.status}`, undefined, m.status)}
                        </Status>
                      </Link>
                    ))
                  )}
                </div>
              </section>
              <section className="card" aria-labelledby="pa-h">
                <div className="card-h">
                  <h2 id="pa-h" className="h2">
                    {t('people.d.agents')}
                  </h2>
                </div>
                <div className="links">
                  {theirAgents.length === 0 ? (
                    <div className="li small muted">{t('people.d.noAgents')}</div>
                  ) : (
                    theirAgents.map((a) => (
                      <Link key={a.id} href={`${base}/agents/${a.id}`} className="lnk">
                        <span className="otile ai">
                          <Icon name="ai" />
                        </span>
                        <span style={{ flex: 1, minWidth: 0 }}>
                          <span className="t1" style={{ display: 'block' }}>
                            {a.name}
                          </span>
                          <span className="t2">{a.machine ? `${a.tool} · ${a.machine.name}` : a.tool}</span>
                        </span>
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
                          {td(`common.agentStatus.${a.status}`, undefined, a.status)}
                        </Status>
                      </Link>
                    ))
                  )}
                </div>
              </section>
            </div>
            <div className="rail">
              <section className="card" aria-labelledby="pp-h">
                <div className="card-h">
                  <h2 id="pp-h" className="h2">
                    {t('common.properties')}
                  </h2>
                </div>
                <div className="card-b">
                  <dl className="kv">
                    <dt>{t('people.d.email')}</dt>
                    <dd>{p.email}</dd>
                    <dt>{t('people.role')}</dt>
                    <dd>{t(`common.role.${p.role}`)}</dd>
                    <dt>{t('people.group')}</dt>
                    <dd>{p.groups.join(', ') || t('common.dash')}</dd>
                    <dt>{t('people.col.mfa')}</dt>
                    <dd>{t(`common.mfa.${mfaKey(p.mfa)}`)}</dd>
                    <dt>{t('people.col.status')}</dt>
                    <dd>
                      <Status tone={memberTone(p.status)}>{t(`common.memberStatus.${p.status}`)}</Status>
                    </dd>
                    {(p as MemberDto & { joinedAt?: string | null }).joinedAt ? (
                      <>
                        <dt>{t('people.d.joined')}</dt>
                        <dd>{fmt.date((p as MemberDto & { joinedAt?: string }).joinedAt as string)}</dd>
                      </>
                    ) : null}
                    <dt>{t('people.col.last')}</dt>
                    <dd>{p.lastSeenAt ? fmt.cal(p.lastSeenAt) : t('common.dash')}</dd>
                  </dl>
                </div>
                {manage && !self ? (
                  <div className="card-f">
                    <span>{t('people.d.editHint')}</span>
                    <EditMember
                      userId={p.userId}
                      role={p.role}
                      groupIds={groupIds}
                      groups={groups}
                      canSetAdmin={role === 'owner' || role === 'admin'}
                    />
                  </div>
                ) : null}
              </section>
              {manage || self ? (
                <section className="card" aria-labelledby="ps-h">
                  <div className="card-h">
                    <div>
                      <h2 id="ps-h" className="h2">
                        {t('people.d.sess.title')}
                      </h2>
                      <div className="small muted" style={{ marginTop: 2 }}>
                        {sessions.length
                          ? t('people.d.sess.count', { count: sessions.length })
                          : t('people.d.sess.none')}
                      </div>
                    </div>
                  </div>
                  {sessions.length ? (
                    <div className="list">
                      {sessions.slice(0, 6).map((x) => {
                        const d = describeUserAgent(x.userAgent);
                        return (
                          <div key={x.id} className="li">
                            <span className="otile">
                              <Icon name={d && /iOS|iPadOS|Android/.test(d.os) ? 'pc' : 'monitor'} />
                            </span>
                            <div style={{ flex: 1, minWidth: 0 }}>
                              <div style={{ fontWeight: 500 }}>
                                {d ? t('people.d.sess.device', d) : t('people.d.sess.unknown')}
                              </div>
                              <div className="small muted">
                                {t('people.d.sess.since', { when: fmt.cal(x.createdAt) })}
                                {x.ip ? (
                                  <>
                                    {' · '}
                                    <span className="mono">{x.ip}</span>
                                  </>
                                ) : null}
                                {x.mfaPassed ? '' : ` · ${t('people.d.sess.pending')}`}
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : null}
                  {canSignOut || canReset ? (
                    <div className="card-f">
                      <span>
                        {!canReset && p.role === 'admin' ? t('people.d.sess.resetNo') : t('people.d.sess.foot')}
                      </span>
                      <MemberSessionActions
                        userId={p.userId}
                        name={p.name}
                        canSignOut={canSignOut}
                        canReset={canReset}
                        hasSessions={sessions.length > 0}
                      />
                    </div>
                  ) : null}
                </section>
              ) : null}
            </div>
          </div>
        ) : (
          <div className="card">
            <div className="list">
              {activity.items.length === 0 ? (
                <div className="empty">
                  <div className="h3">{t('common.noActivity')}</div>
                  <div className="small muted">{t('common.noActivityHint')}</div>
                </div>
              ) : (
                activity.items.map((e) => (
                  <div key={e.id} className="li small">
                    <span className="num muted" style={{ width: 110, flex: 'none' }}>
                      {fmt.cal(e.at)}
                    </span>
                    <span>{auditSentence(e, td)}</span>
                  </div>
                ))
              )}
            </div>
            <div className="card-f">
              <span>{t('people.d.onlyTheirs', { name: p.name })}</span>
              <Link href={`${base}/audit?target=${p.userId}`} className="link">
                {t('common.openInAudit')}
              </Link>
            </div>
          </div>
        )}
      </main>
    </I18nProvider>
  );
}
