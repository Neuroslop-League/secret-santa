#!/usr/bin/env bash
#
# Secret Santa backup.
#
# Installed as /usr/local/bin/secret-santa-backup and run daily by
# secret-santa-backup.timer. Can also be run by hand:
#
#   sudo secret-santa-backup            # one snapshot
#   sudo secret-santa-backup --list     # show existing snapshots
#
# See docs/BACKUP.md.

set -Eeuo pipefail

BIN_DIR=$(cd -- "$(dirname -- "$0")" && pwd)
LIB=${SANTA_LIB:-/usr/local/lib/secret-santa/lib.sh}
if [ ! -f "$LIB" ]; then
  # Running straight from a Git checkout: use the adjacent sources.
  for candidate in "$BIN_DIR/../deploy/lib.sh" "$BIN_DIR/deploy/lib.sh"; do
    [ -f "$candidate" ] && { LIB=$candidate; break; }
  done
fi
# shellcheck source=deploy/lib.sh
. "$LIB"

[ "$(id -u)" -eq 0 ] || die 'Run as root: sudo secret-santa-backup'

STATE_FILE=${SANTA_STATE_FILE:-/etc/secret-santa/install.conf}
read_state "$STATE_FILE"
: "${APP_DIR:?}" "${DATA_DIR:?}" "${BACKUP_DIR:?}"

DB=$DATA_DIR/santa.sqlite
RETAIN=${BACKUP_RETAIN:-30}

if [ "${1:-}" = --list ]; then
  ls -lh --time-style=long-iso "$BACKUP_DIR" 2>/dev/null || log "No backups in $BACKUP_DIR yet."
  exit 0
fi

[ -f "$DB" ] || die "Database not found: $DB"
command -v node >/dev/null || die 'node is not installed'

install -d -m 0750 -o root -g root "$BACKUP_DIR"
stamp=$(date -u +%Y%m%dT%H%M%SZ)
target=$BACKUP_DIR/santa-$stamp.sqlite
partial=$target.partial

# Locate the snapshot helper: installed layout first, then the app checkout.
snapshot=${SANTA_SNAPSHOT:-}
if [ -z "$snapshot" ]; then
  for candidate in \
      "${SANTA_LIB_DIR:-/usr/local/lib/secret-santa}/db-snapshot.mjs" \
      "$BIN_DIR/db-snapshot.mjs" \
      "$APP_DIR/scripts/db-snapshot.mjs" \
      "$BIN_DIR/../scripts/db-snapshot.mjs"; do
    if [ -f "$candidate" ]; then snapshot=$(cd -- "$(dirname -- "$candidate")" && pwd)/$(basename -- "$candidate"); break; fi
  done
fi
[ -n "$snapshot" ] || die 'db-snapshot.mjs not found. Re-run deploy/install.sh.'

umask 027
node "$snapshot" "$DB" "$partial" >/dev/null
chmod 0640 "$partial"
mv "$partial" "$target"
gzip -9 "$target"
log "Backup written: $target.gz ($(du -h "$target.gz" | cut -f1))"

# Prune old snapshots, keeping the newest $RETAIN files.
mapfile -t old < <(find "$BACKUP_DIR" -maxdepth 1 -type f -name 'santa-*.sqlite.gz' -printf '%T@ %p\n' \
  | sort -rn | tail -n +$((RETAIN + 1)) | cut -d' ' -f2-)
if [ "${#old[@]}" -gt 0 ]; then
  printf '%s\n' "${old[@]}" | xargs -r rm -f --
  log "Pruned ${#old[@]} old snapshot(s), keeping the newest $RETAIN."
fi

# A backup that cannot be restored is not a backup: verify the gzip stream and
# the SQLite header of the newest snapshot.
#
# `head` closes the pipe after 15 bytes ("SQLite format 3"), so `gzip` exits
# with SIGPIPE. With
# `pipefail` that status would make an otherwise valid snapshot look corrupted,
# hence the explicit `|| true`: the substitution is best-effort and the header
# check below decides the outcome.
gzip -t "$target.gz"
header=$(gzip -dc "$target.gz" 2>/dev/null | head -c 15) || true
if [ "${header#SQLite format 3}" = "$header" ]; then
  die "Snapshot verification failed: $target.gz is not a SQLite database"
fi
log 'Snapshot verified.'
