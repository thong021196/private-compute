# Private Compute

**Self-hosted computers for people and AI agents.**

[Tiếng Việt](README.vi.md)

A business connects its own servers (a VPS or server with Ubuntu, Windows Server with Hyper-V, or Linux with Proxmox VE). Private Compute turns
them into one private computer per employee and one per AI agent. Everyone opens their computer from any browser.
Machines and data stay on the company's hardware, and a full audit log records who did what.

![Admin overview](docs/screenshots/overview-en.png)

## What it does

| For | What they get |
| --- | --- |
| **Owners and admins** (`/app`) | Connect a server with one command. Create machines for one person, a group, a shared desk or an AI agent, with live capacity checks and job progress. Invite people and offboard them (machines, AI agents and sessions handled in one wizard, with Undo). Manage templates, backups and restores (a single file or a whole machine), policies, SSO/SCIM, billing. Search everything with ⌘K. |
| **Support staff** | See machine status, restart machines, and view an employee's screen **only after that employee accepts**. |
| **Employees** (`/me`) | Open their own computers in the browser or as an installable app. Add their office PC. Attach an AI agent to their own machine to work 24/7, then watch, pause, take over or stop it. |
| **AI agents** (MCP) | Work on their own machine through an MCP endpoint, limited to the scopes a human granted. Every tool call is checked and logged. |
| **Platform operator** (`/ops`) | Fleet health and the list of organisations. No access to customer screens or files. |

There are no approval queues. The only consent step is an employee accepting a screen-view request on their own
machine. Sign-in always uses two steps: a passkey, an authenticator app or SSO, plus recovery codes.

The interface is fully bilingual (English and Vietnamese) and follows the Vercel/Geist design language: monochrome,
colour only for status, one primary action per screen and object pages with properties and links. It works at
390 px wide and from the keyboard alone.

## Architecture

```
 Browser / installable app ──HTTPS──▶  web (Next.js 16: UI + REST /api/v1)  ──┐
                                                                           ├──▶ PostgreSQL 16
 AI agent ──MCP (Streamable HTTP)──▶  gateway (Fastify 5)  ──────────────────┘
 Screen in the browser ──WebSocket──▶ gateway ⇄ guacd
                                        ▲
 pc-host on each server or office PC ──WebSocket (outbound only: control and screens)──┘
     drivers: Ubuntu server (Incus) · Hyper-V (PowerShell) · Proxmox VE (REST API) · this PC (Windows installer, or Ubuntu) · mock
```

| Workspace | Role |
| --- | --- |
| `packages/core` | Domain services, Drizzle schema and migrations, tenancy, RBAC, audit, jobs, SSO/SCIM, billing |
| `packages/protocol` | Zod schemas for the host-agent protocol and MCP tools |
| `packages/i18n` | English and Vietnamese message catalogues (parity-tested) |
| `apps/web` | Next.js App Router UI, REST API, production cluster server (`server.mjs`) |
| `apps/gateway` | Host-agent WebSocket hub, MCP endpoint, desktop tunnel, job dispatch, maintenance, installers |
| `apps/host-agent` | `pc-host` CLI and service that runs on each hypervisor server |
| `tests/load`, `tests/e2e` | Scale dataset and load tests; end-to-end suite in real Chrome |
| `deploy/` | Dockerfiles, Docker Compose stack and host-agent installers |

More detail: [docs/architecture.md](docs/architecture.md) and [docs/security.md](docs/security.md).

## Run it locally

Requirements: Node.js 22+, PostgreSQL 16 binaries (for `scripts/db.sh`) or any PostgreSQL 16 server, and Google
Chrome for the end-to-end tests.

```sh
npm ci
npm run db:start                     # PostgreSQL 16 on 127.0.0.1:54329 (data in .pgdata)
npm run db:migrate
npm run seed:demo -w @pc/core        # demo company "Minh An" + a platform operator
npm run build
npm run dev -w @pc/gateway &         # gateway on :4000
npm run dev -w @pc/web               # web on http://localhost:3000
```

Sign in as `minh@minhan.vn` (owner). Other demo accounts: `hoang@` (admin), `khoa@` (support), `lan@`, `thu@`,
`nam@`, `ha@` (members), all `@minhan.vn`, and `ops@privatecompute.example` (operator). Outside production the
email code is stored in the outbox:

```sh
psql postgres://pc@127.0.0.1:54329/pc -Atc "select meta->>'code' from outbox order by created_at desc limit 1"
```

The second step uses the demo TOTP secret `PCDEMOMINHANTOTPSECRETKEYABCDEFG`: add it to any authenticator app.

To try a server without real hardware, run the host agent with the mock hypervisor. In the app, choose
**Connect a server** to get a registration code, then:

```sh
npm run dev -w @pc/host-agent -- register --server http://localhost:4000 --code PCR-XXXX-XXXX-XXXX \
  --platform mock --config /tmp/pc-host.json --data-dir /tmp/pc-host-data
npm run dev -w @pc/host-agent -- run --config /tmp/pc-host.json
```

## Deploy

See [deploy/README.md](deploy/README.md): one command for a new server (HTTPS, backups), Docker Compose, TLS
reverse proxy, environment variables (`.env.example`), and the host-agent installers for Ubuntu and Proxmox
(`install-host-agent.sh`) and Windows Server/Hyper-V (`install-host-agent.ps1`).

Passkeys need the app to be served from a host name (or `localhost`). Browsers reject an IP address as the WebAuthn
relying-party ID; authenticator apps and SSO still work there.

## Tests and scale

```sh
bash scripts/ci.sh                   # typecheck, lint, unit + integration tests, build
bash scripts/ci.sh --e2e             # + every page and flow in real Chrome, EN and VI, desktop and phone width
bash scripts/ci.sh --desktop         # + real screens: isolated "customer site", real guacd and RDP, real Chrome (Linux, root)
bash scripts/ci.sh --scale           # + 3,000 orgs / 10,000 users, 4,200 hosts and 1,000 open screens
```

- What is tested, and what runs against emulators instead of real hardware: [docs/testing.md](docs/testing.md)
- Load model, method and numbers: [docs/scale-report.md](docs/scale-report.md)

## Known limits

- No real Proxmox VE or Hyper-V server was available. The Proxmox driver runs real virtual machines behind a small stand-in for
  Proxmox VE; Hyper-V is tested through the commands it generates; no Windows virtual computer was ever started
  (see [docs/testing.md](docs/testing.md)). Try the host agent on a real server before going live.
- Screens are tested with real guacd and a real RDP server on Linux. The Windows installer is tested under Wine, not
  yet on real Windows. Windows Home cannot be used: it has no Remote Desktop host.
- `PrivateCompute-Setup.exe` is unsigned until you build it with your code-signing certificate, so Windows warns.
- Host agents do not update themselves: run the installer again.
- SSO is OpenID Connect (Google, Microsoft Entra ID, any OIDC provider). SAML and a "require SSO" switch are not built.
- Prices are not set: the site says there is no charge, and Settings › Plan and billing shows usage only.
- An Ubuntu server gives people Ubuntu computers, not Windows. They share the server's kernel, so one server is for one company
  ([docs/security.md](docs/security.md)). It was tested on a real Ubuntu 24.04 in QEMU, not yet on a rented VPS.
- Virtual computers are backed up on their own server. Files on added Ubuntu computers and on those of an Ubuntu server are backed up when `PC_BACKUP_REMOTE` is set; Windows PCs are not backed up. AI agents work on Ubuntu computers only.
- Several servers can run behind a load balancer (deploy/README.md); the PostgreSQL database and the load balancer are yours to
  keep available. A screen that was open on the failed server comes back after some 10 seconds.
- Single-file restore on Proxmox needs a Proxmox Backup Server storage.

## License

Proprietary. All rights reserved.
