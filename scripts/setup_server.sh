#!/usr/bin/env bash
# =============================================================================
# One-Command Ubuntu Server Setup (Single-Host Capped Beta)
# =============================================================================
# Run once on a fresh Ubuntu 22.04 / 24.04 x86_64 server:
#   sudo bash scripts/setup_server.sh
#
# What this script does automatically:
#   1. Installs Docker, Docker Compose, ufw, fail2ban, unattended-upgrades, age, sqlite3, rclone, jq
#   2. Creates isolated unprivileged OS users (UIDs 1001-1004)
#   3. Hardens SSH (disables password login ONLY after confirming your SSH key exists)
#   4. Configures ufw firewall (SSH from YOUR IP only, HTTPS 443 from Cloudflare IPs only)
#   5. Enables fail2ban & automatic security updates
#   6. Asks you in plain language for ONLY what it cannot know (age PUBLIC key, Telegram, bucket, caps)
#   7. Refuses to continue if you accidentally paste a private key where a public key belongs
#   8. Installs the nightly encrypted backup job and runs a GREEN / RED self-check
# =============================================================================
set -euo pipefail
umask 077

GREEN='\033[0;32m'
RED='\033[0;31m'
YELLOW='\033[1;33m'
NC='\033[0m'

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
APP_DIR="/opt/sirius-clob"
ETC_DIR="/etc/sirius-clob"
BACKUP_DIR="/var/backups/sirius-clob"

if [ "$(id -u)" -ne 0 ]; then
  echo -e "${RED}Please run this script with sudo: sudo bash scripts/setup_server.sh${NC}"
  exit 1
fi

ARCH="$(uname -m)"
if [ "$ARCH" != "x86_64" ]; then
  echo -e "${RED}STOP: Expected x86_64 server, detected $ARCH. Please use an x86_64 machine (not ARM).${NC}"
  exit 1
fi

echo ""
echo "=================================================================="
echo "  Sirius Exchange & Bridge — One-Command Server Setup"
echo "=================================================================="
echo "This will configure your server safely in about 3 minutes."
echo "You will be asked a few simple questions. Press Enter to accept defaults."
echo ""

# -----------------------------------------------------------------------------
# Helper prompts with strict plain-language validation
# -----------------------------------------------------------------------------
ask_positive_number() {
  local prompt="$1"
  local var_name="$2"
  local val=""
  while true; do
    read -r -p "$prompt: " val
    val="$(echo "$val" | tr -d ' ')"
    if [[ "$val" =~ ^[0-9]+(\.[0-9]+)?$ ]] && awk "BEGIN {exit !($val > 0)}"; then
      printf -v "$var_name" '%s' "$val"
      return
    fi
    echo -e "${RED}  Please enter a positive number (for example: 0.5 or 100).${NC}"
  done
}

ask_age_public_key() {
  local val=""
  echo ""
  echo "1) BACKUP PUBLIC KEY (starts with 'age1...')"
  echo "   IMPORTANT: Paste ONLY your PUBLIC key (age1...). NEVER paste AGE-SECRET-KEY-1...!"
  while true; do
    read -r -p "   Paste your age PUBLIC key (age1...): " val
    val="$(echo "$val" | tr -d ' \r\n')"
    if [[ "$val" == *"AGE-SECRET-KEY"* ]] || [[ "$val" =~ ^(0x)?[0-9a-fA-F]{64}$ ]]; then
      echo -e "${RED}   STOP! That looks like a PRIVATE key. Never put a private key here.${NC}"
      echo "   Please paste ONLY the line starting with 'age1...'."
      continue
    fi
    if [[ "$val" =~ ^age1[a-z0-9]{20,}$ ]]; then
      AGE_PUBLIC_KEY="$val"
      echo -e "${GREEN}   OK — valid public age key accepted.${NC}"
      return
    fi
    echo -e "${RED}   That does not look like an age public key (it must start with 'age1'). Try again.${NC}"
  done
}

# Detect operator SSH IP if available
DETECTED_IP="$(echo "${SSH_CLIENT:-}" | awk '{print $1}')"
echo "0) YOUR HOME / VPN IP ADDRESS (so only YOU can log in via SSH)"
if [ -n "$DETECTED_IP" ]; then
  read -r -p "   Allow SSH only from IP [$DETECTED_IP]: " OPERATOR_IP
  OPERATOR_IP="${OPERATOR_IP:-$DETECTED_IP}"
else
  read -r -p "   Enter your IP address for SSH (e.g. 203.0.113.10): " OPERATOR_IP
fi
OPERATOR_IP="$(echo "$OPERATOR_IP" | tr -d ' \t\r\n')"
if [ -z "$OPERATOR_IP" ]; then
  echo -e "${RED}STOP: An SSH IP address is required so you don't lock yourself out or expose SSH to the world.${NC}"
  exit 1
fi
# rc-8 (Hunt #17 I-1 + cold audit): Strictly validate IPv4/IPv6/CIDR and refuse wildcard/unspecified/overbroad specs!
OPERATOR_IP_LOWER="$(echo "$OPERATOR_IP" | tr '[:upper:]' '[:lower:]')"
if [ "$OPERATOR_IP_LOWER" = "any" ] || [[ "$OPERATOR_IP_LOWER" =~ ^0\.0\.0\.0(/|$) ]] || [[ "$OPERATOR_IP_LOWER" =~ ^[0:]+(/|$) ]] || [[ "$OPERATOR_IP_LOWER" =~ /0$ ]]; then
  echo -e "${RED}STOP: Refusing wildcard SSH IP '$OPERATOR_IP' — enter a specific IPv4/IPv6 address or narrow CIDR (e.g. 203.0.113.10 or 100.64.0.0/10).${NC}"
  exit 1
fi
if command -v python3 >/dev/null 2>&1; then
  if ! python3 -c '
import ipaddress, sys
net = ipaddress.ip_network(sys.argv[1], strict=False)
if net.is_unspecified or net.is_multicast or net.prefixlen < (8 if net.version == 4 else 16):
    sys.exit(1)
' "$OPERATOR_IP" 2>/dev/null; then
    echo -e "${RED}STOP: Invalid or overly broad OPERATOR_IP '$OPERATOR_IP' — enter a valid IPv4/IPv6 address or narrow CIDR (IPv4 >= /8, IPv6 >= /16).${NC}"
    exit 1
  fi
elif ! [[ "$OPERATOR_IP" =~ ^((25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])\.){3}(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])(/([89]|[12][0-9]|3[0-2]))?$ ]]; then
  echo -e "${RED}STOP: Invalid OPERATOR_IP '$OPERATOR_IP' — expected a valid IPv4 address or CIDR (/8../32).${NC}"
  exit 1
fi

ask_age_public_key

echo ""
echo "2) TELEGRAM ALERTS (from @BotFather and your Telegram chat ID)"
read -r -p "   Telegram Bot Token: " TG_TOKEN
read -r -p "   Telegram Chat ID: " TG_CHAT_ID

echo ""
echo "3) OFF-PROVIDER BACKUP BUCKET (Cloudflare R2 or Backblaze B2 via rclone)"
echo "   Example: r2:sirius-clob-backups  (leave blank if you will run 'rclone config' right after)"
read -r -p "   rclone remote path [leave blank for local-only until rclone is configured]: " BACKUP_REMOTE

echo ""
echo "4) YOUR SAFETY CAPS (Mainnet refuses to start without these)"
ask_positive_number "   BNB  — Max single withdrawal (e.g. 0.25)" CAP_BNB_SINGLE
ask_positive_number "   BNB  — Max 24h daily outflow (e.g. 1)" CAP_BNB_DAILY
ask_positive_number "   BNB  — Max total vault TVL deposit cap (e.g. 5)" CAP_BNB_TOTAL
ask_positive_number "   BNB  — Max Sirius hot-float limit (e.g. 2)" CAP_BNB_FLOAT
ask_positive_number "   USDT — Max single withdrawal (e.g. 100)" CAP_USDT_SINGLE
ask_positive_number "   USDT — Max 24h daily outflow (e.g. 500)" CAP_USDT_DAILY
ask_positive_number "   USDT — Max total vault TVL deposit cap (e.g. 2500)" CAP_USDT_TOTAL
ask_positive_number "   USDT — Max Sirius hot-float limit (e.g. 1000)" CAP_USDT_FLOAT

# -----------------------------------------------------------------------------
# Step 1: Install packages & Docker
# -----------------------------------------------------------------------------
echo ""
echo "Installing required packages (Docker, ufw, fail2ban, age, sqlite3, rclone, jq)..."
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq ca-certificates curl gnupg ufw fail2ban unattended-upgrades age sqlite3 rclone jq

if ! command -v docker >/dev/null 2>&1; then
  curl -fsSL https://get.docker.com | sh
fi
systemctl enable --now docker fail2ban unattended-upgrades

# -----------------------------------------------------------------------------
# Step 2: Create unprivileged users & directory layout
# -----------------------------------------------------------------------------
echo "Creating unprivileged service users (UIDs 1001-1004, 1011-1013)..."
for pair in "sirius-signer1:1001" "sirius-signer2:1002" "sirius-signer3:1003" "sirius-api:1004" "sirius-bsc-signer1:1011" "sirius-bsc-signer2:1012" "sirius-bsc-signer3:1013"; do
  uname="${pair%%:*}"
  uid="${pair##*:}"
  if ! id "$uname" >/dev/null 2>&1; then
    groupadd -g "$uid" "$uname" 2>/dev/null || true
    useradd -u "$uid" -g "$uid" -M -s /usr/sbin/nologin "$uname"
  fi
done

# Sync repo into /opt/sirius-clob BEFORE applying non-root container UID ownership (rc-7 M-4)
mkdir -p "$APP_DIR"
if [ "$REPO_DIR" != "$APP_DIR" ]; then
  cp -a "$REPO_DIR/." "$APP_DIR/"
fi

mkdir -p "$APP_DIR/data/sqlite" "$APP_DIR/data/node1" "$APP_DIR/data/node2" "$APP_DIR/data/node3" \
         "$APP_DIR/data/bsc-signer-1" "$APP_DIR/data/bsc-signer-2" "$APP_DIR/data/bsc-signer-3" \
         "$APP_DIR/secrets/node1" "$APP_DIR/secrets/node2" "$APP_DIR/secrets/node3" \
         "$ETC_DIR/secrets" "$BACKUP_DIR"
# Parent dirs must be traversable (0755) so non-root UIDs (1001..1013) & setpriv backups can access leaf dirs
chmod 755 "$APP_DIR" "$APP_DIR/data"
chmod 700 "$ETC_DIR" "$ETC_DIR/secrets" "$APP_DIR/secrets" "$BACKUP_DIR" \
          "$APP_DIR/data/sqlite" "$APP_DIR/data/bsc-signer-1" "$APP_DIR/data/bsc-signer-2" "$APP_DIR/data/bsc-signer-3"
chown 1001:1001 "$APP_DIR/data/node1" "$APP_DIR/secrets/node1"
chown 1002:1002 "$APP_DIR/data/node2" "$APP_DIR/secrets/node2"
chown 1003:1003 "$APP_DIR/data/node3" "$APP_DIR/secrets/node3"
chown 1004:1004 "$APP_DIR/data/sqlite"
chown 1011:1011 "$APP_DIR/data/bsc-signer-1"
chown 1012:1012 "$APP_DIR/data/bsc-signer-2"
chown 1013:1013 "$APP_DIR/data/bsc-signer-3"

# -----------------------------------------------------------------------------
# Step 3: Disable SSH password login (only if SSH key is confirmed present!)
# -----------------------------------------------------------------------------
SSH_KEY_FOUND=0
for kf in /root/.ssh/authorized_keys /home/*/.ssh/authorized_keys; do
  if [ -f "$kf" ] && grep -qE '^ssh-(ed25519|rsa|ecdsa)' "$kf"; then
    SSH_KEY_FOUND=1
    break
  fi
done

if [ "$SSH_KEY_FOUND" -eq 1 ]; then
  cat >/etc/ssh/sshd_config.d/99-sirius-hardening.conf <<'EOF'
PasswordAuthentication no
ChallengeResponseAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
PubkeyAuthentication yes
EOF
  systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || true
else
  echo -e "${YELLOW}WARNING: No SSH public key found in authorized_keys — skipped disabling SSH password login so you are not locked out. Add your SSH key first, then re-run.${NC}"
fi

# -----------------------------------------------------------------------------
# Step 4: Configure ufw (SSH from operator IP only + 443 from Cloudflare only)
# -----------------------------------------------------------------------------
echo "Configuring ufw firewall (SSH from $OPERATOR_IP, HTTPS 443 from Cloudflare IPs only)..."
ufw --force reset >/dev/null
ufw default deny incoming >/dev/null
ufw default allow outgoing >/dev/null
ufw allow from "$OPERATOR_IP" to any port 22 proto tcp comment "Operator SSH" >/dev/null

CF_IPS_OK=0
if CF_V4="$(curl -fsSL --max-time 10 https://www.cloudflare.com/ips-v4 2>/dev/null)"; then
  while IFS= read -r cidr; do
    [ -z "$cidr" ] && continue
    ufw allow from "$cidr" to any port 443 proto tcp comment "Cloudflare IPv4" >/dev/null
  done <<< "$CF_V4"
  CF_IPS_OK=1
fi
if CF_V6="$(curl -fsSL --max-time 10 https://www.cloudflare.com/ips-v6 2>/dev/null)"; then
  while IFS= read -r cidr; do
    [ -z "$cidr" ] && continue
    ufw allow from "$cidr" to any port 443 proto tcp comment "Cloudflare IPv6" >/dev/null
  done <<< "$CF_V6"
fi
ufw --force enable >/dev/null

# -----------------------------------------------------------------------------
# Step 5: Write config files (public age key + api.env) & nightly backup cron
# -----------------------------------------------------------------------------
printf '%s\n' "$AGE_PUBLIC_KEY" > "$ETC_DIR/backup_age_recipients.txt"
chmod 644 "$ETC_DIR/backup_age_recipients.txt"

cat >"$ETC_DIR/api.env" <<EOF
NODE_ENV=production
PORT=8088
HOST=0.0.0.0
SIRIUS_NETWORK=mainnet
SIRIUS_NODE_URL=https://betelgeuse.xpxsirius.io
BRIDGE_MODE=single_host_capped
# Hunt #14 L-1: Keep false until Cloudflare Tunnel/Edge actually fronts port 8088 (prevents CF-Connecting-IP spoofing behind Tailscale Funnel!)
TRUST_CLOUDFLARE_PROXY=false

# Flip to true ONLY after deploying Mainnet SiriusBridgeVault + DepositForwarderFactory & filling addresses below!
BSC_MAINNET_BRIDGE_ENABLED=false
BSC_BRIDGE_THRESHOLD=2

# Required BSC Mainnet contract addresses & RPCs (FILL IN after deploy.js!)
BSC_MAINNET_VAULT_ADDRESS=
BSC_MAINNET_FACTORY_ADDRESS=
BSC_MAINNET_TIMELOCK_ADDRESS=
BSC_MAINNET_USDT_CONTRACT=0x55d398326f99059fF775485246999027B3197955
BSC_MAINNET_RPC_URLS=https://bsc-dataseed.binance.org,https://bsc-rpc.publicnode.com,https://bsc-dataseed1.defibit.io

# Required Sirius Mainnet mosaic IDs & public addresses for isolated signer forbiddenBurnSenders (FILL IN before boot!)
SIRIUS_USDT_MOSAIC_ID=
SIRIUS_BNB_MOSAIC_ID=
SIRIUS_MAINNET_BRIDGE_ADDRESS=
SIRIUS_MAINNET_HOT_FLOAT_ADDRESS=
SIRIUS_MAINNET_COLD_ISSUER_ADDRESS=
# Public key (64-hex, NOT private key) of the Sirius Vault account (required by signer-1..3 if Instant-BFT Vault-anchor settlements are used)
SIRIUS_VAULT_PUBLIC_KEY=

BSC_MAINNET_BNB_MAX_SINGLE=${CAP_BNB_SINGLE}
BSC_MAINNET_BNB_MAX_DAILY=${CAP_BNB_DAILY}
BSC_MAINNET_BNB_MAX_TOTAL_DEPOSIT=${CAP_BNB_TOTAL}
SIRIUS_MAINNET_BNB_HOT_FLOAT_LIMIT=${CAP_BNB_FLOAT}

BSC_MAINNET_USDT_MAX_SINGLE=${CAP_USDT_SINGLE}
BSC_MAINNET_USDT_MAX_DAILY=${CAP_USDT_DAILY}
BSC_MAINNET_USDT_MAX_TOTAL_DEPOSIT=${CAP_USDT_TOTAL}
SIRIUS_MAINNET_USDT_HOT_FLOAT_LIMIT=${CAP_USDT_FLOAT}
EOF
chmod 600 "$ETC_DIR/api.env"

cat >"$ETC_DIR/telegram.env" <<EOF
BRIDGE_TELEGRAM_BOT_TOKEN=${TG_TOKEN}
BRIDGE_TELEGRAM_CHAT_ID=${TG_CHAT_ID}
EOF
chmod 600 "$ETC_DIR/telegram.env"

CRON_SQLITE_DB="$APP_DIR/data/sqlite/clob_state.db"
if [[ "${SIRIUS_COMPOSE_FILE:-}" == *soak* ]]; then
  CRON_SQLITE_DB="$APP_DIR/soak-data/sqlite/clob_state.db"
fi
cat >/etc/cron.d/sirius-backup <<EOF
SHELL=/bin/bash
PATH=/usr/local/sbin:/usr/local/bin:/sbin:/bin:/usr/sbin:/usr/bin
30 2 * * * root AGE_RECIPIENTS_FILE=$ETC_DIR/backup_age_recipients.txt BACKUP_REMOTE="$BACKUP_REMOTE" SQLITE_DB=$CRON_SQLITE_DB SECRETS_DIR=$APP_DIR/secrets $APP_DIR/scripts/backup_encrypted.sh >> /var/log/sirius-backup.log 2>&1
EOF
chmod 644 /etc/cron.d/sirius-backup

# Build Docker image if Dockerfile is present
if [ -f "$APP_DIR/Dockerfile" ]; then
  echo "Building Docker image (sirius-clob-backend:latest)..."
  (cd "$APP_DIR" && docker compose -f docker-compose.prod.yml build --quiet) || true
fi

# -----------------------------------------------------------------------------
# Step 6: Plain-Language GREEN / RED Self-Check
# -----------------------------------------------------------------------------
echo ""
echo "=================================================================="
echo "  SERVER SETUP SELF-CHECK"
echo "=================================================================="
FAILS=0
check() {
  local label="$1"
  local cond="$2"
  if eval "$cond"; then
    echo -e "  ${GREEN}[OK]${NC}   $label"
  else
    echo -e "  ${RED}[FAIL]${NC} $label"
    FAILS=$((FAILS + 1))
  fi
}

check "Docker is installed and running" "systemctl is-active --quiet docker"
check "Firewall (ufw) is active" "ufw status | grep -q 'Status: active'"
check "Cloudflare HTTPS (443) allowlist loaded" "[ $CF_IPS_OK -eq 1 ]"
check "fail2ban intrusion protection is running" "systemctl is-active --quiet fail2ban"
check "Automatic security updates enabled" "systemctl is-active --quiet unattended-upgrades"
check "SSH password login is disabled" "grep -q 'PasswordAuthentication no' /etc/ssh/sshd_config.d/99-sirius-hardening.conf 2>/dev/null"
check "age encryption tool is installed" "command -v age >/dev/null 2>&1"
check "Backup recipient is a PUBLIC age key (no private key on disk)" "grep -q '^age1' $ETC_DIR/backup_age_recipients.txt && ! grep -q 'AGE-SECRET-KEY' $ETC_DIR/backup_age_recipients.txt"
check "api.env permissions locked to 600 and no offline admin/guardian keys" "[ \"\$(stat -c %a $ETC_DIR/api.env)\" = '600' ] && ! grep -qE 'BSC_BRIDGE_(ADMIN|UNPAUSER|GUARDIAN)_PK' $ETC_DIR/api.env"
check "Nightly backup cron job installed (02:30 UTC)" "[ -f /etc/cron.d/sirius-backup ]"

echo ""
if [ "$FAILS" -eq 0 ]; then
  echo -e "${GREEN}ALL CHECKS PASSED!${NC} Next: run 'sudo bash $APP_DIR/scripts/status.sh' anytime to check health."
else
  echo -e "${RED}$FAILS CHECK(S) NEED ATTENTION ABOVE.${NC} Fix the red items before launching."
  exit 1
fi
