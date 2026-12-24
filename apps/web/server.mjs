/**
 * Production server: a Node.js cluster that runs Next.js' request handler in WEB_WORKERS processes
 * (default: one per CPU) sharing one port, so the web app uses every core (`next start` is one process).
 *
 *   NODE_ENV=production node apps/web/server.mjs        # npm start -w @pc/web
 *
 * Environment:
 *   PORT (3000), HOSTNAME (all interfaces), WEB_WORKERS (CPU count),
 *   DB_POOL_MAX — PostgreSQL connections per worker (default: 12 / workers, at least 4; Postgres shares the CPUs,
 *     so a few busy connections beat many — measured in docs/progress/perf.md),
 *   WEB_NODE_FLAGS — V8/Node flags for workers (default below; set to "" to disable),
 *   WEB_CONCURRENCY_LIMIT — requests a worker processes at once (default 6; 0 = unlimited); the rest wait in a
 *     FIFO queue (WEB_QUEUE_MAX, default 2000, then 503). Static assets, event streams and the few routes that
 *     wait on outside services (SSO discovery/callbacks, IdP tests, CSV export, installers) bypass it.
 *
 * Why a concurrency limit: Node interleaves every in-flight request on one thread, so under a burst all of them
 * slow down together (processor sharing) and the expensive page renders finish last. Admitting a few at a time
 * and queueing the rest in arrival order keeps the CPU just as busy but finishes requests in order, keeps the
 * per-worker heap small (less GC) and bounds memory under overload.
 *
 * Workers are independent: nothing is shared in memory except short-lived caches that invalidate themselves
 * (the session cache listens for PostgreSQL notifications). A crashed worker is restarted; SIGTERM/SIGINT drain
 * open connections (in-flight requests finish) before exiting.
 */
import cluster from 'node:cluster';
import { createServer } from 'node:http';
import { availableParallelism } from 'node:os';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { securityHeaders } from './security-headers.mjs';

const dir = dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT || 3000);
const hostname = process.env.HOSTNAME || undefined;
const workers = Math.max(1, Number(process.env.WEB_WORKERS || availableParallelism()));
// Larger young generation = fewer scavenges for render-heavy requests; AsyncContextFrame makes
// AsyncLocalStorage (used by Next.js on every request) cheap. Both measured in docs/progress/perf.md.
const DEFAULT_FLAGS = '--max-semi-space-size=64 --experimental-async-context-frame';
const nodeFlags = (process.env.WEB_NODE_FLAGS ?? DEFAULT_FLAGS).split(/\s+/).filter(Boolean);
const DRAIN_MS = 15_000;

if (cluster.isPrimary) {
  // Always fork (also for WEB_WORKERS=1): workers get the Node flags and are restarted if they crash.
  process.env.DB_POOL_MAX ||= String(Math.max(4, Math.ceil(12 / workers)));
  cluster.setupPrimary({ execArgv: [...process.execArgv, ...nodeFlags] });
  let stopping = false;
  const started = new Map();
  const fork = () => {
    const w = cluster.fork();
    started.set(w.id, Date.now());
  };
  for (let i = 0; i < workers; i++) fork();
  cluster.on('exit', (w, code, signal) => {
    const lived = Date.now() - (started.get(w.id) ?? 0);
    started.delete(w.id);
    if (stopping) {
      if (Object.keys(cluster.workers ?? {}).length === 0) process.exit(0);
      return;
    }
    console.error(`[web] worker ${w.process.pid} exited (${signal ?? code}); restarting`);
    // Back off when a worker dies right after start (e.g. missing configuration) instead of spinning.
    setTimeout(fork, lived < 5_000 ? 2_000 : 0);
  });
  const stop = (sig) => {
    if (stopping) return;
    stopping = true;
    console.log(`[web] ${sig}: stopping ${workers} workers`);
    for (const w of Object.values(cluster.workers ?? {})) w?.process.kill('SIGTERM');
    setTimeout(() => process.exit(0), DRAIN_MS + 2_000).unref();
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
  console.log(`[web] primary ${process.pid}: ${workers} workers on :${port} (DB_POOL_MAX=${process.env.DB_POOL_MAX})`);
} else {
  const { default: next } = await import('next');
  const app = next({ dev: false, dir, hostname, port });
  const next_ = app.getRequestHandler();
  const headers = securityHeaders();
  const handle = (req, res) => {
    for (const h of headers) res.setHeader(h.key, h.value);
    return next_(req, res);
  };
  await app.prepare();
  const limit = Math.max(0, Number(process.env.WEB_CONCURRENCY_LIMIT ?? 6));
  const queueMax = Math.max(1, Number(process.env.WEB_QUEUE_MAX ?? 2000));
  let active = 0;
  /** @type {{ req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse }[]} */
  const queue = [];
  // Requests that mostly wait on something other than this CPU must not hold a slot.
  const UNLIMITED_PREFIXES = [
    '/_next/static/',
    '/_next/image',
    '/api/v1/auth/sso/',
    '/api/v1/org/sso/',
    '/api/v1/audit/export.csv',
    '/install/',
  ];
  const unlimited = (req) =>
    UNLIMITED_PREFIXES.some((p) => req.url?.startsWith(p)) || (req.headers.accept ?? '').includes('text/event-stream');
  const admit = (req, res) => {
    active++;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      active--;
      while (queue.length > 0 && active < limit) {
        const next = queue.shift();
        // Skip requests whose client went away while waiting.
        if (next && !next.req.socket.destroyed) admit(next.req, next.res);
      }
    };
    res.once('finish', release);
    res.once('close', release);
    handle(req, res);
  };
  const server = createServer((req, res) => {
    if (limit === 0 || unlimited(req)) return handle(req, res);
    if (active < limit) return admit(req, res);
    if (queue.length >= queueMax) {
      res.writeHead(503, { 'retry-after': '1', 'content-type': 'text/plain', 'cache-control': 'no-store' });
      res.end('Server busy, try again');
      return;
    }
    queue.push({ req, res });
  });
  server.keepAliveTimeout = 65_000; // longer than common proxy idle timeouts
  server.headersTimeout = 66_000;
  // Linux: each worker binds its own socket on the shared port (SO_REUSEPORT) and the kernel spreads connections
  // evenly. Node's default round-robin hands new connections to whichever worker acknowledges first, so a burst of
  // keep-alive connections opened while one worker is busy can leave it with a lasting imbalance (measured up to
  // 60/40). WEB_REUSEPORT=0 restores the default.
  const reusePort = process.platform === 'linux' && process.env.WEB_REUSEPORT !== '0';
  server.listen(reusePort ? { port, host: hostname, reusePort: true, exclusive: true } : { port, host: hostname });
  const stop = () => {
    server.close(() => process.exit(0));
    server.closeIdleConnections?.();
    setTimeout(() => process.exit(0), DRAIN_MS).unref();
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
