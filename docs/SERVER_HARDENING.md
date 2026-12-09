# Ubuntu x86_64 Server Hardening & Operations Guide (Single-Host Capped Beta)

## 1. Server Sizing & Architecture
- **Host:** Dedicated **Ubuntu 24.04 LTS x86_64** machine (Lenovo ThinkPad T440: Intel i5-4300U, 8 GB RAM, 233 GB SSD, wired Ethernet, dual built-in UPS batteries capped at 75–80% — **NOT ARM**, to avoid native build issues with `better-sqlite3` and WASM tooling).
- **Minimum requirement:** **2 vCPU, 4 GB RAM, 40 GB SSD** — benchmarked full stack (API + relayer + 3 executors + SQLite under stress tests) peaked at **463 MB RSS** and **1.13 vCPU**, leaving ample RAM and CPU headroom including OS + Docker + tunnel.
- **Trust model:** Single-operator capped beta. Safety comes from strict caps, offline key separation, and external alert-only monitoring — **not** decentralization.

## 2. Account Security (Do First)
- Enable **hardware FIDO2/WebAuthn or TOTP 2FA** on your **Cloudflare**, **Tailscale**, and **GitHub** accounts.
- **Local SSD backups are NOT your disaster recovery plan:** if the laptop SSD fails or is stolen, local copies are lost too. Use nightly off-site `age` public-key encrypted backups to **Cloudflare R2** (Section 6).

## 3. OS & Network Hardening Checklist
1. **SSH Keys Only:**
   - `/etc/ssh/sshd_config.d/99-sirius-hardening.conf`:
     ```
     PermitRootLogin no
     PasswordAuthentication no
     KbdInteractiveAuthentication no
     PubkeyAuthentication yes
     AuthenticationMethods publickey
     AllowUsers igor
     ```
   - `sudo systemctl reload ssh`
2. **Zero Open Router Ports (Outbound Tunnels Only):**
   - **Private SSH:** via **Tailscale** (`tailscale0`) only — blocked on home LAN and public internet.
   - **Public HTTPS API:** via **Cloudflare Tunnel (`cloudflared`)** on Mainnet (or **Tailscale Funnel** on Testnet) forwarding to `127.0.0.1:8088`.
   - Zero inbound port forwarding on the home router.
3. **Host Firewall `ufw`:**
   ```bash
   sudo ufw default deny incoming
   sudo ufw default allow outgoing
   sudo ufw allow in on tailscale0 to any port 22 proto tcp comment "Tailscale SSH only"
   sudo ufw enable
   ```
4. **Intrusion Prevention (`fail2ban`):**
   ```bash
   sudo apt-get install -y fail2ban
   sudo systemctl enable --now fail2ban
   ```
5. **Automatic Security Updates (`unattended-upgrades`):**
   ```bash
   sudo apt-get install -y unattended-upgrades
   sudo dpkg-reconfigure -plow unattended-upgrades
   ```
6. **Cloudflare in Front:**
   - DNS proxied (orange cloud), SSL/TLS mode **Full (Strict)** using a Cloudflare Origin Certificate on Caddy/nginx listening on `:443` and proxying to `127.0.0.1:8088`.
7. **No Secrets in Logs:**
   - Never pass private keys or passphrases on the command line or print them to stdout/stderr.
   - Store `/etc/sirius-clob/api.env` and `/etc/sirius-clob/secrets/*` as `chmod 600` root-owned files outside git.
   - Configure Docker `json-file` log rotation (`max-size: 20m`, `max-file: 5`).

## 4. Key Separation on the VPS
- **NEVER on the VPS:** `BSC_BRIDGE_ADMIN_PK` (Safe multisig), `BSC_BRIDGE_UNPAUSER_PK` (Safe multisig), `BSC_BRIDGE_GUARDIAN_PK` (hardware/phone wallet). Both `server.js` and `deploy.js` refuse to start on Mainnet if any of these env vars are set.
- **Encrypted on the VPS:** Validator keys are stored as AES-256-GCM + scrypt envelopes (`validator_key.enc`) readable ONLY by their dedicated unprivileged signer container UID (`1001`, `1002`, `1003`).
- **Passphrases:** Supplied at boot via systemd credentials or root-owned `/etc/sirius-clob/secrets/*` files (never in git or plain `.env`).

## 5. External Alert-Only Watchtower & Independent Uptime Monitoring
- **External Watchtower (`scripts/external_watchtower.js`):** Runs **outside** the VPS (e.g. `.github/workflows/external-watchtower.yml` every 10 minutes, or a cheap secondary cron box). Holds **zero** private keys and alerts Telegram on:
  - VPS/API unreachable,
  - Reserve vs Sirius circulating supply drift,
  - Timelock `CallScheduled`, `CallExecuted`, `Cancelled`,
  - Vault `Paused`, `ValidatorSetUpdated`, `TokenConfigured`, `EmergencyCapsLowered`, `EmergencyTokenDisabled`, `EmergencyValidatorRemoved`,
  - Outflow approaching daily cap (≥80%).
- **GitHub Actions Cron Caveats & Dead-Man's-Switch:**
  - Scheduled GitHub Actions workflows can be delayed under GitHub load and are **automatically disabled after 60 days of repository inactivity**.
  - Set `WATCHTOWER_HEARTBEAT_URL` (e.g. a `https://hc-ping.com/<uuid>` check on **healthchecks.io** with a 30-minute period + 15-minute grace) so **silence alerts you** if the watchtower stops running.
- **End-to-End Alert Test:** Prove Telegram delivery works before launch:
  ```bash
  BRIDGE_TELEGRAM_BOT_TOKEN=... BRIDGE_TELEGRAM_CHAT_ID=... node scripts/external_watchtower.js --test-alert
  ```
- **Second Independent Uptime Monitor (UptimeRobot / Better Stack):**
  - Configure an independent HTTP(S) monitor polling `GET https://<your-api-domain>/api/clob/health` every 5 minutes, alerting on non-200 or `"ok":true` missing.
  - `/api/clob/health` returns ONLY `{ "ok": true, "status": "ok", "network": "mainnet" }` (no keys, paths, state roots, volumes, or commit hashes).
- **Manual Pause Procedure:** On any critical alert, follow `docs/INCIDENT_RUNBOOK.md` and call `SiriusBridgeVault.pause()` from your offline Guardian hardware/phone wallet.

## 6. Nightly Off-Provider Backups with `age` Public-Key Encryption & 3am Restore Procedure

### Why `age` Public-Key Encryption
- The VPS holds **ONLY the public recipient key** (`age1...` in `/etc/sirius-clob/backup_age_recipients.txt`).
- It can **write** authenticated (ChaCha20-Poly1305) encrypted backups, but even a **VPS root compromise cannot decrypt** a single backup.
- No backup passphrase or private decryption key EVER exists on the VPS.

### Generating & Storing the Offline Identity (Run on an Offline / Personal Machine)
```bash
age-keygen -o backup-identity.agekey
age-keygen -y backup-identity.agekey > backup_age_recipients.txt
```
- Copy **ONLY** `backup_age_recipients.txt` (`age1...`) to the VPS at `/etc/sirius-clob/backup_age_recipients.txt` (`chmod 644`, root-owned).
- Store `backup-identity.agekey` (`AGE-SECRET-KEY-1...`) **offline only**:
  - Print on paper (in a sealed envelope / fireproof safe) or store on a hardware-backed encrypted USB / YubiKey (`age-plugin-yubikey`).
  - Delete `backup-identity.agekey` from any internet-connected laptop after verifying you can decrypt a test archive.

### What Is Backed Up & Retention
- **Contents (`scripts/backup_encrypted.sh`):**
  1. WAL-safe SQLite snapshot (`clob.db`) + exact per-table row counts (`row_counts.txt`).
  2. Encrypted validator keystores (`validator_key.enc` ONLY — never plaintext keys or passphrases).
  3. Deployment manifests (`contracts/bsc-bridge/deployments/*.json`).
  4. Non-secret environment template (`env.template`).
- **Schedule:** Nightly at `03:15 UTC` via `/etc/cron.d/sirius-backup`, uploaded via `rclone` to **Cloudflare R2** (`r2:sirius-clob-backups`, off-site from the local server).
- **Retention:** Keep **30 daily** backups + **6 monthly** backups using R2/B2 lifecycle rules (enable object lock / versioning on the bucket so a compromised VPS R2 write token cannot delete old backups!).

### Automated Restore Self-Test
Run locally or in CI with zero production impact:
```bash
./scripts/test_backup_restore.sh
```
(Generates a throwaway `age` keypair, runs `backup_encrypted.sh`, decrypts, checks `PRAGMA integrity_check`, and diffs exact SQLite table row counts.)

### 3am Disaster Recovery Restore Procedure
1. **Pause first if compromise is suspected:** Use your offline Guardian hardware/phone wallet to call `SiriusBridgeVault.pause()` (see `docs/INCIDENT_RUNBOOK.md`).
2. **Prepare a clean Ubuntu 24.04 x86_64 machine** (spare laptop or fresh x86 server) and apply Section 3 firewall/SSH hardening.
3. **Fetch the latest `.tar.gz.age` backup** from R2/B2 to a trusted machine holding your offline `backup-identity.agekey`.
4. **Verify & extract:**
   ```bash
   ./scripts/test_backup_restore.sh sirius-backup-<STAMP>.tar.gz.age /path/to/backup-identity.agekey
   mkdir -p ./restored && age -d -i /path/to/backup-identity.agekey sirius-backup-<STAMP>.tar.gz.age | tar -C ./restored -xzf -
   ```
5. **Copy restored artifacts to the new VPS:**
   - `./restored/clob.db` → `/opt/sirius-clob/data/sqlite/clob.db` (`chown 1004:1004`, `chmod 600`)
   - `./restored/keystores/node*/validator_key.enc` → `/opt/sirius-clob/secrets/node*/validator_key.enc` (`chown 1001..1003`, `chmod 600`)
   - Recreate `/etc/sirius-clob/api.env` from `env.template` and `/etc/sirius-clob/secrets/node*_keystore_pass` (`chmod 600`).
6. **Start & verify:**
   ```bash
   docker compose -f docker-compose.prod.yml up -d
   curl -fsS http://127.0.0.1:8088/api/clob/health
   ```
7. **Unpause** via Safe multisig (`UNPAUSER_ROLE`) only after confirming reserves and health match on-chain state.

---

## 9. Protecting Your GitHub Account & `main` Branch (Supply-Chain Defense)

Because `sirius-server` pulls and builds production images from `github.com/igorgoc/sirius-clob-backend` (and Cloudflare Workers deploys `web-wallet-exchange` directly from GitHub `main`), a compromised GitHub account equals code execution on your server and wallet UI.

1. **Mandatory 2FA on GitHub:**
   - Enable **TOTP authenticator app or hardware security key (YubiKey/Passkey)** in GitHub → **Settings → Password and authentication**.
   - Print your GitHub recovery codes offline (with your `age` backup key); **never** store them on `sirius-server`.
2. **Branch Protection on `main`** (GitHub Repo → **Settings → Branches → Add branch protection rule** for `main` on both `sirius-clob-backend` and `web-wallet-exchange`):
   - **Block force pushes** and **block branch deletions**.
   - **Require status checks to pass before merging** (and require branches to be up to date):
     - `backend-tests`
     - `bridge-contracts`
     - `solidity-security` (Foundry fuzz/invariants + Slither `--fail-medium`)
   - *(Recommended)* Require a pull request before merging to `main` (even for solo work, so you review the exact diff on GitHub before merging).
3. **Human-in-the-Loop Server Deploy (`scripts/update_sirius.sh`):**
   - `scripts/update_sirius.sh` fetches `origin/main`, prints the **exact list of new commits and changed files**, and requires you to type `yes` before pulling, rebuilding, or restarting containers (use `--yes` only in tested automation).
   - Never grant `sirius-server` write/push SSH keys to GitHub — the server only needs read-only `git fetch`/`git pull`.
