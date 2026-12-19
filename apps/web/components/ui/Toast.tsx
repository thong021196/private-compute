'use client';

import { createContext, type ReactNode, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { Icon } from '../Icon';
import { useT } from '../i18n/I18nProvider';

export interface ToastInput {
  message: string;
  /** Shows an Undo button; the toast closes after the callback runs. */
  undo?: () => unknown | Promise<unknown>;
  tone?: 'default' | 'err';
  durationMs?: number;
}
interface ToastItem extends ToastInput {
  id: number;
}

const ToastCtx = createContext<(t: ToastInput) => void>(() => {});

export function useToast() {
  return useContext(ToastCtx);
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const seq = useRef(0);
  const push = useCallback((t: ToastInput) => {
    seq.current += 1;
    const id = seq.current;
    setItems((cur) => [...cur.slice(-2), { ...t, id }]);
  }, []);
  const remove = useCallback((id: number) => setItems((cur) => cur.filter((x) => x.id !== id)), []);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div className="toasts" role="status" aria-live="polite" aria-atomic="false">
        {items.map((it) => (
          <ToastView key={it.id} item={it} onClose={() => remove(it.id)} />
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

function ToastView({ item, onClose }: { item: ToastItem; onClose: () => void }) {
  const { t } = useT();
  const [busy, setBusy] = useState(false);
  const [hover, setHover] = useState(false);
  useEffect(() => {
    if (hover || busy) return;
    const ms = item.durationMs ?? (item.undo ? 8000 : 5000);
    const h = setTimeout(onClose, ms);
    return () => clearTimeout(h);
  }, [hover, busy, item, onClose]);
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: pause auto-dismiss while hovered/focused
    <div
      className={`toast${item.tone === 'err' ? ' err' : ''}`}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onFocus={() => setHover(true)}
      onBlur={() => setHover(false)}
    >
      <span style={{ flex: 1, minWidth: 0 }}>{item.message}</span>
      {item.undo ? (
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              await item.undo?.();
            } finally {
              onClose();
            }
          }}
        >
          {busy ? <span className="spin" aria-hidden="true" /> : null}
          {t('common.undo')}
        </button>
      ) : null}
      <button type="button" className="btn btn-ghost btn-sm icon-btn" aria-label={t('common.close')} onClick={onClose}>
        <Icon name="x" />
      </button>
    </div>
  );
}
