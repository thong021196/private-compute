import { env, machines } from '@pc/core';
import type { Metadata } from 'next';
import { ScheduleCard } from '@/components/backups/BackupsClient';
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

        <div className="grid g2" style={{ marginBottom: 24 }}>
          <div className="card stat">
            <div className="k">{t('backups.stat.last')}</div>
            <div className="v">{st.lastRunAt ? fmt.time(st.lastRunAt) : t('common.dash')}</div>
            <div className="s">{st.lastRunAt ? fmt.date(st.lastRunAt) : t('backups.stat.none')}</div>
          </div>
          <ScheduleCard schedule={org.policies.backup.schedule} canEdit={manage} />
        </div>

        <div className="stack">
          <div className="note">
            <Icon name="info" />
            <span>{t('backups.where')}</span>
          </div>
          <div className="note">
            <Icon name="info" />
            <span>{env.computerBackups ? t('backups.computers') : t('backups.computersOff')}</span>
          </div>

          <section aria-labelledby="pm-h">
            <h2 id="pm-h" className="h2" style={{ marginBottom: 12 }}>
              {t('backups.per.title')}
            </h2>
            <div className="tbl">
              <table className="t">
                <thead>
                  <tr>
                    <th scope="col" style={{ width: '36%' }}>
                      {t('machines.col.machine')}
                    </th>
                    <th scope="col" style={{ width: '20%' }}>
                      {t('backups.per.last')}
                    </th>
                    <th scope="col" style={{ width: '14%' }} className="r">
                      {t('backups.per.size')}
                    </th>
                    <th scope="col" style={{ width: '30%' }}>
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
                      <td className="r num">{m.sizeBytes ? fmt.bytes(m.sizeBytes) : t('common.dash')}</td>
                      <td>
                        <Status
                          tone={
                            m.status === 'failed'
                              ? 'red'
                              : m.status === 'running'
                                ? 'blue'
                                : m.status === 'none'
                                  ? 'gray'
                                  : 'green'
                          }
                        >
                          {td(
                            `machines.bk.st.${m.status}`,
                            undefined,
                            td(`backups.per.st.${m.status}`, undefined, m.status),
                          )}
                        </Status>
                        {m.status === 'ok' ? (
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
