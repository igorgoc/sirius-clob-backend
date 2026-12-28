# Sirius L1 Exchange & BSC Bridge Backend

Backend API, relayer, matching engine, and BSC bridge smart contracts for the Sirius L1 Central Limit Order Book (CLOB) exchange and BSC <-> Sirius bridge.

## Supported Networks
- **Sirius Testnet 2 (Network ID `168`, `V...` addresses)** <-> **BSC Testnet (Chain ID `97`)**
- **Sirius Mainnet (Network ID `184`, `X...` addresses)** <-> **BSC Mainnet (Chain ID `56`)**

## Honest Trust Model (Single-Operator Capped Beta)
Production runs on a **single dedicated Ubuntu 24.04 x86_64 server** (`BRIDGE_MODE=single_host_capped`, see [docker-compose.prod.yml](docker-compose.prod.yml) and [docs/SERVER_HARDENING.md](docs/SERVER_HARDENING.md)).

- **This is an operator-run single-host capped beta, NOT a multi-host decentralized protocol.**
- **Local BSC Signer Separation:** The 3 BSC EVM validator keys live in 3 isolated non-root containers (`bsc-signer-1..3`, UIDs `1011..1013`, 1 key each) that independently query Sirius L1 to verify burn finality, recipient memo, amount, and fee before signing. `clob-api` (UID `1004`) holds **zero** BSC EVM validator keys, so a compromise of `clob-api` cannot forge BSC withdrawals. (`signer-1..3` remain Sirius L1 gRPC/WASM executors.)
- Because all containers still share one host kernel, safety against host compromise is enforced through **strict on-chain caps** (`maxSingleWithdrawWei`, `maxDailyWithdrawWei`, `maxTotalDepositWei`), **offline governance & guardian key separation**, a **48-hour on-chain Timelock** (`BridgeTimelock`), and **external zero-key monitoring**.
- See [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md) and [docs/LOCAL_BSC_SIGNER_SEPARATION_DESIGN.md](docs/LOCAL_BSC_SIGNER_SEPARATION_DESIGN.md).

### Who Holds Which Key
| Role / Key | Canonical Label | Where It Lives | Capabilities |
| :--- | :--- | :--- | :--- |
| **2-of-3 Gnosis Safe (`0x20CB499B...`)** | **`SAFE`** (`B1`/`B2`/`B3`) | Offline signers (NEVER on VPS) | Proposes/executes Timelock calls (48h delay on Mainnet); holds `UNPAUSER_ROLE` (instant unpause) and `RISK_REDUCER_ROLE` (instant cap lowering, token disable, validator removal when `validators.length >= 4`). |
| **Phone Guardian (`0x747215eA...`)** | **`B4`** (`GUARDIAN_ROLE`) | Offline phone / hardware wallet (NEVER on VPS) | Can **only** call `SiriusBridgeVault.pause()`. |
| **BSC Bridge Validator Keys (`bsc-signer-1..3`)** | **`B7`, `B8`, `B9`** | RAM-only `tmpfs` Docker secrets (`1011..1013`, `0400`) — 1 key per isolated container (`clob-api` holds 0 validator keys) | Independently verify Sirius L1 burn finality/memo/amount and sign 2-of-3 EIP-712 BSC withdrawal proofs. |
| **Relayer EOA (`0xC022a434...`)** | **`B6`** (`BSC_BRIDGE_RELAYER_PK`) | RAM-only `tmpfs` on VPS (gas-only) | Submits already-signed withdrawals and sweeps CREATE2 deposit forwarders. Cannot forge signatures. |
| **Sirius Hot-Float Wallet (`XCOIZWU2...`)** | **`S4`** (`SIRIUS_BRIDGE_HOT_FLOAT_PK`) | RAM-only `tmpfs` on VPS (distinct from offline cold issuer `S1`) | Sends pre-minted `wBNB`/`wUSDT` to depositors up to the hot-float cap. |
| **Sirius Cold Mosaic Creator & Burn Vault (`XBXJ7IL2...`)** | **`S1`** (`S2`+`S3` 2-of-2 multisig) | Offline 2-of-2 Sirius multisig (NEVER on VPS) | Permanent owner of `wUSDT` (`1F860AF8E86E6BB0`) & `wBNB` (`29359BDADDA3F2FD`); manually refills `S4` offline. |

### Operator Caps (Mainnet — Required at Boot)
Mainnet refuses to start unless `BRIDGE_MODE=single_host_capped` and all caps below are explicitly set (Day-1 Private Solo Phase deployed values at block `141876129`):
- **Single-withdrawal cap** (`BSC_MAINNET_BNB_MAX_SINGLE` / `BSC_MAINNET_USDT_MAX_SINGLE`): **`0.05 BNB`** / **`20 USDT`**
- **Daily outflow cap** (`BSC_MAINNET_BNB_MAX_DAILY` / `BSC_MAINNET_USDT_MAX_DAILY`): **`0.1 BNB`** / **`40 USDT`**
- **Total deposit cap per token** (`BSC_MAINNET_BNB_MAX_TOTAL_DEPOSIT` / `BSC_MAINNET_USDT_MAX_TOTAL_DEPOSIT`): **`0.1 BNB`** / **`40 USDT`**
- **Sirius hot-float limit** (`SIRIUS_MAINNET_BNB_HOT_FLOAT_LIMIT` / `SIRIUS_MAINNET_USDT_HOT_FLOAT_LIMIT`): **`0.15 BNB`** / **`60 USDT`**

### Emergency Pause Procedure
1. The **primary external zero-key Cloudflare Edge Watchtower** (`cloudflare-watchtower/`, backed by durable `WATCHTOWER_KV_MAINNET` + `healthchecks.io` dead-man's switch, running every 10 min outside the VPS) plus the local ThinkPad `systemd` heartbeat (`scripts/thinkpad_local_heartbeat.sh`) alert Telegram/email on downtime, reserve vs Sirius supply drift, unmatched withdrawals, Timelock scheduling, or Vault governance events.
2. On any critical alert, the operator opens the **offline Phone Guardian wallet (`B4`)** and calls `SiriusBridgeVault.pause()` on BSC (`0xBE370b017659058f83b2Ccf36C7980e086AF65a6`).
3. If a validator key is compromised:
   - On the live **2-of-3 (`B7–B9`)** Mainnet Vault, `SiriusBridgeVault.sol` enforces a minimum of 3 validators on Mainnet (`'X'`), so `emergencyRemoveValidator()` applies once upgraded to **4+ validators** (e.g. 3-of-5). With 3 validators, immediately stop the compromised signer container (or lock RAM secrets), pause via `B4` if needed, lower caps via `SAFE` (`RISK_REDUCER_ROLE`), and schedule `setValidatorSet(...)` through the 48h `BridgeTimelock`.
4. After investigation and remediation, **`SAFE`** (`UNPAUSER_ROLE`) calls `unpause()` directly.

### Upgrade Path (No Contract Redeployment Required)
The deployed `SiriusBridgeVault` (`0xBE370b017659058f83b2Ccf36C7980e086AF65a6`, verified `exact_match` on Sourcify) currently runs **2-of-3 (`B7–B9`)** and natively supports upgrading up to **3-of-5** (or any M-of-N up to 15) with zero contract redeployment. Before raising caps past Private Solo limits, distribute signers across independent hosts and schedule `setValidatorSet([newV1..newV5], 3)` through the 48-hour `BridgeTimelock` (`0x9Fb4BabE1B3D03a556c425936046D3e485634f3c`). See [docs/REMOTE_SIGNER_DESIGN_NOTE.md](docs/REMOTE_SIGNER_DESIGN_NOTE.md).

## Local Development & Tests
```bash
# Full backend regression suite (11 suites, self-contained)
npm test

# Cloudflare External Watchtower suite (27 tests)
node cloudflare-watchtower/test.mjs

# Standalone Zero-Blind-Signing DEX SDK suite (13 tests)
node --test sdk/test_sdk.js

# Smart contract tests (Hardhat + Foundry)
cd contracts/bsc-bridge
npm ci
npx hardhat test
forge test

# Local Timelock governance dry-run rehearsal
npm run dry-run:timelock
```
