# CREATE2 Deposit Forwarder — TVL Cap Revert Analysis & Recovery Procedure

## 1. What Happens When a Forwarder Sweep Hits `TotalDepositCapExceeded`
When a user sends native BNB or BEP-20 USDT to their personal keyless CREATE2 address (`DepositForwarderFactory.computeAddress(siriusAddress)`), the funds arrive at that deterministic BSC address **before** the vault's `depositBNBFor` / `depositToken` check runs.

If the vault's backing reserve is at or near `maxTotalDepositWei`:
- Calling `deployAndSweepBNB(siriusAddress)` or `deployAndSweepToken(siriusAddress, token)` **reverts** with `TotalDepositCapExceeded(projectedReserveWei, maxTotalDepositWei)`.
- **Where the funds sit:** They remain untouched in the user's deterministic CREATE2 forwarder address on BSC.
- **Can they be stolen or lost?** **No.** `SiriusDepositForwarder` has zero private keys, zero admin, and zero withdrawal functions — its bytecode can ONLY sweep funds into `SiriusBridgeVault` for that exact hard-baked `siriusAddress`.
- **Can they be returned directly to the BSC sender?** **No.** Because CEX withdrawals come from shared exchange hot wallets and the forwarder is keyless/immutable, returning to `msg.sender` is intentionally impossible.

## 2. Why Partial Sweep Was Added (`sweepBNBAmount` / `sweepTokenAmount`)
Without partial sweep, if a user sent `10 BNB` to their forwarder while `maxTotalDepositWei` was `5 BNB`, a full `sweepBNB()` would revert even if the vault were completely empty, forcing a 48-hour Timelock cap increase.

With `deployAndSweepBNBAmount(siriusAddress, amount)` and `deployAndSweepTokenAmount(siriusAddress, token, amount)`:
- Any available TVL headroom (`headroom = maxTotalDepositWei - backingReserveWei`) can be swept immediately in permissionless chunks (down to `minDepositWei`).
- As withdrawals free up TVL headroom, subsequent chunks sweep cleanly until the forwarder balance reaches 0.

## 3. Operator / User Recovery Procedure
1. **Check available TVL headroom on-chain:**
   - Call `vault.tokenConfigs(token)` → read `maxTotalDepositWei`.
   - Call `vault.getReserveSnapshot(token)` → read `backingReserveWei`.
   - `headroomWei = maxTotalDepositWei - backingReserveWei`.
2. **Option A — Wait for withdrawals & partial-sweep (no governance needed):**
   - Once `headroomWei >= minDepositWei`, anyone (relayer or user) calls:
     - BNB: `factory.deployAndSweepBNBAmount(siriusAddress, min(forwarderBal, headroomWei))`
     - USDT: `factory.deployAndSweepTokenAmount(siriusAddress, usdtAddr, min(forwarderBal, headroomWei))`
   - Repeat as withdrawals free up more room until the forwarder is empty.
3. **Option B — Raise `maxTotalDepositWei` via Timelock (48h delay on Mainnet):**
   - Safe multisig schedules `vault.configureToken(...)` with a higher `maxTotalDepositWei` through `BridgeTimelock`.
   - After 48h, execute the Timelock call and run `factory.deployAndSweepBNB(siriusAddress)` (or `deployAndSweepToken`).
