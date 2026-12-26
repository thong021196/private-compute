'use client';

import { useRef, useState } from 'react';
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
  isWebAuthnCancel,
  landing,
  loginWithPasskey,
  MfaSetup,
  OtpField,
  type SsoDiscovery,
  ssoLabel,
  startSso,
  supportsPasskeys,
  usePasskeySupport,
} from './AuthParts';

type Step = 'email' | 'sso' | 'passkey' | 'code' | 'totp' | 'recovery' | 'setup';
type Second = 'totp' | 'recovery';
type Want = 'google' | 'microsoft' | null;

/**
 * Sign in: email → company sign-in (SSO) when the domain has one, else passkey, or email code → authenticator
 * code / recovery code. `mfa` resumes after company sign-in: `verify` asks for the second step, `setup` sets it up.
 */
export function LoginFlow({
  next,
  mfa,
  ssoError,
}: {
  next: string | null;
  mfa: 'verify' | 'setup' | null;
  ssoError: string | null;
}) {
  const { t, td, locale } = useT();
  const errMsg = useApiError();
  const [step, setStep] = useState<Step>(mfa === 'setup' ? 'setup' : mfa === 'verify' ? 'totp' : 'email');
  const [second, setSecond] = useState<Second>('totp');
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(
    ssoError
      ? `${t('auth.login.ssoError')}: ${td(`errors.reason.${ssoError}`, undefined, td('errors.reason.sso_failed'))}`
      : null,
  );
  const [want, setWant] = useState<Want>(null);
  const [found, setFound] = useState<SsoDiscovery | null>(null);
  const emailBox = useRef<HTMLDivElement>(null);
  const passkeys = usePasskeySupport();

  const goSso = (d: SsoDiscovery) => {
    if (!d.connectionId) return;
    setBusy(true);
    startSso(d.connectionId, locale, email);
  };
  /** Email submitted: company sign-in first, then passkey or code. */
  const submitEmail = async (wanted: Want = want) => {
    setErr(null);
    setBusy(true);
    const d = await discoverSso(email);
    setBusy(false);
    if (d.sso && d.connectionId) {
      // The person asked for this provider: go straight there.
      if (wanted && d.provider === wanted) return goSso(d);
      setFound(d);
      setStep('sso');
      return;
    }
    if (wanted) {
      setErr(t('auth.login.ssoNone', { provider: wanted === 'google' ? 'Google' : 'Microsoft' }));
      setWant(null);
      return;
    }
    if (supportsPasskeys()) void tryPasskey();
    else void sendCode('totp');
  };
  /** After company sign-in, a passkey replaces the authenticator code (it is a full sign-in on its own). */
  const passkeyAfterSso = async () => {
    setErr(null);
    setBusy(true);
    try {
      const me = await getMe();
      if (await loginWithPasskey(me.user.email)) return finish();
    } catch (e) {
      setErr(isWebAuthnCancel(e) ? t('auth.login.passkeyCancelled') : errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  const finish = async () => {
    window.location.assign(await landing(locale, next));
  };
  const sendCode = async (then: Second) => {
    setSecond(then);
    setBusy(true);
    setErr(null);
    try {
      await post('/auth/email-code', { email: email.trim(), purpose: 'login' });
      setCode('');
      setStep('code');
    } catch (e) {
      setErr(errMsg(e));
      setStep((s) => (s === 'passkey' ? 'email' : s));
    } finally {
      setBusy(false);
    }
  };
  const tryPasskey = async () => {
    setStep('passkey');
    setErr(null);
    setBusy(true);
    try {
      const ok = await loginWithPasskey(email.trim());
      if (ok) return finish();
      await sendCode('totp');
    } catch (e) {
      setErr(isWebAuthnCancel(e) ? t('auth.login.passkeyCancelled') : errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="card">
        <div className="card-b" style={{ padding: 32, display: 'grid', gap: 16 }} aria-live="polite">
          {step === 'setup' ? null : (
            <div>
              <h1 className="h1" style={{ fontSize: 24, lineHeight: '32px' }}>
                {t('auth.login.title')}
              </h1>
              <p className="sub">
                {step === 'totp' && mfa === 'verify' ? t('auth.login.mfaSub') : t('auth.login.sub')}
              </p>
            </div>
          )}
          {step === 'setup' ? (
            <MfaSetup onDone={finish} title={t('auth.login.setupTitle')} sub={t('auth.login.setupSub')} />
          ) : step === 'email' ? (
            <form
              style={{ display: 'grid', gap: 16 }}
              onSubmit={(e) => {
                e.preventDefault();
                if (!email.includes('@') || busy) return;
                void submitEmail();
              }}
            >
              <div style={{ display: 'grid', gap: 8 }}>
                {(['google', 'microsoft'] as const).map((p) => (
                  <button
                    key={p}
                    type="button"
                    className={`btn ${want === p ? 'btn-primary' : 'btn-secondary'}`}
                    style={{ width: '100%' }}
                    aria-pressed={want === p}
                    onClick={() => {
                      setWant(p);
                      setErr(null);
                      if (email.includes('@')) void submitEmail(p);
                      else emailBox.current?.querySelector('input')?.focus();
                    }}
                  >
                    <Icon name="globe" />
                    {t(`auth.login.${p}`)}
                  </button>
                ))}
              </div>
              <div className="or-line small muted" aria-hidden="true">
                <span>{t('auth.login.or')}</span>
              </div>
              <div ref={emailBox}>
                <EmailField value={email} onChange={setEmail} label={t('auth.email')} placeholder="minh@minhan.vn" />
              </div>
              {want ? (
                <p className="small muted" style={{ margin: 0 }} role="status">
                  {t('auth.login.ssoPick', { provider: want === 'google' ? 'Google' : 'Microsoft' })}
                </p>
              ) : null}
              <ErrorNote msg={err} />
              <button
                type="submit"
                className="btn btn-primary"
                style={{ width: '100%' }}
                disabled={busy || !email.includes('@')}
              >
                {busy ? <span className="spin" aria-hidden="true" /> : null}
                {t('common.continue')}
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                style={{ width: '100%' }}
                disabled={busy || !email.includes('@')}
                onClick={() => sendCode('totp')}
              >
                {t('auth.login.emailCode')}
              </button>
            </form>
          ) : step === 'sso' && found ? (
            <>
              <div className="note" style={{ display: 'grid', gap: 4 }}>
                <span style={{ fontWeight: 500 }}>
                  {t('auth.login.ssoFound', { org: found.orgName ?? '', name: found.name ?? '' })}
                </span>
                <span className="small muted">{t('auth.login.ssoFoundD', { provider: ssoLabel(found) })}</span>
              </div>
              <button
                type="button"
                className="btn btn-primary"
                style={{ width: '100%' }}
                disabled={busy}
                onClick={() => goSso(found)}
              >
                {busy ? <span className="spin" aria-hidden="true" /> : null}
                {busy
                  ? t('auth.login.ssoRedirecting', { provider: ssoLabel(found) })
                  : t('auth.login.ssoGo', { provider: ssoLabel(found) })}
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                style={{ width: '100%' }}
                disabled={busy}
                onClick={() => sendCode('totp')}
              >
                {t('auth.login.ssoOther')}
              </button>
            </>
          ) : step === 'passkey' ? (
            <>
              <div className="note">
                {busy ? <span className="spin" aria-hidden="true" /> : <Icon name="key" />}
                <span>{t('auth.login.passkeyAsk')}</span>
              </div>
              <ErrorNote msg={err} />
              {!busy ? (
                <button type="button" className="btn btn-primary" style={{ width: '100%' }} onClick={tryPasskey}>
                  <Icon name="key" />
                  {t('auth.login.passkeyRetry')}
                </button>
              ) : null}
              <button
                type="button"
                className="btn btn-ghost"
                style={{ width: '100%' }}
                disabled={busy}
                onClick={() => sendCode('totp')}
              >
                {t('auth.login.useTotp')}
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                style={{ width: '100%' }}
                disabled={busy}
                onClick={() => sendCode('recovery')}
              >
                {t('auth.login.useRecovery')}
              </button>
            </>
          ) : step === 'code' ? (
            <form
              style={{ display: 'grid', gap: 16 }}
              onSubmit={(e) => {
                e.preventDefault();
                if (code.length !== 6) return;
                setBusy(true);
                setErr(null);
                post<{ needsMfaSetup?: boolean }>('/auth/verify', { email: email.trim(), code })
                  .then((r) => {
                    if (r?.needsMfaSetup) window.location.assign(`/${locale}/signup?step=org`);
                    else {
                      setCode('');
                      setStep(second);
                    }
                  })
                  .catch((er) => {
                    setErr(codeError(er, errMsg, t));
                    setCode('');
                  })
                  .finally(() => setBusy(false));
              }}
            >
              <p className="small muted" style={{ margin: 0 }}>
                {t('auth.login.codeSub', { email: email.trim() })}
              </p>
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
                onClick={() => sendCode(second)}
              >
                {t('auth.code.resend')}
              </button>
            </form>
          ) : (
            <form
              style={{ display: 'grid', gap: 16 }}
              onSubmit={(e) => {
                e.preventDefault();
                setBusy(true);
                setErr(null);
                post(step === 'totp' ? '/auth/totp/verify' : '/auth/recovery', { code: code.trim() })
                  .then(finish)
                  .catch((er) => {
                    setErr(codeError(er, errMsg, t));
                    setCode('');
                    setBusy(false);
                  });
              }}
            >
              <OtpField
                value={code}
                onChange={setCode}
                label={step === 'totp' ? t('auth.login.totpLabel') : t('auth.login.recoveryLabel')}
                length={step === 'totp' ? 6 : 12}
                autoComplete={step === 'totp' ? 'one-time-code' : 'off'}
              />
              <ErrorNote msg={err} />
              <button
                type="submit"
                className="btn btn-primary"
                style={{ width: '100%' }}
                disabled={busy || (step === 'totp' ? code.length !== 6 : code.trim().length < 6)}
              >
                {busy ? <span className="spin" aria-hidden="true" /> : null}
                {t('auth.login.signIn')}
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                style={{ width: '100%' }}
                onClick={() => {
                  setCode('');
                  setErr(null);
                  setStep(step === 'totp' ? 'recovery' : 'totp');
                }}
              >
                {step === 'totp' ? t('auth.login.useRecovery') : t('auth.login.useTotp')}
              </button>
              {mfa === 'verify' && passkeys ? (
                <button
                  type="button"
                  className="btn btn-ghost"
                  style={{ width: '100%' }}
                  disabled={busy}
                  onClick={passkeyAfterSso}
                >
                  <Icon name="key" />
                  {t('auth.login.usePasskey')}
                </button>
              ) : null}
            </form>
          )}
        </div>
      </div>
      <p className="small muted" style={{ textAlign: 'center', marginTop: 20 }}>
        {t('auth.noOrg')}{' '}
        <Link href={`/${locale}/signup`} className="link">
          {t('auth.createNew')}
        </Link>
      </p>
    </>
  );
}
