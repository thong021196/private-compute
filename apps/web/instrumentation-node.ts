import { assertSecurityConfig, enableCtxCache, getDb } from '@pc/core';

// Node.js runtime only (imported from instrumentation.ts): throws on missing production keys.
assertSecurityConfig();

// Session → request-context cache (≤ 5 s; explicit invalidation in this process, LISTEN pc_ctx across processes).
// SESSION_CACHE_TTL_MS=0 turns it off. Not during `next build` (prerender workers must not hold a connection).
if (process.env.NEXT_PHASE !== 'phase-production-build' && process.env.SESSION_CACHE_TTL_MS !== '0') {
  enableCtxCache(getDb()).catch((e) => console.error('[web] session cache disabled:', (e as Error).message));
}
