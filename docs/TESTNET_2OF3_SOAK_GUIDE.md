# Mainnet-Shaped 2-of-3 Testnet Soak Guide (and Rollback)

This guide runs the **exact Mainnet container & signing topology** (3 separate non-root signer containers with separate encrypted keystores + 2-of-3 EIP-712 validator threshold via `BridgeTimelock` + RAM-only `tmpfs` hot keys) against your **live BSC Testnet Vault v4**:

- **Vault v4:** `0x1602f94cB0e3A989F2C6e3bAd99c2C85b21860f3`
- **BridgeTimelock (300s):** `0x8D06a6D31B625FD143deE45179e21B7E324EB9a0`
- **DepositForwarderFactory:** `0xE71D982122d597842aA8Bee924de26250DbA8132`
- **Guardian (phone MetaMask):** `0xc2be0f77ff7688437e276ab52f91d830185e5b83`

---

## Step 1 — Dry-Run the Timelock Rotation (Read-Only, Zero Gas)

```bash
cd /opt/sirius-clob/contracts/bsc-bridge
node scripts/testnet_rotate_to_2of3_timelock.js --dry-run
```

---

## Step 2 — Rotate Live Testnet Vault from 1-of-1 to 2-of-3 via BridgeTimelock (300s)

This generates 3 separate EVM validator keys in RAM-only `/run/sirius-secrets/soak-validators`, schedules `setValidatorSet([v1,v2,v3], 2)` on `BridgeTimelock`, waits 310s, executes it, and verifies `threshold == 2` on-chain:

```bash
sudo mkdir -p /run/sirius-secrets/soak-validators && sudo chmod 700 /run/sirius-secrets/soak-validators
cd /opt/sirius-clob/contracts/bsc-bridge
node scripts/testnet_rotate_to_2of3_timelock.js \
  --rotate \
  --key-file ~/.sirius-testnet-rehearsal.key \
  --out-dir /run/sirius-secrets/soak-validators
```

---

## Step 3 — Start the 3 Signer Containers + API (Mainnet-Shaped Topology)

1. Load `BSC_BRIDGE_RELAYER_PK`, `SIRIUS_BRIDGE_HOT_FLOAT_PK`, `BSC_BRIDGE_VALIDATOR_1_PK`, `BSC_BRIDGE_VALIDATOR_2_PK`, `BSC_BRIDGE_VALIDATOR_3_PK` into RAM-only `/run/sirius-secrets/hot_keys.env` and `node{1,2,3}_keystore_pass` into `/run/sirius-secrets/` using `scripts/unlock_thinkpad_ram_keys.sh`.
2. Stop the old 1-container Testnet demo and start the 4-container soak stack:
   ```bash
   docker stop sirius-testnet2-api
   cd /opt/sirius-clob
   SIRIUS_SECRETS_DIR=/run/sirius-secrets docker compose -f docker-compose.testnet-2of3-soak.yml up -d
   docker compose -f docker-compose.testnet-2of3-soak.yml ps
   ```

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

## Rollback Back to 1-of-1 Demo (Anytime, ~5 Minutes)

If anything goes wrong or you want to return to the 1-container 1-of-1 Testnet demo:

1. **Rotate Vault back to 1-of-1 via Timelock (300s):**
   ```bash
   cd /opt/sirius-clob/contracts/bsc-bridge
   node scripts/testnet_rotate_to_2of3_timelock.js \
     --rollback \
     --key-file ~/.sirius-testnet-rehearsal.key
   ```
2. **Stop the 4-container soak stack and restart the 1-container demo:**
   ```bash
   cd /opt/sirius-clob
   docker compose -f docker-compose.testnet-2of3-soak.yml down
   docker start sirius-testnet2-api
   curl -s http://127.0.0.1:8088/api/clob/health
   ```
