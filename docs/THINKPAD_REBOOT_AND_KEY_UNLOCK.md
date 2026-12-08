# ThinkPad Server (`sirius-server`) — Reboot, Power Cut & Key Unlock Design Note

> Plain-language guide for operating your local Ubuntu 24.04 ThinkPad T440 in `BRIDGE_MODE=single_host_capped`.

---

## 1. What Happens During a Short Power Cut (0–3 Hours)
- **Nothing stops — 100% automatic.**
- Your ThinkPad T440 has **two built-in batteries (`BAT0` + `BAT1`)**, capped at 75–80% for long life, acting as a built-in UPS.
- If house power blinks or drops for an hour, the ThinkPad keeps running without rebooting. If your home router loses power, the ThinkPad simply reconnects Tailscale / Cloudflare Tunnel automatically the moment the router comes back online.

---

## 2. What Happens After a Full Reboot or Long Power Outage

### What Starts Automatically (Zero Action Needed From You)
1. **Ubuntu 24.04 boots** → `ufw` firewall, `fail2ban`, `tailscale`, `cloudflared`, and `docker` all start automatically.
2. **Your Web Wallet (`web-wallet-exchange`)** stays online the entire time on Cloudflare Workers (99.99%+ uptime).
3. **Once Docker containers start**, the **Sirius L1 DEX** (orderbook, quotes, swaps) resumes automatically — it holds **zero** private keys.

### What Happens to the BSC ↔ Sirius Bridge Until Keys Are Unlocked
- **No user funds are ever lost.**
  - BSC deposits sit safely inside `SiriusBridgeVault` on BNB Smart Chain.
  - Sirius burns sit safely on Sirius L1.
- While the bridge signer containers are waiting for their keystore passphrases:
  - **Withdrawals pause cleanly** (no EIP-712 signatures can be produced without the unlocked validator keys).
  - **Deposits queue safely on-chain** (the relayer's SQLite block cursor stays where it left off and catches up automatically once unlocked — zero double-mint).
- **External monitoring alerts you:** UptimeRobot / GitHub External Watchtower buzzes your Telegram if the server is down or if pending transfers stop settling.

---

## 3. How Validator Keys Unlock — The 3 Options Compared

Your bridge validator keys are stored on disk as **encrypted files (`validator_key.enc`, AES-256-GCM + scrypt)** — never plaintext JSON. To start signing after a reboot, each signer container needs its passphrase.

| Option | After a Reboot | If ThinkPad Is Physically Stolen | Best For |
|---|---|---|---|
| **Option A — Root-only passphrase files on SSD** (`/etc/sirius-clob/secrets/node*_keystore_pass`, `chmod 600`, as in `docker-compose.prod.yml`) | **100% Automatic** — bridge resumes on its own in ~30 seconds. | **Weaker** — a thief with physical access to the unencrypted SSD could read both `validator_key.enc` and the passphrase file (exposure still bounded by your capped-beta limits + offline Safe/Guardian). | Traveling frequently; wanting zero-touch auto-recovery. |
| **Option B — Manual unlock into RAM-only `tmpfs`** (`/run/sirius-secrets`, wiped on every power-off) | **Needs you once (~30 sec):** SSH in via Tailscale (`ssh sirius-server`), run your unlock prompt to load passphrases into RAM, then `docker compose -f docker-compose.prod.yml up -d`. | **Strong** — unplugging the laptop wipes RAM instantly; the SSD holds ONLY encrypted `.enc` files with zero passphrases anywhere on disk. | Home laptop server where physical theft is a realistic threat. |
| **Option C — Full-Disk Encryption (LUKS)** | **Needs you at the physical keyboard** (or Dropbear initramfs SSH) before Ubuntu even boots. | **Strongest** — entire SSD is unreadable when powered off. | Requires reinstalling Ubuntu with LUKS enabled. |

---

## 4. Recommended Choice for Your Home ThinkPad Capped Beta

**Recommended: Option B (RAM-only `/run/sirius-secrets` unlock) — or Option A only if your caps are very small.**

Why **Option B** fits a home ThinkPad best:
1. **Reboots are rare:** Because the ThinkPad has dual UPS batteries, short power blips never reboot it — you only unlock after an intentional kernel reboot or a multi-hour blackout.
2. **Zero secrets at rest:** If someone physically steals the laptop from your house, cutting power wipes `/run/sirius-secrets` from RAM immediately. The thief gets **only** encrypted `validator_key.enc` files and cannot steal even the hot-float or daily cap.
3. **Fast recovery from anywhere:** Because Tailscale starts automatically on boot, you can SSH in (`ssh sirius-server`) from your MacBook or phone even while away from home, enter your passphrase once into RAM, and start the containers in 30 seconds.
4. **Always keep your offline keys off the ThinkPad:** Regardless of Option A or B, **never** store your Gnosis Safe admin/unpauser keys, your Guardian phone wallet key, your Sirius cold mosaic minting key, or your printed `AGE-SECRET-KEY-1...` backup decryption key on the ThinkPad.
