#!/usr/bin/env bash
# =============================================================================
# One-Command Automated Testnet Rehearsal (Self-Bootstrapping)
# =============================================================================
# Runs every smart-contract rehearsal check that can be automated and writes a
# plain-language PASS / FAIL report. Refuses to run on Mainnet (chainId 56).
# Automatically installs missing dependencies and retries fallback testnet RPCs.
#
# Usage:
#   1. Instant local dry-run (no testnet coins needed):
#        bash scripts/run_rehearsal.sh --local
#
#   2. Live BSC Testnet (chainId 97) using a throwaway testnet-only key file
#      and YOUR phone/hardware Guardian address:
#        bash scripts/run_rehearsal.sh \
#          --key-file ~/.sirius-testnet-rehearsal.key \
#          --guardian 0xYOUR_PHONE_WALLET_ADDRESS
# =============================================================================
set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
ORIG_ARGS=("$@")

# Self-bootstrap Node 20+ (or Docker) and dependencies if missing
# shellcheck source=scripts/_bootstrap_node.sh
source "$REPO_DIR/scripts/_bootstrap_node.sh"
ensure_node_or_docker "scripts/run_rehearsal.sh" "$REPO_DIR" ${ORIG_ARGS[@]+"${ORIG_ARGS[@]}"}
ensure_deps_installed "$REPO_DIR" 0

MODE="testnet"
KEY_FILE=""
GUARDIAN_ADDR="${GUARDIAN_ADDRESS:-}"
REPORT_FILE="${REPO_DIR}/rehearsal_report_$(date -u +%Y%m%d_%H%M%S).txt"

while [ $# -gt 0 ]; do
  case "$1" in
    --local) MODE="local"; shift ;;
    --key-file) KEY_FILE="${2:-}"; shift 2 ;;
    --guardian) GUARDIAN_ADDR="${2:-}"; shift 2 ;;
    *) echo "Unknown option: $1"; exit 1 ;;
  esac
done

exec > >(tee "$REPORT_FILE") 2>&1

echo "=================================================================="
echo "  Sirius Bridge — Automated Rehearsal ($MODE)"
echo "=================================================================="

pick_healthy_testnet_rpc() {
  if [ -n "${BSC_TESTNET_RPC_URL:-}" ]; then
    echo "$BSC_TESTNET_RPC_URL"
    return 0
  fi
  local candidates=(
    "https://bsc-testnet-rpc.publicnode.com"
    "https://data-seed-prebsc-1-s1.binance.org:8545/"
    "https://data-seed-prebsc-2-s1.binance.org:8545/"
    "https://data-seed-prebsc-1-s2.binance.org:8545/"
  )
  for rpc in "${candidates[@]}"; do
    local resp
    resp="$(curl -fsS --max-time 6 -X POST -H 'Content-Type: application/json' \
      --data '{"jsonrpc":"2.0","method":"eth_chainId","params":[],"id":1}' \
      "$rpc" 2>/dev/null || true)"
    if echo "$resp" | grep -qi '"0x61"'; then
      echo "$rpc"
      return 0
    fi
  done
  echo "${candidates[0]}"
}

# 1. Run automated on-chain contract rehearsal (Hardhat local OR BSC Testnet 97 ONLY)
if [ "$MODE" = "local" ]; then
  echo "Running automated contract rehearsal on local Hardhat EVM..."
  (
    cd "$REPO_DIR/contracts/bsc-bridge" && \
    GUARDIAN_ADDRESS="$GUARDIAN_ADDR" \
    HARDHAT_DISABLE_TELEMETRY_PROMPT=true \
    npx hardhat run scripts/auto_rehearsal.js
  )
else
  if [ -z "$KEY_FILE" ] || [ ! -f "$KEY_FILE" ]; then
    echo "ERROR: Missing throwaway testnet key file."
    echo "  Create one first: bash scripts/make_testnet_wallet.sh"
    echo "  Then run:         bash scripts/run_rehearsal.sh --key-file ~/.sirius-testnet-rehearsal.key --guardian 0xYOUR_PHONE_ADDRESS"
    exit 1
  fi
  if [ -z "$GUARDIAN_ADDR" ] || ! [[ "$GUARDIAN_ADDR" =~ ^0x[0-9a-fA-F]{40}$ ]]; then
    echo "ERROR: Missing or invalid --guardian 0x... address."
    echo "  Pass your phone/hardware wallet address so YOU can pause the rehearsal vault:"
    echo "  bash scripts/run_rehearsal.sh --key-file $KEY_FILE --guardian 0xYOUR_PHONE_ADDRESS"
    exit 1
  fi
  DEPLOYER_KEY="$(tr -d ' \r\n' < "$KEY_FILE")"
  if [ -z "$DEPLOYER_KEY" ]; then
    echo "ERROR: Key file $KEY_FILE is empty."
    exit 1
  fi

  # Build ordered RPC list (explicit override first, or auto-selected healthy + fallbacks)
  if [ -n "${BSC_TESTNET_RPC_URL:-}" ]; then
    RPC_LIST=("$BSC_TESTNET_RPC_URL")
  else
    BEST_RPC="$(pick_healthy_testnet_rpc)"
    RPC_LIST=(
      "$BEST_RPC"
      "https://bsc-testnet-rpc.publicnode.com"
      "https://data-seed-prebsc-1-s1.binance.org:8545/"
      "https://data-seed-prebsc-2-s1.binance.org:8545/"
    )
  fi

  REHEARSAL_OK=0
  TRIED_RPCS=""
  for rpc in "${RPC_LIST[@]}"; do
    case "$TRIED_RPCS" in *"|$rpc|"*) continue ;; esac
    TRIED_RPCS="${TRIED_RPCS}|${rpc}|"
    echo "Running automated contract rehearsal on BSC Testnet (chainId 97) via $rpc ..."
    if (
      cd "$REPO_DIR/contracts/bsc-bridge" && \
      BSC_TESTNET_RPC_URL="$rpc" \
      BSC_BRIDGE_DEPLOYER_PK="$DEPLOYER_KEY" \
      GUARDIAN_ADDRESS="$GUARDIAN_ADDR" \
      HARDHAT_DISABLE_TELEMETRY_PROMPT=true \
      npx hardhat run scripts/auto_rehearsal.js --network bscTestnet
    ); then
      REHEARSAL_OK=1
      break
    else
      echo "  [WARN] Rehearsal attempt failed via $rpc — trying next fallback RPC if available..."
    fi
  done
  if [ "$REHEARSAL_OK" -ne 1 ]; then
    echo "ERROR: All BSC Testnet RPC attempts failed. Wait 2 minutes and re-run the same command."
    exit 1
  fi
fi

VAULT_ADDR="$(grep '^VAULT_ADDRESS=' "$REPORT_FILE" | tail -n 1 | cut -d= -f2 || true)"
VAULT_DISPLAY="${VAULT_ADDR:-<VAULT_ADDRESS_ABOVE>}"

# 2. Run encrypted backup + restore self-test (with `age`)
echo ""
echo "Running encrypted backup + restore self-test (age)..."
if command -v age >/dev/null 2>&1 && command -v age-keygen >/dev/null 2>&1; then
  bash "$REPO_DIR/scripts/test_backup_restore.sh"
else
  echo "  [WARN] 'age' not installed on this machine — run 'bash scripts/test_backup_restore.sh' on your Ubuntu server."
fi

# 3. Optional Telegram end-to-end alert test
echo ""
if [ -n "${BRIDGE_TELEGRAM_BOT_TOKEN:-}" ] && [ -n "${BRIDGE_TELEGRAM_CHAT_ID:-}" ]; then
  echo "Testing live Telegram alert delivery..."
  ensure_deps_installed "$REPO_DIR" 1
  node "$REPO_DIR/scripts/external_watchtower.js" --test-alert
else
  echo "  [INFO] Telegram env vars not set here — to test Telegram, run:"
  echo "         BRIDGE_TELEGRAM_BOT_TOKEN=... BRIDGE_TELEGRAM_CHAT_ID=... node scripts/external_watchtower.js --test-alert"
fi

echo ""
echo "=================================================================="
echo "  MANUAL STEP ONLY YOU CAN DO (PHONE / HARDWARE WALLET PAUSE DRILL)"
echo "=================================================================="
echo "  Rehearsal Vault:   $VAULT_DISPLAY"
echo "  Guardian Wallet:   ${GUARDIAN_ADDR:-<local test guardian>}"
echo ""
echo "  1. Run this exact command:"
echo "       node scripts/pause_drill.js --network bscTestnet --vault $VAULT_DISPLAY"
echo "  2. Open the printed BscScan link on your phone or laptop."
echo "  3. Start a stopwatch, connect your Guardian wallet, click 'pause()', and confirm."
echo "  4. Stop the stopwatch when confirmed (goal: under 2 minutes)."
echo "  5. Paste $REPORT_FILE + your pause time back to your assistant."
echo "=================================================================="
echo ""
echo "=================================================================="
echo "  WHAT THIS REHEARSAL DID AND DID NOT VERIFY"
echo "=================================================================="
echo "  DID verify:"
echo "    - BSC smart contracts only (Vault v4, BridgeTimelock, DepositForwarderFactory,"
echo "      TestSafeMultisig, TVL cap, partial sweep, 2-of-3 EIP-712 withdraw, reducer,"
echo "      Timelock delay, emergency validator removal) + local age backup/restore self-test."
echo "  DID NOT verify:"
echo "    - The backend relayer daemon, the web wallet UI, the Sirius L1 blockchain side,"
echo "      your Ubuntu server setup, live Cloudflare/R2, or a real Gnosis Safe on BSC Mainnet."
echo "=================================================================="
