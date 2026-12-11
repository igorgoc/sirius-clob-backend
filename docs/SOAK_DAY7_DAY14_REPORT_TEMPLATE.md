# Sirius `rc-1` Soak Report Template (Paste to Claude on Day 7 & Day 14)

```text
=== SIRIUS rc-1 SOAK REPORT — DAY [7 / 14] ===
Report Date (UTC) : YYYY-MM-DD
Soak Start (Day 1): 2026-12-11
Backend Tag / SHA : rc-1 -> 7c9107d (deployed unchanged? YES / NO)
Frontend Tag / SHA: rc-1 -> a79f9b3 (deployed unchanged? YES / NO)
Any runtime changes or restarts during window?: NONE / [list exact commit & reason]

1. SOAK CSV SUMMARY (paste last 7 or 14 rows of ~/soak-tools/soak_log.csv):
date_utc,overall_status,api_ok,non_terminal_transfers,max_container_restarts,ram_used_pct,disk_used_pct,load_1m,r2_backup_age_h,watchtower_ok,hc_last_ping_min,signers_ok,zero_keys_ok,notes
...

2. CURRENT LIVE SNAPSHOT (paste output of `status.sh` + `check_no_keys_on_disk.sh`):
- status.sh overall       : ALL GREEN / [RED items]
- check_no_keys_on_disk.sh: PASS / FAIL
- Container restarts      : clob-api=0, bsc-signer-1=0, bsc-signer-2=0, bsc-signer-3=0
- Host resources (now)    : RAM ___% | Disk ___% | Load ___ | Temp ___°C
- Transfers by status     : COMPLETED=___, non-terminal=___
- R2 backup age           : ___ hours (latest filename: ___)
- Cloudflare Watchtower   : UP / DOWN | healthchecks.io last ping: ___ min ago

3. ALERTS THAT FIRED (Telegram / UptimeRobot / healthchecks.io):
- Expected (from drills)  : [date/time, alert text]
- Unexpected              : NONE / [date/time, alert text, root cause]

4. DRILLS COMPLETED & RESULTS:
- Day 2  (1 Signer Down — 2-of-3 liveness)      : PASS / FAIL / PENDING  (notes: ___)
- Day 3  (2 Signers Down — fail-closed/recovery): PASS / FAIL / PENDING  (notes: ___)
- Day 4  (ThinkPad Reboot + RAM Unlock)         : PASS / FAIL / PENDING  (notes: ___)
- Day 5  (30-min Network Loss + Alerts)         : PASS / FAIL / PENDING  (alert delay: ___ min)
- Day 7  (Paper age-key R2 Restore Drill)       : PASS / FAIL / PENDING  (integrity_check: ___)
- Day 8  (Phone Pause Drill #2, RPC Blocked)    : PASS / FAIL / PENDING  (pause time: ___ s)
- Day 9  (Risk Reducer Lower Cap + Timelock)    : PASS / FAIL / PENDING  (notes: ___)
- Day 10 (Risk Reducer Remove Val + Timelock)   : PASS / FAIL / PENDING  (notes: ___)
- Day 11 (Hit Deposit Cap)                      : PASS / FAIL / PENDING  (notes: ___)
- Day 12 (Hit Daily Outflow Cap)                : PASS / FAIL / PENDING  (notes: ___)

5. CANARY RUNS (`soak_canary.sh`):
- Total runs: ___ | Passed: ___ | Failed: ___
- Typical end-to-end latency: Deposit ___s | Withdrawal ___s

6. ANYTHING ODD / ANOMALIES / OPEN QUESTIONS FOR CLAUDE:
- [e.g. RPC hiccups, memory slope, stuck rows, latency spikes, or "None"]

7. OPERATOR VERDICT FOR THIS MILESTONE:
- [ ] Day 7 PASS — continue frozen soak to Day 14
- [ ] Day 14 PASS — soak complete, ready to review Post-Soak Backlog & Mainnet Go/No-Go
- [ ] FAIL / HOTFIX NEEDED — reset clock to Day 1 under new tag rc-___
```
