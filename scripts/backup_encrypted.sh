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
SQLITE_DB="${SQLITE_DB:-/opt/sirius-clob/data/sqlite/clob.db}"
SECRETS_DIR="${SECRETS_DIR:-/opt/sirius-clob/secrets}"
SOAK_SECRETS_DIR="${SOAK_SECRETS_DIR:-/opt/sirius-clob/soak-secrets}"
DEPLOYMENTS_DIR="${DEPLOYMENTS_DIR:-$REPO_DIR/contracts/bsc-bridge/deployments}"
ENV_TEMPLATE="${ENV_TEMPLATE:-$REPO_DIR/env.template}"
AGE_RECIPIENTS_FILE="${AGE_RECIPIENTS_FILE:-/etc/sirius-clob/backup_age_recipients.txt}"
BACKUP_OUT_DIR="${BACKUP_OUT_DIR:-/var/backups/sirius-clob}"
BACKUP_REMOTE="${BACKUP_REMOTE:-}" # e.g., r2:sirius-clob-backups or b2:sirius-clob-backups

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

# 1. WAL-safe SQLite snapshot + exact per-table row-count manifest
if [ -f "$SQLITE_DB" ]; then
  if command -v sqlite3 >/dev/null 2>&1; then
    sqlite3 "$SQLITE_DB" ".timeout 5000" ".backup '$WORK_DIR/payload/clob.db'"
    # Record exact sorted table row counts for restore verification
    sqlite3 "$WORK_DIR/payload/clob.db" \
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name;" | \
      while IFS= read -r tbl; do
        [ -z "$tbl" ] && continue
        cnt="$(sqlite3 "$WORK_DIR/payload/clob.db" "SELECT COUNT(*) FROM \"$tbl\";")"
        printf '%s=%s\n' "$tbl" "$cnt"
      done > "$WORK_DIR/payload/row_counts.txt"
  else
    echo "ERROR: sqlite3 CLI required for WAL-safe backup and row-count verification." >&2
    exit 1
  fi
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
