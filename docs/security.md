# Security model

Every control below is enforced in `packages/core` (so the web API, the gateway and tests share one implementation) and covered by automated tests.

## Identity and sessions
- **Two factors are mandatory for everyone**, owners included. First factor: email code (6 digits, 10 min, 5 attempts, 5 codes per 15 min per address), passkey (WebAuthn), or OpenID Connect SSO (Google Workspace, Microsoft Entra ID, any OIDC provider; authorization code + PKCE S256 + state + nonce, ID-token signature/issuer/audience/expiry/nonce/domain checks). Second factor: TOTP, passkey, or a single-use recovery code.
- Session cookie `pc_session`: 32 random bytes, `HttpOnly`, `SameSite=Lax`, `Secure` in production; only `sha256(token)` is stored. The session id is replaced after MFA, org switch, role change and ownership transfer. "Sign out everywhere" exists for users and admins.
- The web app caches a session's resolved context (user, org, role) for at most 5 seconds. Any change to the session, membership, user or org clears it at once in the same process and, through `NOTIFY pc_ctx`, in every other process; if that listener is down, the cache is bypassed. Pre-MFA sessions and failures are never cached.
- **SCIM 2.0** (`/api/v1/scim/v2`) creates, updates and offboards members from the company directory; token shown once, stored hashed, requires an enabled SSO connection.
- CSRF: every non-GET request must carry an `Origin` equal to `APP_URL` (plus explicit `EXTRA_ORIGINS`). A test walks every route file to enforce it.
- Token and code comparisons are constant-time; a source scan test fails on `===` comparisons of hashes or tokens.

## Tenancy and authorisation
- Every tenant query filters by `org_id`; ids from another organisation return `NOT_FOUND` (no id probing). A dedicated cross-tenant test suite exercises every service.
- Roles: owner, admin, support, member (matrix in `SPEC.md` §5). Platform operators see fleet counts only — never screens, files or member details.

## Consent for screens
- Nobody views an employee's machine without that employee accepting a request on their own machine (view or control, 5-minute expiry). The viewed person sees a banner for the whole session and can end it. Shared and AI-agent machines are viewable by staff and audited.
- Desktop tokens are AES-256-CBC, valid 60 s, single use, and carry the session policies (clipboard in/out, file transfer, printing, watermark). Office-network policies (`officeCidrs`, IPv4/IPv6) block desktop grants from outside.

## AI agents (least agency)
- Each agent has its own identity and token (hashed), a responsible human, and scopes: allowed folders (read/write), web allowlist, screen, shell on/off, hours. `screen` and `shell` reach whatever the computer's account can reach; the folder and web lists bound the other tools. Deleting always means moving to the trash.
- Paths are normalised before checks (`..`, alternate data streams, 8.3 names, UNC shares); the host agent re-checks with `realpath` inside a per-machine sandbox. Every decision is audited `ok` or `blocked`.
- Humans can watch live, pause, take control, stop one agent, or stop all agents in the organisation instantly.

## Data protection
- Secrets that must be reversible (TOTP secrets, SSO client secrets, PKCE verifiers, passwords of created computers and of file backups) are encrypted with AES-256-GCM envelopes bound to their row, keyed by `DATA_ENC_KEY` with key-id rotation (`DATA_ENC_PREVIOUS_KEYS`). Production refuses to start without the key.
- Everything else sensitive (session tokens, host and agent tokens, email codes, recovery codes, SCIM tokens) is stored as SHA-256 hashes.
- Customer files, machine disks and their backups stay on the customer's servers and storage.

## Audit
- `audit_events` is append-only: database triggers reject `UPDATE`, `DELETE` and `TRUNCATE`. Every mutation writes its event in the same transaction, separating people, AI agents, hosts and the system. Retained one year; CSV export.

## Transport and infrastructure
- Hosts connect outbound only (TLS WebSocket); no inbound ports on customer networks, for screens too. A relay id is random, single use, valid for seconds and only for the host it was issued to; the listener guacd connects to accepts guacd's address only.
- Passwords typed to open a screen are held in memory for that connection, never stored or logged. A computer created from a template has a random password that no person knows; it never reaches the browser.
- With several gateways, they trust each other's private network: ports 80 and 4000 of the servers must be closed to everyone but them and the load balancer.
- Every right to an open screen is revocable at once: sign-out, offboarding, role change, consent ended, computer reassigned or company closed end the tunnel (instant notice, plus a check every 60 s). Host tokens are validated at upgrade; malformed messages close the socket (4400); failed token attempts are rate-limited per IP.
- Security headers and a Content-Security-Policy are set by the web app; `X-Powered-By` is disabled; logs redact tokens.

## Computers on an Ubuntu server

They are Linux system containers (Incus, LXC). NIST SP 800-190, *Application Container Security Guide*, is the yardstick; it is
guidance, not a certificate.

- **Separate administrators.** Every computer has a range of user ids of its own: root inside it is an ordinary, unknown user on
  the server and in every other computer. Privileged containers, nesting and anything of the server's (folders, devices) are
  refused by the Incus project itself.
- **The agent is not root.** `pc-host` has a certificate for that one project, over loopback. Whoever took it over could harm the
  computers on that server but not become its administrator.
- **Fixed shares.** Processor, memory, number of processes, and disk space that is set aside in advance.
- **Network.** Computers reach the internet and the server's name and address service. They do not reach each other, other
  services of the server or the provider's metadata address (169.254.169.254), and nobody outside reaches them. An address or
  hardware address that is not their own is dropped.
- **A server for this alone.** The installer refuses one that runs Docker or the Private Compute website, unless it is told
  `--beside`. Then the computers also share the kernel with that other work: they may reach the internet only, never the
  containers, their published ports or any private network, and they get fixed, smaller shares.
- **Known software.** The template is made from Ubuntu's signed packages and Google's Chrome package, and updates itself.
- **What remains:** the computers share the server's kernel. A serious flaw in it could let someone out of their computer. So one
  server is for one company; where that is not enough, use virtual computers (Proxmox VE, Hyper-V).

## Known limits
- The RDP certificate of a computer is not pinned: the leg between the agent and a virtual machine inside the customer's network trusts that network (for an office PC the leg is loopback).
- The Windows installer is unsigned until you build it with your own code-signing certificate; host agents do not update themselves.
- SSO is OIDC only (no SAML) and there is no "require SSO" switch yet; email-code sign-in still works (with MFA) in SSO organisations.
- Real Google/Microsoft tenants, real DNS TXT verification and real hypervisors were not reachable in the build environment; they are covered by protocol-faithful fakes (see `docs/testing.md`).
- Mail delivery is at-least-once. Desktop tokens are not bound to the client IP (they are single use and expire in 60 s).
