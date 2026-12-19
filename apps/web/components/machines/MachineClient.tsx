'use client';

import type { ViewRequestDto } from '@pc/core';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import Link from '@/components/ui/Link';
import { del, get, patch, post, put } from '@/lib/client-api';
import { SIZES, type SizeKey } from '@/lib/machine-ui';
import { Icon } from '../Icon';
import { useT } from '../i18n/I18nProvider';
import { Modal } from '../ui/Modal';
import { type Person, PersonPicker } from '../ui/PersonPicker';
import { useToast } from '../ui/Toast';
import { useApiError } from '../ui/useApiError';

/** Power action button for one machine (restart/start/stop) with toast + Undo for start/stop. */
export function PowerButton({
  machineId,
  name,
  action,
  variant = 'secondary',
}: {
  machineId: string;
  name: string;
  action: 'start' | 'stop' | 'restart';
  variant?: 'secondary' | 'ghost';
}) {
  const { t } = useT();
  const router = useRouter();
  const toast = useToast();
  const errMsg = useApiError();
  const [busy, setBusy] = useState(false);
  const icon = action === 'start' ? 'play' : action === 'stop' ? 'power' : 'refresh';
  return (
    <button
      type="button"
      className={`btn btn-${variant}`}
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        try {
          await post('/machines/power', { machineIds: [machineId], action });
          const inverse = action === 'start' ? 'stop' : action === 'stop' ? 'start' : null;
          toast({
            message: t(`machines.one.${action}`, { name }),
            undo: inverse
              ? async () => {
                  await post('/machines/power', { machineIds: [machineId], action: inverse }).catch((e) =>
                    toast({ message: errMsg(e), tone: 'err' }),
                  );
                  router.refresh();
                }
              : undefined,
          });
          router.refresh();
        } catch (e) {
          toast({ message: errMsg(e), tone: 'err' });
        } finally {
          setBusy(false);
        }
      }}
    >
      {busy ? <span className="spin" aria-hidden="true" /> : <Icon name={icon} />}
      {t(`machines.action.${action}`)}
    </button>
  );
}

type ConsentState = { phase: 'idle' } | { phase: 'pending' | 'live' | 'denied'; req: ViewRequestDto };

/** Screen-view consent flow for an employee's machine: request → pending → live (or denied/expired). */
export function ConsentPanel({
  machineId,
  machineName,
  ownerShort,
  locale,
}: {
  machineId: string;
  machineName: string;
  ownerShort: string;
  locale: string;
}) {
  const { t } = useT();
  const toast = useToast();
  const errMsg = useApiError();
  const key = `pc:vr:${machineId}`;
  const [st, setSt] = useState<ConsentState>({ phase: 'idle' });
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState('');

  const refresh = useCallback(
    async (id: string) => {
      try {
        const r = await get<ViewRequestDto>(`/view-requests/${id}`);
        if (r.status === 'pending') setSt({ phase: 'pending', req: r });
        else if (r.status === 'accepted') setSt({ phase: 'live', req: r });
        else if (r.status === 'denied') {
          setSt({ phase: 'denied', req: r });
          sessionStorage.removeItem(key);
        } else {
          setSt({ phase: 'idle' });
          sessionStorage.removeItem(key);
        }
      } catch {
        /* keep current state; retry on next tick */
      }
    },
    [key],
  );

  useEffect(() => {
    const saved = sessionStorage.getItem(key);
    if (saved) refresh(saved);
  }, [key, refresh]);

  useEffect(() => {
    if (st.phase !== 'pending' && st.phase !== 'live') return;
    const h = setInterval(() => refresh(st.req.id), st.phase === 'pending' ? 2000 : 8000);
    return () => clearInterval(h);
  }, [st, refresh]);

  const ask = async (mode: 'view' | 'control') => {
    setBusy(true);
    try {
      const r = await post<ViewRequestDto>(`/machines/${machineId}/view-requests`, {
        mode,
        reason: reason.trim() || t('machines.consent.defaultReason'),
      });
      sessionStorage.setItem(key, r.id);
      setSt({ phase: 'pending', req: r });
    } catch (e) {
      toast({ message: errMsg(e), tone: 'err' });
    } finally {
      setBusy(false);
    }
  };
  const end = async () => {
    if (st.phase === 'idle') return;
    setBusy(true);
    try {
      await post(`/view-requests/${st.req.id}/end`);
    } catch (e) {
      toast({ message: errMsg(e), tone: 'err' });
    } finally {
      sessionStorage.removeItem(key);
      setSt({ phase: 'idle' });
      setBusy(false);
    }
  };
  const modeText =
    st.phase !== 'idle'
      ? t(st.req.mode === 'control' ? 'machines.consent.modeControl' : 'machines.consent.modeView')
      : '';

  if (st.phase === 'idle' || st.phase === 'denied')
    return (
      <div aria-live="polite">
        {st.phase === 'denied' ? (
          <div className="note warn" style={{ marginBottom: 12 }}>
            <Icon name="x" />
            <span>{t('machines.consent.denied', { who: ownerShort })}</span>
          </div>
        ) : null}
        <p className="small muted" style={{ margin: '0 0 12px' }}>
          {t('machines.consent.idle', { who: ownerShort })}
        </p>
        <label className="field" style={{ marginBottom: 12 }}>
          <span className="lbl">{t('machines.consent.reason')}</span>
          <input
            className="input"
            value={reason}
            maxLength={200}
            onChange={(e) => setReason(e.target.value)}
            placeholder={t('machines.consent.reasonPh')}
          />
        </label>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => ask('view')}>
            <Icon name="eye" />
            {t('machines.consent.askView')}
          </button>
          <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => ask('control')}>
            {t('machines.consent.askControl')}
          </button>
        </div>
      </div>
    );
  if (st.phase === 'pending')
    return (
      <div aria-live="polite">
        <div className="note info">
          <Icon name="clock" />
          <span>{t('machines.consent.pending', { mode: modeText, who: ownerShort })}</span>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 12 }}>
          <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={end}>
            {t('machines.consent.cancel')}
          </button>
        </div>
      </div>
    );
  return (
    <div aria-live="polite">
      <div className="note warn">
        <Icon name="eye" />
        <span>{t('machines.consent.live', { mode: modeText, name: machineName, who: ownerShort })}</span>
      </div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 12 }}>
        <Link href={`/${locale}/session/${machineId}?vr=${st.req.id}`} className="btn btn-primary btn-sm">
          {t('machines.consent.openSession')}
        </Link>
        <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={end}>
          {t('machines.consent.end')}
        </button>
      </div>
    </div>
  );
}

/** Edit who can use a shared machine (PUT /machines/:id/access). */
export function AccessEditor({ machineId, current }: { machineId: string; current: Person[] }) {
  const { t } = useT();
  const router = useRouter();
  const toast = useToast();
  const errMsg = useApiError();
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState<Person[]>(current);
  const [busy, setBusy] = useState(false);
  return (
    <>
      <button
        type="button"
        className="btn btn-secondary btn-sm"
        onClick={() => {
          setValue(current);
          setOpen(true);
        }}
      >
        <Icon name="plus" />
        {t('machines.access.edit')}
      </button>
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title={t('machines.access.editTitle')}
        footer={
          <>
            <span className="small muted">{t('machines.access.oneAtATime')}</span>
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy || value.length === 0}
              onClick={async () => {
                setBusy(true);
                try {
                  await put(`/machines/${machineId}/access`, { userIds: value.map((p) => p.userId) });
                  setOpen(false);
                  toast({ message: t('machines.access.saved') });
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
          </>
        }
      >
        <PersonPicker label={t('machines.access.people')} value={value} onChange={setValue} multi autoFocus />
      </Modal>
    </>
  );
}

export function BackupNowButton({
  machineIds,
  label,
  size = 'sm',
}: {
  machineIds?: string[];
  label?: string;
  size?: 'sm' | 'md';
}) {
  const { t } = useT();
  const router = useRouter();
  const toast = useToast();
  const errMsg = useApiError();
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      className={`btn btn-secondary${size === 'sm' ? ' btn-sm' : ''}`}
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        try {
          const r = await post<{ jobIds: string[]; skippedForCap?: number }>(
            '/backups/run',
            machineIds ? { machineIds } : {},
          );
          toast({ message: t('backups.started', { count: r.jobIds.length }) });
          // Spend cap: cloud backups held back while on-site ones run.
          if (r.skippedForCap) toast({ message: t('backups.cap.skipped', { count: r.skippedForCap }), tone: 'err' });
          router.refresh();
        } catch (e) {
          toast({ message: errMsg(e), tone: 'err' });
        } finally {
          setBusy(false);
        }
      }}
    >
      {busy ? <span className="spin" aria-hidden="true" /> : <Icon name="play" />}
      {label ?? t('backups.runNow')}
    </button>
  );
}

export function RenameMachine({ machineId, name }: { machineId: string; name: string }) {
  const { t } = useT();
  const router = useRouter();
  const toast = useToast();
  const errMsg = useApiError();
  const [value, setValue] = useState(name);
  const [busy, setBusy] = useState(false);
  const changed = value.trim() !== name && value.trim().length > 0;
  return (
    <form
      className="card"
      aria-labelledby="rename-h"
      onSubmit={async (e) => {
        e.preventDefault();
        if (!changed) return;
        setBusy(true);
        try {
          await patch(`/machines/${machineId}`, { name: value.trim() });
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
        <h2 id="rename-h" className="h2">
          {t('machines.settings.nameT')}
        </h2>
        <p className="small muted" style={{ margin: '4px 0 12px' }}>
          {t('machines.settings.nameD')}
        </p>
        <input
          className="input"
          aria-labelledby="rename-h"
          value={value}
          maxLength={40}
          onChange={(e) => setValue(e.target.value)}
          style={{ maxWidth: 360 }}
        />
      </div>
      <div className="card-f">
        <span>{t('machines.settings.nameMax')}</span>
        <button type="submit" className="btn btn-primary btn-sm" disabled={!changed || busy}>
          {t('common.save')}
        </button>
      </div>
    </form>
  );
}

export function ResizeMachine({
  machineId,
  current,
  freeRamGb,
  disabled,
  note,
}: {
  machineId: string;
  current: SizeKey;
  freeRamGb: number | null;
  disabled?: boolean;
  note: string;
}) {
  const { t } = useT();
  const router = useRouter();
  const toast = useToast();
  const errMsg = useApiError();
  const [value, setValue] = useState<SizeKey>(current);
  const [busy, setBusy] = useState(false);
  const fits = (k: SizeKey) => freeRamGb === null || SIZES[k].ramGb - SIZES[current].ramGb <= freeRamGb;
  return (
    <section className="card" aria-labelledby="resize-h">
      <div className="card-b">
        <h2 id="resize-h" className="h2">
          {t('machines.settings.sizeT')}
        </h2>
        <p className="small muted" style={{ margin: '4px 0 12px' }}>
          {note}
        </p>
        {disabled ? null : (
          <select
            className="input"
            aria-labelledby="resize-h"
            value={value}
            onChange={(e) => setValue(e.target.value as SizeKey)}
            style={{ maxWidth: 360 }}
          >
            {(Object.keys(SIZES) as SizeKey[]).map((k) => (
              <option key={k} value={k} disabled={!fits(k)}>
                {t('machines.settings.sizeOpt', {
                  size: t(`common.size.${k}`),
                  vcpu: SIZES[k].vcpu,
                  ram: SIZES[k].ramGb,
                })}
                {fits(k) ? '' : ` (${t('provision.noFit')})`}
              </option>
            ))}
          </select>
        )}
      </div>
      <div className="card-f">
        <span>{t('machines.settings.sizeRestart')}</span>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={disabled || busy || value === current}
          onClick={async () => {
            setBusy(true);
            try {
              await post(`/machines/${machineId}/resize`, { size: value });
              toast({ message: t('machines.settings.resized') });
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

/** Irreversible delete: type the exact name to enable the button. */
export function DeleteMachine({
  machineId,
  name,
  note,
  locale,
}: {
  machineId: string;
  name: string;
  note: string;
  locale: string;
}) {
  const { t } = useT();
  const router = useRouter();
  const toast = useToast();
  const errMsg = useApiError();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <section className="card danger-card" aria-labelledby="del-h">
      <div className="card-b">
        <h2 id="del-h" className="h2">
          {t('machines.settings.deleteT')}
        </h2>
        <p className="small muted" style={{ margin: '4px 0 12px' }}>
          {note} {t('common.typePre')}{' '}
          <span className="mono" style={{ color: 'var(--g1000)' }}>
            {name}
          </span>{' '}
          {t('common.typePost')}
        </p>
        <input
          className="input"
          aria-label={t('machines.settings.deleteLabel')}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={name}
          autoComplete="off"
          style={{ maxWidth: 360 }}
        />
      </div>
      <div className="card-f danger-f">
        <span>{t('common.cannotUndo')}</span>
        <button
          type="button"
          className="btn btn-danger btn-sm"
          disabled={text.trim() !== name || busy}
          onClick={async () => {
            setBusy(true);
            try {
              await del(`/machines/${machineId}`, { confirmName: text.trim() });
              toast({ message: t('machines.settings.deleted', { name }) });
              router.push(`/${locale}/app/machines`);
              router.refresh();
            } catch (e) {
              toast({ message: errMsg(e), tone: 'err' });
              setBusy(false);
            }
          }}
        >
          {t('machines.settings.deleteBtn')}
        </button>
      </div>
    </section>
  );
}
