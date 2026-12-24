#!/usr/bin/env bash
# ==============================================================================
# ThinkPad Local Health & Signer Heartbeat -> healthchecks.io (Dead-Man's Switch)
# ==============================================================================
# Designed for Private Solo Mainnet mode (when Tailscale Funnel / public UptimeRobot
# is OFF) AND ongoing production defense-in-depth:
#   1. Reads HEARTBEAT_PING_URL from a root-only file (/etc/sirius-clob/heartbeat.env,
#      chmod 600, NEVER committed to git).
#   2. Verifies local http://127.0.0.1:8088/api/clob/health returns "ok":true.
#   3. Verifies all 3 isolated BSC EVM signers (bsc-signer-1..3) return "ok":true.
#   4. Pings HEARTBEAT_PING_URL ONLY when API + 3/3 signers are healthy; otherwise
#      pings HEARTBEAT_PING_URL/fail with a short non-secret diagnostic message.
#   5. If the ThinkPad loses power, crashes, or loses internet, silence triggers
#      your healthchecks.io email/Telegram alert automatically!
#
# Usage:
#   sudo bash /opt/sirius-clob/scripts/thinkpad_local_heartbeat.sh
#   sudo bash /opt/sirius-clob/scripts/thinkpad_local_heartbeat.sh --dry-run
# ==============================================================================
set -euo pipefail

REPO_DIR="${SIRIUS_REPO_DIR:-/opt/sirius-clob}"
COMPOSE_FILE="${SIRIUS_COMPOSE_FILE:-$REPO_DIR/docker-compose.prod.yml}"
RAM_DIR="${SIRIUS_SECRETS_DIR:-/run/sirius-secrets}"
ENV_FILE="${HEARTBEAT_ENV_FILE:-/etc/sirius-clob/heartbeat.env}"
HEALTH_URL="${SIRIUS_HEALTH_URL:-http://127.0.0.1:8088/api/clob/health}"
MIN_HEALTHY_SIGNERS="${MIN_HEALTHY_SIGNERS:-3}"
DRY_RUN=false

for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=true ;;
    -h|--help)
      sed -n '2,23p' "$0"
      exit 0
      ;;
    *) echo "Unknown option: $arg" >&2; exit 1 ;;
  esac
done

HEARTBEAT_PING_URL="${HEARTBEAT_PING_URL:-}"
if [ -z "$HEARTBEAT_PING_URL" ] && [ -r "$ENV_FILE" ]; then
  HEARTBEAT_PING_URL="$(grep -E '^[[:space:]]*HEARTBEAT_PING_URL=' "$ENV_FILE" | tail -n 1 | cut -d= -f2- | tr -d "'\"\r" | xargs || true)"
fi
if [ -r "$ENV_FILE" ]; then
  OVERRIDE_COMPOSE="$(grep -E '^[[:space:]]*SIRIUS_COMPOSE_FILE=' "$ENV_FILE" | tail -n 1 | cut -d= -f2- | tr -d "'\"\r" | xargs || true)"
  if [ -n "$OVERRIDE_COMPOSE" ]; then
    COMPOSE_FILE="$OVERRIDE_COMPOSE"
  fi
fi

if [ "$DRY_RUN" != true ]; then
  if [ -z "$HEARTBEAT_PING_URL" ] || [[ ! "$HEARTBEAT_PING_URL" =~ ^https:// ]]; then
    echo "[ERROR] HEARTBEAT_PING_URL missing or non-HTTPS in $ENV_FILE" >&2
    exit 1
  fi
fi

FAIL_REASONS=()

# 1. Verify RAM secrets tmpfs mount
if ! findmnt -n -o FSTYPE "$RAM_DIR" 2>/dev/null | grep -qx "tmpfs"; then
  FAIL_REASONS+=("ram_tmpfs_not_mounted")
fi

# 2. Check local /api/clob/health
API_BODY="$(curl -fsS --max-time 6 "$HEALTH_URL" 2>/dev/null || true)"
if [ -z "$API_BODY" ] || ! echo "$API_BODY" | grep -q '"ok":true'; then
  FAIL_REASONS+=("clob_api_unhealthy")
fi

# 3. Check all 3 isolated BSC EVM signers (bsc-signer-1..3) over internal bsc-signer-net
HEALTHY_SIGNERS=0
DOWN_SIGNERS=()
for idx in 1 2 3; do
  port=$((7000 + idx))
  s_out="$(SIRIUS_SECRETS_DIR="$RAM_DIR" docker compose -f "$COMPOSE_FILE" exec -T clob-api \
    node -e "fetch('http://bsc-signer-${idx}:${port}/health',{signal:AbortSignal.timeout(4000)}).then(r=>r.text()).then(t=>console.log(t)).catch(()=>process.exit(1))" \
    2>/dev/null || true)"
  if echo "$s_out" | grep -q '"ok":true'; then
    HEALTHY_SIGNERS=$((HEALTHY_SIGNERS + 1))
  else
    DOWN_SIGNERS+=("bsc-signer-${idx}")
  fi
done

if [ "$HEALTHY_SIGNERS" -lt "$MIN_HEALTHY_SIGNERS" ]; then
  FAIL_REASONS+=("signers_up=${HEALTHY_SIGNERS}/3(down:${DOWN_SIGNERS[*]:-none})")
fi

if [ "${#FAIL_REASONS[@]}" -eq 0 ]; then
  SUMMARY="ok api=up signers=${HEALTHY_SIGNERS}/3"
  echo "[OK] $SUMMARY"
  if [ "$DRY_RUN" = true ]; then
    echo "[DRY-RUN] Would ping HEARTBEAT_PING_URL (200 OK)"
    exit 0
  fi
  curl -fsS -m 10 --retry 2 --data-raw "$SUMMARY" "$HEARTBEAT_PING_URL" >/dev/null
  exit 0
else
  MSG="FAIL: ${FAIL_REASONS[*]}"
  echo "[FAIL] $MSG" >&2
  if [ "$DRY_RUN" = true ]; then
    echo "[DRY-RUN] Would ping HEARTBEAT_PING_URL/fail" >&2
    exit 1
  fi
  curl -fsS -m 10 --retry 1 --data-raw "$MSG" "${HEARTBEAT_PING_URL%/}/fail" >/dev/null || true
  exit 1
fi
