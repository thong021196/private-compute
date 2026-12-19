import type { Metadata } from 'next';
import { Icon } from '@/components/Icon';
import { I18nProvider } from '@/components/i18n/I18nProvider';
import { DeleteOrg, OrgFieldCard, RegionCard, TransferOwnership } from '@/components/settings/SettingsClient';
import { SettingsNav } from '@/components/settings/SettingsNav';
import { Header } from '@/components/shell/Header';
import Link from '@/components/ui/Link';
import { loadAdminShell } from '@/lib/data';
import { clientMessages, resolveLocale, serverT } from '@/lib/i18n';
import { canManage, requireStaff } from '@/lib/server';

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const { t } = serverT(await resolveLocale(params));
  return { title: t('meta.settings') };
}

export default async function SettingsGeneral({ params }: { params: Promise<{ locale: string }> }) {
  const locale = await resolveLocale(params);
  const { t } = serverT(locale);
  const { role, userId } = await requireStaff(locale, `/${locale}/app/settings`);
  const org = await loadAdminShell().then((s) => s.org);
  const base = `/${locale}/app`;
  const manage = canManage(role);
  const host = (process.env.APP_URL ?? 'http://localhost:3000').replace(/^https?:\/\//, '').replace(/\/$/, '');
  return (
    <I18nProvider locale={locale} timeZone={org.timezone} messages={clientMessages(locale, ['settings'])}>
      <Header t={t} crumbs={[{ label: org.name, href: base }, { label: t('nav.settings') }]} />
      <main id="main" className="wrap">
        <div className="ph">
          <div>
            <h1 className="h1">{t('settings.title')}</h1>
            <p className="sub">{t('settings.general.sub', { name: org.name })}</p>
          </div>
        </div>
        <div style={{ display: 'flex', gap: 32, flexWrap: 'wrap', alignItems: 'flex-start' }}>
          <SettingsNav t={t} locale={locale} active="general" isOwner={role === 'owner'} />
          <div style={{ flex: '999 1 560px', minWidth: 0, display: 'grid', gap: 16 }}>
            <OrgFieldCard
              id="org-name"
              title={t('settings.general.nameT')}
              desc={t('settings.general.nameD')}
              foot={t('settings.general.nameFoot')}
              field="name"
              value={org.name}
              maxLength={60}
              canEdit={manage}
            />
            <OrgFieldCard
              id="org-slug"
              title={t('settings.general.slugT')}
              desc={t('settings.general.slugD')}
              foot={t('settings.general.slugFoot')}
              field="slug"
              value={org.slug}
              maxLength={40}
              suffix={`.${host}`}
              canEdit={manage}
            />
            <RegionCard timezone={org.timezone} locale={org.locale} canEdit={manage} />
            <section className="card" aria-labelledby="dr-h">
              <div className="card-h">
                <h2 id="dr-h" className="h2">
                  {t('settings.general.dataT')}
                </h2>
              </div>
              <div className="card-b">
                <dl className="kv">
                  <dt>{t('settings.general.d1')}</dt>
                  <dd>{t('settings.general.d1v')}</dd>
                  <dt>{t('settings.general.d2')}</dt>
                  <dd>
                    {org.policies.backup.offsite === 's3' ? t('settings.general.d2s3') : t('settings.general.d2v')}
                  </dd>
                  <dt>{t('settings.general.d3')}</dt>
                  <dd>{t('settings.general.d3v')}</dd>
                  <dt>{t('settings.general.d4')}</dt>
                  <dd>{t('settings.general.d4v')}</dd>
                </dl>
              </div>
            </section>
            <section className="card" aria-labelledby="sp-h">
              <div className="card-h">
                <h2 id="sp-h" className="h2">
                  {t('settings.general.supportT')}
                </h2>
              </div>
              <div className="list">
                <div className="li">
                  <span className="otile">
                    <Icon name="mail" />
                  </span>
                  <div style={{ flex: 1 }}>
                    <div style={{ fontWeight: 500 }}>{t('settings.general.s1')}</div>
                    <div className="small muted">{t('settings.general.s1d')}</div>
                  </div>
                  <a href="mailto:support@privatecompute.example" className="btn btn-secondary btn-sm">
                    {t('settings.general.s1b')}
                  </a>
                </div>
                <div className="li">
                  <span className="otile">
                    <Icon name="help" />
                  </span>
                  <div style={{ flex: 1 }}>
                    <div style={{ fontWeight: 500 }}>{t('settings.general.s2')}</div>
                    <div className="small muted">{t('settings.general.s2d')}</div>
                  </div>
                  <Link href={`/${locale}#faq`} className="btn btn-ghost btn-sm">
                    {t('common.open')}
                    <Icon name="ext" />
                  </Link>
                </div>
                <div className="li">
                  <span className="otile">
                    <Icon name="activity" />
                  </span>
                  <div style={{ flex: 1 }}>
                    <div style={{ fontWeight: 500 }}>{t('settings.general.s3')}</div>
                    <div className="small muted">
                      <span className="st">
                        <span className="dot d-green" aria-hidden="true" />
                        {t('settings.general.s3d')}
                      </span>
                    </div>
                  </div>
                  <a href="/api/v1/health" className="btn btn-ghost btn-sm">
                    {t('common.view')}
                    <Icon name="ext" />
                  </a>
                </div>
              </div>
            </section>

            <h2 id="danger" className="h2" style={{ marginTop: 16, scrollMarginTop: 24 }}>
              {t('settings.nav.danger')}
            </h2>
            <section className="card" aria-labelledby="to-h">
              <div className="card-b">
                <h3 id="to-h" className="h3">
                  {t('settings.danger.transferT')}
                </h3>
                <p className="small muted" style={{ margin: '4px 0 0' }}>
                  {t('settings.danger.transferD')}
                </p>
              </div>
              <div className="card-f">
                <span>
                  {role === 'owner' ? t('settings.danger.transferFoot') : t('settings.danger.transferOwnerOnly')}
                </span>
                {role === 'owner' ? <TransferOwnership selfId={userId} /> : null}
              </div>
            </section>
            {role === 'owner' ? (
              <DeleteOrg name={org.name} locale={locale} />
            ) : (
              <div className="note">
                <Icon name="lock" />
                <span>{t('settings.danger.ownerOnly')}</span>
              </div>
            )}
          </div>
        </div>
      </main>
    </I18nProvider>
  );
}
