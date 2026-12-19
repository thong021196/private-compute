import { machines } from '@pc/core';
import type { Metadata } from 'next';
import { AutoFailover, Destinations, EnableOffsite, Schedule } from '@/components/backups/BackupsClient';
import { Icon } from '@/components/Icon';
import { I18nProvider } from '@/components/i18n/I18nProvider';
import { BackupNowButton } from '@/components/machines/MachineClient';
import { Header } from '@/components/shell/Header';
import Link from '@/components/ui/Link';
import { Status } from '@/components/ui/Status';
import { loadAdminShell } from '@/lib/data';
import { clientMessages, resolveLocale, serverFmt, serverT } from '@/lib/i18n';
import { canManage, requireStaff } from '@/lib/server';

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const { t } = serverT(await resolveLocale(params));
  return { title: t('meta.backups') };
}

export default async function BackupsPage({ params }: { params: Promise<{ locale: string }> }) {
  const locale = await resolveLocale(params);
  const { t, td } = serverT(locale);
  const { ctx, role } = await requireStaff(locale, `/${locale}/app/backups`);
  const [org, st] = await Promise.all([loadAdminShell().then((s) => s.org), machines.backupStatus(ctx)]);
  const fmt = serverFmt(locale, org.timezone);
  const base = `/${locale}/app`;
  const manage = canManage(role);
  const p = org.policies.backup;
  const r = st.rule32110;
  const passed = [r.copies, r.media, r.offsite.ok, r.immutable, r.restoreTest.ok].filter(Boolean).length;
  const missing = r.offsite.missing;
  const rows: [boolean, string, string, React.ReactNode][] = [
    [r.copies, '3', t('backups.rule.copies'), null],
    [r.media, '2', t('backups.rule.media'), null],
    [
      r.offsite.ok,
      '1',
      r.offsite.ok
        ? t('backups.rule.offsiteOk', { count: st.perMachine.length })
        : t('backups.rule.offsiteMissing', {
            names: missing
              .slice(0, 3)
              .map((m) => m.name)
              .join(', '),
            count: missing.length,
          }),
      !r.offsite.ok && manage && missing.length ? (
        <EnableOffsite key="offsite" machineIds={missing.map((m) => m.id)} />
      ) : null,
    ],
    [r.immutable, '1', t('backups.rule.immutable', { days: p.immutableDays }), null],
    [
      r.restoreTest.ok,
      '0',
      r.restoreTest.at
        ? t('backups.rule.restoreAt', { when: fmt.date(r.restoreTest.at) })
        : t('backups.rule.restoreNone'),
      null,
    ],
  ];
  return (
    <I18nProvider locale={locale} timeZone={org.timezone} messages={clientMessages(locale, ['backups'])}>
      <Header t={t} crumbs={[{ label: org.name, href: base }, { label: t('nav.backups') }]} />
      <main id="main" className="wrap">
        <div className="ph">
          <div>
            <h1 className="h1">{t('backups.title')}</h1>
            <p className="sub">{t('backups.sub')}</p>
          </div>
          {manage ? <BackupNowButton size="md" /> : null}
        </div>

        <section className="card" aria-labelledby="rule-h" style={{ marginBottom: 16 }}>
          <div className="card-h">
            <div>
              <h2 id="rule-h" className="h2">
                {t('backups.rule.title')}
              </h2>
              <div className="small muted">{t('backups.rule.sub')}</div>
            </div>
            <span className={`badge ${passed === 5 ? 'b-green' : 'b-amber'}`}>
              {t('backups.rule.score', { n: passed })}
            </span>
          </div>
          <div className="list">
            {rows.map(([ok, n, text, action], i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: fixed 5 rules
              <div className="li" key={i}>
                <span className={ok ? 'ok' : 'warn-t'}>
                  <Icon name={ok ? 'check' : 'alert'} label={ok ? t('common.result.ok') : t('common.result.warn')} />
                </span>
                <span className="num" style={{ width: 20, fontWeight: 600 }} aria-hidden="true">
                  {n}
                </span>
                <span style={{ flex: 1 }}>{text}</span>
                {action}
              </div>
            ))}
          </div>
        </section>

        <div className="grid g4" style={{ marginBottom: 24 }}>
          <div className="card stat">
            <div className="k">{t('backups.stat.last')}</div>
            <div className="v">{st.lastRunAt ? fmt.time(st.lastRunAt) : t('common.dash')}</div>
            <div className="s">{st.lastRunAt ? fmt.date(st.lastRunAt) : t('backups.stat.none')}</div>
          </div>
          <div className="card stat">
            <div className="k">{t('backups.stat.offsite')}</div>
            <div className="v">{fmt.disk(st.offsiteGb)}</div>
            <div className="s">{p.offsite === 'pc_cloud' ? t('backups.dest.pc') : t('backups.dest.s3Short')}</div>
          </div>
          <div className="card stat">
            <div className="k">{t('backups.stat.keep')}</div>
            <div className="v" style={{ fontSize: 20, lineHeight: '36px' }}>
              {p.keepDaily} · {p.keepWeekly} · {p.keepMonthly}
            </div>
            <div className="s">{t('backups.stat.keepUnits')}</div>
          </div>
          <div className="card stat">
            <div className="k">{t('backups.stat.restore')}</div>
            <div className="v">{r.restoreTest.ok ? t('machines.bk.passed') : t('machines.bk.notYet')}</div>
            <div className="s">{t('machines.bk.weekly')}</div>
          </div>
        </div>

        <div style={{ display: 'grid', gap: 16 }}>
          <Destinations policy={p} canEdit={manage} />
          <div className="grid g2">
            <Schedule policy={p} canEdit={manage} />
            <section className="card" aria-labelledby="key-h">
              <div className="card-b">
                <h2 id="key-h" className="h2">
                  {t('backups.key.title')}
                </h2>
                <p className="small muted" style={{ margin: '4px 0 12px' }}>
                  {t('backups.key.sub')}
                </p>
                <dl className="kv">
                  <dt>{t('backups.key.fingerprint')}</dt>
                  <dd className="mono">{p.keyFingerprint || t('common.dash')}</dd>
                  <dt>{t('backups.key.algo')}</dt>
                  <dd>AES-256</dd>
                </dl>
                <div className="note warn" style={{ marginTop: 14 }}>
                  <Icon name="alert" />
                  <span>{t('backups.key.warn')}</span>
                </div>
              </div>
              <div className="card-f">
                <span>{t('backups.key.foot')}</span>
              </div>
            </section>
          </div>
          {p.offsite === 'pc_cloud' ? (
            <section className="card" aria-label={t('backups.failover')}>
              <AutoFailover
                on={p.autoFailover}
                canEdit={manage}
                label={t('backups.failover')}
                desc={t('backups.failoverD', { count: st.perMachine.filter((m) => m.offsite).length })}
              />
              <div className="card-f">
                <span>{t('backups.failoverFoot')}</span>
                <Link href={`${base}/hosts`} className="link">
                  {t('backups.failoverSim')}
                </Link>
              </div>
            </section>
          ) : null}

          <section aria-labelledby="pm-h">
            <h2 id="pm-h" className="h2" style={{ marginBottom: 12 }}>
              {t('backups.per.title')}
            </h2>
            <div className="tbl">
              <table className="t">
                <thead>
                  <tr>
                    <th scope="col" style={{ width: '28%' }}>
                      {t('machines.col.machine')}
                    </th>
                    <th scope="col" style={{ width: '16%' }}>
                      {t('backups.per.last')}
                    </th>
                    <th scope="col" style={{ width: '14%' }} className="r">
                      {t('backups.per.size')}
                    </th>
                    <th scope="col" style={{ width: '24%' }}>
                      {t('backups.per.where')}
                    </th>
                    <th scope="col" style={{ width: '18%' }}>
                      {t('backups.per.result')}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {st.perMachine.map((m) => (
                    <tr key={m.id}>
                      <td>
                        <Link href={`${base}/machines/${m.id}?tab=backups`} className="cell-main">
                          {m.name}
                        </Link>
                      </td>
                      <td className="num">{m.lastAt ? fmt.short(m.lastAt) : t('common.dash')}</td>
                      <td className="r num">
                        {m.sizeBytes ? `${fmt.dec(m.sizeBytes / 1024 ** 3)} GB` : t('common.dash')}
                      </td>
                      <td>{m.offsite ? t('backups.per.both') : t('backups.per.localOnly')}</td>
                      <td>
                        <Status
                          tone={
                            !m.offsite
                              ? 'amber'
                              : m.status === 'failed'
                                ? 'red'
                                : m.status === 'running'
                                  ? 'blue'
                                  : m.status === 'none'
                                    ? 'gray'
                                    : 'green'
                          }
                        >
                          {!m.offsite
                            ? t('backups.per.missingOffsite')
                            : td(
                                `machines.bk.st.${m.status}`,
                                undefined,
                                td(`backups.per.st.${m.status}`, undefined, m.status),
                              )}
                        </Status>
                        {m.status === 'ok' || m.status === 'verified' ? (
                          <Link
                            href={`${base}/machines/${m.id}?tab=backups&restore=file`}
                            className="link small"
                            style={{ marginLeft: 12 }}
                            aria-label={t('backups.per.restoreFor', { name: m.name })}
                          >
                            {t('backups.per.restore')}
                          </Link>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {st.perMachine.length === 0 ? (
                <div className="empty">
                  <div className="h3">{t('backups.per.emptyT')}</div>
                  <div className="small muted">{t('backups.per.emptyD')}</div>
                </div>
              ) : null}
            </div>
            <div className="pager">
              <span>{t('backups.per.foot', { count: st.perMachine.length })}</span>
              <Link href={`${base}/machines`} className="link">
                {t('backups.per.restoreLink')}
              </Link>
            </div>
          </section>
        </div>
      </main>
    </I18nProvider>
  );
}
