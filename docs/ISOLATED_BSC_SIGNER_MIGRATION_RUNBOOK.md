# ThinkPad Migration, Failure-Drill & Rollback Runbook — Isolated BSC Signers (`bsc-signer-1..3`) *(Historical Testnet Migration)*

> **Historical Archive:** Completed during Testnet 2 soak migration. For live Mainnet operations, see `docs/MAINNET_LAUNCH_RUNBOOK.md` and `docs/INCIDENT_RUNBOOK.md` (transfer IDs use `IN:<chainId>:<vault8>:<depositId>`).

> **Scope:** Moving the running ThinkPad (`sirius-server`) soak stack (`docker-compose.testnet-2of3-soak.yml`) onto isolated non-root BSC EVM signer containers (`bsc-signer-1..3` on dedicated `bsc-signer-net`, UIDs `1011..1013`), verifying live deposits/withdrawals, running Kill-1 and Kill-2 failure drills, verifying zero keys on disk, and rolling back safely if anything fails.
>
> **Soak Clock Rule:** **Day 1 of the Testnet soak restarts on the migration day** (see `docs/SOAK_14DAY_LOG_TEMPLATE.md`).

---

## 1. Migration Steps (ThinkPad `sirius-server`)

### Step 1.0 — Verify required public sender-guard addresses in env file
Before starting `bsc-signer-1..3`, ensure `/etc/sirius-clob/testnet2-soak.env` (or `/etc/sirius-clob/api.env` on Mainnet) defines all three **public** Sirius addresses so `bsc-signer-1..3` enforce `forbiddenBurnSenders` at boot (signers **refuse to start** if any of the 3 is missing):
```bash
# Public Sirius addresses (zero private keys!) required in /etc/sirius-clob/testnet2-soak.env (or api.env on Mainnet):
SIRIUS_TESTNET_BRIDGE_ADDRESS=<V...>       # (Mainnet: SIRIUS_MAINNET_BRIDGE_ADDRESS=X...)
SIRIUS_TESTNET_HOT_FLOAT_ADDRESS=<V...>    # (Mainnet: SIRIUS_MAINNET_HOT_FLOAT_ADDRESS=X...)
SIRIUS_TESTNET_COLD_ISSUER_ADDRESS=<V...>  # (Mainnet: SIRIUS_MAINNET_COLD_ISSUER_ADDRESS=X...)
```

### Step 1A — Pull, review diff, save rollback image, and rebuild
```bash
ssh -t sirius-server "sudo SIRIUS_COMPOSE_FILE=/opt/sirius-clob/docker-compose.testnet-2of3-soak.yml bash /opt/sirius-clob/scripts/update_sirius.sh"
```
**Expected output:**
- Prints `git log --oneline PREV..origin/main` and changed files.
- Prompts `Type "yes" to pull, rebuild, and restart...`
- Tags previous image as `sirius-clob-backend:rollback` and rebuilds `sirius-clob-backend:latest`.
- Prints `bridge_transfers` counts per status before restarting — if **any** transfer is non-terminal (not `COMPLETED`/`FAILED`/`REFUNDED`), warns loudly and requires typing `"yes"` **a second time**.
- Saves an atomic online SQLite snapshot (`VACUUM INTO` + `PRAGMA integrity_check=ok`) to **`/var/backups/sirius-clob/pre-update-clob_state-<UTC>.db`** (`chmod 600`, **unencrypted local host rollback copy**, contains operational transfer/order rows only and **zero private keys**; retention automatically keeps the **last 10** `pre-update-*.db` files). Nightly off-server Cloudflare R2 backups remain separately `age`-encrypted.

### Step 1B — Unlock RAM-only secrets (creates `bsc_signer_auth_token_*`, sets UIDs `1011..1013`, auto-chowns data dirs) & start stack
```bash
ssh -t sirius-server "sudo SIRIUS_COMPOSE_FILE=/opt/sirius-clob/docker-compose.testnet-2of3-soak.yml bash /opt/sirius-clob/scripts/unlock_thinkpad_ram_keys.sh --up"
```
**Expected output:**
- Prompts for your master `age` passphrase.
- `[OK] Separate secret files loaded into RAM-only tmpfs (/run/sirius-secrets).`
- Starts `clob-api`, `bsc-signer-1`, `bsc-signer-2`, `bsc-signer-3` (and `signer-1..3` when `node1..3_keystore_pass` are sealed).

---

## 2. Health, Isolation & Zero-Keys Verification

```bash
# 1. Container status (bsc-signer-1..3 and clob-api all Up)
ssh sirius-server "docker compose -f /opt/sirius-clob/docker-compose.testnet-2of3-soak.yml ps"

# 2. API health + isolated_local_signers mode + 3 validator addresses
curl -s https://sirius-server.tail4843ae.ts.net/api/clob/health && echo ""
curl -s https://sirius-server.tail4843ae.ts.net/api/bridge/info | python3 -c "import sys,json; d=json.load(sys.stdin); print(d['quorum'])"

# 3. Verify clob-api has ZERO validator secret files mounted in /run/secrets
ssh sirius-server "docker exec sirius-clob-clob-api-1 ls -la /run/secrets"

# 4. Verify bsc-signer-1..3 startup logs & /health enforce forbiddenBurnSenders (bridge + hot-float + cold issuer)
ssh sirius-server 'for i in 1 2 3; do echo "=== bsc-signer-$i ==="; docker logs sirius-clob-bsc-signer-$i-1 2>&1 | grep -E "forbiddenBurnSenders|Isolated BSC EVM Signer" | tail -n 2; docker exec sirius-clob-clob-api-1 curl -fsS "http://bsc-signer-$i:$((7000+i))/health"; echo ""; done'

# 5. Run full health report (includes isolated signer forbiddenBurnSenders check) + RAM secret permissions + zero-keys scan
ssh -t sirius-server "sudo bash /opt/sirius-clob/scripts/status.sh && sudo bash /opt/sirius-clob/scripts/unlock_thinkpad_ram_keys.sh --status && sudo bash /opt/sirius-clob/scripts/check_no_keys_on_disk.sh"
```
**Expected output:**
- `/api/clob/health`: `{"ok":true,"status":"ok","network":"testnet2"}`
- `/api/bridge/info`: `'mode': 'isolated_local_signers', 'threshold': 2` with `bsc-signer-1`, `bsc-signer-2`, `bsc-signer-3`.
- `/run/secrets` inside `clob-api`: contains **only** `bsc_bridge_relayer_pk`, `sirius_bridge_hot_float_pk`, `bsc_signer_auth_token_api` (**zero** `bsc_bridge_validator_*`).
- `bsc-signer-1..3` startup logs & `/health`: print `forbiddenBurnSenders` and `forbiddenBurnSenderRoles` containing valid `bridge`, `hotFloat`, and `coldIssuer` public addresses.
- `status.sh`: `[GREEN] bsc-signer-1..3 UP; forbiddenBurnSenders enforced (...)` and `OVERALL STATUS: ALL GREEN`.
- `check_no_keys_on_disk.sh`: `[PASS] Zero plaintext bridge private keys found on disk or in Docker metadata.`

---

## 3. Real Deposit & Withdrawal Verification Through Isolated Signers

1. **Deposit (BSC Testnet → Sirius Testnet 2):**
   - Send `0.02 tBNB` to your personal CREATE2 deposit address in the Bridge modal (`Deposit` tab).
   - Confirm `/api/bridge/transfers` records `IN:97:<nonce>` transitioning to `status: "COMPLETED"` and your Sirius wallet receives `+0.02 wbnb`.
2. **Withdrawal (Sirius Testnet 2 → BSC Testnet):**
   - Submit a `0.02 wbnb` withdrawal in the Bridge modal (`Withdraw` tab) to your BSC Testnet address.
   - Verify the Withdraw modal progresses: `Confirming on Sirius chain…` → `✓ Confirmed on Sirius chain` → `✓ Confirmed on BSC chain` (with BscScan link).
   - Verify `/api/bridge/transfers` shows `status: "COMPLETED"`, `dest_tx_hash: "0x..."`, and `proof_json` listing 2 of `bsc-signer-1..3`.

---

## 4. Failure Drills (Kill-1-Signer & Kill-2-Signers)

### Drill 4A — Kill 1 Signer (2-of-3 Liveness Must Hold)
```bash
# Stop bsc-signer-3 (leaving bsc-signer-1 and bsc-signer-2 alive)
ssh sirius-server "docker stop sirius-clob-bsc-signer-3-1"
```
1. Submit a small Testnet withdrawal (e.g., `0.02 wbnb`) from the web wallet.
2. **Expected result:** Withdrawal **succeeds normally** (`COMPLETED`) with 2 valid signatures from `bsc-signer-1` and `bsc-signer-2`.
3. Bring `bsc-signer-3` back up:
```bash
ssh sirius-server "docker start sirius-clob-bsc-signer-3-1"
```

### Drill 4B — Kill 2 Signers (Fail-Closed Refusal Required)
```bash
# Stop bsc-signer-2 and bsc-signer-3 (only 1 of 3 alive, below threshold 2)
ssh sirius-server "docker stop sirius-clob-bsc-signer-2-1 sirius-clob-bsc-signer-3-1"
```
1. Submit a small Testnet withdrawal (`0.02 wbnb`) and call `/api/bridge/withdraw/verify` with its Sirius tx hash.
2. **Expected result:** `clob-api` refuses with `INSUFFICIENT_REMOTE_QUORUM` (`quorumCount: 1, threshold: 2`). Zero BSC transactions are sent and the burn stays safely recorded in SQLite (`BURNED`).
3. Bring both signers back up and verify automatic recovery:
```bash
ssh sirius-server "docker start sirius-clob-bsc-signer-2-1 sirius-clob-bsc-signer-3-1"
```
4. **Expected result:** On the next relayer tick (~15–30s), the pending withdrawal automatically collects 2-of-3 signatures and completes cleanly on BSC!

---

## 5. Rollback Procedure (If Anything Fails)

If an update ever fails health checks or needs immediate rollback to the previous working image:

```bash
ssh -t sirius-server 'sudo bash -c "
  cd /opt/sirius-clob
  docker compose -f docker-compose.testnet-2of3-soak.yml down --remove-orphans
  docker tag sirius-clob-backend:rollback sirius-clob-backend:latest
  git checkout <PREVIOUS_KNOWN_GOOD_COMMIT>
  SIRIUS_COMPOSE_FILE=/opt/sirius-clob/docker-compose.testnet-2of3-soak.yml bash /opt/sirius-clob/scripts/unlock_thinkpad_ram_keys.sh --up
  curl -sf http://127.0.0.1:8088/api/clob/health && echo \"\"
  bash /opt/sirius-clob/scripts/check_no_keys_on_disk.sh
"'
```
*(Because `soak-data/sqlite/clob_state.db` and `soak-data/bsc-signer-*/signer.db` are persistent volumes outside the container image, rolling back the image preserves all transfer cursors and anti-equivocation journals intact.)*
