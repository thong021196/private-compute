#!/usr/bin/env bash
# The real thing, end to end: a customer site that the centre cannot reach (tests/e2e/lab.sh), the office-PC agent
# inside it, real guacd, real RDP, and people opening the computer in Chrome. Root only; see lab.sh for packages.
#
#   npm run build && sudo bash tests/e2e/desktop.sh
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
PGURL="$(bash scripts/db.sh start | tail -1)"
DB="${PGURL%/*}/pc_desktop"
OUT="${E2E_SHOTS:-$ROOT/tests/e2e/results}/desktop"
mkdir -p "$OUT"
AGENT_DIR=/tmp/pc-lab-agent
cleanup() {
  [ -n "${KEEP:-}" ] && { echo "stack left running (KEEP=1)"; return; }
  [ -n "${WEB_PID:-}" ] && kill "$WEB_PID" 2>/dev/null || true
  [ -n "${GW_PID:-}" ] && kill "$GW_PID" 2>/dev/null || true
  bash tests/e2e/lab.sh down || true
  rm -rf "$AGENT_DIR"
}
trap cleanup EXIT
bash tests/e2e/lab.sh up
dropdb -h 127.0.0.1 -p 54329 -U pc --if-exists --force pc_desktop
createdb -h 127.0.0.1 -p 54329 -U pc pc_desktop
export DATABASE_URL="$DB"
npm run migrate -w @pc/core >/dev/null
npm run seed:demo -w @pc/core >/dev/null 2>&1
export APP_URL=http://localhost:3400 GATEWAY_URL=http://10.77.0.1:4400 GATEWAY_PUBLIC_WS=ws://localhost:4400 RP_ID=localhost NODE_ENV=production
export DESKTOP_TOKEN_KEY="$(printf lab | sha256sum | cut -c1-64)" DATA_ENC_KEY="$(printf lab2 | sha256sum | cut -c1-64)"
GATEWAY_PORT=4400 LOG_LEVEL=info node apps/gateway/dist/main.js >"$OUT/gateway.log" 2>&1 &
GW_PID=$!
(cd apps/web && PORT=3400 exec node server.mjs >"$OUT/web.log" 2>&1) &
WEB_PID=$!
for i in $(seq 1 60); do
  curl -sf http://localhost:3400/api/v1/health >/dev/null && curl -sf http://localhost:4400/health >/dev/null && break
  sleep 1
done
rm -rf "$AGENT_DIR"; mkdir -p "$AGENT_DIR"
AGENT_DIR="$AGENT_DIR" SHOTS="$OUT" node tests/e2e/desktop.mjs
