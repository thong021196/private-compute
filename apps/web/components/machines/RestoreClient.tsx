'use client';

import type { BackupEntryDto, JobDto, MachineDto, RestoreTargetDto } from '@pc/core';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from '@/components/ui/Link';
import { get, post, qs } from '@/lib/client-api';
import { jobErrorMessage } from '@/lib/job-errors';
import { Icon } from '../Icon';
import { useT } from '../i18n/I18nProvider';
import { useBatchJobs } from '../jobs/useBatchJobs';
import { Modal, Option, OptionGroup } from '../ui/Modal';
import { useToast } from '../ui/Toast';
import { useApiError } from '../ui/useApiError';

export interface RestoreBackup {
  id: string;
  startedAt: string;
  finishedAt?: string | null;
  sizeBytes: number;
  status: string;
  restorable?: boolean;
}

interface MachineInfo {
  id: string;
  name: string;
  /** Its files are backed up one by one, not the computer as a whole. */
  filesOnly: boolean;
  status: string;
  ramMb: number;
}

const whenOf = (b: RestoreBackup) => b.finishedAt ?? b.startedAt;

/** Job progress card shared by both wizards: step list from the job's `step`, translated failure. */
function RestoreProgress({
  batchId,
  steps,
  onDone,
}: {
  batchId: string;
  steps: string[];
  onDone?: (job: JobDto) => void;
}) {
  const { t, td } = useT();
  const { jobs, done } = useBatchJobs(batchId);
  const job = jobs[0];
  const [reported, setReported] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: report once per batch
  useEffect(() => {
    if (done && job && !reported) {
      setReported(true);
      onDone?.(job);
    }
  }, [done, job, reported]);
  const current = job ? (job.status === 'queued' ? 'queued' : job.step) : 'queued';
  const idx = Math.max(0, steps.indexOf(current));
  const failed = job?.status === 'failed' || job?.status === 'cancelled';
  return (
    <div aria-live="polite">
      <ol style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 6 }}>
        {steps.map((s, i) => {
          const state =
            job?.status === 'succeeded' || i < idx ? 'done' : i === idx ? (failed ? 'failed' : 'now') : 'todo';
          return (
            <li key={s} className="check-li" style={{ opacity: state === 'todo' ? 0.55 : 1 }}>
              {state === 'done' ? (
                <span className="ok">
                  <Icon name="check" />
                </span>
              ) : state === 'failed' ? (
                <span className="err-t">
                  <Icon name="alert" />
                </span>
              ) : state === 'now' ? (
                <span className="spin" aria-hidden="true" />
              ) : (
                <span className="muted">
                  <Icon name="clock" />
                </span>
              )}
              <span>{td(`machines.restore.steps.${s}`, undefined, s)}</span>
            </li>
          );
        })}
      </ol>
      {failed && job ? (
        <div className="note err" role="alert" style={{ marginTop: 12 }}>
          <Icon name="alert" />
          <span data-error-code={job.errorCode ?? ''}>{jobErrorMessage(td, job)}</span>
        </div>
      ) : null}
      {!done ? (
        <p className="small muted" style={{ margin: '12px 0 0' }}>
          {t('machines.restore.background')}
        </p>
      ) : null}
    </div>
  );
}

function BackupPicker({
  backups,
  value,
  onChange,
  label,
}: {
  backups: RestoreBackup[];
  value: string | null;
  onChange: (id: string) => void;
  label: string;
}) {
  const { t, fmt } = useT();
  const list = backups.filter((b) => b.restorable);
  if (list.length === 0)
    return (
      <div className="note warn">
        <Icon name="alert" />
        <span>{t('machines.restore.noRestorable')}</span>
      </div>
    );
  return (
    <OptionGroup label={label}>
      {list.map((b) => (
        <Option
          key={b.id}
          selected={value === b.id}
          onSelect={() => onChange(b.id)}
          title={<span className="num">{fmt.dateTime(whenOf(b))}</span>}
          desc={b.sizeBytes ? fmt.bytes(b.sizeBytes) : t('common.dash')}
        />
      ))}
    </OptionGroup>
  );
}

/** Browse a backup (host agent lists folders) and pick one file or folder. */
function BackupBrowser({
  machineId,
  backupId,
  selected,
  onSelect,
}: {
  machineId: string;
  backupId: string;
  selected: BackupEntryDto | null;
  onSelect: (e: BackupEntryDto | null) => void;
}) {
  const { t, fmt } = useT();
  const errMsg = useApiError();
  const [path, setPath] = useState('/');
  const [data, setData] = useState<{ path: string; parent: string | null; entries: BackupEntryDto[] } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const load = useCallback(
    async (p: string) => {
      setLoading(true);
      setErr(null);
      try {
        const r = await get<{ path: string; parent: string | null; entries: BackupEntryDto[] }>(
          `/machines/${machineId}/backups/${backupId}/files${qs({ path: p })}`,
        );
        setData(r);
        setPath(r.path);
      } catch (e) {
        setErr(errMsg(e));
      } finally {
        setLoading(false);
      }
    },
    [machineId, backupId, errMsg],
  );
  useEffect(() => {
    load('/');
  }, [load]);
  const crumbs = useMemo(() => {
    if (path === '/') return [] as { label: string; path: string }[];
    const win = /^[A-Za-z]:/.test(path);
    const parts = win ? path.split('\\').filter(Boolean) : path.split('/').filter(Boolean);
    return parts.map((label, i) => ({
      label,
      path: win ? (i === 0 ? `${label}\\` : parts.slice(0, i + 1).join('\\')) : `/${parts.slice(0, i + 1).join('/')}`,
    }));
  }, [path]);
  return (
    <div style={{ display: 'grid', gap: 10 }}>
      <nav
        aria-label={t('machines.restore.crumbs')}
        className="small"
        style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}
      >
        <button type="button" className="link" onClick={() => load('/')} disabled={loading}>
          {t('machines.restore.top')}
        </button>
        {crumbs.map((c) => (
          <span key={c.path} style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
            <span className="muted" aria-hidden="true">
              /
            </span>
            <button type="button" className="link mono" onClick={() => load(c.path)} disabled={loading}>
              {c.label}
            </button>
          </span>
        ))}
      </nav>
      <div className="card" style={{ maxHeight: 320, overflow: 'auto' }}>
        {loading ? (
          <div className="li small muted" role="status">
            <span className="spin" aria-hidden="true" />
            {t('machines.restore.loading')}
          </div>
        ) : err ? (
          <div className="note err" role="alert" style={{ margin: 12 }}>
            <Icon name="alert" />
            <span>{err}</span>
          </div>
        ) : (
          <div className="list" role="listbox" aria-label={t('machines.restore.fileS2')}>
            {data?.parent !== null && data?.parent !== undefined ? (
              <button type="button" className="li small" onClick={() => load(data.parent ?? '/')}>
                <Icon name="left" />
                {t('machines.restore.up')}
              </button>
            ) : null}
            {data && data.entries.length === 0 ? (
              <div className="li small muted">{t('machines.restore.emptyFolder')}</div>
            ) : null}
            {data?.entries.map((e) => {
              const on = selected?.path === e.path;
              return (
                <div key={e.path} className="li small" style={{ background: on ? 'var(--bg2)' : undefined, gap: 8 }}>
                  <button
                    type="button"
                    role="option"
                    aria-selected={on}
                    aria-label={t('machines.restore.choose', { name: e.name })}
                    className="btn btn-ghost btn-sm"
                    style={{ flex: 1, justifyContent: 'flex-start', minWidth: 0 }}
                    onClick={() => onSelect(on ? null : e)}
                    disabled={e.type === 'other' || path === '/'}
                  >
                    <span className={on ? 'radio on' : 'radio'} aria-hidden="true" style={{ flex: 'none' }} />
                    <Icon name={e.type === 'dir' ? 'folder' : 'log'} />
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{e.name}</span>
                  </button>
                  <span className="muted num nw" style={{ flex: 'none' }}>
                    {e.type === 'file' ? fmt.bytes(e.size) : e.modifiedAt ? fmt.short(e.modifiedAt) : ''}
                  </span>
                  {e.type === 'dir' ? (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm icon-btn"
                      aria-label={t('machines.restore.open', { name: e.name })}
                      onClick={() => {
                        onSelect(null);
                        load(e.path);
                      }}
                    >
                      <Icon name="right" />
                    </button>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </div>
      <p className="small muted" style={{ margin: 0 }}>
        {selected ? t('machines.restore.selected', { name: selected.path }) : t('machines.restore.browseHint')}
      </p>
    </div>
  );
}

/** "Get a file back": backup → browse → restore into a "Restored <date>" folder, with job progress. */
export function RestoreFileWizard({
  machine,
  backups,
  open,
  onClose,
  initialBackupId,
}: {
  machine: MachineInfo;
  backups: RestoreBackup[];
  open: boolean;
  onClose: () => void;
  initialBackupId?: string | null;
}) {
  const { t } = useT();
  const errMsg = useApiError();
  const restorable = backups.filter((b) => b.restorable);
  const [step, setStep] = useState(initialBackupId ? 2 : 1);
  const [backupId, setBackupId] = useState<string | null>(initialBackupId ?? restorable[0]?.id ?? null);
  const [entry, setEntry] = useState<BackupEntryDto | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [run, setRun] = useState<{ batchId: string; folderName: string } | null>(null);
  const [restoredTo, setRestoredTo] = useState<string | null>(null);
  const router = useRouter();
  // Such files can go to another computer, for when the first is lost.
  const [others, setOthers] = useState<{ id: string; name: string }[]>([]);
  const running = machine.status === 'running';
  const [target, setTarget] = useState(running ? machine.id : '');
  useEffect(() => {
    if (!machine.filesOnly) return;
    get<{ items: MachineDto[] }>(`/machines${qs({ limit: 100 })}`)
      .then((r) => {
        const usable = r.items.filter((m) => m.id !== machine.id && m.backupMode === 'files' && m.status === 'running');
        setOthers(usable);
        setTarget((now) => now || (usable[0]?.id ?? ''));
      })
      .catch(() => {});
  }, [machine]);
  const start = async () => {
    if (!backupId || !entry) return;
    setBusy(true);
    setErr(null);
    try {
      const r = await post<{ jobId: string; batchId: string; folderName: string }>(
        `/machines/${machine.id}/restore-file`,
        {
          backupId,
          path: entry.path,
          targetMachineId: target === machine.id ? undefined : target,
        },
      );
      setRun({ batchId: r.batchId, folderName: r.folderName });
      setStep(3);
    } catch (e) {
      setErr(errMsg(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t('machines.restore.fileTitle')}
      eyebrow={machine.name}
      steps={{ total: 3, current: step }}
      footer={
        step === 3 ? (
          <button type="button" className="btn btn-primary" onClick={onClose}>
            {t('common.close')}
          </button>
        ) : (
          <>
            <button type="button" className="btn btn-ghost" onClick={step === 1 ? onClose : () => setStep(1)}>
              {step === 1 ? t('common.cancel') : t('common.back')}
            </button>
            {step === 1 ? (
              <button type="button" className="btn btn-primary" disabled={!backupId} onClick={() => setStep(2)}>
                {t('common.continue')}
              </button>
            ) : (
              <button type="button" className="btn btn-primary" disabled={!entry || busy || !target} onClick={start}>
                {busy ? <span className="spin" aria-hidden="true" /> : <Icon name="download" />}
                {t('machines.restore.start')}
              </button>
            )}
          </>
        )
      }
    >
      {step === 1 ? (
        <>
          <p className="small muted" style={{ margin: '0 0 12px' }}>
            {t('machines.restore.pickBackup')}
          </p>
          <BackupPicker
            backups={backups}
            value={backupId}
            onChange={setBackupId}
            label={t('machines.restore.fileS1')}
          />
        </>
      ) : step === 2 && backupId ? (
        <div style={{ display: 'grid', gap: 12 }}>
          {!target ? (
            <div className="note warn">
              <Icon name="alert" />
              <span>{t('machines.restore.needsRunning')}</span>
            </div>
          ) : null}
          <BackupBrowser machineId={machine.id} backupId={backupId} selected={entry} onSelect={setEntry} />
          {others.length > 0 ? (
            <label className="field">
              <span className="lbl">{t('machines.restore.target')}</span>
              <select className="input" value={target} onChange={(e) => setTarget(e.target.value)}>
                {running ? <option value={machine.id}>{machine.name}</option> : null}
                {others.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          <div className="note">
            <Icon name="info" />
            <span>{t('machines.restore.whereNoteShort')}</span>
          </div>
          {err ? (
            <div className="note err" role="alert">
              <Icon name="alert" />
              <span>{err}</span>
            </div>
          ) : null}
        </div>
      ) : run ? (
        <div style={{ display: 'grid', gap: 12 }}>
          <div className="note">
            <Icon name="folder" />
            <span>{t('machines.restore.whereNote', { folder: run.folderName })}</span>
          </div>
          <RestoreProgress
            batchId={run.batchId}
            steps={['queued', 'preparing', 'opening_backup', 'copying_files', 'done']}
            onDone={(job) => {
              if (job.status === 'succeeded') setRestoredTo(job.restoredTo ?? run.folderName);
              router.refresh();
            }}
          />
          {restoredTo ? (
            <div className="note" role="status">
              <Icon name="check" />
              <span style={{ wordBreak: 'break-word' }}>{t('machines.restore.fileDone', { path: restoredTo })}</span>
            </div>
          ) : null}
        </div>
      ) : null}
    </Modal>
  );
}

/** "Restore whole computer" (owners/admins): backup → in place or copy (server with room) → confirm → progress. */
export function RestoreMachineWizard({
  machine,
  backups,
  open,
  onClose,
  locale,
  orgLocale,
}: {
  machine: MachineInfo;
  backups: RestoreBackup[];
  open: boolean;
  onClose: () => void;
  locale: string;
  /** The default copy name is made in the organization's language (as core names it). */
  orgLocale: string;
}) {
  const { t, fmt } = useT();
  const errMsg = useApiError();
  const router = useRouter();
  const toast = useToast();
  const restorable = backups.filter((b) => b.restorable);
  const [step, setStep] = useState(1);
  const [backupId, setBackupId] = useState<string | null>(restorable[0]?.id ?? null);
  const [mode, setMode] = useState<'in_place' | 'copy'>('copy');
  const [targets, setTargets] = useState<RestoreTargetDto[] | null>(null);
  const [hostId, setHostId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [run, setRun] = useState<{ batchId: string; machineId: string; name: string } | null>(null);
  const suffix = orgLocale === 'en' ? ' (restored)' : ' (khôi phục)';
  const defaultName = `${machine.name.slice(0, 40 - suffix.length)}${suffix}`;
  const [ok, setOk] = useState(false);
  const backup = restorable.find((b) => b.id === backupId) ?? null;
  const when = backup ? fmt.dateTime(whenOf(backup)) : '';

  useEffect(() => {
    if (step !== 2 || !backupId) return;
    let alive = true;
    get<{ items: RestoreTargetDto[] }>(`/machines/${machine.id}/restore-targets${qs({ backupId })}`)
      .then((r) => {
        if (!alive) return;
        setTargets(r.items);
        setHostId(
          (cur) =>
            cur ?? r.items.find((x) => x.fits && x.holdsBackup)?.hostId ?? r.items.find((x) => x.fits)?.hostId ?? null,
        );
      })
      .catch((e) => alive && setErr(errMsg(e)));
    return () => {
      alive = false;
    };
  }, [step, backupId, machine.id, errMsg]);

  const host = targets?.find((h) => h.hostId === hostId) ?? null;
  const canNext =
    step === 1
      ? !!backupId
      : step === 2
        ? mode === 'in_place' || (!!host && host.fits)
        : step === 3
          ? mode === 'copy' || confirm.trim() === machine.name
          : false;
  const start = async () => {
    if (!backupId) return;
    setBusy(true);
    setErr(null);
    try {
      const r = await post<{ jobId: string; batchId: string; machineId: string; name: string }>(
        `/machines/${machine.id}/restore`,
        mode === 'in_place'
          ? { mode, backupId, confirmName: confirm }
          : { mode, backupId, hostId, ...(name.trim() ? { name: name.trim() } : {}) },
      );
      setRun({ batchId: r.batchId, machineId: r.machineId, name: r.name });
      setStep(4);
      toast({ message: t('machines.restore.started') });
    } catch (e) {
      setErr(errMsg(e));
    } finally {
      setBusy(false);
    }
  };
  const titles = [
    '',
    t('machines.restore.vmS1'),
    t('machines.restore.vmS2'),
    t('machines.restore.vmS3'),
    t('machines.restore.vmS4'),
  ];
  const steps =
    mode === 'in_place'
      ? ['queued', 'preparing', 'opening_backup', 'stopping', 'replacing_disk', 'starting', 'done']
      : ['queued', 'preparing', 'opening_backup', 'creating_copy', 'starting', 'done'];
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t('machines.restore.vmTitle')}
      eyebrow={`${machine.name} · ${titles[step] ?? ''}`}
      steps={{ total: 4, current: step }}
      footer={
        step === 4 ? (
          <>
            {ok && run && mode === 'copy' ? (
              <Link href={`/${locale}/app/machines/${run.machineId}`} className="btn btn-secondary">
                {t('machines.restore.openCopy')}
              </Link>
            ) : null}
            <button type="button" className="btn btn-primary" onClick={onClose}>
              {t('common.close')}
            </button>
          </>
        ) : (
          <>
            <button type="button" className="btn btn-ghost" onClick={step === 1 ? onClose : () => setStep(step - 1)}>
              {step === 1 ? t('common.cancel') : t('common.back')}
            </button>
            {step < 3 ? (
              <button type="button" className="btn btn-primary" disabled={!canNext} onClick={() => setStep(step + 1)}>
                {t('common.continue')}
              </button>
            ) : (
              <button
                type="button"
                className={mode === 'in_place' ? 'btn btn-danger' : 'btn btn-primary'}
                disabled={!canNext || busy}
                onClick={start}
              >
                {busy ? <span className="spin" aria-hidden="true" /> : <Icon name="refresh" />}
                {mode === 'in_place' ? t('machines.restore.startInPlace') : t('machines.restore.startCopy')}
              </button>
            )}
          </>
        )
      }
    >
      {step === 1 ? (
        <BackupPicker backups={backups} value={backupId} onChange={setBackupId} label={t('machines.restore.vmS1')} />
      ) : step === 2 ? (
        <div style={{ display: 'grid', gap: 16 }}>
          <OptionGroup label={t('machines.restore.vmS2')}>
            <Option
              selected={mode === 'copy'}
              onSelect={() => setMode('copy')}
              title={t('machines.restore.copy')}
              desc={t('machines.restore.copyD')}
            />
            <Option
              selected={mode === 'in_place'}
              onSelect={() => setMode('in_place')}
              title={t('machines.restore.inPlace')}
              desc={t('machines.restore.inPlaceD', { when })}
            />
          </OptionGroup>
          {mode === 'copy' ? (
            <>
              <label className="field">
                <span className="lbl">{t('machines.restore.copyName')}</span>
                <input
                  className="input"
                  value={name}
                  maxLength={40}
                  placeholder={defaultName}
                  onChange={(e) => setName(e.target.value)}
                />
              </label>
              <div className="field">
                <span className="lbl">{t('machines.restore.pickHost')}</span>
                {targets === null ? (
                  <div className="small muted" role="status">
                    <span className="spin" aria-hidden="true" /> {t('machines.restore.loading')}
                  </div>
                ) : (
                  <OptionGroup label={t('machines.restore.pickHost')}>
                    {targets.map((h) => (
                      <Option
                        key={h.hostId}
                        selected={hostId === h.hostId}
                        onSelect={() => setHostId(h.hostId)}
                        disabled={!h.fits}
                        title={h.name}
                        desc={
                          h.status !== 'online'
                            ? t('machines.restore.offline')
                            : t('machines.restore.hostFree', {
                                ram: fmt.ram(h.freeRamMb),
                                disk: fmt.num(h.freeDiskGb),
                              })
                        }
                        tag={
                          <span style={{ display: 'flex', gap: 6, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                            {h.holdsBackup ? <span className="badge">{t('machines.restore.holds')}</span> : null}
                            <span className={h.fits ? 'badge b-green' : 'badge b-red'}>
                              {h.fits ? t('machines.restore.fits') : t('machines.restore.noRoom')}
                            </span>
                          </span>
                        }
                      />
                    ))}
                  </OptionGroup>
                )}
                {host && !host.holdsBackup ? <span className="help">{t('machines.restore.otherHostNote')}</span> : null}
              </div>
            </>
          ) : null}
        </div>
      ) : step === 3 ? (
        mode === 'in_place' ? (
          <div style={{ display: 'grid', gap: 12 }}>
            <div className="note warn">
              <Icon name="alert" />
              <span>{t('machines.restore.confirmWarn', { name: machine.name, when })}</span>
            </div>
            <label className="field">
              <span className="lbl">{t('machines.restore.confirmLabel', { name: machine.name })}</span>
              <input
                className="input"
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                autoComplete="off"
                spellCheck={false}
                data-autofocus
              />
            </label>
          </div>
        ) : (
          <div className="note">
            <Icon name="info" />
            <span>
              {t('machines.restore.copySummary', {
                name: name.trim() || defaultName,
                host: host?.name ?? '',
                when,
              })}
            </span>
          </div>
        )
      ) : run ? (
        <div style={{ display: 'grid', gap: 12 }}>
          <RestoreProgress
            batchId={run.batchId}
            steps={steps}
            onDone={(job) => {
              setOk(job.status === 'succeeded');
              router.refresh();
            }}
          />
          {ok ? (
            <div className="note" role="status">
              <Icon name="check" />
              <span>
                {mode === 'in_place'
                  ? t('machines.restore.vmDone', { name: machine.name, when })
                  : t('machines.restore.copyDone', { name: run.name })}
              </span>
            </div>
          ) : null}
        </div>
      ) : null}
      {err && step !== 4 ? (
        <div className="note err" role="alert" style={{ marginTop: 12 }}>
          <Icon name="alert" />
          <span>{err}</span>
        </div>
      ) : null}
    </Modal>
  );
}

/**
 * Backups-tab buttons ("Restore a file", "Restore whole computer") + wizards. Opens from the URL too:
 * `?tab=backups&restore=file[&backup=<id>]` or `&restore=machine` (links from the Backups page and table rows).
 */
export function RestoreLaunchers({
  machine,
  backups,
  canMachine,
  locale,
  orgLocale,
}: {
  machine: MachineInfo;
  backups: RestoreBackup[];
  canMachine: boolean;
  locale: string;
  orgLocale: string;
}) {
  const { t } = useT();
  const sp = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const want = sp.get('restore');
  const wantBackup = sp.get('backup');
  const [open, setOpen] = useState<null | 'file' | 'machine'>(null);
  const [initial, setInitial] = useState<string | null>(null);
  useEffect(() => {
    if (want === 'file' || (want === 'machine' && canMachine)) {
      setInitial(wantBackup);
      setOpen(want);
    }
  }, [want, wantBackup, canMachine]);
  const close = () => {
    setOpen(null);
    if (want) {
      const next = new URLSearchParams(sp.toString());
      next.delete('restore');
      next.delete('backup');
      router.replace(`${pathname}?${next.toString()}`, { scroll: false });
    }
  };
  const none = !backups.some((b) => b.restorable);
  return (
    <>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => {
            setInitial(null);
            setOpen('file');
          }}
          disabled={none}
          title={none ? t('machines.restore.noRestorable') : undefined}
        >
          <Icon name="folder" />
          {t('machines.restore.fileBtn')}
        </button>
        {canMachine ? (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => setOpen('machine')}
            disabled={none}
            title={none ? t('machines.restore.noRestorable') : undefined}
          >
            <Icon name="refresh" />
            {t('machines.restore.machineBtn')}
          </button>
        ) : null}
      </div>
      {open === 'file' ? (
        <RestoreFileWizard machine={machine} backups={backups} open onClose={close} initialBackupId={initial} />
      ) : null}
      {open === 'machine' ? (
        <RestoreMachineWizard
          machine={machine}
          backups={backups}
          open
          onClose={close}
          locale={locale}
          orgLocale={orgLocale}
        />
      ) : null}
    </>
  );
}

/** /me: "Get a file back" for the employee's own machine (loads its backups on demand). */
export function MyRestoreFileButton({ machine }: { machine: MachineInfo }) {
  const { t } = useT();
  const errMsg = useApiError();
  const toast = useToast();
  const [backups, setBackups] = useState<RestoreBackup[] | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <>
      <button
        type="button"
        className="btn btn-ghost"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          try {
            const r = await get<{ items: RestoreBackup[] }>(`/machines/${machine.id}/backups`);
            if (!r.items.some((b) => b.restorable)) toast({ message: t('machines.restore.noRestorable') });
            else setBackups(r.items);
          } catch (e) {
            toast({ message: errMsg(e), tone: 'err' });
          } finally {
            setBusy(false);
          }
        }}
      >
        {busy ? <span className="spin" aria-hidden="true" /> : <Icon name="folder" />}
        {t('me.restore.getFile')}
      </button>
      {backups ? <RestoreFileWizard machine={machine} backups={backups} open onClose={() => setBackups(null)} /> : null}
    </>
  );
}
