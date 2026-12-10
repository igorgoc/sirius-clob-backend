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
| **Unbounded Caps / Open TVL** | **OFF** (`BRIDGE_MODE=single_host_capped` required) | Launch starts with tight caps (e.g., `1 BNB / 500 USDT` daily cap, `5 BNB / 2,500 USDT` total deposit cap) until post-launch monitoring proves clean. |

---

## 2. What Is **ON** at Day-1 Launch

1. **Isolated 2-of-3 BSC ↔ Sirius Bridge (`docker-compose.prod.yml`)**
   - `clob-api` (UID `1004`) + 3 isolated non-root `bsc-signer-1..3` containers (UIDs `1011..1013`) on dedicated `bsc-signer-net`, each verifying burns independently against a different Mainnet Sirius RPC (`arcturus`, `betelgeuse`, `aldebaran`) and enforcing `forbiddenBurnSenders` (bridge + hot-float + cold issuer).
2. **Native Sirius L1 DEX (Non-Custodial)**
   - Users sign orders directly in their browser wallet (`web-wallet-exchange`); the backend never holds user DEX funds.
3. **Zero-Key External Cloudflare Watchtower (`sirius-external-watchtower`)**
   - Runs every 10 minutes on Cloudflare Edge with `SIRIUS_NETWORK="mainnet"`, **`ALERT_ON_RESERVE_DEFICIT="true"`** (hard-enforced), unmatched-withdrawal verification, governance/Timelock alerts, Telegram alerting, and `healthchecks.io` dead-man's switch.
4. **Encrypted Off-Server Backups & Timed Pause Drill Ready**
   - Daily `age`-encrypted SQLite backups + 1-tap `/guardian-pause.html` phone pause path.

---

## 3. Minimal Key Set at Day-1 Launch

### A. Hot Keys on the ThinkPad Server (RAM-Only `tmpfs` `/run/sirius-secrets` — **5 Private Keys Total**)

| Container (UID) | Key Secret File | Purpose & Cap |
| --- | --- | --- |
| `clob-api` (`1004`) | `bsc_bridge_relayer_pk` | BSC gas-only wallet (~$30–$50 BNB) to submit `withdraw()` & CREATE2 sweeps. Cannot sign validator quorum. |
| `clob-api` (`1004`) | `sirius_bridge_hot_float_pk` | Sirius hot float holding **only capped float** (`HOT_FLOAT_LIMIT`) for crediting incoming BSC deposits. Blocked as a burn sender in `bsc-signer-1..3`. |
| `bsc-signer-1` (`1011`) | `bsc_bridge_validator_1_pk` | Isolated EVM Validator #1 (1 of 3; needs 2-of-3 to release from Vault). |
| `bsc-signer-2` (`1012`) | `bsc_bridge_validator_2_pk` | Isolated EVM Validator #2 (1 of 3). |
| `bsc-signer-3` (`1013`) | `bsc_bridge_validator_3_pk` | Isolated EVM Validator #3 (1 of 3). |

*(Plus internal container-to-container auth tokens `bsc_signer_auth_token_{api,1,2,3}` — not blockchain keys. **Zero** Market Maker keys, **zero** Gasless Sponsor keys, **zero** Sirius Mosaic Creator keys, and **zero** Admin/Guardian/Unpauser keys exist on the server.)*

### B. Offline / Hardware-Only Keys (**NEVER** on the Server)

| Role | Custody | Purpose |
| --- | --- | --- |
| **Vault Admin (`2-of-3` Gnosis Safe + 48h Timelock)** | Hardware wallets / offline | Slow governance (caps, fees, validator rotation after 48h public delay). |
| **Guardian (`PAUSER_ROLE`)** | Dedicated phone/hardware wallet | Instant 1-tap emergency Vault pause (`/guardian-pause.html`). Cannot unpause or move funds. |
| **Unpauser (`UNPAUSER_ROLE`)** | Separate offline hardware wallet | Resumes Vault after incident investigation (separate from Guardian). |
| **Risk Reducer (`RISK_REDUCER_ROLE`)** | Hardware wallet | Reduce-only emergency cap lowering / token disable / validator removal. |
| **Sirius Cold Mosaic Creator (`2-of-2` Multisig)** | 2 offline devices/paper backups | Holds unissued wBNB/wUSDT cold supply; tops up hot float manually. Blocked as a burn sender in `bsc-signer-1..3`. |

---

## 4. When Can OFF Features Be Re-Enabled Later?

Only **after** Day-1 Mainnet runs cleanly under tight caps with zero watchtower alerts, and each addition goes through its own PR + security review (starting with moving at least 1 BSC validator signer onto a second independent machine before raising TVL caps).
