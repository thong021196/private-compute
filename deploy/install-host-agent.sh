#!/bin/sh
# Private Compute — installer for Linux: a Proxmox VE server, an Ubuntu server or VPS that is shared out as a computer
# per person (`--platform incus`), or one Ubuntu/Debian computer (`--platform pc`).
#
#   curl -fsSL https://<gateway>/install/linux | sudo sh -s -- --code PCR-XXXX-XXXX-XXXX
#
# What it does (idempotent, safe to re-run for upgrades):
#   1. installs a pinned Node.js 22 runtime in /opt/pc-host/node (checksum-verified, from nodejs.org);
#   2. downloads the single-file agent from the gateway (/downloads/pc-host.mjs, checksum-verified);
#   3. on Proxmox VE, creates a least-privilege API token for user pc-host@pve (unless you pass one);
#   4. registers this server with the one-time code (config in /etc/pc-host, mode 0600, user pc-host);
#   5. with `--platform pc`, sets up the desktop people open in the browser: Xfce, Google Chrome and xrdp, which
#      listens on this computer only (no port is opened), an account to sign in with, and the service through which
#      AI agents act as that account when the company lets them. Services already running
#      on the computer are not restarted and no installed package is removed;
#   6. installs and starts the systemd service `pc-host` (hardened, runs as the pc-host user);
#   7. with `--platform incus`, first sets up Incus (containers) with storage and a network of their own, and a
#      certificate that lets the agent into its own Incus project only; last, makes the template (below).
#
# `--ubuntu-template` (no code needed) makes the template Ubuntu computers are created from, or a fresh one. On a Proxmox
# VE server it downloads Ubuntu's cloud image, elsewhere it installs Ubuntu from its package archive; then it runs this
# script inside with `--platform template`.
#
# Options:
#   --server URL            gateway URL (default: the gateway that served this script)
#   --code CODE             registration code from Servers › Connect server
#   --platform P            proxmox | incus | pc | mock (default: proxmox when pveversion exists)
#   --beside                with `--platform incus`: this server also does other work (e.g. Docker), which goes first.
#                           Takes a small fixed part of the disk and of the memory. Settings of Docker and of the
#                           server's firewall are not changed, and nothing is restarted
#   --user NAME             with `--platform pc`: account people sign in with (default: pc; created when missing)
#   --name NAME             display name (default: hostname)
#   --pve-token-id ID       existing Proxmox API token id (user@realm!token); --pve-token-secret SECRET
#   --pve-node NODE         Proxmox node name (default: short hostname)
#   --pve-storage S         VM disk storage (default: local-lvm); --pve-backup-storage S (default: local)
#   --pve-bridge B          network of the computers made from the Ubuntu template (default: vmbr0)
#   --ubuntu-template       make the Ubuntu template on this server
#   --no-service            do not install the systemd unit (containers, testing)
#   --uninstall [--purge]   remove the agent (and with --purge its configuration)
#   --delete-computers      with --uninstall, on a server connected with --beside: also delete people's computers with
#                           everything in them, and all that was installed for them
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
# With --platform incus. The project (also its storage), the network and the template: apps/host-agent/src/drivers/incus.ts
INCUS=private-compute
BRIDGE=pcbr0
TEMPLATE=ubuntu-desktop
FIREWALL=/etc/systemd/system/pc-host-firewall.service
# With --beside: the memory computers may have together, and the packages that were not here before.
BESIDE_DIR=/etc/pc-host-beside

CODE=""
PLATFORM=""
NAME=""
SERVICE=1
UNINSTALL=0
PURGE=0
BESIDE=0
DELETE_COMPUTERS=0
PVE_TOKEN_ID=""
PVE_TOKEN_SECRET=""
PVE_NODE=""
PVE_STORAGE=""
PVE_BACKUP_STORAGE=""
PVE_BRIDGE=vmbr0
UBUNTU_TEMPLATE=0
DESKTOP_USER=pc
DESKTOP_PASSWORD=""

say() { printf '%s\n' "$*"; }
step() { printf '\n==> %s\n' "$*"; }
die() {
  printf 'Error: %s\n' "$*" >&2
  exit 1
}
trusted() { incus config trust list --format csv --columns nf | sed -n 's/^pc-host,//p'; }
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
    --pve-bridge) need "$@"; PVE_BRIDGE="$2"; shift 2 ;;
    --ubuntu-template) UBUNTU_TEMPLATE=1; shift ;;
    --no-service) SERVICE=0; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    --purge) PURGE=1; shift ;;
    --beside) BESIDE=1; shift ;;
    --delete-computers) DELETE_COMPUTERS=1; shift ;;
    -h | --help)
      sed -n '2,45p' "$0" 2>/dev/null || true
      exit 0
      ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done

[ "$(id -u)" = "0" ] || die "run as root, e.g. curl -fsSL <url> | sudo sh -s -- --code PCR-XXXX-XXXX-XXXX"

has_systemd() { [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; }

packages() { dpkg-query -W -f '${db:Status-Abbrev} ${Package}\n' | sed -n 's/^ii  *//p' | sort -u; }

# What somebody else keeps in the Incus or ZFS that --beside installed. Prints nothing when there is nothing.
others() {
  if command -v incus >/dev/null 2>&1; then
    # No answer is no proof that it is empty.
    incus storage list --format csv || echo unknown
    incus list --all-projects --format csv || echo unknown
    incus image list --all-projects --format csv || echo unknown
    incus project list --format csv | grep -v '^default[ ,]' || true
    incus network list --format csv | grep ',YES,' || true
  fi
  ! command -v zpool >/dev/null 2>&1 || zpool list -H
}

# Everything --beside brought, and nothing else.
delete_computers() {
  step "Deleting people's computers and what was installed for them"
  if command -v incus >/dev/null 2>&1; then
    for c in $(trusted); do incus config trust remove "$c"; done
    if incus project show "$INCUS" >/dev/null 2>&1; then
      for i in $(incus list --project "$INCUS" --format csv --columns n); do incus delete --force --project "$INCUS" "$i"; done
      for i in $(incus image list --project "$INCUS" --format csv --columns F); do incus image delete --project "$INCUS" "$i"; done
      incus project delete "$INCUS"
    fi
    ! incus network show "$BRIDGE" >/dev/null 2>&1 || incus network delete "$BRIDGE"
    ! incus storage show "$INCUS" >/dev/null 2>&1 || incus storage delete "$INCUS"
  fi
  systemctl disable --now pc-host-firewall >/dev/null 2>&1 || true
  rm -f "$FIREWALL" /etc/pc-host-firewall.nft
  systemctl daemon-reload
  if [ -s "$BESIDE_DIR/packages" ] && [ -n "$(others 2>/dev/null)" ]; then
    say "Incus or ZFS on this server now also holds something else, so both stay as they are."
    rm -f "$BESIDE_DIR/zfs"
  elif [ -s "$BESIDE_DIR/packages" ]; then
    export DEBIAN_FRONTEND=noninteractive NEEDRESTART_SUSPEND=1
    packages | comm -12 - "$BESIDE_DIR/packages" >"$BESIDE_DIR/remove"
    # Something installed since may need them: then they stay.
    # shellcheck disable=SC2046
    if apt-get -s purge $(cat "$BESIDE_DIR/remove") | awk '/^(Purg|Remv) / { print $2 }' | sort -u |
      comm -23 - "$BESIDE_DIR/remove" | grep -q .; then
      say "Other programs now use the packages installed for the computers, so those stay: $(tr '\n' ' ' <"$BESIDE_DIR/remove")"
    else
      # The packages leave Incus running when they go.
      systemctl stop incus.socket incus-user.socket incus-startup.service incus.service incus-user.service lxcfs.service \
        2>/dev/null || true
      apt-get purge -y -qq -o DPkg::Lock::Timeout=900 $(cat "$BESIDE_DIR/remove") >/dev/null
      for family in inet bridge; do nft delete table "$family" incus 2>/dev/null || true; done
      # Incus leaves small mounts of its own behind.
      awk '$2 ~ "^/var/lib/(incus|lxcfs)(/|$)" { print $2 }' /proc/mounts | sort -r | while read -r m; do umount -l "$m"; done
      systemctl daemon-reload
      systemctl reset-failed "lxcfs*" "incus*" 2>/dev/null || true
      rm -rf --one-file-system /var/lib/incus /var/lib/lxcfs /var/log/incus /var/cache/incus
    fi
  fi
  if [ -f "$BESIDE_DIR/zfs" ]; then
    rm -f /etc/modprobe.d/pc-host-zfs.conf
    modprobe -r zfs 2>/dev/null || true
  fi
  rm -rf "$BESIDE_DIR"
  userdel "$SVC_USER" 2>/dev/null || true
  ! command -v incus >/dev/null 2>&1 && { groupdel incus; groupdel incus-admin; } 2>/dev/null || true
}

# ------------------------------------------------------------------ uninstall
if [ "$UNINSTALL" = "1" ]; then
  step "Removing the compute.kong.ltd host agent"
  if has_systemd && [ -f "$UNIT" ]; then
    systemctl disable --now pc-host >/dev/null 2>&1 || true
    systemctl disable --now pc-desktop.socket >/dev/null 2>&1 || true
    systemctl stop pc-desktop.service >/dev/null 2>&1 || true
    rm -f "$UNIT" /etc/systemd/system/pc-desktop.socket /etc/systemd/system/pc-desktop.service
    systemctl daemon-reload
  fi
  [ ! -f /etc/pam.d/xrdp-sesman ] || sed -i "\\#$PREFIX/session-login#d" /etc/pam.d/xrdp-sesman
  rm -rf "$PREFIX" "$BIN_DIR/pc-host" /var/lib/pc-desktop
  if [ "$PURGE" = "1" ]; then
    rm -rf "$CONFIG_DIR" "$STATE_DIR"
    say "Configuration removed. Remove the server in the admin console (Servers) as well."
  else
    say "Configuration kept in $CONFIG_DIR (use --purge to remove it)."
  fi
  if [ "$DELETE_COMPUTERS" = "1" ]; then
    delete_computers
  elif [ -f "$FIREWALL" ]; then
    for c in $(trusted); do incus config trust remove "$c"; done
    say "People's computers stay and keep running. To delete them with everything in them, for good:"
    say "  incus delete --force --project $INCUS \$(incus list --project $INCUS --format csv --columns n)"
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
  if [ -f "$FIREWALL" ]; then
    PLATFORM=incus
  elif command -v pveversion >/dev/null 2>&1; then
    PLATFORM=proxmox
  else
    die "this server does not look like Proxmox VE. For an Ubuntu server or VPS pass --platform incus (a computer for each person) or --platform pc (one computer). Windows Hyper-V servers use the PowerShell installer"
  fi
fi
case "$PLATFORM" in proxmox | incus | pc | template | mock) ;; *) die "--platform must be proxmox, incus, pc or mock on Linux" ;; esac
if [ "$PLATFORM" = "pc" ]; then
  command -v apt-get >/dev/null 2>&1 || die "--platform pc needs Ubuntu or Debian"
  printf '%s' "$DESKTOP_USER" | grep -Eq '^[a-z][a-z0-9_-]{0,31}$' || die "invalid --user: $DESKTOP_USER"
  [ "$DESKTOP_USER" != "root" ] || die "--user must be an ordinary account, not root"
  if [ ! -f /etc/xrdp/xrdp.ini ]; then
    [ "$(df -Pk / | awk 'NR == 2 { print int($4 / 1048576) }')" -ge 5 ] || die "at least 5 GB of free disk space is needed"
    if ss -Hltn 'sport = :3389' 2>/dev/null | grep -q .; then die "another program already uses port 3389 on this computer"; fi
  elif grep -q '^port=3389$' /etc/xrdp/xrdp.ini && systemctl is-active -q xrdp 2>/dev/null; then
    die "xrdp is already set up here and open to the network. compute.kong.ltd needs it on this computer only: set port=tcp://127.0.0.1:3389 in /etc/xrdp/xrdp.ini, then run this again"
  fi
fi

[ "$BESIDE" = 0 ] || [ "$PLATFORM" = "incus" ] || die "--beside goes with --platform incus"
free_gb() { df -Pk /var/lib | awk 'NR == 2 { print int($4 / 1048576) }'; }
if [ "$PLATFORM" = "incus" ]; then
  [ ! -d "$BESIDE_DIR" ] || BESIDE=1
  case "$(. /etc/os-release && echo "$ID $VERSION_ID")" in
    "ubuntu 2"[4-9].* | "ubuntu "[3-9][0-9].*) ;;
    *) die "this needs Ubuntu 24.04 or newer" ;;
  esac
  has_systemd || die "systemd is needed"
  # Nor when an earlier run of --beside was cut short: what it has set up already is not in the way.
  if [ ! -f "$FIREWALL" ] && [ ! -f "$BESIDE_DIR/ram" ]; then
    ! systemd-detect-virt -cq || die "this server is itself a container and cannot be shared out. Rent a VPS of the kind KVM"
    [ ! -d /opt/private-compute/app ] || die "the compute.kong.ltd website runs on this server. People's computers need a server of their own"
    if [ "$BESIDE" = "1" ]; then
      # Ubuntu has an `lxc` command even without LXD, and running it would install LXD.
      ! command -v incus >/dev/null 2>&1 && [ ! -e /snap/bin/lxc ] || die "Incus or LXD is already used on this server"
      modinfo zfs >/dev/null 2>&1 || die "the kernel of this server has no ZFS"
      [ "$(awk '/^MemAvailable/ { print int($2 / 1024) }' /proc/meminfo)" -ge 8192 ] || die "at least 8 GB of free memory is needed next to what already runs here"
      [ "$(free_gb)" -ge 24 ] || die "at least 24 GB of free disk space is needed next to what is already here"
      [ -n "$(ip -4 route show default)" ] || die "this server has no route to the internet"
    else
      # Docker closes the network for them, and whatever else runs here would share the server with them.
      ! command -v docker >/dev/null 2>&1 || die "Docker is installed here. People's computers need an empty server. To add a few light ones next to what runs here, choose \"An Ubuntu VPS that already runs other things\" in Servers › Connect server"
      [ "$(awk '/^MemTotal/ { print int($2 / 1024) }' /proc/meminfo)" -ge 4608 ] || die "at least 6 GB of memory is needed"
      [ "$(free_gb)" -ge 60 ] || die "at least 60 GB of free disk space is needed"
    fi
    ! ss -Hltn 'sport = :8443' | grep -q . || die "another program already uses port 8443 on this server"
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

TMP="$(mktemp -d -p "$([ "$UBUNTU_TEMPLATE" = 1 ] || [ "$PLATFORM" = incus ] && echo /var/tmp || echo "${TMPDIR:-/tmp}")")"
trap 'rm -rf "$TMP"' EXIT
trap 'exit 1' HUP INT TERM

# ------------------------------------------------------------------ Ubuntu template
incus_template() {
  step "Making the Ubuntu desktop people's computers start from (10 to 20 minutes)"
  root="$TMP/image/rootfs"
  mirror=http://archive.ubuntu.com/ubuntu
  [ "$ARCH" = "x64" ] || mirror=http://ports.ubuntu.com/ubuntu-ports
  mkdir -p "$TMP/image/templates"
  # Ubuntu's own packages, checked against the keys of this server. Without AppArmor in the computer, with its rule for
  # Chrome, that browser does not start: it could not lock its tabs in.
  # It fetches packages one by one with wget, which waits two minutes for each address of the archive that does not answer.
  printf 'prefer_family = IPv4\nconnect_timeout = 10\nread_timeout = 60\ntries = 5\n' >"$TMP/wgetrc"
  WGETRC="$TMP/wgetrc" debootstrap --variant=minbase --components=main,universe \
    --include=systemd-sysv,apparmor,dbus,systemd-resolved,libpam-systemd,ca-certificates,curl,iproute2,iputils-ping,tzdata,nano,less,unzip,unattended-upgrades \
    noble "$root" "$mirror" >"$TMP/debootstrap.log" 2>&1 || {
    tail -5 "$TMP/debootstrap.log" >&2
    die "installing Ubuntu failed"
  }
  rm -f "$root/etc/apt/sources.list"
  cat >"$root/etc/apt/sources.list.d/ubuntu.sources" <<EOF
Types: deb
URIs: $mirror
Suites: noble noble-updates noble-security
Components: main restricted universe multiverse
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg
EOF
  printf '[Match]\nName=eth0\n\n[Network]\nDHCP=ipv4\n' >"$root/etc/systemd/network/eth0.network"
  mkdir -p "$root/run/systemd/resolve" "$root$PREFIX"
  cat /etc/resolv.conf >"$root/run/systemd/resolve/stub-resolv.conf"
  [ ! -d "$PREFIX/node" ] || cp -a "$PREFIX/node" "$root$PREFIX/" # downloaded and checked already
  fetch "$PC_SERVER/install/linux" "$root/root/install.sh"
  cat >"$TMP/inside.sh" <<EOF
set -e
mount --make-rprivate /
mount -t proc proc '$root/proc'
mount -t devpts devpts '$root/dev/pts'
exec chroot '$root' /usr/bin/env -i HOME=/root PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C.UTF-8 DEBIAN_FRONTEND=noninteractive /bin/sh -ec '
  apt-get update -qq
  apt-get upgrade -y -qq >/dev/null
  systemctl enable systemd-networkd systemd-resolved >/dev/null 2>&1
  sh /root/install.sh --platform template --server "$PC_SERVER"
  rm /root/install.sh
  apt-get clean'
EOF
  # With processes and mounts of its own, which are gone when it ends.
  unshare --mount --pid --fork --kill-child /bin/sh "$TMP/inside.sh" || die "preparing Ubuntu failed"
  : >"$root/etc/machine-id" # empty: every computer becomes one of its own at its first start
  apps=""
  [ ! -e "$root/opt/google/chrome/chrome" ] || apps="Google Chrome"
  echo '{{ container.name }}' >"$TMP/image/templates/hostname.tpl"
  cat >"$TMP/image/metadata.yaml" <<EOF
architecture: $(uname -m)
creation_date: $(date +%s)
properties:
  description: Ubuntu 24.04 desktop
  apps: "$apps"
templates:
  /etc/hostname:
    when: [create]
    template: hostname.tpl
EOF
  tar -C "$TMP/image" --numeric-owner --xattrs --zstd --exclude='rootfs/run/*' --exclude='rootfs/tmp/*' \
    --exclude='rootfs/var/lib/apt/lists/*' -cf "$TMP/image.tar.zst" metadata.yaml templates rootfs
  incus image import "$TMP/image.tar.zst" --project "$INCUS" --alias "$TEMPLATE-new" >/dev/null ||
    die "Incus did not accept the template"
  # Computers made from the earlier one do not need it any more.
  incus image delete "$TEMPLATE" --project "$INCUS" >/dev/null 2>&1 || true
  incus image alias rename "$TEMPLATE-new" "$TEMPLATE" --project "$INCUS"
}

if [ "$UBUNTU_TEMPLATE" = "1" ] && [ "$PLATFORM" = "incus" ]; then
  [ -f "$FIREWALL" ] || die "connect this server first: Servers › Connect server"
  incus_template
  step "Done"
  say "New computers on this server start from it."
  exit 0
fi
if [ "$UBUNTU_TEMPLATE" = "1" ]; then
  command -v qm >/dev/null 2>&1 || die "--ubuntu-template runs on a Proxmox VE server"
  [ "$ARCH" = "x64" ] || die "--ubuntu-template needs an Intel or AMD server"
  [ "$(df -Pk /var/tmp | awk 'NR == 2 { print int($4 / 1048576) }')" -ge 12 ] || die "at least 12 GB of free space is needed in /var/tmp"
  step "Installing the tool that edits disk images"
  # The DHCP clients are what gives it a network: which of the two it takes along depends on its version.
  apt-get update -qq || true
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends libguestfs-tools isc-dhcp-client \
    dhcpcd-base >/dev/null || die "installing libguestfs-tools failed"
  step "Downloading Ubuntu 24.04"
  image=ubuntu-24.04-server-cloudimg-amd64.img
  images="${PC_UBUNTU_IMAGES:-https://cloud-images.ubuntu.com/releases/noble/release}"
  fetch "$images/$image" "$TMP/$image"
  fetch "$images/SHA256SUMS" "$TMP/SHA256SUMS"
  (cd "$TMP" && grep "[ *]$image\$" SHA256SUMS | sha256sum -c - >/dev/null) || die "Ubuntu image checksum mismatch"

  step "Installing the desktop in it (10 to 30 minutes)"
  cat >"$TMP/inside.sh" <<EOF
#!/bin/sh
set -e
growpart /dev/sda 1
resize2fs /dev/sda1
curl -fsSL --retry 3 -o /root/install.sh '$PC_SERVER/install/linux'
sh /root/install.sh --platform template --server '$PC_SERVER'
rm /root/install.sh
# The server's agent reaches the computers through it.
DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends qemu-guest-agent >/dev/null
apt-get clean
cloud-init clean --logs
: >/etc/machine-id # empty: every copy becomes a computer of its own at its first start
ln -sf /etc/machine-id /var/lib/dbus/machine-id
EOF
  qemu-img resize -q "$TMP/$image" 24G # smaller than the smallest computer
  TMPDIR="$TMP" virt-customize -q -a "$TMP/$image" --smp 2 --memsize 2048 --run "$TMP/inside.sh" ||
    die "preparing the image failed"

  step "Handing it to Proxmox VE"
  storage="${PVE_STORAGE:-local-lvm}"
  name=ubuntu-desktop
  old="$(qm list | awk -v n="$name" '$2 == n { print $1 }')"
  vmid="$(pvesh get /cluster/nextid)"
  if ! (qm create "$vmid" --name "$name-$vmid" --ostype l26 --cores 2 --memory 4096 --agent enabled=1 \
    --scsihw virtio-scsi-single --net0 "virtio,bridge=$PVE_BRIDGE" --description "Google Chrome" >/dev/null &&
    qm set "$vmid" --scsi0 "$storage:0,import-from=$TMP/$image,discard=on" --ide2 "$storage:cloudinit" \
      --boot order=scsi0 --ipconfig0 ip=dhcp --ciupgrade 0 >/dev/null && qm template "$vmid" >/dev/null); then
    qm destroy "$vmid" >/dev/null 2>&1 || true
    die "Proxmox VE did not accept the template (storage: $storage, network: $PVE_BRIDGE)"
  fi
  for o in $old; do qm set "$o" --name "$name-$o" >/dev/null; done
  qm set "$vmid" --name "$name" >/dev/null
  step "Done"
  say "The template $name (VM $vmid) appears in compute.kong.ltd within a minute."
  [ -z "$old" ] || say "Computers made from the earlier one are not affected. You can delete it: VM $old"
  exit 0
fi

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

if [ "$PLATFORM" = "template" ]; then
  # The server's agent calls it as root (apps/host-agent/src/desktop/guest.ts).
  printf '#!/bin/sh\nexec %s %s "$@"\n' "$NODE_BIN" "$PREFIX/pc-host.mjs" >"$BIN_DIR/pc-host"
else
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
fi
chmod 0755 "$BIN_DIR/pc-host"
say "Installed pc-host $("$BIN_DIR/pc-host" version)"

# ------------------------------------------------------------------ Proxmox API token
if [ "$PLATFORM" = "proxmox" ]; then
  [ -n "$PVE_NODE" ] || PVE_NODE="$(hostname -s)"
  if [ -z "$PVE_TOKEN_SECRET" ]; then
    step "Creating a Proxmox API token for pc-host@pve"
    command -v pveum >/dev/null 2>&1 || die "pveum not found; pass --pve-token-id and --pve-token-secret"
    pveum user add pc-host@pve --comment "compute.kong.ltd host agent" >/dev/null 2>&1 || true
    pveum acl modify / --users pc-host@pve --roles PVEVMAdmin,PVEDatastoreUser,PVEAuditor >/dev/null
    pveum acl modify /sdn --users pc-host@pve --roles PVESDNUser >/dev/null 2>&1 || true
    pveum user token remove pc-host@pve agent >/dev/null 2>&1 || true
    out="$(pveum user token add pc-host@pve agent --privsep 0 --comment "compute.kong.ltd" --output-format json)"
    PVE_TOKEN_SECRET="$(printf '%s' "$out" | sed -n 's/.*"value"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')"
    [ -n "$PVE_TOKEN_SECRET" ] || die "could not read the new API token"
    PVE_TOKEN_ID="pc-host@pve!agent"
  fi
  [ -n "$PVE_TOKEN_ID" ] || die "--pve-token-id is required with --pve-token-secret"
  if [ -r /etc/pve/pve-root-ca.pem ]; then
    install -m 0640 -o root -g "$(id -gn "$SVC_USER")" /etc/pve/pve-root-ca.pem "$CONFIG_DIR/pve-root-ca.pem"
  fi
fi

# ------------------------------------------------------------------ Incus: storage, network, and what the agent may do
if [ "$PLATFORM" = "incus" ]; then
  if [ "$BESIDE" = "1" ] && [ ! -f "$BESIDE_DIR/ram" ]; then
    mkdir -p "$BESIDE_DIR"
    # A server that uses ZFS itself has its own settings for it.
    [ -d /sys/module/zfs ] || touch "$BESIDE_DIR/zfs"
    # Half of what is free now, the same for good: the work already here may need more later. Written last: with it,
    # the same command can go on after it was cut short.
    awk '/^MemAvailable/ { print int($2 / 2048) }' /proc/meminfo >"$BESIDE_DIR/ram"
  fi
  if ! command -v incus >/dev/null 2>&1 || ! command -v zpool >/dev/null 2>&1; then
    step "Installing Incus, which runs people's computers (a few minutes)"
    export DEBIAN_FRONTEND=noninteractive NEEDRESTART_SUSPEND=1
    # ZFS would take half of the memory as a cache.
    [ "$BESIDE" = "1" ] && [ ! -f "$BESIDE_DIR/zfs" ] ||
      echo 'options zfs zfs_arc_max=536870912' >/etc/modprobe.d/pc-host-zfs.conf
    for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do apt-get update -qq && break || sleep 10; done
    set -- incus incus-client dnsmasq-base zfsutils-linux nftables debootstrap openssl zstd
    if [ "$BESIDE" = "1" ]; then
      # What this will add, and no more: a removal takes these away again.
      apt-get install -s --no-install-recommends --no-remove "$@" | awk '$1 == "Inst" && $3 ~ /^\(/ { print $2 }' |
        sort -u - "$([ -f "$BESIDE_DIR/packages" ] && echo "$BESIDE_DIR/packages" || echo /dev/null)" >"$BESIDE_DIR/adding"
      mv "$BESIDE_DIR/adding" "$BESIDE_DIR/packages"
    fi
    apt-get install -y -qq --no-install-recommends --no-remove -o DPkg::Lock::Timeout=900 "$@" >/dev/null ||
      die "installing Incus failed"
  fi
  modprobe zfs || die "the kernel of this server has no ZFS. Ubuntu's own does: apt-get install linux-generic, restart, run this again"
  if ! incus storage show "$INCUS" >/dev/null 2>&1; then
    # What is left on the disk is for the server itself.
    size="$(($(free_gb) - 15))"
    if [ "$BESIDE" = "1" ]; then
      size="$((size + 2))" # the server has shown already how much it needs
      [ "$size" -ge 8 ] || die "at least 24 GB of free disk space is needed next to what is already here"
      [ "$size" -le 60 ] || size=60
    fi
    incus storage create "$INCUS" zfs "size=${size}GiB" >/dev/null
    fallocate -l "${size}G" "/var/lib/incus/disks/$INCUS.img" # taken for good, so that it cannot run out later
  fi
  incus network show "$BRIDGE" >/dev/null 2>&1 || incus network create "$BRIDGE" ipv4.nat=true ipv6.address=none >/dev/null
  # Computers in this project cannot be given anything of the server, whoever asks.
  incus project show "$INCUS" >/dev/null 2>&1 ||
    incus project create "$INCUS" -c features.networks=false -c restricted=true \
      -c restricted.containers.privilege=isolated -c restricted.devices.nic=managed -c restricted.devices.disk=managed \
      -c "restricted.networks.access=$BRIDGE" >/dev/null
  incus config set core.https_address 127.0.0.1:8443
  if [ "$BESIDE" = "0" ] && command -v ufw >/dev/null 2>&1 && ufw status | grep -q '^Status: active'; then
    ufw allow in on "$BRIDGE" >/dev/null # the rules below are stricter
    ufw route allow in on "$BRIDGE" >/dev/null
  fi
  # People's computers may use the internet, and nothing of the server but its name and address service. They cannot
  # reach each other or the provider's data about this server (169.254.169.254); nobody outside can reach them.
  beyond="ip daddr 169.254.0.0/16 drop"
  rules=""
  if [ "$BESIDE" = "1" ]; then
    # Nor may they reach the other work here, its networks, or a private network this server is in: only the internet.
    wan="$(ip -4 route show default | sed -n '1s/.* dev \([^ ]*\).*/\1/p')"
    beyond="oifname != \"$wan\" drop
    iifname \"$BRIDGE\" ip daddr { 10.0.0.0/8, 100.64.0.0/10, 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16 } drop"
    # Docker and ufw turn away what they do not know. These rules are about the computers' own network only, are added
    # next to the ones that are there, and go when this service stops.
    if command -v iptables >/dev/null 2>&1; then
      while read -r chain rule; do
        rules="$rules
ExecStart=/bin/sh -c 'iptables -w -C $chain $rule 2>/dev/null || iptables -w -I $chain $rule'
ExecStop=-/bin/sh -c 'iptables -w -D $chain $rule'"
      done <<EOF
FORWARD -i $BRIDGE -o $wan -j ACCEPT
FORWARD -i $wan -o $BRIDGE -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT
INPUT -i $BRIDGE -p udp -m multiport --dports 53,67 -j ACCEPT
INPUT -i $BRIDGE -p tcp --dport 53 -j ACCEPT
EOF
    fi
    rules="$rules
ExecStop=-/usr/sbin/nft delete table inet pc_host"
  fi
  cat >/etc/pc-host-firewall.nft <<EOF
table inet pc_host
delete table inet pc_host
table inet pc_host {
  chain input {
    type filter hook input priority filter - 1
    iifname != "$BRIDGE" accept
    ct state established,related accept
    udp dport { 53, 67 } accept
    tcp dport 53 accept
    drop
  }
  chain forward {
    type filter hook forward priority filter - 1
    ct state established,related accept
    oifname "$BRIDGE" drop
    iifname "$BRIDGE" $beyond
  }
}
EOF
  cat >"$FIREWALL" <<EOF
[Unit]
Description=compute.kong.ltd: what people's computers may reach
DefaultDependencies=no
Before=network-pre.target incus.service
After=netfilter-persistent.service
Wants=network-pre.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/nft -f /etc/pc-host-firewall.nft$rules

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable pc-host-firewall >/dev/null 2>&1
  systemctl restart pc-host-firewall
fi

# ------------------------------------------------------------------ register
if [ -f "$CONFIG" ] && [ -z "$CODE" ]; then
  say "Already registered ($CONFIG)."
elif [ "$PLATFORM" = "template" ]; then
  SERVICE=0 # the Proxmox VE server's agent speaks for the computers made from it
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
    [ -f "$CONFIG_DIR/pve-root-ca.pem" ] && set -- "$@" --pve-ca-file "$CONFIG_DIR/pve-root-ca.pem"
  elif [ "$PLATFORM" = "incus" ]; then
    # A certificate for that project only. The agent keeps its key in its own configuration.
    keys="$(mktemp -d -p "$STATE_DIR")"
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 7300 -subj /CN=pc-host \
      -keyout "$keys/client.key" -out "$keys/client.crt" 2>/dev/null
    cp /var/lib/incus/server.crt "$keys/"
    chown -R "$SVC_USER" "$keys"
    before="$(trusted)"
    incus config trust add-certificate "$keys/client.crt" --name pc-host --restricted --projects "$INCUS"
    set -- "$@" --incus-dir "$keys"
    [ "$BESIDE" = "0" ] || set -- "$@" --beside-ram "$(cat "$BESIDE_DIR/ram")"
  fi
  # The secret travels through the environment, never through the process list.
  PVE_TOKEN_SECRET="$PVE_TOKEN_SECRET" "$BIN_DIR/pc-host" "$@" || {
    # The same command run again, e.g. after a lost SSH connection: its code is used up, but it did its work.
    case "$PLATFORM" in pc | incus) ;; *) die "registration failed" ;; esac
    if [ ! -f "$CONFIG" ]; then
      [ "$PLATFORM" = "pc" ] || for c in $(trusted); do incus config trust remove "$c"; done
      rm -rf "${keys:-}"
      die "registration failed"
    fi
    say "Keeping the connection it already has."
    kept=1
  }
  if [ "$PLATFORM" = "incus" ]; then
    rm -rf "$keys"
    # Only the certificate the agent uses from now on stays trusted.
    unused="$before"
    [ -z "${kept:-}" ] || unused="$(trusted | grep -vxF "$before" || true)"
    for c in $unused; do incus config trust remove "$c"; done
  fi
else
  say "No --code given: register later with  pc-host register --code PCR-XXXX-XXXX-XXXX"
fi
[ -f "$CONFIG" ] && chown "$SVC_USER" "$CONFIG" && chmod 0600 "$CONFIG"

# ------------------------------------------------------------------ desktop (--platform pc, template)
if [ "$PLATFORM" = "pc" ] || [ "$PLATFORM" = "template" ]; then
  step "Installing the desktop (a few minutes)"
  # Ubuntu restarts running services after any package change unless told not to: other people's work may depend on them.
  export DEBIAN_FRONTEND=noninteractive NEEDRESTART_SUSPEND=1
  # xrdp listens on every address until it is configured below: keep it from starting before that.
  if has_systemd && [ ! -f /etc/xrdp/xrdp.ini ]; then systemctl mask xrdp >/dev/null 2>&1; fi
  # A new VPS is often still updating itself: wait for that instead of failing.
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do apt-get update -qq && break || sleep 10; done
  install_packages() { apt-get install -y -qq --no-install-recommends --no-remove -o DPkg::Lock::Timeout=900 "$@" >/dev/null; }
  install_packages curl ca-certificates xrdp xorgxrdp dbus-x11 fuse3 xdotool x11-xserver-utils scrot xdg-utils libglib2.0-bin restic \
    xfce4 xfce4-terminal xfce4-notifyd mousepad adwaita-icon-theme fonts-noto-core fonts-noto-color-emoji ||
    die "installing the desktop packages failed"
  if [ "$ARCH" = "x64" ] && ! command -v google-chrome >/dev/null 2>&1; then
    # The desktop works without it, so a problem here does not stop the installation.
    chmod 755 "$TMP"
    if ! (fetch "https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb" "$TMP/chrome.deb" &&
      install_packages "$TMP/chrome.deb"); then
      say "Google Chrome could not be installed: add a browser yourself later."
    elif [ "$PLATFORM" = "template" ]; then
      # Ubuntu updates itself; without this line the browser would be left out.
      echo 'Unattended-Upgrade::Allowed-Origins { "Google LLC:stable"; };' >/etc/apt/apt.conf.d/52google-chrome
    fi
  fi
  # In a template it stays open to the server the computer is on, with a password only the system knows.
  if [ "$PLATFORM" = "pc" ]; then
    sed -i 's#^port=3389$#port=tcp://127.0.0.1:3389#' /etc/xrdp/xrdp.ini
    grep -q '^port=tcp://127.0.0.1:3389$' /etc/xrdp/xrdp.ini || die "/etc/xrdp/xrdp.ini has its own port setting: set port=tcp://127.0.0.1:3389 there"
  fi
  usermod -aG ssl-cert xrdp # may read the certificate key
  if ! id "$DESKTOP_USER" >/dev/null 2>&1; then
    useradd --create-home --shell /bin/bash "$DESKTOP_USER"
    if [ "$PLATFORM" = "pc" ]; then # in a template the account stays locked until a computer is made from it
      DESKTOP_PASSWORD="$(LC_ALL=C tr -dc 'a-hjkmnp-zA-HJKMNP-Z2-9' </dev/urandom | head -c 16)"
      printf '%s:%s\n' "$DESKTOP_USER" "$DESKTOP_PASSWORD" | chpasswd
    fi
  fi
  home="$(getent passwd "$DESKTOP_USER" | cut -d: -f6)"
  if [ ! -e "$home/.xsession" ]; then
    echo 'exec startxfce4' >"$home/.xsession"
    chown "$DESKTOP_USER:" "$home/.xsession"
  fi
  # Opening the computer from another window size is not a new monitor: no display settings dialog over the work.
  xfconf=/etc/xdg/xfce4/xfconf/xfce-perchannel-xml
  if [ ! -e "$xfconf/displays.xml" ]; then
    mkdir -p "$xfconf"
    cat >"$xfconf/displays.xml" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<channel name="displays" version="1.0">
  <property name="Notify" type="int" value="0"/>
</channel>
EOF
  fi
  # Without a language setting programs accept English letters only.
  grep -qs '^LANG=' /etc/default/locale || echo 'LANG=C.UTF-8' >>/etc/default/locale
  # An AI agent works on the same desktop the person opens. After a restart nobody has signed in to it yet, so the
  # agent's service may start it with this key instead of the password. Only the account itself can read the key.
  KEY_DIR=/var/lib/pc-desktop
  install -d -m 0750 -o root -g "$(id -gn "$DESKTOP_USER")" "$KEY_DIR"
  # Empty in a template: every computer made from it gets a key of its own together with its password.
  (umask 027 && LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c "$([ "$PLATFORM" = "pc" ] && echo 48 || echo 0)" >"$KEY_DIR/session-key")
  chgrp "$(id -gn "$DESKTOP_USER")" "$KEY_DIR/session-key"
  cat >"$PREFIX/session-login" <<EOF
#!/bin/sh
# Called by PAM for xrdp: accepts the key of $KEY_DIR as $DESKTOP_USER's password.
key="\$(cat $KEY_DIR/session-key)" && [ -n "\$key" ] || exit 1
[ "\$PAM_USER" = '$DESKTOP_USER' ] && [ "\$(tr -d '\\0')" = "\$key" ]
EOF
  chmod 0755 "$PREFIX/session-login"
  grep -q "$PREFIX/session-login" /etc/pam.d/xrdp-sesman ||
    sed -i "0,/^@include common-auth/s##auth sufficient pam_exec.so quiet expose_authtok $PREFIX/session-login\n&#" /etc/pam.d/xrdp-sesman
  if has_systemd || [ "$PLATFORM" = "template" ]; then
    cat >/etc/systemd/system/pc-desktop.socket <<EOF
[Unit]
Description=compute.kong.ltd: AI agent actions

[Socket]
ListenStream=/run/pc-desktop.sock
SocketUser=$([ "$PLATFORM" = "pc" ] && echo "$SVC_USER" || echo root)
SocketMode=0600

[Install]
WantedBy=sockets.target
EOF
    cat >/etc/systemd/system/pc-desktop.service <<EOF
[Unit]
Description=compute.kong.ltd: AI agent actions as $DESKTOP_USER
Requires=pc-desktop.socket

[Service]
User=$DESKTOP_USER
WorkingDirectory=~
ExecStart=$NODE_BIN $PREFIX/pc-host.mjs desktop
EOF
    systemctl unmask xrdp >/dev/null 2>&1
    systemctl enable pc-desktop.socket xrdp >/dev/null 2>&1
    if [ "$PLATFORM" = "pc" ]; then
      systemctl daemon-reload
      systemctl stop pc-desktop.service
      systemctl restart pc-desktop.socket xrdp
    fi
  fi
fi

# ------------------------------------------------------------------ systemd service
if [ "$SERVICE" = "1" ]; then
  has_systemd || die "systemd is required for the service (use --no-service and run: pc-host run)"
  step "Installing the pc-host service"
  cat >"$UNIT" <<EOF
[Unit]
Description=compute.kong.ltd host agent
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
    for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
      sleep 1
      connected="$("$BIN_DIR/pc-host" status --json 2>/dev/null | grep -c '"state": *"connected"' || true)"
      [ "$connected" = 0 ] || break
    done
    if [ "$connected" = 0 ]; then
      journalctl -u pc-host -n 5 --no-pager || true
      die "installed, but it cannot connect to $PC_SERVER. It keeps trying; see journalctl -u pc-host"
    fi
  fi
fi

if [ "$PLATFORM" = "incus" ] && ! incus image show "$TEMPLATE" --project "$INCUS" >/dev/null 2>&1; then
  incus_template
fi

step "Done"
if [ "$PLATFORM" = "template" ]; then
  say "This system is ready to be made a template."
elif [ -f "$CONFIG" ]; then
  if [ "$PLATFORM" = "pc" ]; then
    say "This computer is connected. Open it from compute.kong.ltd in any browser."
    if [ -n "$DESKTOP_PASSWORD" ]; then
      say "Sign in to it with (shown only now):"
      say "  User name: $DESKTOP_USER"
      say "  Password:  $DESKTOP_PASSWORD"
    else
      say "Sign in to it as $DESKTOP_USER with its present password (new one: sudo passwd $DESKTOP_USER)."
    fi
  elif [ "$PLATFORM" = "incus" ]; then
    say "This server is ready. Next, on compute.kong.ltd: Computers › Provision."
  else
    say "This server is connected. It appears as Online in Servers within a few seconds."
  fi
else
  say "Next: pc-host register --code PCR-XXXX-XXXX-XXXX  then  systemctl start pc-host"
fi
