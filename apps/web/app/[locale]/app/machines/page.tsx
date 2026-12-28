import { env, type MachineKind, machines } from '@pc/core';
import type { Metadata } from 'next';
import { Suspense } from 'react';
import { Icon } from '@/components/Icon';
import { I18nProvider } from '@/components/i18n/I18nProvider';
import { AddPcLauncher } from '@/components/machines/AddPc';
import { MachineTable } from '@/components/machines/MachineTable';
import { ProvisionLauncher } from '@/components/machines/ProvisionWizard';
import { TemplateHelp } from '@/components/machines/TemplateHelp';
import { Header } from '@/components/shell/Header';
import Link from '@/components/ui/Link';
import { LinkTabs } from '@/components/ui/LinkTabs';
import { Chips, Pager, SearchBox } from '@/components/ui/ListControls';
import { loadAdminShell } from '@/lib/data';
import { publicUrls } from '@/lib/env';
import { clientMessages, resolveLocale, serverFmt, serverT } from '@/lib/i18n';
import { canManage, listParams, requireStaff, type SearchParams, soft } from '@/lib/server';

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const { t } = serverT(await resolveLocale(params));
  return { title: t('meta.machines') };
}

const KINDS: (MachineKind | 'all')[] = ['all', 'employee', 'shared', 'agent', 'physical'];

export default async function MachinesPage({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string }>;
  searchParams: SearchParams;
}) {
  const locale = await resolveLocale(params);
  const { t } = serverT(locale);
  const { ctx, role } = await requireStaff(locale, `/${locale}/app/machines`);
  const sp = await searchParams;
  const { q, cursor, limit, one } = listParams(sp);
  const view = one('view') === 'templates' ? 'templates' : 'all';
  const kindParam = one('kind');
  const kind = KINDS.includes(kindParam as MachineKind) && kindParam !== 'all' ? (kindParam as MachineKind) : undefined;
  const manage = canManage(role);
  const base = `/${locale}/app`;
  // The list query also returns the per-kind counts and the running total (one statement).
  const [{ org }, page, templates] = await Promise.all([
    loadAdminShell(),
    view === 'all'
      ? machines.listMachines(ctx, { q, cursor, limit, kind })
      : soft(machines.listMachines(ctx, { limit: 1 }), null, 'listMachines'),
    view === 'templates' ? soft(machines.listTemplates(ctx), [], 'listTemplates') : Promise.resolve([]),
  ]);
  const running = page?.running ?? 0;
  const fmt = serverFmt(locale, org.timezone);
  const counts = page?.counts ?? { all: 0, employee: 0, shared: 0, agent: 0, physical: 0 };
  return (
    <I18nProvider
      locale={locale}
      timeZone={org.timezone}
      messages={clientMessages(locale, ['machines', 'provision', 'templates', 'addpc'])}
    >
      <Header t={t} crumbs={[{ label: org.name, href: base }, { label: t('nav.machines') }]} />
      <main id="main" className="wrap">
        <div className="ph">
          <div>
            <h1 className="h1">{t('machines.title')}</h1>
            <p className="sub">{t('machines.countLine', { total: counts.all, running })}</p>
          </div>
          {manage ? (
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {view === 'all' ? <AddPcLauncher gatewayUrl={publicUrls().gatewayUrl} admin /> : null}
              <Suspense fallback={null}>
                <ProvisionLauncher fileBackups={env.computerBackups} />
              </Suspense>
            </div>
          ) : null}
        </div>
        <LinkTabs
          label={t('machines.title')}
          current={view}
          tabs={[
            { key: 'all', label: t('machines.tabAll'), href: `${base}/machines` },
            { key: 'templates', label: t('machines.tabTemplates'), href: `${base}/machines?view=templates` },
          ]}
        />
        {view === 'all' && page ? (
          <>
            <div className="toolbar">
              <Suspense fallback={null}>
                <SearchBox label={t('machines.search')} placeholder={t('machines.searchPh')} />
                <Chips
                  label={t('machines.col.kind')}
                  param="kind"
                  options={KINDS.map((k) => ({
                    value: k,
                    label: k === 'all' ? t('common.all') : t(`common.kind.${k}`),
                    count: fmt.num(counts[k]),
                  }))}
                />
              </Suspense>
            </div>
            <MachineTable
              rows={page.items}
              canPower
              filtered={!!(q || kind)}
              emptyAction={
                q || kind ? (
                  <Link href={`${base}/machines`} className="btn btn-secondary btn-sm">
                    {t('common.clearFilters')}
                  </Link>
                ) : null
              }
            />
            <Suspense fallback={null}>
              <Pager
                shown={page.items.length}
                total={page.total}
                nextCursor={page.nextCursor}
                unit={t('machines.unit')}
                limit={limit}
              />
            </Suspense>
          </>
        ) : (
          <>
            <p className="small muted" style={{ margin: '0 0 16px' }}>
              {t('templates.intro')}
            </p>
            {templates.length === 0 ? (
              <div className="card empty">
                <div className="h3">{t('templates.emptyT')}</div>
                <div className="small muted">{t(manage ? 'templates.emptyD' : 'templates.emptyMember')}</div>
              </div>
            ) : (
              <div className="grid g3">
                {templates.map((tp) => (
                  <div className="card" key={tp.id}>
                    <div className="card-b">
                      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                        <span className={`otile${tp.aiCapable ? ' ai' : ''}`}>
                          <Icon name={tp.aiCapable ? 'ai' : 'layers'} />
                        </span>
                        <div style={{ minWidth: 0 }}>
                          <h2 className="h3">{tp.name}</h2>
                          <div className="small muted">{tp.os}</div>
                        </div>
                      </div>
                      <p className="small muted" style={{ margin: '12px 0 0' }}>
                        {tp.apps || t('templates.noApps')}
                      </p>
                    </div>
                    <div className="card-f">
                      <span>{t('templates.usedBy', { count: tp.usedBy })}</span>
                      {manage ? (
                        <Link
                          href={`${base}/machines?view=templates&new=1&tpl=${tp.id}`}
                          className="btn btn-secondary btn-sm"
                          scroll={false}
                        >
                          {t('templates.use')}
                        </Link>
                      ) : null}
                    </div>
                  </div>
                ))}
              </div>
            )}
            {manage ? <TemplateHelp gatewayUrl={publicUrls().gatewayUrl} open={templates.length === 0} /> : null}
          </>
        )}
      </main>
    </I18nProvider>
  );
}
