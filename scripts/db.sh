#!/usr/bin/env bash
# Local PostgreSQL 16 for development and tests. Data in ./.pgdata, port 54329.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PGBIN="${PGBIN:-/usr/lib/postgresql/16/bin}"
DATA="$ROOT/.pgdata"
PORT="${PGPORT:-54329}"
RUN_AS=""
if [ "$(id -u)" = "0" ]; then RUN_AS="runuser -u postgres --"; fi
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
    if ! $RUN_AS "$PGBIN/pg_ctl" -D "$DATA" status >/dev/null 2>&1; then
      $RUN_AS "$PGBIN/pg_ctl" -D "$DATA" -l "$DATA/server.log" -w start >/dev/null
    fi
    psql -h 127.0.0.1 -p "$PORT" -U pc -d postgres -tc "SELECT 1 FROM pg_database WHERE datname='pc'" | grep -q 1 || createdb -h 127.0.0.1 -p "$PORT" -U pc pc
    echo "postgres://pc@127.0.0.1:$PORT/pc"
    ;;
  stop) $RUN_AS "$PGBIN/pg_ctl" -D "$DATA" -w stop >/dev/null && echo stopped ;;
  reset) "$0" stop || true; rm -rf "$DATA"; "$0" start ;;
  *) echo "usage: db.sh start|stop|reset"; exit 1 ;;
esac
