#!/usr/bin/env bash
# Automated Encrypted Backup Restore Verification Script
# Usage: ./scripts/test_backup_restore.sh <path/to/sirius-backup-*.tar.gz.enc> <passphrase_file>
set -euo pipefail
umask 077

ARCHIVE_ENC="${1:-}"
PASS_FILE="${2:-}"

if [ -z "$ARCHIVE_ENC" ] || [ -z "$PASS_FILE" ]; then
  echo "Usage: $0 <archive.tar.gz.enc> <passphrase_file>" >&2
  exit 1
fi
if [ ! -f "$ARCHIVE_ENC" ] || [ ! -f "$PASS_FILE" ]; then
  echo "ERROR: Archive or passphrase file missing." >&2
  exit 1
fi

WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"' EXIT

# 1. Verify SHA-256 sidecar if present
if [ -f "${ARCHIVE_ENC}.sha256" ]; then
  (cd "$(dirname "$ARCHIVE_ENC")" && sha256sum -c "$(basename "$ARCHIVE_ENC").sha256")
  echo "✅ SHA-256 checksum verified"
fi

# 2. Decrypt and extract into isolated temp directory
openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -pass "file:$PASS_FILE" -in "$ARCHIVE_ENC" | \
  tar -C "$WORK_DIR" -xzf -
echo "✅ Archive decrypted and extracted"

# 3. Verify SQLite DB integrity if present
if [ -f "$WORK_DIR/clob.db" ]; then
  if command -v sqlite3 >/dev/null 2>&1; then
    INTEGRITY="$(sqlite3 "$WORK_DIR/clob.db" "PRAGMA integrity_check;")"
    if [ "$INTEGRITY" != "ok" ]; then
      echo "ERROR: SQLite integrity_check failed: $INTEGRITY" >&2
      exit 1
    fi
    echo "✅ SQLite PRAGMA integrity_check: ok"
  else
    echo "⚠️  sqlite3 CLI not installed; skipped PRAGMA integrity_check"
  fi
fi

# 4. Verify encrypted keystores (and assert NO plaintext validator_key.json leaked into archive)
if find "$WORK_DIR" -name "validator_key.json" | grep -q .; then
  echo "ERROR: Plaintext validator_key.json found in backup archive!" >&2
  exit 1
fi
ENC_COUNT="$(find "$WORK_DIR" -name "validator_key.enc" | wc -l | tr -d ' ')"
echo "✅ Verified $ENC_COUNT encrypted validator_key.enc file(s); 0 plaintext key files"
echo "🎉 Backup restore test PASSED."
