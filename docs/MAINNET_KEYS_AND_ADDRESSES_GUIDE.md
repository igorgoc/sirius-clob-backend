# Sirius DEX & BSC Bridge — Master Guide to All Keys & Addresses

> **Plain-language reference of every key, address, and token needed for Mainnet** — what it is called, why it exists, where it lives, and what happens if it is lost or stolen.
>
> **Golden Rule:** Never paste private keys into chat, git, or `.env` files on disk. Never reuse Testnet keys on Mainnet.

---

## 1. OFFLINE KEYS (NEVER Stored on Your ThinkPad)

These are the "crown jewels." Even if someone steals your ThinkPad or hacks it as `root`, they **cannot** touch these.

| Name | Format | Where It Lives | Why We Need It | Backup / If Lost |
|---|---|---|---|---|
| **BSC Mainnet Gnosis Safe (2-of-3 Hardware Wallets)** | `0x...` Safe address + 2–3 hardware wallets (Ledger/Trezor) | **Hardware wallets offline** (`app.safe.global`, BSC chain 56) | Master owner of the bridge: proposes/executes **48-hour Timelock** changes (`setValidatorSet`, `configureToken`, `claimFees`), and holds instant **`UNPAUSER_ROLE`** and reduce-only **`RISK_REDUCER_ROLE`** (emergency lower caps / disable token / remove 1 compromised validator). | Keep seed phrases of all 3 hardware wallets in separate safe locations (any 2 of 3 can sign). |
| **Guardian Wallet (`GUARDIAN_ROLE`)** | `0x...` (phone MetaMask or hardware wallet) | **Your phone / hardware wallet** (funded with ~`0.02 BNB` for gas) | **Emergency brake ONLY.** Can call `SiriusBridgeVault.pause()` in ~15 seconds via `/guardian-pause.html` if anything looks wrong. Cannot move funds, unpause, or change settings. | Seed phrase stored offline. If lost, Gnosis Safe can grant `GUARDIAN_ROLE` to a new wallet after 48h Timelock. |
| **Sirius Mainnet Cold Mosaic Creator Key** | `X...` Sirius account | **Offline cold wallet** (NEVER on ThinkPad) | Creates your Mainnet `wbnb` & `wusdt` mosaics, mints/replenishes the capped hot-float wallet when needed, and **renews the `siriusdex` namespace once a year** (~9,620 XPX/yr). Keeping this offline prevents infinite-mint attacks even if the server is hacked. | Paper/hardware seed backup in safe. |
| **Printed Paper `age` Backup Private Key** | `AGE-SECRET-KEY-1...` | **Printed on paper in safe** (deleted from laptop) | Decrypts your nightly encrypted Cloudflare R2 backups (`sirius-backup-*.tar.gz.age`) if your ThinkPad SSD dies or is stolen. | Keep 2 paper copies in separate safe locations. Without it, R2 backups cannot be decrypted. |
| **ThinkPad Master Unlock Passphrase** | 5+ random Diceware words | **Your head / password manager / paper in safe** | The **ONE** passphrase you type after a ThinkPad reboot (`unlock_thinkpad_ram_keys.sh --up`) to decrypt `/etc/sirius-clob/ram-keys.age` into RAM `tmpfs`. | Store in password manager + paper backup in safe. |

---

## 2. SERVER HOT KEYS (RAM-Only `tmpfs` `/run/sirius-secrets`, Sealed in `/etc/sirius-clob/ram-keys.age`)

These live **encrypted** on the SSD inside `/etc/sirius-clob/ram-keys.age` and exist **only in RAM (`tmpfs`, mode `0400`, per-service UID)** while the ThinkPad is running. Cutting power or rebooting wipes them instantly; Docker `config.v2.json` never sees them.

| Exact Secret Name | Container & UID | Why We Need It | What Happens If Stolen |
|---|---|---|---|
| **`BSC_BRIDGE_VALIDATOR_1_PK`**<br>**`BSC_BRIDGE_VALIDATOR_2_PK`**<br>**`BSC_BRIDGE_VALIDATOR_3_PK`** | `bsc-signer-1` (`1011`)<br>`bsc-signer-2` (`1012`)<br>`bsc-signer-3` (`1013`)<br>*(1 key per container; `clob-api` has 0)* | Sign EIP-712 BSC withdrawal proofs (2-of-3 threshold on-chain). Each container independently checks Sirius L1 to verify the burn exists & is finalized before signing. | **1 key stolen:** 0 loss (need 2-of-3); Safe calls `emergencyRemoveValidator()`.<br>**2+ keys stolen (host root takeover):** Loss bounded by on-chain `maxDailyWithdrawWei` until your phone Guardian taps `pause()`. |
| **`BSC_BRIDGE_RELAYER_PK`** | `clob-api` (`1004`) | **Gas-only BSC wallet** (keep small, ~`0.05–0.1 BNB`). Pays BSC gas to sweep user CREATE2 deposit addresses into the Vault and submit already-signed withdrawals. Cannot forge signatures. | Attacker can only drain the ~`0.05–0.1 BNB` gas balance. Users can still self-claim withdrawals. |
| **`SIRIUS_BRIDGE_HOT_FLOAT_PK`** | `clob-api` (`1004`) | **Capped Sirius Mainnet hot-float wallet (`X...`)** — must be a **different wallet** from the offline cold mosaic creator! Sends pre-minted `wbnb` / `wusdt` to users after their BSC deposit confirms. | Loss bounded strictly by the balance currently sitting in the hot-float wallet (capped by `SIRIUS_MAINNET_*_HOT_FLOAT_LIMIT`). |
| **`NODE1_KEYSTORE_PASS`**<br>**`NODE2_KEYSTORE_PASS`**<br>**`NODE3_KEYSTORE_PASS`** | `signer-1` (`1001`)<br>`signer-2` (`1002`)<br>`signer-3` (`1003`) | Passphrases that unlock the 3 AES-256-GCM encrypted Sirius L1 executor keystores (`/opt/sirius-clob/secrets/node{1,2,3}/validator_key.enc`). These are Sirius L1 executors, NOT BSC bridge signers. | Cannot sign BSC withdrawals or move bridge vault funds. |
| **`bsc_signer_auth_token_*`** | Auto-generated in RAM (`1004`, `1011..1013`) | Ephemeral 256-bit random token created automatically by `unlock_thinkpad_ram_keys.sh` on every boot so only `clob-api` can call `bsc-signer-1..3`. **Zero manual setup required.** | Regenerated automatically on every reboot/unlock. |

---

## 3. PUBLIC ON-CHAIN ADDRESSES & CONFIG (NOT Secret — Stored in `/etc/sirius-clob/api.env` & GitHub Variables)

These are all public blockchain addresses and IDs. Knowing them gives an attacker zero access to funds.

| Exact Config Name | Network | Why We Need It |
|---|---|---|
| **`BSC_MAINNET_VAULT_ADDRESS`** | BSC Mainnet (56) | Address of your deployed `SiriusBridgeVault` v4 contract holding 100% of locked BNB & USDT backing reserves. |
| **`BSC_MAINNET_TIMELOCK_ADDRESS`** | BSC Mainnet (56) | Address of your `BridgeTimelock` (48-hour delay, `admin = address(0)`). Enforces a 48h public warning before any cap increase or validator addition. |
| **`BSC_MAINNET_FACTORY_ADDRESS`** | BSC Mainnet (56) | Address of `DepositForwarderFactory` that computes & deploys keyless personal CREATE2 deposit addresses for users (no MetaMask needed). |
| **`BSC_MAINNET_USDT_CONTRACT`** | BSC Mainnet (56) | Official Binance-Peg BSC-USD (USDT) token contract: `0x55d398326f99059fF775485246999027B3197955`. |
| **`SIRIUS_BNB_MOSAIC_ID`**<br>**`SIRIUS_USDT_MOSAIC_ID`** | Sirius Mainnet (184) | 16-char hex IDs of your Mainnet wrapped BNB (`siriusdex.bnb` / `wbnb`) and wrapped USDT (`siriusdex.usdt` / `wusdt`) mosaics. |
| **`SIRIUS_MAINNET_BRIDGE_ADDRESS`** | Sirius Mainnet (184) | Public Sirius `X...` address where users send `wbnb`/`wusdt` with memo `BSC:0x...` to withdraw back to BSC. |
| **`SIRIUS_MAINNET_HOT_FLOAT_ADDRESS`** | Sirius Mainnet (184) | Public Sirius `X...` address of your capped hot-float wallet (used by Watchtower to compute circulating supply accurately). |
| **`age1...` Public Backup Key** | ThinkPad (`/etc/sirius-clob/backup_age_recipients.txt`) | **Encrypt-only** public half of your paper `age` key. Allows the ThinkPad to write nightly encrypted backups to R2 without ever being able to decrypt them. |

---

## 4. OPS, MONITORING & INFRASTRUCTURE TOKENS (Cannot Move Funds)

| Exact Name | Where Stored | Why We Need It |
|---|---|---|
| **`BRIDGE_TELEGRAM_BOT_TOKEN`**<br>**`BRIDGE_TELEGRAM_CHAT_ID`** | `/etc/sirius-clob/telegram.env` + GitHub Secrets | Sends instant alerts to your phone on reserve drift, Timelock events, ≥80% daily cap usage, or server downtime. |
| **`WATCHTOWER_HEARTBEAT_URL`** | GitHub Secrets (`https://hc-ping.com/...`) | Dead-man's-switch on `healthchecks.io`: alerts you if GitHub Actions External Watchtower stops running for >45 min. |
| **`BSC_MAINNET_RPC_URLS`** | `/etc/sirius-clob/api.env` + GitHub Secrets | Paid/reliable BSC Mainnet HTTPS RPC endpoints (comma-separated) so deposits, withdrawals, and Watchtower never fail on rate-limited public nodes. |
| **Cloudflare R2 API Token** | `/root/.config/rclone/rclone.conf` (ThinkPad) | Scoped **only** to bucket `sirius-clob-backups` so nightly `age`-encrypted SQLite + keystore backups upload off-site. |
| **ThinkPad SSH Ed25519 Key** | `~/.ssh/id_ed25519` on your Mac | Passwordless key-only SSH access to `sirius-server` over Tailscale (`ufw` blocks LAN port 22). |

---

## Quick Checklist Before Mainnet Launch Day
1. **5 Offline items** secured off the ThinkPad (Gnosis Safe HW wallets, Guardian phone wallet, Sirius cold mosaic creator, printed `AGE-SECRET-KEY-1...`, 5-word master passphrase).
2. **All 9 Server Hot Keys** freshly generated for Mainnet and sealed once into `/etc/sirius-clob/ram-keys.age` (`unlock_thinkpad_ram_keys.sh --seal`).
3. **All Public Addresses + 6 Mainnet Caps** set in `/etc/sirius-clob/api.env` and GitHub Variables/Secrets (see `docs/MAINNET_SWITCHOVER_CHECKLIST.md`).
4. Run `sudo bash /opt/sirius-clob/scripts/check_no_keys_on_disk.sh` → confirm **`[PASS]`**.
