'use client';

import type { OrgPolicies } from '@pc/core';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { patch } from '@/lib/client-api';
import { useT } from '../i18n/I18nProvider';
import { useToast } from '../ui/Toast';
import { useApiError } from '../ui/useApiError';

type Schedule = OrgPolicies['backup']['schedule'];

export function ScheduleCard({ schedule, canEdit }: { schedule: Schedule; canEdit: boolean }) {
  const { t } = useT();
  const router = useRouter();
  const toast = useToast();
  const errMsg = useApiError();
  const [value, setValue] = useState(schedule);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      await patch('/org/policies', { backup: { schedule: value } });
      toast({ message: t('common.savedChanges') });
      router.refresh();
    } catch (e) {
      toast({ message: errMsg(e), tone: 'err' });
    } finally {
      setBusy(false);
    }
  };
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
            value={value}
            disabled={!canEdit}
            onChange={(e) => setValue(e.target.value as Schedule)}
          >
            <option value="daily_2300">{t('backups.sch.daily')}</option>
            <option value="twice_daily">{t('backups.sch.twice')}</option>
          </select>
        </label>
      </div>
      <div className="card-f">
        <span>{t('backups.sch.foot')}</span>
        {canEdit ? (
          <button type="button" className="btn btn-primary btn-sm" disabled={value === schedule || busy} onClick={save}>
            {t('common.save')}
          </button>
        ) : null}
      </div>
    </section>
  );
}
