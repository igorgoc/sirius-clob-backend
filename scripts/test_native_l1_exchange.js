/**
 * Comprehensive Unit & Hardening Test Suite for Native Sirius L1 Exchange Mode
 * (catapult.plugins.exchange — 100% Non-Custodial Direct Main Wallet Trading)
 */
'use strict';

const assert = require('assert');
const l1 = require('../dashboard/native_l1_exchange');

let passed = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`  ✅ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ❌ ${name}:`, err.message);
    process.exit(1);
  }
}

async function testAsync(name, fn) {
  try {
    await fn();
    console.log(`  ✅ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ❌ ${name}:`, err.message);
    process.exit(1);
  }
}

(async () => {
  console.log('\n⚡ Running Native Sirius L1 Exchange (catapult.plugins.exchange) Test Suite...\n');

  const pairCfg = l1.getPairConfig('xpx_usdt');
  const MAKER_A = 'A'.repeat(64);
  const MAKER_B = 'B'.repeat(64);
  const MAKER_C = 'C'.repeat(64);
  const TAKER   = 'D'.repeat(64);

  test('1. Exact Catapult C++ SellOffer::cost (ceil) & BuyOffer::cost (floor) + 64-bit large orders (> 2,147 XPX)', () => {
    // Fractional rounding checks matching ExchangeEntry.cpp
    assert.strictEqual(l1.computeSellOfferCost(10_000_001n, 50_000n, 25_000n), 5_000_001n); // ceil(5000000.5)
    assert.strictEqual(l1.computeBuyOfferCost(10_000_001n, 50_000n, 25_000n), 5_000_000n);  // floor(5000000.5)
    // Large 10,000,000 XPX order (would overflow 32-bit int in exchange_sda!)
    const bigCost = 10_000_000_000_000n; // 10,000,000 XPX
    const bigAmt  = 50_000_000_000n;     // 50,000 USDT
    assert.strictEqual(l1.computeSellOfferCost(bigCost, bigAmt, 25_000_000_000n), 5_000_000_000_000n);
    assert.strictEqual(l1.computeBuyOfferCost(bigCost, bigAmt, 25_000_000_000n), 5_000_000_000_000n);
  });

  test('2. normalizeRawL1Offer filters expired & zero offers and preserves exact Bid/Ask orientation', () => {
    const height = 9_500_000;
    const validBidDto = {
      owner: MAKER_A,
      amount: [50_000, 0],         // 0.05 USDT
      initialAmount: [50_000, 0],
      initialCost: [10_000_000, 0], // 10 XPX -> 0.005 USDT/XPX
      deadline: [height + 100, 0],
    };
    const expiredDto = { ...validBidDto, deadline: [height, 0] };
    const zeroDto = { ...validBidDto, amount: [0, 0] };

    const norm = l1.normalizeRawL1Offer(validBidDto, l1.EXCHANGE_OFFER_TYPE.SELL_OFFER, pairCfg, height);
    assert.ok(norm);
    assert.strictEqual(norm.dexSide, 'BUY');
    assert.strictEqual(norm.remainingXpxAtomic, '10000000');
    assert.ok(Math.abs(norm.priceQuotePerXpx - 0.005) < 1e-12);
    assert.strictEqual(norm.blocksRemaining, 100);
    assert.strictEqual(l1.normalizeRawL1Offer(expiredDto, 0, pairCfg, height), null);
    assert.strictEqual(l1.normalizeRawL1Offer(zeroDto, 0, pairCfg, height), null);
  });

  // Build synthetic book with 3 Asks & 3 Bids at distinct prices
  const height = 9_500_000;
  const makeAsk = (owner, xpxAtomic, usdtAtomic) =>
    l1.normalizeRawL1Offer(
      {
        owner,
        amount: [Number(usdtAtomic), 0],
        initialAmount: [Number(usdtAtomic), 0],
        initialCost: [Number(xpxAtomic), 0],
        deadline: [height + 1000, 0],
      },
      l1.EXCHANGE_OFFER_TYPE.BUY_OFFER,
      pairCfg,
      height
    );
  const makeBid = (owner, xpxAtomic, usdtAtomic) =>
    l1.normalizeRawL1Offer(
      {
        owner,
        amount: [Number(usdtAtomic), 0],
        initialAmount: [Number(usdtAtomic), 0],
        initialCost: [Number(xpxAtomic), 0],
        deadline: [height + 1000, 0],
      },
      l1.EXCHANGE_OFFER_TYPE.SELL_OFFER,
      pairCfg,
      height
    );

  // Asks (want to SELL XPX): A @ $0.0050 (10 XPX), B @ $0.0055 (20 XPX), C @ $0.0060 (30 XPX)
  const asks = [
    makeAsk(MAKER_C, 30_000_000, 180_000),
    makeAsk(MAKER_A, 10_000_000, 50_000),
    makeAsk(MAKER_B, 20_000_000, 110_000),
  ];
  // Bids (want to BUY XPX): A @ $0.0048 (10 XPX), B @ $0.0045 (20 XPX), TAKER @ $0.0049 (15 XPX - self!)
  const bids = [
    makeBid(MAKER_B, 20_000_000, 90_000),
    makeBid(MAKER_A, 10_000_000, 48_000),
    makeBid(TAKER,   15_000_000, 73_500),
  ];
  const depth = l1.aggregateOffersToDepth(bids, asks, pairCfg, height);

  test('3. aggregateOffersToDepth sorts Bids descending & Asks ascending', () => {
    assert.strictEqual(depth.raw_asks[0].owner, MAKER_A);
    assert.strictEqual(depth.raw_asks[1].owner, MAKER_B);
    assert.strictEqual(depth.raw_asks[2].owner, MAKER_C);
    assert.strictEqual(depth.raw_bids[0].owner, TAKER);
    assert.strictEqual(depth.raw_bids[1].owner, MAKER_A);
    assert.strictEqual(depth.raw_bids[2].owner, MAKER_B);
    assert.ok(depth.best_ask_float > depth.best_bid_float);
  });

  test('4. MARKET BUY sweeps multiple makers at different prices (full Maker A + 50% partial Maker B)', () => {
    const plan = l1.computeSweepPlan({
      depthSnapshot: depth,
      pairCfg,
      side: 'BUY',
      orderType: 'MARKET',
      baseAmountAtomic: 20_000_000n, // Buy 20 XPX -> 10 from A + 10 from B
      takerPublicKey: TAKER,
    });
    assert.strictEqual(plan.ok, true);
    assert.strictEqual(plan.legs.length, 2);
    assert.strictEqual(plan.legs[0].makerPublicKey, MAKER_A);
    assert.strictEqual(plan.legs[0].costXpxAtomic, '10000000');
    assert.strictEqual(plan.legs[0].mosaicAmountAtomic, '50000');
    assert.strictEqual(plan.legs[0].isFullMakerFill, true);
    assert.strictEqual(plan.legs[1].makerPublicKey, MAKER_B);
    assert.strictEqual(plan.legs[1].costXpxAtomic, '10000000');
    assert.strictEqual(plan.legs[1].mosaicAmountAtomic, '55000');
    assert.strictEqual(plan.legs[1].isFullMakerFill, false);
    assert.strictEqual(plan.summary.sweepBaseAtomic, '20000000');
    assert.strictEqual(plan.summary.sweepQuoteAtomic, '105000');
    assert.strictEqual(plan.txPlan.bundleType, 'EXCHANGE_OFFER');
  });

  test('5. Crossing LIMIT BUY sweeps Maker A and bundles AddExchangeOffer remainder in AGGREGATE_COMPLETE', () => {
    const plan = l1.computeSweepPlan({
      depthSnapshot: depth,
      pairCfg,
      side: 'BUY',
      orderType: 'LIMIT',
      baseAmountAtomic: 25_000_000n, // 25 XPX @ max $0.0052 -> sweeps Maker A (10 XPX @ $0.0050), posts 15 XPX @ $0.0052
      limitPriceFloat: 0.0052,
      takerPublicKey: TAKER,
    });
    assert.strictEqual(plan.ok, true);
    assert.strictEqual(plan.legs.length, 1);
    assert.strictEqual(plan.legs[0].makerPublicKey, MAKER_A);
    assert.strictEqual(plan.summary.remainderBaseAtomic, '15000000');
    assert.strictEqual(plan.summary.willPostRemainder, true);
    assert.strictEqual(plan.txPlan.bundleType, 'AGGREGATE_COMPLETE');
    assert.strictEqual(plan.txPlan.transactions.length, 2);
    assert.strictEqual(plan.txPlan.transactions[0].kind, 'EXCHANGE_OFFER');
    assert.strictEqual(plan.txPlan.transactions[1].kind, 'ADD_EXCHANGE_OFFER');
    assert.strictEqual(plan.txPlan.transactions[1].offers[0].type, l1.EXCHANGE_OFFER_TYPE.SELL_OFFER);
  });

  test('6. Self-Trade Prevention (STP) skips taker own Bid when SELLING XPX', () => {
    const plan = l1.computeSweepPlan({
      depthSnapshot: depth,
      pairCfg,
      side: 'SELL',
      orderType: 'MARKET',
      baseAmountAtomic: 10_000_000n,
      takerPublicKey: TAKER, // TAKER owns the top $0.0049 bid!
    });
    assert.strictEqual(plan.ok, true);
    assert.strictEqual(plan.legs.length, 1);
    assert.strictEqual(plan.legs[0].makerPublicKey, MAKER_A); // Skipped TAKER, matched MAKER_A!
    assert.ok(plan.warnings.some((w) => w.includes('Self-Trade Prevention')));
  });

  test('7. POST_ONLY rejects crossing order and accepts non-crossing order', () => {
    const crossed = l1.computeSweepPlan({
      depthSnapshot: depth,
      pairCfg,
      side: 'BUY',
      orderType: 'POST_ONLY',
      baseAmountAtomic: 10_000_000n,
      limitPriceFloat: 0.0050,
      takerPublicKey: TAKER,
    });
    assert.strictEqual(crossed.ok, false);
    assert.strictEqual(crossed.code, 'POST_ONLY_WOULD_CROSS');

    const resting = l1.computeSweepPlan({
      depthSnapshot: depth,
      pairCfg,
      side: 'BUY',
      orderType: 'POST_ONLY',
      baseAmountAtomic: 10_000_000n,
      limitPriceFloat: 0.0047,
      takerPublicKey: TAKER,
    });
    assert.strictEqual(resting.ok, true);
    assert.strictEqual(resting.legs.length, 0);
    assert.strictEqual(resting.txPlan.bundleType, 'ADD_EXCHANGE_OFFER');
  });

  test('8. Existing offer collision guard blocks duplicate AddExchangeOffer before wasting L1 gas', () => {
    const conflict = l1.computeSweepPlan({
      depthSnapshot: depth,
      pairCfg,
      side: 'BUY',
      orderType: 'LIMIT',
      baseAmountAtomic: 10_000_000n,
      limitPriceFloat: 0.0047,
      takerPublicKey: TAKER,
      takerHasExistingOfferOnSide: true,
    });
    assert.strictEqual(conflict.ok, false);
    assert.strictEqual(conflict.existingOfferConflict, true);
    assert.strictEqual(conflict.txPlan.transactions.length, 0);
  });

  test('9. Transparent UI fee embeds TRANSFER_UI_FEE inside AGGREGATE_COMPLETE when uiFeeBps > 0', () => {
    const plan = l1.computeSweepPlan({
      depthSnapshot: depth,
      pairCfg,
      side: 'BUY',
      orderType: 'MARKET',
      baseAmountAtomic: 10_000_000n,
      takerPublicKey: TAKER,
      uiFeeBps: 15, // 0.15%
      feeCollectorAddress: 'VC6KLHP44DWYCD76TRTWTESAVVPC64SNPB7ADL57',
    });
    assert.strictEqual(plan.ok, true);
    assert.strictEqual(plan.txPlan.bundleType, 'AGGREGATE_COMPLETE');
    assert.strictEqual(plan.txPlan.transactions.length, 2);
    assert.strictEqual(plan.txPlan.transactions[1].kind, 'TRANSFER_UI_FEE');
    assert.strictEqual(plan.txPlan.transactions[1].amountAtomic, '15000'); // 0.15% of 10_000_000
  });

  test('10. Candles & 24h Ticker computed cleanly from L1 trade history', () => {
    const now = Date.now();
    const trades = [
      { price: 0.0052, baseAmount: 20, quoteAmount: 0.104, timestamp: now - 10_000 },
      { price: 0.0050, baseAmount: 10, quoteAmount: 0.050, timestamp: now - 70_000 },
    ];
    const candles = l1.buildCandlesFromTrades(trades, 60, 50);
    assert.ok(candles.length >= 1);
    const ticker = l1.computeTicker24h(depth, trades);
    assert.strictEqual(ticker.lastPrice, 0.0052);
    assert.strictEqual(ticker.high24h, 0.0052);
    assert.strictEqual(ticker.low24h, 0.0050);
    assert.strictEqual(ticker.volumeBase24h, 30);
    assert.strictEqual(ticker.tradeCount24h, 2);
  });

  await testAsync('11. Fail-closed validation rejects malformed signed payloads & bad tx hashes', async () => {
    await assert.rejects(
      () => l1.announceSignedL1Payload({ payload: 'not-hex!!' }),
      /Invalid signed Catapult transaction hex payload/
    );
    await assert.rejects(
      () => l1.announceSignedL1Payload({ payload: 'AA'.repeat(100), hash: 'short' }),
      /Invalid transaction hash format/
    );
    await assert.rejects(
      () => l1.getL1TransactionStatus('bad-hash'),
      /Invalid 64-hex transaction hash/
    );
  });

  test('12. decodeSignedExchangePayload accurately decodes bundled AggregateComplete [Remove, Exchange, Add]', () => {
    const sdk = require('tsjs-xpx-chain-sdk');
    const acc = sdk.Account.generateNewAccount(sdk.NetworkType.TEST_NET);
    const makerPub = sdk.PublicAccount.createFromPublicKey(MAKER_A, sdk.NetworkType.TEST_NET);
    const gen = '56D112C98F7A7E34D1AEDC4BD01BC06CA2276DD546A93E36690B785E82439CA9';
    const rem = sdk.RemoveExchangeOfferTransaction.create(
      sdk.Deadline.create(),
      [new sdk.RemoveExchangeOffer(new sdk.MosaicId(pairCfg.quoteMosaicId), sdk.ExchangeOfferType.BUY_OFFER)],
      sdk.NetworkType.TEST_NET
    );
    const ex = sdk.ExchangeOfferTransaction.create(
      sdk.Deadline.create(),
      [new sdk.ExchangeOffer(new sdk.MosaicId(pairCfg.quoteMosaicId), sdk.UInt64.fromUint(50_000), sdk.UInt64.fromUint(10_000_000), sdk.ExchangeOfferType.BUY_OFFER, makerPub)],
      sdk.NetworkType.TEST_NET
    );
    const add = sdk.AddExchangeOfferTransaction.create(
      sdk.Deadline.create(),
      [new sdk.AddExchangeOffer(new sdk.MosaicId(pairCfg.quoteMosaicId), sdk.UInt64.fromUint(78_000), sdk.UInt64.fromUint(15_000_000), sdk.ExchangeOfferType.SELL_OFFER, sdk.UInt64.fromUint(500))],
      sdk.NetworkType.TEST_NET
    );
    const agg = sdk.AggregateTransaction.createCompleteV1(
      sdk.Deadline.create(),
      [rem.toAggregateV1(acc.publicAccount), ex.toAggregateV1(acc.publicAccount), add.toAggregateV1(acc.publicAccount)],
      sdk.NetworkType.TEST_NET,
      [],
      sdk.UInt64.fromUint(200_000)
    );
    const signed = acc.sign(agg, gen);
    const actions = l1.decodeSignedExchangePayload(signed.payload, signed.hash);
    assert.strictEqual(actions.length, 3);
    assert.strictEqual(actions[0].kind, 'REMOVE');
    assert.strictEqual(actions[0].ownerPublicKey, acc.publicKey.toUpperCase());
    assert.strictEqual(actions[1].kind, 'RESERVE');
    assert.strictEqual(actions[1].ownerPublicKey, MAKER_A);
    assert.strictEqual(actions[1].mosaicAmountAtomic, '50000');
    assert.strictEqual(actions[2].kind, 'ADD');
    assert.strictEqual(actions[2].ownerPublicKey, acc.publicKey.toUpperCase());
    assert.strictEqual(actions[2].costXpxAtomic, '15000000');
  });

  test('13. Anti-Collision Mempool Reservation prevents 2 concurrent takers hitting the same top maker', () => {
    l1.clearAllMempoolTxs();
    // Taker 1 claims 100% of Maker A (10 XPX @ $0.0050, 50_000 micro-USDT) in mempool
    l1.registerPendingMempoolTx({
      txHash: '1'.repeat(64),
      pair: 'xpx_usdt',
      actionsOverride: [
        {
          kind: 'RESERVE',
          ownerPublicKey: MAKER_A,
          mosaicId: pairCfg.quoteMosaicId,
          catapultType: l1.EXCHANGE_OFFER_TYPE.BUY_OFFER,
          mosaicAmountAtomic: '50000',
          costXpxAtomic: '10000000',
        },
      ],
    });
    const overlaid = l1.applyMempoolOverlayToDepth(depth, pairCfg);
    assert.strictEqual(overlaid.mempool_pending_txs, 1);
    assert.strictEqual(overlaid.mempool_reserved_offers, 1);
    // Maker A is fully reserved, so top Ask is now Maker B ($0.0055)!
    assert.strictEqual(overlaid.raw_asks[0].owner, MAKER_B);

    // Taker 2 submits MARKET BUY 10 XPX right after Taker 1 -> automatically routed to Maker B (ZERO collision!)
    const taker2Plan = l1.computeSweepPlan({
      depthSnapshot: overlaid,
      pairCfg,
      side: 'BUY',
      orderType: 'MARKET',
      baseAmountAtomic: 10_000_000n,
      takerPublicKey: TAKER,
    });
    assert.strictEqual(taker2Plan.ok, true);
    assert.strictEqual(taker2Plan.legs.length, 1);
    assert.strictEqual(taker2Plan.legs[0].makerPublicKey, MAKER_B);
    l1.clearPendingMempoolTx('1'.repeat(64));
  });

  test('14. Optimistic Mempool ADD appears immediately for UI (pending_count=1) but is NEVER matched prematurely by router', () => {
    l1.clearAllMempoolTxs();
    const NEW_MAKER = 'E'.repeat(64);
    // Optimistic Ask @ $0.0049 (cheaper than Maker A's $0.0050!)
    l1.registerPendingMempoolTx({
      txHash: '2'.repeat(64),
      pair: 'xpx_usdt',
      actionsOverride: [
        {
          kind: 'ADD',
          ownerPublicKey: NEW_MAKER,
          mosaicId: pairCfg.quoteMosaicId,
          catapultType: l1.EXCHANGE_OFFER_TYPE.BUY_OFFER,
          mosaicAmountAtomic: '49000',
          costXpxAtomic: '10000000',
          durationBlocks: 500,
        },
      ],
    });
    const overlaid = l1.applyMempoolOverlayToDepth(depth, pairCfg);
    // Visible immediately on UI depth ladder with pending_count = 1!
    assert.strictEqual(overlaid.asks[0].pending_count, 1);
    assert.ok(Math.abs(overlaid.asks[0].price_float - 0.0049) < 1e-9);
    // Router MUST skip unconfirmed pending ADD and match confirmed Maker A ($0.0050) instead!
    const safePlan = l1.computeSweepPlan({
      depthSnapshot: overlaid,
      pairCfg,
      side: 'BUY',
      orderType: 'MARKET',
      baseAmountAtomic: 10_000_000n,
      takerPublicKey: TAKER,
    });
    assert.strictEqual(safePlan.ok, true);
    assert.strictEqual(safePlan.legs[0].makerPublicKey, MAKER_A);
    l1.clearAllMempoolTxs();
  });

  test('15. 1-Click Atomic Replace (replaceExisting=true) bundles [REMOVE, (SWEEP), ADD] in ONE AGGREGATE_COMPLETE', () => {
    // Case A: Non-crossing replace -> [REMOVE_EXCHANGE_OFFER, ADD_EXCHANGE_OFFER]
    const repRest = l1.computeSweepPlan({
      depthSnapshot: depth,
      pairCfg,
      side: 'BUY',
      orderType: 'LIMIT',
      baseAmountAtomic: 12_000_000n,
      limitPriceFloat: 0.0047,
      takerPublicKey: TAKER,
      takerHasExistingOfferOnSide: true,
      existingOfferOnSide: { catapultType: l1.EXCHANGE_OFFER_TYPE.SELL_OFFER },
      replaceExisting: true,
    });
    assert.strictEqual(repRest.ok, true);
    assert.strictEqual(repRest.summary.willReplaceExisting, true);
    assert.strictEqual(repRest.txPlan.bundleType, 'AGGREGATE_COMPLETE');
    assert.strictEqual(repRest.txPlan.transactions.length, 2);
    assert.strictEqual(repRest.txPlan.transactions[0].kind, 'REMOVE_EXCHANGE_OFFER');
    assert.strictEqual(repRest.txPlan.transactions[1].kind, 'ADD_EXCHANGE_OFFER');

    // Case B: Crossing replace -> [REMOVE_EXCHANGE_OFFER, EXCHANGE_OFFER, ADD_EXCHANGE_OFFER]
    const repCross = l1.computeSweepPlan({
      depthSnapshot: depth,
      pairCfg,
      side: 'BUY',
      orderType: 'LIMIT',
      baseAmountAtomic: 25_000_000n,
      limitPriceFloat: 0.0052,
      takerPublicKey: TAKER,
      takerHasExistingOfferOnSide: true,
      existingOfferOnSide: { catapultType: l1.EXCHANGE_OFFER_TYPE.SELL_OFFER },
      replaceExisting: true,
    });
    assert.strictEqual(repCross.ok, true);
    assert.strictEqual(repCross.summary.willReplaceExisting, true);
    assert.strictEqual(repCross.txPlan.bundleType, 'AGGREGATE_COMPLETE');
    assert.strictEqual(repCross.txPlan.transactions.length, 3);
    assert.strictEqual(repCross.txPlan.transactions[0].kind, 'REMOVE_EXCHANGE_OFFER');
    assert.strictEqual(repCross.txPlan.transactions[1].kind, 'EXCHANGE_OFFER');
    assert.strictEqual(repCross.txPlan.transactions[2].kind, 'ADD_EXCHANGE_OFFER');
  });

  console.log(`\n🎉 Native Sirius L1 Exchange Suite: ${passed} tests passed.\n`);
})();
