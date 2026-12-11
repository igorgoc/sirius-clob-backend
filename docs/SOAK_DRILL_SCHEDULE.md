# Sirius `rc-1` 14-Day Soak — Daily Drill Schedule (Days 2–13)

> **Soak Window:** Day 1 = `2026-12-11` (`rc-1` deployed: backend `7c9107d`, frontend `a79f9b3`) → Day 14 = `2026-12-24`.
>
> **Rules:**
> - **Zero code changes** during drills.
> - Run `bash ~/soak-tools/soak_daily_check.sh` every day before and after each drill.
> - **Touches running stack?** = YES means the drill temporarily stops/restarts containers or modifies live Testnet Vault state; NO means strictly read-only/off-host.
> - **Needs you physically?** = YES means you need physical access to the ThinkPad, your phone, or paper backups.

---

## Summary Table (Days 2–13)

| Day | Date | Drill | Needs You Physically? | Touches Running Stack? | Pass / Fail |
| --- | --- | --- | --- | --- | --- |
| **Day 2** | 2026-12-12 | **1 Signer Down (2-of-3 Liveness)** | No (SSH + wallet) | **Yes** (`docker stop/start bsc-signer-3`) | `[ ] PASS  [ ] FAIL` |
| **Day 3** | 2026-12-13 | **2 Signers Down (1-of-3 Fail-Closed + Auto-Recovery)** | No (SSH + wallet) | **Yes** (`docker stop/start bsc-signer-2,3`) | `[ ] PASS  [ ] FAIL` |
| **Day 4** | 2026-12-14 | **Full ThinkPad Reboot & RAM-Key Unlock** | **Yes** (if disk/BIOS prompt; else SSH + passphrase) | **Yes** (full host reboot) | `[ ] PASS  [ ] FAIL` |
| **Day 5** | 2026-12-15 | **30-Minute Network Loss + Dead-Man's-Switch Alert** | **Yes** (unplug Ethernet / check phone alert) | **Yes** (network disconnect) | `[ ] PASS  [ ] FAIL` |
| **Day 6** | 2026-12-16 | **Quiet Observation Day (Zero Interventions + Canary)** | No | **No** | `[ ] PASS  [ ] FAIL` |
| **Day 7** | 2026-12-17 | **Paper `age`-Key R2 Backup Restore Drill + Day-7 Report** | **Yes** (paper `AGE-SECRET-KEY-1...` from safe) | **No** (restores to `/tmp`) | `[ ] PASS  [ ] FAIL` |
| **Day 8** | 2026-12-18 | **Phone Guardian Pause Drill #2 (Primary RPC Blocked — Fail-Open)** | **Yes** (phone MetaMask + Guardian wallet) | **Yes** (pauses & unpauses Testnet Vault) | `[ ] PASS  [ ] FAIL` |
| **Day 9** | 2026-12-19 | **`RISK_REDUCER_ROLE` Lower Cap + Restore via Timelock** | No (Testnet admin wallet) | **Yes** (Testnet Vault on-chain config) | `[ ] PASS  [ ] FAIL` |
| **Day 10** | 2026-12-20 | **`RISK_REDUCER_ROLE` Remove Validator + Restore 2-of-3 via Timelock** | No (Testnet admin wallet) | **Yes** (Testnet Vault validator set) | `[ ] PASS  [ ] FAIL` |
| **Day 11** | 2026-12-21 | **Hit On-Chain Total Deposit Cap (`maxTotalDepositWei`)** | No (Testnet admin + MetaMask) | **Yes** (temp low Testnet cap + restore) | `[ ] PASS  [ ] FAIL` |
| **Day 12** | 2026-12-22 | **Hit On-Chain Daily Outflow Cap (`maxDailyWithdrawWei`)** | No (Testnet admin + Web Wallet) | **Yes** (temp low Testnet cap + restore) | `[ ] PASS  [ ] FAIL` |
| **Day 13** | 2026-12-23 | **Quiet 24h Pre-Signoff Stability Day (Zero Touch)** | No | **No** | `[ ] PASS  [ ] FAIL` |

---

## Exact Commands & Expected Results Per Day

### Day 2 (2026-12-12) — One Signer Down (2-of-3 Liveness)
- **Physical:** No | **Touches stack:** Yes
- **Commands:**
  ```bash
  ssh sirius-server "docker stop sirius-clob-bsc-signer-3-1"
  # Submit a 0.02 wBNB withdrawal in Web Wallet -> wait 60s -> verify COMPLETED:
  curl -sS "https://sirius-server.tail4843ae.ts.net/api/bridge/transfers?limit=3"
  # Restore signer 3:
  ssh sirius-server "docker start sirius-clob-bsc-signer-3-1"
  bash ~/soak-tools/soak_daily_check.sh
  ```
- **Expected result:** Withdrawal reaches **`COMPLETED`** on BSC with 2 signatures (`bsc-signer-1` + `bsc-signer-2`). After restart, `soak_daily_check.sh` reports `3/3` signers healthy.

### Day 3 (2026-12-13) — Two Signers Down (Fail-Closed + Auto-Recovery)
- **Physical:** No | **Touches stack:** Yes
- **Commands:**
  ```bash
  ssh sirius-server "docker stop sirius-clob-bsc-signer-2-1 sirius-clob-bsc-signer-3-1"
  # Submit a 0.02 wBNB withdrawal in Web Wallet, then probe verify with its Sirius tx hash:
  curl -sS -X POST "https://sirius-server.tail4843ae.ts.net/api/bridge/withdraw/verify" \
    -H "Content-Type: application/json" -d '{"siriusTxHash":"<SIRIUS_TX_HASH>"}' && echo ""
  # Restore both signers and wait 40s for automatic recovery:
  ssh sirius-server "docker start sirius-clob-bsc-signer-2-1 sirius-clob-bsc-signer-3-1"
  sleep 40
  curl -sS "https://sirius-server.tail4843ae.ts.net/api/bridge/transfers?limit=3"
  ```
- **Expected result:** While 2 signers are stopped, API refuses with **`INSUFFICIENT_REMOTE_QUORUM`** (`1/2`) and sends **0** BSC txs. Within 40s after starting signers 2 & 3, the withdrawal automatically completes to **`COMPLETED`** on BSC.

### Day 4 (2026-12-14) — Full ThinkPad Reboot & RAM-Key Unlock
- **Physical:** Yes (recommended nearby in case of boot prompt) | **Touches stack:** Yes
- **Commands:**
  ```bash
  ssh -t sirius-server "sudo reboot"
  # Wait ~90 seconds for ThinkPad + Tailscale to reconnect, then verify RAM secrets were WIPED:
  ssh -t sirius-server "sudo bash /opt/sirius-clob/scripts/unlock_thinkpad_ram_keys.sh --status"
  # Unlock RAM secrets & bring up stack:
  ssh -t sirius-server "sudo SIRIUS_COMPOSE_FILE=/opt/sirius-clob/docker-compose.testnet-2of3-soak.yml bash /opt/sirius-clob/scripts/unlock_thinkpad_ram_keys.sh --up"
  bash ~/soak-tools/soak_daily_check.sh
  ```
- **Expected result:** Immediately after reboot, `/run/sirius-secrets` shows **`UNMOUNTED`** and zero bridge containers auto-started (`restart: no`). After entering your `age` passphrase, all containers start cleanly, `check_no_keys_on_disk.sh` passes, and `soak_daily_check.sh` returns `GREEN/WARN` (zero RED).

### Day 5 (2026-12-15) — 30-Minute Network Loss & Dead-Man's-Switch Alert
- **Physical:** Yes (unplug ThinkPad Ethernet cable for 30 min) | **Touches stack:** Yes
- **Commands:**
  1. Unplug the ThinkPad's Ethernet cable (`enp0s25`) and note the exact time (`T0`).
  2. Wait **30 minutes**. Confirm you receive alerts from:
     - **Cloudflare External Watchtower** → Telegram `EXTERNAL WATCHTOWER: API UNREACHABLE (testnet2)` within ~10–15 min.
     - **UptimeRobot** → Down alert within ~5 min.
  3. Plug Ethernet back in. Wait 2 minutes, then run:
     ```bash
     bash ~/soak-tools/soak_daily_check.sh
     ```
- **Expected result:** External alerts fire on your phone within 15 minutes while ThinkPad is offline. After reconnecting Ethernet, Tailscale Funnel recovers automatically without manual restart, zero containers crashed, and `soak_daily_check.sh` returns healthy.

### Day 6 (2026-12-16) — Quiet Observation Day
- **Physical:** No | **Touches stack:** No
- **Commands:**
  ```bash
  bash ~/soak-tools/soak_daily_check.sh
  bash ~/soak-tools/soak_canary.sh
  ```
- **Expected result:** Zero restarts, RAM/disk flat, canary deposit + withdrawal both `COMPLETED`.

### Day 7 (2026-12-17) — Paper `age`-Key R2 Backup Restore Drill + Day-7 Report
- **Physical:** Yes (retrieve your printed `AGE-SECRET-KEY-1...` from your safe) | **Touches stack:** No (restores strictly into `/tmp`)
- **Commands:**
  ```bash
  ssh -t sirius-server "sudo bash /opt/sirius-clob/scripts/verify_latest_r2_backup.sh"
  ```
  *(Or manually download latest `.tar.gz.age` from R2 into `/tmp/restore-drill/`, decrypt with `age -d`, run `sqlite3 clob_state.db "PRAGMA integrity_check;"` + `SELECT COUNT(*) FROM bridge_transfers;`, then `rm -rf /tmp/restore-drill/` so your paper key never stays on disk!)*
- **Expected result:** Latest R2 encrypted backup decrypts cleanly with your paper key, `PRAGMA integrity_check` returns `ok`, `bridge_transfers` row count matches live DB, and `/tmp/restore-drill/` is wiped afterwards. Fill out `docs/SOAK_DAY7_DAY14_REPORT_TEMPLATE.md` and send to Claude!

### Day 8 (2026-12-18) — Phone Guardian Pause Drill #2 (Primary RPC Blocked — Fail-Open)
- **Physical:** Yes (Phone MetaMask Mobile + Guardian wallet + MacBook/DevTools or DNS block) | **Touches stack:** Yes (pauses & unpauses Testnet Vault)
- **Commands / Steps:**
  1. Block primary RPC `bsc-testnet-rpc.publicnode.com` (e.g., via phone DNS/AdGuard rule, or in desktop Chrome DevTools → Network → right-click `bsc-testnet-rpc.publicnode.com` → *Block request domain* using MetaMask).
  2. Open `https://web-wallet-exchange.igorgoc.workers.dev/guardian-pause.html` (time how many seconds from open to confirmed pause!).
  3. Confirm it falls back to secondary RPC / wallet `eth_call` (or shows **Fail-Open** if all RPCs blocked), tap **2. EMERGENCY PAUSE VAULT**, confirm tx.
  4. Verify Watchtower sends Telegram `BRIDGE VAULT Paused (testnet2)` alert within 10 min.
  5. Unpause via Testnet Admin (`UNPAUSER_ROLE`):
     ```bash
     # From your MacBook with Testnet admin key ONLY (never on ThinkPad):
     cast send 0x1602f94cB0e3A989F2C6e3bAd99c2C85b21860f3 "unpause()" \
       --rpc-url https://bsc-testnet-rpc.publicnode.com --private-key "$TESTNET_ADMIN_PK"
     ```
- **Expected result:** Pause completes in **< 120 seconds** despite primary RPC being blocked; Telegram `Paused` alert arrives within 10 min; after `unpause()`, `status.sh` shows `Bridge vault is ACTIVE`.

### Day 9 (2026-12-19) — `RISK_REDUCER_ROLE` Lower Cap + Restore via Timelock
- **Physical:** No | **Touches stack:** Yes (Testnet Vault on-chain parameters)
- **Commands:**
  ```bash
  VAULT=0x1602f94cB0e3A989F2C6e3bAd99c2C85b21860f3
  TL=0x8D06a6D31B625FD143deE45179e21B7E324EB9a0
  RPC=https://bsc-testnet-rpc.publicnode.com
  ZERO=0x0000000000000000000000000000000000000000

  # 1. Immediate reduce-only emergency lower (BNB single cap 10 -> 1, daily 50 -> 5, totalDeposit 500 -> 100):
  cast send "$VAULT" "emergencyLowerCaps(address,uint256,uint256,uint256)" \
    "$ZERO" 1000000000000000000 5000000000000000000 100000000000000000000 \
    --rpc-url "$RPC" --private-key "$TESTNET_ADMIN_PK"

  # 2. Verify Watchtower alerts `EmergencyCapsLowered` within 10 min!
  # 3. Restore original Testnet BNB caps through BridgeTimelock (300s delay):
  DATA=$(cast calldata "configureToken(address,bool,uint256,uint256,uint256,uint256,uint256,uint16)" \
    "$ZERO" true 10000000000000000 10000000000000000000 50000000000000000000 500000000000000000000 2000000000000000 15)
  SALT=0x0000000000000000000000000000000000000000000000000000000000000009
  cast send "$TL" "schedule(address,uint256,bytes,bytes32,bytes32,uint256)" \
    "$VAULT" 0 "$DATA" 0x0000000000000000000000000000000000000000000000000000000000000000 "$SALT" 300 \
    --rpc-url "$RPC" --private-key "$TESTNET_ADMIN_PK"
  # Wait 310 seconds (verify Watchtower alerts `CallScheduled`!), then execute:
  sleep 310
  cast send "$TL" "execute(address,uint256,bytes,bytes32,bytes32)" \
    "$VAULT" 0 "$DATA" 0x0000000000000000000000000000000000000000000000000000000000000000 "$SALT" \
    --rpc-url "$RPC" --private-key "$TESTNET_ADMIN_PK"
  ```
- **Expected result:** `emergencyLowerCaps` succeeds immediately (0 delay); Watchtower fires Telegram alerts for `EmergencyCapsLowered`, `CallScheduled`, `CallExecuted`, and `TokenConfigured`; caps return to `10 / 50 / 500 BNB`.

### Day 10 (2026-12-20) — `RISK_REDUCER_ROLE` Remove Validator + Restore 2-of-3 via Timelock
- **Physical:** No | **Touches stack:** Yes (Testnet Vault validator set)
- **Commands:**
  ```bash
  VAULT=0x1602f94cB0e3A989F2C6e3bAd99c2C85b21860f3
  TL=0x8D06a6D31B625FD143deE45179e21B7E324EB9a0
  RPC=https://bsc-testnet-rpc.publicnode.com
  V1=0x22c89De9Cf91260B9EE9a563C04e2b45E4934E27
  V2=0x6Ee6220Ed7C334560A4fa70cDd7dbF040e798De8
  V3=0xD36DdccA1dE1e2328A1Db1cc1Dc2c91bEF9A8C34

  # 1. Immediately remove validator #3 via RISK_REDUCER_ROLE (drops set from 2-of-3 -> 2-of-2; note: still safe on Testnet!):
  cast send "$VAULT" "emergencyRemoveValidator(address)" "$V3" \
    --rpc-url "$RPC" --private-key "$TESTNET_ADMIN_PK"
  cast call "$VAULT" "validatorCount()(uint256)" --rpc-url "$RPC"   # Expect 2

  # 2. Verify a small 0.02 wBNB withdrawal STILL completes via V1 + V2 (2-of-2)!
  # 3. Restore all 3 validators (2-of-3) through BridgeTimelock (300s delay):
  DATA=$(cast calldata "setValidatorSet(address[],uint256)" "[$V1,$V2,$V3]" 2)
  SALT=0x0000000000000000000000000000000000000000000000000000000000000010
  cast send "$TL" "schedule(address,uint256,bytes,bytes32,bytes32,uint256)" \
    "$VAULT" 0 "$DATA" 0x0000000000000000000000000000000000000000000000000000000000000000 "$SALT" 300 \
    --rpc-url "$RPC" --private-key "$TESTNET_ADMIN_PK"
  sleep 310
  cast send "$TL" "execute(address,uint256,bytes,bytes32,bytes32)" \
    "$VAULT" 0 "$DATA" 0x0000000000000000000000000000000000000000000000000000000000000000 "$SALT" \
    --rpc-url "$RPC" --private-key "$TESTNET_ADMIN_PK"
  cast call "$VAULT" "validatorCount()(uint256)" --rpc-url "$RPC"   # Expect 3
  ```
- **Expected result:** `emergencyRemoveValidator` succeeds immediately and triggers Telegram `EmergencyValidatorRemoved` alert; 2-of-2 liveness holds; Timelock restores 3 validators after 300s and triggers `ValidatorSetUpdated` alert.
  *(Note: On Mainnet with prefix `'X'`, Solidity enforces `>= 3` validators so `emergencyRemoveValidator` requires starting with `>= 4` or `3-of-5` validators to remove one.)*

### Day 11 (2026-12-21) — Hit On-Chain Total Deposit Cap (`maxTotalDepositWei`)
- **Physical:** No | **Touches stack:** Yes (temp Testnet cap + restore)
- **Commands:**
  1. Lower Testnet BNB `maxTotalDepositWei` via `emergencyLowerCaps` to `currentVaultBalance + 0.005 BNB` (e.g., `0.472 BNB`).
  2. Attempt a `0.02 tBNB` deposit via MetaMask (or `cast call` / `cast send` `depositBNB`).
  3. **Expected result:** On-chain tx reverts with **`TotalDepositCapExceeded`** — zero funds accepted above ceiling!
  4. Restore `maxTotalDepositWei` back to `500 BNB` via `BridgeTimelock` (`schedule` → wait 310s → `execute`, same pattern as Day 9).

### Day 12 (2026-12-22) — Hit On-Chain Daily Outflow Cap (`maxDailyWithdrawWei`)
- **Physical:** No | **Touches stack:** Yes (temp Testnet cap + restore)
- **Commands:**
  1. Lower Testnet BNB `maxSingleWithdrawWei` to `0.02 BNB` and `maxDailyWithdrawWei` to `0.02 BNB` via `emergencyLowerCaps`.
  2. Withdraw `0.02 wBNB` (succeeds; hits 100% of daily cap — confirm Watchtower fires **80%+ daily cap warning**!).
  3. Attempt a second `0.02 wBNB` withdrawal immediately.
  4. **Expected result:** Second withdrawal reverts on-chain with **`DailyWithdrawCapExceeded`** while vault stays solvent and intact!
  5. Restore `maxSingleWithdrawWei = 10 BNB` and `maxDailyWithdrawWei = 50 BNB` via `BridgeTimelock` (`schedule` → wait 310s → `execute`).

### Day 13 (2026-12-23) — Quiet 24-Hour Pre-Signoff Stability Day
- **Physical:** No | **Touches stack:** No
- **Commands:**
  ```bash
  bash ~/soak-tools/soak_daily_check.sh
  ```
- **Expected result:** Clean 24 hours with zero manual touch, zero restarts, fresh R2 backup, green Watchtower & healthchecks.io — ready for Day 14 sign-off!
