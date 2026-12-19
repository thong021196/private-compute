'use client';

import type { AgentDto, AgentScopes, HostDto } from '@pc/core';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import { get, patch, post, qs } from '@/lib/client-api';
import { CopyButton } from '../hosts/HostsClient';
import { Icon } from '../Icon';
import { useT } from '../i18n/I18nProvider';
import { Modal, Option, OptionGroup } from '../ui/Modal';
import { type Person, PersonPicker } from '../ui/PersonPicker';
import { useToast } from '../ui/Toast';
import { useApiError } from '../ui/useApiError';

const TOOLS = ['Claude', 'ChatGPT', 'Hermes', 'Other'] as const;

export function mcpConfig(slug: string, url: string, token: string) {
  return JSON.stringify({ mcpServers: { [slug]: { url, headers: { Authorization: `Bearer ${token}` } } } }, null, 2);
}

/** "Stop all" (emergency) button with confirm dialog; opens with ?stopall=1. */
export function StopAllButton({ activeCount }: { activeCount: number }) {
  const { t } = useT();
  const router = useRouter();
  const sp = useSearchParams();
  const pathname = usePathname();
  const toast = useToast();
  const errMsg = useApiError();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (sp.get('stopall') === '1') setOpen(true);
  }, [sp]);
  const close = () => {
    setOpen(false);
    if (sp.get('stopall')) router.replace(pathname, { scroll: false });
  };
  return (
    <>
      <button type="button" className="btn btn-danger-ghost" onClick={() => setOpen(true)}>
        <Icon name="stop" />
        {t('agents.stopAll')}
      </button>
      <Modal
        open={open}
        onClose={close}
        role="alertdialog"
        title={t('agents.stopAllTitle', { count: activeCount })}
        footer={
          <>
            <button type="button" className="btn btn-ghost" onClick={close}>
              {t('common.cancel')}
            </button>
            <button
              type="button"
              className="btn btn-danger"
              disabled={busy}
              data-autofocus
              onClick={async () => {
                setBusy(true);
                try {
                  const r = await post<{ stopped: number }>('/agents/stop-all');
                  close();
                  toast({ message: t('agents.stoppedAll', { count: r.stopped }) });
                  router.refresh();
                } catch (e) {
                  toast({ message: errMsg(e), tone: 'err' });
                } finally {
                  setBusy(false);
                }
              }}
            >
              <Icon name="stop" />
              {t('agents.stopAll')}
            </button>
          </>
        }
      >
        <p style={{ margin: 0 }}>{t('agents.stopAllBody')}</p>
      </Modal>
    </>
  );
}

export function ResumeAllButton() {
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
          const r = await post<{ resumed: number }>('/agents/resume-all');
          toast({ message: t('agents.resumedAll', { count: r.resumed }) });
          router.refresh();
        } catch (e) {
          toast({ message: errMsg(e), tone: 'err' });
        } finally {
          setBusy(false);
        }
      }}
    >
      {t('agents.resumeAll')}
    </button>
  );
}

/** "Add AI agent" button + 4-step wizard (opens with ?new=1). Shows the MCP token once at the end. */
export function AddAgentLauncher({ me }: { me: Person }) {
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
    if (sp.get('new')) router.replace(pathname, { scroll: false });
    router.refresh();
  };
  return (
    <>
      <button type="button" className="btn btn-primary" onClick={() => setOpen(true)}>
        <Icon name="plus" />
        {t('agents.add')}
      </button>
      {open ? <AddAgentWizard onClose={close} me={me} /> : null}
    </>
  );
}

function AddAgentWizard({ onClose, me }: { onClose: () => void; me: Person }) {
  const { t, fmt } = useT();
  const errMsg = useApiError();
  const [step, setStep] = useState(1);
  const [name, setName] = useState('');
  const [tool, setTool] = useState<(typeof TOOLS)[number]>('Claude');
  const [where, setWhere] = useState<'new_machine' | 'connect_only'>('new_machine');
  const [hosts, setHosts] = useState<HostDto[] | null>(null);
  const [hostId, setHostId] = useState('');
  const [owner, setOwner] = useState<Person[]>([me]);
  const [folders, setFolders] = useState<{ path: string; mode: 'read' | 'write' }[]>([{ path: '', mode: 'write' }]);
  const [web, setWeb] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [created, setCreated] = useState<{ agent: AgentDto; token: string } | null>(null);

  useEffect(() => {
    get<{ items: HostDto[] }>(`/hosts${qs({ limit: 100 })}`)
      .then((r) => {
        setHosts(r.items);
        const best = [...r.items]
          .filter((h) => h.status === 'online')
          .sort((a, b) => b.ramMb - b.ramAllocatedMb - (a.ramMb - a.ramAllocatedMb))[0];
        if (best) setHostId(best.id);
      })
      .catch(() => setHosts([]));
  }, []);

  const toolLabel = (x: (typeof TOOLS)[number]) => (x === 'Other' ? t('agents.wiz.tools.Other') : x);
  const create = async () => {
    setBusy(true);
    setErr(null);
    try {
      const r = await post<{ agent: AgentDto; token: string }>('/agents', {
        name: name.trim() || t('agents.wiz.namePh'),
        tool: toolLabel(tool),
        ownerUserId: owner[0]?.userId ?? me.userId,
        placement: where,
        hostId: where === 'new_machine' ? hostId : undefined,
        scopes: {
          folders: folders.filter((f) => f.path.trim()).map((f) => ({ path: f.path.trim(), mode: f.mode })),
          web: web
            .split(/[,\s]+/)
            .map((w) => w.trim())
            .filter(Boolean),
        },
      });
      setCreated(r);
      setStep(4);
    } catch (e) {
      setErr(errMsg(e));
    } finally {
      setBusy(false);
    }
  };
  const titles = ['', t('agents.wiz.t1'), t('agents.wiz.t2'), t('agents.wiz.t3'), t('agents.wiz.t4')];
  const nextOk =
    step === 1 ? true : step === 2 ? where === 'connect_only' || !!hostId : step === 3 ? owner.length === 1 : true;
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
            disabled={step <= 1 || step === 4}
            onClick={() => setStep((s) => s - 1)}
          >
            {t('common.back')}
          </button>
          {step < 3 ? (
            <button type="button" className="btn btn-primary" disabled={!nextOk} onClick={() => setStep((s) => s + 1)}>
              {t('common.continue')}
            </button>
          ) : step === 3 ? (
            <button type="button" className="btn btn-primary" disabled={!nextOk || busy} onClick={create}>
              {busy ? <span className="spin" aria-hidden="true" /> : null}
              {t('agents.wiz.create')}
            </button>
          ) : (
            <button type="button" className="btn btn-primary" onClick={onClose}>
              {t('common.done')}
            </button>
          )}
        </>
      }
    >
      {step === 1 ? (
        <>
          <label className="field" style={{ marginBottom: 16 }}>
            <span className="lbl">{t('agents.wiz.name')}</span>
            <input
              className="input"
              value={name}
              maxLength={60}
              onChange={(e) => setName(e.target.value)}
              placeholder={t('agents.wiz.namePh')}
              data-autofocus
            />
          </label>
          <OptionGroup label={t('agents.wiz.tool')}>
            {TOOLS.map((x) => (
              <Option
                key={x}
                selected={tool === x}
                onSelect={() => setTool(x)}
                title={toolLabel(x)}
                desc={t(`agents.wiz.tools.${x}D`)}
              />
            ))}
          </OptionGroup>
        </>
      ) : step === 2 ? (
        <>
          <OptionGroup label={titles[2] ?? ''}>
            <Option
              selected={where === 'new_machine'}
              onSelect={() => setWhere('new_machine')}
              title={t('agents.wiz.newMachine')}
              desc={t('agents.wiz.newMachineD')}
            />
            <Option
              selected={where === 'connect_only'}
              onSelect={() => setWhere('connect_only')}
              title={t('agents.wiz.connectOnly')}
              desc={t('agents.wiz.connectOnlyD')}
            />
          </OptionGroup>
          {where === 'new_machine' ? (
            <label className="field" style={{ marginTop: 16 }}>
              <span className="lbl">{t('agents.wiz.host')}</span>
              <select className="input" value={hostId} onChange={(e) => setHostId(e.target.value)} disabled={!hosts}>
                {hosts?.length === 0 ? <option value="">{t('provision.noHosts')}</option> : null}
                {(hosts ?? []).map((h) => (
                  <option key={h.id} value={h.id} disabled={h.status !== 'online'}>
                    {h.name} ·{' '}
                    {t('provision.free', {
                      ram: fmt.dec(Math.max(0, (h.ramMb - h.ramAllocatedMb) / 1024), 0),
                      disk: fmt.num(Math.max(0, h.diskGb - h.diskUsedGb)),
                    })}
                  </option>
                ))}
              </select>
              <span className="help">{t('agents.wiz.hostHelp')}</span>
            </label>
          ) : null}
          <div className="note ai" style={{ marginTop: 16 }}>
            <Icon name="info" />
            <span>{t('agents.wiz.employeeNote')}</span>
          </div>
        </>
      ) : step === 3 ? (
        <div style={{ display: 'grid', gap: 14 }}>
          <PersonPicker label={t('agents.wiz.owner')} value={owner} onChange={setOwner} />
          <fieldset className="field" style={{ border: 0, padding: 0, margin: 0 }}>
            <legend className="lbl">{t('agents.perm.folders')}</legend>
            <FolderRows value={folders} onChange={setFolders} />
          </fieldset>
          <label className="field">
            <span className="lbl">{t('agents.perm.web')}</span>
            <input
              className="input mono"
              value={web}
              onChange={(e) => setWeb(e.target.value)}
              placeholder="*.minhan.vn, hoadondientu.gdt.gov.vn"
            />
            <span className="help">{t('agents.wiz.webHelp')}</span>
          </label>
          {err ? (
            <div className="note err" role="alert">
              <Icon name="alert" />
              <span>{err}</span>
            </div>
          ) : null}
        </div>
      ) : created ? (
        <>
          <p className="small muted" style={{ margin: '0 0 12px' }}>
            {t('agents.wiz.pasteInto', { tool: created.agent.tool })}
          </p>
          <div className="code">{mcpConfig(created.agent.slug, created.agent.mcpUrl, created.token)}</div>
          <div style={{ marginTop: 12, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <CopyButton text={mcpConfig(created.agent.slug, created.agent.mcpUrl, created.token)} />
          </div>
          {created.agent.machine ? (
            <div className="note" style={{ marginTop: 16 }}>
              <Icon name="clock" />
              <span>{t('agents.wiz.machineCreating', { name: created.agent.machine.name })}</span>
            </div>
          ) : null}
        </>
      ) : null}
    </Modal>
  );
}

function FolderRows({
  value,
  onChange,
}: {
  value: { path: string; mode: 'read' | 'write' }[];
  onChange: (v: { path: string; mode: 'read' | 'write' }[]) => void;
}) {
  const { t } = useT();
  return (
    <div style={{ display: 'grid', gap: 8 }}>
      {value.map((f, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: rows are edited positionally
        <div key={i} style={{ display: 'flex', gap: 8 }}>
          <input
            className="input mono"
            aria-label={t('agents.perm.folderPath')}
            value={f.path}
            onChange={(e) => onChange(value.map((x, j) => (j === i ? { ...x, path: e.target.value } : x)))}
            placeholder="D:\\NhanSu"
          />
          <select
            className="input"
            aria-label={t('agents.perm.mode')}
            style={{ width: 120 }}
            value={f.mode}
            onChange={(e) =>
              onChange(value.map((x, j) => (j === i ? { ...x, mode: e.target.value as 'read' | 'write' } : x)))
            }
          >
            <option value="read">{t('agents.perm.read')}</option>
            <option value="write">{t('agents.perm.write')}</option>
          </select>
          <button
            type="button"
            className="btn btn-ghost icon-btn"
            aria-label={t('common.remove', { name: f.path || t('agents.perm.folderPath') })}
            onClick={() => onChange(value.filter((_, j) => j !== i))}
          >
            <Icon name="x" />
          </button>
        </div>
      ))}
      <button
        type="button"
        className="btn btn-ghost btn-sm"
        style={{ justifySelf: 'start' }}
        onClick={() => onChange([...value, { path: '', mode: 'read' }])}
      >
        <Icon name="plus" />
        {t('agents.perm.addFolder')}
      </button>
    </div>
  );
}

/** Pause/resume, take over/give back, stop: status controls for one agent. */
export function AgentControls({ agent }: { agent: AgentDto }) {
  const { t } = useT();
  const router = useRouter();
  const toast = useToast();
  const errMsg = useApiError();
  const [busy, setBusy] = useState(false);
  const set = async (status: 'active' | 'paused' | 'stopped', msg: string) => {
    setBusy(true);
    try {
      await post(`/agents/${agent.id}/status`, { status });
      toast({ message: msg });
      router.refresh();
    } catch (e) {
      toast({ message: errMsg(e), tone: 'err' });
    } finally {
      setBusy(false);
    }
  };
  const paused = agent.status === 'paused';
  const stopped = agent.status === 'stopped';
  return (
    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
      {stopped ? (
        <button
          type="button"
          className="btn btn-secondary"
          disabled={busy}
          onClick={() => set('active', t('agents.resumed', { name: agent.name }))}
        >
          <Icon name="play" />
          {t('agents.resume')}
        </button>
      ) : (
        <button
          type="button"
          className="btn btn-secondary"
          disabled={busy}
          onClick={() =>
            paused
              ? set('active', t('agents.resumed', { name: agent.name }))
              : set('paused', t('agents.paused', { name: agent.name }))
          }
        >
          <Icon name={paused ? 'play' : 'pause'} />
          {paused ? t('agents.resume') : t('agents.pause')}
        </button>
      )}
      {stopped ? null : (
        <button
          type="button"
          className="btn btn-danger-ghost"
          disabled={busy}
          onClick={() => set('stopped', t('agents.stopped', { name: agent.name }))}
        >
          <Icon name="stop" />
          {t('agents.stop')}
        </button>
      )}
    </div>
  );
}

/** Live panel: status bar + screen placeholder fed by agent/machine status, with take-over. */
export function LivePanel({
  agent,
  machineStatus,
  locale,
  canView,
}: {
  agent: AgentDto;
  machineStatus: string | null;
  locale: string;
  canView: boolean;
}) {
  const { t, td } = useT();
  const router = useRouter();
  const toast = useToast();
  const errMsg = useApiError();
  const [take, setTake] = useState(false);
  const [busy, setBusy] = useState(false);
  const paused = agent.status === 'paused';
  const stopped = agent.status === 'stopped';
  const bar = take ? '#a35200' : paused || stopped || agent.status === 'resting' ? '#4d4d4d' : '#7d2ac9';
  const text = take
    ? t('agents.live.youControl')
    : paused
      ? t('agents.live.paused')
      : stopped
        ? t('agents.live.stopped')
        : agent.status === 'resting'
          ? t('agents.live.resting')
          : t('agents.live.working');
  const setStatus = async (status: 'active' | 'paused') => {
    setBusy(true);
    try {
      await post(`/agents/${agent.id}/status`, { status });
      router.refresh();
      return true;
    } catch (e) {
      toast({ message: errMsg(e), tone: 'err' });
      return false;
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="live">
      <div className="live-bar" style={{ background: bar }}>
        <span className="st">
          <Icon name="eye" />
          {text}
        </span>
        <span className="mono" style={{ fontSize: 12, color: '#fff' }}>
          {agent.machine ? agent.machine.name : t('agents.live.noScreen')}
        </span>
      </div>
      <div className="live-screen">
        <div
          style={{
            position: 'absolute',
            inset: 0,
            display: 'grid',
            placeItems: 'center',
            color: '#fff',
            textAlign: 'center',
            padding: 24,
          }}
        >
          <div style={{ display: 'grid', gap: 10, justifyItems: 'center', maxWidth: 420 }}>
            <span
              className="otile lg"
              style={{ background: 'rgba(255,255,255,.08)', color: '#fff', boxShadow: 'none' }}
            >
              <Icon name={agent.machine ? 'monitor' : 'terminal'} size={22} />
            </span>
            <div className="h3" style={{ color: '#fff' }}>
              {agent.machine ? agent.machine.name : t('agents.live.mcpOnly')}
            </div>
            <div className="small" style={{ color: '#c9c9c9' }}>
              {agent.machine
                ? t('agents.live.machineIs', {
                    status: td(`common.machineStatus.${machineStatus ?? 'stopped'}`, undefined, machineStatus ?? ''),
                  })
                : t('agents.live.mcpOnlyD')}
            </div>
            {agent.task ? (
              <div
                className="small"
                style={{ color: '#fff', background: 'rgba(142,78,198,.35)', padding: '4px 10px', borderRadius: 6 }}
              >
                {agent.task}
              </div>
            ) : null}
            {agent.machine && canView && machineStatus === 'running' ? (
              <Link
                href={`/${locale}/session/${agent.machine.id}`}
                className="btn btn-sm"
                style={{ background: '#fff', color: '#171717', marginTop: 6 }}
              >
                <Icon name="eye" />
                {t('agents.live.openLive')}
              </Link>
            ) : null}
          </div>
        </div>
      </div>
      <div className="live-tools">
        {stopped ? null : (
          <button
            type="button"
            className="btn btn-sm"
            disabled={busy || take}
            onClick={() => setStatus(paused ? 'active' : 'paused')}
          >
            <Icon name={paused ? 'play' : 'pause'} />
            {paused ? t('agents.resume') : t('agents.pause')}
          </button>
        )}
        {agent.machine && !stopped ? (
          <button
            type="button"
            className="btn btn-sm"
            disabled={busy}
            onClick={async () => {
              if (take) {
                if (await setStatus('active')) setTake(false);
              } else if (await setStatus('paused')) {
                setTake(true);
              }
            }}
          >
            <Icon name="pointer" />
            {take ? t('agents.live.giveBack') : t('agents.live.takeOver')}
          </button>
        ) : null}
        {take && agent.machine ? (
          <Link href={`/${locale}/session/${agent.machine.id}`} className="btn btn-sm">
            <Icon name="monitor" />
            {t('agents.live.openDesktop')}
          </Link>
        ) : null}
      </div>
    </div>
  );
}

/** Scopes editor (folders, web allowlist, apps, limits). Saves with PATCH /agents/:id/scopes. */
export function ScopesEditor({ agentId, scopes, canEdit }: { agentId: string; scopes: AgentScopes; canEdit: boolean }) {
  const { t } = useT();
  const router = useRouter();
  const toast = useToast();
  const errMsg = useApiError();
  const [s, setS] = useState<AgentScopes>(scopes);
  const [newWeb, setNewWeb] = useState('');
  const [newApp, setNewApp] = useState('');
  const [busy, setBusy] = useState(false);
  const dirty = JSON.stringify(s) !== JSON.stringify(scopes);
  const save = async () => {
    setBusy(true);
    try {
      await patch(`/agents/${agentId}/scopes`, { ...s, folders: s.folders.filter((f) => f.path.trim()) });
      toast({ message: t('agents.perm.saved') });
      router.refresh();
    } catch (e) {
      toast({ message: errMsg(e), tone: 'err' });
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <div className="grid g2">
        <section className="card" aria-labelledby="sf-h">
          <div className="card-h">
            <h2 id="sf-h" className="h2">
              {t('agents.perm.folders')}
            </h2>
          </div>
          <div className="card-b">
            {canEdit ? (
              <FolderRows value={s.folders} onChange={(folders) => setS({ ...s, folders })} />
            ) : (
              <div className="list">
                {s.folders.map((f) => (
                  <div key={f.path} className="li small" style={{ paddingLeft: 0, paddingRight: 0 }}>
                    <span className="otile" style={{ width: 24, height: 24 }}>
                      <Icon name="folder" size={14} />
                    </span>
                    <span className="mono" style={{ flex: 1 }}>
                      {f.path}
                    </span>
                    <span className="badge">{f.mode === 'write' ? t('agents.perm.write') : t('agents.perm.read')}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
          <div className="card-f">
            <span>{t('agents.perm.foldersFoot')}</span>
          </div>
        </section>
        <section className="card" aria-labelledby="sw-h">
          <div className="card-h">
            <h2 id="sw-h" className="h2">
              {t('agents.perm.web')}
            </h2>
          </div>
          <div className="list">
            {s.web.length === 0 ? <div className="li small muted">{t('agents.perm.noWeb')}</div> : null}
            {s.web.map((w) => (
              <div key={w} className="li small">
                <span className="otile" style={{ width: 24, height: 24 }}>
                  <Icon name="globe" size={14} />
                </span>
                <span className="mono" style={{ flex: 1 }}>
                  {w}
                </span>
                {canEdit ? (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm icon-btn"
                    aria-label={t('common.remove', { name: w })}
                    onClick={() => setS({ ...s, web: s.web.filter((x) => x !== w) })}
                  >
                    <Icon name="x" />
                  </button>
                ) : null}
              </div>
            ))}
            {canEdit ? (
              <form
                className="li"
                onSubmit={(e) => {
                  e.preventDefault();
                  const v = newWeb.trim().toLowerCase();
                  if (v && !s.web.includes(v)) setS({ ...s, web: [...s.web, v] });
                  setNewWeb('');
                }}
              >
                <input
                  className="input mono"
                  aria-label={t('agents.perm.addWeb')}
                  value={newWeb}
                  onChange={(e) => setNewWeb(e.target.value)}
                  placeholder="*.minhan.vn"
                />
                <button type="submit" className="btn btn-ghost btn-sm" disabled={!newWeb.trim()}>
                  <Icon name="plus" />
                  {t('agents.perm.add')}
                </button>
              </form>
            ) : null}
          </div>
          <div className="card-f">
            <span>{t('agents.perm.webFoot')}</span>
          </div>
        </section>
        <section className="card" aria-labelledby="sl-h">
          <div className="card-h">
            <h2 id="sl-h" className="h2">
              {t('agents.perm.limits')}
            </h2>
          </div>
          <label className="set">
            <span>
              <span className="t1" style={{ display: 'block' }}>
                {t('agents.perm.trashOnly')}
              </span>
              <span className="t2" style={{ display: 'block' }}>
                {t('agents.perm.trashOnlyD')}
              </span>
            </span>
            <input
              type="checkbox"
              className="sw"
              checked={s.trashOnly}
              disabled={!canEdit}
              onChange={(e) => setS({ ...s, trashOnly: e.target.checked })}
            />
          </label>
          <div className="set">
            <div>
              <div className="t1">{t('agents.perm.hours')}</div>
              <div className="t2">{t('agents.perm.hoursD')}</div>
            </div>
            <select
              className="input"
              aria-label={t('agents.perm.hours')}
              style={{ width: 160 }}
              value={s.hours}
              disabled={!canEdit}
              onChange={(e) => setS({ ...s, hours: e.target.value as AgentScopes['hours'] })}
            >
              <option value="always">{t('agents.perm.always')}</option>
              <option value="office">{t('agents.perm.office')}</option>
            </select>
          </div>
          <label className="set">
            <span>
              <span className="t1" style={{ display: 'block' }}>
                {t('agents.perm.email')}
              </span>
              <span className="t2" style={{ display: 'block' }}>
                {t('agents.perm.emailD')}
              </span>
            </span>
            <input
              type="checkbox"
              className="sw"
              checked={s.emailExternal}
              disabled={!canEdit}
              onChange={(e) => setS({ ...s, emailExternal: e.target.checked })}
            />
          </label>
          <label className="set">
            <span>
              <span className="t1" style={{ display: 'block' }}>
                {t('agents.perm.shell')}
              </span>
              <span className="t2" style={{ display: 'block' }}>
                {t('agents.perm.shellD')}
              </span>
            </span>
            <input
              type="checkbox"
              className="sw"
              checked={s.shell}
              disabled={!canEdit}
              onChange={(e) => setS({ ...s, shell: e.target.checked })}
            />
          </label>
        </section>
        <section className="card" aria-labelledby="sa-h">
          <div className="card-h">
            <h2 id="sa-h" className="h2">
              {t('agents.perm.apps')}
            </h2>
          </div>
          <div className="card-b">
            <div className="chips">
              {s.apps.length === 0 ? <span className="small muted">{t('agents.perm.noApps')}</span> : null}
              {s.apps.map((a) => (
                <span key={a} className="badge" style={canEdit ? { paddingRight: 4 } : undefined}>
                  {a}
                  {canEdit ? (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm icon-btn"
                      style={{ height: 18, width: 18 }}
                      aria-label={t('common.remove', { name: a })}
                      onClick={() => setS({ ...s, apps: s.apps.filter((x) => x !== a) })}
                    >
                      <Icon name="x" size={12} />
                    </button>
                  ) : null}
                </span>
              ))}
            </div>
            {canEdit ? (
              <form
                style={{ display: 'flex', gap: 8, marginTop: 12 }}
                onSubmit={(e) => {
                  e.preventDefault();
                  const v = newApp.trim();
                  if (v && !s.apps.includes(v)) setS({ ...s, apps: [...s.apps, v] });
                  setNewApp('');
                }}
              >
                <input
                  className="input"
                  aria-label={t('agents.perm.addApp')}
                  value={newApp}
                  onChange={(e) => setNewApp(e.target.value)}
                  placeholder="Excel"
                />
                <button type="submit" className="btn btn-ghost btn-sm" disabled={!newApp.trim()}>
                  <Icon name="plus" />
                  {t('agents.perm.add')}
                </button>
              </form>
            ) : null}
          </div>
          <div className="card-f">
            <span>{t('agents.perm.appsFoot')}</span>
          </div>
        </section>
      </div>
      {canEdit ? (
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
          <button type="button" className="btn btn-ghost" disabled={!dirty || busy} onClick={() => setS(scopes)}>
            {t('common.cancel')}
          </button>
          <button type="button" className="btn btn-primary" disabled={!dirty || busy} onClick={save}>
            {busy ? <span className="spin" aria-hidden="true" /> : null}
            {t('agents.perm.save')}
          </button>
        </div>
      ) : null}
    </>
  );
}

/** Rotates the MCP token and shows the new one exactly once. */
export function RotateToken({ agent }: { agent: AgentDto }) {
  const { t } = useT();
  const toast = useToast();
  const errMsg = useApiError();
  const [token, setToken] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <>
      <button
        type="button"
        className="btn btn-secondary btn-sm"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          try {
            const r = await post<{ token: string }>(`/agents/${agent.id}/rotate-token`);
            setToken(r.token);
            toast({ message: t('agents.conn.rotated') });
          } catch (e) {
            toast({ message: errMsg(e), tone: 'err' });
          } finally {
            setBusy(false);
          }
        }}
      >
        {busy ? <span className="spin" aria-hidden="true" /> : <Icon name="refresh" />}
        {t('agents.conn.rotate')}
      </button>
      <Modal
        open={!!token}
        onClose={() => setToken(null)}
        title={t('agents.conn.newToken')}
        footer={
          <>
            <span className="small muted">{t('agents.conn.onceOnly')}</span>
            <button type="button" className="btn btn-primary" onClick={() => setToken(null)}>
              {t('common.done')}
            </button>
          </>
        }
      >
        {token ? (
          <div style={{ display: 'grid', gap: 12 }}>
            <div className="note warn">
              <Icon name="alert" />
              <span>{t('agents.conn.oldInvalid')}</span>
            </div>
            <div className="code">{mcpConfig(agent.slug, agent.mcpUrl, token)}</div>
            <div>
              <CopyButton text={mcpConfig(agent.slug, agent.mcpUrl, token)} />
            </div>
          </div>
        ) : null}
      </Modal>
    </>
  );
}
