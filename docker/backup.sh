#!/bin/bash
set -euo pipefail
umask 077

DIR=/backups
PARTIAL="$DIR/.partial.sql.gz"
KEEP="${BACKUP_KEEP:-7}"
HOUR="${BACKUP_HOUR_UTC:-2}"

list_backups() {
  find "$DIR" -maxdepth 1 -name 'relay-*.sql.gz' | sort -r
}

make_backup() {
  mysql --host="$DB_HOST" --user="$DB_USERNAME" --connect-timeout=10 --execute "SELECT 1" "$DB_NAME" >/dev/null &&
    timeout 2h mysqldump --host="$DB_HOST" --user="$DB_USERNAME" --single-transaction --quick \
    --no-tablespaces --set-gtid-purged=OFF --hex-blob "$DB_NAME" | gzip >"$PARTIAL" &&
    gzip -t "$PARTIAL" &&
    [[ "$(zcat "$PARTIAL" | tail -n 1)" == "-- Dump completed"* ]]
}

run() {
  if ! make_backup; then
    rm -f "$PARTIAL"
    echo "backup failed" >&2
    return 1
  fi
  local file
  file="$DIR/relay-$(date -u +%Y%m%dT%H%M%SZ).sql.gz"
  mv "$PARTIAL" "$file"
  list_backups | tail -n +"$((KEEP + 1))" | xargs -r rm -f
  echo "backup ok: $file ($(stat -c %s "$file") bytes)"
}

loop() {
  trap 'exit 0' TERM INT
  local now next
  while true; do
    now=$(date -u +%s)
    next=$(date -u -d "today $HOUR:00" +%s)
    ((next > now)) || next=$((next + 86400))
    echo "next backup at $(date -u -d "@$next" +%Y-%m-%dT%H:%MZ)"
    sleep "$((next - now))" &
    wait $!
    run || true
  done
}

verify() {
  local file="${1:-$(list_backups | head -n 1)}"
  [[ -f "$file" ]] || { echo "no backup found" >&2; return 1; }
  unset MYSQL_PWD
  work=$(mktemp -d)
  trap 'mysqladmin --socket="$work/s" --user=root shutdown 2>/dev/null || true; wait; rm -rf "$work"' EXIT
  chown mysql "$work"
  mysqld --initialize-insecure --user=mysql --datadir="$work/data" 2>/dev/null
  mysqld --user=mysql --datadir="$work/data" --socket="$work/s" --pid-file="$work/pid" \
    --skip-networking --mysqlx=OFF --skip-log-bin 2>/dev/null &
  local client=(mysql --socket="$work/s" --user=root)
  for _ in $(seq 60); do
    "${client[@]}" --execute "CREATE DATABASE IF NOT EXISTS restored" 2>/dev/null && break
    sleep 1
  done
  zcat "$file" | "${client[@]}" restored
  "${client[@]}" --skip-column-names restored --execute "
    SELECT 'tables', COUNT(*) FROM information_schema.tables WHERE table_schema = 'restored';
    SELECT 'users', COUNT(*) FROM users;
    SELECT 'endpoints', COUNT(*) FROM endpoints;
    SELECT 'events', COUNT(*) FROM events;
    SELECT 'deliveries', COUNT(*) FROM deliveries;"
  echo "restore ok: $file"
}

[[ "$KEEP" =~ ^[1-9][0-9]*$ ]] || { echo "BACKUP_KEEP must be 1 or more" >&2; exit 1; }
[[ "$HOUR" =~ ^([01]?[0-9]|2[0-3])$ ]] || { echo "BACKUP_HOUR_UTC must be 0 to 23" >&2; exit 1; }

case "${1:-}" in
  run) run ;;
  loop) loop ;;
  verify) verify "${2:-}" ;;
  *) echo "usage: backup.sh run | loop | verify [file]" >&2; exit 1 ;;
esac
