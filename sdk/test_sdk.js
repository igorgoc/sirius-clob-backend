'use strict';

/**
 * Offline Unit & Security Test Suite for Sirius DEX Standalone SDK (`sdk/sirius_dex_sdk.js`)
 *
 * 100% offline: uses synthetic throwaway keys and mocked fetchImpl (zero live network calls).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const {
  SiriusDexClient,
  SIRIUS_NETWORKS,
  MAX_OFFER_DURATION_BLOCKS,
  CLIENT_MAX_TX_FEE_ATOMIC,
  verifyTxPlanBounds,
  normalizePair,
  toAtomicFloor,
} = require('./sirius_dex_sdk');

const API_BASE = 'https://dex.offline.invalid';
const DIRECT_NODE = 'https://sirius-node.offline.invalid';

function makeSyntheticAccount(label, network = 'testnet2') {
  const privHex = crypto.createHash('sha256').update(`sirius-sdk-test:${label}`).digest('hex').toUpperCase();
  return SiriusDexClient.accountFromPrivateKey(privHex, network);
}

const TAKER_TESTNET = makeSyntheticAccount('taker-testnet2', 'testnet2');
const MAKER_TESTNET = makeSyntheticAccount('maker-testnet2', 'testnet2');
const TAKER_MAINNET = makeSyntheticAccount('taker-mainnet', 'mainnet');
const MAKER_MAINNET = makeSyntheticAccount('maker-mainnet', 'mainnet');

function jsonRes(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

function makeTestnetPlan(transactions, overrides = {}) {
  return {
    networkType: SIRIUS_NETWORKS.testnet2.networkType,
    generationHash: SIRIUS_NETWORKS.testnet2.generationHash,
    bundleType: transactions.length > 1 ? 'AGGREGATE_COMPLETE' : transactions[0].kind,
    maxFeeAtomic: '350000',
    transactions,
    ...overrides,
  };
}

test('1. Market data & query endpoints format URLs properly and reject usdt_bnb', async () => {
  const seen = [];
  const client = new SiriusDexClient({
    apiBase: API_BASE,
    network: 'testnet2',
    fetchImpl: async (url, init) => {
      seen.push({ url, method: init?.method || 'GET' });
      return jsonRes({ ok: true, url });
    },
  });

  await client.getHealth();
  await client.getInfo();
  await client.getMetrics();
  await client.getDepth('XPX/USDT');
  await client.getTicker('xpx_bnb');
  await client.getTrades('bnb_usdt', { limit: 25 });
  await client.getCandles('xpx_usdt', { interval: '1h', limit: 50 });
  await client.getOffers(TAKER_TESTNET.publicKey, 'xpx_usdt');
  await client.getOnchainBalance(TAKER_TESTNET.publicKey);
  await client.getChainTiming();
  await client.getTxStatus('a'.repeat(64), 'xpx_usdt');
  await client.getVerifiedOracle('xpx_usdt', { side: 'BUY', limitPrice: 0.00025 });
  await client.getBridgeInfo();

  assert.equal(seen.length, 13);
  assert.equal(seen[0].url, `${API_BASE}/api/clob/health`);
  assert.equal(seen[2].url, `${API_BASE}/api/l1-exchange/metrics`);
  assert.equal(seen[3].url, `${API_BASE}/api/l1-exchange/depth?pair=xpx_usdt`);
  assert.equal(seen[5].url, `${API_BASE}/api/l1-exchange/trades?pair=bnb_usdt&limit=25`);
  assert.equal(seen[6].url, `${API_BASE}/api/l1-exchange/candles?pair=xpx_usdt&interval=1h&limit=50`);
  assert.equal(seen[8].url, `${API_BASE}/api/clob/account/onchain-balance?address=${TAKER_TESTNET.address.plain()}`);
  assert.equal(seen[10].url, `${API_BASE}/api/l1-exchange/tx-status?hash=${'A'.repeat(64)}&pair=xpx_usdt`);
  assert.equal(
    seen[11].url,
    `${API_BASE}/api/l1-exchange/oracle/verified?pair=xpx_usdt&side=buy&limitPrice=0.00025`
  );
  assert.equal(seen[12].url, `${API_BASE}/api/bridge/info`);

  assert.throws(() => normalizePair('usdt_bnb'), /Unsupported pair 'usdt_bnb'/);
  assert.throws(() => normalizePair('btc_usdt'), /Unsupported trading pair/);
});

test('2. makeOrder (POST_ONLY) verifies bounds, signs real Catapult AddExchangeOffer, and announces', async () => {
  const calls = [];
  const client = new SiriusDexClient({
    apiBase: API_BASE,
    network: 'testnet2',
    fetchImpl: async (url, init) => {
      const body = init?.body ? JSON.parse(init.body) : null;
      calls.push({ url, method: init?.method, body });
      if (url.endsWith('/api/l1-exchange/quote')) {
        return jsonRes({
          ok: true,
          pair: 'xpx_usdt',
          side: 'BUY',
          orderType: 'POST_ONLY',
          summary: { requestedBaseAtomic: '1000000000', estimatedMaxFeeAtomic: '250000' },
          txPlan: makeTestnetPlan([
            {
              kind: 'ADD_EXCHANGE_OFFER',
              entityType: 16741,
              offers: [
                {
                  mosaicId: SIRIUS_NETWORKS.testnet2.usdtMosaicId,
                  mosaicAmount: '250000', // 0.25 USDT for 1,000 XPX => 0.00025 USDT/XPX
                  cost: '1000000000',
                  type: 0, // SELL_OFFER (Maker BUY XPX)
                  duration: '57600',
                },
              ],
            },
          ]),
        });
      }
      if (url.endsWith('/api/l1-exchange/announce')) {
        return jsonRes({ ok: true, hash: body.hash, acceptedNodes: 3 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  const res = await client.makeOrder(TAKER_TESTNET, {
    pair: 'xpx_usdt',
    side: 'buy',
    baseAmount: 1000,
    limitPrice: 0.00025,
    durationBlocks: 57600,
  });

  assert.match(res.hash, /^[0-9A-F]{64}$/);
  assert.match(res.signedTx.payload, /^[0-9A-F]+$/);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].body.orderType, 'POST_ONLY');
  assert.equal(calls[1].body.hash, res.hash);
  assert.equal(calls[1].body.payload, res.signedTx.payload);
  assert.equal(res.broadcast.acceptedNodes, 3);
});

test('3. replaceOrder signs real Catapult AggregateComplete (REMOVE + ADD) atomically', async () => {
  const calls = [];
  const client = new SiriusDexClient({
    apiBase: API_BASE,
    network: 'testnet2',
    fetchImpl: async (url, init) => {
      const body = init?.body ? JSON.parse(init.body) : null;
      calls.push({ url, body });
      if (url.endsWith('/api/l1-exchange/replace-plan')) {
        return jsonRes({
          ok: true,
          pair: 'xpx_usdt',
          side: 'SELL',
          txPlan: makeTestnetPlan([
            {
              kind: 'REMOVE_EXCHANGE_OFFER',
              entityType: 17253,
              offers: [{ mosaicId: SIRIUS_NETWORKS.testnet2.usdtMosaicId, offerType: 1 }],
            },
            {
              kind: 'ADD_EXCHANGE_OFFER',
              entityType: 16741,
              offers: [
                {
                  mosaicId: SIRIUS_NETWORKS.testnet2.usdtMosaicId,
                  mosaicAmount: '450000', // 0.45 USDT for 1,500 XPX => 0.00030 USDT/XPX
                  cost: '1500000000',
                  type: 1, // BUY_OFFER (Maker SELL XPX)
                  duration: '28800',
                },
              ],
            },
          ]),
        });
      }
      if (url.endsWith('/api/l1-exchange/announce')) {
        return jsonRes({ ok: true, hash: body.hash });
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  const res = await client.replaceOrder(TAKER_TESTNET, {
    pair: 'xpx_usdt',
    side: 'sell',
    baseAmount: 1500,
    limitPrice: 0.0003,
    durationBlocks: 28800,
  });

  assert.match(res.hash, /^[0-9A-F]{64}$/);
  assert.equal(calls[0].url, `${API_BASE}/api/l1-exchange/replace-plan`);
  assert.equal(calls[1].url, `${API_BASE}/api/l1-exchange/announce`);
});

test('4. takeOrder 1-hop MARKET + waitForConfirmation polls until confirmed (and throws on failed)', async () => {
  let pollCount = 0;
  const client = new SiriusDexClient({
    apiBase: API_BASE,
    network: 'testnet2',
    fetchImpl: async (url, init) => {
      const body = init?.body ? JSON.parse(init.body) : null;
      if (url.endsWith('/api/l1-exchange/quote')) {
        return jsonRes({
          ok: true,
          pair: 'xpx_usdt',
          side: 'BUY',
          orderType: 'MARKET',
          summary: {
            requestedBaseAtomic: '500000000',
            worstFillPrice: 0.00025,
            averageFillPrice: 0.000248,
          },
          txPlan: makeTestnetPlan([
            {
              kind: 'EXCHANGE_OFFER',
              entityType: 16997,
              offers: [
                {
                  mosaicId: SIRIUS_NETWORKS.testnet2.usdtMosaicId,
                  mosaicAmount: '125000', // 0.125 USDT for 500 XPX => 0.00025
                  cost: '500000000',
                  type: 1, // BUY_OFFER (Taker BUY XPX sweeps Maker ASKs = Catapult BUY_OFFER 1)
                  ownerPublicKey: MAKER_TESTNET.publicKey,
                },
              ],
            },
          ]),
        });
      }
      if (url.endsWith('/api/l1-exchange/announce')) {
        return jsonRes({ ok: true, hash: body.hash });
      }
      if (url.includes('/api/l1-exchange/tx-status')) {
        pollCount += 1;
        return pollCount === 1
          ? jsonRes({ ok: true, group: 'unconfirmed', stage: 'unconfirmed' })
          : jsonRes({ ok: true, group: 'confirmed', stage: 'confirmed', height: 123456, status: 'Success' });
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  const res = await client.takeOrder(TAKER_TESTNET, {
    pair: 'xpx_usdt',
    side: 'buy',
    baseAmount: 500,
    orderType: 'MARKET',
    maxSlippagePct: 2,
  });
  const conf = await client.waitForConfirmation(res.hash, { pair: 'xpx_usdt', pollIntervalMs: 5, timeoutMs: 2000 });
  assert.equal(conf.group, 'confirmed');
  assert.equal(conf.height, 123456);
  assert.equal(pollCount, 2);

  // Also test failed status throws cleanly
  const failClient = new SiriusDexClient({
    apiBase: API_BASE,
    fetchImpl: async () => jsonRes({ ok: true, group: 'failed', stage: 'failed', status: 'Failure_Exchange_Insufficient_Balance' }),
  });
  await assert.rejects(
    () => failClient.waitForConfirmation(res.hash, { pollIntervalMs: 5, timeoutMs: 1000 }),
    /Failure_Exchange_Insufficient_Balance/
  );
});

test('5. takeOrder 2-hop atomic bnb_usdt signs Hop1 + Hop2 + pinned UI fee AggregateComplete', async () => {
  const client = new SiriusDexClient({
    apiBase: API_BASE,
    network: 'testnet2',
    fetchImpl: async (url, init) => {
      const body = init?.body ? JSON.parse(init.body) : null;
      if (url.endsWith('/api/l1-exchange/quote')) {
        return jsonRes({
          ok: true,
          is2Hop: true,
          pair: 'bnb_usdt',
          side: 'BUY',
          orderType: 'IOC',
          summary: {
            requestedBaseAtomic: '100000', // 0.1 BNB
            averageFillPrice: 600,
            worstFillPrice: 600,
          },
          txPlan: makeTestnetPlan([
            {
              kind: 'EXCHANGE_OFFER',
              entityType: 16997,
              hop: 1,
              offers: [
                {
                  mosaicId: SIRIUS_NETWORKS.testnet2.usdtMosaicId,
                  mosaicAmount: '60000000', // 60 USDT -> 100,000 XPX
                  cost: '100000000000',
                  type: 1, // BUY_OFFER (Hop 1 always 1)
                  ownerPublicKey: MAKER_TESTNET.publicKey,
                },
              ],
            },
            {
              kind: 'EXCHANGE_OFFER',
              entityType: 16997,
              hop: 2,
              offers: [
                {
                  mosaicId: SIRIUS_NETWORKS.testnet2.bnbMosaicId,
                  mosaicAmount: '100000', // 99,000 XPX -> 0.1 BNB
                  cost: '99000000000',
                  type: 0, // SELL_OFFER (Hop 2 always 0)
                  ownerPublicKey: MAKER_TESTNET.publicKey,
                },
              ],
            },
            {
              kind: 'TRANSFER_UI_FEE',
              entityType: 16724,
              recipientAddress: SIRIUS_NETWORKS.testnet2.officialFeeCollectors[0],
              mosaicId: SIRIUS_NETWORKS.testnet2.xpxMosaicId,
              amountAtomic: '1000000', // 1 XPX fee (<= 1% and <= 10 XPX; 100k >= 99k + 1)
              message: 'SiriusDEX:L1_2HOP_FEE:BNB/USDT',
            },
          ]),
        });
      }
      if (url.endsWith('/api/l1-exchange/announce')) {
        return jsonRes({ ok: true, hash: body.hash });
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  const res = await client.takeOrder(TAKER_TESTNET, {
    pair: 'bnb_usdt',
    side: 'buy',
    baseAmount: 0.1,
    orderType: 'IOC',
    limitPrice: 600,
  });
  assert.match(res.hash, /^[0-9A-F]{64}$/);
  assert.equal(res.broadcast.ok, true);
});

test('6. cancelOrder signs REMOVE_EXCHANGE_OFFER and rejects tampered cancel plans', async () => {
  const client = new SiriusDexClient({
    apiBase: API_BASE,
    network: 'testnet2',
    fetchImpl: async (url, init) => {
      const body = init?.body ? JSON.parse(init.body) : null;
      if (url.endsWith('/api/l1-exchange/cancel-plan')) {
        return jsonRes({
          ok: true,
          txPlan: makeTestnetPlan([
            {
              kind: 'REMOVE_EXCHANGE_OFFER',
              entityType: 17253,
              offers: [{ mosaicId: SIRIUS_NETWORKS.testnet2.usdtMosaicId, offerType: 0 }],
            },
          ]),
        });
      }
      if (url.endsWith('/api/l1-exchange/announce')) {
        return jsonRes({ ok: true, hash: body.hash });
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  const res = await client.cancelOrder(TAKER_TESTNET, { pair: 'xpx_usdt', side: 'buy' });
  assert.match(res.hash, /^[0-9A-F]{64}$/);

  // Tampered cancel plan with wrong kind (ADD_EXCHANGE_OFFER) must be rejected
  assert.throws(
    () =>
      client.verifyPlan(
        makeTestnetPlan([
          {
            kind: 'ADD_EXCHANGE_OFFER',
            offers: [
              {
                mosaicId: SIRIUS_NETWORKS.testnet2.usdtMosaicId,
                mosaicAmount: '100',
                cost: '1000000',
                type: 0,
                duration: '100',
              },
            ],
          },
        ]),
        { intent: 'CANCEL', pair: 'xpx_usdt', side: 'BUY' }
      ),
    /CANCEL intent only allows REMOVE_EXCHANGE_OFFER/
  );
});

test('7. directSiriusNodeUrl broadcasts via PUT /transactions directly to Sirius L1 node', async () => {
  const calls = [];
  const client = new SiriusDexClient({
    apiBase: API_BASE,
    network: 'testnet2',
    fetchImpl: async (url, init) => {
      const body = init?.body ? JSON.parse(init.body) : null;
      calls.push({ url, method: init?.method, body });
      if (url === `${API_BASE}/api/l1-exchange/quote`) {
        return jsonRes({
          ok: true,
          txPlan: makeTestnetPlan([
            {
              kind: 'ADD_EXCHANGE_OFFER',
              offers: [
                {
                  mosaicId: SIRIUS_NETWORKS.testnet2.bnbMosaicId,
                  mosaicAmount: '1000',
                  cost: '100000000',
                  type: 0,
                  duration: '1000',
                },
              ],
            },
          ]),
        });
      }
      if (url === `${DIRECT_NODE}/transactions`) {
        assert.equal(init.method, 'PUT');
        assert.match(body.payload, /^[0-9A-F]+$/);
        return jsonRes({ message: 'packet 9 was pushed to the network via /transactions' });
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  const res = await client.makeOrder(TAKER_TESTNET, {
    pair: 'xpx_bnb',
    side: 'buy',
    baseAmount: 100,
    limitPrice: 0.00001,
    durationBlocks: 1000,
    directSiriusNodeUrl: DIRECT_NODE,
  });

  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, `${DIRECT_NODE}/transactions`);
  assert.equal(res.broadcast.node, DIRECT_NODE);
  assert.equal(res.broadcast.hash, res.hash);
});

test('8. Zero-Blind-Signing security refusals block every tampered txPlan', () => {
  const client = new SiriusDexClient({ apiBase: API_BASE, network: 'testnet2' });
  const baseBounds = {
    intent: 'TRADE',
    pair: 'xpx_usdt',
    side: 'BUY',
    orderType: 'LIMIT',
    limitPrice: 0.00025,
    requestedBaseAtomic: toAtomicFloor(1000, 6), // 1_000_000_000n
    expectedDurationBlocks: 57600,
  };

  // 8a. Tampered BUY sweep price worse than limitPrice (0.000251 vs 0.000250) -> REFUSED
  assert.throws(
    () =>
      client.verifyPlan(
        makeTestnetPlan([
          {
            kind: 'EXCHANGE_OFFER',
            offers: [
              {
                mosaicId: SIRIUS_NETWORKS.testnet2.usdtMosaicId,
                mosaicAmount: '251000',
                cost: '1000000000',
                type: 1,
                ownerPublicKey: MAKER_TESTNET.publicKey,
              },
            ],
          },
        ]),
        baseBounds,
        TAKER_TESTNET.publicKey
      ),
    /exceeds limitPrice/
  );

  // 8a-ii. Side-flipped EXCHANGE_OFFER offerType (SELL_OFFER=0 inside BUY sweep) -> REFUSED
  assert.throws(
    () =>
      client.verifyPlan(
        makeTestnetPlan([
          {
            kind: 'EXCHANGE_OFFER',
            offers: [
              {
                mosaicId: SIRIUS_NETWORKS.testnet2.usdtMosaicId,
                mosaicAmount: '250000',
                cost: '1000000000',
                type: 0,
                ownerPublicKey: MAKER_TESTNET.publicKey,
              },
            ],
          },
        ]),
        baseBounds,
        TAKER_TESTNET.publicKey
      ),
    /side-flipped/
  );

  // 8b. Signed base XPX exceeds requestedBaseAtomic even by 1 atomic unit -> REFUSED
  assert.throws(
    () =>
      client.verifyPlan(
        makeTestnetPlan([
          {
            kind: 'ADD_EXCHANGE_OFFER',
            offers: [
              {
                mosaicId: SIRIUS_NETWORKS.testnet2.usdtMosaicId,
                mosaicAmount: '250000',
                cost: '1000000001',
                type: 0,
                duration: '57600',
              },
            ],
          },
        ]),
        baseBounds,
        TAKER_TESTNET.publicKey
      ),
    /exceeds requestedBaseAtomic/
  );

  // 8c. Wrong generationHash -> REFUSED
  assert.throws(
    () =>
      client.verifyPlan(
        makeTestnetPlan(
          [
            {
              kind: 'ADD_EXCHANGE_OFFER',
              offers: [
                {
                  mosaicId: SIRIUS_NETWORKS.testnet2.usdtMosaicId,
                  mosaicAmount: '250000',
                  cost: '1000000000',
                  type: 0,
                  duration: '57600',
                },
              ],
            },
          ],
          { generationHash: SIRIUS_NETWORKS.mainnet.generationHash }
        ),
        baseBounds
      ),
    /generationHash/
  );

  // 8d. Excessive maxFeeAtomic (> 2 XPX) -> REFUSED
  assert.throws(
    () =>
      client.verifyPlan(
        makeTestnetPlan(
          [
            {
              kind: 'ADD_EXCHANGE_OFFER',
              offers: [
                {
                  mosaicId: SIRIUS_NETWORKS.testnet2.usdtMosaicId,
                  mosaicAmount: '250000',
                  cost: '1000000000',
                  type: 0,
                  duration: '57600',
                },
              ],
            },
          ],
          { maxFeeAtomic: (CLIENT_MAX_TX_FEE_ATOMIC + 1n).toString() }
        ),
        baseBounds
      ),
    /2 XPX safety cap/
  );

  // 8e. Self-match against own ownerPublicKey -> REFUSED
  assert.throws(
    () =>
      client.verifyPlan(
        makeTestnetPlan([
          {
            kind: 'EXCHANGE_OFFER',
            offers: [
              {
                mosaicId: SIRIUS_NETWORKS.testnet2.usdtMosaicId,
                mosaicAmount: '250000',
                cost: '1000000000',
                type: 1,
                ownerPublicKey: TAKER_TESTNET.publicKey,
              },
            ],
          },
        ]),
        baseBounds,
        TAKER_TESTNET.publicKey
      ),
    /self-match/
  );

  // 8f. Offer duration > 57600 or 0 -> REFUSED
  assert.throws(
    () =>
      client.verifyPlan(
        makeTestnetPlan([
          {
            kind: 'ADD_EXCHANGE_OFFER',
            offers: [
              {
                mosaicId: SIRIUS_NETWORKS.testnet2.usdtMosaicId,
                mosaicAmount: '250000',
                cost: '1000000000',
                type: 0,
                duration: (MAX_OFFER_DURATION_BLOCKS + 1n).toString(),
              },
            ],
          },
        ]),
        { ...baseBounds, expectedDurationBlocks: null }
      ),
    /exceeds maximum allowed duration/
  );

  // 8g. POST_ONLY with EXCHANGE_OFFER & IOC with ADD_EXCHANGE_OFFER -> REFUSED
  assert.throws(
    () =>
      client.verifyPlan(
        makeTestnetPlan([
          {
            kind: 'EXCHANGE_OFFER',
            offers: [
              {
                mosaicId: SIRIUS_NETWORKS.testnet2.usdtMosaicId,
                mosaicAmount: '250000',
                cost: '1000000000',
                type: 0,
                ownerPublicKey: MAKER_TESTNET.publicKey,
              },
            ],
          },
        ]),
        { ...baseBounds, orderType: 'POST_ONLY' }
      ),
    /POST_ONLY plan cannot contain taker EXCHANGE_OFFER/
  );
  assert.throws(
    () =>
      client.verifyPlan(
        makeTestnetPlan([
          {
            kind: 'ADD_EXCHANGE_OFFER',
            offers: [
              {
                mosaicId: SIRIUS_NETWORKS.testnet2.usdtMosaicId,
                mosaicAmount: '250000',
                cost: '1000000000',
                type: 0,
                duration: '57600',
              },
            ],
          },
        ]),
        { ...baseBounds, orderType: 'IOC', expectedDurationBlocks: null }
      ),
    /IOC trade plan cannot post resting ADD_EXCHANGE_OFFER/
  );

  // 8h. Unpinned TRANSFER_UI_FEE recipient -> REFUSED
  assert.throws(
    () =>
      client.verifyPlan(
        makeTestnetPlan([
          {
            kind: 'ADD_EXCHANGE_OFFER',
            offers: [
              {
                mosaicId: SIRIUS_NETWORKS.testnet2.usdtMosaicId,
                mosaicAmount: '250000',
                cost: '1000000000',
                type: 0,
                duration: '57600',
              },
            ],
          },
          {
            kind: 'TRANSFER_UI_FEE',
            recipientAddress: MAKER_TESTNET.address.plain(),
            mosaicId: SIRIUS_NETWORKS.testnet2.xpxMosaicId,
            amountAtomic: '1000000',
          },
        ]),
        baseBounds
      ),
    /unpinned TRANSFER_UI_FEE/
  );

  // 8i. TRANSFER_UI_FEE rejected on non-sweeping / POST_ONLY maker plans (even with pinned collector!)
  assert.throws(
    () =>
      client.verifyPlan(
        makeTestnetPlan([
          {
            kind: 'ADD_EXCHANGE_OFFER',
            offers: [
              {
                mosaicId: SIRIUS_NETWORKS.testnet2.usdtMosaicId,
                mosaicAmount: '250000',
                cost: '1000000000',
                type: 0,
                duration: '57600',
              },
            ],
          },
          {
            kind: 'TRANSFER_UI_FEE',
            recipientAddress: SIRIUS_NETWORKS.testnet2.officialFeeCollectors[0],
            mosaicId: SIRIUS_NETWORKS.testnet2.xpxMosaicId,
            amountAtomic: '1000000',
          },
        ]),
        { ...baseBounds, orderType: 'POST_ONLY' }
      ),
    /not allowed on non-sweeping/
  );

  // 8j. Non-canonical / hex mosaicAmount rejected cleanly in verifyPlan
  assert.throws(
    () =>
      client.verifyPlan(
        makeTestnetPlan([
          {
            kind: 'ADD_EXCHANGE_OFFER',
            offers: [
              {
                mosaicId: SIRIUS_NETWORKS.testnet2.usdtMosaicId,
                mosaicAmount: '0x10',
                cost: '1000000000',
                type: 0,
                duration: '57600',
              },
            ],
          },
        ]),
        baseBounds
      ),
    /canonical unsigned integer/
  );

  // 8k. String-based toAtomicFloor preserves precision on huge amounts beyond Number.MAX_SAFE_INTEGER
  assert.equal(toAtomicFloor('10000000000.123456', 6), 10000000000123456n);
  assert.equal(toAtomicFloor('0.000001', 6), 1n);
});

test('9. Mainnet isolation: rejects Testnet/unpinned mosaics & succeeds with pinned Mainnet mosaics', () => {
  // 9a. Missing Mainnet mosaic config fails closed
  const unconfiguredMainnet = new SiriusDexClient({ apiBase: API_BASE, network: 'mainnet' });
  assert.throws(
    () =>
      unconfiguredMainnet.verifyPlan(
        {
          networkType: SIRIUS_NETWORKS.mainnet.networkType,
          generationHash: SIRIUS_NETWORKS.mainnet.generationHash,
          maxFeeAtomic: '250000',
          transactions: [
            {
              kind: 'ADD_EXCHANGE_OFFER',
              offers: [{ mosaicId: 'AABBCCDDEEFF0011', mosaicAmount: '250000', cost: '1000000000', type: 0, duration: '1000' }],
            },
          ],
        },
        { intent: 'TRADE', pair: 'xpx_usdt', side: 'BUY', orderType: 'POST_ONLY', limitPrice: 0.00025, requestedBaseAtomic: '1000000000' }
      ),
    /USDT mosaicId is not configured for mainnet/
  );

  // 9b. Testnet mosaic ID supplied to Mainnet fails closed
  const badMainnet = new SiriusDexClient({
    apiBase: API_BASE,
    network: 'mainnet',
    usdtMosaicId: SIRIUS_NETWORKS.testnet2.usdtMosaicId,
  });
  assert.throws(
    () =>
      badMainnet.verifyPlan(
        {
          networkType: SIRIUS_NETWORKS.mainnet.networkType,
          generationHash: SIRIUS_NETWORKS.mainnet.generationHash,
          maxFeeAtomic: '250000',
          transactions: [
            {
              kind: 'ADD_EXCHANGE_OFFER',
              offers: [
                {
                  mosaicId: SIRIUS_NETWORKS.testnet2.usdtMosaicId,
                  mosaicAmount: '250000',
                  cost: '1000000000',
                  type: 0,
                  duration: '1000',
                },
              ],
            },
          ],
        },
        { intent: 'TRADE', pair: 'xpx_usdt', side: 'BUY', orderType: 'POST_ONLY', limitPrice: 0.00025, requestedBaseAtomic: '1000000000' }
      ),
    /forbidden Testnet\/native mosaicId/
  );

  // 9c. Properly pinned Mainnet mosaics sign cleanly with Mainnet Account (networkType 184)
  const goodMainnet = new SiriusDexClient({
    apiBase: API_BASE,
    network: 'mainnet',
    usdtMosaicId: 'AABBCCDDEEFF0011',
    bnbMosaicId: '1122334455667788',
  });
  const signed = goodMainnet.signPlan(
    TAKER_MAINNET,
    {
      networkType: SIRIUS_NETWORKS.mainnet.networkType,
      generationHash: SIRIUS_NETWORKS.mainnet.generationHash,
      maxFeeAtomic: '250000',
      transactions: [
        {
          kind: 'EXCHANGE_OFFER',
          offers: [
            {
              mosaicId: 'AABBCCDDEEFF0011',
              mosaicAmount: '250000',
              cost: '1000000000',
              type: 1,
              ownerPublicKey: MAKER_MAINNET.publicKey,
            },
          ],
        },
      ],
    },
    {
      intent: 'TRADE',
      pair: 'xpx_usdt',
      side: 'BUY',
      orderType: 'LIMIT',
      limitPrice: 0.00025,
      requestedBaseAtomic: '1000000000',
    }
  );
  assert.match(signed.hash, /^[0-9A-F]{64}$/);
  assert.match(signed.payload, /^[0-9A-F]+$/);

  // 9d. Cross-network signer mismatch (Testnet signer on Mainnet client) -> REFUSED
  assert.throws(
    () =>
      goodMainnet.signPlan(
        TAKER_TESTNET,
        {
          networkType: SIRIUS_NETWORKS.mainnet.networkType,
          generationHash: SIRIUS_NETWORKS.mainnet.generationHash,
          maxFeeAtomic: '250000',
          transactions: [],
        },
        { intent: 'TRADE', pair: 'xpx_usdt', side: 'BUY', limitPrice: 0.00025, requestedBaseAtomic: '1000000000' }
      ),
    /Signer networkType/
  );
});

test('10. announceDirectToSiriusNode rejects non-http(s) URLs', async () => {
  const client = new SiriusDexClient({ apiBase: API_BASE, network: 'testnet2', fetchImpl: async () => jsonRes({}) });
  await assert.rejects(
    () => client.announceDirectToSiriusNode('file:///etc/passwd', { payload: 'AA', hash: 'A'.repeat(64) }),
    /Valid http\(s\) siriusNodeUrl/
  );
});
