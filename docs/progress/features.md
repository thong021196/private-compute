# Feature completion — progress / final report

Owner: feature-completion engineer. Closes five product gaps end to end (core service → REST → gateway/host agent →
bilingual UI → tests at every layer). Edits to existing files are targeted; new logic lives in new files.

## Status — all five items DONE and verified

| # | Item | Core | REST | Gateway / host agent | UI | Tests |
|---|------|------|------|----------------------|----|-------|
| 1 | Backup restore (file + whole machine) | `services/restores.ts`, `lib/internal-token.ts` | 4 routes | internal browse API, `restore_file` / `restore_vm` jobs, mock / Proxmox / Hyper-V drivers | `RestoreClient.tsx` (2 wizards), Backups tab, Backups page, `/me` | core 15, host-agent 12 + 5 + 2, gateway 9 + 6 (real core), web 3, flows 2 |
| 2 | Cloud spending cap | `services/billing.ts`, `services/backup-schedule.ts` | `GET/PUT /org/billing/cap` | maintenance runs schedule + cap alerts | `SpendCapCard.tsx` (Settings › Billing) | core 9, gateway 1, web 1, flow 1 |
| 3 | AI agent live view | `grantDesktop(…, { mode })` | desktop route `mode` | (existing tunnel) | `AgentLiveView.tsx`, `DesktopViewer` embedded mode | core 1, web 1, flow 1 |
| 4 | Stable job error codes | `jobs.error_code`, `JobDto.errorCode`, `lib/job-errors.ts` | `/jobs` exposes it | protocol `errorCode`, agent `errorCodeOf`, gateway HOST_OFFLINE / UNSUPPORTED | `lib/job-errors.ts` → `errors.job.<CODE>` | protocol 6, core 2, host-agent 2, gateway 2, web 1 |
| 5 | Installable app (PWA) instead of "Coming soon" | — | — | — | manifest route, `sw.js`, offline page, `InstallApp` on `/me` + landing | web 1, flow 1 |

## 1. Restore

- **Data:** migration `0005_restore_billing_errors` — `job_type` += `restore_file`, `restore_vm`; `backups.location`
  (driver archive reference, stored from the backup job result; `listBackups[].restorable`).
- **Core `restores`:** `browseBackup`, `restoreFile`, `restoreMachine` (`in_place` with typed name | `copy` on a host
  with capacity, same rule as provisioning), `restoreTargets`. RBAC: owner/admin any machine; the machine's user
  (`owner_user_id`) browses/restores **files** of their own machine only; other members → `NOT_FOUND`, other staff →
  `FORBIDDEN` (`restore_owner_or_admin`, `restore_machine_admin_only`). Physical PCs → `VALIDATION physical`.
  File restore needs a running machine; an in-place restore refuses while another restore of that machine is queued /
  running (`restore_in_progress`); a copy never touches the source. Restored files go into
  `"Restored YYYY-MM-DD HH-mm"` / `"Đã khôi phục DD-MM-YYYY HH-mm"` (org language + timezone) next to the original;
  the agent adds ` (2)`, ` (3)` … — never overwrites. Audit `backup.restore_file`, `backup.restore_vm` (in place =
  `warn`) in the job's transaction; the host's completion writes `job.restore_*`. Each restore gets its own `batchId`
  so the UI polls the existing `/jobs?batchId=`. `applyRestoreJobResult` (called from `updateJobFromHost`): success →
  machine `running` (+ new `external_ref`); copy failure → `error`; in-place failure → `error` only if it failed while
  replacing the disk / starting (steps), otherwise the machine is untouched.
- **Browsing (synchronous):** core signs a 30 s HMAC token (key derived from `DESKTOP_TOKEN_KEY`, audience
  `backup_list`, org + host + machine + archive + folder) and POSTs to the gateway `POST /v1/internal/backup-files`
  (`GATEWAY_INTERNAL_URL`, default `GATEWAY_URL`). The gateway verifies it, checks the connected host belongs to that
  org and announced `backup_browse`, then sends the **system tool** `backup_list` in an `action` frame (never reachable
  from MCP — not in the agent tool list). Errors carry codes (HOST_OFFLINE, TIMEOUT, NOT_FOUND, UNSUPPORTED …) which
  core maps to `details.reason` (`host_offline`, `host_timeout`, `backup_missing`, `agent_outdated`,
  `gateway_unreachable`, …). Tests swap the transport with `setBackupBrowser`.
- **Protocol (additive, v1):** `hello.features` (`restore`, `backup_browse`, `error_codes`); job types; payload schemas
  `restoreFilePayloadSchema` (folder names cannot contain separators), `restoreVmPayloadSchema`; `RESTORE_STEPS`
  (`preparing`, `opening_backup`, `copying_files`, `stopping`, `replacing_disk`, `creating_copy`, `starting`, `done`).
  The gateway sends restore jobs only to agents announcing `restore`; older agents get the job failed with
  `UNSUPPORTED` instead of an unknown frame.
- **Drivers:** `listBackupFiles`, `restoreFile`, `restoreVm` on all three.
  - *mock:* backups are real snapshots of the VM sandbox (`dataDir/backups/<ref>/<stamp>/fs` + `meta.json`), kept after
    the VM is deleted; restore copies regular files/folders only (symlinks skipped, sandbox realpath checks).
  - *Proxmox:* browsing/single files via the file-restore API (`GET /nodes/{node}/storage/{storage}/file-restore/list`
    and `/download?tar=1`, base64 file paths — needs a Proxmox Backup Server storage; plain vzdump storage →
    `UNSUPPORTED` with "restore the whole machine instead"); the archive is streamed into the guest in 45 KiB chunks
    (`pc-connector append-file`) and unpacked by `pc-connector restore-archive` (maps the archive partition to the
    guest volume, never overwrites; 64 MiB cap per item). Whole machine: `POST /nodes/{node}/qemu` with `archive=<volid>`
    — in place: stop + `force=1` on the same vmid + start; copy: next vmid + `unique=1`, renamed `pc-<machineId>` with
    cores/memory, started, cleaned up on failure. The fake PVE implements file-restore, qmrestore and the connector.
  - *Hyper-V:* browse = `Mount-VHD -ReadOnly` of the exported disk (child of any differencing chain), volume holding
    `\Windows` mapped to `C:`, others from `D:`, always `Dismount-VHD` in `finally`; files = PowerShell Direct picks a
    free folder name, then `Copy-VMFile -CreateFullPath -FileSource Host` per file; copy = `Import-VM -Copy
    -GenerateNewId` into its own folders, renamed/tagged/connected; in place = old VM renamed `<ref>-pre-restore`,
    import under the original name, rollback (rename back) on failure, old VM + disks removed only after success.
    Asserted line by line (with hostile names kept inside literals).
- **REST:** `GET /machines/:id/backups/:backupId/files?path=`, `POST /machines/:id/restore-file` (201),
  `POST /machines/:id/restore` (201, `{ jobId, batchId, machineId, name }`), `GET /machines/:id/restore-targets`.
- **UI:** machine detail › Backups: "Restore a file" (backup → browse tree with breadcrumbs → pick file/folder →
  progress) and "Restore whole computer" (backup → new copy on a server with capacity / replace with type-to-confirm →
  progress, "Open the new computer"); per-row "Get files"; deep links `?tab=backups&restore=file|machine[&backup=]`.
  Backups page: per-machine "Restore" link. `/me`: "Get a file back" on the employee's own computers.

## 2. Cloud spending cap

- Policy `billing: { cloudCapVnd: number | null, onCap: 'notify' | 'stop_new_backups' }` (defaults null / notify).
  Owner-only through `billing.setCloudCap` (`PUT /org/billing/cap`); `PATCH /org/policies` with `billing` →
  `403 billing_owner_only`. Audit `billing.cap_update`.
- Estimate = latest off-site backup GB × `PRICE_CLOUD_BACKUP_VND_PER_GB` + failover hours (always 0, not metered) ×
  `PRICE_CLOUD_FAILOVER_VND_PER_HOUR`. **No prices are invented:** without both env values the estimate is `null`, the
  UI shows `[GIÁ]`/`[PRICE]` and explains that the cap is not active, nothing is blocked and no alert is sent.
- Alerts at 50 / 80 / 100 % once per month each (`billing_alerts` PK org+month+threshold); one email (owners' locale)
  for the highest newly crossed threshold; audit `billing.cap_alert`. Checked on save and by the gateway maintenance
  loop (`checkAllCloudCaps`, only orgs with a cap).
- `stop_new_backups`: when the estimate reaches the cap, new backups **to the Private Compute cloud** are refused —
  `backupNow` with ids → `403 POLICY spend_cap_reached`; "back up all" runs local ones and returns `skippedForCap`;
  the schedule skips them (run audited `warn`). Local backups and companies using their own S3 are never blocked.
- New **backup schedule** (`runScheduledBackups`, called by gateway maintenance): `daily_2300` / `twice_daily`
  (11:00 + 23:00) in the org timezone, once per slot (`backup_runs`), ≤ 6 h catch-up, online servers only.
- UI: Settings › Billing card (VND input with grouping, action select, usage bar with estimate / % when priced,
  alerts sent, blocking note, Save).

## 3. AI agent live view

- `grantDesktop(ctx, id, { mode: 'view' | 'control' })` (additive): `view` is always allowed once any access is
  (staff watch agent machines without consent — SPEC §5); `control` needs control rights (the agent's person in
  charge) else `403 control_not_allowed`. Desktop route accepts `mode`.
- `DesktopViewer` gains `embedded` (fills the 16:9 live screen, no toolbar, keyboard captured only on the focused
  screen, compact connecting / error / disconnected states with Reconnect) and `mode`.
- `AgentLiveView` (agent detail › Live view, and `/me` › AI I'm in charge of): view-only stream, "Take control" for the
  person in charge (pauses the agent, reconnects with a control grant; "Give back" resumes), others see who can take
  control; Pause/Resume and Stop call the status API; "Open full screen" → `/session`. No guacd here: verified that the
  view grant is requested and the error state + Reconnect appear.

## 4. Stable job error codes

`CAPACITY, HOST_OFFLINE, TEMPLATE_MISSING, HYPERVISOR_ERROR, TIMEOUT, DISK_FULL, AUTH_FAILED, NOT_FOUND, NOT_RUNNING,
INVALID_REQUEST, UNSUPPORTED, PERMISSION_DENIED, INTERNAL`. Wire schema accepts any upper-case token (forward
compatible); receivers normalise unknown → `INTERNAL`, missing → `null` (old agents). Host agent: `errorCodeOf`
(DriverError mapping + explicit overrides: Proxmox 401 → AUTH_FAILED, missing template → TEMPLATE_MISSING, ENOSPC /
"No space left" / Hyper-V "not enough space" → DISK_FULL, "Access is denied" → AUTH_FAILED) on `job_update` and
`action_result`. Gateway: undeliverable → HOST_OFFLINE, unencodable type / old agent → UNSUPPORTED. Core:
`jobs.error_code` (nullable), audit meta `errorCode`, `JobDto.errorCode` (+ `restoredTo`). UI: `jobErrorMessage` →
`errors.job.<CODE>` / `errors.job.unknown`; the provision wizard no longer shows host English; audit details show a
translated "Why it failed". Lists are checked equal across protocol / core / web.

## 5. Installable app (PWA)

- `/[locale]/manifest.webmanifest` (localized name/description, `start_url /{locale}/me?source=pwa`, standalone,
  192/512/maskable PNG + SVG icons, shortcut), linked from the root layout with Apple web-app meta + touch icon.
- `public/sw.js`: shell only — `/_next/static`, icons and the `/{locale}/offline` page are cached; navigations are
  network-first with the offline page as fallback; `/api/*` and pages are never cached. Registered in production.
- `InstallApp`: "Install app" button where the browser offers it (`beforeinstallprompt`, Chrome/Edge desktop +
  Android), otherwise per-platform steps (desktop Chrome/Edge, Safari on Mac, iPhone/iPad, Android) with the detected
  platform first; "already installed / running as app" states. On `/me` (replaces the disabled store buttons and
  "Coming soon") and in a landing `#install` section (linked from the hero). Copy fixed: landing hero, step badge,
  machine "How it opens" row. **No "Coming soon" label remains** (`grep` of both message files is empty).

## i18n

`/home/claude/web-i18n/ns_*.py` → 2,118 keys (from 1,956), parity test green. Namespaces touched: errors (`job.*`,
18 reasons), machines (`restore.*`, `how.appsV`), backups (`per.restore*`, `cap.*`), settings (`billing.cap*`),
agents (`live.*`), session (`embedded.*`), me (`apps.*`, `restore.getFile`; `apps.soon` removed), landing
(`hero.clients`, `steps.app`, `install.*`), audit (6 actions + `d.reason`), meta (`offline`, `appDescription`).

## Verification (2026-12-19)

| Check | Result |
|-------|--------|
| `npm run typecheck` (all workspaces) | clean |
| `npm test -w @pc/protocol` | 20 passed (14 → 20) |
| `npm test -w @pc/core` | 21 files, 230 passed (189 before this work + 24 new here + other engineers' new tests) |
| `npm test -w @pc/host-agent` | 6 files, 74 passed (55 → 74) |
| `npm test -w @pc/gateway` | 6 files, 72 passed (57 → 72), incl. real core + PostgreSQL restore end to end |
| `npm test -w @pc/web` | 8 files, 52 passed (45 → 52) |
| `i18n` parity | 14 passed |
| Build | protocol/core/host-agent/gateway `npm run build`; web `next build` with `NEXT_DIST_DIR=.next/pc-features` (another engineer's production server was serving `.next`) — passes |
| `smoke.mjs` (vi) | All pages OK |
| `flows.mjs` LOCALE=vi | **24/24** (19 existing + 5 new) |
| `flows.mjs` LOCALE=en | **24/24** |

New flows: restore a file (real mock backup → browse C:\Users\agent\Documents → restore → file in the dated folder,
original untouched, audit row) · whole-machine restore as a copy (new machine running on the mock host) · spending
cap save + clear (DB + audit) · live view (view grant requested, error state + Reconnect, control explained) ·
installable app (manifest vi/en, icons, `sw.js`, offline page, manifest link, 4 install steps, SW registered, no
"Coming soon" on `/me` and landing).

How to rerun (ports chosen to avoid other servers): gateway `DATABASE_URL=…/pc_webdev GATEWAY_PORT=4300
APP_URL=http://localhost:3300 NODE_ENV=production node apps/gateway/dist/main.js`; web (in `apps/web`)
`NEXT_DIST_DIR=.next/pc-features DATABASE_URL=…/pc_webdev APP_URL=http://localhost:3300 GATEWAY_URL=http://localhost:4300
GATEWAY_PUBLIC_WS=ws://localhost:4300 NODE_ENV=production npx next start -p 3300`; then
`SESSION_DIR=/tmp/pc-feat BASE=http://localhost:3300 GATEWAY=http://localhost:4300 LOCALE=vi|en node apps/web/scripts/flows.mjs`.
`SESSION_DIR` (new, default `/tmp`) keeps saved browser sessions apart from other runs. Migrations applied to `pc`,
`pc_webdev`, `pc_load`.

## Known limits (honest)

- Prices are placeholders: the cap only estimates / blocks / alerts once both `PRICE_*` env values are set. Cloud
  failover hours are not metered (always 0). The cap blocks new cloud backups only (local copies keep running).
- Proxmox single-file restore requires a Proxmox Backup Server storage; vzdump archives on plain storage can be
  restored as a whole machine only. Proxmox file restore streams ≤ 64 MiB per item through the guest agent and relies
  on the in-guest connector commands `append-file` / `restore-archive` (connector not part of this repo). Proxmox and
  Hyper-V paths are tested against the fake PVE server and the PowerShell command builder, not real hypervisors.
- Restoring a copy on a *different* server works only if that server reaches the same backup storage (the wizard says
  so and preselects the server holding the backup). Mock backups live per host data dir.
- Backups made before this release have no archive location and are shown as not restorable.
- The browse API is synchronous through one gateway instance (like agent actions): with several gateway replicas the
  request must reach the instance that holds the host connection.
- No guacd in this sandbox: the live view and session viewer were verified up to the tunnel error state.
- PWA install prompt is browser-controlled (no prompt in headless Chrome/Safari); instructions cover those cases. The
  service worker never caches pages or API responses, so the app needs a connection (offline page otherwise).
- `/me` "Get a file back" is offered for the employee's own machines only (shared machines have no owner).
