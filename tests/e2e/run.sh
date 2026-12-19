#!/usr/bin/env bash
# End-to-end suite on a clean stack: fresh database + demo data, production web build, gateway,
# real `pc-host` agent with the mock hypervisor, real Chrome (Playwright). Runs every page in
# Vietnamese and English at desktop and phone widths, then every interactive flow in both languages.
#
#   bash tests/e2e/run.sh            (expects `npm run build` to have run)
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
PGURL="$(bash scripts/db.sh start)"
DB_NAME="pc_e2e"
DB="${PGURL%/*}/$DB_NAME"
WEB_PORT="${E2E_WEB_PORT:-3300}"
GW_PORT="${E2E_GW_PORT:-4300}"
# Passkeys need a host name: browsers reject an IP address as the WebAuthn relying-party ID.
BASE="http://localhost:$WEB_PORT"
GW="http://localhost:$GW_PORT"
OUT="${E2E_SHOTS:-$ROOT/tests/e2e/results}"
mkdir -p "$OUT"
LOGS="$OUT/logs"; mkdir -p "$LOGS"

cleanup() {
  [ -n "${WEB_PID:-}" ] && kill "$WEB_PID" 2>/dev/null || true
  [ -n "${GW_PID:-}" ] && kill "$GW_PID" 2>/dev/null || true
  pkill -f "pc-e2e-host" 2>/dev/null || true
}
trap cleanup EXIT

echo "▶ fresh database $DB_NAME"
dropdb -h 127.0.0.1 -p 54329 -U pc --if-exists --force "$DB_NAME"
createdb -h 127.0.0.1 -p 54329 -U pc "$DB_NAME"
DATABASE_URL="$DB" npm run migrate -w @pc/core >/dev/null
DATABASE_URL="$DB" npm run seed:demo -w @pc/core >/dev/null

export DATABASE_URL="$DB" APP_URL="$BASE" GATEWAY_URL="$GW" GATEWAY_PUBLIC_WS="ws://localhost:$GW_PORT" RP_ID=localhost NODE_ENV=production
export DESKTOP_TOKEN_KEY="${DESKTOP_TOKEN_KEY:-$(printf 'e2e%.0s' {1..22} | sha256sum | cut -c1-64)}"

echo "▶ gateway :$GW_PORT"
GATEWAY_PORT="$GW_PORT" node apps/gateway/dist/main.js >"$LOGS/gateway.log" 2>&1 &
GW_PID=$!
echo "▶ web :$WEB_PORT"
(cd apps/web && PORT="$WEB_PORT" exec node server.mjs >"$LOGS/web.log" 2>&1) &
WEB_PID=$!
for i in $(seq 1 90); do
  curl -sf "$BASE/api/v1/health" >/dev/null && curl -sf "$GW/health" >/dev/null && break
  sleep 1
  [ "$i" = 90 ] && { echo "stack did not start"; tail -20 "$LOGS/web.log" "$LOGS/gateway.log"; exit 1; }
done

status=0
for loc in vi en; do
  echo "▶ pages ($loc, 1440px)"
  BASE="$BASE" DATABASE_URL="$DB" node apps/web/scripts/smoke.mjs --only "$loc" --shots "$OUT/pages-$loc" || status=1
  echo "▶ pages ($loc, 390px)"
  WIDTH=390 BASE="$BASE" DATABASE_URL="$DB" node apps/web/scripts/smoke.mjs --only "$loc" --shots "$OUT/pages-$loc-390" || status=1
done
for loc in vi en; do
  echo "▶ flows ($loc)"
  LOCALE="$loc" BASE="$BASE" GATEWAY="$GW" DATABASE_URL="$DB" node apps/web/scripts/flows.mjs --shots "$OUT/flows-$loc" || status=1
done
[ "$status" = 0 ] && echo "✔ end-to-end suite passed" || echo "✘ end-to-end suite failed"
exit "$status"
