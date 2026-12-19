/**
 * Self-hosted host-agent distribution, so connecting a server needs nothing but the gateway:
 *   GET /install/linux              → deploy/install-host-agent.sh (default server filled in)
 *   GET /install/win                → deploy/install-host-agent.ps1 (default server filled in)
 *   GET /downloads/pc-host.mjs      → single-file host agent bundle (apps/host-agent/dist/cli.js)
 *   GET /downloads/pc-host.mjs.sha256
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance, FastifyRequest } from 'fastify';

export interface DownloadOptions {
  /** Public base URL of this gateway (GATEWAY_URL); falls back to the request's own origin. */
  publicUrl: string | null;
  /** Directory with install-host-agent.sh / .ps1. */
  installDir: string | null;
  /** Path of the pc-host bundle. */
  bundlePath: string | null;
}

const here = path.dirname(fileURLToPath(import.meta.url));

/** Default locations: Docker image (/app/downloads) first, then the monorepo layout. */
export function defaultDownloadOptions(env: NodeJS.ProcessEnv = process.env): DownloadOptions {
  const dir = env.PC_DOWNLOADS_DIR;
  const first = (...candidates: (string | undefined)[]) => candidates.find((c) => c && fs.existsSync(c)) ?? null;
  return {
    publicUrl: env.GATEWAY_URL ? env.GATEWAY_URL.replace(/\/+$/, '') : null,
    installDir: first(env.PC_INSTALL_DIR, dir, path.resolve(here, '../../../deploy')),
    bundlePath: first(
      env.PC_HOST_AGENT_BUNDLE,
      dir && path.join(dir, 'pc-host.mjs'),
      path.resolve(here, '../../host-agent/dist/cli.js'),
    ),
  };
}

export const SERVER_PLACEHOLDER = '__PC_DEFAULT_SERVER__';

export function registerDownloadRoutes(app: FastifyInstance, opts: DownloadOptions): void {
  let cache: { mtimeMs: number; sha256: string } | null = null;
  const bundleHash = (): string | null => {
    if (!opts.bundlePath || !fs.existsSync(opts.bundlePath)) return null;
    const st = fs.statSync(opts.bundlePath);
    if (!cache || cache.mtimeMs !== st.mtimeMs) {
      cache = {
        mtimeMs: st.mtimeMs,
        sha256: createHash('sha256').update(fs.readFileSync(opts.bundlePath)).digest('hex'),
      };
    }
    return cache.sha256;
  };
  const origin = (req: FastifyRequest) => opts.publicUrl ?? `${req.protocol}://${req.host}`;
  const script = (file: string, type: string) => async (req: FastifyRequest, reply: import('fastify').FastifyReply) => {
    const p = opts.installDir ? path.join(opts.installDir, file) : null;
    if (!p || !fs.existsSync(p))
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'installer not available', details: null } });
    const server = origin(req);
    if (!/^https?:\/\/[A-Za-z0-9.\-:[\]]+(\/[A-Za-z0-9._~\-/]*)?$/.test(server)) {
      return reply.code(400).send({ error: { code: 'VALIDATION', message: 'invalid host', details: null } });
    }
    const body = fs.readFileSync(p, 'utf8').replaceAll(SERVER_PLACEHOLDER, server);
    return reply.header('cache-control', 'no-store').type(type).send(body);
  };
  app.get('/install/linux', script('install-host-agent.sh', 'text/x-shellscript; charset=utf-8'));
  app.get('/install/win', script('install-host-agent.ps1', 'text/plain; charset=utf-8'));
  app.get('/downloads/pc-host.mjs', async (_req, reply) => {
    const hash = bundleHash();
    if (!hash || !opts.bundlePath)
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'bundle not available', details: null } });
    return reply
      .header('x-checksum-sha256', hash)
      .header('cache-control', 'public, max-age=300')
      .type('text/javascript; charset=utf-8')
      .send(fs.createReadStream(opts.bundlePath));
  });
  app.get('/downloads/pc-host.mjs.sha256', async (_req, reply) => {
    const hash = bundleHash();
    if (!hash)
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'bundle not available', details: null } });
    return reply.header('cache-control', 'no-store').type('text/plain; charset=utf-8').send(`${hash}  pc-host.mjs\n`);
  });
}
