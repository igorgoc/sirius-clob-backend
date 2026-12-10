# Design Note: Minimal Local BSC EVM Signer Separation (Implemented)

> **Status:** Implemented (`dashboard/bsc_evm_signer_daemon.js`, `dashboard/bsc_bridge_quorum.js`, `docker-compose.prod.yml`, `docker-compose.testnet-2of3-soak.yml`, `scripts/test_local_bsc_signer_separation.js`).
> **Goal:** Remove all BSC EVM validator private keys (`BSC_BRIDGE_VALIDATOR_{1,2,3}_PK`) from `clob-api` so that a compromise of the public-facing API/relayer process can **never** forge BSC withdrawal signatures for non-existent or tampered Sirius burns.

---

## 1. Architecture Overview

### Containers & Network Topology
- **3 isolated non-root containers:** `bsc-signer-1` (UID `1011`), `bsc-signer-2` (UID `1012`), `bsc-signer-3` (UID `1013`), all `read_only: true`, `cap_drop: ["ALL"]`, `security_opt: ["no-new-privileges:true"]`, `restart: "no"`.
- **Network:** Attached to an **internal-only Docker bridge** (`bsc-signers-net`, zero published host ports) plus outbound HTTPS to their configured Sirius L1 RPC node (each signer can point at a different Sirius RPC endpoint, e.g. `api-1`, `api-2`, `arcturus`).
- **Key isolation:**
  - `bsc-signer-1` mounts **ONLY** `/run/secrets/bsc_bridge_validator_1_pk` (`1011:1011 0400`).
  - `bsc-signer-2` mounts **ONLY** `/run/secrets/bsc_bridge_validator_2_pk` (`1012:1012 0400`).
  - `bsc-signer-3` mounts **ONLY** `/run/secrets/bsc_bridge_validator_3_pk` (`1013:1013 0400`).
  - **`clob-api` (UID `1004`) mounts ZERO BSC EVM validator keys.** It holds only `BSC_BRIDGE_RELAYER_PK_FILE` (gas-only) and `SIRIUS_BRIDGE_HOT_FLOAT_PK_FILE` (capped hot float), plus a shared bearer/HMAC auth token (`BSC_SIGNER_AUTH_TOKEN_FILE`) to call the 3 signers.
- **Per-signer state:** Each signer has its own small SQLite DB (`./data/bsc-signer-{1,2,3}/signer.db`) recording every `(siriusTxHash -> {digest, recipient, token, amountWei, feeWei, deadline, signature})` it has ever signed.

### Minimal HTTP API on Each Signer (`http://bsc-signer-N:700N`)
- `GET /health` → `{ ok: true, signerAddress: "0x...", networkEnv, vaultAddress, bscChainId }`
- `POST /sign-withdrawal` (authenticated with `X-Signer-Auth` HMAC/token):
  - **Request body:** `{ siriusTxHash, deadline }` (note: the signer does **NOT** trust `recipient`, `token`, `amountWei`, or `feeWei` from `clob-api` — it derives all of them independently from Sirius L1!).
  - **Independent verification performed by EACH signer before signing:**
    1. Validate `siriusTxHash` format (64 hex chars) and `deadline` within `[now + 60s, now + 2h]`.
    2. Check local SQLite `signed_burns`:
       - If `siriusTxHash` was already signed with **identical** `(token, recipient, amountWei, feeWei)` and `deadline` is expired, re-sign with the new valid `deadline` (allows safe retry of expired proofs without double-spend because `SiriusBridgeVault.processedWithdrawals[siriusTxHash]` prevents replay on-chain).
       - If `siriusTxHash` was already signed with **different** parameters → **REFUSE (`409 Conflict`)** and alert.
    3. Query its **own** Sirius L1 RPC (`/transaction/<hash>` + `/chain/height`):
       - Verify tx exists and is **confirmed** (not unconfirmed/failed).
       - Verify confirmations `chainHeight - txHeight >= minSiriusConfirmations` (e.g. `>= 4` on Mainnet, `>= 2` on Testnet).
       - Verify tx is a `TransferTransaction` to the exact configured `siriusBridgeAddress`.
       - Verify single allowlisted mosaic (`wbnb` or `wusdt`) and exact quantized `amountWei = atomic * 1e12`.
       - Parse memo `BSC:0x<40-hex>` and validate checksummed EVM `recipient`.
       - Compute `feeWei` deterministically matching `SiriusBridgeVault.quoteWithdrawFee(token, amountWei)` and verify `amountWei <= maxSingleWithdrawWei` and `feeWei < amountWei`.
    4. Sign the EIP-712 `Withdraw` digest with its own single EVM key, persist to local SQLite, and return `{ signerAddress, signature, value }`.
- **`clob-api` aggregation (`signWithdrawalQuorum`):**
  - Sends `POST /sign-withdrawal` in parallel (`Promise.allSettled`, 8s timeout per signer) to all configured `BSC_SIGNER_ENDPOINTS`.
  - Verifies each returned signature recovers to an expected validator address and matches the exact `value`.
  - Sorts valid signatures strictly ascending by signer address; succeeds as soon as `validSigs.length >= threshold` (2-of-3).

### Security Boundary Change
- **Compromised `clob-api` process:** Can **no longer** forge BSC withdrawals for non-existent, unconfirmed, or tampered Sirius burns — every signer independently refuses any request not backed by a finalized on-chain Sirius burn.
- **Remaining single-host limitation:** A full **host root compromise** on the ThinkPad still sees all containers on the same kernel, so on-chain caps, 48h Timelock, offline Guardian `pause()`, offline Safe, and external Watchtower remain mandatory until multi-host remote signers (`docs/REMOTE_SIGNER_DESIGN_NOTE.md`).

---

## 2. Test Plan (Before Merging Implementation)

1. **Forged non-existent burn refused (CRITICAL):** `clob-api` (or a test harness simulating a compromised API) sends `POST /sign-withdrawal` with a random/fabricated `siriusTxHash` not on Sirius L1 → **all 3 signers return `404/422` and zero signatures**.
2. **Unconfirmed / low-confirmation burn refused:** Burn exists at `chainHeight` (`confirmations < minSiriusConfirmations`) → signer refuses with `409 PENDING_FINALITY`.
3. **Tampered recipient / amount / token / fee refused:** Signer ignores API-supplied fields and derives `(token, recipient, amountWei, feeWei)` strictly from the Sirius L1 tx; any mismatch or invalid `BSC:0x...` memo is refused with `422`.
4. **Wrong destination address or wrong mosaic refused:** Sirius transfer sent to a non-bridge address or with XPX instead of `wbnb`/`wusdt` → refused with `422`.
5. **Conflicting re-sign refused & expired proof re-sign allowed:** Re-requesting an already-signed `siriusTxHash` with identical params & fresh deadline succeeds; any conflicting param returns `409`.
6. **2-of-3 liveness with 1 signer down:** Stop `bsc-signer-3`; `clob-api` collects 2 valid sorted signatures from `bsc-signer-1` & `bsc-signer-2` and `SiriusBridgeVault.withdraw()` succeeds on-chain (Hardhat E2E).
7. **Fail-closed with 2 signers down:** Stop `bsc-signer-2` and `bsc-signer-3`; `clob-api` collects only 1 signature (`< threshold 2`), refuses to submit, leaves transfer cleanly retryable without corrupting state.
8. **Zero-key-in-API check:** Assert `clob-api` container has zero `BSC_BRIDGE_VALIDATOR_*` mounts or env vars, and `check_no_keys_on_disk.sh` passes.

---

## 3. Effort Estimate

| Task | Files | Estimate |
|---|---|---|
| Minimal signer daemon (`dashboard/bsc_evm_signer_daemon.js`) with independent Sirius RPC verification + SQLite journal | 1 new file (~280 LOC) | 3–4 hours |
| Update `dashboard/bsc_bridge_quorum.js` to fan out to `BSC_SIGNER_ENDPOINTS` when configured (keeping local mode for unit tests) | 1 modified file (~80 LOC) | 2 hours |
| Compose & unlock script updates (`bsc-signer-1..3`, UIDs `1011..1013`, remove validator secrets from `clob-api`) | 3 modified files | 1–2 hours |
| Automated unit + adversarial + Hardhat E2E test suite (all 8 test cases above) | 1 new test file (~300 LOC) | 3–4 hours |
| Live Testnet 2-of-3 soak verification | Ops run | 1–2 hours |
| **Total** | | **~1.5 – 2 focused days** |

---

## 4. Failure Modes & Recovery

| Failure Mode | Impact | Behavior & Recovery |
|---|---|---|
| **1 of 3 signers down** (crash, OOM, bad RPC) | **Zero user impact** | `clob-api` collects 2 valid signatures from the remaining 2 signers (`2 >= threshold 2`). Telegram alert fires on signer healthcheck failure; operator restarts the 3rd signer. |
| **2 of 3 signers down** | **Withdrawals pause cleanly** (deposits unaffected) | `clob-api` cannot reach threshold 2; withdrawals stay in `CONFIRMING` (no funds lost, no bad tx sent). Once >=2 signers return, relayer retries automatically on next tick. |
| **Sirius RPC lag on 1 signer** | Minor delay (5–15s) or 1 signer returns `PENDING_FINALITY` | Other 2 signers with synced RPCs sign immediately (2-of-3), or relayer retries on next 15s tick once the lagging RPC catches up. |
| **Clock skew between API and signers** | `deadline` rejected if >2h drift | Signers validate `deadline` against their own clock (`now + 60s .. now + 2h`); NTP (`systemd-timesyncd`) on host keeps all containers synchronized. |
| **Host reboot** | All 4+3 containers stay stopped (`restart: "no"`) | `/run/sirius-secrets` wiped; single `unlock_thinkpad_ram_keys.sh --up` decrypts all RAM secrets (`1001..1004`, `1011..1013`) and starts all containers together. |
