# Sirius DEX & BSC Bridge — Simple Guide to Every Key & Address (Day-1 Mainnet)

> **Plain-English reference for Day-1 Mainnet (Backend `rc-16.4` / Frontend `rc-15.2`)** — only the keys and addresses you **actually need** for launch, using our canonical labels (**`SAFE`**, **`B1–B9`**, **`S1–S4`**), zero secrets!
>
> **Golden Rule:** Never paste private keys or seed phrases into chat, GitHub, or plain files on your laptop. Never reuse Testnet keys on Mainnet.
>
> *(Legacy `signer-1..3` keystore passphrases and optional 5-tier Market Maker keys `MM-1..MM-5` were removed from this Day-1 guide because both stay **OFF** at launch — see `docs/MAINNET_LAUNCH_SCOPE.md`.)*

---

## 1. OFFLINE KEYS (Keep OFF Your ThinkPad — Hardware Wallets, Phone, or Printed Paper)

Even if someone steals your ThinkPad, they **cannot** reach any of these.

| Label & Name | Live Public Address / Where Kept | What It Does (Plain English) | How to Back It Up |
|---|---|---|---|
| **`SAFE` — BSC Mainnet 2-of-3 Gnosis Safe** *(owners **`B1`**, **`B2`**, **`B3`**)* | `0x20CB499B176124542b4366937A03c789a886451e` (offline signers `B1`/`B2`/`B3`) | The **master owner** of the bridge (`admin`, `UNPAUSER_ROLE`, and `RISK_REDUCER_ROLE` all live on this one Safe). Lets you change caps, rotate validators, or claim fees (after **48h Timelock delay**), and immediately unpause or lower caps in an emergency. | Write down each `B1`/`B2`/`B3` seed phrase on paper and store in separate safe places. |
| **`B4` — Phone Guardian Wallet** | `0x747215eA408dCEB484924238967aa06E5B352Ae2` (MetaMask on phone, ~`0.005 BNB`) | Your **emergency red brake button**. Opens `/guardian-pause.html` to freeze the bridge in ~15 seconds if anything looks suspicious. Cannot move user funds or unpause. | Write down its seed phrase on paper in a safe. |
| **`S1` — Sirius Cold Mosaic Creator & Burn Vault** *(2-of-2 multisig: **`S2`** + **`S3`**)* | `XBXJ7IL2TWAHPTNSBUVO73QUY7T4KLRBKAB7CMRB` (`S2`: `XA3CECOO...`, `S3`: `XCBGDEPG...`, offline) | Permanent owner of Mainnet `wUSDT` (`1F860AF8E86E6BB0`) and `wBNB` (`29359BDADDA3F2FD`), burn destination for withdrawals, and offline 2-of-2 refiller for `S4`. | Store `S2` and `S3` keys on paper in **two separate safe places**. |
| **Backup Decryption Key (`AGE-SECRET-KEY-PQ-...`)** | Printed on paper in your safe *(already verified)* | Unlocks your nightly encrypted Cloudflare R2 backups if your ThinkPad breaks or gets stolen. | Keep 2 printed paper copies in separate safe places. |
| **Master Unlock Passphrase** | Your memory / password manager / paper in safe | The **one 5+ random word passphrase** you type after a ThinkPad reboot to unlock the 5 hot keys (`B6`, `S4`, `B7–B9`) into RAM. | Save in your password manager + paper copy in safe. |

*(One-time note: **`B5`** `0x2D738d75...` was the temporary BSC Deployer wallet used once in Stage 4.1; it was verified on-chain to hold **0 roles**, swept to `0.0 BNB`, and permanently retired.)*

---

## 2. THINKPAD HOT KEYS (Only **5 Private Keys Total**: `B6`, `S4`, `B7`, `B8`, `B9` — RAM-Only `/run/sirius-secrets`)

You seal these **once** when setting up Mainnet (`unlock_thinkpad_ram_keys.sh --seal`). They stay encrypted on disk in `/etc/sirius-clob/ram-keys.age` and only exist in memory (RAM `/run/sirius-secrets`, `noswap`) while running — unplugging the laptop wipes them immediately.

| Label & Key Name | Live Public Address & Container | What It Does (Plain English) | What Happens If Stolen |
|---|---|---|---|
| **`B7` — `BSC_BRIDGE_VALIDATOR_1_PK`** | `0x962e3d547099052Cbc14106a8Eb63c33946bb4A9` (`bsc-signer-1`) | **Bridge approver #1.** Independently checks Sirius Mainnet nodes to confirm a real withdrawal burn happened, then signs approval #1. | 1 stolen key = **zero loss** (2 of 3 approvals required). |
| **`B8` — `BSC_BRIDGE_VALIDATOR_2_PK`** | `0x87Dc799C590110E9d5a6cc51376532a7DBB05348` (`bsc-signer-2`) | **Bridge approver #2.** Independently verifies Sirius burns and signs approval #2. | 1 stolen key = **zero loss** (2 of 3 approvals required). |
| **`B9` — `BSC_BRIDGE_VALIDATOR_3_PK`** | `0x3ffAeAFbf29aa7a897b6f63C571CE2A65C4362A0` (`bsc-signer-3`) | **Bridge approver #3.** Backup approver so the bridge keeps working if #1 or #2 is down. | 1 stolen key = **zero loss** (2 of 3 approvals required). |
| **`B6` — `BSC_BRIDGE_RELAYER_PK`** | `0xC022a434dE59508Ed8c970b511956CCF22cCa599` (`clob-api`) | **Gas-fee wallet on BSC** (`~0.015 BNB`). Pays gas to sweep user deposits and submit approved withdrawals. Cannot sign approvals. | Attacker can only steal the tiny gas balance. |
| **`S4` — `SIRIUS_BRIDGE_HOT_FLOAT_PK`** | `XCOIZWU2JTFTSYA365IEKGNI5A24D22WYIKYCQPH` (`clob-api`) | **Small spending wallet on Sirius** (separate from `S1`!). Sends `wBNB`/`wUSDT` + `5 XPX` welcome gas to depositors up to the hot-float cap. | Attacker can only steal the capped hot-float balance in `S4`. |
| **`bsc_signer_auth_token`** | Auto-created in RAM | Secret internal token so only `clob-api` can talk to `bsc-signer-1..3`. **Created automatically on every boot.** | Automatically replaced on every reboot. |

---

## 3. LIVE MAINNET PUBLIC CONTRACTS & IDs (Safe to Be Public — Cannot Move Money)

| Exact Name | Live Mainnet Value | Blockchain | Also Needed in Frontend (`VITE_*`)? |
|---|---|---|---|
| **`BSC_MAINNET_VAULT_ADDRESS`** | **`0xBE370b017659058f83b2Ccf36C7980e086AF65a6`** *(block `141876129`)* | BSC Mainnet (`56`) | Yes (`VITE_BSC_MAINNET_VAULT_ADDRESS`) |
| **`BSC_MAINNET_TIMELOCK_ADDRESS`** | **`0x9Fb4BabE1B3D03a556c425936046D3e485634f3c`** *(48h = `172800s`)* | BSC Mainnet (`56`) | No |
| **`BSC_MAINNET_FACTORY_ADDRESS`** | **`0xD247C951519933dCc38767a162b2f3bd204A5BB4`** | BSC Mainnet (`56`) | Yes (`VITE_BSC_MAINNET_FACTORY_ADDRESS`) |
| **`BSC_MAINNET_USDT_CONTRACT`** | **`0x55d398326f99059fF775485246999027B3197955`** | BSC Mainnet (`56`) | Default (`VITE_BSC_MAINNET_USDT_ADDRESS`) |
| **`SIRIUS_BNB_MOSAIC_ID`** | **`29359BDADDA3F2FD`** *(permanent, 6 dec)* | Sirius Mainnet (`184`) | Yes (`VITE_SIRIUS_MAINNET_BNB_MOSAIC_ID`) |
| **`SIRIUS_USDT_MOSAIC_ID`** | **`1F860AF8E86E6BB0`** *(permanent, 6 dec)* | Sirius Mainnet (`184`) | Yes (`VITE_SIRIUS_MAINNET_USDT_MOSAIC_ID`) |
| **`SIRIUS_MAINNET_BRIDGE_ADDRESS`** | **`XBXJ7IL2TWAHPTNSBUVO73QUY7T4KLRBKAB7CMRB`** (`S1`) | Sirius Mainnet (`184`) | Yes (`VITE_SIRIUS_MAINNET_BRIDGE_ADDRESS`) |
| **`SIRIUS_MAINNET_HOT_FLOAT_ADDRESS`** | **`XCOIZWU2JTFTSYA365IEKGNI5A24D22WYIKYCQPH`** (`S4`) | Sirius Mainnet (`184`) | No |
| **`SIRIUS_MAINNET_COLD_ISSUER_ADDRESS`** | **`XBXJ7IL2TWAHPTNSBUVO73QUY7T4KLRBKAB7CMRB`** (`S1`) | Sirius Mainnet (`184`) | No |
| **`SIRIUS_FEE_COLLECTOR_ADDRESS`** *(optional)* | *(unset while `L1_EXCHANGE_UI_FEE_BPS=0`)* | Sirius Mainnet (`184`) | Yes, if enabled (`VITE_MAINNET_FEE_COLLECTOR_ADDRESS`) |
| **`age1...` Public Backup Key** | `/etc/sirius-clob/backup_age_recipients.txt` | ThinkPad only | No |

---

## 4. ALERT, BACKUP & ACCESS TOKENS (Cannot Move Money)

| Exact Name | Status | Where Stored | What It Does (Plain English) |
|---|---|---|---|
| **`BSC_MAINNET_RPC_URLS` / `BSC_RPC_URLS`** | **Configured** | ThinkPad `api.env` + Cloudflare Watchtower Secret | **At least 2 distinct HTTPS** BSC Mainnet RPCs supporting `>= 500–1,000`-block `eth_getLogs` (**NodeReal MegaNode + `bsc.api.pocket.network`** for full-archive Watchtower scans; `publicnode` + `thirdweb` + `Alchemy` on ThinkPad). *Note: Alchemy Free caps `eth_getLogs` at 10 blocks.* |
| **`BRIDGE_TELEGRAM_BOT_TOKEN` & `CHAT_ID`** | **Configured** | ThinkPad `/etc/sirius-clob/telegram.env` (**NEVER `api.env`**) + Cloudflare Watchtower Secret | Sends real-time security alerts to Telegram. |
| **`WATCHTOWER_HEARTBEAT_URL`** | **Configured** | Cloudflare Watchtower Secret | Dedicated `healthchecks.io` check (`Sirius External Watchtower`) — separate from ThinkPad's local `systemd` check (`Sirius ThinkPad Mainnet Heartbeat` in `/etc/sirius-clob/heartbeat.env`). |
| **Cloudflare R2 Backup Token** | **Configured** | ThinkPad (`/root/.config/rclone/`) | Uploads nightly `age`-encrypted backups to `r2:sirius-clob-backups`. |
| **ThinkPad SSH Key** | **Configured** | Your MacBook (`~/.ssh/id_ed25519`) | Tailscale-only SSH login to `sirius-server`. |
