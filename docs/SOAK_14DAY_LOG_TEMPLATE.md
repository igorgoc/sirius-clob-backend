# 14-Day Mainnet-Shaped Testnet Soak Log Template *(Historical Pre-Mainnet Record)*

> **Archived Pre-Mainnet Soak Record:** Superseded by live Mainnet launch tracking (Backend `rc-16.4` / Frontend `rc-15.2`, `docs/MAINNET_LAUNCH_RUNBOOK.md`).

> **Goal:** Run the Mainnet-shaped 2-of-3 Testnet stack (`docs/TESTNET_2OF3_SOAK_GUIDE.md` + isolated `bsc-signer-1..3` from `docs/ISOLATED_BSC_SIGNER_MIGRATION_RUNBOOK.md`) on `sirius-server` with zero Sev-1/Sev-2 failures before touching Mainnet.
>
> **Release Candidate & Hard Soak Freeze Rule (`rc-4`):**
> - **Day 1 = the deploy day of tag `rc-4`** on `sirius-server`. Earlier pre-`rc-4` days do not count toward the 14-day soak window.
> - **Recorded Release Candidate Tags (never move existing tags):**
>   - `rc-1`: backend `7c9107d`, frontend `a79f9b3` (initial RC; surfaced expired-deadline `QUORUM_SIGNED -> BURNED` re-sign bug + unwired `telegram.env`)
>   - `rc-1.1`: backend `06ca09e`, frontend `a79f9b3` (fixed B-1/B-2/B-3; 10-user live soak test surfaced stale Sirius RPC failover + premature `COMPLETED` before Sirius confirmation)
>   - `rc-1.2`: backend `31fd335`, frontend `a79f9b3` (height-aware Sirius RPC selection + confirmed-only `BSC_TO_SIRIUS` finality + safe expired/failed retry; passed 10-user E2E, Test A trading, and Test B kill-1/kill-2 signer drills)
>   - `rc-2`: backend `0c0b440`, frontend `b6dca20` (Hunt #4/#5/#6 hardening; passed 10-user live E2E + live bridge withdrawal proof)
>   - `rc-3`: backend `e8cb2b7`, frontend `4815fb0` (Hunt #4/#5/#6/#7/#8 hardening: write-ahead pre-signed Sirius hash + unconfirmed check, mandatory frontend pre-sign intent/CANCEL/2-hop bounds, ungated ADD & eviction protection, real Sirius tip freshness, legacy swap relayer OFF, fail-closed vault, real `GIT_COMMIT`)
>   - `rc-4`: backend `961fdd2`, frontend `2542a08` (Hunt #9/#10 Tier 1+2 hardening)
>   - `rc-4.1`: backend `9c12557`, frontend `2542a08` (removed plaintext HTTP Sirius RPC from `docker-compose.testnet-2of3-soak.yml` to match M-6 HTTPS-only signer startup guard)
>   - `rc-5`: backend `<record merge commit hash upon tagging rc-5>`, frontend `<record merge commit hash upon tagging rc-5>` (Hunt #11 Internal Cold Red-Team full Tier 1+2+3 hardening: frontend client-pinned bridge contracts/addresses/mosaics + local CREATE2 deposit verifier [C-1]; frontend mandatory `ExchangeOfferType` direction check, user-derived `requestedBaseAtomic`, mandatory `limitPrice`/slippage bound on MARKET+LIMIT, strict `CANCEL` offerType & `cosignGaslessL1Aggregate` bounds [C-2/H-9]; `backup_encrypted.sh` & `verify_latest_r2_backup.sh` fail-closed on `clob_state.db` + isolated signer journals [H-1]; `verifySiriusTipFreshness` block-wall-time past Catapult deadline + `onBeforeBroadcast` +60s margin + pre-`deliverFn` on-chain idempotency check [H-2]; 30-min quantized withdrawal deadlines + `409 DEADLINE_STILL_ACTIVE` convergence [H-3]; strict-majority Sirius RPC consensus + `tx.version` & conservative `max(txHeight)` in signer daemon [H-4]; Mainnet single-withdraw cap parity `0.25 BNB`/`100 USDT` + required `BSC_MAINNET_*_MAX_SINGLE` boot guard [H-5]; Cloudflare Watchtower `/mosaic` 404 failover, fail-closed unknown token, forbidden burn-sender check, KV cursor hold before unverified blocks & strict heartbeat gating [H-6/M-4]; shared proxy-aware IPv6 `/64` `client_ip.js` across HTTP & WS hub [H-7/M-5]; 2-hop `MAX_2HOP_LEGS_PER_HOP=25` + `SELL BNB` back-propagation [H-8]; strict whole-XPX `>=1` & `0.001 BNB` quote validation [M-1]; withdrawal relay `LIMIT 25` rotation + DB burn re-sign + `sweepWatchedForwarders` bounded 50-row RPC-success-only marking & immediate USDT indexing [M-2/M-3]; legacy `/heartbeat*` `410` disconnect + bounded `candlesReadCache` + strict Sirius address regex [M-6/M-7]; `update_sirius.sh` 2-of-3 signer `/health` check + `setup_server.sh` alignment [M-8]; uniform `/replace-plan`+`/gasless/quote` pair/fat-finger validation, CSP fallback BSC RPCs, telemetry-gated cache refresh & safe relative `/dex` redirect [L-1/L-2/L-3])
> - **Pre-Mainnet Backlog (explicitly tracked, not active on launch money path):**
>   - Bind real Cloudflare KV namespace ID (`WATCHTOWER_KV`) in `cloudflare-watchtower/wrangler.toml` so `scan_gap` cursor persists across cron ticks
>   - Verify zero reuse of 66 historical dev/testnet `cluster/` keys in git history (S-1) and scrub git history (`git filter-repo`) or cut clean Mainnet release repo before public Mainnet launch
>   - Optional pre-audit Solidity tightening: enforce `len >= 3 && threshold >= 2` in `SiriusBridgeVault.sol` for all prefixes (Mainnet `'X'` already enforces it + Safe multisig + 24h Timelock)
>   - Legacy modules OFF at Mainnet launch (`docs/MAINNET_LAUNCH_SCOPE.md`): off-chain CLOB `batch_settler`, gasless sponsor, 5-tier MM, testnet deterministic BFT oracle keys
> - **Hard Soak Freeze Rule:** From `rc-4` deploy onward, the freeze is **HARD** for 14 consecutive days. **Only High-severity fund-safety fixes are allowed during the soak**, and **each deployed fix gets a new tag (`rc-4.1`, `rc-5`, ...) and resets the 14-day soak clock back to Day 1**.
>
> **Target Contracts:**
> - Vault v4: `0x1602f94cB0e3A989F2C6e3bAd99c2C85b21860f3`
> - BridgeTimelock: `0x8D06a6D31B625FD143deE45179e21B7E324EB9a0`
> - Phone Guardian: `0xc2be0f77ff7688437e276ab52f91d830185e5b83`

---

## Pre-Soak Gate (Must Pass Before `rc-1.1` Day 1)
- [ ] Both repos tagged (`rc-1` baseline: backend `7c9107d`, frontend `a79f9b3`; `rc-1.1` backend hotfix deployed from green-CI `main` on `sirius-server` with pre-restart `VACUUM INTO` backup verified)
- [ ] Phone Guardian `pause_drill.js` completed on `0x1602...60f3` in **< 120 seconds** (AND zero-Cloudflare backup path in `docs/EMERGENCY_PAUSE_RUNBOOK.md` bookmarked on phone) — Recorded time: `___ s`
- [ ] Vault unpaused and verified `paused() == false`
- [ ] Vault rotated to **2-of-3** via `BridgeTimelock` (300s) (`testnet_rotate_to_2of3_timelock.js`)
- [ ] RAM-only `tmpfs` unlock tested across a real ThinkPad reboot (`unlock_thinkpad_ram_keys.sh --status` showed `UNMOUNTED` after reboot, `tmpfs` after unlock)
- [ ] Isolated `bsc-signer-1..3` containers running on dedicated `bsc-signer-net`, `clob-api` mounts **zero** validator keys, and `/api/bridge/info` shows `"mode": "isolated_local_signers"`
- [ ] At least 1 deposit + 1 withdrawal verified through the isolated 2-of-3 signers (`docs/ISOLATED_BSC_SIGNER_MIGRATION_RUNBOOK.md`)
- [ ] Cloudflare External Watchtower (`sirius-external-watchtower`) pinging `healthchecks.io` every 10 minutes (solid GREEN)

---

## Daily 5-Minute Check Routine (Run Once Every Day)

```bash
# 1. API health & uptime
curl -sf https://sirius-server.tail4843ae.ts.net/api/clob/health

# 2. Container uptime & zero unexpected restarts (clob-api + bsc-signer-1..3)
ssh sirius-server "docker compose -f /opt/sirius-clob/docker-compose.testnet-2of3-soak.yml ps && free -h && df -h /"

# 3. RAM-only secrets intact & zero plaintext keys on disk / Docker metadata
ssh -t sirius-server "sudo bash /opt/sirius-clob/scripts/unlock_thinkpad_ram_keys.sh --status && sudo bash /opt/sirius-clob/scripts/check_no_keys_on_disk.sh"

# 4. Nightly encrypted R2 backup exists for today
ssh sirius-server "rclone ls r2:sirius-clob-backups | tail -n 3"

# 5. Check for any stuck/failed bridge transfers in SQLite
ssh sirius-server "docker exec sirius-clob-clob-api-1 node -e 'const D=require(\"better-sqlite3\");const db=new D(\"/app/cluster/clob_state.db\",{readonly:true});console.log(db.prepare(\"SELECT status, COUNT(*) as n FROM bridge_transfers GROUP BY status\").all());'"

# 6. Verify external Cloudflare Watchtower & healthchecks.io are green
curl -sf https://sirius-external-watchtower.igorgoc.workers.dev/health && echo ""
```

*(Also perform at least **1 small live deposit + 1 small live withdrawal** on Days 1, 4, 7, 10, and 14, and **1 paper `age` backup restore drill** on Day 7.)*

---

## What Counts as a FAIL (Resets the 14-Day Clock)

Any of the following is an **automatic soak FAIL** — stop, fix root cause, add a regression test, and **restart Day 1**:

1. **Solvency / Accounting Mismatch:** Vault `backingReserveWei` drops below circulating Testnet bridged supply for BNB or USDT, or any double-mint / double-payout occurs.
2. **Stuck Transfer (> 10 minutes):** Any valid deposit or withdrawal remains stuck in `CONFIRMING` or `QUORUM_SIGNED` for more than 10 minutes without self-recovering.
3. **Unexplained Container Crash / OOM / Restart:** Any of `bsc-signer-1`, `bsc-signer-2`, `bsc-signer-3`, or `clob-api` restarts unexpectedly, leaks memory (>80% RAM), or fills disk (>85%).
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
