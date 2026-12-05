# Hetzner Cloud VPS Hardening & Operations Guide (Single-Host Capped Beta)

## 1. Server Sizing & Architecture
- **Plan:** Hetzner Cloud EU (Falkenstein / Nuremberg / Helsinki), **x86_64** (NOT ARM, to avoid native build issues with `better-sqlite3` and WASM tooling).
- **Minimum plan:** **CX22 (2 vCPU, 4 GB RAM, 40 GB NVMe)** — benchmarked full stack (API + relayer + 3 executors + SQLite under stress tests) peaked at **463 MB RSS** and **112.7% CPU (1.13 vCPU)**, leaving >55% RAM headroom and >40% CPU headroom including OS + Docker + reverse proxy.
- **Trust model:** Single-operator capped beta. Safety comes from strict caps, offline key separation, and external alert-only monitoring — **not** decentralization.

## 2. Account Security (Do First)
- Enable **hardware FIDO2/WebAuthn or TOTP 2FA** on both your **Hetzner Cloud** account and your **Cloudflare** account.
- **Hetzner snapshots/backups are NOT your disaster recovery plan:** snapshots live in the same Hetzner account. If your Hetzner account is compromised, locked, or suspended, you lose both the VPS and its snapshots. Use the nightly off-provider encrypted backup to Cloudflare R2 or Backblaze B2 (Section 6).

## 3. OS & Network Hardening Checklist
1. **SSH Keys Only:**
   - Edit `/etc/ssh/sshd_config`:
     ```
     PermitRootLogin no
     PasswordAuthentication no
     ChallengeResponseAuthentication no
     PubkeyAuthentication yes
     AuthenticationMethods publickey
     ```
   - `sudo systemctl reload ssh`
2. **Hetzner Cloud Firewall (Layer 1 — Network Edge):**
   - Inbound TCP `443`: allow **ONLY** official Cloudflare IPv4/IPv6 CIDR ranges (`https://www.cloudflare.com/ips/`).
   - Inbound TCP `22`: allow **ONLY** your operator static IP / VPN IP.
   - All other inbound ports (including `8088`, `5051–5053`): **DENY**.
3. **Host Firewall `ufw` (Layer 2 — Defense in Depth):**
   ```bash
   sudo ufw default deny incoming
   sudo ufw default allow outgoing
   sudo ufw allow from <YOUR_OPERATOR_IP> to any port 22 proto tcp
   # Allow 443 from Cloudflare ranges only (scripted from cloudflare.com/ips-v4 & ips-v6)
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

## 5. External Alert-Only Watchtower
- Run `scripts/external_watchtower.js` **outside** the VPS (e.g. `.github/workflows/external-watchtower.yml` every 10 minutes). It holds **zero** private keys and alerts Telegram on:
  - VPS/API unreachable,
  - Reserve vs Sirius circulating supply drift,
  - Timelock `CallScheduled`, `CallExecuted`, `Cancelled`,
  - Vault `Paused`, `ValidatorSetUpdated`, `TokenConfigured`, `EmergencyCapsLowered`, `EmergencyTokenDisabled`, `EmergencyValidatorRemoved`,
  - Outflow approaching daily cap (≥80%).
- **Manual Pause Procedure:** On any critical alert, open your offline Guardian hardware/phone wallet and call `SiriusBridgeVault.pause()` on BSC. Once resolved, the Safe multisig (`UNPAUSER_ROLE`) calls `unpause()` directly (no 48h delay).

## 6. Nightly Encrypted Off-Provider Backups & Restore Procedure
- **Backup script:** `scripts/backup_encrypted.sh` (run via `systemd` timer or root cron at `02:30 UTC`):
  - Uses `sqlite3 .backup` (WAL-safe consistent snapshot) + bundles encrypted `validator_key.enc` files.
  - Encrypts the tarball with AES-256 (`openssl enc -aes-256-cbc -pbkdf2 -iter 600000`) using `/etc/sirius-clob/secrets/backup_passphrase`.
  - Uploads the `.tar.gz.enc` + `.sha256` to **Cloudflare R2** or **Backblaze B2** via `rclone` or `aws s3 cp`.
- **Automated restore test:** Run `scripts/test_backup_restore.sh <backup.tar.gz.enc> <passphrase_file>` monthly (or in CI) to verify checksum, decryption, `sqlite3 "PRAGMA integrity_check;"`, and keystore file presence.
- **Disaster Recovery Restore Procedure:**
  1. Provision a fresh Hetzner x86 VPS (or alternative EU VPS provider if Hetzner account is unavailable) and apply Section 3 hardening.
  2. Download the latest `.tar.gz.enc` and `.sha256` from R2/B2.
  3. Verify `sha256sum -c` and decrypt using your offline backup passphrase.
  4. Place the restored SQLite DB into `./data/sqlite/` and `validator_key.enc` files into `./secrets/node*/` with `chmod 600` and matching UID ownership (`1001–1004`).
  5. Start `docker compose -f docker-compose.hetzner.yml up -d` and verify `/api/clob/health` and `/api/bridge/reserves`.
