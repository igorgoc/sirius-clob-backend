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
#   4. Before restarting, prints bridge_transfers counts per status and requires a
#      second explicit "yes" confirmation if any transfers are non-terminal.
#   5. Takes an atomic online SQLite snapshot (VACUUM INTO + PRAGMA integrity_check)
#      into /var/backups/sirius-clob/pre-update-clob_state-<UTC>.db (unencrypted
#      local rollback copy, chmod 600, contains ZERO private keys; retention keeps
#      the last 10 pre-update-*.db files). Nightly off-server R2 backups remain
#      separately age-encrypted.
#   6. Verifies `/api/clob/health` returns ok=true; auto-warns with rollback cmd on failure.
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
  # rc-10 (Hunt #21 L-4): Require NON-EMPTY (-s) RAM secret files (never pass on 0-byte placeholders!)
  if [ ! -s "$RAM_DIR/bsc_bridge_relayer_pk" ] || [ ! -s "$RAM_DIR/sirius_bridge_hot_float_pk" ] || [ ! -s "$RAM_DIR/bsc_bridge_validator_1_pk" ]; then
    echo "[REFUSED] Required RAM secret files are missing or 0-byte in $RAM_DIR. Run unlock_thinkpad_ram_keys.sh first." >&2
    exit 1
  fi
  if [[ "$COMPOSE_FILE" != *soak* ]]; then
    for vk in bsc_bridge_validator_1_pk bsc_bridge_validator_2_pk bsc_bridge_validator_3_pk; do
      if [ ! -s "$RAM_DIR/$vk" ]; then
        echo "[REFUSED] Mainnet requires non-empty $RAM_DIR/$vk (got missing or 0 bytes)." >&2
        exit 1
      fi
      local key_val
      key_val="$(tr -d '\r\n' < "$RAM_DIR/$vk")"
      if ! [[ "$key_val" =~ ^(0x)?[0-9a-fA-F]{64}$ ]]; then
        echo "[REFUSED] Malformed EVM private key format in $RAM_DIR/$vk." >&2
        exit 1
      fi
    done
    for tk in bsc_signer_auth_token_api bsc_signer_auth_token_1 bsc_signer_auth_token_2 bsc_signer_auth_token_3; do
      if [ ! -s "$RAM_DIR/$tk" ] || [ "$(wc -c < "$RAM_DIR/$tk" | tr -d ' ')" -lt 16 ]; then
        echo "[REFUSED] Missing or too-short signer auth token in $RAM_DIR/$tk." >&2
        exit 1
      fi
    done
  fi
}

BACKUP_DIR="${SIRIUS_BACKUP_DIR:-/var/backups/sirius-clob}"
PRE_UPDATE_RETENTION="${SIRIUS_PRE_UPDATE_RETENTION:-10}"

resolve_host_sqlite_db() {
  # rc-7 M-2: Strictly isolate soak vs Mainnet paths so Mainnet updates never inspect/backup a stale Testnet soak DB!
  local candidates=()
  if [[ "$COMPOSE_FILE" == *soak* ]]; then
    candidates=("$REPO_DIR/soak-data/sqlite/clob_state.db")
  else
    candidates=("$REPO_DIR/data/sqlite/clob_state.db" "$REPO_DIR/cluster/clob_state.db")
  fi
  for candidate in "${candidates[@]}"; do
    if [ -f "$candidate" ]; then
      echo "$candidate"
      return 0
    fi
  done
  return 1
}

run_host_sqlite_as_owner() {
  local src_db="$1"
  shift
  local db_uid="" db_gid=""
  if [ "$(id -u)" -eq 0 ] && command -v setpriv >/dev/null 2>&1; then
    db_uid="$(stat -c '%u' "$src_db" 2>/dev/null || true)"
    db_gid="$(stat -c '%g' "$src_db" 2>/dev/null || true)"
    if [ -n "$db_uid" ] && [ -n "$db_gid" ] && [ "$db_uid" -ne 0 ]; then
      setpriv --reuid "$db_uid" --regid "$db_gid" --clear-groups "$@"
      return $?
    fi
  fi
  "$@"
}

check_in_flight_transfers_before_restart() {
  local container_name status_out non_term confirm2
  container_name="${SIRIUS_API_CONTAINER:-sirius-clob-clob-api-1}"
  echo "=== Checking bridge_transfers status counts before restart ==="
  status_out=""
  if docker ps --format '{{.Names}}' 2>/dev/null | grep -qx "$container_name"; then
    status_out="$(docker exec "$container_name" node -e '
      const fs = require("fs");
      const Database = require("better-sqlite3");
      const src = "/app/cluster/clob_state.db";
      if (!fs.existsSync(src)) { console.log("NON_TERMINAL=0"); process.exit(0); }
      const db = new Database(src, { readonly: true });
      const rows = db.prepare("SELECT status, COUNT(*) as n FROM bridge_transfers GROUP BY status ORDER BY status").all();
      const nonTerm = db.prepare("SELECT COUNT(*) as n FROM bridge_transfers WHERE status NOT IN (\x27COMPLETED\x27,\x27FAILED\x27,\x27FAILED_PERMANENT\x27,\x27REFUNDED\x27)").get().n;
      db.close();
      for (const r of rows) console.log("STATUS_ROW=" + r.status + ":" + r.n);
      console.log("NON_TERMINAL=" + nonTerm);
    ' 2>/dev/null || true)"
  else
    local host_db=""
    host_db="$(resolve_host_sqlite_db || true)"
    if [ -n "$host_db" ] && command -v python3 >/dev/null 2>&1; then
      status_out="$(run_host_sqlite_as_owner "$host_db" python3 -c '
import sqlite3, sys
c = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True)
rows = c.execute("SELECT status, COUNT(*) FROM bridge_transfers GROUP BY status ORDER BY status").fetchall()
nt = c.execute("SELECT COUNT(*) FROM bridge_transfers WHERE status NOT IN (\x27COMPLETED\x27,\x27FAILED\x27,\x27FAILED_PERMANENT\x27,\x27REFUNDED\x27)").fetchone()[0]
c.close()
for s, n in rows: print(f"STATUS_ROW={s}:{n}")
print(f"NON_TERMINAL={nt}")
' "$host_db" 2>/dev/null || true)"
    fi
  fi

  if [ -z "$status_out" ]; then
    echo "  (No bridge_transfers table/DB detected yet)"
    return 0
  fi

  local any_rows=0
  while IFS= read -r line; do
    case "$line" in
      STATUS_ROW=*)
        any_rows=1
        echo "  - ${line#STATUS_ROW=}"
        ;;
    esac
  done <<< "$status_out"
  [ "$any_rows" -eq 0 ] && echo "  (0 rows in bridge_transfers)"

  non_term="$(echo "$status_out" | sed -n 's/^NON_TERMINAL=//p' | tail -n 1)"
  non_term="${non_term:-0}"
  if [ "$non_term" -gt 0 ]; then
    echo ""
    echo "⚠️  [WARNING] ${non_term} NON-TERMINAL bridge transfer(s) are currently in flight!"
    echo "    Restarting mid-flight can delay settlement or fail a legacy-ID migration."
    if [ "$AUTO_YES" != true ]; then
      read -r -p 'Type "yes" AGAIN to confirm restarting with non-terminal transfers in flight (anything else aborts): ' confirm2
      if [ "$confirm2" != "yes" ]; then
        echo "[ABORTED] Restart cancelled while non-terminal transfers are in flight."
        exit 1
      fi
    fi
  else
    echo "[OK] All bridge transfers are in terminal state (0 non-terminal)."
  fi
}

prune_pre_update_backups() {
  local keep pruned_count
  keep="$PRE_UPDATE_RETENTION"
  pruned_count=0
  while IFS= read -r old_file; do
    [ -z "$old_file" ] && continue
    rm -f "$old_file"
    pruned_count=$((pruned_count + 1))
  done < <(ls -1t "${BACKUP_DIR}"/pre-update-*.db 2>/dev/null | tail -n +"$((keep + 1))" || true)
  if [ "$pruned_count" -gt 0 ]; then
    echo "[OK] Pruned ${pruned_count} old pre-update SQLite snapshot(s) in ${BACKUP_DIR} (keeping last ${keep})."
  fi
}

backup_sqlite_before_restart() {
  local stamp container_name host_out tmp_in_container
  stamp="$(date -u '+%Y%m%dT%H%M%SZ')"
  container_name="${SIRIUS_API_CONTAINER:-sirius-clob-clob-api-1}"
  mkdir -p "$BACKUP_DIR"
  chmod 700 "$BACKUP_DIR" 2>/dev/null || true
  host_out="${BACKUP_DIR}/pre-update-clob_state-${stamp}.db"
  tmp_in_container="/tmp/pre-update-clob_state-${stamp}.db"

  echo "=== Taking consistent SQLite backup (VACUUM INTO) before restart ==="
  if docker ps --format '{{.Names}}' 2>/dev/null | grep -qx "$container_name"; then
    docker exec "$container_name" node -e '
      const Database = require("better-sqlite3");
      const src = "/app/cluster/clob_state.db";
      const dst = process.argv[1];
      const fs = require("fs");
      if (!fs.existsSync(src)) { console.log("NO_DB"); process.exit(0); }
      const db = new Database(src, { readonly: true });
      db.exec("VACUUM INTO " + JSON.stringify(dst).replace(/^"|"$/g, "\x27"));
      db.close();
      const checkDb = new Database(dst, { readonly: true });
      const res = checkDb.pragma("integrity_check", { simple: true });
      checkDb.close();
      if (res !== "ok") { throw new Error("SQLite integrity_check failed: " + res); }
      console.log("VACUUM_OK");
    ' "$tmp_in_container"
    if docker exec "$container_name" test -f "$tmp_in_container" 2>/dev/null; then
      # Stream via `docker exec cat` because /tmp is a tmpfs mount (docker cp cannot read container tmpfs mounts!)
      docker exec "$container_name" cat "$tmp_in_container" > "$host_out"
      docker exec "$container_name" rm -f "$tmp_in_container" 2>/dev/null || true
      if [ ! -s "$host_out" ]; then
        echo "[FAIL] Pre-update SQLite backup is empty: ${host_out}" >&2
        exit 1
      fi
      chmod 600 "$host_out"
      echo "[OK] Consistent SQLite backup (VACUUM INTO, integrity_check=ok) saved: ${host_out} ($(du -h "$host_out" | cut -f1))"
      prune_pre_update_backups
    else
      echo "[INFO] No live /app/cluster/clob_state.db found inside ${container_name}; skipping VACUUM INTO."
    fi
  else
    # Fallback when clob-api is not running: match COMPOSE_FILE and run as DB owner UID:GID so WAL files are never poisoned!
    local host_db=""
    host_db="$(resolve_host_sqlite_db || true)"
    if [ -n "$host_db" ] && (command -v sqlite3 >/dev/null 2>&1 || command -v python3 >/dev/null 2>&1); then
      local stage_dir db_uid="" db_gid=""
      stage_dir="$(mktemp -d /tmp/sirius-sqlite-stage.XXXXXX)"
      if [ "$(id -u)" -eq 0 ] && command -v setpriv >/dev/null 2>&1; then
        db_uid="$(stat -c '%u' "$host_db" 2>/dev/null || true)"
        db_gid="$(stat -c '%g' "$host_db" 2>/dev/null || true)"
        if [ -n "$db_uid" ] && [ -n "$db_gid" ] && [ "$db_uid" -ne 0 ]; then
          chown "$db_uid:$db_gid" "$stage_dir"
          chmod 700 "$stage_dir"
        fi
      fi
      if command -v sqlite3 >/dev/null 2>&1; then
        if ! run_host_sqlite_as_owner "$host_db" sqlite3 "$host_db" "VACUUM INTO '${stage_dir}/snap.db';"; then
          rm -rf "$stage_dir"
          echo "ERROR: Pre-restart SQLite VACUUM INTO failed for ${host_db}." >&2
          exit 1
        fi
      else
        if ! run_host_sqlite_as_owner "$host_db" python3 -c 'import sqlite3, sys; c=sqlite3.connect(sys.argv[1]); c.execute("VACUUM INTO ?", (sys.argv[2],)); c.close()' "$host_db" "${stage_dir}/snap.db"; then
          rm -rf "$stage_dir"
          echo "ERROR: Pre-restart SQLite VACUUM INTO failed for ${host_db}." >&2
          exit 1
        fi
      fi
      mv "${stage_dir}/snap.db" "$host_out"
      rm -rf "$stage_dir"
      chown 0:0 "$host_out" 2>/dev/null || true
      chmod 600 "$host_out"
      echo "[OK] Consistent SQLite backup (VACUUM INTO) saved: ${host_out} ($(du -h "$host_out" | cut -f1))"
      prune_pre_update_backups
    else
      echo "[INFO] ${container_name} not running and no host clob_state.db found; skipping pre-restart SQLite backup."
    fi
  fi
}

resolve_vault_pubkey_for_compose() {
  # rc-8 (Hunt #16 H-1) + rc-11 (Hunt #22 L-3): Propagate public SIRIUS_VAULT_PUBLIC_KEY and
  # SIRIUS_SIGNER_RPC_URLS from active env file so docker compose ${...} interpolation sees api.env!
  local env_file="/etc/sirius-clob/api.env"
  if [[ "$COMPOSE_FILE" == *soak* ]]; then
    env_file="/etc/sirius-clob/testnet2-soak.env"
  fi
  if [ -r "$env_file" ]; then
    if [ -z "${SIRIUS_VAULT_PUBLIC_KEY:-}" ]; then
      SIRIUS_VAULT_PUBLIC_KEY="$(grep -E '^[[:space:]]*SIRIUS_VAULT_PUBLIC_KEY=' "$env_file" | tail -n 1 | cut -d= -f2- | tr -d "'\"\r" || true)"
    fi
    if [ -z "${SIRIUS_SIGNER_RPC_URLS:-}" ]; then
      SIRIUS_SIGNER_RPC_URLS="$(grep -E '^[[:space:]]*SIRIUS_SIGNER_RPC_URLS=' "$env_file" | tail -n 1 | cut -d= -f2- | tr -d "'\"\r" || true)"
    fi
  fi
}

ensure_signer_data_dirs() {
  # Hunt #11 M-8: Ensure isolated bsc-signer-1..3 bind dirs exist with UIDs 1011..1013 so SQLite never hits SQLITE_CANTOPEN
  local data_root="$REPO_DIR/data"
  if [[ "$COMPOSE_FILE" == *soak* ]]; then
    data_root="$REPO_DIR/soak-data"
  fi
  for idx in 1 2 3; do
    local uid=$((1010 + idx))
    local dir="$data_root/bsc-signer-$idx"
    mkdir -p "$dir"
    chown "$uid:$uid" "$dir" 2>/dev/null || true
    chmod 700 "$dir" 2>/dev/null || true
  done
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

  # Hunt #11 M-8: Also verify isolated BSC EVM signers (bsc-signer-1..3) are alive and healthy (>= 2-of-3 quorum)!
  echo "=== Verifying isolated BSC EVM signers (bsc-signer-1..3) ==="
  local healthy_signers=0
  for idx in 1 2 3; do
    local port=$((7000 + idx))
    local s_ok=false
    for _ in 1 2 3; do
      local s_health=""
      s_health="$(SIRIUS_SECRETS_DIR="$RAM_DIR" docker compose -f "$COMPOSE_FILE" exec -T clob-api node -e "fetch('http://bsc-signer-${idx}:${port}/health',{signal:AbortSignal.timeout(4000)}).then(r=>r.text()).then(t=>console.log(t)).catch(()=>process.exit(1))" 2>/dev/null || true)"
      if echo "$s_health" | grep -q '"ok":true'; then
        s_ok=true
        break
      fi
      sleep 2
    done
    if [ "$s_ok" = true ]; then
      echo "  [OK] bsc-signer-${idx} healthy"
      healthy_signers=$((healthy_signers + 1))
    else
      echo "  [WARN] bsc-signer-${idx} NOT healthy on port ${port}" >&2
    fi
  done
  local min_healthy_signers=2
  if [[ "$COMPOSE_FILE" != *soak* ]]; then
    min_healthy_signers=3
  fi
  if [ "$healthy_signers" -lt "$min_healthy_signers" ]; then
    echo "[FAIL] Only ${healthy_signers}/3 isolated BSC signers are healthy (need >= ${min_healthy_signers})!" >&2
    echo "       Inspect logs: sudo docker compose -f $COMPOSE_FILE logs bsc-signer-1 bsc-signer-2 bsc-signer-3" >&2
    exit 1
  fi
  echo "[OK] Isolated BSC signer quorum verified (${healthy_signers}/3 UP)."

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
  backup_sqlite_before_restart
  ensure_signer_data_dirs
  docker tag "$ROLLBACK_IMAGE" "$IMAGE_NAME"
  resolve_vault_pubkey_for_compose
  SIRIUS_SECRETS_DIR="$RAM_DIR" SIRIUS_VAULT_PUBLIC_KEY="${SIRIUS_VAULT_PUBLIC_KEY:-}" SIRIUS_SIGNER_RPC_URLS="${SIRIUS_SIGNER_RPC_URLS:-}" docker compose -f "$COMPOSE_FILE" up -d --force-recreate --remove-orphans
  verify_post_start
  echo "[OK] Rollback complete."
  exit 0
fi

check_release_tag() {
  local ref="${1:-HEAD}"
  local label="${2:-Deployed HEAD}"
  local short_sha exact_tag nearest_tag
  short_sha="$(git rev-parse --short "${ref}^{commit}")"
  exact_tag="$(git describe --tags --exact-match "$ref" 2>/dev/null || true)"
  if [ -n "$exact_tag" ]; then
    echo "[OK] ${label} (${short_sha}) matches exact release tag: ${exact_tag}"
  else
    nearest_tag="$(git describe --tags --abbrev=0 "$ref" 2>/dev/null || echo 'none')"
    echo "" >&2
    echo "========================================================================" >&2
    echo "[WARN] ${label} (${short_sha}) is NOT an exact release tag!" >&2
    echo "       Nearest tag: ${nearest_tag}" >&2
    echo "       Production Mainnet deploys should sit on an exact frozen rc-* tag." >&2
    echo "========================================================================" >&2
    echo "" >&2
  fi
}

# Default: UPDATE mode
require_ram_unlocked

echo "=== 1. Fetching latest code ($BRANCH) in $REPO_DIR ==="
cd "$REPO_DIR"
PREV_SHA="$(git rev-parse --short HEAD)"
git fetch origin "$BRANCH"
git fetch --tags origin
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
check_release_tag "origin/$BRANCH" "Target origin/$BRANCH"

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
check_release_tag "HEAD" "Deployed HEAD"

echo "=== 2. Tagging current image as $ROLLBACK_IMAGE ==="
if docker image inspect "$IMAGE_NAME" >/dev/null 2>&1; then
  docker tag "$IMAGE_NAME" "$ROLLBACK_IMAGE"
  echo "[OK] Saved rollback image $ROLLBACK_IMAGE"
fi

echo "=== 3. Building $IMAGE_NAME (GIT_COMMIT=$NEW_SHA) ==="
docker build --build-arg "GIT_COMMIT=$NEW_SHA" -t "$IMAGE_NAME" "$REPO_DIR"

echo "=== 4. Pre-restart transfer check, SQLite snapshot & Recreating Compose stack ($COMPOSE_FILE) ==="
check_in_flight_transfers_before_restart
backup_sqlite_before_restart
ensure_signer_data_dirs
resolve_vault_pubkey_for_compose
SIRIUS_SECRETS_DIR="$RAM_DIR" SIRIUS_VAULT_PUBLIC_KEY="${SIRIUS_VAULT_PUBLIC_KEY:-}" SIRIUS_SIGNER_RPC_URLS="${SIRIUS_SIGNER_RPC_URLS:-}" docker compose -f "$COMPOSE_FILE" up -d --force-recreate --remove-orphans

verify_post_start
echo ""
check_release_tag "HEAD" "Deployed HEAD"
echo "[OK] Update complete ($PREV_SHA -> $NEW_SHA). Rollback image saved as $ROLLBACK_IMAGE."
