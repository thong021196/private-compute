import type { AgentDto } from '@pc/core';
import type { Tone } from '@/components/ui/Status';

export const agentTone = (s: AgentDto['status']): Tone =>
  s === 'active' ? 'green' : s === 'paused' ? 'amber' : s === 'stopped' ? 'red' : 'gray';
export const agentBadge = (s: AgentDto['status']) =>
  s === 'active' ? 'badge b-green' : s === 'paused' ? 'badge b-amber' : s === 'stopped' ? 'badge b-red' : 'badge';
