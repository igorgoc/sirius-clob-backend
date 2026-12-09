# 14-Day Mainnet-Shaped Testnet Soak Log Template

> **Goal:** Run the Mainnet-shaped 2-of-3 Testnet stack (`docs/TESTNET_2OF3_SOAK_GUIDE.md`) on `sirius-server` for **14 consecutive days** with zero Sev-1/Sev-2 failures before touching Mainnet.
>
> **Target Contracts:**
> - Vault v4: `0x1602f94cB0e3A989F2C6e3bAd99c2C85b21860f3`
> - BridgeTimelock: `0x8D06a6D31B625FD143deE45179e21B7E324EB9a0`
> - Phone Guardian: `0xc2be0f77ff7688437e276ab52f91d830185e5b83`

---

## Pre-Soak Gate (Must Pass Before Day 1)
- [ ] Phone Guardian `pause_drill.js` completed on `0x1602...60f3` in **< 120 seconds** — Recorded time: `___ s`
- [ ] Vault unpaused and verified `paused() == false`
- [ ] Vault rotated to **2-of-3** via `BridgeTimelock` (300s) (`testnet_rotate_to_2of3_timelock.js`)
- [ ] RAM-only `tmpfs` unlock tested across a real ThinkPad reboot (`unlock_thinkpad_ram_keys.sh --status` showed `UNMOUNTED` after reboot, `tmpfs` after unlock)
- [ ] At least 1 deposit + 1 withdrawal verified through the 2-of-3 path (`verify_testnet_2of3_soak.js`)

---

## Daily 5-Minute Check Routine (Run Once Every Day)

```bash
# 1. API health & uptime
curl -sf https://sirius-server.tail4843ae.ts.net/api/clob/health

# 2. Container uptime & zero unexpected restarts
ssh sirius-server "docker ps --format 'table {{.Names}}\t{{.Status}}' && free -h && df -h /"

# 3. RAM-only secrets intact & zero plaintext keys on disk / Docker metadata
ssh -t sirius-server "sudo bash /opt/sirius-clob/scripts/unlock_thinkpad_ram_keys.sh --status && sudo bash /opt/sirius-clob/scripts/check_no_keys_on_disk.sh"

# 4. Nightly encrypted R2 backup exists for today
ssh sirius-server "rclone ls r2:sirius-clob-backups | tail -n 3"

# 5. Check for any stuck/failed bridge transfers in SQLite
ssh sirius-server "docker exec sirius-testnet2-api node -e 'const D=require(\"better-sqlite3\");const db=new D(\"/app/cluster/clob_state.db\",{readonly:true});console.log(db.prepare(\"SELECT status, COUNT(*) as n FROM bridge_transfers GROUP BY status\").all());'"
```

*(Also perform at least **1 small live deposit + 1 small live withdrawal** on Days 1, 4, 7, 10, and 14, and **1 paper `age` backup restore drill** on Day 7.)*

---

## What Counts as a FAIL (Resets the 14-Day Clock)

Any of the following is an **automatic soak FAIL** — stop, fix root cause, add a regression test, and **restart Day 1**:

1. **Solvency / Accounting Mismatch:** Vault `backingReserveWei` drops below circulating Testnet bridged supply for BNB or USDT, or any double-mint / double-payout occurs.
2. **Stuck Transfer (> 10 minutes):** Any valid deposit or withdrawal remains stuck in `CONFIRMING` or `QUORUM_SIGNED` for more than 10 minutes without self-recovering.
3. **Unexplained Container Crash / OOM / Restart:** Any of `signer-1`, `signer-2`, `signer-3`, or `clob-api` restarts unexpectedly, leaks memory (>80% RAM), or fills disk (>85%).
4. **Silent Alert Failure:** A simulated or real outage fails to trigger Telegram / UptimeRobot / healthchecks.io within 10 minutes.
5. **Backup Failure:** Nightly `age`-encrypted R2 backup misses a day OR fails the Day-7 restore verification (`scripts/verify_latest_r2_backup.sh`).
6. **Secret Hygiene Failure:** Any `*_PK` or keystore passphrase found plaintext on SSD outside RAM `tmpfs` (`/run/sirius-secrets`).

*(Minor transient public RPC hiccups that automatically fail over and recover within < 2 minutes are **not** a fail — log them in Notes.)*

---

## 14-Day Sign-Off Table

| Day | Date | API & Containers OK? | RAM Secrets OK? | R2 Backup Today? | Stuck Txs = 0? | Live Tx / Drill Done? | Result (PASS/FAIL) | Notes |
|---|---|---|---|---|---|---|---|---|
| 1 | | [ ] | [ ] | [ ] | [ ] | Deposit + Withdraw | | |
| 2 | | [ ] | [ ] | [ ] | [ ] | — | | |
| 3 | | [ ] | [ ] | [ ] | [ ] | — | | |
| 4 | | [ ] | [ ] | [ ] | [ ] | Deposit + Withdraw | | |
| 5 | | [ ] | [ ] | [ ] | [ ] | — | | |
| 6 | | [ ] | [ ] | [ ] | [ ] | — | | |
| 7 | | [ ] | [ ] | [ ] | [ ] | Deposit + Withdraw + R2 Restore Drill | | |
| 8 | | [ ] | [ ] | [ ] | [ ] | — | | |
| 9 | | [ ] | [ ] | [ ] | [ ] | — | | |
| 10 | | [ ] | [ ] | [ ] | [ ] | Deposit + Withdraw | | |
| 11 | | [ ] | [ ] | [ ] | [ ] | — | | |
| 12 | | [ ] | [ ] | [ ] | [ ] | — | | |
| 13 | | [ ] | [ ] | [ ] | [ ] | — | | |
| 14 | | [ ] | [ ] | [ ] | [ ] | Deposit + Withdraw + Final Review | | |

**Mainnet Go/No-Go Sign-Off:** All 14 days `PASS`, Day-7 R2 restore verified, Phone Pause Drill < 120s → **GO for Mainnet Capped Beta.**
