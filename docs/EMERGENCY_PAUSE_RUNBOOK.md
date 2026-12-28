# Sirius Bridge — Emergency Pause Runbook (Zero-Cloudflare Paths Included)

> **Purpose:** Freeze `SiriusBridgeVault` (`pause()`) in **< 60 seconds** even if **Cloudflare is completely down**, **your ThinkPad is compromised or offline**, or **public BSC RPCs are failing**.
>
> **Role Required:** `GUARDIAN_ROLE` — **`B4`** (`0x747215eA408dCEB484924238967aa06E5B352Ae2`, dedicated Phone Guardian wallet; pause-only, cannot unpause or move funds). Unpausing requires **`SAFE`** (`0x20CB499B176124542b4366937A03c789a886451e`, 2-of-3 `B1`/`B2`/`B3`).

---

## Official Pinned Vault Addresses

| Network | Chain ID | Official `SiriusBridgeVault` Address | Direct BscScan Write Contract URL |
| --- | --- | --- | --- |
| **BSC Mainnet** | `56` | **`0xBE370b017659058f83b2Ccf36C7980e086AF65a6`** *(block `141876129`)* | https://bscscan.com/address/0xBE370b017659058f83b2Ccf36C7980e086AF65a6#writeContract |
| **BSC Testnet** | `97` | `0x1602f94cB0e3A989F2C6e3bAd99c2C85b21860f3` | https://testnet.bscscan.com/address/0x1602f94cB0e3A989F2C6e3bAd99c2C85b21860f3#writeContract |

---

## Path 1 — Cloudflare Guardian Page (Fastest Daily Path, Fail-Open)
- Open inside **MetaMask Mobile's built-in browser**:
  `https://web-wallet-exchange.igorgoc.workers.dev/guardian-pause.html`
- The Vault address is **pinned read-only** per chain.
- Reads `paused()` across **multiple BSC RPCs + your wallet's own provider**; if all reads fail during an outage, the Pause button **fails OPEN** with a visible warning so you are never locked out of freezing the Vault.

---

## Path 2 — Zero-Cloudflare Phone Path: Direct BscScan `#writeContract` *(Bookmark This on Your Phone!)*
Works even if Cloudflare Workers AND your ThinkPad are 100% offline:
1. Open the **BscScan Write Contract** bookmark inside **MetaMask Mobile's browser**:
   - Mainnet: `https://bscscan.com/address/0xBE370b017659058f83b2Ccf36C7980e086AF65a6#writeContract`
   - Testnet: `https://testnet.bscscan.com/address/0x1602f94cB0e3A989F2C6e3bAd99c2C85b21860f3#writeContract`
2. Tap **Connect to Web3** → choose **MetaMask** (`B4` Guardian account `0x747215eA408dCEB484924238967aa06E5B352Ae2`).
3. Find **`pause()`** (selector `0x8456cb59`) → tap **Write** → confirm in MetaMask.
4. Verify **`paused()`** under `#readContract` returns `true`.

---

## Path 3 — Zero-Cloudflare Local Offline HTML (From Your MacBook)
Works even if both Cloudflare AND BscScan are unreachable:
```bash
cd ~/Projects/web-wallet-exchange/public && python3 -m http.server 8765 --bind 127.0.0.1
```
Open `http://127.0.0.1:8765/guardian-pause.html` in a browser with your Guardian wallet (MetaMask / Rabby / hardware wallet) and click **2. EMERGENCY PAUSE VAULT**.

---

## Path 4 — Zero-Cloudflare CLI (`cast send` via Hardware Wallet / Foundry)
Works with zero browser, zero Cloudflare, zero BscScan:
```bash
# BSC Mainnet (chain 56) — replace --ledger with your signing flag for B4 if needed
cast send 0xBE370b017659058f83b2Ccf36C7980e086AF65a6 "pause()" \
  --rpc-url https://bsc-rpc.publicnode.com \
  --ledger

# Verify Mainnet paused() == true (0x...0001)
cast call 0xBE370b017659058f83b2Ccf36C7980e086AF65a6 "paused()(bool)" \
  --rpc-url https://bsc-rpc.publicnode.com

# BSC Testnet (chain 97)
cast send 0x1602f94cB0e3A989F2C6e3bAd99c2C85b21860f3 "pause()" \
  --rpc-url https://bsc-testnet-rpc.publicnode.com \
  --ledger
```

---

## Vault Redeploy Archive Procedure (When Deploying a New Vault)
If you ever deploy a brand-new `SiriusBridgeVault` on the same chain, `clob-api` will **refuse to start** if `bridge_meta.active_vault_address` differs from the new vault address. Run the explicit archive step before starting `clob-api`:
```bash
node scripts/archive_bridge_vault_state.js \
  --confirm-archive-vault \
  --network testnet2 \
  --new-vault 0x<NEW_VAULT_ADDRESS>
```
This saves a consistent `VACUUM INTO` snapshot, archives the old vault in `bridge_meta`, preserves all old vault transfers under their `IN:<chainId>:<oldVault8>:<depositId>` IDs, and resets BSC deposit cursors so the new vault starts cleanly at `depositId = 1`.
