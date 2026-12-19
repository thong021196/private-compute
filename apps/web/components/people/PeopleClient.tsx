'use client';

import type { GroupDto, Role, TemplateDto } from '@pc/core';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useMemo, useRef, useState } from 'react';
import { del, get, patch, post } from '@/lib/client-api';
import { Icon } from '../Icon';
import { useT } from '../i18n/I18nProvider';
import { Modal, Option, OptionGroup } from '../ui/Modal';
import { type Person, PersonPicker } from '../ui/PersonPicker';
import { useToast } from '../ui/Toast';
import { useApiError } from '../ui/useApiError';

const EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;
export function parseEmails(text: string): { valid: string[]; invalid: string[] } {
  const parts = text
    .split(/[\n,;\s]+/)
    .map((x) => x.trim().replace(/^["']|["']$/g, ''))
    .filter(Boolean);
  const valid = [...new Set(parts.filter((p) => EMAIL_RE.test(p)).map((p) => p.toLowerCase()))];
  const invalid = parts.filter((p) => !EMAIL_RE.test(p));
  return { valid, invalid };
}

/** Invite button + modal (multiple emails). Opens with ?invite=1. */
export function InviteLauncher({ groups, initialEmails }: { groups: GroupDto[]; initialEmails?: string[] }) {
  const { t } = useT();
  const sp = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (sp.get('invite') === '1') setOpen(true);
  }, [sp]);
  const close = () => {
    setOpen(false);
    if (sp.get('invite')) router.replace(pathname, { scroll: false });
  };
  return (
    <>
      <button type="button" className="btn btn-primary" onClick={() => setOpen(true)}>
        <Icon name="plus" />
        {t('people.invite')}
      </button>
      {open ? <InviteModal groups={groups} onClose={close} initialEmails={initialEmails} /> : null}
    </>
  );
}

function InviteModal({
  groups,
  onClose,
  initialEmails,
}: {
  groups: GroupDto[];
  onClose: () => void;
  initialEmails?: string[];
}) {
  const { t } = useT();
  const router = useRouter();
  const toast = useToast();
  const errMsg = useApiError();
  const [text, setText] = useState((initialEmails ?? []).join('\n'));
  const [role, setRole] = useState<Role>('member');
  const [groupId, setGroupId] = useState<string>(groups[0]?.id ?? '');
  const [provision, setProvision] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const { valid, invalid } = useMemo(() => parseEmails(text), [text]);
  return (
    <Modal
      open
      onClose={onClose}
      title={t('people.inviteTitle')}
      footer={
        <>
          <span className="small muted">{t('people.inviteExpires')}</span>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || valid.length === 0}
            onClick={async () => {
              setBusy(true);
              setErr(null);
              try {
                const r = await post<{ invited: number; skipped: string[] }>('/members/invite', {
                  emails: valid,
                  role,
                  groupId: groupId || null,
                  provisionMachine: provision,
                });
                toast({
                  message: r.skipped.length
                    ? t('people.invitedSkipped', { count: r.invited, skipped: r.skipped.length })
                    : t('people.invited', { count: r.invited }),
                });
                onClose();
                router.refresh();
              } catch (e) {
                setErr(errMsg(e));
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? <span className="spin" aria-hidden="true" /> : null}
            {valid.length > 1 ? t('people.sendMany', { count: valid.length }) : t('people.sendOne')}
          </button>
        </>
      }
    >
      <div style={{ display: 'grid', gap: 16 }}>
        <label className="field">
          <span className="lbl">{t('people.emails')}</span>
          <textarea
            className={`input${invalid.length ? ' err-field' : ''}`}
            rows={4}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={'mai@minhan.vn\ntuan@minhan.vn'}
            data-autofocus
            aria-describedby="inv-help"
          />
          <span className="help" id="inv-help">
            {invalid.length
              ? t('people.invalidEmails', { list: invalid.slice(0, 3).join(', ') })
              : t('people.emailsHelp')}
          </span>
        </label>
        <div className="grid g2">
          <label className="field">
            <span className="lbl">{t('people.role')}</span>
            <select className="input" value={role} onChange={(e) => setRole(e.target.value as Role)}>
              <option value="member">{t('common.role.member')}</option>
              <option value="support">{t('common.role.support')}</option>
              <option value="admin">{t('common.role.admin')}</option>
            </select>
          </label>
          <label className="field">
            <span className="lbl">{t('people.group')}</span>
            <select className="input" value={groupId} onChange={(e) => setGroupId(e.target.value)}>
              {groups.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name}
                </option>
              ))}
              <option value="">{t('people.noGroup')}</option>
            </select>
          </label>
        </div>
        <label className="set" style={{ padding: 0, border: 0, minHeight: 0 }}>
          <span>
            <span className="t1" style={{ display: 'block' }}>
              {t('people.provisionOnAccept')}
            </span>
            <span className="t2" style={{ display: 'block' }}>
              {t('people.provisionOnAcceptD')}
            </span>
          </span>
          <input type="checkbox" className="sw" checked={provision} onChange={(e) => setProvision(e.target.checked)} />
        </label>
        {err ? (
          <div className="note err" role="alert">
            <Icon name="alert" />
            <span>{err}</span>
          </div>
        ) : null}
      </div>
    </Modal>
  );
}

/** CSV import: reads emails (first column, or an "email" header column) and opens the invite flow. */
export function CsvImport({ groups }: { groups: GroupDto[] }) {
  const { t } = useT();
  const input = useRef<HTMLInputElement>(null);
  const [emails, setEmails] = useState<string[] | null>(null);
  const toast = useToast();
  return (
    <>
      <button type="button" className="btn btn-secondary" onClick={() => input.current?.click()}>
        <Icon name="upload" />
        {t('people.csv')}
      </button>
      <input
        ref={input}
        type="file"
        accept=".csv,text/csv"
        hidden
        aria-label={t('people.csv')}
        onChange={async (e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (!f) return;
          const text = await f.text();
          const lines = text.split(/\r?\n/).filter((l) => l.trim());
          const header = (lines[0] ?? '')
            .toLowerCase()
            .split(',')
            .map((c) => c.trim().replace(/"/g, ''));
          const col = Math.max(0, header.indexOf('email'));
          const start = header.includes('email') ? 1 : 0;
          const found = parseEmails(
            lines
              .slice(start)
              .map((l) => l.split(',')[col] ?? '')
              .join('\n'),
          ).valid;
          if (found.length === 0) toast({ message: t('people.csvEmpty'), tone: 'err' });
          else setEmails(found);
        }}
      />
      {emails ? <InviteModal groups={groups} onClose={() => setEmails(null)} initialEmails={emails} /> : null}
    </>
  );
}

export function CreateGroup({ templates }: { templates: TemplateDto[] }) {
  const { t } = useT();
  const router = useRouter();
  const toast = useToast();
  const errMsg = useApiError();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [tpl, setTpl] = useState('');
  const [auto, setAuto] = useState(false);
  const [busy, setBusy] = useState(false);
  return (
    <>
      <button type="button" className="btn btn-secondary btn-sm" onClick={() => setOpen(true)}>
        <Icon name="plus" />
        {t('people.groups.create')}
      </button>
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title={t('people.groups.create')}
        footer={
          <>
            <span />
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy || !name.trim()}
              onClick={async () => {
                setBusy(true);
                try {
                  await post('/groups', { name: name.trim(), templateId: tpl || null, autoProvision: auto });
                  toast({ message: t('people.groups.created', { name: name.trim() }) });
                  setOpen(false);
                  setName('');
                  router.refresh();
                } catch (e) {
                  toast({ message: errMsg(e), tone: 'err' });
                } finally {
                  setBusy(false);
                }
              }}
            >
              {t('people.groups.create')}
            </button>
          </>
        }
      >
        <div style={{ display: 'grid', gap: 14 }}>
          <label className="field">
            <span className="lbl">{t('people.groups.name')}</span>
            <input
              className="input"
              value={name}
              maxLength={60}
              onChange={(e) => setName(e.target.value)}
              placeholder={t('people.groups.namePh')}
              data-autofocus
            />
          </label>
          <label className="field">
            <span className="lbl">{t('people.groups.template')}</span>
            <select className="input" value={tpl} onChange={(e) => setTpl(e.target.value)}>
              <option value="">{t('people.groups.noTemplate')}</option>
              {templates
                .filter((x) => !x.forAgents)
                .map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.name}
                  </option>
                ))}
            </select>
          </label>
          <label className="set" style={{ padding: 0, border: 0, minHeight: 0 }}>
            <span>
              <span className="t1" style={{ display: 'block' }}>
                {t('people.groups.auto')}
              </span>
              <span className="t2" style={{ display: 'block' }}>
                {t('people.groups.autoD')}
              </span>
            </span>
            <input
              type="checkbox"
              className="sw"
              checked={auto}
              disabled={!tpl}
              onChange={(e) => setAuto(e.target.checked)}
            />
          </label>
        </div>
      </Modal>
    </>
  );
}

export function EditMember({
  userId,
  role,
  groupIds,
  groups,
  canSetAdmin,
}: {
  userId: string;
  role: Role;
  groupIds: string[];
  groups: GroupDto[];
  canSetAdmin: boolean;
}) {
  const { t } = useT();
  const router = useRouter();
  const toast = useToast();
  const errMsg = useApiError();
  const [open, setOpen] = useState(false);
  const [r, setR] = useState<Role>(role);
  const [gs, setGs] = useState<string[]>(groupIds);
  const [busy, setBusy] = useState(false);
  return (
    <>
      <button
        type="button"
        className="btn btn-secondary btn-sm"
        onClick={() => {
          setR(role);
          setGs(groupIds);
          setOpen(true);
        }}
        disabled={role === 'owner'}
      >
        {t('common.edit')}
      </button>
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title={t('people.d.editTitle')}
        footer={
          <>
            <span />
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  await patch(`/members/${userId}`, { role: r, groupIds: gs });
                  toast({ message: t('common.savedChanges') });
                  setOpen(false);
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
        <div style={{ display: 'grid', gap: 14 }}>
          <label className="field">
            <span className="lbl">{t('people.role')}</span>
            <select className="input" value={r} onChange={(e) => setR(e.target.value as Role)} data-autofocus>
              <option value="member">{t('common.role.member')}</option>
              <option value="support">{t('common.role.support')}</option>
              <option value="admin" disabled={!canSetAdmin}>
                {t('common.role.admin')}
              </option>
            </select>
          </label>
          <fieldset className="field" style={{ border: 0, padding: 0, margin: 0 }}>
            <legend className="lbl">{t('people.groups.title')}</legend>
            {groups.length === 0 ? <span className="small muted">{t('people.groups.none')}</span> : null}
            {groups.map((g) => (
              <label key={g.id} className="check-li">
                <input
                  type="checkbox"
                  className="chk"
                  checked={gs.includes(g.id)}
                  onChange={(e) => setGs((cur) => (e.target.checked ? [...cur, g.id] : cur.filter((x) => x !== g.id)))}
                />
                {g.name}
              </label>
            ))}
          </fieldset>
        </div>
      </Modal>
    </>
  );
}

type MachineChoice = 'transfer' | 'keep_off' | 'delete_30d';

/** 4-step offboarding: lock sign-in → machine → AI agents → confirm. Undo = reactivate. */
export function OffboardWizard({
  userId,
  name,
  machines,
  agents,
}: {
  userId: string;
  name: string;
  machines: { id: string; name: string }[];
  agents: { id: string; name: string }[];
}) {
  const { t } = useT();
  const router = useRouter();
  const toast = useToast();
  const errMsg = useApiError();
  const [step, setStep] = useState(0);
  const [choice, setChoice] = useState<MachineChoice>('keep_off');
  const [transferTo, setTransferTo] = useState<Person[]>([]);
  const [agentsTo, setAgentsTo] = useState<Person[]>([]);
  const [pauseAgents, setPauseAgents] = useState(false);
  const [busy, setBusy] = useState(false);
  const short = name.split(' ').slice(-1)[0] ?? name;
  const machineLabel = machines[0]?.name ?? t('people.off.theMachine');
  const agentLabel = agents.length === 1 ? (agents[0]?.name ?? '') : t('people.off.agentsN', { count: agents.length });
  const titles = [
    '',
    t('people.off.t1'),
    t('people.off.t2', { machine: machineLabel }),
    t('people.off.t3', { who: short }),
    t('people.off.t4'),
  ];
  const valid = step !== 2 || choice !== 'transfer' || transferTo.length === 1;
  const valid3 = step !== 3 || agents.length === 0 || pauseAgents || agentsTo.length === 1;
  const close = () => setStep(0);
  const submit = async () => {
    setBusy(true);
    try {
      await post(`/members/${userId}/offboard`, {
        machine: choice,
        transferTo: choice === 'transfer' ? transferTo[0]?.userId : undefined,
        agentsTo: agents.length === 0 || pauseAgents ? null : (agentsTo[0]?.userId ?? null),
      });
      close();
      toast({
        message: t('people.off.done', { name }),
        undo: async () => {
          try {
            await post(`/members/${userId}/reactivate`);
            toast({ message: t('people.d.reactivated', { name }) });
          } catch (e) {
            toast({ message: errMsg(e), tone: 'err' });
          }
          router.refresh();
        },
      });
      router.refresh();
    } catch (e) {
      toast({ message: errMsg(e), tone: 'err' });
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <button type="button" className="btn btn-danger-ghost" onClick={() => setStep(1)}>
        {t('people.d.offboard')}
      </button>
      <Modal
        open={step > 0}
        onClose={close}
        overlayClose={false}
        eyebrow={t('people.off.stepOf', { n: step, total: 4, name })}
        title={titles[step]}
        steps={{ total: 4, current: step }}
        footer={
          <>
            <button
              type="button"
              className="btn btn-ghost"
              disabled={step <= 1}
              onClick={() => setStep((s) => Math.max(1, s - 1))}
            >
              {t('common.back')}
            </button>
            {step < 4 ? (
              <button
                type="button"
                className="btn btn-primary"
                disabled={!valid || !valid3}
                onClick={() => setStep((s) => s + 1)}
              >
                {t('common.continue')}
              </button>
            ) : (
              <button type="button" className="btn btn-danger" disabled={busy} onClick={submit}>
                {busy ? <span className="spin" aria-hidden="true" /> : null}
                {t('people.d.offboard')}
              </button>
            )}
          </>
        }
      >
        {step === 1 ? (
          <div style={{ display: 'grid' }}>
            {[t('people.off.l1', { who: short }), t('people.off.l2'), t('people.off.l3', { who: short })].map((x) => (
              <div className="check-li" key={x}>
                <span className="ok">
                  <Icon name="check" />
                </span>
                <span>{x}</span>
              </div>
            ))}
          </div>
        ) : step === 2 ? (
          machines.length === 0 ? (
            <div className="note">
              <Icon name="info" />
              <span>{t('people.off.noMachine', { who: short })}</span>
            </div>
          ) : (
            <div style={{ display: 'grid', gap: 14 }}>
              <OptionGroup label={titles[2] ?? ''}>
                {(['transfer', 'keep_off', 'delete_30d'] as MachineChoice[]).map((c) => (
                  <Option
                    key={c}
                    selected={choice === c}
                    onSelect={() => setChoice(c)}
                    title={t(`people.off.m.${c}`)}
                    desc={t(`people.off.m.${c}D`)}
                  />
                ))}
              </OptionGroup>
              {choice === 'transfer' ? (
                <PersonPicker
                  label={t('people.off.transferTo')}
                  value={transferTo}
                  onChange={setTransferTo}
                  exclude={[userId]}
                />
              ) : null}
            </div>
          )
        ) : step === 3 ? (
          agents.length === 0 ? (
            <div className="note">
              <Icon name="info" />
              <span>{t('people.off.noAgents', { who: short })}</span>
            </div>
          ) : (
            <div style={{ display: 'grid', gap: 12 }}>
              {!pauseAgents ? (
                <PersonPicker
                  label={t('people.off.agentsTo', { agent: agentLabel })}
                  help={t('people.off.agentsHelp')}
                  value={agentsTo}
                  onChange={setAgentsTo}
                  exclude={[userId]}
                />
              ) : null}
              <label className="check-li">
                <input
                  type="checkbox"
                  className="chk"
                  checked={pauseAgents}
                  onChange={(e) => setPauseAgents(e.target.checked)}
                />
                {t('people.off.pauseAgents')}
              </label>
            </div>
          )
        ) : step === 4 ? (
          <>
            <dl className="kv">
              <dt>{t('people.off.r.login')}</dt>
              <dd>{t('people.off.r.loginV')}</dd>
              <dt>{machineLabel}</dt>
              <dd>
                {machines.length === 0
                  ? t('common.none')
                  : choice === 'transfer'
                    ? t('people.off.r.transfer', { who: transferTo[0]?.name ?? '' })
                    : t(`people.off.m.${choice}`)}
              </dd>
              {agents.length ? (
                <>
                  <dt>{agentLabel}</dt>
                  <dd>
                    {pauseAgents
                      ? t('people.off.r.paused')
                      : t('people.off.r.agentsTo', { who: agentsTo[0]?.name ?? '' })}
                  </dd>
                </>
              ) : null}
              <dt>{t('people.off.r.data')}</dt>
              <dd>{t('people.off.r.dataV')}</dd>
            </dl>
            <div className="note" style={{ marginTop: 16 }}>
              <Icon name="info" />
              <span>{t('people.off.r.reopen')}</span>
            </div>
          </>
        ) : null}
      </Modal>
    </>
  );
}

export function ReactivateButton({ userId, name }: { userId: string; name: string }) {
  const { t } = useT();
  const router = useRouter();
  const toast = useToast();
  const errMsg = useApiError();
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      className="btn btn-secondary"
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        try {
          await post(`/members/${userId}/reactivate`);
          toast({ message: t('people.d.reactivated', { name }) });
          router.refresh();
        } catch (e) {
          toast({ message: errMsg(e), tone: 'err' });
        } finally {
          setBusy(false);
        }
      }}
    >
      {t('people.d.reactivate')}
    </button>
  );
}

/**
 * Person page › Sign-in and devices: "Sign out everywhere" and "Reset sign-in" (lost phone), each behind a
 * short confirmation that says exactly what happens. Both are recorded in the activity log by the server.
 */
export function MemberSessionActions({
  userId,
  name,
  canSignOut,
  canReset,
  hasSessions,
}: {
  userId: string;
  name: string;
  canSignOut: boolean;
  canReset: boolean;
  hasSessions: boolean;
}) {
  const { t } = useT();
  const router = useRouter();
  const toast = useToast();
  const errMsg = useApiError();
  const [open, setOpen] = useState<null | 'out' | 'reset'>(null);
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    try {
      if (open === 'out') {
        const r = await del<{ ended: number }>(`/members/${userId}/sessions`);
        toast({ message: t('people.d.sess.signedOut', { count: r?.ended ?? 0 }) });
      } else {
        await post(`/members/${userId}/reset-login`);
        toast({ message: t('people.d.sess.resetDone', { name }) });
      }
      setOpen(null);
      router.refresh();
    } catch (e) {
      toast({ message: errMsg(e), tone: 'err' });
    } finally {
      setBusy(false);
    }
  };
  if (!canSignOut && !canReset) return null;
  return (
    <>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        {canSignOut ? (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={!hasSessions}
            onClick={() => setOpen('out')}
          >
            <Icon name="logout" />
            {t('people.d.sess.signOut')}
          </button>
        ) : null}
        {canReset ? (
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => setOpen('reset')}>
            <Icon name="key" />
            {t('people.d.sess.reset')}
          </button>
        ) : null}
      </div>
      <Modal
        open={open !== null}
        onClose={() => (busy ? undefined : setOpen(null))}
        role="alertdialog"
        maxWidth={480}
        title={open === 'reset' ? t('people.d.sess.resetT', { name }) : t('people.d.sess.signOutT', { name })}
        footer={
          <>
            <button type="button" className="btn btn-ghost" onClick={() => setOpen(null)} disabled={busy}>
              {t('common.cancel')}
            </button>
            <button type="button" className="btn btn-danger" onClick={run} disabled={busy}>
              {open === 'reset' ? t('people.d.sess.reset') : t('people.d.sess.signOut')}
            </button>
          </>
        }
      >
        {open === 'reset' ? (
          <div style={{ display: 'grid', gap: 12 }}>
            <p className="small" style={{ margin: 0 }}>
              {t('people.d.sess.resetD', { name })}
            </p>
            <ul className="small" style={{ margin: 0, paddingLeft: 18, display: 'grid', gap: 6 }}>
              <li>{t('people.d.sess.reset1')}</li>
              <li>{t('people.d.sess.reset2')}</li>
              <li>{t('people.d.sess.reset3')}</li>
            </ul>
          </div>
        ) : (
          <p className="small" style={{ margin: 0 }}>
            {t('people.d.sess.signOutD', { name })}
          </p>
        )}
      </Modal>
    </>
  );
}

/** Loads templates for the groups tab lazily (keeps the people list payload small). */
export function useTemplates() {
  const [list, setList] = useState<TemplateDto[]>([]);
  useEffect(() => {
    get<TemplateDto[] | { items: TemplateDto[] }>('/templates')
      .then((r) => setList(Array.isArray(r) ? r : r.items))
      .catch(() => {});
  }, []);
  return list;
}
