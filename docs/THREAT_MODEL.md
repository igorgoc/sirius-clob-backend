# Threat Model — Single-Host Capped Beta (Local Ubuntu x86_64 Server)

> **Honest Classification:** This deployment is an **operator-run, single-host capped beta**.
> It is **NOT** decentralized. Security is bounded by explicit caps, offline governance/guardian
> key separation, a 48-hour on-chain Timelock, and external alert-only monitoring.

---

## 1. What Authorises Asset Movements

### A. BSC Deposit → Sirius Wrapped Asset Delivery (wBNB / wUSDT)
1. User deposits BNB or USDT into `SiriusBridgeVault` on BSC (directly or via keyless CREATE2 `SiriusDepositForwarder`), emitting `Deposited(depositId, token, sender, amountWei, siriusAtomic, siriusAddress)`.
2. The relayer (`bridge_relayer.js`) waits for `minBscConfirmations` (20 blocks on Mainnet), verifies the on-chain receipt and Sirius address checksum, checks the per-token total deposit cap (`BSC_MAINNET_*_MAX_TOTAL_DEPOSIT`), and records the transfer in SQLite (`bridge_transfers`).
3. The relayer sends pre-minted wrapped tokens from the **capped Sirius Hot-Float account** (`SIRIUS_BRIDGE_HOT_FLOAT_PK`, never the mosaic creator/mint key!) to the user's Sirius address.
4. **⚠️ Single-Process Risk Flagged:** On a single host, the relayer process alone holds `SIRIUS_BRIDGE_HOT_FLOAT_PK` and can send up to the current hot-float balance on Sirius without an independent co-signer. **Mitigation:** The mosaic mint/supply-change key stays offline in cold storage; the hot-float wallet is funded only up to `SIRIUS_MAINNET_*_HOT_FLOAT_LIMIT` (`[FILL IN]`).

### B. Sirius Burn → BSC Reserve Release (BNB / USDT)
1. User sends wBNB or wUSDT to the Sirius bridge burn address with memo `BSC:0x<recipient>`.
2. After `minSiriusConfirmations` (4 blocks on Mainnet), `bsc_bridge_quorum.js` validates the burn tx and requests EIP-712 `Withdraw` signatures from the validator set (`threshold`-of-`N`, 3-of-5 on Mainnet).
3. `SiriusBridgeVault.withdraw()` verifies on-chain:
   - M-of-N distinct sorted validator signatures bound to `(chainId, vaultAddress, siriusTxHash, token, recipient, amountWei, feeWei, deadline)`,
   - Replay protection (`processedWithdrawals[siriusTxHash]`),
   - Fee bound (`feeWei <= quoteWithdrawFee(token, amountWei)`),
   - Per-tx ceiling (`maxSingleWithdrawWei`) and leaky-bucket 24h outflow cap (`maxDailyWithdrawWei`),
   - Backing reserve isolation (`availableReserve >= amountWei`, excluding `accruedFees`).
4. **⚠️ Single-Host Kernel Risk & Sirius RPC Trust Assumption (Local Signer Separation Active):** In `docker-compose.prod.yml` and `docker-compose.testnet-2of3-soak.yml`, the 3 BSC EVM validator keys live in 3 isolated non-root containers (**`bsc-signer-1..3`**, UIDs `1011..1013`, 1 key each, on dedicated network `bsc-signer-net`) that independently query different primary Sirius L1 RPC nodes to verify burn finality, non-self-transfer, recipient memo, amount, and fee before signing EIP-712 withdrawals. **`clob-api` (UID `1004`) holds ZERO BSC EVM validator keys** (enforced by a Mainnet fail-closed boot guard), so a compromise of `clob-api` alone **cannot** forge BSC withdrawals.
   - **Sirius RPC Trust Assumption:** Each `bsc-signer-N` trusts its configured remote Sirius L1 RPC host(s). Because `threshold = 2` of `3` signers use distinct primary Sirius nodes (`arcturus`, `betelgeuse`, `aldebaran` on Mainnet), **1 lying/compromised Sirius RPC cannot forge a quorum** (verified by automated test), while 2 colluding Sirius RPCs could (mitigated in Phase 3 by running operator-owned Sirius nodes).
   - **Single-Host Kernel Limitation:** Because all containers still share the **same Ubuntu host kernel**, a **full host root compromise** can access all containers/RAM on that host — protection against host root compromise remains enforced by **on-chain caps (`maxSingleWithdrawWei`, `maxDailyWithdrawWei`, `maxTotalDepositWei`), the 48h `BridgeTimelock`, offline Guardian `pause()`, offline 2-of-3 Gnosis Safe, Sirius hot-float cap, and external Cloudflare Watchtower monitoring (which alerts immediately on ANY BSC withdrawal lacking a matching Sirius burn)**.

---

## 2. Blast Radius & Maximum Loss Matrix

Configure your exact Mainnet caps before launch:
- **Daily outflow cap (`BSC_MAINNET_BNB_MAX_DAILY` / `BSC_MAINNET_USDT_MAX_DAILY`):** `[FILL IN]`
- **Total deposit cap per token (`BSC_MAINNET_BNB_MAX_TOTAL_DEPOSIT` / `BSC_MAINNET_USDT_MAX_TOTAL_DEPOSIT`):** `[FILL IN]`
- **Sirius hot-float limit (`SIRIUS_MAINNET_BNB_HOT_FLOAT_LIMIT` / `SIRIUS_MAINNET_USDT_HOT_FLOAT_LIMIT`):** `[FILL IN]`

| Compromised Component | What the Attacker CAN Do | What the Attacker CANNOT Do | Maximum Financial Loss |
| :--- | :--- | :--- | :--- |
| **Compromised API Process** (`clob-api`, UID `1004`) | Holds `BSC_BRIDGE_RELAYER_PK` (gas-only) and `SIRIUS_BRIDGE_HOT_FLOAT_PK` (capped hot float). Can drain relayer gas float and Sirius hot-float; can DoS API. | **Holds ZERO BSC EVM validator keys.** Cannot forge BSC withdrawals for non-existent, unconfirmed, or tampered Sirius burns (isolated `bsc-signer-1..3` verify Sirius L1 independently and refuse). Cannot change vault config or mint infinite Sirius supply. | **Bounded by:** `1 × Sirius hot-float balance` (`[FILL IN]`) + relayer gas float (**0 direct BSC vault loss from forged burns**). |
| **Compromised Relayer EOA** (`BSC_BRIDGE_RELAYER_PK`) | Drain BNB gas balance on the relayer EOA; grief/delay deposit sweeps or withdrawal relays. | Cannot forge validator EIP-712 signatures; cannot steal vault reserves; users can still self-claim signed withdrawals directly on BSC. | **Relayer gas float only** (keep minimal, e.g. 0.05–0.1 BNB). |
| **One Compromised Validator Key** (1 of 5) | Sign rogue EIP-712 payloads with 1 key. | Cannot reach 3-of-5 on-chain threshold. Multisig (`RISK_REDUCER_ROLE`) can immediately revoke the compromised validator via `emergencyRemoveValidator()` without waiting 48h. | **0 direct vault loss.** |
| **Compromised VPS Root** (full host takeover) | Access all signer keystores + passphrases in memory/disk on the VPS and `SIRIUS_BRIDGE_HOT_FLOAT_PK`. Forge 2-of-3 / 3-of-5 BSC withdrawal signatures and drain Sirius hot-float. | Cannot bypass on-chain `maxDailyWithdrawWei` leaky-bucket cap; cannot raise caps or rotate validators (Safe multisig + 48h Timelock offline); cannot unpause once Guardian pauses; cannot mint unlimited Sirius supply (cold 2-of-2 Sirius multisig mosaic owner offline). | **If noticed quickly (10m external Watchtower + phone pause):** bounded by `1 × maxDailyWithdrawWei` + `1 × Sirius hot-float`. **If completely unnoticed across multiple daily-cap resets:** up to full vault `maxTotalDepositWei` + `1 × Sirius hot-float`. |

---

## 3. Offline Governance & Pause Guarantees
- **Safe Multisig (`admin` / `UNPAUSER_ROLE` / `RISK_REDUCER_ROLE`):** Offline hardware signers. Can lower caps, disable a token, remove a validator (down to floor), or unpause immediately. Raising caps or adding validators requires a **48-hour `BridgeTimelock` delay** (`admin = address(0)`), giving the external Watchtower 48 hours to alert before execution.
- **Guardian (`GUARDIAN_ROLE`):** Offline hardware/phone wallet. Can **only** call `pause()`. Never stored on the VPS.
- **External Watchtower (`scripts/external_watchtower.js`):** Runs outside the VPS (GitHub Actions cron) with **zero keys**, alerting Telegram on VPS downtime, reserve drift, Timelock scheduling, Vault events, and ≥80% daily cap consumption.

---

## 4. Forced / Donated Surplus Policy (Cap-Griefing Defense)
- **Internal accounting cap:** `SiriusBridgeVault` enforces `maxTotalDepositWei` against internal net credited liability `outstandingDepositedWei(token) = totalDepositedWei[token] - totalWithdrawnWei[token]`, **not** raw `address(this).balance` or `IERC20.balanceOf(this)`.
- **No cap griefing:** Anyone who force-sends BNB via `selfdestruct` or transfers BEP-20 tokens directly to the vault cannot inflate `outstandingDepositedWei` and cannot block honest deposits. Dust (`< 1e12`), withdrawal fees (`accruedFees`), and admin backing top-ups also do not inflate or bypass the cap.
- **What happens to unsolicited surplus:** Forced or donated surplus remains in the vault as extra over-collateralization (Watchtower treats `bscReserve >= siriusCirculating` as solvent with zero false alarms). No `sweepAll` or arbitrary surplus-extraction function exists; note, however, that the offline 2-of-3 Safe **can** rotate validators (`setValidatorSet`) and raise caps (`configureToken`) after passing through the **public 48-hour `BridgeTimelock`**, so protection against governance misuse is the 48-hour public delay + Watchtower monitoring + active caps.

---

## 5. User-Facing Risk Notice (Public Phase)
> **Beta Bridge Risk Notice:** This bridge is an **operator-run, single-host capped beta** — it is **not** trustless or decentralized. While the BSC Vault contract has no `sweepAll` function, the offline 2-of-3 Safe admin can rotate validators and raise caps after a **public 48-hour on-chain Timelock**; user protection relies on that 48-hour public delay, independent Watchtower monitoring, and strict deposit/withdrawal caps. Withdrawals also depend on readable **Sirius Mainnet nodes** (and if Sirius halts permanently, recovery requires an operator-assisted, timelocked refund process). This codebase has undergone extensive automated testing and AI-assisted security reviews, **not** an independent third-party human security audit. Deposit only amounts you are comfortable holding within the beta caps.
