#!/usr/bin/env bash
set -euo pipefail
umask 077

# Hot WAL-safe SQLite backup (via node:sqlite VACUUM INTO) + config backup with 7-day retention.
# Run as root (e.g. via systemd timer or sudo ./deploy/backup.sh) so it can bridge
# /srv/apps/media-api/data (media-api:media-api 750) and /srv/backups/media-api (walter:walter 700).

CONTAINER_NAME="${CONTAINER_NAME:-media-api}"
DATA_DIR="${DATA_DIR:-/srv/apps/media-api/data}"
CONFIG_FILE="${CONFIG_FILE:-/srv/apps/media-api/config/projects.json}"
BACKUP_DIR="${BACKUP_DIR:-/srv/backups/media-api}"
BACKUP_OWNER="${BACKUP_OWNER:-walter:walter}"
RETENTION_DAYS="${RETENTION_DAYS:-7}"

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
TMP_IN_CONTAINER="/app/data/.backup-${STAMP}.db"
TMP_ON_HOST="${DATA_DIR}/.backup-${STAMP}.db"

cleanup() {
  rm -f "$TMP_ON_HOST"
}
trap cleanup EXIT

if [[ "$(docker inspect --format='{{.State.Running}}' "$CONTAINER_NAME" 2>/dev/null || echo 'false')" != "true" ]]; then
  echo "Error: container $CONTAINER_NAME is not running" >&2
  exit 1
fi

mkdir -p "$BACKUP_DIR"

docker exec "$CONTAINER_NAME" node src/cli/backup.ts "$TMP_IN_CONTAINER" >/dev/null

DB_DEST="${BACKUP_DIR}/media-${STAMP}.db"
CFG_DEST="${BACKUP_DIR}/projects-${STAMP}.json"

mv "$TMP_ON_HOST" "$DB_DEST"
cp "$CONFIG_FILE" "$CFG_DEST"

chmod 600 "$DB_DEST" "$CFG_DEST"
if [[ "$(id -u)" -eq 0 ]]; then
  chown "$BACKUP_OWNER" "$DB_DEST" "$CFG_DEST"
fi

# Prune snapshots older than retention window.
find "$BACKUP_DIR" -maxdepth 1 -type f \
  \( -name 'media-*.db' -o -name 'projects-*.json' \) \
  -mtime "+${RETENTION_DAYS}" -delete

echo "Backup complete: $DB_DEST and $CFG_DEST (retention: ${RETENTION_DAYS}d)"
