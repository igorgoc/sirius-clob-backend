#!/usr/bin/env bash
# =============================================================================
# One-Command Automated Testnet Rehearsal (Item 4)
# =============================================================================
# Runs every rehearsal check that can be automated and writes a plain-language
# PASS / FAIL report. Refuses to run on Mainnet (chainId 56).
#
# Usage:
#   1. Instant local dry-run (no testnet coins needed):
#        bash scripts/run_rehearsal.sh --local
#
#   2. Live BSC Testnet (chainId 97) using a throwaway testnet-only key file:
#        bash scripts/run_rehearsal.sh --key-file /path/to/throwaway_testnet.key
# =============================================================================
set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
MODE="testnet"
KEY_FILE=""
REPORT_FILE="${REPO_DIR}/rehearsal_report_$(date -u +%Y%m%d_%H%M%S).txt"

while [ $# -gt 0 ]; do
  case "$1" in
    --local) MODE="local"; shift ;;
    --key-file) KEY_FILE="${2:-}"; shift 2 ;;
    *) echo "Unknown option: $1"; exit 1 ;;
  esac
done

exec > >(tee "$REPORT_FILE") 2>&1

echo "=================================================================="
echo "  Sirius Bridge — Automated Rehearsal ($MODE)"
echo "=================================================================="

# 1. Run automated on-chain contract rehearsal (Hardhat local OR BSC Testnet 97 ONLY)
if [ "$MODE" = "local" ]; then
  echo "Running automated contract rehearsal on local Hardhat EVM..."
  (cd "$REPO_DIR/contracts/bsc-bridge" && HARDHAT_DISABLE_TELEMETRY_PROMPT=true npx hardhat run scripts/auto_rehearsal.js)
else
  if [ -z "$KEY_FILE" ] || [ ! -f "$KEY_FILE" ]; then
    echo "ERROR: Provide a throwaway BSC Testnet key file: bash scripts/run_rehearsal.sh --key-file /path/to/testnet.key"
    exit 1
  fi
  DEPLOYER_KEY="$(tr -d ' \r\n' < "$KEY_FILE")"
  echo "Running automated contract rehearsal on BSC Testnet (chainId 97)..."
  (
    cd "$REPO_DIR/contracts/bsc-bridge" && \
    BSC_DEPLOYER_PRIVATE_KEY="$DEPLOYER_KEY" \
    HARDHAT_DISABLE_TELEMETRY_PROMPT=true \
    npx hardhat run scripts/auto_rehearsal.js --network bscTestnet
  )
fi

# 2. Run encrypted backup + restore self-test (with `age`)
echo ""
echo "Running encrypted backup + restore self-test (age)..."
if command -v age >/dev/null 2>&1 && command -v age-keygen >/dev/null 2>&1; then
  bash "$REPO_DIR/scripts/test_backup_restore.sh"
else
  echo "  [WARN] 'age' not installed on this machine — run 'bash scripts/test_backup_restore.sh' on the Hetzner server."
fi

# 3. Optional Telegram end-to-end alert test
echo ""
if [ -n "${BRIDGE_TELEGRAM_BOT_TOKEN:-}" ] && [ -n "${BRIDGE_TELEGRAM_CHAT_ID:-}" ]; then
  echo "Testing live Telegram alert delivery..."
  node "$REPO_DIR/scripts/external_watchtower.js" --test-alert
else
  echo "  [INFO] Telegram env vars not set here — to test Telegram, run:"
  echo "         BRIDGE_TELEGRAM_BOT_TOKEN=... BRIDGE_TELEGRAM_CHAT_ID=... node scripts/external_watchtower.js --test-alert"
fi

echo ""
echo "=================================================================="
echo "  MANUAL STEP ONLY YOU CAN DO (PHONE / HARDWARE WALLET PAUSE DRILL)"
echo "=================================================================="
echo "  1. Run:  node scripts/pause_drill.js --network bscTestnet --vault <VAULT_ADDRESS_ABOVE>"
echo "  2. Open the printed BscScan link on your phone or laptop."
echo "  3. Start a stopwatch, connect your Guardian wallet, click 'pause()', and confirm."
echo "  4. Stop the stopwatch when confirmed (goal: under 2 minutes)."
echo "  5. Paste this report file ($REPORT_FILE) + your pause time back to your assistant."
echo "=================================================================="
