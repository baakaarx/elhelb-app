#!/usr/bin/env bash
# Run from cron/systemd on a persistent server: daily and monthly go to separate directories.
set -euo pipefail
umask 077
MODE="${1:-}"
if [[ "$MODE" != daily && "$MODE" != monthly ]] || [[ "$#" != 1 ]]; then
  echo 'usage: backup-scheduled.sh daily|monthly' >&2; exit 2
fi
report_failure() {
  status=$?
  trap - EXIT
  if [[ "$status" -ne 0 ]]; then
    printf 'backup_failed mode=%s status=%s at=%s\n' "$MODE" "$status" "$(date -u +'%Y-%m-%dT%H:%M:%SZ')" >&2
  fi
  exit "$status"
}
trap report_failure EXIT
SCRIPT_DIR="$(cd -- "$(dirname -- "$0")" && pwd -P)"
BACKUP_ROOT="${BACKUP_ROOT:-/var/lib/elhelp/backups}"
export TZ="${BACKUP_TIMEZONE:-Africa/Cairo}"
mkdir -p -- "$BACKUP_ROOT"
# One job at a time; a skipped or failed invocation is recorded for operations.
if ! command -v flock >/dev/null 2>&1; then
  echo 'backup failed: flock is required for scheduled backups' >&2
  exit 1
fi
exec 9>"$BACKUP_ROOT/.backup.lock"
if ! flock -n 9; then echo 'backup failed: another backup is running' >&2; exit 1; fi
if [[ -L "$BACKUP_ROOT/$MODE" ]]; then echo 'backup failed: backup directory is a symlink' >&2; exit 1; fi
mkdir -p -- "$BACKUP_ROOT/$MODE"
# The snapshotter uses VACUUM INTO, SQLite integrity_check and gzip -t, then publishes atomically.
# Do not delete old archives unless that command completed successfully.
BACKUP_DIR="$BACKUP_ROOT/$MODE" BACKUP_SKIP_PRUNE=1 bash "$SCRIPT_DIR/backup-sqlite.sh"
node "$SCRIPT_DIR/backup-retention.mjs" "$BACKUP_ROOT/$MODE" "$MODE"
