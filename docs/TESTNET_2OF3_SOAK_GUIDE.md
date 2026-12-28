# Mainnet-Shaped 2-of-3 Testnet Soak Guide (and Rollback) *(Historical Pre-Isolation Doc)*

> **Historical Archive:** Predates isolated `bsc-signer-1..3` containers (now mandatory on Mainnet in `docker-compose.prod.yml`; `clob-api` holds ZERO BSC EVM validator keys). See `docs/MAINNET_LAUNCH_RUNBOOK.md` for current Mainnet architecture.

This guide runs the **current `BRIDGE_MODE=single_host_capped` 4-container topology** (`signer-1..3` Sirius L1 gRPC/WASM executors + `clob-api` with 2-of-3 on-chain EIP-712 validator threshold via `BridgeTimelock` + RAM-only `tmpfs` Docker secrets + `restart: "no"`) against your **live BSC Testnet Vault v4**:

> **Honest Architecture Disclosure:** In this `single_host_capped` topology, all 3 BSC EVM validator keys (`BSC_BRIDGE_VALIDATOR_{1,2,3}_PK_FILE`), the relayer key (`BSC_BRIDGE_RELAYER_PK_FILE`), and the Sirius hot-float key (`SIRIUS_BRIDGE_HOT_FLOAT_PK_FILE`) are mounted into `clob-api`, and `signWithdrawalQuorum()` signs EIP-712 withdrawals **in-process**. The 3 `signer-1..3` containers are **Sirius L1 executors**, not BSC EVM bridge signers. A compromise of the `clob-api` process gives an attacker the BSC-side quorum, relayer gas key, and Sirius hot-float; protection comes from the on-chain caps, 48h Timelock, phone Guardian `pause()`, offline Safe, and external Watchtower — **not** process separation. (See `docs/LOCAL_BSC_SIGNER_SEPARATION_DESIGN.md` for the planned local BSC signer separation design.)

- **Vault v4:** `0x1602f94cB0e3A989F2C6e3bAd99c2C85b21860f3`
- **BridgeTimelock (300s):** `0x8D06a6D31B625FD143deE45179e21B7E324EB9a0`
- **DepositForwarderFactory:** `0xE71D982122d597842aA8Bee924de26250DbA8132`
- **Guardian (phone MetaMask):** `0xc2be0f77ff7688437e276ab52f91d830185e5b83`

---

## Key Lifecycle: How Plaintext Keys Become Persisted Encrypted Storage

There are **two distinct key sets** in the 2-of-3 soak — neither is ever stored plaintext on disk:

1. **Sirius L1 Signer Keystores (`soak-secrets/node{1,2,3}/validator_key.enc`):**
   - Generated as **AES-256-GCM + scrypt encrypted keystores** directly on SSD under `/opt/sirius-clob/soak-secrets/node{1,2,3}/validator_key.enc` (passphrases kept ONLY in RAM `tmpfs` `/run/sirius-secrets/node{1,2,3}_keystore_pass`).
   - Persisted across reboots and **automatically included in the nightly `age` R2 backup** (`scripts/backup_encrypted.sh` copies `soak-secrets/node*/validator_key.enc` → `payload/soak-keystores/`).
2. **EVM Bridge Validator Keys (`BSC_BRIDGE_VALIDATOR_{1,2,3}_PK`):**
   - `testnet_rotate_to_2of3_timelock.js --rotate` generates `validator_{1,2,3}.key` strictly inside RAM `tmpfs` (`/run/sirius-secrets/soak-validators/`).
   - You immediately seal those 3 keys + `BSC_BRIDGE_RELAYER_PK` + `SIRIUS_BRIDGE_HOT_FLOAT_PK` + `NODE{1,2,3}_KEYSTORE_PASS` into `/etc/sirius-clob/ram-keys.age` (`unlock_thinkpad_ram_keys.sh --seal`), then delete `/run/sirius-secrets/soak-validators/`.
   - At runtime, `clob-api` receives them strictly via **Docker Compose `secrets:`** (`*_FILE=/run/secrets/...`) — never via `env_file` and never in Docker's `config.v2.json`.

---

## Step 1 — Dry-Run the Timelock Rotation (Read-Only, Zero Gas)

```bash
cd /opt/sirius-clob/contracts/bsc-bridge
node scripts/testnet_rotate_to_2of3_timelock.js --dry-run
```

---

## Step 2 — Generate Encrypted Signer Keystores & Rotate Vault to 2-of-3 (300s Timelock)

```bash
# 2a. Create persisted encrypted Sirius L1 keystores for signer-1, signer-2, signer-3
for n in node1 node2 node3; do
  mkdir -p "/opt/sirius-clob/soak-secrets/$n" "/opt/sirius-clob/soak-data/$n"
  node /opt/sirius-clob/executor/validator_keystore.js generate \
    --node "$n" \
    --dir "/opt/sirius-clob/soak-secrets/$n"
done
mkdir -p /opt/sirius-clob/soak-data/sqlite

# 2b. Generate 3 EVM validator keys in RAM tmpfs and rotate live Testnet Vault via 300s Timelock
sudo mkdir -p /run/sirius-secrets/soak-validators && sudo chmod 700 /run/sirius-secrets/soak-validators
cd /opt/sirius-clob/contracts/bsc-bridge
node scripts/testnet_rotate_to_2of3_timelock.js \
  --rotate \
  --key-file ~/.sirius-testnet-rehearsal.key \
  --out-dir /run/sirius-secrets/soak-validators
```

---

## Step 3 — Seal All Secrets Into `/etc/sirius-clob/ram-keys.age` & Start the 4-Container Soak

1. Seal `BSC_BRIDGE_RELAYER_PK`, `SIRIUS_BRIDGE_HOT_FLOAT_PK`, `BSC_BRIDGE_VALIDATOR_{1,2,3}_PK` (from `/run/sirius-secrets/soak-validators/validator_{1,2,3}.key`), and `NODE{1,2,3}_KEYSTORE_PASS` with a strong master passphrase (**5+ random Diceware words**):
   ```bash
   sudo bash /opt/sirius-clob/scripts/unlock_thinkpad_ram_keys.sh --seal
   sudo rm -rf /run/sirius-secrets/soak-validators
   ```
2. Stop the old 1-container Testnet demo, unlock into RAM tmpfs, and start the 4-container soak stack:
   ```bash
   docker stop sirius-testnet2-api
   sudo SIRIUS_COMPOSE_FILE=/opt/sirius-clob/docker-compose.testnet-2of3-soak.yml \
     bash /opt/sirius-clob/scripts/unlock_thinkpad_ram_keys.sh --up
   sudo bash /opt/sirius-clob/scripts/unlock_thinkpad_ram_keys.sh --status
   ```
   Confirm `check_no_keys_on_disk.sh` prints `[PASS] Zero plaintext bridge private keys found on disk or in Docker metadata.`

---

## Step 4 — Verify Deposit & 2-of-3 Withdrawal End-to-End

1. Send `0.02 tBNB` to your CREATE2 deposit address in `https://web-wallet-exchange.igorgoc.workers.dev` and note the BSC sweep tx hash (`0x...`).
2. Withdraw `0.015 wbnb` back to your phone MetaMask and note the Sirius burn tx hash (`64-char hex`).
3. Run the automated verifier:
   ```bash
   node /opt/sirius-clob/scripts/verify_testnet_2of3_soak.js \
     --api http://127.0.0.1:8088 \
     --deposit-tx 0x<BSC_SWEEP_TX_HASH> \
     --withdraw-tx <SIRIUS_BURN_TX_HASH>
   ```
   Confirm it prints `[OK] Withdrawal verified with 2/3 EIP-712 signatures and settled to COMPLETED.`

---

## What a Reboot Does to the 2-of-3 Soak & How to Recover

- **On reboot / power cut:**
  1. `/run/sirius-secrets` (`tmpfs`) is **wiped completely** from RAM.
  2. Because all 4 services in `docker-compose.testnet-2of3-soak.yml` use **`restart: "no"`**, **no bridge or signer container starts after boot** until you explicitly unlock.
  3. Persisted encrypted `soak-secrets/node{1,2,3}/validator_key.enc`, `/etc/sirius-clob/ram-keys.age`, and SQLite state in `soak-data/sqlite/` remain intact on SSD.
- **Recovery (~30 seconds via Tailscale):**
  ```bash
  ssh -t sirius-server "sudo SIRIUS_COMPOSE_FILE=/opt/sirius-clob/docker-compose.testnet-2of3-soak.yml bash /opt/sirius-clob/scripts/unlock_thinkpad_ram_keys.sh --up"
  ssh -t sirius-server "sudo bash /opt/sirius-clob/scripts/unlock_thinkpad_ram_keys.sh --status"
  curl -sf https://sirius-server.tail4843ae.ts.net/api/clob/health
  ```

---

## Rollback Back to 1-of-1 Demo (Anytime, ~5 Minutes)

1. **Rotate Vault back to 1-of-1 via Timelock (300s):**
   ```bash
   cd /opt/sirius-clob/contracts/bsc-bridge
   node scripts/testnet_rotate_to_2of3_timelock.js \
     --rollback \
     --key-file ~/.sirius-testnet-rehearsal.key
   ```
2. **Lock/stop the 4-container soak stack (wipes RAM tmpfs & removes containers) and restart the 1-container demo:**
   ```bash
   sudo SIRIUS_COMPOSE_FILE=/opt/sirius-clob/docker-compose.testnet-2of3-soak.yml \
     bash /opt/sirius-clob/scripts/unlock_thinkpad_ram_keys.sh --lock
   docker start sirius-testnet2-api
   curl -s http://127.0.0.1:8088/api/clob/health
   ```
