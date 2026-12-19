'use client';

import { useEffect } from 'react';

/** Deferred install prompt (Chromium fires it once, possibly before the install button mounts). */
export interface InstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}
declare global {
  interface Window {
    __pcInstallPrompt?: InstallPromptEvent | null;
  }
}

/** Registers the shell-only service worker (production builds) and keeps the install prompt for InstallApp. */
export function PwaRegister() {
  useEffect(() => {
    const onPrompt = (e: Event) => {
      e.preventDefault();
      window.__pcInstallPrompt = e as InstallPromptEvent;
      window.dispatchEvent(new Event('pc:installable'));
    };
    const onInstalled = () => {
      window.__pcInstallPrompt = null;
      window.dispatchEvent(new Event('pc:installed'));
    };
    window.addEventListener('beforeinstallprompt', onPrompt);
    window.addEventListener('appinstalled', onInstalled);
    if ('serviceWorker' in navigator && process.env.NODE_ENV === 'production') {
      navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {
        /* install stays possible from the browser menu; the app works without the worker */
      });
    }
    return () => {
      window.removeEventListener('beforeinstallprompt', onPrompt);
      window.removeEventListener('appinstalled', onInstalled);
    };
  }, []);
  return null;
}
