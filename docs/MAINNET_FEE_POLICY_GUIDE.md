# Sirius DEX & BSC Bridge — Simple Guide to All Fees & Limits

> **Plain-English reference for Mainnet** — one row per fee or limit, with exact numbers from the live code and how fees are collected or changed.

---

## 1. Bridge Fees (Moving BNB & USDT Between BSC and Sirius)

| Action | Asset | Fee Charged | Minimum Amount | Plain-English Explanation |
|---|---|---|---|---|
| **Deposit (BSC → Sirius)** | **BNB** | **0% (FREE)** | `0.01 BNB` | You charge **zero** deposit fee. The user only pays normal BSC gas (or Binance withdrawal fee). Your ThinkPad relayer pays the tiny sweep + Sirius delivery gas. |
| **Deposit (BSC → Sirius)** | **USDT** | **0% (FREE)** | `10 USDT` | You charge **zero** deposit fee. Minimum `10 USDT` stops spammers from wasting your relayer's gas on 1-cent deposits. |
| **Withdraw (Sirius → BSC)** | **BNB** | **0.15%** *(min `0.002 BNB`)* | `0.01 BNB` | Whichever is higher: `0.15%` of the withdrawal OR `0.002 BNB`. Covers your BSC relayer gas + earns protocol revenue. |
| **Withdraw (Sirius → BSC)** | **USDT** | **0.15%** *(min `1.00 USDT`)* | `5 USDT` | Whichever is higher: `0.15%` of the withdrawal OR `1.00 USDT`. Covers BSC gas + earns protocol revenue. |
| **Hard Maximum Bridge Fee** | **BNB & USDT** | **5.00% max** *(locked in smart contract)* | — | Hard-coded ceiling (`MAX_FEE_BPS = 500`) inside `SiriusBridgeVault.sol`. Even the admin can **never** raise bridge fees above 5%. |
| **Tiny Dust (`< 0.000001`)** | **BNB & USDT** | Refunded or routed to fees | — | BSC uses 18 decimals and Sirius uses 6 decimals. Direct wallet deposits refund sub-micro dust back to the user; keyless CREATE2 deposits add that tiny dust to your accrued fees so reserves always stay 100%+ backed. |

### Examples of What Users Pay to Withdraw
- Withdraw **`0.10 BNB`**: `0.15%` = `0.00015 BNB` → minimum applies → fee is **`0.002 BNB`**, user receives **`0.098 BNB`**.
- Withdraw **`2.00 BNB`**: `0.15%` = **`0.003 BNB`** (> `0.002` min) → fee is **`0.003 BNB`**, user receives **`1.997 BNB`**.
- Withdraw **`100 USDT`**: `0.15%` = `0.15 USDT` → minimum applies → fee is **`1.00 USDT`**, user receives **`99.00 USDT`**.
- Withdraw **`1,000 USDT`**: `0.15%` = **`1.50 USDT`** (> `1.00` min) → fee is **`1.50 USDT`**, user receives **`998.50 USDT`**.

---

## 2. Exchange Trading Fees (Native L1 DEX on Sirius Chain)

| Action | Platform Fee | Network Gas (Sirius L1) | Plain-English Explanation |
|---|---|---|---|
| **Placing a Limit Order (Maker)** | **0%** | ~`0.10 – 0.35 XPX` | Makers add liquidity to the order book for free; they only pay Sirius blockchain gas. |
| **Canceling an Order** | **0%** | ~`0.10 – 0.25 XPX` | Free on the platform; user only pays Sirius blockchain gas. |
| **Taking an Order / Swapping (Taker)** | **0% default** *(optional `0% – 1.00%`)* | ~`0.15 – 0.40 XPX` | Configurable via `uiFeeBps` (hard-capped at `1.00%` max in code). When enabled, paid transparently in XPX inside the user's signed swap straight to your `FEE_COLLECTOR_ADDRESS`. |
| **2-Hop Swap (`BNB ↔ USDT`)** | Same as above | ~`0.25 – 0.50 XPX` | Bundles `BNB ↔ XPX ↔ USDT` in ONE atomic Sirius transaction so both legs succeed together or neither executes. |

---

## 3. Where Your Collected Fees Go & How You Claim Them

| Fee Source | Where It Sits | How You Collect It | Safety Rule |
|---|---|---|---|
| **Bridge Withdrawal Fees (`BNB` & `USDT`)** | Inside `SiriusBridgeVault` under `accruedFees` | Your **2-of-3 Hardware Gnosis Safe** schedules `claimFees(token, yourWallet)` through the **48-hour Timelock** and executes after 48h. | `claimFees()` can **ONLY** withdraw tracked `accruedFees` — it is mathematically impossible for even the admin to withdraw user backing reserves. |
| **DEX Trading Fees (`XPX`)** | Sent directly to your `FEE_COLLECTOR_ADDRESS` on Sirius L1 | Arrives automatically on every taker swap (no claiming step needed). | Keep `FEE_COLLECTOR_ADDRESS` as a wallet you control offline — never needs to be on the ThinkPad. |

---

## 4. How to Change Fees Later on Mainnet

| Fee Type | How to Change It | Waiting Period |
|---|---|---|
| **Bridge Fee (`0.15%` or minimum `0.002 BNB` / `1 USDT`)** | Schedule `SiriusBridgeVault.configureToken(...)` from your **2-of-3 Gnosis Safe** via `BridgeTimelock`. | **48 hours** (public on-chain notice before taking effect). |
| **DEX Taker Fee (`0% – 1.00%`)** | Update config in `/etc/sirius-clob/api.env` and restart via `scripts/update_sirius.sh`. | Immediate (hard-capped at `1.00%` in code). |

---

## 5. Your Own Operating Costs (What You Pay to Run Mainnet)

| Cost Item | Estimated Amount | Frequency | Plain-English Note |
|---|---|---|---|
| **ThinkPad Electricity** | ~€1.50 – €2.50 | Monthly | Runs at ~7–11W (lid closed, WiFi/BT off). |
| **Custom Domain (`siriusdex.com`)** | ~€10 | Yearly | Registered at-cost on Cloudflare Registrar. |
| **Sirius `siriusdex` Namespace Renewal** | ~`9,620 XPX` | **Once a year** | Keeps `siriusdex.bnb` and `siriusdex.usdt` active (30-day grace period). Sub-namespaces (`10,000 XPX` each) are one-time only. |
| **BSC Relayer Gas Float** | ~`0.05 – 0.10 BNB` | Refill as needed | Paid back automatically by your `0.002 BNB` / `1 USDT` withdrawal fees. |
| **Cloudflare Workers, Tunnel, R2, UptimeRobot, healthchecks.io, GitHub** | **$0** | Monthly | All run cleanly on free tiers for Capped Beta. |
| **Paid BSC Mainnet RPC** *(optional)* | $0 – $49 | Monthly | Recommended once live volume grows so BSC reads never hit free-tier rate limits. |
