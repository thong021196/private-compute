#!/usr/bin/env bash
# Puts Private Compute on the internet: one Ubuntu 24.04 server, one domain name, HTTPS included.
#
#   git clone https://github.com/thong021196/private-compute /opt/private-compute/app
#   sudo bash /opt/private-compute/app/deploy/setup.sh
#
# Asks for what it needs, or pass it:
#   --domain NAME            public address; its DNS A record must already point to this server
#   --admin-email ADDRESS    gets a test email now, and is told when a nightly backup fails
#   --smtp-url URL           smtps://user:password@host:465 or smtp://user:password@host:587 (sign-in codes, invitations)
#   --mail-from ADDRESS      sender address the mail service accepts (default: no-reply@DOMAIN)
#   --signup-allowed LIST    who may create companies: a@b.vn,@company.vn (default: everyone)
#
# Several servers, so that one may fail: put a load balancer with your HTTPS certificate in front and use a PostgreSQL
# database that all of them reach ("Several servers" in deploy/README.md).
#   --database-url URL       that database: postgres://user:password@host:5432/name (default: one on this server)
#   --node-address ADDRESS   this server's address on the private network between them and the load balancer
#
# Settings and secrets are written once to /etc/private-compute/env. Edit that file and run this again to change them.
# Upgrade: git -C /opt/private-compute/app pull && sudo bash /opt/private-compute/app/deploy/setup.sh
set -euo pipefail
APP="$(cd "$(dirname "$0")/.." && pwd)"
NODE_VERSION=22.23.5
NODE_DIR=/opt/private-compute/node
CONF=/etc/private-compute
ENV_FILE=$CONF/env
NODE_ENV_FILE=$CONF/node.env # differs between servers; everything in $ENV_FILE is the same on all
RECOVERY=/root/private-compute-recovery-key.txt
SVC_USER=privatecompute

step() { printf '\n==> %s\n' "$*"; }
die() { printf 'Error: %s\n' "$*" >&2; exit 1; }

DOMAIN="" ADMIN_EMAIL="" SMTP_URL="" MAIL_FROM="" SIGNUP_ALLOWED="" DATABASE_URL="" NODE_ADDRESS=""
while [ $# -gt 0 ]; do
  [ $# -ge 2 ] || die "$1 needs a value"
  case "$1" in
    --domain) DOMAIN="$2" ;;
    --admin-email) ADMIN_EMAIL="$2" ;;
    --smtp-url) SMTP_URL="$2" ;;
    --mail-from) MAIL_FROM="$2" ;;
    --signup-allowed) SIGNUP_ALLOWED="$2" ;;
    --database-url) DATABASE_URL="$2" ;;
    --node-address) NODE_ADDRESS="$2" ;;
    *) die "unknown option: $1" ;;
  esac
  shift 2
done

[ "$(id -u)" = 0 ] || die "run with sudo"
. /etc/os-release
[ "$ID $VERSION_ID" = "ubuntu 24.04" ] || die "this installer is for Ubuntu 24.04 (found $PRETTY_NAME)"
[ "$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)" -ge 3500 ] || die "at least 4 GB of memory is needed"
case "$(uname -m)" in x86_64) ARCH=x64 ;; aarch64) ARCH=arm64 ;; *) die "unsupported CPU $(uname -m)" ;; esac
case "$APP" in /root/* | /home/*) die "clone into /opt/private-compute/app: services cannot read $APP" ;; esac

# ------------------------------------------------------------------ settings (first run only)
ask() { # variable, question
  [ -n "${!1}" ] && return
  [ -t 0 ] || die "missing option for: $2"
  read -rp "$2: " "$1"
  [ -n "${!1}" ] || die "a value is needed"
}
if [ ! -f "$ENV_FILE" ]; then
  ask DOMAIN "Domain name (e.g. may.example.com)"
  ask ADMIN_EMAIL "Your email address"
  ask SMTP_URL "SMTP address (smtps://user:password@host:465)"
  [[ $DOMAIN =~ ^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]+$ ]] || die "not a domain name: $DOMAIN"
  [[ $ADMIN_EMAIL =~ ^[^[:space:]\'@]+@[^[:space:]\'@]+$ ]] || die "not an email address: $ADMIN_EMAIL"
  [[ $SMTP_URL =~ ^smtps?://[^[:space:]]+$ ]] || die "the SMTP address must start with smtps:// or smtp://"
  [[ $DATABASE_URL =~ ^(postgres(ql)?://[^[:space:]]+)?$ ]] || die "the database address must start with postgres://"
else
  DATABASE_URL="$(sed -n 's/^DATABASE_URL=//p' "$ENV_FILE")"
fi
LOCAL_DATABASE="postgres:///pc?host=/var/run/postgresql"
DATABASE_URL="${DATABASE_URL:-$LOCAL_DATABASE}"
[ -n "$NODE_ADDRESS" ] || NODE_ADDRESS="$(sed -n 's/^GATEWAY_HOST=//p' "$NODE_ENV_FILE" 2>/dev/null || true)"
if [ -n "$NODE_ADDRESS" ]; then
  ip -o addr show | grep -qw "$NODE_ADDRESS" || die "$NODE_ADDRESS is not an address of this server"
  [ "$DATABASE_URL" != "$LOCAL_DATABASE" ] || die "several servers need one database: pass --database-url"
  ! grep -qs '^PC_BACKUP_REMOTE=/' "$ENV_FILE" || die "PC_BACKUP_REMOTE must be a place all servers reach, not a folder"
fi

step "Installing system packages"
export DEBIAN_FRONTEND=noninteractive
# A new VPS is often still updating itself: wait for that instead of failing.
for _ in $(seq 12); do apt-get update -qq && break || sleep 10; done
apt-get install -y -qq --no-install-recommends -o DPkg::Lock::Timeout=900 ca-certificates curl openssl xz-utils \
  "$([ "$DATABASE_URL" = "$LOCAL_DATABASE" ] && echo postgresql || echo postgresql-client)" guacd libguac-client-rdp0 libguac-client-ssh0 caddy age rclone restic \
  nsis gcc-mingw-w64-x86-64 osslsigncode >/dev/null # the last line builds the Windows installer

if [ "$("$NODE_DIR/bin/node" -v 2>/dev/null)" != "v$NODE_VERSION" ]; then
  step "Installing Node.js $NODE_VERSION"
  tmp="$(mktemp -d)"
  tarball="node-v$NODE_VERSION-linux-$ARCH.tar.gz"
  curl -fsSL --retry 3 -o "$tmp/$tarball" "https://nodejs.org/dist/v$NODE_VERSION/$tarball"
  curl -fsSL --retry 3 -o "$tmp/sums" "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt"
  (cd "$tmp" && grep " $tarball\$" sums | sha256sum -c --quiet -) || die "Node.js checksum mismatch"
  rm -rf "$NODE_DIR" && mkdir -p "$NODE_DIR"
  tar -xzf "$tmp/$tarball" -C "$NODE_DIR" --strip-components=1
  rm -rf "$tmp"
fi
export PATH="$NODE_DIR/bin:$PATH"

step "Building Private Compute (several minutes)"
cd "$APP"
npm ci --no-audit --no-fund --loglevel=error
# The same name for the same code: a page from one server may load its scripts from another.
PC_BUILD_ID="$(git -C "$APP" rev-parse HEAD)" NEXT_TELEMETRY_DISABLED=1 npm run build --silent >/tmp/private-compute-build.log 2>&1 ||
  { tail -40 /tmp/private-compute-build.log; die "the build failed"; }
bash packaging/windows/build.sh >>/tmp/private-compute-build.log 2>&1 ||
  { tail -20 /tmp/private-compute-build.log; die "building the Windows installer failed"; }

# ------------------------------------------------------------------ account, database, secrets
step "Preparing the database"
id "$SVC_USER" >/dev/null 2>&1 || useradd --system --home-dir /var/lib/private-compute --shell /usr/sbin/nologin "$SVC_USER"
POSTGRES_UNIT=""
if [ "$DATABASE_URL" = "$LOCAL_DATABASE" ]; then
  POSTGRES_UNIT=postgresql.service
  systemctl enable --now postgresql >/dev/null 2>&1
  as_postgres() { runuser -u postgres -- "$@"; }
  for _ in $(seq 30); do as_postgres pg_isready -q && break; sleep 1; done
  # The service reaches PostgreSQL through its local socket as its own Linux account: there is no password to leak.
  [ -n "$(as_postgres psql -Atc "select 1 from pg_roles where rolname = '$SVC_USER'")" ] || as_postgres createuser "$SVC_USER"
  [ -n "$(as_postgres psql -Atc "select 1 from pg_database where datname = 'pc'")" ] || 
    as_postgres createdb -O "$SVC_USER" -T template0 -E UTF8 --locale=C.UTF-8 pc # whatever language the server was set up in
else
  encoding="$(psql -XAtq "$DATABASE_URL" -c 'show server_encoding')" || die "cannot sign in to the database"
  [ "$encoding" = UTF8 ] || die "the database must be created with the encoding UTF8 (it has $encoding)"
fi

install -d -m 0750 -o root -g "$SVC_USER" "$CONF"
if [ ! -f "$ENV_FILE" ]; then
  # Backups are encrypted for this key. Only its public half stays in use on the server.
  [ -f "$RECOVERY" ] || (umask 077 && age-keygen -o "$RECOVERY" 2>/dev/null)
  (umask 077 && cat >"$ENV_FILE.new") <<ENV
NODE_ENV=production
DATABASE_URL=$DATABASE_URL
APP_URL=https://$DOMAIN
GATEWAY_URL=https://$DOMAIN
GATEWAY_PUBLIC_WS=wss://$DOMAIN
GATEWAY_INTERNAL_URL=http://127.0.0.1:4000
GATEWAY_HOST=127.0.0.1
GATEWAY_TRUST_PROXY=1
RP_ID=$DOMAIN
DESKTOP_TOKEN_KEY=$(openssl rand -hex 32)
DATA_ENC_KEY=$(openssl rand -hex 32)
SMTP_URL=$SMTP_URL
MAIL_FROM=compute.kong.ltd <${MAIL_FROM:-no-reply@$DOMAIN}>
SIGNUP_ALLOWED=$SIGNUP_ALLOWED
ADMIN_EMAIL=$ADMIN_EMAIL
BACKUP_AGE_RECIPIENT=$(age-keygen -y "$RECOVERY")
# Copy of the backups outside this server: see "Backups" in deploy/README.md
BACKUP_REMOTE=
# File backups of the Ubuntu computers people add: where they go (rclone path), and how much each may use
PC_BACKUP_REMOTE=
PC_BACKUP_QUOTA_GB=50
ENV
  mv "$ENV_FILE.new" "$ENV_FILE"
fi
chown "root:$SVC_USER" "$ENV_FILE" && chmod 0640 "$ENV_FILE" # also when it was copied from another server
if [ -n "$NODE_ADDRESS" ]; then
  cat >"$NODE_ENV_FILE" <<ENV
GATEWAY_HOST=$NODE_ADDRESS
GATEWAY_NODE_URL=http://$NODE_ADDRESS:4000
GATEWAY_INTERNAL_URL=http://$NODE_ADDRESS:4000
ENV
fi
GATEWAY="${NODE_ADDRESS:-127.0.0.1}:4000"
DOMAIN="$(sed -n 's#^APP_URL=https://##p' "$ENV_FILE")"
[ -n "$DOMAIN" ] || die "APP_URL in $ENV_FILE must start with https://"

# ------------------------------------------------------------------ services
step "Installing the services"
unit() { cat >"/etc/systemd/system/$1"; }
HARDENING="User=$SVC_USER
EnvironmentFile=$ENV_FILE
EnvironmentFile=-$NODE_ENV_FILE
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
CapabilityBoundingSet="
unit private-compute-gateway.service <<UNIT
[Unit]
Description=Private Compute gateway
After=network-online.target $POSTGRES_UNIT guacd.service
Wants=network-online.target guacd.service
Requires=$POSTGRES_UNIT

[Service]
WorkingDirectory=$APP/apps/gateway
# Where file backups are when they are kept on this server (PC_BACKUP_REMOTE=/var/lib/private-compute/computers)
ReadWritePaths=-/var/lib/private-compute/computers
ExecStartPre=$NODE_DIR/bin/node --import tsx $APP/packages/core/src/migrate.ts
ExecStart=$NODE_DIR/bin/node --enable-source-maps dist/main.js
Restart=always
RestartSec=3
LimitNOFILE=65536
$HARDENING

[Install]
WantedBy=multi-user.target
UNIT
unit private-compute-web.service <<UNIT
[Unit]
Description=Private Compute web app
After=private-compute-gateway.service
Requires=$POSTGRES_UNIT

[Service]
WorkingDirectory=$APP/apps/web
Environment=HOSTNAME=127.0.0.1 PORT=3000 NEXT_TELEMETRY_DISABLED=1
ExecStart=$NODE_DIR/bin/node server.mjs
Restart=always
RestartSec=3
LimitNOFILE=65536
$HARDENING

[Install]
WantedBy=multi-user.target
UNIT
unit private-compute-store.service <<UNIT
[Unit]
Description=Private Compute storage for file backups of added computers
After=network-online.target

[Service]
ExecStart=/usr/bin/rclone serve restic --config /dev/null --append-only --addr 127.0.0.1:4100 \${PC_BACKUP_REMOTE}
StateDirectory=private-compute/computers
StateDirectoryMode=0700
Restart=always
RestartSec=5
$HARDENING

[Install]
WantedBy=multi-user.target
UNIT
unit private-compute-backup.service <<UNIT
[Unit]
Description=Private Compute nightly backup
After=$POSTGRES_UNIT network-online.target

[Service]
Type=oneshot
ExecStart=/bin/bash $APP/deploy/backup.sh run
StateDirectory=private-compute/backups
StateDirectoryMode=0700
$HARDENING
UNIT
unit private-compute-backup.timer <<UNIT
[Unit]
Description=Private Compute nightly backup

[Timer]
OnCalendar=*-*-* 02:30
RandomizedDelaySec=15min
Persistent=yes

[Install]
WantedBy=timers.target
UNIT
# Files people send into a session wait in guacd's folder: remove them after a day.
echo 'e /tmp/pc-drive-* - - - 1d' >/etc/tmpfiles.d/private-compute.conf

if [ -f /etc/caddy/Caddyfile ] && ! grep -q 'Private Compute' /etc/caddy/Caddyfile &&
  ! grep -q '^# The Caddyfile is an easy way' /etc/caddy/Caddyfile; then
  die "/etc/caddy/Caddyfile already serves another site: use a server of its own"
fi
if [ -n "$NODE_ADDRESS" ]; then
  # The load balancer has the certificate and talks to this server on the private network.
  CADDY_HEAD="http://$DOMAIN {
	bind $NODE_ADDRESS"
  TRUSTED="trusted_proxies private_ranges"
else
  CADDY_HEAD="# HTTPS certificates are obtained and renewed automatically.
$DOMAIN {"
  TRUSTED=""
fi
cat >/etc/caddy/Caddyfile <<CADDY
# Private Compute (written by deploy/setup.sh).
$CADDY_HEAD
	encode zstd gzip
	respond /v1/internal/* 404
	@gateway path /v1/* /install/* /downloads/*
	reverse_proxy @gateway $GATEWAY {
		$TRUSTED
	}
	reverse_proxy 127.0.0.1:3000 {
		$TRUSTED
	}
}
CADDY

# After a restart its address may come up later than Caddy: try again instead of staying down.
mkdir -p /etc/systemd/system/caddy.service.d
cat >/etc/systemd/system/caddy.service.d/private-compute.conf <<UNIT
[Unit]
StartLimitIntervalSec=0

[Service]
Restart=on-failure
RestartSec=3
UNIT

systemctl daemon-reload
systemctl enable guacd caddy private-compute-gateway private-compute-web private-compute-backup.timer >/dev/null 2>&1
systemctl restart guacd private-compute-gateway private-compute-web caddy
systemctl start private-compute-backup.timer
if grep -q '^PC_BACKUP_REMOTE=.' "$ENV_FILE"; then
  systemctl enable private-compute-store >/dev/null 2>&1
  systemctl restart private-compute-store
else
  systemctl disable --now private-compute-store >/dev/null 2>&1 || true
fi

step "Checking"
wait_for() { # url, what
  for _ in $(seq 60); do curl -fsS -o /dev/null --max-time 5 "$1" 2>/dev/null && return; sleep 1; done
  die "$2 did not start: journalctl -u private-compute-gateway -u private-compute-web -n 50"
}
wait_for "http://$GATEWAY/health" "the gateway"
wait_for http://127.0.0.1:3000/api/v1/health "the web app"
systemctl start private-compute-backup.service || die "the first backup failed: journalctl -u private-compute-backup"

systemd-run --quiet --wait --pipe --collect -p User="$SVC_USER" -p EnvironmentFile="$ENV_FILE" \
  -p WorkingDirectory="$APP/packages/core" "$NODE_DIR/bin/node" --import tsx src/check-mail.ts ||
  die "email does not work, so nobody could sign in. Correct SMTP_URL and MAIL_FROM in $ENV_FILE, then run this again"

if [ -n "$NODE_ADDRESS" ]; then
  echo "This server is ready. The load balancer can send https://$DOMAIN to it: http://$NODE_ADDRESS:80, health check /api/v1/health"
  exit 0
fi
echo "compute.kong.ltd is running: https://$DOMAIN"
curl -fsS -o /dev/null --max-time 20 "https://$DOMAIN/api/v1/health" 2>/dev/null ||
  echo "It does not answer at that address yet: check that the domain points to this server and ports 80 and 443 are open."
if [ -f "$RECOVERY" ]; then
  echo
  echo "IMPORTANT: $RECOVERY opens the backups. Copy it to a safe place"
  echo "outside this server, then delete it here. Without it no backup can be restored."
fi
