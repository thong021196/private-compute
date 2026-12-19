import '../globals.css';
import { GeistMono } from 'geist/font/mono';
import { GeistSans } from 'geist/font/sans';
import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import { I18nProvider } from '@/components/i18n/I18nProvider';
import { ToastProvider } from '@/components/ui/Toast';
import { clientMessages, resolveLocale, serverT } from '@/lib/i18n';

export function generateStaticParams() {
  return [{ locale: 'vi' }, { locale: 'en' }];
}

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const locale = await resolveLocale(params);
  const { t } = serverT(locale);
  return {
    metadataBase: new URL(process.env.APP_URL ?? 'http://localhost:3000'),
    title: { default: t('meta.siteTitle'), template: `%s · ${t('meta.brand')}` },
    description: t('meta.siteDescription'),
    applicationName: t('meta.brand'),
    alternates: { languages: { vi: '/vi', en: '/en', 'x-default': '/vi' } },
    icons: { icon: '/icon.svg' },
    robots: { index: true, follow: true },
  };
}

export const viewport: Viewport = { themeColor: '#ffffff', width: 'device-width', initialScale: 1 };

export default async function RootLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: Promise<{ locale: string }>;
}) {
  const locale = await resolveLocale(params);
  const { t } = serverT(locale);
  return (
    <html lang={locale} className={`${GeistSans.variable} ${GeistMono.variable}`}>
      <body>
        <a href="#main" className="skip">
          {t('common.skipToContent')}
        </a>
        <I18nProvider locale={locale} messages={clientMessages(locale, ['common', 'errors', 'nav'])}>
          <ToastProvider>{children}</ToastProvider>
        </I18nProvider>
      </body>
    </html>
  );
}
