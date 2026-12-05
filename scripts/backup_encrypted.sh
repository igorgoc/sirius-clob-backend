#!/usr/bin/env bash
# Nightly Encrypted Off-Provider Backup (SQLite DB + Encrypted Keystore -> R2/B2)
# Usage:
#   BACKUP_PASSPHRASE_FILE=/etc/sirius-clob/secrets/backup_passphrase \
#   BACKUP_REMOTE="r2:sirius-clob-backups" \
#   ./scripts/backup_encrypted.sh
set -euo pipefail
umask 077

SQLITE_DB="${SQLITE_DB:-/opt/sirius-clob/data/sqlite/clob.db}"
SECRETS_DIR="${SECRETS_DIR:-/opt/sirius-clob/secrets}"
BACKUP_PASSPHRASE_FILE="${BACKUP_PASSPHRASE_FILE:-/etc/sirius-clob/secrets/backup_passphrase}"
BACKUP_OUT_DIR="${BACKUP_OUT_DIR:-/var/backups/sirius-clob}"
BACKUP_REMOTE="${BACKUP_REMOTE:-}" # e.g., r2:sirius-clob-backups or b2:sirius-clob-backups

if [ ! -f "$BACKUP_PASSPHRASE_FILE" ]; then
  echo "ERROR: BACKUP_PASSPHRASE_FILE not found: $BACKUP_PASSPHRASE_FILE" >&2
  exit 1
fi

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"' EXIT

mkdir -p "$BACKUP_OUT_DIR" "$WORK_DIR/payload/keystores"

# 1. WAL-safe consistent SQLite snapshot
if [ -f "$SQLITE_DB" ]; then
  if command -v sqlite3 >/dev/null 2>&1; then
    sqlite3 "$SQLITE_DB" ".timeout 5000" ".backup '$WORK_DIR/payload/clob.db'"
  else
    cp "$SQLITE_DB" "$WORK_DIR/payload/clob.db"
  fi
fi

# 2. Copy encrypted validator keystores ONLY (never plaintext .json keys or passphrases)
if [ -d "$SECRETS_DIR" ]; then
  find "$SECRETS_DIR" -maxdepth 3 -name "validator_key.enc" -exec sh -c '
    for f in "$@"; do
      rel="${f#'"$SECRETS_DIR"'/}"
      mkdir -p "'"$WORK_DIR"'/payload/keystores/$(dirname "$rel")"
      cp "$f" "'"$WORK_DIR"'/payload/keystores/$rel"
    done
  ' _ {} +
fi

# 3. Tar + AES-256-CBC (PBKDF2 600k iterations) encrypt + SHA-256 manifest
ARCHIVE_ENC="$BACKUP_OUT_DIR/sirius-backup-${STAMP}.tar.gz.enc"
tar -C "$WORK_DIR/payload" -czf - . | \
  openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -salt -pass "file:$BACKUP_PASSPHRASE_FILE" -out "$ARCHIVE_ENC"

sha256sum "$ARCHIVE_ENC" > "${ARCHIVE_ENC}.sha256"
echo "Created encrypted backup: $ARCHIVE_ENC"

# 4. Upload to off-provider bucket (Cloudflare R2 or Backblaze B2 via rclone)
if [ -n "$BACKUP_REMOTE" ]; then
  if ! command -v rclone >/dev/null 2>&1; then
    echo "ERROR: BACKUP_REMOTE is set but rclone is not installed." >&2
    exit 1
  fi
  rclone copy "$ARCHIVE_ENC" "$BACKUP_REMOTE"
  rclone copy "${ARCHIVE_ENC}.sha256" "$BACKUP_REMOTE"
  echo "Uploaded encrypted backup to $BACKUP_REMOTE"
else
  echo "WARN: BACKUP_REMOTE not set — backup kept locally only (configure R2/B2 for real DR)."
fi
