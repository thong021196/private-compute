# Testing

[Tóm tắt tiếng Việt](#tóm-tắt-tiếng-việt) · Last full run: 26 December 2026, on the final build.

## How to run

```sh
npm run db:start                 # PostgreSQL 16 on 127.0.0.1:54329 (tests create throw-away databases)
bash scripts/ci.sh               # typecheck · biome lint · unit + integration tests · build
bash scripts/ci.sh --e2e         # + end-to-end suite in real Chrome (tests/e2e/run.sh)
bash scripts/ci.sh --desktop     # + real screens (Linux, root; packages listed in tests/e2e/lab.sh)
bash scripts/ci.sh --scale       # + scale dataset, load tests and gateway WebSocket test
```

## Results

| Check | Command | Result |
| --- | --- | --- |
| Types (strict TypeScript, every workspace) | `npm run typecheck` | **pass** |
| Lint and format (Biome) | `npx biome check .` | **pass** |
| Unit and integration tests | `npm test` | **533 tests in 54 files, all pass** |
| Production build (web, gateway, host agent) | `npm run build` | **pass** |
| End-to-end: every page, EN and VI, 1440 px and 390 px | `tests/e2e/run.sh` | **160 / 160 page loads OK** |
| A new server, one Ubuntu computer and an AI agent, EN and VI | `tests/e2e/internet.mjs` | **all steps pass**, with file backups |
| Real virtual computers from the Ubuntu template, EN and VI | `tests/e2e/pve-lab/run.sh` | **5 / 5 steps pass** |
| An empty VPS shared out among people, EN and VI | `tests/e2e/vps-lab/run.sh` | **10 / 10 steps pass** |
| Two servers behind a load balancer, each switched off in turn | `tests/e2e/cluster/run.sh` | **pass**: computers move in 1–4 s, AI agents work after 4–5 s, open screens are back after 7–8 s |
| End-to-end: interactive flows, EN and VI | `tests/e2e/run.sh` | **23 / 23 flows pass in each language** |
| Lighthouse (mobile preset), landing page EN / VI | Lighthouse 13.9.1 | performance 96 / 95 · accessibility 100 · best practices 100 · SEO 100 |
| Lighthouse (mobile preset), signed-in admin overview EN / VI | Lighthouse 13.9.1 | performance 96–97 / 96 · accessibility 100 · best practices 100 (SEO 63 by design: `noindex`) |
| Load: 10,000 users / 3,000 orgs at peak | `tests/load/open.ts` | **pass** (p95 11 to 129 ms depending on the day, 0 errors; twice the peak overloaded this small machine on 26 December) — see [scale-report.md](scale-report.md) |
| Real screens: isolated site, real guacd + RDP + Chrome | `tests/e2e/desktop.sh` | **11 / 11 steps pass** (with the Windows installer under Wine), and 6 / 6 repeats of the first 9 steps with the CPU saturated |
| Gateway: 1,000 open screens | `npm run scale:screens -w @pc/gateway` | **pass** (0 dropped, key-to-answer p95 39–61 ms, 0.4 CPU core, 202 MB) |
| Gateway: 4,200 host agents | `npm run scale -w @pc/gateway` | **pass** (0 disconnects, lag ≤ 2.6 s, 214 MB) |

The first Lighthouse run of the English overview after a server restart scored 88 for performance (cold caches).
Three repeat runs scored 96, 97 and 96.

### Unit and integration tests by workspace

Tests run against real PostgreSQL. `@pc/core/testing` clones a migrated template database for each test file.

| Workspace | Files | Tests | What they cover |
| --- | --- | --- | --- |
| `packages/core` | 23 | 249 | Every service. Tenant isolation: ids from another org return NOT_FOUND, never FORBIDDEN. The RBAC matrix (SPEC §5). Audit is append-only, enforced by database triggers. Auth: email codes, TOTP replay protection, passkeys, recovery codes, rate limits, session rotation and lifetime, constant-time comparisons. Consent for screen viewing. AI agent scope checks (paths, URLs, tools). SSO (OIDC with PKCE, state, nonce and issuer/audience checks) and SCIM 2.0. Secret encryption and key rotation. Restores and the backup schedule. Mail outbox delivery. Query performance guards. Demo seed. |
| `apps/web` | 9 | 51 | The REST API through the real route handlers: cookie flow sign-up → MFA → org, CSRF origin check, input validation, error mapping, rate limits, passkey routes, and every route group (org and members, machines and hosts, agents, audit and ops, restore) with happy paths plus auth, tenancy and RBAC failures. |
| `apps/gateway` | 9 | 99 | Unit tests (config, desktop tokens). Integration against a fake core and against the real core with PostgreSQL: host registration and rate limits, heartbeats batched into one write, job dispatch by NOTIFY and fallback poll, provisioning end to end on the mock host, offboarding, restores, capacity changes, graceful shutdown and reconnect, MCP tools allowed inside scope and blocked outside it (traversal, sites, shell, paused or stopped agents, all audited), and desktop tokens refused when invalid, expired or replayed. The screen relay with a scripted guacd: consent, revocation, reasons, lost first size, guacd failures, several guacd servers. The Linux installer end to end. File backups with real restic and rclone: a computer can add copies, not read or delete another's. Two gateways and one database: AI calls and screens reach the server through either, and go on when one stops. |
| `apps/host-agent` | 10 | 100 | The `pc-host` CLI, the agent's protocol loop and reconnects, the mock driver (sandbox and path-traversal defence), the Proxmox driver against a fake Proxmox VE API, the Hyper-V driver's generated PowerShell, restores on all three, the Ubuntu server driver against a fake Incus API, and what runs inside an Ubuntu computer: AI actions, scopes on the real file system, file backups, unpacking restored files. |
| `packages/protocol` | 2 | 20 | Host-agent protocol and MCP tool schemas. |
| `packages/i18n` | 1 | 14 | Same keys and placeholders in English and Vietnamese, no empty strings, balanced braces, every core error code translated, plural/select formatting, time zones, number and size formatting, Vietnamese search normalisation. |

### End-to-end suite (`tests/e2e/run.sh`)

The suite builds a clean stack:

- a fresh database with the demo data;
- the production builds of the gateway and the web app (the cluster server);
- the real `pc-host` agent with the mock hypervisor;
- Google Chrome driven by Playwright.

**Pages** (`apps/web/scripts/smoke.mjs`): 40 pages per language are loaded at 1440 px and at 390 px, in Vietnamese
and in English. Each load must return HTTP 200, show no error page, and show no untranslated message key. Uncaught
script errors are also recorded. The pages are the landing page, sign-up, sign-in, every admin page and tab,
the employee portal, the desktop viewer and the operator console.

**Flows** (`apps/web/scripts/flows.mjs`). These 23 flows run in each language:

1. ⌘K finds a machine by its name typed without accents.
2. The connect-server wizard: a real registration code, `pc-host register`, then the wizard advances automatically.
3. The provision wizard: template, server fit, person, review, and the job completes on the mock host.
4. Bulk start and stop, with an Undo toast.
5. Consent: an admin asks to see a screen, the employee accepts on `/me`, and the admin sees it live.
6. Inviting several people at once.
7. Emergency stop of all AI agents, the banner, then resume.
8. Sign-up: email code, TOTP QR code, recovery codes, then the organisation.
9. The offboarding wizard, then Undo.
10. The add-AI-agent wizard with a computer of its own: the token is shown once, then rotated, and scopes are saved.
11. A policy toggle saves.
12. Activity log CSV export.
13. The employee adds an office PC, attaches an AI agent, and sees the viewer states.
14. Passkey sign-up and passkey-only sign-in (WebAuthn virtual authenticator).
15. Recovery codes and devices on `/me`; an admin signs the employee out everywhere.
16. Reset sign-in after a lost phone.
17. Transferring ownership and back.
18. SSO settings: the connect wizard, a failed check explained, turning SSO on, the DNS record, and a SCIM token shown once.
19. Office networks.
20. Restoring a single file from a real mock backup.
21. Restoring a whole machine as a new copy.
22. The AI live view.
23. The installable app (manifest and service worker).

Screenshots of every page and flow step are in `docs/screenshots/`.

The separate SSO script (`apps/web/scripts/sso-e2e.ts`) signs in through an in-process OIDC provider: sign-up with
SSO, first SSO login with MFA set-up, the error path, and an existing account. It passed 4/4 during development and is
not part of `run.sh`.

Every page is also checked for sideways scrolling, at 1440 px and 390 px.

## Real screens (`tests/e2e/desktop.sh`)

A "customer site" is a separate network namespace with a real RDP server (xrdp) that listens on its own loopback. The
centre has real guacd, the production gateway and web app, and **no route to the computer**; the script proves that
before it starts. The agent inside the site can only dial out. Real Chrome then does what people do:

1. Add the office PC with the wizard and a one-time code. It appears by itself.
2. Open it, sign in, type a command that really runs on the computer; resize the window, reopen it at another size.
3. Copy and paste (Vietnamese text), following the company policy. Send a file and find it on the computer.
4. Ask to watch: refused without consent, live picture with it, no typing, out the moment the owner presses End.
5. The PC goes offline (clear message) and comes back to the same open work.
6. Signing out everywhere closes the open screen (tens of milliseconds).
7. A computer with network-level authentication (the Windows default), wrong password first, then the right one.
8. A computer created on a company server (mock hypervisor, real RDP) opens the same way.
9. With `WINDOWS_SETUP=1`: the downloaded Windows installer, its service and its uninstaller, under Wine.

## A new server on the internet (`tests/e2e/internet.mjs`)

`deploy/setup.sh` was run on a clean Ubuntu 24.04 (a systemd container), then used only through its HTTPS address: sign up
with the emailed code, add a second clean Ubuntu with the command on the page, open it, work on it, in EN and VI. Also:
running setup again as an upgrade, a reboot of both machines, backup to an S3 server, restore after wiping the
database and the keys, and the email sent when a backup fails. Not covered: a public domain with a real certificate, a
rented VPS, and the Google Chrome and Node.js downloads (blocked in the test environment; Node.js was provided).

## Real virtual computers (`tests/e2e/pve-lab/run.sh`)

There is no Proxmox VE here, so a small stand-in (`lab.mjs`) carries out the `qm` commands of our installer and the REST calls
of our agent with real QEMU virtual machines and the real QEMU guest agent. On it:

1. `install-host-agent.sh --ubuntu-template` turns an Ubuntu image into the template (with libguestfs, as on a real server).
2. In the web app, an admin connects the server and the template appears by itself.
3. A computer is made for a person, who is told by email. It has its own name, identity, disk size and password.
4. The person opens it in the browser without typing a password.
5. An AI agent gets a computer of its own, sees its screen, writes and reads a large file, and is refused outside its folder.

This found what no fake could: copies without a machine identity got no network address, a computer was called ready before
it had one, and answers over 64 KB were cut off. Not covered: Proxmox VE itself, its storage and permissions; Ubuntu's own
cloud image and Google Chrome (blocked here: an equivalent image was built from Ubuntu's packages); Windows guests.

## A VPS shared out among people (`tests/e2e/vps-lab/run.sh`)

The VPS is a plain Ubuntu 24.04 with Ubuntu's own kernel in QEMU, reached by SSH only, like a rented one; Incus, ZFS and the
containers on it are the real ones. The site runs outside it. In EN and VI, in a real browser:

1. A new company opens **Connect server** and runs the command shown there on the VPS. While the VPS is in use by something
   else (Docker) it is refused, and the code stays good. Afterwards the page moves on by itself.
2. The template appears by itself.
3. A computer is made for a person, who is told by email. The wizard has chosen a size that fits the VPS.
4. The person opens it without a password and works in it; its clock shows the company's time.
5. An AI agent works on the same screen, types Vietnamese, handles a large file and is refused outside its folder.
6. The person's files are backed up to the storage away from the VPS; a deleted one comes back.
7. From inside a computer: the internet works; the computer next to it, the services of the server, the provider's metadata
   address and the internet with somebody else's address do not. Disk, memory and administrator are its own. With the agent's
   certificate nobody gets a privileged or nested container, raw settings or a folder of the server.
8. The VPS restarts: computer, network rules, connection and files are back without anybody doing anything.
9. The size changes while the computer runs; it is turned off, on and deleted.

What this found and no fake could: Chrome would not have started in the computers (Ubuntu's rule for it was missing in them); on
a slow computer accented letters an AI agent typed were lost; computers showed UTC; the first computer from a new template took
longer than one request may. Not covered: a rented VPS, Google Chrome's download (blocked here; Chromium was started by hand
with its sandbox on), ARM servers, many people on one server at the same time.

## Light computers next to other work (`tests/e2e/vps-lab/beside.mjs`)

The same kind of server, made busy first (`busy.sh`): Docker 29 with four services that call each other, ufw closed, 26 GB of disk
left. In VI, in a real browser: the ordinary command is refused, the one with `--beside` works; two light computers are made and
one is opened. After every step the services are the same ones, never restarted, with no failed request between them, and the
firewall rules that were there are unchanged. From a computer: the internet works; the other computer, the containers, their
published ports, SSH and private networks do not. A computer that writes until it is full stops at 4 GB and takes nothing from
the server. Everything comes back after a restart of the server and of Docker. Removal gives back the disk and leaves no process,
package, network or rule.

Tried by hand on the same server: an installation cut short is finished by the same command; removal keeps Incus when the owner has
something of their own in it, and keeps packages they installed in the meantime.

What this found: Incus kept running after its packages were removed, and an empty firewall table stayed. The run was made in parts
with these fixed in between, not once from start to end. The server had less free memory than one this is for, so the memory for
computers was raised by hand to hold two. Not covered: many people at the same time.

**On a real rented server** (28 December 2026, 8 cores, 23 GB of memory, 26 GB of disk left, 14 containers at work): connected
and given two light computers by clicking in the website, both opened in a browser, files separate and still there after
reconnecting. The containers were the same ones before and after, never restarted; the server was not restarted. Connections from one computer to the other's
desktop, to Docker's address and to the server's own addresses were refused; the internet worked. As the server's own address
is closed to them, the computers cannot open websites that run on the same server. Google Chrome is in the template and starts;
browsing with it was not tried, nor was removal, a restart or a full disk on this server. The first installation hung on dead IPv6
addresses of Ubuntu's archive; the installer now gives up on such an address after 10 seconds.

## Two servers (`tests/e2e/cluster/run.sh`)

Two systemd containers installed with `setup.sh --node-address`, one PostgreSQL database and a load balancer that sends every
request to the next server. First everything in `internet.mjs`; then, with a screen open and an AI agent attached, the server
that holds the computer's connection is killed, comes back, and the other one is killed. Not covered: a failing database or
load balancer.

## Emulators and contract tests (no real hardware here)

The build machine has no hypervisor, no Windows and no access to Docker images. Everything that talks to real
infrastructure is tested against faithful fakes. **This is not the same as running on real servers.**

| Real system | How it is tested | Not covered |
| --- | --- | --- |
| **Proxmox VE** | `apps/host-agent/test/fakes/fake-pve.ts` implements every REST endpoint the driver uses: paths, `PVEAPIToken` auth, form-encoded parameters with repeated array keys, `{data}` envelopes, UPID tasks moving from running to stopped, the guest agent, vzdump, storage content, file-restore and qmrestore. | A real Proxmox VE server or cluster, its storage and permissions, Proxmox Backup Server, and Windows guests. |
| **Hyper-V** | The generated PowerShell is asserted line by line. `ConvertTo-Json` outputs captured as fixtures are parsed (`apps/host-agent/test/fixtures/hyperv`). Injection safety is checked with a PowerShell literal tokenizer. | Running on Windows Server, real VHDX operations, and what runs inside a new Windows computer. |
| **Windows PCs** | `PrivateCompute-Setup.exe` runs under Wine: silent install from its file name, the service registers and connects, the screen opens, uninstall leaves nothing. | Real Windows 10/11 Pro: SmartScreen, antivirus, group policies that disable Remote Desktop, sleep. |
| **Identity providers** (Google, Microsoft Entra ID, generic OIDC) | An in-process OIDC provider (`startFakeOidc` in `@pc/core/testing`): discovery, PKCE, ID token signing and claim rules per provider. | Real Google or Microsoft tenants. |
| **SMTP** | The outbox relay is tested with a fake transport: retries, backoff, redaction of codes after delivery. | A real mail server. |
| **Docker / Compose, Windows installer** | Reviewed and syntax-checked. The Linux installer runs end to end in `apps/gateway/test/installer.test.ts` (with `--no-service`). | `docker compose up`, and the `.ps1` installer on Windows. |

**Before going live:** connect one real Proxmox VE server and one Windows Server with Hyper-V through the installers.
Provision, open a desktop, back up and restore once on each, and sign in through your real identity
provider.

---

## Tóm tắt tiếng Việt

- **Kiểm tra kiểu, lint, build:** đạt toàn bộ.
- **Kiểm thử đơn vị và tích hợp:** 533 bài trong 54 tệp, tất cả đạt, chạy trên PostgreSQL thật. Các bài bao phủ cách
  ly giữa các doanh nghiệp, phân quyền, nhật ký không sửa được, đăng nhập hai bước, đồng ý xem màn hình, giới hạn
  quyền AI agent, SSO/SCIM, mã hóa bí mật, sao lưu và khôi phục, và toàn bộ REST API.
- **Kiểm thử đầu-cuối trên Chrome thật:** 160/160 lượt mở trang đạt (40 trang × 2 ngôn ngữ × màn hình máy tính và
  điện thoại). 23/23 luồng thao tác đạt ở cả tiếng Việt và tiếng Anh, từ đăng ký, kết nối máy chủ, cấp máy, đồng ý
  xem màn hình, AI agent, khôi phục, đến SSO.
- **Lighthouse:** trang giới thiệu đạt hiệu năng 95–96, trang tổng quan đạt 96–97. Khả năng truy cập và thực hành
  tốt đều đạt 100.
- **Quy mô:** 10.000 người dùng và 3.000 doanh nghiệp đạt ngưỡng ở giờ cao điểm. 4.200 máy chủ kết nối gateway cùng
  lúc không rớt kết nối nào. Chi tiết trong [scale-report.md](scale-report.md).
- **Màn hình thật:** một "công ty khách" bị cô lập mạng, trung tâm không gọi vào được; guacd thật, RDP thật, Chrome
  thật. Mở máy, gõ, dán, gửi tệp, xem có đồng ý, mất mạng rồi nối lại, đăng xuất thì đóng ngay, đều đạt.
- **Phần chưa thử trên phần cứng thật:** Proxmox VE, Hyper-V, nhà cung cấp đăng nhập thật và Docker được kiểm thử
  bằng trình giả lập đúng giao thức hoặc rà soát; bộ cài Windows chạy bằng Wine. Trước khi đưa vào dùng, cần chạy thử một lần trên một máy
  chủ Proxmox và một máy chủ Windows Hyper-V thật.
- **Máy ảo thật:** không có Proxmox VE ở đây nên dùng bản thay thế nhỏ chạy máy ảo QEMU thật: lệnh tạo mẫu Ubuntu, tạo máy,
  mở máy không cần mật khẩu và AI agent làm việc trên máy riêng đều đạt. Chưa thử với Proxmox VE, Hyper-V và máy ảo Windows thật.
- **Chia một VPS cho nhiều người:** VPS là Ubuntu 24.04 thật chạy trong QEMU, chỉ vào được bằng SSH như VPS đi thuê. Chạy đúng lệnh
  trên trang, cấp máy, mở không cần mật khẩu, AI làm việc, sao lưu ra ngoài VPS và lấy lại file, khởi động lại VPS, đổi cỡ, xoá: đều
  đạt. Máy của người này không vào được máy của người khác hay dịch vụ của VPS. Bản chạy cạnh Docker đã thử
  trên một VPS đi thuê với 2 máy. Chưa thử máy ARM và khi nhiều người cùng dùng một VPS.
- **Hai máy chủ sau bộ cân bằng tải:** tắt đột ngột từng máy, máy tính nối sang máy còn lại sau 1–4 giây, AI làm việc lại sau
  4–5 giây, màn hình đang mở hiện lại sau 7–8 giây.
