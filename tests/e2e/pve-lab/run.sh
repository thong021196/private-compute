#!/usr/bin/env bash
# Virtual computers for real, without Proxmox VE: see lab.mjs. Needs root, an installed site (deploy/setup.sh) and
#   apt install qemu-system-x86 qemu-utils libguestfs-tools genisoimage dnsmasq-base
#
#   BASE_URL=https://… MAILBOX=/path/received-mail.txt LAB_KERNEL=… LAB_INITRD=… bash tests/e2e/pve-lab/run.sh
#
# LAB_KERNEL, LAB_INITRD: the ones of the image. PC_UBUNTU_IMAGES: where the image is, when not at Ubuntu's own site.
# Without KVM a computer takes minutes to start; the whole run takes about half an hour, plus 10 for the template.
set -euo pipefail
cd "$(dirname "$0")/../../.."
: "${BASE_URL:?}" "${MAILBOX:?}" "${LAB_KERNEL:?}" "${LAB_INITRD:?}"
export LAB_DIR="${LAB_DIR:-/srv/pve-lab}" LAB_BRIDGE=pclab0
work="$(mktemp -d)"
mkdir "$work/bin"
for c in qm pvesh; do
  printf '#!/bin/sh\nexec node %s/tests/e2e/pve-lab/lab.mjs %s "$@"\n' "$PWD" "$c" >"$work/bin/$c"
done
printf '#!/bin/sh\necho pve-manager/lab\n' >"$work/bin/pveversion"
chmod +x "$work"/bin/*
PATH="$work/bin:$PATH"

ip link add "$LAB_BRIDGE" type bridge
ip addr add 10.77.0.1/24 dev "$LAB_BRIDGE"
ip link set "$LAB_BRIDGE" up
mkdir -p /etc/qemu
grep -qs "allow $LAB_BRIDGE" /etc/qemu/bridge.conf || echo "allow $LAB_BRIDGE" >>/etc/qemu/bridge.conf
pids=()
stop() {
  for f in "$LAB_DIR"/*/pid; do [ ! -f "$f" ] || kill "$(cat "$f")" 2>/dev/null || true; done
  kill "${pids[@]}" 2>/dev/null || true
  ip link del "$LAB_BRIDGE"
  rm -rf "$work"
}
trap stop EXIT
dnsmasq --keep-in-foreground --interface="$LAB_BRIDGE" --bind-interfaces --except-interface=lo --port=0 \
  --dhcp-range=10.77.0.50,10.77.0.200,1h --dhcp-leasefile="$work/leases" 2>"$work/dnsmasq.log" &
pids+=($!)

if [ -z "$(qm list | awk '$2 == "ubuntu-desktop"')" ]; then
  curl -fsS "$BASE_URL/install/linux" | sh -s -- --ubuntu-template
fi
for d in "$LAB_DIR"/*/; do grep -q '"template": 1' "$d/config.json" || rm -rf "$d"; done # computers of an earlier run
node tests/e2e/pve-lab/lab.mjs serve 8007 &
pids+=($!)

# What the installer does on a Proxmox VE server after it has made the API token.
cat >"$work/connect" <<EOF
#!/bin/sh
set -e
node "$PWD/apps/host-agent/dist/cli.js" register --server "$BASE_URL" --code "\$1" --platform proxmox --name lab \\
  --config "$work/config.json" --pve-url http://127.0.0.1:8007 --pve-node lab --pve-token-id 'pc-host@pve!agent' \\
  --pve-token-secret lab
node "$PWD/apps/host-agent/dist/cli.js" run --config "$work/config.json" >"$work/agent.log" 2>&1 &
echo \$! >"$work/agent.pid"
EOF
chmod +x "$work/connect"
CONNECT="$work/connect" node tests/e2e/pve-lab/journey.mjs || status=$?
[ ! -f "$work/agent.pid" ] || kill "$(cat "$work/agent.pid")" || true
[ -z "${status:-}" ] || tail -20 "$work/agent.log"
exit "${status:-0}"
