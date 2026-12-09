#!/usr/bin/env bash
# ==============================================================================
# Sirius Safe Compose Updater (with Unlock Gate, Disk-Key Audit & Rollback)
# ==============================================================================
# Replaces the legacy single-container ~/update_sirius.sh.
#
# Safety guarantees:
#   1. REFUSES to start containers if /run/sirius-secrets is NOT mounted as
#      RAM-only tmpfs (you must unlock first via unlock_thinkpad_ram_keys.sh).
#   2. Tags the currently running image as `sirius-clob-backend:rollback` before
#      building the new image, so `--rollback` restores the previous version in 5s.
#   3. Runs `scripts/check_no_keys_on_disk.sh` after restart and fails if any
#      plaintext bridge key is detected on disk or in Docker metadata.
#   4. Verifies `/api/clob/health` returns ok=true; auto-warns with rollback cmd on failure.
#
# Usage:
#   sudo bash scripts/update_sirius.sh                          # Update default compose stack (shows diff + requires "yes")
#   sudo SIRIUS_COMPOSE_FILE=/opt/sirius-clob/docker-compose.testnet-2of3-soak.yml bash scripts/update_sirius.sh
#   sudo bash scripts/update_sirius.sh --yes                    # Non-interactive (tested automation ONLY)
#   sudo bash scripts/update_sirius.sh --rollback               # Instant rollback to previous image
# ==============================================================================
set -euo pipefail

REPO_DIR="${SIRIUS_REPO_DIR:-/opt/sirius-clob}"
BRANCH="${SIRIUS_GIT_BRANCH:-main}"
COMPOSE_FILE="${SIRIUS_COMPOSE_FILE:-$REPO_DIR/docker-compose.prod.yml}"
RAM_DIR="${SIRIUS_SECRETS_DIR:-/run/sirius-secrets}"
IMAGE_NAME="sirius-clob-backend:latest"
ROLLBACK_IMAGE="sirius-clob-backend:rollback"
HEALTH_URL="${SIRIUS_HEALTH_URL:-http://127.0.0.1:8088/api/clob/health}"

MODE="update"
AUTO_YES=false
for arg in "$@"; do
  case "$arg" in
    --rollback) MODE="rollback" ;;
    --yes) AUTO_YES=true ;;
    -h|--help)
      sed -n '2,24p' "$0"
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      exit 1
      ;;
  esac
done

require_ram_unlocked() {
  local fstype
  fstype="$(findmnt -n -o FSTYPE "$RAM_DIR" 2>/dev/null || echo 'UNMOUNTED')"
  if [ "$fstype" != "tmpfs" ]; then
    echo "[REFUSED] $RAM_DIR is NOT mounted as RAM-only tmpfs (found: $fstype)." >&2
    echo "          Unlock secrets into RAM first:" >&2
    echo "            sudo bash $REPO_DIR/scripts/unlock_thinkpad_ram_keys.sh" >&2
    exit 1
  fi
  if [ ! -f "$RAM_DIR/node1_keystore_pass" ] || [ ! -f "$RAM_DIR/bsc_bridge_relayer_pk" ]; then
    echo "[REFUSED] RAM secret files are missing in $RAM_DIR. Run unlock_thinkpad_ram_keys.sh first." >&2
    exit 1
  fi
}

verify_post_start() {
  echo "=== Verifying health ($HEALTH_URL) ==="
  local ok=false
  for _ in $(seq 1 15); do
    if curl -sf "$HEALTH_URL" | grep -q '"ok":true'; then
      ok=true
      break
    fi
    sleep 2
  done
  if [ "$ok" != true ]; then
    echo "[FAIL] Health check did not return ok:true after 30s!" >&2
    echo "       To rollback immediately, run:" >&2
    echo "         sudo SIRIUS_COMPOSE_FILE=$COMPOSE_FILE bash $REPO_DIR/scripts/update_sirius.sh --rollback" >&2
    exit 1
  fi
  echo "[OK] Health check passed: $(curl -sf "$HEALTH_URL")"

  echo "=== Running Zero-Keys-On-Disk Audit ==="
  bash "$REPO_DIR/scripts/check_no_keys_on_disk.sh"
}

if [ "$MODE" = "rollback" ]; then
  require_ram_unlocked
  if ! docker image inspect "$ROLLBACK_IMAGE" >/dev/null 2>&1; then
    echo "[ERROR] Rollback image $ROLLBACK_IMAGE does not exist." >&2
    exit 1
  fi
  echo "=== Rolling back $IMAGE_NAME -> $ROLLBACK_IMAGE ==="
  docker tag "$ROLLBACK_IMAGE" "$IMAGE_NAME"
  SIRIUS_SECRETS_DIR="$RAM_DIR" docker compose -f "$COMPOSE_FILE" up -d --force-recreate
  verify_post_start
  echo "[OK] Rollback complete."
  exit 0
fi

# Default: UPDATE mode
require_ram_unlocked

echo "=== 1. Fetching latest code ($BRANCH) in $REPO_DIR ==="
cd "$REPO_DIR"
PREV_SHA="$(git rev-parse --short HEAD)"
git fetch origin "$BRANCH"
REMOTE_SHA="$(git rev-parse --short "origin/$BRANCH")"

echo ""
echo "=== New commits ($PREV_SHA..origin/$BRANCH) ==="
COMMITS="$(git log --oneline "HEAD..origin/$BRANCH")"
if [ -z "$COMMITS" ]; then
  echo "(Already up to date at $PREV_SHA)"
else
  echo "$COMMITS"
  echo ""
  echo "=== Files changed ($PREV_SHA..origin/$BRANCH) ==="
  git diff --stat "HEAD..origin/$BRANCH"
fi
echo ""

if [ "$AUTO_YES" != true ]; then
  read -r -p 'Type "yes" to pull, rebuild, and restart the bridge stack (anything else aborts): ' CONFIRM
  if [ "$CONFIRM" != "yes" ]; then
    echo "[ABORTED] No changes pulled, built, or restarted."
    exit 1
  fi
fi

git pull --ff-only origin "$BRANCH"
NEW_SHA="$(git rev-parse --short HEAD)"
echo "Git: $PREV_SHA -> $NEW_SHA ($REMOTE_SHA)"

echo "=== 2. Tagging current image as $ROLLBACK_IMAGE ==="
if docker image inspect "$IMAGE_NAME" >/dev/null 2>&1; then
  docker tag "$IMAGE_NAME" "$ROLLBACK_IMAGE"
  echo "[OK] Saved rollback image $ROLLBACK_IMAGE"
fi

echo "=== 3. Building $IMAGE_NAME ==="
docker build -t "$IMAGE_NAME" "$REPO_DIR"

echo "=== 4. Recreating Compose stack ($COMPOSE_FILE) ==="
SIRIUS_SECRETS_DIR="$RAM_DIR" docker compose -f "$COMPOSE_FILE" up -d --force-recreate

verify_post_start
echo ""
echo "[OK] Update complete ($PREV_SHA -> $NEW_SHA). Rollback image saved as $ROLLBACK_IMAGE."
