# Replacing Legacy `sirius-testnet2-api` & Rotating Exposed Testnet Keys *(Historical / Completed)*

> **Historical Archive:** Completed during Testnet hardening; superseded by isolated `bsc-signer-1..3` production stack (`docker-compose.prod.yml`, `docs/MAINNET_LAUNCH_RUNBOOK.md`).

> The legacy `sirius-testnet2-api` container was started with `--env-file /home/igor/.testnet2_bridge.env` and `--restart unless-stopped`, which persisted 3 Testnet keys (`BSC_BRIDGE_SIGNER_PK`, `BSC_BRIDGE_RELAYER_PK`, `SIRIUS_BRIDGE_HOT_FLOAT_PK`) in Docker's on-disk `config.v2.json`.
> This guide replaces that container with the secrets-only RAM-tmpfs Compose stack, rotates all 3 Testnet keys cleanly, and includes a full rollback.

---

## 1. What Changes On-Chain vs Off-Chain When Rotating the 3 Keys

| Exposed Testnet Key | Current Role | On-Chain Change Required? | How to Rotate |
|---|---|---|---|
| **1. Signer / Validator (`0x08CD...343a`)** | 1-of-1 validator on Vault `0x1602...60f3` AND proposer/executor on Timelock `0x8D06...9a0` | **YES — via 300s `BridgeTimelock`** | (a) Rotate Vault validators to 3 fresh keys (`threshold = 2`) via `testnet_rotate_to_2of3_timelock.js --rotate`.<br>(b) Optionally grant `PROPOSER_ROLE` + `EXECUTOR_ROLE` on `BridgeTimelock` (`0x8D06...9a0`) to a new offline/separate admin address and revoke the old address via a 300s Timelock self-call, and rotate `UNPAUSER_ROLE` / `RISK_REDUCER_ROLE` on Vault `0x1602...60f3` via 300s Timelock. |
| **2. Relayer Gas Wallet (`0x08CD...343a`)** | Permissionless BSC tx broadcaster (pays gas for sweeps/withdrawals) | **NO** — `withdraw()` and `deployAndSweepBNB()` are permissionless | Generate a fresh BSC Testnet EOA, send ~0.05 tBNB gas to it, drain/stop using the old EOA, and seal the new key as `BSC_BRIDGE_RELAYER_PK`. |
| **3. Sirius Hot-Float (`VC46...JTLV`)** | Sends Testnet `wbnb` / `wusdt` to users on deposit | **NO** (off-chain config) | Generate a fresh Sirius Testnet 2 wallet (`V...`), fund it with a small Testnet `wbnb`/`wusdt` float + ~50 tXPX gas from `VC46...JTLV`, and seal the new key as `SIRIUS_BRIDGE_HOT_FLOAT_PK`. |

---

## 2. Step-by-Step Replacement & Key Rotation

### Step A — Remove Legacy Container & Plaintext `.env` File
```bash
ssh sirius-server
docker stop sirius-testnet2-api
docker rm sirius-testnet2-api
rm -f /home/igor/.testnet2_bridge.env
```
*(Removing the container deletes its `/var/lib/docker/containers/<id>/config.v2.json` on disk.)*

### Step B — Rotate Validator Set on Testnet Vault (300s Timelock)
```bash
cd /opt/sirius-clob/contracts/bsc-bridge
sudo mkdir -p /run/sirius-secrets/soak-validators && sudo chmod 700 /run/sirius-secrets/soak-validators
node scripts/testnet_rotate_to_2of3_timelock.js \
  --rotate \
  --key-file ~/.sirius-testnet-rehearsal.key \
  --out-dir /run/sirius-secrets/soak-validators
```
*(Optional: if rotating the Timelock admin/proposer/executor too, schedule `grantRole(PROPOSER_ROLE, newAdmin)`, `grantRole(EXECUTOR_ROLE, newAdmin)`, and `revokeRole(..., 0x08CD...343a)` on `0x8D06...9a0` with 300s delay, plus `grantRole(UNPAUSER_ROLE, newAdmin)` / `grantRole(RISK_REDUCER_ROLE, newAdmin)` on Vault `0x1602...60f3`.)*

### Step C — Generate Persisted Encrypted Signer Keystores & Seal New Keys Into RAM Bundle
```bash
# 1. Create AES-256-GCM encrypted keystores for signer-1, signer-2, signer-3
for n in node1 node2 node3; do
  mkdir -p "/opt/sirius-clob/soak-secrets/$n" "/opt/sirius-clob/soak-data/$n"
  node /opt/sirius-clob/executor/validator_keystore.js generate \
    --node "$n" \
    --dir "/opt/sirius-clob/soak-secrets/$n"
done
mkdir -p /opt/sirius-clob/soak-data/sqlite

# 2. Ensure non-secret config exists at /etc/sirius-clob/testnet2-soak.env (ZERO *_PK lines)
sudo mkdir -p /etc/sirius-clob
sudo sh -c 'cat > /etc/sirius-clob/testnet2-soak.env <<EOF
SIRIUS_NETWORK=testnet2
BRIDGE_MODE=single_host_capped
BRIDGE_WATCHTOWER_AUTO_PAUSE=false
EOF
chmod 600 /etc/sirius-clob/testnet2-soak.env'

# 3. Seal the NEW relayer PK, NEW Sirius hot-float PK, 3 NEW EVM validator PKs, and 3 keystore passphrases
#    Use a strong 5+ random word master passphrase!
sudo bash /opt/sirius-clob/scripts/unlock_thinkpad_ram_keys.sh --seal
sudo rm -rf /run/sirius-secrets/soak-validators
```

### Step D — Unlock Into RAM, Start Stack, Verify Signing & Zero-Keys-On-Disk
```bash
# 1. Unlock into RAM tmpfs (root:root 0700 dir; files chowned to UIDs 1001..1004 mode 0400) and start stack
sudo SIRIUS_COMPOSE_FILE=/opt/sirius-clob/docker-compose.testnet-2of3-soak.yml \
  bash /opt/sirius-clob/scripts/unlock_thinkpad_ram_keys.sh --up

# 2. Verify all 4 containers are Up and healthy
docker compose -f /opt/sirius-clob/docker-compose.testnet-2of3-soak.yml ps
curl -sf http://127.0.0.1:8088/api/clob/health
curl -sf http://127.0.0.1:8088/api/bridge/info | head -c 500

# 3. Verify signers loaded encrypted keystores & check_no_keys_on_disk.sh PASSES
docker compose -f /opt/sirius-clob/docker-compose.testnet-2of3-soak.yml logs --tail 15 signer-1 signer-2 signer-3
sudo bash /opt/sirius-clob/scripts/unlock_thinkpad_ram_keys.sh --status
sudo bash /opt/sirius-clob/scripts/check_no_keys_on_disk.sh
```

### Step E — Real Reboot Verification (Proves Nothing Starts Until Unlock)
```bash
# 1. Reboot ThinkPad
sudo reboot

# 2. After ~45s, SSH back in and verify ZERO bridge containers started & /run/sirius-secrets is UNMOUNTED
ssh -t sirius-server "docker ps && sudo bash /opt/sirius-clob/scripts/unlock_thinkpad_ram_keys.sh --status"

# 3. Unlock once (1 master passphrase) and confirm stack resumes cleanly
ssh -t sirius-server "sudo SIRIUS_COMPOSE_FILE=/opt/sirius-clob/docker-compose.testnet-2of3-soak.yml bash /opt/sirius-clob/scripts/unlock_thinkpad_ram_keys.sh --up && docker compose -f /opt/sirius-clob/docker-compose.testnet-2of3-soak.yml ps && sudo bash /opt/sirius-clob/scripts/check_no_keys_on_disk.sh"
```

---

## 3. Rollback Plan

If you need to revert to the 1-of-1 Testnet setup at any time:
1. Rotate the Testnet Vault back to 1-of-1 via the 300s Timelock:
   ```bash
   cd /opt/sirius-clob/contracts/bsc-bridge
   node scripts/testnet_rotate_to_2of3_timelock.js --rollback --key-file ~/.sirius-testnet-rehearsal.key
   ```
   *(If you also rotated the Timelock proposer/executor in Step B, pass `--key-file` for the new admin key.)*
2. Stop & remove the 4-container stack and wipe RAM:
   ```bash
   sudo SIRIUS_COMPOSE_FILE=/opt/sirius-clob/docker-compose.testnet-2of3-soak.yml \
     bash /opt/sirius-clob/scripts/unlock_thinkpad_ram_keys.sh --lock
   ```
3. Return any remaining Testnet `wbnb`/`wusdt` float from the new Sirius hot-float wallet back to `VC46DFR25R5EWJWR32E4TFOYC57VXFNPKAASJTLV`.
