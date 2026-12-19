# Core & API — progress / final report

Owner: core/API engineer (`packages/core/**`, `apps/web/app/api/**`, `apps/web/lib/api.ts`, `apps/web/lib/session.ts`, `apps/web/vitest.config.ts`, `apps/web/test/api/**`).

## Status — all items DONE
- [x] 1. Migrations (`packages/core/drizzle/0000–0003`) + `runMigrations` + `@pc/core/testing` + `src/seed-demo.ts`
- [x] 2. auth  - [x] 3. orgs (+overview, usage, policies, transfer ownership)  - [x] 4. members / groups / invites / offboarding / sessions
- [x] 5. hosts  - [x] 6. machines / jobs / desktop / view requests / backups  - [x] 7. agents  - [x] 8. audit  - [x] 9. operator
- [x] 10. REST API — 64 route files under `apps/web/app/api/v1/**`, `lib/api.ts`, `lib/session.ts`

**Tests:** `npm test -w @pc/core` → **12 files, 130 tests passing** · `npm test -w @pc/web` (API only) → **4 files, 27 tests passing** · `tsc --noEmit` clean for core and the whole web app · `biome check` clean on every owned file. Gateway's suite (47 tests, incl. real-core integration) also passes against this core.

## How to use (web + gateway)

```ts
import { auth, orgs, members, hosts, machines, agents, audit, operator, getDb, setDb, runMigrations } from '@pc/core';
import { createTestDb, seedOrg, userCtx, systemCtx, agentCtx, operatorCtx, createSession, latestEmailCode, latestOutbox, totpCode } from '@pc/core/testing';
```

- Dev DB: `npm run migrate -w @pc/core`, then `npm run seed:demo -w @pc/core` (`-- --reset` recreates). **Applied to `postgres://pc@127.0.0.1:54329/pc`.**
- Demo login: email code from `outbox.meta->>'code'` (non-production); TOTP secret for every demo user + operator: `PCDEMOMINHANTOTPSECRETKEYABCDEFG` (`DEMO_TOTP_SECRET`, `seedDemo(db, { reset })` importable from `packages/core/src/seed-demo.ts`).
  minh@minhan.vn (owner), hoang@minhan.vn (admin), khoa@minhan.vn (support), lan@/thu@/nam@/ha@minhan.vn (member), mai@minhan.vn (invited, no MFA), ops@privatecompute.example (operator). Demo numbers match AdminHome: 13 machines (10 running/3 stopped, 1 physical), 8 members (1 invited), 4 agents (3 active, 1 resting), 2 hosts (HN 52/64 GB allocated, 82 % disk).
- Tests: `const t = await createTestDb()` → fresh DB cloned from `pc_template` (rebuilt automatically when migration files change; orphaned `pc_test_*` DBs of dead processes are swept); `afterAll(() => t.drop())`.
  `seedOrg(t.db, { machines: true, agents: true })` → `{ orgId, owner, admin, support, member, member2, hostIds, hostTokens, templateIds, machineIds: { owner, member, shared, agent }, agentId, agentToken, ctx: { owner, admin, support, member, member2 } }`. `createSession(db, userId, { orgId })` returns a ready (MFA-passed) `pc_session` token. `setDb(t.db)` points the process singleton (route handlers, gateway) at a test DB.

### Gateway notes
- `hosts.registerHost` → `{ hostId, orgId, token }` (prefix `pch_`); bad code → `UNAUTHENTICATED reason=invalid_registration_code`; 20 attempts / 15 min / ip → `RATE_LIMITED`.
- `hosts.recordHeartbeats` = **one** `WITH … UPDATE hosts … FROM unnest(…)` for the whole batch (dedupes per host, sets `online`, audits `host.online` when a host comes back); optional `vms[]` adds one more `UPDATE … FROM unnest`. Hosts table uses fillfactor 70 and no index on `last_seen_at` so heartbeats are HOT updates (4,200 beats ≈ 55 ms).
- `hosts.markStaleHostsOffline(db, 120_000)` audits `host.offline`.
- Jobs: `claimJobsForHost` (`FOR UPDATE SKIP LOCKED`, marks running), `updateJobFromHost` (idempotent once terminal; uses `result.externalRef` for create_vm, `result.sizeBytes`/`offsite` for backup; reverts the spec on a failed resize; deletes the row on a successful delete).
- **Periodic maintenance hooks** (please call from the sweeper): `machines.requeueStaleJobs(db, ms)`, `machines.purgeScheduledDeletions(db)` (offboarding `delete_30d` grace period), `auth.purgeExpired(db)` (sessions, codes, challenges, rate-limit windows).
- NOTIFY channels: `pc_jobs` (hostId), `pc_agents` (JSON `{ orgId, agentId?, change }`), `pc_view_requests` (JSON `{ id, machineId, ownerUserId }`), `pc_sessions` (JSON on offboard / sign-out-everywhere).
- MCP: `agents.authenticateAgent` (prefix `pc_live_`; `status: 'stopped'` while the org-wide stop is on), `agents.authorizeAction(agentCtx, { tool, path?, url?, app? })` (always audits `agent.action` ok/blocked). Pure helpers exported: `decideAction`, `pathAllowed`, `urlAllowed`, `normalizeAgentPath`, `TOOL_KIND`, `DEFAULT_SCOPES`.
- Desktop: guacamole-lite token = `base64(JSON{iv,value})`, AES-256-CBC, key `desktopTokenKey()` (from `DESKTOP_TOKEN_KEY`; deterministic dev key outside production). Payload `DesktopTokenPayload { connection{type,settings}, machineId, hostId, userId, orgId, mode, viewRequestId, exp(ms), jti }`; non-ASCII is `\u`-escaped. `decryptDesktopToken` exported.

### Web notes (REST)
- All SPEC §7 routes, plus additive: `POST /members/resend {email}`, `GET /members/:id/offboard` (preview), `GET|DELETE /members/:id/sessions` (devices / sign out everywhere), `POST /members/:id/reset-login`, `GET /invites/:token` (public preview), `GET /view-requests/:id`, `GET /machines/:id/access`, `GET /org/policies`, `POST /org/transfer {userId}`.
- Array endpoints return `{ items }`; paged lists `{ items, nextCursor, total }` (+ `counts` for machines); void mutations `{ ok: true }`; creations **201**. `POST /members/invite` accepts `emails` as an array or one string separated by commas/semicolons/new lines.
- `GET /me` → `{ user, session{orgId,mfaPassed,expiresAt}, mfa{totp,passkeys,recoveryCodesLeft}, orgs[], org: OrgDto|null, role, pendingViewRequests[] }` (works pre-MFA; 401 when signed out).
- Cookie `pc_session`: HttpOnly, SameSite=Lax, Path=/, Max-Age 24 h, Secure in production / https APP_URL. Set by `/auth/verify` and `/auth/passkey/login/verify`; cleared by `/auth/logout` and when a protected route sees a dead session. The token never appears in JSON.
- CSRF: every non-GET (public routes included) needs `Origin` == APP_URL origin (or `EXTRA_ORIGINS`, comma-separated) → else `403 details.reason='csrf'`. `429` carries `Retry-After`.
- Errors: `{ error: { code, message, details } }`; Zod issues in `details.issues[{path,code,message}]`; stable `details.reason` strings (`code_invalid`, `code_expired`, `code_attempts`, `totp_enabled`, `invite_used`, `invite_expired`, `invite_email_mismatch`, `machine_<status>`, `agent_has_machine`, `no_consent_needed`, `request_<status>`, `host_has_machines`, `physical`, `not_shared`, `already_offboarded`, `reactivate_window_expired`, `multi_org_user`, `csrf`, …).
- `lib/session.ts`: `getCtx()`, `getOptionalCtx()`, `getOperatorCtx()`, `getWhoAmI()`, `getSessionToken()` (React `cache`d).
- `/org/overview` and `/members` are staff-only (owner/admin/support); members use `/me`, `/machines`, `/agents`, `/view-requests/pending`.

## Contract changes (all additive)
- Auth: `verifyEmailCode` input `locale?`; `whoami`, `operatorCtxFromSession`, `purgeExpired`; type `WhoAmI`.
- Orgs: `transferOwnership(ctx, toUserId)`.
- Members: `listMembers` q `groupId?`; `offboardPreview`, `previewInvite` (type `InvitePreview`), `listSessions` (type `SessionDto`), `signOutEverywhere`, `resetLogin`; `MemberDto.joinedAt?`.
- Machines: `listMachines` q `ownerUserId?`; `addPhysical` input `location?`; `listJobs` q `status?`; `listBackups` item `finishedAt?`; `getViewRequest`, `getAccess`, `requeueStaleJobs`, `purgeScheduledDeletions`.
- Agents: `listAgents` q `ownerUserId?`; `createAgent` input `size?`, `task?`; `listForMachine`; `AgentDto.tokenCreatedAt?`.
- Audit: `record` `orgId?`; `list` q `actorType` adds `'host'`, `action?` (exact or prefix ending in `.`), `result?`.
- DTOs: `HostDto.ip?`, `ViewRequestDto.machineName?`. `db.ts`: `setDb()`; int8 → JS number when safe. Exports: `migrationsDir()`, `env`, `desktopTokenKey`, scope helpers, `fold`.

## Schema (migrations 0000 custom, 0001 generated, 0002 custom, 0003 generated + hand-written)
- `pc_fold(text)` IMMUTABLE (NFC + Vietnamese/Latin diacritics → ASCII, lower) backing generated `search` columns on orgs, users, hosts, machines, ai_agents, audit_events; trigram GIN on orgs/users.
- `audit_events_append_only` (UPDATE/DELETE) + `audit_events_no_truncate` triggers (SQLSTATE 42501).
- `pc_semver(text)`; tables `webauthn_challenges`, `rate_limits`; columns `orgs.agents_halted_at`, `memberships.offboarded_at/offboard`, `totp_secrets.last_step`, `machines.meta/delete_after`, `ai_agents.token_created_at/pre_stop_status`; keyset indexes `(org_id, created_at, id)` on machines/hosts/agents/jobs/memberships and `(org_id, at, id)` on audit (+ actor/target indexes), partial `jobs_queued_idx`, `group_members_user_idx`; hosts `fillfactor=70` + `hosts_status_idx` (0003).

## Security summary
Tenancy on every query (cross-org ids → NOT_FOUND, covered by `test/tenancy.test.ts`), RBAC per SPEC §5, audit in the same transaction as each mutation (incl. `auth.signup/login/mfa_enrol/switch_org/logout`), sha256-only storage of session/host/agent tokens, salted-hash email codes compared in constant time, recovery codes compared in constant time, TOTP replay protection (`last_step`), MFA-gated enrolment of additional factors, rate limits (email codes 5/15 min/email + 30/15 min/ip, verify 60/15 min/ip, MFA 10/15 min/user, passkey options/verify, host registration 20/15 min/ip, invite resend 5/h) applied outside transactions so failed attempts still count, CSRF origin check, path traversal / ADS / 8.3 / UNC protection and wildcard-subdomain-only URL allowlist for agents, no request bodies or secrets in logs.

## Scale check (`npx tsx packages/core/scripts/scale-check.ts`)
Throw-away DB with 3,000 orgs / 10,000 users / 4,200 hosts / 13,000 machines / 1,800 agents / 20,000 jobs / 500,000 audit rows (40,000 in the largest org), on the shared 2-vCPU box (p50 / p95 ms):
ctxFromSession 0.8/5 · overview big org 4.5/10 · machines list 1.6/9 · machines search 9/16 · members list 3.3/6.5 · hosts 1.5/2.6 · agents 2.8/10 · audit page 1 (40k org) 13/15, page 2 11/17, text search 20/45, by actor 2.7/3.5, by target 0.7/1.9 · jobs 1.4/4 · ops stats 3.4/4.7 · ops orgs 3/10, filter issue 3.7/4.7, old_agent 13/14 · heartbeats ×4,200 in one UPDATE 55/86 · offline sweep 1.8/2.1 · claim jobs 0.6/1.2 · power (tx + audit) 2.3/6.

## Known gaps / honest notes
- SSO is not implemented (`overview.setup.ssoConnected` is always false); `login.sms` is a stored flag only (no SMS factor).
- `usage.failoverHours` is always 0 (no failover tracking in the data model).
- Symlinks cannot be resolved by core (paths live on the VM): core normalises lexically and rejects `..`, ADS, 8.3 short names, UNC/device paths; the host agent must re-check after `realpath`.
- Policies `session.from` (office/VPN), `idleLockMinutes`, `ai.keepOn`, `ai.recordDays` are stored and returned but enforced by the client/gateway, not by core.
- TOTP secrets are stored in clear in `totp_secrets` (no KMS in this deployment); every other secret is hashed.
- Outbox is the mail queue; no SMTP relay worker is part of core.
- `offboard` with `transfer` moves machines permanently (reactivate does not move them back); `delete_30d` relies on `machines.purgeScheduledDeletions` being called periodically.
- `apps/web/vitest.config.ts` prints a harmless "ESM syntax in a file loaded as CommonJS" notice because `apps/web/package.json` has no `"type": "module"` (owned by web).

## Security & identity additions (security engineer — details in `security.md`)
All additive; existing callers keep working (new options are opt-in, new fields optional).
- **Env:** `DATA_ENC_KEY` (64 hex, required in production), `DATA_ENC_KEY_ID` (`v1`), `DATA_ENC_PREVIOUS_KEYS`,
  `SMTP_URL`, `SMTP_ALLOW_PLAINTEXT`, `SSO_ALLOW_PRIVATE_NETWORKS` (+ existing `MAIL_FROM`).
- **Migration `0004_security_identity`:** tables `sso_connections`, `sso_domains`, `sso_states`, `scim_tokens`,
  `org_secrets`; columns `sessions.auth_method/pinned_org_id/rotate_required`, `memberships.scim_external_id/provisioned_by`,
  `outbox.html/attempts/next_attempt_at/last_error/failed_at` (+ partial pending index). `npm run migrate` also runs
  `reencryptSecrets` (TOTP seeds are now encrypted at rest).
- **Contracts:** `Ctx.network?`, `Ctx.sessionRotationDue?`; `OrgPolicies.session.officeCidrs: string[]`,
  `backup.s3.secretKeySet?` / write-only `secretAccessKey?`; `WhoAmI.session.authMethod?/pinnedOrgId?`;
  `AuthService`: `{ rotate?: true }` option on `confirmTotp | verifyTotp | useRecoveryCode | passkeyRegistrationVerify |
  switchOrg` (returns `sessionToken`), `rotateSession`, `rotateSessionIfDue`, `logoutEverywhere`;
  `HostService.updateCapacity(db, hostId, { cpuCores, ramMb, diskGb, diskUsedGb, os?, agentVersion? }) → { changed }`;
  types `SsoService`, `SsoConnectionDto`, `SsoDomainDto`, `SsoConnectionInput`, `SsoTestResult`, `SsoLoginResult`,
  `ScimConfigDto`, `RotateOpts`.
- **Exports:** `sso`, `scim` (+ `ScimError`, `SCIM`, `scimBaseUrl`), `deliverOutbox`, `createSmtpTransport`,
  `mailRetryDelaySec`, `MAIL`, `assertSecurityConfig`, `reencryptSecrets`, `get|set|deleteOrgSecret`, `ORG_SECRET`,
  `encryptSecret`, `decryptSecret`, `isEncrypted`, `SECRET_CONTEXT`, `ipInCidrs`, `normalizeCidr`, `parseCidr`, `parseIp`,
  `isPrivateIp`, `normalizeCidrList`, `safeEqual`, `setTxtResolver`, `resetOidcCaches`; testing: `startFakeOidc`.
- **Routes:** `GET|POST /org/sso`, `PATCH|DELETE /org/sso/:id`, `POST /org/sso/:id/test`, `POST /org/sso/:id/verify-domain`,
  `POST /auth/sso/discover`, `GET /auth/sso/start`, `GET /auth/sso/callback`, `GET|POST|DELETE /org/scim`,
  `POST /org/scim/rotate`, `/scim/v2/Users[/:id]`, `/scim/v2/ServiceProviderConfig|Schemas|ResourceTypes`,
  `POST /auth/logout-all`, `GET /org/network`. Changed: MFA routes + `/orgs/switch` set a rotated cookie; every
  `ctx` route rotates the cookie after a role change; `/me` adds `network`, `session.authMethod/pinnedOrgId`.
- **Behaviour:** desktops only from `session.officeCidrs` when `session.from` ≠ anywhere (`POLICY reason=network`);
  `machines.requestView` emails the machine owner; `hosts.markStaleHostsOffline` emails owners/admins (≤ 1 per host
  per 6 h); `overview.setup.ssoConnected` is real. Resolved known gaps: SSO, TOTP plaintext, SMTP relay,
  `session.from` enforcement.
