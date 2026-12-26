#!/bin/sh
# Private Compute — installer for Linux: a Proxmox VE server, or one Ubuntu/Debian computer (`--platform pc`).
#
#   curl -fsSL https://<gateway>/install/linux | sudo sh -s -- --code PCR-XXXX-XXXX-XXXX
#
# What it does (idempotent, safe to re-run for upgrades):
#   1. installs a pinned Node.js 22 runtime in /opt/pc-host/node (checksum-verified, from nodejs.org);
#   2. downloads the single-file agent from the gateway (/downloads/pc-host.mjs, checksum-verified);
#   3. on Proxmox VE, creates a least-privilege API token for user pc-host@pve (unless you pass one);
#   4. registers this server with the one-time code (config in /etc/pc-host, mode 0600, user pc-host);
#   5. with `--platform pc`, sets up the desktop people open in the browser: Xfce, Google Chrome and xrdp, which
#      listens on this computer only (no port is opened), and an account to sign in with. Services already running
#      on the computer are not restarted and no installed package is removed;
#   6. installs and starts the systemd service `pc-host` (hardened, runs as the pc-host user).
#
# Options:
#   --server URL            gateway URL (default: the gateway that served this script)
#   --code CODE             registration code from Servers › Connect server
#   --platform P            proxmox | pc | mock (default: proxmox when pveversion exists)
#   --user NAME             with `--platform pc`: account people sign in with (default: pc; created when missing)
#   --name NAME             display name (default: hostname)
#   --pve-token-id ID       existing Proxmox API token id (user@realm!token); --pve-token-secret SECRET
#   --pve-node NODE         Proxmox node name (default: short hostname)
#   --pve-storage S         VM disk storage (default: local-lvm); --pve-backup-storage S (default: local)
#   --pve-template VMID     default template vmid
#   --no-service            do not install the systemd unit (containers, testing)
#   --uninstall [--purge]   remove the agent (and with --purge its configuration)
#
# Environment overrides (testing/packaging): PC_PREFIX, PC_CONFIG_DIR, PC_STATE_DIR, PC_BIN_DIR,
# PC_NODE_VERSION, PC_USE_SYSTEM_NODE=1 (use an existing Node >= 22 on PATH), PC_SERVICE_USER.
set -eu

PC_SERVER="${PC_SERVER:-__PC_DEFAULT_SERVER__}"
NODE_VERSION="${PC_NODE_VERSION:-22.23.5}"
# Its own folder: /opt/private-compute belongs to the system itself (setup.sh), and --uninstall deletes this one.
PREFIX="${PC_PREFIX:-/opt/pc-host}"
CONFIG_DIR="${PC_CONFIG_DIR:-/etc/pc-host}"
STATE_DIR="${PC_STATE_DIR:-/var/lib/pc-host}"
BIN_DIR="${PC_BIN_DIR:-/usr/local/bin}"
SVC_USER="${PC_SERVICE_USER:-pc-host}"
CONFIG="$CONFIG_DIR/config.json"
UNIT=/etc/systemd/system/pc-host.service

CODE=""
PLATFORM=""
NAME=""
SERVICE=1
UNINSTALL=0
PURGE=0
PVE_TOKEN_ID=""
PVE_TOKEN_SECRET=""
PVE_NODE=""
PVE_STORAGE=""
PVE_BACKUP_STORAGE=""
PVE_TEMPLATE=""
DESKTOP_USER=pc
DESKTOP_PASSWORD=""

say() { printf '%s\n' "$*"; }
step() { printf '\n==> %s\n' "$*"; }
die() {
  printf 'Error: %s\n' "$*" >&2
  exit 1
}
need() { [ $# -ge 2 ] && [ -n "$2" ] || die "$1 needs a value"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --server) need "$@"; PC_SERVER="$2"; shift 2 ;;
    --code) need "$@"; CODE="$2"; shift 2 ;;
    --platform) need "$@"; PLATFORM="$2"; shift 2 ;;
    --name) need "$@"; NAME="$2"; shift 2 ;;
    --user) need "$@"; DESKTOP_USER="$2"; shift 2 ;;
    --pve-token-id) need "$@"; PVE_TOKEN_ID="$2"; shift 2 ;;
    --pve-token-secret) need "$@"; PVE_TOKEN_SECRET="$2"; shift 2 ;;
    --pve-node) need "$@"; PVE_NODE="$2"; shift 2 ;;
    --pve-storage) need "$@"; PVE_STORAGE="$2"; shift 2 ;;
    --pve-backup-storage) need "$@"; PVE_BACKUP_STORAGE="$2"; shift 2 ;;
    --pve-template) need "$@"; PVE_TEMPLATE="$2"; shift 2 ;;
    --no-service) SERVICE=0; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    --purge) PURGE=1; shift ;;
    -h | --help)
      sed -n '2,35p' "$0" 2>/dev/null || true
      exit 0
      ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done

[ "$(id -u)" = "0" ] || die "run as root, e.g. curl -fsSL <url> | sudo sh -s -- --code PCR-XXXX-XXXX-XXXX"

has_systemd() { [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; }

# ------------------------------------------------------------------ uninstall
if [ "$UNINSTALL" = "1" ]; then
  step "Removing the Private Compute host agent"
  if has_systemd && [ -f "$UNIT" ]; then
    systemctl disable --now pc-host >/dev/null 2>&1 || true
    rm -f "$UNIT"
    systemctl daemon-reload
  fi
  rm -rf "$PREFIX" "$BIN_DIR/pc-host"
  if [ "$PURGE" = "1" ]; then
    rm -rf "$CONFIG_DIR" "$STATE_DIR"
    say "Configuration removed. Remove the server in the admin console (Servers) as well."
  else
    say "Configuration kept in $CONFIG_DIR (use --purge to remove it)."
  fi
  [ ! -d /etc/xrdp ] || say "The desktop, its account and their files stay. To stop the desktop: systemctl disable --now xrdp"
  exit 0
fi

case "$PC_SERVER" in
  __PC_DEFAULT*) die "pass --server https://<your gateway>" ;;
  https://* | http://*) ;;
  *) die "--server must start with https://" ;;
esac
PC_SERVER="${PC_SERVER%/}"
printf '%s' "$PC_SERVER" | grep -Eq '^https?://[A-Za-z0-9.:_~%/[-]+(\]|[A-Za-z0-9.:_~%/-])*$' || die "invalid --server URL: $PC_SERVER"

if [ -z "$PLATFORM" ]; then
  if command -v pveversion >/dev/null 2>&1; then
    PLATFORM=proxmox
  else
    die "this server does not look like Proxmox VE. Windows Hyper-V servers use the PowerShell installer; for a single Ubuntu computer or VPS pass --platform pc"
  fi
fi
case "$PLATFORM" in proxmox | pc | mock) ;; *) die "--platform must be proxmox, pc or mock on Linux" ;; esac
if [ "$PLATFORM" = "pc" ]; then
  command -v apt-get >/dev/null 2>&1 || die "--platform pc needs Ubuntu or Debian"
  printf '%s' "$DESKTOP_USER" | grep -Eq '^[a-z][a-z0-9_-]{0,31}$' || die "invalid --user: $DESKTOP_USER"
  [ "$DESKTOP_USER" != "root" ] || die "--user must be an ordinary account, not root"
  if [ ! -f /etc/xrdp/xrdp.ini ]; then
    [ "$(df -Pk / | awk 'NR == 2 { print int($4 / 1048576) }')" -ge 5 ] || die "at least 5 GB of free disk space is needed"
    if ss -Hltn 'sport = :3389' 2>/dev/null | grep -q .; then die "another program already uses port 3389 on this computer"; fi
  elif grep -q '^port=3389$' /etc/xrdp/xrdp.ini && systemctl is-active -q xrdp 2>/dev/null; then
    die "xrdp is already set up here and open to the network. Private Compute needs it on this computer only: set port=tcp://127.0.0.1:3389 in /etc/xrdp/xrdp.ini, then run this again"
  fi
fi

case "$(uname -m)" in
  x86_64 | amd64) ARCH=x64 ;;
  aarch64 | arm64) ARCH=arm64 ;;
  *) die "unsupported CPU architecture $(uname -m)" ;;
esac

fetch() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 3 --proto '=https,http' -o "$2" "$1" || die "download failed: $1"
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O "$2" "$1" || die "download failed: $1"
  else
    die "curl or wget is required"
  fi
}

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT INT TERM

# ------------------------------------------------------------------ service user + folders
step "Preparing folders"
if ! id "$SVC_USER" >/dev/null 2>&1; then
  useradd --system --home-dir "$STATE_DIR" --no-create-home --shell /usr/sbin/nologin "$SVC_USER" 2>/dev/null ||
    adduser --system --home "$STATE_DIR" --no-create-home --shell /usr/sbin/nologin "$SVC_USER" ||
    die "could not create the $SVC_USER user"
fi
mkdir -p "$PREFIX" "$CONFIG_DIR" "$STATE_DIR" "$BIN_DIR"
chown "$SVC_USER" "$CONFIG_DIR" "$STATE_DIR"
chmod 0700 "$CONFIG_DIR" "$STATE_DIR"

# ------------------------------------------------------------------ Node.js runtime
if [ "${PC_USE_SYSTEM_NODE:-0}" = "1" ]; then
  NODE_BIN="$(command -v node || true)"
  [ -n "$NODE_BIN" ] || die "PC_USE_SYSTEM_NODE=1 but node is not on PATH"
  major="$("$NODE_BIN" -p 'process.versions.node.split(".")[0]')"
  [ "$major" -ge 22 ] || die "Node.js 22 or newer is required (found $("$NODE_BIN" -v))"
else
  NODE_BIN="$PREFIX/node/bin/node"
  if [ ! -x "$NODE_BIN" ] || [ "$("$NODE_BIN" -v 2>/dev/null)" != "v$NODE_VERSION" ]; then
    step "Installing Node.js $NODE_VERSION"
    tarball="node-v$NODE_VERSION-linux-$ARCH.tar.gz"
    fetch "https://nodejs.org/dist/v$NODE_VERSION/$tarball" "$TMP/$tarball"
    fetch "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt" "$TMP/SHASUMS256.txt"
    (cd "$TMP" && grep " $tarball\$" SHASUMS256.txt | sha256sum -c - >/dev/null) || die "Node.js checksum mismatch"
    rm -rf "$PREFIX/node"
    mkdir -p "$PREFIX/node"
    tar -xzf "$TMP/$tarball" -C "$PREFIX/node" --strip-components=1
  fi
fi

# ------------------------------------------------------------------ agent bundle
step "Downloading the host agent from $PC_SERVER"
fetch "$PC_SERVER/downloads/pc-host.mjs" "$TMP/pc-host.mjs"
fetch "$PC_SERVER/downloads/pc-host.mjs.sha256" "$TMP/pc-host.mjs.sha256"
(cd "$TMP" && sha256sum -c pc-host.mjs.sha256 >/dev/null) || die "agent checksum mismatch"
install -m 0755 "$TMP/pc-host.mjs" "$PREFIX/pc-host.mjs"

# `pc-host` wrapper: runs as the service user so files it writes stay readable by the service.
cat >"$BIN_DIR/pc-host" <<EOF
#!/bin/sh
export PC_SERVER='$PC_SERVER'
export PC_PLATFORM='$PLATFORM'
export PC_HOST_CONFIG='$CONFIG'
if [ "\$(id -u)" = "0" ] && id '$SVC_USER' >/dev/null 2>&1; then
  exec runuser -u '$SVC_USER' -- '$NODE_BIN' '$PREFIX/pc-host.mjs' "\$@"
fi
exec '$NODE_BIN' '$PREFIX/pc-host.mjs' "\$@"
EOF
chmod 0755 "$BIN_DIR/pc-host"
say "Installed pc-host $("$BIN_DIR/pc-host" version)"

# ------------------------------------------------------------------ Proxmox API token
if [ "$PLATFORM" = "proxmox" ]; then
  [ -n "$PVE_NODE" ] || PVE_NODE="$(hostname -s)"
  if [ -z "$PVE_TOKEN_SECRET" ]; then
    step "Creating a Proxmox API token for pc-host@pve"
    command -v pveum >/dev/null 2>&1 || die "pveum not found; pass --pve-token-id and --pve-token-secret"
    pveum user add pc-host@pve --comment "Private Compute host agent" >/dev/null 2>&1 || true
    pveum acl modify / --users pc-host@pve --roles PVEVMAdmin,PVEDatastoreUser,PVEAuditor >/dev/null
    pveum acl modify /sdn --users pc-host@pve --roles PVESDNUser >/dev/null 2>&1 || true
    pveum user token remove pc-host@pve agent >/dev/null 2>&1 || true
    out="$(pveum user token add pc-host@pve agent --privsep 0 --comment "Private Compute" --output-format json)"
    PVE_TOKEN_SECRET="$(printf '%s' "$out" | sed -n 's/.*"value"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')"
    [ -n "$PVE_TOKEN_SECRET" ] || die "could not read the new API token"
    PVE_TOKEN_ID="pc-host@pve!agent"
  fi
  [ -n "$PVE_TOKEN_ID" ] || die "--pve-token-id is required with --pve-token-secret"
  if [ -r /etc/pve/pve-root-ca.pem ]; then
    install -m 0640 -o root -g "$(id -gn "$SVC_USER")" /etc/pve/pve-root-ca.pem "$CONFIG_DIR/pve-root-ca.pem"
  fi
fi

# ------------------------------------------------------------------ register
if [ -f "$CONFIG" ] && [ -z "$CODE" ]; then
  say "Already registered ($CONFIG)."
elif [ -n "$CODE" ]; then
  step "Registering this server"
  set -- register --code "$CODE" --platform "$PLATFORM" --server "$PC_SERVER" --config "$CONFIG"
  [ -n "$NAME" ] && set -- "$@" --name "$NAME"
  if [ "$PLATFORM" = "mock" ]; then
    set -- "$@" --data-dir "$STATE_DIR/mock"
  elif [ "$PLATFORM" = "proxmox" ]; then
    set -- "$@" --pve-url "https://127.0.0.1:8006" --pve-node "$PVE_NODE" --pve-token-id "$PVE_TOKEN_ID"
    [ -n "$PVE_STORAGE" ] && set -- "$@" --pve-storage "$PVE_STORAGE"
    [ -n "$PVE_BACKUP_STORAGE" ] && set -- "$@" --pve-backup-storage "$PVE_BACKUP_STORAGE"
    [ -n "$PVE_TEMPLATE" ] && set -- "$@" --pve-template "$PVE_TEMPLATE"
    [ -f "$CONFIG_DIR/pve-root-ca.pem" ] && set -- "$@" --pve-ca-file "$CONFIG_DIR/pve-root-ca.pem"
  fi
  # The secret travels through the environment, never through the process list.
  PVE_TOKEN_SECRET="$PVE_TOKEN_SECRET" "$BIN_DIR/pc-host" "$@" || {
    # The same command run again, e.g. after a lost SSH connection: its code is used up, but it did its work.
    [ "$PLATFORM" = "pc" ] && [ -f "$CONFIG" ] || die "registration failed"
    say "Keeping the connection this computer already has."
  }
else
  say "No --code given: register later with  pc-host register --code PCR-XXXX-XXXX-XXXX"
fi
[ -f "$CONFIG" ] && chown "$SVC_USER" "$CONFIG" && chmod 0600 "$CONFIG"

# ------------------------------------------------------------------ desktop (--platform pc)
if [ "$PLATFORM" = "pc" ]; then
  step "Installing the desktop (a few minutes)"
  # Ubuntu restarts running services after any package change unless told not to: other people's work may depend on them.
  export DEBIAN_FRONTEND=noninteractive NEEDRESTART_SUSPEND=1
  # xrdp listens on every address until it is configured below: keep it from starting before that.
  if has_systemd && [ ! -f /etc/xrdp/xrdp.ini ]; then systemctl mask xrdp >/dev/null 2>&1; fi
  # A new VPS is often still updating itself: wait for that instead of failing.
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do apt-get update -qq && break || sleep 10; done
  install_packages() { apt-get install -y -qq --no-install-recommends --no-remove -o DPkg::Lock::Timeout=900 "$@" >/dev/null; }
  install_packages curl ca-certificates xrdp xorgxrdp dbus-x11 fuse3 \
    xfce4 xfce4-terminal xfce4-notifyd mousepad adwaita-icon-theme fonts-noto-core fonts-noto-color-emoji ||
    die "installing the desktop packages failed"
  if [ "$ARCH" = "x64" ] && ! command -v google-chrome >/dev/null 2>&1; then
    # The desktop works without it, so a problem here does not stop the installation.
    chmod 755 "$TMP"
    if ! (fetch "https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb" "$TMP/chrome.deb" &&
      install_packages "$TMP/chrome.deb"); then
      say "Google Chrome could not be installed: add a browser yourself later."
    fi
  fi
  sed -i 's#^port=3389$#port=tcp://127.0.0.1:3389#' /etc/xrdp/xrdp.ini
  grep -q '^port=tcp://127.0.0.1:3389$' /etc/xrdp/xrdp.ini || die "/etc/xrdp/xrdp.ini has its own port setting: set port=tcp://127.0.0.1:3389 there"
  usermod -aG ssl-cert xrdp # may read the certificate key
  if ! id "$DESKTOP_USER" >/dev/null 2>&1; then
    useradd --create-home --shell /bin/bash "$DESKTOP_USER"
    DESKTOP_PASSWORD="$(LC_ALL=C tr -dc 'a-hjkmnp-zA-HJKMNP-Z2-9' </dev/urandom | head -c 16)"
    printf '%s:%s\n' "$DESKTOP_USER" "$DESKTOP_PASSWORD" | chpasswd
  fi
  home="$(getent passwd "$DESKTOP_USER" | cut -d: -f6)"
  if [ ! -e "$home/.xsession" ]; then
    echo 'exec startxfce4' >"$home/.xsession"
    chown "$DESKTOP_USER:" "$home/.xsession"
  fi
  if has_systemd; then
    systemctl unmask xrdp >/dev/null 2>&1
    systemctl enable xrdp >/dev/null 2>&1
    systemctl restart xrdp
  fi
fi

# ------------------------------------------------------------------ systemd service
if [ "$SERVICE" = "1" ]; then
  has_systemd || die "systemd is required for the service (use --no-service and run: pc-host run)"
  step "Installing the pc-host service"
  cat >"$UNIT" <<EOF
[Unit]
Description=Private Compute host agent
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=0

[Service]
Type=simple
User=$SVC_USER
Environment=PC_HOST_CONFIG=$CONFIG
Environment=PC_LOG_LEVEL=info
ExecStart=$NODE_BIN $PREFIX/pc-host.mjs run
Restart=always
RestartSec=5
TimeoutStopSec=30
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictNamespaces=yes
RestrictSUIDSGID=yes
LockPersonality=yes
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
CapabilityBoundingSet=
ReadWritePaths=$CONFIG_DIR $STATE_DIR

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable pc-host >/dev/null 2>&1
  if [ -f "$CONFIG" ]; then
    systemctl restart pc-host
    sleep 2
    systemctl --no-pager --lines=5 status pc-host || true
  fi
fi

step "Done"
if [ -f "$CONFIG" ]; then
  if [ "$PLATFORM" = "pc" ]; then
    say "This computer is connected. Open it from Private Compute in any browser."
    if [ -n "$DESKTOP_PASSWORD" ]; then
      say "Sign in to it with (shown only now):"
      say "  User name: $DESKTOP_USER"
      say "  Password:  $DESKTOP_PASSWORD"
    else
      say "Sign in to it as $DESKTOP_USER with its present password (new one: sudo passwd $DESKTOP_USER)."
    fi
  else
    say "This server is connected. It appears as Online in Servers within a few seconds."
  fi
else
  say "Next: pc-host register --code PCR-XXXX-XXXX-XXXX  then  systemctl start pc-host"
fi
