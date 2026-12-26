# Sirius DEX & BSC Bridge — Mainnet Private Solo Launch Runbook (`rc-14`)

> **Release Discipline:** Never deploy untagged moving `main`. Deploy ONLY the exact frozen **`rc-14`** release tags recorded in Section 1 below.
>
> **Core Rule — Empty-Vault Gates First:** Every single safety control (Phone Pause + Safe Unpause, 48h Timelock `schedule + cancel`, ThinkPad Reboot + RAM Unlock, Mainnet External Watchtowers + real Telegram test alert, local ThinkPad `systemd` heartbeat, and 4–12 hours of quiet empty-vault observation) MUST pass **while the BSC Vault holds `$0`** — *before* you send your first real deposit!

---

## 1. Frozen Release Candidate (`rc-14`) Verification

`rc-14` closes the 3 residual Medium findings and 1 Low observation from Astra AI's independent `rc-13` remediation audit (0 Critical, 0 High remaining; zero Solidity contract changes since `rc-13`).

| Repository | Deploy Tag | What Changed Since `rc-13` |
|---|---|---|
| **`sirius-clob-backend`** | **`rc-14`** | **RC13-M-01:** Watchtower requires durable `WATCHTOWER_KV` + explicit `BSC_VAULT_DEPLOY_BLOCK` on Mainnet, fails closed (no fallback scan, no cursor advance, `heartbeatOk=false`, CRITICAL alert) on KV read error, corrupt cursor, ahead-of-tip cursor, or KV write error. **RC13-L-01:** `dedupeDistinctHostUrls` normalizes on `URL.hostname` (ignoring `:port`) so same-host different-port URLs never count as independent endpoints. **L-02:** Tightened `unlock_thinkpad_ram_keys.sh` Mainnet swap check to require zero disk-backed swap (removing filename-based `*crypt*` heuristic). |
| **`web-wallet-exchange`** | **`rc-14`** | **RC13-M-02:** Guardian receipt verification strictly requires canonical 32-byte `transactionHash`, 20-byte `to` matching captured vault, valid `blockHash`, `blockNumber > 0`, and `status === 0x1/0x0` (zero truthiness-skip); verifies `eth_chainId` per public RPC; locks `(capturedNet, capturedVault, capturedTxHash)` across confirmation polling & handles mid-flight UI network switches cleanly. **RC13-M-03:** Wallet-scoped encrypted remote harvesting keys are now stored inside the single `sw` wallet record and committed in one single atomic `localStorage.setItem('sw', ...)` write (crash-safe & atomic under persistent storage failure, with seamless legacy `sirius_remote_key_*` migration), plus `commitAtomicStorageWrites` verifies every rollback key via readback and surfaces explicit `RECOVERY REQUIRED` errors if rollback cannot complete. |

**Tagging Commands (run on MacBook right after both `rc-14` PRs merge):**
```bash
# Backend (sirius-clob-backend)
cd /Users/igorgoc/Projects/sirius-clob-backend && git checkout main && git pull --ff-only
git tag -a rc-14 -m "rc-14: Astra RC-13 residuals (RC13-M-01, RC13-L-01, L-02)" && git push origin rc-14
git rev-parse --short 'rc-14^{commit}'

# Frontend (web-wallet-exchange)
cd /Users/igorgoc/Projects/web-wallet-exchange && git checkout main && git pull --ff-only
git tag -a rc-14 -m "rc-14: Astra RC-13 residuals (RC13-M-02, RC13-M-03)" && git push origin rc-14
git rev-parse --short 'rc-14^{commit}'
```

**Verify ThinkPad deploys exact `rc-14` tag:**
> **Note:** Always dereference annotated tags with `^{commit}` (`rc-14^{commit}`), because plain `git rev-parse rc-14` prints the tag object SHA rather than the commit SHA.

```bash
ssh sirius-server 'cd /opt/sirius-clob && git fetch --tags && \
  HEAD_SHA=$(git rev-parse --short HEAD) && \
  TAG_SHA=$(git rev-parse --short "rc-14^{commit}") && \
  echo "HEAD=$HEAD_SHA rc-14=$TAG_SHA" && \
  test "$HEAD_SHA" = "$TAG_SHA" && echo "TAG_MATCH=OK"'
```
**Expected Output:**
```text
HEAD=<7-char-rc-14-sha> rc-14=<same-7-char-rc-14-sha>
TAG_MATCH=OK
```

---

## 2. Revised Launch Order (Strict Gate-by-Gate Sequence)

### Stage 0 — Prerequisites *(Already Verified)*
- [x] **0.1 Backup Fire Drill (`age` + Cloudflare R2)** — Verified `2026-12-24` (`sirius-backup-20261224T031501Z.tar.gz.age`, all SQLite tables & 3 signer journals OK).
- [x] **0.2 Independent 2nd BSC Mainnet HTTPS RPC (Alchemy)** — Verified `2026-12-24` (`eth_chainId` = `0x38` = chain `56`, paired with `https://bsc-rpc.publicnode.com`).
- [ ] **0.3 Starter Funds Ready:** ~`0.20–0.25 BNB` on BSC Mainnet + ~`10,600 XPX` on Sirius Mainnet (`8,000 XPX` permanent mosaic rental for `wBNB` + `wUSDT`, ~`500 XPX` Hot Float gas/welcome drips, small cosigner & test wallet gas).

### Stage 1 & 2 — Create Offline Governance Wallets & 5 Fresh ThinkPad Hot Keys
Follow [MAINNET_KEYS_AND_ADDRESSES_GUIDE.md](MAINNET_KEYS_AND_ADDRESSES_GUIDE.md):
- **Sirius Mainnet (`X...`):** `S1` Cold Mosaic Creator & Burn Vault (`~10,000 XPX`), `S2` Cosigner #1 (`~10 XPX`), `S3` Cosigner #2 (`~10 XPX`), `S4` Sirius Hot Float (`~500 XPX`, must be separate from `S1`).
- **BSC Mainnet (`0x...`):** `B1`/`B2`/`B3` (3 separate MetaMask seed phrases) → deploy **2-of-3 Safe** on `https://app.safe.global` (chain `56`), `B4` Phone Guardian (`0.02 BNB`), `B5` Temporary Deployer (`0.03 BNB`), `B6` BSC Relayer (`0.06–0.10 BNB`), `B7`/`B8`/`B9` 3 BSC Validators (`0 BNB`).

Verify your new 2-of-3 Safe on BSC Mainnet BEFORE Stage 4:
```bash
node -e '
const { ethers } = require("ethers");
const p = new ethers.JsonRpcProvider("https://bsc-rpc.publicnode.com", 56, { staticNetwork: true });
const s = new ethers.Contract(process.env.SAFE_ADDR, ["function getOwners() view returns (address[])", "function getThreshold() view returns (uint256)"], p);
Promise.all([s.getOwners(), s.getThreshold()]).then(([o, t]) => console.log({ owners: o, threshold: Number(t) }));
'
```
Expected: `owners` lists your 3 distinct `B1, B2, B3` addresses and `threshold: 2`.

---

### Stage 3 — Create Permanent Sirius Mainnet Mosaics (`wUSDT` & `wBNB`) + Convert Cold Creator to 2-of-2 Multisig *(Irreversible)*

> **Verified Live on Sirius Testnet 2 (`2026-12-24`):**
> - Permanent mosaic creation (`56DE18BAFD0A3B9F`, divisibility=6, non-expiring, supplyMutable=true, initialSupply=0): tx `D65E1DCB7069F4E84A8BE8D48B9A871504EF376C3F7607D59FAE031EC75774F7`
> - 2-of-2 Multisig conversion (`minApproval=2, minRemoval=2`): tx `5CBC2D8FC52A05FFF6288FEB061212540E4887E0CA5ADA56DCC69E129BB1F64E`
> - Negative test (1 cosigner alone attempting mint): **REJECTED on-chain** (`Failure_Aggregate_Missing_Cosigners`)
> - Full air-gapped JSON-file 2-of-2 refill ceremony (`50.000000` minted & transferred to Hot Float in 1 block): tx `F1BD390AA1DA18E0BFFDDA833675FD4772CD985E5C6AD8109DBBA35BFA414B43`

1. **Dry-run mosaic preview (0 keys):**
   ```bash
   SIRIUS_NETWORK=mainnet node scripts/setup_bridge_mosaics.js --issuer-pubkey <S1_COLD_64HEX_PUBKEY>
   ```
   Expected: Prints `divisibility=6, duration=0 PERMANENT, supplyMutable=true, initialSupply=0` and `8,000 XPX rental (4,000 XPX x 2)`.
2. **Create both permanent Mainnet mosaics (`wUSDT` & `wBNB`)** from `S1` (Cold Creator) — save exact 16-hex `SIRIUS_USDT_MOSAIC_ID` and `SIRIUS_BNB_MOSAIC_ID` and verify both on `https://betelgeuse.xpxsirius.io/mosaic/<ID>` (`properties`: `id=0 value=3 [supplyMutable+transferable]`, `id=1 value=6 [divisibility]`, `id=2 value=0 [permanent]`).
3. **Convert `S1` into a 2-of-2 Sirius Multisig** (controlled by `S2` + `S3`) using Section 5's offline ceremony (`build-convert` → `sign-convert-cold` → `sign-convert-cosigner` x2 → `broadcast`). Verify:
   ```bash
   curl -s https://betelgeuse.xpxsirius.io/account/<S1_COLD_ADDRESS>/multisig && echo ""
   ```
   Expected: `"minApproval":2,"minRemoval":2` with your exact `S2` & `S3` public keys in `"cosignatories"`.
4. **Mint tiny private-phase starter Hot Float** via your new 2-of-2 offline ceremony (Section 5): **`0.10 wBNB`** and **`40 wUSDT`** to `S4` (`SIRIUS_MAINNET_HOT_FLOAT_ADDRESS`).
   - *Proof-of-Reserves check:* `S4` (Hot Float) is excluded from circulating supply (`circulating = totalSupply - hotFloat - coldIssuer = 0 <= 0`).

---

### Stage 4 — Deploy BSC Mainnet Contracts With Tight Private-Phase Caps *(Irreversible)*

**Exact Private-Phase `deploy.js` Environment Values (Maximum Total Blast Radius ≈ `$100`):**
- Withdrawal fee policy: **`0.15%` (`15 bps`), min `0.002 BNB` / `1 USDT`** (built-in `deploy.js` Mainnet default).
- **Important Cap Semantics (`SiriusBridgeVault.sol`):** `maxSingle` and `maxDaily` enforce **single-tx and rolling 24h WITHDRAWAL outflow caps** (`maxSingleWithdrawWei`, `maxDailyWithdrawWei`), while `maxTotalDeposit` enforces the **net outstanding DEPOSIT TVL cap** (`maxTotalDepositWei`). There is **no separate 24h deposit bucket** — deposits are bounded directly by `maxTotalDeposit`!
- Private-phase caps:
  - **BNB:** `minDeposit = 0.01`, `maxSingleWithdraw = 0.05`, `maxDailyWithdraw = 0.1`, `maxTotalDeposit = 0.1`
  - **USDT:** `minDeposit = 10`, `maxSingleWithdraw = 20`, `maxDailyWithdraw = 40`, `maxTotalDeposit = 40`

Run from `contracts/bsc-bridge/` (enter `BSC_BRIDGE_DEPLOYER_PK` privately via `read -rs` so it never hits shell history!):
```bash
cd /Users/igorgoc/Projects/sirius-clob-backend/contracts/bsc-bridge
read -rsp "Temporary Deployer PK (B5): " BSC_BRIDGE_DEPLOYER_PK && echo ""
export BSC_BRIDGE_DEPLOYER_PK
export BSC_MAINNET_RPC_URL="<YOUR_ALCHEMY_BSC_MAINNET_HTTPS_URL>"
export BSC_BRIDGE_ADMIN_ADDRESS="<YOUR_2OF3_SAFE_0x...>"
export BSC_BRIDGE_GUARDIAN_ADDRESS="<YOUR_PHONE_GUARDIAN_B4_0x...>"
export BSC_BRIDGE_VALIDATORS="<B7_VAL1_0x...>,<B8_VAL2_0x...>,<B9_VAL3_0x...>"
export BSC_BRIDGE_THRESHOLD="2"
export BSC_BRIDGE_TIMELOCK_DELAY="172800"
export BSC_MAINNET_BNB_MAX_SINGLE="0.05"
export BSC_MAINNET_BNB_MAX_DAILY="0.1"
export BSC_MAINNET_BNB_MAX_TOTAL_DEPOSIT="0.1"
export BSC_MAINNET_USDT_MAX_SINGLE="20"
export BSC_MAINNET_USDT_MAX_DAILY="40"
export BSC_MAINNET_USDT_MAX_TOTAL_DEPOSIT="40"

npx hardhat run scripts/deploy.js --network bscMainnet
unset BSC_BRIDGE_DEPLOYER_PK
```
**Expected Output:**
- Writes `contracts/bsc-bridge/deployments/bscMainnet.json` (`abiVersion: 4`, `chainId: 56`, `siriusAddressPrefix: "X"`).
- Prints `Post-deploy role invariants PASSED` (Deployer holds ZERO roles; Timelock holds `DEFAULT_ADMIN_ROLE`; Safe holds `PROPOSER_ROLE`/`EXECUTOR_ROLE`/`CANCELLER_ROLE` on Timelock + `UNPAUSER_ROLE`/`RISK_REDUCER_ROLE` on Vault; Phone Guardian holds `GUARDIAN_ROLE`).
- Verify Vault, BridgeTimelock, and DepositForwarderFactory source code on `https://bscscan.com`.

---

### GATE A (EMPTY VAULT = `$0`) — Phone Guardian Pause & 2-of-3 Safe Unpause Drill
*Do this IMMEDIATELY after Stage 4 while the Vault holds `$0`!*

1. **Generate zero-key pause instruction:**
   ```bash
   node scripts/pause_drill.js --network bscMainnet --vault <MAINNET_VAULT>
   ```
2. **Pause from Phone Guardian (`B4`):** Open `https://bscscan.com/address/<MAINNET_VAULT>#writeContract` on your phone (or your local `/guardian-pause`), connect `B4`, call `pause()`.
3. **Verify `paused() == true`:**
   ```bash
   node -e '
   const { ethers } = require("ethers");
   const p = new ethers.JsonRpcProvider("https://bsc-rpc.publicnode.com", 56, { staticNetwork: true });
   new ethers.Contract(process.argv[1], ["function paused() view returns (bool)"], p).paused().then(v => console.log("paused =", v));
   ' <MAINNET_VAULT>
   ```
   Expected: `paused = true`.
4. **Unpause from 2-of-3 Safe (`app.safe.global`):**
   - Generate exact unsigned calldata:
     ```bash
     node contracts/bsc-bridge/scripts/rehearsal_calldata.js --vault <MAINNET_VAULT> --action unpause
     ```
   - In `app.safe.global` → **Transaction Builder** → paste `to`, `value: 0`, `data` → Owner #1 (`B1`) signs → Owner #2 (`B2` phone) co-signs & executes!
5. **Re-run `paused()` check above.** Expected: **`paused = false`**.

---

### GATE B (EMPTY VAULT = `$0`) — 48h `BridgeTimelock` `schedule()` + `cancel()` Drill
*Proves your 2-of-3 Safe actually holds `PROPOSER_ROLE` & `CANCELLER_ROLE` on the real Mainnet Timelock — without waiting 48 hours!*

1. **Generate harmless no-op schedule + cancel calldata** (schedules identical BNB caps `0.05/0.1/0.1`, then immediately cancels it):
   ```bash
   node contracts/bsc-bridge/scripts/rehearsal_calldata.js \
     --vault <MAINNET_VAULT> --timelock <MAINNET_TIMELOCK> \
     --action schedule-configure-token \
     --token 0x0000000000000000000000000000000000000000 \
     --min-deposit 0.01 --max-single 0.05 --max-daily 0.1 --max-total 0.1 \
     --min-fee 0.002 --fee-bps 15 --delay 172800
   ```
2. **Submit `scheduleTx`** in `app.safe.global` (2-of-3 Safe approves & executes) → confirm `CallScheduled` event on BscScan for `operationId`.
3. **Verify `isOperationPending(operationId) == true`:**
   ```bash
   node -e '
   const { ethers } = require("ethers");
   const p = new ethers.JsonRpcProvider("https://bsc-rpc.publicnode.com", 56, { staticNetwork: true });
   new ethers.Contract(process.argv[1], ["function isOperationPending(bytes32) view returns (bool)"], p).isOperationPending(process.argv[2]).then(v => console.log("pending =", v));
   ' <MAINNET_TIMELOCK> <OPERATION_ID>
   ```
   Expected: `pending = true`.
4. **Submit `cancelTx`** in `app.safe.global` (2-of-3 Safe approves & executes) → confirm `Cancelled` event on BscScan, and re-run check above. Expected: **`pending = false`**.

---

### GATE C (EMPTY VAULT = `$0`) — Switch ThinkPad to Private Solo Mainnet + Reboot/Unlock Drill + Local Heartbeat Timer

1. **Turn OFF public internet exposure first (on ThinkPad):**
   ```bash
   ssh -t sirius-server "sudo tailscale funnel reset && sudo tailscale status"
   ```
   Expected: `https://sirius-server.tail4843ae.ts.net` is no longer reachable from the internet (`curl` fails/refuses).
2. **Stop Testnet soak stack, fast-forward `main` to `rc-14`, and verify exact tag:**
   ```bash
   ssh -t sirius-server "cd /opt/sirius-clob && sudo docker compose -f docker-compose.testnet-2of3-soak.yml down && sudo git checkout main && sudo git fetch origin main && sudo git fetch --tags origin && sudo git pull --ff-only origin main"
   ```
   Then run the Section 1 SSH verification command and confirm `TAG_MATCH=OK`.
2b. **Disable unencrypted host swap, hibernation & core dumps on ThinkPad (`rc-13` Astra L-02 — REQUIRED before Mainnet RAM unlock!):**
   ```bash
   ssh -t sirius-server 'sudo swapoff -a && sudo sed -i.bak "/swap/s/^/#/" /etc/fstab && sudo rm -f /swap.img /swapfile && sudo systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target && sudo systemctl disable --now apport.service 2>/dev/null || true && echo "fs.suid_dumpable = 0" | sudo tee /etc/sysctl.d/99-sirius-hardening.conf >/dev/null && sudo sysctl --system >/dev/null && swapon --show && echo "[OK] Swap disabled"'
   ```
   Expected: `swapon --show` prints nothing (0 active swap) and `[OK] Swap disabled`. (`unlock_thinkpad_ram_keys.sh` mounts `/run/sirius-secrets` with `tmpfs noswap` and refuses Mainnet unlock if unencrypted swap is active!)
3. **Create `/etc/sirius-clob/api.env` (`chmod 600`, ZERO `*_PK` lines!)** from `env.template` with:
   - `SIRIUS_NETWORK=mainnet`, `BRIDGE_MODE=single_host_capped`, `BSC_MAINNET_BRIDGE_ENABLED=true`, `BSC_BRIDGE_THRESHOLD=2`, `TRUST_CLOUDFLARE_PROXY=false`
   - `BSC_MAINNET_VAULT_ADDRESS`, `BSC_MAINNET_FACTORY_ADDRESS`, `BSC_MAINNET_TIMELOCK_ADDRESS`
   - `BSC_MAINNET_RPC_URLS=<ALCHEMY_MAINNET_URL>,https://bsc-rpc.publicnode.com`
   - `SIRIUS_USDT_MOSAIC_ID`, `SIRIUS_BNB_MOSAIC_ID`, `SIRIUS_MAINNET_BRIDGE_ADDRESS`, `SIRIUS_MAINNET_HOT_FLOAT_ADDRESS`, `SIRIUS_MAINNET_COLD_ISSUER_ADDRESS`
   - Tight private caps: `BSC_MAINNET_BNB_MAX_SINGLE=0.05`, `DAILY=0.1`, `TOTAL=0.1`; `USDT_MAX_SINGLE=20`, `DAILY=40`, `TOTAL=40`; `SIRIUS_MAINNET_BNB_HOT_FLOAT_LIMIT=0.15`, `USDT_HOT_FLOAT_LIMIT=60`
   - `L1_EXCHANGE_UI_FEE_BPS=0`, `BRIDGE_WELCOME_XPX_DRIP=5`
   - `CLOB_CORS_ALLOWED_ORIGINS=http://localhost:3030`, `CLOB_WS_ALLOWED_ORIGINS=http://localhost:3030`
   - Keep existing `/etc/sirius-clob/telegram.env` intact!
4. **Seal your 5 NEW Mainnet hot keys (`B6`, `S4`, `B7`, `B8`, `B9`) into `/etc/sirius-clob/ram-keys.age`:**
   ```bash
   ssh -t sirius-server "sudo bash /opt/sirius-clob/scripts/unlock_thinkpad_ram_keys.sh --seal"
   ```
   *(Use a fresh 5+ random word master passphrase; permanently delete temporary keys from MacBook right after!)*
5. **Unlock RAM keys, build exact `rc-14` Mainnet image, start stack & verify:**
   ```bash
   ssh -t sirius-server "sudo bash /opt/sirius-clob/scripts/unlock_thinkpad_ram_keys.sh --up && sudo bash /opt/sirius-clob/scripts/update_sirius.sh"
   ```
   Expected: `[OK] Deployed HEAD (<sha>) matches exact release tag: rc-14` (zero untagged-HEAD warning), `network: "mainnet"`, `3/3` `bsc-signer-1..3` UP, and `[PASS] Zero plaintext bridge private keys found`.
6. **MANDATORY Mainnet Reboot + Unlock Drill:**
   ```bash
   ssh -t sirius-server "sudo reboot"
   # Wait ~60s for ThinkPad to reconnect on Tailscale, then verify containers stayed STOPPED:
   ssh sirius-server "docker ps"
   # Expected: ZERO sirius-clob containers running (restart: "no" + tmpfs wiped)!
   # Now unlock RAM keys and start Mainnet stack cleanly:
   ssh -t sirius-server "sudo bash /opt/sirius-clob/scripts/unlock_thinkpad_ram_keys.sh --up"
   ```
   Expected: Clean boot, `3/3` signers UP, `/api/clob/health` -> `ok: true, network: mainnet`.
7. **Install the Local ThinkPad `systemd` Heartbeat Timer (Section 3 below)** so silence alerts you on `healthchecks.io` while public UptimeRobot is off!

---

### GATE D (EMPTY VAULT = `$0`) — Mainnet External Watchtowers + Live Telegram Alert + 4–12h Observation

1. **Switch Cloudflare External Watchtower (`cloudflare-watchtower/wrangler.toml`):**
   - Set `SIRIUS_NETWORK = "mainnet"`, **`WATCHTOWER_API_BASE_URL = ""`** *(private solo mode — skips public API ping cleanly while running 100% of on-chain BSC + Sirius solvency checks!)*, `ALERT_ON_RESERVE_DEFICIT = "true"`, Mainnet `BSC_RPC_URLS` *(at least 2 distinct hostnames required on Mainnet for cross-checked log scanning)*, `BSC_VAULT_ADDRESS`, **`BSC_VAULT_DEPLOY_BLOCK = "<deployedAtBlock_FROM_deployments/bscMainnet.json>"`** *(mandatory positive integer on Mainnet so KV seeds strictly from Vault deployment block with zero implicit lookback fallback!)*, `BSC_TIMELOCK_ADDRESS`, `BSC_USDT_ADDRESS = "0x55d398326f99059fF775485246999027B3197955"`, `SIRIUS_RPC_URLS = "https://betelgeuse.xpxsirius.io,https://arcturus.xpxsirius.io,https://aldebaran.xpxsirius.io"`, and your Mainnet Sirius addresses + mosaic IDs. Confirm `WATCHTOWER_KV` binding is attached.
   - Deploy: `cd cloudflare-watchtower && npx wrangler deploy`.
2. **Switch GitHub Actions Watchtower Repository Variables** (`SIRIUS_NETWORK=mainnet`, Mainnet contract/mosaic addresses, `WATCHTOWER_API_BASE_URL=""` during private phase) and trigger **Run workflow** manually.
3. **Verify a REAL Telegram test alert arrives on your phone:**
   ```bash
   ssh -t sirius-server "sudo bash /opt/sirius-clob/scripts/status.sh --test-telegram"
   ```
   Expected: Green report + instant Telegram message on your phone.
4. **Empty-Vault Soak Observation (4–12 hours, `$0` in Vault):**
   - Confirm: `healthchecks.io` green for both Watchtower AND ThinkPad local heartbeat; zero Telegram error alerts; zero BSC RPC `"limit exceeded"` errors; `/operator` over SSH tunnel (`http://127.0.0.1:8088/operator`) shows `100% SOLVENT`, `3/3 UP`, `VAULT ACTIVE`, Relayer & Guardian gas `READY`.

---

### GATE E — Private Solo Real-Money Smoke Test + **Withdraw Everything to Zero**
*Run completely alone on your MacBook (`http://localhost:3030`) via `ssh -N -L 8088:127.0.0.1:8088 sirius-server`!*

1. **Deposit + 5 XPX Welcome Gas Test:**
   - Send **`0.015 BNB`** and **`12 USDT`** from your personal BSC MetaMask to the personal CREATE2 deposit address of a brand-new **`0 XPX`** Sirius Mainnet wallet.
   - Verify: 15 BSC confirmations → auto-sweep → `0.015 wBNB` + `12 wUSDT` **+ `5 XPX` welcome gas drip** arrive on Sirius Mainnet!
   - Confirm `/operator` shows exact `100% SOLVENT` (`0.015 BNB` / `12 USDT` in Vault == circulating on Sirius).
2. **Live Mainnet DEX Trading Test:**
   - Place a small limit order with Account A and swap with Account B across `XPX/USDT`, `XPX/BNB`, and 2-hop `BNB/USDT`. Verify live fills appear in `/operator`.
3. **Final Step — Withdraw EVERYTHING & Verify Vault Backing Returns to Zero (`0`):**
   - Burn ALL remaining `wBNB` (min `0.01`) and `wUSDT` (min `5`) from your test Sirius wallet(s) back to your personal BSC address (e.g., `0.015 wBNB` -> receives `0.013 BNB` after `0.002 BNB` min fee; `12 wUSDT` -> receives `11 USDT` after `1 USDT` min fee).
   - Confirm 2 Sirius confirmations → 2-of-3 `bsc-signer-1..3` approvals → real BNB & USDT land back in your BSC wallet.
   - **Verify Vault Backing == `0` on-chain:**
     ```bash
     node -e '
     const { ethers } = require("ethers");
     const p = new ethers.JsonRpcProvider("https://bsc-rpc.publicnode.com", 56, { staticNetwork: true });
     const v = new ethers.Contract(process.argv[1], ["function getReserveAccounting(address) view returns (uint256 total, uint256 fees, uint256 backing)"], p);
     (async () => {
       for (const [sym, tok] of [["BNB", ethers.ZeroAddress], ["USDT", "0x55d398326f99059fF775485246999027B3197955"]]) {
         const [tot, fees, back] = await v.getReserveAccounting(tok);
         console.log(sym, { total: ethers.formatEther(tot), accruedFees: ethers.formatEther(fees), backingReserve: ethers.formatEther(back) });
       }
     })();
     ' <MAINNET_VAULT>
     ```
   - **Expected Output:**
     - `BNB`: `backingReserve: "0.0"`, `accruedFees: "0.002"` (only your earned withdrawal fee remains!)
     - `USDT`: `backingReserve: "0.0"`, `accruedFees: "1.0"` (only your earned withdrawal fee remains!)
   - Also check `/operator`: **Circulating Supply == `0`**, **BSC Vault Backing == `0`**, **`100% SOLVENT`**, **Non-terminal transfers == `0`**.

---

## 3. ThinkPad Local `systemd` Heartbeat Timer (Install Runbook)

Monitors local `http://127.0.0.1:8088/api/clob/health`, `/run/sirius-secrets` RAM tmpfs mount, AND all 3 isolated `bsc-signer-1..3` containers every 5 minutes, pinging a dedicated `healthchecks.io` check so silence alerts you even when public monitoring is OFF.

### Install Steps (ThinkPad `sirius-server`)
1. Create a dedicated free check on **`https://healthchecks.io`** (`Name: Sirius ThinkPad Local Heartbeat`, `Period: 5 minutes`, `Grace: 10 minutes`), copy its `https://hc-ping.com/<UUID>` URL.
2. Create the root-only secrets file (NEVER committed to git!):
   ```bash
   ssh -t sirius-server 'sudo install -m 600 -o root -g root /dev/null /etc/sirius-clob/heartbeat.env && sudo tee /etc/sirius-clob/heartbeat.env >/dev/null <<EOF
   HEARTBEAT_PING_URL=https://hc-ping.com/<YOUR-UUID-HERE>
   SIRIUS_COMPOSE_FILE=/opt/sirius-clob/docker-compose.prod.yml
   EOF'
   ```
3. Test in dry-run mode first:
   ```bash
   ssh -t sirius-server "sudo bash /opt/sirius-clob/scripts/thinkpad_local_heartbeat.sh --dry-run"
   ```
   Expected: `[OK] ok api=up signers=3/3` and `[DRY-RUN] Would ping HEARTBEAT_PING_URL (200 OK)`.
4. Install & enable the `systemd` timer:
   ```bash
   ssh -t sirius-server "sudo cp /opt/sirius-clob/scripts/systemd/sirius-local-heartbeat.service /opt/sirius-clob/scripts/systemd/sirius-local-heartbeat.timer /etc/systemd/system/ && sudo systemctl daemon-reload && sudo systemctl enable --now sirius-local-heartbeat.timer && sudo systemctl start sirius-local-heartbeat.service && sudo systemctl status sirius-local-heartbeat.timer --no-pager"
   ```
5. Expected: Timer shows `active (waiting)`, `healthchecks.io` turns green within 10 seconds, and `sudo journalctl -u sirius-local-heartbeat.service -n 5` shows `[OK] ok api=up signers=3/3`.

---

## 4. Concrete Cap Progression & 48h Timelock Raise Table

Every cap increase requires **both**: (1) a 48-hour `BridgeTimelock` `schedule -> wait 48h -> execute` call to `SiriusBridgeVault.configureToken(...)` from your 2-of-3 Safe, AND (2) matching updates in `/etc/sirius-clob/api.env` + `scripts/update_sirius.sh` (or restart).

| Phase | BNB (`minDep / maxSingleWd / maxDailyWd / maxTotalDep / minFee / bps`) | USDT (`minDep / maxSingleWd / maxDailyWd / maxTotalDep / minFee / bps`) | Hot Float Limits (`BNB / USDT`) | How to Raise |
|---|---|---|---|---|
| **Phase 1: Private Solo** *(Deploy Day)* | `0.01 / 0.05 / 0.1 / 0.1 / 0.002 / 15` | `10 / 20 / 40 / 40 / 1 / 15` | `0.15 BNB / 60 USDT` | Passed directly to `deploy.js` |
| **Phase 2: Public Capped Beta** *(Stage 7)* | `0.01 / 0.25 / 1 / 2 / 0.002 / 15` | `10 / 100 / 500 / 1000 / 1 / 15` | `0.5 BNB / 300 USDT` | 48h Timelock `configureToken()` + `api.env` |
| **Phase 3: Expanded Beta** *(After 30d clean)* | `0.01 / 1 / 5 / 10 / 0.002 / 15` | `10 / 500 / 2500 / 5000 / 1 / 15` | `2 BNB / 1000 USDT` | 48h Timelock `configureToken()` + `api.env` |

**Exact 1-Command Calldata Generator for Raising Phase 1 → Phase 2 (BNB & USDT):**
```bash
# 1. BNB Cap Raise (0.05/0.1/0.1 -> 0.25/1/2 BNB, keeping 0.15% / 0.002 BNB fee)
node contracts/bsc-bridge/scripts/rehearsal_calldata.js \
  --vault <MAINNET_VAULT> --timelock <MAINNET_TIMELOCK> \
  --action schedule-configure-token \
  --token 0x0000000000000000000000000000000000000000 \
  --min-deposit 0.01 --max-single 0.25 --max-daily 1 --max-total 2 \
  --min-fee 0.002 --fee-bps 15 --delay 172800

# 2. USDT Cap Raise (20/40/40 -> 100/500/1000 USDT, keeping 0.15% / 1 USDT fee)
node contracts/bsc-bridge/scripts/rehearsal_calldata.js \
  --vault <MAINNET_VAULT> --timelock <MAINNET_TIMELOCK> \
  --action schedule-configure-token \
  --token 0x55d398326f99059fF775485246999027B3197955 \
  --min-deposit 10 --max-single 100 --max-daily 500 --max-total 1000 \
  --min-fee 1 --fee-bps 15 --delay 172800
```
**Timelock Raise Procedure (zero keys in scripts):**
1. Submit `scheduleTx` in `app.safe.global` (2-of-3 Safe signs & executes). Save `salt` and `executeTx` JSON!
2. Wait **48 hours** (`172,800` seconds) — Telegram Watchtower alerts you when `CallScheduled` fires.
3. Submit `executeTx` in `app.safe.global` (2-of-3 Safe signs & executes).
4. Update matching `BSC_MAINNET_*` cap lines in `/etc/sirius-clob/api.env` on ThinkPad and restart containers via `scripts/update_sirius.sh`.
*(Note: Lowering caps in an emergency needs ZERO wait — use `emergencyLowerCaps` / `emergencyLowerTotalDepositCap` immediately from your 2-of-3 Safe!)*

---

## 5. Offline 2-of-2 Sirius Cold Mosaic Creator Signing Procedure

**Never place a paper key on a networked machine** when refilling Hot Float (or use 2 separate devices if you do not keep a dedicated offline laptop). Uses [sirius_multisig_mosaic_helper.js](../scripts/sirius_multisig_mosaic_helper.js) — **AggregateCompleteV1**, zero 10 XPX HashLock, settles in 1 block (~15s).

### A. One-Time Conversion of `S1` (Cold Creator) to 2-of-2 Multisig
1. **Online computer (0 keys):**
   ```bash
   node scripts/sirius_multisig_mosaic_helper.js build-convert \
     --network mainnet --cold-pubkey <S1_PUB> --cosigner1-pubkey <S2_PUB> --cosigner2-pubkey <S3_PUB> \
     --out convert_unsigned.json
   ```
2. **Offline Device (Wi-Fi OFF) — Cold Issuer (`S1`) signs:**
   Copy `convert_unsigned.json` via USB → run `node scripts/sirius_multisig_mosaic_helper.js sign-convert-cold --in convert_unsigned.json --out convert_partial.json` (hidden key prompt; zero keys saved!).
3. **Offline Device #1 (Wi-Fi OFF) — Cosigner #1 (`S2`) verifies & signs:**
   `node scripts/sirius_multisig_mosaic_helper.js sign-convert-cosigner --in convert_partial.json --out convert_partial.json`
4. **Offline Device #2 (Wi-Fi OFF) — Cosigner #2 (`S3`) verifies & signs:**
   `node scripts/sirius_multisig_mosaic_helper.js sign-convert-cosigner --in convert_partial.json --out convert_ready.json`
5. **Online computer (0 keys) — Broadcast:**
   `node scripts/sirius_multisig_mosaic_helper.js broadcast --in convert_ready.json` → confirms `"minApproval":2,"minRemoval":2` on-chain!

### B. Routine 2-of-2 Hot Float Refill (Mint + Transfer in 1 Block)
1. **Online computer (0 keys):**
   ```bash
   node scripts/sirius_multisig_mosaic_helper.js build-refill \
     --network mainnet --cold-pubkey <S1_PUB> --mosaic <MAINNET_BNB_OR_USDT_MOSAIC_ID> \
     --amount 0.1 --recipient <S4_HOT_FLOAT_X_ADDRESS> --out refill_unsigned.json
   ```
2. **Offline Device #1 (Wi-Fi OFF — Paper Key #1 `S2`):**
   Copy `refill_unsigned.json` via USB → run:
   ```bash
   node scripts/sirius_multisig_mosaic_helper.js sign-cosigner1 --in refill_unsigned.json --out refill_step1.json
   ```
   Verify the displayed Cold Issuer, Mosaic ID, Amount, and Hot Float recipient before entering Cosigner #1's key (hidden prompt).
3. **Offline Device #2 (Wi-Fi OFF — Paper Key #2 `S3`):**
   Copy `refill_step1.json` via USB → run:
   ```bash
   node scripts/sirius_multisig_mosaic_helper.js sign-cosigner2 --in refill_step1.json --out refill_ready.json
   ```
   The tool **cryptographically decodes the raw binary transaction** and refuses to sign if any field was tampered with!
4. **Online computer (0 keys) — Broadcast:**
   ```bash
   node scripts/sirius_multisig_mosaic_helper.js broadcast --in refill_ready.json
   ```
   Confirms in ~15 seconds and prints the updated on-chain Hot Float balance. Delete the temporary JSON files afterward (`rm -f refill_*.json`).

---

## 6. Emergency Wind-Down Plan (If Public Sirius Nodes Disappear or Chain Halts)

> **Honest Governance & Security Model:** `SiriusBridgeVault.sol` has **no `sweepAll` function** and no direct admin reserve withdrawal function. However, because `SiriusBridgeVault` verifies validator EIP-712 signatures off-chain, the 2-of-3 Safe **can** rotate validators (`setValidatorSet`) and raise withdrawal caps (`configureToken`) after passing through the **48-hour `BridgeTimelock`**. Therefore, user protection against unilateral admin misuse is **not** "impossible to move" — it is the **public 48-hour on-chain delay + external monitoring (`CallScheduled` alerts) + explicit caps**.

### Scenario A: Public Sirius API Nodes (`betelgeuse` / `arcturus` / `aldebaran`) Go Down or Lag (Sirius Chain Still Running)
1. **Pause new deposits immediately** via Phone Guardian (`pause()`) so no new users deposit while RPCs are degraded.
2. **Switch RPC endpoints** in `/etc/sirius-clob/api.env` (`SIRIUS_NODE_URL`, `SIRIUS_FALLBACK_NODE_URLS`, and `SIRIUS_SIGNER_RPC_URLS` — requires ≥ 2 distinct HTTPS Sirius API nodes on Mainnet; spin up 2 lightweight self-hosted Sirius REST/Catapult API nodes or point to trusted community Mainnet nodes).
3. Restart stack (`scripts/update_sirius.sh`), verify `3/3` `bsc-signer-1..3` healthy on `/operator`, unpause via 2-of-3 Safe if resuming, OR leave deposits capped at `0` (`emergencyLowerTotalDepositCap`) while users withdraw 100% of remaining wrapped tokens back to BSC.

### Scenario B: Orderly Voluntary Shutdown of the Bridge
1. Announce wind-down window (e.g., 30 days) on web wallet banner.
2. From 2-of-3 Safe, call `emergencyLowerTotalDepositCap(token, currentReserve)` (or disable new deposits) while keeping **withdrawals open**!
3. Users burn `wBNB`/`wUSDT` on Sirius → 2-of-3 isolated signers sign → users receive 100% of their BSC BNB/USDT back.
4. Once `getReserveAccounting(token).backingReserveWei == 0`, schedule `claimFees(token, safeOrTreasury)` via 48h Timelock to withdraw earned `accruedFees`, then pause Vault permanently and shut down ThinkPad.

### Scenario C: Sirius L1 Blockchain Permanently Stops Producing Blocks (Operator-Assisted Refund Path)
If Sirius L1 permanently halts so users can no longer broadcast burn transactions, locked BNB and USDT can still be returned through a **public, 48-hour timelocked, operator-assisted refund procedure**:

- **Trust Required (Disclose Plainly):** This path requires trusting the **2-of-3 Safe** and designated recovery signers to follow the published Sirius balance snapshot honestly without diverting funds. Users and independent observers have **48 hours** of public on-chain visibility on `BridgeTimelock` to inspect every scheduled operation before execution.
- **Step-by-Step Recovery Procedure:**
  1. **Freeze Vault immediately** via Phone Guardian (`pause()`).
  2. **Publish Immutable Final Sirius Snapshot:** Export every holder's exact `wBNB` and `wUSDT` balance at the final Sirius L1 block height (excluding system inventory: `Hot Float`, `Bridge/Burn`, `Cold Issuer`). Publish the complete JSON/CSV manifest + its SHA-256 hash publicly on GitHub/web wallet so every user can verify their exact owed amount.
  3. **Collect Cryptographic Ownership Claims:** Each holder signs a plain-text message with their Sirius `X...` private key (`"SiriusBridgeRefund:<finalHeight>:<siriusAddr>:<bscRecipient0x...>"`) proving control of that Sirius address and naming their BSC payout address. Verify every Ed25519 signature against the published snapshot.
  4. **Schedule Timelock Recovery Parameters (48h Public Delay):** From the 2-of-3 Safe via `BridgeTimelock.schedule()`:
     - Call `configureToken(...)` (if needed) to set `maxSingleWithdrawWei` / `maxDailyWithdrawWei` high enough for orderly per-user refund payouts (and optionally set `feeBps = 0, minFeeWei = 0` so holders receive 100% refunds without fees).
     - Call `setValidatorSet(...)` to authorize dedicated offline recovery validator keys (meeting Mainnet floor `>= 3` validators, `threshold >= 2`) that will sign per-user refund payloads without relying on halted Sirius RPC burn queries.
  5. **Wait 48 Hours Publicly:** Allow users and Watchtowers to verify that the scheduled `BridgeTimelock` transactions match the published refund plan.
  6. **Execute & Refund Per User:** After 48 hours, execute the Timelock operations via 2-of-3 Safe, unpause the Vault, and generate per-user 2-of-3 EIP-712 `withdraw()` signatures using a deterministic unique `siriusTxHash = keccak256("SIRIUS_HALT_REFUND:" + finalHeight + ":" + siriusAddress + ":" + token)` (preserving replay protection so each holder is paid strictly once!). Submit/self-claim each refund until `getReserveAccounting(token).backingReserveWei == 0`.
  7. **Close Out:** Claim remaining `accruedFees` via 48h Timelock, pause the Vault permanently (`pause()`), and publish the final zero-reserve reconciliation report with every BSC refund transaction hash.

---

## 7. User-Facing Risk Notice (Plain-Language Text for Stage 7 Public Phase)

Display this short notice clearly in the Bridge UI / footer before opening Stage 7 to public users:

> **Beta Bridge Risk Notice:** This bridge is an **operator-run, single-host capped beta** — it is **not** trustless or decentralized. While the BSC Vault contract has no `sweepAll` function, the offline 2-of-3 Safe admin can rotate validators and raise caps after a **public 48-hour on-chain Timelock**; user protection relies on that 48-hour public delay, independent Watchtower monitoring, and strict deposit/withdrawal caps. Withdrawals also depend on readable **Sirius Mainnet nodes** (and if Sirius halts permanently, recovery requires an operator-assisted, timelocked refund process). This codebase has undergone extensive automated testing and AI-assisted security reviews, **not** an independent third-party human security audit. Deposit only amounts you are comfortable holding within the beta caps.

---

## 8. Honest List of What Could NOT Be Tested Before Mainnet

Every engineering launch has boundaries that cannot be simulated 100% on Testnet. These 5 items are verified for the first time during **Mainnet Gates A–E**:

1. **Official Safe Hosted UI (`app.safe.global`) on BSC Mainnet (Chain 56):** Safe does not host BSC Testnet (`97`), so Testnet governance rehearsals used `TestSafeMultisig.sol`. **Mitigation:** Gate A (empty-vault Safe `unpause()`) and Gate B (empty-vault Safe Timelock `schedule + cancel`) verify the real Safe UI on chain `56` while Vault = `$0`.
2. **Live Mainnet BEP-20 USDT Contract (`0x55d398326f99059fF775485246999027B3197955`):** Testnet uses mock USDT (`0x3376...`). Mainnet Vault uses OpenZeppelin `SafeERC20` for full compatibility, verified live for the first time with `12 USDT` in Gate E.
3. **Sirius Mainnet (`184`) Multi-Node Finality Agreement Under Real Write Load:** `betelgeuse`, `arcturus`, and `aldebaran` have been verified read-only (block heights, fees, chain config), not yet with real `wBNB`/`wUSDT` burns across `bsc-signer-1..3`. **Mitigation:** Verified with tiny `$10–$15` transfers in Gate E before raising caps.
4. **Full 48-Hour (`172,800s`) Wall-Clock Timelock Execution Wait:** Testnet rehearsed a 300s delay. **Mitigation:** Gate B tests `schedule + cancel` immediately on empty Vault, and raising Phase 1 → Phase 2 caps before public Stage 7 tests a genuine 48-hour `schedule -> execute` cycle before any public user enters.
5. **Independent External Human Security Audit:** All 25+ adversarial red-team hunts, Slither scans, Foundry 8,192-call invariant fuzzing, and 150+ unit/E2E tests were AI-assisted and automated — no external human audit firm has reviewed the codebase yet. **Mitigation:** Tight caps (`$100` private solo → conservative Capped Beta) and transparent single-host risk disclosure (`docs/THREAT_MODEL.md`).
