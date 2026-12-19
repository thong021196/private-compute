import type { MemberDto } from '@pc/core';
import type { Tone } from '@/components/ui/Status';

export const mfaKey = (m: MemberDto['mfa']) => (m === 'passkey+totp' ? 'both' : m);
export const memberTone = (s: MemberDto['status']): Tone =>
  s === 'active' ? 'green' : s === 'invited' ? 'amber' : 'red';
