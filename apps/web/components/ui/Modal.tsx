'use client';

import { type ReactNode, useEffect, useId, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '../Icon';
import { useT } from '../i18n/I18nProvider';

const FOCUSABLE =
  'a[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

/**
 * Accessible dialog: portal, aria-modal, labelled by its title, Esc closes, focus is trapped
 * inside and restored to the opener on close. Body scroll is locked while open.
 */
export function Modal({
  open,
  onClose,
  title,
  eyebrow,
  steps,
  children,
  footer,
  wide,
  role = 'dialog',
  maxWidth,
  showClose = true,
  overlayClose = true,
  style,
}: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  eyebrow?: ReactNode;
  steps?: { total: number; current: number };
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
  role?: 'dialog' | 'alertdialog';
  maxWidth?: number;
  showClose?: boolean;
  overlayClose?: boolean;
  style?: React.CSSProperties;
}) {
  const { t } = useT();
  const titleId = useId();
  const ref = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const opener = document.activeElement as HTMLElement | null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const node = ref.current;
    const first = node?.querySelector<HTMLElement>('[data-autofocus]') ?? node?.querySelector<HTMLElement>(FOCUSABLE);
    (first ?? node)?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (e.key !== 'Tab' || !node) return;
      const els = Array.from(node.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => el.offsetParent !== null);
      if (els.length === 0) {
        e.preventDefault();
        return;
      }
      const a = els[0] as HTMLElement;
      const z = els[els.length - 1] as HTMLElement;
      if (e.shiftKey && document.activeElement === a) {
        e.preventDefault();
        z.focus();
      } else if (!e.shiftKey && document.activeElement === z) {
        e.preventDefault();
        a.focus();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      document.body.style.overflow = prevOverflow;
      opener?.focus?.();
    };
  }, [open]);

  if (!open || typeof document === 'undefined') return null;
  return createPortal(
    // biome-ignore lint/a11y/noStaticElementInteractions: clicking the backdrop closes (Esc is the keyboard equivalent)
    <div
      className="ovl"
      style={style}
      onMouseDown={(e) => {
        if (overlayClose && e.target === e.currentTarget) onClose();
      }}
    >
      {/* biome-ignore lint/a11y/useAriaPropsSupportedByRole: role is dialog or alertdialog (passed in) */}
      <div
        ref={ref}
        className={`modal${wide ? ' wide' : ''}`}
        role={role}
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        style={maxWidth ? { maxWidth } : undefined}
      >
        <div className="m-h">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
            <div style={{ minWidth: 0 }}>
              {eyebrow ? <div className="small muted">{eyebrow}</div> : null}
              <h2 id={titleId} className="h2" style={{ fontSize: 20, lineHeight: '28px' }}>
                {title}
              </h2>
            </div>
            {showClose ? (
              <button type="button" className="btn btn-ghost icon-btn" aria-label={t('common.close')} onClick={onClose}>
                <Icon name="x" />
              </button>
            ) : null}
          </div>
          {steps ? (
            <div className="steps" style={{ marginTop: 14 }} aria-hidden="true">
              {Array.from({ length: steps.total }, (_, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: static step bars
                <span key={i} className={i < steps.current ? 'on' : ''} />
              ))}
            </div>
          ) : null}
        </div>
        <div className="m-b">{children}</div>
        {footer ? <div className="m-f">{footer}</div> : null}
      </div>
    </div>,
    document.body,
  );
}

/** Radio-style option card (`.opt`), used by every wizard. */
export function Option({
  selected,
  onSelect,
  title,
  desc,
  disabled,
  tag,
  children,
  name,
}: {
  selected: boolean;
  onSelect: () => void;
  title: ReactNode;
  desc?: ReactNode;
  disabled?: boolean;
  tag?: ReactNode;
  children?: ReactNode;
  name?: string;
}) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: styled radio card keeps the design's button affordance
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      name={name}
      className={`opt${selected ? ' on' : ''}`}
      onClick={onSelect}
      disabled={disabled}
    >
      <span className="radio" aria-hidden="true" />
      <span style={{ flex: 1, minWidth: 0 }}>
        <span className="t1" style={{ display: 'block' }}>
          {title}
        </span>
        {desc ? (
          <span className="t2" style={{ display: 'block' }}>
            {desc}
          </span>
        ) : null}
        {children}
      </span>
      {tag}
    </button>
  );
}

/** Keyboard-friendly radiogroup wrapper (arrow keys move between options). */
export function OptionGroup({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div
      role="radiogroup"
      aria-label={label}
      style={{ display: 'grid', gap: 8 }}
      onKeyDown={(e) => {
        if (!['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight'].includes(e.key)) return;
        const opts = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]:not([disabled])'));
        const i = opts.indexOf(document.activeElement as HTMLButtonElement);
        if (i < 0) return;
        e.preventDefault();
        const next = opts[(i + (e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : opts.length - 1)) % opts.length];
        next?.focus();
        next?.click();
      }}
    >
      {children}
    </div>
  );
}
