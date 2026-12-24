# Sirius DEX & BSC Bridge — Simple Guide to Every Key & Address (Day-1 Mainnet)

> **Plain-English reference for Day-1 Mainnet (`rc-9.1`)** — only the keys and addresses you **actually need** for launch, no programmer jargon.
>
> **Golden Rule:** Never paste private keys or seed phrases into chat, GitHub, or plain files on your laptop. Never reuse Testnet keys on Mainnet.
>
> *(Legacy `signer-1..3` keystore passphrases and optional 5-tier Market Maker keys `MM-1..MM-5` were removed from this Day-1 guide because both stay **OFF** at launch — see `docs/MAINNET_LAUNCH_SCOPE.md`.)*

---

## 1. OFFLINE KEYS (Keep OFF Your ThinkPad — Hardware Wallets, Phone, or Printed Paper)

Even if someone steals your ThinkPad, they **cannot** reach any of these.

| Name | Where You Keep It | What It Does (Plain English) | How to Back It Up |
|---|---|---|---|
| **BSC Mainnet Gnosis Safe** *(2-of-3 hardware wallets)* | Your 3 Safe signer devices/keys (offline) | The **master owner** of the bridge (`admin`, `UNPAUSER_ROLE`, and `RISK_REDUCER_ROLE` all live on this one Safe). Lets you change caps, replace a bad validator, or claim fees (after **48h Timelock delay**), and immediately unpause or lower caps in an emergency. | Write down each hardware wallet's 24-word seed phrase on paper and store in separate safe places. |
| **Phone Guardian Wallet** | MetaMask on your phone (keep ~$10 / `0.02 BNB` for gas) | Your **emergency red brake button**. Opens `/guardian-pause` to freeze the bridge in ~15 seconds if anything looks suspicious. Cannot move user funds or unpause. | Write down its seed phrase on paper in a safe. |
| **Sirius Cold Mosaic Creator Wallet** *(2-of-2 Sirius Multisig)* | Offline Sirius multisig account (`X...`) controlled by 2 separate offline cosigner keys, never on ThinkPad | Creates your official Mainnet `wbnb` and `wusdt` tokens, refills the ThinkPad's hot wallet when it runs low, and **renews the `siriusdex` namespace once a year**. Converting it to a **2-of-2 Sirius multisig** means neither a server hack nor a single stolen paper backup can print fake tokens. | Store Cosigner Key #1 and Cosigner Key #2 on paper in **two separate safe places**. |
| **Backup Decryption Key (`AGE-SECRET-KEY-1...`)** | Printed on paper in your safe *(already created)* | Unlocks your nightly encrypted Cloudflare R2 backups if your ThinkPad breaks or gets stolen. | Keep 2 printed paper copies in separate safe places. |
| **Master Unlock Passphrase** | Your memory / password manager / paper in safe | The **one 5+ random word passphrase** you type after a ThinkPad reboot to unlock the 5 hot keys into RAM. | Save in your password manager + paper copy in safe. |

*(One-time note: during contract deployment (`deploy.js`), you also use a **temporary BSC Deployer wallet** with ~$10–$20 of BNB for deploy gas; `deploy.js` automatically strips it of all admin roles at the end of deployment so it holds zero power afterward.)*

---

## 2. THINKPAD HOT KEYS (Only **5 Private Keys Total** — Locked in One Encrypted File, Loaded Only Into RAM)

You seal these **once** when setting up Mainnet (`unlock_thinkpad_ram_keys.sh --seal`). They stay encrypted on disk and only exist in memory (RAM `/run/sirius-secrets`) while running — unplugging the laptop wipes them immediately.

| Exact Key Name | Where It Runs | What It Does (Plain English) | What Happens If Stolen |
|---|---|---|---|
| **`BSC_BRIDGE_VALIDATOR_1_PK`** | Isolated container `bsc-signer-1` | **Bridge approver #1.** Independently checks Sirius Mainnet nodes to confirm a real withdrawal burn happened, then signs approval #1. | 1 stolen key = **zero loss** (2 of 3 approvals are required). |
| **`BSC_BRIDGE_VALIDATOR_2_PK`** | Isolated container `bsc-signer-2` | **Bridge approver #2.** Independently verifies Sirius burns and signs approval #2. | 1 stolen key = **zero loss** (2 of 3 approvals are required). |
| **`BSC_BRIDGE_VALIDATOR_3_PK`** | Isolated container `bsc-signer-3` | **Bridge approver #3.** Backup approver so the bridge keeps working if #1 or #2 is down. | 1 stolen key = **zero loss** (2 of 3 approvals are required). |
| **`BSC_BRIDGE_RELAYER_PK`** | `clob-api` | **Gas-fee wallet on BSC** (keep only ~`0.05–0.1 BNB` in it). Pays network gas fees to sweep user deposits and submit approved withdrawals. Cannot sign approvals. | Attacker can only steal the tiny gas balance (~$30–$60). |
| **`SIRIUS_BRIDGE_HOT_FLOAT_PK`** | `clob-api` | **Small spending wallet on Sirius** (separate from your offline Cold Creator!). Sends `wbnb`/`wusdt` to users when they deposit from BSC. Keep only a small capped amount inside. | Attacker can only steal the capped hot-float balance sitting in this wallet. |
| **`bsc_signer_auth_token`** | Auto-created in RAM | Secret internal token so only `clob-api` can talk to `bsc-signer-1..3`. **Created automatically on every boot — you never type or save this.** | Automatically replaced on every reboot. |

---

## 3. PUBLIC ADDRESSES & IDs (Safe to Be Public — Cannot Move Money)

These go into `/etc/sirius-clob/api.env` on the ThinkPad, Cloudflare Watchtower, and GitHub Variables. Anyone on the blockchain can already see them.

| Exact Name | Blockchain | What It Is (Plain English) | Also Needed in Frontend (`VITE_*`)? |
|---|---|---|---|
| **`BSC_MAINNET_VAULT_ADDRESS`** | BSC Mainnet | The smart-contract safe that holds all locked user BNB & USDT. | Yes (`VITE_BSC_MAINNET_VAULT_ADDRESS`) |
| **`BSC_MAINNET_TIMELOCK_ADDRESS`** | BSC Mainnet | The 48-hour waiting-room contract that forces a 2-day delay before big bridge changes. | No |
| **`BSC_MAINNET_FACTORY_ADDRESS`** | BSC Mainnet | The contract that gives each user a personal keyless deposit address. | Yes (`VITE_BSC_MAINNET_FACTORY_ADDRESS`) |
| **`BSC_MAINNET_USDT_CONTRACT`** | BSC Mainnet | Official BSC Mainnet USDT token (`0x55d398326f99059fF775485246999027B3197955`). | Built-in default |
| **`SIRIUS_BNB_MOSAIC_ID`** | Sirius Mainnet | The 16-hex ID of your Mainnet wrapped BNB token (`siriusdex.bnb` / `wbnb`). | Yes (`VITE_SIRIUS_MAINNET_BNB_MOSAIC_ID`) |
| **`SIRIUS_USDT_MOSAIC_ID`** | Sirius Mainnet | The 16-hex ID of your Mainnet wrapped USDT token (`siriusdex.usdt` / `wusdt`). | Yes (`VITE_SIRIUS_MAINNET_USDT_MOSAIC_ID`) |
| **`SIRIUS_MAINNET_BRIDGE_ADDRESS`** | Sirius Mainnet | The public Sirius address (`X...`) where users send `wbnb`/`wusdt` when withdrawing to BSC. | Yes (`VITE_SIRIUS_MAINNET_BRIDGE_ADDRESS`) |
| **`SIRIUS_MAINNET_HOT_FLOAT_ADDRESS`** | Sirius Mainnet | Public Sirius address (`X...`) of your hot-float wallet (used by Watchtower & `bsc-signer-1..3` `forbiddenBurnSenders`). | No |
| **`SIRIUS_MAINNET_COLD_ISSUER_ADDRESS`** | Sirius Mainnet | Public Sirius address (`X...`) of your offline Cold Mosaic Creator (required by `bsc-signer-1..3` `forbiddenBurnSenders`). | No |
| **`SIRIUS_FEE_COLLECTOR_ADDRESS`** *(optional)* | Sirius Mainnet | Fresh offline Sirius Mainnet `X...` wallet to receive DEX taker UI fees. Leave unset on Day-1 for `0%` taker fees (Testnet key is never reused). | Yes, if enabled (`VITE_MAINNET_FEE_COLLECTOR_ADDRESS`) |
| **`age1...` Public Backup Key** | ThinkPad only | The **lock-only** half of your paper backup key *(already on ThinkPad)*. Locks nightly backups; cannot unlock them. | No |

*(Plus `VITE_CLOB_MAINNET_API_URL=https://api.<your-domain>` in Cloudflare Workers for the web wallet, and `CLOB_CORS_ALLOWED_ORIGINS` / `CLOB_WS_ALLOWED_ORIGINS` in `/etc/sirius-clob/api.env` locked to your Mainnet web wallet domain.)*

---

## 4. ALERT, BACKUP & ACCESS TOKENS (Cannot Move Money)

| Exact Name | Status | Where Stored | What It Does (Plain English) |
|---|---|---|---|
| **`BSC_MAINNET_RPC_URLS`** | **New for Mainnet** | ThinkPad + Cloudflare Watchtower + GitHub Secrets | **At least 2 distinct HTTPS** BSC Mainnet RPC URLs (required for multi-RPC deposit agreement — e.g. a paid Alchemy/QuickNode/NodeReal URL + `https://bsc-rpc.publicnode.com`). Plaintext `http://` is refused on Mainnet. |
| **`BRIDGE_TELEGRAM_BOT_TOKEN`** | **Already set up** | ThinkPad + Cloudflare Watchtower + GitHub Secrets | Lets your alert bot send security alerts to your phone on Telegram. |
| **`BRIDGE_TELEGRAM_CHAT_ID`** | **Already set up** | ThinkPad + Cloudflare Watchtower + GitHub Secrets | Your personal Telegram chat number so alerts go only to you. |
| **`WATCHTOWER_HEARTBEAT_URL`** | **Already set up** | Cloudflare Watchtower + GitHub Secrets | Special `healthchecks.io` dead-man's-switch URL — emails you if the 10-minute security guard ever stops checking in. |
| **Cloudflare R2 Backup Token** | **Already set up** | ThinkPad (`/root/.config/rclone/`) | Lets the ThinkPad upload nightly locked backups to your Cloudflare R2 bucket (and nothing else). |
| **ThinkPad SSH Key** | **Already set up** | Your MacBook (`~/.ssh/id_ed25519`) | Your personal digital key to log into `sirius-server` over Tailscale. |
