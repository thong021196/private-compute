'use client';

import type { MachineDto } from '@pc/core';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import { get, patch, post, put } from '@/lib/client-api';
import { Icon } from '../Icon';
import { useT } from '../i18n/I18nProvider';
import { CopyButton } from '../ui/CopyButton';
import { Modal, Option, OptionGroup } from '../ui/Modal';
import { type Person, PersonPicker } from '../ui/PersonPicker';
import { useToast } from '../ui/Toast';
import { useApiError } from '../ui/useApiError';
import { useLatest } from '../ui/useLatest';

type For = 'me' | 'someone' | 'later';
type System = 'windows' | 'linux';
interface Code {
  id: string;
  code: string;
  expiresAt: string;
}

/**
 * Add one computer: a Windows PC (an installer that carries the one-time code) or an Ubuntu computer or VPS (one
 * command). It appears here by itself. Opens with ?add=1, or ?add=linux to start on Ubuntu. Employees add their own; admins (`admin`) first choose who will use it.
 */
export function AddPcLauncher({ gatewayUrl, admin = false }: { gatewayUrl: string; admin?: boolean }) {
  const { t } = useT();
  const sp = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const wanted = sp.get('add');
  useEffect(() => {
    if (wanted) setOpen(true);
  }, [wanted]);
  const close = () => {
    setOpen(false);
    if (wanted) router.replace(pathname, { scroll: false });
  };
  return (
    <>
      <button type="button" className="btn btn-secondary" onClick={() => setOpen(true)}>
        <Icon name="plus" />
        {t('addpc.add')}
      </button>
      {open ? (
        <AddPcWizard
          gatewayUrl={gatewayUrl}
          admin={admin}
          start={wanted === 'linux' ? 'linux' : 'windows'}
          onClose={close}
        />
      ) : null}
    </>
  );
}

function AddPcWizard({
  gatewayUrl,
  admin,
  start,
  onClose,
}: {
  gatewayUrl: string;
  admin: boolean;
  start: System;
  onClose: () => void;
}) {
  const { t, fmt } = useT();
  const router = useRouter();
  const toast = useToast();
  const errMsg = useApiError();
  const errRef = useLatest(errMsg);
  const first = admin ? 1 : 2;
  const [step, setStep] = useState(first);
  const [who, setWho] = useState<For>('me');
  const [person, setPerson] = useState<Person[]>([]);
  const [system, setSystem] = useState<System>(start);
  const [code, setCode] = useState<Code | null>(null);
  const [expired, setExpired] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [machine, setMachine] = useState<MachineDto | null>(null);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const owner = who === 'me' ? undefined : who === 'later' ? null : (person[0]?.userId ?? null);

  // Step 2: one code, then watch for the computer that uses it.
  useEffect(() => {
    if (step !== 2 || expired) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    (async () => {
      let c = code;
      if (!c) {
        try {
          c = await post<Code>('/machines/physical/codes', owner === undefined ? {} : { ownerUserId: owner });
        } catch (e) {
          if (alive) setErr(errRef.current(e));
          return;
        }
        if (alive) setCode(c);
        return; // the effect runs again with the code
      }
      const id = c.id;
      const poll = async () => {
        try {
          const r = await get<{ machine: MachineDto | null; expired: boolean }>(`/machines/physical/codes/${id}`);
          if (!alive) return;
          if (r.machine) {
            setMachine(r.machine);
            setName(r.machine.name);
            setStep(3);
            return;
          }
          if (r.expired) return setExpired(true);
        } catch {
          /* keep waiting */
        }
        if (alive) timer = setTimeout(poll, 2500);
      };
      poll();
    })();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, [step, code, expired, owner, errRef]);

  const finish = async () => {
    if (!machine) return onClose();
    setBusy(true);
    try {
      const n = name.trim() || machine.name;
      if (n !== machine.name) await patch(`/machines/${machine.id}`, { name: n });
      toast({ message: t('addpc.added', { name: n }) });
      onClose();
      router.refresh();
    } catch (e) {
      setErr(errMsg(e));
    } finally {
      setBusy(false);
    }
  };
  const command = code
    ? `curl -fsSL ${gatewayUrl}/install/linux | sudo sh -s -- --code ${code.code} --platform pc`
    : '';
  const total = admin ? 3 : 2;
  const n = admin ? step : step - 1;

  return (
    <Modal
      open
      onClose={onClose}
      overlayClose={step === 1}
      eyebrow={t('provision.stepOf', { n, total })}
      title={t(`addpc.t${step}` as 'addpc.t1')}
      steps={{ total, current: n }}
      footer={
        <>
          <button
            type="button"
            className="btn btn-ghost"
            disabled={step === first || step === 3}
            onClick={() => {
              setCode(null);
              setErr(null);
              setStep(1);
            }}
          >
            {t('common.back')}
          </button>
          {step === 1 ? (
            <button
              type="button"
              className="btn btn-primary"
              disabled={who === 'someone' && !person[0]}
              onClick={() => setStep(2)}
            >
              {t('common.continue')}
            </button>
          ) : step === 2 ? (
            <button type="button" className="btn btn-primary" disabled>
              <span className="spin" aria-hidden="true" />
              {t('addpc.waiting')}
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
          <OptionGroup label={t('addpc.t1')}>
            {(['me', 'someone', 'later'] as For[]).map((k) => (
              <Option
                key={k}
                selected={who === k}
                onSelect={() => setWho(k)}
                title={t(`addpc.${k}`)}
                desc={t(`addpc.${k}D`)}
              />
            ))}
          </OptionGroup>
          {who === 'someone' ? (
            <div style={{ marginTop: 16 }}>
              <PersonPicker label={t('addpc.person')} value={person} onChange={setPerson} autoFocus />
            </div>
          ) : null}
        </>
      ) : step === 2 ? (
        <div style={{ display: 'grid', gap: 16 }}>
          <div className="tabs" role="tablist" aria-label={t('addpc.system')}>
            {(['windows', 'linux'] as System[]).map((k) => (
              <button
                key={k}
                type="button"
                role="tab"
                aria-selected={system === k}
                className={`tab${system === k ? ' on' : ''}`}
                onClick={() => setSystem(k)}
              >
                {t(`addpc.${k}`)}
              </button>
            ))}
          </div>
          {([1, 2, 3] as const).map((i) => (
            <div key={i} style={{ display: 'flex', gap: 12 }}>
              <span
                className="badge"
                style={{ width: 22, flex: 'none', justifyContent: 'center', padding: 0 }}
                aria-hidden="true"
              >
                {i}
              </span>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontWeight: 500 }}>{t(`addpc.${system}Steps.s${i}`)}</div>
                <div className="small muted">{t(`addpc.${system}Steps.s${i}d`)}</div>
                {i === 1 && code && !expired && system === 'linux' ? (
                  <div style={{ marginTop: 10, display: 'grid', gap: 8, justifyItems: 'start' }}>
                    <div className="code" style={{ width: '100%' }}>
                      {command}
                    </div>
                    <CopyButton text={command} label={t('addpc.copyCmd')} />
                  </div>
                ) : i === 1 && code && !expired ? (
                  <div style={{ marginTop: 10 }}>
                    <a
                      className="btn btn-primary"
                      href={`${gatewayUrl}/downloads/windows?code=${encodeURIComponent(code.code)}`}
                      download
                    >
                      <Icon name="download" />
                      {t('addpc.download')}
                    </a>
                  </div>
                ) : null}
              </div>
            </div>
          ))}
          {err ? (
            <div className="note err" role="alert">
              <Icon name="alert" />
              <span>{err}</span>
            </div>
          ) : expired ? (
            <div className="note" role="alert">
              <Icon name="clock" />
              <span style={{ flex: 1 }}>{t('addpc.expired')}</span>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => {
                  setCode(null);
                  setExpired(false);
                }}
              >
                {t('addpc.newCode')}
              </button>
            </div>
          ) : code ? (
            <div className="small muted" style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <span>
                {t('addpc.code')} <span className="mono pc-code">{code.code}</span> ·{' '}
                {t('addpc.expires', { when: fmt.short(code.expiresAt) })}
              </span>
              <CopyButton text={code.code} label={t('addpc.copy')} />
            </div>
          ) : (
            <div className="skel" style={{ height: 32 }} />
          )}
          <div className="note">
            <Icon name="info" />
            <span>{t(`addpc.${system}Steps.needs`)}</span>
          </div>
        </div>
      ) : (
        <div style={{ display: 'grid', gap: 14 }}>
          <div className="note">
            <Icon name="check" />
            <span>{t('addpc.ok', { name: machine?.name ?? '' })}</span>
          </div>
          <label className="field">
            <span className="lbl">{t('addpc.name')}</span>
            <input
              className="input"
              value={name}
              maxLength={40}
              onChange={(e) => setName(e.target.value)}
              data-autofocus
            />
          </label>
          <p className="small muted" style={{ margin: 0 }}>
            {machine?.backupMode === 'files' ? t('addpc.backup') : t('addpc.noBackup')}
          </p>
          {err ? (
            <div className="note err" role="alert">
              <Icon name="alert" />
              <span>{err}</span>
            </div>
          ) : null}
        </div>
      )}
    </Modal>
  );
}

/** Settings card of an office PC: which person uses it. */
export function AssignOwner({ machineId, owner }: { machineId: string; owner: Person | null }) {
  const { t } = useT();
  const router = useRouter();
  const toast = useToast();
  const errMsg = useApiError();
  const [value, setValue] = useState<Person[]>(owner ? [owner] : []);
  const [busy, setBusy] = useState(false);
  const changed = (value[0]?.userId ?? null) !== (owner?.userId ?? null);
  return (
    <section className="card" aria-labelledby="own-h">
      <div className="card-b">
        <h2 id="own-h" className="h2">
          {t('addpc.assignT')}
        </h2>
        <p className="small muted" style={{ margin: '4px 0 12px' }}>
          {t('addpc.assignD')}
        </p>
        <PersonPicker label={t('addpc.person')} value={value} onChange={setValue} />
      </div>
      <div className="card-f">
        <span>{value.length ? '' : t('addpc.nobody')}</span>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={!changed || busy}
          onClick={async () => {
            setBusy(true);
            try {
              await put(`/machines/${machineId}/owner`, { userId: value[0]?.userId ?? null });
              toast({ message: t('addpc.assigned') });
              router.refresh();
            } catch (e) {
              toast({ message: errMsg(e), tone: 'err' });
            } finally {
              setBusy(false);
            }
          }}
        >
          {t('common.save')}
        </button>
      </div>
    </section>
  );
}
