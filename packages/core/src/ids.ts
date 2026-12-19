import { randomBytes } from 'node:crypto';

const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz'; // Crockford-ish base32, lowercase

/** Prefixed random id, e.g. newId('mch') -> "mch_7f3k92qdlm8x1c4z" (80 bits). */
export function newId(prefix: string, bytes = 10): string {
  const buf = randomBytes(bytes);
  let out = '';
  for (const b of buf) out += (ALPHABET[b & 31] ?? '0') + (ALPHABET[(b >> 5) & 7] ?? '0');
  return `${prefix}_${out.slice(0, 16)}`;
}

export const ID_PREFIX = {
  org: 'org',
  user: 'usr',
  group: 'grp',
  invite: 'inv',
  host: 'hst',
  template: 'tpl',
  machine: 'mch',
  agent: 'agt',
  job: 'job',
  batch: 'bat',
  view: 'vrq',
  backup: 'bak',
  code: 'ecd',
  outbox: 'out',
  recovery: 'rcv',
} as const;
