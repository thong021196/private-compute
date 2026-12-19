import { orgs, type ScimConfigDto, type SsoConnectionDto, scim, sso } from '@pc/core';
import type { Metadata } from 'next';
import { notFound, redirect } from 'next/navigation';
import { I18nProvider } from '@/components/i18n/I18nProvider';
import { PolicyCard } from '@/components/settings/SettingsClient';
import { type SettingsKey, SettingsNav } from '@/components/settings/SettingsNav';
import { ScimCard, SsoSettings } from '@/components/settings/SsoClient';
import { Header } from '@/components/shell/Header';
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
    orgs.getOrg(ctx),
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
  const mins = (n: number) => (n >= 60 ? t('settings.hours', { n: n / 60 }) : t('settings.minutes', { n }));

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
          <div style={{ flex: '999 1 560px', minWidth: 0, display: 'grid', gap: 16 }}>
            {key === 'security' ? (
              <>
                <PolicyCard
                  section="login"
                  title={t('settings.sec.title')}
                  sub={t('settings.sec.sub')}
                  foot={t('settings.sec.foot')}
                  canEdit={manage}
                  values={p.login as unknown as Record<string, unknown>}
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
                      kind: 'switch',
                    },
                    { key: 'totp', label: t('settings.sec.totp'), desc: t('settings.sec.totpD'), kind: 'switch' },
                    { key: 'sms', label: t('settings.sec.sms'), desc: t('settings.sec.smsD'), kind: 'switch' },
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
                      key: 'idleLockMinutes',
                      label: t('settings.ses.idle'),
                      kind: 'select',
                      width: 120,
                      options: [15, 30, 60].map((n) => ({ value: String(n), label: mins(n) })),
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
                  { key: 'keepOn', label: t('settings.ai.keepOn'), desc: t('settings.ai.keepOnD'), kind: 'switch' },
                  { key: 'blockWeb', label: t('settings.ai.blockWeb'), locked: true, kind: 'switch' },
                  {
                    key: 'recordDays',
                    label: t('settings.ai.record'),
                    desc: t('settings.ai.recordD'),
                    kind: 'select',
                    width: 140,
                    options: [
                      { value: '30', label: t('settings.ai.record30') },
                      { value: '0', label: t('common.off') },
                    ],
                  },
                ]}
              />
            ) : null}

            {key === 'billing' ? (
              <>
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
                    <span className="badge b-amber">{t('settings.billing.notSet')}</span>
                  </div>
                  <div className="tbl">
                    <table className="t">
                      <thead>
                        <tr>
                          <th scope="col" style={{ width: '40%' }}>
                            {t('settings.billing.item')}
                          </th>
                          <th scope="col" style={{ width: '18%' }} className="r">
                            {t('settings.billing.qty')}
                          </th>
                          <th scope="col" style={{ width: '21%' }} className="r">
                            {t('settings.billing.unit')}
                          </th>
                          <th scope="col" style={{ width: '21%' }} className="r">
                            {t('settings.billing.amount')}
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {(
                          [
                            [
                              t('settings.billing.users'),
                              t('settings.billing.usersD'),
                              usage ? fmt.num(usage.users) : '—',
                              t('common.pricePlaceholder'),
                            ],
                            [
                              t('settings.billing.agents'),
                              t('settings.billing.agentsD'),
                              usage ? fmt.num(usage.agents) : '—',
                              t('common.pricePlaceholder'),
                            ],
                            [
                              t('settings.billing.backup'),
                              t('settings.billing.backupD'),
                              usage ? `${fmt.num(usage.cloudBackupGb)} GB` : '—',
                              t('settings.billing.perGb', { price: t('common.pricePlaceholder') }),
                            ],
                            [
                              t('settings.billing.failover'),
                              t('settings.billing.failoverD'),
                              usage ? t('settings.billing.hoursN', { n: usage.failoverHours }) : '—',
                              t('settings.billing.perHour', { price: t('common.pricePlaceholder') }),
                            ],
                          ] as [string, string, string, string][]
                        ).map(([name, desc, qty, unit]) => (
                          <tr key={name}>
                            <td>
                              <div className="cell-main">{name}</div>
                              <div className="cell-sub">{desc}</div>
                            </td>
                            <td className="r num">{qty}</td>
                            <td className="r num">{unit}</td>
                            <td className="r num">{t('common.amountPlaceholder')}</td>
                          </tr>
                        ))}
                      </tbody>
                      <tfoot>
                        <tr>
                          <td
                            style={{
                              padding: '12px 16px',
                              fontWeight: 600,
                              background: 'var(--bg2)',
                              borderTop: '1px solid var(--g400)',
                            }}
                          >
                            {t('settings.billing.subtotal')}
                          </td>
                          <td style={{ background: 'var(--bg2)', borderTop: '1px solid var(--g400)' }} />
                          <td style={{ background: 'var(--bg2)', borderTop: '1px solid var(--g400)' }} />
                          <td
                            className="r num"
                            style={{
                              padding: '12px 16px',
                              fontWeight: 600,
                              background: 'var(--bg2)',
                              borderTop: '1px solid var(--g400)',
                            }}
                          >
                            {t('common.totalPlaceholder')}
                          </td>
                        </tr>
                      </tfoot>
                    </table>
                  </div>
                </section>
                <section className="card" aria-labelledby="cap-h">
                  <div className="card-b">
                    <h2 id="cap-h" className="h2">
                      {t('settings.billing.capT')}
                    </h2>
                    <p className="small muted" style={{ margin: '4px 0 12px' }}>
                      {t('settings.billing.capD')}
                    </p>
                    <div className="grid g2">
                      <label className="field">
                        <span className="lbl">{t('settings.billing.capAmount')}</span>
                        <input className="input" placeholder={t('settings.billing.capPh')} disabled />
                      </label>
                      <label className="field">
                        <span className="lbl">{t('settings.billing.capWhen')}</span>
                        <select className="input" disabled>
                          <option>{t('settings.billing.capNotify')}</option>
                        </select>
                      </label>
                    </div>
                  </div>
                  <div className="card-f">
                    <span>{t('settings.billing.pendingPrices')}</span>
                  </div>
                </section>
                <section className="card" aria-labelledby="pay-h">
                  <div className="card-b">
                    <h2 id="pay-h" className="h2">
                      {t('settings.billing.payT')}
                    </h2>
                    <div style={{ display: 'grid', gap: 8, marginTop: 12 }}>
                      <div className="opt on" aria-disabled="true">
                        <span className="radio" aria-hidden="true" />
                        <span>
                          <span className="t1" style={{ display: 'block' }}>
                            {t('settings.billing.payTransfer')}
                          </span>
                          <span className="t2" style={{ display: 'block' }}>
                            {t('settings.billing.payTransferD')}
                          </span>
                        </span>
                      </div>
                      <div className="opt" aria-disabled="true" style={{ background: 'var(--bg2)' }}>
                        <span className="radio" aria-hidden="true" />
                        <span>
                          <span className="t1" style={{ display: 'block' }}>
                            {t('settings.billing.payCard')}
                          </span>
                          <span className="t2" style={{ display: 'block' }}>
                            {t('settings.billing.payCardD')}
                          </span>
                        </span>
                      </div>
                    </div>
                  </div>
                  <div className="card-f">
                    <span>{t('settings.billing.pendingPrices')}</span>
                  </div>
                </section>
                <section aria-labelledby="inv-h">
                  <h2 id="inv-h" className="h2" style={{ marginBottom: 12 }}>
                    {t('settings.billing.invoices')}
                  </h2>
                  <div className="card empty">
                    <div className="h3">{t('settings.billing.noInvoicesT')}</div>
                    <div className="small muted">{t('settings.billing.noInvoicesD')}</div>
                  </div>
                </section>
              </>
            ) : null}
          </div>
        </div>
      </main>
    </I18nProvider>
  );
}
