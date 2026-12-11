# Sirius DEX & BSC Bridge — Post-Soak Backlog (Frozen During `rc-1` Soak)

> **Purpose:** Everything known that we deliberately **did NOT change** during the 14-day `rc-1` soak freeze (starting `2026-12-11` on backend `7c9107d` / frontend `a79f9b3`).
>
> **Freeze Rule:** Items here stay untouched during the soak unless explicitly promoted to a High-severity fund-safety hotfix (`rc-1.1` / `rc-2`), which resets the 14-day clock to Day 1.

---

## 1. Runtime / Protocol Items Discovered or Deferred

| # | Severity | Area | Description & Why Deferred / Action After Soak |
| --- | --- | --- | --- |
| **B-1** | **HIGH (Fund Liveness — Review for `rc-1.1`!)** | `dashboard/bsc_bridge_quorum.js:1488-1505` | **Expired-deadline withdrawal re-sign hits `Backward bridge transfer transition rejected: QUORUM_SIGNED -> BURNED`.** Discovered live on Day 1 while diagnosing `OUT:AA57F33B...` (10 USDT). When a `QUORUM_SIGNED` withdrawal's 1-hour EIP-712 deadline expires (e.g., Vault paused >1h, cap full >1h, or 0 reserve), Worker 3 falls through to re-sign, but line 1488 unconditionally calls `upsertBridgeTransfer({ status: 'BURNED' })`, which `clob_db.js` rejects because `QUORUM_SIGNED > BURNED`. Fix: skip the `BURNED` upsert when `existing?.status === 'QUORUM_SIGNED'` (go straight to `signWithdrawalQuorum` and overwrite `proof_json` while keeping `status: 'QUORUM_SIGNED'`). **Must fix before Mainnet** (decide with Claude whether to cut `rc-1.1` now or right after soak). |
| **B-2** | **MEDIUM** | `docker-compose.*.yml` / `clob-api` env | **`telegramAlertsEnabled: false` inside `clob-api` relayer.** Observed live in `GET /api/bridge/relayer/status` on ThinkPad (the external Cloudflare Watchtower *does* have Telegram secrets and alerts independently, so external alerting works, but in-process relayer alerts like `HOT-FLOAT CAP EXCEEDED` / `STUCK DEPOSIT` won't send until `telegram.env` is wired into `clob-api` `env_file`). Wire before Mainnet. |
| **B-3** | **MEDIUM** | `dashboard/clob_db.js`, `scripts/update_sirius.sh` | **Add `FAILED_PERMANENT` to terminal-status sets.** Currently terminal checks treat `COMPLETED`, `FAILED`, and `REFUNDED` as terminal; adding an explicit `FAILED_PERMANENT` terminal status avoids misclassifying permanently unrecoverable/invalid rows as eternally in-flight. |
| **B-4** | **MEDIUM** | `dashboard/deposit_indexer.js`, `dashboard/clob_api.js` | **Delete dead legacy off-chain custodial CLOB code before Mainnet.** Disconnected by default (`ENABLE_LEGACY_CLOB=false`) and hard-blocked on Mainnet (`410 Gone`), but leaving dead files confuses external auditors (e.g., Hunt #3 Pass 2 spent all its High/Medium findings on dead `deposit_indexer.js` / `creditVerifiedDeposit`). Remove cleanly post-soak. |
| **B-5** | **LOW** | `contracts/bsc-bridge/contracts/SiriusBridgeVault.sol` | **Add inline Slither justifications (`// slither-disable-next-line ...`) & optional on-chain `abiVersion()` view before external Solidity audit freeze.** Deliberately untouched during soak so verified bytecode stays frozen. |
| **B-6** | **LOW** | `dashboard/server.js`, `dashboard/ws_hub.js` | **Minor Hunt #3 Low items:** (a) authenticate WebSocket `user_event` channel with a signed nonce if private fill payloads are ever added; (b) optionally expose build commit SHA on an authenticated operator endpoint; (c) make `bsc-signer-1..3` `/health` require `X-Signer-Auth` or keep internal-only on `bsc-signer-net` with host `DOCKER-USER` iptables egress rules applied. |
| **B-7** | **LOW (Process)** | Git tags & release hygiene | **Strict immutable tag convention:** Never force-move an existing tag (`rc-1` was moved once during initial deploy before the freeze rule was written — recorded hashes: initial `e53303b`, deployed `7c9107d`). All future fixes get strictly monotonic new tags (`rc-1.1`, `rc-2`, `v1.0.0-mainnet`) with both hashes logged. |

---

## 2. Features Intentionally OFF at Day-1 Mainnet Launch (See `docs/MAINNET_LAUNCH_SCOPE.md`)

| Feature | Status at Mainnet Launch | Re-Enable Gate |
| --- | --- | --- |
| **5-Tier Automated Market Maker (`MM-1`..`MM-5`)** | **OFF** (`0` MM hot keys on server) | Only after capped Mainnet bridge runs clean; separate PR + risk review. |
| **Extra Bridges / Tokens (ETH, BTC, etc.)** | **OFF** (strictly wBNB & wUSDT) | Separate contract audit + launch scope. |
| **Gasless / Meta-Tx XPX Sponsor** | **OFF** (`GASLESS_SPONSOR_PK` unset) | Separate DoS/budget review post-launch. |
| **In-Process Validator Signing inside `clob-api`** | **OFF** (hard-blocked on Mainnet) | Permanently disabled on Mainnet. |

---

## 3. Infrastructure, Hardware, Security & Legal Decisions Required Before Mainnet

| Decision | Owner | Requirement Before Raising Caps / Going Public |
| --- | --- | --- |
| **Second independent signer machine** | Operator | Move at least 1 of the 3 `bsc-signer` containers onto a separate physical host/VPS (eliminating single-host root compromise reaching 2-of-3) before raising caps above the initial tiny smoke test (`1 BNB / 500 USDT`). |
| **Offline Hardware Wallets (4 BSC devices + 2 Sirius cosigners)** | Operator | Acquire & initialize 3 Safe signer keys/devices (`2-of-3` Gnosis Safe for `admin` + `UNPAUSER_ROLE` + `RISK_REDUCER_ROLE`), 1 dedicated phone (`GUARDIAN_ROLE`), and 2 offline Sirius cosigners (`2-of-2` Cold Mosaic Creator). |
| **Host `DOCKER-USER` `iptables` egress firewall on ThinkPad** | Operator | Apply the documented `bsc-signer-net` egress firewall rule (`docs/LOCAL_BSC_SIGNER_SEPARATION_DESIGN.md`) restricting `bsc-signer-1..3` strictly to Mainnet Sirius RPC hosts + DNS. |
| **Git history hygiene (`cluster/*.json` old Testnet keys)** | Operator | Confirm zero reuse on Mainnet; optionally publish a clean Mainnet-era repo snapshot if opening publicly. |
| **Independent smart-contract / bridge audit** | Operator | Decide audit scope vs acceptable capped-beta TVL risk (`maxTotalDepositWei`). |
| **Legal / regulatory & Lon / ProximaX sign-off** | Operator | Complete legal review and ecosystem alignment before deploying Mainnet Vault (`chainId 56`). |
