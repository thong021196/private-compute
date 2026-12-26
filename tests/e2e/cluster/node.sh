#!/usr/bin/env bash
# One server of run.sh: node.sh start|kill|in N [COMMAND]
set -euo pipefail
n="$2" name="pcnode$2"
main() { pgrep -f "^systemd-nspawn .*-M $name( |$)" | head -1; }
init() { pgrep -P "$(main)" | head -1; }
case "$1" in
  start)
    setsid systemd-nspawn -q -D "$WORK/node$n" -M "$name" --boot --register=no --keep-unit --network-bridge=pccl0 \
      >"$WORK/node$n.log" 2>&1 </dev/null &
    for _ in $(seq 60); do
      sleep 1
      [ -z "$(main)" ] || [ -z "$(init)" ] || nsenter -t "$(init)" -a systemctl is-system-running 2>/dev/null |
        grep -qE 'running|degraded' || continue
      break
    done
    nsenter -t "$(init)" -n sh -c "ip addr add 10.88.0.1$n/24 dev host0; ip link set host0 up; ip route add default via 10.88.0.1" || true
    ;;
  kill) [ -z "$(main)" ] || kill -9 "$(init)" ;; # like pulling the plug
  in)
    nsenter -t "$(init)" -a env -i HOME=/root LANG=C.UTF-8 \
      PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin bash -c "$3"
    ;;
esac
