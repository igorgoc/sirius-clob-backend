# Paper `age` Key Restore Drill & Second-Copy Storage Guide

> **Why do this drill once before Mainnet?**  
> A backup you have never practiced decrypting from your paper key is not a verified backup. Typing a single wrong character when writing down `AGE-SECRET-KEY-...` would make every R2 backup unreadable in a real emergency.

---

## 1. Second-Copy Storage Recommendation (Eliminate Single-Point Paper Loss)

Never rely on **one** piece of paper in one room (a house fire, flood, or misplacement would destroy both your ThinkPad and your only decryption key at the same time!).

**Recommended 2-copy strategy (pick any two in separate physical locations):**
1. **Copy 1 (Home):** Printed or handwritten neatly on archival paper inside a sealed envelope in your home fireproof safe / lockbox.
2. **Copy 2 (Off-Site — Different Physical Location):**
   - A second sealed paper copy stored at a **trusted family member's home** or a **bank safety deposit box**, **OR**
   - Inside an **encrypted offline password manager vault** (e.g., KeePassXC / 1Password / Bitwarden with hardware 2FA) stored separately from your Cloudflare R2 login.
   - *(Tip: Label the envelope neutrally, e.g. `"Sirius Backup Key — Dec 2026"`, and NEVER store your Cloudflare R2 API token or wallet seed phrases inside the same envelope.)*

---

## 2. Quarterly Paper-Key Restore Drill (5 Minutes, Zero Impact on Live Server)

Run this drill **once before Mainnet**, and then once every 3 months:

### Step 1: Temporarily recreate the key file from your **printed paper** (on your MacBook Air)
```bash
# Creates a temporary owner-only file in /tmp (never inside your git repo!)
umask 077
cat > /tmp/paper-drill.agekey
# Paste or carefully type the exact AGE-SECRET-KEY-... line from your paper, press Enter, then Ctrl+D
```

### Step 2: Download the latest `.tar.gz.age` backup from Cloudflare R2 & verify decryption
- **Option A — If `rclone` is configured on your MacBook Air (or run from `sirius-server` with a downloaded copy):**
  ```bash
  bash scripts/verify_latest_r2_backup.sh \
    --remote r2:sirius-clob-backups \
    --key-file /tmp/paper-drill.agekey
  ```
- **Option B — If you downloaded the latest `sirius-backup-*.tar.gz.age` file from Cloudflare Dashboard → R2 → `sirius-clob-backups` to `~/Downloads/`:**
  ```bash
  bash scripts/verify_latest_r2_backup.sh \
    --archive ~/Downloads/sirius-backup-<LATEST>.tar.gz.age \
    --key-file /tmp/paper-drill.agekey
  ```

### Step 3: Check the Output
You should see all green checks:
- `[OK] Authenticated age decryption & tar extraction succeeded`
- `[OK] SQLite PRAGMA integrity_check: ok` *(verifies `clob_state.db` + all 3 `bsc-signer-1..3` journals)*
- `[OK] SQLite per-table row counts match 100%`
- `[OK] Zero plaintext validator_key.json files found`
- `[OK] Temporary decrypted files automatically wiped`

### Step 4: Immediately Delete the Temporary Key File from Your MacBook Air
```bash
rm -f /tmp/paper-drill.agekey ~/Downloads/sirius-backup-*.tar.gz.age
```
Confirm it is gone:
```bash
ls -la /tmp/paper-drill.agekey 2>&1 || true
```
*(Should say `No such file or directory`.)*
