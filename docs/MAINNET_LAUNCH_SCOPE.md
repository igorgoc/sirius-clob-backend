# Sirius DEX & BSC Bridge — Day-1 Mainnet Launch Scope

> **Goal:** Keep Day-1 Mainnet as small, boring, and auditable as possible — the **strict minimum number of hot keys** and features on the server while validating real bridge flows under tight caps.

---

## 1. What Is **OFF** at Day-1 Launch

To minimize hot-key exposure and operational surface area on Day 1, all of the following stay **strictly OFF** at launch:

| Feature / Component | Launch Status | Why It Is OFF at Launch |
| --- | --- | --- |
| **5-Tier Automated Market Maker (`MM-1`..`MM-5`)** | **OFF** (`0` MM hot keys on server) | Eliminates 5 extra funded Sirius hot keys from server RAM during initial capped beta. Initial order-book quotes (if any) are placed manually from an operator wallet off-server. |
| **Extra Trading Pairs / Extra Bridges (ETH, BTC, etc.)** | **OFF** | Launch scope is strictly **wBNB** and **wUSDT** (BSC ↔ Sirius) with Native L1 order books (`XPX/USDT`, `XPX/BNB`, 2-hop `BNB/USDT`). No additional tokens or bridges. |
| **Gasless / Meta-Tx XPX Sponsor** | **OFF** (`GASLESS_SPONSOR_PK` unset) | Eliminates an extra funded XPX hot key and removes gas-drain abuse vectors at launch. Users pay normal Sirius L1 network fees. |
| **Testnet Faucet** | **OFF** (removed from UI + hard-blocked on Mainnet) | Not applicable to Mainnet. |
| **In-Process BSC Validator Signing inside `clob-api`** | **OFF** (hard-blocked at Mainnet boot) | Validator keys live exclusively inside isolated `bsc-signer-1..3` containers on `bsc-signer-net`. |
| **Unbounded Caps / Open TVL** | **OFF** (`BRIDGE_MODE=single_host_capped` required) | Launch starts with tight caps (`maxDailyWithdraw` rolling 24h outflow cap + `maxTotalDeposit` net outstanding deposit TVL cap — there is no separate 24h deposit bucket; e.g., Private Solo `0.1 BNB / 40 USDT` total TVL, then Public Capped Beta `1 BNB / 500 USDT` daily withdrawal outflow cap and `2 BNB / 1,000 USDT` total deposit TVL cap) until post-launch monitoring proves clean. |

---

## 2. What Is **ON** at Day-1 Launch

1. **Isolated 2-of-3 BSC ↔ Sirius Bridge (`docker-compose.prod.yml`)**
   - `clob-api` (UID `1004`) + 3 isolated non-root `bsc-signer-1..3` containers (UIDs `1011..1013`) on dedicated `bsc-signer-net`, each verifying burns independently against a different Mainnet Sirius RPC (`arcturus`, `betelgeuse`, `aldebaran`) and enforcing `forbiddenBurnSenders` (bridge + hot-float + cold issuer).
2. **Native Sirius L1 DEX (Non-Custodial)**
   - Users sign orders directly in their browser wallet (`web-wallet-exchange`); the backend never holds user DEX funds.
3. **Zero-Key External Cloudflare Watchtower (`sirius-external-watchtower`) + Local `systemd` Heartbeat**
   - Runs every 10 minutes on Cloudflare Edge with `SIRIUS_NETWORK="mainnet"`, dedicated **`WATCHTOWER_KV_MAINNET`**, exact **`BSC_VAULT_DEPLOY_BLOCK="141876129"`**, **`ALERT_ON_RESERVE_DEFICIT="true"`** (hard-enforced), 2-of-2 full-archive BSC RPC log cross-check (NodeReal + Pocket), unmatched-withdrawal verification, governance/Timelock alerts, Telegram alerting, and dedicated `healthchecks.io` dead-man's switch — complemented by ThinkPad's local `systemd` heartbeat timer (`sirius-local-heartbeat.timer`).
4. **Encrypted Off-Server Backups & Timed Pause Drill Ready**
   - Daily `age`-encrypted SQLite backups + 1-tap `/guardian-pause.html` phone pause path.

---

## 3. Minimal Key Set at Day-1 Launch

### A. Hot Keys on the ThinkPad Server (RAM-Only `tmpfs` `/run/sirius-secrets` — **5 Private Keys Total**)

| Container (UID) | Canonical Label & Secret File | Purpose & Cap |
| --- | --- | --- |
| `clob-api` (`1004`) | **`B6`** (`bsc_bridge_relayer_pk`) | BSC gas-only wallet (`0xC022a434...`) to submit `withdraw()` & CREATE2 sweeps. Cannot sign validator quorum. |
| `clob-api` (`1004`) | **`S4`** (`sirius_bridge_hot_float_pk`) | Sirius hot float (`XCOIZWU2...`) holding **only capped float** (`HOT_FLOAT_LIMIT`) for crediting incoming BSC deposits. Blocked as a burn sender in `bsc-signer-1..3`. |
| `bsc-signer-1` (`1011`) | **`B7`** (`bsc_bridge_validator_1_pk`) | Isolated EVM Validator #1 (`0x962e...4A9`; 1 of 3; needs 2-of-3 to release from Vault). |
| `bsc-signer-2` (`1012`) | **`B8`** (`bsc_bridge_validator_2_pk`) | Isolated EVM Validator #2 (`0x87Dc...48`; 1 of 3). |
| `bsc-signer-3` (`1013`) | **`B9`** (`bsc_bridge_validator_3_pk`) | Isolated EVM Validator #3 (`0x3ffA...2A0`; 1 of 3). |

*(Plus internal container-to-container auth tokens `bsc_signer_auth_token_{api,1,2,3}` — not blockchain keys. **Zero** Market Maker keys, **zero** Gasless Sponsor keys, **zero** Sirius Mosaic Creator keys, and **zero** Admin/Guardian/Unpauser keys exist on the server.)*

### B. Offline / Hardware-Only Governance Roles (**NEVER** on the Server)

Reconciled directly against `contracts/bsc-bridge/contracts/SiriusBridgeVault.sol` (constructor lines 163–166) and `contracts/bsc-bridge/scripts/deploy.js`:

| On-Chain Role | Canonical Holder Label | What It Can Do | Delay |
| --- | --- | --- | --- |
| **Vault `DEFAULT_ADMIN_ROLE`** | `BridgeTimelock` (`0x9Fb4BabE...`, self-administered; temp deployer **`B5`** holds 0 roles & retired) | `setValidatorSet()`, `configureToken()`, `claimFees()`, `topUpBacking()`, role grants/revokes | **48h** (`172800s`) |
| **Timelock `PROPOSER_ROLE`, `EXECUTOR_ROLE`, `CANCELLER_ROLE`** | **`SAFE`** (`0x20CB499B...`, 2-of-3 owners **`B1`/`B2`/`B3`**) | Schedules, cancels, and executes delayed `DEFAULT_ADMIN_ROLE` actions on `BridgeTimelock` | **48h** to execute (`0s` to cancel) |
| **Vault `UNPAUSER_ROLE`** | **`SAFE`** (`0x20CB499B...`, same 2-of-3 Safe) | Calls `unpause()` to resume the Vault after an incident is resolved | **Immediate** (2-of-3 Safe sigs) |
| **Vault `RISK_REDUCER_ROLE`** | **`SAFE`** (`0x20CB499B...`, same 2-of-3 Safe; forbidden on Guardian) | Strictly reduce-only emergency actions: `emergencyLowerCaps()`, `emergencyDisableToken()`, and `emergencyRemoveValidator()` *(only when `validators.length >= 4`, since Mainnet `'X'` enforces a 3-validator floor!)* | **Immediate** (2-of-3 Safe sigs) |
| **Vault `GUARDIAN_ROLE`** | **`B4`** (`0x747215eA...`, dedicated Phone Guardian EOA) | Calls `pause()` ONLY via `/guardian-pause.html`. Cannot unpause, lower/raise caps, or move funds. | **Immediate** (1 tap, ~15s) |
| **Sirius Cold Mosaic Creator (`2-of-2` Multisig)** | **`S1`** (`XBXJ7IL2...`, offline 2-of-2 cosigners **`S2` + `S3`**) | Permanent owner of `wUSDT` (`1F860AF8E86E6BB0`) & `wBNB` (`29359BDADDA3F2FD`); tops up `S4` manually offline. Blocked as burn sender in `bsc-signer-1..3`. | Manual offline signing |

#### Minimum Physical Devices Needed (Offline Governance)
- **BSC Governance (Recommended `2-of-3` Safe + Phone Guardian): 4 physical devices**
  - **3 independent Safe signer keys/devices** (e.g., 2 hardware wallets + 1 cold backup hardware wallet/offline seed — so losing 1 device never bricks the Safe and 1 stolen device cannot act).
  - **1 dedicated phone** holding only `GUARDIAN_ROLE` (pause-only).
  - *(Absolute contract floor in `deploy.js` is `2-of-2` Safe + 1 Guardian = **3 devices**, but `2-of-2` has zero fault tolerance if one device fails, so **4 devices / `2-of-3` + Guardian** is the safe minimum.)*
  - **`UNPAUSER_ROLE` and `RISK_REDUCER_ROLE` require ZERO extra hardware wallets** — both live on the same Gnosis Safe address as the Timelock proposer/executor.
- **Sirius Cold Mosaic Creator:** **2 offline cosigner keys** (stored on paper / offline devices in two separate safes; separate from ThinkPad).
- **Deployer EOA:** temporary key used once during `deploy.js`; verified on-chain to hold **0 roles** after deployment.

---

## 4. When Can OFF Features Be Re-Enabled Later?

Only **after** Day-1 Mainnet runs cleanly under tight caps with zero watchtower alerts, and each addition goes through its own PR + security review (starting with moving at least 1 BSC validator signer onto a second independent machine before raising TVL caps).
