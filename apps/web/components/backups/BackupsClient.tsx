'use client';

import type { OrgPolicies } from '@pc/core';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { patch, post } from '@/lib/client-api';
import { Icon } from '../Icon';
import { useT } from '../i18n/I18nProvider';
import { Option } from '../ui/Modal';
import { useToast } from '../ui/Toast';
import { useApiError } from '../ui/useApiError';

type Backup = OrgPolicies['backup'];

function useSavePolicy() {
  const { t } = useT();
  const router = useRouter();
  const toast = useToast();
  const errMsg = useApiError();
  const [busy, setBusy] = useState(false);
  const save = async (backup: Partial<Backup>) => {
    setBusy(true);
    try {
      await patch('/org/policies', { backup });
      toast({ message: t('common.savedChanges') });
      router.refresh();
      return true;
    } catch (e) {
      toast({ message: errMsg(e), tone: 'err' });
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { save, busy };
}

export function EnableOffsite({ machineIds }: { machineIds: string[] }) {
  const { t } = useT();
  const router = useRouter();
  const toast = useToast();
  const errMsg = useApiError();
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      className="btn btn-secondary btn-sm"
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        try {
          await post('/backups/offsite', { machineIds });
          toast({ message: t('backups.offsiteEnabled', { count: machineIds.length }) });
          router.refresh();
        } catch (e) {
          toast({ message: errMsg(e), tone: 'err' });
        } finally {
          setBusy(false);
        }
      }}
    >
      {t('backups.enableFor', { count: machineIds.length })}
    </button>
  );
}

export function Destinations({ policy, canEdit }: { policy: Backup; canEdit: boolean }) {
  const { t } = useT();
  const { save, busy } = useSavePolicy();
  const [dest, setDest] = useState<Backup['offsite']>(policy.offsite);
  const [s3, setS3] = useState({
    endpoint: policy.s3?.endpoint ?? '',
    bucket: policy.s3?.bucket ?? '',
    accessKeyId: policy.s3?.accessKeyId ?? '',
    objectLock: policy.s3?.objectLock ?? true,
  });
  const [secret, setSecret] = useState('');
  const secretSet = Boolean(policy.s3?.secretKeySet);
  const s3Valid = dest !== 's3' || (s3.endpoint.trim() && s3.bucket.trim() && s3.accessKeyId.trim());
  return (
    <section className="card" aria-labelledby="dest-h">
      <div className="card-h">
        <div>
          <h2 id="dest-h" className="h2">
            {t('backups.dest.title')}
          </h2>
          <div className="small muted">{t('backups.dest.sub')}</div>
        </div>
      </div>
      <div className="card-b" style={{ display: 'grid', gap: 16 }}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 12,
            padding: '12px 14px',
            borderRadius: 'var(--r-md)',
            boxShadow: 'var(--line)',
            flexWrap: 'wrap',
          }}
        >
          <span className="otile">
            <Icon name="server" />
          </span>
          <div style={{ flex: 1, minWidth: 200 }}>
            <div className="small muted">{t('backups.dest.localKind')}</div>
            <div style={{ fontWeight: 500 }}>{t('backups.dest.local')}</div>
          </div>
          <span className="st small">
            <span className="dot d-green" aria-hidden="true" />
            {t('backups.dest.connected')}
          </span>
        </div>
        <div>
          <div id="offsite-l" style={{ fontSize: 13, fontWeight: 500, marginBottom: 8 }}>
            {t('backups.dest.offsite')}
          </div>
          <div className="grid g2" role="radiogroup" aria-labelledby="offsite-l">
            <Option
              selected={dest === 'pc_cloud'}
              onSelect={() => canEdit && setDest('pc_cloud')}
              disabled={!canEdit}
              title={t('backups.dest.pc')}
              desc={t('backups.dest.pcD')}
              tag={<span className="badge b-green">{t('backups.dest.pcTag')}</span>}
            />
            <Option
              selected={dest === 's3'}
              onSelect={() => canEdit && setDest('s3')}
              disabled={!canEdit}
              title={t('backups.dest.s3')}
              desc={t('backups.dest.s3D')}
              tag={<span className="badge">{t('backups.dest.s3Tag')}</span>}
            />
          </div>
        </div>
        {dest === 's3' ? (
          <>
            <div className="grid g2">
              <label className="field">
                <span className="lbl">{t('backups.dest.endpoint')}</span>
                <input
                  className="input"
                  value={s3.endpoint}
                  onChange={(e) => setS3({ ...s3, endpoint: e.target.value })}
                  placeholder="https://s3.ap-southeast-1.amazonaws.com"
                  disabled={!canEdit}
                />
              </label>
              <label className="field">
                <span className="lbl">{t('backups.dest.bucket')}</span>
                <input
                  className="input"
                  value={s3.bucket}
                  onChange={(e) => setS3({ ...s3, bucket: e.target.value })}
                  placeholder="minhan-backup"
                  disabled={!canEdit}
                />
              </label>
              <label className="field">
                <span className="lbl">{t('backups.dest.accessKey')}</span>
                <input
                  className="input mono"
                  value={s3.accessKeyId}
                  onChange={(e) => setS3({ ...s3, accessKeyId: e.target.value })}
                  placeholder="[ACCESS KEY]"
                  disabled={!canEdit}
                  autoComplete="off"
                />
              </label>
              <label className="field">
                <span className="lbl">{t('backups.dest.secretKey')}</span>
                <input
                  className="input mono"
                  type="password"
                  value={secret}
                  onChange={(e) => setSecret(e.target.value)}
                  placeholder={secretSet ? '••••••••••••' : '[SECRET KEY]'}
                  disabled={!canEdit}
                  autoComplete="new-password"
                />
                <span className="help">{secretSet ? t('backups.dest.secretSet') : t('backups.dest.secretHelp')}</span>
              </label>
            </div>
            <label className="check-li">
              <input
                type="checkbox"
                className="chk"
                checked={s3.objectLock}
                onChange={(e) => setS3({ ...s3, objectLock: e.target.checked })}
                disabled={!canEdit}
              />
              {t('backups.dest.objectLock')}
            </label>
            <div className="note">
              <Icon name="info" />
              <span>{t('backups.dest.s3Note')}</span>
            </div>
          </>
        ) : null}
      </div>
      <div className="card-f">
        <span>{dest === 'pc_cloud' ? t('backups.dest.pcFoot') : t('backups.dest.s3Foot')}</span>
        {canEdit ? (
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={
              busy ||
              !s3Valid ||
              (dest === policy.offsite && dest === 'pc_cloud') ||
              (dest === 's3' && !secret && !secretSet)
            }
            onClick={async () => {
              const ok = await save(
                dest === 's3'
                  ? {
                      offsite: 's3',
                      s3: {
                        ...s3,
                        endpoint: s3.endpoint.trim(),
                        bucket: s3.bucket.trim(),
                        accessKeyId: s3.accessKeyId.trim(),
                        ...(secret ? { secretAccessKey: secret } : {}),
                      },
                    }
                  : { offsite: 'pc_cloud' },
              );
              if (ok) setSecret('');
            }}
          >
            {t('common.save')}
          </button>
        ) : null}
      </div>
    </section>
  );
}

export function Schedule({ policy, canEdit }: { policy: Backup; canEdit: boolean }) {
  const { t } = useT();
  const { save, busy } = useSavePolicy();
  const [v, setV] = useState({
    schedule: policy.schedule,
    keepDaily: String(policy.keepDaily),
    keepWeekly: String(policy.keepWeekly),
    keepMonthly: String(policy.keepMonthly),
    immutableDays: policy.immutableDays,
  });
  const n = (s: string) => Math.max(0, Math.min(365, Number.parseInt(s, 10) || 0));
  const dirty =
    v.schedule !== policy.schedule ||
    n(v.keepDaily) !== policy.keepDaily ||
    n(v.keepWeekly) !== policy.keepWeekly ||
    n(v.keepMonthly) !== policy.keepMonthly ||
    v.immutableDays !== policy.immutableDays;
  return (
    <section className="card" aria-labelledby="sch-h">
      <div className="card-b" style={{ display: 'grid', gap: 14 }}>
        <h2 id="sch-h" className="h2">
          {t('backups.sch.title')}
        </h2>
        <label className="field">
          <span className="lbl">{t('backups.sch.when')}</span>
          <select
            className="input"
            value={v.schedule}
            disabled={!canEdit}
            onChange={(e) => setV({ ...v, schedule: e.target.value as Backup['schedule'] })}
          >
            <option value="daily_2300">{t('backups.sch.daily')}</option>
            <option value="twice_daily">{t('backups.sch.twice')}</option>
          </select>
        </label>
        <div className="grid" style={{ gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 12 }}>
          {(['keepDaily', 'keepWeekly', 'keepMonthly'] as const).map((k) => (
            <label className="field" key={k}>
              <span className="lbl">{t(`backups.sch.${k}`)}</span>
              <input
                className="input num"
                inputMode="numeric"
                value={v[k]}
                disabled={!canEdit}
                onChange={(e) => setV({ ...v, [k]: e.target.value.replace(/\D/g, '').slice(0, 3) })}
              />
            </label>
          ))}
        </div>
        <label className="field">
          <span className="lbl">{t('backups.sch.immutable')}</span>
          <select
            className="input"
            value={v.immutableDays}
            disabled={!canEdit}
            onChange={(e) => setV({ ...v, immutableDays: Number(e.target.value) as 30 | 90 })}
          >
            <option value={30}>{t('backups.sch.days', { n: 30 })}</option>
            <option value={90}>{t('backups.sch.days', { n: 90 })}</option>
          </select>
        </label>
      </div>
      <div className="card-f">
        <span>{t('backups.sch.foot')}</span>
        {canEdit ? (
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={!dirty || busy}
            onClick={() =>
              save({
                schedule: v.schedule,
                keepDaily: n(v.keepDaily),
                keepWeekly: n(v.keepWeekly),
                keepMonthly: n(v.keepMonthly),
                immutableDays: v.immutableDays,
              })
            }
          >
            {t('common.save')}
          </button>
        ) : null}
      </div>
    </section>
  );
}

export function AutoFailover({
  on,
  canEdit,
  label,
  desc,
}: {
  on: boolean;
  canEdit: boolean;
  label: string;
  desc: string;
}) {
  const { save, busy } = useSavePolicy();
  const [v, setV] = useState(on);
  return (
    <label className="set">
      <span>
        <span className="t1" style={{ display: 'block' }}>
          {label}
        </span>
        <span className="t2" style={{ display: 'block' }}>
          {desc}
        </span>
      </span>
      <input
        type="checkbox"
        className="sw"
        checked={v}
        disabled={!canEdit || busy}
        onChange={async (e) => {
          const next = e.target.checked;
          setV(next);
          if (!(await save({ autoFailover: next }))) setV(!next);
        }}
      />
    </label>
  );
}
