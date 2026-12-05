#!/usr/bin/env bash
# =============================================================================
# Throwaway BSC Testnet Wallet Generator (Self-Bootstrapping)
# =============================================================================
# Creates a brand-new throwaway wallet strictly for BSC Testnet (chainId 97)
# rehearsals. Writes the key with owner-only permissions (chmod 600) and prints
# ONLY the public 0x... address to fund from a faucet.
#
# Refuses to run if any Mainnet environment config is detected.
# =============================================================================
set -euo pipefail
umask 077

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
ORIG_ARGS=("$@")

# Fail closed if any Mainnet environment is active (checked BEFORE any bootstrap)
NET_LOWER="$(echo "${SIRIUS_NETWORK:-}" | tr '[:upper:]' '[:lower:]')"
BSC_LOWER="$(echo "${BSC_NETWORK:-}" | tr '[:upper:]' '[:lower:]')"
if [ "$NET_LOWER" = "mainnet" ] || [ "$BSC_LOWER" = "mainnet" ] || [ "${CHAIN_ID:-}" = "56" ] || [ "${BSC_MAINNET_BRIDGE_ENABLED:-}" = "true" ]; then
  echo "REFUSED: Mainnet configuration detected in environment. This script is strictly for throwaway BSC Testnet wallets ONLY!" >&2
  exit 1
fi

# Self-bootstrap Node 20+ (or Docker) and root dependencies if missing
# shellcheck source=scripts/_bootstrap_node.sh
source "$REPO_DIR/scripts/_bootstrap_node.sh"
ensure_node_or_docker "scripts/make_testnet_wallet.sh" "$REPO_DIR" ${ORIG_ARGS[@]+"${ORIG_ARGS[@]}"}
ensure_deps_installed "$REPO_DIR" 0

OUT_FILE="${HOME}/.sirius-testnet-rehearsal.key"
FORCE=0

while [ $# -gt 0 ]; do
  case "$1" in
    --out) OUT_FILE="${2:-}"; shift 2 ;;
    --force) FORCE=1; shift ;;
    *) echo "Unknown option: $1"; exit 1 ;;
  esac
done

if [ -f "$OUT_FILE" ] && [ "$FORCE" -ne 1 ]; then
  echo "A throwaway testnet key already exists at: $OUT_FILE"
  ADDR="$(node -e '
    const fs = require("fs");
    const { ethers } = require(process.argv[1] + "/contracts/bsc-bridge/node_modules/ethers");
    const pk = fs.readFileSync(process.argv[2], "utf8").trim();
    console.log(new ethers.Wallet(pk).address);
  ' "$REPO_DIR" "$OUT_FILE")"
  echo "Public address (safe to share / paste into faucet): $ADDR"
  echo "(Pass --force to overwrite with a brand-new wallet.)"
  exit 0
fi

ADDR="$(node -e '
  const fs = require("fs");
  const { ethers } = require(process.argv[1] + "/contracts/bsc-bridge/node_modules/ethers");
  const w = ethers.Wallet.createRandom();
  fs.writeFileSync(process.argv[2], w.privateKey + "\n", { mode: 0o600 });
  fs.chmodSync(process.argv[2], 0o600);
  console.log(w.address);
' "$REPO_DIR" "$OUT_FILE")"

echo ""
echo "=================================================================="
echo "  THROWAWAY BSC TESTNET WALLET CREATED"
echo "=================================================================="
echo "  Key saved privately to:  $OUT_FILE (chmod 600, owner-only)"
echo "  Public address (faucet): $ADDR"
echo ""
echo "  WARNING: NEVER send real BNB, USDT, or real money to this address."
echo "           Use it ONLY for free BSC Testnet (chain 97) faucet coins."
echo "=================================================================="
echo ""
