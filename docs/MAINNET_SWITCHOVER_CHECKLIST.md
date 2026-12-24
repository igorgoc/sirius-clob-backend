# Sirius DEX & BSC Bridge — Mainnet Switchover Checklist

> **Last Updated:** 2026-12-17 (`rc-7`)
> Single source of truth showing **(A) what is already completed & verified on Testnet** and **(B) every single secret, variable, contract, domain, and config that MUST change when moving to Mainnet**.

---

## A. Completed & Verified on Testnet (Done)

- [x] **Codebase & Automated Security:** `main` CI green (`backend-tests` 118/118, `bridge-contracts` Hardhat 28/28, `solidity-security` Foundry fuzz/8,192 invariants + Slither `--fail-medium`).
- [x] **ThinkPad (`sirius-server`) Hardening:** Ubuntu 24.04, static LAN IP, Tailscale-only SSH (`ufw`), `fail2ban`, unattended-upgrades, lid-close sleep disabled, dual battery 75–80% cap, ~7–11W power draw.
- [x] **RAM-Only Secrets (`Option B`) & Reboot Safety:** All hot keys delivered via Docker Compose `secrets:` from `/run/sirius-secrets` (`tmpfs`, UIDs `1001..1004` + `1011..1013` for isolated BSC signers, mode `0400`), `restart: "no"`, `check_no_keys_on_disk.sh` `[PASS]`, real reboot-and-unlock verified.
- [x] **Safe Deploy Updater:** `scripts/update_sirius.sh` (shows commit list + changed files, requires `"yes"`, saves `:rollback` image, verifies health & zero keys on disk).
- [x] **Live 2-of-3 Testnet Bridge Verified:** Vault v4 (`0x1602...60f3`) rotated to 2-of-3 via 300s `BridgeTimelock` (`0x8D06...9a0`), all 3 Testnet hot keys rotated, live deposits (`BSC -> Sirius`) and 2-of-3 withdrawals (`Sirius -> BSC`) verified end-to-end.
- [x] **On-Chain Sirius Testnet 2 Mosaic Aliases:** `3CC1D3CE7447B6F9` → `wbnb`, `4430AEFEF7E15D0C` → `wusdt`.
- [x] **Phone Guardian 1-Tap Pause Drill:** `/guardian-pause.html` deployed on Cloudflare Workers, verified live `paused() == true` from phone MetaMask (`0xc2be...5b83`), unpaused cleanly.
- [x] **External Monitoring Active:**
  - UptimeRobot HTTP monitor on `https://sirius-server.tail4843ae.ts.net/api/clob/health` (Green)
  - healthchecks.io dead-man's-switch (30m period / 15m grace, Green)
  - GitHub Actions External Watchtower (`external-watchtower.yml`) running every 10m (Green)
  - Live Telegram alerts verified
- [x] **Nightly Encrypted R2 Backups:** `age v1.4.0` public-key encrypted uploads to `r2:sirius-clob-backups` (private `AGE-SECRET-KEY-1...` printed offline).

### Remaining Before Mainnet Launch
- [ ] **6C — Paper `age` Key Backup Restore Drill** (`scripts/verify_latest_r2_backup.sh` on Mac using printed paper key)
- [ ] **5-Day Testnet Soak** (Days 1–5: 2026-12-09 → 2026-12-14, 5-min daily check + zero crashes/stuck txs)
- [x] **Isolated Local BSC EVM Signers (`bsc-signer-1..3`, mandatory fail-closed on Mainnet):** Implemented and verified on Testnet2 soak (`clob-api` holds ZERO validator keys; each signer verifies Sirius L1 finality via strict-majority multi-RPC consensus).
- [ ] **Final Clean Pre-Mainnet Repo (`S-1`):** Fresh Mainnet git repo free of legacy Testnet cluster key history + external human audit before raising Mainnet caps.

---

## B. Everything That MUST Change When Moving to Mainnet

### 1. Offline Wallets & On-Chain Governance (New for Mainnet — NEVER Reuse Testnet Keys)
| Item | Testnet Value | Mainnet Action Required |
|---|---|---|
| **BSC Mainnet Gnosis Safe (`admin` / `UNPAUSER` / `RISK_REDUCER`)** | Throwaway `~/.sirius-testnet-rehearsal.key` | Create a **2-of-3 hardware wallet Gnosis Safe** on BSC Mainnet (`https://app.safe.global`, chain 56). Never store keys on ThinkPad. |
| **Phone / Hardware Guardian (`GUARDIAN_ROLE`)** | `0xc2be...5b83` (BSC Testnet) | Use a dedicated Guardian wallet funded with ~`0.02 BNB` on **BSC Mainnet** (chain 56). Never store key on ThinkPad. |
| **BSC Mainnet Vault v4 + 48h Timelock + ForwarderFactory** | `0x1602...60f3` / `0x8D06...9a0` (300s) | Deploy fresh on **BSC Mainnet (chain 56)** with `siriusAddressPrefix = 'X'`, **48h Timelock (`172800s`)**, `admin = address(0)` on Timelock, and **>= 3 validators / threshold >= 2** (3-of-5 or 2-of-3). Verify contracts on **BscScan Mainnet**. |
| **Sirius Mainnet Mosaics & Namespaces (2-of-2 Multisig)** | `3CC1D3CE7447B6F9` (`wbnb`), `4430AEFEF7E15D0C` (`wusdt`) | Create fresh **Sirius Mainnet** mosaics (`X...` cold creator wallet, kept **OFFLINE**), then **convert the Cold Creator account into a Sirius Native 2-of-2 Multisig** (2 separate offline cosigner keys stored in separate safe places) so no single paper or device key can ever mint wrapped tokens! Register root namespace `siriusdex` (~9,620 XPX/yr, renew **once a year**) + link `siriusdex.bnb` & `siriusdex.usdt` (or `wbnb`/`wusdt`). |

### 2. Server Secrets on ThinkPad (`/etc/sirius-clob/ram-keys.age` — Re-Seal With Brand-New Mainnet Keys!)
Re-run `sudo bash /opt/sirius-clob/scripts/unlock_thinkpad_ram_keys.sh --seal` with **ALL NEW Mainnet keys** (NEVER reuse Testnet keys!) and a strong **5+ random word** master passphrase:
- [ ] `BSC_BRIDGE_RELAYER_PK` → **NEW** BSC Mainnet gas-only EOA (fund with small gas float, e.g. `0.05–0.1 BNB`)
- [ ] `SIRIUS_BRIDGE_HOT_FLOAT_PK` → **NEW** Sirius Mainnet capped hot-float wallet (`X...`, **must NOT** be the cold mosaic creator/minter!)
- [ ] `BSC_BRIDGE_VALIDATOR_1_PK`, `2_PK`, `3_PK` → **NEW** Mainnet EVM validator keys matching the deployed Mainnet Vault
- [ ] `NODE1_KEYSTORE_PASS`, `NODE2_KEYSTORE_PASS`, `NODE3_KEYSTORE_PASS` → passphrases for **NEW** Mainnet encrypted keystores in `/opt/sirius-clob/secrets/node{1,2,3}/validator_key.enc` (generated with `networkType = 184`)
- [ ] *(Optional — OFF at Day-1 launch)* Automated MM ladder (`scripts/native_l1_market_maker.js --ladder`) stays OFF at launch; if enabled later, pass a RAM-only `SIRIUS_L1_MM_LADDER_KEYS_FILE` mounted outside git.

### 3. ThinkPad Non-Secret Config (`/etc/sirius-clob/api.env`) & Compose File
- [ ] Switch from `docker-compose.testnet-2of3-soak.yml` → **`docker-compose.prod.yml`** (`SIRIUS_NETWORK=mainnet`, `BRIDGE_MODE=single_host_capped`).
- [ ] Create `/etc/sirius-clob/api.env` (ZERO `*_PK` lines!) containing:
  - `SIRIUS_NETWORK=mainnet`
  - `BRIDGE_MODE=single_host_capped`
  - `BSC_MAINNET_BRIDGE_ENABLED=true` *(REQUIRED on Day 0 — server fails closed if Vault+Factory are set without this!)*
  - `BSC_BRIDGE_THRESHOLD=2` *(must match deployed Vault threshold, e.g. `2` for 2-of-3 `bsc-signer-1..3`)*
  - `BRIDGE_WATCHTOWER_AUTO_PAUSE=true` *(MUST be `true` on Mainnet — never `false`!)*
  - `TRUST_CLOUDFLARE_PROXY=false` *(flip to `true` ONLY after switching to Cloudflare Tunnel!)*
  - `BSC_MAINNET_RPC_URLS=<paid/dedicated BSC Mainnet HTTPS RPCs>`
  - `BSC_MAINNET_VAULT_ADDRESS=<new Mainnet Vault>`
  - `BSC_MAINNET_FACTORY_ADDRESS=<new Mainnet Factory>`
  - `BSC_MAINNET_TIMELOCK_ADDRESS=<new Mainnet Timelock>`
  - `SIRIUS_BNB_MOSAIC_ID=<new Mainnet wBNB mosaic>`
  - `SIRIUS_USDT_MOSAIC_ID=<new Mainnet wUSDT mosaic>`
  - `SIRIUS_MAINNET_BRIDGE_ADDRESS=<Sirius Mainnet burn address>`
  - `SIRIUS_MAINNET_HOT_FLOAT_ADDRESS=<Sirius Mainnet hot-float address>`
  - `SIRIUS_MAINNET_COLD_ISSUER_ADDRESS=<Sirius Mainnet cold mosaic creator address>`
  - **Required Mainnet Caps (server refuses to boot if unset):**
    - `BSC_MAINNET_BNB_MAX_SINGLE` & `BSC_MAINNET_USDT_MAX_SINGLE` *(must match Vault contract single caps, e.g. `0.25` BNB / `100` USDT)*
    - `BSC_MAINNET_BNB_MAX_DAILY` & `BSC_MAINNET_USDT_MAX_DAILY`
    - `BSC_MAINNET_BNB_MAX_TOTAL_DEPOSIT` & `BSC_MAINNET_USDT_MAX_TOTAL_DEPOSIT`
    - `SIRIUS_MAINNET_BNB_HOT_FLOAT_LIMIT` & `SIRIUS_MAINNET_USDT_HOT_FLOAT_LIMIT`
  - **Optional DEX Taker UI Fee (Day-1 default is `0%`):**
    - Leave `L1_EXCHANGE_UI_FEE_BPS=0` and `SIRIUS_FEE_COLLECTOR_ADDRESS` unset for `0%` trading fees at launch (Mainnet has **no** default fee collector — the Testnet fee key is never reused).
    - If enabling taker fees (`L1_EXCHANGE_UI_FEE_BPS=25`), generate a **fresh offline** Sirius Mainnet `X...` wallet and set **BOTH** `SIRIUS_FEE_COLLECTOR_ADDRESS` here AND `VITE_MAINNET_FEE_COLLECTOR_ADDRESS` in Cloudflare Workers (the web wallet fails closed and rejects any `TRANSFER_UI_FEE` unless pinned).
  - Telegram bot token & chat ID (or keep in `/etc/sirius-clob/telegram.env`).

### 4. GitHub Repository Variables & Secrets (`sirius-clob-backend` → Settings → Secrets and variables → Actions)
| Tab | Name | Testnet Value | Change To for Mainnet |
|---|---|---|---|
| **Variables** | `SIRIUS_NETWORK` | `testnet2` | **`mainnet`** |
| **Variables** | `WATCHTOWER_API_BASE_URL` | `https://sirius-server.tail4843ae.ts.net` | **`https://api.siriusdex.com`** *(your Cloudflare Tunnel domain)* |
| **Variables** | `BSC_MAINNET_VAULT_ADDRESS` | *(unset)* | **`<new Mainnet Vault 0x...>`** |
| **Variables** | `BSC_MAINNET_TIMELOCK_ADDRESS` | *(unset)* | **`<new Mainnet Timelock 0x...>`** |
| **Variables** | `SIRIUS_USDT_MOSAIC_ID` | *(unset)* | **`<new Mainnet wUSDT 16-hex mosaic>`** |
| **Variables** | `SIRIUS_BNB_MOSAIC_ID` | *(unset)* | **`<new Mainnet wBNB 16-hex mosaic>`** |
| **Variables** | `SIRIUS_MAINNET_BRIDGE_ADDRESS` | *(unset)* | **`<Sirius Mainnet bridge X... address>`** |
| **Variables** | `SIRIUS_MAINNET_HOT_FLOAT_ADDRESS` | *(unset)* | **`<Sirius Mainnet hot-float X... address>`** |
| **Variables** | `SIRIUS_MAINNET_COLD_ISSUER_ADDRESS` | *(unset)* | **`<Sirius Mainnet cold-issuer X... address>`** |
| **Secrets** | `BSC_MAINNET_RPC_URLS` | *(unset)* | **`<paid/reliable BSC Mainnet HTTPS RPC URLs>`** |
| **Secrets** | `WATCHTOWER_HEARTBEAT_URL` | `https://hc-ping.com/...` | *(Keep same or create a dedicated Mainnet check)* |
| **Secrets** | `BRIDGE_TELEGRAM_BOT_TOKEN` & `CHAT_ID` | *(already set)* | *(Keep same — already tested!)* |

### 5. Domain, Tunnel, Web Wallet UI & UptimeRobot
- [ ] Register custom domain (e.g. `siriusdex.com`) on **Cloudflare Registrar**.
- [ ] Switch from Tailscale Funnel (`sirius-server.tail4843ae.ts.net`) to **Cloudflare Tunnel (`cloudflared`)** (`https://api.siriusdex.com` → `http://127.0.0.1:8088`) following `docs/TUNNEL_SWITCH_CHECKLIST.md`.
- [ ] Update **`web-wallet-exchange` build-time Mainnet pins** (Cloudflare Workers Builds → Environment Variables, ALL 6 REQUIRED — Mainnet fails closed without them!):
  - `VITE_CLOB_MAINNET_API_URL=https://api.siriusdex.com` *(Vite build automatically injects its `https://` and `wss://` origins into `dist/_headers` CSP `connect-src`!)*
  - `VITE_BSC_MAINNET_VAULT_ADDRESS=<new Mainnet Vault 0x...>` *(Vite build automatically injects this into `dist/guardian-pause.js` `NETWORKS['56'].defaultVault`!)*
  - `VITE_BSC_MAINNET_FACTORY_ADDRESS=<new Mainnet Factory 0x...>`
  - `VITE_SIRIUS_MAINNET_BRIDGE_ADDRESS=<Sirius Mainnet bridge X... address>`
  - `VITE_SIRIUS_MAINNET_USDT_MOSAIC_ID=<new Mainnet wUSDT 16-hex mosaic>`
  - `VITE_SIRIUS_MAINNET_BNB_MOSAIC_ID=<new Mainnet wBNB 16-hex mosaic>`
  - *(Optional — REQUIRED ONLY if enabling `L1_EXCHANGE_UI_FEE_BPS > 0` on backend)* `VITE_MAINNET_FEE_COLLECTOR_ADDRESS=<fresh offline Sirius Mainnet X... address>` *(must match `SIRIUS_FEE_COLLECTOR_ADDRESS` in `/etc/sirius-clob/api.env`; if unset, frontend fails closed on any `TRANSFER_UI_FEE` instruction while 0%-fee trades work normally).*
  - Also update `public/guardian-pause.html` default `<select>` to **BSC Mainnet (56)** once live.
- [ ] Update **UptimeRobot** monitor URL from `https://sirius-server.tail4843ae.ts.net/api/clob/health` → **`https://api.siriusdex.com/api/clob/health`**.
- [ ] Update **Cloudflare External Watchtower (`sirius-external-watchtower` Worker)** in `cloudflare-watchtower/wrangler.toml` + `npx wrangler deploy` (keeping `WATCHTOWER_KV` bound & all 3 Secrets encrypted): switch `SIRIUS_NETWORK=mainnet`, `WATCHTOWER_API_BASE_URL=https://api.siriusdex.com`, Mainnet `BSC_RPC_URLS` / `BSC_VAULT_ADDRESS` / `BSC_TIMELOCK_ADDRESS` / `BSC_USDT_ADDRESS`, Mainnet `SIRIUS_RPC_URLS` / `SIRIUS_BRIDGE_ADDRESS` / **`SIRIUS_HOT_FLOAT_ADDRESS`** / **`SIRIUS_COLD_ISSUER_ADDRESS`** / `SIRIUS_BNB_MOSAIC_ID` / `SIRIUS_USDT_MOSAIC_ID` (plus optional pinned `SIRIUS_*_PUBLIC_KEY`), and `ALERT_ON_RESERVE_DEFICIT=true`.
- [ ] Update nightly backup script (`SQLITE_DB=/opt/sirius-clob/data/sqlite/clob_state.db`, `SECRETS_DIR=/opt/sirius-clob/secrets`) and run one `verify_latest_r2_backup.sh` drill after Mainnet Day 1.
- [ ] Confirm `/etc/sirius-clob/api.env` sets canonical decimal caps (e.g. `0.25`, `1`, `100` — never `.25`, `1e0`, or commas), `BSC_BRIDGE_THRESHOLD=2`, and (if enabling Instant-BFT executor settlements) `SIRIUS_VAULT_PUBLIC_KEY=<64-hex Vault public key>` (propagated automatically to `signer-1..3` by `update_sirius.sh` / `unlock_thinkpad_ram_keys.sh`).
- [ ] Perform **$10–$20 Mainnet smoke test** (1 small deposit + 1 small withdrawal + 1 Guardian pause/unpause check) before announcing Capped Beta.

### 6. Day-1 Order Book Liquidity (5-Tier Market Maker Ladder)
Because Sirius Native L1 (`catapult.plugins.exchange`) allows **1 Buy + 1 Sell per pair per account**, Day-1 liquidity is split across **5 dedicated Sirius Mainnet sub-accounts (`MM-1`..`MM-5`)** managed automatically by `scripts/native_l1_market_maker.js --ladder`:

| Tier | Sub-Account | Half-Spread from Fair Price | Order Size Share | Deadband (0 gas inside) | BFT Collar Cap |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **1** | `MM-1` | `±0.8%` | 15% | `±1.5%` | `±3.0%` |
| **2** | `MM-2` | `±1.5%` | 20% | `±1.5%` | `±3.0%` |
| **3** | `MM-3` | `±2.4%` | 20% | `±1.8%` | `±3.0%` |
| **4** | `MM-4` | `±3.4%` | 22% | `±2.0%` | `±3.9%` |
| **5** | `MM-5` | `±4.5%` | 23% | `±2.2%` | `±5.0%` *(F-10 hard max)* |

- [ ] Generate **5 fresh Sirius Mainnet (`X...`) wallets** (`MM-1`..`MM-5`) and seal their private keys into RAM-only `SIRIUS_L1_MM_LADDER_KEYS_FILE`.
- [ ] Fund each of `MM-1`..`MM-5` with its Day-1 inventory share of **XPX**, **wUSDT**, and **wBNB** (plus ~20 XPX each for gas).
- [ ] Run a dry-run check (`node scripts/native_l1_market_maker.js --ladder --dry-run`) to confirm all 20 quotes (5 tiers × 2 pairs × 2 sides) pass the 2-of-3 BFT Price Collar before enabling live quoting.
