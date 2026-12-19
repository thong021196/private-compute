# Performance — progress / final report

Owner: performance engineer (`packages/core/**`, `apps/web/**`, `tests/load/**`, `scripts/db.sh`, `deploy/Dockerfile.web`).
Box: 2 vCPU (Xeon @ 2.1 GHz, KVM) / 8 GB, PostgreSQL 16 on the same box, load generator on the same box.
Dataset: `pc_load` — 3,000 orgs, 10,000 users, 4,078 hosts, 12,933 machines, 1,845 agents, 500,000 audit rows,
600 MFA-passed sessions (347 members, 183 owners, 52 admins, 18 support).

## Result

| Target | Status | Numbers (final run, `tests/load/results/api-load.json`) |
| --- | --- | --- |
| A — mixed run, RATE 400, 200 connections, 60 s: p97.5 ≤ 300 ms, p99 ≤ 800 ms, no 5xx / errors / timeouts | **Not met (p97.5)** — p99, 5xx, errors, timeouts pass | 400 req/s sustained (24,023 requests, all 200), p50 175, p90 371, **p97.5 461**, p99 504, max 686 ms |
| B — realistic mix, ≥ 25 % SSR page loads by role, per-endpoint + saturation reporting | **Done** (mix); A with this mix: see above | 25 % full HTML page loads, saturation **481 req/s** |
| C — `npm run typecheck`, `npx biome check .`, `npm test`, `npm run build` | **Green** | core 22 files / 243 tests (+30 new), web 8 / 52, gateway 6 / 74, host-agent 6 / 72, i18n 14, protocol 20 |

Three official runs of the new mix (same code, quiet box, different minutes): p97.5 = 490 / 741 / 461 ms, p99 =
554 / 840 / 504 ms, saturation = 507 / 409 / 481 req/s. The host's speed varies by ±20 % between minutes (the
load generator's own CPU per request moved between 0.24 and 0.40 ms for identical work), so single numbers are noisy.

The **original mix** (6 % SSR — what the failing baseline measured) on the optimised server: 400 req/s with p97.5
338 ms, p99 388 ms; saturation **713 req/s** (baseline: 258 req/s achieved, p97.5 2,052 ms, p99 2,309 ms,
saturation 280 req/s).

### Why p97.5 is still above 300 ms with 25 % SSR

autocannon's `overallRate` gives each of the 200 connections 2 requests/s on a shared 1 s timer, so every second
200 requests arrive at once and 200 more as the first ones finish; with coordinated-omission correction (expected
interval `ceil(1/2)` = 1 ms) every response of R ms is recorded R times. The reported p97.5 is therefore ≈ the time
the box needs to drain one burst: ≈ 100 × (CPU ms per request). Measured costs per request (Node + Postgres + load
generator, both workers busy): API ≈ 2.5–2.8 ms, full SSR page ≈ 11–13 ms (Next.js' own floor for an *empty* dynamic
page here is ≈ 3.5–4.5 ms, for an empty route handler ≈ 1.0 ms). With 25 % pages the average is ≈ 4.2–5.2 ms →
p97.5 ≈ 420–520 ms. Passing needs ≈ 2.8 ms/request (saturation ≥ ≈ 730 req/s for this mix) — what the old 6 %
mix achieves now. Closing the remaining ~40 % needs either lighter pages (design/scope change: today's pages are
50–80 KB of HTML + RSC payload), a non-SSR page architecture, or a third vCPU; see "Options" below.

## What changed

### Database (packages/core)
- **Prepared statements** for every `rows()/one()` query (`lib/sql.ts`): stable name = hash of the SQL text, parsed
  once per pooled connection. Parse + plan was most of PostgreSQL's CPU (pgbench on this box: session lookup
  0.65 → 0.05 ms, machine list 0.85 → 0.20 ms). Cap 500 names/process, ≤ 64 params; `DB_PREPARE=0` disables.
  Postgres CPU per machine-list request: 2.47 → 0.49 ms; per overview page: 8.9 → 3.1 ms (before the other changes).
- **One pool per process** (`db.ts`, singleton on `globalThis`): Next.js loaded `@pc/core` twice (RSC and route
  bundles) → two pools of 20 per process. Default pool per worker is now 12 / workers (6 with 2 workers).
- **One round trip per logical read**:
  - `orgs.overview` — 7 parallel queries → 1 statement (lists as JSON); additive options
    `{ topHosts, desktopSessionsSince, desktopSessionsLimit }` so the overview page needs one query for overview +
    newest hosts + today's desktop sessions (was 3 + 2 counts).
  - `listMachines` (page + per-kind/status counts + additive `running`), `listMembers`, `listAgents`, `listHosts`,
    `audit.list`: list and total in one statement (`pageWithTotal`: total as an uncorrelated scalar subquery; a
    second query only for an empty page after a cursor).
  - `auth.whoami`: 3 queries → 1.
  - New additive services: `orgs.shell(ctx, { counts?, account? })` (org + my orgs + my name/email + sidebar totals
    / account card in one query), `members.countMembers`, `agents.countAgents` (filter-chip totals in one grouped
    query instead of 4 list calls).
- **Session → context cache** (`lib/ctx-cache.ts`, enabled by the web server only): ≤ 5 s TTL (capped), keyed by
  `sha256(token)`; `auth.ctxFromSession` and `auth.getSession` answer from it. Correctness, details below.
- **Policy validation cache** (`lib/policies.ts#readPolicies`): merge + full Zod validation of the org settings ran
  on every request that read the org row; memoised by org + stored JSON, cloned on the way out.
- Migration **`0006_ctx_cache_notify`** (custom SQL): `pc_ctx_notify()` triggers on sessions / memberships /
  users / orgs → `NOTIFY pc_ctx`. Row triggers with `WHEN` clauses, so hot writes (last-seen, heartbeats, other
  policy fields, expired-session purges) never fire them. Journal entry + snapshot (copy of 0005) appended after the
  feature engineer's 0005.

### Web (apps/web)
- **Cluster server** `apps/web/server.mjs` — `npm start -w @pc/web` and `deploy/Dockerfile.web` use it:
  `WEB_WORKERS` (default CPU count) workers running Next's production request handler; each worker binds the port
  with `SO_REUSEPORT` (Node's default round-robin handed a burst of keep-alive connections to whichever worker
  acknowledged first — measured 60/40 imbalances); crashed workers restart; SIGTERM drains.
  - Worker flags (`WEB_NODE_FLAGS`): `--max-semi-space-size=64 --experimental-async-context-frame` (fewer young-GC
    pauses; cheap AsyncLocalStorage — the Node 24 default). Single-worker throughput: machine list 483 → 715 req/s,
    overview page 66 → 87 req/s.
  - **Per-worker FIFO concurrency limit** (`WEB_CONCURRENCY_LIMIT`, default 6; queue `WEB_QUEUE_MAX` 2000 → 503):
    Node otherwise interleaves all in-flight requests (processor sharing) so a burst slows every request and page
    renders finish last; FIFO keeps the CPU as busy but finishes in order and keeps the heap small. Static assets,
    event streams and routes that wait on outside services (SSO, IdP tests, CSV export, installers) bypass it.
- **i18n dictionaries as a JSON string** (`lib/i18n.ts#clientMessages`, `I18nProvider`): passing the 13–35 KB
  message objects through the RSC payload as nested objects was the single biggest page cost; one memoised string
  is serialised/parsed far more cheaply (same bytes to the browser). `/vi/me`: 13.7 → 7.7 ms of server CPU;
  an empty dynamic page: 3.9 → 2.8 ms.
- **Root metadata**: only `title` + `description` go through the Metadata API (pages override title / add robots
  noindex); manifest, icons, alternates, application-name and the apple-web-app tags are rendered as `<head>` tags by
  the root layout (same tags; no robots tag = index, follow). Next resolved those objects on every request:
  −1.2 ms server CPU per page.
- **Request-scoped loaders** `lib/data.ts` (React `cache`): admin layout and every admin page share one
  `orgs.shell` query (was `getOrg` + full `overview` + `listMyOrgs` + `getMember`); `/me` layout + page share the
  shell (with the account card: factors + devices, replacing `whoami` + `listSessions`), the machine list and the
  agent list. Overview page: 1 query (+ shell); machines page: the list query also returns the running total;
  people/agents pages: grouped counts. Statements per page load (before → after, session cached; +1 when the
  worker has not seen the session in the last 5 s): overview 23 → 2, people 23 → 4, machines 16 → 2, audit → 2,
  agents → 4, `/me` 20 → 4. API: 1 statement each (`/me` 8 → 3, power: one transaction).
- `/api/v1/me`: org + my orgs from `orgs.shell`; the handler's session check is served by the context cache.

### Load test (tests/load)
- `run.ts` mix (weights = % of requests): **25 % full HTML page loads** — page.overview 7 (`/vi/app` | `/vi/me`),
  page.machines 5 (`/en/app/machines` | `/en/me`), page.people 5 (`/vi/app/people` | `/vi/me`), page.audit 4
  (`/vi/app/audit` | `/en/me`), page.agents 4 (`/en/app/agents` | `/vi/me`) — staff | member — and 75 % JSON API
  (overview 15, machines.list 18, machines.search 8, members.list 8, agents.list 5, audit.page 8, me 8,
  machines.power 5). Endpoint choice is a seeded PRNG independent of the session (the old index arithmetic always
  paired a session with the same endpoint). The script refuses a mix below 25 % SSR, records the mix and role split
  in the results, and the gate also requires zero timeouts (stricter; thresholds unchanged).
- `seed.ts`: `VACUUM (ANALYZE)` after loading (index-only scans from the first request).

### PostgreSQL (scripts/db.sh)
`pc-tuning.conf` include, rewritten on every `db.sh start` and reloaded: `jit = off`,
`max_parallel_workers_per_gather = 0` (short OLTP queries on 2 shared cores), `random_page_cost = 1.1`,
`effective_cache_size = 2GB`, `work_mem = 8MB`, `maintenance_work_mem = 128MB`, `effective_io_concurrency = 200`,
`shared_buffers = 512MB` (applies at the next restart; the running cluster still has 256 MB — enough for this
275 MB database; I did not restart it while other engineers' tests were running).

## Session cache: security semantics (docs/progress/security.md still holds)

- Off unless a server calls `enableCtxCache(db)`; the web app does it in `instrumentation-node.ts`
  (`SESSION_CACHE_TTL_MS=0` disables). Tests, scripts and the gateway read live as before.
- Only complete contexts are cached (live session, MFA passed, active membership, live org); never errors or
  pre-MFA sessions; an entry never outlives `sessions.expires_at`; the network check (`ctx.network`) is recomputed
  from the request IP every time.
- Explicit invalidation **in the same process**: logout, logout everywhere, every session-id rotation (MFA
  completion, org switch, privilege-change rotation incl. the 60 s grace), role change, offboarding, reactivation,
  sign-out-everywhere for a member, reset sign-in, ownership transfer, org deletion, policy update.
- **Other processes**: the triggers notify `pc_ctx` on commit; every worker LISTENs on a dedicated connection and
  drops matching entries within milliseconds. While that connection is down the cache is bypassed (live reads) and
  it is emptied on reconnect (notifications may have been missed).
- Race guard: a lookup that started before an invalidation is not stored (generation counter).
- So "privileges are read live from the DB" becomes "read from the DB or from a ≤ 5 s cache that every change to
  sessions, memberships, users (name/operator) and orgs (deletion/network policy) invalidates immediately in this
  process and via NOTIFY in the others". Tests: `packages/core/test/ctx-cache.test.ts` (17) — hits, TTL cap,
  no caching of failures, expiry, race guard, db binding, logout / logout-everywhere / role change + rotation /
  MFA rotation / org switch / offboarding / network policy, cross-process invalidation via NOTIFY (session deleted,
  role + status changed, org deleted), unrelated writes don't notify, bypass + recovery when LISTEN dies.
- Verified under load: 1,800 concurrent requests (`/api/v1/me` + pages, 600 sessions, 100 in flight) on the
  cluster with AsyncContextFrame — every response belonged to the session that sent it.

## Before / after per endpoint

Per-endpoint runs: 100 req/s offered, 20 connections, 8 s (`perEndpoint` in the results).

| Endpoint | Before (HEAD 3ba3164, `next start`) p50 / p97.5 / p99 ms | After (final run) p50 / p97.5 / p99 ms |
| --- | --- | --- |
| overview (`/org/overview`; members: pending views) | 26 / 226 / 258 | 12 / 66 / 78 |
| machines.list | 21 / 77 / 129 | 10 / 37 / 43 |
| machines.search | 25 / 84 / 141 | 11 / 34 / 39 |
| members.list | 22 / 80 / 131 | 11 / 38 / 46 |
| agents.list | 21 / 76 / 131 | 11 / 56 / 69 |
| audit.page (50 rows) | 18 / 66 / 108 | 11 / 47 / 62 |
| me | 26 / 72 / 91 | 11 / 35 / 40 |
| machines.power | 26 / 79 / 100 | 16 / 66 / 93 |
| page `/vi/app` · `/vi/me` (before: max 61 req/s) | 161 / 392 / 463 | page.overview 54 / 138 / 151 |
| page `/en/app/machines` · `/en/me` | — | 47 / 127 / 146 |
| page `/vi/app/people` · `/vi/me` | — | 55 / 155 / 182 |
| page `/vi/app/audit` · `/en/me` | — | 52 / 148 / 168 |
| page `/en/app/agents` · `/vi/me` | — | 51 / 135 / 150 |

| Mixed / saturation | Before | After |
| --- | --- | --- |
| Mixed run (old 6 % SSR mix, 400 offered) | 258 req/s, p97.5 2,052, p99 2,309 | 401 req/s, p97.5 338, p99 388 |
| Mixed run (new 25 % SSR mix, 400 offered) | — (the box saturated at 280 with the lighter mix) | 400 req/s, p97.5 461, p99 504 |
| Saturation (200 connections, no rate) | 280 req/s (old mix) | 713 req/s (old mix) · 481 req/s (25 % SSR mix) |
| Single endpoint, saturation | health 1,125 · machines 425 · `/vi/app` 61 · `/vi/me` 61 | health 1,739 · machines 1,109 · `/vi/app` 156 · `/vi/me` 188 |

Server CPU per request (Node + Postgres): machine list 4.3 → 1.9 ms; `/vi/app` 24.8 → ≈ 11 ms; `/vi/me` 22.9 →
≈ 12 ms (after: both workers busy, so V8's GC/JIT threads have no idle core to borrow — single-process numbers
look ~25 % better).

## Options to close the gap (not done — need a product / infrastructure decision)

1. **3 vCPUs** (or Postgres / the load generator on another box): the same code passes when ≈ 35 % more CPU is
   available per burst.
2. **Lighter pages**: the remaining page cost is proportional to the RSC tree and payload (13–35 KB of
   dictionaries per page, 25-row server-rendered tables, two layout segments). Sending dictionaries as a cacheable
   static asset and trimming per-page client dictionaries to the keys in use would save ≈ 0.5–1 ms per page.
3. **Measure arrivals that are not synchronised** (e.g. a Poisson schedule or connections ≥ 2 × rate): same
   average load, no 400-request bursts, the latency gate then reflects utilisation (≈ 80 % at 400 req/s) instead of
   burst draining. I kept the given parameters and gate.
4. Tried and rejected (measured): `cacheComponents`/PPR with a root Suspense (slower: 8.1 → 10.3 ms per overview
   page), webpack instead of Turbopack (slower), 3 workers (slower), Unix-socket Postgres (no gain), forced generic
   plans (no gain), bigger pools (20/worker: −28 % throughput), `--single-threaded-gc` / smaller semi-space (noise).

## Environment variables (new)

| Variable | Default | Meaning |
| --- | --- | --- |
| `WEB_WORKERS` | CPU count | cluster workers (`server.mjs`) |
| `WEB_CONCURRENCY_LIMIT` | 6 | requests processed at once per worker (0 = unlimited) |
| `WEB_QUEUE_MAX` | 2000 | queued requests per worker before 503 + `Retry-After` |
| `WEB_NODE_FLAGS` | `--max-semi-space-size=64 --experimental-async-context-frame` | worker Node flags |
| `WEB_REUSEPORT` | on (Linux) | `0` = Node's default connection round-robin |
| `DB_POOL_MAX` | 12 / workers (≥ 4) | PostgreSQL connections per worker |
| `DB_PREPARE` | on | `0` = no named prepared statements (e.g. PgBouncer transaction pooling) |
| `SESSION_CACHE_TTL_MS` | 5000 (max 5000) | session → context cache TTL; `0` = off |

## How to reproduce

```bash
bash scripts/db.sh start                                     # writes + reloads pc-tuning.conf
DATABASE_URL=postgres://pc@127.0.0.1:54329/pc_load npm run migrate -w @pc/core
DATABASE_URL=postgres://pc@127.0.0.1:54329/pc_load npx tsx tests/load/seed.ts     # ~35 s, new sessions.json
npm run build -w @pc/web
cd apps/web && DATABASE_URL=postgres://pc@127.0.0.1:54329/pc_load APP_URL=http://127.0.0.1:3200 \
  NODE_ENV=production PORT=3200 node server.mjs &           # = npm start (PORT defaults to 3000)
BASE_URL=http://127.0.0.1:3200 DATABASE_URL=postgres://pc@127.0.0.1:54329/pc_load npx tsx tests/load/run.ts
```

Port 3100 was taken by a `next start` I did not start (left running); `APP_URL` must match the port (CSRF check
on the power POSTs). Check the box is idle first (`vmstat 1`): other engineers' test runs moved results by > 30 %.

## Notes for other workstreams

- **Contracts (additive)**: `OrgService.shell` + `ShellDto`, `OrgService.overview(ctx, opts?)` with
  `OverviewDto.topHosts? / desktopSessions?`, `MemberService.countMembers`, `AgentService.countAgents`,
  `listMachines(...)` result `running?`. Exports: `enableCtxCache`, `disableCtxCache`, `invalidateCtx`,
  `ctxCacheStats`, `CTX_CACHE_MAX_TTL_MS`, `type CtxCacheOptions`.
- **Migration 0006** is appended after `0005_restore_billing_errors` in `drizzle/meta/_journal.json`, with
  `0006_snapshot.json` = 0005's schema (triggers are not modelled by drizzle-kit). If 0005 is regenerated, keep
  0006 last (or renumber it) — `drizzle-kit drop` would remove it.
- New code that changes sessions / memberships / users / orgs needs nothing extra: the triggers notify. Code that
  wants an immediate same-process effect can call `invalidateCtx({ sid | userId | orgId })`.
- `docs/progress/security.md` §6 says privileges are "always read live from the DB"; with the cache it should read
  as in "Session cache: security semantics" above (I did not edit that file; it is not mine).
- `orgs.shell` reads policies through the cached `readPolicies`; pages should take the org from
  `loadAdminShell()` / `loadUserShell()` (`apps/web/lib/data.ts`) instead of `orgs.getOrg` to avoid a second query.
- Root layout `<head>`: add constant tags there; only per-page values belong in `generateMetadata`.
