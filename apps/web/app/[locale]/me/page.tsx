import { type AgentDto, type MachineDto, type MemberDto, machines } from '@pc/core';
import type { Metadata } from 'next';
import { Icon } from '@/components/Icon';
import { AddPcLauncher } from '@/components/machines/AddPc';
import { MyRestoreFileButton } from '@/components/machines/RestoreClient';
import {
  AttachAiLauncher,
  ConsentPrompts,
  LiveToggle,
  MyAgentToggle,
  RestartIcon,
  SignOutButton,
  SignOutEverywhere,
} from '@/components/me/MeClient';
import { InstallApp } from '@/components/pwa/InstallApp';
import { Header } from '@/components/shell/Header';
import Link from '@/components/ui/Link';
import { Status } from '@/components/ui/Status';
import { loadMyMachines, loadUserShell, loadVisibleAgents } from '@/lib/data';
import { publicUrls } from '@/lib/env';
import { resolveLocale, serverFmt, serverT } from '@/lib/i18n';
import { statusTone } from '@/lib/machine-ui';
import { mfaKey } from '@/lib/member-ui';
import { canManage, requireUser, soft } from '@/lib/server';

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const { t } = serverT(await resolveLocale(params));
  return { title: t('meta.me') };
}

export default async function MePage({ params }: { params: Promise<{ locale: string }> }) {
  const locale = await resolveLocale(params);
  const { t } = serverT(locale);
  const { ctx, userId, role, label } = await requireUser(locale, `/${locale}/me`);
  const [shell, page, agentPage, pending] = await Promise.all([
    loadUserShell(),
    loadMyMachines(),
    soft(loadVisibleAgents(), { items: [] as AgentDto[], nextCursor: null, total: 0 }, 'listAgents'),
    soft(machines.listPendingViewRequestsForMe(ctx), [], 'pendingViews'),
  ]);
  const { org } = shell;
  // Account card: name/email, sign-in factors and devices come with the shell row (one query); role from the session.
  const who = shell.account;
  const mySessions = shell.account?.sessions ?? [];
  const me = {
    name: shell.me.name,
    email: shell.me.email,
    role,
    mfa: (who
      ? who.mfa.passkeys > 0 && who.mfa.totp
        ? 'passkey+totp'
        : who.mfa.passkeys > 0
          ? 'passkey'
          : who.mfa.totp
            ? 'totp'
            : 'none'
      : 'none') as MemberDto['mfa'],
  };
  const fmt = serverFmt(locale, org.timezone);
  const rank = (m: MachineDto) => (m.owner?.userId === userId ? (m.kind === 'physical' ? 2 : 0) : 1);
  // Agent computers live under "AI I'm in charge of", not in the personal computer grid.
  const mine = page.items.filter((m) => m.kind !== 'agent').sort((a, b) => rank(a) - rank(b));
  const myAgents = agentPage.items.filter((a) => a.owner.userId === userId);
  const agentsByMachine = new Map<string, AgentDto[]>();
  for (const a of agentPage.items)
    if (a.machine) agentsByMachine.set(a.machine.id, [...(agentsByMachine.get(a.machine.id) ?? []), a]);
  const first = (me?.name ?? label).split(' ').slice(-1)[0];
  const machineNames = Object.fromEntries(mine.map((m) => [m.id, m.name]));
  const pol = org.policies;
  const folders = myAgents.flatMap((a) => a.scopes.folders.map((f) => ({ ...f, agent: a.name })));
  const spec = (m: MachineDto) =>
    m.kind === 'physical' ? fmt.ram(m.ramMb) : t('common.spec', { vcpu: m.vcpu, ram: fmt.ram(m.ramMb) });
  const firstOwned = mine.find((m) => m.owner?.userId === userId && m.kind !== 'physical');

  return (
    <>
      <Header t={t} find={false} crumbs={[{ label: org.name }, { label: t('nav.myMachines') }]} />
      <main id="main" className="wrap">
        <div className="ph">
          <div>
            <h1 className="h1">{t('me.hello', { name: first })}</h1>
            <p className="sub">{t('me.count', { count: mine.length })}</p>
          </div>
          {pol.session.selfAddPhysical ? <AddPcLauncher gatewayUrl={publicUrls().gatewayUrl} /> : null}
        </div>

        <ConsentPrompts requests={pending} machineNames={machineNames} />

        {ctx.network?.allowed === false ? (
          <div className="note" role="status" style={{ marginBottom: 24 }}>
            <Icon name="lock" />
            <span>{t('me.network.blocked')}</span>
          </div>
        ) : null}

        {mine.length === 0 ? (
          <div className="card empty" style={{ marginBottom: 24 }}>
            <span className="otile lg">
              <Icon name="monitor" size={22} />
            </span>
            <div className="h3">{t('me.emptyT')}</div>
            <div className="small muted">{t(canManage(role) ? 'me.emptyOwnD' : 'me.emptyD')}</div>
          </div>
        ) : (
          <div className="grid g2" style={{ marginBottom: 24 }} id="machines">
            {mine.map((m) => {
              const own = m.owner?.userId === userId;
              const attached = agentsByMachine.get(m.id) ?? [];
              const canOpen = m.status === 'running';
              return (
                <section key={m.id} className="card" aria-labelledby={`m-${m.id}`}>
                  <div className="card-b">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                      <span className="otile">
                        <Icon name={m.kind === 'physical' ? 'pc' : 'monitor'} />
                      </span>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                          <h2 id={`m-${m.id}`} className="h3" style={{ fontSize: 16 }}>
                            {m.name}
                          </h2>
                          {m.kind === 'physical' ? (
                            <span className="badge b-line">{t('common.kind.physical')}</span>
                          ) : null}
                          {m.kind === 'shared' ? <span className="badge">{t('common.kind.shared')}</span> : null}
                        </div>
                        <div className="small muted">
                          {m.kind === 'shared' ? t('me.sharedWith', { count: Math.max(0, m.accessCount - 1) }) : m.os} ·{' '}
                          <span className="num nw" style={{ whiteSpace: 'nowrap' }}>
                            {spec(m)}
                          </span>
                        </div>
                      </div>
                      <Status tone={statusTone(m.status)} className="small">
                        {t(`common.machineStatus.${m.status}`)}
                      </Status>
                    </div>
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 16 }}>
                      {canOpen ? (
                        <Link
                          href={`/${locale}/session/${m.id}`}
                          className={`btn ${m.id === firstOwned?.id ? 'btn-primary' : 'btn-secondary'}`}
                        >
                          {t('me.openBrowser')}
                          {m.id === firstOwned?.id ? <Icon name="arrow" /> : null}
                        </Link>
                      ) : (
                        <span
                          className="btn btn-secondary"
                          aria-disabled="true"
                          style={{ opacity: 0.45, cursor: 'not-allowed' }}
                        >
                          {t('me.openBrowser')}
                        </span>
                      )}
                      <a href="#apps" className="btn btn-secondary">
                        {t('me.openApp')}
                      </a>
                      {own && m.backupMode !== 'na' ? (
                        <MyRestoreFileButton
                          machine={{
                            id: m.id,
                            name: m.name,
                            filesOnly: m.backupMode === 'files',
                            status: m.status,
                            ramMb: m.ramMb,
                          }}
                        />
                      ) : null}
                      {own && m.kind !== 'physical' ? <RestartIcon machine={m} /> : null}
                    </div>
                  </div>
                  {own && m.kind !== 'agent' && m.aiCapable ? (
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 12,
                        flexWrap: 'wrap',
                        padding: '12px 20px',
                        borderTop: '1px solid var(--g400)',
                        background: 'var(--bg2)',
                        borderRadius: '0 0 var(--r-md) var(--r-md)',
                      }}
                    >
                      <span className="av ai" aria-hidden="true">
                        <Icon name="ai" />
                      </span>
                      {attached.length === 0 ? (
                        <>
                          <span className="small muted" style={{ flex: 1 }}>
                            {pol.ai.employeeAttach ? t('me.ai.none') : t('me.ai.notAllowed')}
                          </span>
                          {pol.ai.employeeAttach ? <AttachAiLauncher machine={m} userId={userId} /> : null}
                        </>
                      ) : (
                        attached.slice(0, 1).map((a) => (
                          <span
                            key={a.id}
                            style={{
                              display: 'flex',
                              flex: 1,
                              alignItems: 'center',
                              gap: 8,
                              minWidth: 0,
                              flexWrap: 'wrap',
                            }}
                          >
                            <span className="small" style={{ flex: 1, minWidth: 0 }}>
                              <strong className="ai-t">{a.name}</strong> · {a.tool} ·{' '}
                              {t(`common.agentStatus.${a.status}`)}
                            </span>
                            {a.owner.userId === userId && a.status !== 'stopped' ? (
                              <MyAgentToggle agent={a} action="stop" />
                            ) : null}
                          </span>
                        ))
                      )}
                    </div>
                  ) : (
                    <div className="card-f">
                      <span>
                        {m.kind === 'shared'
                          ? t('machines.access.noteShared')
                          : m.kind === 'physical'
                            ? !m.linked
                              ? t('me.pcMissing')
                              : m.status === 'running'
                                ? t('me.physLock')
                                : t('me.pcOff')
                            : t('me.mineFoot')}
                      </span>
                    </div>
                  )}
                </section>
              );
            })}
          </div>
        )}

        <section className="card" id="ai" aria-labelledby="ai-h" style={{ marginBottom: 24, scrollMarginTop: 24 }}>
          <div className="card-h">
            <h2 id="ai-h" className="h2">
              {t('me.ai.title')}
            </h2>
          </div>
          {myAgents.length === 0 ? (
            <div className="li small muted" style={{ borderTop: 0 }}>
              {t('me.ai.empty')}
            </div>
          ) : (
            myAgents.map((a) => (
              <LiveToggle
                key={a.id}
                agent={a}
                machineStatus={page.items.find((x) => x.id === a.machine?.id)?.status ?? null}
              />
            ))
          )}
        </section>

        <div className="grid g2" style={{ marginBottom: 24 }}>
          <section className="card" id="folders" aria-labelledby="f-h" style={{ scrollMarginTop: 24 }}>
            <div className="card-h">
              <h2 id="f-h" className="h2">
                {t('nav.sharedFolders')}
              </h2>
            </div>
            <div className="list">
              {folders.length === 0 ? (
                <div className="li small muted">{t('me.folders.empty')}</div>
              ) : (
                folders.map((f) => (
                  <div className="li small" key={`${f.agent}-${f.path}`}>
                    <span className="otile" style={{ width: 28, height: 28 }}>
                      <Icon name="folder" />
                    </span>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div className="mono">{f.path}</div>
                      <div className="muted">
                        {t('me.folders.sharedTo')} <span className="ai-t">{f.agent}</span>
                      </div>
                    </div>
                    <span className="badge">{f.mode === 'write' ? t('agents.perm.write') : t('agents.perm.read')}</span>
                  </div>
                ))
              )}
            </div>
          </section>
          <section className="card" id="account" aria-labelledby="acc-h" style={{ scrollMarginTop: 24 }}>
            <div className="card-h">
              <h2 id="acc-h" className="h2">
                {t('me.account.title')}
              </h2>
            </div>
            <div className="card-b">
              <dl className="kv">
                <dt>{t('me.account.email')}</dt>
                <dd>{me?.email ?? t('common.dash')}</dd>
                <dt>{t('people.col.mfa')}</dt>
                <dd>{me ? t(`common.mfa.${mfaKey(me.mfa)}`) : t('common.dash')}</dd>
                <dt>{t('people.role')}</dt>
                <dd>{me ? t(`common.role.${me.role}`) : t('common.dash')}</dd>
                <dt>{t('me.account.session')}</dt>
                <dd>{t('me.account.sessionV', { hours: pol.login.sessionHours })}</dd>
                {who?.mfa.totp ? (
                  <>
                    <dt>{t('me.account.codes')}</dt>
                    <dd className={who.mfa.recoveryCodesLeft <= 2 ? 'warn-t' : undefined}>
                      {t('me.account.codesV', { count: who.mfa.recoveryCodesLeft })}
                    </dd>
                  </>
                ) : null}
                {mySessions.length ? (
                  <>
                    <dt>{t('me.account.devices')}</dt>
                    <dd>{t('me.account.devicesV', { count: mySessions.length })}</dd>
                  </>
                ) : null}
              </dl>
            </div>
            <div className="card-f">
              <span>{t('me.account.lost')}</span>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <SignOutEverywhere locale={locale} />
                <SignOutButton locale={locale} />
              </div>
            </div>
          </section>
        </div>

        <section className="card" id="apps" aria-labelledby="apps-h" style={{ scrollMarginTop: 24 }}>
          <div className="card-b" style={{ display: 'flex', gap: 24, alignItems: 'flex-start', flexWrap: 'wrap' }}>
            <div style={{ flex: '1 1 260px' }}>
              <h2 id="apps-h" className="h2">
                {t('me.apps.title')}
              </h2>
              <div className="small muted">{t('me.apps.sub')}</div>
            </div>
            <div style={{ flex: '2 1 360px', minWidth: 0 }}>
              <InstallApp />
            </div>
          </div>
        </section>
      </main>
    </>
  );
}
