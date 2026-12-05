#!/usr/bin/env bash
# Shared self-bootstrap helper for make_testnet_wallet.sh and run_rehearsal.sh
# - Ensures Node.js 20 LTS (20.x–22.x) is available (or transparently re-runs inside Docker node:20-bookworm)
# - Automatically runs `npm ci` in contracts/bsc-bridge (pure JS, no C++ compilation) if missing

ensure_node_or_docker() {
  local script_rel="$1"
  shift
  local repo_dir="$1"
  shift

  # Prefer nvm Node 20 LTS if installed (avoids bleeding-edge Node 24/26 native-addon breakage)
  local nvm_node
  nvm_node="$(ls -d "$HOME"/.nvm/versions/node/v20.*/bin 2>/dev/null | tail -n 1 || true)"
  if [ -n "$nvm_node" ]; then
    export PATH="$nvm_node:$PATH"
  fi

  local need_docker=0
  if ! command -v node >/dev/null 2>&1; then
    need_docker=1
  else
    local major
    major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
    if [ "${major:-0}" -lt 20 ] || [ "${major:-0}" -gt 22 ]; then
      need_docker=1
    fi
  fi

  if [ "$need_docker" -eq 1 ]; then
    if [ -z "${SIRIUS_IN_DOCKER:-}" ] && command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
      echo "Node.js 20 LTS not found directly — running automatically inside Docker (node:20-bookworm)..."
      exec docker run --rm \
        -e SIRIUS_IN_DOCKER=1 \
        -e HOME="$HOME" \
        -e GUARDIAN_ADDRESS="${GUARDIAN_ADDRESS:-}" \
        -e BSC_TESTNET_RPC_URL="${BSC_TESTNET_RPC_URL:-}" \
        -e BSC_BRIDGE_TIMELOCK_DELAY="${BSC_BRIDGE_TIMELOCK_DELAY:-}" \
        -e BRIDGE_TELEGRAM_BOT_TOKEN="${BRIDGE_TELEGRAM_BOT_TOKEN:-}" \
        -e BRIDGE_TELEGRAM_CHAT_ID="${BRIDGE_TELEGRAM_CHAT_ID:-}" \
        -v "$repo_dir:/work" \
        -v "$HOME:$HOME" \
        -w /work \
        node:20-bookworm \
        bash "$script_rel" "$@"
    fi

    echo ""
    echo "ERROR: Node.js 20 LTS (v20.x–v22.x) is required (and Docker is not running)."
    case "$(uname -s)" in
      Darwin)
        echo "  To install on Mac: open https://nodejs.org and download the '20 LTS' installer, then re-run this command."
        ;;
      Linux)
        echo "  To install on Ubuntu/Debian Linux, run:"
        echo "    curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash - && sudo apt-get install -y nodejs"
        ;;
      *)
        echo "  Open https://nodejs.org and install Node.js 20 LTS, then re-run this command."
        ;;
    esac
    exit 1
  fi
}

ensure_deps_installed() {
  local repo_dir="$1"
  local need_root="${2:-0}"

  if [ ! -d "$repo_dir/contracts/bsc-bridge/node_modules/ethers" ] || [ ! -d "$repo_dir/contracts/bsc-bridge/node_modules/hardhat" ]; then
    echo "Installing smart-contract tools, this takes about a minute..."
    (cd "$repo_dir/contracts/bsc-bridge" && npm ci --no-audit --no-fund --loglevel=error)
  fi

  if [ "$need_root" -eq 1 ] && [ ! -d "$repo_dir/node_modules/ethers" ]; then
    echo "Installing backend tools, this takes about a minute..."
    (cd "$repo_dir" && npm ci --no-audit --no-fund --loglevel=error)
  fi
}
