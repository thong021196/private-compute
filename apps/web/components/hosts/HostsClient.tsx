'use client';

import type { HostDto } from '@pc/core';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { del, get, patch, post, qs } from '@/lib/client-api';
import { Icon } from '../Icon';
import { useT } from '../i18n/I18nProvider';
import { CopyButton } from '../ui/CopyButton';
import { Modal, Option, OptionGroup } from '../ui/Modal';
import { useToast } from '../ui/Toast';
import { useApiError } from '../ui/useApiError';
import { useLatest } from '../ui/useLatest';

type Os = 'hyperv' | 'proxmox' | 'fresh';

/** "Connect server" button + 4-step wizard with a real registration code. Opens with ?connect=1. */
export function ConnectHostLauncher({
  gatewayUrl,
  appUrl,
  variant = 'primary',
}: {
  gatewayUrl: string;
  appUrl: string;
  variant?: 'primary' | 'secondary';
}) {
  const { t } = useT();
  const sp = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (sp.get('connect') === '1') setOpen(true);
  }, [sp]);
  const close = () => {
    setOpen(false);
    if (sp.get('connect')) router.replace(pathname, { scroll: false });
  };
  return (
    <>
      <button type="button" className={`btn btn-${variant}`} onClick={() => setOpen(true)}>
        <Icon name="plus" />
        {t('hosts.connect')}
      </button>
      {open ? <ConnectHostWizard onClose={close} gatewayUrl={gatewayUrl} appUrl={appUrl} /> : null}
    </>
  );
}

function ConnectHostWizard({
  onClose,
  gatewayUrl,
  appUrl,
}: {
  onClose: () => void;
  gatewayUrl: string;
  appUrl: string;
}) {
  const { t, fmt, locale } = useT();
  const router = useRouter();
  const toast = useToast();
  const errMsg = useApiError();
  const errRef = useLatest(errMsg);
  const [step, setStep] = useState(1);
  const [os, setOs] = useState<Os>('hyperv');
  const [code, setCode] = useState<{ code: string; expiresAt: string } | null>(null);
  const [codeErr, setCodeErr] = useState<string | null>(null);
  const [host, setHost] = useState<HostDto | null>(null);
  const [name, setName] = useState('');
  const [location, setLocation] = useState('');
  const [busy, setBusy] = useState(false);
  const known = useRef<Set<string> | null>(null);

  // Step 2: create a single-use code once, then watch for the new server to register.
  useEffect(() => {
    if (step !== 2) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const start = async () => {
      try {
        if (!known.current) {
          const before = await get<{ items: HostDto[] }>(`/hosts${qs({ limit: 100 })}`);
          known.current = new Set(before.items.map((h) => h.id));
        }
        if (!code) {
          const c = await post<{ code: string; expiresAt: string }>('/hosts/registration-codes');
          if (!alive) return;
          setCode(c);
        }
      } catch (e) {
        if (alive) setCodeErr(errRef.current(e));
        return;
      }
      const poll = async () => {
        try {
          const r = await get<{ items: HostDto[] }>(`/hosts${qs({ limit: 100 })}`);
          const fresh = r.items.find((h) => !known.current?.has(h.id));
          if (fresh && alive) {
            setHost(fresh);
            setName(fresh.name);
            setLocation(fresh.location);
            setStep(3);
            return;
          }
        } catch {
          /* keep polling */
        }
        if (alive) timer = setTimeout(poll, 3000);
      };
      poll();
    };
    start();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, [step, code, errRef]);

  const platform = os === 'hyperv' ? 'hyperv' : 'proxmox';
  const cmd = code
    ? os === 'hyperv'
      ? `iwr ${appUrl}/install/host-agent.ps1 -UseBasicParsing | iex; pc-host register --server ${gatewayUrl} --code ${code.code} --platform hyperv; pc-host run`
      : `curl -fsSL ${appUrl}/install/host-agent.sh | sudo sh -s -- --server ${gatewayUrl} --code ${code.code} --platform ${platform}`
    : '';
  const titles = ['', t('hosts.wiz.t1'), t('hosts.wiz.t2'), t('hosts.wiz.t3'), t('hosts.wiz.t4')];
  const checks: [string, string, boolean][] = host
    ? [
        [t('hosts.wiz.c.connected'), t(`common.hostStatus.${host.status}`), host.status !== 'offline'],
        [t('hosts.wiz.c.platform'), `${host.os || t(`common.platform.${host.platform}`)}`, true],
        [
          t('hosts.wiz.c.cpuRam'),
          t('hosts.hw', { cores: host.cpuCores, ram: fmt.ram(host.ramMb), disk: fmt.disk(host.diskGb) }),
          host.cpuCores >= 8 && host.ramMb >= 32 * 1024,
        ],
        [
          t('hosts.wiz.c.disk'),
          t('hosts.wiz.c.diskFree', { free: fmt.disk(Math.max(0, host.diskGb - host.diskUsedGb)) }),
          host.diskGb - host.diskUsedGb >= 200,
        ],
        [t('hosts.wiz.c.agent'), host.agentVersion || t('common.dash'), true],
      ]
    : [];

  const finish = async () => {
    if (!host) return onClose();
    setBusy(true);
    try {
      if (name.trim() !== host.name || location.trim() !== host.location) {
        await patch(`/hosts/${host.id}`, { name: name.trim() || host.name, location: location.trim() });
      }
      toast({ message: t('hosts.wiz.connected', { name: name.trim() || host.name }) });
      onClose();
      router.push(`/${locale}/app/hosts/${host.id}`);
      router.refresh();
    } catch (e) {
      toast({ message: errMsg(e), tone: 'err' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      wide
      onClose={onClose}
      overlayClose={step === 1}
      eyebrow={t('provision.stepOf', { n: step, total: 4 })}
      title={titles[step]}
      steps={{ total: 4, current: step }}
      footer={
        <>
          <button
            type="button"
            className="btn btn-ghost"
            disabled={step <= 1 || step === 3}
            onClick={() => setStep((s) => Math.max(1, s - 1))}
          >
            {t('common.back')}
          </button>
          {step === 1 ? (
            <button type="button" className="btn btn-primary" onClick={() => setStep(2)}>
              {t('common.continue')}
            </button>
          ) : step === 2 ? (
            <button type="button" className="btn btn-primary" disabled>
              <span className="spin" aria-hidden="true" />
              {t('hosts.wiz.waiting')}
            </button>
          ) : step === 3 ? (
            <button type="button" className="btn btn-primary" onClick={() => setStep(4)}>
              {t('common.continue')}
            </button>
          ) : (
            <button type="button" className="btn btn-primary" disabled={busy} onClick={finish}>
              {t('common.done')}
            </button>
          )}
        </>
      }
    >
      {step === 1 ? (
        <>
          <OptionGroup label={titles[1] ?? ''}>
            {(['hyperv', 'proxmox', 'fresh'] as Os[]).map((o) => (
              <Option
                key={o}
                selected={os === o}
                onSelect={() => setOs(o)}
                title={t(`hosts.wiz.os.${o}`)}
                desc={t(`hosts.wiz.os.${o}D`)}
              />
            ))}
          </OptionGroup>
          <div className="note" style={{ marginTop: 16 }}>
            <Icon name="info" />
            <span>{t('hosts.wiz.minimum')}</span>
          </div>
        </>
      ) : step === 2 ? (
        <>
          <p className="small muted" style={{ margin: '0 0 12px' }}>
            {os === 'fresh'
              ? t('hosts.wiz.freshIntro')
              : t('hosts.wiz.cmdIntro', { shell: os === 'hyperv' ? 'PowerShell' : t('hosts.wiz.terminal') })}
          </p>
          {codeErr ? (
            <div className="note err" role="alert">
              <Icon name="alert" />
              <span>{codeErr}</span>
            </div>
          ) : code ? (
            <>
              <div className="code" title={t('hosts.wiz.cmdLabel')}>
                {cmd}
              </div>
              <div style={{ display: 'flex', gap: 8, marginTop: 12, flexWrap: 'wrap', alignItems: 'center' }}>
                <CopyButton text={cmd} label={t('hosts.wiz.copyCmd')} />
                <span className="small muted">
                  {t('hosts.wiz.code')} <span className="mono">{code.code}</span> ·{' '}
                  {t('hosts.wiz.expires', { when: fmt.short(code.expiresAt) })}
                </span>
              </div>
            </>
          ) : (
            <div className="skel" style={{ height: 64 }} />
          )}
          <div className="note info" style={{ marginTop: 16 }} aria-live="polite">
            <Icon name="clock" />
            <span>{t('hosts.wiz.waitingNote')}</span>
          </div>
        </>
      ) : step === 3 ? (
        <div style={{ display: 'grid' }}>
          {checks.map(([label, value, ok]) => (
            <div className="check-li" key={label}>
              <span className={ok ? 'ok' : 'warn-t'}>
                <Icon name={ok ? 'check' : 'alert'} />
              </span>
              <span style={{ flex: 1 }}>{label}</span>
              <span className="small muted num">{value}</span>
            </div>
          ))}
        </div>
      ) : (
        <>
          <div className="grid g2">
            <label className="field">
              <span className="lbl">{t('hosts.name')}</span>
              <input
                className="input"
                value={name}
                maxLength={60}
                onChange={(e) => setName(e.target.value)}
                data-autofocus
              />
            </label>
            <label className="field">
              <span className="lbl">{t('hosts.location')}</span>
              <input
                className="input"
                value={location}
                maxLength={80}
                onChange={(e) => setLocation(e.target.value)}
                placeholder={t('hosts.locationPh')}
              />
            </label>
          </div>
          <div className="note" style={{ marginTop: 16 }}>
            <Icon name="check" />
            <span>{t('hosts.wiz.ready')}</span>
          </div>
        </>
      )}
    </Modal>
  );
}

export function HostNameForm({ hostId, name, location }: { hostId: string; name: string; location: string }) {
  const { t } = useT();
  const router = useRouter();
  const toast = useToast();
  const errMsg = useApiError();
  const [n, setN] = useState(name);
  const [l, setL] = useState(location);
  const [busy, setBusy] = useState(false);
  const changed = (n.trim() !== name || l.trim() !== location) && n.trim().length > 0;
  return (
    <form
      className="card"
      aria-labelledby="hn-h"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        try {
          await patch(`/hosts/${hostId}`, { name: n.trim(), location: l.trim() });
          toast({ message: t('common.saved') });
          router.refresh();
        } catch (er) {
          toast({ message: errMsg(er), tone: 'err' });
        } finally {
          setBusy(false);
        }
      }}
    >
      <div className="card-b">
        <h2 id="hn-h" className="h2">
          {t('hosts.s.nameT')}
        </h2>
        <div className="grid g2" style={{ marginTop: 12 }}>
          <label className="field">
            <span className="lbl">{t('hosts.name')}</span>
            <input className="input" value={n} maxLength={60} onChange={(e) => setN(e.target.value)} />
          </label>
          <label className="field">
            <span className="lbl">{t('hosts.location')}</span>
            <input className="input" value={l} maxLength={80} onChange={(e) => setL(e.target.value)} />
          </label>
        </div>
      </div>
      <div className="card-f">
        <span>{t('hosts.s.nameD')}</span>
        <button type="submit" className="btn btn-primary btn-sm" disabled={!changed || busy}>
          {t('common.save')}
        </button>
      </div>
    </form>
  );
}

export function RemoveHost({
  hostId,
  name,
  machineCount,
  locale,
}: {
  hostId: string;
  name: string;
  machineCount: number;
  locale: string;
}) {
  const { t } = useT();
  const router = useRouter();
  const toast = useToast();
  const errMsg = useApiError();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const blocked = machineCount > 0;
  return (
    <section className="card danger-card" aria-labelledby="rm-h">
      <div className="card-b">
        <h2 id="rm-h" className="h2">
          {t('hosts.s.removeT')}
        </h2>
        <p className="small muted" style={{ margin: '4px 0 12px' }}>
          {blocked ? t('hosts.s.removeBlocked', { count: machineCount }) : t('hosts.s.removeD')}{' '}
          {blocked ? null : (
            <>
              {t('common.typePre')}{' '}
              <span className="mono" style={{ color: 'var(--g1000)' }}>
                {name}
              </span>{' '}
              {t('common.typePost')}
            </>
          )}
        </p>
        {blocked ? null : (
          <input
            className="input"
            aria-label={t('hosts.s.removeLabel')}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={name}
            style={{ maxWidth: 360 }}
            autoComplete="off"
          />
        )}
      </div>
      <div className="card-f danger-f">
        <span>{t('common.cannotUndo')}</span>
        <button
          type="button"
          className="btn btn-danger btn-sm"
          disabled={blocked || text.trim() !== name || busy}
          onClick={async () => {
            setBusy(true);
            try {
              await del(`/hosts/${hostId}`);
              toast({ message: t('hosts.s.removed', { name }) });
              router.push(`/${locale}/app/hosts`);
              router.refresh();
            } catch (e) {
              toast({ message: errMsg(e), tone: 'err' });
              setBusy(false);
            }
          }}
        >
          {t('hosts.s.removeT')}
        </button>
      </div>
    </section>
  );
}

/** UI-only walkthrough of what happens when a server fails (no real failover is triggered). */
export function IncidentSim({ machineCount }: { machineCount: number }) {
  const { t } = useT();
  const [sim, setSim] = useState(0);
  const labels = [t('hosts.inc.s1'), t('hosts.inc.s2'), t('hosts.inc.s3'), t('hosts.inc.s4'), t('hosts.inc.s5')];
  const texts = [
    t('hosts.inc.t0'),
    t('hosts.inc.t1'),
    t('hosts.inc.t2', { count: machineCount }),
    t('hosts.inc.t3'),
    t('hosts.inc.t4'),
    t('hosts.inc.t5'),
  ];
  const noteCls = sim === 1 ? 'note err' : sim === 2 || sim === 3 ? 'note warn' : 'note';
  return (
    <>
      <div className="card-h">
        <div>
          <h2 className="h2">{t('hosts.inc.title')}</h2>
          <div className="small muted">{t('hosts.inc.sub')}</div>
        </div>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => setSim((s) => (s >= 5 ? 0 : s + 1))}>
          {sim === 0 ? t('hosts.inc.simulate') : sim === 5 ? t('hosts.inc.again') : t('hosts.inc.next')}
        </button>
      </div>
      <div className="card-b">
        <ol
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(5, minmax(0, 1fr))',
            gap: 8,
            margin: '0 0 16px',
            padding: 0,
            listStyle: 'none',
          }}
        >
          {labels.map((label, i) => {
            const done = sim > 0 && i < sim;
            const now = sim > 0 && i === sim - 1;
            return (
              <li key={label} aria-current={now ? 'step' : undefined}>
                <div className={`stage${done ? (i === 0 ? ' err' : ' on') : ''}`} />
                <div
                  className="xs"
                  style={{ marginTop: 8, color: done ? 'var(--g1000)' : 'var(--g900)', fontWeight: now ? 600 : 400 }}
                >
                  {label}
                </div>
              </li>
            );
          })}
        </ol>
        <div className={noteCls} aria-live="polite">
          <Icon name="info" />
          <span>{texts[sim]}</span>
        </div>
      </div>
    </>
  );
}

export { CopyButton };
