'use client';

import type { CloudCapDto } from '@pc/core';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { put } from '@/lib/client-api';
import { Icon } from '../Icon';
import { useT } from '../i18n/I18nProvider';
import { Meter } from '../ui/Status';
import { useToast } from '../ui/Toast';
import { useApiError } from '../ui/useApiError';

/** Digits only ("1.500.000" / "1,500,000" / "1 500 000" → 1500000); '' → null; anything else → NaN. */
function parseVnd(raw: string): number | null {
  const s = raw.replace(/[\s.,_]/g, '').replace(/(vnd|đ|₫)$/i, '');
  if (s === '') return null;
  return /^\d{1,13}$/.test(s) ? Number(s) : Number.NaN;
}

/**
 * Settings › Billing › Cloud spending cap (owner only): monthly cap in VND (empty = none) and what happens when it is
 * reached, plus this month's usage bar. Prices are placeholders, so without configured prices the bar explains that
 * the estimate (and therefore the cap) is not active yet.
 */
export function SpendCapCard({ initial }: { initial: CloudCapDto }) {
  const { t, fmt } = useT();
  const toast = useToast();
  const errMsg = useApiError();
  const router = useRouter();
  const [cap, setCap] = useState<CloudCapDto>(initial);
  const [amount, setAmount] = useState(initial.cloudCapVnd === null ? '' : fmt.num(initial.cloudCapVnd));
  const [onCap, setOnCap] = useState(initial.onCap);
  const [busy, setBusy] = useState(false);
  const parsed = parseVnd(amount);
  const invalid = Number.isNaN(parsed);
  const dirty = !invalid && (parsed !== cap.cloudCapVnd || onCap !== cap.onCap);
  const vnd = (n: number) => `${fmt.num(n)} VND`;
  const save = async () => {
    if (invalid) return;
    setBusy(true);
    try {
      const r = await put<CloudCapDto>('/org/billing/cap', { cloudCapVnd: parsed, onCap });
      setCap(r);
      setAmount(r.cloudCapVnd === null ? '' : fmt.num(r.cloudCapVnd));
      toast({ message: r.cloudCapVnd === null ? t('settings.billing.capCleared') : t('settings.billing.capSaved') });
      router.refresh();
    } catch (e) {
      toast({ message: errMsg(e), tone: 'err' });
    } finally {
      setBusy(false);
    }
  };
  const s = cap.spend;
  return (
    <section className="card" aria-labelledby="cap-h" data-testid="spend-cap">
      <div className="card-b">
        <h2 id="cap-h" className="h2">
          {t('settings.billing.capT')}
        </h2>
        <p className="small muted" style={{ margin: '4px 0 12px' }}>
          {t('settings.billing.capD')}
        </p>
        <div className="grid g2">
          <label className="field">
            <span className="lbl">{t('settings.billing.capAmount')}</span>
            <input
              className="input num"
              inputMode="numeric"
              value={amount}
              placeholder={t('settings.billing.capPh')}
              aria-invalid={invalid || undefined}
              aria-describedby="cap-help"
              onChange={(e) => setAmount(e.target.value)}
              onBlur={() => {
                const v = parseVnd(amount);
                if (v !== null && !Number.isNaN(v)) setAmount(fmt.num(v));
              }}
            />
            <span id="cap-help" className={invalid ? 'help err-t' : 'help'}>
              {invalid ? t('settings.billing.capInvalid') : t('settings.billing.capHelp')}
            </span>
          </label>
          <label className="field">
            <span className="lbl">{t('settings.billing.capWhen')}</span>
            <select className="input" value={onCap} onChange={(e) => setOnCap(e.target.value as CloudCapDto['onCap'])}>
              <option value="notify">{t('settings.billing.capNotify')}</option>
              <option value="stop_new_backups">{t('settings.billing.capStop')}</option>
            </select>
            <span className="help">{t('settings.billing.capWhenHelp')}</span>
          </label>
        </div>
        <div style={{ marginTop: 16, display: 'grid', gap: 6 }} aria-live="polite">
          <div
            className="small"
            style={{ display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}
          >
            <span style={{ fontWeight: 500 }}>{t('settings.billing.capUsage')}</span>
            <span className="muted">
              {t('settings.billing.capUsageLine', { gb: fmt.num(s.cloudBackupGb), hours: fmt.num(s.failoverHours) })}
            </span>
          </div>
          {cap.usedPct !== null && s.estimatedVnd !== null && cap.cloudCapVnd !== null ? (
            <>
              <Meter
                ratio={Math.min(1, cap.usedPct / 100)}
                warn={cap.usedPct >= 80}
                label={t('settings.billing.capMeter')}
              />
              <div className="small muted" style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
                <span className="num">
                  {t('settings.billing.capEstimate', { amount: vnd(s.estimatedVnd), cap: vnd(cap.cloudCapVnd) })}
                </span>
                <span className={cap.usedPct >= 80 ? 'num warn-t' : 'num'}>
                  {t('settings.billing.capPct', { pct: fmt.num(Math.round(cap.usedPct)) })}
                </span>
              </div>
            </>
          ) : (
            <>
              <Meter ratio={0} label={t('settings.billing.capMeter')} />
              <div className="small muted">
                {cap.cloudCapVnd === null
                  ? t('settings.billing.capNoCap')
                  : t('settings.billing.capNoPrice', { price: t('common.pricePlaceholder') })}
              </div>
            </>
          )}
          {cap.alertsSent.length ? (
            <div className="small muted">
              {t('settings.billing.capSent', { list: cap.alertsSent.map((x) => `${x}%`).join(', ') })}
            </div>
          ) : null}
          {cap.blocking ? (
            <div className="note warn" role="status" style={{ marginTop: 6 }}>
              <Icon name="alert" />
              <span>{t('settings.billing.capBlocking')}</span>
            </div>
          ) : null}
        </div>
      </div>
      <div className="card-f">
        <span>{t('settings.billing.capAlerts')}</span>
        <button type="button" className="btn btn-primary btn-sm" disabled={busy || invalid || !dirty} onClick={save}>
          {busy ? <span className="spin" aria-hidden="true" /> : null}
          {t('common.save')}
        </button>
      </div>
    </section>
  );
}
