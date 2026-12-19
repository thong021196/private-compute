/**
 * Stable job failure codes (mirrors JOB_ERROR_CODES in @pc/protocol / @pc/core; apps/web/test checks they match).
 * Client-safe: no server imports. The UI never shows the host's free-text English error, only these messages.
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

type TD = (key: string, vars?: Record<string, string | number>, fallback?: string) => string;

/** errors.job.<CODE>, or a generic message for jobs failed by older agents without a code. */
export function jobErrorMessage(td: TD, job: { errorCode?: string | null }): string {
  const code = job.errorCode;
  if (code && (JOB_ERROR_CODES as readonly string[]).includes(code)) return td(`errors.job.${code}`);
  return td('errors.job.unknown');
}

export const isTerminalJob = (status: string) =>
  status === 'succeeded' || status === 'failed' || status === 'cancelled';
