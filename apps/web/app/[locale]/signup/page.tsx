import type { Metadata } from 'next';
import { SignupFlow } from '@/components/auth/SignupFlow';
import { I18nProvider } from '@/components/i18n/I18nProvider';
import { TopBar } from '@/components/public/TopBar';
import { clientMessages, resolveLocale, serverT } from '@/lib/i18n';

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const { t } = serverT(await resolveLocale(params));
  return { title: t('meta.signup'), robots: { index: false } };
}

export default async function SignupPage({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const locale = await resolveLocale(params);
  const { t } = serverT(locale);
  const sp = await searchParams;
  const host = (process.env.APP_URL ?? 'http://localhost:3000').replace(/^https?:\/\//, '').replace(/\/$/, '');
  return (
    <div className="app" style={{ background: 'var(--bg2)' }}>
      <TopBar locale={locale} t={t} minimal />
      <main id="main" style={{ display: 'grid', justifyItems: 'center', padding: '64px 16px 96px' }}>
        <div style={{ width: '100%', maxWidth: 420 }}>
          <I18nProvider locale={locale} messages={clientMessages(locale, ['auth', 'provision', 'hosts', 'landing'])}>
            <SignupFlow initialStep={sp.step === 'org' ? 'org' : null} hostSuffix={host} />
          </I18nProvider>
        </div>
      </main>
    </div>
  );
}
