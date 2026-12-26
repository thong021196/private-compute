import { orgs, type ScimConfigDto, type SsoConnectionDto, scim, sso } from '@pc/core';
import type { Metadata } from 'next';
import { notFound, redirect } from 'next/navigation';
import { I18nProvider } from '@/components/i18n/I18nProvider';
import { PolicyCard } from '@/components/settings/SettingsClient';
import { type SettingsKey, SettingsNav } from '@/components/settings/SettingsNav';
import { ScimCard, SsoSettings } from '@/components/settings/SsoClient';
import { Header } from '@/components/shell/Header';
import { loadAdminShell } from '@/lib/data';
import { clientMessages, resolveLocale, serverFmt, serverT } from '@/lib/i18n';
import { canManage, requireStaff, soft } from '@/lib/server';

const SECTIONS = ['security', 'session', 'remote', 'ai', 'billing'] as const;

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const { t } = serverT(await resolveLocale(params));
  return { title: t('meta.settings') };
}

export default async function SettingsSection({ params }: { params: Promise<{ locale: string; section: string }> }) {
  const locale = await resolveLocale(params);
  const { section } = await params;
  if (!(SECTIONS as readonly string[]).includes(section)) notFound();
  const key = section as Exclude<SettingsKey, 'general'>;
  const { t } = serverT(locale);
  const { ctx, role } = await requireStaff(locale, `/${locale}/app/settings/${section}`);
  if (key === 'billing' && role !== 'owner') redirect(`/${locale}/app/settings`);
  const manageable = role === 'owner' || role === 'admin';
  const [org, usage, ssoList, scimConfig] = await Promise.all([
    loadAdminShell().then((s) => s.org),
    key === 'billing' ? soft(orgs.usage(ctx), null, 'usage') : Promise.resolve(null),
    key === 'security' && manageable
      ? soft(sso.listConnections(ctx), [] as SsoConnectionDto[], 'sso')
      : Promise.resolve([] as SsoConnectionDto[]),
    key === 'security' && manageable
      ? soft(scim.getConfig(ctx), null as ScimConfigDto | null, 'scim')
      : Promise.resolve(null as ScimConfigDto | null),
  ]);
  const appUrl = (process.env.APP_URL ?? 'http://localhost:3000').replace(/\/$/, '');
  const fmt = serverFmt(locale, org.timezone);
  const p = org.policies;
  const manage = canManage(role);
  const base = `/${locale}/app`;
  const sectionName = t(`settings.nav.${key}`);
  const hours = (n: number) => t('settings.hours', { n });

  return (
    <I18nProvider locale={locale} timeZone={org.timezone} messages={clientMessages(locale, ['settings'])}>
      <Header
        t={t}
        crumbs={[
          { label: org.name, href: base },
          { label: t('nav.settings'), href: `${base}/settings` },
          { label: sectionName },
        ]}
      />
      <main id="main" className="wrap">
        <div className="ph">
          <div>
            <h1 className="h1">{t('settings.title')}</h1>
            <p className="sub">{key === 'billing' ? t('settings.billing.sub') : t('settings.policySub')}</p>
          </div>
        </div>
        <div style={{ display: 'flex', gap: 32, flexWrap: 'wrap', alignItems: 'flex-start' }}>
          <SettingsNav t={t} locale={locale} active={key} isOwner={role === 'owner'} />
          <div className="stack" style={{ flex: '999 1 560px', minWidth: 0 }}>
            {key === 'security' ? (
              <>
                <PolicyCard
                  section="login"
                  title={t('settings.sec.title')}
                  sub={t('settings.sec.sub')}
                  foot={t('settings.sec.foot')}
                  canEdit={manage}
                  // Both methods always work, whatever an older version of this page saved.
                  values={{ ...p.login, passkey: true, totp: true } as unknown as Record<string, unknown>}
                  rows={[
                    {
                      key: 'requireMfa',
                      label: t('settings.sec.requireMfa'),
                      desc: t('settings.sec.requireMfaD'),
                      locked: true,
                      kind: 'switch',
                    },
                    {
                      key: 'passkey',
                      label: t('settings.sec.passkey'),
                      desc: t('settings.sec.passkeyD'),
                      locked: true,
                      kind: 'switch',
                    },
                    {
                      key: 'totp',
                      label: t('settings.sec.totp'),
                      desc: t('settings.sec.totpD'),
                      locked: true,
                      kind: 'switch',
                    },
                    {
                      key: 'sessionHours',
                      label: t('settings.sec.expiry'),
                      desc: t('settings.sec.expiryD'),
                      kind: 'select',
                      width: 120,
                      options: [12, 8, 24].map((n) => ({ value: String(n), label: hours(n) })),
                    },
                  ]}
                />
                <SsoSettings
                  connections={ssoList}
                  redirectUri={`${appUrl}/api/v1/auth/sso/callback`}
                  canEdit={manageable}
                />
                {scimConfig ? <ScimCard config={scimConfig} canEdit={manageable} /> : null}
              </>
            ) : null}

            {key === 'session' ? (
              <>
                <PolicyCard
                  section="session"
                  title={t('settings.ses.dataT')}
                  sub={t('settings.ses.dataSub')}
                  foot={t('settings.ses.dataFoot')}
                  canEdit={manage}
                  values={p.session as unknown as Record<string, unknown>}
                  rows={[
                    {
                      key: 'clipboardOut',
                      label: t('settings.ses.clipOut'),
                      desc: t('settings.ses.clipOutD'),
                      kind: 'switch',
                    },
                    { key: 'clipboardIn', label: t('settings.ses.clipIn'), kind: 'switch' },
                    {
                      key: 'download',
                      label: t('settings.ses.download'),
                      desc: t('settings.ses.downloadD'),
                      kind: 'switch',
                    },
                    { key: 'upload', label: t('settings.ses.upload'), kind: 'switch' },
                    { key: 'print', label: t('settings.ses.print'), kind: 'switch' },
                    {
                      key: 'watermark',
                      label: t('settings.ses.watermark'),
                      desc: t('settings.ses.watermarkD'),
                      kind: 'switch',
                    },
                  ]}
                />
                <PolicyCard
                  section="session"
                  title={t('settings.ses.openT')}
                  foot={t('settings.ses.openFoot')}
                  canEdit={manage}
                  values={p.session as unknown as Record<string, unknown>}
                  rows={[
                    {
                      key: 'from',
                      label: t('settings.ses.from'),
                      kind: 'select',
                      width: 240,
                      options: (['anywhere', 'office', 'office_vpn'] as const).map((v) => ({
                        value: v,
                        label: t(`machines.how.fromV.${v}`),
                      })),
                    },
                    {
                      key: 'officeCidrs',
                      label: t('settings.ses.cidrs'),
                      desc: t('settings.ses.cidrsD'),
                      kind: 'list',
                      placeholder: '203.0.113.0/24',
                      hideWhen: { key: 'from', value: 'anywhere' },
                      network: manage,
                    },
                    {
                      key: 'selfAddPhysical',
                      label: t('settings.ses.selfAdd'),
                      desc: t('settings.ses.selfAddD'),
                      kind: 'switch',
                    },
                  ]}
                />
              </>
            ) : null}

            {key === 'remote' ? (
              <>
                <PolicyCard
                  section="remote"
                  title={t('settings.rem.title')}
                  sub={t('settings.rem.sub')}
                  foot={t('settings.rem.foot')}
                  canEdit={false}
                  values={p.remote as unknown as Record<string, unknown>}
                  rows={[
                    {
                      key: 'alwaysAsk',
                      label: t('settings.rem.ask'),
                      desc: t('settings.rem.askD'),
                      locked: true,
                      kind: 'switch',
                    },
                    { key: 'banner', label: t('settings.rem.banner'), locked: true, kind: 'switch' },
                    { key: 'audit', label: t('settings.rem.audit'), locked: true, kind: 'switch' },
                  ]}
                />
                <section className="card" aria-labelledby="vs-h">
                  <div className="set">
                    <div>
                      <div id="vs-h" className="t1">
                        {t('settings.rem.vendor')}
                      </div>
                      <div className="t2">
                        {p.remote.vendorSupportUntil
                          ? t('settings.rem.vendorOn', { when: fmt.dateTime(p.remote.vendorSupportUntil) })
                          : t('settings.rem.vendorD')}
                      </div>
                    </div>
                    <span className={`badge ${p.remote.vendorSupportUntil ? 'b-amber' : ''}`}>
                      {p.remote.vendorSupportUntil ? t('common.on') : t('common.off')}
                    </span>
                  </div>
                </section>
              </>
            ) : null}

            {key === 'ai' ? (
              <PolicyCard
                section="ai"
                title={t('settings.ai.title')}
                sub={t('settings.ai.sub')}
                foot={t('settings.ai.foot')}
                canEdit={manage}
                values={p.ai as unknown as Record<string, unknown>}
                rows={[
                  {
                    key: 'employeeAttach',
                    label: t('settings.ai.attach'),
                    desc: t('settings.ai.attachD'),
                    kind: 'switch',
                  },
                  {
                    key: 'maxPerMachine',
                    label: t('settings.ai.max'),
                    kind: 'select',
                    width: 100,
                    options: ['1', '2', '3'].map((n) => ({ value: n, label: n })),
                  },
                  { key: 'blockWeb', label: t('settings.ai.blockWeb'), locked: true, kind: 'switch' },
                ]}
              />
            ) : null}

            {key === 'billing' ? (
              <section aria-labelledby="per-h">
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
                  <div>
                    <h2 id="per-h" className="h2">
                      {t('settings.billing.period')}
                    </h2>
                    <div className="small muted">
                      {usage
                        ? t('settings.billing.periodLine', {
                            from: fmt.date(usage.periodStart),
                            to: fmt.date(usage.periodEnd),
                          })
                        : t('common.dash')}
                    </div>
                  </div>
                  <span className="badge">{t('settings.billing.free')}</span>
                </div>
                <div className="tbl">
                  <table className="t">
                    <thead>
                      <tr>
                        <th scope="col" style={{ width: '75%' }}>
                          {t('settings.billing.item')}
                        </th>
                        <th scope="col" style={{ width: '25%' }} className="r">
                          {t('settings.billing.qty')}
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {(
                        [
                          [t('settings.billing.users'), t('settings.billing.usersD'), usage?.users],
                          [t('settings.billing.agents'), t('settings.billing.agentsD'), usage?.agents],
                        ] as [string, string, number | undefined][]
                      ).map(([name, desc, qty]) => (
                        <tr key={name}>
                          <td>
                            <div className="cell-main">{name}</div>
                            <div className="cell-sub">{desc}</div>
                          </td>
                          <td className="r num">{qty === undefined ? t('common.dash') : fmt.num(qty)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <p className="small muted" style={{ margin: '12px 0 0' }}>
                  {t('settings.billing.note')}
                </p>
              </section>
            ) : null}
          </div>
        </div>
      </main>
    </I18nProvider>
  );
}
