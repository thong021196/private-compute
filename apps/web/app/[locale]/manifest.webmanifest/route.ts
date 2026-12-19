import { getMessages, isLocale } from '@pc/i18n';

/**
 * Web app manifest per language (installable PWA for the session viewer). Linked from the [locale] layout.
 * The app opens on "My computers"; every page stays a normal, authenticated web page (the service worker only
 * caches the static shell and an offline page).
 */
export const dynamic = 'force-static';

export function generateStaticParams() {
  return [{ locale: 'vi' }, { locale: 'en' }];
}

export async function GET(_req: Request, ctx: { params: Promise<{ locale: string }> }) {
  const { locale: raw } = await ctx.params;
  const locale = isLocale(raw) ? raw : 'vi';
  const m = getMessages(locale);
  const manifest = {
    id: '/',
    name: m.meta.brand,
    short_name: m.meta.brand,
    description: m.meta.appDescription,
    lang: locale,
    dir: 'ltr',
    start_url: `/${locale}/me?source=pwa`,
    scope: '/',
    display: 'standalone',
    display_override: ['window-controls-overlay', 'standalone'],
    orientation: 'any',
    background_color: '#ffffff',
    theme_color: '#171717',
    categories: ['business', 'productivity'],
    icons: [
      { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/icons/maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      { src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
    ],
    shortcuts: [{ name: m.meta.me, url: `/${locale}/me`, icons: [{ src: '/icons/icon-192.png', sizes: '192x192' }] }],
  };
  return new Response(JSON.stringify(manifest), {
    headers: { 'content-type': 'application/manifest+json; charset=utf-8', 'cache-control': 'public, max-age=3600' },
  });
}
