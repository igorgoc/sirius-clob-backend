#!/usr/bin/env bash
# ==============================================================================
# Sirius Zero-Keys-On-Disk Audit Check
# ==============================================================================
# Verifies that NO plaintext bridge private keys exist in:
#   1. /etc/sirius-clob/*.env on SSD
#   2. Docker on-disk container metadata (/var/lib/docker/containers/*/config.v2.json
#      and hostconfig.json) when run with root privileges
#   3. Live `docker inspect` environment variables across running/stopped containers
#
# Allowed: *_FILE=/run/secrets/... (points to RAM-only tmpfs Docker secrets)
# Forbidden: BSC_BRIDGE_RELAYER_PK=..., SIRIUS_BRIDGE_HOT_FLOAT_PK=...,
#            BSC_BRIDGE_SIGNER_PK=..., BSC_BRIDGE_VALIDATOR_*_PK=...
#
# Exit code: 0 = CLEAN, 1 = PLAINTEXT KEY FOUND
# ==============================================================================
set -euo pipefail

KEY_PATTERN='(BSC_BRIDGE_RELAYER_PK|SIRIUS_BRIDGE_HOT_FLOAT_PK|BSC_BRIDGE_SIGNER_PK|BSC_BRIDGE_VALIDATOR_[0-9]+_PK|BSC_SIGNER_PK|BSC_SIGNER_AUTH_TOKEN|BSC_BRIDGE_ADMIN_PK|BSC_BRIDGE_UNPAUSER_PK|BSC_BRIDGE_GUARDIAN_PK|BSC_BRIDGE_DEPLOYER_PK|SIRIUS_KEYSTORE_PASSPHRASE(_NODE[0-9]+)?|SIRIUS_VM_AUTH_TOKEN|SIRIUS_L1_MM_PRIVATE_KEY(_[0-9]+)?|SIRIUS_L1_MM_LADDER_KEYS)='
RAW_SECRET_PATTERN='AGE-SECRET-KEY-'
IGNORE_CONTAINERS="${SIRIUS_AUDIT_IGNORE_CONTAINERS:-}"
FOUND=0

echo "=== Zero-Keys-On-Disk Audit ==="

# 1. Scan /etc/sirius-clob/*.env on disk
if [ -d /etc/sirius-clob ]; then
  for envf in /etc/sirius-clob/*.env; do
    [ -f "$envf" ] || continue
    if grep -qE "^[[:space:]]*${KEY_PATTERN}" "$envf" || grep -qE "${RAW_SECRET_PATTERN}" "$envf"; then
      echo "[FAIL] Plaintext key/secret found on disk in $envf:"
      grep -oE "(^[[:space:]]*${KEY_PATTERN}|${RAW_SECRET_PATTERN})" "$envf" | sed 's/^/  - /'
      FOUND=1
    else
      echo "[OK]   $envf contains zero bridge private keys."
    fi
  done
else
  echo "[OK]   /etc/sirius-clob does not exist yet."
fi

# 2. Scan Docker on-disk container metadata (requires root)
if [ -d /var/lib/docker/containers ]; then
  if [ -r /var/lib/docker/containers ]; then
    META_HITS=0
    for meta in /var/lib/docker/containers/*/config.v2.json /var/lib/docker/containers/*/hostconfig.json; do
      [ -f "$meta" ] || continue
      if grep -qE "\"${KEY_PATTERN}" "$meta"; then
        cid="$(basename "$(dirname "$meta")")"
        cname="$(docker inspect --format '{{.Name}}' "$cid" 2>/dev/null | sed 's|^/||' || echo "$cid")"
        if [ -n "$IGNORE_CONTAINERS" ] && echo ",$IGNORE_CONTAINERS," | grep -q ",$cname,"; then
          echo "[SKIP] $cname ($(basename "$meta")) ignored via SIRIUS_AUDIT_IGNORE_CONTAINERS."
          continue
        fi
        echo "[FAIL] Plaintext key found in Docker on-disk metadata: $meta (container=$cname)"
        grep -oE "\"${KEY_PATTERN}" "$meta" | sort -u | sed 's/^/  - /'
        META_HITS=1
        FOUND=1
      fi
    done
    if [ "$META_HITS" -eq 0 ]; then
      echo "[OK]   /var/lib/docker/containers/*/{config.v2.json,hostconfig.json} clean."
    fi
  else
    echo "[WARN] Run with sudo to scan /var/lib/docker/containers/*/config.v2.json."
  fi
fi

# 3. Scan `docker inspect` Env across all containers
if command -v docker >/dev/null 2>&1; then
  INSPECT_HITS=0
  for cid in $(docker ps -aq 2>/dev/null || true); do
    cname="$(docker inspect --format '{{.Name}}' "$cid" 2>/dev/null | sed 's|^/||' || echo "$cid")"
    if [ -n "$IGNORE_CONTAINERS" ] && echo ",$IGNORE_CONTAINERS," | grep -q ",$cname,"; then
      continue
    fi
    hits="$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$cid" 2>/dev/null | grep -oE "^${KEY_PATTERN}" || true)"
    if [ -n "$hits" ]; then
      echo "[FAIL] Plaintext key found in docker inspect for container '$cname':"
      echo "$hits" | sed 's/^/  - /'
      INSPECT_HITS=1
      FOUND=1
    fi
  done
  if [ "$INSPECT_HITS" -eq 0 ]; then
    echo "[OK]   docker inspect clean across all containers."
  fi
fi

if [ "$FOUND" -ne 0 ]; then
  echo ""
  echo "[FAIL] Plaintext bridge keys detected on disk or in Docker metadata!"
  echo "       Deliver secrets via Docker Compose secrets (*_FILE=/run/secrets/...) from /run/sirius-secrets tmpfs."
  exit 1
fi

echo "[PASS] Zero plaintext bridge private keys found on disk or in Docker metadata."
exit 0
