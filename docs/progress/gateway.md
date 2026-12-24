# Gateway & host-agent workstream — progress

Owner: gateway engineer. Owned paths: `packages/protocol/**`, `apps/gateway/**`, `apps/host-agent/**`, `deploy/**`, `.env.example`, this file.

## Status — all items done and green

| Area                                                                                | State                                                               | Tests                          |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------- | ------------------------------ |
| `packages/protocol`                                                                 | done                                                                | 14                             |
| `apps/host-agent` (`pc-host`) + drivers mock / proxmox / hyperv                     | done                                                                | 55                             |
| `apps/gateway` (unit, fake-core integration, real core + PostgreSQL, installer e2e) | done                                                                | 57                             |
| Scale harness (4,200 WebSockets)                                                    | done, **PASS**                                                      | `npm run scale -w @pc/gateway` |
| `deploy/` (Dockerfiles, compose, installers, README EN/VI)                          | done (Docker/Windows not available here: reviewed + syntax-checked) | Linux installer exercised e2e  |

Commands (all green): `npx tsc --noEmit -p <workspace>`, `npm test -w @pc/protocol -w @pc/host-agent -w @pc/gateway`,
`npm run build -w @pc/gateway -w @pc/host-agent`, `npx biome check packages/protocol apps/gateway apps/host-agent deploy`.

### packages/protocol

Zod wire protocol v1: host→gateway `hello | heartbeat | job_update | action_result`, gateway→host `welcome | run_job | action | ping`;
close codes (4400 invalid, 4401, 4403 host-id mismatch, 4408 no hello, 4409 replaced, 4429 backpressure); codec with size
limits (host→gw 8 MiB, gw→host 2 MiB); MCP tool argument schemas for the ten tools; `normalizeAgentPath` (win32/posix,
rejects relative/UNC/mixed/NUL); job payload schemas with defaults; `PROVISION_STEPS` / `JOB_STEPS`.

### apps/host-agent

- CLI `pc-host register | run | status | version` (defaults from `PC_SERVER`, `PC_PLATFORM`, `PC_HOST_CONFIG` set by installers).
  Config written atomically, mode 0600 in a 0700 dir, self-heals widened permissions.
- Agent loop: Bearer token, hello (capacity + inventory), heartbeats on the `welcome` interval (capacity/inventory cached 30 s,
  refreshed after jobs), bounded job concurrency (4), 60 s progress keepalive for long jobs, offline update buffer flushed on
  reconnect, re-dispatch dedupe, actions validated + 25 s timeout, exponential backoff with equal jitter (max backoff after
  HTTP 401), handshake/idle watchdogs, graceful shutdown (drain jobs, close 1001), status file, Windows stdin stop.
- Drivers: `mock` (persistent in-memory VMs, per-VM sandbox with traversal/symlink defence, generated PNG screenshots,
  simulated commands), `proxmox` (REST + API token, clone → config → grow disk → start → guest-agent ping → connector
  add-user; UPID polling; shutdown/reboot/stop/delete(purge)/vzdump; guest-agent file-read/file-write/exec, sendkey;
  cleanup on failure), `hyperv` (PowerShell: New-VHD -Differencing, New-VM -Generation 2, Set-VMProcessor/Memory,
  Start/Stop/Restart/Remove-VM, Checkpoint-VM + Export-VM; Msvm_* CIM for screen/mouse/keyboard; PowerShell Direct for
  files/commands; every value a single-quoted literal incl. Unicode quotes; `-EncodedCommand` or private temp `.ps1`).
- Single-file bundle `apps/host-agent/dist/cli.js` (served by the gateway as `/downloads/pc-host.mjs`).

### apps/gateway

`POST /v1/hosts/register` (zod, per-IP rate limit) · `GET /v1/agent` (Bearer at upgrade, per-IP auth-failure limiter,
first frame must be hello) · heartbeat coalescer (one `hosts.recordHeartbeats` per 2 s, re-queue on failure) · offline sweeper
(30 s, >120 s, core audits `host.offline`; also `machines.requeueStaleJobs(15 min)`) · job dispatcher (hello + `LISTEN pc_jobs`

- 2 s poll with ONE query for all connected hosts; per-host serialised; undeliverable jobs failed explicitly) · ordered
  `updateJobFromHost` per host · action request map (30 s timeout, failed on disconnect) · MCP Streamable HTTP
  `/v1/mcp/:agentId` (official SDK, stateless JSON; Bearer per request; normalise path → `authorizeAction` → host; paused/stopped
  blocked again in the gateway; per-agent rate limit; GET/DELETE → 405) · `/v1/desktop` with pre-validation (first version; replaced by the outbound relay, see architecture.md)
  (decrypt, connection type, `exp`, max lifetime, single use) · `/install/linux`, `/install/win`, `/downloads/pc-host.mjs(.sha256)` ·
  `/health`, `/metrics` (Prometheus) · pino JSON logs with redaction · WebSocket ping/pong liveness · backpressure close (4429) ·
  graceful shutdown (503, close hosts 1001, final flush) · `dist/migrate.js` for containers · maintenance every 10 min
  (`machines.purgeScheduledDeletions` + `auth.purgeExpired`, single-flight in-process + `pg_try_advisory_lock(727274010)` across
  replicas; tested with fake core and real core: the offboarded machine's delete job reaches the mock host and the row is removed).

## Security follow-up (19 Dec, after core security changes)

- `hosts.updateCapacity` is called on every `hello` (cpu/ram/disk/disk used, agent version, and the new optional
  `hello.os` the agent now sends) → core audits `host.capacity_change`. Tested with fake core and real core.
- Outbox delivery: `deliverOutbox(db, createSmtpTransport())` every 15 s (`GATEWAY_MAIL_MS`) when `SMTP_URL` is set,
  single-flight + advisory lock 727274011 (maintenance uses 727274010); one startup log line when `SMTP_URL` is unset.
  Tested (unit: off/on/lock/error/timer; real core: queued email sent, login code redacted).
- `assertSecurityConfig()` at gateway start (a public `APP_URL` in production without `DATA_ENC_KEY` → exit 1, verified);
  `dist/migrate.js` also runs `reencryptSecrets`. New env vars (`DATA_ENC_KEY`, `DATA_ENC_KEY_ID`,
  `DATA_ENC_PREVIOUS_KEYS`, `SMTP_URL`, `SMTP_ALLOW_PLAINTEXT`, `SSO_ALLOW_PRIVATE_NETWORKS`, `MAIL_FROM`,
  `GATEWAY_MAIL_MS`) are in `.env.example` and `docker-compose.yml` (web, gateway, migrate) and the READMEs.
- Scale re-run after the change: PASS (4,200 connected in 4.7 s, lag max 2.1 s, RSS max 171 MB, 0 disconnects).

## Scale result (SPEC §0.4) — `tests/load/results/gateway-scale.json`

2 vCPU, 4,200 hosts / 3,000 orgs, heartbeat 5 s, 60 s steady state, gateway = production build in its own process
(final run, 10:35 UTC): **PASS** — 0 unexpected disconnects, 0 failed connects (4,200 in 6.7 s, p95 528 ms),
heartbeat→DB lag p50 1.1 s / p99 2.1 s / max 2.2 s (target ≤ 10 s), gateway RSS max 189 MB (target ≤ 512 MB),
CPU avg 5.5 %, 840 msg/s, flush avg 27 ms / max 177 ms for ~1,700 beats per batch, all 4,200 hosts online and fresh in
the DB, all sockets released on disconnect, graceful stop 58 ms. 180 s soak (`tests/load/results/gateway-soak.json`):
PASS, RSS plateaus at ~185 MB, lag max 2.2 s.

## For `docs/testing.md` (owner: whoever writes it) — emulators and contract tests

- Proxmox VE: `apps/host-agent/test/fakes/fake-pve.ts` implements the used REST endpoints (paths, `PVEAPIToken` auth,
  form-encoded params with repeated array keys, `{data}` envelopes, UPID tasks running→stopped, guest agent, sendkey,
  vzdump/storage content). Not run against real Proxmox in CI.
- Hyper-V: the generated PowerShell is asserted line by line and fixture `ConvertTo-Json` outputs are parsed
  (`apps/host-agent/test/fixtures/hyperv`); injection-safety is checked with a PowerShell literal tokenizer. Not run on Windows in CI.
- guacd: a TCP fake answers the guacamole handshake so the tunnel path and token checks are tested; no real RDP.
- Docker/compose and the PowerShell installer were reviewed and syntax-checked only (no Docker or Windows in CI); the Linux
  installer runs end to end in `apps/gateway/test/installer.test.ts` with `--no-service`.

## Notes for CORE

- Uses `hosts.registerHost/authenticateHost/recordHeartbeats/markStaleHostsOffline`, `machines.claimJobsForHost/updateJobFromHost/requeueStaleJobs`,
  `agents.authenticateAgent/authorizeAction`; reads `machines(host_id, external_ref, status)` and `jobs(host_id, status)` directly.
- Adds `externalRef` to non-create job payloads when missing. Results: create_vm `{ externalRef, ip }`; backup `{ sizeBytes, location, offsite }`.

## Notes for WEB

- Provisioning steps (`jobs.step`): `reserve_resources` → `create_disk` → `boot_install_connector` → `create_user` → `notify`
  (10/35/65/85/100); other jobs `starting|stopping|restarting|resizing|deleting|backing_up` → `done`. Import `PROVISION_STEPS`
  / `JOB_STEPS` from `@pc/protocol`; i18n keys `jobs.steps.<key>`.
- Connect-server commands: Linux `curl -fsSL <GATEWAY_URL>/install/linux | sudo sh -s -- --code PCR-…`;
  Windows `iwr <GATEWAY_URL>/install/win -UseBasicParsing | iex; Install-PcHost -Code PCR-…`.
- MCP URL for agents: `<GATEWAY_URL>/v1/mcp/<agentId>` with `Authorization: Bearer <agent token>`.

## Known gaps

- Agent actions are routed to the host connected to _this_ gateway instance; with several gateway replicas, put a
  host-affinity load balancer in front or add cross-instance routing (e.g. NOTIFY-based) — single instance handles 4,200 hosts.
- MCP is stateless (no server→client SSE stream, GET/DELETE answer 405).
- Desktop single-use check is per gateway instance (tokens also expire after 60 s).
- Hyper-V PowerShell Direct needs a guest credential exported as SYSTEM (documented in deploy/README.md).
