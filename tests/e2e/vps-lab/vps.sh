#!/usr/bin/env bash
# A rented server for real: a plain Ubuntu 24.04 in QEMU, reached by SSH only. No KVM needed (then it is slow).
# Needs root and: apt install debootstrap qemu-system-x86 qemu-utils openssh-client e2fsprogs
#
#   vps.sh make            the disk, once (from Ubuntu's package archive; no cloud image is downloaded)
#   vps.sh start | stop    LAB_MB: its RAM. It sees this machine as 10.0.2.2
#   vps.sh run COMMAND…    as root on it
#   vps.sh put FILE DEST
set -euo pipefail
DIR="${LAB_DIR:-/srv/vps-lab}"
PORT="${LAB_PORT:-2299}"
SSH=(-i "$DIR/key" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o ConnectTimeout=20
  -o ServerAliveInterval=15 -o ServerAliveCountMax=40)

make() {
  mkdir -p "$DIR"
  [ -f "$DIR/key" ] || ssh-keygen -q -t ed25519 -N '' -f "$DIR/key"
  local root="$DIR/root"
  rm -rf "$root"
  debootstrap --variant=minbase \
    --include=systemd-sysv,udev,openssh-server,linux-image-generic,initramfs-tools,netplan.io,sudo,curl,ca-certificates,apparmor,ubuntu-keyring,dbus,systemd-resolved,iproute2,kmod,netcat-openbsd \
    --components=main,universe noble "$root" http://archive.ubuntu.com/ubuntu
  for s in noble noble-updates noble-security; do
    echo "deb http://archive.ubuntu.com/ubuntu $s main universe"
  done >"$root/etc/apt/sources.list"
  echo vps >"$root/etc/hostname"
  echo '127.0.0.1 localhost vps' >"$root/etc/hosts"
  echo 'LABEL=vps / ext4 defaults 0 1' >"$root/etc/fstab"
  printf 'network:\n  version: 2\n  ethernets:\n    nic: { match: { name: "en*" }, dhcp4: true }\n' >"$root/etc/netplan/nic.yaml"
  chmod 600 "$root/etc/netplan/nic.yaml"
  install -d -m 700 "$root/root/.ssh"
  cp "$DIR/key.pub" "$root/root/.ssh/authorized_keys"
  ln -sf /run/systemd/resolve/stub-resolv.conf "$root/etc/resolv.conf"
  cp "$root"/boot/vmlinuz-* "$DIR/vmlinuz"
  cp "$root"/boot/initrd.img-* "$DIR/initrd"
  truncate -s "${LAB_DISK:-60G}" "$DIR/disk.raw"
  mkfs.ext4 -q -F -L vps -d "$root" "$DIR/disk.raw"
  rm -rf "$root"
}

run() { ssh "${SSH[@]}" -p "$PORT" root@127.0.0.1 "$@"; }

start() {
  local accel=tcg,thread=multi
  [ ! -e /dev/kvm ] || accel=kvm
  qemu-system-x86_64 -name vps -accel "$accel" -cpu max -smp "$(nproc)" -m "${LAB_MB:-4096}" -display none \
    -kernel "$DIR/vmlinuz" -initrd "$DIR/initrd" -append 'root=LABEL=vps ro console=ttyS0' \
    -serial "file:$DIR/console.log" -drive "file=$DIR/disk.raw,if=virtio,format=raw,cache=unsafe" \
    -nic "user,model=virtio-net-pci,hostfwd=tcp:127.0.0.1:$PORT-:22" -daemonize -pidfile "$DIR/pid"
  for _ in $(seq 60); do ! run true 2>/dev/null || return 0; sleep 5; done
  echo 'the server did not start' >&2
  tail -20 "$DIR/console.log" >&2
  return 1
}

stop() {
  [ -f "$DIR/pid" ] || return 0
  local pid
  pid="$(cat "$DIR/pid")"
  run poweroff 2>/dev/null || true
  for _ in $(seq 60); do [ -d "/proc/$pid" ] || break; sleep 2; done
  kill -9 "$pid" 2>/dev/null || true
  rm -f "$DIR/pid"
}

# As its owner would: everything on it ends in the usual way and starts by itself.
restart() {
  run systemctl reboot || true
  sleep 20
  for _ in $(seq 90); do ! run true 2>/dev/null || return 0; sleep 5; done
  echo 'the server did not come back' >&2
  return 1
}

put() { scp -q "${SSH[@]}" -P "$PORT" -r "$1" "root@127.0.0.1:$2"; }

"$@"
