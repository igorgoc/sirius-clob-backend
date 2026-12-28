# My Operator Checklist (Only What You Must Do Yourself)

> Everything technical is automated by scripts. This page lists **only** the clicks that require your
> accounts, your card, or your hardware/phone wallet. Do them in order.

---

## 1. Turn On 2FA (5 min)
- **GitHub** (`github.com/settings/security`) → enable **2FA** (authenticator app or hardware key; print recovery codes offline) + enable **Branch Protection on `main`** (block force-push/deletion and require CI checks `backend-tests`, `bridge-contracts`, `solidity-security`). Your server deploys directly from GitHub, so protecting GitHub protects your server!
- **Cloudflare** (`dash.cloudflare.com`) → top-right profile → **My Profile** → **Authentication** → enable **2FA**.
- **Tailscale** (`login.tailscale.com`) → enable **2FA** on your identity provider (Google/GitHub/Apple).
- **Check it worked:** Log out and log back in; all three ask for a 6-digit code / key tap.

## 2. Create Your Telegram Alert Bot (3 min)
- Open Telegram → search **`@BotFather`** → send `/newbot` → choose a name → copy the **Bot Token**.
- Send `"hello"` to your new bot, then open `https://api.telegram.org/bot<YOUR_TOKEN>/getUpdates` in your browser and copy the `"chat":{"id":...}` number (**Chat ID**).
- **Check it worked:** Keep both values in `/etc/sirius-clob/telegram.env` (`chmod 600`); `sudo bash /opt/sirius-clob/scripts/status.sh --test-telegram` will send a test message to your phone.

## 3. Create Your Offline Backup Key (3 min, on your personal laptop)
- Install `age` (`brew install age` on Mac) and run:
  ```bash
  age-keygen -o backup-identity.agekey
  age-keygen -y backup-identity.agekey
  ```
- **Print** `backup-identity.agekey` (the `AGE-SECRET-KEY-1...` line) on paper and lock it in a safe, then delete the file from your laptop.
- Copy the **PUBLIC** line (`age1...`) — this is the ONLY key you will paste into the server.
- **Check it worked:** Your public key starts with `age1`, NOT `AGE-SECRET-KEY`.

## 4. Create Off-Provider Backup Bucket on Cloudflare R2 (5 min)
- **Cloudflare Dashboard** → left menu **R2 Object Storage** → **Create bucket** → name it `sirius-clob-backups` → Location: **Western Europe**.
- Click **Manage R2 API Tokens** → **Create API token** → permission: **Object Read & Write** on `sirius-clob-backups` only → save Access Key ID, Secret Access Key, and Endpoint URL.
- *(Tip)* In bucket **Settings**, enable a 30-day retention / lifecycle rule.
- **Check it worked:** Bucket appears in R2 list and token is scoped to that single bucket.

## 5. Prepare Your Local Ubuntu Server (`sirius-server`)
- Dedicated **Lenovo ThinkPad T440** (x86_64, 8 GB RAM, 233 GB SSD, wired Ethernet) running **Ubuntu 24.04 LTS Server**:
  - Ed25519 key-only SSH (`PermitRootLogin no`, `PasswordAuthentication no`, `AllowUsers igor`).
  - `ufw` firewall locked to **Tailscale-only SSH** (`22/tcp on tailscale0`, zero open router ports).
  - Lid-close sleep disabled + dual battery 75–80% charge cap for 24/7 operation.
  - Docker Engine + Compose, `fail2ban`, `unattended-upgrades`, `age v1.4.0`, `rclone`, `tailscale`, `cloudflared` installed.
- **Check it worked:** `ssh sirius-server` connects cleanly over Tailscale while LAN port 22 is blocked.

## 6. Public HTTPS Tunnel (`cloudflared` / Tailscale Funnel)
- **Testnet:** `sudo tailscale funnel --bg 8088` (free permanent URL: `https://sirius-server.tail4843ae.ts.net`).
- **Mainnet:** Register a domain in Cloudflare Registrar and link **Cloudflare Tunnel (`cloudflared`)** (`https://api.<your-domain>` → `http://127.0.0.1:8088`) for DDoS protection and zero open router ports.
- **Check it worked:** `curl -s https://<your-api-url>/api/clob/health` returns `{"ok":true,"status":"ok",...}`.

## 7. Mainnet Safe Multisig (`SAFE`) & Phone Guardian (`B4`)
- **Phone Guardian (`B4`, `GUARDIAN_ROLE`, pause-only):** `0x747215eA408dCEB484924238967aa06E5B352Ae2` (funded with small BNB gas on BSC Mainnet — **never** on the ThinkPad).
- **2-of-3 Gnosis Safe (`SAFE`, `B1`/`B2`/`B3` — Timelock admin + `UNPAUSER` + `RISK_REDUCER`):** `0x20CB499B176124542b4366937A03c789a886451e` on BSC Mainnet (`https://app.safe.global`, chain 56).
- **Live BSC Mainnet Vault:** `0xBE370b017659058f83b2Ccf36C7980e086AF65a6` (deploy block `141876129`).

## 8. External Monitoring & Local Heartbeat
- **Primary External Watchtower (`cloudflare-watchtower/`):** Runs every 10 minutes on Cloudflare's edge on dedicated `WATCHTOWER_KV_MAINNET`, pinging **`Sirius External Watchtower`** on `healthchecks.io` + alerting Telegram independently of the ThinkPad.
- **ThinkPad Local `systemd` Heartbeat (`sirius-local-heartbeat.timer`):** Runs every 5 minutes on `sirius-server`, pinging a **second separate** `healthchecks.io` check (**`Sirius ThinkPad Mainnet Heartbeat`**) when local API + RAM tmpfs + `3/3` signers are healthy.
- **UptimeRobot (Stage 7 Public Phase):** Add HTTP(s) monitor for `https://api.<your-domain>/api/clob/health` once public tunnel goes live.

## 9. Run the Automated Testnet Rehearsal + Phone Pause Drill (10 min)
- **Where to run this:** Run it **on your local Ubuntu server (`sirius-server`)** inside `/opt/sirius-clob` (or on your MacBook Air). The scripts automatically install dependencies or use Docker.
1. **Create a throwaway testnet wallet** (never used with real money):
   ```bash
   bash scripts/make_testnet_wallet.sh
   ```
   Copy the `0x...` public address it prints (the private key stays hidden in `~/.sirius-testnet-rehearsal.key`).
2. **Get free test BNB (tBNB):**
   - Search Google for **`BNB Smart Chain Testnet Faucet`** (official site: `testnet.bnbchain.org/faucet-smart`).
   - Paste your `0x...` address and request **0.3 tBNB**.
   - **Check it worked:** Wait ~15 seconds and check `https://testnet.bscscan.com/address/<YOUR_0x_ADDR>` — balance shows `>= 0.15 tBNB`.
3. **Run the automated rehearsal** with **your phone/hardware Guardian address**:
   ```bash
   bash scripts/run_rehearsal.sh \
     --key-file ~/.sirius-testnet-rehearsal.key \
     --guardian <YOUR_PHONE_0x_ADDRESS>
   ```
   *(Make sure your phone Guardian wallet also has ~0.01 free tBNB for gas.)*
4. **Do the timed phone pause drill:**
   - Run the exact `node scripts/pause_drill.js --network bscTestnet --vault ...` command printed at the end of step 3.
   - Start a stopwatch, open the BscScan link on your phone, connect your Guardian wallet, tap **`pause()`**, and confirm. Stop the stopwatch (goal: under 2 minutes).
5. **What to paste back to me:** The generated `rehearsal_report_*.txt` file + how many seconds your phone `pause()` drill took.

### If Something Goes Wrong in Step 9
- **Faucet refuses or asks for login/Discord:** Search Google for an alternative free BSC Testnet faucet (for example **QuickNode BSC Testnet Faucet**, **Chainstack Faucet**, or **L2Faucet**) and paste the same `0x...` address.
- **"Insufficient balance" error:** Wait 30 seconds for the faucet transfer to confirm, refresh `testnet.bscscan.com`, or request a second drip (you need at least `0.15 tBNB`).
- **RPC timeout / network busy:** The script automatically retries 4 different BSC Testnet RPC servers. If all 4 are busy, wait 2 minutes and run the exact same command again.
- **How to re-run safely:** It is 100% safe to run `run_rehearsal.sh` again — it reuses `~/.sirius-testnet-rehearsal.key`, deploys fresh testnet contracts, and writes a new timestamped report.

---

## 10. Live Testnet Vault Phone Pause Drill (`0x1602f94cB0e3A989F2C6e3bAd99c2C85b21860f3`)
Before starting your 14-day soak (and before Mainnet), prove you can **freeze the live bridge from your phone in under 2 minutes**:

- **Live Testnet Vault v4:** `0x1602f94cB0e3A989F2C6e3bAd99c2C85b21860f3`
- **Your Phone Guardian (`GUARDIAN_ROLE`):** `0xc2be0f77ff7688437e276ab52f91d830185e5b83` (ensure `>= 0.01 tBNB` on BSC Testnet)

1. Start the interactive pause drill helper on `sirius-server` (or your MacBook):
   ```bash
   cd /opt/sirius-clob
   node scripts/pause_drill.js \
     --network bscTestnet \
     --vault 0x1602f94cB0e3A989F2C6e3bAd99c2C85b21860f3
   ```
2. Start a stopwatch on your phone.
3. Open BSC Testnet BscScan on your phone:
   `https://testnet.bscscan.com/address/0x1602f94cB0e3A989F2C6e3bAd99c2C85b21860f3#writeContract`
4. Tap **Connect to Web3** → connect your Guardian wallet (`0xc2be...5b83` on **BNB Smart Chain Testnet**).
5. Expand **`pause()`** → tap **Write** → confirm in MetaMask.
6. Stop the stopwatch when `pause_drill.js` reports `PAUSED` (**Pass target: < 120 seconds**).
7. Verify the API reports paused (`curl -s https://sirius-server.tail4843ae.ts.net/api/bridge/info | grep paused`) and that a small test deposit/withdrawal is blocked.
8. **Unpause after the drill** using the rehearsal `UNPAUSER_ROLE` key (`~/.sirius-testnet-rehearsal.key`) and verify `paused() == false`:
   ```bash
   node -e '
     const fs = require("fs");
     const { ethers } = require("./contracts/bsc-bridge/node_modules/ethers");
     (async () => {
       const p = new ethers.JsonRpcProvider("https://bsc-testnet-rpc.publicnode.com");
       const pk = fs.readFileSync(process.env.HOME + "/.sirius-testnet-rehearsal.key", "utf8").trim();
       const w = new ethers.Wallet(pk.startsWith("0x") ? pk : "0x" + pk, p);
       const v = new ethers.Contract("0x1602f94cB0e3A989F2C6e3bAd99c2C85b21860f3", ["function unpause() external", "function paused() view returns (bool)"], w);
       const tx = await v.unpause();
       console.log("unpause tx:", tx.hash);
       await tx.wait(1);
       console.log("paused():", await v.paused());
     })();
   '
   ```
9. Record your stopwatch time in `docs/SOAK_14DAY_LOG_TEMPLATE.md` and run the **14-day Testnet Soak** (`docs/TESTNET_2OF3_SOAK_GUIDE.md`).

---

## If You Ever Can't SSH In Over Tailscale (1 min)
1. Because `sirius-server` is your local ThinkPad, simply **open the laptop lid** and log in directly on its physical keyboard (`igor` + your password).
2. Check network & Tailscale status:
   ```bash
   ip -brief addr
   tailscale status
   sudo ufw status numbered
   ```
3. Verify the Ethernet cable is firmly plugged in and Tailscale is connected (`sudo tailscale up`).

---

## What to Paste Back to Me When Ready
1. The output of `sudo bash /opt/sirius-clob/scripts/status.sh --test-telegram` (no secrets are printed).
2. The generated `rehearsal_report_*.txt` + how many seconds your phone `pause()` drill took.
3. Your chosen Mainnet caps (BNB & USDT: single, daily, total TVL, Sirius hot-float).
