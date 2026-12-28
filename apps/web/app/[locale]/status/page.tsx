import { getDb } from '@pc/core';
import type { Metadata } from 'next';
import { TopBar } from '@/components/public/TopBar';
import { resolveLocale, serverFmt, serverT } from '@/lib/i18n';

export const dynamic = 'force-dynamic';

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const { t } = serverT(await resolveLocale(params));
  return { title: t('meta.status'), robots: { index: false } };
}

const TIMEOUT_MS = 3000;

async function check(): Promise<{ db: boolean; gateway: boolean; at: Date }> {
  const gateway = (process.env.GATEWAY_INTERNAL_URL || process.env.GATEWAY_URL || 'http://localhost:4000').replace(
    /\/+$/,
    '',
  );
  const [db, gw] = await Promise.all([
    Promise.race([
      getDb()
        .$client.query('select 1')
        .then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), TIMEOUT_MS)),
    ]).catch(() => false),
    fetch(`${gateway}/health`, { cache: 'no-store', signal: AbortSignal.timeout(TIMEOUT_MS) })
      .then((r) => r.ok)
      .catch(() => false),
  ]);
  return { db, gateway: gw, at: new Date() };
}

export default async function StatusPage({ params }: { params: Promise<{ locale: string }> }) {
  const locale = await resolveLocale(params);
  const { t } = serverT(locale);
  const { db, gateway, at } = await check();
  const parts: [string, string, boolean][] = [
    [t('status.web'), t('status.webD'), db],
    [t('status.db'), t('status.dbD'), db],
    [t('status.gw'), t('status.gwD'), gateway],
  ];
  return (
    <div className="app">
      <TopBar locale={locale} t={t} />
      <main id="main" className="mk" style={{ maxWidth: 720, paddingTop: 64, paddingBottom: 96 }}>
        <h1 className="sec-t">{t('status.title')}</h1>
        <p className="lead" style={{ margin: '12px 0 32px' }}>
          {db && gateway ? t('status.ok') : t('status.bad')}
        </p>
        <section className="card" aria-label={t('status.title')}>
          <div className="list">
            {parts.map(([name, desc, up]) => (
              <div className="li" key={name}>
                <div style={{ flex: 1 }}>
                  <div style={{ fontWeight: 500 }}>{name}</div>
                  <div className="small muted">{desc}</div>
                </div>
                <span className="st">
                  <span className={`dot ${up ? 'd-green' : 'd-red'}`} aria-hidden="true" />
                  {up ? t('status.up') : t('status.down')}
                </span>
              </div>
            ))}
          </div>
        </section>
        <p className="small muted" style={{ marginTop: 12 }}>
          {t('status.checked', { time: serverFmt(locale, 'Asia/Ho_Chi_Minh').dateTime(at) })}
        </p>
      </main>
    </div>
  );
}
