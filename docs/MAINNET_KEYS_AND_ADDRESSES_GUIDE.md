# Sirius DEX & BSC Bridge — Simple Guide to Every Key & Address

> **Plain-English reference for Mainnet** — one row per key or address, no programmer jargon.
>
> **Golden Rule:** Never paste private keys or seed phrases into chat, GitHub, or plain files on your laptop. Never reuse Testnet keys on Mainnet.

---

## 1. OFFLINE KEYS (Keep OFF Your ThinkPad — Hardware Wallets, Phone, or Printed Paper)

Even if someone steals your ThinkPad from your house, they **cannot** reach any of these.

| Name | Where You Keep It | What It Does (Plain English) | How to Back It Up |
|---|---|---|---|
| **BSC Mainnet Gnosis Safe** *(2-of-3 hardware wallets)* | Your 3 Safe signer devices/keys (e.g., 2–3 hardware wallets), offline | The **master owner** of the bridge (`admin`, `UNPAUSER_ROLE`, and `RISK_REDUCER_ROLE` all on this one Safe). Lets you change limits, replace a bad validator, or collect fees (after **48h Timelock delay**), and immediately unpause or lower caps in an emergency. | Write down each hardware wallet's 24-word seed phrase on paper and store in separate safe places. |
| **Phone Guardian Wallet** | MetaMask on your phone (keep ~$10 of BNB for gas) | Your **emergency red brake button**. Opens `/guardian-pause.html` to freeze the bridge in 15 seconds if anything looks suspicious. Cannot move user money or unpause. | Write down its seed phrase on paper in a safe. |
| **Sirius Cold Mosaic Creator Wallet *(convert to 2-of-2 Sirius Multisig)*** | Offline Sirius multisig account (`X...`) controlled by 2 separate offline cosigner keys, never on ThinkPad | Creates your official Mainnet `wbnb` and `wusdt` tokens, refills the ThinkPad's hot wallet when it runs low, and **renews the `siriusdex` name once a year**. Converting it to a **2-of-2 Sirius native multisig** means neither a server hack nor a single stolen paper backup can ever print fake tokens. | Store Cosigner Key #1 and Cosigner Key #2 on paper in **two separate safe places**. |
| **Backup Decryption Key (`AGE-SECRET-KEY-1...`)** | Printed on paper in your safe (deleted from laptop) | Unlocks your nightly encrypted Cloudflare R2 backups if your ThinkPad breaks or gets stolen. | Keep 2 printed paper copies in separate safe places. |
| **Master Unlock Passphrase** | Your memory / password manager / paper in safe | The **one 5-word passphrase** you type after a ThinkPad reboot to wake up the bridge keys in memory (RAM). | Save in your password manager + paper copy in safe. |

---

## 2. THINKPAD HOT KEYS (Locked Inside One Encrypted File — Loaded Only Into Memory/RAM)

You enter these **once** when setting up Mainnet (`unlock_thinkpad_ram_keys.sh --seal`). They stay encrypted on the ThinkPad disk and only exist in memory (RAM) while running — unplugging the laptop wipes them immediately.

| Exact Key Name | Where It Runs | What It Does (Plain English) | What Happens If Stolen |
|---|---|---|---|
| **`BSC_BRIDGE_VALIDATOR_1_PK`** | Isolated container `bsc-signer-1` | **Bridge approver #1.** Checks the Sirius blockchain itself to confirm a real withdrawal happened, then signs approval #1. | 1 stolen key = **zero loss** (2 of 3 approvals are required). |
| **`BSC_BRIDGE_VALIDATOR_2_PK`** | Isolated container `bsc-signer-2` | **Bridge approver #2.** Checks the Sirius blockchain itself, then signs approval #2. | 1 stolen key = **zero loss** (2 of 3 approvals are required). |
| **`BSC_BRIDGE_VALIDATOR_3_PK`** | Isolated container `bsc-signer-3` | **Bridge approver #3.** Backup approver so the bridge keeps working even if #1 or #2 is down. | 1 stolen key = **zero loss** (2 of 3 approvals are required). |
| **`BSC_BRIDGE_RELAYER_PK`** | `clob-api` | **Gas-fee wallet on BSC** (keep only ~0.05–0.1 BNB in it). Pays small network gas fees to sweep user deposits and send approved withdrawals. Cannot approve withdrawals by itself. | Attacker can only steal the tiny gas balance (~$30–$60). |
| **`SIRIUS_BRIDGE_HOT_FLOAT_PK`** | `clob-api` | **Small spending wallet on Sirius** (separate from your offline Cold Creator!). Sends `wbnb` / `wusdt` to users when they deposit from BSC. Only keep a small capped amount inside. | Attacker can only steal whatever small amount is sitting in this wallet. |
| **`NODE1_KEYSTORE_PASS`** | `signer-1` | Password to unlock Sirius helper #1's encrypted key file on the ThinkPad. | Cannot move BSC bridge vault money. |
| **`NODE2_KEYSTORE_PASS`** | `signer-2` | Password to unlock Sirius helper #2's encrypted key file on the ThinkPad. | Cannot move BSC bridge vault money. |
| **`NODE3_KEYSTORE_PASS`** | `signer-3` | Password to unlock Sirius helper #3's encrypted key file on the ThinkPad. | Cannot move BSC bridge vault money. |
| **`SIRIUS_L1_MM_PRIVATE_KEY_1` (`MM-1`)** | Market Maker (`±0.8%` tightest tier, 15% size) | **Order book helper #1.** Places the closest Buy & Sell prices on `XPX/USDT` and `XPX/BNB` (15% of your Day-1 liquidity) so everyday users can trade immediately. Stored inside RAM-only `SIRIUS_L1_MM_LADDER_KEYS_FILE`. | Only the small 15% slice sitting in `MM-1` is at risk (cannot touch bridge vault or other wallets). |
| **`SIRIUS_L1_MM_PRIVATE_KEY_2` (`MM-2`)** | Market Maker (`±1.5%` tier, 20% size) | **Order book helper #2.** Places the 2nd Buy & Sell price level on both pairs (20% of Day-1 liquidity). | Only the small slice sitting in `MM-2`. |
| **`SIRIUS_L1_MM_PRIVATE_KEY_3` (`MM-3`)** | Market Maker (`±2.4%` tier, 20% size) | **Order book helper #3.** Places the 3rd Buy & Sell price level on both pairs (20% of Day-1 liquidity). | Only the small slice sitting in `MM-3`. |
| **`SIRIUS_L1_MM_PRIVATE_KEY_4` (`MM-4`)** | Market Maker (`±3.4%` tier, 22% size) | **Order book helper #4.** Places the 4th Buy & Sell price level (volatility cushion, 22% of Day-1 liquidity). | Only the small slice sitting in `MM-4`. |
| **`SIRIUS_L1_MM_PRIVATE_KEY_5` (`MM-5`)** | Market Maker (`±4.5%` tier, 23% size) | **Order book helper #5.** Places the 5th deepest Buy & Sell backstop level (23% of Day-1 liquidity, safely inside the ±5% safety collar). | Only the small slice sitting in `MM-5`. |
| **`bsc_signer_auth_token`** | Auto-created in RAM | Secret internal password so only your API can talk to `bsc-signer-1..3`. **Created automatically on every boot — you never have to type or save this.** | Automatically replaced on every reboot. |

---

## 3. PUBLIC ADDRESSES & IDs (Safe to Be Public — Cannot Move Money)

These go into `/etc/sirius-clob/api.env` on the ThinkPad and GitHub Variables. Anyone on the blockchain can already see them.

| Exact Name | Blockchain | What It Is (Plain English) |
|---|---|---|
| **`BSC_MAINNET_VAULT_ADDRESS`** | BSC Mainnet | The smart-contract safe that holds all locked user BNB & USDT. |
| **`BSC_MAINNET_TIMELOCK_ADDRESS`** | BSC Mainnet | The 48-hour waiting-room contract that forces a 2-day delay before any big bridge setting changes. |
| **`BSC_MAINNET_FACTORY_ADDRESS`** | BSC Mainnet | The contract that gives each user their own personal deposit address (so they don't need MetaMask). |
| **`BSC_MAINNET_USDT_CONTRACT`** | BSC Mainnet | Official BSC USDT token address (`0x55d398326f99059fF775485246999027B3197955`). |
| **`SIRIUS_BNB_MOSAIC_ID`** | Sirius Mainnet | The ID number of your Mainnet wrapped BNB token (`siriusdex.bnb` / `wbnb`). |
| **`SIRIUS_USDT_MOSAIC_ID`** | Sirius Mainnet | The ID number of your Mainnet wrapped USDT token (`siriusdex.usdt` / `wusdt`). |
| **`SIRIUS_MAINNET_BRIDGE_ADDRESS`** | Sirius Mainnet | The public Sirius address (`X...`) where users send `wbnb`/`wusdt` when withdrawing back to BSC. |
| **`SIRIUS_MAINNET_HOT_FLOAT_ADDRESS`** | Sirius Mainnet | The public Sirius address (`X...`) of your small spending wallet (used by Watchtower and required by `bsc-signer-1..3` `forbiddenBurnSenders`). |
| **`SIRIUS_MAINNET_COLD_ISSUER_ADDRESS`** | Sirius Mainnet | The public Sirius address (`X...`) of your offline Cold Mosaic Creator (required by `bsc-signer-1..3` `forbiddenBurnSenders` so signers refuse to boot without it). |
| **`age1...` Public Backup Key** | ThinkPad only | The **lock-only** half of your paper backup key. Lets the ThinkPad lock nightly backups, but cannot unlock them. |

---

## 4. ALERT, BACKUP & ACCESS TOKENS (Cannot Move Money)

| Exact Name | Where Stored | What It Does (Plain English) |
|---|---|---|
| **`BRIDGE_TELEGRAM_BOT_TOKEN`** | ThinkPad + GitHub Secrets | Lets your alert bot send messages to your phone on Telegram. |
| **`BRIDGE_TELEGRAM_CHAT_ID`** | ThinkPad + GitHub Secrets | Your personal Telegram chat number so alerts go only to you. |
| **`WATCHTOWER_HEARTBEAT_URL`** | GitHub Secrets | Special link from `healthchecks.io` — emails you if the 10-minute GitHub security guard ever stops running. |
| **`BSC_MAINNET_RPC_URLS`** | ThinkPad + GitHub Secrets | Fast, reliable internet links to read/write on the BSC blockchain (better than free public links). |
| **Cloudflare R2 Backup Token** | ThinkPad (`/root/.config/rclone/`) | Lets the ThinkPad upload nightly locked backups to your Cloudflare storage bucket (and nothing else). |
| **ThinkPad SSH Key** | Your MacBook (`~/.ssh/id_ed25519`) | Your personal digital key to log into `sirius-server` over Tailscale. |
