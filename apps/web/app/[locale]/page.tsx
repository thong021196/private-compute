import { Icon, type IconName } from '@/components/Icon';
import { I18nProvider } from '@/components/i18n/I18nProvider';
import { TopBar } from '@/components/public/TopBar';
import { InstallApp } from '@/components/pwa/InstallApp';
import Link from '@/components/ui/Link';
import { resolveLocale, serverT } from '@/lib/i18n';

export const dynamic = 'force-static';

export default async function Landing({ params }: { params: Promise<{ locale: string }> }) {
  const locale = await resolveLocale(params);
  const { t, messages } = serverT(locale);
  const security: [IconName, string, string][] = [
    ['key', t('landing.sec.mfaT'), t('landing.sec.mfaD')],
    ['eye', t('landing.sec.consentT'), t('landing.sec.consentD')],
    ['lock', t('landing.sec.aiT'), t('landing.sec.aiD')],
    ['backup', t('landing.sec.backupT'), t('landing.sec.backupD')],
    ['shield', t('landing.sec.dlpT'), t('landing.sec.dlpD')],
    ['log', t('landing.sec.auditT'), t('landing.sec.auditD')],
  ];
  const pricing: [string, string, string][] = [
    [t('landing.price.users'), t('landing.price.usersUnit'), t('landing.price.usersD')],
    [t('landing.price.agents'), t('landing.price.agentsUnit'), t('landing.price.agentsD')],
    [t('landing.price.backup'), t('landing.price.backupUnit'), t('landing.price.backupD')],
    [t('landing.price.failover'), t('landing.price.failoverUnit'), t('landing.price.failoverD')],
  ];
  const faq: [string, string][] = [
    [t('landing.faq.q1'), t('landing.faq.a1')],
    [t('landing.faq.q2'), t('landing.faq.a2')],
    [t('landing.faq.q3'), t('landing.faq.a3')],
    [t('landing.faq.q4'), t('landing.faq.a4')],
    [t('landing.faq.q5'), t('landing.faq.a5')],
  ];
  const rows: [string, string, string, string, 'green' | 'gray', string][] = [
    [
      t('landing.demo.r1'),
      t('common.kind.employee'),
      t('landing.demo.u1'),
      '',
      'green',
      t('common.machineStatus.running'),
    ],
    [
      t('landing.demo.r2'),
      t('common.kind.shared'),
      t('landing.demo.u2'),
      '',
      'green',
      t('common.machineStatus.running'),
    ],
    [
      t('landing.demo.r3'),
      t('common.kind.agent'),
      t('landing.demo.u3'),
      'b-ai',
      'green',
      t('common.agentStatus.active'),
    ],
    [
      t('landing.demo.r4'),
      t('common.kind.physical'),
      t('landing.demo.u4'),
      'b-line',
      'gray',
      t('common.machineStatus.stopped'),
    ],
  ];
  return (
    <div className="app">
      <TopBar locale={locale} t={t} />
      <main id="main">
        <section
          id="product"
          style={{
            padding: '96px 0 72px',
            backgroundImage:
              'linear-gradient(var(--g200) 1px, transparent 1px), linear-gradient(90deg, var(--g200) 1px, transparent 1px)',
            backgroundSize: '64px 64px',
            backgroundPosition: 'center top',
          }}
        >
          <div className="mk" style={{ textAlign: 'center', display: 'grid', justifyItems: 'center', gap: 24 }}>
            <span className="badge b-line" style={{ background: 'var(--bg)' }}>
              {t('landing.hero.badge')}
            </span>
            <h1 className="display" style={{ maxWidth: 920 }}>
              {t('landing.hero.title')}
            </h1>
            <p className="lead" style={{ maxWidth: 680 }}>
              {t('landing.hero.lead')}
            </p>
            <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', justifyContent: 'center' }}>
              <Link href={`/${locale}/signup`} className="btn btn-primary btn-lg">
                {t('landing.createOrg')}
              </Link>
              <Link
                href={`/${locale}/app`}
                prefetch={false}
                className="btn btn-secondary btn-lg"
                style={{ background: 'var(--bg)' }}
              >
                {t('landing.hero.demo')}
              </Link>
            </div>
            <p className="small muted" style={{ margin: 0 }}>
              {t('landing.hero.clients')}{' '}
              <a href="#install" className="link">
                {t('landing.install.link')}
              </a>
            </p>
          </div>
          <div className="mk" style={{ marginTop: 64 }} aria-hidden="true">
            <div
              style={{
                borderRadius: 'var(--r-lg)',
                background: 'var(--bg)',
                boxShadow: 'var(--sh-pop)',
                overflow: 'hidden',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  height: 40,
                  padding: '0 14px',
                  borderBottom: '1px solid var(--g400)',
                  background: 'var(--bg2)',
                }}
              >
                {[0, 1, 2].map((i) => (
                  <span key={i} style={{ width: 10, height: 10, borderRadius: '50%', background: 'var(--g300)' }} />
                ))}
                <span className="mono xs muted" style={{ marginLeft: 12 }}>
                  {t('landing.demo.url')}
                </span>
              </div>
              <div style={{ display: 'flex', textAlign: 'left' }}>
                <div
                  className="hide-sm"
                  style={{
                    flex: '0 0 200px',
                    borderRight: '1px solid var(--g400)',
                    background: 'var(--bg2)',
                    padding: 12,
                    display: 'grid',
                    gap: 2,
                    alignContent: 'start',
                    fontSize: 13,
                  }}
                >
                  <span style={{ padding: '8px 10px', fontWeight: 500 }}>{t('landing.demo.org')}</span>
                  <span style={{ padding: '8px 10px', color: 'var(--g900)' }}>{t('nav.overview')}</span>
                  <span style={{ padding: '8px 10px', background: 'var(--g200)', borderRadius: 6, fontWeight: 500 }}>
                    {t('nav.machines')}
                  </span>
                  <span style={{ padding: '8px 10px', color: 'var(--g900)' }}>{t('nav.hosts')}</span>
                  <span style={{ padding: '8px 10px', color: 'var(--g900)' }}>{t('nav.people')}</span>
                  <span style={{ padding: '8px 10px', color: 'var(--g900)' }}>{t('nav.agents')}</span>
                </div>
                <div style={{ flex: 1, minWidth: 0, padding: '20px 24px', overflowX: 'auto' }}>
                  <div
                    style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 }}
                  >
                    <div className="h2" style={{ fontSize: 20 }}>
                      {t('nav.machines')}
                    </div>
                    <span className="btn btn-primary btn-sm">{t('machines.provision')}</span>
                  </div>
                  <table className="t" style={{ fontSize: 13, boxShadow: 'var(--line)', borderRadius: 'var(--r-md)' }}>
                    <thead>
                      <tr>
                        <th style={{ width: '34%' }}>{t('machines.col.machine')}</th>
                        <th style={{ width: '20%' }}>{t('machines.col.kind')}</th>
                        <th style={{ width: '26%' }}>{t('machines.col.user')}</th>
                        <th style={{ width: '20%' }}>{t('machines.col.status')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map(([name, kind, user, badge, tone, st]) => (
                        <tr key={name}>
                          <td className="cell-main">{name}</td>
                          <td>
                            <span className={`badge ${badge}`}>{kind}</span>
                          </td>
                          <td>{user}</td>
                          <td>
                            <span className="st">
                              <span className={`dot d-${tone}`} />
                              {st}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          </div>
        </section>

        <section style={{ padding: '96px 0' }}>
          <div className="mk">
            <div style={{ maxWidth: 720, marginBottom: 40 }}>
              <div className="eyebrow">{t('landing.steps.eyebrow')}</div>
              <h2 className="sec-t" style={{ marginTop: 12 }}>
                {t('landing.steps.title')}
              </h2>
            </div>
            <div className="gx" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))' }}>
              <div>
                <div className="mono muted">01</div>
                <h3 className="h2" style={{ fontSize: 20, marginTop: 16 }}>
                  {t('landing.steps.s1T')}
                </h3>
                <p className="muted" style={{ margin: '8px 0 20px' }}>
                  {t('landing.steps.s1D')}
                </p>
                <div className="code" style={{ fontSize: 12 }}>
                  pc-host register --code PCR-7F3K
                </div>
              </div>
              <div>
                <div className="mono muted">02</div>
                <h3 className="h2" style={{ fontSize: 20, marginTop: 16 }}>
                  {t('landing.steps.s2T')}
                </h3>
                <p className="muted" style={{ margin: '8px 0 20px' }}>
                  {t('landing.steps.s2D')}
                </p>
                <div style={{ display: 'grid', gap: 6 }} className="small">
                  {[t('landing.steps.s2a'), t('landing.steps.s2b'), t('landing.steps.s2c')].map((x) => (
                    <span key={x} className="st">
                      <span className="ok">
                        <Icon name="check" />
                      </span>
                      {x}
                    </span>
                  ))}
                </div>
              </div>
              <div>
                <div className="mono muted">03</div>
                <h3 className="h2" style={{ fontSize: 20, marginTop: 16 }}>
                  {t('landing.steps.s3T')}
                </h3>
                <p className="muted" style={{ margin: '8px 0 20px' }}>
                  {t('landing.steps.s3D')}
                </p>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <span className="badge">{t('landing.steps.browser')}</span>
                  <span className="badge">{t('landing.steps.app')}</span>
                  <span className="badge b-ai">MCP</span>
                </div>
              </div>
            </div>
          </div>
        </section>

        <section
          style={{
            padding: '96px 0',
            background: 'var(--bg2)',
            borderTop: '1px solid var(--g400)',
            borderBottom: '1px solid var(--g400)',
          }}
        >
          <div className="mk">
            <div style={{ maxWidth: 720, marginBottom: 40 }}>
              <div className="eyebrow">{t('landing.personas.eyebrow')}</div>
              <h2 className="sec-t" style={{ marginTop: 12 }}>
                {t('landing.personas.title')}
              </h2>
            </div>
            <div className="gx" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))' }}>
              {(
                [
                  [
                    'shield',
                    '',
                    t('landing.personas.ownerT'),
                    [t('landing.personas.o1'), t('landing.personas.o2'), t('landing.personas.o3')],
                  ],
                  [
                    'monitor',
                    '',
                    t('landing.personas.empT'),
                    [t('landing.personas.e1'), t('landing.personas.e2'), t('landing.personas.e3')],
                  ],
                  [
                    'ai',
                    ' ai',
                    t('landing.personas.aiT'),
                    [t('landing.personas.a1'), t('landing.personas.a2'), t('landing.personas.a3')],
                  ],
                ] as [IconName, string, string, string[]][]
              ).map(([icon, cls, title, items]) => (
                <div key={title}>
                  <span className={`otile${cls}`}>
                    <Icon name={icon} />
                  </span>
                  <h3 className="h2" style={{ fontSize: 20, marginTop: 16 }}>
                    {title}
                  </h3>
                  <ul style={{ margin: '12px 0 0', paddingLeft: 18, color: 'var(--g900)', display: 'grid', gap: 8 }}>
                    {items.map((x) => (
                      <li key={x}>{x}</li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          </div>
        </section>

        <section id="security" style={{ padding: '96px 0' }}>
          <div className="mk">
            <div style={{ maxWidth: 720, marginBottom: 40 }}>
              <div className="eyebrow">{t('landing.sec.eyebrow')}</div>
              <h2 className="sec-t" style={{ marginTop: 12 }}>
                {t('landing.sec.title')}
              </h2>
              <p className="lead" style={{ marginTop: 12 }}>
                {t('landing.sec.lead')}
              </p>
            </div>
            <div className="gx" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))' }}>
              {security.map(([icon, title, desc]) => (
                <div key={title}>
                  <span className="otile">
                    <Icon name={icon} />
                  </span>
                  <h3 className="h3" style={{ marginTop: 14 }}>
                    {title}
                  </h3>
                  <p className="small muted" style={{ margin: '6px 0 0' }}>
                    {desc}
                  </p>
                </div>
              ))}
            </div>
          </div>
        </section>

        <section
          id="pricing"
          style={{
            padding: '96px 0',
            background: 'var(--bg2)',
            borderTop: '1px solid var(--g400)',
            borderBottom: '1px solid var(--g400)',
          }}
        >
          <div className="mk">
            <div style={{ maxWidth: 720, marginBottom: 40 }}>
              <div className="eyebrow">{t('landing.price.eyebrow')}</div>
              <h2 className="sec-t" style={{ marginTop: 12 }}>
                {t('landing.price.title')}
              </h2>
              <p className="lead" style={{ marginTop: 12 }}>
                {t('landing.price.lead')}
              </p>
            </div>
            <div className="gx" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))' }}>
              {pricing.map(([name, unit, desc]) => (
                <div key={name}>
                  <div className="small muted">{name}</div>
                  <div
                    style={{
                      fontSize: 32,
                      lineHeight: '40px',
                      fontWeight: 600,
                      letterSpacing: '-0.03em',
                      marginTop: 8,
                    }}
                  >
                    {t('common.pricePlaceholder')}
                  </div>
                  <div className="small muted">{unit}</div>
                  <p className="small" style={{ margin: '16px 0 0' }}>
                    {desc}
                  </p>
                </div>
              ))}
            </div>
          </div>
        </section>

        <section id="install" style={{ padding: '96px 0 0' }} aria-labelledby="install-h">
          <div className="mk" style={{ maxWidth: 880 }}>
            <h2 id="install-h" className="sec-t" style={{ marginBottom: 8 }}>
              {t('landing.install.title')}
            </h2>
            <p className="muted" style={{ margin: '0 0 20px' }}>
              {t('landing.install.sub')}
            </p>
            {/* Only the install copy goes to the client (not the whole employee namespace). */}
            <I18nProvider locale={locale} messages={{ me: { apps: messages.me.apps } } as never}>
              <InstallApp compact />
            </I18nProvider>
          </div>
        </section>

        <section id="faq" style={{ padding: '96px 0' }}>
          <div className="mk" style={{ maxWidth: 880 }}>
            <h2 className="sec-t" style={{ marginBottom: 24 }}>
              {t('landing.faq.title')}
            </h2>
            <div style={{ borderTop: '1px solid var(--g400)' }}>
              {faq.map(([q, a]) => (
                <details key={q} className="faq">
                  <summary>
                    {q}
                    <Icon name="plus" />
                  </summary>
                  <p>{a}</p>
                </details>
              ))}
            </div>
          </div>
        </section>

        <section style={{ background: '#0a0a0a', color: '#ffffff', padding: '80px 0' }}>
          <div
            className="mk"
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: 24,
              flexWrap: 'wrap',
            }}
          >
            <div>
              <h2 className="sec-t" style={{ color: '#ffffff' }}>
                {t('landing.cta.title')}
              </h2>
              <p style={{ margin: '12px 0 0', color: '#a1a1a1', fontSize: 18 }}>{t('landing.cta.lead')}</p>
            </div>
            <Link href={`/${locale}/signup`} className="btn btn-lg" style={{ background: '#ffffff', color: '#0a0a0a' }}>
              {t('landing.createOrg')}
            </Link>
          </div>
        </section>
      </main>
      <footer style={{ padding: '32px 0', borderTop: '1px solid var(--g400)' }}>
        <div
          className="mk"
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            gap: 16,
            flexWrap: 'wrap',
            fontSize: 13,
            color: 'var(--g900)',
          }}
        >
          <span>{t('landing.footer.copy')}</span>
          <span style={{ display: 'flex', gap: 20, flexWrap: 'wrap' }}>
            <a href={`/${locale}#faq`} style={{ color: 'var(--g900)', textDecoration: 'none' }}>
              {t('landing.footer.terms')}
            </a>
            <a href={`/${locale}#faq`} style={{ color: 'var(--g900)', textDecoration: 'none' }}>
              {t('landing.footer.privacy')}
            </a>
            <a href="/api/v1/health" style={{ color: 'var(--g900)', textDecoration: 'none' }}>
              {t('landing.footer.status')}
            </a>
          </span>
        </div>
      </footer>
    </div>
  );
}
