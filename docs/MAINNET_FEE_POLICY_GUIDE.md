# Sirius DEX & BSC Bridge — Simple Guide to All Fees & Revenue

> **Plain-English reference for Mainnet** — shows **actual Day-1 live deployed fees** (deployed on BSC Mainnet `0xBE370b01...` at block `141876129`: **`0.15%` bridge withdrawal fee with `0.002 BNB` / `1.00 USDT` minimum**, and **`0%` DEX taker UI fee `L1_EXCHANGE_UI_FEE_BPS=0`**) alongside optional future revenue targets if raised later via 48h `BridgeTimelock` (`SAFE`).

---

## 1. Bridge Fees (Moving BNB & USDT Between BSC and Sirius)

| Action | Asset | Current Testnet Default | Recommended Mainnet Launch | Minimum Amount | Plain-English Explanation |
|---|---|---|---|---|---|
| **Deposit (BSC → Sirius)** | **BNB** | `0%` (FREE) | **`0%` (FREE)** | `0.01 BNB` | Keep deposits free so users bring money onto your DEX easily. Your relayer covers sweep + Sirius delivery gas. |
| **Deposit (BSC → Sirius)** | **USDT** | `0%` (FREE) | **`0%` (FREE)** | `10 USDT` | Free for users; `10 USDT` minimum stops dust spam from wasting your relayer gas. |
| **Withdraw (Sirius → BSC)** | **BNB** | `0.15%` *(min `0.002 BNB`)* | **`0.25%`** *(min `0.002 BNB`)* | `0.01 BNB` | Earns **real BNB** (`0.25%` or `0.002 BNB`, whichever is higher). Covers BSC gas (~$0.05–$0.15) + protocol profit. |
| **Withdraw (Sirius → BSC)** | **USDT** | `0.15%` *(min `1.00 USDT`)* | **`0.25%`** *(min `1.50 USDT`)* | `5 USDT` | Earns **real USDT** (`0.25%` or `1.50 USDT`, whichever is higher). |
| **Hard Maximum Bridge Fee** | **BNB & USDT** | `5.00%` max | **`5.00%` max** *(locked on-chain)* | — | Hard-coded ceiling (`MAX_FEE_BPS = 500`) in `SiriusBridgeVault.sol` — even admin can never exceed 5%. |
| **Sub-Micro Dust (`< 0.000001`)** | **BNB & USDT** | Refunded / accruedFees | **Refunded / accruedFees** | — | Direct wallet deposits refund tiny dust to user; keyless CREATE2 deposits add dust to `accruedFees` so reserves stay 100%+ backed. |

### Mainnet Withdrawal Fee Examples (`0.25%`, min `0.002 BNB` / `1.50 USDT`)
- Withdraw **`0.10 BNB`** → fee **`0.002 BNB`**, user receives **`0.098 BNB`**.
- Withdraw **`2.00 BNB`** → fee **`0.005 BNB`**, user receives **`1.995 BNB`**.
- Withdraw **`100 USDT`** → fee **`1.50 USDT`**, user receives **`98.50 USDT`**.
- Withdraw **`1,000 USDT`** → fee **`2.50 USDT`**, user receives **`997.50 USDT`**.

---

## 2. Exchange Trading Fees & Market-Making Revenue (Native L1 DEX)

| Revenue Stream | Current Default | Recommended Mainnet Launch | Paid In | Plain-English Explanation |
|---|---|---|---|---|
| **Placing / Canceling Limit Orders (Maker)** | `0%` | **`0%` (FREE)** | — | Free on the platform (user pays only tiny Sirius L1 gas). Encourages deep order books. |
| **Swapping / Market Orders (Taker)** | `0%` | **`0.25%`** (`25 bps`) | **XPX** | Paid automatically inside every swap straight to your offline `FEE_COLLECTOR_ADDRESS`. At `1 XPX ≈ $0.00008`, a `$100` trade earns **~3,125 XPX**; `$1,000/day` volume earns **~937,500 XPX/month**. |
| **2-Hop Swaps (`BNB ↔ USDT`)** | `0%` | **`0.25%`** (`25 bps`) | **XPX** | Bundles `BNB ↔ XPX ↔ USDT` in ONE atomic Sirius transaction; earns the same transparent router fee. |
| **Your Market-Making Spread** *(optional)* | `±0.8%` | **`±0.8% – 1.0%`** | **XPX, BNB & USDT** | Your `native_l1_market_maker.js` buys slightly below market and sells slightly above (~`1.6%–2.0%` round-trip) with near-zero XPX gas via Smart Deadband. Biggest earner on a new DEX. |
| **Delegated Harvesting** *(optional)* | — | **Stake collected XPX** | **XPX** | Any XPX collected in your offline `FEE_COLLECTOR_ADDRESS` can be delegated-harvested on Sirius Mainnet for passive XPX block rewards. |

---

## 3. Where Your Collected Fees Go & How You Claim Them

| Fee Source | Where It Sits | How You Collect It | Safety Rule |
|---|---|---|---|
| **Bridge Withdrawal Fees (`BNB` & `USDT`)** | Inside `SiriusBridgeVault` under `accruedFees` | Your **2-of-3 Safe** schedules `claimFees(token, yourWallet)` via the **48-hour Timelock** and executes after 48h. | `claimFees()` itself can **ONLY** withdraw tracked `accruedFees` (no `sweepAll` exists; any validator rotation or cap raise requires the public 48-hour Timelock + Watchtower monitoring). |
| **DEX Trading Fees (`XPX`)** | Sent directly to your offline `FEE_COLLECTOR_ADDRESS` on Sirius L1 | Arrives automatically on every taker swap (no claiming step needed). | Keep `FEE_COLLECTOR_ADDRESS` offline — never needs to be on the ThinkPad. |

---

## 4. How to Change Fees Later on Mainnet

| Fee Type | How to Change It | Waiting Period |
|---|---|---|
| **Bridge Fee (`feeBps`, `minFeeWei`)** | Schedule `SiriusBridgeVault.configureToken(...)` from your **2-of-3 Gnosis Safe** via `BridgeTimelock`. | **48 hours** (public on-chain notice). |
| **DEX Taker Fee (`L1_EXCHANGE_UI_FEE_BPS`, max `1.00%`)** | Set `L1_EXCHANGE_UI_FEE_BPS` + fresh offline `SIRIUS_FEE_COLLECTOR_ADDRESS` in `/etc/sirius-clob/api.env` (restart via `scripts/update_sirius.sh`) **AND** set the exact same `X...` address in `VITE_MAINNET_FEE_COLLECTOR_ADDRESS` in Cloudflare Workers Builds (frontend fails closed unless pinned). | Immediate after backend restart + Cloudflare Workers rebuild (hard-capped at `1.00%` in code). |

---

## 5. Your Own Operating Costs (What You Pay to Run Mainnet)

| Cost Item | Estimated Amount | Frequency | Plain-English Note |
|---|---|---|---|
| **ThinkPad Electricity** | ~€1.50 – €2.50 | Monthly | Runs at ~7–11W (lid closed, WiFi/BT off). |
| **Custom Domain (`siriusdex.com`)** | ~€10 | Yearly | Registered at-cost on Cloudflare Registrar. |
| **Sirius `siriusdex` Namespace Renewal** | ~`9,620 XPX` | **Once a year** | Paid for by just **~4 `$100` DEX trades** at `0.25%` taker fee! (30-day grace period; sub-namespaces are one-time `10,000 XPX` each.) |
| **BSC Relayer Gas Float** | ~`0.05 – 0.10 BNB` | Refill as needed | Easily covered by your `0.002 BNB` / `1.50 USDT` withdrawal fees. |
| **Cloudflare Workers, Tunnel, R2, UptimeRobot, healthchecks.io, GitHub** | **$0** | Monthly | Free tiers cover Capped Beta cleanly. |
| **Paid BSC Mainnet RPC** *(optional)* | $0 – $49 | Monthly | Recommended once live volume grows. |
