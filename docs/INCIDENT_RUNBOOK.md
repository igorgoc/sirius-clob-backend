# Incident Runbook — Sirius L1 Exchange & BSC Bridge

> Keep this page bookmarked on your phone and laptop. Every step below assumes **zero** admin,
> unpauser, or guardian keys exist on the VPS.

---

## 1. Who & What Can Pause (Live Mainnet Contracts)
- **Live BSC Mainnet Vault:** `0xBE370b017659058f83b2Ccf36C7980e086AF65a6` (deploy block `141876129`)
- **Live BSC Mainnet Timelock:** `0x9Fb4BabE1B3D03a556c425936046D3e485634f3c` (`172,800s` = 48h)
- **Phone Guardian (`B4`, `GUARDIAN_ROLE` — pause-only):** `0x747215eA408dCEB484924238967aa06E5B352Ae2`
- **2-of-3 Gnosis Safe (`SAFE`, `B1`/`B2`/`B3` — `UNPAUSER` + `RISK_REDUCER` + Timelock admin):** `0x20CB499B176124542b4366937A03c789a886451e`
- **Only `B4` (`GUARDIAN_ROLE`)** can call `SiriusBridgeVault.pause()`. Never stored on the ThinkPad.
- **Pause immediately** if Telegram alerts on:
  - Proof-of-Reserves deficit (BSC backing < Sirius circulating supply),
  - Unexpected `CallScheduled` on `BridgeTimelock`,
  - Unexpected `ValidatorSetUpdated` / `TokenConfigured`,
  - Unexplained spike approaching ≥80% of daily outflow cap, or
  - Suspected VPS compromise.

---

## 2. How to Pause from a Phone or Hardware Wallet (Target: < 2 Minutes)
1. Generate or copy the unsigned pause payload (zero keys required):
   ```bash
   node scripts/pause_drill.js --network bscMainnet --vault 0xBE370b017659058f83b2Ccf36C7980e086AF65a6
   ```
   (Selector is always `0x8456cb59`, `value = 0`.)
2. **Option A — BscScan (fastest from phone/browser + MetaMask `B4`):**
   - Open `https://bscscan.com/address/0xBE370b017659058f83b2Ccf36C7980e086AF65a6#writeContract` (Testnet: `testnet.bscscan.com`).
   - Connect **`B4`** (`0x747215eA...`) → expand `pause()` → click **Write** → confirm on phone.
3. **Option B — Direct Raw Calldata (MetaMask / Rabby / Frame):**
   - Send `0 BNB` to `0xBE370b017659058f83b2Ccf36C7980e086AF65a6` with hex data `0x8456cb59`, gas limit `100000`.
4. Verify `paused() == true` on BscScan Read Contract and confirm the Telegram `BRIDGE VAULT Paused` alert arrives.

---

## 3. Immediate Mitigation with `RISK_REDUCER_ROLE` (`SAFE` — No 48h Delay)
If you want to contain risk without staying paused for 48 hours, execute from **`SAFE`** (`0x20CB499B...`, `RISK_REDUCER_ROLE`):
- **Lower withdrawal caps:** `vault.emergencyLowerCaps(token, newMaxSingleWei, newMaxDailyWei)`
- **Lower total deposit TVL cap:** `vault.emergencyLowerTotalDepositCap(token, newMaxTotalDepositWei)`
- **Disable a single token:** `vault.emergencyDisableToken(token)` (keeps the other token working)
- **Revoke 1 compromised validator (ONLY when `validators.length >= 4`, e.g., 3-of-5 → 3-of-4 or 3-of-3):** `vault.emergencyRemoveValidator(compromisedValidatorAddr)`
  - *Important:* On our live **3-validator (`B7–B9`) Mainnet `'X'` Vault**, `SiriusBridgeVault.sol` requires `>= 3` validators so `emergencyRemoveValidator()` reverts. With 3 validators, stop the compromised container / lock RAM secrets (`unlock_thinkpad_ram_keys.sh --lock`), pause via `B4` if needed, lower caps via `SAFE`, and rotate via 48h `BridgeTimelock.schedule(setValidatorSet(...))`.

---

## 4. How to Unpause (`UNPAUSER_ROLE` — `SAFE`, No 48h Delay)
1. Confirm root cause is resolved, ThinkPad is clean (or rebuilt), and BSC reserves ≥ Sirius circulating supply.
2. In Safe UI (`app.safe.global`, BSC Mainnet, `SAFE` `0x20CB499B...`), create a Transaction Builder call:
   - Target: `0xBE370b017659058f83b2Ccf36C7980e086AF65a6`
   - Function: `unpause()` (calldata `0x3f4ba83a`)
3. Collect 2-of-3 `B1`/`B2`/`B3` signatures and execute. Verify `paused() == false`.

---

## 5. Rotate Validator Keys or Raise Caps (`BridgeTimelock` — 48h Delay on Mainnet)
1. Generate fresh BSC validator private keys on a clean host and seal them into `/etc/sirius-clob/ram-keys.age` (`sudo bash /opt/sirius-clob/scripts/unlock_thinkpad_ram_keys.sh --seal`).
2. In Safe UI (`SAFE`), call `BridgeTimelock` (`0x9Fb4BabE1B3D03a556c425936046D3e485634f3c`) `schedule(target, value, data, predecessor, salt, delay)`:
   - `target`: `0xBE370b017659058f83b2Ccf36C7980e086AF65a6`
   - `value`: `0`
   - `data`: ABI-encoded `setValidatorSet([newV1..newVn], threshold)` or `configureToken(...)`
   - `predecessor`: `0x0000000000000000000000000000000000000000000000000000000000000000`
   - `salt`: unique 32-byte hex
   - `delay`: `172800` (48h on Mainnet; `300` on Testnet)
3. Verify external Cloudflare Watchtower fires Telegram `BRIDGE TIMELOCK CallScheduled`.
4. Wait ≥48 hours.
5. Call `BridgeTimelock.execute(target, 0, data, predecessor, salt)` from `SAFE`.
6. Verify `vault.getValidators()` / `vault.tokenConfigs(token)` on BscScan.

---

## 6. Rebuild the Host from `age` Backups
1. Ensure vault is paused via `B4` (Section 2) before touching keys if compromise is suspected.
2. Follow the **3am Disaster Recovery Restore Procedure** in [docs/SERVER_HARDENING.md](SERVER_HARDENING.md):
   - Prepare a clean Ubuntu 24.04 x86_64 server + apply firewall/SSH hardening.
   - Fetch latest `.tar.gz.age` from Cloudflare R2 (`r2:sirius-clob-backups`), verify offline with `./scripts/test_backup_restore.sh <archive> <offline.agekey>`, decrypt, and restore `clob_state.db` + `data/bsc-signer-1..3/signer.db` + `deployments/bscMainnet.json`.
   - Seal hot keys into `/etc/sirius-clob/ram-keys.age` and start via `sudo bash /opt/sirius-clob/scripts/unlock_thinkpad_ram_keys.sh --up`.
   - If host root was compromised, **rotate ALL hot keys (`B6`, `S4`, `B7–B9`)** before unpausing!

---

## 7. Who to Notify
1. **Immediately upon pause (< 15 min):** Post a brief notice in your public status/community channel (Telegram / X / Discord):
   > *"The BSC <-> Sirius bridge has been paused as a precaution while we investigate [brief factual summary]. User backing reserves in the BSC vault remain locked and verifiable on BscScan: `<VAULT_URL>`. No action is required from users; next update in 60 minutes."*
2. **After resolution:** Publish root cause, tx hashes (`pause`, any `emergency*` / Timelock tx, `unpause`), and updated Proof-of-Reserves confirmation.

---

## 8. Stuck Deposit in `QUORUM_SIGNED` (`STUCK DEPOSIT IN QUORUM_SIGNED` Alert)

### Why This Happens (Normal Safety Behavior)
Before broadcasting a `wBNB` / `wUSDT` delivery on Sirius L1, the relayer atomically marks the row `QUORUM_SIGNED` (`dest_tx_hash = NULL`). If an **ambiguous** error happens mid-broadcast (e.g., Sirius node dropped the HTTP connection right as the tx was accepted), the relayer **refuses to blindly re-send** so it can **never double-mint**. Other users' deposits keep flowing normally, while this single row waits for reconciliation.

### Step 1: Inspect the Stuck Row on `sirius-server`
```bash
ssh -t sirius-server "sudo sqlite3 /opt/sirius-clob/data/sqlite/clob_state.db \"SELECT transfer_id, network_env, token, amount_atomic, source_tx_hash, dest_address, updated_at FROM bridge_transfers WHERE status='QUORUM_SIGNED' AND dest_tx_hash IS NULL;\""
```
Note the exact **`transfer_id`**, **`dest_address`**, **`token`**, **`amount_atomic`**, and **`source_tx_hash`** (first 14 chars).

### Step 2: Check the Sirius Explorer (Confirmed AND Unconfirmed)
1. Open the Sirius Explorer for **`dest_address`** AND for your **Sirius Hot-Float sender address (`S4` `XCOIZWU2...`)**:
   - **Mainnet:** `https://explorer.xpxsirius.io/#/account/<ADDRESS>`
   - **Testnet 2:** `https://proximax-foundry.github.io/web-explorer-vuejs/#/account/<ADDRESS>`
2. Check **both Confirmed and Unconfirmed/Pending** transfers for:
   - Memo starting with **`BRIDGE:IN:<transfer_id>:<first_14_chars_of_source_tx_hash>`**
   - Matching mosaic (`wBNB` or `wUSDT`) and exact `amount_atomic` (divide by `1,000,000` for human amount).
3. Also verify on a **second Sirius API node** that the chain is synced and not stalling.

### Step 3: When It Is NOT Safe to Release (STOP — Do NOT Reset!)
**NEVER** release the row back to `CONFIRMING` if ANY of the following is true:
- You see the transfer in **Confirmed** OR **Unconfirmed/Pending** on Sirius Explorer.
  - *Action:* Wait 1–2 blocks — the relayer's automatic reconciliation (`findExistingSiriusDepositDelivery`) will detect the confirmed transfer and mark it `COMPLETED` with zero second broadcast.
- Less than **10 minutes** have passed since `updated_at` (a Sirius transaction could still be propagating in mempool before its deadline expires).
- The Sirius explorer/nodes are unreachable or out of sync (you cannot verify absence until nodes are healthy).
- Your Hot-Float wallet balance decreased by `amount_atomic` and you cannot account for it.

### Step 4: When It IS Safe to Release for Retry
Release the row **ONLY** when ALL of the following are confirmed:
1. At least **10 minutes** have elapsed since `updated_at` (past Sirius tx deadline).
2. Both `dest_address` and your Hot-Float sender address show **zero** confirmed or unconfirmed transfer with memo `BRIDGE:IN:<transfer_id>` on healthy Sirius nodes.
3. The underlying cause is fixed (e.g., Hot-Float wallet has been topped up with enough `wBNB`/`wUSDT` + XPX gas, or Sirius node is back online).

Then release the claim safely back to `CONFIRMING` (only touches rows with `dest_tx_hash IS NULL`):
```bash
ssh -t sirius-server "sudo sqlite3 /opt/sirius-clob/data/sqlite/clob_state.db \"UPDATE bridge_transfers SET status='CONFIRMING', updated_at=\$(date +%s)000 WHERE source_tx_hash='<FULL_LOWERCASE_BSC_TX_HASH>' AND status='QUORUM_SIGNED' AND dest_tx_hash IS NULL;\""
```
Within 20 seconds (one relayer tick), the relayer will pick up the row, deliver on Sirius L1, and transition it to `COMPLETED`. Verify on Sirius Explorer and confirm the `STUCK DEPOSIT` alert clears.
