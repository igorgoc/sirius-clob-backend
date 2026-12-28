# Sirius DEX — Complete API & Standalone SDK Guide

> **100% Non-Custodial Native Sirius Chain L1 CLOB (`catapult.plugins.exchange`)**
> Zero private keys on the server. Market makers, trading bots, and third-party wallets inspect live on-chain orderbooks, receive deterministic unsigned Catapult transaction plans, verify every economic bound locally, sign offline/locally with `tsjs-xpx-chain-sdk`, and broadcast either via the DEX parallel-broadcast relay **or directly to any Sirius L1 node (`PUT /transactions`)**.

---

## 1. Architecture & Non-Custodial Execution Flow

Sirius DEX settles directly on Sirius Chain L1 using the native `catapult.plugins.exchange` protocol (`AddExchangeOffer`, `ExchangeOffer`, `RemoveExchangeOffer`, and atomic `AggregateComplete`).

```text
+--------------------+     1. POST /quote (or /replace-plan, /cancel-plan)     +-----------------------+
| Client / Bot / SDK | ------------------------------------------------------> | Sirius DEX Router API |
|  (holds privkey)   | <------------------------------------------------------ | (zero private keys!)  |
+--------------------+     2. Unsigned txPlan + BFT oracle fat-finger telemetry+-----------------------+
         |
         |  3. Client-side Zero-Blind-Signing verification (mosaicId, exact
         |     BigInt price ceiling/floor, base cap, duration, maxFee, genHash)
         |     + Local Ed25519 signing via tsjs-xpx-chain-sdk
         v
   Signed Catapult Payload (hex + 64-hex hash)
         |
         +---> 4a. POST /api/l1-exchange/announce (parallel multi-node broadcast + mempool overlay)
         |   OR
         +---> 4b. PUT <ANY_SIRIUS_L1_NODE>/transactions  (100% independent of DEX backend!)
```

### Supported Trading Pairs & Catapult Orientation

All assets (`XPX`, wrapped `USDT`, wrapped `BNB`) use **6 decimals** (`1.000000 = 1,000,000` atomic units).

| Pair | Type | Base | Quote | Price Units | Order Types |
|---|---|---|---|---|---|
| `xpx_usdt` | Direct Native L1 | `XPX` | `USDT` | USDT per 1 XPX | `POST_ONLY`, `LIMIT`, `MARKET`, `IOC` |
| `xpx_bnb` | Direct Native L1 | `XPX` | `BNB` | BNB per 1 XPX | `POST_ONLY`, `LIMIT`, `MARKET`, `IOC` |
| `bnb_usdt` | Synthetic 2-Hop Atomic (`USDT <-> XPX <-> BNB`) | `BNB` | `USDT` | USDT per 1 BNB | `MARKET`, `LIMIT` / `IOC` (immediate 1-block atomic settle) |

> **Canonical pair rule:** `usdt_bnb` is strictly rejected with `HTTP 400 (UNSUPPORTED_PAIR)` so base/quote quantities can never be silently inverted. Always pass `bnb_usdt`.

### Catapult `ExchangeOfferType` Mapping

Catapult expresses exchange offers relative to the **non-XPX Quote mosaic**:

| DEX Role & Side (`XPX/Quote`) | Catapult Transaction | `ExchangeOfferType` | Economic Meaning |
|---|---|---|---|
| **Maker BID** (Resting BUY XPX) | `AddExchangeOffer` | `SELL_OFFER = 0` | Maker locks `Quote` mosaic to sell for `XPX` |
| **Maker ASK** (Resting SELL XPX) | `AddExchangeOffer` | `BUY_OFFER = 1` | Maker locks `XPX` to buy `Quote` mosaic |
| **Taker BUY XPX** (Sweeps ASKs) | `ExchangeOffer` | `BUY_OFFER = 1` | Taker matches Maker's `BUY_OFFER` (sends `Quote`, receives `XPX`) |
| **Taker SELL XPX** (Sweeps BIDs) | `ExchangeOffer` | `SELL_OFFER = 0` | Taker matches Maker's `SELL_OFFER` (sends `XPX`, receives `Quote`) |

- **2-Hop Atomic `bnb_usdt` (`AggregateComplete`):**
  - Hop 1 always sweeps `type = 1 (BUY_OFFER)` (`input mosaic -> XPX`).
  - Hop 2 always sweeps `type = 0 (SELL_OFFER)` (`XPX -> output mosaic`).
  - Router enforces `hop1XpxReceived >= hop2XpxSpent + uiFeeXpx` so Hop 2 never reverts inside the atomic bundle.

### Catapult 1-Offer-Per-Side Rule & Atomic 1-Block Replace

On Sirius Chain L1, an account may hold **at most one active `BUY` (BID) offer and one active `SELL` (ASK) offer per Quote mosaic**.
- To update an existing resting quote without dropping off the book for a block, pass `replaceExisting: true` on `/quote` (or call `/replace-plan` / `client.replaceOrder(...)`).
- The backend bundles `[REMOVE_EXCHANGE_OFFER, ADD_EXCHANGE_OFFER]` inside a single `AggregateCompleteTransaction` so the old offer is refunded and the new offer is posted atomically in **one 15-second block**.

---

## 2. Quickstart: Standalone JavaScript / TypeScript SDK

Files included in this repository:
- SDK module: [`sdk/sirius_dex_sdk.js`](../sdk/sirius_dex_sdk.js)
- TypeScript definitions: [`sdk/sirius_dex_sdk.d.ts`](../sdk/sirius_dex_sdk.d.ts)
- Runnable CLI example: [`sdk/example_make_take.js`](../sdk/example_make_take.js)
- Offline verification test suite: [`sdk/test_sdk.js`](../sdk/test_sdk.js)

### Requirements

- Node.js `>= 18` (uses built-in `fetch`; or pass custom `{ fetchImpl }`)
- `tsjs-xpx-chain-sdk` (already installed in this repo's `package.json`)

### Initialize Client & Load Local Signer

```js
const { SiriusDexClient } = require('./sdk/sirius_dex_sdk');

// 1. Testnet 2 (default mosaic IDs built in; pass trusted siriusNodeUrls for independent confirmation)
const client = new SiriusDexClient({
  apiBase: 'https://sirius-server.tail4843ae.ts.net',
  network: 'testnet2',
  siriusNodeUrls: ['https://api-2.testnet2.xpxsirius.io'],
});

// 2. Mainnet (HTTPS required; pin live bridged USDT/BNB mosaics + >=2 distinct synced Sirius nodes!)
// const client = new SiriusDexClient({
//   apiBase: 'https://your-mainnet-dex-host',
//   network: 'mainnet',
//   usdtMosaicId: '1F860AF8E86E6BB0',
//   bnbMosaicId: '29359BDADDA3F2FD',
//   feeCollectorAddresses: [], // leave empty while L1_EXCHANGE_UI_FEE_BPS=0
//   siriusNodeUrls: [
//     'https://arcturus.xpxsirius.io',
//     'https://aldebaran.xpxsirius.io',
//   ],
// });

// Private key stays strictly in your local process — NEVER sent over the network.
// For production integrations, load keys from an HSM or encrypted keystore (not shell history).
const signer = SiriusDexClient.accountFromPrivateKey(
  process.env.SIRIUS_TRADER_PRIVATE_KEY,
  'testnet2'
);
```

### Make (Resting `POST_ONLY`), Replace, Take (1-Hop & 2-Hop), and Cancel

```js
// Inspect orderbook & account state
const depth = await client.getDepth('xpx_usdt');
const myOffers = await client.getOffers(signer.publicKey, 'xpx_usdt');
const balances = await client.getOnchainBalance(signer.publicKey);

// 1. MAKE — Post a resting BID (POST_ONLY refuses to cross/sweep)
const made = await client.makeOrder(signer, {
  pair: 'xpx_usdt',
  side: 'buy',
  baseAmount: '1000',       // exact decimal string recommended (1,000 XPX)
  limitPrice: '0.00025',    // exact decimal string (0.00025 USDT per XPX)
  durationBlocks: 57600,    // max ~10 days (bounded [1, 57600])
  replaceExisting: true,    // atomically replaces existing BUY offer if present
  waitForConfirm: true,     // verifies on siriusNodeUrls (or API-reported if omitted on testnet2)
});
console.log('Made tx:', made.hash, 'verifiedOnChain:', made.confirmation?.verifiedOnChain, 'height:', made.confirmation?.height);

// 2. REPLACE — Atomic 1-block cancel+repost ([RemoveExchangeOffer, AddExchangeOffer])
const replaced = await client.replaceOrder(signer, {
  pair: 'xpx_usdt',
  side: 'buy',
  baseAmount: '1500',
  limitPrice: '0.00026',
  durationBlocks: 57600,
});

// 3. TAKE (1-Hop) — Sweep resting liquidity (MARKET, LIMIT, or IOC)
//    NOTE: Caller MUST ALWAYS pass an explicit independent worst-case `limitPrice`
//    (maximum acceptable price for BUY / minimum acceptable price for SELL), even for MARKET!
const taken1Hop = await client.takeOrder(signer, {
  pair: 'xpx_usdt',
  side: 'buy',
  baseAmount: '500',
  orderType: 'MARKET',      // or 'LIMIT' / 'IOC'
  limitPrice: '0.00030',    // hard independent caller ceiling — NEVER derived from server quote!
  maxSlippagePct: 2,
  maxUiFeeAtomic: 0n,       // explicit UI fee authorization (defaults to 0n)
});

// 4. TAKE (2-Hop Atomic BNB/USDT) — USDT -> XPX -> BNB in 1 signature & 1 block!
const taken2Hop = await client.takeOrder(signer, {
  pair: 'bnb_usdt',
  side: 'buy',              // BUY 0.05 BNB paying USDT
  baseAmount: '0.05',
  orderType: 'MARKET',
  limitPrice: '650.00',     // hard independent caller max USDT per 1 BNB
  maxSlippagePct: 2,
});

// 5. CANCEL — Remove resting offer on (pair, side)
const cancelled = await client.cancelOrder(signer, {
  pair: 'xpx_usdt',
  side: 'buy',
});

// 6. DIRECT SIRIUS NODE BROADCAST (zero dependency on DEX relay for announcement!)
const direct = await client.makeOrder(signer, {
  pair: 'xpx_usdt',
  side: 'sell',
  baseAmount: '500',
  limitPrice: '0.00040',
  directSiriusNodeUrl: 'https://api-2.testnet2.xpxsirius.io',
});

// 7. INDEPENDENT MULTI-NODE CONFIRMATION CHECK (Mainnet requires >=2 distinct nodes & >=2 confs)
const confirmed = await client.verifyConfirmationOnSiriusNodes(direct.hash, {
  siriusNodeUrls: ['https://api-2.testnet2.xpxsirius.io'],
  expectedSignerPublicKey: signer.publicKey,
  minConfirmations: 1,
});
// confirmed.status === 'CONFIRMED' && confirmed.verifiedOnChain === true
// (returns status: 'UNKNOWN', verifiedOnChain: false if incomplete or nodes disagree)
```

### Low-Level Step-by-Step Control (Custom Custody / Hardware / HSM / Air-Gapped Signers)

If you manage keys inside an HSM, multisig, or custom wallet, call the 3 stages explicitly:

```js
// Step 1: Fetch unsigned plan from DEX router
const quote = await client.quoteOrder({
  pair: 'xpx_usdt',
  side: 'buy',
  orderType: 'POST_ONLY',
  baseAmount: 1000,
  limitPrice: 0.00025,
  takerPublicKey: signer.publicKey,
  durationBlocks: 57600,
});

// Step 2: Locally verify EVERY bound + sign offline
const signedTx = client.signPlan(signer, quote.txPlan, {
  intent: 'TRADE',
  pair: 'xpx_usdt',
  side: 'BUY',
  orderType: 'POST_ONLY',
  limitPrice: 0.00025,
  requestedBaseAtomic: 1_000_000_000n,
  expectedDurationBlocks: 57600,
});

// Step 3a: Announce via DEX multi-node relay ...
await client.announce(signedTx, 'xpx_usdt');
// ... OR Step 3b: Announce directly to your own Sirius L1 node:
// await client.announceDirectToSiriusNode('https://api-2.testnet2.xpxsirius.io', signedTx);
```

### Running the Included Example CLI

```bash
# 1. Inspect live book (read-only, zero signing):
node sdk/example_make_take.js --action=inspect --pair=xpx_usdt

# 2. Dry-run with explicit caller-approved --amount and --price (queries API, verifies & signs locally, NO broadcast):
node sdk/example_make_take.js --action=make --pair=xpx_usdt --side=buy --amount=100 --price=0.00015

# 3. Live broadcast with explicit --amount, --price, --broadcast, and independent node confirmation:
SIRIUS_TRADER_PRIVATE_KEY=<64-hex> \
node sdk/example_make_take.js --action=make --pair=xpx_usdt --side=buy --amount=100 --price=0.00015 \
  --broadcast --wait --sirius-nodes=https://api-2.testnet2.xpxsirius.io

# 4. Run offline SDK unit & binary-serialization tests (zero live network calls):
node --test sdk/test_sdk.js
```

---

## 3. Complete REST API Reference

Base URL examples:
- **Testnet 2 staging:** `https://sirius-server.tail4843ae.ts.net` (replace with your deployment host on Mainnet).
- All JSON endpoints return `{ "ok": true, ... }` on success and `{ "ok": false, "code": "...", "error": "..." }` on HTTP `4xx/5xx`.

### 3.1 System Health, Info & Bridge Metadata

| Method | Path | Description |
|---|---|---|
| `GET` | `/api/clob/health` | Overall gateway, Sirius node, and database health. |
| `GET` | `/api/l1-exchange/info` | Network metadata (`network`, `networkType`, `generationHash`, `activeNodeUrl`, `wsConnected`, `maxOfferDurationBlocks`, `uiFeeBps`, `feeCollectorAddress`, `pairs[]`). |
| `GET` | `/api/l1-exchange/metrics` | Real-time WS block height, mempool overlay reservations, broadcast latency, and collision-avoidance counters. |
| `GET` | `/api/l1-exchange/chain-timing` | Rolling average Sirius L1 block time (`avgBlockTimeSec`), current `chainHeight`, and estimated seconds until next block. |
| `GET` | `/api/bridge/info` | BSC ↔ Sirius bridge configuration (vault address, chain ID, caps, fee parameters, enabled tokens). |

```bash
curl -s https://sirius-server.tail4843ae.ts.net/api/l1-exchange/info | jq
```

### 3.2 Market Data (Orderbook, Ticker, Trades, Candles, BFT Oracle)

| Method | Path | Query Parameters | Description |
|---|---|---|---|
| `GET` | `/api/l1-exchange/depth` | `pair=xpx_usdt\|xpx_bnb\|bnb_usdt` | Aggregated L1 orderbook (`bids`, `asks`, `best_bid_float`, `best_ask_float`, `spread`, `block_height`, `mempool_pending_txs`) with optimistic mempool overlay. |
| `GET` | `/api/l1-exchange/ticker` | `pair=...` | 24h market ticker (`lastPrice`, `open24h`, `high24h`, `low24h`, `change24hPct`, `volumeBase24h`, `volumeQuote24h`, `bestBid`, `bestAsk`, `activeBidOffers`, `activeAskOffers`). |
| `GET` | `/api/l1-exchange/trades` | `pair=...`, `limit=1..200` (default `100`) | Recent confirmed L1 exchange fills with immutable block timestamps. |
| `GET` | `/api/l1-exchange/candles` | `pair=...`, `interval=1m\|5m\|15m\|1h\|4h\|1d`, `limit=1..500` | OHLCV candlestick series built from confirmed L1 trades. |
| `GET` | `/api/l1-exchange/oracle/verified` | `pair=...`, optional `side=buy\|sell&limitPrice=<num>` | 2-of-3 BFT cryptographically signed fair-price oracle mark price + optional fat-finger deviation check. |

```bash
curl -s "https://sirius-server.tail4843ae.ts.net/api/l1-exchange/depth?pair=xpx_usdt" | jq
curl -s "https://sirius-server.tail4843ae.ts.net/api/l1-exchange/candles?pair=xpx_usdt&interval=15m&limit=50" | jq
curl -s "https://sirius-server.tail4843ae.ts.net/api/l1-exchange/oracle/verified?pair=xpx_usdt&side=buy&limitPrice=0.00025" | jq
```

### 3.3 Account State & Transaction Confirmation

| Method | Path | Query Parameters | Description |
|---|---|---|---|
| `GET` | `/api/l1-exchange/offers` | `account=<address or 64-hex publicKey>`, optional `pair=...` | Active resting on-chain L1 offers for an account (`offers[]`). |
| `GET` | `/api/clob/account/onchain-balance` | `address=<40-char V... or X... address>` | Live on-chain Sirius mosaic balances (`XPX`, `USDT`, `BNB`). (The SDK's `getOnchainBalance(...)` accepts either a 40-char address or a 64-hex publicKey and resolves it automatically.) |
| `GET` | `/api/l1-exchange/tx-status` | `hash=<64-hex>`, optional `pair=...` | Live Sirius L1 confirmation status (`group`: `confirmed\|unconfirmed\|failed\|not_found`, `stage`, `height`, `estimatedSecondsRemaining`). |

```bash
curl -s "https://sirius-server.tail4843ae.ts.net/api/l1-exchange/offers?account=<PUBLIC_KEY_OR_ADDRESS>&pair=xpx_usdt" | jq
curl -s "https://sirius-server.tail4843ae.ts.net/api/l1-exchange/tx-status?hash=<64_HEX_HASH>" | jq
```

### 3.4 Unsigned Transaction Plans & Broadcast (Make / Take / Replace / Cancel / Announce)

#### `POST /api/l1-exchange/quote`

Builds an unsigned Catapult transaction plan (`txPlan`) for `POST_ONLY`, `LIMIT`, `MARKET`, or `IOC` orders (both 1-hop and atomic 2-hop `bnb_usdt`).

Request body:
```json
{
  "pair": "xpx_usdt",
  "side": "buy",
  "orderType": "LIMIT",
  "baseAmount": 1000,
  "limitPrice": 0.00025,
  "takerPublicKey": "<64-hex-public-key>",
  "maxSlippagePct": 2,
  "replaceExisting": false,
  "durationBlocks": 57600,
  "confirmFatFinger": false
}
```

Key response fields:
```json
{
  "ok": true,
  "mode": "native_l1_exchange",
  "pair": "xpx_usdt",
  "side": "BUY",
  "orderType": "LIMIT",
  "summary": {
    "requestedBaseAtomic": "1000000000",
    "sweepBaseAtomic": "200000000",
    "remainderBaseAtomic": "800000000",
    "averageFillPrice": 0.000248,
    "worstFillPrice": 0.00025,
    "willPostRemainder": true,
    "willReplaceExisting": false,
    "estimatedMaxFeeAtomic": "425000"
  },
  "bftOracle": { "markPrice": 0.00025, "quorumCount": 3, "quorumRequired": 2 },
  "fatFinger": { "severity": "ok", "deviationPct": 0.0 },
  "txPlan": {
    "networkType": 168,
    "generationHash": "56D112C98F7A7E34D1AEDC4BD01BC06CA2276DD546A93E36690B785E82439CA9",
    "bundleType": "AGGREGATE_COMPLETE",
    "maxFeeAtomic": "425000",
    "transactions": [
      { "kind": "EXCHANGE_OFFER", "entityType": 16997, "offers": ["..."] },
      { "kind": "ADD_EXCHANGE_OFFER", "entityType": 16741, "offers": ["..."] }
    ]
  }
}
```

#### `POST /api/l1-exchange/replace-plan`

Builds an atomic 1-block `AggregateComplete` plan (`[REMOVE_EXCHANGE_OFFER, ADD_EXCHANGE_OFFER]`) to move/resize an existing resting offer.

```bash
curl -s -X POST https://sirius-server.tail4843ae.ts.net/api/l1-exchange/replace-plan \
  -H 'Content-Type: application/json' \
  -d '{
    "account": "<64-hex-public-key>",
    "pair": "xpx_usdt",
    "side": "buy",
    "baseAmount": 1500,
    "limitPrice": 0.00026,
    "durationBlocks": 57600,
    "orderType": "POST_ONLY"
  }' | jq
```

#### `POST /api/l1-exchange/cancel-plan`

Builds an unsigned `REMOVE_EXCHANGE_OFFER` plan for the account's open offer on `(pair, side)`.

```bash
curl -s -X POST https://sirius-server.tail4843ae.ts.net/api/l1-exchange/cancel-plan \
  -H 'Content-Type: application/json' \
  -d '{ "account": "<64-hex-public-key>", "pair": "xpx_usdt", "side": "buy" }' | jq
```

#### `POST /api/l1-exchange/announce` (or Direct `PUT <SIRIUS_NODE>/transactions`)

Broadcasts a locally signed Catapult transaction across multiple Sirius L1 nodes in parallel and registers an optimistic mempool reservation so concurrent takers don't collide on the same maker offer.

```bash
# Option A: Announce via DEX multi-node relay
curl -s -X POST https://sirius-server.tail4843ae.ts.net/api/l1-exchange/announce \
  -H 'Content-Type: application/json' \
  -d '{ "payload": "<SIGNED_HEX_PAYLOAD>", "hash": "<64_HEX_TX_HASH>", "pair": "xpx_usdt" }' | jq

# Option B: Announce directly to ANY Sirius L1 node (zero DEX backend dependency)
curl -s -X PUT https://api-2.testnet2.xpxsirius.io/transactions \
  -H 'Content-Type: application/json' \
  -d '{ "payload": "<SIGNED_HEX_PAYLOAD>" }' | jq
```

### 3.5 Common Error Codes

| Code | HTTP | Meaning |
|---|---|---|
| `UNSUPPORTED_PAIR` | `400` | Unknown pair or inverted `usdt_bnb` (use canonical `bnb_usdt`). |
| `NO_LIQUIDITY` | `200`/`400` | No matching resting L1 offers on the opposite side of the book. |
| `IOC_NO_FILL` | `200`/`400` | No resting liquidity met the requested IOC limit price. |
| `FAT_FINGER_BLOCKED` | `400` | Limit/effective price deviates beyond the BFT oracle safety ceiling (pass `confirmFatFinger: true` only if intentional). |
| `LIMIT_PRICE_EXCEEDED` | `200`/`400` | 2-hop effective price worse than `limitPrice`. |
| `SLIPPAGE_EXCEEDED` | `200`/`400` | Market/2-hop price impact exceeds `maxSlippagePct`. |
| `TWO_HOP_INSTANT_ONLY` | `200`/`400` | `POST_ONLY` is not supported on synthetic `bnb_usdt` (use `MARKET` or `LIMIT`/`IOC`). |

---

## 4. Real-Time WebSocket Streaming API (`/ws/clob`)

Connect with `mode=l1` for real-time Native L1 orderbook snapshots, diffs, trade fills, and private account notifications:

```text
wss://<host>/ws/clob?mode=l1&pair=xpx_usdt
wss://<host>/ws/clob?mode=l1&pair=xpx_usdt&publicKey=<64-hex-public-key>
```

### Client → Server Frames

```json
{ "type": "subscribe", "mode": "l1", "pair": "xpx_bnb", "publicKey": "<optional-64-hex>" }
```
```json
{ "type": "ping" }
```

### Server → Client Frames

Every data frame includes a monotonic `seq` integer and `timestamp` (epoch ms):

| `type` | Payload Fields | Trigger |
|---|---|---|
| `l1_snapshot` | `mode: "l1"`, `seq`, `market`, `timestamp`, `depth`, `trades` | Immediately upon connect or `subscribe` |
| `l1_depth` | `mode: "l1"`, `seq`, `market`, `timestamp`, `data` | Whenever L1 block or optimistic mempool depth changes |
| `l1_trades` | `mode: "l1"`, `seq`, `market`, `timestamp`, `data` | Whenever new confirmed L1 fills arrive |
| `user_event` | `seq`, `event`, `timestamp`, `data` | Private events matching subscribed `publicKey` |
| `pong` | `timestamp` | Reply to client `ping` |

### WebSocket Operational Limits

- Max client message payload: **16 KB**
- Per-socket rate limit: **10 messages/sec**
- Per-socket backpressure cap: **256 KB** buffered bytes (slow readers drop intermediate diffs without starving the server)
- Server ping/pong heartbeat: **25 seconds**
- Connection caps: `CLOB_MAX_WS_CLIENTS` (default `250`), `CLOB_MAX_WS_CLIENTS_PER_IP` (default `15`)

---

## 5. Security Model & Client-Side Zero-Blind-Signing Guarantees

Because `POST /api/l1-exchange/quote`, `/replace-plan`, and `/cancel-plan` return **unsigned** descriptors, the DEX server is treated as **untrusted** for signing. Both the web wallet and `sdk/sirius_dex_sdk.js` enforce the same hard local invariants inside `verifyTxPlanBounds(...)` before signing a single byte:

1. **Canonical Network & Generation Hash Pinning:** Rejects any `txPlan` whose `networkType` or `generationHash` does not match the locally pinned Sirius network (`testnet2 = 168`, `mainnet = 184`).
2. **Independent Caller Price Authorization (`RC16-SDK-H-01`):** Every order workflow (`makeOrder`, `takeOrder`, `placeOrder`, `replaceOrder`) — **including `MARKET` orders** — requires an explicit, valid caller-approved worst-case `limitPrice` **before** calling `/quote`. The SDK never silently substitutes server quote fields as the signing bound.
3. **Mosaic Allowlist & Mainnet Isolation:** Rejects unexpected mosaic IDs and refuses any Testnet/placeholder mosaic ID on Mainnet. Mainnet mosaic IDs and fee collectors must be independently obtained and pinned in client config.
4. **Exact Arbitrary-Precision BigInt Rational Verification (`RC16-SDK-M-02`):** Canonical decimal strings (`"0.00025"`) are parsed directly into exact `BigInt` rationals without passing through JavaScript `Number`. By default, **strict zero-slack integer comparisons** (`quote * den <= base * num` for BUY, `>=` for SELL) are enforced on every leg. If your strategy intentionally permits Catapult's `<= 1` atomic unit (`10^-6`) integer quantization tolerance, opt in explicitly with `allowOneAtomicUnitRounding: true`.
5. **Strict Base Quantity & Signed-Exposure Ceilings:** Total signed base quantity (swept + resting) can never exceed `requestedBaseAtomic` (validated in `[1, MAX_UINT64]`). `verifyPlan()` returns separate `sweepQuoteAtomic` (immediate execution) and `addQuoteAtomic` (resting potential exposure) alongside `signedQuoteAtomic`. Optional `maxTotalQuoteSpendAtomic` (BUY) and `minTotalQuoteReceiveAtomic` (SELL) constrain total signed quote exposure (`sweepQuoteAtomic + addQuoteAtomic`).
6. **Bounded Resting Duration & Strict Order-Type Allowlist:** Only `LIMIT`, `MARKET`, `POST_ONLY`, and `IOC` are accepted. Every `ADD_EXCHANGE_OFFER` duration must be a canonical positive integer in `[1, 57600]` blocks (matching `expectedDurationBlocks` when supplied).
7. **Hard Network Fee & Actual-Swept UI Fee Caps:** Refuses outer `maxFeeAtomic > 2 XPX` (`2,000,000` atomic), refuses non-XPX or unpinned `TRANSFER_UI_FEE` recipients, forbids `TRANSFER_UI_FEE` on `CANCEL`, `POST_ONLY`, or `< 5 XPX` swept plans, defaults caller `maxUiFeeAtomic` to **`0n`** (zero unapproved fees), and enforces `<= 1%` of **actual swept base** (never requested order size!).
8. **Self-Trade Refusal & Descriptor Allowlist:** Rejects any `EXCHANGE_OFFER` leg whose `ownerPublicKey` matches the signer's own public key. Only permits `EXCHANGE_OFFER`, `ADD_EXCHANGE_OFFER`, `REMOVE_EXCHANGE_OFFER`, and pinned `TRANSFER_UI_FEE`.
9. **Confirmation Trust Model, Strict Config Validation & Crash-Safe Recovery (`RC16-SDK-M-03`, `RC161-SDK-M-01/M-02/L-01`, `RC162-SDK-M-01/L-01/R-01`):**
   - `announce()` and `announceDirectToSiriusNode()` return `{ accepted: true, finalized: false, hash }` — HTTP 200 acceptance is **never** on-chain finality.
   - **Pre-submit durability, conservative retry classification & hash reconciliation:** For unattended bots, use the two-phase `prepareOrder` / `prepareReplace` / `prepareCancel` + `submitSigned` workflow (or pass an `onSigned({ hash, signedTx, economics })` callback to `makeOrder`/`takeOrder`/`placeOrder`/`replaceOrder`/`cancelOrder`) to persist `hash` and `signedTx.payload` *before* network broadcast. When broadcast or confirmation fails or drops mid-flight, the SDK throws `SiriusSubmissionError` carrying `{ phase, submissionState: 'REJECTED' | 'UNKNOWN' | 'ACCEPTED_UNCONFIRMED', hash, signedTx, economics, broadcast }`. Ambiguous, duplicate/conflict (`409`), upstream relay/node, or unspecified HTTP `4xx` responses conservatively default to `'UNKNOWN'` — `'REJECTED'` is reserved strictly for explicitly documented, pre-admission structural/signature rejections before any Sirius node broadcast. Never infer absence of chain inclusion from HTTP status alone, and NEVER sign a replacement order for a previously attempted transaction until you reconcile `err.hash` on independent Sirius L1 nodes (verifying it is neither confirmed nor pending and past expiry).
   - **Strict Boolean opt-ins & immutable node normalization:** Every opt-in/behavioral flag (`allowUnverifiedApiStatus`, `allowInsecureLocalhost`, `allowOneAtomicUnitRounding`, `allowWholeXpxUiFeeRounding`, `replaceExisting`, `confirmFatFinger`, `waitForConfirm`) requires a literal JavaScript `boolean` (`true` / `false`) and rejects non-boolean values (e.g. `"false"`, `1`, `null`) before any fetch or signing. Per-call `siriusNodeUrls` overrides distinguish `undefined`/`null` (inherit client constructor defaults) from an explicit override (rejecting empty `[]` or malformed overrides identically in both preflight and verification) and pass a frozen validated configuration into polling.
   - **Normalized API-reported status:** `getTxStatus()` and `waitForApiReportedStatus()` always label results `{ trustModel: 'api_reported', verifiedOnChain: false }`, NEVER fabricate `reportedHash`, preserve `rawResponse` separately, and normalize missing/mismatched response hash, missing/invalid height, or contradictory group/stage fields to `status: 'UNKNOWN'`.
   - **Independent multi-node Sirius L1 verification:** Mandatory by default on Mainnet `waitForConfirmation()`. Strictly validates `minConfirmations` as a safe positive integer **before any network request** (Mainnet requires `>= 2`, Testnet 2 requires `>= 1`, max `100000`), retains `BigInt` safely for block heights/confirmations (rejecting unsafe heights), and queries `>= 2` distinct trusted `siriusNodeUrls` on `/block/1` (`generationHash`), `/chain/height`, and `/transactions/confirmed/{hash}` — returning `status: 'CONFIRMED', verifiedOnChain: true` only on full cross-node agreement and `status: 'UNKNOWN'` otherwise. Confirmation options are validated *before* signing when `waitForConfirm: true`.
10. **Transport Hardening:** On Mainnet, `SiriusDexClient` enforces `https://` for `apiBase` and every `siriusNodeUrl` (unless `allowInsecureLocalhost: true` is explicitly set for local loopback dev/SSH tunnels) and sets `redirect: 'error'` on all HTTP requests.

---

## 6. Network Parameters Reference

| Parameter | Sirius Testnet 2 | Sirius Mainnet |
|---|---|---|
| `networkType` | `168` (`0xA8`, prefix `V`) | `184` (`0xB8`, prefix `X`) |
| `generationHash` | `56D112C98F7A7E34D1AEDC4BD01BC06CA2276DD546A93E36690B785E82439CA9` | `10540AD3A1BF46B1A05D8B1CF0252BC9FB2E0B53CFD748262B0CE341CEAFEB6B` |
| Native `XPX` Mosaic ID | `13BFC518E40549D7` | `402B2F579FAEBC59` |
| Wrapped `USDT` Mosaic ID | `4430AEFEF7E15D0C` | **`1F860AF8E86E6BB0`** *(permanent, 6 dec, owner `S1`)* |
| Wrapped `BNB` Mosaic ID | `3CC1D3CE7447B6F9` | **`29359BDADDA3F2FD`** *(permanent, 6 dec, owner `S1`)* |
| Max Offer Duration | `57600` blocks (~10 days @ 15s/block) | `57600` blocks (~10 days @ 15s/block) |
| Direct Sirius Node Announce | `PUT https://api-2.testnet2.xpxsirius.io/transactions` | `PUT https://arcturus.xpxsirius.io/transactions` *(or synced peer)* |

> **Backend `rc-16.4` Mainnet Runtime Note:** `/api/l1-exchange/trades`, `/api/clob/account/onchain-balance`, `/api/l1-exchange/announce`, and the L1 WebSocket listener use height-aware Sirius node selection (automatically excluding lagging peers) and bound trade-history queries with `L1_TRADES_LOOKBACK_BLOCKS` (default `100,000` blocks ≈ 17 days) for `<1s` Mainnet response times.
