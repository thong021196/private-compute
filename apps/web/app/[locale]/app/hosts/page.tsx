import { hosts } from '@pc/core';
import type { Metadata } from 'next';
import { Suspense } from 'react';
import { ConnectHostLauncher } from '@/components/hosts/HostsClient';
import { I18nProvider } from '@/components/i18n/I18nProvider';
import { Header } from '@/components/shell/Header';
import Link from '@/components/ui/Link';
import { Pager } from '@/components/ui/ListControls';
import { Meter, Status } from '@/components/ui/Status';
import { loadAdminShell } from '@/lib/data';
import { publicUrls } from '@/lib/env';
import { clientMessages, resolveLocale, serverFmt, serverT } from '@/lib/i18n';
import { canManage, listParams, requireStaff, type SearchParams } from '@/lib/server';

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const { t } = serverT(await resolveLocale(params));
  return { title: t('meta.hosts') };
}

export default async function HostsPage({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string }>;
  searchParams: SearchParams;
}) {
  const locale = await resolveLocale(params);
  const { t } = serverT(locale);
  const { ctx, role } = await requireStaff(locale, `/${locale}/app/hosts`);
  const { q, cursor, limit } = listParams(await searchParams);
  const [org, page] = await Promise.all([
    loadAdminShell().then((s) => s.org),
    hosts.listHosts(ctx, { q, cursor, limit }),
  ]);
  const fmt = serverFmt(locale, org.timezone);
  const base = `/${locale}/app`;
  const manage = canManage(role);
  const urls = publicUrls();
  return (
    <I18nProvider locale={locale} timeZone={org.timezone} messages={clientMessages(locale, ['hosts', 'provision'])}>
      <Header t={t} crumbs={[{ label: org.name, href: base }, { label: t('nav.hosts') }]} />
      <main id="main" className="wrap">
        <div className="ph">
          <div>
            <h1 className="h1">{t('hosts.title')}</h1>
            <p className="sub">{t('hosts.sub')}</p>
          </div>
          {manage ? (
            <Suspense fallback={null}>
              <ConnectHostLauncher gatewayUrl={urls.gatewayUrl} appUrl={urls.appUrl} />
            </Suspense>
          ) : null}
        </div>
        <div className="tbl">
          <table className="t">
            <thead>
              <tr>
                <th scope="col" style={{ width: '28%' }}>
                  {t('hosts.col.host')}
                </th>
                <th scope="col" style={{ width: '20%' }}>
                  {t('hosts.col.platform')}
                </th>
                <th scope="col" style={{ width: '22%' }}>
                  {t('hosts.col.ram')}
                </th>
                <th scope="col" style={{ width: '10%' }} className="r">
                  {t('hosts.col.machines')}
                </th>
                <th scope="col" style={{ width: '8%' }}>
                  {t('hosts.col.agent')}
                </th>
                <th scope="col" style={{ width: '12%' }}>
                  {t('hosts.col.status')}
                </th>
              </tr>
            </thead>
            <tbody>
              {page.items.map((h) => (
                <tr key={h.id}>
                  <td>
                    <Link href={`${base}/hosts/${h.id}`} className="row-link">
                      <span className="cell-main" style={{ display: 'block' }}>
                        {h.name}
                      </span>
                      <span className="cell-sub">{h.location || t('common.dash')}</span>
                    </Link>
                  </td>
                  <td className="small">{h.os || t(`common.platform.${h.platform}`)}</td>
                  <td>
                    <div className="small num" style={{ marginBottom: 4 }}>
                      {fmt.dec(h.ramAllocatedMb / 1024, 0)} / {fmt.ram(h.ramMb)}
                    </div>
                    <div style={{ maxWidth: 200 }}>
                      <Meter ratio={h.ramMb ? h.ramAllocatedMb / h.ramMb : 0} label={t('hosts.col.ram')} />
                    </div>
                  </td>
                  <td className="r num">{fmt.num(h.machineCount)}</td>
                  <td className="num small">{h.agentVersion || t('common.dash')}</td>
                  <td>
                    <Status tone={h.status === 'online' ? 'green' : h.status === 'offline' ? 'red' : 'blue'}>
                      {t(`common.hostStatus.${h.status}`)}
                    </Status>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {page.items.length === 0 ? (
            <div className="empty">
              <div className="h3">{t('hosts.emptyT')}</div>
              <div className="small muted">{t('hosts.emptyD')}</div>
            </div>
          ) : null}
        </div>
        {page.total > page.items.length || cursor ? (
          <Suspense fallback={null}>
            <Pager
              shown={page.items.length}
              total={page.total}
              nextCursor={page.nextCursor}
              unit={t('hosts.unit')}
              limit={limit}
            />
          </Suspense>
        ) : null}
        <p className="small muted" style={{ margin: '12px 0 0' }}>
          {t('hosts.footnote')}
        </p>
      </main>
    </I18nProvider>
  );
}
