import { machines, members } from '@pc/core';
import type { Metadata } from 'next';
import { Suspense } from 'react';
import { Icon } from '@/components/Icon';
import { I18nProvider } from '@/components/i18n/I18nProvider';
import { CreateGroup, CsvImport, InviteLauncher } from '@/components/people/PeopleClient';
import { Header } from '@/components/shell/Header';
import Link from '@/components/ui/Link';
import { LinkTabs } from '@/components/ui/LinkTabs';
import { Chips, Pager, SearchBox } from '@/components/ui/ListControls';
import { initials, Status } from '@/components/ui/Status';
import { loadAdminShell } from '@/lib/data';
import { clientMessages, resolveLocale, serverFmt, serverT } from '@/lib/i18n';
import { memberTone, mfaKey } from '@/lib/member-ui';
import { canManage, listParams, requireStaff, type SearchParams, soft } from '@/lib/server';

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const { t } = serverT(await resolveLocale(params));
  return { title: t('meta.people') };
}

type Filter = 'all' | 'admin' | 'staff' | 'invited';
const FILTERS: Filter[] = ['all', 'admin', 'staff', 'invited'];
const filterQuery = (f: Filter) =>
  f === 'admin'
    ? { role: 'admin_any' as const }
    : f === 'staff'
      ? { role: 'member' as const }
      : f === 'invited'
        ? { status: 'invited' as const }
        : {};

export default async function PeoplePage({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string }>;
  searchParams: SearchParams;
}) {
  const locale = await resolveLocale(params);
  const { t } = serverT(locale);
  const { ctx, role } = await requireStaff(locale, `/${locale}/app/people`);
  const sp = await searchParams;
  const { q, cursor, limit, one } = listParams(sp);
  const view = one('view') === 'groups' ? 'groups' : one('view') === 'roles' ? 'roles' : 'people';
  const fParam = one('f') as Filter | undefined;
  const filter: Filter = fParam && FILTERS.includes(fParam) ? fParam : 'all';
  const manage = canManage(role);
  const base = `/${locale}/app`;
  const [{ org }, page, counts, groups, templates] = await Promise.all([
    loadAdminShell(),
    view === 'people' ? members.listMembers(ctx, { q, cursor, limit, ...filterQuery(filter) }) : Promise.resolve(null),
    // Filter chip totals in one grouped query (order = FILTERS).
    view === 'people'
      ? soft(
          members.countMembers(ctx).then((c) => [c.all, c.admin, c.staff, c.invited]),
          [0, 0, 0, 0],
          'countMembers',
        )
      : Promise.resolve([0, 0, 0, 0]),
    soft(members.listGroups(ctx), [], 'listGroups'),
    view === 'groups' ? soft(machines.listTemplates(ctx), [], 'listTemplates') : Promise.resolve([]),
  ]);
  const fmt = serverFmt(locale, org.timezone);
  const check = (
    <span className="ok">
      <Icon name="check" label={t('common.yes')} />
    </span>
  );
  const no = <span className="muted">{t('common.dash')}</span>;
  const matrix: [string, React.ReactNode[]][] = [
    [t('people.roles.use'), [check, check, check, check]],
    [
      t('people.roles.power'),
      [
        check,
        check,
        check,
        <span key="own" className="small muted">
          {t('people.roles.own')}
        </span>,
      ],
    ],
    [t('people.roles.provision'), [check, check, no, no]],
    [
      t('people.roles.view'),
      [
        <span key="a" className="small">
          {t('people.roles.consent')}
        </span>,
        <span key="b" className="small">
          {t('people.roles.consent')}
        </span>,
        <span key="c" className="small">
          {t('people.roles.consent')}
        </span>,
        no,
      ],
    ],
    [t('people.roles.policy'), [check, check, no, no]],
    [
      t('people.roles.audit'),
      [
        check,
        check,
        <span key="r" className="small">
          {t('people.roles.readOnly')}
        </span>,
        <span key="m" className="small muted">
          {t('people.roles.ownEvents')}
        </span>,
      ],
    ],
    [t('people.roles.billing'), [check, no, no, no]],
    [t('people.roles.transfer'), [check, no, no, no]],
  ];
  return (
    <I18nProvider locale={locale} timeZone={org.timezone} messages={clientMessages(locale, ['people'])}>
      <Header t={t} crumbs={[{ label: org.name, href: base }, { label: t('nav.people') }]} />
      <main id="main" className="wrap">
        <div className="ph">
          <div>
            <h1 className="h1">{t('people.title')}</h1>
            <p className="sub">
              {t('people.sub')}{' '}
              <Link href={`${base}/agents`} className="link">
                {t('nav.agents')}
              </Link>
              .
            </p>
          </div>
          {manage ? (
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <CsvImport groups={groups} />
              <Suspense fallback={null}>
                <InviteLauncher groups={groups} />
              </Suspense>
            </div>
          ) : null}
        </div>
        <LinkTabs
          label={t('people.title')}
          current={view}
          tabs={[
            { key: 'people', label: t('people.tabs.people'), href: `${base}/people` },
            { key: 'groups', label: t('people.tabs.groups'), href: `${base}/people?view=groups` },
            { key: 'roles', label: t('people.tabs.roles'), href: `${base}/people?view=roles` },
          ]}
        />
        {view === 'people' && page ? (
          <>
            <div className="toolbar">
              <Suspense fallback={null}>
                <SearchBox label={t('people.search')} placeholder={t('people.searchPh')} />
                <Chips
                  label={t('people.role')}
                  param="f"
                  options={FILTERS.map((f, i) => ({
                    value: f,
                    label: t(`people.f.${f}`),
                    count: fmt.num(counts[i] ?? 0),
                  }))}
                />
              </Suspense>
            </div>
            <div className="tbl">
              <table className="t">
                <thead>
                  <tr>
                    <th scope="col" style={{ width: '27%' }}>
                      {t('people.col.name')}
                    </th>
                    <th scope="col" style={{ width: '13%' }}>
                      {t('people.col.role')}
                    </th>
                    <th scope="col" style={{ width: '12%' }}>
                      {t('people.col.group')}
                    </th>
                    <th scope="col" style={{ width: '7%' }} className="r">
                      {t('people.col.machines')}
                    </th>
                    <th scope="col" style={{ width: '15%' }}>
                      {t('people.col.mfa')}
                    </th>
                    <th scope="col" style={{ width: '13%' }}>
                      {t('people.col.last')}
                    </th>
                    <th scope="col" style={{ width: '13%' }}>
                      {t('people.col.status')}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {page.items.map((p) => (
                    <tr key={p.userId}>
                      <td>
                        <Link
                          href={`${base}/people/${p.userId}`}
                          className="row-link"
                          style={{ display: 'flex', alignItems: 'center', gap: 10 }}
                        >
                          <span className="av" style={{ width: 28, height: 28 }} aria-hidden="true">
                            {initials(p.name)}
                          </span>
                          <span style={{ minWidth: 0 }}>
                            <span className="cell-main" style={{ display: 'block' }}>
                              {p.name}
                            </span>
                            <span className="cell-sub">{p.email}</span>
                          </span>
                        </Link>
                      </td>
                      <td>{t(`common.role.${p.role}`)}</td>
                      <td className="muted">{p.groups.join(', ') || t('common.dash')}</td>
                      <td className="r num">{fmt.num(p.machineCount)}</td>
                      <td className="small">{t(`common.mfa.${mfaKey(p.mfa)}`)}</td>
                      <td className="small muted">{p.lastSeenAt ? fmt.cal(p.lastSeenAt) : t('common.dash')}</td>
                      <td>
                        <Status tone={memberTone(p.status)}>{t(`common.memberStatus.${p.status}`)}</Status>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {page.items.length === 0 ? (
                <div className="empty">
                  <div className="h3">{t('people.emptyT')}</div>
                  <div className="small muted">{t('people.emptyD')}</div>
                </div>
              ) : null}
            </div>
            <Suspense fallback={null}>
              <Pager
                shown={page.items.length}
                total={page.total}
                nextCursor={page.nextCursor}
                unit={t('people.unit')}
                limit={limit}
                extra={
                  <span className="hide-sm">
                    {t('people.bigDirectory')}{' '}
                    <Link href={`${base}/settings/security`} className="link">
                      {t('people.sync')}
                    </Link>
                  </span>
                }
              />
            </Suspense>
          </>
        ) : null}
        {view === 'groups' ? (
          <>
            <p className="small muted" style={{ margin: '0 0 16px' }}>
              {t('people.groups.intro')}
            </p>
            <div className="tbl">
              <table className="t">
                <thead>
                  <tr>
                    <th scope="col" style={{ width: '30%' }}>
                      {t('people.groups.col.group')}
                    </th>
                    <th scope="col" style={{ width: '14%' }} className="r">
                      {t('people.groups.col.people')}
                    </th>
                    <th scope="col" style={{ width: '30%' }}>
                      {t('people.groups.col.template')}
                    </th>
                    <th scope="col" style={{ width: '26%' }}>
                      {t('people.groups.col.auto')}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {groups.map((g) => (
                    <tr key={g.id}>
                      <td className="cell-main">{g.name}</td>
                      <td className="r num">{fmt.num(g.memberCount)}</td>
                      <td>{templates.find((x) => x.id === g.templateId)?.name ?? t('common.dash')}</td>
                      <td className="muted">{g.autoProvision ? t('people.groups.autoOn') : t('common.off')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {groups.length === 0 ? (
                <div className="empty">
                  <div className="h3">{t('people.groups.emptyT')}</div>
                  <div className="small muted">{t('people.groups.emptyD')}</div>
                </div>
              ) : null}
            </div>
            {manage ? (
              <div style={{ marginTop: 12 }}>
                <CreateGroup templates={templates} />
              </div>
            ) : null}
          </>
        ) : null}
        {view === 'roles' ? (
          <>
            <p className="small muted" style={{ margin: '0 0 16px' }}>
              {t('people.roles.intro')}
            </p>
            <div className="tbl">
              <table className="t">
                <thead>
                  <tr>
                    <th scope="col" style={{ width: '36%' }}>
                      {t('people.roles.task')}
                    </th>
                    {(['owner', 'admin', 'support', 'member'] as const).map((r) => (
                      <th key={r} scope="col" style={{ width: '16%' }}>
                        {t(`common.role.${r}`)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {matrix.map(([label, cells]) => (
                    <tr key={label}>
                      <th
                        scope="row"
                        style={{
                          textAlign: 'left',
                          fontWeight: 400,
                          padding: '12px 16px',
                          borderBottom: '1px solid var(--g400)',
                          background: 'transparent',
                          fontSize: 14,
                          color: 'var(--g1000)',
                        }}
                      >
                        {label}
                      </th>
                      {cells.map((c, i) => (
                        // biome-ignore lint/suspicious/noArrayIndexKey: fixed 4-column matrix
                        <td key={i}>{c}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        ) : null}
      </main>
    </I18nProvider>
  );
}
