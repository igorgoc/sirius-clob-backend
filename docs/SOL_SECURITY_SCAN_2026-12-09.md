# Solidity Automated Security Scan Report — 2026-12-09 *(Historical Snapshot)*

> **Historical Point-in-Time Snapshot (`main @ 5672449`):** Predates `rc-13` (`SiriusAddressChecksum.sol` SHA3-256 checksum library) and subsequent Foundry/Slither CI gates. See live CI (`solidity-security` job) and `docs/MAINNET_LAUNCH_RUNBOOK.md` for current `rc-16.4` Mainnet status.

- **Date:** 2026-12-09
- **Baseline Commit:** `main @ 5672449`
- **Scope:** Production BSC Bridge contracts in `contracts/bsc-bridge/contracts/`:
  - `SiriusBridgeVault.sol` (v4, Solidity `0.8.24`)
  - `DepositForwarderFactory.sol` (`SiriusDepositForwarder` + `DepositForwarderFactory`, Solidity `0.8.24`)
  - `BridgeTimelock.sol` (OpenZeppelin `TimelockController`, Solidity `0.8.24`)
- **Tools:**
  - **Slither** `0.11.6` (102 detectors, `--config-file slither.config.json --fail-medium`)
  - **Foundry (`forge`)** `1.10.1` (Solc `0.8.24`, EVM `cancun`, optimizer `runs=200`)

---

## 1. Executive Summary

| Scanner | Scope | Result |
|---|---|---|
| **Slither `0.11.6`** | 47 compiled contracts (production + OZ deps), 102 detectors | **PASS** — **0 unmitigated High/Medium findings** (`--fail-medium` exits `0`) |
| **Foundry Stateless Fuzzing** | 6 fuzz tests × 500 runs (`2,500+` cases) | **6 / 6 PASS** |
| **Foundry Stateful Invariants** | 256 sequences × 32 randomized ops (`8,192` calls) | **5 / 5 INVARIANTS PASS** (0 reverts, 0 violations) |

---

## 2. Slither Findings & Triage

To preserve **100% bit-for-bit identical Solidity bytecode and CREATE2 forwarder addresses** with the deployed Testnet Vault v4 (`0x1602...60f3`) and `DepositForwarderFactory` (`0xE71D...8132`), we do **not** alter `.sol` source files with inline comments. Instead, the 4 detectors that trigger exclusively on audited, intentional bridge mechanics (`arbitrary-send-eth`, `divide-before-multiply`, `incorrect-equality`, `unused-return`) are excluded in `contracts/bsc-bridge/slither.config.json`, while all remaining **98 Slither detectors** stay active with `--fail-medium` in CI.

> **Pre-Audit Freeze Note:** Before handing a frozen Mainnet build to an external auditor (when matching the deployed Testnet bytecode is no longer required), remove `detectors_to_exclude` from `slither.config.json`, replace them with inline per-line `// slither-disable-next-line <detector> -- <justification>` comments, and re-export `dashboard/bridge_abi.json` from that frozen build.

| Severity | Detector | Location | Disposition |
|---|---|---|---|
| High | `arbitrary-send-eth` | `SiriusBridgeVault.withdraw` | **Intentional / Safe** — recipient & amount authorized by M-of-N sorted EIP-712 validator quorum with replay protection & leaky-bucket daily cap. |
| High | `arbitrary-send-eth` | `SiriusBridgeVault.claimFees` | **Intentional / Safe** — gated by timelocked `DEFAULT_ADMIN_ROLE`; withdraws tracked `accruedFees` only (never backing reserves). |
| High | `arbitrary-send-eth` | `SiriusDepositForwarder.sweepBNB` / `sweepBNBAmount` | **Intentional / Safe** — immutable hard-baked `SiriusBridgeVault` destination only. |
| Medium | `divide-before-multiply` | `SiriusBridgeVault._depositBNB`, `depositToken`, `quoteWithdrawFee` | **Intentional / Safe** — exact `1e12` wei → 6-decimal Sirius atomic quantization (and ceiling quantization for fees). |
| Medium | `incorrect-equality` | `SiriusDepositForwarder.sweepBNB` / `sweepToken` | **Intentional / Safe** — `bal == 0` guard before sweeping full held balance. |
| Medium | `unused-return` | `SiriusBridgeVault._verifyValidatorSignatures` | **Intentional / Safe** — 3rd tuple return (`bytes32` error arg) from `ECDSA.tryRecover` intentionally ignored; `err` is checked. |
| Low | `missing-zero-check` | `SiriusDepositForwarder.constructor` | **Accepted** — `DepositForwarderFactory.constructor` already reverts on `vault == address(0)`. |
| Low | `reentrancy-benign` | `SiriusBridgeVault._depositBNB` (dust refund) | **Accepted** — external entrypoint is `nonReentrant`, and gas is capped at `10_000`. |
| Low | `return-bomb` | `SiriusBridgeVault._depositBNB` (dust refund) | **Accepted** — `depositBNB` refunds `msg.sender` (attacker only burns own gas); forwarder calls `depositBNBFor(..., address(0))` which skips refund. |
| Low | `timestamp` | `withdraw` deadline & 24h leaky-bucket window | **Accepted** — 15s validator drift is negligible against 1h deadlines and 24h outflow windows. |
| Info / Opt | `costly-loop`, `low-level-calls`, `too-many-digits`, `cache-array-length` | `SiriusBridgeVault`, `DepositForwarderFactory` | **Accepted** — validator list capped at `MAX_VALIDATORS = 15`. |

---

## 3. Foundry Fuzz & Stateful Invariant Coverage

Test file: `contracts/bsc-bridge/test/foundry/BridgeAudit.t.sol`

### Stateless Fuzz Tests (500 runs each)
1. `testFuzz_DepositBNB_QuantizationAndForcedETHImmunity` — arbitrary `msg.value` + forced `selfdestruct` ETH; verifies exact `1e12` quantization, EOA dust refund, and immunity of `maxTotalDepositWei` to unsolicited ETH.
2. `testFuzz_DepositBNB_RejectsAboveTVLCap` — verifies deposits exceeding `maxTotalDepositWei` always revert.
3. `testFuzz_Withdraw_ReplayAndLeakyBucket` — verifies M-of-N EIP-712 payout, strict replay rejection, and 24h leaky-bucket enforcement across random `vm.warp` intervals.
4. `testFuzz_Withdraw_RejectsDuplicateOrUnsortedSigners` — verifies duplicate validator signatures always revert.
5. `testFuzz_Forwarder_PartialAndFullSweep` — verifies CREATE2 address determinism, partial BNB sweeps, and full sweeps.
6. `testFuzz_MainnetValidatorFloorEnforced` — verifies Mainnet (`'X'`) cannot drop below 3 validators and `RISK_REDUCER_ROLE` cannot raise caps.

### Stateful Invariants (256 runs × 32 randomized interleaved calls = 8,192 calls)
Randomized adversarial sequences mixing `depositBNB`, `depositBNB_viaForwarder`, `depositUSDT`, `withdrawBNB`, `withdrawUSDT`, `claimFeesBNB`, `claimFeesUSDT`, `forceDonateETH`, `forceDonateUSDT`, `warpTime`, and `pauseAndUnpause`:
1. `invariant_Solvency_BNB`: `address(vault).balance >= outstandingDepositedWei(BNB) + accruedFees(BNB)`
2. `invariant_Solvency_USDT`: `usdt.balanceOf(vault) >= outstandingDepositedWei(USDT) + accruedFees(USDT)`
3. `invariant_TVLCaps_NeverExceeded`: `outstandingDepositedWei(token) <= maxTotalDepositWei`
4. `invariant_ExactQuantization`: `totalDepositedWei % 1e12 == 0` and `totalWithdrawnWei % 1e12 == 0`
5. `invariant_ReserveSnapshotMatchesSolvency`: `getReserveSnapshot` backing reserve always `>= outstandingDepositedWei` and `remainingDailyCapWei <= maxDailyWithdrawWei`

---

## 4. How to Reproduce From a Fresh Clone

```bash
git clone https://github.com/igorgoc/sirius-clob-backend.git
cd sirius-clob-backend/contracts/bsc-bridge
npm ci

# 1. Hardhat unit & integration tests (28 tests)
npx hardhat test

# 2. Foundry fuzz & stateful invariant tests (install Foundry: https://getfoundry.sh)
forge test -vv

# 3. Slither static analysis (fails on any unmitigated High or Medium finding)
python3 -m venv .slither-venv
.slither-venv/bin/pip install slither-analyzer
.slither-venv/bin/slither . --config-file slither.config.json --fail-medium
```
