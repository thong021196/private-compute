'use client';

import { useEffect, useRef, useState } from 'react';
import { ApiError, get, post } from '@/lib/client-api';
import { Icon } from '../Icon';
import { useT } from '../i18n/I18nProvider';
import { CopyButton } from '../ui/CopyButton';
import { useApiError } from '../ui/useApiError';
import { useLatest } from '../ui/useLatest';

export interface MeResponse {
  user: { id: string; email: string; name: string; isOperator?: boolean };
  session?: { orgId: string | null; mfaPassed: boolean };
  mfa?: { totp: boolean; passkeys: number; recoveryCodesLeft?: number };
  org?: { id: string; name: string } | null;
  role?: 'owner' | 'admin' | 'support' | 'member' | null;
  orgs?: { id: string; name: string; role: string }[];
}

export const getMe = () => get<MeResponse>('/me');

/** Where to land after sign-in: `next` (same-origin path only) or the right home for the role. */
export async function landing(locale: string, next?: string | null): Promise<string> {
  if (next?.startsWith(`/${locale}/`) && !next.startsWith('//')) return next;
  try {
    const me = await getMe();
    if (me.user.isOperator && !me.session?.orgId) return `/${locale}/ops`;
    if (!me.session?.orgId && !me.orgs?.length) return `/${locale}/signup?step=org`;
    return me.role === 'member' ? `/${locale}/me` : `/${locale}/app`;
  } catch {
    return `/${locale}/app`;
  }
}

export function ErrorNote({ msg }: { msg: string | null }) {
  if (!msg) return null;
  return (
    <div className="note err" role="alert">
      <Icon name="alert" />
      <span>{msg}</span>
    </div>
  );
}

export function EmailField({
  value,
  onChange,
  label,
  placeholder,
}: {
  value: string;
  onChange: (v: string) => void;
  label: string;
  placeholder?: string;
}) {
  return (
    <label className="field">
      <span className="lbl">{label}</span>
      <input
        className="input"
        type="email"
        inputMode="email"
        autoComplete="username webauthn"
        required
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        // biome-ignore lint/a11y/noAutofocus: first field of a single-purpose auth card
        autoFocus
      />
    </label>
  );
}

export function OtpField({
  value,
  onChange,
  label,
  length = 6,
  autoComplete = 'one-time-code',
}: {
  value: string;
  onChange: (v: string) => void;
  label: string;
  length?: number;
  autoComplete?: string;
}) {
  return (
    <label className="field">
      <span className="lbl">{label}</span>
      <input
        className="input otp"
        inputMode={length === 6 ? 'numeric' : 'text'}
        autoComplete={autoComplete}
        pattern={length === 6 ? '[0-9]*' : undefined}
        // No limit for 6-digit codes: a pasted "123 456" must reach onChange whole, which keeps the digits.
        maxLength={length === 6 ? undefined : 24}
        value={value}
        onChange={(e) =>
          onChange(
            length === 6 ? e.target.value.replace(/\D/g, '').slice(0, 6) : e.target.value.toUpperCase().slice(0, 24),
          )
        }
        placeholder={length === 6 ? '000000' : 'XXXX-XXXX'}
        // biome-ignore lint/a11y/noAutofocus: focus the code box when the step appears
        autoFocus
      />
    </label>
  );
}

/** TOTP enrolment: QR (rendered locally with `qrcode`, loaded on demand), manual secret, confirm code. */
export function TotpSetup({ onDone, onBack }: { onDone: (recoveryCodes: string[]) => void; onBack?: () => void }) {
  const { t } = useT();
  const errMsg = useApiError();
  const errRef = useLatest(errMsg);
  const [setup, setSetup] = useState<{ secret: string; otpauthUrl: string } | null>(null);
  const [qr, setQr] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // One setup request per mount, even when React runs the effect twice (Strict Mode): a second request would
  // replace the pending secret on the server and the code typed for the first one would be refused.
  const request = useRef<Promise<{ secret: string; otpauthUrl: string }> | null>(null);
  useEffect(() => {
    let alive = true;
    request.current ??= post<{ secret: string; otpauthUrl: string }>('/auth/totp/setup');
    request.current
      .then(async (s) => {
        if (!alive) return;
        setSetup(s);
        const QR = await import('qrcode');
        const svg = await QR.toString(s.otpauthUrl, { type: 'svg', margin: 0, width: 168, errorCorrectionLevel: 'M' });
        if (alive) setQr(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`);
      })
      .catch((e) => alive && setErr(errRef.current(e)));
    return () => {
      alive = false;
    };
  }, [errRef]);
  return (
    <form
      style={{ display: 'grid', gap: 16 }}
      onSubmit={async (e) => {
        e.preventDefault();
        if (code.length !== 6) return;
        setBusy(true);
        setErr(null);
        try {
          const r = await post<{ recoveryCodes: string[] }>('/auth/totp/confirm', { code });
          onDone(r.recoveryCodes ?? []);
        } catch (er) {
          setErr(errMsg(er));
          setCode('');
        } finally {
          setBusy(false);
        }
      }}
    >
      <div>
        <h1 className="h1" style={{ fontSize: 24, lineHeight: '32px' }}>
          {t('auth.totp.title')}
        </h1>
        <p className="sub">{t('auth.totp.sub')}</p>
      </div>
      <div style={{ display: 'flex', gap: 16, alignItems: 'center', flexWrap: 'wrap' }}>
        <div className="qr">
          {qr ? (
            // biome-ignore lint/performance/noImgElement: locally generated data-URI QR, nothing to optimise
            <img src={qr} width={168} height={168} alt={t('auth.totp.qrAlt')} />
          ) : (
            <div className="skel" style={{ width: 168, height: 168 }} />
          )}
        </div>
        <div style={{ flex: '1 1 140px', minWidth: 0 }}>
          <div className="small muted">{t('auth.totp.manual')}</div>
          <div className="mono" style={{ wordBreak: 'break-all', marginTop: 4 }}>
            {setup?.secret.replace(/(.{4})/g, '$1 ').trim() ?? '…'}
          </div>
        </div>
      </div>
      <OtpField value={code} onChange={setCode} label={t('auth.totp.code')} />
      <ErrorNote msg={err} />
      <button
        type="submit"
        className="btn btn-primary"
        style={{ width: '100%' }}
        disabled={busy || code.length !== 6 || !setup}
      >
        {busy ? <span className="spin" aria-hidden="true" /> : null}
        {t('auth.totp.confirm')}
      </button>
      {onBack ? (
        <button type="button" className="btn btn-ghost" style={{ width: '100%' }} onClick={onBack}>
          {t('common.back')}
        </button>
      ) : null}
    </form>
  );
}

/** Registers a passkey via WebAuthn (browser library loaded on demand). */
export async function registerPasskey(): Promise<string[]> {
  const { startRegistration } = await import('@simplewebauthn/browser');
  const options = await post<Record<string, unknown>>('/auth/passkey/register/options');
  const optionsJSON = ((options as { options?: unknown }).options ?? options) as Parameters<
    typeof startRegistration
  >[0]['optionsJSON'];
  const response = await startRegistration({ optionsJSON });
  const r = await post<{ recoveryCodes?: string[] }>('/auth/passkey/register/verify', { response });
  return r.recoveryCodes ?? [];
}

/** Signs in with a passkey for `email`. Returns false when the account has no passkey. */
export async function loginWithPasskey(email: string): Promise<boolean> {
  const { startAuthentication } = await import('@simplewebauthn/browser');
  const options = await post<Record<string, unknown>>('/auth/passkey/login/options', { email });
  const optionsJSON = ((options as { options?: unknown }).options ?? options) as Parameters<
    typeof startAuthentication
  >[0]['optionsJSON'];
  const allow = (optionsJSON as { allowCredentials?: unknown[] }).allowCredentials;
  if (Array.isArray(allow) && allow.length === 0) return false;
  const response = await startAuthentication({ optionsJSON });
  await post('/auth/passkey/login/verify', { email, response });
  return true;
}

export const isWebAuthnCancel = (e: unknown) =>
  e instanceof Error &&
  (e.name === 'NotAllowedError' || e.name === 'AbortError' || /cancel|not allowed|timed out/i.test(e.message));

export const supportsPasskeys = () => typeof window !== 'undefined' && typeof window.PublicKeyCredential === 'function';

/**
 * Passkey support, known only after hydration (the server can't tell), so server and first client render agree.
 * `null` until then: callers show passkey buttons only on `true`, and style as if supported meanwhile (most browsers).
 */
export function usePasskeySupport(): boolean | null {
  const [ok, setOk] = useState<boolean | null>(null);
  useEffect(() => setOk(supportsPasskeys()), []);
  return ok;
}

export function RecoveryCodes({ codes, onContinue }: { codes: string[]; onContinue: () => void }) {
  const { t } = useT();
  const [saved, setSaved] = useState(false);
  const text = codes.join('\n');
  return (
    <div style={{ display: 'grid', gap: 16 }}>
      <div>
        <h1 className="h1" style={{ fontSize: 24, lineHeight: '32px' }}>
          {t('auth.recovery.title')}
        </h1>
        <p className="sub">{t('auth.recovery.sub')}</p>
      </div>
      {codes.length ? (
        <div className="code codes">
          {codes.map((c) => (
            <span key={c}>{c}</span>
          ))}
        </div>
      ) : (
        <div className="note">
          <Icon name="info" />
          <span>{t('auth.recovery.none')}</span>
        </div>
      )}
      {codes.length ? (
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <CopyButton text={text} />
          <a
            className="btn btn-secondary btn-sm"
            href={`data:text/plain;charset=utf-8,${encodeURIComponent(text)}`}
            download="private-compute-recovery-codes.txt"
          >
            <Icon name="download" />
            {t('auth.recovery.download')}
          </a>
        </div>
      ) : null}
      {codes.length ? (
        <label className="check-li">
          <input type="checkbox" className="chk" checked={saved} onChange={(e) => setSaved(e.target.checked)} />
          {t('auth.recovery.saved')}
        </label>
      ) : null}
      <button
        type="button"
        className="btn btn-primary"
        style={{ width: '100%' }}
        disabled={codes.length > 0 && !saved}
        onClick={onContinue}
      >
        {t('common.continue')}
      </button>
    </div>
  );
}

export function codeError(e: unknown, errMsg: (e: unknown) => string, t: (k: 'auth.code.wrong') => string) {
  // An expired or used-up code needs a new one, not another look at the inbox.
  if (e instanceof ApiError && (e.details?.reason === 'code_expired' || e.details?.reason === 'code_used'))
    return errMsg(e);
  if (e instanceof ApiError && (e.code === 'VALIDATION' || e.code === 'UNAUTHENTICATED')) return t('auth.code.wrong');
  return errMsg(e);
}

/**
 * Second-step setup (signup, invitation, first company sign-in): passkey or authenticator app, then recovery codes.
 * Calls `onDone` after the person confirms they kept the recovery codes.
 */
export function MfaSetup({ onDone, title, sub }: { onDone: () => void; title?: string; sub?: string }) {
  const { t } = useT();
  const errMsg = useApiError();
  const [mode, setMode] = useState<'choose' | 'totp' | 'codes'>('choose');
  const passkeys = usePasskeySupport();
  const [codes, setCodes] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  if (mode === 'totp')
    return (
      <TotpSetup
        onBack={() => setMode('choose')}
        onDone={(c) => {
          setCodes(c);
          setMode('codes');
        }}
      />
    );
  if (mode === 'codes') return <RecoveryCodes codes={codes} onContinue={onDone} />;
  return (
    <>
      <div>
        <h1 className="h1" style={{ fontSize: 24, lineHeight: '32px' }}>
          {title ?? t('auth.mfa.title')}
        </h1>
        <p className="sub">{sub ?? t('auth.mfa.sub')}</p>
      </div>
      {passkeys === true ? (
        <button
          type="button"
          className="btn btn-primary"
          style={{ width: '100%' }}
          disabled={busy}
          onClick={() => {
            setBusy(true);
            setErr(null);
            registerPasskey()
              .then((c) => {
                setCodes(c);
                setMode('codes');
              })
              .catch((e) => setErr(isWebAuthnCancel(e) ? t('auth.mfa.passkeyCancelled') : errMsg(e)))
              .finally(() => setBusy(false));
          }}
        >
          {busy ? <span className="spin" aria-hidden="true" /> : <Icon name="key" />}
          {t('auth.mfa.passkey')}
        </button>
      ) : null}
      <button
        type="button"
        className={`btn ${passkeys === false ? 'btn-primary' : 'btn-secondary'}`}
        style={{ width: '100%' }}
        onClick={() => setMode('totp')}
      >
        {t('auth.mfa.totp')}
      </button>
      <ErrorNote msg={err} />
      <div className="note">
        <Icon name="info" />
        <span>{t('auth.mfa.note')}</span>
      </div>
    </>
  );
}

export interface SsoDiscovery {
  sso: boolean;
  connectionId?: string;
  provider?: 'google' | 'microsoft' | 'oidc';
  name?: string;
  orgName?: string;
}

/** Which company sign-in handles this email (never throws: discovery problems mean "no SSO"). */
export async function discoverSso(email: string): Promise<SsoDiscovery> {
  try {
    return await post<SsoDiscovery>('/auth/sso/discover', { email: email.trim() });
  } catch {
    return { sso: false };
  }
}

/** Starts company sign-in. A navigation, not a form: CSP form-action blocks cross-origin redirects after a submit. */
export function startSso(connectionId: string, locale: string, email?: string) {
  const q = new URLSearchParams({ connection: connectionId, locale });
  if (email?.includes('@')) q.set('email', email.trim());
  window.location.assign(`/api/v1/auth/sso/start?${q.toString()}`);
}

/** Button label for a discovered connection: "Google", "Microsoft", or the connection's own name. */
export function ssoLabel(d: SsoDiscovery): string {
  if (d.provider === 'google') return 'Google';
  if (d.provider === 'microsoft') return 'Microsoft';
  return d.name ?? '';
}
