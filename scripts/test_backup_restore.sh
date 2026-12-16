#!/usr/bin/env bash
# Automated `age` Backup & Restore Verification Script (Item B)
#
# Modes:
#   1. Self-test mode (no arguments):
#      Generates a throwaway age keypair, creates a sample SQLite DB + encrypted keystore,
#      runs backup_encrypted.sh, decrypts & restores with the throwaway identity, runs
#      PRAGMA integrity_check AND compares exact per-table row counts, failing loudly on any mismatch.
#
#   2. Verify existing archive mode:
#      ./scripts/test_backup_restore.sh <archive.tar.gz.age> <age_identity_file>
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

if ! command -v age >/dev/null 2>&1 || ! command -v age-keygen >/dev/null 2>&1; then
  echo "ERROR: 'age' and 'age-keygen' binaries are required." >&2
  exit 1
fi
if ! command -v sqlite3 >/dev/null 2>&1; then
  echo "ERROR: 'sqlite3' CLI is required for PRAGMA integrity_check and row-count verification." >&2
  exit 1
fi

verify_archive() {
  local archive="$1"
  local identity="$2"
  local expected_counts_file="${3:-}"

  local work
  work="$(mktemp -d)"
  trap 'rm -rf "$work"' RETURN

  # Decrypt with private age identity (authenticated ChaCha20-Poly1305 — fails on any tampering!)
  age -d -i "$identity" "$archive" | tar -C "$work" -xzf -
  echo "✅ Authenticated age decryption + tar extraction succeeded"

  # Fail if any plaintext validator_key.json leaked into the backup
  if find "$work" -name "validator_key.json" | grep -q .; then
    echo "ERROR: Plaintext validator_key.json found inside backup archive!" >&2
    exit 1
  fi

  # Verify SQLite DB integrity & row counts (canonical clob_state.db or legacy clob.db)
  local restored_db=""
  if [ -f "$work/clob_state.db" ]; then
    restored_db="$work/clob_state.db"
  elif [ -f "$work/clob.db" ]; then
    restored_db="$work/clob.db"
  fi
  if [ -n "$restored_db" ]; then
    local integrity
    integrity="$(sqlite3 "$restored_db" "PRAGMA integrity_check;")"
    if [ "$integrity" != "ok" ]; then
      echo "ERROR: SQLite PRAGMA integrity_check FAILED: $integrity" >&2
      exit 1
    fi
    echo "✅ SQLite PRAGMA integrity_check ($(basename "$restored_db")): ok"

    local actual_counts="$work/actual_row_counts.txt"
    sqlite3 "$restored_db" \
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name;" | \
      while IFS= read -r tbl; do
        [ -z "$tbl" ] && continue
        cnt="$(sqlite3 "$restored_db" "SELECT COUNT(*) FROM \"$tbl\";")"
        printf '%s=%s\n' "$tbl" "$cnt"
      done > "$actual_counts"

    local ref_counts="${expected_counts_file:-$work/row_counts.txt}"
    if [ ! -f "$ref_counts" ]; then
      echo "ERROR: Missing row_counts.txt manifest in backup archive!" >&2
      exit 1
    fi
    if ! diff -u "$ref_counts" "$actual_counts"; then
      echo "ERROR: Restored SQLite row counts DO NOT MATCH expected counts!" >&2
      exit 1
    fi
    echo "✅ SQLite per-table row counts match 100%:"
    sed 's/^/   /' "$actual_counts"
  else
    echo "ERROR: clob_state.db missing from backup archive!" >&2
    exit 1
  fi

  # Verify isolated BSC signer anti-equivocation journals if present
  if [ -d "$work/signer-journals" ]; then
    while IFS= read -r jdb; do
      [ -z "$jdb" ] && continue
      local j_int
      j_int="$(sqlite3 "$jdb" "PRAGMA integrity_check;")"
      if [ "$j_int" != "ok" ]; then
        echo "ERROR: Signer journal integrity_check FAILED ($jdb): $j_int" >&2
        exit 1
      fi
    done < <(find "$work/signer-journals" -type f -name '*.db')
    echo "✅ Verified isolated BSC signer journal integrity"
  fi

  local enc_count
  enc_count="$(find "$work/keystores" -name "validator_key.enc" 2>/dev/null | wc -l | tr -d ' ')"
  echo "✅ Verified $enc_count encrypted validator_key.enc file(s); 0 plaintext key files"
}

if [ $# -eq 0 ]; then
  # Self-test mode: throwaway age keypair -> backup -> restore -> integrity + row count check
  TMP_TEST="$(mktemp -d)"
  trap 'rm -rf "$TMP_TEST"' EXIT

  IDENTITY_FILE="$TMP_TEST/throwaway.agekey"
  RECIPIENTS_FILE="$TMP_TEST/recipients.txt"
  age-keygen -o "$IDENTITY_FILE" 2>/dev/null
  age-keygen -y "$IDENTITY_FILE" > "$RECIPIENTS_FILE"

  mkdir -p "$TMP_TEST/secrets/node1" "$TMP_TEST/out" "$TMP_TEST/data/bsc-signer-1"
  echo '{"cipher":"aes-256-gcm","version":1}' > "$TMP_TEST/secrets/node1/validator_key.enc"

  # Hunt #11 H-1: Verify backup_encrypted.sh FAILS CLOSED if SQLITE_DB does not exist!
  if SQLITE_DB="$TMP_TEST/nonexistent_clob.db" \
     SECRETS_DIR="$TMP_TEST/secrets" \
     AGE_RECIPIENTS_FILE="$RECIPIENTS_FILE" \
     BACKUP_OUT_DIR="$TMP_TEST/out" \
     "$SCRIPT_DIR/backup_encrypted.sh" 2>/dev/null; then
    echo "ERROR: backup_encrypted.sh MUST fail closed when SQLITE_DB is missing!" >&2
    exit 1
  fi
  echo "✅ backup_encrypted.sh fails closed when SQLITE_DB is missing"

  DB_FILE="$TMP_TEST/clob_state.db"
  sqlite3 "$DB_FILE" "
    CREATE TABLE bridge_transfers (transfer_id TEXT PRIMARY KEY, status TEXT);
    INSERT INTO bridge_transfers VALUES ('IN:56:1', 'COMPLETED'), ('OUT:184:1', 'SIGNED');
    CREATE TABLE used_nonces (caller_key TEXT, nonce TEXT, PRIMARY KEY (caller_key, nonce));
    INSERT INTO used_nonces VALUES ('aaaa', 'n1'), ('bbbb', 'n2'), ('cccc', 'n3');
  "
  sqlite3 "$TMP_TEST/data/bsc-signer-1/signer.db" "
    CREATE TABLE signed_burns (sirius_tx_hash TEXT PRIMARY KEY, deadline INTEGER);
    INSERT INTO signed_burns VALUES ('AA', 1700000000);
  "
  EXPECTED_COUNTS="$TMP_TEST/expected_counts.txt"
  printf 'bridge_transfers=2\nused_nonces=3\n' > "$EXPECTED_COUNTS"

  SQLITE_DB="$DB_FILE" \
  DATA_DIR="$TMP_TEST/data" \
  SOAK_DATA_DIR="$TMP_TEST/no-soak" \
  SECRETS_DIR="$TMP_TEST/secrets" \
  AGE_RECIPIENTS_FILE="$RECIPIENTS_FILE" \
  BACKUP_OUT_DIR="$TMP_TEST/out" \
    "$SCRIPT_DIR/backup_encrypted.sh"

  ARCHIVE="$(ls "$TMP_TEST/out"/sirius-backup-*.tar.gz.age | head -n 1)"
  verify_archive "$ARCHIVE" "$IDENTITY_FILE" "$EXPECTED_COUNTS"
  echo "🎉 Self-test (throwaway age keypair -> backup -> restore -> PRAGMA + row counts) PASSED."
elif [ $# -eq 2 ]; then
  verify_archive "$1" "$2"
  echo "🎉 Archive restore verification PASSED."
else
  echo "Usage:" >&2
  echo "  $0                                          # Self-test with throwaway age keypair" >&2
  echo "  $0 <archive.tar.gz.age> <age_identity_file> # Verify existing backup archive" >&2
  exit 1
fi
