# Deploying Private Compute

[Tiếng Việt](README.vi.md)

This folder contains everything needed to run Private Compute on your own server and to connect
hypervisor hosts to it.

| File                     | Purpose                                                                                          |
| ------------------------ | ------------------------------------------------------------------------------------------------ |
| `setup.sh`              | Installs everything on a new Ubuntu 24.04 server, with HTTPS and backups                         |
| `backup.sh`             | Encrypted backup and restore                                                                     |
| `docker-compose.yml`     | Single-server stack: PostgreSQL 16, migrations, gateway, web, guacd                       |
| `Dockerfile.gateway`     | Gateway image (multi-stage, non-root, also runs migrations and serves the host-agent installers) |
| `Dockerfile.web`         | Web app image (Next.js UI + REST API, multi-stage, non-root)                                     |
| `install-host-agent.sh`  | Installs `pc-host` on an Ubuntu or Proxmox VE server as a hardened systemd service               |
| `install-host-agent.ps1` | Installs `pc-host` on Windows Server with Hyper-V as a native Windows service                    |

## 1. Put it on the internet

You need:

- a new **Ubuntu 24.04** server with at least 4 GB of memory (8 GB is better) that serves no other website;
- a domain name such as `may.example.com` whose DNS A record points to the server;
- an SMTP account, for sign-in codes and invitations;
- ports 80 and 443 open. No other port is needed.

Sign in to the server over SSH and run:

```sh
apt-get update && apt-get install -y git
git clone https://github.com/thong021196/private-compute /opt/private-compute/app
sudo bash /opt/private-compute/app/deploy/setup.sh
```

It asks for the domain, your email and the SMTP address, then installs everything, gets the HTTPS certificate, starts and
makes the first backup. It takes about 5 to 15 minutes. Then open `https://may.example.com` and create the first company.

| To | Do |
| --- | --- |
| Upgrade | `git -C /opt/private-compute/app pull`, then run `setup.sh` again |
| Change settings | edit `/etc/private-compute/env`, then run `setup.sh` again |
| Limit who may create a company | `SIGNUP_ALLOWED=you@example.com,@company.com` in that file. Empty: anyone. Invited people always get in |
| See errors | `journalctl -u private-compute-web -u private-compute-gateway -n 100` |
| Open the operator console `/ops` to yourself | `sudo -u postgres psql pc -c "update users set is_operator = true where email = 'you@example.com'"` |

### Backups

Every night at 02:30 (server time) the database and the settings are encrypted and stored. Copies on the server are kept
for 7 days. A failure is reported by email.

**The recovery key** is `/root/private-compute-recovery-key.txt`. Copy it to a safe place outside the server, then delete
it there. Without it no backup can be opened.

**A copy outside the server** (recommended, kept for 30 days): create an S3 bucket, for example at Backblaze B2, and add to
`/etc/private-compute/env`:

```sh
BACKUP_REMOTE=offsite:bucket-name/private-compute
RCLONE_CONFIG_OFFSITE_TYPE=s3
RCLONE_CONFIG_OFFSITE_PROVIDER=Other
RCLONE_CONFIG_OFFSITE_ENDPOINT=https://s3.us-west-004.backblazeb2.com
RCLONE_CONFIG_OFFSITE_ACCESS_KEY_ID=...
RCLONE_CONFIG_OFFSITE_SECRET_ACCESS_KEY=...
```

Try it: `systemctl start private-compute-backup && journalctl -u private-compute-backup -n 5`.

**Files of the Ubuntu computers people add** are not part of that. To back them up too, name a place for them in the same
file and run `setup.sh` again:

```sh
PC_BACKUP_REMOTE=offsite:bucket-name/computers
PC_BACKUP_QUOTA_GB=50
```

It uses the same `RCLONE_CONFIG_…` lines. Each computer uploads what changed once a day while it is on, encrypted with its
own password. It can add copies but never delete them. The server drops old ones weekly and keeps 7 days, 5 weeks and 6
months. Files are restored in the app, on the same computer or on the one that replaces it. The passwords are in the
database, so the recovery key above opens these copies too. Copies of a removed computer are deleted after 30 days.

**Restore**, on the same server or on a new one where `setup.sh` ran with the same domain:

```sh
sudo bash /opt/private-compute/app/deploy/backup.sh restore backup.tar.age recovery-key.txt
```

This covers what Private Compute keeps (accounts, companies, permissions, audit log), not the computers people work on.

### Several servers

With two or more servers, one can fail or be restarted while people keep working. You need, all on one private network:

- a PostgreSQL 16 database that has a standby of its own, such as a managed database. If it stops, everything stops;
- a load balancer that has the HTTPS certificate for your domain, sends `X-Forwarded-For` and passes on WebSockets;
- the servers, set up like this:

```sh
# the first one asks its questions once
sudo bash deploy/setup.sh --database-url 'postgres://user:password@10.0.0.10/pc' --node-address 10.0.0.2
# every other one gets a copy of the first one's /etc/private-compute/env, then
sudo bash deploy/setup.sh --node-address 10.0.0.3
```

The load balancer sends to port 80 of each and checks `/api/v1/health`. No session affinity is needed: whichever server a
request reaches passes it to the one that has the computer. When a server goes down, the computers' software connects to
another one within seconds and open screens reconnect by themselves. **Only the load balancer and the servers may reach
ports 80 and 4000**: use the provider's private network and firewall. Upgrade one server after the other.

## 2. Run it with Docker Compose

For people who already use Docker. It does not include HTTPS or backups.

Requirements: Docker Engine 24+ with Compose v2, 2 vCPU / 4 GB RAM or more, ports 3000 and 4000 (or a reverse proxy).

```sh
cp .env.example .env                       # at the repository root
openssl rand -hex 32                       # → DESKTOP_TOKEN_KEY (run again for DATA_ENC_KEY)
openssl rand -hex 24                       # → POSTGRES_PASSWORD
$EDITOR .env                               # set the secrets and the public URLs
docker compose -f deploy/docker-compose.yml --env-file .env up -d --build
docker compose -f deploy/docker-compose.yml ps
curl -s http://localhost:4000/health       # {"status":"ok",...}
```

Then open `APP_URL` (default http://localhost:3000), create the first account and organisation, and
connect a server (section 3).

What starts:

| Service    | Port                | Notes                                                                                                                                  |
| ---------- | ------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `postgres` | internal            | data in the `pgdata` volume                                                                                                            |
| `migrate`  | —                   | one-shot `node dist/migrate.js`; `web` and `gateway` wait for it to succeed                                                            |
| `gateway`  | 4000                | host-agent WebSocket `/v1/agent`, MCP `/v1/mcp/:agentId`, desktop tunnel `/v1/desktop`, installers `/install/*`, `/health`, `/metrics` |
| `web`      | 3000                | UI and REST API `/api/v1`                                                                                                              |
| `guacd`    | internal            | remote desktop proxy used by the gateway                                                                                               |

### TLS and reverse proxy

In production put a TLS reverse proxy in front of `web` and `gateway`, then set `APP_URL=https://app.example.com`,
`GATEWAY_URL=https://gw.example.com`, `GATEWAY_PUBLIC_WS=wss://gw.example.com` and `GATEWAY_TRUST_PROXY=1`.
The gateway needs WebSocket upgrades on `/v1/agent`, `/v1/agent/relay` and `/v1/desktop`. Example (Caddy):

```caddyfile
app.example.com {
  reverse_proxy web:3000
}
gw.example.com {
  reverse_proxy gateway:4000   # Caddy proxies WebSocket upgrades automatically
}
```

For nginx, set `proxy_http_version 1.1; proxy_set_header Upgrade $http_upgrade; proxy_set_header Connection "upgrade";`
and `proxy_read_timeout 120s;` on the gateway location.

### Gateway settings

All variables are listed with defaults in `.env.example`. The most relevant:

| Variable                        | Default              | Meaning                                                                                                                                                                                                    |
| ------------------------------- | -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                  | —                    | PostgreSQL connection string                                                                                                                                                                               |
| `DESKTOP_TOKEN_KEY`             | —                    | 64 hex chars (AES-256); must be identical for web and gateway. Without it the desktop tunnel is disabled in production                                                                                     |
| `DATA_ENC_KEY`                  | —                    | 64 hex chars; encrypts secrets at rest (TOTP seeds, SSO client secrets). Required in production, identical for web, gateway and migrate. Rotate with `DATA_ENC_KEY_ID` + `DATA_ENC_PREVIOUS_KEYS` |
| `GUACD_HOST` / `GUACD_PORT`     | `127.0.0.1` / `4822` | guacd address; several separated by commas share the screens                                                                                                                                                                                              |
| `DESKTOP_RELAY_HOST` | automatic | address guacd uses to connect back to the gateway for a screen; set it only when there is NAT between them |
| `PC_WINDOWS_SETUP` | in the image | path of `PrivateCompute-Setup.exe`, served at `/downloads/windows` |
| `GATEWAY_PORT`                  | `4000`               | listen port                                                                                                                                                                                                |
| `GATEWAY_HEARTBEAT_SEC`         | `5`                  | heartbeat interval sent to host agents                                                                                                                                                                     |
| `GATEWAY_FLUSH_MS`              | `2000`               | heartbeats are written in one batched UPDATE at this interval                                                                                                                                              |
| `GATEWAY_OFFLINE_AFTER_MS`      | `120000`             | a host silent for this long is marked offline (sweeper every 30 s)                                                                                                                                         |
| `GATEWAY_STALE_JOB_MS`          | `900000`             | jobs that stop reporting progress for this long are re-queued                                                                                                                                              |
| `GATEWAY_MAINTENANCE_MS`        | `600000`             | housekeeping: deletes machines of offboarded members after the 30-day grace period and purges expired sessions/codes (one replica at a time)                                                               |
| `SMTP_URL`                      | —                    | outgoing email (`smtps://user:pass@host:465` or `smtp://…:587` with STARTTLS); the gateway sends the outbox every `GATEWAY_MAIL_MS` (2 s). Empty → mail stays queued                                      |
| `GATEWAY_ACTION_TIMEOUT_MS`     | `30000`              | AI agent tool call timeout                                                                                                                                                                                 |
| `GATEWAY_TRUST_PROXY`           | `0`                  | trust `X-Forwarded-*` from your reverse proxy                                                                                                                                                              |
| `GATEWAY_AUTH_FAILURES_PER_MIN` | `120`                | failed token checks per client IP per minute before further attempts get 429 (no database lookups)                                                                                                         |
| `LOG_LEVEL`                     | `info`               | JSON logs on stdout; tokens and secrets are redacted                                                                                                                                                       |

Raise the open-file limit for large fleets: one descriptor per connected host (the compose file sets 65,536).

### Upgrades

```sh
git pull
docker compose -f deploy/docker-compose.yml --env-file .env up -d --build
```

`migrate` runs first (migrations are advisory-locked and idempotent). When the gateway restarts, host
agents reconnect with exponential backoff and jitter, and jobs that were running continue on the host
and report their result after reconnecting.

## 3. Connect a server (host agent)

In the admin console open **Servers › Connect server**, choose the operating system and copy the command.
It contains a one-time registration code (`PCR-XXXX-XXXX-XXXX`, valid 24 hours). The gateway serves the
installers and the agent itself, so the host only needs to reach the gateway URL (and nodejs.org once, for
the Node.js runtime).

### An Ubuntu server or VPS

An empty server with Ubuntu 24.04 or newer becomes a computer for each person: their own Ubuntu desktop, files, account and
share of the processor, memory and disk. Nothing has to be prepared, and the provider does not have to allow virtual machines.

```sh
curl -fsSL https://gw.example.com/install/linux | sudo sh -s -- --code PCR-XXXX-XXXX-XXXX --platform incus
```

The page **Servers › Connect server** shows this command with its code. In about 20 minutes it

1. refuses a server that is not empty (Docker, the Private Compute website), too small, or itself a container;
2. installs Incus from Ubuntu's archive, with ZFS storage that takes the disk except 15 GB, and a network of its own;
3. connects the server, which then appears on the page;
4. makes the template `ubuntu-desktop` from Ubuntu's packages, with Xfce and Google Chrome.

| Server | Computers with 3 GB (Basic) | with 4 GB (Small) |
| --- | --- | --- |
| 8 GB of RAM, 150 GB of disk | 2 | 1 |
| 12 GB, 200 GB | 3 | 2 |
| 24 GB, 400 GB | 7 | 4 |
| 48 GB, 800 GB | 15 | 9 |

1.5 GB of the memory stays with the server. Memory and disk are never promised twice; the processor is shared. No port needs to
be open. How the computers are kept apart is described in [docs/security.md](../docs/security.md).

- **One server, one company.** The computers share the server's kernel. People of different companies belong on different servers.
- **Backups** hold people's files, encrypted, and go to `PC_BACKUP_REMOTE` (see [Backups](#backups)), away from the server. Without it
  there are none. If the server is lost, make computers on another one and restore the files there.
- **Updates:** Ubuntu updates itself in the server and in the computers. Run the command without `--code` to update `pc-host`, and
  with `--ubuntu-template` for a fresh template.
- **Remove:** `--uninstall` disconnects the server and leaves the computers; it prints the command that deletes them.

### An Ubuntu server that already does other work

Where a server of its own is not possible, a few light computers can live next to what already runs, such as Docker. Choose
**An Ubuntu VPS that already runs other things**; the command then ends in `--platform incus --beside`. It needs 8 GB of free
memory, 24 GB of free disk and a kernel with ZFS (Ubuntu's own has it).

- **What it takes, decided once:** half of the memory free at that moment, and the free disk except 13 GB, 60 GB at most. With
  20 GB of memory and 26 GB of disk free that is two light computers (3 GB of memory, 4 GB for the person's own files).
- **What it adds:** Incus and what it needs from Ubuntu's archive, one network, one service `pc-host-firewall` with four `iptables`
  rules about that network only, and `pc-host`. Nothing is restarted, no package is removed, and the settings of Docker and ufw
  stay as they are.
- **Who goes first:** when the processor or the disk is busy, the other work does.
- **What the computers reach:** the internet. Not the containers, their published ports, the server, or private networks
  (including Tailscale).
- **What remains:** everything on the server shares its kernel and its fate. Use it for people you trust, or to try things out.
- **Remove everything:** `curl -fsSL https://gw.example.com/install/linux | sudo sh -s -- --uninstall --purge --delete-computers`
  deletes the computers with the files in them, the storage, the network, the rules, and the packages that came with them.

### Proxmox VE

```sh
curl -fsSL https://gw.example.com/install/linux | sudo sh -s -- --code PCR-XXXX-XXXX-XXXX
```

The installer:

1. installs Node.js 22 in `/opt/pc-host/node` (SHA-256 checked against nodejs.org);
2. downloads `pc-host` from the gateway (`/downloads/pc-host.mjs`, SHA-256 checked);
3. on Proxmox VE creates the user `pc-host@pve` with roles `PVEVMAdmin`, `PVEDatastoreUser`, `PVEAuditor`
   (and `PVESDNUser` on PVE 8) and an API token, and trusts `/etc/pve/pve-root-ca.pem`;
4. registers the server (configuration in `/etc/pc-host/config.json`, mode 0600, owned by the `pc-host` user);
5. installs the systemd unit `pc-host.service` (runs as `pc-host`, `ProtectSystem=strict`, no capabilities).

Options: `--server URL`, `--name NAME`, `--platform proxmox|incus|pc|mock`, `--pve-token-id ID --pve-token-secret SECRET`
(use an existing token), `--pve-node`, `--pve-storage` (default `local-lvm`), `--pve-backup-storage` (default `local`),
`--pve-bridge` (default `vmbr0`), `--no-service`, `--uninstall [--purge]`. Re-running the installer upgrades the agent.

Day-to-day:

```sh
pc-host status                 # connection, last heartbeat, running jobs
journalctl -u pc-host -f       # logs (JSON)
systemctl restart pc-host
```

#### Templates

New computers are copies of a template. Whatever templates the server has appear in **Computers › Templates** by themselves.

**Ubuntu**, made for you (10 to 30 minutes):

```sh
curl -fsSL https://gw.example.com/install/linux | sudo sh -s -- --ubuntu-template
```

It downloads Ubuntu 24.04's cloud image (checksum checked), installs the Xfce desktop, Google Chrome and the Private Compute
service in it, and registers it as the Proxmox VE template `ubuntu-desktop`. Run it again for a fresh one. `--pve-storage` and
`--pve-bridge` choose where its computers go.

**Windows**, with your licence and software: set up a virtual machine with Windows Pro, install the QEMU guest agent from the
VirtIO drivers disc, turn on *QEMU Guest Agent* in its options, run Sysprep with an answer file that skips the first-start
questions, and convert it to a template. The first line of the template's notes is shown as its software.

When a computer is made, its account `pc` gets a random password that only the system knows, stored encrypted: people open
the computer without typing one. The computer must be able to get an address by DHCP, and the server must reach its port 3389.
AI agents work on Ubuntu computers only.

### Windows Server / Hyper-V

From an elevated **Windows PowerShell 5.1** prompt:

```powershell
iwr https://gw.example.com/install/win -UseBasicParsing | iex; Install-PcHost -Code PCR-XXXX-XXXX-XXXX
```

The installer installs Node.js 22 and `pc-host` in `C:\Program Files\PrivateCompute`, restricts
`C:\ProgramData\PrivateCompute` (configuration and token) to SYSTEM and Administrators, registers the
server and installs the Windows service `pc-host`. The service is a small native wrapper compiled on the
machine with the .NET Framework (no NSSM or third-party binaries): automatic (delayed) start, restart on
failure via `sc.exe failure`, graceful stop. Logs: `C:\ProgramData\PrivateCompute\pc-host.log`.

```powershell
pc-host status
Restart-Service pc-host
Uninstall-PcHost            # add -Purge to delete the configuration
```

It makes Windows computers from the `.vhdx` disks in `C:\ProgramData\PrivateCompute\Templates` (choose another folder with
`--template-path`). Each is a template; a `.txt` file of the same name can say what software it has. Prepare the disk with
Sysprep as above.

Setting up the account in a new computer uses PowerShell Direct and needs a guest administrator credential readable by the
service account (LocalSystem). Create it once from a SYSTEM context, for example:

```powershell
$cred = Get-Credential   # administrator account inside your templates
$xml = 'C:\ProgramData\PrivateCompute\guest-credential.xml'
$tmp = "$env:TEMP\pc-cred.xml"; $cred | Export-Clixml $tmp   # temporary, user-encrypted
# Re-export as SYSTEM so DPAPI binds it to the service account:
$action = New-ScheduledTaskAction -Execute powershell.exe -Argument "-NoProfile -Command `"Import-Clixml '$tmp' | Export-Clixml '$xml'`""
Register-ScheduledTask -TaskName pc-cred -Action $action -User SYSTEM -RunLevel Highest | Start-ScheduledTask
```

(The temporary file must be readable by SYSTEM; delete it and the task afterwards.)

### One Ubuntu computer or VPS for one person

Choose **Add a computer**, then **Ubuntu computer or VPS**, copy the command and run it as root on that machine (Ubuntu 24.04,
at least 4 GB of memory). It installs the Xfce desktop, Google Chrome and `pc-host`, creates the account `pc` and prints its
password **once**. The desktop listens on that machine only; no port is opened. `--user NAME` picks another account name.
`--uninstall --purge` removes the connection; the desktop and the person's files stay.

Services already running on the machine are not restarted, and no installed package is removed. Still, give each person a
machine of their own rather than a server that runs your website: whoever opens the desktop can reach the services on it.
If the SSH connection drops halfway, run the same command again.

### Office PCs (Windows Pro, Enterprise)

An employee or admin chooses **Add a computer** and downloads `PrivateCompute-Setup.exe`. Its file name carries the
gateway address and the one-time code, so there is nothing to type. It installs the `pc-host` service, turns on Remote
Desktop (with NLA) and opens no firewall port. For mass deployment:
`PrivateCompute-Setup.exe /S /SERVER=https://gw.example.com /CODE=PCR-…` (one code per PC). Windows Home is not supported.

The gateway image builds this installer. To sign it, use your company's code-signing certificate:

```sh
docker build -f deploy/Dockerfile.gateway --secret id=win_pfx,src=cert.pfx --secret id=win_pass,src=password.txt \
  -t private-compute/gateway .
```

### Trying it without a hypervisor

`--platform mock` (Linux) or `-Platform mock` (Windows) installs a simulated hypervisor: machines are
created in seconds, and AI agent file actions work on a real sandbox folder per machine.

## 4. Monitoring

- `GET /health` → `{"status":"ok","hosts":N,"jobListener":true}` (503 while shutting down).
- `GET /metrics` (Prometheus text): `pc_gateway_connected_hosts`, `pc_gateway_messages_per_second`,
  `pc_gateway_messages_received_total{type}`, `pc_gateway_heartbeat_flush_seconds`, `…_flush_max_seconds`,
  `pc_gateway_heartbeat_lag_seconds`, `pc_gateway_jobs_dispatched_total{type}`, `pc_gateway_mcp_tool_calls_total{tool,result}`,
  `pc_gateway_desktop_sessions_active`, `process_resident_memory_bytes`, `process_cpu_seconds_total`.

Scale test (`npm run scale -w @pc/gateway`): 4,200 concurrent host agents with a heartbeat every 5 s on 2 vCPU —
results in `tests/load/results/gateway-scale.json`.

## 5. What was validated where

- Gateway, host agent, drivers and protocol: unit + integration tests (real PostgreSQL, real WebSockets, MCP SDK client).
- Proxmox driver: against an in-process fake of the Proxmox VE REST API, and with real QEMU virtual machines behind a small
  stand-in for that API (`tests/e2e/pve-lab`). Hyper-V driver: generated PowerShell is asserted and fixture outputs parsed.
  Neither was run on a real Proxmox VE or Hyper-V server, and no Windows virtual computer was started.
- Ubuntu server driver: against an in-process fake of the Incus API, and from the command on the page to working in the browser on a
  real Ubuntu 24.04 with its own kernel (`tests/e2e/vps-lab`, in QEMU), not yet on a rented VPS.
- `install-host-agent.sh`: executed end to end in tests (download, checksum, wrapper, registration as an
  unprivileged user, agent connects, upgrade, uninstall) with `--no-service`; the systemd unit is reviewed.
- `install-host-agent.ps1`, the Dockerfiles and `docker-compose.yml`: reviewed and syntax-checked (YAML parsed);
  Docker and Windows were not available in the build environment, so images were not built there.
