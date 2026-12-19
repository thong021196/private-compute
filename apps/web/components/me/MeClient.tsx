'use client';

import type { AgentDto, MachineDto, ViewRequestDto } from '@pc/core';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { post } from '@/lib/client-api';
import { mcpConfig } from '../agents/AgentsClient';
import { CopyButton } from '../hosts/HostsClient';
import { Icon } from '../Icon';
import { useT } from '../i18n/I18nProvider';
import { Modal, Option, OptionGroup } from '../ui/Modal';
import { useToast } from '../ui/Toast';
import { useApiError } from '../ui/useApiError';

/** Prominent consent prompt for pending screen-view requests on the user's own machines. */
export function ConsentPrompts({
  requests,
  machineNames,
}: {
  requests: ViewRequestDto[];
  machineNames: Record<string, string>;
}) {
  const { t, fmt } = useT();
  const router = useRouter();
  const toast = useToast();
  const errMsg = useApiError();
  const [busy, setBusy] = useState<string | null>(null);
  const [done, setDone] = useState<Record<string, boolean>>({});
  const open = requests.filter((r) => !done[r.id]);
  if (open.length === 0) return null;
  const decide = async (r: ViewRequestDto, decision: 'accept' | 'deny') => {
    setBusy(r.id);
    try {
      await post(`/view-requests/${r.id}/decide`, { decision });
      setDone((d) => ({ ...d, [r.id]: true }));
      toast({
        message:
          decision === 'accept'
            ? t('me.consent.accepted', { who: r.requester.name })
            : t('me.consent.denied', { who: r.requester.name }),
      });
      router.refresh();
    } catch (e) {
      toast({ message: errMsg(e), tone: 'err' });
    } finally {
      setBusy(null);
    }
  };
  return (
    <div style={{ display: 'grid', gap: 12, marginBottom: 24 }}>
      {open.map((r) => (
        <section
          key={r.id}
          className="card"
          role="alertdialog"
          aria-labelledby={`vr-${r.id}`}
          aria-describedby={`vrd-${r.id}`}
          style={{ boxShadow: '0 0 0 2px var(--red)' }}
        >
          <div className="card-b" style={{ display: 'flex', gap: 16, alignItems: 'flex-start', flexWrap: 'wrap' }}>
            <span className="otile" style={{ background: 'var(--red-bg)', color: 'var(--red-t)', boxShadow: 'none' }}>
              <Icon name="eye" />
            </span>
            <div style={{ flex: '1 1 300px', minWidth: 0 }}>
              <h2 id={`vr-${r.id}`} className="h2">
                {r.mode === 'control'
                  ? t('me.consent.titleControl', { who: r.requester.name })
                  : t('me.consent.title', { who: r.requester.name })}
              </h2>
              <p id={`vrd-${r.id}`} style={{ margin: '4px 0 0' }}>
                {t('me.consent.on', { machine: machineNames[r.machineId] ?? '' })}
                {r.reason ? ` ${t('me.consent.reason', { reason: r.reason })}` : ''}
              </p>
              <p className="small muted" style={{ margin: '6px 0 0' }}>
                {t('me.consent.fine', { when: fmt.time(r.expiresAt) })}
              </p>
            </div>
            <div style={{ display: 'flex', gap: 8, alignSelf: 'center' }}>
              <button
                type="button"
                className="btn btn-ghost"
                disabled={busy === r.id}
                onClick={() => decide(r, 'deny')}
              >
                {t('me.consent.deny')}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy === r.id}
                onClick={() => decide(r, 'accept')}
              >
                {r.mode === 'control' ? t('me.consent.allowControl') : t('me.consent.allow')}
              </button>
            </div>
          </div>
        </section>
      ))}
    </div>
  );
}

export function RestartIcon({ machine }: { machine: MachineDto }) {
  const { t } = useT();
  const router = useRouter();
  const toast = useToast();
  const errMsg = useApiError();
  const [busy, setBusy] = useState(false);
  const action = machine.status === 'stopped' ? 'start' : 'restart';
  return (
    <button
      type="button"
      className="btn btn-ghost icon-btn"
      aria-label={t(`machines.action.${action}`)}
      title={t(`machines.action.${action}`)}
      disabled={busy || machine.status === 'creating' || machine.status === 'deleting'}
      onClick={async () => {
        setBusy(true);
        try {
          await post('/machines/power', { machineIds: [machine.id], action });
          toast({ message: t(`machines.one.${action}`, { name: machine.name }) });
          router.refresh();
        } catch (e) {
          toast({ message: errMsg(e), tone: 'err' });
        } finally {
          setBusy(false);
        }
      }}
    >
      {busy ? <span className="spin" aria-hidden="true" /> : <Icon name={action === 'start' ? 'play' : 'refresh'} />}
    </button>
  );
}

/** Status toggle for an AI the user owns (pause/resume, stop). */
export function MyAgentToggle({ agent, action }: { agent: AgentDto; action: 'pause' | 'resume' | 'stop' }) {
  const { t } = useT();
  const router = useRouter();
  const toast = useToast();
  const errMsg = useApiError();
  const [busy, setBusy] = useState(false);
  const status = action === 'pause' ? 'paused' : action === 'resume' ? 'active' : 'stopped';
  return (
    <button
      type="button"
      className={action === 'stop' ? 'btn btn-ghost btn-sm' : 'btn btn-sm'}
      style={action === 'stop' ? undefined : { background: 'rgba(255,255,255,.16)', color: '#fff' }}
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        try {
          await post(`/agents/${agent.id}/status`, { status });
          toast({
            message:
              action === 'pause'
                ? t('agents.paused', { name: agent.name })
                : action === 'resume'
                  ? t('agents.resumed', { name: agent.name })
                  : t('agents.stopped', { name: agent.name }),
          });
          router.refresh();
        } catch (e) {
          toast({ message: errMsg(e), tone: 'err' });
        } finally {
          setBusy(false);
        }
      }}
    >
      {action === 'pause' ? t('agents.pause') : action === 'resume' ? t('agents.resume') : t('me.ai.stop')}
    </button>
  );
}

export function LiveToggle({ agent }: { agent: AgentDto }) {
  const { t, locale } = useT();
  const [open, setOpen] = useState(false);
  const paused = agent.status === 'paused';
  return (
    <>
      <div className="li" style={{ borderTop: 0 }}>
        <span className="otile ai">
          <Icon name="ai" />
        </span>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontWeight: 500 }}>{agent.name}</div>
          <div className="small muted">
            {agent.tool} · {agent.task || t('agents.noTask')}
          </div>
        </div>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <Icon name="eye" />
          {open ? t('me.ai.hide') : t('me.ai.watch')}
        </button>
      </div>
      {open ? (
        <div style={{ padding: '0 20px 20px' }}>
          <div className="live">
            <div
              className="live-bar"
              style={{ background: paused ? '#a35200' : agent.status === 'active' ? '#7d2ac9' : '#4d4d4d' }}
            >
              <span>
                {paused
                  ? t('agents.live.paused')
                  : agent.status === 'active'
                    ? t('agents.live.working')
                    : t(`common.agentStatus.${agent.status}`)}
              </span>
              {agent.status === 'active' || paused ? (
                <MyAgentToggle agent={agent} action={paused ? 'resume' : 'pause'} />
              ) : null}
            </div>
            <div className="live-screen" style={{ aspectRatio: '16 / 6' }}>
              <div
                style={{
                  position: 'absolute',
                  inset: 0,
                  display: 'grid',
                  placeItems: 'center',
                  color: '#fff',
                  textAlign: 'center',
                  padding: 16,
                }}
              >
                <div style={{ display: 'grid', gap: 6, justifyItems: 'center' }}>
                  <div className="h3" style={{ color: '#fff' }}>
                    {agent.machine?.name ?? t('agents.live.mcpOnly')}
                  </div>
                  <div className="small" style={{ color: '#c9c9c9' }}>
                    {agent.task || t('agents.noTask')}
                  </div>
                  {agent.machine ? (
                    <Link
                      href={`/${locale}/session/${agent.machine.id}`}
                      className="btn btn-sm"
                      style={{ background: '#fff', color: '#171717', marginTop: 4 }}
                    >
                      {t('agents.live.openLive')}
                    </Link>
                  ) : null}
                </div>
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}

/** Employee: add an office PC (4 steps) → POST /machines/physical. */
export function AddPhysicalLauncher() {
  const { t } = useT();
  const router = useRouter();
  const toast = useToast();
  const errMsg = useApiError();
  const [step, setStep] = useState(0);
  const [form, setForm] = useState({ name: '', hostname: '', os: 'Windows 11 Pro', cpu: '', ramGb: '16' });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [created, setCreated] = useState<MachineDto | null>(null);
  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
    setForm((f) => ({ ...f, [k]: e.target.value }));
  const valid = form.name.trim() && form.hostname.trim() && form.cpu.trim() && Number(form.ramGb) > 0;
  const titles = ['', t('me.pc.t1'), t('me.pc.t2'), t('me.pc.t3'), t('me.pc.t4')];
  const close = () => {
    setStep(0);
    setCreated(null);
    setErr(null);
  };
  return (
    <>
      <button type="button" className="btn btn-secondary" onClick={() => setStep(1)}>
        <Icon name="plus" />
        {t('me.pc.add')}
      </button>
      <Modal
        open={step > 0}
        onClose={close}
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
              <button type="button" className="btn btn-primary" onClick={() => setStep((s) => s + 1)}>
                {step === 2 ? t('me.pc.installed') : t('common.continue')}
              </button>
            ) : step === 3 ? (
              <button
                type="button"
                className="btn btn-primary"
                disabled={!valid || busy}
                onClick={async () => {
                  setBusy(true);
                  setErr(null);
                  try {
                    const m = await post<MachineDto>('/machines/physical', {
                      name: form.name.trim(),
                      hostname: form.hostname.trim(),
                      os: form.os,
                      cpu: form.cpu.trim(),
                      ramMb: Math.round(Number(form.ramGb) * 1024),
                    });
                    setCreated(m);
                    setStep(4);
                    router.refresh();
                  } catch (e) {
                    setErr(errMsg(e));
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                {busy ? <span className="spin" aria-hidden="true" /> : null}
                {t('me.pc.addBtn')}
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => {
                  toast({ message: t('me.pc.added', { name: created?.name ?? form.name }) });
                  close();
                }}
              >
                {t('common.done')}
              </button>
            )}
          </>
        }
      >
        {step === 1 ? (
          <OptionGroup label={titles[1] ?? ''}>
            <Option selected onSelect={() => {}} title={t('me.pc.mine')} desc={t('me.pc.mineD')} />
            <Option selected={false} onSelect={() => {}} disabled title={t('me.pc.server')} desc={t('me.pc.serverD')} />
          </OptionGroup>
        ) : step === 2 ? (
          <div style={{ display: 'grid', gap: 12 }}>
            {[
              [t('me.pc.i1'), t('me.pc.i1d')],
              [t('me.pc.i2'), t('me.pc.i2d')],
              [t('me.pc.i3'), t('me.pc.i3d')],
            ].map(([a, b], i) => (
              <div key={a} style={{ display: 'flex', gap: 12 }}>
                <span className="badge" style={{ width: 22, justifyContent: 'center', padding: 0 }} aria-hidden="true">
                  {i + 1}
                </span>
                <div style={{ flex: 1 }}>
                  <div style={{ fontWeight: 500 }}>{a}</div>
                  <div className="small muted">{b}</div>
                </div>
              </div>
            ))}
          </div>
        ) : step === 3 ? (
          <div style={{ display: 'grid', gap: 14 }}>
            <label className="field">
              <span className="lbl">{t('me.pc.name')}</span>
              <input
                className="input"
                value={form.name}
                maxLength={40}
                onChange={set('name')}
                placeholder={t('me.pc.namePh')}
                data-autofocus
              />
            </label>
            <div className="grid g2">
              <label className="field">
                <span className="lbl">{t('me.pc.hostname')}</span>
                <input
                  className="input mono"
                  value={form.hostname}
                  maxLength={63}
                  onChange={set('hostname')}
                  placeholder="DESKTOP-7KQ2"
                />
                <span className="help">{t('me.pc.hostnameHelp')}</span>
              </label>
              <label className="field">
                <span className="lbl">{t('me.pc.os')}</span>
                <select className="input" value={form.os} onChange={set('os')}>
                  {['Windows 11 Pro', 'Windows 10 Pro', 'macOS', 'Ubuntu 24.04'].map((o) => (
                    <option key={o}>{o}</option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span className="lbl">{t('me.pc.cpu')}</span>
                <input className="input" value={form.cpu} maxLength={60} onChange={set('cpu')} placeholder="Core i5" />
              </label>
              <label className="field">
                <span className="lbl">{t('me.pc.ram')}</span>
                <input
                  className="input num"
                  inputMode="numeric"
                  value={form.ramGb}
                  onChange={(e) => setForm((f) => ({ ...f, ramGb: e.target.value.replace(/\D/g, '').slice(0, 3) }))}
                />
              </label>
            </div>
            <div className="note">
              <Icon name="lock" />
              <span>{t('me.pc.lockNote')}</span>
            </div>
            {err ? (
              <div className="note err" role="alert">
                <Icon name="alert" />
                <span>{err}</span>
              </div>
            ) : null}
          </div>
        ) : (
          <>
            <div className="note">
              <Icon name="check" />
              <span>{t('me.pc.doneNote', { name: created?.name ?? form.name })}</span>
            </div>
            <p className="small muted" style={{ margin: '12px 0 0' }}>
              {t('me.pc.noBackup')}
            </p>
          </>
        )}
      </Modal>
    </>
  );
}

const MY_TOOLS = ['Hermes Agent', 'Claude Code', 'Codex', 'Other'] as const;

/** Employee: attach their own AI to their own machine (4 steps) → POST /agents (placement employee_machine). */
export function AttachAiLauncher({ machine, userId }: { machine: MachineDto; userId: string }) {
  const { t } = useT();
  const router = useRouter();
  const errMsg = useApiError();
  const [step, setStep] = useState(0);
  const [name, setName] = useState('');
  const [tool, setTool] = useState<(typeof MY_TOOLS)[number]>('Hermes Agent');
  const [how, setHow] = useState<'local' | 'mcp'>('local');
  const [docs, setDocs] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [created, setCreated] = useState<{ agent: AgentDto; token: string } | null>(null);
  const first = machine.owner?.name.split(' ').slice(-1)[0] ?? '';
  const defName = t('me.ai.defaultName', { name: first });
  const toolLabel = (x: (typeof MY_TOOLS)[number]) => (x === 'Other' ? t('agents.wiz.tools.Other') : x);
  const titles = ['', t('me.ai.t1'), t('me.ai.t2'), t('me.ai.t3'), t('me.ai.t4')];
  const close = () => {
    setStep(0);
    setCreated(null);
    setErr(null);
    router.refresh();
  };
  return (
    <>
      <button type="button" className="btn btn-secondary btn-sm" onClick={() => setStep(1)}>
        {t('me.ai.attach')}
      </button>
      <Modal
        open={step > 0}
        onClose={close}
        overlayClose={step === 1}
        eyebrow={t('me.ai.stepOf', { n: step, total: 4, machine: machine.name })}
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
              <button type="button" className="btn btn-primary" onClick={() => setStep((s) => s + 1)}>
                {t('common.continue')}
              </button>
            ) : step === 3 ? (
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  setErr(null);
                  try {
                    const r = await post<{ agent: AgentDto; token: string }>('/agents', {
                      name: name.trim() || defName,
                      tool: toolLabel(tool),
                      ownerUserId: userId,
                      placement: 'employee_machine',
                      machineId: machine.id,
                      scopes: docs ? { folders: [{ path: 'C:\\Users\\Documents', mode: 'write' }] } : { folders: [] },
                    });
                    setCreated(r);
                    setStep(4);
                  } catch (e) {
                    setErr(errMsg(e));
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                {busy ? <span className="spin" aria-hidden="true" /> : null}
                {t('me.ai.attachBtn')}
              </button>
            ) : (
              <button type="button" className="btn btn-primary" onClick={close}>
                {t('common.done')}
              </button>
            )}
          </>
        }
      >
        {step === 1 ? (
          <>
            <label className="field" style={{ marginBottom: 16 }}>
              <span className="lbl">{t('me.ai.name')}</span>
              <input
                className="input"
                value={name}
                maxLength={60}
                onChange={(e) => setName(e.target.value)}
                placeholder={defName}
                data-autofocus
              />
            </label>
            <OptionGroup label={t('agents.wiz.tool')}>
              {MY_TOOLS.map((x) => (
                <Option
                  key={x}
                  selected={tool === x}
                  onSelect={() => setTool(x)}
                  title={toolLabel(x)}
                  desc={t(
                    `me.ai.tools.${x === 'Hermes Agent' ? 'hermes' : x === 'Claude Code' ? 'claude' : x === 'Codex' ? 'codex' : 'other'}`,
                  )}
                />
              ))}
            </OptionGroup>
          </>
        ) : step === 2 ? (
          <OptionGroup label={titles[2] ?? ''}>
            <Option
              selected={how === 'local'}
              onSelect={() => setHow('local')}
              title={t('me.ai.local')}
              desc={t('me.ai.localD', { machine: machine.name })}
            />
            <Option
              selected={how === 'mcp'}
              onSelect={() => setHow('mcp')}
              title={t('me.ai.mcp')}
              desc={t('me.ai.mcpD')}
            />
          </OptionGroup>
        ) : step === 3 ? (
          <div>
            <div className="set" style={{ padding: '10px 0', border: 0, minHeight: 0 }}>
              <span>
                <span className="t1" style={{ display: 'block' }}>
                  {t('me.ai.always')}
                </span>
                <span className="t2" style={{ display: 'block' }}>
                  {t('me.ai.alwaysD', { machine: machine.name })}
                </span>
              </span>
              <span className="badge b-green">{t('common.on')}</span>
            </div>
            <fieldset className="field" style={{ marginTop: 12, border: 0, padding: 0 }}>
              <legend className="lbl">{t('me.ai.sees')}</legend>
              <label className="check-li">
                <input type="checkbox" className="chk" checked={docs} onChange={(e) => setDocs(e.target.checked)} />
                {t('me.ai.docs')}
              </label>
            </fieldset>
            <div className="note ai" style={{ marginTop: 12 }}>
              <Icon name="info" />
              <span>{t('me.ai.visible')}</span>
            </div>
            {err ? (
              <div className="note err" role="alert" style={{ marginTop: 12 }}>
                <Icon name="alert" />
                <span>{err}</span>
              </div>
            ) : null}
          </div>
        ) : created ? (
          how === 'local' ? (
            <div style={{ display: 'grid', gap: 12 }}>
              <div className="note">
                <Icon name="check" />
                <span>
                  {t('me.ai.doneLocal', { tool: created.agent.tool, name: created.agent.name, machine: machine.name })}
                </span>
              </div>
              <p className="small muted" style={{ margin: 0 }}>
                {t('me.ai.tokenLocal')}
              </p>
              <div className="code">{mcpConfig(created.agent.slug, created.agent.mcpUrl, created.token)}</div>
              <div>
                <CopyButton text={mcpConfig(created.agent.slug, created.agent.mcpUrl, created.token)} />
              </div>
            </div>
          ) : (
            <div style={{ display: 'grid', gap: 12 }}>
              <p className="small muted" style={{ margin: 0 }}>
                {t('me.ai.pasteMcp')}
              </p>
              <div className="code">{mcpConfig(created.agent.slug, created.agent.mcpUrl, created.token)}</div>
              <div>
                <CopyButton text={mcpConfig(created.agent.slug, created.agent.mcpUrl, created.token)} />
              </div>
            </div>
          )
        ) : null}
      </Modal>
    </>
  );
}

export function SignOutButton({ locale }: { locale: string }) {
  const { t } = useT();
  return (
    <button
      type="button"
      className="btn btn-secondary btn-sm"
      onClick={async () => {
        await post('/auth/logout').catch(() => {});
        window.location.assign(`/${locale}/login`);
      }}
    >
      <Icon name="logout" />
      {t('nav.signOut')}
    </button>
  );
}

/** Ends every session of the signed-in user (this browser included), after a short confirmation. */
export function SignOutEverywhere({ locale }: { locale: string }) {
  const { t } = useT();
  const toast = useToast();
  const errMsg = useApiError();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  return (
    <>
      <button type="button" className="btn btn-ghost btn-sm" onClick={() => setOpen(true)}>
        {t('me.account.outAll')}
      </button>
      <Modal
        open={open}
        onClose={() => (busy ? undefined : setOpen(false))}
        role="alertdialog"
        maxWidth={460}
        title={t('me.account.outAllT')}
        footer={
          <>
            <button type="button" className="btn btn-ghost" onClick={() => setOpen(false)} disabled={busy}>
              {t('common.cancel')}
            </button>
            <button
              type="button"
              className="btn btn-danger"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  await post('/auth/logout-all');
                  window.location.assign(`/${locale}/login`);
                } catch (e) {
                  toast({ message: errMsg(e), tone: 'err' });
                  setBusy(false);
                }
              }}
            >
              {t('me.account.outAll')}
            </button>
          </>
        }
      >
        <p className="small" style={{ margin: 0 }}>
          {t('me.account.outAllD')}
        </p>
      </Modal>
    </>
  );
}
