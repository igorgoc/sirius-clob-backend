# My Operator Checklist (Only What You Must Do Yourself)

> Everything technical is automated by scripts. This page lists **only** the clicks that require your
> accounts, your card, or your hardware/phone wallet. Do them in order.

---

## 1. Turn On 2FA (5 min)
- **Netcup CCP** (`customercontrolpanel.de`) → **Master Data / Security** → enable **2FA** (Authenticator app). Also enable 2FA in **Netcup SCP** (`servercontrolpanel.de`) if prompted separately.
- **Cloudflare** (`dash.cloudflare.com`) → top-right profile → **My Profile** → **Authentication** → enable **2FA**.
- **Check it worked:** Log out and log back in; both ask for a 6-digit code / key tap.

## 2. Create Your Telegram Alert Bot (3 min)
- Open Telegram → search **`@BotFather`** → send `/newbot` → choose a name → copy the **Bot Token**.
- Send `"hello"` to your new bot, then open `https://api.telegram.org/bot<YOUR_TOKEN>/getUpdates` in your browser and copy the `"chat":{"id":...}` number (**Chat ID**).
- **Check it worked:** Keep both values ready; `setup_server.sh` and `status.sh --test-telegram` will send a test message to your phone.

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

## 5. Rent Your Netcup Server & Firewall (5 min)
- **Netcup** (`netcup.com`) → order **`VPS 500 G12.5`** (2 AMD EPYC x86 vCores, 4 GB RAM, 64 GB SSD — **NOT** `VPS 500 ARM G12.5`):
  - Location: **Nuremberg** or **Vienna** (EU), with **1 IPv4 address**
  - Billing: switch to **monthly** if you prefer not to lock into 12 months right away
- Open **Netcup Server Control Panel (SCP)** (`servercontrolpanel.de`) → select your VPS:
  - **Images:** install **Ubuntu 24.04 LTS** (minimal/standard) and add your laptop's SSH public key (`~/.ssh/id_ed25519.pub`) — or on first login run `ssh-copy-id root@<SERVER_IP>` so SSH works without a password.
  - **Network → Firewall** (Layer 1 — optional if you prefer managing rules in `ufw`, recommended for extra defense):
    - Inbound **TCP 22 (SSH)**: Source = **Your home/VPN IP only** (`<YOUR_IP>/32`)
    - Inbound **TCP 443 (HTTPS)**: Source = **Cloudflare IPv4/IPv6 ranges only** (`cloudflare.com/ips`)
    - Default inbound policy: **Drop / Reject** all other ports.
- **Check it worked:** `ssh root@<SERVER_IP>` logs in with zero password prompt.

## 6. Run the One-Command Server Setup (5 min)
- On your new Netcup server, clone this repo and run:
  ```bash
  sudo bash scripts/setup_server.sh
  ```
- Answer the plain-language prompts (paste your `age1...` PUBLIC key, Telegram token/chat ID, and your chosen caps).
- **Check it worked:** The script ends with **`ALL CHECKS PASSED!`** (all green `[OK]`).
- Then run `bash scripts/status.sh --test-telegram` and confirm your phone buzzes with a Telegram test alert.

## 7. Create Your Mainnet Safe Multisig & Guardian Wallet (10 min — Before Mainnet Only)
- **Guardian wallet (pause-only):** A dedicated hardware wallet or phone wallet with ~0.02 BNB for emergency gas. Keep its address (`0x...`) — **never** put its private key on the server.
- **Safe multisig (admin + unpauser + reducer):** Open **`https://app.safe.global`** → switch network to **BNB Smart Chain** → **Create new Safe** → add 2 or 3 hardware wallet owners (threshold **2-of-3** recommended) → deploy and copy the **Safe address (`0x...`)**.
- **Check it worked:** Your Safe appears in `app.safe.global` on BNB Smart Chain and shows your owners & threshold.

## 8. Set Up External Monitoring (5 min)
- **healthchecks.io** (free account) → **Add Check** → Period: `30 minutes`, Grace: `15 minutes` → copy the `https://hc-ping.com/...` URL into GitHub Repo Settings → **Secrets** → `WATCHTOWER_HEARTBEAT_URL` (also add `BRIDGE_TELEGRAM_BOT_TOKEN` & `BRIDGE_TELEGRAM_CHAT_ID`).
- **UptimeRobot** (free account) → **Add New Monitor** → HTTP(s) → `https://<your-api-domain>/api/clob/health` → alert to your email/Telegram.
- **Check it worked:** Trigger GitHub Actions → **External Bridge Watchtower** → **Run workflow** → healthchecks.io turns green.

## 9. Run the Automated Testnet Rehearsal + Phone Pause Drill (10 min)
- **Where to run this:** Run it **on your Netcup server** inside `/opt/sirius-clob` (`cd /opt/sirius-clob`). Because Step 6 already installed Docker on the server, the scripts automatically run inside a clean Node 20 Docker container — you do **not** need to install Node.js or any tools by hand. *(You can also run the same commands on your Mac/Linux laptop if you prefer; the scripts install their own tools automatically.)*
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

## If Your Home IP Changes and You Can't SSH In (3 min)
1. Find your new home IP by opening **`https://ifconfig.me`** in your browser.
2. **Update Netcup Firewall (Layer 1, if enabled):**
   - Log into **Netcup SCP** (`servercontrolpanel.de`) → select your VPS → **Network → Firewall** → edit the **TCP 22 (SSH)** rule → replace the old IP with `<NEW_IP>/32` → **Save**.
3. **Update `ufw` via Netcup VNC Web Console (Layer 2):**
   - In **Netcup SCP** → select your VPS → click **Screen** (browser VNC console) to open a terminal directly in your browser.
   - Log in with your root/sudo user and run:
     ```bash
     sudo ufw allow from <NEW_IP> to any port 22 proto tcp comment "Operator SSH"
     sudo ufw status numbered
     sudo ufw delete <OLD_RULE_NUMBER>
     ```
4. **Check it worked:** From your laptop terminal, run `ssh root@<SERVER_IP>` — it should connect immediately.

---

## What to Paste Back to Me When Ready
1. The output of `bash scripts/status.sh --test-telegram` (no secrets are printed).
2. The generated `rehearsal_report_*.txt` + how many seconds your phone `pause()` drill took.
3. Your chosen Mainnet caps (BNB & USDT: single, daily, total TVL, Sirius hot-float).
