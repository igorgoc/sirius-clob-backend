#!/usr/bin/env bash
# ==============================================================================
# Sirius ThinkPad Option B — RAM-Only (tmpfs) Hot-Key & Keystore Unlock Script
# ==============================================================================
# Keeps ALL hot bridge keys (BSC_BRIDGE_RELAYER_PK, SIRIUS_BRIDGE_HOT_FLOAT_PK,
# validator signer PKs, and node1/2/3 keystore passphrases) strictly in RAM
# tmpfs (/run/sirius-secrets) — NEVER plaintext on the SSD.
#
# When power is cut or the ThinkPad reboots, /run/sirius-secrets is wiped
# automatically. After reboot, SSH in via Tailscale and run this script once.
#
# Usage:
#   sudo bash scripts/unlock_thinkpad_ram_keys.sh --seal     # One-time: create encrypted /etc/sirius-clob/ram-keys.age
#   sudo bash scripts/unlock_thinkpad_ram_keys.sh            # After reboot: prompt once, decrypt into RAM tmpfs
#   sudo bash scripts/unlock_thinkpad_ram_keys.sh --up       # Unlock into RAM tmpfs + start docker-compose.prod.yml
#   sudo bash scripts/unlock_thinkpad_ram_keys.sh --status   # Verify tmpfs mount, loaded files, and clean api.env
#   sudo bash scripts/unlock_thinkpad_ram_keys.sh --lock     # Wipe & unmount /run/sirius-secrets immediately
# ==============================================================================
set -euo pipefail

RAM_DIR="${SIRIUS_SECRETS_DIR:-/run/sirius-secrets}"
SEALED_FILE="${SIRIUS_RAM_KEYS_AGE:-/etc/sirius-clob/ram-keys.age}"
API_ENV_FILE="${SIRIUS_API_ENV:-/etc/sirius-clob/api.env}"
COMPOSE_FILE="${SIRIUS_COMPOSE_FILE:-/opt/sirius-clob/docker-compose.prod.yml}"

MODE="unlock"
START_COMPOSE=false

for arg in "$@"; do
  case "$arg" in
    --seal) MODE="seal" ;;
    --status) MODE="status" ;;
    --lock) MODE="lock" ;;
    --up) START_COMPOSE=true ;;
    -h|--help)
      sed -n '2,22p' "$0"
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      exit 1
      ;;
  esac
done

ensure_tmpfs() {
  mkdir -p "$RAM_DIR"
  chmod 700 "$RAM_DIR"
  if ! findmnt -n -o FSTYPE "$RAM_DIR" 2>/dev/null | grep -qx "tmpfs"; then
    mount -t tmpfs -o size=4M,mode=0700,noexec,nosuid,nodev tmpfs "$RAM_DIR"
  fi
  chmod 700 "$RAM_DIR"
}

check_api_env_clean() {
  if [ -f "$API_ENV_FILE" ]; then
    if grep -qE '^[[:space:]]*(BSC_BRIDGE_RELAYER_PK|SIRIUS_BRIDGE_HOT_FLOAT_PK|BSC_BRIDGE_SIGNER_PK|BSC_BRIDGE_VALIDATOR_[0-9]+_PK)=' "$API_ENV_FILE"; then
      echo "[WARN] $API_ENV_FILE still contains plaintext private keys! Move them into $SEALED_FILE (--seal) and delete them from $API_ENV_FILE." >&2
      return 1
    fi
  fi
  return 0
}

prompt_secret() {
  local label="$1"
  local varname="$2"
  local val=""
  read -rsp "$label: " val
  echo "" >&2
  printf -v "$varname" '%s' "$val"
}

write_ram_files_from_env_text() {
  local content="$1"
  umask 077
  : > "$RAM_DIR/hot_keys.env"
  chmod 600 "$RAM_DIR/hot_keys.env"

  while IFS= read -r line || [ -n "$line" ]; do
    [ -z "$line" ] && continue
    case "$line" in
      \#*) continue ;;
      NODE1_KEYSTORE_PASS=*)
        printf '%s' "${line#NODE1_KEYSTORE_PASS=}" > "$RAM_DIR/node1_keystore_pass"
        chmod 600 "$RAM_DIR/node1_keystore_pass"
        ;;
      NODE2_KEYSTORE_PASS=*)
        printf '%s' "${line#NODE2_KEYSTORE_PASS=}" > "$RAM_DIR/node2_keystore_pass"
        chmod 600 "$RAM_DIR/node2_keystore_pass"
        ;;
      NODE3_KEYSTORE_PASS=*)
        printf '%s' "${line#NODE3_KEYSTORE_PASS=}" > "$RAM_DIR/node3_keystore_pass"
        chmod 600 "$RAM_DIR/node3_keystore_pass"
        ;;
      *)
        printf '%s\n' "$line" >> "$RAM_DIR/hot_keys.env"
        ;;
    esac
  done <<< "$content"
}

if [ "$MODE" = "status" ]; then
  echo "=== Sirius RAM-Only Secrets Status ==="
  FSTYPE="$(findmnt -n -o FSTYPE "$RAM_DIR" 2>/dev/null || echo 'UNMOUNTED')"
  echo "Mount path : $RAM_DIR"
  echo "Filesystem : $FSTYPE"
  if [ "$FSTYPE" = "tmpfs" ]; then
    echo "RAM-only   : YES (wiped automatically on power-off/reboot)"
    for f in hot_keys.env node1_keystore_pass node2_keystore_pass node3_keystore_pass; do
      if [ -s "$RAM_DIR/$f" ]; then
        echo "  [LOADED] $f"
      else
        echo "  [EMPTY ] $f"
      fi
    done
    if [ -s "$RAM_DIR/hot_keys.env" ]; then
      echo "Loaded env keys (names only):"
      grep -oE '^[A-Z0-9_]+' "$RAM_DIR/hot_keys.env" | sed 's/^/  - /'
    fi
  else
    echo "RAM-only   : LOCKED (not mounted)"
  fi
  if check_api_env_clean; then
    echo "Disk check : OK (no bridge private keys in $API_ENV_FILE)"
  fi
  exit 0
fi

if [ "$MODE" = "lock" ]; then
  if findmnt -n "$RAM_DIR" >/dev/null 2>&1; then
    rm -rf "${RAM_DIR:?}/"*
    umount "$RAM_DIR"
    echo "[OK] Wiped and unmounted $RAM_DIR from RAM."
  else
    echo "[OK] $RAM_DIR is already unmounted."
  fi
  exit 0
fi

if [ "$MODE" = "seal" ]; then
  if ! command -v age >/dev/null 2>&1; then
    echo "Error: 'age' is required for --seal (install age v1.4+)." >&2
    exit 1
  fi
  mkdir -p "$(dirname "$SEALED_FILE")"
  chmod 700 "$(dirname "$SEALED_FILE")"
  ensure_tmpfs

  echo "=== One-Time Seal: Encrypt Hot Keys + Keystore Passphrases ==="
  echo "Values are typed silently and NEVER written plaintext to disk."
  echo "Leave optional fields blank and press Enter to skip."
  echo ""

  prompt_secret "BSC_BRIDGE_RELAYER_PK (relayer gas wallet, 0x...)" RELAYER_PK
  prompt_secret "SIRIUS_BRIDGE_HOT_FLOAT_PK (Sirius capped hot-float wallet)" HOT_FLOAT_PK
  prompt_secret "BSC_BRIDGE_SIGNER_PK (optional single-signer key, or blank)" SIGNER_PK
  prompt_secret "NODE1_KEYSTORE_PASS (signer-1 keystore passphrase, or blank)" N1_PASS
  prompt_secret "NODE2_KEYSTORE_PASS (signer-2 keystore passphrase, or blank)" N2_PASS
  prompt_secret "NODE3_KEYSTORE_PASS (signer-3 keystore passphrase, or blank)" N3_PASS

  TMP_PLAIN="$RAM_DIR/.seal_tmp"
  umask 077
  {
    [ -n "$RELAYER_PK" ] && echo "BSC_BRIDGE_RELAYER_PK=$RELAYER_PK"
    [ -n "$HOT_FLOAT_PK" ] && echo "SIRIUS_BRIDGE_HOT_FLOAT_PK=$HOT_FLOAT_PK"
    [ -n "$SIGNER_PK" ] && echo "BSC_BRIDGE_SIGNER_PK=$SIGNER_PK"
    [ -n "$N1_PASS" ] && echo "NODE1_KEYSTORE_PASS=$N1_PASS"
    [ -n "$N2_PASS" ] && echo "NODE2_KEYSTORE_PASS=$N2_PASS"
    [ -n "$N3_PASS" ] && echo "NODE3_KEYSTORE_PASS=$N3_PASS"
  } > "$TMP_PLAIN"

  echo ""
  echo "Now choose ONE master unlock passphrase for $SEALED_FILE:"
  age -p -o "$SEALED_FILE" "$TMP_PLAIN"
  chmod 600 "$SEALED_FILE"
  rm -f "$TMP_PLAIN"
  echo "[OK] Encrypted bundle written to $SEALED_FILE (chmod 600)."
  echo "Next: remove any *_PK lines from $API_ENV_FILE, then test with:"
  echo "  sudo bash $0"
  exit 0
fi

# Default: UNLOCK mode
ensure_tmpfs

if [ -f "$SEALED_FILE" ]; then
  if ! command -v age >/dev/null 2>&1; then
    echo "Error: 'age' is required to decrypt $SEALED_FILE." >&2
    exit 1
  fi
  echo "Unlocking $SEALED_FILE into RAM-only tmpfs ($RAM_DIR)..."
  TMP_UNLOCK="$RAM_DIR/.unlock_tmp"
  umask 077
  rm -f "$TMP_UNLOCK"
  age -d -o "$TMP_UNLOCK" "$SEALED_FILE"
  DECRYPTED="$(cat "$TMP_UNLOCK")"
  rm -f "$TMP_UNLOCK"
  write_ram_files_from_env_text "$DECRYPTED"
  unset DECRYPTED
else
  echo "No sealed bundle found at $SEALED_FILE — prompting directly into RAM ($RAM_DIR)."
  echo "(Tip: run --seal once so future reboots only need ONE master passphrase.)"
  prompt_secret "BSC_BRIDGE_RELAYER_PK" RELAYER_PK
  prompt_secret "SIRIUS_BRIDGE_HOT_FLOAT_PK" HOT_FLOAT_PK
  prompt_secret "BSC_BRIDGE_SIGNER_PK (optional, Enter to skip)" SIGNER_PK
  prompt_secret "NODE1_KEYSTORE_PASS (optional, Enter to skip)" N1_PASS
  prompt_secret "NODE2_KEYSTORE_PASS (optional, Enter to skip)" N2_PASS
  prompt_secret "NODE3_KEYSTORE_PASS (optional, Enter to skip)" N3_PASS
  BUF=""
  [ -n "$RELAYER_PK" ] && BUF+="BSC_BRIDGE_RELAYER_PK=$RELAYER_PK"$'\n'
  [ -n "$HOT_FLOAT_PK" ] && BUF+="SIRIUS_BRIDGE_HOT_FLOAT_PK=$HOT_FLOAT_PK"$'\n'
  [ -n "$SIGNER_PK" ] && BUF+="BSC_BRIDGE_SIGNER_PK=$SIGNER_PK"$'\n'
  [ -n "$N1_PASS" ] && BUF+="NODE1_KEYSTORE_PASS=$N1_PASS"$'\n'
  [ -n "$N2_PASS" ] && BUF+="NODE2_KEYSTORE_PASS=$N2_PASS"$'\n'
  [ -n "$N3_PASS" ] && BUF+="NODE3_KEYSTORE_PASS=$N3_PASS"$'\n'
  write_ram_files_from_env_text "$BUF"
  unset BUF RELAYER_PK HOT_FLOAT_PK SIGNER_PK N1_PASS N2_PASS N3_PASS
fi

check_api_env_clean || true
echo "[OK] Secrets loaded into RAM-only tmpfs ($RAM_DIR)."

if [ "$START_COMPOSE" = true ]; then
  echo "Starting production stack ($COMPOSE_FILE)..."
  SIRIUS_SECRETS_DIR="$RAM_DIR" docker compose -f "$COMPOSE_FILE" up -d
  echo "[OK] Containers started."
fi
