#!/usr/bin/env bash
# Backup of everything Private Compute itself keeps: its database and its settings, encrypted with age.
# (The computers people work on are not part of it.) Set up by setup.sh; runs every night.
#
#   systemctl start private-compute-backup                        back up now
#   sudo bash deploy/backup.sh restore FILE.tar.age KEY.txt       put a backup back, on this or a new server
#
# Kept: 7 days on this server and, when BACKUP_REMOTE is set (an rclone path such as offsite:bucket/folder), 30 days there.
set -euo pipefail
DIR="${STATE_DIRECTORY:-/var/lib/private-compute/backups}"
ENV_FILE=/etc/private-compute/env

run() {
  umask 077
  local name
  name="private-compute-$(date -u +%Y%m%dT%H%M%SZ).tar.age"
  work="$(mktemp -d "$DIR/.work.XXXXXX")"
  # shellcheck disable=SC2154
  trap 'status=$?; rm -rf "$work"; [ $status = 0 ] || tell_admin' EXIT
  pg_dump --format=custom --no-owner --file="$work/db.dump" "$DATABASE_URL"
  pg_restore --list "$work/db.dump" >/dev/null # readable?
  cp "$ENV_FILE" "$work/env"
  tar -C "$work" -cf - db.dump env | age -r "$BACKUP_AGE_RECIPIENT" -o "$work/out"
  mv "$work/out" "$DIR/$name"
  if [ -n "${BACKUP_REMOTE:-}" ]; then
    rclone copyto --config /dev/null "$DIR/$name" "$BACKUP_REMOTE/$name"
    # Reached only after a good upload: old copies never disappear while new ones fail.
    rclone delete --config /dev/null --min-age 30d --include 'private-compute-*.tar.age' "$BACKUP_REMOTE"
  else
    echo "BACKUP_REMOTE is not set: this backup exists only on this server"
  fi
  find "$DIR" -maxdepth 1 -name 'private-compute-*.tar.age' -mtime +7 -delete
  echo "backup $name ($(stat -c %s "$DIR/$name") bytes)"
}

tell_admin() {
  psql -q "$DATABASE_URL" -v to="$ADMIN_EMAIL" -v host="$(hostname)" <<'SQL' || true
insert into outbox (id, "to", subject, body)
values ('eml_' || replace(gen_random_uuid()::text, '-', ''), :'to', 'compute.kong.ltd: backup failed / Sao lưu thất bại',
        'The nightly backup on ' || :'host' || ' failed. / Sao lưu đêm trên ' || :'host' || ' thất bại.' || chr(10) ||
        'journalctl -u private-compute-backup');
SQL
}

restore() {
  local file="$1" key="$2"
  [ "$(id -u)" = 0 ] || { echo "run with sudo" >&2; exit 1; }
  work="$(mktemp -d)"
  trap 'rm -rf "$work"' EXIT
  age -d -i "$key" "$file" | tar -C "$work" -xf -
  systemctl stop private-compute-web private-compute-gateway
  install -m 0640 -o root -g privatecompute "$work/env" "$ENV_FILE"
  DATABASE_URL="$(sed -n 's/^DATABASE_URL=//p' "$ENV_FILE")"
  if [[ $DATABASE_URL == *host=/var/run/postgresql* ]]; then
    chmod 0711 "$work" && chown postgres "$work/db.dump"
    runuser -u postgres -- dropdb --if-exists --force pc
    runuser -u postgres -- createdb -O privatecompute -T template0 -E UTF8 --locale=C.UTF-8 pc
    runuser -u postgres -- pg_restore --exit-on-error --no-owner --role=privatecompute --dbname=pc "$work/db.dump"
  else
    pg_restore --exit-on-error --clean --if-exists --no-owner --dbname="$DATABASE_URL" "$work/db.dump"
  fi
  systemctl start private-compute-gateway private-compute-web
  echo "restored $(basename "$file")"
}

case "${1:-}" in
  run) run ;;
  restore)
    [ $# -eq 3 ] || { echo "usage: backup.sh restore FILE KEY" >&2; exit 2; }
    restore "$2" "$3"
    ;;
  *) echo "usage: backup.sh run | restore FILE KEY" >&2; exit 2 ;;
esac
