# ThinkPad Server (`sirius-server`) — Reboot, Power Cut & RAM-Only Key Unlock

> Plain-language guide for operating your local Ubuntu 24.04 ThinkPad T440 in `BRIDGE_MODE=single_host_capped`.

---

## 1. What Happens During a Short Power Cut (0–3 Hours)
- **Nothing stops — 100% automatic.**
- Your ThinkPad T440 has **two built-in batteries (`BAT0` + `BAT1`)**, capped at 75–80% for long life, acting as a built-in UPS.
- If house power blinks or drops for an hour, the ThinkPad keeps running without rebooting. If your home router loses power, the ThinkPad reconnects Tailscale / Cloudflare Tunnel automatically when the router returns.

---

## 2. What Happens After a Full Reboot or Long Power Outage

### What Starts Automatically (Zero Action Needed)
1. **Ubuntu 24.04 boots** → `ufw` firewall, `fail2ban`, `tailscale`, `cloudflared`, and `docker` start automatically.
2. **Your Web Wallet (`web-wallet-exchange`)** stays online on Cloudflare Workers (99.99%+ uptime).
3. **Sirius L1 DEX** (orderbook, quotes, swaps) holds **zero** private keys.

### What Happens to the BSC ↔ Sirius Bridge Until Keys Are Unlocked
- **No user funds are lost:**
  - BSC deposits sit safely inside `SiriusBridgeVault` on BNB Smart Chain.
  - Sirius burns sit safely on Sirius L1.
- Until you run `scripts/unlock_thinkpad_ram_keys.sh`:
  - `docker-compose.prod.yml` will not load bridge hot keys or keystore passphrases (because `/run/sirius-secrets` is wiped on every reboot).
  - Deposits and withdrawals simply wait on-chain; the SQLite block cursor resumes cleanly once unlocked (zero double-mint).
- **External monitoring alerts you:** UptimeRobot + GitHub External Watchtower alert your Telegram if `/api/clob/health` goes down or pending transfers stop settling.

---

## 3. Where Every Secret Lives (Option B — RAM-Only `tmpfs`, Default)

In `docker-compose.prod.yml`, **ALL** server-side hot secrets are split out of `/etc/sirius-clob/api.env` and mounted strictly from RAM-only `tmpfs` (`/run/sirius-secrets`):

| File / Secret | Where It Lives | Survives Reboot / Power-Off? |
|---|---|---|
| `/etc/sirius-clob/api.env` | SSD (`chmod 600`) | Yes — **non-secret config ONLY** (RPC URLs, Vault address, caps, Telegram). **NO** `*_PK` keys. |
| `./secrets/node{1,2,3}/validator_key.enc` | SSD (`chmod 600`) | Yes — **AES-256-GCM + scrypt encrypted** validator keystores (useless without passphrases). |
| `/etc/sirius-clob/ram-keys.age` | SSD (`chmod 600`) | Yes — **passphrase-encrypted (`age -p`)** bundle of hot keys + keystore passphrases. |
| `/run/sirius-secrets/bsc_bridge_*_pk`, `sirius_bridge_hot_float_pk` | **RAM `tmpfs` ONLY** (`4M`, `mode=0700`) | **NO — wiped instantly on power-off/reboot.** Mounted into `clob-api` as Docker Compose `secrets:` (`*_FILE=/run/secrets/...`) — **NEVER** via `env_file`, so `/var/lib/docker/containers/*/config.v2.json` contains **zero** plaintext keys. |
| `/run/sirius-secrets/node{1,2,3}_keystore_pass` | **RAM `tmpfs` ONLY** (`4M`, `mode=0700`) | **NO — wiped instantly on power-off/reboot.** Mounted as Docker secrets into `signer-1..3` only. |
| Gnosis Safe (2-of-3 HW), Guardian phone key, Sirius cold minting key, printed `age` backup key | **OFF THE SERVER** | Never stored on the ThinkPad at all. |

> **Master Passphrase Strength Requirement:** Protect `/etc/sirius-clob/ram-keys.age` with **at least 5 random Diceware words** (≥ 64 bits of entropy, e.g., generated offline or in a password manager — never a reused password or dictionary phrase). Keep a backup copy offline (e.g., in your password manager or printed in your safe), never on the ThinkPad.

> **Why `restart: "no"` Is Mandatory:** All bridge services in `docker-compose.prod.yml` and `docker-compose.testnet-2of3-soak.yml` use `restart: "no"` so Docker never tries to auto-start bridge containers after a reboot before you unlock `/run/sirius-secrets`. Running `--lock` also stops and removes the containers before unmounting `/run/sirius-secrets`.

---

## 4. Honest Theft-Risk Comparison (Options A, B, C)

| Option | After a Reboot | If ThinkPad Is Physically Stolen (Powered Off / Unplugged) | If Stolen While Powered On & Unlocked |
|---|---|---|---|
| **Option A — Root-only secret files on SSD** (`SIRIUS_SECRETS_DIR=/etc/sirius-clob/secrets`) | **100% Automatic** (~30s). | **Thief gets all hot keys on SSD** (`BSC_BRIDGE_RELAYER_PK`, `SIRIUS_BRIDGE_HOT_FLOAT_PK`, and validator keystore passphrases). Maximum loss is bounded by: (1) relayer gas balance, (2) Sirius hot-float cap, and (3) `maxDailyWithdrawWei` on-chain until your phone Guardian calls `pause()`. Cannot change Vault admin/caps or mint infinite Sirius mosaics. | Same cap-bounded exposure until Guardian pauses. |
| **Option B — RAM-only `tmpfs` unlock** (**Default** in `docker-compose.prod.yml`, `scripts/unlock_thinkpad_ram_keys.sh`) | **Needs you once (~30s):** SSH over Tailscale, run unlock script, enter ONE master passphrase. | **Zero plaintext keys on SSD.** Unplugging the laptop wipes `/run/sirius-secrets` from RAM immediately. Thief gets only encrypted `validator_key.enc` and `age -p` encrypted `ram-keys.age`. | Same cap-bounded exposure until Guardian pauses (note: ThinkPad dual batteries keep RAM alive if thief doesn't power it off — pull battery/shut down or call Guardian `pause()` immediately if stolen!). |
| **Option C — Full-Disk Encryption (LUKS)** | Needs physical keyboard or Dropbear initramfs SSH before Ubuntu boots. | Strongest — entire SSD is ciphertext when powered off. | Same live-RAM caveat if stolen powered-on. |

---

## 5. Exact Setup & Reboot-and-Unlock Steps (Option B)

### One-Time Setup (Before Mainnet)
1. Ensure `/etc/sirius-clob/api.env` contains **only non-secret config** (no `BSC_BRIDGE_RELAYER_PK`, no `SIRIUS_BRIDGE_HOT_FLOAT_PK`, no `BSC_BRIDGE_SIGNER_PK`).
2. Seal all hot keys + node keystore passphrases into `/etc/sirius-clob/ram-keys.age` (encrypted with ONE master passphrase you memorize / store in your password manager):
   ```bash
   sudo bash /opt/sirius-clob/scripts/unlock_thinkpad_ram_keys.sh --seal
   ```
3. Verify zero plaintext keys exist on disk:
   ```bash
   sudo bash /opt/sirius-clob/scripts/unlock_thinkpad_ram_keys.sh --status
   ```

### After Every Reboot (Takes ~30 Seconds From Anywhere via Tailscale)
1. Wait ~45 seconds for Ubuntu + Tailscale to boot, then SSH in from your Mac or phone:
   ```bash
   ssh sirius-server
   ```
2. Verify RAM secrets were wiped by the reboot (`Filesystem: UNMOUNTED`):
   ```bash
   sudo bash /opt/sirius-clob/scripts/unlock_thinkpad_ram_keys.sh --status
   ```
3. Unlock all hot keys + keystore passphrases into RAM-only `tmpfs` and start the containers (prompts for your ONE master passphrase):
   ```bash
   sudo bash /opt/sirius-clob/scripts/unlock_thinkpad_ram_keys.sh --up
   ```
4. Confirm RAM mount (`Filesystem: tmpfs`) and live API health:
   ```bash
   sudo bash /opt/sirius-clob/scripts/unlock_thinkpad_ram_keys.sh --status
   curl -s http://127.0.0.1:8088/api/clob/health
   ```
5. *(Emergency wipe without rebooting)*:
   ```bash
   sudo bash /opt/sirius-clob/scripts/unlock_thinkpad_ram_keys.sh --lock
   ```
