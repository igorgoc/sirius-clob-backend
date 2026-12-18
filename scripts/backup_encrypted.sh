#!/usr/bin/env bash
# Nightly Authenticated Public-Key Encrypted Backup using `age` (Item B)
#
# Security property:
#   The VPS holds ONLY the public `age` recipient key (age1...).
#   It can WRITE encrypted backups, but even a root compromise on the VPS CANNOT decrypt them.
#   The private identity (AGE-SECRET-KEY-1...) stays offline with the operator.
#
# Backed-up contents:
#   1. WAL-safe SQLite snapshot (clob.db) + exact per-table row counts (row_counts.txt)
#   2. Encrypted validator keystores (validator_key.enc ONLY — never plaintext .json)
#   3. Deployment manifests (contracts/bsc-bridge/deployments/*.json)
#   4. Non-secret environment template (.env.example)
#
# Usage:
#   AGE_RECIPIENTS_FILE=/etc/sirius-clob/backup_age_recipients.txt \
#   BACKUP_REMOTE="r2:sirius-clob-backups" \
#   ./scripts/backup_encrypted.sh
set -euo pipefail
umask 077

REPO_DIR="${REPO_DIR:-$(cd "$(dirname "$0")/.." && pwd)}"
if [ -z "${SQLITE_DB:-}" ]; then
  # rc-8 (Hunt #17 L-2): Respect SIRIUS_COMPOSE_FILE (and running clob-api container mount if unset)
  # so a stale data/sqlite/clob_state.db can NEVER shadow a live soak-data/sqlite/clob_state.db!
  if [ -n "${SIRIUS_COMPOSE_FILE:-}" ]; then
    if [[ "$SIRIUS_COMPOSE_FILE" == *soak* ]]; then
      SQLITE_DB="/opt/sirius-clob/soak-data/sqlite/clob_state.db"
    else
      SQLITE_DB="/opt/sirius-clob/data/sqlite/clob_state.db"
    fi
  else
    LIVE_DB_MOUNT=""
    if command -v docker >/dev/null 2>&1; then
      LIVE_DB_MOUNT="$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/app/cluster"}}{{.Source}}{{end}}{{end}}' "${SIRIUS_API_CONTAINER:-sirius-clob-clob-api-1}" 2>/dev/null || true)"
    fi
    if [ -n "$LIVE_DB_MOUNT" ] && [ -f "${LIVE_DB_MOUNT}/clob_state.db" ]; then
      SQLITE_DB="${LIVE_DB_MOUNT}/clob_state.db"
    elif [ -f "/opt/sirius-clob/data/sqlite/clob_state.db" ]; then
      SQLITE_DB="/opt/sirius-clob/data/sqlite/clob_state.db"
    elif [ -f "/opt/sirius-clob/soak-data/sqlite/clob_state.db" ]; then
      SQLITE_DB="/opt/sirius-clob/soak-data/sqlite/clob_state.db"
    else
      SQLITE_DB="/opt/sirius-clob/data/sqlite/clob_state.db"
    fi
  fi
elif [ ! -f "$SQLITE_DB" ] && [[ "$SQLITE_DB" == */clob.db ]]; then
  # Hunt #11 rc-5 deploy compat: pre-rc-5 /etc/cron.d/sirius-backup passed legacy clob.db path;
  # auto-resolve sibling clob_state.db (or soak-data clob_state.db for the legacy default path) with warning!
  SIBLING_STATE_DB="${SQLITE_DB%/clob.db}/clob_state.db"
  if [ -f "$SIBLING_STATE_DB" ]; then
    echo "WARN: Legacy SQLITE_DB=$SQLITE_DB not found; auto-resolved to $SIBLING_STATE_DB (update /etc/cron.d/sirius-backup)." >&2
    SQLITE_DB="$SIBLING_STATE_DB"
  elif [ "$SQLITE_DB" = "/opt/sirius-clob/data/sqlite/clob.db" ] && [ -f "/opt/sirius-clob/soak-data/sqlite/clob_state.db" ]; then
    echo "WARN: Legacy SQLITE_DB=$SQLITE_DB not found; auto-resolved to /opt/sirius-clob/soak-data/sqlite/clob_state.db (update /etc/cron.d/sirius-backup)." >&2
    SQLITE_DB="/opt/sirius-clob/soak-data/sqlite/clob_state.db"
  fi
fi
ALLOW_EMPTY_DB="${ALLOW_EMPTY_DB:-false}"
DATA_DIR="${DATA_DIR:-/opt/sirius-clob/data}"
SOAK_DATA_DIR="${SOAK_DATA_DIR:-/opt/sirius-clob/soak-data}"
SECRETS_DIR="${SECRETS_DIR:-/opt/sirius-clob/secrets}"
SOAK_SECRETS_DIR="${SOAK_SECRETS_DIR:-/opt/sirius-clob/soak-secrets}"
DEPLOYMENTS_DIR="${DEPLOYMENTS_DIR:-$REPO_DIR/contracts/bsc-bridge/deployments}"
ENV_TEMPLATE="${ENV_TEMPLATE:-$REPO_DIR/env.template}"
AGE_RECIPIENTS_FILE="${AGE_RECIPIENTS_FILE:-/etc/sirius-clob/backup_age_recipients.txt}"
BACKUP_OUT_DIR="${BACKUP_OUT_DIR:-/var/backups/sirius-clob}"
BACKUP_REMOTE="${BACKUP_REMOTE:-}" # e.g., r2:sirius-clob-backups or b2:sirius-clob-backups
LOCAL_RETENTION_DAYS="${LOCAL_RETENTION_DAYS:-14}"
LOCAL_MIN_KEEP="${LOCAL_MIN_KEEP:-3}"

# rc-7 C-2: Run sqlite3 .backup as the DB file's actual owner UID:GID when invoked as root so WAL
# sidecar files (-wal/-shm) are NEVER created/poisoned with root:root 0600 ownership!
sqlite_backup_as_owner() {
  local src_db="$1"
  local dst_db="$2"
  local db_uid="" db_gid=""
  if [ "$(id -u)" -eq 0 ] && command -v setpriv >/dev/null 2>&1; then
    db_uid="$(stat -c '%u' "$src_db" 2>/dev/null || true)"
    db_gid="$(stat -c '%g' "$src_db" 2>/dev/null || true)"
    if [ -n "$db_uid" ] && [ -n "$db_gid" ] && [ "$db_uid" -ne 0 ]; then
      local stage_dir
      stage_dir="$(mktemp -d /tmp/sirius-sqlite-stage.XXXXXX)"
      chown "$db_uid:$db_gid" "$stage_dir"
      chmod 700 "$stage_dir"
      if setpriv --reuid "$db_uid" --regid "$db_gid" --clear-groups \
        sqlite3 "$src_db" ".timeout 5000" ".backup '${stage_dir}/snap.db'"; then
        mv "${stage_dir}/snap.db" "$dst_db"
        chown 0:0 "$dst_db" 2>/dev/null || true
        chmod 600 "$dst_db"
        rm -rf "$stage_dir"
        return 0
      else
        rm -rf "$stage_dir"
        return 1
      fi
    fi
  fi
  sqlite3 "$src_db" ".timeout 5000" ".backup '${dst_db}'"
}

if ! command -v age >/dev/null 2>&1; then
  echo "ERROR: 'age' binary not found in PATH. Install age (apt install age / brew install age)." >&2
  exit 1
fi
if [ ! -f "$AGE_RECIPIENTS_FILE" ]; then
  echo "ERROR: AGE_RECIPIENTS_FILE not found: $AGE_RECIPIENTS_FILE" >&2
  exit 1
fi
# Fail closed if someone accidentally placed a private identity key on the VPS
if grep -q "AGE-SECRET-KEY-" "$AGE_RECIPIENTS_FILE"; then
  echo "ERROR: REFUSED — AGE_RECIPIENTS_FILE contains a private AGE-SECRET-KEY! Keep private identity offline." >&2
  exit 1
fi
if ! grep -q "^age1[a-z0-9]" "$AGE_RECIPIENTS_FILE"; then
  echo "ERROR: AGE_RECIPIENTS_FILE does not contain a valid public age1... recipient." >&2
  exit 1
fi

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"' EXIT

mkdir -p "$BACKUP_OUT_DIR" "$WORK_DIR/payload/keystores" "$WORK_DIR/payload/deployments"

# 1. WAL-safe SQLite snapshot + exact per-table row-count manifest (Hunt #11 H-1: FAIL CLOSED if DB missing!)
if [ -f "$SQLITE_DB" ]; then
  if command -v sqlite3 >/dev/null 2>&1; then
    sqlite_backup_as_owner "$SQLITE_DB" "$WORK_DIR/payload/clob_state.db"
    # Record exact sorted table row counts for restore verification
    sqlite3 "$WORK_DIR/payload/clob_state.db" \
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name;" | \
      while IFS= read -r tbl; do
        [ -z "$tbl" ] && continue
        cnt="$(sqlite3 "$WORK_DIR/payload/clob_state.db" "SELECT COUNT(*) FROM \"$tbl\";")"
        printf '%s=%s\n' "$tbl" "$cnt"
      done > "$WORK_DIR/payload/row_counts.txt"
  else
    echo "ERROR: sqlite3 CLI required for WAL-safe backup and row-count verification." >&2
    exit 1
  fi
else
  if [ "$ALLOW_EMPTY_DB" = "true" ]; then
    echo "WARN: SQLITE_DB not found ($SQLITE_DB), continuing because ALLOW_EMPTY_DB=true" >&2
  else
    echo "ERROR: REFUSED — SQLITE_DB not found: $SQLITE_DB (set ALLOW_EMPTY_DB=true only for pre-init archives)." >&2
    exit 1
  fi
fi

# 1b. WAL-safe snapshots of isolated BSC EVM signer anti-equivocation journals (bsc-signer-1..3/signer.db)
if command -v sqlite3 >/dev/null 2>&1; then
  for base_dir in "$DATA_DIR" "$SOAK_DATA_DIR"; do
    [ -d "$base_dir" ] || continue
    tag="$(basename "$base_dir")"
    for idx in 1 2 3; do
      sdb="$base_dir/bsc-signer-$idx/signer.db"
      if [ -f "$sdb" ]; then
        mkdir -p "$WORK_DIR/payload/signer-journals/$tag"
        sqlite_backup_as_owner "$sdb" "$WORK_DIR/payload/signer-journals/$tag/bsc-signer-$idx.db"
      fi
    done
  done
fi

# 2. Encrypted validator keystores ONLY (never plaintext .json or passphrases)
if [ -d "$SECRETS_DIR" ]; then
  find "$SECRETS_DIR" -maxdepth 3 -name "validator_key.enc" -exec sh -c '
    for f in "$@"; do
      rel="${f#'"$SECRETS_DIR"'/}"
      mkdir -p "'"$WORK_DIR"'/payload/keystores/$(dirname "$rel")"
      cp "$f" "'"$WORK_DIR"'/payload/keystores/$rel"
    done
  ' _ {} +
fi
if [ -d "$SOAK_SECRETS_DIR" ]; then
  find "$SOAK_SECRETS_DIR" -maxdepth 3 -name "validator_key.enc" -exec sh -c '
    for f in "$@"; do
      rel="${f#'"$SOAK_SECRETS_DIR"'/}"
      mkdir -p "'"$WORK_DIR"'/payload/soak-keystores/$(dirname "$rel")"
      cp "$f" "'"$WORK_DIR"'/payload/soak-keystores/$rel"
    done
  ' _ {} +
fi

# 3. Deployment manifests
if [ -d "$DEPLOYMENTS_DIR" ]; then
  cp "$DEPLOYMENTS_DIR"/*.json "$WORK_DIR/payload/deployments/" 2>/dev/null || true
fi

# 4. Non-secret .env template
if [ -f "$ENV_TEMPLATE" ]; then
  cp "$ENV_TEMPLATE" "$WORK_DIR/payload/env.template"
fi

# 5. Tar + gzip + `age` authenticated public-key encryption (ChaCha20-Poly1305)
ARCHIVE_AGE="$BACKUP_OUT_DIR/sirius-backup-${STAMP}.tar.gz.age"
tar -C "$WORK_DIR/payload" -czf - . | age -R "$AGE_RECIPIENTS_FILE" -o "$ARCHIVE_AGE"
echo "Created age-encrypted backup: $ARCHIVE_AGE"

# 6. Upload to off-provider bucket (Cloudflare R2 or Backblaze B2 via rclone)
if [ -n "$BACKUP_REMOTE" ]; then
  if ! command -v rclone >/dev/null 2>&1; then
    echo "ERROR: BACKUP_REMOTE is set but rclone is not installed." >&2
    exit 1
  fi
  rclone copy "$ARCHIVE_AGE" "$BACKUP_REMOTE"
  echo "Uploaded encrypted backup to $BACKUP_REMOTE"
else
  echo "WARN: BACKUP_REMOTE not set — backup kept locally only (configure R2/B2 for off-provider DR)."
fi

# 7. Prune old local encrypted archives beyond LOCAL_RETENTION_DAYS (always retaining >= LOCAL_MIN_KEEP newest)
if [ "$LOCAL_RETENTION_DAYS" -gt 0 ] 2>/dev/null; then
  PRUNE_IDX=0
  while IFS= read -r arch; do
    [ -z "$arch" ] && continue
    PRUNE_IDX=$((PRUNE_IDX + 1))
    if [ "$PRUNE_IDX" -le "$LOCAL_MIN_KEEP" ]; then
      continue
    fi
    if [ -n "$(find "$arch" -mtime +"$LOCAL_RETENTION_DAYS" -print 2>/dev/null)" ]; then
      rm -f "$arch"
    fi
  done < <(ls -1t "$BACKUP_OUT_DIR"/sirius-backup-*.tar.gz.age 2>/dev/null || true)
fi
