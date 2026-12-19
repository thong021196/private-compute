'use client';

import { useEffect, useState } from 'react';
import { Icon } from '../Icon';
import { useT } from '../i18n/I18nProvider';
import type { InstallPromptEvent } from './PwaRegister';

type Platform = 'desktop' | 'mac' | 'ios' | 'android';

function detectPlatform(): Platform {
  const ua = navigator.userAgent;
  const touchMac = /Macintosh/.test(ua) && navigator.maxTouchPoints > 1;
  if (/iPhone|iPad|iPod/.test(ua) || touchMac) return 'ios';
  if (/Android/.test(ua)) return 'android';
  if (/Macintosh/.test(ua) && /Safari/.test(ua) && !/Chrome|Chromium|Edg\//.test(ua)) return 'mac';
  return 'desktop';
}

const ORDER: Platform[] = ['desktop', 'mac', 'ios', 'android'];

/**
 * "Install the app" (PWA): an Install button where the browser offers one (Chrome/Edge on desktop and Android),
 * otherwise clear steps for the current platform (Safari on iPhone/iPad/Mac), with the other platforms listed below.
 */
export function InstallApp({ compact = false }: { compact?: boolean }) {
  const { t } = useT();
  const [platform, setPlatform] = useState<Platform | null>(null);
  const [prompt, setPrompt] = useState<InstallPromptEvent | null>(null);
  const [state, setState] = useState<'idle' | 'installed' | 'dismissed' | 'standalone'>('idle');
  useEffect(() => {
    setPlatform(detectPlatform());
    const standalone =
      window.matchMedia?.('(display-mode: standalone)').matches ||
      (navigator as Navigator & { standalone?: boolean }).standalone === true;
    if (standalone) setState('standalone');
    setPrompt(window.__pcInstallPrompt ?? null);
    const onAvail = () => setPrompt(window.__pcInstallPrompt ?? null);
    const onInstalled = () => {
      setPrompt(null);
      setState('installed');
    };
    window.addEventListener('pc:installable', onAvail);
    window.addEventListener('pc:installed', onInstalled);
    return () => {
      window.removeEventListener('pc:installable', onAvail);
      window.removeEventListener('pc:installed', onInstalled);
    };
  }, []);
  const install = async () => {
    if (!prompt) return;
    await prompt.prompt();
    const choice = await prompt.userChoice.catch(() => ({ outcome: 'dismissed' as const }));
    window.__pcInstallPrompt = null;
    setPrompt(null);
    setState(choice.outcome === 'accepted' ? 'installed' : 'dismissed');
  };
  const steps = platform ? [platform, ...ORDER.filter((p) => p !== platform)] : ORDER;
  return (
    <div style={{ display: 'grid', gap: 12 }} data-testid="install-app">
      {state === 'standalone' || state === 'installed' ? (
        <div className="note" role="status">
          <Icon name="check" />
          <span>{state === 'standalone' ? t('me.apps.running') : t('me.apps.installed')}</span>
        </div>
      ) : prompt ? (
        <div>
          <button type="button" className="btn btn-primary" onClick={install}>
            <Icon name="download" />
            {t('me.apps.install')}
          </button>
        </div>
      ) : null}
      {state === 'dismissed' ? (
        <p className="small muted" style={{ margin: 0 }}>
          {t('me.apps.dismissed')}
        </p>
      ) : null}
      {state !== 'standalone' ? (
        <div>
          {compact ? null : (
            <div className="small" style={{ fontWeight: 500, marginBottom: 6 }}>
              {t('me.apps.howT')}
            </div>
          )}
          <ul className="list" style={{ margin: 0, padding: 0, listStyle: 'none' }} data-testid="install-steps">
            {steps.map((p, i) => (
              <li key={p} className="li small" style={i === 0 && platform ? { fontWeight: 500 } : undefined}>
                <Icon name={p === 'ios' || p === 'android' ? 'monitor' : 'pc'} />
                <span style={{ flex: 1 }}>{t(`me.apps.${p}`)}</span>
                {i === 0 && platform ? <span className="badge">{t('me.apps.here')}</span> : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <p className="small muted" style={{ margin: 0 }}>
        {t('me.apps.note')}
      </p>
    </div>
  );
}
