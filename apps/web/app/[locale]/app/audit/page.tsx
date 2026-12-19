import { audit } from '@pc/core';
import type { Metadata } from 'next';
import { Suspense } from 'react';
import { AuditView } from '@/components/audit/AuditView';
import { Icon } from '@/components/Icon';
import { I18nProvider } from '@/components/i18n/I18nProvider';
import { Header } from '@/components/shell/Header';
import { Chips, Pager, QuerySelect, SearchBox } from '@/components/ui/ListControls';
import { loadAdminShell } from '@/lib/data';
import { clientMessages, resolveLocale, serverT } from '@/lib/i18n';
import { listParams, requireStaff, type SearchParams } from '@/lib/server';

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const { t } = serverT(await resolveLocale(params));
  return { title: t('meta.audit') };
}

const ACTORS = ['all', 'user', 'agent', 'system'] as const;
const RANGES = { '24h': 24, '7d': 24 * 7, '30d': 24 * 30, all: 0 } as const;
type Range = keyof typeof RANGES;

export default async function AuditPage({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string }>;
  searchParams: SearchParams;
}) {
  const locale = await resolveLocale(params);
  const { t } = serverT(locale);
  const { ctx } = await requireStaff(locale, `/${locale}/app/audit`);
  const sp = await searchParams;
  const { q, cursor, limit, one } = listParams(sp);
  const a = one('who');
  const actorType = a === 'user' || a === 'agent' || a === 'system' ? a : undefined;
  const r = (one('range') ?? '7d') as Range;
  const range: Range = r in RANGES ? r : '7d';
  const since = RANGES[range] ? new Date(Date.now() - RANGES[range] * 3600_000).toISOString() : undefined;
  const targetId = one('target') || undefined;
  const [org, page] = await Promise.all([
    loadAdminShell().then((s) => s.org),
    audit.list(ctx, { q, cursor, limit, actorType, since, targetId }),
  ]);
  const base = `/${locale}/app`;
  const exportHref = `/api/v1/audit/export.csv${since ? `?since=${encodeURIComponent(since)}` : ''}`;
  return (
    <I18nProvider locale={locale} timeZone={org.timezone} messages={clientMessages(locale, ['audit'])}>
      <Header t={t} crumbs={[{ label: org.name, href: base }, { label: t('nav.audit') }]} />
      <main id="main" className="wrap">
        <div className="ph">
          <div>
            <h1 className="h1">{t('audit.title')}</h1>
            <p className="sub">{t('audit.sub')}</p>
          </div>
          <a href={exportHref} className="btn btn-secondary" download>
            <Icon name="download" />
            {t('audit.export')}
          </a>
        </div>
        <div className="toolbar">
          <Suspense fallback={null}>
            <SearchBox label={t('audit.search')} placeholder={t('audit.searchPh')} />
            <Chips
              label={t('audit.filter')}
              param="who"
              options={ACTORS.map((k) => ({ value: k, label: t(`audit.f.${k}`) }))}
            />
            <QuerySelect
              label={t('audit.range')}
              param="range"
              options={(['7d', '24h', '30d', 'all'] as Range[]).map((k) => ({ value: k, label: t(`audit.r.${k}`) }))}
            />
          </Suspense>
        </div>
        <AuditView
          key={`${q}-${actorType}-${range}-${cursor}-${targetId}`}
          items={page.items}
          pager={
            <Suspense fallback={null}>
              <Pager
                shown={page.items.length}
                total={page.total}
                nextCursor={page.nextCursor}
                unit={t('audit.unit')}
                limit={limit}
              />
            </Suspense>
          }
        />
      </main>
    </I18nProvider>
  );
}
