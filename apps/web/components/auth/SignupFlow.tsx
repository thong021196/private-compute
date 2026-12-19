'use client';

import { normalizeSearch } from '@pc/i18n';
import { useEffect, useRef, useState } from 'react';
import Link from '@/components/ui/Link';
import { post } from '@/lib/client-api';
import { Icon } from '../Icon';
import { useT } from '../i18n/I18nProvider';
import { useApiError } from '../ui/useApiError';
import {
  codeError,
  discoverSso,
  EmailField,
  ErrorNote,
  getMe,
  MfaSetup,
  OtpField,
  type SsoDiscovery,
  ssoLabel,
  startSso,
} from './AuthParts';

type Step = 1 | 2 | 3 | 4 | 5;

const slugify = (s: string) =>
  normalizeSearch(s)
    .replace(/^(cong ty|cty|company)\s+/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);

export function SignupFlow({ initialStep, hostSuffix }: { initialStep?: 'org' | null; hostSuffix: string }) {
  const { t, locale } = useT();
  const errMsg = useApiError();
  const [step, setStep] = useState<Step>(initialStep === 'org' ? 4 : 1);
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [code, setCode] = useState('');
  const [sso, setSso] = useState<SsoDiscovery | null>(null);
  const [want, setWant] = useState<'google' | 'microsoft' | null>(null);
  const emailBox = useRef<HTMLDivElement>(null);
  /** "Continue with Google/Microsoft": join the company that already signs in with it, or explain the next step. */
  const pickProvider = async (p: 'google' | 'microsoft') => {
    setWant(p);
    setErr(null);
    if (!email.includes('@')) {
      emailBox.current?.querySelector('input')?.focus();
      return;
    }
    setBusy(true);
    const d = await discoverSso(email);
    setBusy(false);
    if (d.sso && d.connectionId && d.provider === p) return startSso(d.connectionId, locale, email);
    if (d.sso && d.connectionId) return setSso(d);
    setErr(t('auth.signup.ssoLater', { provider: p === 'google' ? 'Google' : 'Microsoft' }));
  };
  const [orgName, setOrgName] = useState('');
  const [slug, setSlug] = useState('');
  const [slugTouched, setSlugTouched] = useState(false);
  const [size, setSize] = useState('1-10');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [resent, setResent] = useState(false);
  const [created, setCreated] = useState<string | null>(null);

  // Resuming at the org step requires a signed-in session that finished MFA.
  useEffect(() => {
    if (initialStep !== 'org') return;
    getMe()
      .then((me) => {
        if (me.session && !me.session.mfaPassed) setStep(3);
        if (me.user?.name) setName(me.user.name);
      })
      .catch(() => setStep(1));
  }, [initialStep]);

  const names = [
    '',
    t('auth.signup.s1'),
    t('auth.signup.s2'),
    t('auth.signup.s3'),
    t('auth.signup.s4'),
    t('auth.signup.s5'),
  ];
  const sendCode = async () => {
    await post('/auth/email-code', { email: email.trim(), purpose: 'signup' });
  };
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setErr(null);
    try {
      await fn();
    } catch (e) {
      setErr(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div
        style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}
        className="small muted"
      >
        <span>{t('provision.stepOf', { n: step, total: 5 })}</span>
        <span>{names[step]}</span>
      </div>
      <div className="steps" style={{ marginBottom: 24 }} aria-hidden="true">
        {[1, 2, 3, 4, 5].map((i) => (
          <span key={i} className={i <= step ? 'on' : ''} />
        ))}
      </div>
      <div className="card">
        <div className="card-b" style={{ padding: 32, display: 'grid', gap: 16 }} aria-live="polite">
          {step === 1 ? (
            <form
              style={{ display: 'grid', gap: 16 }}
              onSubmit={(e) => {
                e.preventDefault();
                run(async () => {
                  // An email domain already claimed by a company with SSO: offer to join it instead.
                  if (!sso) {
                    const d = await discoverSso(email);
                    if (d.sso && d.connectionId) {
                      setSso(d);
                      return;
                    }
                  }
                  await sendCode();
                  setStep(2);
                });
              }}
            >
              <div>
                <h1 className="h1" style={{ fontSize: 24, lineHeight: '32px' }}>
                  {t('auth.signup.title')}
                </h1>
                <p className="sub">{t('auth.signup.sub')}</p>
              </div>
              <div style={{ display: 'grid', gap: 8 }}>
                {(['google', 'microsoft'] as const).map((p) => (
                  <button
                    key={p}
                    type="button"
                    className={`btn ${want === p ? 'btn-primary' : 'btn-secondary'}`}
                    style={{ width: '100%' }}
                    aria-pressed={want === p}
                    disabled={busy}
                    onClick={() => void pickProvider(p)}
                  >
                    <Icon name="globe" />
                    {t(`auth.login.${p}`)}
                  </button>
                ))}
              </div>
              <div className="or-line small muted" aria-hidden="true">
                <span>{t('auth.signup.orEmail')}</span>
              </div>
              <div ref={emailBox}>
                <EmailField
                  value={email}
                  onChange={(v) => {
                    setEmail(v);
                    setSso(null);
                  }}
                  label={t('auth.workEmail')}
                  placeholder="minh@minhan.vn"
                />
              </div>
              {want && !email.includes('@') ? (
                <p className="small muted" style={{ margin: 0 }} role="status">
                  {t('auth.login.ssoPick', { provider: want === 'google' ? 'Google' : 'Microsoft' })}
                </p>
              ) : null}
              <label className="field">
                <span className="lbl">{t('auth.yourName')}</span>
                <input
                  className="input"
                  autoComplete="name"
                  required
                  maxLength={80}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={t('auth.yourNamePh')}
                />
              </label>
              <ErrorNote msg={err} />
              {sso?.connectionId ? (
                <div className="note" role="status" style={{ display: 'grid', gap: 10 }}>
                  <div>
                    <div style={{ fontWeight: 500 }}>{t('auth.signup.ssoExists', { org: sso.orgName ?? '' })}</div>
                    <div className="small muted">{t('auth.signup.ssoExistsD', { name: ssoLabel(sso) })}</div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-primary"
                    style={{ width: '100%' }}
                    onClick={() => sso.connectionId && startSso(sso.connectionId, locale, email)}
                  >
                    {t('auth.login.ssoGo', { provider: ssoLabel(sso) })}
                  </button>
                </div>
              ) : null}
              <button
                type="submit"
                className={`btn ${sso?.connectionId ? 'btn-ghost' : 'btn-primary'}`}
                style={{ width: '100%' }}
                disabled={busy || !email.includes('@') || !name.trim()}
              >
                {busy ? <span className="spin" aria-hidden="true" /> : null}
                {sso?.connectionId ? t('auth.signup.ssoAnyway') : t('auth.continueEmail')}
              </button>
              <p className="xs muted" style={{ margin: 0 }}>
                {t('auth.terms')}
              </p>
            </form>
          ) : step === 2 ? (
            <form
              style={{ display: 'grid', gap: 16 }}
              onSubmit={(e) => {
                e.preventDefault();
                if (code.length !== 6) return;
                setBusy(true);
                setErr(null);
                post<{ needsMfaSetup?: boolean }>('/auth/verify', { email: email.trim(), code, name: name.trim() })
                  .then(() => setStep(3))
                  .catch((er) => {
                    setErr(codeError(er, errMsg, t));
                    setCode('');
                  })
                  .finally(() => setBusy(false));
              }}
            >
              <div>
                <h1 className="h1" style={{ fontSize: 24, lineHeight: '32px' }}>
                  {t('auth.code.title')}
                </h1>
                <p className="sub">{t('auth.code.sub', { email: email.trim() })}</p>
              </div>
              <OtpField value={code} onChange={setCode} label={t('auth.code.label')} />
              <ErrorNote msg={err} />
              <button
                type="submit"
                className="btn btn-primary"
                style={{ width: '100%' }}
                disabled={busy || code.length !== 6}
              >
                {busy ? <span className="spin" aria-hidden="true" /> : null}
                {t('auth.code.verify')}
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                style={{ width: '100%' }}
                disabled={busy}
                onClick={() =>
                  run(async () => {
                    await sendCode();
                    setResent(true);
                  })
                }
              >
                {resent ? t('auth.code.resent') : t('auth.code.resend')}
              </button>
            </form>
          ) : step === 3 ? (
            <MfaSetup onDone={() => setStep(4)} />
          ) : step === 4 ? (
            <form
              style={{ display: 'grid', gap: 16 }}
              onSubmit={(e) => {
                e.preventDefault();
                run(async () => {
                  const org = await post<{ id: string; name: string }>('/orgs', {
                    name: orgName.trim(),
                    slug: slug || slugify(orgName),
                    locale,
                  });
                  await post('/orgs/switch', { orgId: org.id }).catch(() => {});
                  setCreated(org.name ?? orgName.trim());
                  setStep(5);
                });
              }}
            >
              <div>
                <h1 className="h1" style={{ fontSize: 24, lineHeight: '32px' }}>
                  {t('auth.org.title')}
                </h1>
                <p className="sub">{t('auth.org.sub')}</p>
              </div>
              <label className="field">
                <span className="lbl">{t('auth.org.name')}</span>
                <input
                  className="input"
                  required
                  maxLength={60}
                  value={orgName}
                  onChange={(e) => {
                    setOrgName(e.target.value);
                    if (!slugTouched) setSlug(slugify(e.target.value));
                  }}
                  placeholder={t('auth.org.namePh')}
                  // biome-ignore lint/a11y/noAutofocus: first field of the step
                  autoFocus
                />
              </label>
              <label className="field">
                <span className="lbl">{t('auth.org.slug')}</span>
                <div
                  style={{ display: 'flex', borderRadius: 'var(--r-sm)', boxShadow: 'var(--line)', overflow: 'hidden' }}
                >
                  <input
                    className="input"
                    required
                    maxLength={40}
                    pattern="[a-z0-9-]{2,40}"
                    value={slug}
                    onChange={(e) => {
                      setSlugTouched(true);
                      setSlug(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ''));
                    }}
                    style={{ boxShadow: 'none', borderRadius: 0 }}
                    aria-describedby="slug-help"
                  />
                  <span
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      padding: '0 10px',
                      background: 'var(--bg2)',
                      color: 'var(--g900)',
                      borderLeft: '1px solid var(--g400)',
                      fontSize: 13,
                      whiteSpace: 'nowrap',
                    }}
                  >
                    .{hostSuffix}
                  </span>
                </div>
                <span className="help" id="slug-help">
                  {t('auth.org.slugHelp')}
                </span>
              </label>
              <label className="field">
                <span className="lbl">{t('auth.org.size')}</span>
                <select className="input" value={size} onChange={(e) => setSize(e.target.value)}>
                  {['1-10', '11-50', '51-200', '200+'].map((v) => (
                    <option key={v} value={v}>
                      {t('auth.org.sizeOpt', { range: v })}
                    </option>
                  ))}
                </select>
                <span className="help">{t('auth.org.sizeHelp')}</span>
              </label>
              <ErrorNote msg={err} />
              <button
                type="submit"
                className="btn btn-primary"
                style={{ width: '100%' }}
                disabled={busy || !orgName.trim() || slug.length < 2}
              >
                {busy ? <span className="spin" aria-hidden="true" /> : null}
                {t('auth.org.create')}
              </button>
            </form>
          ) : (
            <>
              <div style={{ display: 'grid', gap: 8, justifyItems: 'start' }}>
                <span className="otile lg" style={{ color: 'var(--green-t)' }}>
                  <Icon name="check" size={22} />
                </span>
                <h1 className="h1" style={{ fontSize: 24, lineHeight: '32px' }}>
                  {t('auth.done.title', { name: created ?? orgName })}
                </h1>
                <p className="sub" style={{ margin: 0 }}>
                  {t('auth.done.sub')}
                </p>
              </div>
              <a href={`/${locale}/app/hosts?connect=1`} className="btn btn-primary" style={{ width: '100%' }}>
                {t('hosts.connect')}
                <Icon name="arrow" />
              </a>
              <a href={`/${locale}/app`} className="btn btn-ghost" style={{ width: '100%' }}>
                {t('auth.done.later')}
              </a>
            </>
          )}
        </div>
      </div>
      {step === 1 ? (
        <p className="small muted" style={{ textAlign: 'center', marginTop: 20 }}>
          {t('auth.haveAccount')}{' '}
          <Link href={`/${locale}/login`} className="link">
            {t('landing.login')}
          </Link>
        </p>
      ) : null}
    </>
  );
}
