/**
 * Stable job failure reasons stored in `jobs.error_code` (mirrors JOB_ERROR_CODES in @pc/protocol; the gateway test
 * suite checks both lists stay identical). The UI translates each code; the free-text `jobs.error` stays technical.
 */
export const JOB_ERROR_CODES = [
  'CAPACITY',
  'HOST_OFFLINE',
  'TEMPLATE_MISSING',
  'HYPERVISOR_ERROR',
  'TIMEOUT',
  'DISK_FULL',
  'AUTH_FAILED',
  'NOT_FOUND',
  'NOT_RUNNING',
  'INVALID_REQUEST',
  'UNSUPPORTED',
  'PERMISSION_DENIED',
  'INTERNAL',
] as const;
export type JobErrorCode = (typeof JOB_ERROR_CODES)[number];

const KNOWN = new Set<string>(JOB_ERROR_CODES);

/** Missing → null; unknown (e.g. from a newer agent) → INTERNAL. */
export function normalizeJobErrorCode(v: unknown): JobErrorCode | null {
  if (v === undefined || v === null || v === '') return null;
  return typeof v === 'string' && KNOWN.has(v) ? (v as JobErrorCode) : 'INTERNAL';
}
