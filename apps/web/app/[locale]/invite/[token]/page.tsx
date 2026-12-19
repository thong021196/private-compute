import { getDb, members } from '@pc/core';
import type { Metadata } from 'next';
import { InviteFlow } from '@/components/auth/InviteFlow';
import { I18nProvider } from '@/components/i18n/I18nProvider';
import { TopBar } from '@/components/public/TopBar';
import { clientMessages, resolveLocale, serverT } from '@/lib/i18n';

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const { t } = serverT(await resolveLocale(params));
  return { title: t('meta.invite'), robots: { index: false } };
}

export default async function InvitePage({ params }: { params: Promise<{ locale: string; token: string }> }) {
  const locale = await resolveLocale(params);
  const { token } = await params;
  const { t } = serverT(locale);
  const raw = decodeURIComponent(token);
  let preview: Awaited<ReturnType<typeof members.previewInvite>> | null = null;
  try {
    preview = await members.previewInvite(getDb(), raw);
  } catch {
    preview = null;
  }
  return (
    <div className="app" style={{ background: 'var(--bg2)' }}>
      <TopBar locale={locale} t={t} minimal />
      <main id="main" className="wrap" style={{ maxWidth: 1080 }}>
        <div className="ph">
          <div>
            <h1 className="h1">{t('invite.title')}</h1>
            <p className="sub">{t('invite.sub')}</p>
          </div>
        </div>
        <I18nProvider locale={locale} messages={clientMessages(locale, ['auth', 'invite'])}>
          <InviteFlow
            token={raw}
            preview={
              preview
                ? {
                    orgName: preview.orgName,
                    inviterName: preview.inviterName,
                    email: preview.email,
                    status: preview.status,
                    expiresAt: preview.expiresAt,
                  }
                : null
            }
          />
        </I18nProvider>
      </main>
    </div>
  );
}
