# Governed BSC Testnet Rehearsal & 14-Day Soak Guide (PREPARE ONLY)

> Run every step below on **BSC Testnet (Chain ID 97)** + **Sirius Testnet 2 (Network 168)** before any Mainnet deploy.
> Record outputs and check off each `[ ] PASS / [ ] FAIL` box.

---

## Multisig Choice on BSC Testnet (Chain ID 97)
- Official Safe hosted UI (`app.safe.global`) focuses on BSC Mainnet (56) and Ethereum Sepolia, and does **not** reliably host BSC Testnet (97).
- **For BSC Testnet rehearsal:** Deploy the included Safe-compatible `TestSafeMultisig.sol` (2-of-3 owners, implements `getOwners()` & `getThreshold()`).
- **For BSC Mainnet (56):** Use an official **Gnosis Safe** deployment via `app.safe.global` (NEVER `TestSafeMultisig.sol`).

---

## Step-by-Step Rehearsal Checklist

### Step 1 — Deploy Multisig, BridgeTimelock (300s) & SiriusBridgeVault (abiVersion 3)
Prepare distinct testnet addresses: `DEPLOYER`, `OWNER_1`, `OWNER_2`, `OWNER_3`, `GUARDIAN`, `VAL_1`, `VAL_2`, `VAL_3`, `VAL_4`.
```bash
# 1a. Deploy TestSafeMultisig (2-of-3) on BSC Testnet (record MULTISIG_ADDR)
# 1b. Deploy BridgeTimelock + SiriusBridgeVault + DepositForwarderFactory
cd contracts/bsc-bridge
BSC_BRIDGE_ADMIN_ADDRESS=<MULTISIG_ADDR> \
BSC_BRIDGE_GUARDIAN_ADDRESS=<GUARDIAN_ADDR> \
BSC_BRIDGE_VALIDATORS=<VAL_1>,<VAL_2>,<VAL_3> \
BSC_BRIDGE_THRESHOLD=2 \
BSC_BRIDGE_TIMELOCK_DELAY=300 \
BSC_TESTNET_BNB_MAX_TOTAL_DEPOSIT=2 \
BSC_TESTNET_USDT_MAX_TOTAL_DEPOSIT=500 \
npx hardhat run scripts/deploy.js --network bscTestnet
```
- **Expected result:** `deployments/bscTestnet.json` written with `abiVersion: 3`, `timelockAddress`, `vaultAddress`, `factoryAddress`; post-deploy assertions confirm `deployer` holds **0** admin roles on Vault and Timelock, `admin` holds `UNPAUSER_ROLE` + `RISK_REDUCER_ROLE`, `guardian` holds `GUARDIAN_ROLE` only.
- `[ ] PASS` / `[ ] FAIL`

### Step 2 — Small BNB & USDT Deposits (Relayer CREATE2 Path AND Direct Contract Path)
```bash
# Direct contract path: call vault.depositBNB("<V_ADDR>") with 0.05 tBNB and vault.depositToken(USDT, 20e18, "<V_ADDR>")
# Relayer CREATE2 path: query GET /api/bridge/deposit-address?siriusAddress=<V_ADDR>, send 0.05 tBNB & 20 tUSDT to returned forwarder address, wait for relayer auto-sweep
```
- **Expected result:** Both direct and CREATE2 deposits emit `Deposited`, increment `backingReserveWei`, and deliver exact 6-decimal wBNB / wUSDT to `<V_ADDR>` on Sirius Testnet 2.
- `[ ] PASS` / `[ ] FAIL`

### Step 3 — Withdrawal with 2-of-3 Quorum
```bash
# Send 0.03 wBNB (or 15 wUSDT) on Sirius Testnet 2 to bridge burn address with memo BSC:<YOUR_0x_ADDR>
# Confirm relayer relays withdraw(...) on BSC OR export self-claim proof via GET /api/bridge/transfers and call vault.withdraw(...) directly
```
- **Expected result:** `Withdrawn` event emitted; recipient receives `amountWei - feeWei`; `accruedFees` increases by `feeWei`; replay of same `siriusTxHash` reverts with `WithdrawalAlreadyProcessed`.
- `[ ] PASS` / `[ ] FAIL`

### Step 4 — Hit On-Chain Total Deposit Cap (`maxTotalDepositWei`) + CREATE2 Partial Sweep
```bash
# Deposit tBNB exceeding remaining TVL headroom (2 tBNB cap) directly via vault.depositBNB(...)
# Also send 0.5 tBNB into CREATE2 forwarder when only 0.2 tBNB headroom remains -> full sweep reverts, deployAndSweepBNBAmount(..., 0.2e18) succeeds
```
- **Expected result:** Direct over-cap `depositBNB` reverts with `TotalDepositCapExceeded`; forwarder full sweep reverts while funds stay safely in forwarder; `deployAndSweepBNBAmount` sweeps exact headroom.
- `[ ] PASS` / `[ ] FAIL`

### Step 5 — Hit Daily Outflow Cap (`maxDailyWithdrawWei`)
```bash
# Lower maxDailyWithdrawWei temporarily via reducer (Step 7) or withdraw up to daily cap, then attempt one more withdrawal
```
- **Expected result:** Reverts on-chain with `DailyWithdrawCapExceeded`; external Watchtower fires Telegram alert when daily outflow ≥80% of cap.
- `[ ] PASS` / `[ ] FAIL`

### Step 6 — Timelock `setValidatorSet`: Schedule → Early Execute Reverts → Wait 300s → Execute
```bash
node contracts/bsc-bridge/scripts/rehearsal_calldata.js \
  --vault <VAULT_ADDR> --timelock <TIMELOCK_ADDR> \
  --action schedule-validators --validators <VAL_1>,<VAL_2>,<VAL_4> --threshold 2 --delay 300
# Submit scheduleTx via TestSafeMultisig (2-of-3) -> verify Telegram CallScheduled alert
# Immediately attempt executeTx -> MUST REVERT
# Wait 310s -> submit executeTx -> MUST SUCCEED
```
- **Expected result:** Early execute reverts; post-delay execute emits `CallExecuted` + `ValidatorSetUpdated`; `vault.isValidator(VAL_4) == true`, `VAL_3 == false`; Telegram alerts received for both.
- `[ ] PASS` / `[ ] FAIL`

### Step 7 — Reducer (`RISK_REDUCER_ROLE`) Lowers Caps (and Cannot Raise)
```bash
node contracts/bsc-bridge/scripts/rehearsal_calldata.js \
  --vault <VAULT_ADDR> --action lower-caps --token 0x0000000000000000000000000000000000000000 --max-single 0.1 --max-daily 0.5
node contracts/bsc-bridge/scripts/rehearsal_calldata.js \
  --vault <VAULT_ADDR> --action lower-tvl --token 0x0000000000000000000000000000000000000000 --max-tvl 1.5
# Submit via TestSafeMultisig -> also attempt raising cap (must revert with InvalidTokenConfig) and calling from Guardian (must revert)
```
- **Expected result:** Both lowers succeed immediately without waiting 300s and fire Telegram `EmergencyCapsLowered`; raise and guardian calls revert.
- `[ ] PASS` / `[ ] FAIL`

### Step 8 — Timed Pause / Unpause Drill
```bash
node scripts/pause_drill.js --network bscTestnet --vault <VAULT_ADDR>
# Start stopwatch -> sign & broadcast pause() from Guardian phone/hardware wallet -> stop stopwatch when confirmed
# Verify deposits & withdrawals revert with EnforcedPause and Guardian CANNOT unpause()
node contracts/bsc-bridge/scripts/rehearsal_calldata.js --vault <VAULT_ADDR> --action unpause
# Submit unpause() via TestSafeMultisig (UNPAUSER_ROLE — no 300s delay)
```
- **Expected result:** Pause completes in `< 2 min` (record exact time: `____ s`); Telegram `Paused` alert received; Multisig unpauses immediately.
- `[ ] PASS` / `[ ] FAIL`

### Step 9 — `emergencyRemoveValidator`
```bash
node contracts/bsc-bridge/scripts/rehearsal_calldata.js --vault <VAULT_ADDR> --action remove-validator --validator <VAL_4>
# Submit via TestSafeMultisig -> verify VAL_4 removed, threshold unchanged, in-flight sig from VAL_4 rejected
```
- **Expected result:** `EmergencyValidatorRemoved` + `ValidatorSetUpdated` emitted; Telegram alert received; `validatorCount` decremented by 1 while `validatorThreshold` stays 2.
- `[ ] PASS` / `[ ] FAIL`

### Step 10 — `age` Backup + Restore on a Throwaway Server
```bash
# On testnet VPS:
AGE_RECIPIENTS_FILE=/etc/sirius-clob/backup_age_recipients.txt BACKUP_REMOTE="r2:sirius-testnet-backups" ./scripts/backup_encrypted.sh
# On a separate throwaway box with offline identity:
./scripts/test_backup_restore.sh sirius-backup-<STAMP>.tar.gz.age /path/to/testnet-identity.agekey
```
- **Expected result:** `PRAGMA integrity_check: ok`, 100% SQLite row-count match, encrypted keystores present, 0 plaintext key files.
- `[ ] PASS` / `[ ] FAIL`

### Step 11 — End-to-End Alert & Dead-Man's-Switch Test
```bash
BRIDGE_TELEGRAM_BOT_TOKEN=<TOKEN> BRIDGE_TELEGRAM_CHAT_ID=<CHAT_ID> node scripts/external_watchtower.js --test-alert
# Trigger external-watchtower.yml workflow manually and verify healthchecks.io receives a ping
```
- **Expected result:** Telegram test alert arrives within 5 seconds; healthchecks.io shows green ping; UptimeRobot shows `200 OK` on `/api/clob/health`.
- `[ ] PASS` / `[ ] FAIL`

---

## 14-Day Soak Checklist (Before Mainnet Launch)

Run the testnet stack continuously on your target Ubuntu 24.04 x86_64 server (`sirius-server`) for **14 consecutive days**.

### Daily Checks (5 min/day)
- [ ] **Uptime & Health:** UptimeRobot shows 100% (or only planned maintenance) on `GET /api/clob/health`; healthchecks.io dead-man's-switch has zero missed pings.
- [ ] **Proof of Reserves:** `GET /api/bridge/reserves` shows `confirmedSolvent: true` for BNB & USDT with zero unexplained drift.
- [ ] **Backups:** Latest nightly `.tar.gz.age` exists in R2/B2; run `test_backup_restore.sh` on Day 1, Day 7, and Day 14.
- [ ] **VPS Resources:** Check `docker stats --no-stream` and `df -h` — RSS stays `< 1.5 GB`, CPU `< 70%`, disk `< 60%`.
- [ ] **Logs & Security:** Zero uncaught exceptions, zero OOM kills, zero secrets printed in `docker compose logs`, `fail2ban-client status sshd` clean.
- [ ] **Periodic Transfers:** Execute at least 1 small deposit + 1 withdrawal (BNB & USDT) every 2–3 days.

### Automatic Fail Criteria (Blocks Mainnet & Resets 14-Day Clock)
- Any unexplained reserve drift (`bscReserve < siriusCirculating`) of even `1` micro-unit.
- Any double-mint, double-release, or stuck transfer requiring manual SQLite surgery.
- Any OOM kill, container crash-loop, or SQLite corruption.
- Any missed watchtower alert or failed backup restore check.
- Any secret, private key, or passphrase appearing in logs, env dumps, or backup archives.
