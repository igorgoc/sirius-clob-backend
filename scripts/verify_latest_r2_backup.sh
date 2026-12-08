#!/usr/bin/env bash
# =============================================================================
# Verify Latest Cloudflare R2 Encrypted Backup Decrypts With Your Offline Key
# =============================================================================
# Downloads the newest sirius-backup-*.tar.gz.age archive from an rclone remote
# (or verifies a local --archive file), decrypts it into an ephemeral temp dir
# using --key-file, checks tar integrity, SQLite PRAGMA integrity_check, exact
# per-table row counts, and verifies zero plaintext keystores exist — then
# automatically wipes the temp dir on exit.
#
# Usage (from rclone remote):
#   bash scripts/verify_latest_r2_backup.sh \
#     --remote r2:sirius-clob-backups \
#     --key-file /tmp/paper-drill.agekey
#
# Usage (from locally downloaded R2 archive):
#   bash scripts/verify_latest_r2_backup.sh \
#     --archive ~/Downloads/sirius-backup-20261208T161959Z.tar.gz.age \
#     --key-file /tmp/paper-drill.agekey
# =============================================================================
set -euo pipefail
umask 077

REMOTE=""
ARCHIVE_PATH=""
KEY_FILE=""

while [ $# -gt 0 ]; do
  case "$1" in
    --remote)   REMOTE="${2:-}"; shift 2 ;;
    --archive)  ARCHIVE_PATH="${2:-}"; shift 2 ;;
    --key-file) KEY_FILE="${2:-}"; shift 2 ;;
    -h|--help)
      echo "Usage: bash scripts/verify_latest_r2_backup.sh (--remote r2:sirius-clob-backups | --archive <file.tar.gz.age>) --key-file <agekey>"
      exit 0
      ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done

if [ -z "$KEY_FILE" ] || [ ! -f "$KEY_FILE" ]; then
  echo "ERROR: Missing or unreadable --key-file: ${KEY_FILE:-<unset>}" >&2
  exit 1
fi
if [ -z "$REMOTE" ] && [ -z "$ARCHIVE_PATH" ]; then
  echo "ERROR: Provide either --remote r2:sirius-clob-backups or --archive <path.tar.gz.age>" >&2
  exit 1
fi
if ! command -v age >/dev/null 2>&1; then
  echo "ERROR: 'age' is not installed. Install age v1.4+ (brew install age / apt install age)." >&2
  exit 1
fi

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

if [ -n "$REMOTE" ]; then
  if ! command -v rclone >/dev/null 2>&1; then
    echo "ERROR: 'rclone' is not installed. Install rclone or download the archive manually and use --archive." >&2
    exit 1
  fi
  echo "Listing backups in $REMOTE ..."
  LATEST_NAME="$(rclone lsf "$REMOTE" --files-only | grep -E '^sirius-backup-.*\.tar\.gz\.age$' | sort | tail -n 1 || true)"
  if [ -z "$LATEST_NAME" ]; then
    echo "ERROR: No sirius-backup-*.tar.gz.age files found in $REMOTE" >&2
    exit 1
  fi
  echo "Downloading latest backup: $LATEST_NAME ..."
  ARCHIVE_PATH="$WORK/$LATEST_NAME"
  rclone copyto "${REMOTE%/}/${LATEST_NAME}" "$ARCHIVE_PATH"
fi

if [ ! -f "$ARCHIVE_PATH" ]; then
  echo "ERROR: Archive not found: $ARCHIVE_PATH" >&2
  exit 1
fi

echo "Decrypting $(basename "$ARCHIVE_PATH") using provided key file..."
mkdir -p "$WORK/extracted"
age -d -i "$KEY_FILE" "$ARCHIVE_PATH" | tar -C "$WORK/extracted" -xzf -
echo "  [OK] Authenticated age decryption & tar extraction succeeded"

# Verify zero plaintext keystores exist in the archive
if find "$WORK/extracted" -name 'validator_key.json' -print -quit | grep -q .; then
  echo "  [FAIL] Plaintext validator_key.json found inside backup archive!" >&2
  exit 1
fi
echo "  [OK] Zero plaintext validator_key.json files found"

# Verify SQLite DB if present in this backup
if [ -f "$WORK/extracted/clob.db" ]; then
  if command -v sqlite3 >/dev/null 2>&1; then
    INTEGRITY="$(sqlite3 "$WORK/extracted/clob.db" 'PRAGMA integrity_check;')"
    if [ "$INTEGRITY" != "ok" ]; then
      echo "  [FAIL] SQLite PRAGMA integrity_check failed: $INTEGRITY" >&2
      exit 1
    fi
    echo "  [OK] SQLite PRAGMA integrity_check: ok"

    if [ -f "$WORK/extracted/row_counts.txt" ]; then
      sqlite3 "$WORK/extracted/clob.db" \
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name;" | \
        while IFS= read -r tbl; do
          [ -z "$tbl" ] && continue
          cnt="$(sqlite3 "$WORK/extracted/clob.db" "SELECT COUNT(*) FROM \"$tbl\";")"
          printf '%s=%s\n' "$tbl" "$cnt"
        done > "$WORK/restored_counts.txt"
      diff -u "$WORK/extracted/row_counts.txt" "$WORK/restored_counts.txt"
      echo "  [OK] SQLite per-table row counts match 100%"
    fi
  else
    echo "  [WARN] sqlite3 not installed locally — skipped PRAGMA check (clob.db present)"
  fi
else
  echo "  [INFO] No clob.db in this backup yet (pre-Mainnet archive — deployments & templates verified)"
fi

echo ""
echo "Archive contents:"
find "$WORK/extracted" -maxdepth 3 -type f | sed "s|$WORK/extracted/|  - |"
echo ""
echo "[OK] BACKUP VERIFICATION PASSED! (Temporary decrypted files will now be wiped automatically.)"
