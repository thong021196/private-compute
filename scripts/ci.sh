#!/usr/bin/env bash
# Full verification pipeline. Usage: bash scripts/ci.sh [--e2e] [--scale]
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
E2E=0; SCALE=0
for a in "$@"; do case "$a" in --e2e) E2E=1 ;; --scale) SCALE=1 ;; esac; done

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

if [ "$SCALE" = 1 ]; then
  step "Scale dataset (3,000 orgs / 10,000 users)"
  createdb -h 127.0.0.1 -p 54329 -U pc pc_load 2>/dev/null || true
  DATABASE_URL=postgres://pc@127.0.0.1:54329/pc_load npm run migrate -w @pc/core
  DATABASE_URL=postgres://pc@127.0.0.1:54329/pc_load npx tsx tests/load/seed.ts
  step "API load test"
  (cd apps/web && DATABASE_URL=postgres://pc@127.0.0.1:54329/pc_load APP_URL=http://127.0.0.1:3100 PORT=3100 npx next start -p 3100 >/tmp/pc-web-load.log 2>&1 &)
  for i in $(seq 1 60); do curl -sf http://127.0.0.1:3100/api/v1/health >/dev/null && break; sleep 1; done
  BASE_URL=http://127.0.0.1:3100 DATABASE_URL=postgres://pc@127.0.0.1:54329/pc_load npx tsx tests/load/run.ts || { pkill -f "next start -p 3100" || true; exit 1; }
  pkill -f "next start -p 3100" || true
  step "Gateway WebSocket scale (4,200 hosts)"
  npm run scale -w @pc/gateway
fi
step "All checks passed"
