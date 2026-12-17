#!/usr/bin/env bash
set -euo pipefail

# Zero-third-party self-managed deployment script for media-api.
# Usage: ./deploy/deploy.sh <git-tag-or-ref>
# Example: ./deploy/deploy.sh v0.1.0

TARGET_REF="${1:-}"
if [[ -z "$TARGET_REF" ]]; then
  echo "Usage: $0 <git-tag-or-ref>" >&2
  exit 1
fi

# Strictly validate ref format to prevent option or path injection.
if [[ ! "$TARGET_REF" =~ ^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,63}$ ]] || [[ "$TARGET_REF" == *".."* ]]; then
  echo "Error: invalid git ref format: $TARGET_REF" >&2
  exit 1
fi

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONFIG_FILE="${CONFIG_FILE:-/srv/apps/media-api/config/projects.json}"
HEALTH_TIMEOUT_SECONDS="${HEALTH_TIMEOUT_SECONDS:-45}"

if [[ ! -f "$CONFIG_FILE" ]]; then
  echo "Error: missing production config at $CONFIG_FILE" >&2
  exit 1
fi

# Verify config file is not world-readable (last octal digit must be 0).
CONFIG_MODE="$(stat -c '%a' "$CONFIG_FILE" 2>/dev/null || stat -f '%Lp' "$CONFIG_FILE")"
if [[ "${CONFIG_MODE: -1}" != "0" ]]; then
  echo "Error: $CONFIG_FILE has overly permissive mode ($CONFIG_MODE); expected 640 or 600" >&2
  exit 1
fi

cd "$REPO_DIR"

echo "[1/6] Fetching tags and checking out $TARGET_REF (detached)..."
git fetch --tags --prune origin
git checkout --detach --force "$TARGET_REF"

SHORT_SHA="$(git rev-parse --short HEAD)"
SAFE_REF="${TARGET_REF//\//-}"
IMAGE_TAG="${SAFE_REF}-${SHORT_SHA}"

echo "[2/6] Building image media-api:${IMAGE_TAG}..."
docker build --pull -t "media-api:${IMAGE_TAG}" .

echo "[3/6] Running unit and real libvips integration tests inside hardened container..."
if ! docker run --rm \
  --network=none \
  --read-only \
  --cap-drop=ALL \
  --security-opt=no-new-privileges:true \
  --user 10001:10001 \
  --tmpfs /tmp:size=64m,noexec,nosuid,nodev,uid=10001,gid=10001,mode=0700 \
  -v "${REPO_DIR}/test:/app/test:ro" \
  -v "${REPO_DIR}/config/projects.example.json:/app/config/projects.example.json:ro" \
  --entrypoint node \
  "media-api:${IMAGE_TAG}" \
  --test test/*.test.ts test/integration/*.test.ts; then
  echo "Error: pre-deploy tests failed; aborting without touching production." >&2
  docker rmi "media-api:${IMAGE_TAG}" >/dev/null 2>&1 || true
  exit 1
fi

PREV_IMAGE_ID="$(docker inspect --format='{{.Image}}' media-api 2>/dev/null || true)"
if [[ -n "$PREV_IMAGE_ID" ]]; then
  echo "[4/6] Snapshotting currently running image as media-api:previous for instant rollback..."
  docker tag "$PREV_IMAGE_ID" media-api:previous
else
  echo "[4/6] First deployment detected (no previous container to snapshot)."
fi

wait_for_healthy() {
  local elapsed=0
  while (( elapsed < HEALTH_TIMEOUT_SECONDS )); do
    local status
    status="$(docker inspect --format='{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' media-api 2>/dev/null || echo 'missing')"
    if [[ "$status" == "healthy" ]]; then
      return 0
    fi
    if [[ "$status" == "unhealthy" ]]; then
      return 1
    fi
    sleep 2
    elapsed=$((elapsed + 2))
  done
  return 1
}

echo "[5/6] Recreating container media-api with image media-api:${IMAGE_TAG}..."
MEDIA_API_TAG="${IMAGE_TAG}" docker compose -f compose.yml up -d --no-build --force-recreate

echo "[6/6] Waiting for Docker HEALTHCHECK (timeout ${HEALTH_TIMEOUT_SECONDS}s)..."
if wait_for_healthy; then
  docker tag "media-api:${IMAGE_TAG}" media-api:latest
  docker image prune -f >/dev/null 2>&1 || true
  echo "Deploy succeeded: media-api:${IMAGE_TAG} is healthy."
  exit 0
fi

echo "Error: new container failed health check. Recent logs:" >&2
docker logs --tail=30 media-api >&2 || true

if [[ -n "$PREV_IMAGE_ID" ]]; then
  echo "Rolling back immediately to media-api:previous..." >&2
  MEDIA_API_TAG="previous" docker compose -f compose.yml up -d --no-build --force-recreate
  if wait_for_healthy; then
    echo "Rollback succeeded: previous version is healthy again." >&2
  else
    echo "CRITICAL: rollback container did not report healthy. Inspect docker logs media-api." >&2
  fi
fi

exit 1
