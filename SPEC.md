# Private Compute — Engineering Specification v1

Self-hosted computers for humans and AI agents. A business connects its own servers (Ubuntu server or VPS, Windows Hyper-V or Linux Proxmox VE); Private Compute turns them into one private computer per employee and per AI agent, opened from any browser, with consent-based support, least-privilege AI agents, 3-2-1-1-0 backups and an immutable audit log.

This document is the contract between all workstreams. **Read it fully before writing code.**

---

## 0. Definition of done (non-negotiable)

1. `npm run typecheck`, `npm run lint`, `npm test`, `npm run build` all pass from the repo root.
2. Every service function and every REST route has tests (happy path + auth/tenancy/RBAC failure).
3. UI is fully bilingual **English and Vietnamese**. No hard-coded user-facing strings outside `packages/i18n/messages/{en,vi}.json`. A parity test fails if a key exists in one locale only.
4. Scale: the seeded dataset of **3,000 organisations and 10,000 users** (§11) passes the load targets on a 2-vCPU machine:
   - Web + REST API, mixed reads/writes with 25 % full server-rendered page loads, 60 s, open model (constant arrival rate, latency measured from the scheduled start): at the 10,000-user peak of **200 req/s** (20 % online, one request per 10 s each) **p95 ≤ 300 ms, p99 ≤ 800 ms, 0 % 5xx / errors**. Also measured and reported, not gated: 2× peak (400 req/s) and the closed-model autocannon run (200 connections at 400 req/s). *(v1 said "200 concurrent virtual users"; changed after measurement — see `docs/scale-report.md`.)*
   - Gateway, **4,200 concurrent host-agent WebSockets**, heartbeat every 5 s: 0 unexpected disconnects, heartbeat→DB lag ≤ 10 s, gateway RSS ≤ 512 MB.
5. Quality bar of Vercel / Apple / AWS consoles: Lighthouse on the landing page and the admin overview ≥ 90 performance, ≥ 95 accessibility, ≥ 95 best practices; keyboard-only operable; WCAG AA contrast; works at 390 px wide.
6. Security: tenant isolation, RBAC, consent for screen viewing, agent scope enforcement, append-only audit, rate-limited auth, HttpOnly/Secure/SameSite cookies, CSRF origin check — each covered by tests.
7. Honest reporting: anything that needs real hardware (Hyper-V, Proxmox, RDP via guacd) is tested against faithful emulators/contract tests in CI and documented as such in `docs/testing.md`.

---

## 1. Personas and core flows

| Persona | Where | Main jobs |
|---|---|---|
| Owner / Admin | `/app` | Connect host, provision machines (one user / a group / shared / AI agent), invite & offboard people, manage AI agents, policies, backups, audit, billing |
| Support | `/app` (limited) | See status, restart machines, view screens **only with the user's consent** |
| Employee (member) | `/me` | Open own machines in browser/app, add own office PC (physical), attach an AI to own machine (24/7), see AI they own |
| AI agent | MCP endpoint | Work on its own machine within scopes; humans can watch, pause, take over, stop |
| Platform operator | `/ops` | Fleet health, SLOs, staged host-agent rollout, org list (3,000), no access to customer screens/files |

No approval queues anywhere ("chờ duyệt" was removed by the product owner). The **only** consent step is an employee accepting a screen-view request on their own machine.

The approved visual design lives in `/home/claude/pc-design/src/*.dc.html` (HTML mockups of every screen, Vietnamese copy) and its design tokens/component CSS in `/home/claude/pc-design/build.py` (`BASE_CSS`, `ICONS`). The web app must reproduce that design (Vercel Geist style: monochrome, Geist/Geist Mono, colour only for status, purple only for AI, one black primary button per screen, ⌘K everywhere in admin, object pages with Properties + Links rail).

---

## 2. Architecture

```
apps/web         Next.js 16 (App Router, React 19). UI for /, /app, /me, /ops, /session + REST API /api/v1/*
apps/gateway     Fastify 5 + ws. Host-agent WebSocket (/v1/agent), host registration, job dispatch,
                 heartbeat coalescing, offline sweeper, MCP server for AI agents (/v1/mcp/:agentId),
                 desktop tunnel + screen relay (/v1/desktop ⇄ guacd ⇄ /v1/agent/relay)
apps/host-agent  CLI `pc-host` installed on customer hosts. Drivers: proxmox | hyperv | incus | pc | mock
packages/core    Drizzle schema + migrations, domain services (contracts.ts), RBAC, audit, auth
packages/protocol Zod schemas for gateway⇄host-agent messages and MCP tool arguments
packages/i18n    en.json / vi.json, `t()` helpers, parity test
tests/load       Seeder (3k orgs / 10k users) + API load (autocannon) + gateway WS load
tests/e2e        Playwright (system Chrome at /usr/bin/google-chrome) end-to-end flows in EN and VI
deploy/          Dockerfiles + docker-compose (postgres, web, gateway, guacd), setup.sh (new server), backup.sh
```

Runtime: Node 22, PostgreSQL 16 (`bash scripts/db.sh start` → `postgres://pc@127.0.0.1:54329/pc`). TypeScript everywhere, ESM, strict mode. Workspaces import each other's TS sources directly (`@pc/core` exports `./src/index.ts`; Next uses `transpilePackages`).

Environment variables (document defaults in `.env.example`):
`DATABASE_URL`, `APP_URL` (http://localhost:3000), `GATEWAY_URL` (http://localhost:4000), `GATEWAY_PUBLIC_WS` (ws://localhost:4000), `RP_ID` (localhost), `RP_NAME` (Private Compute), `DESKTOP_TOKEN_KEY` (64 hex chars, AES-256), `GUACD_HOST`, `GUACD_PORT`, `MAIL_FROM`, `NODE_ENV`.

---

## 3. Conventions

- **IDs**: `newId(prefix)` from `packages/core/src/ids.ts` (`org_`, `usr_`, `mch_`, `hst_`, `agt_`, `job_` …). Text primary keys.
- **Errors**: throw `AppError(code)` (`errors.ts`). REST returns `{ error: { code, message, details } }` with `AppError.status`. UI maps `code` → `errors.<CODE>` i18n key.
- **Tenancy**: every tenant query has `where org_id = ctx.actor.orgId`. Accessing another org's id returns `NOT_FOUND` (never `FORBIDDEN`, to avoid id probing).
- **Pagination**: keyset on `(created_at desc, id desc)`; opaque base64url cursor; `limit` 1–100 (default 25); responses `{ items, nextCursor, total }`.
- **Search**: `q` is diacritic-insensitive (`unaccent`-like: normalise both sides with `lower()` + `translate()` or a generated column). Vietnamese input "may cua lan" must match "Máy của Lan".
- **Audit**: every mutation calls `audit.record` in the same transaction. Action names are dotted: `auth.login`, `org.create`, `policy.update`, `member.invite`, `member.offboard`, `host.register`, `host.offline`, `machine.provision`, `machine.power`, `machine.resize`, `machine.delete`, `machine.add_physical`, `desktop.open`, `view.request`, `view.accept`, `view.deny`, `view.end`, `agent.create`, `agent.status`, `agent.stop_all`, `agent.token_rotate`, `agent.action` (ok/blocked), `backup.run`.
- **Time**: store UTC `timestamptz`; format in UI with the org timezone and locale.
- **Money**: prices are not set. Say so in plain words, show usage only — never invent prices.
- **Copy**: plain verbs ("Provision machine" / "Cấp máy tính"), no jargon in primary UI (VM → machine/máy tính, host → server/máy chủ). Status = coloured dot + words, never colour alone.
- **Undo over confirm**: reversible actions run immediately and show a toast with Undo; irreversible ones (delete machine/org) require typing the name.

---

## 4. Data model

See `packages/core/src/schema.ts` (authoritative; extend it, don't fork it). Migrations are generated with drizzle-kit into `packages/core/drizzle/` and must include, by hand-written SQL in a custom migration:
- trigger `audit_events_append_only` raising an exception on `UPDATE` or `DELETE`;
- indexes needed by §11 (e.g. trigram or normalised-name index for search if used).

Defaults:
- Machine sizes: `light` 2 vCPU / 3 GB / 4 GB for the person's files (Ubuntu servers only), `basic` 2 / 3 / 40 (Ubuntu only), `small` 2 vCPU / 4 GB / 80 GB, `medium` 4 / 8 / 120, `medium_plus` 4 / 12 / 120 (resize only), `large` 8 / 16 / 200.
- Host capacity check: `sum(ram_mb of machines on host where status != 'deleting') + requested ≤ host.ram_mb`, and disk likewise against `disk_gb - disk_used_gb`. Violations → `CAPACITY` with `details { freeRamMb, freeDiskGb }`.
- Templates are reported by the servers that have them (`host_templates`), never typed in; one name and OS on several servers is one template. AI agents need an Ubuntu one.
- Default policies (`OrgPolicies` in contracts.ts): passkey ✓, totp ✓, sessionHours 12; clipboardOut ✗, clipboardIn ✓, download ✓, upload ✓, print ✗, watermark ✓, from anywhere, idle 15 (the gateway closes an untouched screen), selfAddPhysical ✓; remote locked trues; ai employeeAttach ✓, maxPerMachine 1; backup daily_2300.

---

## 5. RBAC

| Capability | owner | admin | support | member |
|---|---|---|---|---|
| Use own / granted machines, attach own AI, add own physical PC | ✓ | ✓ | ✓ | ✓ |
| Power actions | all | all | all | own |
| Provision, delete, resize machines; templates; hosts; registration codes | ✓ | ✓ | — | — |
| Invite, update, offboard members; groups | ✓ | ✓ | — | — |
| Create/scope/stop AI agents (any) | ✓ | ✓ | — | own agents: pause/resume/stop |
| View screen of employee machine | consent | consent | consent | — |
| View screen of shared / agent machine | ✓ | ✓ | ✓ | if granted |
| Policies (security/session/remote/ai/backup) | ✓ | ✓ | — | — |
| Billing, transfer ownership, delete org | ✓ | — | — | — |
| Audit log | ✓ | ✓ | ✓ (read) | own events only |

The owner of a machine never needs consent for their own machine. Operators (`users.is_operator`) only reach `OperatorService` and never tenant data beyond counts.

---

## 6. Core services (`packages/core`)

Contracts: `packages/core/src/contracts.ts` — implement **exactly** these signatures (additive changes are fine; breaking ones must be applied to every caller). Export concrete objects from `src/index.ts`:

```ts
export const auth: AuthService; export const orgs: OrgService; export const members: MemberService;
export const hosts: HostService; export const machines: MachineService; export const agents: AgentService;
export const audit: AuditService; export const operator: OperatorService;
export function runMigrations(db: Db): Promise<void>;
```

`src/testing.ts` (exported as `@pc/core/testing`) provides:
- `createTestDb(): Promise<{ db: Db; url: string; drop(): Promise<void> }>` — creates a fresh database from a migrated template database (`pc_template`, created once per test run) so tests across workspaces never collide;
- `seedOrg(db, opts)` — creates an org with owner, members, hosts, machines, agents for tests;
- `userCtx(db, orgId, userId)`, `systemCtx(db)` helpers.

Auth details:
- Session token: 32 random bytes base64url in cookie `pc_session` (HttpOnly, Secure in production, SameSite=Lax, Path=/). DB stores `sha256(token)`.
- Email code: 6 digits, sha256 stored, 10 min expiry, 5 attempts, max 5 codes / 15 min / email → `RATE_LIMITED`. In non-production the code is also written to the outbox (tests read `outbox`).
- MFA is mandatory: `mfaPassed` becomes true only after TOTP/passkey/recovery; `ctxFromSession` throws `MFA_REQUIRED` otherwise. Signup forces MFA setup.
- TOTP via `otplib` (30 s, 6 digits, ±1 window). Passkeys via `@simplewebauthn/server` (challenge stored server-side with 5 min expiry). 10 recovery codes (sha256 stored).
- Desktop grant token: AES-256-CBC with `DESKTOP_TOKEN_KEY`, payload `{ connection: { type: 'rdp', settings: {...} } }`, policies mapped to guacd params (`disable-copy`, `disable-paste`, `enable-drive`, `disable-download`, `disable-upload`, printing). Expires in 60 s (must be used to open the tunnel), embeds `machineId`, `userId`, `mode`.

Consent rules (`grantDesktop`):
- owner of employee/physical machine → `use`;
- user in `machine_access` of shared machine → `use`;
- admin/owner/support on shared or agent machine → `view` without consent (audited);
- admin/owner/support on an employee machine owned by someone else → needs `viewRequestId` with status `accepted` and not expired → mode `view` or `control` as requested; otherwise `CONSENT_REQUIRED`;
- members cannot view other people's machines.

Jobs: `provision` creates machines in status `creating` + `create_vm` jobs; gateway claims queued jobs per connected host (`claimJobsForHost` uses `FOR UPDATE SKIP LOCKED`), host agent reports progress through `updateJobFromHost`, which also moves machine status (`running` on success, `error` on failure) and writes audit.

AI agent scopes (`authorizeAction`): folder paths are normalised (`..`, symlinks, case on Windows) and must be inside an allowed folder (write requires `mode: 'write'`); URLs must match the allowlist (`*.example.com` wildcard on subdomains only); `run_command` requires `shell: true`; `paused`/`stopped` agents and org-wide stop → `{ allowed:false }`. Every decision is audited with result `ok`/`blocked`.

---

## 7. REST API (`apps/web/app/api/v1/**/route.ts`)

JSON in/out, Zod validation, session cookie auth, `Origin` must equal `APP_URL` for non-GET (CSRF). Thin handlers: parse → `auth.ctxFromSession` → service → JSON. Shared helper `apps/web/lib/api.ts` (`handler(async ({ ctx, body, params, query }) => …)`) maps `AppError` to HTTP.

```
GET  /api/v1/health
POST /api/v1/auth/email-code            {email,purpose}
POST /api/v1/auth/verify                {email,code,name?}            → sets cookie
POST /api/v1/auth/totp/setup | /totp/confirm {code} | /totp/verify {code} | /recovery {code}
POST /api/v1/auth/passkey/register/options | /register/verify | /login/options | /login/verify
POST /api/v1/auth/logout
GET  /api/v1/me                         → user, orgs, current org, role, pending view requests
POST /api/v1/orgs                       {name,slug,locale}    POST /api/v1/orgs/switch {orgId}
GET|PATCH|DELETE /api/v1/org            PATCH /api/v1/org/policies   GET /api/v1/org/overview   GET /api/v1/org/usage
GET  /api/v1/members  POST /api/v1/members/invite  GET|PATCH /api/v1/members/:userId
POST /api/v1/members/:userId/offboard | /reactivate     POST /api/v1/invites/accept {token}
GET|POST /api/v1/groups
GET  /api/v1/hosts  POST /api/v1/hosts/registration-codes  GET|PATCH|DELETE /api/v1/hosts/:id
GET  /api/v1/machines  POST /api/v1/machines/provision  POST /api/v1/machines/physical/codes  GET /api/v1/machines/physical/codes/:id  PUT /api/v1/machines/:id/owner  POST /api/v1/machines/power
GET|PATCH|DELETE /api/v1/machines/:id  POST /api/v1/machines/:id/resize  PUT /api/v1/machines/:id/access
POST /api/v1/machines/:id/desktop  POST /api/v1/machines/:id/view-requests  GET /api/v1/machines/:id/backups
GET  /api/v1/view-requests/pending  POST /api/v1/view-requests/:id/decide {decision}  POST /api/v1/view-requests/:id/end
GET /api/v1/templates   GET /api/v1/jobs
GET  /api/v1/backups/status  POST /api/v1/backups/run
GET  /api/v1/agents  POST /api/v1/agents  GET /api/v1/agents/:id  PATCH /api/v1/agents/:id/scopes
POST /api/v1/agents/:id/status  POST /api/v1/agents/:id/rotate-token  POST /api/v1/agents/stop-all  POST /api/v1/agents/resume-all
GET  /api/v1/audit  GET /api/v1/audit/export.csv
GET  /api/v1/ops/stats  GET /api/v1/ops/orgs
```

---

## 8. Gateway (`apps/gateway`, port 4000)

- `POST /v1/hosts/register` `{ code, name, platform, os, cpuCores, ramMb, diskGb, agentVersion }` → `{ hostId, token }` (calls `hosts.registerHost`).
- `GET /v1/agent` WebSocket, `Authorization: Bearer <host token>`. Messages are defined in `packages/protocol` (Zod, versioned `v: 1`): agent→gateway `hello`, `heartbeat`, `job_update`, `action_result`; gateway→agent `welcome { heartbeatSec }`, `run_job`, `action`, `ping`. Unknown/invalid messages close with code 4400.
- Heartbeats are coalesced in memory and flushed with **one batched UPDATE every 2 s** (`hosts.recordHeartbeats`). A sweeper runs every 30 s: hosts silent > 120 s → `offline` (+ audit `host.offline`).
- Job dispatch: on connect and on `LISTEN pc_jobs` notifications (fallback poll 2 s), `claimJobsForHost` → `run_job`.
- `POST|GET|DELETE /v1/mcp/:agentId` — MCP Streamable HTTP (`@modelcontextprotocol/sdk`), Bearer = agent token. Tools: `screenshot`, `click {x,y,button?}`, `type_text {text}`, `press_keys {keys}`, `list_files {path}`, `read_file {path}`, `write_file {path,content}`, `move_to_trash {path}`, `run_command {command}`, `open_url {url}`. Each call: `agents.authorizeAction` → forward `action` to the host agent running the agent's machine → await `action_result` (30 s timeout) → MCP result. Paused/stopped agents get a tool error.
- `GET /v1/desktop` WebSocket tunnel to guacd (token from `grantDesktop`). guacd never dials a customer: it connects back to a one-time listener in the gateway, whose other end is a WebSocket the host agent dialled out (`GET /v1/agent/relay?id=`, asked for with the system tool `desktop_connect`).
- `GET /downloads/windows?code=PCR-…` serves `PrivateCompute-Setup.exe` for ordinary Windows PCs, named after the gateway and the code.
- Several gateways: `hosts.gateway_url` says which one holds a server's connection; requests about that server (MCP, screens, relays, backup browsing) are passed on to it untouched (`peers.ts`, `GATEWAY_NODE_URL`).
- `GET /health`, `GET /metrics` (Prometheus text: connected hosts, messages/s, flush latency, RSS).

## 9. Host agent (`apps/host-agent`)

`pc-host register --server <url> --code PCR-XXXX-XXXX-XXXX --platform proxmox|hyperv|incus|pc|mock [--name]` saves `{ server, hostId, token }` to a config file (0600). `pc-host run` connects, sends `hello` with capacity + VM inventory, heartbeats, executes jobs and actions with exponential-backoff reconnect.

Driver interface: `capacity()`, `inventory()`, `templates()`, `createVm(spec, onProgress)`, `start`, `stop`, `restart`, `resize`, `delete`, `backup`, `action(vmRef, tool, args)`.
- `mock`: in-memory VMs with realistic delays; actions operate on a per-VM sandbox directory on disk (so scope enforcement is testable end-to-end); screenshot returns a generated PNG.
- `proxmox`: Proxmox VE REST API with API token (`PVEAPIToken=user@realm!id=secret`): clone template (`POST /nodes/{node}/qemu/{template}/clone`), poll task (`/nodes/{node}/tasks/{upid}/status`), config (`POST /nodes/{node}/qemu/{vmid}/config` cores/memory), resize disk, `status/start|shutdown|reboot`, `DELETE`, backups via `vzdump`. Ubuntu computers contain `pc-host guest`, which the QEMU guest agent runs to set the account's password, unpack restored files and pass AI actions to the desktop service; Windows ones are set up with PowerShell. Tested against an in-process fake PVE server and with real virtual machines in `tests/e2e/pve-lab`.
- `incus`: an Ubuntu server or VPS shared out as system containers through the Incus REST API on loopback, with a client certificate restricted to one project. Create from the image `ubuntu-desktop`, limits for CPU, memory, processes and disk, start/stop/live resize/delete, `pc-host guest` through `exec`. Files are backed up off the server, not whole computers. Tested against an in-process fake and on a real Ubuntu server in `tests/e2e/vps-lab`.
- `pc`: one Windows PC or Ubuntu computer. On Ubuntu a service running as the person's account carries out AI actions and file backups.
- `hyperv`: Windows computers only. PowerShell command builder (`New-VM`, differencing VHDX from template, `Set-VMProcessor`, `Set-VMMemory`, `Start-VM`, `Stop-VM`, `Restart-VM`, `Remove-VM`, `Checkpoint-VM`/`Export-VM`) executed via an injectable executor; tested by asserting generated commands and parsing fixture outputs.

## 10. Web UI (`apps/web`)

Routes (all under `app/[locale]/` with `en` and `vi`; `/` redirects by `Accept-Language`, default `vi`):
`/` landing · `/signup` · `/login` · `/invite/[token]` · `/app` overview · `/app/machines` · `/app/machines/[id]` · `/app/hosts` · `/app/hosts/[id]` · `/app/people` · `/app/people/[id]` · `/app/agents` · `/app/agents/[id]` · `/app/backups` · `/app/audit` · `/app/settings` (general + danger zone) · `/app/settings/security|session|remote|ai|billing` · `/me` employee portal · `/session/[machineId]` desktop viewer (guacamole-common-js) · `/ops` operator.

Requirements: server components read via `@pc/core` services; mutations via `/api/v1` from client components; global ⌘K command palette (real keyboard shortcut) in `/app`; language switcher (EN/VI) in header and landing; toasts with Undo; all list pages have search, filter chips, pagination, bulk actions where the design shows them; wizards exactly as designed (provision with host capacity + background job progress, connect host with registration code, invite, offboard, add AI agent, employee add-PC, employee attach-AI); consent banner + accept/deny for view requests on `/me` and in the desktop viewer; AI live view panel. Use the tokens/classes from `BASE_CSS` (port to `app/globals.css`), Geist via `next/font/google` (subsets latin, latin-ext, vietnamese). Accessibility: real buttons/links, labels, focus rings, `aria-*` on dialogs, skip link.

## 11. Tests and scale

- Unit/integration: Vitest in each workspace, real PostgreSQL via `@pc/core/testing`.
- E2E (Playwright, `executablePath: '/usr/bin/google-chrome'`): signup → MFA (TOTP from secret) → create org → connect mock host via `pc-host` → provision machine → job completes → invite member → member login → accept view request → open desktop page; same flow in English; AI agent created → MCP tool call allowed/blocked; emergency stop.
- Load: `tests/load/seed.ts` builds 3,000 orgs / 10,000 users / ~4,200 hosts / ~13,000 machines / ~1,800 agents / 500,000 audit events with COPY or batched inserts (< 3 min). `tests/load/open.ts` (the gate) sends a constant (or Poisson) arrival rate to the production cluster server (`apps/web/server.mjs`) with 600 MFA-passed sessions across orgs and the mix in `tests/load/mix.ts` (25 % SSR pages by role, overview, machines list+search, members, agents, audit page, /me, power action); `tests/load/run.ts` runs the same mix with autocannon (closed model, reported); `tests/load/cost.ts` measures CPU per request by endpoint; the gateway test runs 4,200 simulated host agents. Results written to `docs/scale-report.md` (EN + VI summary).

## 12. Deployment

`deploy/docker-compose.yml`: postgres:16, web, gateway, guacamole/guacd. `deploy/Dockerfile.web`, `deploy/Dockerfile.gateway` (multi-stage, non-root). `deploy/install-host-agent.sh` and `.ps1`. Docs: `README.md` (EN) and `README.vi.md` (VI), `docs/architecture.md`, `docs/security.md`, `docs/testing.md`, `docs/scale-report.md`.
