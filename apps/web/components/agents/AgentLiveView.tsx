'use client';

import type { AgentDto } from '@pc/core';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import Link from '@/components/ui/Link';
import { post } from '@/lib/client-api';
import { Icon } from '../Icon';
import { useT } from '../i18n/I18nProvider';
import { DesktopViewer } from '../session/DesktopViewer';
import { useToast } from '../ui/Toast';
import { useApiError } from '../ui/useApiError';

/**
 * "Watch live" for an AI agent: the agent's own computer in the embedded, view-only desktop viewer (grant mode
 * 'view'; staff may watch agent computers without consent, SPEC §5). The person in charge can take control: the agent
 * is paused and the viewer reconnects with a control grant; "Give back" resumes the agent and returns to view only.
 * Pause / Stop call the agent status API. Without guacd the viewer shows its connecting → error state with a retry.
 */
export function AgentLiveView({
  agent,
  machineStatus,
  locale,
  canView,
  canControl,
  canManage,
  compact = false,
}: {
  agent: AgentDto;
  machineStatus: string | null;
  locale: string;
  /** May open the screen (staff, or the person in charge). */
  canView: boolean;
  /** The person in charge (core grants them control). */
  canControl: boolean;
  /** May pause / stop (owner/admin, or the person in charge). */
  canManage: boolean;
  compact?: boolean;
}) {
  const { t, td } = useT();
  const router = useRouter();
  const toast = useToast();
  const errMsg = useApiError();
  const [take, setTake] = useState(false);
  const [busy, setBusy] = useState(false);
  const paused = agent.status === 'paused';
  const stopped = agent.status === 'stopped';
  const running = machineStatus === 'running';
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

  const setStatus = async (status: 'active' | 'paused' | 'stopped', msg?: string) => {
    setBusy(true);
    try {
      await post(`/agents/${agent.id}/status`, { status });
      if (msg) toast({ message: msg });
      router.refresh();
      return true;
    } catch (e) {
      toast({ message: errMsg(e), tone: 'err' });
      return false;
    } finally {
      setBusy(false);
    }
  };

  const showScreen = !!agent.machine && canView && running;
  return (
    <div className="live" data-testid="agent-live">
      <div className="live-bar" style={{ background: bar }}>
        <span className="st" aria-live="polite">
          <Icon name={take ? 'pointer' : 'eye'} />
          {text}
        </span>
        <span className="mono" style={{ fontSize: 12, color: '#fff' }}>
          {agent.machine ? agent.machine.name : t('agents.live.noScreen')}
          {showScreen && !take ? ` · ${t('agents.live.viewOnly')}` : ''}
        </span>
      </div>
      <div className="live-screen" style={compact ? { aspectRatio: '16 / 8' } : undefined}>
        {showScreen && agent.machine ? (
          <DesktopViewer
            key={take ? 'control' : 'view'}
            embedded
            mode={take ? 'control' : 'view'}
            machineId={agent.machine.id}
            machineName={agent.machine.name}
            backHref={`/${locale}/app/agents/${agent.id}`}
            viewRequestId={null}
            isOwner={false}
            ownerName={null}
          />
        ) : (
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
                  ? t('agents.live.notRunning', {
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
            </div>
          </div>
        )}
      </div>
      <div className="live-tools">
        {canManage && !stopped ? (
          <button
            type="button"
            className="btn btn-sm"
            disabled={busy || take}
            onClick={() =>
              setStatus(
                paused ? 'active' : 'paused',
                paused ? t('agents.resumed', { name: agent.name }) : t('agents.paused', { name: agent.name }),
              )
            }
          >
            <Icon name={paused ? 'play' : 'pause'} />
            {paused ? t('agents.resume') : t('agents.pause')}
          </button>
        ) : null}
        {agent.machine && !stopped && showScreen && canControl ? (
          <button
            type="button"
            className="btn btn-sm"
            disabled={busy}
            aria-pressed={take}
            onClick={async () => {
              if (take) {
                if (await setStatus('active')) setTake(false);
              } else if (await setStatus('paused')) setTake(true);
            }}
          >
            <Icon name="pointer" />
            {take ? t('agents.live.giveBack') : t('agents.live.takeOver')}
          </button>
        ) : null}
        {showScreen && agent.machine ? (
          <Link href={`/${locale}/session/${agent.machine.id}`} className="btn btn-sm">
            <Icon name="expand" />
            {t('agents.live.fullScreen')}
          </Link>
        ) : null}
        {canManage && !stopped ? (
          <button
            type="button"
            className="btn btn-sm"
            style={{ marginLeft: 'auto' }}
            disabled={busy}
            onClick={async () => {
              if (await setStatus('stopped', t('agents.stopped', { name: agent.name }))) setTake(false);
            }}
          >
            <Icon name="stop" />
            {t('agents.stop')}
          </button>
        ) : null}
      </div>
      {take || (agent.machine && !stopped && showScreen && !canControl) ? (
        <p
          className="small live-note"
          style={{ margin: 0, padding: '0 12px 10px', color: '#c9c9c9', background: '#171717' }}
        >
          {take ? t('agents.live.pausedForYou') : t('agents.live.controlOnlyOwner', { name: agent.owner.name })}
        </p>
      ) : null}
    </div>
  );
}
