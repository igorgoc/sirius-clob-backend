#!/usr/bin/env bash
# ==============================================================================
# Sirius ThinkPad Option B — RAM-Only (tmpfs) Docker Secrets Unlock Script
# ==============================================================================
# Keeps ALL hot bridge keys (BSC_BRIDGE_RELAYER_PK, SIRIUS_BRIDGE_HOT_FLOAT_PK,
# BSC_BRIDGE_SIGNER_PK, BSC_BRIDGE_VALIDATOR_{1,2,3}_PK, and node{1,2,3}
# keystore passphrases) as separate chmod-600 files strictly in RAM tmpfs
# (/run/sirius-secrets) — NEVER in env_file and NEVER in Docker config.v2.json.
#
# When power is cut or the ThinkPad reboots, /run/sirius-secrets is wiped
# automatically and `restart: "no"` prevents bridge containers from starting
# until you explicitly unlock and run `--up`.
#
# Usage:
#   sudo bash scripts/unlock_thinkpad_ram_keys.sh --seal     # One-time: create encrypted /etc/sirius-clob/ram-keys.age
#   sudo bash scripts/unlock_thinkpad_ram_keys.sh            # After reboot: prompt once, decrypt into RAM tmpfs files
#   sudo bash scripts/unlock_thinkpad_ram_keys.sh --up       # Unlock into RAM tmpfs + start compose stack
#   sudo bash scripts/unlock_thinkpad_ram_keys.sh --status   # Verify tmpfs mount, loaded secrets, and zero-keys-on-disk
#   sudo bash scripts/unlock_thinkpad_ram_keys.sh --lock     # Stop & remove containers + wipe & unmount /run/sirius-secrets
# ==============================================================================
set -euo pipefail
# rc-13 (Astra L-02): Prevent shell process from ever writing a core dump containing decrypted secrets
ulimit -c 0 2>/dev/null || true

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RAM_DIR="${SIRIUS_SECRETS_DIR:-/run/sirius-secrets}"
SEALED_FILE="${SIRIUS_RAM_KEYS_AGE:-/etc/sirius-clob/ram-keys.age}"
COMPOSE_FILE="${SIRIUS_COMPOSE_FILE:-/opt/sirius-clob/docker-compose.prod.yml}"

# Always wipe any temporary decrypted staging file on exit / Ctrl-C / signal (Astra L-02)
TMP_SECRET_FILES=()
cleanup_tmp_secrets() {
  for f in "${TMP_SECRET_FILES[@]}"; do
    if [ -n "$f" ] && [ -e "$f" ]; then
      if command -v shred >/dev/null 2>&1; then
        shred -u -z -n 1 "$f" 2>/dev/null || rm -f "$f"
      else
        rm -f "$f"
      fi
    fi
  done
}
trap cleanup_tmp_secrets EXIT INT TERM

SECRET_FILES=(
  bsc_bridge_relayer_pk
  sirius_bridge_hot_float_pk
  bsc_bridge_signer_pk
  bsc_bridge_validator_1_pk
  bsc_bridge_validator_2_pk
  bsc_bridge_validator_3_pk
  bsc_signer_auth_token_api
  bsc_signer_auth_token_1
  bsc_signer_auth_token_2
  bsc_signer_auth_token_3
  node1_keystore_pass
  node2_keystore_pass
  node3_keystore_pass
)

MODE="unlock"
START_COMPOSE=false

for arg in "$@"; do
  case "$arg" in
    --seal) MODE="seal" ;;
    --status) MODE="status" ;;
    --lock) MODE="lock" ;;
    --up) START_COMPOSE=true ;;
    -h|--help)
      sed -n '2,23p' "$0"
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      exit 1
      ;;
  esac
done

check_swap_and_coredump_preflight() {
  # rc-13 (Astra L-02): Refuse unencrypted host swap on Mainnet so RAM-only secrets & container memory
  # cannot be paged to SSD swap or hibernation images!
  local is_soak=false
  if [[ "$COMPOSE_FILE" == *"soak"* ]]; then
    is_soak=true
  fi
  local unencrypted_swaps=()
  if [ -r /proc/swaps ]; then
    while read -r dev _rest; do
      [ -z "$dev" ] && continue
      [ "$dev" = "Filename" ] && continue
      # rc-14 (Astra L-02): Only allow in-RAM compressed /dev/zram* on Mainnet (never trust device-name heuristics
      # like /dev/mapper/*crypt* as proof of encryption; require zero disk-backed swap on Mainnet!).
      if [[ "$dev" == /dev/zram* ]]; then
        continue
      fi
      unencrypted_swaps+=("$dev")
    done < /proc/swaps
  fi
  if [ "${#unencrypted_swaps[@]}" -gt 0 ]; then
    if [ "$is_soak" = false ] && [ "${ALLOW_UNENCRYPTED_SWAP:-false}" != "true" ]; then
      echo "[REFUSED] Unencrypted swap is active on this host: ${unencrypted_swaps[*]}" >&2
      echo "          RAM-only secrets could be paged to disk under memory pressure (Astra L-02)!" >&2
      echo "          Disable swap before Mainnet unlock:" >&2
      echo "            sudo swapoff -a && sudo sed -i.bak '/swap/s/^/#/' /etc/fstab && sudo rm -f /swap.img /swapfile" >&2
      echo "          (Or explicitly set ALLOW_UNENCRYPTED_SWAP=true only for non-production debugging.)" >&2
      exit 1
    else
      echo "[WARN] Unencrypted swap active (${unencrypted_swaps[*]}) — acceptable on Testnet soak, MUST be disabled before Mainnet!" >&2
    fi
  fi
  if [ -r /proc/sys/kernel/core_pattern ]; then
    local cp
    cp="$(cat /proc/sys/kernel/core_pattern 2>/dev/null || true)"
    if [[ "$cp" == *"apport"* ]] || [[ "$cp" == *"coredump"* ]]; then
      echo "[WARN] Host core dumps appear enabled ($cp). Recommended before Mainnet: sudo sysctl -w fs.suid_dumpable=0 && sudo systemctl disable --now apport.service" >&2
    fi
  fi
}

ensure_tmpfs() {
  mkdir -p "$RAM_DIR"
  chmod 700 "$RAM_DIR"
  if ! findmnt -n -o FSTYPE "$RAM_DIR" 2>/dev/null | grep -qx "tmpfs"; then
    # rc-13 (Astra L-02): Prefer kernel 6.4+ `noswap` tmpfs mount option so pages in /run/sirius-secrets can never swap out!
    if ! mount -t tmpfs -o size=4M,mode=0700,noexec,nosuid,nodev,noswap tmpfs "$RAM_DIR" 2>/dev/null; then
      if [[ "$COMPOSE_FILE" != *"soak"* ]] && [ "${ALLOW_UNENCRYPTED_SWAP:-false}" != "true" ] && [ -r /proc/swaps ] && [ "$(wc -l < /proc/swaps)" -gt 1 ]; then
        echo "[REFUSED] Kernel rejected tmpfs 'noswap' option while swap is active!" >&2
        exit 1
      fi
      echo "[WARN] Kernel does not support tmpfs 'noswap' option; mounting standard tmpfs (ensure host swap is disabled)." >&2
      mount -t tmpfs -o size=4M,mode=0700,noexec,nosuid,nodev tmpfs "$RAM_DIR"
    fi
  else
    # If already mounted without noswap on a kernel that supports it, try live remount with noswap (non-fatal)
    if ! findmnt -n -o OPTIONS "$RAM_DIR" 2>/dev/null | grep -qw "noswap"; then
      mount -o remount,noswap "$RAM_DIR" 2>/dev/null || true
    fi
  fi
  chmod 700 "$RAM_DIR"
}

prompt_secret() {
  local label="$1"
  local varname="$2"
  local val=""
  read -rsp "$label: " val
  echo "" >&2
  printf -v "$varname" '%s' "$val"
}

secret_owner_uid() {
  case "$1" in
    node1_keystore_pass)        echo "1001" ;;
    node2_keystore_pass)        echo "1002" ;;
    node3_keystore_pass)        echo "1003" ;;
    bsc_bridge_validator_1_pk|bsc_signer_auth_token_1) echo "1011" ;;
    bsc_bridge_validator_2_pk|bsc_signer_auth_token_2) echo "1012" ;;
    bsc_bridge_validator_3_pk|bsc_signer_auth_token_3) echo "1013" ;;
    *)                          echo "1004" ;; # clob-api hot keys & auth token
  esac
}

write_secret_file() {
  local name="$1"
  local val="$2"
  local uid
  uid="$(secret_owner_uid "$name")"
  umask 077
  rm -f "$RAM_DIR/$name"
  printf '%s' "$val" > "$RAM_DIR/$name"
  chown "${uid}:${uid}" "$RAM_DIR/$name"
  chmod 400 "$RAM_DIR/$name"
}

write_ram_files_from_env_text() {
  local content="$1"
  umask 077
  # Snapshot existing RAM auth token BEFORE clearing SECRET_FILES (rc-7 cold audit H-1)
  local prev_signer_tok=""
  if [ "${ROTATE_SIGNER_AUTH_TOKEN:-false}" != "true" ] && [ -s "$RAM_DIR/bsc_signer_auth_token_api" ]; then
    prev_signer_tok="$(tr -d '\r\n' < "$RAM_DIR/bsc_signer_auth_token_api")"
  fi
  # Ensure every expected secret file exists (empty if unused, owned by its service UID, 0400)
  for sf in "${SECRET_FILES[@]}"; do
    write_secret_file "$sf" ""
  done

  while IFS= read -r line || [ -n "$line" ]; do
    [ -z "$line" ] && continue
    case "$line" in
      \#*) continue ;;
      BSC_BRIDGE_RELAYER_PK=*)        write_secret_file "bsc_bridge_relayer_pk"        "${line#BSC_BRIDGE_RELAYER_PK=}" ;;
      SIRIUS_BRIDGE_HOT_FLOAT_PK=*)   write_secret_file "sirius_bridge_hot_float_pk"   "${line#SIRIUS_BRIDGE_HOT_FLOAT_PK=}" ;;
      BSC_BRIDGE_SIGNER_PK=*)         write_secret_file "bsc_bridge_signer_pk"         "${line#BSC_BRIDGE_SIGNER_PK=}" ;;
      BSC_BRIDGE_VALIDATOR_1_PK=*)    write_secret_file "bsc_bridge_validator_1_pk"    "${line#BSC_BRIDGE_VALIDATOR_1_PK=}" ;;
      BSC_BRIDGE_VALIDATOR_2_PK=*)    write_secret_file "bsc_bridge_validator_2_pk"    "${line#BSC_BRIDGE_VALIDATOR_2_PK=}" ;;
      BSC_BRIDGE_VALIDATOR_3_PK=*)    write_secret_file "bsc_bridge_validator_3_pk"    "${line#BSC_BRIDGE_VALIDATOR_3_PK=}" ;;
      NODE1_KEYSTORE_PASS=*)          write_secret_file "node1_keystore_pass"          "${line#NODE1_KEYSTORE_PASS=}" ;;
      NODE2_KEYSTORE_PASS=*)          write_secret_file "node2_keystore_pass"          "${line#NODE2_KEYSTORE_PASS=}" ;;
      NODE3_KEYSTORE_PASS=*)          write_secret_file "node3_keystore_pass"          "${line#NODE3_KEYSTORE_PASS=}" ;;
    esac
  done <<< "$content"

  # Reuse existing RAM auth token if already present (prevents breaking live bsc-signer-1..3 auth on re-run;
  # pass ROTATE_SIGNER_AUTH_TOKEN=true to force rotation when restarting the full stack!)
  local signer_tok="$prev_signer_tok"
  unset prev_signer_tok
  if [ -z "$signer_tok" ]; then
    signer_tok="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  fi
  write_secret_file "bsc_signer_auth_token_api" "$signer_tok"
  write_secret_file "bsc_signer_auth_token_1"   "$signer_tok"
  write_secret_file "bsc_signer_auth_token_2"   "$signer_tok"
  write_secret_file "bsc_signer_auth_token_3"   "$signer_tok"
  unset signer_tok
}

if [ "$MODE" = "status" ]; then
  echo "=== Sirius RAM-Only Secrets Status ==="
  FSTYPE="$(findmnt -n -o FSTYPE "$RAM_DIR" 2>/dev/null || echo 'UNMOUNTED')"
  echo "Mount path : $RAM_DIR"
  echo "Filesystem : $FSTYPE"
  if [ "$FSTYPE" = "tmpfs" ]; then
    echo "RAM-only   : YES (wiped automatically on power-off/reboot)"
    for f in "${SECRET_FILES[@]}"; do
      meta="$(stat -c '%u:%g %a' "$RAM_DIR/$f" 2>/dev/null || echo 'missing')"
      if [ -s "$RAM_DIR/$f" ]; then
        echo "  [LOADED] $f ($meta)"
      else
        echo "  [EMPTY ] $f ($meta)"
      fi
    done
  else
    echo "RAM-only   : LOCKED (not mounted)"
  fi
  echo ""
  if [ -x "$SCRIPT_DIR/check_no_keys_on_disk.sh" ]; then
    bash "$SCRIPT_DIR/check_no_keys_on_disk.sh" || true
  fi
  exit 0
fi

if [ "$MODE" = "lock" ]; then
  if [ -f "$COMPOSE_FILE" ] && command -v docker >/dev/null 2>&1; then
    echo "Stopping and removing bridge containers ($COMPOSE_FILE)..."
    docker compose -f "$COMPOSE_FILE" down --remove-orphans || true
  fi
  if findmnt -n "$RAM_DIR" >/dev/null 2>&1; then
    rm -rf "${RAM_DIR:?}/"*
    umount "$RAM_DIR"
    echo "[OK] Stopped containers, wiped and unmounted $RAM_DIR from RAM."
  else
    echo "[OK] Containers stopped and $RAM_DIR is already unmounted."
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
  check_swap_and_coredump_preflight
  ensure_tmpfs

  echo "=== One-Time Seal: Encrypt Hot Keys + Keystore Passphrases ==="
  echo "Values are typed silently and NEVER written plaintext to disk."
  echo "Use a strong master passphrase (at least 5 random Diceware words)."
  echo "Leave optional fields blank and press Enter to skip."
  echo ""

  prompt_secret "BSC_BRIDGE_RELAYER_PK (relayer gas wallet, 0x...)" RELAYER_PK
  prompt_secret "SIRIUS_BRIDGE_HOT_FLOAT_PK (Sirius capped hot-float wallet)" HOT_FLOAT_PK
  prompt_secret "BSC_BRIDGE_SIGNER_PK (optional single-signer key, or blank)" SIGNER_PK
  prompt_secret "BSC_BRIDGE_VALIDATOR_1_PK (validator 1 EVM key, or blank)" VAL1_PK
  prompt_secret "BSC_BRIDGE_VALIDATOR_2_PK (validator 2 EVM key, or blank)" VAL2_PK
  prompt_secret "BSC_BRIDGE_VALIDATOR_3_PK (validator 3 EVM key, or blank)" VAL3_PK
  prompt_secret "NODE1_KEYSTORE_PASS (signer-1 keystore passphrase, or blank)" N1_PASS
  prompt_secret "NODE2_KEYSTORE_PASS (signer-2 keystore passphrase, or blank)" N2_PASS
  prompt_secret "NODE3_KEYSTORE_PASS (signer-3 keystore passphrase, or blank)" N3_PASS

  TMP_PLAIN="$RAM_DIR/.seal_tmp.$$"
  TMP_SECRET_FILES+=("$TMP_PLAIN")
  umask 077
  {
    [ -n "$RELAYER_PK" ] && echo "BSC_BRIDGE_RELAYER_PK=$RELAYER_PK"
    [ -n "$HOT_FLOAT_PK" ] && echo "SIRIUS_BRIDGE_HOT_FLOAT_PK=$HOT_FLOAT_PK"
    [ -n "$SIGNER_PK" ] && echo "BSC_BRIDGE_SIGNER_PK=$SIGNER_PK"
    [ -n "$VAL1_PK" ] && echo "BSC_BRIDGE_VALIDATOR_1_PK=$VAL1_PK"
    [ -n "$VAL2_PK" ] && echo "BSC_BRIDGE_VALIDATOR_2_PK=$VAL2_PK"
    [ -n "$VAL3_PK" ] && echo "BSC_BRIDGE_VALIDATOR_3_PK=$VAL3_PK"
    [ -n "$N1_PASS" ] && echo "NODE1_KEYSTORE_PASS=$N1_PASS"
    [ -n "$N2_PASS" ] && echo "NODE2_KEYSTORE_PASS=$N2_PASS"
    [ -n "$N3_PASS" ] && echo "NODE3_KEYSTORE_PASS=$N3_PASS"
  } > "$TMP_PLAIN"

  echo ""
  echo "Now enter ONE strong master passphrase (5+ random words) for $SEALED_FILE:"
  age -p -o "$SEALED_FILE" "$TMP_PLAIN"
  chmod 600 "$SEALED_FILE"
  rm -f "$TMP_PLAIN"
  echo "[OK] Encrypted bundle written to $SEALED_FILE (chmod 600)."
  echo "Next: verify zero plaintext keys on disk with:"
  echo "  sudo bash $0 --status"
  exit 0
fi

# Default: UNLOCK mode
check_swap_and_coredump_preflight
ensure_tmpfs

if [ -f "$SEALED_FILE" ]; then
  if ! command -v age >/dev/null 2>&1; then
    echo "Error: 'age' is required to decrypt $SEALED_FILE." >&2
    exit 1
  fi
  echo "Unlocking $SEALED_FILE into RAM-only tmpfs ($RAM_DIR)..."
  TMP_UNLOCK="$RAM_DIR/.unlock_tmp.$$"
  TMP_SECRET_FILES+=("$TMP_UNLOCK")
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
  prompt_secret "BSC_BRIDGE_VALIDATOR_1_PK (optional, Enter to skip)" VAL1_PK
  prompt_secret "BSC_BRIDGE_VALIDATOR_2_PK (optional, Enter to skip)" VAL2_PK
  prompt_secret "BSC_BRIDGE_VALIDATOR_3_PK (optional, Enter to skip)" VAL3_PK
  prompt_secret "NODE1_KEYSTORE_PASS (optional, Enter to skip)" N1_PASS
  prompt_secret "NODE2_KEYSTORE_PASS (optional, Enter to skip)" N2_PASS
  prompt_secret "NODE3_KEYSTORE_PASS (optional, Enter to skip)" N3_PASS
  BUF=""
  [ -n "$RELAYER_PK" ] && BUF+="BSC_BRIDGE_RELAYER_PK=$RELAYER_PK"$'\n'
  [ -n "$HOT_FLOAT_PK" ] && BUF+="SIRIUS_BRIDGE_HOT_FLOAT_PK=$HOT_FLOAT_PK"$'\n'
  [ -n "$SIGNER_PK" ] && BUF+="BSC_BRIDGE_SIGNER_PK=$SIGNER_PK"$'\n'
  [ -n "$VAL1_PK" ] && BUF+="BSC_BRIDGE_VALIDATOR_1_PK=$VAL1_PK"$'\n'
  [ -n "$VAL2_PK" ] && BUF+="BSC_BRIDGE_VALIDATOR_2_PK=$VAL2_PK"$'\n'
  [ -n "$VAL3_PK" ] && BUF+="BSC_BRIDGE_VALIDATOR_3_PK=$VAL3_PK"$'\n'
  [ -n "$N1_PASS" ] && BUF+="NODE1_KEYSTORE_PASS=$N1_PASS"$'\n'
  [ -n "$N2_PASS" ] && BUF+="NODE2_KEYSTORE_PASS=$N2_PASS"$'\n'
  [ -n "$N3_PASS" ] && BUF+="NODE3_KEYSTORE_PASS=$N3_PASS"$'\n'
  write_ram_files_from_env_text "$BUF"
  unset BUF RELAYER_PK HOT_FLOAT_PK SIGNER_PK VAL1_PK VAL2_PK VAL3_PK N1_PASS N2_PASS N3_PASS
fi

echo "[OK] Separate secret files loaded into RAM-only tmpfs ($RAM_DIR)."

if [ "$START_COMPOSE" = true ]; then
  # Ensure persistent data dirs exist with exact non-root container UIDs (prevents SQLITE_CANTOPEN on first boot)
  COMPOSE_DIR="$(cd "$(dirname "$COMPOSE_FILE")" && pwd)"
  if [[ "$COMPOSE_FILE" == *"soak"* ]]; then
    DATA_ROOT="$COMPOSE_DIR/soak-data"
  else
    DATA_ROOT="$COMPOSE_DIR/data"
  fi
  mkdir -p "$DATA_ROOT/node1" "$DATA_ROOT/node2" "$DATA_ROOT/node3" \
           "$DATA_ROOT/bsc-signer-1" "$DATA_ROOT/bsc-signer-2" "$DATA_ROOT/bsc-signer-3" "$DATA_ROOT/sqlite"
  # Parent dirs must be traversable (0755) so setpriv --reuid 1004/1011..1013 can reach SQLite DBs without EACCES
  chmod 755 "$COMPOSE_DIR" "$DATA_ROOT" 2>/dev/null || true
  chmod 700 "$DATA_ROOT/sqlite" "$DATA_ROOT/bsc-signer-1" "$DATA_ROOT/bsc-signer-2" "$DATA_ROOT/bsc-signer-3" 2>/dev/null || true
  chown 1001:1001 "$DATA_ROOT/node1"
  chown 1002:1002 "$DATA_ROOT/node2"
  chown 1003:1003 "$DATA_ROOT/node3"
  chown 1011:1011 "$DATA_ROOT/bsc-signer-1"
  chown 1012:1012 "$DATA_ROOT/bsc-signer-2"
  chown 1013:1013 "$DATA_ROOT/bsc-signer-3"
  chown 1004:1004 "$DATA_ROOT/sqlite"
  # rc-8 (Hunt #16 H-1) + rc-11 (Hunt #22 L-3): Propagate public SIRIUS_VAULT_PUBLIC_KEY and SIRIUS_SIGNER_RPC_URLS
  ACTIVE_ENV_FILE="/etc/sirius-clob/api.env"
  if [[ "$COMPOSE_FILE" == *"soak"* ]]; then
    ACTIVE_ENV_FILE="/etc/sirius-clob/testnet2-soak.env"
  fi
  if [ -r "$ACTIVE_ENV_FILE" ]; then
    if [ -z "${SIRIUS_VAULT_PUBLIC_KEY:-}" ]; then
      SIRIUS_VAULT_PUBLIC_KEY="$(grep -E '^[[:space:]]*SIRIUS_VAULT_PUBLIC_KEY=' "$ACTIVE_ENV_FILE" | tail -n 1 | cut -d= -f2- | tr -d "'\"\r" || true)"
    fi
    if [ -z "${SIRIUS_SIGNER_RPC_URLS:-}" ]; then
      SIRIUS_SIGNER_RPC_URLS="$(grep -E '^[[:space:]]*SIRIUS_SIGNER_RPC_URLS=' "$ACTIVE_ENV_FILE" | tail -n 1 | cut -d= -f2- | tr -d "'\"\r" || true)"
    fi
  fi
  echo "Starting bridge stack ($COMPOSE_FILE)..."
  SIRIUS_SECRETS_DIR="$RAM_DIR" SIRIUS_VAULT_PUBLIC_KEY="${SIRIUS_VAULT_PUBLIC_KEY:-}" SIRIUS_SIGNER_RPC_URLS="${SIRIUS_SIGNER_RPC_URLS:-}" docker compose -f "$COMPOSE_FILE" up -d --remove-orphans
  echo "[OK] Containers started (restart: no; Docker metadata contains ZERO plaintext keys)."
fi
