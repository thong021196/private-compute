'use client';

import { useEffect, useState } from 'react';
import { post } from '@/lib/client-api';
import { Icon } from '../Icon';
import { useT } from '../i18n/I18nProvider';
import { useApiError } from '../ui/useApiError';
import {
  codeError,
  EmailField,
  ErrorNote,
  getMe,
  isWebAuthnCancel,
  OtpField,
  RecoveryCodes,
  registerPasskey,
  TotpSetup,
  usePasskeySupport,
} from './AuthParts';

type Phase = 'start' | 'email' | 'code' | 'mfaSetup' | 'totpSetup' | 'codes' | 'mfaVerify' | 'accepting' | 'done';

/** Invitation: sign in (email code) → two-step setup or check → accept → open the computer. */
export interface InvitePreview {
  orgName: string;
  inviterName: string | null;
  email: string;
  status: string;
  expiresAt: string;
}

export function InviteFlow({ token, preview }: { token: string; preview: InvitePreview | null }) {
  const { t, locale, fmt } = useT();
  const errMsg = useApiError();
  const [phase, setPhase] = useState<Phase>('start');
  const passkeys = usePasskeySupport();
  const [email, setEmail] = useState(preview?.email ?? '');
  const [name, setName] = useState('');
  const [code, setCode] = useState('');
  const [codes, setCodes] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [signedIn, setSignedIn] = useState(false);

  useEffect(() => {
    getMe()
      .then((me) => {
        if (me.session?.mfaPassed) setSignedIn(true);
        if (!preview) setEmail(me.user.email);
      })
      .catch(() => {});
  }, [preview]);

  const accept = async () => {
    setPhase('accepting');
    setErr(null);
    try {
      await post('/invites/accept', { token });
      setPhase('done');
    } catch (e) {
      setErr(errMsg(e));
      setPhase('start');
    }
  };
  const step = phase === 'start' ? 0 : phase === 'email' || phase === 'code' ? 1 : phase === 'done' ? 3 : 2;
  const labels = [t('invite.stepSignIn'), t('invite.stepMfa'), t('invite.stepOpen')];

  return (
    <div style={{ display: 'flex', gap: 24, flexWrap: 'wrap', alignItems: 'flex-start' }}>
      <section className="card" aria-labelledby="inv-h" style={{ flex: '1 1 400px', minWidth: 0, overflow: 'hidden' }}>
        <div style={{ padding: '14px 20px', borderBottom: '1px solid var(--g400)', background: 'var(--bg2)' }}>
          <div className="small muted">{t('invite.from')}</div>
          {preview ? <div className="small muted">{t('invite.to', { email: preview.email })}</div> : null}
          <div id="inv-h" style={{ fontWeight: 600, marginTop: 6 }}>
            {preview
              ? preview.inviterName
                ? t('invite.subjectBy', { who: preview.inviterName, org: preview.orgName })
                : t('invite.subjectOrg', { org: preview.orgName })
              : t('invite.subject')}
          </div>
        </div>
        <div className="card-b" style={{ display: 'grid', gap: 16 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 600 }}>
            <span className="brand-mark" style={{ width: 24, height: 24 }}>
              <Icon name="logo" />
            </span>
            {t('meta.brand')}
          </div>
          <p style={{ margin: 0 }}>{t('invite.body')}</p>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 12,
              padding: '12px 14px',
              borderRadius: 'var(--r-md)',
              boxShadow: 'var(--line)',
            }}
          >
            <span className="otile">
              <Icon name="monitor" />
            </span>
            <div>
              <div style={{ fontWeight: 500 }}>{t('invite.machine')}</div>
              <div className="small muted">{t('invite.machineD')}</div>
            </div>
          </div>
          <p className="small muted" style={{ margin: 0 }}>
            {preview ? t('invite.whereUntil', { when: fmt.date(preview.expiresAt) }) : t('invite.where')}
          </p>
          {!preview ? (
            <div className="note warn">
              <Icon name="alert" />
              <span>{t('invite.invalid')}</span>
            </div>
          ) : preview.status !== 'pending' ? (
            <div className="note warn">
              <Icon name="alert" />
              <span>{preview.status === 'accepted' ? t('invite.used') : t('invite.expired')}</span>
            </div>
          ) : null}
          {phase === 'start' && preview?.status === 'pending' ? (
            <div>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => (signedIn ? accept() : setPhase('email'))}
              >
                {t('invite.accept')}
              </button>
            </div>
          ) : null}
          <p className="xs muted" style={{ margin: 0 }}>
            {t('invite.ignore')}
          </p>
        </div>
      </section>

      <section className="card" aria-label={t('invite.steps')} style={{ flex: '1 1 400px', minWidth: 0 }}>
        <div className="card-b" aria-live="polite">
          <div className="steps" aria-hidden="true">
            {[1, 2, 3].map((i) => (
              <span key={i} className={i <= step ? 'on' : ''} />
            ))}
          </div>
          <ol
            className="xs muted"
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              margin: '8px 0 0',
              padding: 0,
              listStyle: 'none',
            }}
          >
            {labels.map((l, i) => (
              <li key={l} aria-current={i + 1 === step ? 'step' : undefined}>
                {l}
              </li>
            ))}
          </ol>
          <div style={{ display: 'grid', gap: 12, marginTop: 24 }}>
            {phase === 'start' ? (
              <div className="empty" style={{ padding: '32px 8px' }}>
                <span className="otile lg">
                  <Icon name="mail" size={22} />
                </span>
                <div className="h2">{signedIn ? t('invite.readyT') : t('invite.startT')}</div>
                <div className="small muted">{signedIn ? t('invite.readyD', { email }) : t('invite.startD')}</div>
                <ErrorNote msg={err} />
              </div>
            ) : phase === 'email' ? (
              <form
                style={{ display: 'grid', gap: 12 }}
                onSubmit={async (e) => {
                  e.preventDefault();
                  setBusy(true);
                  setErr(null);
                  try {
                    await post('/auth/email-code', { email: email.trim(), purpose: 'signup' });
                    setPhase('code');
                  } catch (er) {
                    setErr(errMsg(er));
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                <h2 className="h2" style={{ fontSize: 20, lineHeight: '28px' }}>
                  {t('invite.signInT')}
                </h2>
                <p className="small muted" style={{ margin: 0 }}>
                  {t('invite.signInD')}
                </p>
                <EmailField value={email} onChange={setEmail} label={t('auth.workEmail')} />
                <label className="field">
                  <span className="lbl">{t('auth.yourName')}</span>
                  <input
                    className="input"
                    autoComplete="name"
                    maxLength={80}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder={t('auth.yourNamePh')}
                  />
                </label>
                <ErrorNote msg={err} />
                <button
                  type="submit"
                  className="btn btn-primary"
                  style={{ width: '100%' }}
                  disabled={busy || !email.includes('@')}
                >
                  {busy ? <span className="spin" aria-hidden="true" /> : null}
                  {t('invite.sendCode')}
                </button>
              </form>
            ) : phase === 'code' ? (
              <form
                style={{ display: 'grid', gap: 12 }}
                onSubmit={async (e) => {
                  e.preventDefault();
                  setBusy(true);
                  setErr(null);
                  try {
                    const r = await post<{ needsMfaSetup?: boolean }>('/auth/verify', {
                      email: email.trim(),
                      code,
                      name: name.trim() || undefined,
                    });
                    setCode('');
                    setPhase(r?.needsMfaSetup ? 'mfaSetup' : 'mfaVerify');
                  } catch (er) {
                    setErr(codeError(er, errMsg, t));
                    setCode('');
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                <p className="small muted" style={{ margin: 0 }}>
                  {t('auth.code.sub', { email: email.trim() })}
                </p>
                <OtpField value={code} onChange={setCode} label={t('auth.code.label')} />
                <ErrorNote msg={err} />
                <button
                  type="submit"
                  className="btn btn-primary"
                  style={{ width: '100%' }}
                  disabled={busy || code.length !== 6}
                >
                  {t('auth.code.verify')}
                </button>
              </form>
            ) : phase === 'mfaSetup' ? (
              <>
                <h2 className="h2" style={{ fontSize: 20, lineHeight: '28px' }}>
                  {t('invite.mfaT')}
                </h2>
                <p className="small muted" style={{ margin: 0 }}>
                  {t('invite.mfaD')}
                </p>
                {passkeys ? (
                  <button
                    type="button"
                    className="btn btn-primary"
                    style={{ width: '100%' }}
                    disabled={busy}
                    onClick={async () => {
                      setBusy(true);
                      setErr(null);
                      try {
                        setCodes(await registerPasskey());
                        setPhase('codes');
                      } catch (e) {
                        setErr(isWebAuthnCancel(e) ? t('auth.mfa.passkeyCancelled') : errMsg(e));
                      } finally {
                        setBusy(false);
                      }
                    }}
                  >
                    <Icon name="key" />
                    {t('invite.passkey')}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="btn btn-ghost"
                  style={{ width: '100%' }}
                  onClick={() => setPhase('totpSetup')}
                >
                  {t('auth.mfa.totp')}
                </button>
                <ErrorNote msg={err} />
              </>
            ) : phase === 'totpSetup' ? (
              <TotpSetup
                onBack={() => setPhase('mfaSetup')}
                onDone={(c) => {
                  setCodes(c);
                  setPhase('codes');
                }}
              />
            ) : phase === 'codes' ? (
              <RecoveryCodes codes={codes} onContinue={accept} />
            ) : phase === 'mfaVerify' ? (
              <form
                style={{ display: 'grid', gap: 12 }}
                onSubmit={async (e) => {
                  e.preventDefault();
                  setBusy(true);
                  setErr(null);
                  try {
                    await post('/auth/totp/verify', { code });
                    await accept();
                  } catch (er) {
                    setErr(codeError(er, errMsg, t));
                    setCode('');
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                <h2 className="h2" style={{ fontSize: 20, lineHeight: '28px' }}>
                  {t('invite.verifyT')}
                </h2>
                <OtpField value={code} onChange={setCode} label={t('auth.login.totpLabel')} />
                <ErrorNote msg={err} />
                <button
                  type="submit"
                  className="btn btn-primary"
                  style={{ width: '100%' }}
                  disabled={busy || code.length !== 6}
                >
                  {t('common.continue')}
                </button>
              </form>
            ) : phase === 'accepting' ? (
              <div className="empty">
                <span className="spin" aria-hidden="true" />
                <div className="small muted">{t('common.working')}</div>
              </div>
            ) : (
              <>
                <div className="note">
                  <Icon name="check" />
                  <span>{t('invite.doneNote')}</span>
                </div>
                <a href={`/${locale}/me`} className="btn btn-primary" style={{ width: '100%' }}>
                  {t('invite.openMine')}
                  <Icon name="arrow" />
                </a>
                <a href={`/${locale}/me#apps`} className="btn btn-secondary" style={{ width: '100%' }}>
                  {t('invite.getApp')}
                </a>
              </>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
