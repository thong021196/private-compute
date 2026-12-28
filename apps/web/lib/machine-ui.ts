import type { MachineDto, MachineKind, MachineStatus } from '@pc/core';
import type { Tone } from '@/components/ui/Status';

export const statusTone = (s: MachineStatus): Tone =>
  s === 'running' ? 'green' : s === 'creating' ? 'blue' : s === 'error' ? 'red' : s === 'deleting' ? 'amber' : 'gray';

export const kindBadge = (k: MachineKind) =>
  k === 'agent' ? 'badge b-ai' : k === 'physical' ? 'badge b-line' : 'badge';

export const backupClass = (m: MachineDto['backupMode']) => (m === 'none' ? 'warn-t' : m === 'na' ? 'muted' : '');

export const SIZES = {
  light: { vcpu: 2, ramGb: 3, diskGb: 4 },
  basic: { vcpu: 2, ramGb: 3, diskGb: 40 },
  small: { vcpu: 2, ramGb: 4, diskGb: 80 },
  medium: { vcpu: 4, ramGb: 8, diskGb: 120 },
  medium_plus: { vcpu: 4, ramGb: 12, diskGb: 120 },
  large: { vcpu: 8, ramGb: 16, diskGb: 200 },
} as const;
export type SizeKey = keyof typeof SIZES;
/** The smallest ones are not enough for Windows. */
export const sizesFor = (m: { aiCapable: boolean }) =>
  (Object.keys(SIZES) as SizeKey[]).filter((k) => (k !== 'light' && k !== 'basic') || m.aiCapable);

/** Closest size for a machine as it is now (for the resize select). */
export function sizeOf(ramMb: number, diskGb: number): SizeKey {
  const gb = Math.round(ramMb / 1024);
  return gb >= 16
    ? 'large'
    : gb >= 12
      ? 'medium_plus'
      : gb >= 8
        ? 'medium'
        : gb >= 4
          ? 'small'
          : diskGb >= SIZES.basic.diskGb
            ? 'basic'
            : 'light';
}
