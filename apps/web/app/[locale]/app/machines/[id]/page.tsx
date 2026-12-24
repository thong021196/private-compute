import { type AgentDto, agents, audit, hosts, type MachineDto, machines } from '@pc/core';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { Icon } from '@/components/Icon';
import { I18nProvider } from '@/components/i18n/I18nProvider';
import { AssignOwner } from '@/components/machines/AddPc';
import {
  AccessEditor,
  BackupNowButton,
  ConsentPanel,
  DeleteMachine,
  PowerButton,
  RenameMachine,
  ResizeMachine,
} from '@/components/machines/MachineClient';
import { RestoreLaunchers } from '@/components/machines/RestoreClient';
import { Header } from '@/components/shell/Header';
import Link from '@/components/ui/Link';
import { LinkTabs } from '@/components/ui/LinkTabs';
import { initials, MeterRow, Status } from '@/components/ui/Status';
import { actorName, auditSentence } from '@/lib/audit-text';
import { loadAdminShell } from '@/lib/data';
import { clientMessages, resolveLocale, serverFmt, serverT } from '@/lib/i18n';
import { kindBadge, sizeOf, statusTone } from '@/lib/machine-ui';
import { canManage, requireStaff, type SearchParams, soft } from '@/lib/server';

const TABS = ['overview', 'access', 'backups', 'activity', 'settings'] as const;
type Tab = (typeof TABS)[number];

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string; id: string }>;
}): Promise<Metadata> {
  const { t } = serverT(await resolveLocale(params));
  return { title: t('meta.machines') };
}

export default async function MachineDetail({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string; id: string }>;
  searchParams: SearchParams;
}) {
  const locale = await resolveLocale(params);
  const { id } = await params;
  const { t, td } = serverT(locale);
  const { ctx, role, userId } = await requireStaff(locale, `/${locale}/app/machines/${id}`);
  const sp = await searchParams;
  const tabParam = typeof sp.tab === 'string' ? sp.tab : 'overview';
  const tab: Tab = (TABS as readonly string[]).includes(tabParam) ? (tabParam as Tab) : 'overview';
  let m: MachineDto;
  try {
    m = await machines.getMachine(ctx, id);
  } catch {
    notFound();
  }
  const [org, host, templates, activity, backups, attached, access] = await Promise.all([
    loadAdminShell().then((s) => s.org),
    m.hostId ? soft(hosts.getHost(ctx, m.hostId), null, 'getHost') : Promise.resolve(null),
    soft(machines.listTemplates(ctx), [], 'listTemplates'),
    tab === 'overview' || tab === 'activity'
      ? soft(
          audit.list(ctx, { targetId: id, limit: tab === 'activity' ? 30 : 3 }),
          { items: [], nextCursor: null, total: 0 },
          'audit',
        )
      : Promise.resolve({ items: [], nextCursor: null, total: 0 }),
    tab === 'backups' && m.kind !== 'physical'
      ? soft(machines.listBackups(ctx, id), [], 'listBackups')
      : Promise.resolve([]),
    m.kind === 'employee' || m.kind === 'physical'
      ? soft(agents.listForMachine(ctx, id), [] as AgentDto[], 'listForMachine')
      : Promise.resolve([] as AgentDto[]),
    m.kind === 'shared' && tab === 'access'
      ? soft(machines.getAccess(ctx, id), null, 'getAccess')
      : Promise.resolve(null),
  ]);
  const fmt = serverFmt(locale, org.timezone);
  const manage = canManage(role);
  const base = `/${locale}/app`;
  const own = m.owner?.userId === userId;
  const isAgent = m.kind === 'agent';
  const isShared = m.kind === 'shared';
  const isPhys = m.kind === 'physical';
  const needConsent = (m.kind === 'employee' || isPhys) && !own;
  const ownerShort = (m.owner?.name ?? '').split(' ').slice(-1)[0] || t('machines.consent.theUser');
  const spec = isPhys ? fmt.ram(m.ramMb) : t('common.spec', { vcpu: m.vcpu, ram: fmt.ram(m.ramMb) });
  const where = isPhys ? (m.location ?? t('common.dash')) : (m.hostName ?? t('common.dash'));
  const tplName = isPhys
    ? t('machines.d.noTemplate')
    : (templates.find((x) => x.id === m.templateId)?.name ?? t('common.dash'));
  const agentHere: { id: string; name: string; tool?: string } | null =
    m.agent ?? (attached[0] ? { id: attached[0].id, name: attached[0].name, tool: attached[0].tool } : null);
  const openHref = isAgent && m.agent ? `${base}/agents/${m.agent.id}` : `/${locale}/session/${m.id}`;
  const openLabel = isAgent
    ? t('machines.d.watchAi')
    : own
      ? t('machines.d.openMine')
      : needConsent
        ? null
        : t('machines.d.open');
  const freeRamGb = host ? Math.max(0, (host.ramMb - host.ramAllocatedMb) / 1024) : null;

  return (
    <I18nProvider
      locale={locale}
      timeZone={org.timezone}
      messages={clientMessages(locale, ['machines', 'provision', 'backups', 'addpc'])}
    >
      <Header
        t={t}
        crumbs={[
          { label: org.name, href: base },
          { label: t('nav.machines'), href: `${base}/machines` },
          { label: m.name },
        ]}
      />
      <main id="main" className="wrap">
        <div className="oh">
          <div className="oh-l">
            <span className={`otile lg${isAgent ? ' ai' : ''}`}>
              <Icon name={isPhys ? 'pc' : 'monitor'} size={22} />
            </span>
            <div style={{ minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <h1 className="h1">{m.name}</h1>
                <span className={kindBadge(m.kind)}>{t(`common.kind.${m.kind}`)}</span>
              </div>
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {!isPhys && m.status === 'running' ? <PowerButton machineId={m.id} name={m.name} action="restart" /> : null}
            {!isPhys && m.status === 'stopped' ? <PowerButton machineId={m.id} name={m.name} action="start" /> : null}
            {openLabel ? (
              <Link href={openHref} className="btn btn-primary">
                {openLabel}
                <Icon name="arrow" />
              </Link>
            ) : (
              <Link href={`?tab=access`} className="btn btn-primary" scroll={false}>
                <Icon name="eye" />
                {t('machines.consent.askView')}
              </Link>
            )}
          </div>
        </div>
        <p className="oh-meta">
          <Status tone={statusTone(m.status)}>{t(`common.machineStatus.${m.status}`)}</Status>
          <span>{m.os}</span>
          <span className="num">{spec}</span>
          <span>{where}</span>
        </p>
        <LinkTabs
          label={m.name}
          current={tab}
          tabs={TABS.map((k) => ({
            key: k,
            label: t(`machines.tabs.${k}`),
            href: k === 'overview' ? `${base}/machines/${m.id}` : `${base}/machines/${m.id}?tab=${k}`,
          }))}
        />

        {tab === 'overview' ? (
          <div className="split">
            <div className="col">
              <section className="card" aria-labelledby="health-h">
                <div className="card-h">
                  <h2 id="health-h" className="h2">
                    {t('machines.d.health')}
                  </h2>
                  {host?.lastSeenAt ? (
                    <span className="small muted">{t('machines.d.updated', { when: fmt.cal(host.lastSeenAt) })}</span>
                  ) : null}
                </div>
                <div className="card-b" style={{ display: 'grid', gap: 14 }}>
                  {host ? (
                    <MeterRow
                      label={t('machines.d.hostCpu', { host: host.name })}
                      value={`${host.cpuPct}%`}
                      ratio={host.cpuPct / 100}
                    />
                  ) : null}
                  <MeterRow
                    label={t('machines.d.ram')}
                    value={fmt.ram(m.ramMb)}
                    ratio={host?.ramMb ? m.ramMb / host.ramMb : 0}
                  />
                  <MeterRow
                    label={t('machines.d.disk')}
                    value={fmt.disk(m.diskGb)}
                    ratio={host?.diskGb ? m.diskGb / host.diskGb : 0}
                  />
                  <p className="xs muted" style={{ margin: 0 }}>
                    {host ? t('machines.d.shareOfHost') : t('machines.d.physicalNote')}
                  </p>
                </div>
              </section>
              <section className="card" aria-labelledby="ai-h">
                <div className="card-h">
                  <h2 id="ai-h" className="h2">
                    {t('machines.d.aiTitle')}
                  </h2>
                  {agentHere ? (
                    <Link href={`${base}/agents/${agentHere.id}`} className="link small">
                      {t('machines.d.openAgent')}
                    </Link>
                  ) : null}
                </div>
                <div className="card-b" style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
                  <span className="av ai" style={{ width: 32, height: 32 }} aria-hidden="true">
                    <Icon name="ai" />
                  </span>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 500 }}>
                      {isAgent
                        ? t('machines.d.aiOwnT', { name: m.agent?.name ?? '' })
                        : agentHere
                          ? t('machines.d.aiAttachedT', { name: agentHere.name, tool: agentHere.tool ?? '' })
                          : t('machines.d.aiNoneT')}
                    </div>
                    <div className="small muted" style={{ marginTop: 2 }}>
                      {isAgent
                        ? t('machines.d.aiOwnD')
                        : agentHere
                          ? t('machines.d.aiAttachedD', { who: m.owner?.name ?? '' })
                          : t('machines.d.aiNoneD')}
                    </div>
                  </div>
                </div>
              </section>
              <section className="card" aria-labelledby="act-h">
                <div className="card-h">
                  <h2 id="act-h" className="h2">
                    {t('common.recentActivity')}
                  </h2>
                  <Link href={`${base}/machines/${m.id}?tab=activity`} className="link small" scroll={false}>
                    {t('common.viewAll')}
                  </Link>
                </div>
                <div className="list">
                  {activity.items.length === 0 ? (
                    <div className="li small muted">{t('common.noActivity')}</div>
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
              </section>
            </div>
            <div className="rail">
              <section className="card" aria-labelledby="props-h">
                <div className="card-h">
                  <h2 id="props-h" className="h2">
                    {t('common.properties')}
                  </h2>
                </div>
                <div className="card-b">
                  <dl className="kv">
                    <dt>{t('machines.d.kind')}</dt>
                    <dd>{t(`common.kind.${m.kind}`)}</dd>
                    <dt>{t('machines.d.os')}</dt>
                    <dd>{m.os}</dd>
                    <dt>{t('machines.col.spec')}</dt>
                    <dd className="num">{spec}</dd>
                    <dt>{t('machines.d.where')}</dt>
                    <dd>{where}</dd>
                    <dt>{t('machines.d.template')}</dt>
                    <dd>{tplName}</dd>
                    <dt>{t('machines.col.backup')}</dt>
                    <dd>{t(`common.backupMode.${m.backupMode}`)}</dd>
                    <dt>{t('machines.d.created')}</dt>
                    <dd>{fmt.date(m.createdAt)}</dd>
                    <dt>{t('machines.d.id')}</dt>
                    <dd className="mono">{m.id}</dd>
                  </dl>
                </div>
              </section>
              <section className="card" aria-labelledby="links-h">
                <div className="card-h">
                  <h2 id="links-h" className="h2">
                    {t('common.links')}
                  </h2>
                </div>
                <div className="links">
                  {m.owner ? (
                    <Link href={`${base}/people/${m.owner.userId}`} className="lnk">
                      <span className="otile">
                        <Icon name="user" />
                      </span>
                      <span style={{ flex: 1, minWidth: 0 }}>
                        <span className="t2" style={{ display: 'block' }}>
                          {t('machines.col.user')}
                        </span>
                        <span className="t1">{m.owner.name}</span>
                      </span>
                      <Icon name="right" />
                    </Link>
                  ) : null}
                  {m.agent ? (
                    <Link href={`${base}/agents/${m.agent.id}`} className="lnk">
                      <span className="otile ai">
                        <Icon name="ai" />
                      </span>
                      <span style={{ flex: 1, minWidth: 0 }}>
                        <span className="t2" style={{ display: 'block' }}>
                          {t('common.kind.agent')}
                        </span>
                        <span className="t1">{m.agent.name}</span>
                      </span>
                      <Icon name="right" />
                    </Link>
                  ) : null}
                  {m.hostId ? (
                    <Link href={`${base}/hosts/${m.hostId}`} className="lnk">
                      <span className="otile">
                        <Icon name="server" />
                      </span>
                      <span style={{ flex: 1, minWidth: 0 }}>
                        <span className="t2" style={{ display: 'block' }}>
                          {t('machines.col.host')}
                        </span>
                        <span className="t1">{m.hostName}</span>
                      </span>
                      <Icon name="right" />
                    </Link>
                  ) : null}
                  <Link href={`${base}/machines/${m.id}?tab=backups`} className="lnk" scroll={false}>
                    <span className="otile">
                      <Icon name="backup" />
                    </span>
                    <span style={{ flex: 1, minWidth: 0 }}>
                      <span className="t2" style={{ display: 'block' }}>
                        {t('machines.col.backup')}
                      </span>
                      <span className="t1">{t(`common.backupMode.${m.backupMode}`)}</span>
                    </span>
                    <Icon name="right" />
                  </Link>
                </div>
              </section>
            </div>
          </div>
        ) : null}

        {tab === 'access' ? (
          <div className="split">
            <div className="col">
              <section className="card" aria-labelledby="who-h">
                <div className="card-h">
                  <h2 id="who-h" className="h2">
                    {t('machines.access.title')}
                  </h2>
                  {isShared && manage ? (
                    <AccessEditor
                      machineId={m.id}
                      current={(access ?? []).map((a) => ({ userId: a.userId, name: a.name, email: a.email ?? '' }))}
                    />
                  ) : null}
                </div>
                <div className="list">
                  {isAgent && m.agent ? (
                    <div className="li">
                      <span className="av ai" aria-hidden="true">
                        AI
                      </span>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ fontWeight: 500 }}>{m.agent.name}</div>
                        <div className="small muted">{t('machines.access.agentUses')}</div>
                      </div>
                    </div>
                  ) : null}
                  {m.owner ? (
                    <div className="li">
                      <span className="av" aria-hidden="true">
                        {initials(m.owner.name)}
                      </span>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ fontWeight: 500 }}>{m.owner.name}</div>
                        <div className="small muted">
                          {isAgent ? t('machines.access.inCharge') : t('machines.access.primary')}
                        </div>
                      </div>
                    </div>
                  ) : null}
                  {isShared
                    ? (access ?? []).map((a) => (
                        <div className="li" key={a.userId}>
                          <span className="av" aria-hidden="true">
                            {initials(a.name)}
                          </span>
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div style={{ fontWeight: 500 }}>{a.name}</div>
                            <div className="small muted">{t('machines.access.granted')}</div>
                          </div>
                        </div>
                      ))
                    : null}
                  {isShared && !access ? (
                    <div className="li small muted">{t('machines.peopleCount', { count: m.accessCount })}</div>
                  ) : null}
                </div>
                <div className="card-f">
                  <span>
                    {isShared
                      ? t('machines.access.noteShared')
                      : isAgent
                        ? t('machines.access.noteAgent')
                        : t('machines.access.noteEmployee')}
                  </span>
                </div>
              </section>
              <section className="card" aria-labelledby="view-h">
                <div className="card-h">
                  <h2 id="view-h" className="h2">
                    {t('machines.consent.title')}
                  </h2>
                </div>
                <div className="card-b">
                  {own ? (
                    <div className="note">
                      <Icon name="info" />
                      <span>{t('machines.consent.own')}</span>
                    </div>
                  ) : needConsent ? (
                    <ConsentPanel machineId={m.id} machineName={m.name} ownerShort={ownerShort} locale={locale} />
                  ) : (
                    <>
                      <div className="note">
                        <Icon name="info" />
                        <span>{isAgent ? t('machines.consent.agentNote') : t('machines.consent.sharedNote')}</span>
                      </div>
                      <div style={{ marginTop: 12 }}>
                        <Link href={`/${locale}/session/${m.id}`} className="btn btn-secondary btn-sm">
                          <Icon name="eye" />
                          {t('machines.consent.viewNow')}
                        </Link>
                      </div>
                    </>
                  )}
                </div>
              </section>
            </div>
            <div className="rail">
              <section className="card" aria-labelledby="how-h">
                <div className="card-h">
                  <h2 id="how-h" className="h2">
                    {t('machines.how.title')}
                  </h2>
                </div>
                <div className="card-b">
                  <dl className="kv">
                    <dt>{t('machines.how.browser')}</dt>
                    <dd>{t('common.on')}</dd>
                    <dt>{t('machines.how.apps')}</dt>
                    <dd>{t('machines.how.appsV')}</dd>
                    <dt>{t('machines.how.from')}</dt>
                    <dd>{t(`machines.how.fromV.${org.policies.session.from}`)}</dd>
                    <dt>{t('machines.how.clipboard')}</dt>
                    <dd>{org.policies.session.clipboardOut ? t('machines.how.allowed') : t('machines.how.blocked')}</dd>
                    <dt>{t('machines.how.files')}</dt>
                    <dd>
                      {org.policies.session.download ? t('machines.how.allowedLogged') : t('machines.how.blocked')}
                    </dd>
                  </dl>
                </div>
                <div className="card-f">
                  <span>{t('common.appliesToOrg')}</span>
                  {manage ? (
                    <Link href={`${base}/settings/session`} className="link">
                      {t('common.changePolicy')}
                    </Link>
                  ) : null}
                </div>
              </section>
            </div>
          </div>
        ) : null}

        {tab === 'backups' ? (
          isPhys ? (
            <div className="note">
              <Icon name="info" />
              <span>{t('machines.bk.physical')}</span>
            </div>
          ) : (
            <>
              <div className="grid g3" style={{ marginBottom: 16 }}>
                <div className="card stat">
                  <div className="k">{t('machines.bk.last')}</div>
                  <div className="v" style={{ fontSize: 20, lineHeight: '28px' }}>
                    {m.lastBackupAt ? fmt.short(m.lastBackupAt) : t('common.never')}
                  </div>
                  <div className="s">
                    {backups[0] ? `${fmt.dec(backups[0].sizeBytes / 1024 ** 3)} GB` : t('machines.bk.notOn')}
                  </div>
                </div>
                <div className="card stat">
                  <div className="k">{t('machines.bk.where')}</div>
                  <div className="v" style={{ fontSize: 20, lineHeight: '28px' }}>
                    {t(`common.backupMode.${m.backupMode}`)}
                  </div>
                  <div className="s">{t('machines.bk.byPolicy')}</div>
                </div>
                <div className="card stat">
                  <div className="k">{t('machines.bk.restoreTest')}</div>
                  <div className="v" style={{ fontSize: 20, lineHeight: '28px' }}>
                    {backups.some((b) => b.status === 'verified') ? t('machines.bk.passed') : t('machines.bk.notYet')}
                  </div>
                  <div className="s">{t('machines.bk.weekly')}</div>
                </div>
              </div>
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: 12,
                  flexWrap: 'wrap',
                  marginBottom: 12,
                }}
              >
                <h2 className="h2">{t('machines.bk.list')}</h2>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                  {manage || own ? (
                    <RestoreLaunchers
                      machine={{ id: m.id, name: m.name, status: m.status, ramMb: m.ramMb }}
                      backups={backups}
                      canMachine={manage}
                      locale={locale}
                      orgLocale={org.locale}
                    />
                  ) : null}
                  {manage ? <BackupNowButton machineIds={[m.id]} /> : null}
                </div>
              </div>
              <div className="tbl">
                <table className="t">
                  <thead>
                    <tr>
                      <th scope="col" style={{ width: '28%' }}>
                        {t('machines.bk.when')}
                      </th>
                      <th scope="col" style={{ width: '18%' }}>
                        {t('machines.bk.size')}
                      </th>
                      <th scope="col" style={{ width: '34%' }}>
                        {t('machines.bk.where')}
                      </th>
                      <th scope="col" style={{ width: '20%' }}>
                        {t('machines.bk.result')}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {backups.length === 0 ? (
                      <tr>
                        <td colSpan={4} className="small muted">
                          {t('machines.bk.empty')}
                        </td>
                      </tr>
                    ) : (
                      backups.map((b) => (
                        <tr key={b.id}>
                          <td className="num">{fmt.short(b.startedAt)}</td>
                          <td className="num">
                            {b.sizeBytes ? `${fmt.dec(b.sizeBytes / 1024 ** 3)} GB` : t('common.dash')}
                          </td>
                          <td>{b.offsite ? t('machines.bk.both') : t('machines.bk.local')}</td>
                          <td>
                            <span
                              style={{
                                display: 'flex',
                                gap: 8,
                                justifyContent: 'space-between',
                                alignItems: 'center',
                                flexWrap: 'wrap',
                              }}
                            >
                              <Status tone={b.status === 'failed' ? 'red' : b.status === 'running' ? 'blue' : 'green'}>
                                {td(`machines.bk.st.${b.status}`, undefined, b.status)}
                              </Status>
                              {b.restorable && (manage || own) ? (
                                <Link
                                  href={`?tab=backups&restore=file&backup=${b.id}`}
                                  scroll={false}
                                  className="link small"
                                >
                                  {t('machines.restore.rowFiles')}
                                </Link>
                              ) : null}
                            </span>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </>
          )
        ) : null}

        {tab === 'activity' ? (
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
                    <span
                      className={
                        e.actorType === 'system' || e.actorType === 'host'
                          ? 'muted'
                          : e.actorType === 'agent'
                            ? 'ai-t'
                            : ''
                      }
                      style={{ width: 140, flex: 'none', overflow: 'hidden', textOverflow: 'ellipsis' }}
                    >
                      {actorName(e, td)}
                    </span>
                    <span>{auditSentence(e, td)}</span>
                  </div>
                ))
              )}
            </div>
            <div className="card-f">
              <span>{t('common.auditKept')}</span>
              <Link href={`${base}/audit?target=${m.id}`} className="link">
                {t('common.openInAudit')}
              </Link>
            </div>
          </div>
        ) : null}

        {tab === 'settings' ? (
          manage ? (
            <div style={{ display: 'grid', gap: 16 }}>
              <RenameMachine machineId={m.id} name={m.name} />
              {isPhys ? (
                <AssignOwner
                  machineId={m.id}
                  owner={m.owner ? { userId: m.owner.userId, name: m.owner.name, email: '' } : null}
                />
              ) : null}
              <ResizeMachine
                machineId={m.id}
                current={sizeOf(m.ramMb)}
                freeRamGb={freeRamGb}
                disabled={isPhys}
                note={
                  isPhys
                    ? t('machines.settings.sizePhys')
                    : t('machines.settings.sizeNote', { host: m.hostName ?? '', free: fmt.dec(freeRamGb ?? 0, 0) })
                }
              />
              <DeleteMachine
                machineId={m.id}
                name={m.name}
                locale={locale}
                note={isPhys ? t('machines.settings.deletePhys') : t('machines.settings.deleteVm')}
              />
            </div>
          ) : (
            <div className="note">
              <Icon name="lock" />
              <span>{t('errors.FORBIDDEN')}</span>
            </div>
          )
        ) : null}
      </main>
    </I18nProvider>
  );
}
