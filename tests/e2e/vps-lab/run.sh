#!/usr/bin/env bash
# A rented VPS from empty to people working on it, in EN and VI: journey.mjs on a real Ubuntu server (vps.sh) with a
# site on this machine (site.sh). Needs root, 8 GB of memory, 30 GB of disk, `npm run build` and what the scripts list.
# Without KVM the first language takes about an hour and a half, the second a quarter of an hour.
#
# Where nodejs.org is blocked, NODE_DIR is a folder with bin/node of the version the installer wants.
set -euo pipefail
cd "$(dirname "$0")"
export LAB_MB="${LAB_MB:-6144}" LAB_DISK="${LAB_DISK:-200G}" LAB_DIR="${LAB_DIR:-/srv/vps-lab}"
./vps.sh stop
./vps.sh make >"$LAB_DIR.log" 2>&1 || { tail -5 "$LAB_DIR.log"; exit 1; }
trap './vps.sh stop' EXIT
./vps.sh start
if [ -n "${NODE_DIR:-}" ]; then
  ./vps.sh run mkdir -p /opt/pc-host/node/bin
  ./vps.sh put "$NODE_DIR/bin/node" /opt/pc-host/node/bin/node
fi
for l in vi en; do
  echo "▶ $l"
  L=$l ./site.sh node tests/e2e/vps-lab/journey.mjs
done
