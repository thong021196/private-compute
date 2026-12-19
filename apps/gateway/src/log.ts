/** Logger surface used by gateway components (satisfied by Fastify's pino logger). */
export interface Log {
  debug(obj: object, msg?: string): void;
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

export const nullLog: Log = { debug() {}, info() {}, warn() {}, error() {} };

/** Strips credentials from a URL before it is logged (`?token=` of the desktop tunnel). */
export function redactUrl(url: string | undefined): string {
  if (!url) return '';
  const q = url.indexOf('?');
  if (q < 0) return url;
  const params = new URLSearchParams(url.slice(q + 1));
  for (const k of [...params.keys()]) if (/token|secret|key|code|password/i.test(k)) params.set(k, '[redacted]');
  const s = params.toString();
  return `${url.slice(0, q)}${s ? `?${s}` : ''}`;
}

export function errInfo(e: unknown): { error: string; code?: string } {
  if (e && typeof e === 'object') {
    const code = (e as { code?: unknown }).code;
    return { error: (e as Error).message ?? String(e), ...(typeof code === 'string' ? { code } : {}) };
  }
  return { error: String(e) };
}
