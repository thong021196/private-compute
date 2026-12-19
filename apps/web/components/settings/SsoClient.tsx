'use client';

import type { ScimConfigDto, SsoConnectionDto, SsoDomainDto, SsoProvider, SsoTestResult } from '@pc/core';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { del, patch, post } from '@/lib/client-api';
import { Icon, type IconName } from '../Icon';
import { useT } from '../i18n/I18nProvider';
import { CopyButton } from '../ui/CopyButton';
import { Modal } from '../ui/Modal';
import { useToast } from '../ui/Toast';
import { useApiError } from '../ui/useApiError';

const PROVIDERS: { id: SsoProvider; icon: IconName }[] = [
  { id: 'google', icon: 'globe' },
  { id: 'microsoft', icon: 'globe' },
  { id: 'oidc', icon: 'key' },
];

const splitDomains = (text: string) =>
  text
    .split(/[\s,;]+/)
    .map((x) => x.trim().toLowerCase().replace(/^@/, ''))
    .filter(Boolean);

/** Settings › Security: company sign-in connections (Google Workspace, Microsoft Entra ID, generic OIDC). */
export function SsoSettings({
  connections,
  redirectUri,
  canEdit,
}: {
  connections: SsoConnectionDto[];
  redirectUri: string;
  canEdit: boolean;
}) {
  const { t, td, fmt } = useT();
  const router = useRouter();
  const toast = useToast();
  const errMsg = useApiError();
  const [wizard, setWizard] = useState<null | { provider: SsoProvider; existing?: SsoConnectionDto; step?: number }>(
    null,
  );
  const [removing, setRemoving] = useState<SsoConnectionDto | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const act = async (key: string, fn: () => Promise<void>) => {
    setBusy(key);
    try {
      await fn();
      router.refresh();
    } catch (e) {
      toast({ message: errMsg(e), tone: 'err' });
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="card" aria-labelledby="sso-h">
      <div className="card-h">
        <div>
          <h2 id="sso-h" className="h2">
            {t('settings.sso.title')}
          </h2>
          <div className="small muted">{t('settings.sso.sub')}</div>
        </div>
      </div>
      <div className="list">
        {connections.map((c) => {
          const tested =
            c.lastTestOk === null
              ? { tone: 'gray', label: t('settings.sso.untested') }
              : c.lastTestOk
                ? { tone: 'green', label: t('settings.sso.testOk') }
                : { tone: 'red', label: t('settings.sso.testFail') };
          return (
            <div key={c.id} className="li" style={{ alignItems: 'flex-start', flexWrap: 'wrap' }}>
              <span className="otile">
                <Icon name={c.provider === 'oidc' ? 'key' : 'globe'} />
              </span>
              <div style={{ flex: '1 1 260px', minWidth: 0, display: 'grid', gap: 4 }}>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                  <span style={{ fontWeight: 500 }}>{c.name}</span>
                  <span className={`badge ${c.enabled ? 'b-green' : 'b-line'}`}>
                    {c.enabled ? t('settings.sso.on') : t('settings.sso.off')}
                  </span>
                </div>
                <div className="small muted">
                  {t(`settings.sso.${c.provider}`)} ·{' '}
                  <span className="st">
                    <span className={`dot d-${tested.tone}`} aria-hidden="true" />
                    {tested.label}
                  </span>{' '}
                  ·{' '}
                  {c.lastLoginAt
                    ? t('settings.sso.lastLogin', { when: fmt.cal(c.lastLoginAt) })
                    : t('settings.sso.neverLogin')}
                </div>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 2 }}>
                  {c.domains.map((d) => (
                    <button
                      key={d.domain}
                      type="button"
                      className={`badge ${d.verified ? 'b-green' : 'b-amber'}`}
                      style={{ border: 0, cursor: canEdit && !d.verified ? 'pointer' : 'default' }}
                      disabled={!canEdit || d.verified}
                      onClick={() => setWizard({ provider: c.provider, existing: c, step: 4 })}
                      title={d.verified ? t('settings.sso.verified') : t('settings.sso.unverified')}
                    >
                      {d.verified ? <Icon name="check" size={12} /> : <Icon name="alert" size={12} />}
                      <span className="mono">{d.domain}</span>
                      <span className="sr-only">
                        {d.verified ? t('settings.sso.verified') : t('settings.sso.unverified')}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
              {canEdit ? (
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={busy !== null}
                    onClick={() =>
                      act(`test-${c.id}`, async () => {
                        const r = await post<SsoTestResult>(`/org/sso/${c.id}/test`);
                        if (r.ok) toast({ message: t('settings.sso.testedOk', { name: c.name }) });
                        else
                          toast({
                            message: `${t('settings.sso.checkFail', { name: c.name })} ${testError(td, r.error)}`,
                            tone: 'err',
                          });
                      })
                    }
                  >
                    {busy === `test-${c.id}` ? <span className="spin" aria-hidden="true" /> : null}
                    {t('settings.sso.test')}
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={busy !== null}
                    onClick={() => setWizard({ provider: c.provider, existing: c, step: 2 })}
                  >
                    {t('settings.sso.edit')}
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={busy !== null}
                    onClick={() =>
                      act(`toggle-${c.id}`, async () => {
                        await patch(`/org/sso/${c.id}`, { enabled: !c.enabled });
                        toast({ message: c.enabled ? t('settings.sso.turnedOff') : t('settings.sso.turnedOn') });
                      })
                    }
                  >
                    {c.enabled ? t('settings.sso.turnOff') : t('settings.sso.turnOn')}
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger-ghost btn-sm"
                    disabled={busy !== null}
                    onClick={() => setRemoving(c)}
                  >
                    {t('settings.sso.remove')}
                  </button>
                </div>
              ) : null}
            </div>
          );
        })}
        {canEdit
          ? PROVIDERS.map((p) => (
              <div className="li" key={p.id}>
                <span className="otile">
                  <Icon name={p.icon} />
                </span>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontWeight: 500 }}>{t(`settings.sso.${p.id}`)}</div>
                  <div className="small muted">{t(`settings.sso.${p.id}D`)}</div>
                </div>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => setWizard({ provider: p.id })}
                  aria-label={`${t('settings.sso.connect')} ${t(`settings.sso.${p.id}`)}`}
                >
                  {t('settings.sso.connect')}
                </button>
              </div>
            ))
          : null}
      </div>
      <div className="card-f">
        <span>{canEdit ? t('settings.sso.note') : t('settings.sso.noteReadOnly')}</span>
      </div>
      {wizard ? (
        <SsoWizard
          key={`${wizard.provider}-${wizard.existing?.id ?? 'new'}-${wizard.step ?? 1}`}
          provider={wizard.provider}
          existing={wizard.existing}
          startStep={wizard.step ?? 1}
          redirectUri={redirectUri}
          onClose={() => {
            setWizard(null);
            router.refresh();
          }}
        />
      ) : null}
      <Modal
        open={removing !== null}
        onClose={() => (busy ? undefined : setRemoving(null))}
        role="alertdialog"
        maxWidth={480}
        title={t('settings.sso.removeT', { name: removing?.name ?? '' })}
        footer={
          <>
            <button type="button" className="btn btn-ghost" onClick={() => setRemoving(null)} disabled={busy !== null}>
              {t('common.cancel')}
            </button>
            <button
              type="button"
              className="btn btn-danger"
              disabled={busy !== null}
              onClick={() => {
                const c = removing;
                if (!c) return;
                act('remove', async () => {
                  await del(`/org/sso/${c.id}`);
                  toast({ message: t('settings.sso.removed', { name: c.name }) });
                  setRemoving(null);
                });
              }}
            >
              {t('settings.sso.remove')}
            </button>
          </>
        }
      >
        <ul className="small" style={{ margin: 0, paddingLeft: 18, display: 'grid', gap: 6 }}>
          <li>{t('settings.sso.remove1', { name: removing?.name ?? '' })}</li>
          <li>{t('settings.sso.remove2')}</li>
          <li>{t('settings.sso.remove3')}</li>
        </ul>
      </Modal>
    </section>
  );
}

type TdFn = ReturnType<typeof useT>['td'];
/** Why a connection check failed, in plain words (OIDC reasons map to errors.reason.sso_<reason>). */
function testError(td: TdFn, error: string | undefined): string {
  if (!error) return td('settings.sso.err.unknown');
  return td(
    `errors.reason.sso_${error}`,
    undefined,
    td(`settings.sso.err.${error}`, undefined, td('settings.sso.err.unknown')),
  );
}

/**
 * Connect / edit wizard: 1 register the app at the provider (redirect URI), 2 paste the details, 3 check the
 * connection (and turn it on), 4 verify the email domains with a DNS TXT record.
 */
function SsoWizard({
  provider,
  existing,
  startStep,
  redirectUri,
  onClose,
}: {
  provider: SsoProvider;
  existing?: SsoConnectionDto;
  startStep: number;
  redirectUri: string;
  onClose: () => void;
}) {
  const { t, td } = useT();
  const toast = useToast();
  const errMsg = useApiError();
  const [step, setStep] = useState(startStep);
  const [conn, setConn] = useState<SsoConnectionDto | null>(existing ?? null);
  const [name, setName] = useState(existing?.name ?? (provider === 'oidc' ? '' : t(`settings.sso.${provider}`)));
  const [issuer, setIssuer] = useState(existing?.issuer ?? '');
  const [tenantId, setTenantId] = useState(existing?.tenantId ?? '');
  const [clientId, setClientId] = useState(existing?.clientId ?? '');
  const [secret, setSecret] = useState('');
  const [domains, setDomains] = useState((existing?.allowedDomains ?? []).join('\n'));
  const [jit, setJit] = useState(existing?.jitProvision ?? false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [test, setTest] = useState<SsoTestResult | null>(null);
  const [domainState, setDomainState] = useState<SsoDomainDto[]>(existing?.domains ?? []);
  const [domainErr, setDomainErr] = useState<Record<string, string>>({});
  const tested = useRef(false);
  const providerName = t(`settings.sso.${provider}`);
  const label = conn?.name ?? name;

  const runTest = async (id: string) => {
    setBusy(true);
    setTest(null);
    try {
      setTest(await post<SsoTestResult>(`/org/sso/${id}/test`));
    } catch (e) {
      setTest({ ok: false });
      setErr(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  // Step 3 checks the connection as soon as it opens.
  useEffect(() => {
    if (step === 3 && conn && !tested.current) {
      tested.current = true;
      void runTest(conn.id);
    }
  });

  const save = async () => {
    setBusy(true);
    setErr(null);
    const body = {
      name: name.trim() || providerName,
      clientId: clientId.trim(),
      allowedDomains: splitDomains(domains),
      jitProvision: jit,
      ...(provider === 'oidc' ? { issuer: issuer.trim() } : {}),
      ...(provider === 'microsoft' ? { tenantId: tenantId.trim() } : {}),
      ...(secret ? { clientSecret: secret } : {}),
    };
    try {
      const saved = conn
        ? await patch<SsoConnectionDto>(`/org/sso/${conn.id}`, body)
        : await post<SsoConnectionDto>('/org/sso', { provider, ...body, clientSecret: secret, enabled: false });
      setConn(saved);
      setDomainState(saved.domains);
      setSecret('');
      tested.current = false;
      setStep(3);
    } catch (e) {
      setErr(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  const enable = async () => {
    if (!conn) return;
    setBusy(true);
    try {
      const saved = await patch<SsoConnectionDto>(`/org/sso/${conn.id}`, { enabled: true });
      setConn(saved);
      toast({ message: t('settings.sso.turnedOn') });
      setStep(4);
    } catch (e) {
      setErr(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  const verify = async (domain: string) => {
    if (!conn) return;
    setDomainErr((m) => ({ ...m, [domain]: '' }));
    try {
      const d = await post<SsoDomainDto>(`/org/sso/${conn.id}/verify-domain`, { domain });
      setDomainState((list) => list.map((x) => (x.domain === domain ? d : x)));
      if (d.verified) toast({ message: t('settings.sso.dnsOk', { domain }) });
    } catch (e) {
      setDomainErr((m) => ({ ...m, [domain]: errMsg(e) }));
    }
  };

  const steps = [t('settings.sso.s1'), t('settings.sso.s2'), t('settings.sso.s3'), t('settings.sso.s4')];
  const needSecret = !conn?.clientSecretSet;
  const formOk =
    clientId.trim() &&
    name.trim() &&
    splitDomains(domains).length > 0 &&
    (!needSecret || secret) &&
    (provider !== 'oidc' || issuer.trim()) &&
    (provider !== 'microsoft' || tenantId.trim());
  const instructions =
    provider === 'google'
      ? (['g1', 'g2', 'g3', 'g4'] as const)
      : provider === 'microsoft'
        ? (['m1', 'm2', 'm3', 'm4'] as const)
        : (['o1', 'o2', 'o3'] as const);

  return (
    <Modal
      open
      onClose={busy ? () => undefined : onClose}
      wide
      eyebrow={
        existing ? t('settings.sso.editT', { name: existing.name }) : t('settings.sso.wizT', { provider: providerName })
      }
      title={steps[step - 1]}
      steps={{ total: 4, current: step }}
      footer={
        step === 1 ? (
          <>
            <button type="button" className="btn btn-ghost" onClick={onClose}>
              {t('common.cancel')}
            </button>
            <button type="button" className="btn btn-primary" onClick={() => setStep(2)}>
              {t('common.continue')}
            </button>
          </>
        ) : step === 2 ? (
          <>
            <button type="button" className="btn btn-ghost" onClick={() => (existing ? onClose() : setStep(1))}>
              {existing ? t('common.cancel') : t('common.back')}
            </button>
            <button type="button" className="btn btn-primary" disabled={busy || !formOk} onClick={save}>
              {busy ? <span className="spin" aria-hidden="true" /> : null}
              {t('settings.sso.create')}
            </button>
          </>
        ) : step === 3 ? (
          <>
            <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => setStep(2)}>
              {t('settings.sso.fixDetails')}
            </button>
            {test?.ok ? (
              conn?.enabled ? (
                <button type="button" className="btn btn-primary" onClick={() => setStep(4)}>
                  {t('common.continue')}
                </button>
              ) : (
                <button type="button" className="btn btn-primary" disabled={busy} onClick={enable}>
                  {t('settings.sso.enableNow')}
                </button>
              )
            ) : (
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy || !conn}
                onClick={() => conn && runTest(conn.id)}
              >
                {t('settings.sso.retry')}
              </button>
            )}
          </>
        ) : (
          <>
            <span className="small muted">{t('settings.sso.dnsLater')}</span>
            <button type="button" className="btn btn-primary" onClick={onClose}>
              {t('settings.sso.done')}
            </button>
          </>
        )
      }
    >
      {step === 1 ? (
        <div style={{ display: 'grid', gap: 16 }}>
          <ol className="small" style={{ margin: 0, paddingLeft: 18, display: 'grid', gap: 6 }}>
            {instructions.map((k) => (
              <li key={k}>{t(`settings.sso.${k}`)}</li>
            ))}
          </ol>
          <div className="field">
            <span className="lbl">{t('settings.sso.redirect')}</span>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <code className="code" style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere', padding: '8px 12px' }}>
                {redirectUri}
              </code>
              <CopyButton text={redirectUri} />
            </div>
            <span className="help">{t('settings.sso.redirectHelp')}</span>
          </div>
        </div>
      ) : step === 2 ? (
        <form
          style={{ display: 'grid', gap: 14 }}
          onSubmit={(e) => {
            e.preventDefault();
            if (formOk && !busy) void save();
          }}
        >
          <label className="field">
            <span className="lbl">{t('settings.sso.name')}</span>
            <input
              className="input"
              required
              value={name}
              maxLength={200}
              placeholder={provider === 'oidc' ? 'Okta' : undefined}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          {provider === 'oidc' ? (
            <label className="field">
              <span className="lbl">{t('settings.sso.issuer')}</span>
              <input
                className="input mono"
                type="url"
                inputMode="url"
                required
                value={issuer}
                placeholder="https://your-company.okta.com"
                onChange={(e) => setIssuer(e.target.value)}
              />
              <span className="help">{t('settings.sso.issuerHelp')}</span>
            </label>
          ) : null}
          {provider === 'microsoft' ? (
            <label className="field">
              <span className="lbl">{t('settings.sso.tenant')}</span>
              <input
                className="input mono"
                required
                value={tenantId}
                placeholder="00000000-0000-0000-0000-000000000000"
                onChange={(e) => setTenantId(e.target.value)}
              />
            </label>
          ) : null}
          <label className="field">
            <span className="lbl">{t('settings.sso.clientId')}</span>
            <input
              className="input mono"
              required
              value={clientId}
              autoComplete="off"
              onChange={(e) => setClientId(e.target.value)}
            />
          </label>
          <label className="field">
            <span className="lbl">{t('settings.sso.clientSecret')}</span>
            <input
              className="input mono"
              type="password"
              autoComplete="new-password"
              required={needSecret}
              value={secret}
              placeholder={needSecret ? '' : '••••••••'}
              onChange={(e) => setSecret(e.target.value)}
            />
            <span className="help">{needSecret ? t('settings.sso.secretHelp') : t('settings.sso.secretKeep')}</span>
          </label>
          <label className="field">
            <span className="lbl">{t('settings.sso.allowed')}</span>
            <textarea
              className="input mono"
              rows={2}
              style={{ height: 'auto', padding: '8px 12px' }}
              value={domains}
              placeholder="minhan.vn"
              onChange={(e) => setDomains(e.target.value)}
            />
            <span className="help">{t('settings.sso.allowedHelp')}</span>
          </label>
          <label className="check-li" style={{ alignItems: 'flex-start' }}>
            <input type="checkbox" className="chk" checked={jit} onChange={(e) => setJit(e.target.checked)} />
            <span>
              <span style={{ fontWeight: 500, display: 'block' }}>{t('settings.sso.jit')}</span>
              <span className="small muted">{t('settings.sso.jitD')}</span>
            </span>
          </label>
          {err ? (
            <div className="note err" role="alert">
              <Icon name="alert" />
              <span>{err}</span>
            </div>
          ) : null}
          <button type="submit" hidden aria-hidden="true" tabIndex={-1} />
        </form>
      ) : step === 3 ? (
        <div style={{ display: 'grid', gap: 12 }} aria-live="polite">
          {busy || !test ? (
            <div className="note">
              <span className="spin" aria-hidden="true" />
              <span>{t('settings.sso.checking', { name: label })}</span>
            </div>
          ) : test.ok ? (
            <>
              <div className="note" style={{ color: 'var(--green-t)' }}>
                <Icon name="check" />
                <span>{t('settings.sso.checkOk', { name: label })}</span>
              </div>
              {!conn?.enabled ? <p className="small muted">{t('settings.sso.enableD', { name: label })}</p> : null}
            </>
          ) : (
            <div className="note err" role="alert">
              <Icon name="alert" />
              <span>
                {t('settings.sso.checkFail', { name: label })} {err ?? testError(td, test.error)}
              </span>
            </div>
          )}
        </div>
      ) : (
        <div style={{ display: 'grid', gap: 14 }}>
          <div>
            <div style={{ fontWeight: 500 }}>{t('settings.sso.dnsT')}</div>
            <p className="small muted" style={{ margin: '4px 0 0' }}>
              {t('settings.sso.dnsD')}
            </p>
          </div>
          {domainState.map((d) => (
            <div key={d.domain} className="card" style={{ boxShadow: 'var(--line)' }}>
              <section className="card-b" style={{ display: 'grid', gap: 10, padding: 16 }} aria-label={d.domain}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                  <span className="mono" style={{ fontWeight: 500 }}>
                    {d.domain}
                  </span>
                  {d.verified ? (
                    <span className="badge b-green">
                      <Icon name="check" size={12} />
                      {t('settings.sso.verified')}
                    </span>
                  ) : (
                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => verify(d.domain)}>
                      {t('settings.sso.dnsCheck')}
                    </button>
                  )}
                </div>
                {d.verified ? null : (
                  <dl className="kv" style={{ margin: 0 }}>
                    <dt>{t('settings.sso.dnsName')}</dt>
                    <dd style={{ display: 'flex', gap: 8, alignItems: 'center', minWidth: 0 }}>
                      <code className="mono small" style={{ overflowWrap: 'anywhere', flex: 1 }}>
                        {d.txtName}
                      </code>
                      <CopyButton text={d.txtName} />
                    </dd>
                    <dt>{t('settings.sso.dnsValue')}</dt>
                    <dd style={{ display: 'flex', gap: 8, alignItems: 'center', minWidth: 0 }}>
                      <code className="mono small" style={{ overflowWrap: 'anywhere', flex: 1 }}>
                        {d.txtValue}
                      </code>
                      <CopyButton text={d.txtValue} />
                    </dd>
                  </dl>
                )}
                {domainErr[d.domain] ? (
                  <div className="small" role="alert" style={{ color: 'var(--red-t)' }}>
                    {domainErr[d.domain]}
                  </div>
                ) : null}
              </section>
            </div>
          ))}
        </div>
      )}
    </Modal>
  );
}

/** Settings › Security: SCIM directory sync (needs an enabled SSO connection). The token is shown once. */
export function ScimCard({ config, canEdit }: { config: ScimConfigDto; canEdit: boolean }) {
  const { t, fmt } = useT();
  const router = useRouter();
  const toast = useToast();
  const errMsg = useApiError();
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<null | 'rotate' | 'off'>(null);
  const [token, setToken] = useState<{ token: string; baseUrl: string } | null>(null);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      toast({ message: errMsg(e), tone: 'err' });
    } finally {
      setBusy(false);
    }
  };
  const issue = (path: string) =>
    run(async () => {
      const r = await post<{ token: string; config: ScimConfigDto }>(path);
      setConfirm(null);
      setToken({ token: r.token, baseUrl: r.config.baseUrl });
    });

  return (
    <section className="card" aria-labelledby="scim-h">
      <div className="card-h">
        <div>
          <h2 id="scim-h" className="h2">
            {t('settings.scim.title')}
          </h2>
          <div className="small muted">{t('settings.scim.sub')}</div>
        </div>
        <span className={`badge ${config.enabled ? 'b-green' : 'b-line'}`}>
          {config.enabled ? t('settings.scim.on') : t('settings.scim.off')}
        </span>
      </div>
      {config.enabled ? (
        <div className="card-b">
          <dl className="kv">
            <dt>{t('settings.scim.baseUrl')}</dt>
            <dd style={{ display: 'flex', gap: 8, alignItems: 'center', minWidth: 0 }}>
              <code className="mono small" style={{ overflowWrap: 'anywhere', flex: 1 }}>
                {config.baseUrl}
              </code>
              <CopyButton text={config.baseUrl} />
            </dd>
            <dt>{t('settings.scim.token')}</dt>
            <dd>
              {config.tokenHint ? (
                <span className="mono">{t('settings.scim.tokenHint', { hint: config.tokenHint })}</span>
              ) : (
                t('common.dash')
              )}
              {config.createdAt ? (
                <span className="small muted">
                  {' '}
                  · {t('settings.scim.created', { when: fmt.cal(config.createdAt) })}
                </span>
              ) : null}
            </dd>
            <dt>{t('settings.scim.lastUsedL')}</dt>
            <dd>{config.lastUsedAt ? fmt.cal(config.lastUsedAt) : t('settings.scim.neverUsed')}</dd>
          </dl>
        </div>
      ) : null}
      <div className="card-f">
        <span>{config.enabled || config.ssoReady ? '' : t('settings.scim.needSso')}</span>
        {canEdit ? (
          config.enabled ? (
            <span style={{ display: 'flex', gap: 8 }}>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={busy}
                onClick={() => setConfirm('rotate')}
              >
                {t('settings.scim.rotate')}
              </button>
              <button
                type="button"
                className="btn btn-danger-ghost btn-sm"
                disabled={busy}
                onClick={() => setConfirm('off')}
              >
                {t('settings.scim.turnOff')}
              </button>
            </span>
          ) : (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={busy || !config.ssoReady}
              onClick={() => issue('/org/scim')}
            >
              {busy ? <span className="spin" aria-hidden="true" /> : null}
              {t('settings.scim.turnOn')}
            </button>
          )
        ) : null}
      </div>
      <Modal
        open={confirm !== null}
        onClose={() => (busy ? undefined : setConfirm(null))}
        role="alertdialog"
        maxWidth={460}
        title={confirm === 'rotate' ? t('settings.scim.rotateT') : t('settings.scim.offT')}
        footer={
          <>
            <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => setConfirm(null)}>
              {t('common.cancel')}
            </button>
            <button
              type="button"
              className="btn btn-danger"
              disabled={busy}
              onClick={() =>
                confirm === 'rotate'
                  ? issue('/org/scim/rotate')
                  : run(async () => {
                      await del('/org/scim');
                      setConfirm(null);
                      toast({ message: t('settings.scim.turnedOff') });
                      router.refresh();
                    })
              }
            >
              {confirm === 'rotate' ? t('settings.scim.rotate') : t('settings.scim.turnOff')}
            </button>
          </>
        }
      >
        <p className="small" style={{ margin: 0 }}>
          {confirm === 'rotate' ? t('settings.scim.rotateD') : t('settings.scim.offD')}
        </p>
      </Modal>
      <Modal
        open={token !== null}
        onClose={() => undefined}
        overlayClose={false}
        showClose={false}
        maxWidth={560}
        title={t('settings.scim.tokenT')}
        footer={
          <>
            <span />
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => {
                setToken(null);
                router.refresh();
              }}
            >
              {t('settings.scim.copied')}
            </button>
          </>
        }
      >
        {token ? (
          <div style={{ display: 'grid', gap: 12 }}>
            <p className="small" style={{ margin: 0 }}>
              {t('settings.scim.tokenD')}
            </p>
            <div className="field">
              <span className="lbl">{t('settings.scim.baseUrl')}</span>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <code className="code" style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere', padding: '8px 12px' }}>
                  {token.baseUrl}
                </code>
                <CopyButton text={token.baseUrl} />
              </div>
            </div>
            <div className="field">
              <span className="lbl">{t('settings.scim.token')}</span>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <code
                  className="code scim-token"
                  style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere', padding: '8px 12px' }}
                >
                  {token.token}
                </code>
                <CopyButton text={token.token} />
              </div>
            </div>
          </div>
        ) : null}
      </Modal>
    </section>
  );
}
