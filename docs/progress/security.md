# Security & identity — progress / final report

Owner: security & identity engineer (`packages/core/**`, `apps/web/app/api/**`, `apps/web/lib/api.ts`,
`apps/web/lib/session.ts`, this file). Builds on the core engineer's work (see `core.md`).

## Status — all six items DONE and green

| #   | Item                                                                                 | Where                                                                                     | Tests                                                           |
| --- | ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| 1   | Encryption at rest (AES-256-GCM envelope, key ids, rotation, lazy + batch migration) | `core/src/lib/secret-box.ts`, `services/security.ts`, `migrate.ts`                        | `core/test/secret-box.test.ts`                                  |
| 2   | Enterprise SSO (OIDC: Google, Microsoft Entra ID, generic)                           | `core/src/lib/oidc.ts`, `services/sso.ts`, routes `org/sso/**`, `auth/sso/**`             | `core/test/sso.test.ts`, `web …/__tests__/sso-routes.test.ts`   |
| 3   | SCIM 2.0 directory sync                                                              | `core/src/services/scim.ts`, routes `org/scim/**`, `scim/v2/**`, `lib/api.ts#scimHandler` | `core/test/scim.test.ts`, `web …/__tests__/scim-routes.test.ts` |
| 4   | Email delivery (SMTP relay worker + bilingual templates)                             | `core/src/services/mailer.ts`, `lib/mail.ts`                                              | `core/test/mailer.test.ts` (real `smtp-server`)                 |
| 5   | Network policy (`session.officeCidrs`, IPv4 + IPv6)                                  | `core/src/lib/cidr.ts`, `lib/policies.ts`, `machines.grantDesktop`, `auth.ctxFromSession` | `core/test/network-policy.test.ts`, web `security.test.ts`      |
| 6   | Security regression suite                                                            | —                                                                                         | `core/test/session-security.test.ts`, web `security.test.ts`    |
| +   | `hosts.updateCapacity` (coordinator request)                                         | `core/src/services/hosts.ts`                                                              | `core/test/session-security.test.ts`                            |

**Tests:** `npm test -w @pc/core` → **18 files, 189 tests** (130 before) · `npm test -w @pc/web` → **7 files, 45 tests**
(27 before) · `npm test -w @pc/gateway` still green (51) · `tsc --noEmit` clean for core, the whole web app and the
gateway · `biome check` clean on every file I own. Migration `0004_security_identity` applied to
`postgres://pc@127.0.0.1:54329/pc`; the 8 demo TOTP seeds there are now encrypted.

## Environment variables (new)

| Variable                     | Default                                             | Notes                                                                                                                                                                                                                                                   |
| ---------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATA_ENC_KEY`               | dev key (public, loud warning)                      | 64 hex chars (`openssl rand -hex 32`). **Required in production** — the API answers 503 and `assertSecurityConfig()` throws without it. A production build whose `APP_URL` is loopback (local smoke/load tests) may still use dev keys, with a warning. |
| `DATA_ENC_KEY_ID`            | `v1`                                                | Id written as the ciphertext prefix (`v1:…`).                                                                                                                                                                                                           |
| `DATA_ENC_PREVIOUS_KEYS`     | —                                                   | `v1:<hex>,v2:<hex>` decrypt-only keys during rotation.                                                                                                                                                                                                  |
| `SMTP_URL`                   | —                                                   | `smtp://user:pass@host:587` (STARTTLS) or `smtps://…:465`. Production requires STARTTLS on `smtp://` unless `SMTP_ALLOW_PLAINTEXT=1` (local relay).                                                                                                     |
| `MAIL_FROM`                  | `Private Compute <no-reply@privatecompute.example>` | existing; also used for the Message-ID domain.                                                                                                                                                                                                          |
| `SSO_ALLOW_PRIVATE_NETWORKS` | —                                                   | `1` lets production reach an identity provider on a private address (on-prem Keycloak over https).                                                                                                                                                      |

Key rotation: generate a new key, set `DATA_ENC_KEY=<new>` `DATA_ENC_KEY_ID=v2` `DATA_ENC_PREVIOUS_KEYS=v1:<old>`,
deploy, run `npm run migrate -w @pc/core` (it calls `reencryptSecrets`), then drop the old key.

## 1. Encryption at rest

- Format `<keyId>:<base64url(format | kekIv | kekTag | wrappedDEK | iv | tag | ciphertext)>`: a fresh 256-bit data key
  per value (AES-256-GCM, AAD = `pc:data:<keyId>:<context>`) wrapped by the master key (AES-256-GCM, AAD = key id).
  Contexts (`SECRET_CONTEXT`) bind ciphertext to its row: `totp:<userId>`, `sso_client_secret:<connectionId>`,
  `sso_pkce:<stateId>`, `org_secret:<orgId>:<name>` — a value copied onto another row does not decrypt.
- Encrypted: TOTP seeds, SSO client secrets, SSO PKCE verifiers, S3 secret access key (`org_secrets`, write-only via
  `PATCH /org/policies` `backup.s3.secretAccessKey`; policies expose `backup.s3.secretKeySet`; `getOrgSecret()` for the
  future offsite worker). Hashed (unchanged): sessions, host/agent/SCIM tokens, codes, SSO state/nonce.
- Migration: plaintext TOTP rows are re-encrypted lazily on first read and in bulk by `reencryptSecrets(db)` (run by
  `npm run migrate`); rows under previous key ids are re-wrapped the same way. Compare-and-set updates, idempotent,
  undecryptable rows are counted (`failed`) and left untouched. Outside real production, values written with the dev
  key stay readable after a key is configured (and get re-wrapped).
- Errors never contain key material, plaintext or ciphertext (`SecretDecryptError(format|unknown_key|auth)`); an
  undecryptable TOTP seed returns `INTERNAL reason=secret_key_mismatch` and logs only the user id.

## 2. SSO (OpenID Connect)

- Connections per org: provider `google` (issuer fixed), `microsoft` (tenant GUID required → issuer
  `https://login.microsoftonline.com/<tenant>/v2.0`, `tid` checked), `oidc` (https issuer; http only for loopback outside
  production). `allowedDomains` (IDN-normalised, consumer domains such as gmail.com refused), `enabled` (default
  **false** — the UI should send `enabled: true` after a successful test, or right away), `jitProvision`.
- Domain verification: each claimed domain gets a TXT challenge `_pc-verification.<domain>` =
  `private-compute-verification=<token>` (`SsoConnectionDto.domains[]`). One org per verified domain (unique index).
- Login security model:
  - Authorization code + PKCE S256 + state + nonce; state and nonce stored as sha256, PKCE verifier encrypted, 10 min,
    single use (row deleted on first callback), bound to the starting browser by the HttpOnly cookie
    `pc_sso_state` (Path `/api/v1/auth/sso`, SameSite=Lax) → login-CSRF / code-injection protection.
  - ID token: JWKS signature (asymmetric algs only; unknown `kid` → one JWKS refresh per 30 s), `iss`, `aud` (+ `azp`
    when several audiences), `exp`/`iat` (60 s leeway, max age 15 min), nonce, `email_verified` (Microsoft: verified
    `email` via `xms_edov`, else the admin-managed UPN `preferred_username`), allowed domain.
  - SSO is only the **first factor**: the session is pre-MFA (15 min) and the existing MFA step follows.
  - The session is **pinned** to the connection's org (`sessions.pinned_org_id`): `switchOrg`, `POST /orgs` and
    `POST /invites/accept` for other orgs answer `403 reason=sso_session_pinned`; `/me` lists only that org.
  - Who may sign in: existing active members always; a pending invitation is accepted and unknown people are created
    (`jitProvision`, role member, `provisioned_by='sso_jit'`) **only for DNS-verified domains**. Suspended → refused.
  - SSRF: production fetches only https on public addresses (DNS checked), no redirects, 8 s timeout, 512 KiB cap.
- Audit: `auth.sso_login` ok/failed (`meta.reason`), `sso.create|update|delete|test|domain_verify`, `member.join`
  `meta.via = sso | sso_jit`. `overview.setup.ssoConnected` = an enabled connection exists.
- Failure reasons (redirect `…/login?sso_error=<reason>`; also `error.details.reason`): `sso_connection_unavailable`,
  `sso_provider_unreachable`, `sso_unreachable`, `sso_insecure_url`, `sso_private_network`, `sso_invalid_url`,
  `sso_invalid_response`, `sso_response_too_large`, `sso_discovery_failed`, `sso_invalid_discovery`, `sso_issuer_mismatch`,
  `sso_state_missing`, `sso_state_invalid`, `sso_browser_mismatch`, `sso_denied`, `sso_provider_error`,
  `sso_code_missing`, `sso_token_exchange_failed`, `sso_id_token_invalid`, `sso_token_expired`, `sso_audience_mismatch`,
  `sso_nonce_mismatch`, `sso_jwks_failed`, `sso_email_missing`, `sso_email_unverified`, `sso_domain_not_allowed`,
  `sso_not_a_member`, `sso_invite_pending`, `sso_account_suspended`. Admin errors: `public_email_domain`,
  `invalid_domain`, `tenant_required`, `too_many`, `dns_record_missing` (+ `txtName`, `txtValue`),
  `domain_verified_elsewhere`.

## 3. SCIM 2.0

- Admin: `GET /api/v1/org/scim` → `ScimConfigDto { enabled, baseUrl, tokenHint, createdAt, lastUsedAt, ssoReady }`,
  `POST` → `201 { token, config }` (token shown once; when already on it rotates), `POST /org/scim/rotate`, `DELETE`.
  Requires an enabled SSO connection (`409 reason=sso_required`, as the design says); deleting the last enabled SSO
  connection switches SCIM off.
- Protocol (`Authorization: Bearer pc_scim_…`, `application/scim+json`, RFC 7644 errors, 1,200 req/min/org):
  `GET /Users?filter=userName eq "…"` (also `externalId`, `emails[.value]`, `id`; `startIndex`, `count` ≤ 200),
  `POST /Users` (active member without invite, `provisioned_by='scim'`; 409 `uniqueness`), `GET|PUT|PATCH|DELETE
  /Users/:id`, `GET /ServiceProviderConfig|/Schemas|/ResourceTypes`. PATCH handles Okta (`value: {active:false}`) and
  Entra (`path: "active", value: "False"`) shapes. `active=false` / DELETE → offboard `keep_off` (sessions ended,
  machines stopped, reversible); `active=true` → reopen. `userName` is immutable (400 `mutability`); display names
  change only for people who belong to this org alone; the owner cannot be deactivated (403).
- Audit with actor `system` "Directory sync (SCIM)": `member.join` / `member.offboard` / `member.reactivate` /
  `member.update` (`meta.via='scim'`), `scim.enable|rotate|disable`.

## 4. Email delivery — note for the gateway engineer

```ts
import { createSmtpTransport, deliverOutbox } from '@pc/core';
const transport = process.env.SMTP_URL ? await createSmtpTransport() : null; // once at boot
// in the sweeper (every 5–10 s, any number of replicas):
if (transport) await deliverOutbox(db, transport); // → { claimed, sent, retried, failed }
```

- Rows are claimed with `FOR UPDATE SKIP LOCKED` + a 5-min lease in one statement (safe across replicas), sent with
  `Message-ID: <outbox-id@MAIL_FROM-domain>`, `Auto-Submitted: auto-generated`; 4xx/network errors retry with
  exponential backoff (30 s … 6 h, jitter), 5xx or 8 attempts → `failed_at` (dead letter, `last_error`). Bodies of
  `email_code` and `invite` mails are redacted after delivery. `auth.purgeExpired` deletes sent/failed rows after 30 days.
- Templates (`MAIL.emailCode | invite | viewRequest | hostOffline`, plain text + HTML, vi/en): login code (recipient
  locale), invite (org locale), view request (machine owner's locale, queued by `machines.requestView`), host offline
  (each owner/admin's locale, queued by `hosts.markStaleHostsOffline`, at most once per host per 6 h).

## 5. Network policy

- `OrgPolicies.session.officeCidrs: string[]` (default `[]`, ≤ 100, IPv4/IPv6 CIDR or single address, canonicalised,
  IPv4-mapped IPv6 handled). `from: 'office' | 'office_vpn'` requires at least one network
  (`400 reason=office_cidrs_required`); bad entries → `400 reason=invalid_cidr details.invalid[{index,value}]`.
- `machines.grantDesktop` refuses desktops from outside the networks for **every role** with
  `403 POLICY details { reason: 'network', from, ip }` and audits `desktop.open` result `blocked`. Nothing else is
  restricted, so owners/admins can always reach settings to fix the policy.
- `auth.ctxFromSession` sets `ctx.network = { from, allowed }`; `/api/v1/me` returns it as `network`;
  `GET /api/v1/org/network` (owner/admin) → `{ ip, from, officeCidrs, inOffice, desktopAllowed }` for an
  "Add my current network" button. The client IP is the right-most `X-Forwarded-For` hop (our proxy).

## 6. Session security

- MFA completion rotates the session id (`confirmTotp | verifyTotp | useRecoveryCode | passkeyRegistrationVerify`
  with `{ rotate: true }`, used by the routes, which set the new cookie). `POST /orgs/switch` rotates too.
- Privilege change (role change, ownership transfer) flags the person's sessions (`rotate_required`); the next API
  call in `handler()` rotates (`auth.rotateSessionIfDue`, one winner under concurrency) and sets the new cookie; the old
  id keeps working for 60 s so parallel requests do not fail. Privileges are read from the DB, or in the web app from a ≤ 5 s session cache that every change to sessions, memberships, users (name/operator) and orgs (deletion/network policy) invalidates immediately in the same process and via `NOTIFY pc_ctx` in the others (details: `docs/progress/perf.md`, "Session cache: security semantics").
- `POST /api/v1/auth/logout-all` (+ `auth.logoutEverywhere`) ends every session of the user in every org.
- Regression tests: cookie flags (HttpOnly, SameSite=Lax, Path, Max-Age, Secure on https/production), token never in
  JSON, CSRF on **every** non-GET route (walks all route files; SCIM = bearer only), auth on every GET route (public
  allow-list), rate limits (SSO discovery, code verify per IP, 2nd factor per user, SCIM per org), expiry, rotation,
  logout-everywhere, `safeEqual` + a source scan forbidding `===` on hashes/tokens/secrets.

## For the web UI engineer

- Login: `POST /api/v1/auth/sso/discover {email}` → show "Continue with {name}" when `sso: true`; navigate with
  `location.assign('/api/v1/auth/sso/start?connection=<id>&locale=<vi|en>&email=<email>')` — **not** a `<form>` (CSP
  `form-action 'self'` blocks cross-origin redirects after a form submit). After the IdP the browser lands on
  `/{locale}/login?mfa=1&next=…` (verify) or `?mfa=setup&next=…` (first factor setup); errors on
  `/{locale}/login?sso_error=<reason>` (list above → i18n keys).
- Settings → Security: `GET|POST /api/v1/org/sso`, `PATCH|DELETE /api/v1/org/sso/:id`, `POST …/:id/test`,
  `POST …/:id/verify-domain {domain}`; show `redirectUri` to copy into the IdP and `domains[].txtName/txtValue`.
  Directory sync: `GET|POST|DELETE /api/v1/org/scim`, `POST /api/v1/org/scim/rotate` (show token once + `baseUrl`).
- Settings → Session: `session.officeCidrs` in `PATCH /org/policies`, `GET /api/v1/org/network`.
- Backups → S3: send `backup.s3.secretAccessKey` (write-only), read `backup.s3.secretKeySet`.
- `/me`: `network.allowed === false` → explain that computers open only from the office network; POLICY
  `reason=network` on `POST /machines/:id/desktop`.
- New audit actions to label: `auth.sso_login`, `auth.logout_all`, `sso.create|update|delete|test|domain_verify`,
  `scim.enable|rotate|disable`, `host.capacity_change`; `member.join` has `meta.via` (`invite|sso|sso_jit|scim`).
- Add `apps/web/instrumentation.ts` with `export async function register() { if (process.env.NEXT_RUNTIME === 'nodejs')
  (await import('@pc/core')).assertSecurityConfig(); }` so production refuses to _start_ without keys (the API already
  refuses to serve). Consider adding `nodemailer` to `serverExternalPackages` (it is imported lazily and only by
  `createSmtpTransport`, so the web bundle normally never loads it).

## For the gateway engineer

- Call `hosts.updateCapacity(db, hostId, { cpuCores, ramMb, diskGb, diskUsedGb, os?, agentVersion? })` on every
  `hello` → `{ changed: string[] }`; audits `host.capacity_change` (`meta.changes{field:{from,to}}`, result `warn`
  when RAM drops below what machines use) only when cpu/ram/disk size/os/agent version change.
- `deliverOutbox` snippet above; call `assertSecurityConfig()` at boot; document the new env vars in `.env.example` /
  compose (`DATA_ENC_KEY` must be identical for web and any process that reads secrets).

## Known limits / honest notes

- OIDC only — SAML (mentioned in the design for Entra/other IdPs) is not implemented. No "require SSO" policy yet:
  email-code login keeps working for members of SSO orgs (they still need MFA).
- Google and Microsoft are exercised through the same code path as generic OIDC against an in-process fake provider
  (`startFakeOidc` in `@pc/core/testing`) plus unit tests of the provider claim rules; no real IdP is reachable here.
- DNS TXT verification uses the system resolver in production and an injected resolver in tests.
- SCIM: Users only (no Groups / roles / bulk / sort / ETag); SCIM-created members get no welcome email.
- Discovery reveals the display name of the org that claims an email domain (needed for the "Continue with" button).
- SSRF guard resolves DNS before fetching (a DNS-rebinding window remains); `SSO_ALLOW_PRIVATE_NETWORKS` disables it.
- Lazy rotation happens on API calls (server components cannot set cookies); desktop grant tokens are not IP-bound
  and the gateway tunnel does not re-check the network policy (tokens live 60 s and are single use).
- Mail delivery is at-least-once (crash between SMTP acceptance and `sent_at` → resend; Message-ID allows dedupe).
- I updated two lines of `apps/web/test/api/auth.test.ts` (core engineer's test) so it follows the rotated cookie after
  MFA — the old cookie is now intentionally dead.
