#!/usr/bin/env bash
# The website on this machine, the way the VPS reaches it (10.0.2.2). Expects `npm run build`.
# Runs the command it is given once everything answers, with BASE_URL and MAILBOX set, then stops everything.
#
#   site.sh COMMAND…
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
cd "$ROOT"
work="${SITE_DIR:-/srv/vps-lab/site}"
mkdir -p "$work/backups"
ip addr show dev lo | grep -q '10\.0\.2\.2/32' || ip addr add 10.0.2.2/32 dev lo
url="$(bash scripts/db.sh start)"
export DATABASE_URL="${url%/*}/pc_vps"
if [ -z "${KEEP:-}" ]; then
  dropdb -h 127.0.0.1 -p 54329 -U pc --if-exists --force pc_vps
  createdb -h 127.0.0.1 -p 54329 -U pc pc_vps
  rm -rf "$work"/backups/*
fi
npm run migrate -w @pc/core >/dev/null
DESKTOP_TOKEN_KEY="$(printf vps | sha256sum | cut -c1-64)"
DATA_ENC_KEY="$(printf vps-data | sha256sum | cut -c1-64)"
export DESKTOP_TOKEN_KEY DATA_ENC_KEY
export NODE_ENV=production RP_ID=localhost APP_URL=http://localhost:3300 GATEWAY_URL=http://10.0.2.2:4300 \
  GATEWAY_PUBLIC_WS=ws://10.0.2.2:4300 GATEWAY_PORT=4300 SMTP_URL=smtp://127.0.0.1:2525 SMTP_ALLOW_PLAINTEXT=1 \
  GATEWAY_MAIL_MS=1000 PC_BACKUP_REMOTE="$work/backups" MAILBOX="$work/mail.txt" BASE_URL=http://localhost:3300
touch "$MAILBOX"
pids=()
trap 'kill "${pids[@]}" 2>/dev/null || true' EXIT
python3 tests/e2e/cluster/mailbox.py 127.0.0.1 2525 "$MAILBOX" & pids+=($!)
guacd -f -b 127.0.0.1 -l 4822 >"$work/guacd.log" 2>&1 & pids+=($!)
rclone serve restic --append-only --addr 127.0.0.1:4100 "$PC_BACKUP_REMOTE" >"$work/rclone.log" 2>&1 & pids+=($!)
node apps/gateway/dist/main.js >"$work/gateway.log" 2>&1 & pids+=($!)
(cd apps/web && PORT=3300 exec node server.mjs) >"$work/web.log" 2>&1 & pids+=($!)
for i in $(seq 90); do
  ! { curl -sf "$BASE_URL/api/v1/health" && curl -sf "$GATEWAY_URL/health"; } >/dev/null || break
  [ "$i" != 90 ] || { echo 'the site did not start' >&2; tail -20 "$work"/{web,gateway}.log >&2; exit 1; }
  sleep 1
done
"$@"
