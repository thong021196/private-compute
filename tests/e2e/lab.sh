#!/usr/bin/env bash
# A real "customer site" on one Linux machine: network namespace pc-abc with a real RDP server (xrdp) that only
# listens on its own loopback, plus a real guacd in the "centre" (the normal namespace). The centre has no route to
# the RDP server; the customer side can only dial out to the gateway. Needs root and: guacd xrdp xorgxrdp openbox
# xterm iproute2 iptables.
#
#   tests/e2e/lab.sh up | down | exec <command …>     (exec runs a command inside the customer's network)
set -euo pipefail
NS=pc-abc
CENTRE_IP=10.77.0.1
SITE_IP=10.77.0.2
RUSER="${LAB_USER:-pclab}"
RPASS="${LAB_PASSWORD:-Lab-pass-2026}"
STATE=/tmp/pc-lab
in_ns() { ip netns exec "$NS" "$@"; }

down() {
  rm -rf /tmp/pc-drive-*
  for f in guacd sesman xrdp; do
    [ -f "$STATE/$f.pid" ] && kill "$(cat "$STATE/$f.pid")" 2>/dev/null || true
  done
  pkill -u "$RUSER" 2>/dev/null || true
  ip netns pids "$NS" 2>/dev/null | xargs -r kill 2>/dev/null || true
  ip netns del "$NS" 2>/dev/null || true
  ip link del pcabc0 2>/dev/null || true
  rm -rf "$STATE"
}

up() {
  down
  mkdir -p "$STATE/home"; chmod 777 "$STATE/home"
  ip netns add "$NS"
  ip link add pcabc0 type veth peer name eth0 netns "$NS"
  ip addr add "$CENTRE_IP/24" dev pcabc0
  ip link set pcabc0 up
  in_ns ip addr add "$SITE_IP/24" dev eth0
  in_ns ip link set eth0 up
  in_ns ip link set lo up
  # The company's firewall: nothing from outside gets in, everything may go out.
  if command -v iptables >/dev/null; then
    in_ns iptables -A INPUT -i eth0 -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT 2>/dev/null &&
      in_ns iptables -A INPUT -i eth0 -j DROP || echo "note: no conntrack here, relying on loopback-only RDP"
  fi
  id "$RUSER" >/dev/null 2>&1 || useradd -m -s /bin/bash "$RUSER"
  echo "$RUSER:$RPASS" | chpasswd
  cat >"/home/$RUSER/startwm.sh" <<'W'
#!/bin/sh
xsetroot -solid '#0b5cad' 2>/dev/null
openbox &
sleep 1
xterm -xrm '*selectToClipboard: true' -geometry 80x20+40+40 -fa Monospace -fs 14 -T "MAY CUA LAN - CONG TY ABC" &
wait
W
  chmod +x "/home/$RUSER/startwm.sh"
  chown "$RUSER" "/home/$RUSER/startwm.sh"
  sed -e 's#^port=3389#port=tcp://127.0.0.1:3389#' -e 's/^security_layer=.*/security_layer=tls/' /etc/xrdp/xrdp.ini >"$STATE/xrdp.ini"
  sed -e "s#^DefaultWindowManager=.*#DefaultWindowManager=/home/$RUSER/startwm.sh#" -e 's/^EnableUserWindowManager=.*/EnableUserWindowManager=false/' /etc/xrdp/sesman.ini >"$STATE/sesman.ini"
  mkdir -p /var/run/xrdp
  in_ns xrdp-sesman --nodaemon --config "$STATE/sesman.ini" >"$STATE/sesman.log" 2>&1 &
  echo $! >"$STATE/sesman.pid"
  in_ns xrdp --nodaemon --config "$STATE/xrdp.ini" >"$STATE/xrdp.log" 2>&1 &
  echo $! >"$STATE/xrdp.pid"
  guacd -f -b 127.0.0.1 -l 4822 >"$STATE/guacd.log" 2>&1 &
  echo $! >"$STATE/guacd.pid"
  for _ in $(seq 1 50); do
    in_ns bash -c '</dev/tcp/127.0.0.1/3389' 2>/dev/null && (</dev/tcp/127.0.0.1/4822) 2>/dev/null && break
    sleep 0.2
  done
  # Proof that the centre cannot reach the computer.
  for a in "$SITE_IP" 127.0.0.1; do
    if timeout 2 bash -c "</dev/tcp/$a/3389" 2>/dev/null; then echo "lab is not isolated: $a:3389 answers from the centre"; exit 1; fi
  done
  echo "lab up: site $SITE_IP (user $RUSER), RDP unreachable from the centre"
}

case "${1:-}" in
  up) up ;;
  down) down ;;
  exec) shift; exec ip netns exec "$NS" "$@" ;;
  *) echo "usage: $0 up|down|exec <command>"; exit 2 ;;
esac
