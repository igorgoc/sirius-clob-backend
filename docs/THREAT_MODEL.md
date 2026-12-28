# Threat Model — Single-Host Capped Beta (Local Ubuntu x86_64 Server)

> **Honest Classification:** This deployment is an **operator-run, single-host capped beta**.
> It is **NOT** decentralized. Security is bounded by explicit caps, offline governance/guardian
> key separation, a 48-hour on-chain Timelock, and external alert-only monitoring.

---

## 1. What Authorises Asset Movements

### A. BSC Deposit → Sirius Wrapped Asset Delivery (wBNB / wUSDT)
1. User deposits BNB or USDT into `SiriusBridgeVault` on BSC (directly or via keyless CREATE2 `SiriusDepositForwarder`), emitting `Deposited(depositId, token, sender, amountWei, siriusAtomic, siriusAddress)`.
2. The relayer (`bridge_relayer.js`) waits for `minBscConfirmations` (**15 blocks** on Mainnet), verifies the on-chain receipt across `>= 2` independent BSC RPCs and Sirius address checksum, checks the per-token total deposit cap (`BSC_MAINNET_*_MAX_TOTAL_DEPOSIT`), and records the transfer in SQLite (`bridge_transfers`).
3. The relayer sends pre-minted wrapped tokens from the **capped Sirius Hot-Float account (`S4`)** (`SIRIUS_BRIDGE_HOT_FLOAT_PK`, never the offline 2-of-2 cold mosaic creator `S1`!) to the user's Sirius address.
4. **⚠️ Single-Process Risk Flagged:** On a single host, the relayer process alone holds `S4` (`SIRIUS_BRIDGE_HOT_FLOAT_PK`) and can send up to the current hot-float balance on Sirius without an independent co-signer. **Mitigation:** The mosaic mint/supply-change key (`S1`, 2-of-2 `S2`+`S3`) stays offline in cold storage; `S4` is funded only up to `SIRIUS_MAINNET_*_HOT_FLOAT_LIMIT` (**`0.15 BNB` / `60 USDT`** in Private Solo phase).

### B. Sirius Burn → BSC Reserve Release (BNB / USDT)
1. User sends `wBNB` or `wUSDT` to the Sirius bridge burn address (`S1`, `XBXJ7IL2...`) with memo `BSC:0x<recipient>`.
2. After `minSiriusConfirmations` (**2 blocks** on Mainnet across `>= 2` distinct synced Sirius HTTPS nodes), `bsc_bridge_quorum.js` validates the burn tx and requests EIP-712 `Withdraw` signatures from the isolated validator set (**2-of-3 `B7–B9`** in Day-1 Private Solo phase; upgradeable to 3-of-5 via 48h `BridgeTimelock`).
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

Live Day-1 Private Solo Mainnet caps (deployed at block `141876129`):
- **Single-withdrawal cap (`BSC_MAINNET_*_MAX_SINGLE`):** **`0.05 BNB`** / **`20 USDT`**
- **Daily outflow cap (`BSC_MAINNET_*_MAX_DAILY`):** **`0.1 BNB`** / **`40 USDT`**
- **Total deposit cap per token (`BSC_MAINNET_*_MAX_TOTAL_DEPOSIT`):** **`0.1 BNB`** / **`40 USDT`**
- **Sirius hot-float limit (`SIRIUS_MAINNET_*_HOT_FLOAT_LIMIT`):** **`0.15 BNB`** / **`60 USDT`**

| Compromised Component | What the Attacker CAN Do | What the Attacker CANNOT Do | Maximum Financial Loss |
| :--- | :--- | :--- | :--- |
| **Compromised API Process** (`clob-api`, UID `1004`) | Holds `B6` (`BSC_BRIDGE_RELAYER_PK`, gas-only) and `S4` (`SIRIUS_BRIDGE_HOT_FLOAT_PK`, capped hot float). Can drain relayer gas float and Sirius hot-float; can DoS API. | **Holds ZERO BSC EVM validator keys.** Cannot forge BSC withdrawals for non-existent, unconfirmed, or tampered Sirius burns (isolated `bsc-signer-1..3` verify Sirius L1 independently and refuse). Cannot change vault config or mint infinite Sirius supply. | **Bounded by:** `1 × S4 hot-float balance` (up to `0.15 BNB` / `60 USDT`) + `B6` relayer gas float (**0 direct BSC vault loss from forged burns**). |
| **Compromised Relayer EOA** (`B6`) | Drain BNB gas balance on `B6`; grief/delay deposit sweeps or withdrawal relays. | Cannot forge validator EIP-712 signatures; cannot steal vault reserves; users can still self-claim signed withdrawals directly on BSC. | **`B6` gas float only** (e.g. `0.015 BNB`). |
| **One Compromised Validator Key** (`1` of `3` `B7–B9`) | Sign rogue EIP-712 payloads with 1 key. | Cannot reach 2-of-3 on-chain threshold. *(Note: `emergencyRemoveValidator()` applies once upgraded to 4+ validators such as 3-of-5; on 3 validators, stop the container, lower caps via `SAFE`, and rotate via 48h `BridgeTimelock`.)* | **0 direct vault loss.** |
| **Compromised Host Root** (full host takeover) | Access RAM-only tmpfs secrets (`/run/sirius-secrets`) for `B7–B9`, `B6`, and `S4`. Forge 2-of-3 BSC withdrawal signatures and drain `S4` hot-float. | Cannot bypass on-chain `maxDailyWithdrawWei` leaky-bucket cap; cannot raise caps or rotate validators (`SAFE` + 48h `BridgeTimelock` offline); cannot unpause once `B4` pauses; cannot mint unlimited Sirius supply (`S1` 2-of-2 cold multisig `S2`+`S3` offline). | **If noticed quickly (10m Cloudflare Watchtower + `B4` phone pause):** bounded by `1 × maxDailyWithdrawWei` + `1 × S4 hot-float`. **If completely unnoticed across multiple daily-cap resets:** up to full vault `maxTotalDepositWei` + `1 × S4 hot-float`. |

---

## 3. Offline Governance & Pause Guarantees
- **2-of-3 Gnosis Safe (`SAFE`, `0x20CB499B...`, owners `B1`/`B2`/`B3` — `admin` / `UNPAUSER_ROLE` / `RISK_REDUCER_ROLE`):** Offline signers. Can lower caps, disable a token, remove a validator (when `validators.length >= 4`), or unpause immediately. Raising caps or rotating validators requires a **48-hour `BridgeTimelock` delay** (`0x9Fb4BabE...`, `admin = address(0)`), giving Cloudflare Watchtower 48 hours to alert before execution.
- **Phone Guardian (`B4`, `0x747215eA...`, `GUARDIAN_ROLE`):** Offline phone wallet. Can **only** call `pause()`. Never stored on the ThinkPad.
- **Primary External Watchtower (`cloudflare-watchtower/`):** Runs every 10 minutes on Cloudflare's edge with **zero keys**, durable `WATCHTOWER_KV_MAINNET` cursor (seeded from exact deploy block `141876129`), 2-of-2 archive BSC RPC log cross-check (NodeReal + Pocket), and 2-of-3 Sirius L1 withdrawal verification, alerting Telegram + `healthchecks.io` dead-man's switch (complemented by ThinkPad's local `systemd` heartbeat timer `scripts/thinkpad_local_heartbeat.sh`).

---

## 4. Forced / Donated Surplus Policy (Cap-Griefing Defense)
- **Internal accounting cap:** `SiriusBridgeVault` enforces `maxTotalDepositWei` against internal net credited liability `outstandingDepositedWei(token) = totalDepositedWei[token] - totalWithdrawnWei[token]`, **not** raw `address(this).balance` or `IERC20.balanceOf(this)`.
- **No cap griefing:** Anyone who force-sends BNB via `selfdestruct` or transfers BEP-20 tokens directly to the vault cannot inflate `outstandingDepositedWei` and cannot block honest deposits. Dust (`< 1e12`), withdrawal fees (`accruedFees`), and admin backing top-ups also do not inflate or bypass the cap.
- **What happens to unsolicited surplus:** Forced or donated surplus remains in the vault as extra over-collateralization (Watchtower treats `bscReserve >= siriusCirculating` as solvent with zero false alarms). No `sweepAll` or arbitrary surplus-extraction function exists; note, however, that the offline 2-of-3 Safe **can** rotate validators (`setValidatorSet`) and raise caps (`configureToken`) after passing through the **public 48-hour `BridgeTimelock`**, so protection against governance misuse is the 48-hour public delay + Watchtower monitoring + active caps.

---

## 5. User-Facing Risk Notice (Public Phase)
> **Beta Bridge Risk Notice:** This bridge is an **operator-run, single-host capped beta** — it is **not** trustless or decentralized. While the BSC Vault contract has no `sweepAll` function, the offline 2-of-3 Safe admin can rotate validators and raise caps after a **public 48-hour on-chain Timelock**; user protection relies on that 48-hour public delay, independent Watchtower monitoring, and strict deposit/withdrawal caps. Withdrawals also depend on readable **Sirius Mainnet nodes** (and if Sirius halts permanently, recovery requires an operator-assisted, timelocked refund process). This codebase has undergone extensive automated testing and AI-assisted security reviews, **not** an independent third-party human security audit. Deposit only amounts you are comfortable holding within the beta caps.
