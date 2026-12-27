'use strict';

/**
 * Offline Unit, Adversarial Security & Binary Serialization Test Suite
 * for Sirius DEX Standalone SDK (`sdk/sirius_dex_sdk.js`).
 *
 * 100% offline: uses synthetic throwaway keys and mocked fetchImpl (zero live network calls).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { TransactionMapping } = require('tsjs-xpx-chain-sdk');

const {
  SiriusDexClient,
  SiriusSubmissionError,
  SIRIUS_NETWORKS,
  MAX_OFFER_DURATION_BLOCKS,
  CLIENT_MAX_TX_FEE_ATOMIC,
  parsePositiveDecimalToRational,
  parseMinConfirmationsStrict,
  parseStrictBoolean,
  classifyBroadcastFailure,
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

function u64ToBigInt(u64) {
  return BigInt(u64.lower >>> 0) + (BigInt(u64.higher >>> 0) << 32n);
}

test('1. Market data & query endpoints format URLs properly, pass redirect:error, and reject usdt_bnb', async () => {
  const seen = [];
  const client = new SiriusDexClient({
    apiBase: API_BASE,
    network: 'testnet2',
    fetchImpl: async (url, init) => {
      assert.equal(init?.redirect, 'error', 'Every SDK HTTP call must enforce redirect: error');
      seen.push({ url, method: init?.method || 'GET' });
      if (url.includes('/tx-status')) {
        return jsonRes({ ok: true, hash: 'A'.repeat(64), group: 'unconfirmed', stage: 'unconfirmed' });
      }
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
  const txSt = await client.getTxStatus('a'.repeat(64), 'xpx_usdt');
  await client.getVerifiedOracle('xpx_usdt', { side: 'BUY', limitPrice: '0.00025' });
  await client.getBridgeInfo();

  assert.equal(seen.length, 13);
  assert.equal(seen[0].url, `${API_BASE}/api/clob/health`);
  assert.equal(seen[2].url, `${API_BASE}/api/l1-exchange/metrics`);
  assert.equal(seen[3].url, `${API_BASE}/api/l1-exchange/depth?pair=xpx_usdt`);
  assert.equal(seen[5].url, `${API_BASE}/api/l1-exchange/trades?pair=bnb_usdt&limit=25`);
  assert.equal(seen[6].url, `${API_BASE}/api/l1-exchange/candles?pair=xpx_usdt&interval=1h&limit=50`);
  assert.equal(seen[8].url, `${API_BASE}/api/clob/account/onchain-balance?address=${TAKER_TESTNET.address.plain()}`);
  assert.equal(seen[10].url, `${API_BASE}/api/l1-exchange/tx-status?hash=${'A'.repeat(64)}&pair=xpx_usdt`);
  assert.equal(txSt.status, 'API_REPORTED_PENDING');
  assert.equal(txSt.trustModel, 'api_reported');
  assert.equal(txSt.verifiedOnChain, false);
  assert.equal(txSt.hashMatched, true);
  assert.equal(
    seen[11].url,
    `${API_BASE}/api/l1-exchange/oracle/verified?pair=xpx_usdt&side=buy&limitPrice=0.00025`
  );
  assert.equal(seen[12].url, `${API_BASE}/api/bridge/info`);

  assert.throws(() => normalizePair('usdt_bnb'), /Unsupported pair 'usdt_bnb'/);
  assert.throws(() => normalizePair('btc_usdt'), /Unsupported trading pair/);
});

test('2. makeOrder (POST_ONLY) signs & deserializes exact Catapult AddExchangeOffer bytes', async () => {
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
          summary: { requestedBaseAtomic: '1000000000', estimatedMaxFeeAtomic: '350000' },
          txPlan: makeTestnetPlan([
            {
              kind: 'ADD_EXCHANGE_OFFER',
              entityType: 16741,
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
    baseAmount: '1000',
    limitPrice: '0.00025',
    durationBlocks: 57600,
  });

  assert.match(res.hash, /^[0-9A-F]{64}$/);
  assert.equal(res.broadcast.accepted, true);
  assert.equal(res.broadcast.finalized, false);

  // Real binary deserialization check via TransactionMapping.createFromPayload
  const decoded = TransactionMapping.createFromPayload(res.signedTx.payload);
  assert.equal(decoded.version.networkType, SIRIUS_NETWORKS.testnet2.networkType);
  assert.equal(u64ToBigInt(decoded.maxFee), 350000n);
  assert.equal(decoded.offers.length, 1);
  assert.equal(decoded.offers[0].mosaicId.toHex().toUpperCase(), SIRIUS_NETWORKS.testnet2.usdtMosaicId);
  assert.equal(u64ToBigInt(decoded.offers[0].mosaicAmount), 250000n);
  assert.equal(u64ToBigInt(decoded.offers[0].cost), 1000000000n);
  assert.equal(decoded.offers[0].type, 0);
  assert.equal(u64ToBigInt(decoded.offers[0].duration), 57600n);
});

test('3. replaceOrder signs & deserializes real Catapult AggregateComplete (REMOVE + ADD)', async () => {
  const client = new SiriusDexClient({
    apiBase: API_BASE,
    network: 'testnet2',
    fetchImpl: async (url, init) => {
      const body = init?.body ? JSON.parse(init.body) : null;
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
                  mosaicAmount: '450000',
                  cost: '1500000000',
                  type: 1,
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
    baseAmount: '1500',
    limitPrice: '0.0003',
    durationBlocks: 28800,
  });

  const decoded = TransactionMapping.createFromPayload(res.signedTx.payload);
  assert.equal(decoded.innerTransactions.length, 2);
  assert.equal(decoded.innerTransactions[0].offers[0].offerType, 1);
  assert.equal(u64ToBigInt(decoded.innerTransactions[1].offers[0].mosaicAmount), 450000n);
  assert.equal(u64ToBigInt(decoded.innerTransactions[1].offers[0].cost), 1500000000n);
  assert.equal(u64ToBigInt(decoded.innerTransactions[1].offers[0].duration), 28800n);
});

test('4. takeOrder 1-hop MARKET (BUY & SELL) & 2-hop atomic bnb_usdt (BUY & SELL) deserialize exact inner txs', async () => {
  // 4a. 1-hop BUY MARKET with explicit independent limitPrice
  const client1 = new SiriusDexClient({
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
          txPlan: makeTestnetPlan([
            {
              kind: 'EXCHANGE_OFFER',
              entityType: 16997,
              offers: [
                {
                  mosaicId: SIRIUS_NETWORKS.testnet2.usdtMosaicId,
                  mosaicAmount: '125000',
                  cost: '500000000',
                  type: 1,
                  ownerPublicKey: MAKER_TESTNET.publicKey,
                },
              ],
            },
          ]),
        });
      }
      if (url.endsWith('/api/l1-exchange/announce')) return jsonRes({ ok: true, hash: body.hash });
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  const res1 = await client1.takeOrder(TAKER_TESTNET, {
    pair: 'xpx_usdt',
    side: 'buy',
    baseAmount: '500',
    orderType: 'MARKET',
    limitPrice: '0.00025',
  });
  const dec1 = TransactionMapping.createFromPayload(res1.signedTx.payload);
  assert.equal(dec1.offers.length, 1);
  assert.equal(u64ToBigInt(dec1.offers[0].mosaicAmount), 125000n);
  assert.equal(u64ToBigInt(dec1.offers[0].cost), 500000000n);
  assert.equal(dec1.offers[0].type, 1);

  // 4b. 1-hop SELL MARKET with explicit independent limitPrice
  const client1Sell = new SiriusDexClient({
    apiBase: API_BASE,
    network: 'testnet2',
    fetchImpl: async (url, init) => {
      const body = init?.body ? JSON.parse(init.body) : null;
      if (url.endsWith('/api/l1-exchange/quote')) {
        return jsonRes({
          ok: true,
          txPlan: makeTestnetPlan([
            {
              kind: 'EXCHANGE_OFFER',
              offers: [
                {
                  mosaicId: SIRIUS_NETWORKS.testnet2.usdtMosaicId,
                  mosaicAmount: '125000',
                  cost: '500000000',
                  type: 0, // SELL_OFFER for Taker SELL XPX
                  ownerPublicKey: MAKER_TESTNET.publicKey,
                },
              ],
            },
          ]),
        });
      }
      if (url.endsWith('/api/l1-exchange/announce')) return jsonRes({ ok: true, hash: body.hash });
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  const res1Sell = await client1Sell.takeOrder(TAKER_TESTNET, {
    pair: 'xpx_usdt',
    side: 'sell',
    baseAmount: '500',
    orderType: 'MARKET',
    limitPrice: '0.00025',
  });
  assert.match(res1Sell.hash, /^[0-9A-F]{64}$/);

  // 4c. 2-hop BUY bnb_usdt with explicit limitPrice + caller-approved maxUiFeeAtomic
  const client2 = new SiriusDexClient({
    apiBase: API_BASE,
    network: 'testnet2',
    fetchImpl: async (url, init) => {
      const body = init?.body ? JSON.parse(init.body) : null;
      if (url.endsWith('/api/l1-exchange/quote')) {
        return jsonRes({
          ok: true,
          is2Hop: true,
          txPlan: makeTestnetPlan([
            {
              kind: 'EXCHANGE_OFFER',
              hop: 1,
              offers: [
                {
                  mosaicId: SIRIUS_NETWORKS.testnet2.usdtMosaicId,
                  mosaicAmount: '60000000',
                  cost: '100000000000',
                  type: 1,
                  ownerPublicKey: MAKER_TESTNET.publicKey,
                },
              ],
            },
            {
              kind: 'EXCHANGE_OFFER',
              hop: 2,
              offers: [
                {
                  mosaicId: SIRIUS_NETWORKS.testnet2.bnbMosaicId,
                  mosaicAmount: '100000',
                  cost: '99000000000',
                  type: 0,
                  ownerPublicKey: MAKER_TESTNET.publicKey,
                },
              ],
            },
            {
              kind: 'TRANSFER_UI_FEE',
              recipientAddress: SIRIUS_NETWORKS.testnet2.officialFeeCollectors[0],
              mosaicId: SIRIUS_NETWORKS.testnet2.xpxMosaicId,
              amountAtomic: '1000000',
              message: 'SiriusDEX:L1_2HOP_FEE:BNB/USDT',
            },
          ]),
        });
      }
      if (url.endsWith('/api/l1-exchange/announce')) return jsonRes({ ok: true, hash: body.hash });
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  const res2 = await client2.takeOrder(TAKER_TESTNET, {
    pair: 'bnb_usdt',
    side: 'buy',
    baseAmount: '0.1',
    orderType: 'IOC',
    limitPrice: '600',
    maxUiFeeAtomic: '1000000',
  });
  const dec2 = TransactionMapping.createFromPayload(res2.signedTx.payload);
  assert.equal(dec2.innerTransactions.length, 3);
  assert.equal(u64ToBigInt(dec2.innerTransactions[0].offers[0].mosaicAmount), 60000000n);
  assert.equal(u64ToBigInt(dec2.innerTransactions[1].offers[0].mosaicAmount), 100000n);
  assert.equal(u64ToBigInt(dec2.innerTransactions[2].mosaics[0].amount), 1000000n);

  // 4d. 2-hop SELL bnb_usdt (BNB -> XPX -> USDT)
  const client2Sell = new SiriusDexClient({
    apiBase: API_BASE,
    network: 'testnet2',
    fetchImpl: async (url, init) => {
      const body = init?.body ? JSON.parse(init.body) : null;
      if (url.endsWith('/api/l1-exchange/quote')) {
        return jsonRes({
          ok: true,
          is2Hop: true,
          txPlan: makeTestnetPlan([
            {
              kind: 'EXCHANGE_OFFER',
              hop: 1,
              offers: [
                {
                  mosaicId: SIRIUS_NETWORKS.testnet2.bnbMosaicId,
                  mosaicAmount: '100000',
                  cost: '100000000000',
                  type: 1,
                  ownerPublicKey: MAKER_TESTNET.publicKey,
                },
              ],
            },
            {
              kind: 'EXCHANGE_OFFER',
              hop: 2,
              offers: [
                {
                  mosaicId: SIRIUS_NETWORKS.testnet2.usdtMosaicId,
                  mosaicAmount: '60000000',
                  cost: '100000000000',
                  type: 0,
                  ownerPublicKey: MAKER_TESTNET.publicKey,
                },
              ],
            },
          ]),
        });
      }
      if (url.endsWith('/api/l1-exchange/announce')) return jsonRes({ ok: true, hash: body.hash });
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  const res2Sell = await client2Sell.takeOrder(TAKER_TESTNET, {
    pair: 'bnb_usdt',
    side: 'sell',
    baseAmount: '0.1',
    orderType: 'MARKET',
    limitPrice: '600',
  });
  assert.match(res2Sell.hash, /^[0-9A-F]{64}$/);
});

test('5. RC16-SDK-H-01: Missing or malformed caller limitPrice rejects BEFORE fetch or signing callback', async () => {
  let fetchCalled = 0;
  let signCalled = 0;
  const spySigner = {
    address: TAKER_TESTNET.address,
    publicAccount: TAKER_TESTNET.publicAccount,
    publicKey: TAKER_TESTNET.publicKey,
    preV2Sign: () => {
      signCalled += 1;
      throw new Error('SIGNER MUST NEVER BE INVOKED');
    },
    sign: () => {
      signCalled += 1;
      throw new Error('SIGNER MUST NEVER BE INVOKED');
    },
  };
  const client = new SiriusDexClient({
    apiBase: API_BASE,
    network: 'testnet2',
    fetchImpl: async () => {
      fetchCalled += 1;
      return jsonRes({ ok: true });
    },
  });

  const badLimits = [undefined, null, '', '0', '-0.00025', 'NaN', 'Infinity', '0x10', '0.00025abc', false, {}];
  for (const bad of badLimits) {
    await assert.rejects(
      () => client.takeOrder(spySigner, { pair: 'xpx_usdt', side: 'buy', baseAmount: '100', orderType: 'MARKET', limitPrice: bad }),
      /Security refusal: limitPrice/
    );
  }
  await assert.rejects(
    () => client.makeOrder(spySigner, { pair: 'xpx_usdt', side: 'buy', baseAmount: '100' }),
    /Security refusal: limitPrice/
  );
  await assert.rejects(
    () => client.replaceOrder(spySigner, { pair: 'xpx_usdt', side: 'buy', baseAmount: '100', limitPrice: '0' }),
    /Security refusal: limitPrice/
  );

  assert.equal(fetchCalled, 0, 'No quote HTTP request may fire without valid caller limitPrice');
  assert.equal(signCalled, 0, 'No signing callback may ever run without valid independent caller limitPrice');

  // CLI example_make_take.js MUST refuse trade actions without explicit --price or --amount
  const cliPath = path.join(__dirname, 'example_make_take.js');
  assert.throws(
    () => execFileSync(process.execPath, [cliPath, '--action=take', '--pair=xpx_usdt', '--side=buy', '--amount=100'], { stdio: 'pipe' }),
    /without explicit caller-approved --price/
  );
  assert.throws(
    () => execFileSync(process.execPath, [cliPath, '--action=make', '--pair=xpx_usdt', '--side=buy', '--price=0.0002'], { stdio: 'pipe' }),
    /without explicit --amount/
  );
});

test('6. RC16-SDK-M-02: Arbitrary-precision decimal rationals, strict zero-slack vs opt-in rounding, actual-swept UI fee & strict orderType', () => {
  // 6a. High-precision decimal string does NOT lose precision through Number
  const longDec = '0.000123456789012345678901234567';
  const r = parsePositiveDecimalToRational(longDec, 'price');
  assert.equal(r.num, 123456789012345678901234567n);
  assert.equal(r.den, 10n ** 30n);
  assert.equal(toAtomicFloor('10000000000.123456', 6), 10000000000123456n);

  const client = new SiriusDexClient({ apiBase: API_BASE, network: 'testnet2' });

  // 6b. Strict zero-slack default refuses even 1 atomic unit above BUY limitPrice; opt-in allows <=1 atomic unit (and still rejects 2!)
  const oneAtomicOverBuyPlan = makeTestnetPlan([
    {
      kind: 'EXCHANGE_OFFER',
      offers: [
        {
          mosaicId: SIRIUS_NETWORKS.testnet2.usdtMosaicId,
          mosaicAmount: '250001', // 1 atomic unit over 0.00025 * 1000 XPX
          cost: '1000000000',
          type: 1,
          ownerPublicKey: MAKER_TESTNET.publicKey,
        },
      ],
    },
  ]);
  const buyBounds = {
    intent: 'TRADE',
    pair: 'xpx_usdt',
    side: 'BUY',
    orderType: 'LIMIT',
    limitPrice: '0.00025',
    requestedBaseAtomic: '1000000000',
  };
  assert.throws(() => client.verifyPlan(oneAtomicOverBuyPlan, buyBounds, TAKER_TESTNET.publicKey), /exceeds limitPrice/);
  // Opt-in 1-atomic-unit rounding accepts 250001...
  const econ = client.verifyPlan(oneAtomicOverBuyPlan, { ...buyBounds, allowOneAtomicUnitRounding: true }, TAKER_TESTNET.publicKey);
  assert.equal(econ.signedQuoteAtomic, 250001n);
  // ...but STILL rejects 250002 (2 atomic units over)!
  const twoAtomicOverBuyPlan = makeTestnetPlan([
    {
      kind: 'EXCHANGE_OFFER',
      offers: [
        {
          mosaicId: SIRIUS_NETWORKS.testnet2.usdtMosaicId,
          mosaicAmount: '250002',
          cost: '1000000000',
          type: 1,
          ownerPublicKey: MAKER_TESTNET.publicKey,
        },
      ],
    },
  ]);
  assert.throws(
    () => client.verifyPlan(twoAtomicOverBuyPlan, { ...buyBounds, allowOneAtomicUnitRounding: true }, TAKER_TESTNET.publicKey),
    /exceeds limitPrice/
  );

  // 6c. Resting BUY mAmt=1 above limitPrice has NO special-case exemption under strict default
  assert.throws(
    () =>
      client.verifyPlan(
        makeTestnetPlan([
          {
            kind: 'ADD_EXCHANGE_OFFER',
            offers: [
              {
                mosaicId: SIRIUS_NETWORKS.testnet2.usdtMosaicId,
                mosaicAmount: '1', // 1 / 1_000_000 = 1e-6 > 1e-7!
                cost: '1000000',
                type: 0,
                duration: '1000',
              },
            ],
          },
        ]),
        { intent: 'TRADE', pair: 'xpx_usdt', side: 'BUY', orderType: 'POST_ONLY', limitPrice: '0.0000001', requestedBaseAtomic: '1000000' }
      ),
    /exceeds limitPrice/
  );

  // 6d. Partial fill UI fee: requested 1,000 XPX, swept ONLY 10 XPX, rested 990 XPX, fee = 1 XPX (10% of actual swept!) -> REFUSED!
  const partialFillHighFeePlan = makeTestnetPlan([
    {
      kind: 'EXCHANGE_OFFER',
      offers: [
        {
          mosaicId: SIRIUS_NETWORKS.testnet2.usdtMosaicId,
          mosaicAmount: '2500', // 10 XPX swept @ 0.00025
          cost: '10000000',
          type: 1,
          ownerPublicKey: MAKER_TESTNET.publicKey,
        },
      ],
    },
    {
      kind: 'ADD_EXCHANGE_OFFER',
      offers: [
        {
          mosaicId: SIRIUS_NETWORKS.testnet2.usdtMosaicId,
          mosaicAmount: '247500', // 990 XPX rested @ 0.00025
          cost: '990000000',
          type: 0,
          duration: '57600',
        },
      ],
    },
    {
      kind: 'TRANSFER_UI_FEE',
      recipientAddress: SIRIUS_NETWORKS.testnet2.officialFeeCollectors[0],
      mosaicId: SIRIUS_NETWORKS.testnet2.xpxMosaicId,
      amountAtomic: '1000000', // 1 XPX = 10% of actual 10 XPX swept!
    },
  ]);
  // Default maxUiFeeAtomic=0n refuses unapproved fee
  assert.throws(() => client.verifyPlan(partialFillHighFeePlan, buyBounds, TAKER_TESTNET.publicKey), /exceeds caller-approved maxUiFeeAtomic/);
  // Even with maxUiFeeAtomic=1_000_000n, strict actual-swept 1% cap (100_000 atomic) refuses 1_000_000n!
  assert.throws(
    () => client.verifyPlan(partialFillHighFeePlan, { ...buyBounds, maxUiFeeAtomic: '1000000' }, TAKER_TESTNET.publicKey),
    /exceeds 1% of actual swept XPX/
  );
  // Small sweep (<5 XPX) refuses ANY UI fee
  const tinySweepFeePlan = makeTestnetPlan([
    {
      kind: 'EXCHANGE_OFFER',
      offers: [{ mosaicId: SIRIUS_NETWORKS.testnet2.usdtMosaicId, mosaicAmount: '1000', cost: '4000000', type: 1, ownerPublicKey: MAKER_TESTNET.publicKey }],
    },
    {
      kind: 'TRANSFER_UI_FEE',
      recipientAddress: SIRIUS_NETWORKS.testnet2.officialFeeCollectors[0],
      mosaicId: SIRIUS_NETWORKS.testnet2.xpxMosaicId,
      amountAtomic: '10000',
    },
  ]);
  assert.throws(
    () => client.verifyPlan(tinySweepFeePlan, { ...buyBounds, maxUiFeeAtomic: '1000000' }, TAKER_TESTNET.publicKey),
    /actual swept XPX.*< 5 XPX/
  );

  // 6e. Strict orderType allowlist & uint64 bounds & total quote cash-flow limits
  assert.throws(
    () => client.verifyPlan(oneAtomicOverBuyPlan, { ...buyBounds, orderType: 'STOP_LOSS' }),
    /unsupported orderType/
  );
  assert.throws(
    () => client.verifyPlan(oneAtomicOverBuyPlan, { ...buyBounds, requestedBaseAtomic: '18446744073709551616' }),
    /must be in \[1, MAX_UINT64\]/
  );
  assert.throws(
    () =>
      client.verifyPlan(
        makeTestnetPlan([
          {
            kind: 'EXCHANGE_OFFER',
            offers: [{ mosaicId: SIRIUS_NETWORKS.testnet2.usdtMosaicId, mosaicAmount: '250000', cost: '1000000000', type: 1, ownerPublicKey: MAKER_TESTNET.publicKey }],
          },
        ]),
        { ...buyBounds, maxTotalQuoteSpendAtomic: '249999' },
        TAKER_TESTNET.publicKey
      ),
    /exceeds maxTotalQuoteSpendAtomic/
  );
});

test('7. RC16-SDK-M-03: Independent multi-node Sirius confirmation vs API-reported status & UNKNOWN handling', async () => {
  const txHash = 'B'.repeat(64);
  const signerPk = TAKER_MAINNET.publicKey;
  const mainClient = new SiriusDexClient({
    apiBase: API_BASE,
    network: 'mainnet',
    usdtMosaicId: 'AABBCCDDEEFF0011',
    bnbMosaicId: '1122334455667788',
    siriusNodeUrls: ['https://sirius-1.example.com', 'https://sirius-2.example.com'],
    fetchImpl: async (u) => {
      const s = String(u);
      if (s.endsWith('/block/1')) {
        return jsonRes({ meta: { generationHash: SIRIUS_NETWORKS.mainnet.generationHash } });
      }
      if (s.endsWith('/chain/height')) {
        return jsonRes({ height: [1005, 0] });
      }
      if (s.endsWith(`/transactions/confirmed/${txHash}`)) {
        return jsonRes({
          meta: { hash: txHash, height: [1000, 0] },
          transaction: { version: (184 << 24) | 1, signer: signerPk },
        });
      }
      throw new Error(`Unexpected URL: ${s}`);
    },
  });

  // 7a. Both distinct Mainnet nodes agree on canonical chain, hash, signer, height & 6 confirmations (>=2) -> CONFIRMED!
  const okRes = await mainClient.verifyConfirmationOnSiriusNodes(txHash, {
    expectedSignerPublicKey: signerPk,
    minConfirmations: 2,
  });
  assert.equal(okRes.status, 'CONFIRMED');
  assert.equal(okRes.verifiedOnChain, true);
  assert.equal(okRes.trustModel, 'independent_sirius_nodes');
  assert.equal(okRes.agreeingNodes, 2);
  assert.equal(okRes.confirmations, 6);
  assert.equal(okRes.height, 1000);

  // 7b. Mainnet waitForConfirmation WITHOUT siriusNodeUrls refuses by default!
  const noNodesMainnet = new SiriusDexClient({
    apiBase: API_BASE,
    network: 'mainnet',
    fetchImpl: async () => jsonRes({ ok: true, hash: txHash, group: 'confirmed', stage: 'confirmed', height: 1000 }),
  });
  await assert.rejects(
    () => noNodesMainnet.waitForConfirmation(txHash),
    /Mainnet waitForConfirmation requires >=2 trusted distinct siriusNodeUrls/
  );
  // Explicit allowUnverifiedApiStatus opt-in clearly labels api_reported & verifiedOnChain=false!
  const apiOnly = await noNodesMainnet.waitForConfirmation(txHash, { allowUnverifiedApiStatus: true, pollIntervalMs: 5 });
  assert.equal(apiOnly.status, 'API_REPORTED_CONFIRMED');
  assert.equal(apiOnly.trustModel, 'api_reported');
  assert.equal(apiOnly.verifiedOnChain, false);

  // 7c. Incomplete API status-only mock (missing height) MUST NOT return confirmed -> UNKNOWN on timeout!
  const missingHeightClient = new SiriusDexClient({
    apiBase: API_BASE,
    network: 'testnet2',
    fetchImpl: async () => jsonRes({ ok: true, hash: txHash, group: 'confirmed', stage: 'confirmed' }), // NO height!
  });
  await assert.rejects(
    () => missingHeightClient.waitForApiReportedStatus(txHash, { timeoutMs: 25, pollIntervalMs: 5 }),
    (err) => err.status === 'UNKNOWN'
  );

  // 7d. Independent verification returns UNKNOWN on: same-host dedupe (<2 nodes), wrong genHash, mismatched hash, low confs, or node height disagreement!
  const sameHostRes = await mainClient.verifyConfirmationOnSiriusNodes(txHash, {
    siriusNodeUrls: ['https://same.example.com:3000', 'https://same.example.com:3001'],
  });
  assert.equal(sameHostRes.status, 'UNKNOWN');
  assert.equal(sameHostRes.verifiedOnChain, false);

  const disagreeClient = new SiriusDexClient({
    apiBase: API_BASE,
    network: 'mainnet',
    siriusNodeUrls: ['https://n1.example.com', 'https://n2.example.com'],
    fetchImpl: async (u) => {
      const s = String(u);
      if (s.endsWith('/block/1')) return jsonRes({ meta: { generationHash: SIRIUS_NETWORKS.mainnet.generationHash } });
      if (s.endsWith('/chain/height')) return jsonRes({ height: [1005, 0] });
      const h = s.includes('n1.') ? [1000, 0] : [1001, 0];
      return jsonRes({ meta: { hash: txHash, height: h }, transaction: { version: (184 << 24) | 1, signer: signerPk } });
    },
  });
  const disRes = await disagreeClient.verifyConfirmationOnSiriusNodes(txHash);
  assert.equal(disRes.status, 'UNKNOWN');
  assert.equal(disRes.reason, 'NODE_CONSENSUS_DISAGREEMENT');

  const lowConfClient = new SiriusDexClient({
    apiBase: API_BASE,
    network: 'mainnet',
    siriusNodeUrls: ['https://n1.example.com', 'https://n2.example.com'],
    fetchImpl: async (u) => {
      const s = String(u);
      if (s.endsWith('/block/1')) return jsonRes({ meta: { generationHash: SIRIUS_NETWORKS.mainnet.generationHash } });
      if (s.endsWith('/chain/height')) return jsonRes({ height: [1000, 0] }); // 1 confirmation (<2 required on Mainnet!)
      return jsonRes({ meta: { hash: txHash, height: [1000, 0] }, transaction: { version: (184 << 24) | 1, signer: signerPk } });
    },
  });
  const lowRes = await lowConfClient.verifyConfirmationOnSiriusNodes(txHash);
  assert.equal(lowRes.status, 'UNKNOWN');
  assert.match(lowRes.reason, /INSUFFICIENT_CONFIRMATIONS/);
});

test('8. cancelOrder, directSiriusNodeUrl broadcast, and remaining security refusals', async () => {
  const calls = [];
  const client = new SiriusDexClient({
    apiBase: API_BASE,
    network: 'testnet2',
    fetchImpl: async (url, init) => {
      const body = init?.body ? JSON.parse(init.body) : null;
      calls.push({ url, method: init?.method, body });
      if (url.endsWith('/api/l1-exchange/cancel-plan')) {
        return jsonRes({
          ok: true,
          txPlan: makeTestnetPlan([
            { kind: 'REMOVE_EXCHANGE_OFFER', offers: [{ mosaicId: SIRIUS_NETWORKS.testnet2.usdtMosaicId, offerType: 0 }] },
          ]),
        });
      }
      if (url === `${DIRECT_NODE}/transactions`) {
        return jsonRes({ message: 'packet 9 pushed' });
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  const can = await client.cancelOrder(TAKER_TESTNET, {
    pair: 'xpx_usdt',
    side: 'buy',
    directSiriusNodeUrl: DIRECT_NODE,
  });
  assert.equal(can.broadcast.accepted, true);
  assert.equal(can.broadcast.finalized, false);
  assert.equal(calls[1].url, `${DIRECT_NODE}/transactions`);
  const decCan = TransactionMapping.createFromPayload(can.signedTx.payload);
  assert.equal(decCan.offers[0].offerType, 0);

  // Tampered cancel plan, wrong genHash, maxFee > 2 XPX, self-match, duration > 57600, unpinned collector, side-flipped offerType
  const bounds = { intent: 'TRADE', pair: 'xpx_usdt', side: 'BUY', orderType: 'LIMIT', limitPrice: '0.00025', requestedBaseAtomic: '1000000000' };
  assert.throws(
    () => client.verifyPlan(makeTestnetPlan([{ kind: 'ADD_EXCHANGE_OFFER', offers: [{ mosaicId: SIRIUS_NETWORKS.testnet2.usdtMosaicId, mosaicAmount: '1', cost: '1', type: 0, duration: '1' }] }]), { intent: 'CANCEL', pair: 'xpx_usdt', side: 'BUY' }),
    /CANCEL intent only allows REMOVE_EXCHANGE_OFFER/
  );
  assert.throws(
    () => client.verifyPlan(makeTestnetPlan([{ kind: 'EXCHANGE_OFFER', offers: [{ mosaicId: SIRIUS_NETWORKS.testnet2.usdtMosaicId, mosaicAmount: '250000', cost: '1000000000', type: 0, ownerPublicKey: MAKER_TESTNET.publicKey }] }]), bounds),
    /side-flipped/
  );
  assert.throws(
    () => client.verifyPlan(makeTestnetPlan([{ kind: 'EXCHANGE_OFFER', offers: [{ mosaicId: SIRIUS_NETWORKS.testnet2.usdtMosaicId, mosaicAmount: '250000', cost: '1000000000', type: 1, ownerPublicKey: TAKER_TESTNET.publicKey }] }]), bounds, TAKER_TESTNET.publicKey),
    /self-match/
  );
  assert.throws(
    () => client.verifyPlan(makeTestnetPlan([{ kind: 'ADD_EXCHANGE_OFFER', offers: [{ mosaicId: SIRIUS_NETWORKS.testnet2.usdtMosaicId, mosaicAmount: '250000', cost: '1000000000', type: 0, duration: (MAX_OFFER_DURATION_BLOCKS + 1n).toString() }] }]), bounds),
    /exceeds maximum allowed duration/
  );
  assert.throws(
    () => client.verifyPlan(makeTestnetPlan([{ kind: 'ADD_EXCHANGE_OFFER', offers: [{ mosaicId: SIRIUS_NETWORKS.testnet2.usdtMosaicId, mosaicAmount: '250000', cost: '1000000000', type: 0, duration: '100' }] }], { maxFeeAtomic: (CLIENT_MAX_TX_FEE_ATOMIC + 1n).toString() }), bounds),
    /2 XPX safety cap/
  );
  assert.throws(
    () => client.verifyPlan(makeTestnetPlan([{ kind: 'ADD_EXCHANGE_OFFER', offers: [{ mosaicId: SIRIUS_NETWORKS.testnet2.usdtMosaicId, mosaicAmount: '250000', cost: '1000000000', type: 0, duration: '100' }] }], { generationHash: SIRIUS_NETWORKS.mainnet.generationHash }), bounds),
    /generationHash/
  );
});

test('9. Mainnet HTTPS transport hardening, mosaic isolation, and cross-network signer guard', async () => {
  // 9a. Mainnet rejects plaintext http:// (unless explicit localhost dev flag), credentials, and file://
  assert.throws(() => new SiriusDexClient({ apiBase: 'http://api.example.com', network: 'mainnet' }), /MUST use https/);
  assert.throws(() => new SiriusDexClient({ apiBase: 'http://127.0.0.1:8088', network: 'mainnet' }), /MUST use https/);
  assert.doesNotThrow(() => new SiriusDexClient({ apiBase: 'http://127.0.0.1:8088', network: 'mainnet', allowInsecureLocalhost: true }));
  assert.throws(() => new SiriusDexClient({ apiBase: 'https://user:pass@api.example.com', network: 'mainnet' }), /must not embed credentials/);

  const mainClient = new SiriusDexClient({
    apiBase: API_BASE,
    network: 'mainnet',
    usdtMosaicId: 'AABBCCDDEEFF0011',
    bnbMosaicId: '1122334455667788',
    fetchImpl: async () => jsonRes({}),
  });
  await assert.rejects(
    () => mainClient.announceDirectToSiriusNode('http://node.example.com:3000', { payload: 'AA', hash: 'A'.repeat(64) }),
    /MUST use https/
  );
  await assert.rejects(
    () => mainClient.announceDirectToSiriusNode('file:///etc/passwd', { payload: 'AA', hash: 'A'.repeat(64) }),
    /must use https:\/\/ or http:\/\//
  );

  // 9b. Testnet mosaic rejected on Mainnet; properly pinned Mainnet signs & deserializes cleanly
  const badMainnet = new SiriusDexClient({ apiBase: API_BASE, network: 'mainnet', usdtMosaicId: SIRIUS_NETWORKS.testnet2.usdtMosaicId });
  assert.throws(
    () =>
      badMainnet.verifyPlan(
        {
          networkType: 184,
          generationHash: SIRIUS_NETWORKS.mainnet.generationHash,
          maxFeeAtomic: '250000',
          transactions: [{ kind: 'ADD_EXCHANGE_OFFER', offers: [{ mosaicId: SIRIUS_NETWORKS.testnet2.usdtMosaicId, mosaicAmount: '250000', cost: '1000000000', type: 0, duration: '1000' }] }],
        },
        { intent: 'TRADE', pair: 'xpx_usdt', side: 'BUY', orderType: 'POST_ONLY', limitPrice: '0.00025', requestedBaseAtomic: '1000000000' }
      ),
    /forbidden Testnet\/native mosaicId/
  );

  const signedMain = mainClient.signPlan(
    TAKER_MAINNET,
    {
      networkType: 184,
      generationHash: SIRIUS_NETWORKS.mainnet.generationHash,
      maxFeeAtomic: '250000',
      transactions: [{ kind: 'EXCHANGE_OFFER', offers: [{ mosaicId: 'AABBCCDDEEFF0011', mosaicAmount: '250000', cost: '1000000000', type: 1, ownerPublicKey: MAKER_MAINNET.publicKey }] }],
    },
    { intent: 'TRADE', pair: 'xpx_usdt', side: 'BUY', orderType: 'LIMIT', limitPrice: '0.00025', requestedBaseAtomic: '1000000000' }
  );
  const decMain = TransactionMapping.createFromPayload(signedMain.payload);
  assert.equal(decMain.version.networkType, 184);
  assert.equal(decMain.offers[0].mosaicId.toHex().toUpperCase(), 'AABBCCDDEEFF0011');

  assert.throws(
    () =>
      mainClient.signPlan(
        TAKER_TESTNET,
        { networkType: 184, generationHash: SIRIUS_NETWORKS.mainnet.generationHash, maxFeeAtomic: '250000', transactions: [] },
        { intent: 'TRADE', pair: 'xpx_usdt', side: 'BUY', limitPrice: '0.00025', requestedBaseAtomic: '1000000000' }
      ),
    /Signer networkType/
  );
});

test('10. RC161-SDK-M-01: Invalid minConfirmations matrix rejects with ZERO fetches, Mainnet >=2 floor, and BigInt height safety', async () => {
  const txHash = 'C'.repeat(64);
  let fetchCalls = 0;
  const mainClient = new SiriusDexClient({
    apiBase: API_BASE,
    network: 'mainnet',
    siriusNodeUrls: ['https://n1.example.com', 'https://n2.example.com'],
    fetchImpl: async () => {
      fetchCalls += 1;
      throw new Error('FETCH MUST NOT RUN FOR INVALID minConfirmations');
    },
  });

  // 10a. Invalid threshold matrix on Mainnet (including NaN, Infinity, 0, -1, 1.5, 1, booleans, garbage, unsafe int) -> 0 fetches!
  const invalidMainnetThresholds = [
    NaN,
    Infinity,
    -Infinity,
    0,
    -1,
    1,
    '1',
    1.5,
    '1.5',
    '',
    '  ',
    '0',
    '0x2',
    '+2',
    '2abc',
    true,
    false,
    {},
    [],
    Number.MAX_SAFE_INTEGER + 1,
    100001,
    100001n,
  ];
  for (const bad of invalidMainnetThresholds) {
    assert.throws(() => parseMinConfirmationsStrict(bad, 'mainnet'), /Security refusal: minConfirmations/);
    await assert.rejects(
      () => mainClient.verifyConfirmationOnSiriusNodes(txHash, { minConfirmations: bad }),
      /Security refusal: minConfirmations/
    );
  }
  assert.equal(fetchCalls, 0, 'Zero network requests may run when minConfirmations is invalid');

  // 10b. Default Mainnet floor (2) & boundary: 1 conf -> UNKNOWN, 2 confs -> CONFIRMED; Testnet 2 allows 1
  assert.equal(parseMinConfirmationsStrict(undefined, 'mainnet'), 2n);
  assert.equal(parseMinConfirmationsStrict(undefined, 'testnet2'), 1n);
  assert.equal(parseMinConfirmationsStrict('3', 'mainnet'), 3n);

  let chainTip = 1000;
  const boundaryClient = new SiriusDexClient({
    apiBase: API_BASE,
    network: 'mainnet',
    siriusNodeUrls: ['https://n1.example.com', 'https://n2.example.com'],
    fetchImpl: async (u) => {
      const s = String(u);
      if (s.endsWith('/block/1')) return jsonRes({ meta: { generationHash: SIRIUS_NETWORKS.mainnet.generationHash } });
      if (s.endsWith('/chain/height')) return jsonRes({ height: [chainTip, 0] });
      return jsonRes({
        meta: { hash: txHash, height: [1000, 0] },
        transaction: { version: (184 << 24) | 1, signer: TAKER_MAINNET.publicKey },
      });
    },
  });
  const c1 = await boundaryClient.verifyConfirmationOnSiriusNodes(txHash);
  assert.equal(c1.status, 'UNKNOWN');
  assert.match(c1.reason, /INSUFFICIENT_CONFIRMATIONS \(1 < 2\)/);

  chainTip = 1001; // 2 confirmations (1001 - 1000 + 1)
  const c2 = await boundaryClient.verifyConfirmationOnSiriusNodes(txHash);
  assert.equal(c2.status, 'CONFIRMED');
  assert.equal(c2.verifiedOnChain, true);
  assert.equal(c2.confirmations, 2);
  assert.equal(c2.confirmationsStr, '2');
  assert.equal(c2.heightStr, '1000');

  // 10c. Unsafe > MAX_SAFE_INTEGER block height is rejected cleanly (never truncated via Number())
  const unsafeHeightClient = new SiriusDexClient({
    apiBase: API_BASE,
    network: 'mainnet',
    siriusNodeUrls: ['https://n1.example.com', 'https://n2.example.com'],
    fetchImpl: async (u) => {
      const s = String(u);
      if (s.endsWith('/block/1')) return jsonRes({ meta: { generationHash: SIRIUS_NETWORKS.mainnet.generationHash } });
      if (s.endsWith('/chain/height')) return jsonRes({ height: [0xffffffff, 0xffffffff] }); // MAX_UINT64 > MAX_SAFE_INTEGER!
      return jsonRes({
        meta: { hash: txHash, height: [0xfffffff0, 0xffffffff] },
        transaction: { version: (184 << 24) | 1, signer: TAKER_MAINNET.publicKey },
      });
    },
  });
  const unsafeRes = await unsafeHeightClient.verifyConfirmationOnSiriusNodes(txHash);
  assert.equal(unsafeRes.status, 'UNKNOWN');
  assert.equal(unsafeRes.verifiedOnChain, false);
  assert.equal(unsafeRes.reason, 'UNSAFE_BLOCK_HEIGHT');
});

test('11. RC161-SDK-M-02: Pre-sign confirm validation, onSigned durability, SiriusSubmissionError recovery identity & prepare/submit', async () => {
  // 11a. Invalid confirmOptions with waitForConfirm:true rejects BEFORE any fetch or signing callback!
  let preflightFetches = 0;
  let preflightSigns = 0;
  const spySigner = {
    address: TAKER_MAINNET.address,
    publicAccount: TAKER_MAINNET.publicAccount,
    publicKey: TAKER_MAINNET.publicKey,
    preV2Sign: () => {
      preflightSigns += 1;
      throw new Error('SIGNER MUST NOT RUN');
    },
  };
  const preflightMainClient = new SiriusDexClient({
    apiBase: API_BASE,
    network: 'mainnet',
    usdtMosaicId: 'AABBCCDDEEFF0011',
    fetchImpl: async () => {
      preflightFetches += 1;
      return jsonRes({ ok: true });
    },
  });
  await assert.rejects(
    () =>
      preflightMainClient.placeOrder(spySigner, {
        pair: 'xpx_usdt',
        side: 'buy',
        orderType: 'POST_ONLY',
        baseAmount: '100',
        limitPrice: '0.00025',
        waitForConfirm: true, // Missing >=2 siriusNodeUrls on Mainnet!
      }),
    /Mainnet waitForConfirmation requires >=2/
  );
  await assert.rejects(
    () =>
      preflightMainClient.placeOrder(spySigner, {
        pair: 'xpx_usdt',
        side: 'buy',
        orderType: 'POST_ONLY',
        baseAmount: '100',
        limitPrice: '0.00025',
        waitForConfirm: true,
        confirmOptions: { siriusNodeUrls: ['https://n1.example.com', 'https://n2.example.com'], minConfirmations: NaN },
      }),
    /Security refusal: minConfirmations/
  );
  assert.equal(preflightFetches, 0, 'Pre-flight confirm validation must fail before quote fetch');
  assert.equal(preflightSigns, 0, 'Pre-flight confirm validation must fail before signing');

  // 11b. Transport drop during announce preserves exact hash, signedTx, economics & submissionState='UNKNOWN'
  const makeQuotePlan = () =>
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
    ]);

  let announceMode = 'network_drop'; // 'network_drop' | 'http_400' | 'ok'
  const persisted = [];
  const recoveryClient = new SiriusDexClient({
    apiBase: API_BASE,
    network: 'testnet2',
    fetchImpl: async (url, init) => {
      if (url.endsWith('/api/l1-exchange/quote')) return jsonRes({ ok: true, txPlan: makeQuotePlan() });
      if (url.endsWith('/api/l1-exchange/cancel-plan')) {
        return jsonRes({
          ok: true,
          txPlan: makeTestnetPlan([{ kind: 'REMOVE_EXCHANGE_OFFER', offers: [{ mosaicId: SIRIUS_NETWORKS.testnet2.usdtMosaicId, offerType: 0 }] }]),
        });
      }
      if (url.endsWith('/api/l1-exchange/announce')) {
        if (announceMode === 'network_drop') throw new Error('ECONNRESET socket hang up');
        if (announceMode === 'http_400') {
          return jsonRes(
            { ok: false, code: 'INVALID_PAYLOAD', error: 'Invalid signed Catapult transaction hex payload' },
            400
          );
        }
        const body = JSON.parse(init.body);
        return jsonRes({ ok: true, hash: body.hash });
      }
      if (url.includes('/api/l1-exchange/tx-status')) {
        return jsonRes({ ok: true, hash: '0'.repeat(64), group: 'unconfirmed', stage: 'unconfirmed' });
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  let caughtDrop = null;
  try {
    await recoveryClient.makeOrder(TAKER_TESTNET, {
      pair: 'xpx_usdt',
      side: 'buy',
      baseAmount: '1000',
      limitPrice: '0.00025',
      onSigned: async (rec) => {
        persisted.push(rec);
      },
    });
  } catch (err) {
    caughtDrop = err;
  }
  assert.ok(caughtDrop instanceof SiriusSubmissionError, 'Transport interruption must throw SiriusSubmissionError');
  assert.equal(caughtDrop.phase, 'announce');
  assert.equal(caughtDrop.submissionState, 'UNKNOWN');
  assert.equal(persisted.length, 1, 'onSigned callback must run BEFORE announce attempt');
  assert.equal(caughtDrop.hash, persisted[0].hash, 'Error must carry exact pre-submit hash');
  assert.equal(caughtDrop.signedTx.payload, persisted[0].signedTx.payload, 'Error must carry exact signed payload for safe recovery');
  assert.equal(caughtDrop.economics.signedBaseAtomic, 1000000000n);

  // 11c. Deterministic HTTP 400 rejection -> submissionState='REJECTED' with identity preserved
  announceMode = 'http_400';
  let caughtReject = null;
  try {
    await recoveryClient.cancelOrder(TAKER_TESTNET, { pair: 'xpx_usdt', side: 'buy' });
  } catch (err) {
    caughtReject = err;
  }
  assert.ok(caughtReject instanceof SiriusSubmissionError);
  assert.equal(caughtReject.phase, 'announce');
  assert.equal(caughtReject.submissionState, 'REJECTED');
  assert.match(caughtReject.hash, /^[0-9A-F]{64}$/);
  assert.ok(caughtReject.signedTx.payload);

  // 11d. Accepted broadcast followed by confirmation timeout -> phase='confirm', submissionState='ACCEPTED_UNCONFIRMED'
  announceMode = 'ok';
  let caughtConfirm = null;
  try {
    await recoveryClient.makeOrder(TAKER_TESTNET, {
      pair: 'xpx_usdt',
      side: 'buy',
      baseAmount: '1000',
      limitPrice: '0.00025',
      waitForConfirm: true,
      confirmOptions: { timeoutMs: 25, pollIntervalMs: 5 },
    });
  } catch (err) {
    caughtConfirm = err;
  }
  assert.ok(caughtConfirm instanceof SiriusSubmissionError);
  assert.equal(caughtConfirm.phase, 'confirm');
  assert.equal(caughtConfirm.submissionState, 'ACCEPTED_UNCONFIRMED');
  assert.equal(caughtConfirm.broadcast.accepted, true);
  assert.equal(caughtConfirm.broadcast.finalized, false);
  assert.equal(caughtConfirm.hash, caughtConfirm.signedTx.hash);

  // 11e. Two-phase prepareOrder + idempotent submitSigned retry uses IDENTICAL signedTx without re-signing
  const prepared = await recoveryClient.prepareOrder(TAKER_TESTNET, {
    pair: 'xpx_usdt',
    side: 'buy',
    orderType: 'POST_ONLY',
    baseAmount: '1000',
    limitPrice: '0.00025',
  });
  announceMode = 'network_drop';
  await assert.rejects(
    () => recoveryClient.submitSigned(prepared.signedTx, { pair: 'xpx_usdt', economics: prepared.economics }),
    (e) => e instanceof SiriusSubmissionError && e.submissionState === 'UNKNOWN' && e.hash === prepared.hash
  );
  announceMode = 'ok';
  const retried = await recoveryClient.submitSigned(prepared.signedTx, { pair: 'xpx_usdt', economics: prepared.economics });
  assert.equal(retried.hash, prepared.hash, 'Idempotent retry submits the exact same signedTx hash');
  assert.equal(retried.broadcast.accepted, true);
});

test('12. RC161-SDK-L-01: Normalized getTxStatus contract (no fabricated hash, missing height/contradictory -> UNKNOWN) & quote split', async () => {
  const reqHash = 'D'.repeat(64);
  const wrongHash = 'E'.repeat(64);
  let nextApiResp = {};
  const client = new SiriusDexClient({
    apiBase: API_BASE,
    network: 'testnet2',
    fetchImpl: async () => jsonRes(nextApiResp),
  });

  // 12a. Status-only confirmed response WITHOUT hash -> UNKNOWN, reportedHash=null (never fabricated!)
  nextApiResp = { ok: true, group: 'confirmed', stage: 'confirmed', height: 5000 };
  const sNoHash = await client.getTxStatus(reqHash);
  assert.equal(sNoHash.status, 'UNKNOWN');
  assert.equal(sNoHash.reportedHash, null);
  assert.equal(sNoHash.requestedHash, reqHash);
  assert.equal(sNoHash.hashMatched, false);
  assert.equal(sNoHash.height, null);
  assert.equal(sNoHash.reason, 'MISSING_RESPONSE_HASH');
  assert.equal(sNoHash.trustModel, 'api_reported');
  assert.equal(sNoHash.verifiedOnChain, false);
  assert.deepEqual(sNoHash.rawResponse, nextApiResp);
  await assert.rejects(
    () => client.waitForApiReportedStatus(reqHash, { timeoutMs: 20, pollIntervalMs: 5 }),
    (e) => e.status === 'UNKNOWN'
  );

  // 12b. Mismatched hash -> UNKNOWN
  nextApiResp = { ok: true, hash: wrongHash, group: 'confirmed', stage: 'confirmed', height: 5000 };
  const sWrongHash = await client.getTxStatus(reqHash);
  assert.equal(sWrongHash.status, 'UNKNOWN');
  assert.equal(sWrongHash.reportedHash, wrongHash);
  assert.equal(sWrongHash.hashMatched, false);
  assert.equal(sWrongHash.reason, 'MISMATCHED_RESPONSE_HASH');

  // 12c. Confirmed with missing height -> UNKNOWN
  nextApiResp = { ok: true, hash: reqHash, group: 'confirmed', stage: 'confirmed' };
  const sNoHeight = await client.getTxStatus(reqHash);
  assert.equal(sNoHeight.status, 'UNKNOWN');
  assert.equal(sNoHeight.hashMatched, true);
  assert.equal(sNoHeight.height, null);
  assert.equal(sNoHeight.reason, 'MISSING_OR_INVALID_HEIGHT');

  // 12d. Contradictory group vs stage -> UNKNOWN
  nextApiResp = { ok: true, hash: reqHash, group: 'confirmed', stage: 'failed', height: 5000 };
  const sContra = await client.getTxStatus(reqHash);
  assert.equal(sContra.status, 'UNKNOWN');
  assert.equal(sContra.reason, 'CONTRADICTORY_API_STATUS');

  // 12e. Complete matching confirmed response -> API_REPORTED_CONFIRMED (still verifiedOnChain=false!)
  nextApiResp = { ok: true, hash: reqHash, group: 'confirmed', stage: 'confirmed', height: 5000 };
  const sOk = await client.getTxStatus(reqHash);
  assert.equal(sOk.status, 'API_REPORTED_CONFIRMED');
  assert.equal(sOk.hashMatched, true);
  assert.equal(sOk.reportedHash, reqHash);
  assert.equal(sOk.height, 5000);
  assert.equal(sOk.trustModel, 'api_reported');
  assert.equal(sOk.verifiedOnChain, false);

  // 12f. Separate sweepQuoteAtomic vs addQuoteAtomic exposed on mixed sweep+rest LIMIT plans
  const econ = client.verifyPlan(
    makeTestnetPlan([
      {
        kind: 'EXCHANGE_OFFER',
        offers: [{ mosaicId: SIRIUS_NETWORKS.testnet2.usdtMosaicId, mosaicAmount: '50000', cost: '200000000', type: 0, ownerPublicKey: MAKER_TESTNET.publicKey }],
      },
      {
        kind: 'ADD_EXCHANGE_OFFER',
        offers: [{ mosaicId: SIRIUS_NETWORKS.testnet2.usdtMosaicId, mosaicAmount: '200000', cost: '800000000', type: 1, duration: '57600' }],
      },
    ]),
    { intent: 'TRADE', pair: 'xpx_usdt', side: 'SELL', orderType: 'LIMIT', limitPrice: '0.00025', requestedBaseAtomic: '1000000000' },
    TAKER_TESTNET.publicKey
  );
  assert.equal(econ.sweepQuoteAtomic, 50000n);
  assert.equal(econ.addQuoteAtomic, 200000n);
  assert.equal(econ.signedQuoteAtomic, 250000n);
});

test('13. RC162-SDK-M-01/L-01/R-01: Strict Boolean opt-ins, immutable node override consistency, and conservative duplicate/retry classification', async () => {
  const txHash = 'C'.repeat(64);
  const badBools = ['false', 'true', '0', '1', '', 0, 1, null, {}, []];

  // 13a. RC162-SDK-M-01: parseStrictBoolean & every opt-in flag reject non-boolean values BEFORE any network call
  for (const bad of badBools) {
    assert.throws(() => parseStrictBoolean(bad, false, 'flag'), /strict boolean/);
  }
  assert.equal(parseStrictBoolean(undefined, false, 'flag'), false);
  assert.equal(parseStrictBoolean(undefined, true, 'flag'), true);
  assert.equal(parseStrictBoolean(false, true, 'flag'), false);
  assert.equal(parseStrictBoolean(true, false, 'flag'), true);

  let fetchCalls = 0;
  const noFetchMainnet = new SiriusDexClient({
    apiBase: API_BASE,
    network: 'mainnet',
    usdtMosaicId: 'AAAAAAAAAAAAAAAA',
    fetchImpl: async () => {
      fetchCalls += 1;
      throw new Error('Network must not be contacted on invalid boolean opt-ins');
    },
  });

  // Mainnet allowUnverifiedApiStatus MUST require literal boolean true (never "false", "1", 1, {}, etc.)
  for (const bad of badBools) {
    await assert.rejects(
      () => noFetchMainnet.waitForConfirmation(txHash, { allowUnverifiedApiStatus: bad }),
      /allowUnverifiedApiStatus must be a strict boolean/
    );
    await assert.rejects(
      () =>
        noFetchMainnet.placeOrder(TAKER_MAINNET, {
          pair: 'xpx_usdt',
          side: 'buy',
          orderType: 'POST_ONLY',
          baseAmount: '100',
          limitPrice: '0.00025',
          waitForConfirm: true,
          confirmOptions: { allowUnverifiedApiStatus: bad },
        }),
      /allowUnverifiedApiStatus must be a strict boolean/
    );
  }
  // Default Mainnet refusal preserved when allowUnverifiedApiStatus is false or omitted
  await assert.rejects(
    () => noFetchMainnet.waitForConfirmation(txHash, { allowUnverifiedApiStatus: false }),
    /Mainnet waitForConfirmation requires >=2 trusted distinct siriusNodeUrls/
  );
  // allowInsecureLocalhost, rounding flags, waitForConfirm, replaceExisting, confirmFatFinger all require strict booleans
  for (const bad of ['false', 'true', 1, 0, null, {}]) {
    assert.throws(
      () => new SiriusDexClient({ apiBase: 'http://127.0.0.1:8088', network: 'mainnet', allowInsecureLocalhost: bad }),
      /allowInsecureLocalhost must be a strict boolean/
    );
    await assert.rejects(
      () =>
        noFetchMainnet.prepareOrder(TAKER_MAINNET, {
          pair: 'xpx_usdt',
          side: 'buy',
          orderType: 'POST_ONLY',
          baseAmount: '100',
          limitPrice: '0.00025',
          allowOneAtomicUnitRounding: bad,
        }),
      /allowOneAtomicUnitRounding must be a strict boolean/
    );
    await assert.rejects(
      () =>
        noFetchMainnet.prepareOrder(TAKER_MAINNET, {
          pair: 'xpx_usdt',
          side: 'buy',
          orderType: 'POST_ONLY',
          baseAmount: '100',
          limitPrice: '0.00025',
          allowWholeXpxUiFeeRounding: bad,
        }),
      /allowWholeXpxUiFeeRounding must be a strict boolean/
    );
    await assert.rejects(
      () =>
        noFetchMainnet.placeOrder(TAKER_MAINNET, {
          pair: 'xpx_usdt',
          side: 'buy',
          orderType: 'POST_ONLY',
          baseAmount: '100',
          limitPrice: '0.00025',
          waitForConfirm: bad,
        }),
      /waitForConfirm must be a strict boolean/
    );
  }
  assert.equal(fetchCalls, 0, 'Zero network requests permitted on invalid boolean configuration');

  // 13b. RC162-SDK-L-01: Explicit empty/malformed siriusNodeUrls override rejected consistently in preflight & verification
  let nodeFetchCount = 0;
  const twoNodeMainnet = new SiriusDexClient({
    apiBase: API_BASE,
    network: 'mainnet',
    usdtMosaicId: 'AAAAAAAAAAAAAAAA',
    siriusNodeUrls: ['https://n1.example.com', 'https://n2.example.com'],
    fetchImpl: async (u) => {
      nodeFetchCount += 1;
      const s = String(u);
      if (s.endsWith('/block/1')) return jsonRes({ meta: { generationHash: SIRIUS_NETWORKS.mainnet.generationHash } });
      if (s.endsWith('/chain/height')) return jsonRes({ height: [2005, 0] });
      if (s.includes('/transactions/confirmed/')) {
        return jsonRes({
          meta: { hash: txHash, height: [2000, 0] },
          transaction: { version: (184 << 24) | 1, signer: TAKER_MAINNET.publicKey },
        });
      }
      throw new Error(`Unexpected URL: ${s}`);
    },
  });

  // Constructor rejects non-array or empty-string items
  assert.throws(
    () => new SiriusDexClient({ apiBase: API_BASE, network: 'mainnet', siriusNodeUrls: 'https://n1.example.com' }),
    /siriusNodeUrls must be an array/
  );
  assert.throws(
    () => new SiriusDexClient({ apiBase: API_BASE, network: 'mainnet', siriusNodeUrls: [''] }),
    /entries must be non-empty URL strings/
  );

  // Explicit empty [] override rejected identically by preflight, waitForConfirmation, verifyConfirmationOnSiriusNodes, and placeOrder
  assert.throws(
    () => twoNodeMainnet._validateConfirmationConfig({ siriusNodeUrls: [] }),
    /explicit siriusNodeUrls override cannot be empty/
  );
  await assert.rejects(
    () => twoNodeMainnet.waitForConfirmation(txHash, { siriusNodeUrls: [] }),
    /explicit siriusNodeUrls override cannot be empty/
  );
  await assert.rejects(
    () => twoNodeMainnet.verifyConfirmationOnSiriusNodes(txHash, { siriusNodeUrls: [] }),
    /explicit siriusNodeUrls override cannot be empty/
  );
  await assert.rejects(
    () =>
      twoNodeMainnet.placeOrder(TAKER_MAINNET, {
        pair: 'xpx_usdt',
        side: 'buy',
        orderType: 'POST_ONLY',
        baseAmount: '100',
        limitPrice: '0.00025',
        waitForConfirm: true,
        confirmOptions: { siriusNodeUrls: [] },
      }),
    /explicit siriusNodeUrls override cannot be empty/
  );
  // Malformed override types rejected identically in both preflight and verification
  for (const badNodes of ['https://n1.example.com', 123, {}, [''], [null]]) {
    assert.throws(() => twoNodeMainnet._validateConfirmationConfig({ siriusNodeUrls: badNodes }), /Security refusal/);
    await assert.rejects(
      () => twoNodeMainnet.verifyConfirmationOnSiriusNodes(txHash, { siriusNodeUrls: badNodes }),
      /Security refusal/
    );
  }
  assert.equal(nodeFetchCount, 0, 'Empty/malformed node overrides must fail before any network call');

  // Absent (undefined) and null BOTH inherit constructor nodes cleanly and produce identical frozen config
  const cfgUndefined = twoNodeMainnet._validateConfirmationConfig({ siriusNodeUrls: undefined });
  const cfgNull = twoNodeMainnet._validateConfirmationConfig({ siriusNodeUrls: null });
  assert.equal(Object.isFrozen(cfgUndefined), true);
  assert.equal(Object.isFrozen(cfgUndefined.nodes), true);
  assert.equal(cfgUndefined.mode, 'independent_sirius_nodes');
  assert.equal(cfgUndefined.nodes.length, 2);
  assert.deepEqual(cfgUndefined.nodes, cfgNull.nodes);
  const inheritedRes = await twoNodeMainnet.waitForConfirmation(txHash, { siriusNodeUrls: null, pollIntervalMs: 5 });
  assert.equal(inheritedRes.status, 'CONFIRMED');
  assert.equal(inheritedRes.verifiedOnChain, true);
  assert.equal(inheritedRes.agreeingNodes, 2);

  // 13c. RC162-SDK-R-01: Conservative retry classification (409 / duplicate / upstream / unspecified 4xx -> UNKNOWN)
  assert.equal(classifyBroadcastFailure({ status: 409, message: 'Conflict: Transaction already known' }), 'UNKNOWN');
  assert.equal(
    classifyBroadcastFailure({ status: 400, response: { error: 'Duplicate transaction already known in cache' } }),
    'UNKNOWN'
  );
  assert.equal(
    classifyBroadcastFailure({
      status: 400,
      response: { error: 'Failed to announce to Sirius nodes: HTTP 502 on https://node1.example' },
    }),
    'UNKNOWN'
  );
  assert.equal(classifyBroadcastFailure({ status: 400, response: { error: 'Malformed payload' } }), 'UNKNOWN');
  assert.equal(classifyBroadcastFailure({ status: 400, message: 'Bad Request' }), 'UNKNOWN');
  assert.equal(classifyBroadcastFailure({ status: 401, message: 'Unauthorized' }), 'UNKNOWN');
  assert.equal(classifyBroadcastFailure({ status: 403, message: 'Forbidden' }), 'UNKNOWN');
  assert.equal(classifyBroadcastFailure({ status: 404, message: 'Not Found' }), 'UNKNOWN');
  assert.equal(classifyBroadcastFailure({ status: 429, message: 'Too Many Requests' }), 'UNKNOWN');
  assert.equal(classifyBroadcastFailure({ status: 502, message: 'Bad Gateway' }), 'UNKNOWN');
  assert.equal(classifyBroadcastFailure(new Error('ECONNRESET')), 'UNKNOWN');

  // Documented pre-admission structural/signature rejections -> REJECTED
  assert.equal(
    classifyBroadcastFailure({
      status: 400,
      code: 'INVALID_PAYLOAD',
      response: { error: 'Invalid signed Catapult transaction hex payload' },
    }),
    'REJECTED'
  );
  assert.equal(
    classifyBroadcastFailure({
      status: 400,
      response: { error: 'Invalid Ed25519 signature on signed Catapult transaction payload' },
    }),
    'REJECTED'
  );
  assert.equal(
    classifyBroadcastFailure({
      status: 400,
      response: { error: 'Transaction hash mismatch: supplied A does not match payload hash B' },
    }),
    'REJECTED'
  );

  // 13d. End-to-end synthetic duplicate acknowledgment + delayed on-chain inclusion recovery with ZERO re-signing!
  let announceAttempt = 0;
  let confirmPoll = 0;
  const dupPlan = makeTestnetPlan([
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
  ]);

  let expectedHashForConfirm = '';
  const dupRecoveryClient = new SiriusDexClient({
    apiBase: API_BASE,
    network: 'testnet2',
    siriusNodeUrls: ['https://sirius-a.example.com'],
    fetchImpl: async (url) => {
      const s = String(url);
      if (s.endsWith('/api/l1-exchange/quote')) return jsonRes({ ok: true, txPlan: dupPlan });
      if (s.endsWith('/api/l1-exchange/announce')) {
        announceAttempt += 1;
        if (announceAttempt === 1) throw new Error('ECONNRESET after write');
        if (announceAttempt === 2) {
          return jsonRes({ ok: false, error: 'Transaction already known' }, 409);
        }
        return jsonRes({ ok: false, error: 'Duplicate transaction in mempool' }, 400);
      }
      if (s.endsWith('/block/1')) return jsonRes({ meta: { generationHash: SIRIUS_NETWORKS.testnet2.generationHash } });
      if (s.endsWith('/chain/height')) return jsonRes({ height: [9010, 0] });
      if (s.includes('/transactions/confirmed/')) {
        confirmPoll += 1;
        if (confirmPoll === 1) return jsonRes({ code: 'ResourceNotFound' }, 404); // Delayed inclusion!
        return jsonRes({
          meta: { hash: expectedHashForConfirm, height: [9009, 0] },
          transaction: { version: (168 << 24) | 1, signer: TAKER_TESTNET.publicKey },
        });
      }
      throw new Error(`Unexpected URL: ${s}`);
    },
  });

  // Sign ONCE
  const preparedOnce = await dupRecoveryClient.prepareOrder(TAKER_TESTNET, {
    pair: 'xpx_usdt',
    side: 'buy',
    orderType: 'POST_ONLY',
    baseAmount: '1000',
    limitPrice: '0.00025',
  });
  expectedHashForConfirm = preparedOnce.hash;

  // Attempt 1: transport drop -> UNKNOWN with original identity
  await assert.rejects(
    () => dupRecoveryClient.submitSigned(preparedOnce.signedTx, { pair: 'xpx_usdt', economics: preparedOnce.economics }),
    (e) =>
      e instanceof SiriusSubmissionError &&
      e.submissionState === 'UNKNOWN' &&
      e.hash === preparedOnce.hash &&
      e.signedTx.payload === preparedOnce.signedTx.payload
  );

  // Attempt 2: HTTP 409 duplicate ack -> STILL UNKNOWN (never misclassified as REJECTED!)
  await assert.rejects(
    () => dupRecoveryClient.submitSigned(preparedOnce.signedTx, { pair: 'xpx_usdt', economics: preparedOnce.economics }),
    (e) =>
      e instanceof SiriusSubmissionError &&
      e.submissionState === 'UNKNOWN' &&
      e.status === 409 &&
      e.hash === preparedOnce.hash
  );

  // Attempt 3: HTTP 400 duplicate mempool error -> STILL UNKNOWN (never misclassified as REJECTED!)
  await assert.rejects(
    () => dupRecoveryClient.submitSigned(preparedOnce.signedTx, { pair: 'xpx_usdt', economics: preparedOnce.economics }),
    (e) =>
      e instanceof SiriusSubmissionError &&
      e.submissionState === 'UNKNOWN' &&
      e.status === 400 &&
      e.hash === preparedOnce.hash
  );

  // Caller reconciles original hash on independent Sirius node (delayed inclusion -> CONFIRMED on 2nd poll) with ZERO re-signing!
  const firstCheck = await dupRecoveryClient.verifyConfirmationOnSiriusNodes(preparedOnce.hash, {
    expectedSignerPublicKey: TAKER_TESTNET.publicKey,
  });
  assert.equal(firstCheck.status, 'UNKNOWN');
  const delayedConfirmed = await dupRecoveryClient.waitForConfirmation(preparedOnce.hash, {
    expectedSignerPublicKey: TAKER_TESTNET.publicKey,
    timeoutMs: 200,
    pollIntervalMs: 5,
  });
  assert.equal(delayedConfirmed.status, 'CONFIRMED');
  assert.equal(delayedConfirmed.verifiedOnChain, true);
  assert.equal(delayedConfirmed.hash, preparedOnce.hash);
  assert.equal(confirmPoll, 2);
});
