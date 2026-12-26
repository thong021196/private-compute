'use client';

import type { MachineDto } from '@pc/core';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import Link from '@/components/ui/Link';
import { post } from '@/lib/client-api';
import { backupClass, kindBadge, statusTone } from '@/lib/machine-ui';
import { Icon } from '../Icon';
import { useT } from '../i18n/I18nProvider';
import { useToast } from '../ui/Toast';
import { useApiError } from '../ui/useApiError';

type Action = 'start' | 'stop' | 'restart';

/** Machines table with row selection and bulk power actions (Undo for start/stop). */
export function MachineTable({
  rows,
  canPower,
  emptyAction,
  filtered,
}: {
  rows: MachineDto[];
  canPower: boolean;
  emptyAction?: React.ReactNode;
  /** A search or filter is on, so an empty table means no match rather than no computers. */
  filtered: boolean;
}) {
  const { t, locale } = useT();
  const router = useRouter();
  const toast = useToast();
  const errMsg = useApiError();
  const [checked, setChecked] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState<Action | null>(null);
  const ids = Object.keys(checked).filter((k) => checked[k]);
  const all = rows.length > 0 && rows.every((r) => checked[r.id]);

  const run = async (action: Action, machineIds: string[], silent = false) => {
    await post('/machines/power', { machineIds, action });
    if (!silent) router.refresh();
  };
  const bulk = async (action: Action) => {
    const target = rows.filter((r) => checked[r.id] && r.kind !== 'physical').map((r) => r.id);
    if (target.length === 0) return;
    setBusy(action);
    try {
      await run(action, target);
      setChecked({});
      const inverse: Action | null = action === 'start' ? 'stop' : action === 'stop' ? 'start' : null;
      toast({
        message: t(`machines.bulk.done.${action}`, { count: target.length }),
        undo: inverse
          ? async () => {
              try {
                await run(inverse, target);
                toast({ message: t('common.undone') });
              } catch (e) {
                toast({ message: errMsg(e), tone: 'err' });
              }
            }
          : undefined,
      });
    } catch (e) {
      toast({ message: errMsg(e), tone: 'err' });
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      {canPower && ids.length > 0 ? (
        <section className="bulk" aria-label={t('machines.bulk.label')}>
          <span style={{ flex: 1 }}>{t('machines.bulk.selected', { count: ids.length })}</span>
          <button type="button" className="btn btn-ghost btn-sm" disabled={!!busy} onClick={() => bulk('start')}>
            {busy === 'start' ? <span className="spin" aria-hidden="true" /> : <Icon name="play" />}
            {t('machines.action.start')}
          </button>
          <button type="button" className="btn btn-ghost btn-sm" disabled={!!busy} onClick={() => bulk('stop')}>
            {busy === 'stop' ? <span className="spin" aria-hidden="true" /> : <Icon name="power" />}
            {t('machines.action.stop')}
          </button>
          <button type="button" className="btn btn-ghost btn-sm" disabled={!!busy} onClick={() => bulk('restart')}>
            {busy === 'restart' ? <span className="spin" aria-hidden="true" /> : <Icon name="refresh" />}
            {t('machines.action.restart')}
          </button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setChecked({})}>
            {t('machines.bulk.clear')}
          </button>
        </section>
      ) : null}
      <div className="tbl">
        <table className="t">
          <thead>
            <tr>
              {canPower ? (
                <th scope="col" style={{ width: '4%' }}>
                  <input
                    type="checkbox"
                    className="chk"
                    aria-label={t('machines.bulk.selectAll')}
                    checked={all}
                    onChange={() => {
                      const next: Record<string, boolean> = {};
                      if (!all) for (const r of rows) next[r.id] = true;
                      setChecked(next);
                    }}
                  />
                </th>
              ) : null}
              <th scope="col" style={{ width: '21%', minWidth: 170 }}>
                {t('machines.col.machine')}
              </th>
              <th scope="col" style={{ width: '10%' }}>
                {t('machines.col.kind')}
              </th>
              <th scope="col" style={{ width: '14%' }}>
                {t('machines.col.user')}
              </th>
              <th scope="col" style={{ width: '15%' }}>
                {t('machines.col.host')}
              </th>
              <th scope="col" style={{ width: '13%' }}>
                {t('machines.col.spec')}
              </th>
              <th scope="col" style={{ width: '11%' }}>
                {t('machines.col.status')}
              </th>
              <th scope="col" style={{ width: '12%' }}>
                {t('machines.col.backup')}
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <MachineRow
                key={r.id}
                r={r}
                locale={locale}
                canPower={canPower}
                checked={!!checked[r.id]}
                onToggle={() => setChecked((c) => ({ ...c, [r.id]: !c[r.id] }))}
              />
            ))}
          </tbody>
        </table>
        {rows.length === 0 ? (
          <div className="empty">
            <div className="h3">{t(filtered ? 'machines.emptyT' : 'machines.noneT')}</div>
            <div className="small muted">{t(filtered ? 'machines.emptyD' : 'machines.noneD')}</div>
            {emptyAction}
          </div>
        ) : null}
      </div>
    </>
  );
}

function MachineRow({
  r,
  locale,
  canPower,
  checked,
  onToggle,
}: {
  r: MachineDto;
  locale: string;
  canPower: boolean;
  checked: boolean;
  onToggle: () => void;
}) {
  const { t, fmt } = useT();
  const user =
    r.kind === 'shared'
      ? t('machines.peopleCount', { count: r.accessCount })
      : (r.owner?.name ?? r.agent?.name ?? t('common.dash'));
  const spec =
    r.kind === 'physical' ? `${fmt.ram(r.ramMb)}` : t('common.spec', { vcpu: r.vcpu, ram: fmt.ram(r.ramMb) });
  return (
    <tr className={checked ? 'sel' : undefined}>
      {canPower ? (
        <td>
          <input
            type="checkbox"
            className="chk"
            aria-label={t('machines.bulk.select', { name: r.name })}
            checked={checked}
            onChange={onToggle}
          />
        </td>
      ) : null}
      <td>
        <Link href={`/${locale}/app/machines/${r.id}`} className="row-link">
          <span className="cell-main" style={{ display: 'block' }}>
            {r.name}
          </span>
          <span className="cell-sub">{r.os}</span>
        </Link>
      </td>
      <td>
        <span className={kindBadge(r.kind)}>{t(`common.kind.${r.kind}`)}</span>
      </td>
      <td>{user}</td>
      <td className="muted">
        {r.kind === 'physical' ? (r.location ?? t('common.dash')) : (r.hostName ?? t('common.dash'))}
      </td>
      <td className="num small nw">{spec}</td>
      <td className="nw">
        <span className="st">
          <span className={`dot d-${statusTone(r.status)}`} aria-hidden="true" />
          {t(`common.machineStatus.${r.status}`)}
        </span>
      </td>
      <td className={`small nw ${backupClass(r.backupMode)}`}>{t(`common.backupMode.${r.backupMode}`)}</td>
    </tr>
  );
}
