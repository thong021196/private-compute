#!/usr/bin/env bash
# Full verification pipeline. Usage: bash scripts/ci.sh [--e2e] [--desktop] [--scale]
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
E2E=0; SCALE=0; DESKTOP=0
for a in "$@"; do case "$a" in --e2e) E2E=1 ;; --desktop) DESKTOP=1 ;; --scale) SCALE=1 ;; esac; done

step() { printf '\n\033[1m▶ %s\033[0m\n' "$*"; }

step "PostgreSQL"
export DATABASE_URL="$(bash scripts/db.sh start)"
step "Migrations + demo data"
npm run migrate -w @pc/core
npm run seed:demo -w @pc/core -- --reset >/dev/null
step "Typecheck"
npm run typecheck
step "Lint"
npx biome check .
step "Unit + integration tests"
npm test
step "Build"
npm run build

if [ "$E2E" = 1 ]; then
  step "End-to-end (Playwright, EN + VI)"
  npm run e2e -w @pc/e2e
fi

if [ "$DESKTOP" = 1 ]; then
  step "Real screens (isolated customer site, real guacd and RDP; root)"
  bash tests/e2e/desktop.sh
fi

if [ "$SCALE" = 1 ]; then
  step "Scale dataset (3,000 orgs / 10,000 users)"
  createdb -h 127.0.0.1 -p 54329 -U pc pc_load 2>/dev/null || true
  DATABASE_URL=postgres://pc@127.0.0.1:54329/pc_load npm run migrate -w @pc/core
  DATABASE_URL=postgres://pc@127.0.0.1:54329/pc_load npx tsx tests/load/seed.ts
  step "API load test (open model: peak 200 req/s gate, 2x peak headroom)"
  (cd apps/web && DATABASE_URL=postgres://pc@127.0.0.1:54329/pc_load APP_URL=http://127.0.0.1:3100 PORT=3100 NODE_ENV=production node server.mjs >/tmp/pc-web-load.log 2>&1 &)
  for i in $(seq 1 60); do curl -sf http://127.0.0.1:3100/api/v1/health >/dev/null && break; sleep 1; done
  stop_web() { pkill -f "apps/web/server.mjs" || pkill -f "node server.mjs" || true; }
  BASE_URL=http://127.0.0.1:3100 DATABASE_URL=postgres://pc@127.0.0.1:54329/pc_load npx tsx tests/load/open.ts || { stop_web; exit 1; }
  # Closed-model autocannon run (200 connections at 400 req/s): reported for comparison, not a gate.
  BASE_URL=http://127.0.0.1:3100 DATABASE_URL=postgres://pc@127.0.0.1:54329/pc_load npx tsx tests/load/run.ts || echo "(closed-model run reported above; informational)"
  stop_web
  step "Gateway WebSocket scale (4,200 hosts)"
  npm run scale -w @pc/gateway
  step "1,000 open screens through one gateway"
  npm run scale:screens -w @pc/gateway
fi
step "All checks passed"
