import '../globals.css';
import { GeistMono } from 'geist/font/mono';
import { GeistSans } from 'geist/font/sans';
import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import { I18nProvider } from '@/components/i18n/I18nProvider';
import { PwaRegister } from '@/components/pwa/PwaRegister';
import { ToastProvider } from '@/components/ui/Toast';
import { clientMessages, resolveLocale, serverT } from '@/lib/i18n';

export function generateStaticParams() {
  return [{ locale: 'vi' }, { locale: 'en' }];
}

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const locale = await resolveLocale(params);
  const { t } = serverT(locale);
  // Only what pages override (title; pages add robots noindex) goes through the Metadata API. The constant <head>
  // tags are rendered by the layout below: Next resolves metadata objects on every request, and resolving
  // icons / manifest / alternates / appleWebApp / robots cost ~1.2 ms of server CPU per page (docs/progress/perf.md).
  // No robots tag here = index, follow (the default).
  return {
    title: { default: t('meta.siteTitle'), template: `%s · ${t('meta.brand')}` },
    description: t('meta.siteDescription'),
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
  const origin = new URL(process.env.APP_URL ?? 'http://localhost:3000').origin;
  return (
    <html lang={locale} className={`${GeistSans.variable} ${GeistMono.variable}`}>
      <head>
        <meta name="application-name" content={t('meta.brand')} />
        {/* Installable web app (PWA) for opening computers in their own window; manifest per language. */}
        <link rel="manifest" href={`/${locale}/manifest.webmanifest`} />
        <link rel="alternate" hrefLang="vi" href={`${origin}/vi`} />
        <link rel="alternate" hrefLang="en" href={`${origin}/en`} />
        <link rel="alternate" hrefLang="x-default" href={`${origin}/vi`} />
        <meta name="mobile-web-app-capable" content="yes" />
        <meta name="apple-mobile-web-app-title" content={t('meta.brand')} />
        <meta name="apple-mobile-web-app-status-bar-style" content="default" />
        <link rel="icon" href="/icon.svg" />
        <link rel="apple-touch-icon" href="/icons/apple-touch-icon.png" />
      </head>
      <body>
        <a href="#main" className="skip">
          {t('common.skipToContent')}
        </a>
        <I18nProvider locale={locale} messages={clientMessages(locale, ['common', 'errors', 'nav'])}>
          <ToastProvider>{children}</ToastProvider>
          <PwaRegister />
        </I18nProvider>
      </body>
    </html>
  );
}
