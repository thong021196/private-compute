import { audit, type HostDto, hosts, machines } from '@pc/core';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { HostNameForm, IncidentSim, RemoveHost } from '@/components/hosts/HostsClient';
import { Icon } from '@/components/Icon';
import { I18nProvider } from '@/components/i18n/I18nProvider';
import { Header } from '@/components/shell/Header';
import Link from '@/components/ui/Link';
import { LinkTabs } from '@/components/ui/LinkTabs';
import { MeterRow, Status } from '@/components/ui/Status';
import { auditSentence } from '@/lib/audit-text';
import { loadAdminShell } from '@/lib/data';
import { clientMessages, resolveLocale, serverFmt, serverT } from '@/lib/i18n';
import { statusTone } from '@/lib/machine-ui';
import { canManage, requireStaff, type SearchParams, soft } from '@/lib/server';

const TABS = ['overview', 'machines', 'incident', 'activity', 'settings'] as const;
type Tab = (typeof TABS)[number];
const LATEST_AGENT = '2.4.1';
const atLeast = (v: string, min: string) => v.localeCompare(min, 'en', { numeric: true }) >= 0;

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const { t } = serverT(await resolveLocale(params));
  return { title: t('meta.hosts') };
}

export default async function HostDetail({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string; id: string }>;
  searchParams: SearchParams;
}) {
  const locale = await resolveLocale(params);
  const { id } = await params;
  const { t, td } = serverT(locale);
  const { ctx, role } = await requireStaff(locale, `/${locale}/app/hosts/${id}`);
  const sp = await searchParams;
  const tabParam = typeof sp.tab === 'string' ? sp.tab : 'overview';
  const tab: Tab = (TABS as readonly string[]).includes(tabParam) ? (tabParam as Tab) : 'overview';
  let h: HostDto;
  try {
    h = await hosts.getHost(ctx, id);
  } catch {
    notFound();
  }
  const [org, ms, activity, bk] = await Promise.all([
    loadAdminShell().then((s) => s.org),
    tab === 'machines' || tab === 'overview' || tab === 'incident'
      ? soft(machines.listMachines(ctx, { hostId: id, limit: 100 }), null, 'listMachines')
      : Promise.resolve(null),
    tab === 'activity'
      ? soft(audit.list(ctx, { targetId: id, limit: 30 }), { items: [], nextCursor: null, total: 0 }, 'audit')
      : Promise.resolve({ items: [], nextCursor: null, total: 0 }),
    tab === 'overview' ? soft(machines.backupStatus(ctx), null, 'backupStatus') : Promise.resolve(null),
  ]);
  const fmt = serverFmt(locale, org.timezone);
  const base = `/${locale}/app`;
  const manage = canManage(role);
  const diskRatio = h.diskGb ? h.diskUsedGb / h.diskGb : 0;
  const warn = diskRatio >= 0.8;
  const freeRam = Math.max(0, h.ramMb - h.ramAllocatedMb);
  const freeDisk = Math.max(0, h.diskGb - h.diskUsedGb);
  const free = t('hosts.d.free', { ram: fmt.ram(freeRam), disk: fmt.disk(freeDisk) });
  const hw = t('hosts.hw', { cores: h.cpuCores, ram: fmt.ram(h.ramMb), disk: fmt.disk(h.diskGb) });
  const online = h.status === 'online';
  const offsiteMachines = ms ? ms.items.filter((m) => m.backupMode === 'cloud').length : 0;
  const lastBackup = bk?.lastRunAt ?? null;

  return (
    <I18nProvider locale={locale} timeZone={org.timezone} messages={clientMessages(locale, ['hosts'])}>
      <Header
        t={t}
        crumbs={[{ label: org.name, href: base }, { label: t('nav.hosts'), href: `${base}/hosts` }, { label: h.name }]}
      />
      <main id="main" className="wrap">
        <div className="oh">
          <div className="oh-l">
            <span className="otile lg">
              <Icon name="server" size={22} />
            </span>
            <div style={{ minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <h1 className="h1">{h.name}</h1>
                <span className={`badge ${online ? 'b-green' : h.status === 'offline' ? 'b-red' : 'b-blue'}`}>
                  {t(`common.hostStatus.${h.status}`)}
                </span>
              </div>
            </div>
          </div>
          {manage ? (
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <Link href={`${base}/machines?new=1&host=${h.id}`} className="btn btn-primary">
                <Icon name="plus" />
                {t('hosts.d.provisionHere')}
              </Link>
            </div>
          ) : null}
        </div>
        <p className="oh-meta">
          <span>{h.os || t(`common.platform.${h.platform}`)}</span>
          <span className="num">{hw}</span>
          {h.location ? <span>{h.location}</span> : null}
        </p>
        <LinkTabs
          label={h.name}
          current={tab}
          tabs={TABS.map((k) => ({
            key: k,
            label: k === 'machines' ? `${t('hosts.tabs.machines')} · ${fmt.num(h.machineCount)}` : t(`hosts.tabs.${k}`),
            href: k === 'overview' ? `${base}/hosts/${h.id}` : `${base}/hosts/${h.id}?tab=${k}`,
          }))}
        />

        {tab === 'overview' ? (
          <div className="split">
            <div className="col">
              <section className="card" aria-labelledby="res-h">
                <div className="card-h">
                  <h2 id="res-h" className="h2">
                    {t('hosts.d.resources')}
                  </h2>
                  <span className="small muted">{free}</span>
                </div>
                <div className="card-b" style={{ display: 'grid', gap: 14 }}>
                  <MeterRow label={t('hosts.d.cpu')} value={`${h.cpuPct}%`} ratio={h.cpuPct / 100} />
                  <MeterRow
                    label={t('hosts.d.ram')}
                    value={`${fmt.dec(h.ramAllocatedMb / 1024, 0)} / ${fmt.ram(h.ramMb)}`}
                    ratio={h.ramMb ? h.ramAllocatedMb / h.ramMb : 0}
                  />
                  <MeterRow
                    label={t('hosts.d.disk')}
                    value={`${fmt.disk(h.diskUsedGb)} / ${fmt.disk(h.diskGb)}`}
                    ratio={diskRatio}
                    warn={warn}
                  />
                </div>
              </section>
              <section className="card" aria-labelledby="hc-h">
                <div className="card-h">
                  <h2 id="hc-h" className="h2">
                    {t('hosts.d.health')}
                  </h2>
                  {h.lastSeenAt ? (
                    <span className="small muted">{t('hosts.d.lastCheck', { when: fmt.cal(h.lastSeenAt) })}</span>
                  ) : null}
                </div>
                <div className="list">
                  {(
                    [
                      [online, t('hosts.d.hcConn'), online ? t('hosts.d.hcConnOk') : t('hosts.d.hcConnOff')],
                      [h.cpuCores > 0, t('hosts.d.hcVirt'), h.cpuCores > 0 ? t('hosts.d.hcVirtOk') : t('common.dash')],
                      [
                        !warn,
                        t('hosts.d.hcDisk'),
                        warn ? t('hosts.d.hcDiskWarn', { pct: Math.round(diskRatio * 100) }) : t('hosts.d.hcDiskOk'),
                      ],
                      [
                        !h.agentVersion || atLeast(h.agentVersion, LATEST_AGENT),
                        t('hosts.d.hcAgent'),
                        h.agentVersion
                          ? h.agentVersion >= LATEST_AGENT
                            ? t('hosts.d.hcAgentOk', { v: h.agentVersion })
                            : t('hosts.d.hcAgentOld', { v: h.agentVersion })
                          : t('common.dash'),
                      ],
                      [
                        !!lastBackup,
                        t('hosts.d.hcBackup'),
                        lastBackup ? t('hosts.d.hcBackupOk', { when: fmt.cal(lastBackup) }) : t('hosts.d.hcBackupNone'),
                      ],
                    ] as [boolean, string, string][]
                  ).map(([ok, label, value]) => (
                    <div className="li" key={label}>
                      <span className={ok ? 'ok' : 'warn-t'}>
                        <Icon
                          name={ok ? 'check' : 'alert'}
                          label={ok ? t('common.result.ok') : t('common.result.warn')}
                        />
                      </span>
                      <span style={{ flex: 1 }}>{label}</span>
                      <span className={`small ${ok ? 'muted' : 'warn-t'}`}>{value}</span>
                    </div>
                  ))}
                </div>
              </section>
            </div>
            <div className="rail">
              <section className="card" aria-labelledby="hp-h">
                <div className="card-h">
                  <h2 id="hp-h" className="h2">
                    {t('common.properties')}
                  </h2>
                </div>
                <div className="card-b">
                  <dl className="kv">
                    <dt>{t('hosts.col.platform')}</dt>
                    <dd>{h.os || t(`common.platform.${h.platform}`)}</dd>
                    <dt>{t('hosts.d.hardware')}</dt>
                    <dd className="num">{hw}</dd>
                    <dt>{t('hosts.location')}</dt>
                    <dd>{h.location || t('common.dash')}</dd>
                    <dt>{t('hosts.d.agent')}</dt>
                    <dd className="num">{h.agentVersion || t('common.dash')}</dd>
                    <dt>{t('hosts.d.since')}</dt>
                    <dd>{fmt.date(h.createdAt)}</dd>
                    <dt>{t('hosts.d.id')}</dt>
                    <dd className="mono">{h.id}</dd>
                  </dl>
                </div>
              </section>
              <section className="card" aria-labelledby="hl-h">
                <div className="card-h">
                  <h2 id="hl-h" className="h2">
                    {t('common.links')}
                  </h2>
                </div>
                <div className="links">
                  <Link href={`${base}/hosts/${h.id}?tab=machines`} className="lnk" scroll={false}>
                    <span className="otile">
                      <Icon name="monitor" />
                    </span>
                    <span style={{ flex: 1, minWidth: 0 }}>
                      <span className="t2" style={{ display: 'block' }}>
                        {t('nav.machines')}
                      </span>
                      <span className="t1">{t('hosts.d.machinesHere', { count: h.machineCount })}</span>
                    </span>
                    <Icon name="right" />
                  </Link>
                  <Link href={`${base}/backups`} className="lnk">
                    <span className="otile">
                      <Icon name="backup" />
                    </span>
                    <span style={{ flex: 1, minWidth: 0 }}>
                      <span className="t2" style={{ display: 'block' }}>
                        {t('nav.backups')}
                      </span>
                      <span className="t1">{t(`hosts.d.backupDest.${org.policies.backup.offsite}`)}</span>
                    </span>
                    <Icon name="right" />
                  </Link>
                  <Link href={`${base}/hosts/${h.id}?tab=incident`} className="lnk" scroll={false}>
                    <span className="otile">
                      <Icon name="cloud" />
                    </span>
                    <span style={{ flex: 1, minWidth: 0 }}>
                      <span className="t2" style={{ display: 'block' }}>
                        {t('hosts.tabs.incident')}
                      </span>
                      <span className="t1">{t('hosts.d.drLine', { count: offsiteMachines })}</span>
                    </span>
                    <Icon name="right" />
                  </Link>
                </div>
              </section>
            </div>
          </div>
        ) : null}

        {tab === 'machines' ? (
          <>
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
              <div>
                <h2 className="h2">{t('hosts.d.machinesTitle', { count: h.machineCount })}</h2>
                <div className="small muted">{free}</div>
              </div>
              {manage ? (
                <Link href={`${base}/machines?new=1&host=${h.id}`} className="btn btn-secondary btn-sm">
                  <Icon name="plus" />
                  {t('hosts.d.provisionHere')}
                </Link>
              ) : null}
            </div>
            <div className="tbl">
              <table className="t">
                <thead>
                  <tr>
                    <th scope="col" style={{ width: '34%' }}>
                      {t('machines.col.machine')}
                    </th>
                    <th scope="col" style={{ width: '24%' }}>
                      {t('machines.col.user')}
                    </th>
                    <th scope="col" style={{ width: '22%' }}>
                      {t('machines.col.spec')}
                    </th>
                    <th scope="col" style={{ width: '20%' }}>
                      {t('machines.col.status')}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {(ms?.items ?? []).map((m) => (
                    <tr key={m.id}>
                      <td>
                        <Link href={`${base}/machines/${m.id}`} className="cell-main">
                          {m.name}
                        </Link>
                      </td>
                      <td>
                        {m.kind === 'shared'
                          ? t('machines.peopleCount', { count: m.accessCount })
                          : (m.owner?.name ?? m.agent?.name ?? t('common.dash'))}
                      </td>
                      <td className="num small">{t('common.spec', { vcpu: m.vcpu, ram: fmt.ram(m.ramMb) })}</td>
                      <td>
                        <Status tone={statusTone(m.status)}>{t(`common.machineStatus.${m.status}`)}</Status>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {(ms?.items.length ?? 0) === 0 ? (
                <div className="empty">
                  <div className="h3">{t('hosts.d.noMachinesT')}</div>
                  <div className="small muted">{t('hosts.d.noMachinesD')}</div>
                </div>
              ) : null}
            </div>
          </>
        ) : null}

        {tab === 'incident' ? (
          <section className="card" aria-label={t('hosts.inc.title')}>
            <IncidentSim machineCount={offsiteMachines} />
            <div className="card-f">
              <span>{t('hosts.inc.foot')}</span>
              <Link href={`${base}/backups`} className="link">
                {t('hosts.inc.settings')}
              </Link>
            </div>
          </section>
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
                    <span>{auditSentence(e, td)}</span>
                  </div>
                ))
              )}
            </div>
            <div className="card-f">
              <span>{t('common.auditKept')}</span>
              <Link href={`${base}/audit?target=${h.id}`} className="link">
                {t('common.openInAudit')}
              </Link>
            </div>
          </div>
        ) : null}

        {tab === 'settings' ? (
          manage ? (
            <div style={{ display: 'grid', gap: 16 }}>
              <HostNameForm hostId={h.id} name={h.name} location={h.location} />
              <section className="card" aria-label={t('hosts.s.auto')}>
                <div className="set">
                  <div>
                    <div className="t1">{t('hosts.s.auto')}</div>
                    <div className="t2">{t('hosts.s.autoD')}</div>
                  </div>
                  <Status tone="green" className="small">
                    {t('common.on')}
                  </Status>
                </div>
                <div className="set">
                  <div>
                    <div className="t1">{t('hosts.s.diskAlert')}</div>
                    <div className="t2">{t('hosts.s.diskAlertD')}</div>
                  </div>
                  <span className="num small">80%</span>
                </div>
              </section>
              <RemoveHost hostId={h.id} name={h.name} machineCount={h.machineCount} locale={locale} />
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
