import { operator } from '@pc/core';
import type { Metadata } from 'next';
import { Suspense } from 'react';
import { Icon } from '@/components/Icon';
import { OrgTable } from '@/components/ops/OrgTable';
import { Header } from '@/components/shell/Header';
import { Chips, Pager, SearchBox } from '@/components/ui/ListControls';
import { MeterRow } from '@/components/ui/Status';
import { resolveLocale, serverFmt, serverT } from '@/lib/i18n';
import { listParams, requireOperator, type SearchParams, soft } from '@/lib/server';

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const { t } = serverT(await resolveLocale(params));
  return { title: t('meta.ops'), robots: { index: false } };
}

type F = 'all' | 'issue' | 'old_agent' | 'trial';
const FS: F[] = ['all', 'issue', 'old_agent', 'trial'];

export default async function OpsPage({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string }>;
  searchParams: SearchParams;
}) {
  const locale = await resolveLocale(params);
  const { t } = serverT(locale);
  const { ctx } = await requireOperator(locale);
  const sp = await searchParams;
  const { q, cursor, limit, one } = listParams(sp);
  const fp = one('f') as F | undefined;
  const filter: F = fp && FS.includes(fp) ? fp : 'all';
  const [stats, page, counts] = await Promise.all([
    operator.platformStats(ctx),
    operator.listOrgs(ctx, { q, cursor, limit, filter: filter === 'all' ? undefined : filter }),
    Promise.all(
      FS.map((f) =>
        soft(
          operator.listOrgs(ctx, { limit: 1, filter: f === 'all' ? undefined : f }).then((r) => r.total),
          0,
          'count',
        ),
      ),
    ),
  ]);
  const fmt = serverFmt(locale, 'Asia/Ho_Chi_Minh');
  // Semver strings like 2.4.1 compare correctly with localeCompare(numeric).
  const latest =
    page.items
      .map((o) => o.agentVersion)
      .filter(Boolean)
      .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))[0] ?? '';
  const onTime = stats.hosts ? (stats.hosts - stats.hostsOffline) / stats.hosts : 1;
  const oldOrgs = counts[2] ?? 0;
  const allOrgs = counts[0] ?? 0;
  const upToDate = allOrgs ? (allOrgs - oldOrgs) / allOrgs : 1;
  const slo: [string, string, string | null, boolean | null][] = [
    [t('ops.slo.open'), '≥ 99,9%', null, null],
    [t('ops.slo.openP95'), t('ops.slo.le', { v: '5 s' }), null, null],
    [t('ops.slo.latency'), '≤ 60 ms', null, null],
    [t('ops.slo.backup'), '≥ 99,5%', null, null],
    [t('ops.slo.api'), '≤ 800 ms', null, null],
    [t('ops.slo.heartbeat'), '≥ 99,5%', `${fmt.dec(onTime * 100, 2)}%`, onTime >= 0.995],
  ];
  return (
    <>
      <Header t={t} find={false} bell={false} crumbs={[{ label: t('meta.brand') }, { label: t('nav.opHealth') }]} />
      <main id="main" className="wrap">
        <div className="ph">
          <div>
            <h1 className="h1">{t('ops.title')}</h1>
            <p className="sub">{t('ops.sub')}</p>
          </div>
          <span className="st small">
            <span className={`dot ${stats.hostsOffline ? 'd-amber' : 'd-green'}`} aria-hidden="true" />
            {t('ops.updated', { time: fmt.time(new Date()) })}
          </span>
        </div>

        <div className="grid g4" style={{ marginBottom: 24 }}>
          <div className="card stat">
            <div className="k">
              <Icon name="users" />
              {t('nav.opOrgs')}
            </div>
            <div className="v">{fmt.num(stats.orgs)}</div>
            <div className="s">{t('ops.stat.trial', { count: counts[3] ?? 0 })}</div>
          </div>
          <div className="card stat">
            <div className="k">
              <Icon name="user" />
              {t('ops.stat.users')}
            </div>
            <div className="v">{fmt.num(stats.users)}</div>
            <div className="s">{t('ops.stat.perOrg', { n: fmt.dec(stats.orgs ? stats.users / stats.orgs : 0) })}</div>
          </div>
          <div className="card stat">
            <div className="k">
              <Icon name="ai" />
              {t('nav.agents')}
            </div>
            <div className="v">{fmt.num(stats.agents)}</div>
            <div className="s">{t('ops.stat.machines', { count: stats.machines })}</div>
          </div>
          <div className="card stat" id="fleet">
            <div className="k">
              <Icon name="server" />
              {t('nav.opFleet')}
            </div>
            <div className="v">{fmt.num(stats.hosts)}</div>
            <div className="s">
              {stats.hostsOffline ? (
                <span className="err-t">{t('ops.stat.offline', { count: stats.hostsOffline })}</span>
              ) : (
                t('ops.stat.allOnline')
              )}
            </div>
          </div>
        </div>

        <div className="split" style={{ marginBottom: 24 }}>
          <div className="col">
            <section aria-labelledby="slo-h">
              <div style={{ marginBottom: 12 }}>
                <h2 id="slo-h" className="h2">
                  {t('ops.slo.title')}
                </h2>
                <div className="small muted">{t('ops.slo.sub')}</div>
              </div>
              <div className="tbl">
                <table className="t">
                  <thead>
                    <tr>
                      <th scope="col" style={{ width: '40%' }}>
                        {t('ops.slo.metric')}
                      </th>
                      <th scope="col" style={{ width: '20%' }} className="r">
                        {t('ops.slo.target')}
                      </th>
                      <th scope="col" style={{ width: '20%' }} className="r">
                        {t('ops.slo.actual')}
                      </th>
                      <th scope="col" style={{ width: '20%' }}>
                        {t('ops.slo.state')}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {slo.map(([m, target, actual, ok]) => (
                      <tr key={m}>
                        <td>{m}</td>
                        <td className="r num">{target}</td>
                        <td className="r num">{actual ?? t('common.dash')}</td>
                        <td>
                          {ok === null ? (
                            <span className="small muted">{t('ops.slo.inReport')}</span>
                          ) : (
                            <span className="st">
                              <span className={`dot ${ok ? 'd-green' : 'd-amber'}`} aria-hidden="true" />
                              {ok ? t('ops.slo.met') : t('ops.slo.near')}
                            </span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          </div>
          <div className="rail">
            <section className="card" aria-labelledby="fl-h">
              <div className="card-h">
                <h2 id="fl-h" className="h2">
                  {t('ops.fleet.title')}
                </h2>
              </div>
              <div className="card-b" style={{ display: 'grid', gap: 14 }}>
                <MeterRow
                  label={t('ops.fleet.online')}
                  value={`${fmt.num(stats.hosts - stats.hostsOffline)} / ${fmt.num(stats.hosts)}`}
                  ratio={onTime}
                />
                <MeterRow
                  label={t('ops.fleet.upToDate')}
                  value={`${fmt.num(allOrgs - oldOrgs)} / ${fmt.num(allOrgs)}`}
                  ratio={upToDate}
                  warn={upToDate < 0.9}
                />
                <MeterRow
                  label={t('ops.fleet.machinesPerHost')}
                  value={fmt.dec(stats.hosts ? stats.machines / stats.hosts : 0)}
                  ratio={Math.min(1, (stats.hosts ? stats.machines / stats.hosts : 0) / 10)}
                />
              </div>
              <div className="card-f">
                <span>{t('ops.fleet.foot')}</span>
              </div>
            </section>
          </div>
        </div>

        <section className="card" id="rollout" aria-labelledby="ro-h" style={{ marginBottom: 24, scrollMarginTop: 24 }}>
          <div className="card-h">
            <div>
              <h2 id="ro-h" className="h2">
                {t('ops.ro.title', { v: latest || t('common.dash') })}
              </h2>
              <div className="small muted">{t('ops.ro.sub')}</div>
            </div>
          </div>
          <div className="card-b">
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 12 }}>
              <div>
                <div
                  className="stage on"
                  style={{
                    background: `linear-gradient(90deg, var(--g1000) ${Math.round(upToDate * 100)}%, var(--g200) ${Math.round(upToDate * 100)}%)`,
                  }}
                />
                <div style={{ fontWeight: 500, marginTop: 10 }}>{t('ops.ro.latest')}</div>
                <div className="small muted num">{t('ops.ro.orgs', { count: allOrgs - oldOrgs })}</div>
              </div>
              <div>
                <div className="stage" />
                <div style={{ fontWeight: 500, marginTop: 10 }}>{t('ops.ro.waiting')}</div>
                <div className="small muted num">{t('ops.ro.orgs', { count: oldOrgs })}</div>
              </div>
            </div>
            <div className="grid g3" style={{ marginTop: 20 }}>
              <div className="note">
                <Icon name="check" />
                <span>{t('ops.ro.n1')}</span>
              </div>
              <div className="note">
                <Icon name="check" />
                <span>{t('ops.ro.n2')}</span>
              </div>
              <div className="note">
                <Icon name="check" />
                <span>{t('ops.ro.n3')}</span>
              </div>
            </div>
          </div>
        </section>

        <section id="orgs" aria-labelledby="orgs-h" style={{ scrollMarginTop: 24 }}>
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'flex-end',
              gap: 12,
              flexWrap: 'wrap',
              marginBottom: 12,
            }}
          >
            <h2 id="orgs-h" className="h2">
              {t('nav.opOrgs')}
            </h2>
            <span className="small muted">{t('ops.searchHint')}</span>
          </div>
          <div className="toolbar">
            <Suspense fallback={null}>
              <SearchBox label={t('ops.search')} placeholder={t('ops.searchPh', { count: allOrgs })} />
              <Chips
                label={t('ops.col.status')}
                param="f"
                options={FS.map((f, i) => ({ value: f, label: t(`ops.f.${f}`), count: fmt.num(counts[i] ?? 0) }))}
              />
            </Suspense>
          </div>
          <OrgTable
            key={`${q}-${filter}-${cursor}`}
            items={page.items}
            latest={latest}
            pager={
              <Suspense fallback={null}>
                <Pager
                  shown={page.items.length}
                  total={page.total}
                  nextCursor={page.nextCursor}
                  unit={t('ops.unit')}
                  limit={limit}
                />
              </Suspense>
            }
          />
        </section>
      </main>
    </>
  );
}
