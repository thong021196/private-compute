import type { Metadata } from 'next';
import { LoginFlow } from '@/components/auth/LoginFlow';
import { I18nProvider } from '@/components/i18n/I18nProvider';
import { TopBar } from '@/components/public/TopBar';
import { clientMessages, resolveLocale, serverT } from '@/lib/i18n';

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const { t } = serverT(await resolveLocale(params));
  return { title: t('meta.login'), robots: { index: false } };
}

export default async function LoginPage({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const locale = await resolveLocale(params);
  const { t } = serverT(locale);
  const sp = await searchParams;
  const next = typeof sp.next === 'string' ? sp.next : null;
  const mfa = sp.mfa === '1' ? 'verify' : sp.mfa === 'setup' ? 'setup' : null;
  const ssoError = typeof sp.sso_error === 'string' && /^[a-z_]{1,64}$/.test(sp.sso_error) ? sp.sso_error : null;
  return (
    <div className="app" style={{ background: 'var(--bg2)' }}>
      <TopBar locale={locale} t={t} minimal />
      <main id="main" style={{ display: 'grid', justifyItems: 'center', padding: '64px 16px 96px' }}>
        <div style={{ width: '100%', maxWidth: 420 }}>
          <I18nProvider locale={locale} messages={clientMessages(locale, ['auth'])}>
            <LoginFlow next={next} mfa={mfa} ssoError={ssoError} />
          </I18nProvider>
        </div>
      </main>
    </div>
  );
}
