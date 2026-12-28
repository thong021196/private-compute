import type { Metadata } from 'next';
import { Icon } from '@/components/Icon';
import { TopBar } from '@/components/public/TopBar';
import { resolveLocale, serverT } from '@/lib/i18n';

export const dynamic = 'force-static';

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const { t } = serverT(await resolveLocale(params));
  return { title: t('meta.docs'), description: t('meta.docsDescription') };
}

export default async function DocsPage({ params }: { params: Promise<{ locale: string }> }) {
  const locale = await resolveLocale(params);
  const { t } = serverT(locale);
  const guides: { id: string; title: string; intro?: string; steps: string[] }[] = [
    {
      id: 'start',
      title: t('docs.start.t'),
      steps: [t('docs.start.s1'), t('docs.start.s2'), t('docs.start.s3'), t('docs.start.s4')],
    },
    {
      id: 'computer',
      title: t('docs.pc.t'),
      intro: t('docs.pc.d'),
      steps: [t('docs.pc.s1'), t('docs.pc.s2'), t('docs.pc.s3'), t('docs.pc.s4')],
    },
    {
      id: 'server',
      title: t('docs.host.t'),
      intro: t('docs.host.d'),
      steps: [t('docs.host.s1'), t('docs.host.s2'), t('docs.host.s3')],
    },
    { id: 'people', title: t('docs.people.t'), steps: [t('docs.people.s1'), t('docs.people.s2'), t('docs.people.s3')] },
    { id: 'ai', title: t('docs.ai.t'), steps: [t('docs.ai.s1'), t('docs.ai.s2'), t('docs.ai.s3'), t('docs.ai.s4')] },
    { id: 'backup', title: t('docs.backup.t'), steps: [t('docs.backup.s1'), t('docs.backup.s2'), t('docs.backup.s3')] },
  ];
  const problems: [string, string][] = [
    [t('docs.help.q1'), t('docs.help.a1')],
    [t('docs.help.q2'), t('docs.help.a2')],
    [t('docs.help.q3'), t('docs.help.a3')],
    [t('docs.help.q4'), t('docs.help.a4')],
  ];
  return (
    <div className="app">
      <TopBar locale={locale} t={t} />
      <main id="main" className="mk" style={{ maxWidth: 1080, paddingTop: 64, paddingBottom: 96 }}>
        <h1 className="sec-t">{t('docs.title')}</h1>
        <p className="lead" style={{ marginTop: 12, maxWidth: 680 }}>
          {t('docs.lead')}
        </p>
        <div className="docs">
          <nav aria-label={t('docs.toc')} className="docs-toc">
            {[...guides.map((g) => [g.id, g.title]), ['help', t('docs.help.t')]].map(([id, title]) => (
              <a key={id} href={`#${id}`}>
                {title}
              </a>
            ))}
          </nav>
          <div style={{ minWidth: 0 }}>
            {guides.map((g) => (
              <section key={g.id} id={g.id} aria-labelledby={`${g.id}-h`}>
                <h2 id={`${g.id}-h`}>{g.title}</h2>
                {g.intro ? <p>{g.intro}</p> : null}
                <ol>
                  {g.steps.map((s) => (
                    <li key={s}>{s}</li>
                  ))}
                </ol>
              </section>
            ))}
            <section id="help" aria-labelledby="help-h">
              <h2 id="help-h" style={{ marginBottom: 12 }}>
                {t('docs.help.t')}
              </h2>
              {problems.map(([q, a]) => (
                <details key={q} className="faq">
                  <summary>
                    {q}
                    <Icon name="plus" />
                  </summary>
                  <p>{a}</p>
                </details>
              ))}
            </section>
          </div>
        </div>
      </main>
    </div>
  );
}
