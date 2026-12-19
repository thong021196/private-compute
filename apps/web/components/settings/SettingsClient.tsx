'use client';

import type { DeepPartial, OrgPolicies } from '@pc/core';
import { useRouter } from 'next/navigation';
import { type ReactNode, useEffect, useState } from 'react';
import { del, get, patch, post } from '@/lib/client-api';
import { Icon } from '../Icon';
import { useT } from '../i18n/I18nProvider';
import { Modal } from '../ui/Modal';
import { type Person, PersonPicker } from '../ui/PersonPicker';
import { useToast } from '../ui/Toast';
import { useApiError } from '../ui/useApiError';

/** Generic org field card: one input + Save in the card footer. */
export function OrgFieldCard({
  id,
  title,
  desc,
  foot,
  field,
  value,
  maxLength,
  suffix,
  canEdit,
  normalize,
}: {
  id: string;
  title: string;
  desc: string;
  foot: string;
  field: 'name' | 'slug';
  value: string;
  maxLength: number;
  suffix?: string;
  canEdit: boolean;
  normalize?: (v: string) => string;
}) {
  const { t } = useT();
  const router = useRouter();
  const toast = useToast();
  const errMsg = useApiError();
  const [v, setV] = useState(value);
  const [busy, setBusy] = useState(false);
  const clean = (normalize ? normalize(v) : v).trim();
  return (
    <form
      className="card"
      aria-labelledby={`${id}-h`}
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        try {
          await patch('/org', { [field]: clean });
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
        <h2 id={`${id}-h`} className="h2">
          {title}
        </h2>
        <p className="small muted" style={{ margin: '4px 0 12px' }}>
          {desc}
        </p>
        {suffix ? (
          <div
            style={{
              display: 'flex',
              maxWidth: 480,
              borderRadius: 'var(--r-sm)',
              boxShadow: 'var(--line)',
              overflow: 'hidden',
            }}
          >
            <input
              className="input"
              aria-labelledby={`${id}-h`}
              value={v}
              maxLength={maxLength}
              disabled={!canEdit}
              onChange={(e) => setV(normalize ? normalize(e.target.value) : e.target.value)}
              style={{ boxShadow: 'none', borderRadius: 0 }}
            />
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                padding: '0 12px',
                background: 'var(--bg2)',
                color: 'var(--g900)',
                borderLeft: '1px solid var(--g400)',
                whiteSpace: 'nowrap',
              }}
            >
              {suffix}
            </span>
          </div>
        ) : (
          <input
            className="input"
            aria-labelledby={`${id}-h`}
            value={v}
            maxLength={maxLength}
            disabled={!canEdit}
            onChange={(e) => setV(e.target.value)}
            style={{ maxWidth: 400 }}
          />
        )}
      </div>
      <div className="card-f">
        <span>{foot}</span>
        {canEdit ? (
          <button type="submit" className="btn btn-primary btn-sm" disabled={busy || !clean || clean === value}>
            {t('common.save')}
          </button>
        ) : null}
      </div>
    </form>
  );
}

export function RegionCard({ timezone, locale, canEdit }: { timezone: string; locale: 'vi' | 'en'; canEdit: boolean }) {
  const { t } = useT();
  const router = useRouter();
  const toast = useToast();
  const errMsg = useApiError();
  const [tz, setTz] = useState(timezone);
  const [lc, setLc] = useState(locale);
  const [busy, setBusy] = useState(false);
  const zones = [
    'Asia/Ho_Chi_Minh',
    'Asia/Bangkok',
    'Asia/Singapore',
    'Asia/Tokyo',
    'Australia/Sydney',
    'Europe/London',
    'America/Los_Angeles',
    'UTC',
  ];
  if (!zones.includes(tz)) zones.unshift(tz);
  return (
    <section className="card" aria-labelledby="rg-h">
      <div className="card-b">
        <h2 id="rg-h" className="h2">
          {t('settings.general.regionT')}
        </h2>
        <div className="grid g2" style={{ marginTop: 12 }}>
          <label className="field">
            <span className="lbl">{t('settings.general.timezone')}</span>
            <select className="input" value={tz} onChange={(e) => setTz(e.target.value)} disabled={!canEdit}>
              {zones.map((z) => (
                <option key={z} value={z}>
                  {z === 'Asia/Ho_Chi_Minh' ? t('settings.general.tzHcm') : z}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span className="lbl">{t('settings.general.language')}</span>
            <select
              className="input"
              value={lc}
              onChange={(e) => setLc(e.target.value as 'vi' | 'en')}
              disabled={!canEdit}
            >
              <option value="vi">Tiếng Việt</option>
              <option value="en">English</option>
            </select>
          </label>
        </div>
      </div>
      <div className="card-f">
        <span>{t('settings.general.regionFoot')}</span>
        {canEdit ? (
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={busy || (tz === timezone && lc === locale)}
            onClick={async () => {
              setBusy(true);
              try {
                await patch('/org', { timezone: tz, locale: lc });
                toast({ message: t('common.saved') });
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
        ) : null}
      </div>
    </section>
  );
}

/** Owner only: pick an active member, confirm what changes, transfer. The page reloads with the new roles. */
export function TransferOwnership({ selfId }: { selfId: string }) {
  const { t } = useT();
  const toast = useToast();
  const errMsg = useApiError();
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState(1);
  const [to, setTo] = useState<Person[]>([]);
  const [busy, setBusy] = useState(false);
  const who = to[0];
  const close = () => {
    if (busy) return;
    setOpen(false);
    setStep(1);
    setTo([]);
  };
  return (
    <>
      <button type="button" className="btn btn-secondary btn-sm" onClick={() => setOpen(true)}>
        {t('settings.danger.transferBtn')}
      </button>
      <Modal
        open={open}
        onClose={close}
        title={step === 1 ? t('settings.danger.transferS1') : t('settings.danger.transferS2')}
        eyebrow={t('settings.danger.transferT')}
        steps={{ total: 2, current: step }}
        maxWidth={520}
        footer={
          step === 1 ? (
            <>
              <button type="button" className="btn btn-ghost" onClick={close}>
                {t('common.cancel')}
              </button>
              <button type="button" className="btn btn-primary" disabled={!who} onClick={() => setStep(2)}>
                {t('common.continue')}
              </button>
            </>
          ) : (
            <>
              <button type="button" className="btn btn-ghost" onClick={() => setStep(1)} disabled={busy}>
                {t('common.back')}
              </button>
              <button
                type="button"
                className="btn btn-danger"
                disabled={busy || !who}
                onClick={async () => {
                  if (!who) return;
                  setBusy(true);
                  try {
                    await post('/org/transfer', { userId: who.userId });
                    toast({ message: t('settings.danger.transferDone', { name: who.name }) });
                    window.location.reload();
                  } catch (e) {
                    toast({ message: errMsg(e), tone: 'err' });
                    setBusy(false);
                  }
                }}
              >
                {t('settings.danger.transferGo', { name: who?.name ?? '' })}
              </button>
            </>
          )
        }
      >
        {step === 1 ? (
          <PersonPicker
            label={t('settings.danger.transferPick')}
            help={t('settings.danger.transferPickHelp')}
            value={to}
            onChange={(v) => setTo(v.slice(-1))}
            exclude={[selfId]}
            autoFocus
          />
        ) : (
          <ul className="small" style={{ margin: 0, paddingLeft: 18, display: 'grid', gap: 8 }}>
            <li>{t('settings.danger.transferC1', { name: who?.name ?? '' })}</li>
            <li>{t('settings.danger.transferC2', { name: who?.name ?? '' })}</li>
            <li>{t('settings.danger.transferC3')}</li>
          </ul>
        )}
      </Modal>
    </>
  );
}

export function DeleteOrg({ name, locale }: { name: string; locale: string }) {
  const { t } = useT();
  const toast = useToast();
  const errMsg = useApiError();
  const [v, setV] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <section className="card danger-card" aria-labelledby="do-h">
      <div className="card-b">
        <h2 id="do-h" className="h3">
          {t('settings.danger.deleteT')}
        </h2>
        <p className="small muted" style={{ margin: '4px 0 12px' }}>
          {t('settings.danger.deleteD')} {t('common.typePre')}{' '}
          <span className="mono" style={{ color: 'var(--g1000)' }}>
            {name}
          </span>{' '}
          {t('common.typePost')}
        </p>
        <input
          className="input"
          aria-label={t('settings.danger.deleteLabel')}
          value={v}
          onChange={(e) => setV(e.target.value)}
          placeholder={name}
          style={{ maxWidth: 400 }}
          autoComplete="off"
        />
      </div>
      <div className="card-f danger-f">
        <span>{t('settings.danger.deleteFoot')}</span>
        <button
          type="button"
          className="btn btn-danger btn-sm"
          disabled={v.trim() !== name || busy}
          onClick={async () => {
            setBusy(true);
            try {
              await del('/org', { confirmName: v.trim() });
              window.location.assign(`/${locale}`);
            } catch (e) {
              toast({ message: errMsg(e), tone: 'err' });
              setBusy(false);
            }
          }}
        >
          {t('settings.danger.deleteBtn')}
        </button>
      </div>
    </section>
  );
}

export interface PolicyRow {
  key: string;
  label: ReactNode;
  desc?: string;
  locked?: boolean;
  /** Boolean switch or a select with options. */
  kind: 'switch' | 'select' | 'list';
  placeholder?: string;
  /** Show this row only when another key has a value other than `hideWhen.value`. */
  hideWhen?: { key: string; value: unknown };
  options?: { value: string; label: string }[];
  width?: number;
  /** List rows of office networks: show the caller's address and "Add my current network". */
  network?: boolean;
}

interface NetworkInfo {
  ip: string | null;
  from: string;
  officeCidrs: string[];
  inOffice: boolean;
  desktopAllowed: boolean;
}

/** Caller's address as the server sees it, with a one-click "add" for the office network list. */
function NetworkHint({
  list,
  from,
  onAdd,
  canEdit,
}: {
  list: string[];
  from: unknown;
  onAdd: (ip: string) => void;
  canEdit: boolean;
}) {
  const { t } = useT();
  const [net, setNet] = useState<NetworkInfo | null>(null);
  useEffect(() => {
    get<NetworkInfo>('/org/network')
      .then(setNet)
      .catch(() => setNet(null));
  }, []);
  if (!net?.ip) return null;
  const ip = net.ip;
  const listed = list.some((x) => x === ip || x === `${ip}/32` || x === `${ip}/128`);
  const inside = listed || (net.inOffice && JSON.stringify(list) === JSON.stringify(net.officeCidrs));
  return (
    <div className="small" style={{ display: 'grid', gap: 8, marginTop: 8 }}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <span className="muted">
          {t('settings.ses.myIp', { ip })} · {inside ? t('settings.ses.myIpIn') : t('settings.ses.myIpOut')}
        </span>
        {canEdit && !listed ? (
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => onAdd(ip)}>
            <Icon name="plus" />
            {t('settings.ses.addMine')}
          </button>
        ) : null}
      </div>
      {from !== 'anywhere' && !inside ? (
        <div className="note" role="status">
          <Icon name="alert" />
          <span>{t('settings.ses.outWarn')}</span>
        </div>
      ) : null}
    </div>
  );
}

/**
 * A policy card: rows of switches/selects bound to one section of OrgPolicies.
 * Locked rows are always-on safety defaults (disabled). Save sends only that section.
 */
export function PolicyCard({
  section,
  title,
  sub,
  foot,
  rows,
  values,
  canEdit,
  footExtra,
}: {
  section: keyof OrgPolicies;
  title?: string;
  sub?: string;
  foot?: string;
  rows: PolicyRow[];
  values: Record<string, unknown>;
  canEdit: boolean;
  footExtra?: ReactNode;
}) {
  const { t } = useT();
  const router = useRouter();
  const toast = useToast();
  const errMsg = useApiError();
  const [v, setV] = useState<Record<string, unknown>>(values);
  // List rows keep the text as typed (new lines, trailing commas) and parse it into v on every change.
  const [raw, setRaw] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      rows
        .filter((r) => r.kind === 'list')
        .map((r) => [r.key, (Array.isArray(values[r.key]) ? (values[r.key] as string[]) : []).join('\n')]),
    ),
  );
  const setList = (key: string, text: string) => {
    setRaw((cur) => ({ ...cur, [key]: text }));
    setV((cur) => ({
      ...cur,
      [key]: text
        .split(/[\n,]+/)
        .map((x) => x.trim())
        .filter(Boolean),
    }));
  };
  const [busy, setBusy] = useState(false);
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const dirty = rows.some((r) => !r.locked && !same(v[r.key], values[r.key]));
  const save = async () => {
    const patchBody: Record<string, unknown> = {};
    for (const r of rows) if (!r.locked && !same(v[r.key], values[r.key])) patchBody[r.key] = v[r.key];
    setBusy(true);
    try {
      await patch('/org/policies', { [section]: patchBody } as DeepPartial<OrgPolicies>);
      toast({ message: t('common.savedChanges') });
      router.refresh();
    } catch (e) {
      toast({ message: errMsg(e), tone: 'err' });
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="card" aria-label={title}>
      {title ? (
        <div className="card-h">
          <div>
            <h2 className="h2">{title}</h2>
            {sub ? <div className="small muted">{sub}</div> : null}
          </div>
        </div>
      ) : null}
      {rows.map((r) => {
        const id = `pol-${section}-${r.key}`;
        if (r.hideWhen && v[r.hideWhen.key] === r.hideWhen.value) return null;
        if (r.kind === 'list') {
          const list = Array.isArray(v[r.key]) ? (v[r.key] as string[]) : [];
          return (
            <div className="set" key={r.key} style={{ alignItems: 'flex-start', flexWrap: 'wrap' }}>
              <div style={{ flex: '1 1 240px' }}>
                <label className="t1" htmlFor={id}>
                  {r.label}
                </label>
                {r.desc ? <div className="t2">{r.desc}</div> : null}
              </div>
              <div style={{ flex: '1 1 260px', maxWidth: 360 }}>
                <textarea
                  id={id}
                  className="input mono"
                  rows={3}
                  style={{ width: '100%', height: 'auto', padding: '8px 12px' }}
                  placeholder={r.placeholder}
                  disabled={!canEdit}
                  value={raw[r.key] ?? list.join('\n')}
                  onChange={(e) => setList(r.key, e.target.value)}
                />
                {r.network ? (
                  <NetworkHint
                    list={list}
                    from={v.from}
                    canEdit={canEdit}
                    onAdd={(ip) => {
                      const text = (raw[r.key] ?? '').trim();
                      setList(r.key, text ? `${text}\n${ip}` : ip);
                    }}
                  />
                ) : null}
              </div>
            </div>
          );
        }
        return (
          <div className="set" key={r.key}>
            <div>
              <label className="t1 st" htmlFor={id} style={{ display: 'flex' }}>
                {r.locked ? <Icon name="lock" label={t('settings.locked')} /> : null}
                {r.label}
              </label>
              {r.desc ? <div className="t2">{r.desc}</div> : null}
            </div>
            {r.kind === 'switch' ? (
              <input
                id={id}
                type="checkbox"
                className="sw"
                checked={Boolean(v[r.key])}
                disabled={r.locked || !canEdit}
                onChange={(e) => setV({ ...v, [r.key]: e.target.checked })}
              />
            ) : (
              <select
                id={id}
                className="input"
                style={{ width: r.width ?? 140 }}
                value={String(v[r.key])}
                disabled={r.locked || !canEdit}
                onChange={(e) => {
                  const raw = e.target.value;
                  const num = Number(raw);
                  setV({ ...v, [r.key]: typeof values[r.key] === 'number' && !Number.isNaN(num) ? num : raw });
                }}
              >
                {(r.options ?? []).map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            )}
          </div>
        );
      })}
      {foot || footExtra || canEdit ? (
        <div className="card-f">
          <span>{foot}</span>
          <span style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            {footExtra}
            {canEdit && rows.some((r) => !r.locked) ? (
              <button type="button" className="btn btn-primary btn-sm" disabled={!dirty || busy} onClick={save}>
                {t('common.save')}
              </button>
            ) : null}
          </span>
        </div>
      ) : null}
    </section>
  );
}
