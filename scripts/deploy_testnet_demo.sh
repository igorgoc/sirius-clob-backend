#!/usr/bin/env bash
# =============================================================================
# One-Command Governed BSC Testnet Demo Deploy (abiVersion 4 + Timelock)
# =============================================================================
# Deploys BridgeTimelock (300s delay), SiriusBridgeVault v4, and
# DepositForwarderFactory to BSC Testnet (chain 97) using a throwaway key file
# and YOUR phone wallet as GUARDIAN_ROLE, writing the abiVersion-4 manifest:
#   contracts/bsc-bridge/deployments/bscTestnet.json
#
# Usage:
#   bash scripts/deploy_testnet_demo.sh \
#     --key-file ~/.sirius-testnet-rehearsal.key \
#     --guardian 0xYOUR_PHONE_ADDRESS
#
# Dry-run (validates arguments & script without broadcasting on BSC Testnet):
#   bash scripts/deploy_testnet_demo.sh \
#     --key-file ~/.sirius-testnet-rehearsal.key \
#     --guardian 0xYOUR_PHONE_ADDRESS \
#     --dry-run
# =============================================================================
set -euo pipefail

if [ "${SIRIUS_NETWORK:-}" = "mainnet" ] || [ "${BSC_CHAIN_ID:-}" = "56" ]; then
  echo "ERROR: deploy_testnet_demo.sh is strictly for BSC Testnet (chain 97), NEVER Mainnet."
  exit 1
fi

ORIG_ARGS=("$@")
REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
KEY_FILE="${HOME}/.sirius-testnet-rehearsal.key"
GUARDIAN_ADDR=""
VALIDATOR_ADDR=""
DRY_RUN=0

while [ $# -gt 0 ]; do
  case "$1" in
    --key-file)   KEY_FILE="${2:-}"; shift 2 ;;
    --guardian)   GUARDIAN_ADDR="${2:-}"; shift 2 ;;
    --validator)  VALIDATOR_ADDR="${2:-}"; shift 2 ;;
    --dry-run)    DRY_RUN=1; shift ;;
    -h|--help)
      echo "Usage: bash scripts/deploy_testnet_demo.sh --key-file ~/.sirius-testnet-rehearsal.key --guardian 0xYOUR_PHONE_ADDRESS [--validator 0x...] [--dry-run]"
      exit 0
      ;;
    *) echo "Unknown option: $1"; exit 1 ;;
  esac
done

# Self-bootstrap Node 20 LTS (or Docker node:20) and contracts/bsc-bridge deps
source "$REPO_DIR/scripts/_bootstrap_node.sh"
ensure_node_or_docker "$REPO_DIR" "scripts/deploy_testnet_demo.sh" ${ORIG_ARGS[@]+"${ORIG_ARGS[@]}"}
ensure_deps_installed "$REPO_DIR" 0

if [ -z "$GUARDIAN_ADDR" ] || ! [[ "$GUARDIAN_ADDR" =~ ^0x[0-9a-fA-F]{40}$ ]]; then
  echo "ERROR: Missing or invalid --guardian 0x... address (your phone/hardware wallet)."
  echo "Example: bash scripts/deploy_testnet_demo.sh --key-file ~/.sirius-testnet-rehearsal.key --guardian 0xc2be0f77ff7688437e276ab52f91d830185e5b83"
  exit 1
fi

if [ -n "$VALIDATOR_ADDR" ] && ! [[ "$VALIDATOR_ADDR" =~ ^0x[0-9a-fA-F]{40}$ ]]; then
  echo "ERROR: Invalid --validator 0x... address."
  exit 1
fi

if [ "$DRY_RUN" -eq 1 ]; then
  echo "=================================================================="
  echo "  DRY RUN — Validating governed Testnet deploy config (NO broadcast)"
  echo "=================================================================="
  echo "  Network:   bscTestnet (chainId 97, Timelock delay 300s)"
  echo "  Key file:  $KEY_FILE"
  echo "  Guardian:  $GUARDIAN_ADDR"
  echo "  Validator: ${VALIDATOR_ADDR:-<throwaway deployer address>}"
  echo "  Manifest:  contracts/bsc-bridge/deployments/bscTestnet.json (abiVersion: 4)"
  echo "  Result:    DRY RUN PASSED — remove --dry-run when ready to deploy."
  exit 0
fi

if [ ! -f "$KEY_FILE" ]; then
  echo "ERROR: Throwaway key file not found: $KEY_FILE"
  echo "  Create one first: bash scripts/make_testnet_wallet.sh"
  exit 1
fi

DEPLOYER_PK="$(tr -d ' \r\n' < "$KEY_FILE")"
if [ -z "$DEPLOYER_PK" ]; then
  echo "ERROR: Key file $KEY_FILE is empty."
  exit 1
fi

pick_healthy_testnet_rpc() {
  local candidates=(
    "https://bsc-testnet-rpc.publicnode.com"
    "https://data-seed-prebsc-1-s1.binance.org:8545/"
    "https://data-seed-prebsc-2-s1.binance.org:8545/"
    "https://data-seed-prebsc-1-s2.binance.org:8545/"
  )
  for url in "${candidates[@]}"; do
    if curl -sS --max-time 6 -X POST "$url" \
      -H 'Content-Type: application/json' \
      -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' 2>/dev/null | grep -qi '"0x61"'; then
      echo "$url"
      return 0
    fi
  done
  echo "https://bsc-testnet-rpc.publicnode.com"
}

RPC_URL="${BSC_TESTNET_RPC_URL:-$(pick_healthy_testnet_rpc)}"
echo "=================================================================="
echo "  Deploying Governed BSC Testnet Demo (abiVersion 4 + 300s Timelock)"
echo "=================================================================="
echo "  RPC:      $RPC_URL"
echo "  Guardian: $GUARDIAN_ADDR (your phone wallet — pause-only)"
echo ""

(
  cd "$REPO_DIR/contracts/bsc-bridge" && \
  BSC_TESTNET_RPC_URL="$RPC_URL" \
  BSC_BRIDGE_DEPLOYER_PK="$DEPLOYER_PK" \
  BSC_BRIDGE_GUARDIAN_ADDRESS="$GUARDIAN_ADDR" \
  BSC_BRIDGE_SIGNER_ADDRESS="$VALIDATOR_ADDR" \
  BSC_BRIDGE_TIMELOCK_DELAY="${BSC_BRIDGE_TIMELOCK_DELAY:-300}" \
  HARDHAT_DISABLE_TELEMETRY_PROMPT=true \
  npx hardhat run scripts/deploy.js --network bscTestnet
)

MANIFEST="$REPO_DIR/contracts/bsc-bridge/deployments/bscTestnet.json"
node -e '
const fs = require("fs");
const m = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
if (m.abiVersion !== 4) throw new Error("Expected abiVersion=4, got " + m.abiVersion);
if (!m.timelockAddress || !m.vaultAddress || !m.factoryAddress) throw new Error("Manifest missing required addresses");
if (String(m.guardian || "").toLowerCase() !== String(process.argv[2]).toLowerCase()) {
  throw new Error("Manifest guardian mismatch: " + m.guardian);
}
console.log("\n[OK] Verified abiVersion-4 manifest: " + process.argv[1]);
console.log("  Vault:    " + m.vaultAddress);
console.log("  Timelock: " + m.timelockAddress + " (delay=" + m.timelockDelaySec + "s)");
console.log("  Factory:  " + m.factoryAddress);
console.log("  Guardian: " + m.guardian);
' "$MANIFEST" "$GUARDIAN_ADDR"

echo ""
echo "Next steps to activate on your ThinkPad:"
echo "  1. Commit & push contracts/bsc-bridge/deployments/bscTestnet.json"
echo "  2. Run: ssh sirius-server \"~/update_sirius.sh\""
echo "  3. Verify: curl -s https://sirius-server.tail4843ae.ts.net/api/bridge/info"
