# Architecture

Private Compute turns servers a business already owns into private computers for every employee and every AI agent. The control plane is multi-tenant; the compute stays on the customer's hardware.

```
                     ┌──────────────────────────── Control plane (self-hosted) ─────────────────────────────────────────────────────────┐
 Browser / PWA ──────▶ apps/web  (Next.js 16, React 19)        REST /api/v1/*   SSR pages /[locale]/…   EN + VI                         │
                     │      │  @pc/core services (RBAC, tenancy, audit, auth, SSO/SCIM, policies)                                         │
                     │      ▼                                                                                                             │
                     │  PostgreSQL 16  ◀──── LISTEN/NOTIFY pc_jobs ────┐                                                                 │
                     │      ▲                                         │                                                                 │
 AI agents (MCP) ────▶ apps/gateway (Fastify 5 + ws) ── /v1/mcp/:agentId ── authorizeAction ── forward action ─┐                         │
 Browser desktop ────▶       │  /v1/desktop  (single-use 60 s tokens) ⇄ guacd ⇄ /v1/agent/relay ⇄ pc-host ⇄ RDP                        │
                     │       │  /v1/agent    (host WebSocket: hello, heartbeat, job_update, action_result)      │                       │
                     └───────┼──────────────────────────────────────────────────────────────────────────────────┼───────────────────────┘
                             │ outbound TLS WebSocket (no inbound ports on the customer side)                    │
                     ┌───────▼──────────────────── Customer site ───────────────────────────────────────────────▼───────┐
                     │ apps/host-agent `pc-host` (systemd / Windows service)                                             │
                     │   drivers: proxmox · hyperv · incus (Ubuntu server or VPS) · pc (one office PC) · mock (tests)     │
                     │   VMs: employee · shared · AI agent ; physical office PCs register themselves                     │
                     │   backups: nightly, kept in the server's own backup storage                                       │
                     └──────────────────────────────────────────────────────────────────────────────────────────────────┘
```

## Workspaces

| Path | Responsibility |
|---|---|
| `packages/core` | Drizzle schema + SQL migrations, domain services (`auth`, `orgs`, `members`, `hosts`, `machines`, `agents`, `audit`, `operator`, `sso`, `scim`, `mailer`), RBAC, tenancy, audit, secret encryption, test helpers (`@pc/core/testing`) |
| `packages/protocol` | Versioned Zod schemas for gateway ⇄ host-agent messages, MCP tool arguments, job step keys |
| `packages/i18n` | `en.json` / `vi.json` (≈2,000 keys, parity-tested), `createT`, date/number formatting |
| `apps/web` | Next.js UI for landing, signup/login, `/app` (admin), `/me` (employee), `/session` (desktop), `/ops` (operator) + REST API |
| `apps/gateway` | Host registration, host WebSockets, heartbeat coalescing, job dispatch, offline sweeper, maintenance (purges, outbox email), MCP endpoint, desktop tunnel, metrics |
| `apps/host-agent` | `pc-host` CLI and service: registration, inventory, heartbeats, job execution, MCP actions |
| `tests/load` | 3,000-org / 10,000-user dataset and API load runner |
| `deploy` | Dockerfiles, docker-compose, host-agent installers (Linux, Windows) |

## Key flows

**Connect a server.** An admin creates a one-time registration code (24 h). The installer on the server runs `pc-host register`, the gateway exchanges the code for a long-lived host token (stored hashed), and the agent opens an outbound WebSocket. Capacity and inventory are reported in `hello`; heartbeats every 5 s are coalesced into one SQL `UPDATE … FROM unnest` every 2 s. Silent hosts are marked offline after 120 s and owners are emailed.

**Provision machines.** `machines.provision` validates host capacity, creates machines (`creating`) and `create_vm` jobs in one transaction and `NOTIFY pc_jobs`. The gateway claims jobs with `FOR UPDATE SKIP LOCKED` and sends `run_job`; the host agent reports the product's steps (reserve resources → create disk from template → start → set up the account → notify). The account's password is random, stored encrypted and added to the job only when it is sent; the gateway signs the person in with it. Group provisioning is one batch of jobs with shared progress.

**Open a computer.** `grantDesktop` applies the consent rules (owner uses; staff need an accepted view request on employee machines; shared/agent machines are viewable and audited) and the session policies (clipboard, file transfer, printing, watermark, office networks), then mints an AES-256-CBC token valid for 60 s and single use. The centre cannot reach the computer, and does not need to:

1. The browser opens `/v1/desktop` on the gateway. For an added computer the gateway asks for its user name and password first; they stay in memory for that connection and are never stored or logged.
2. The gateway opens a one-time TCP listener that accepts guacd only, and asks the host agent (`desktop_connect`) to carry this screen.
3. The agent connects to the computer (its own address on that network; loopback for an office PC) and dials a WebSocket **out** to `/v1/agent/relay`. The gateway joins the two.
4. guacd speaks RDP into the listener. The address of the computer always comes from the agent, never from the browser, the token or the gateway.

This is the shape of Azure Virtual Desktop's reverse connect and Citrix's Cloud Connector. Someone watching with consent joins the owner's live session (nothing opens if nobody is using the computer) and their input is dropped in the gateway as well as in guacd. Losing the right to a screen (sign-out, offboarding, consent ended, machine reassigned) closes it at once through `NOTIFY pc_desktop`; a check every 60 s is the safety net.

**Add an office PC.** The person gets a one-time code and `PrivateCompute-Setup.exe`, whose file name carries the gateway address and the code, so there is nothing to type. It installs `pc-host` as a Windows service (`pc` driver), turns Remote Desktop on with network-level authentication, and opens no firewall port. Such a PC is a host row with `kind = 'pc'` holding exactly one machine; it is left out of server lists and server alerts.

**AI agents.** Each agent has its own identity, token (hashed) and scopes (folders, web allowlist, screen, shell, hours). They work on Ubuntu computers: actions are carried out by a service that runs as the computer's own account, on the same desktop the person opens. MCP tool calls hit `/v1/mcp/:agentId`; the gateway normalises paths, asks `agents.authorizeAction` (audited `ok`/`blocked`) and forwards the action to the host running the agent's machine. Paused, stopped or org-wide-stopped agents are refused.

**Identity.** Email code or passkey (or OIDC SSO with Google Workspace, Microsoft Entra ID or any OIDC provider) as the first factor; TOTP, passkey or recovery code as the mandatory second factor. SCIM 2.0 keeps members in sync with the company directory.

## Scaling model

The web tier and the gateway are stateless apart from short-lived caches and the gateway's open host sockets, so both scale horizontally behind a load balancer. No affinity is needed: a server's agent is connected to one gateway, `hosts.gateway_url` says which, and any other gateway passes requests about that server on to it (`apps/gateway/src/peers.ts`). PostgreSQL holds all state; indexes and queries are sized for 3,000 organisations, 10,000 users, ~13,000 machines and 500,000+ audit rows. See `docs/scale-report.md` for measured numbers.
