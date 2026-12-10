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
| Role / Key | Where It Lives | Capabilities |
| :--- | :--- | :--- |
| **Multisig Admin (`Safe`)** | Offline hardware signers (NEVER on VPS) | Proposes/executes Timelock calls (48h delay on Mainnet); holds `UNPAUSER_ROLE` (instant unpause) and `RISK_REDUCER_ROLE` (instant cap lowering, token disable, validator removal down to floor). |
| **Guardian (`GUARDIAN_ROLE`)** | Offline hardware / mobile wallet (NEVER on VPS) | Can **only** call `SiriusBridgeVault.pause()`. |
| **BSC Bridge Validator Keys (`bsc-signer-1..3`)** | RAM-only `tmpfs` Docker secrets (`1011..1013`, `0400`) — 1 key per isolated container (`clob-api` holds 0 validator keys) | Independently verify Sirius L1 burn finality/memo/amount and sign EIP-712 BSC withdrawal proofs. |
| **Sirius L1 Executor Keystores (`signer-1..3`)** | Encrypted AES-256-GCM + scrypt keystores (`validator_key.enc`) in `signer-1..3` containers | Sirius L1 gRPC/WASM executors (not BSC EVM bridge signers). |
| **Relayer EOA (`BSC_BRIDGE_RELAYER_PK`)** | Hot gas-only wallet on VPS | Submits already-signed withdrawals and sweeps CREATE2 deposit forwarders. Cannot forge signatures. |
| **Sirius Hot-Float Wallet (`SIRIUS_BRIDGE_HOT_FLOAT_PK`)** | Capped hot wallet on VPS (distinct from offline mosaic creator/mint key) | Sends pre-minted wBNB/wUSDT to depositors up to the hot-float cap. |
| **Sirius Mosaic Creator / Mint Key** | Cold offline storage (NEVER on VPS) | Mints/replenishes hot-float inventory manually. |

### Operator Caps (Mainnet — Required at Boot)
Mainnet refuses to start unless `BRIDGE_MODE=single_host_capped` and all caps below are explicitly set:
- **Daily outflow cap** (`BSC_MAINNET_BNB_MAX_DAILY` / `BSC_MAINNET_USDT_MAX_DAILY`): `[FILL IN]`
- **Total deposit cap per token** (`BSC_MAINNET_BNB_MAX_TOTAL_DEPOSIT` / `BSC_MAINNET_USDT_MAX_TOTAL_DEPOSIT`): `[FILL IN]`
- **Sirius hot-float limit** (`SIRIUS_MAINNET_BNB_HOT_FLOAT_LIMIT` / `SIRIUS_MAINNET_USDT_HOT_FLOAT_LIMIT`): `[FILL IN]`

### Emergency Pause Procedure
1. The **external zero-key Watchtower** ([scripts/external_watchtower.js](scripts/external_watchtower.js), running outside the VPS via `.github/workflows/external-watchtower.yml`) alerts Telegram on VPS downtime, reserve vs Sirius supply drift, Timelock scheduling, Vault config/validator changes, or daily outflow reaching ≥80% of cap.
2. On any critical alert, the operator opens the **offline Guardian hardware/phone wallet** and calls `SiriusBridgeVault.pause()` on BSC.
3. If a single validator key is compromised, the Safe multisig (`RISK_REDUCER_ROLE`) can call `emergencyRemoveValidator(addr)` or `emergencyLowerCaps(...)` immediately without waiting 48 hours.
4. After investigation and remediation, the Safe multisig (`UNPAUSER_ROLE`) calls `unpause()` directly.

### Upgrade Path (No Contract Redeployment Required)
The deployed `SiriusBridgeVault` already verifies 3-of-5 EIP-712 signatures on-chain. To upgrade later from single-host beta to independent multi-host signers, spin up 5 remote signer hosts, schedule `setValidatorSet([newV1..newV5], 3)` through the 48-hour `BridgeTimelock`, and switch the backend to remote quorum mode. See [docs/REMOTE_SIGNER_DESIGN_NOTE.md](docs/REMOTE_SIGNER_DESIGN_NOTE.md).

## Local Development & Tests
```bash
# Backend test suite (self-contained)
npm test

# Smart contract tests (Hardhat)
cd contracts/bsc-bridge
npm ci
npx hardhat test

# Local Timelock governance dry-run rehearsal
npm run dry-run:timelock
```
