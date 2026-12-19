#!/usr/bin/env bash
# Local PostgreSQL 16 for development and tests. Data in ./.pgdata, port 54329.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PGBIN="${PGBIN:-/usr/lib/postgresql/16/bin}"
DATA="$ROOT/.pgdata"
PORT="${PGPORT:-54329}"
RUN_AS=""
if [ "$(id -u)" = "0" ]; then RUN_AS="runuser -u postgres --"; fi

# Performance settings for the 2-vCPU / 8 GB box that also runs Node (see docs/progress/perf.md). Kept in an
# include file so existing data directories pick them up on the next `db.sh start` (reload; shared_buffers
# needs a restart).
write_tuning() {
  cat > "$DATA/pc-tuning.conf" <<CONF
# Managed by scripts/db.sh — rewritten on every start.
shared_buffers = 512MB
effective_cache_size = 2GB
work_mem = 8MB
maintenance_work_mem = 128MB
random_page_cost = 1.1
effective_io_concurrency = 200
# Short OLTP queries: JIT compilation and parallel workers only burn the two shared cores.
jit = off
max_parallel_workers_per_gather = 0
CONF
  [ -n "$RUN_AS" ] && chown postgres:postgres "$DATA/pc-tuning.conf"
  grep -q "^include_if_exists = 'pc-tuning.conf'" "$DATA/postgresql.conf" ||
    echo "include_if_exists = 'pc-tuning.conf'" >> "$DATA/postgresql.conf"
}
case "${1:-start}" in
  start)
    if [ ! -d "$DATA" ]; then
      mkdir -p "$DATA"; [ -n "$RUN_AS" ] && chown postgres:postgres "$DATA"
      $RUN_AS "$PGBIN/initdb" -D "$DATA" -U pc --auth=trust -E UTF8 >/dev/null
      cat >> "$DATA/postgresql.conf" <<CONF
listen_addresses = '127.0.0.1'
port = $PORT
max_connections = 300
shared_buffers = 256MB
fsync = off
synchronous_commit = off
full_page_writes = off
unix_socket_directories = '/tmp'
CONF
    fi
    write_tuning
    if ! $RUN_AS "$PGBIN/pg_ctl" -D "$DATA" status >/dev/null 2>&1; then
      $RUN_AS "$PGBIN/pg_ctl" -D "$DATA" -l "$DATA/server.log" -w start >/dev/null
    else
      $RUN_AS "$PGBIN/pg_ctl" -D "$DATA" reload >/dev/null # reloadable settings apply now, shared_buffers on restart
    fi
    psql -h 127.0.0.1 -p "$PORT" -U pc -d postgres -tc "SELECT 1 FROM pg_database WHERE datname='pc'" | grep -q 1 || createdb -h 127.0.0.1 -p "$PORT" -U pc pc
    echo "postgres://pc@127.0.0.1:$PORT/pc"
    ;;
  stop) $RUN_AS "$PGBIN/pg_ctl" -D "$DATA" -w stop >/dev/null && echo stopped ;;
  reset) "$0" stop || true; rm -rf "$DATA"; "$0" start ;;
  *) echo "usage: db.sh start|stop|reset"; exit 1 ;;
esac
