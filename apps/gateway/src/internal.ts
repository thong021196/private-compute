/**
 * Internal API for the web/API process (never for browsers or AI agents).
 *
 *   POST /v1/internal/backup-files   Authorization: Bearer <signed internal token, aud "backup_list">
 *
 * Core signs a 30-second token naming the org, host, machine, backup archive and folder (HMAC with a key derived
 * from DESKTOP_TOKEN_KEY). The gateway checks it, checks that the connected host belongs to that org and announced
 * the `backup_browse` capability, then asks the host agent to list the folder (`backup_list` system tool).
 * Errors carry a stable `error.code` (HOST_OFFLINE, TIMEOUT, NOT_FOUND, UNSUPPORTED, …) that core maps to reasons.
 */
import { internalKey, verifyInternalToken } from '@pc/core';
import { AGENT_FEATURES, normalizeJobErrorCode } from '@pc/protocol';
import type { FastifyInstance } from 'fastify';
import { ActionError, type Hub } from './hub';
import type { FailureLimiter } from './limits';
import { errInfo, type Log } from './log';
import type { Metrics } from './metrics';

export const BACKUP_LIST_AUDIENCE = 'backup_list';

const STATUS: Record<string, number> = {
  HOST_OFFLINE: 409,
  TIMEOUT: 504,
  NOT_FOUND: 404,
  UNSUPPORTED: 409,
  INVALID_REQUEST: 400,
  PERMISSION_DENIED: 400,
  AUTH_FAILED: 401,
};

export function registerInternalRoutes(
  app: FastifyInstance,
  deps: {
    hub: Hub;
    log: Log;
    metrics: Metrics;
    /** DESKTOP_TOKEN_KEY (shared with web); null disables the internal API. */
    desktopTokenKey: Buffer | null;
    authFailures: FailureLimiter;
    timeoutMs?: number;
  },
): void {
  const key = deps.desktopTokenKey ? internalKey(deps.desktopTokenKey) : null;
  const fail = (code: string, message: string) => ({ error: { code, message, details: null } });

  app.post('/v1/internal/backup-files', async (req, reply) => {
    if (!key) return reply.code(503).send(fail('UNAVAILABLE', 'Internal API disabled'));
    const ip = req.ip ?? 'unknown';
    if (deps.authFailures.blocked(ip)) return reply.code(429).send(fail('RATE_LIMITED', 'Too many attempts'));
    const token = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')?.[1]?.trim() ?? '';
    const t = token ? verifyInternalToken(token, BACKUP_LIST_AUDIENCE, key) : null;
    if (!t) {
      deps.authFailures.fail(ip);
      deps.metrics.inc('pc_gateway_internal_auth_failures_total', 'Internal API requests with a bad token');
      return reply.code(401).send(fail('UNAUTHENTICATED', 'Invalid internal token'));
    }
    const externalRef = typeof t.externalRef === 'string' ? t.externalRef : '';
    const location = typeof t.location === 'string' ? t.location : '';
    const path = typeof t.path === 'string' ? t.path : '/';
    if (!externalRef || !location) return reply.code(400).send(fail('INVALID_REQUEST', 'Incomplete request'));
    const conn = deps.hub.get(t.hostId);
    // A host of another org can never be addressed, even with a valid token (defence in depth).
    if (!conn?.ready || conn.orgId !== t.orgId)
      return reply.code(409).send(fail('HOST_OFFLINE', 'The server that holds this backup is offline'));
    if (!conn.features.has(AGENT_FEATURES.backupBrowse))
      return reply.code(409).send(fail('UNSUPPORTED', 'The server agent is too old to open backups'));
    try {
      const r = await deps.hub.request(
        t.hostId,
        externalRef,
        'backup_list',
        { location, path, ...(typeof t.backupId === 'string' ? { backupId: t.backupId } : {}) },
        deps.timeoutMs ?? 25_000,
      );
      deps.metrics.inc('pc_gateway_backup_browse_total', 'Backup folders listed for the restore browser', {
        result: r.ok ? 'ok' : 'error',
      });
      if (!r.ok) {
        const code = normalizeJobErrorCode(r.errorCode) ?? 'INTERNAL';
        return reply.code(STATUS[code] ?? 502).send(fail(code, r.error ?? 'The backup could not be read'));
      }
      const data = (r.data ?? {}) as { path?: unknown; entries?: unknown };
      return reply.send({
        path: typeof data.path === 'string' ? data.path : path,
        entries: Array.isArray(data.entries) ? data.entries : [],
      });
    } catch (e) {
      if (e instanceof ActionError) {
        const code = e.code === 'TIMEOUT' ? 'TIMEOUT' : 'HOST_OFFLINE';
        return reply.code(STATUS[code] ?? 502).send(fail(code, e.message));
      }
      deps.log.error(errInfo(e), 'backup browse failed');
      return reply.code(500).send(fail('INTERNAL', 'Internal error'));
    }
  });
}
