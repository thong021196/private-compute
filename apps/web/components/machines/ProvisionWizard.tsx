'use client';

import type { AgentDto, GroupDto, HostDto, JobDto, TemplateDto } from '@pc/core';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { get, post, qs } from '@/lib/client-api';
import { jobErrorMessage } from '@/lib/job-errors';
import { SIZES, type SizeKey, sizesFor } from '@/lib/machine-ui';
import { Icon } from '../Icon';
import { useT } from '../i18n/I18nProvider';
import { Modal, Option, OptionGroup } from '../ui/Modal';
import { type Person, PersonPicker } from '../ui/PersonPicker';
import { useToast } from '../ui/Toast';
import { useApiError } from '../ui/useApiError';
import { useLatest } from '../ui/useLatest';

type Who = 'user' | 'group' | 'shared' | 'agent';
const WHO: Who[] = ['user', 'group', 'shared', 'agent'];

interface Data {
  templates: TemplateDto[];
  hosts: HostDto[];
  groups: GroupDto[];
  agents: AgentDto[];
}

/** Primary "Provision computer" button + 6-step wizard. Opens automatically with ?new=1 (&tpl=, &host=). */
export function ProvisionLauncher({
  label,
  variant = 'primary',
  fileBackups,
}: {
  label?: string;
  variant?: 'primary' | 'secondary';
  /** Whether files on Ubuntu servers' computers are backed up here (PC_BACKUP_REMOTE). */
  fileBackups: boolean;
}) {
  const { t } = useT();
  const sp = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (sp.get('new') === '1') setOpen(true);
  }, [sp]);
  const close = () => {
    setOpen(false);
    if (sp.get('new')) {
      const next = new URLSearchParams(sp.toString());
      next.delete('new');
      next.delete('tpl');
      next.delete('host');
      const s = next.toString();
      router.replace(s ? `${pathname}?${s}` : pathname, { scroll: false });
    }
  };
  return (
    <>
      <button type="button" className={`btn btn-${variant}`} onClick={() => setOpen(true)}>
        <Icon name="plus" />
        {label ?? t('machines.provision')}
      </button>
      {open ? (
        <ProvisionWizard
          onClose={close}
          initialTemplate={sp.get('tpl')}
          initialHost={sp.get('host')}
          fileBackups={fileBackups}
        />
      ) : null}
    </>
  );
}

export function ProvisionWizard({
  onClose,
  initialTemplate,
  initialHost,
  fileBackups,
}: {
  onClose: () => void;
  initialTemplate?: string | null;
  initialHost?: string | null;
  fileBackups: boolean;
}) {
  const { t, td, fmt } = useT();
  const router = useRouter();
  const toast = useToast();
  const errMsg = useApiError();
  const errRef = useLatest(errMsg);
  const [step, setStep] = useState(1);
  const [data, setData] = useState<Data | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [who, setWho] = useState<Who>('user');
  const [tplId, setTplId] = useState<string | null>(initialTemplate ?? null);
  const [size, setSize] = useState<SizeKey>('medium');
  const [hostId, setHostId] = useState<string | null>(initialHost ?? null);
  const [person, setPerson] = useState<Person[]>([]);
  const [groupId, setGroupId] = useState<string | null>(null);
  const [sharedName, setSharedName] = useState('');
  const [sharedUsers, setSharedUsers] = useState<Person[]>([]);
  const [agentId, setAgentId] = useState<string>('');
  const [agentName, setAgentName] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitErr, setSubmitErr] = useState<string | null>(null);
  const [batch, setBatch] = useState<{ batchId: string; machineIds: string[]; jobIds: string[] } | null>(null);
  const [jobs, setJobs] = useState<JobDto[]>([]);

  useEffect(() => {
    let alive = true;
    Promise.all([
      get<TemplateDto[] | { items: TemplateDto[] }>('/templates'),
      get<{ items: HostDto[] }>(`/hosts${qs({ limit: 100 })}`),
      get<GroupDto[] | { items: GroupDto[] }>('/groups').catch(() => [] as GroupDto[]),
      get<{ items: AgentDto[] }>(`/agents${qs({ limit: 100 })}`).catch(() => ({ items: [] as AgentDto[] })),
    ])
      .then(([tp, hp, gp, ap]) => {
        if (!alive) return;
        const templates = Array.isArray(tp) ? tp : tp.items;
        const groups = Array.isArray(gp) ? gp : gp.items;
        setData({
          templates,
          hosts: hp.items,
          groups,
          agents: ap.items.filter((a) => !a.machine && a.status !== 'stopped'),
        });
        setTplId((cur) => cur ?? templates[0]?.id ?? null);
        setGroupId((cur) => cur ?? groups[0]?.id ?? null);
      })
      .catch((e) => alive && setLoadErr(errRef.current(e)));
    return () => {
      alive = false;
    };
  }, [errRef]);

  // AI agents work on Ubuntu only. Opened from a server's page: what that server has.
  const templates = useMemo(
    () =>
      (data?.templates ?? []).filter(
        (x) => (who !== 'agent' || x.aiCapable) && (!initialHost || x.hostIds.includes(initialHost)),
      ),
    [data, who, initialHost],
  );
  useEffect(() => {
    if (!data) return;
    setTplId((cur) => (templates.some((x) => x.id === cur) ? cur : (templates[0]?.id ?? null)));
    if (who === 'agent') setSize((s) => (s === 'large' ? 'medium' : s));
  }, [who, data, templates]);

  const group = data?.groups.find((g) => g.id === groupId) ?? null;
  const count = who === 'group' ? Math.max(1, group?.memberCount ?? 1) : 1;
  const needRamGb = SIZES[size].ramGb * count;
  const needDiskGb = SIZES[size].diskGb * count;
  const hostFit = useCallback(
    (h: HostDto) => {
      const freeRamGb = (h.ramMb - h.ramAllocatedMb) / 1024;
      const freeDiskGb = h.diskFreeGb;
      return {
        freeRamGb,
        freeDiskGb,
        fits:
          h.status === 'online' &&
          (size !== 'light' || h.platform === 'incus') &&
          freeRamGb >= needRamGb &&
          freeDiskGb >= needDiskGb,
      };
    },
    [needRamGb, needDiskGb, size],
  );
  const tpl = templates.find((x) => x.id === tplId) ?? null;
  const hostsSorted = useMemo(
    () =>
      (data?.hosts ?? [])
        .filter((h) => tpl?.hostIds.includes(h.id))
        .sort(
          (a, b) => Number(hostFit(b).fits) - Number(hostFit(a).fits) || hostFit(b).freeRamGb - hostFit(a).freeRamGb,
        ),
    [data, hostFit, tpl],
  );
  useEffect(() => {
    if (!data || step !== 3) return;
    const cur = hostsSorted.find((h) => h.id === hostId);
    if (!cur || !hostFit(cur).fits) {
      const best = hostsSorted.find((h) => hostFit(h).fits);
      if (best) setHostId(best.id);
    }
  }, [step, data, hostId, hostFit, hostsSorted]);

  // Before the sizes are shown: the usual one, or the largest that fits somewhere.
  const suggestSize = () => {
    const roomFor = (k: SizeKey) =>
      hostsSorted.some(
        (h) =>
          h.status === 'online' &&
          (k !== 'light' || h.platform === 'incus') &&
          h.ramMb - h.ramAllocatedMb >= SIZES[k].ramGb * 1024 * count &&
          h.diskFreeGb >= SIZES[k].diskGb * count,
      );
    if (tpl) setSize(sizesFor(tpl).findLast((k) => SIZES[k].ramGb <= SIZES[size].ramGb && roomFor(k)) ?? size);
  };

  const host = data?.hosts.find((h) => h.id === hostId) ?? null;
  const hostOk = host ? hostFit(host).fits : false;
  const step4Ok =
    who === 'user'
      ? person.length === 1
      : who === 'group'
        ? !!group
        : who === 'shared'
          ? sharedName.trim().length > 0 && sharedUsers.length > 0
          : true;

  // Poll background jobs while on the progress step.
  const pollRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!batch) return;
    let alive = true;
    const tick = async () => {
      try {
        const r = await get<{ items: JobDto[] }>(`/jobs${qs({ batchId: batch.batchId, limit: 100 })}`);
        if (!alive) return;
        setJobs(r.items);
        const finished =
          r.items.length > 0 &&
          r.items.every((j) => j.status === 'succeeded' || j.status === 'failed' || j.status === 'cancelled');
        if (!finished) pollRef.current = setTimeout(tick, 1500);
      } catch {
        if (alive) pollRef.current = setTimeout(tick, 3000);
      }
    };
    tick();
    return () => {
      alive = false;
      if (pollRef.current) clearTimeout(pollRef.current);
    };
  }, [batch]);

  const total = batch?.jobIds.length ?? count;
  const succeeded = jobs.filter((j) => j.status === 'succeeded').length;
  const failed = jobs.filter((j) => j.status === 'failed' || j.status === 'cancelled');
  const allDone = !!batch && jobs.length > 0 && succeeded + failed.length === jobs.length;
  useEffect(() => {
    if (allDone) router.refresh();
  }, [allDone, router]);
  const progress = jobs.length
    ? Math.round(jobs.reduce((s, j) => s + (j.status === 'succeeded' ? 100 : j.progress), 0) / jobs.length)
    : 0;

  const machineLabel = () => {
    if (who === 'user') return t('provision.nameFor', { name: (person[0]?.name ?? '').split(' ').slice(-1)[0] ?? '' });
    if (who === 'shared') return sharedName.trim();
    if (who === 'agent')
      return agentName.trim() || data?.agents.find((a) => a.id === agentId)?.name || t('provision.newAgentMachine');
    return group?.name ?? '';
  };

  const submit = async () => {
    if (!tpl || !host) return;
    setSubmitting(true);
    setSubmitErr(null);
    const target =
      who === 'user'
        ? { type: 'user', userId: person[0]?.userId }
        : who === 'group'
          ? { type: 'group', groupId }
          : who === 'shared'
            ? { type: 'shared', name: sharedName.trim(), userIds: sharedUsers.map((p) => p.userId) }
            : { type: 'agent', ...(agentId ? { agentId } : { name: agentName.trim() || undefined }) };
    try {
      const res = await post<{ batchId: string; machineIds: string[]; jobIds: string[] }>('/machines/provision', {
        target,
        templateId: tpl.id,
        size,
        hostId: host.id,
      });
      setBatch(res);
      setStep(6);
      router.refresh();
    } catch (e) {
      setSubmitErr(errMsg(e));
    } finally {
      setSubmitting(false);
    }
  };

  const finish = () => {
    if (batch) {
      toast({
        message:
          failed.length > 0
            ? t('provision.toastPartial', { ok: succeeded, total })
            : total > 1
              ? t('provision.toastMany', { count: total, group: group?.name ?? '' })
              : t('provision.toastOne', { name: machineLabel() }),
        tone: failed.length > 0 ? 'err' : 'default',
      });
    }
    router.refresh();
    onClose();
  };

  const titles = [
    '',
    t('provision.t1'),
    t('provision.t2'),
    t('provision.t3'),
    t('provision.t4'),
    t('provision.t5'),
    allDone ? t('provision.t6done') : t('provision.t6'),
  ];
  const progSteps: [string, string][] = [
    [t('provision.p1'), host?.name ?? ''],
    [t('provision.p2'), tpl?.name ?? ''],
    [t('provision.p3'), t('provision.p3s')],
    [t('provision.p4'), t('provision.p4s')],
    [t('provision.p5'), t('provision.p5s')],
  ];
  const STEP_KEYS = ['reserve_resources', 'create_disk', 'start_computer', 'create_user', 'notify'];
  const THRESHOLDS = [10, 35, 65, 85, 100];
  // Slowest job decides the shared checklist position.
  const slowest = jobs.length ? jobs.reduce((a, b) => (b.progress < a.progress ? b : a)) : null;
  const curIdx = slowest
    ? slowest.status === 'succeeded'
      ? STEP_KEYS.length
      : Math.max(
          STEP_KEYS.indexOf(slowest.step),
          THRESHOLDS.findIndex((x) => slowest.progress < x),
        )
    : 0;

  const nextDisabled =
    !data ||
    (step === 2 && !tpl) ||
    (step === 3 && (!host || !hostOk)) ||
    (step === 4 && !step4Ok) ||
    (step === 5 && submitting);

  const next = () => {
    if (step === 2) suggestSize();
    setStep(step + 1);
  };

  const footer = (
    <>
      <button
        type="button"
        className="btn btn-ghost"
        onClick={() => setStep((s) => Math.max(1, s - 1))}
        disabled={step <= 1 || step === 6}
      >
        {t('common.back')}
      </button>
      {step < 5 ? (
        <button type="button" className="btn btn-primary" onClick={next} disabled={nextDisabled}>
          {t('common.continue')}
        </button>
      ) : step === 5 ? (
        <button type="button" className="btn btn-primary" onClick={submit} disabled={nextDisabled}>
          {submitting ? <span className="spin" aria-hidden="true" /> : null}
          {count > 1 ? t('provision.createMany', { count }) : t('provision.createOne')}
        </button>
      ) : (
        <button type="button" className="btn btn-primary" onClick={finish}>
          {allDone ? t('common.done') : t('provision.runInBackground')}
        </button>
      )}
    </>
  );

  return (
    <Modal
      open
      wide
      onClose={step === 6 ? finish : onClose}
      overlayClose={step === 1}
      eyebrow={step < 6 ? t('provision.stepOf', { n: step, total: 5 }) : t('provision.background')}
      title={titles[step]}
      steps={{ total: 6, current: step }}
      footer={footer}
    >
      {loadErr ? (
        <div className="note err" role="alert">
          <Icon name="alert" />
          <span>{loadErr}</span>
        </div>
      ) : !data ? (
        <div style={{ display: 'grid', gap: 8 }} aria-busy="true">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="skel" style={{ height: 64 }} />
          ))}
        </div>
      ) : step === 1 ? (
        <OptionGroup label={titles[1] ?? ''}>
          {WHO.map((w) => (
            <Option
              key={w}
              selected={who === w}
              onSelect={() => setWho(w)}
              title={t(`provision.who.${w}`)}
              desc={t(`provision.who.${w}D`)}
            />
          ))}
        </OptionGroup>
      ) : step === 2 ? (
        templates.length === 0 ? (
          <div className="note warn">
            <Icon name="alert" />
            <span>{t(who === 'agent' ? 'provision.noUbuntu' : 'provision.noTemplates')}</span>
          </div>
        ) : (
          <OptionGroup label={titles[2] ?? ''}>
            {templates.map((x) => (
              <Option
                key={x.id}
                selected={tplId === x.id}
                onSelect={() => setTplId(x.id)}
                title={x.name}
                desc={`${x.os}${x.apps ? ` · ${x.apps}` : ''}`}
              />
            ))}
          </OptionGroup>
        )
      ) : step === 3 ? (
        <>
          {data.hosts.length === 0 ? (
            <div className="note warn">
              <Icon name="alert" />
              <span>{t('provision.noHosts')}</span>
            </div>
          ) : (
            <OptionGroup label={titles[3] ?? ''}>
              {hostsSorted.map((h) => {
                const f = hostFit(h);
                const used = h.ramMb ? h.ramAllocatedMb / h.ramMb : 0;
                return (
                  <Option
                    key={h.id}
                    selected={hostId === h.id}
                    onSelect={() => setHostId(h.id)}
                    disabled={!f.fits}
                    title={h.name}
                    desc={
                      h.status !== 'online'
                        ? t('provision.hostOffline')
                        : t('provision.free', {
                            ram: fmt.dec(Math.max(0, f.freeRamGb), 0),
                            disk: fmt.num(Math.max(0, Math.round(f.freeDiskGb))),
                          })
                    }
                    tag={
                      <span className={f.fits ? 'badge b-green' : 'badge b-red'}>
                        {f.fits ? t('provision.fits') : t('provision.noFit')}
                      </span>
                    }
                  >
                    <span
                      className="meter"
                      style={{ display: 'block', marginTop: 8, maxWidth: 320 }}
                      aria-hidden="true"
                    >
                      <span style={{ width: `${Math.round(used * 100)}%` }} />
                    </span>
                  </Option>
                );
              })}
            </OptionGroup>
          )}
          <div className="field" style={{ marginTop: 16 }}>
            <span className="lbl" id="size-lbl">
              {t('provision.sizeEach')}
            </span>
            <div className="chips" role="radiogroup" aria-labelledby="size-lbl">
              {(tpl ? sizesFor(tpl) : [])
                .filter(
                  (k) => k !== 'medium_plus' && (k !== 'light' || hostsSorted.some((h) => h.platform === 'incus')),
                )
                .map((k) => (
                  // biome-ignore lint/a11y/useSemanticElements: chip styled radio
                  <button
                    key={k}
                    type="button"
                    role="radio"
                    aria-checked={size === k}
                    className={`chip${size === k ? ' on' : ''}`}
                    onClick={() => setSize(k)}
                  >
                    {t(`common.size.${k}`)} · {t('common.spec', { vcpu: SIZES[k].vcpu, ram: `${SIZES[k].ramGb} GB` })}
                  </button>
                ))}
            </div>
            <span className="help">{t('provision.need', { ram: needRamGb, disk: needDiskGb, count })}</span>
          </div>
        </>
      ) : step === 4 ? (
        who === 'user' ? (
          <PersonPicker
            label={t('provision.user')}
            help={t('provision.userHelp')}
            value={person}
            onChange={setPerson}
            autoFocus
            hint={(p) => (p.machineCount === 0 ? t('provision.noMachineYet') : null)}
          />
        ) : who === 'group' ? (
          data.groups.length === 0 ? (
            <div className="note warn">
              <Icon name="alert" />
              <span>{t('provision.noGroups')}</span>
            </div>
          ) : (
            <label className="field">
              <span className="lbl">{t('provision.group')}</span>
              <select className="input" value={groupId ?? ''} onChange={(e) => setGroupId(e.target.value)}>
                {data.groups.map((g) => (
                  <option key={g.id} value={g.id}>
                    {t('provision.groupOpt', { name: g.name, count: g.memberCount })}
                  </option>
                ))}
              </select>
              <span className="help">{t('provision.groupHelp')}</span>
            </label>
          )
        ) : who === 'shared' ? (
          <div style={{ display: 'grid', gap: 14 }}>
            <label className="field">
              <span className="lbl">{t('provision.sharedName')}</span>
              <input
                className="input"
                value={sharedName}
                maxLength={40}
                onChange={(e) => setSharedName(e.target.value)}
                placeholder={t('provision.sharedNamePh')}
                data-autofocus
              />
            </label>
            <PersonPicker
              label={t('provision.sharedUsers')}
              help={t('provision.sharedHelp')}
              value={sharedUsers}
              onChange={setSharedUsers}
              multi
            />
          </div>
        ) : (
          <div style={{ display: 'grid', gap: 14 }}>
            <label className="field">
              <span className="lbl">{t('provision.forAgent')}</span>
              <select className="input" value={agentId} onChange={(e) => setAgentId(e.target.value)}>
                <option value="">{t('provision.newAgent')}</option>
                {data.agents.map((a) => (
                  <option key={a.id} value={a.id}>
                    {t('provision.agentNoMachine', { name: a.name })}
                  </option>
                ))}
              </select>
              <span className="help">{t('provision.agentHelp')}</span>
            </label>
            {agentId === '' ? (
              <label className="field">
                <span className="lbl">{t('provision.agentMachineName')}</span>
                <input
                  className="input"
                  value={agentName}
                  maxLength={40}
                  onChange={(e) => setAgentName(e.target.value)}
                  placeholder="AI-Moi-01"
                />
              </label>
            ) : null}
          </div>
        )
      ) : step === 5 ? (
        <>
          <dl className="kv">
            <dt>{t('provision.r.who')}</dt>
            <dd>
              {who === 'user'
                ? t('provision.r.user', { name: person[0]?.name ?? '' })
                : who === 'group'
                  ? t('provision.r.group', { name: group?.name ?? '' })
                  : who === 'shared'
                    ? t('provision.r.shared', { names: sharedUsers.map((p) => p.name).join(', ') })
                    : t('provision.r.agent', { name: machineLabel() })}
            </dd>
            <dt>{t('provision.r.count')}</dt>
            <dd className="num">{fmt.num(count)}</dd>
            <dt>{t('provision.r.template')}</dt>
            <dd>
              {tpl?.name} · {tpl?.os}
            </dd>
            <dt>{t('provision.sizeEach')}</dt>
            <dd className="num">
              {t(`common.size.${size}`)} ·{' '}
              {t('common.spec', { vcpu: SIZES[size].vcpu, ram: `${SIZES[size].ramGb} GB` })}
            </dd>
            <dt>{t('provision.r.host')}</dt>
            <dd>{host?.name}</dd>
            <dt>{t('provision.r.backup')}</dt>
            <dd>
              {t(
                host?.platform !== 'incus'
                  ? 'provision.r.backupV'
                  : fileBackups
                    ? 'provision.r.backupFiles'
                    : 'provision.r.backupOff',
              )}
            </dd>
          </dl>
          <div className="note" style={{ marginTop: 16 }}>
            <Icon name="clock" />
            <span>{t('provision.eta')}</span>
          </div>
          {submitErr ? (
            <div className="note err" role="alert" style={{ marginTop: 12 }}>
              <Icon name="alert" />
              <span>{submitErr}</span>
            </div>
          ) : null}
        </>
      ) : (
        <div aria-live="polite">
          {total > 1 ? (
            <p className="small muted" style={{ margin: '0 0 12px' }}>
              {t('provision.readyCount', { ok: succeeded, total })}
            </p>
          ) : null}
          <div style={{ display: 'grid', gap: 2 }}>
            {progSteps.map(([text, sub], i) => {
              const done = (allDone && failed.length === 0) || i < curIdx;
              const now = !done && !allDone && i === Math.max(0, curIdx);
              return (
                <div className="check-li" key={text}>
                  <span
                    className={done ? 'ok' : now ? 'warn-t' : 'muted'}
                    style={{ display: 'inline-flex', width: 18, justifyContent: 'center' }}
                    aria-hidden="true"
                  >
                    {done ? <Icon name="check" /> : now ? <span className="spin" /> : '○'}
                  </span>
                  <span style={{ flex: 1 }}>
                    <span style={{ display: 'block', fontWeight: now ? 600 : 400 }}>
                      {text}
                      <span className="sr-only">
                        {' '}
                        ·{' '}
                        {done
                          ? t('common.jobStatus.succeeded')
                          : now
                            ? t('common.jobStatus.running')
                            : t('common.jobStatus.queued')}
                      </span>
                    </span>
                    <span className="small muted">{sub}</span>
                  </span>
                </div>
              );
            })}
          </div>
          {!allDone ? (
            <p className="xs muted num" style={{ margin: '10px 0 0' }}>
              {progress}%
            </p>
          ) : null}
          {failed.length > 0 ? (
            <div className="note err" role="alert" style={{ marginTop: 12 }}>
              <Icon name="alert" />
              <span>
                {t('provision.failed', {
                  count: failed.length,
                  // Never the host's English text: the stable error code is translated (errors.job.<CODE>).
                  error: failed[0] ? jobErrorMessage(td, failed[0]) : '',
                })}
              </span>
            </div>
          ) : null}
          {allDone && failed.length === 0 ? (
            <div className="note" style={{ marginTop: 12 }}>
              <Icon name="check" />
              <span>{t('provision.allReady')}</span>
            </div>
          ) : null}
        </div>
      )}
    </Modal>
  );
}
