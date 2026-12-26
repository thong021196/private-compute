#!/usr/bin/env bash
# Two servers behind a load balancer, on one machine: each is a systemd container installed with deploy/setup.sh
# --node-address, the database and the load balancer (Caddy, in turn, no affinity) run outside. Then:
#   internet.mjs   everything a new customer does, with requests landing on either server;
#   failover.mjs   people and AI agents keep working while each server in turn is switched off.
#
#   NODE_ROOT=/var/lib/machines/m1 ON_COMPUTER="ssh root@ubuntu" bash tests/e2e/cluster/run.sh
#
# NODE_ROOT: an Ubuntu 24.04 root folder in which setup.sh has run before (it is copied, not changed): the containers
# have no internet. ON_COMPUTER: runs a command on the Ubuntu computer that is added; it must reach https://may.localhost.
set -euo pipefail
cd "$(dirname "$0")/../../.."
: "${NODE_ROOT:?}" "${ON_COMPUTER:?}"
APP=/opt/private-compute/app
export WORK="${WORK:-/srv/cluster}"
export MAILBOX="$WORK/mails.txt" BASE_URL=https://may.localhost
rm -rf "$WORK"
mkdir -p "$WORK"
: >"$MAILBOX"

ip link add pccl0 type bridge
ip addr add 10.88.0.1/24 dev pccl0
ip link set pccl0 up
pids=()
cleanup() {
  for n in 1 2; do bash tests/e2e/cluster/node.sh kill $n || true; done
  kill "${pids[@]}" 2>/dev/null || true
  runuser -u postgres -- "$PG/pg_ctl" -D "$WORK/db" -m immediate stop >/dev/null || true
  ip link del pccl0
}
trap cleanup EXIT

PG="$(dirname "$(ls /usr/lib/postgresql/*/bin/pg_ctl | tail -1)")"
install -d -o postgres "$WORK/db"
echo test >"$WORK/pw"
chmod 644 "$WORK/pw"
runuser -u postgres -- "$PG/initdb" -D "$WORK/db" -A scram-sha-256 --pwfile="$WORK/pw" -E UTF8 --locale=C.UTF-8 >/dev/null
echo 'host all all 10.88.0.0/24 scram-sha-256' >>"$WORK/db/pg_hba.conf"
runuser -u postgres -- "$PG/pg_ctl" -D "$WORK/db" -w -l "$WORK/db/server.log" -o "-p 5433 -c listen_addresses=10.88.0.1 -k /tmp" start >/dev/null
psql -q postgres://postgres:test@10.88.0.1:5433/postgres -c "create role pc login password 'pc'" -c 'create database pc owner pc'

python3 tests/e2e/cluster/mailbox.py 10.88.0.1 2525 "$MAILBOX" &
pids+=($!)

for n in 1 2; do
  cp -a "$NODE_ROOT" "$WORK/node$n"
  rm -rf "$WORK/node$n"/{etc/private-compute,etc/caddy/Caddyfile,root/private-compute-recovery-key.txt,var/lib/private-compute}
  rm -rf "$WORK/node$n"/etc/apt/sources.list.d/* "$WORK/node$n/etc/resolv.conf" # nothing to download from
  git archive HEAD | tar -x -C "$WORK/node$n$APP"
  bash tests/e2e/cluster/node.sh start $n
done
setup="cd $APP && npm_config_offline=true bash deploy/setup.sh"
bash tests/e2e/cluster/node.sh in 1 "$setup --domain may.localhost --admin-email a@b.vn --smtp-url smtp://10.88.0.1:2525 \
  --database-url postgres://pc:pc@10.88.0.1:5433/pc --node-address 10.88.0.11 || { sed -i '\$a SMTP_ALLOW_PLAINTEXT=1' \
  /etc/private-compute/env && $setup --node-address 10.88.0.11; }" >"$WORK/setup1.log" 2>&1 || { tail -30 "$WORK/setup1.log"; exit 1; }
install -d "$WORK/node2/etc/private-compute"
cp "$WORK/node1/etc/private-compute/env" "$WORK/node2/etc/private-compute/env"
bash tests/e2e/cluster/node.sh in 2 "$setup --node-address 10.88.0.12" >"$WORK/setup2.log" 2>&1 || { tail -30 "$WORK/setup2.log"; exit 1; }
tail -1 "$WORK/setup2.log"

cat >"$WORK/Caddyfile" <<'EOF'
{
	admin off
	storage file_system {$WORK}/caddy
	skip_install_trust
}
may.localhost {
	tls internal
	reverse_proxy 10.88.0.11:80 10.88.0.12:80 {
		lb_policy round_robin
		lb_try_duration 5s
		health_uri /api/v1/health
		health_interval 2s
		health_headers {
			Host may.localhost
		}
	}
}
EOF
"${CADDY:-caddy}" run --config "$WORK/Caddyfile" >"$WORK/caddy.log" 2>&1 &
pids+=($!)
ca="$WORK/caddy/pki/authorities/local/root.crt"
until curl -fsS -o /dev/null --cacert "$ca" "$BASE_URL/api/v1/health" 2>/dev/null; do sleep 1; done
[ -z "${ON_CA:-}" ] || $ON_CA "$ca"
export NODE_EXTRA_CA_CERTS="$ca"

# The computer as if nobody had used it.
fresh() {
  $ON_COMPUTER bash -c 'systemctl stop pc-host 2>/dev/null; for _ in 1 2 3; do pkill -9 -u pc; sleep 1; done; userdel -rf pc 2>/dev/null; true'
}
fresh
node tests/e2e/internet.mjs
fresh
node tests/e2e/cluster/failover.mjs
