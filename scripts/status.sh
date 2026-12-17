#!/usr/bin/env bash
# =============================================================================
# One-Command Plain-Language Health Report (Item 3)
# =============================================================================
# Run anytime on your server:
#   bash scripts/status.sh
#   bash scripts/status.sh --test-telegram   # Also sends a live test alert to Telegram
# =============================================================================
set -u

GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
NC='\033[0m'

API_URL="${API_URL:-http://127.0.0.1:8088}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/sirius-clob}"
WATCHTOWER_STATE_FILE="${WATCHTOWER_STATE_FILE:-/tmp/sirius_ext_watchtower_state.json}"
REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
TEST_TG=0
for arg in "$@"; do
  [ "$arg" = "--test-telegram" ] && TEST_TG=1
done

RED_COUNT=0
ok()   { echo -e "  ${GREEN}[GREEN]${NC}  $1"; }
warn() { echo -e "  ${YELLOW}[WARN]${NC}   $1"; }
bad()  { echo -e "  ${RED}[RED]${NC}    $1"; RED_COUNT=$((RED_COUNT + 1)); }

echo ""
echo "=================================================================="
echo "  Sirius Exchange & Bridge — Health Report ($(date -u '+%Y-%m-%d %H:%M UTC'))"
echo "=================================================================="

# 1. API Up
HEALTH_JSON="$(curl -fsS --max-time 6 "${API_URL}/api/clob/health" 2>/dev/null || true)"
if [ -n "$HEALTH_JSON" ] && echo "$HEALTH_JSON" | grep -q '"ok":true'; then
  NET="$(echo "$HEALTH_JSON" | sed -n 's/.*"network":"\([^"]*\)".*/\1/p')"
  ok "API is UP and healthy (network: ${NET:-unknown})"
else
  bad "API is DOWN or paused at ${API_URL}/api/clob/health"
fi

# JSON parsing helpers (prefer python3 so bare Docker hosts without host node work cleanly)
parse_reserves_json() {
  local json="$1"
  if command -v python3 >/dev/null 2>&1; then
    python3 -c '
import json, sys, time
try:
    r = json.loads(sys.argv[1])
    print("REACHABLE=" + ("true" if r.get("bscVaultReachable") else "false"))
    print("SOLVENT=" + ("true" if r.get("confirmedSolvent") else "false"))
    print("PAUSED=" + ("true" if r.get("pausedOnBsc") else "false"))
    age_min = round((time.time() * 1000 - float(r.get("checkedAt") or 0)) / 60000)
    print(f"CHECKED_AGE_MIN={age_min}")
    assets = r.get("assets") or {}
    for sym in ("BNB", "USDT"):
        a = assets.get(sym)
        if not a:
            continue
        bsc = a.get("bscReserveFloat", "?")
        sir = a.get("siriusCirculatingFloat", "?")
        pct = a.get("dailyCapUsedPct", 0)
        sol = "true" if a.get("solvent") else "false"
        print(f"ASSET_{sym}=bsc:{bsc}|sirius:{sir}|capPct:{pct}|solvent:{sol}")
except Exception:
    print("PARSE_ERR=1")
' "$json"
  elif command -v node >/dev/null 2>&1; then
    node -e '
      try {
        const r = JSON.parse(process.argv[1]);
        console.log("REACHABLE=" + Boolean(r.bscVaultReachable));
        console.log("SOLVENT=" + Boolean(r.confirmedSolvent));
        console.log("PAUSED=" + Boolean(r.pausedOnBsc));
        console.log("CHECKED_AGE_MIN=" + Math.round((Date.now() - Number(r.checkedAt || 0)) / 60000));
        for (const sym of ["BNB", "USDT"]) {
          const a = r.assets && r.assets[sym];
          if (!a) continue;
          console.log(`ASSET_${sym}=bsc:${a.bscReserveFloat ?? "?"}|sirius:${a.siriusCirculatingFloat ?? "?"}|capPct:${a.dailyCapUsedPct ?? 0}|solvent:${a.solvent}`);
        }
      } catch (e) { console.log("PARSE_ERR=1"); }
    ' "$json"
  else
    echo "PARSE_ERR=no_parser"
  fi
}

parse_signer_health_json() {
  local json="$1"
  if command -v python3 >/dev/null 2>&1; then
    python3 -c '
import json, sys
try:
    d = json.loads(sys.argv[1])
    r = d.get("forbiddenBurnSenderRoles") or {}
    lst = d.get("forbiddenBurnSenders") if isinstance(d.get("forbiddenBurnSenders"), list) else []
    b, h, c = r.get("bridge"), r.get("hotFloat"), r.get("coldIssuer")
    has_all = bool(b and h and c and (b in lst) and (h in lst) and (c in lst))
    bs, hs, cs = b or "MISSING", h or "MISSING", c or "MISSING"
    print(("OK|" if has_all else "BAD|") + ",".join(lst) + f"|bridge={bs},hotFloat={hs},coldIssuer={cs}")
except Exception:
    print("BAD|parse_error")
' "$json" 2>/dev/null || echo "BAD|python_error"
  elif command -v node >/dev/null 2>&1; then
    node -e '
      try {
        const d = JSON.parse(process.argv[1]);
        const r = d.forbiddenBurnSenderRoles || {};
        const list = Array.isArray(d.forbiddenBurnSenders) ? d.forbiddenBurnSenders : [];
        const hasAll = Boolean(r.bridge && r.hotFloat && r.coldIssuer &&
          list.includes(r.bridge) && list.includes(r.hotFloat) && list.includes(r.coldIssuer));
        console.log((hasAll ? "OK|" : "BAD|") + list.join(",") + "|bridge=" + (r.bridge || "MISSING") + ",hotFloat=" + (r.hotFloat || "MISSING") + ",coldIssuer=" + (r.coldIssuer || "MISSING"));
      } catch (e) { console.log("BAD|parse_error"); }
    ' "$json" 2>/dev/null || echo "BAD|node_error"
  else
    echo "BAD|no_parser"
  fi
}

# 2. Relayer & Reserves vs Supply + Daily Caps
RES_JSON="$(curl -fsS --max-time 8 "${API_URL}/api/bridge/reserves" 2>/dev/null || true)"
if [ -n "$RES_JSON" ] && (command -v python3 >/dev/null 2>&1 || command -v node >/dev/null 2>&1); then
  RES_LINES="$(parse_reserves_json "$RES_JSON")"

  REACHABLE="$(echo "$RES_LINES" | grep '^REACHABLE=' | cut -d= -f2)"
  SOLVENT="$(echo "$RES_LINES" | grep '^SOLVENT=' | cut -d= -f2)"
  PAUSED="$(echo "$RES_LINES" | grep '^PAUSED=' | cut -d= -f2)"
  AGE_MIN="$(echo "$RES_LINES" | grep '^CHECKED_AGE_MIN=' | cut -d= -f2)"

  if [ "$REACHABLE" = "true" ] && [ "${AGE_MIN:-999}" -le 10 ]; then
    ok "Relayer & reserve checker synced (${AGE_MIN} min ago)"
  else
    bad "Relayer reserve check is stale or cannot reach BSC (${AGE_MIN:-?} min ago)"
  fi

  if [ "$PAUSED" = "true" ]; then
    warn "Bridge vault is currently PAUSED on BSC"
  else
    ok "Bridge vault is ACTIVE (not paused)"
  fi

  if [ "$SOLVENT" = "true" ]; then
    ok "Reserves match Sirius supply (100%+ backed)"
  elif [ "${NET:-}" = "testnet2" ]; then
    warn "Testnet reserves below Sirius supply (expected if legacy Testnet faucet tokens exist; strict RED on Mainnet)"
  else
    bad "RESERVE MISMATCH OR UNKNOWN — check BSC vault vs Sirius supply immediately!"
  fi

  for sym in BNB USDT; do
    line="$(echo "$RES_LINES" | grep "^ASSET_${sym}=" | cut -d= -f2)"
    [ -z "$line" ] && continue
    bsc="$(echo "$line" | cut -d'|' -f1 | cut -d: -f2)"
    sir="$(echo "$line" | cut -d'|' -f2 | cut -d: -f2)"
    pct="$(echo "$line" | cut -d'|' -f3 | cut -d: -f2)"
    sol="$(echo "$line" | cut -d'|' -f4 | cut -d: -f2)"
    if [ "$sol" = "true" ]; then
      ok "${sym} reserves: ${bsc} on BSC vs ${sir} circulating on Sirius (daily cap used: ${pct}%)"
    elif [ "${NET:-}" = "testnet2" ]; then
      warn "${sym} reserves (testnet2): ${bsc} on BSC vs ${sir} circulating on Sirius (daily cap used: ${pct}%)"
    else
      bad "${sym} reserves: ${bsc} on BSC vs ${sir} circulating on Sirius (daily cap used: ${pct}%)"
    fi
    if awk "BEGIN {exit !(${pct:-0} >= 80)}"; then
      warn "${sym} daily withdrawal cap is at ${pct}% — approaching limit"
    fi
  done
else
  bad "Could not read /api/bridge/reserves from ${API_URL}"
fi

# 3. Isolated BSC Signers (bsc-signer-1..3) & forbiddenBurnSenders Guard
if command -v docker >/dev/null 2>&1 && docker ps --format '{{.Names}}' 2>/dev/null | grep -q '^sirius-clob-clob-api-1$'; then
  SIGNER_UP=0
  for i in 1 2 3; do
    PORT=$((7000 + i))
    SH_JSON="$(docker exec sirius-clob-clob-api-1 curl -fsS --max-time 4 "http://bsc-signer-${i}:${PORT}/health" 2>/dev/null || true)"
    if [ -n "$SH_JSON" ] && echo "$SH_JSON" | grep -q '"ok":true'; then
      SIGNER_UP=$((SIGNER_UP + 1))
      GUARD_INFO="$(parse_signer_health_json "$SH_JSON")"
      GUARD_STATUS="$(echo "$GUARD_INFO" | cut -d'|' -f1)"
      GUARD_ROLES="$(echo "$GUARD_INFO" | cut -d'|' -f3)"
      if [ "$GUARD_STATUS" = "OK" ]; then
        ok "bsc-signer-${i} UP; forbiddenBurnSenders enforced (${GUARD_ROLES})"
      else
        bad "bsc-signer-${i} MISSING required forbiddenBurnSenders (${GUARD_INFO})"
      fi
    else
      warn "bsc-signer-${i} is unreachable on bsc-signer-net:${PORT}"
    fi
  done
  if [ "$SIGNER_UP" -lt 2 ]; then
    bad "Only ${SIGNER_UP}/3 isolated bsc-signers are UP (2-of-3 quorum unavailable!)"
  fi
else
  warn "Isolated bsc-signer-1..3 Docker check skipped (clob-api container not detected locally)"
fi

# 4. Last Encrypted Backup Age
LATEST_BACKUP="$(ls -t "$BACKUP_DIR"/*.tar.gz.age 2>/dev/null | head -n 1 || true)"
if [ -n "$LATEST_BACKUP" ]; then
  NOW_SEC="$(date +%s)"
  FILE_SEC="$(stat -c %Y "$LATEST_BACKUP" 2>/dev/null || stat -f %m "$LATEST_BACKUP" 2>/dev/null || echo 0)"
  FILE_BYTES="$(stat -c %s "$LATEST_BACKUP" 2>/dev/null || stat -f %z "$LATEST_BACKUP" 2>/dev/null || echo 0)"
  AGE_HOURS="$(( (NOW_SEC - FILE_SEC) / 3600 ))"
  if [ "$AGE_HOURS" -le 28 ] && [ "$FILE_BYTES" -ge 8192 ]; then
    ok "Last encrypted backup: ${AGE_HOURS} hour(s) ago ($(basename "$LATEST_BACKUP"), ${FILE_BYTES} bytes)"
  elif [ "$AGE_HOURS" -le 28 ]; then
    warn "Last encrypted backup is suspiciously small (${FILE_BYTES} bytes — verify clob_state.db was included!): $(basename "$LATEST_BACKUP")"
  else
    bad "Last encrypted backup is TOO OLD: ${AGE_HOURS} hours ago (expected every 24h)"
  fi
else
  bad "No encrypted backup (.tar.gz.age) found in ${BACKUP_DIR}"
fi

# 4. Watchtower Heartbeat Age
if [ -f "$WATCHTOWER_STATE_FILE" ]; then
  NOW_SEC="$(date +%s)"
  WT_SEC="$(stat -c %Y "$WATCHTOWER_STATE_FILE" 2>/dev/null || stat -f %m "$WATCHTOWER_STATE_FILE" 2>/dev/null || echo 0)"
  WT_MIN="$(( (NOW_SEC - WT_SEC) / 60 ))"
  if [ "$WT_MIN" -le 30 ]; then
    ok "External watchtower last ran ${WT_MIN} minute(s) ago"
  else
    bad "External watchtower has NOT run for ${WT_MIN} minutes"
  fi
else
  warn "External watchtower runs outside this server (check healthchecks.io for heartbeat)"
fi

# 5. Telegram Alert Test (optional flag --test-telegram; reads telegram.env then api.env, zero host node dependency!)
if [ "$TEST_TG" -eq 1 ]; then
  for tg_file in /etc/sirius-clob/telegram.env /etc/sirius-clob/api.env; do
    if [ -r "$tg_file" ]; then
      if [ -z "${BRIDGE_TELEGRAM_BOT_TOKEN:-}" ]; then
        BRIDGE_TELEGRAM_BOT_TOKEN="$(grep -E '^[[:space:]]*BRIDGE_TELEGRAM_BOT_TOKEN=' "$tg_file" | tail -n 1 | cut -d= -f2- | tr -d "'\"\r")"
      fi
      if [ -z "${BRIDGE_TELEGRAM_CHAT_ID:-}" ]; then
        BRIDGE_TELEGRAM_CHAT_ID="$(grep -E '^[[:space:]]*BRIDGE_TELEGRAM_CHAT_ID=' "$tg_file" | tail -n 1 | cut -d= -f2- | tr -d "'\"\r")"
      fi
    fi
  done
  if [ -n "${BRIDGE_TELEGRAM_BOT_TOKEN:-}" ] && [ -n "${BRIDGE_TELEGRAM_CHAT_ID:-}" ] && \
     curl -sf --max-time 10 -X POST "https://api.telegram.org/bot${BRIDGE_TELEGRAM_BOT_TOKEN}/sendMessage" \
       --data-urlencode "chat_id=${BRIDGE_TELEGRAM_CHAT_ID}" \
       --data-urlencode "text=[Sirius Bridge] Test ping from status.sh ($(date -u '+%Y-%m-%d %H:%M UTC')) — Telegram alerts are working!" \
       | grep -q '"ok":true'; then
    ok "Telegram test alert delivered! Check your phone."
  else
    bad "Telegram test alert FAILED — check BRIDGE_TELEGRAM_BOT_TOKEN and BRIDGE_TELEGRAM_CHAT_ID in /etc/sirius-clob/telegram.env"
  fi
else
  ok "Telegram test skipped (run 'bash scripts/status.sh --test-telegram' to send a live test ping)"
fi

echo ""
if [ "$RED_COUNT" -eq 0 ]; then
  echo -e "${GREEN}OVERALL STATUS: ALL GREEN${NC}"
  exit 0
else
  echo -e "${RED}OVERALL STATUS: ${RED_COUNT} RED ITEM(S) — SEE ABOVE${NC}"
  exit 1
fi
