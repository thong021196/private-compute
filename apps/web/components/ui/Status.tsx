import type { ReactNode } from 'react';

export type Tone = 'green' | 'amber' | 'red' | 'blue' | 'gray' | 'ai';

/** Status = coloured dot + words (never colour alone). */
export function Status({ tone, children, className }: { tone: Tone; children: ReactNode; className?: string }) {
  return (
    <span className={`st${className ? ` ${className}` : ''}`}>
      <span className={`dot d-${tone}`} aria-hidden="true" />
      {children}
    </span>
  );
}

export function Meter({ ratio, warn, label }: { ratio: number; warn?: boolean; label?: string }) {
  const pct = Math.max(0, Math.min(100, Math.round(ratio * 100)));
  return (
    // biome-ignore lint/a11y/useSemanticElements: styled bar; native <meter> can't take the design tokens
    <div
      className={`meter${warn ? ' warn' : ''}`}
      role="meter"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={pct}
      aria-label={label}
    >
      <span style={{ width: `${pct}%` }} />
    </div>
  );
}

export function MeterRow({
  label,
  value,
  ratio,
  warn,
}: {
  label: string;
  value: ReactNode;
  ratio: number;
  warn?: boolean;
}) {
  return (
    <div>
      <div className="small" style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
        <span className="muted">{label}</span>
        <span className={`num${warn ? ' warn-t' : ''}`}>{value}</span>
      </div>
      <div style={{ marginTop: 4 }}>
        <Meter ratio={ratio} warn={warn} label={label} />
      </div>
    </div>
  );
}

const ORG_PREFIX = /^(công ty( tnhh| cổ phần| cp)?|cty|tnhh|company|co\.?|the)\s+/i;

export function initials(name: string): string {
  const words = name.trim().replace(ORG_PREFIX, '').split(/\s+/).filter(Boolean);
  if (words.length === 0) return '?';
  if (words.length === 1) return (words[0] ?? '').slice(0, 2).toUpperCase();
  const a = words[0]?.[0] ?? '';
  const b = words[words.length - 1]?.[0] ?? '';
  return `${a}${b}`.toUpperCase();
}
