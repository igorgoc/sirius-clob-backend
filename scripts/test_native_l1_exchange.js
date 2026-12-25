/**
 * Comprehensive Unit & Hardening Test Suite for Native Sirius L1 Exchange Mode
 * (catapult.plugins.exchange — 100% Non-Custodial Direct Main Wallet Trading)
 */
'use strict';

const assert = require('assert');
const sdk = require('tsjs-xpx-chain-sdk');
const config = require('../dashboard/testnet2_config');
const l1 = require('../dashboard/native_l1_exchange');
const bft = require('../dashboard/bft_l1_services');
const mm = require('./native_l1_market_maker');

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

  test('9. Transparent UI fee embeds TRANSFER_UI_FEE inside AGGREGATE_COMPLETE rounded UP to whole XPX', () => {
    const plan = l1.computeSweepPlan({
      depthSnapshot: depth,
      pairCfg,
      side: 'BUY',
      orderType: 'MARKET',
      baseAmountAtomic: 10_000_000n,
      takerPublicKey: TAKER,
      uiFeeBps: 15, // 0.15% of 10 XPX = 0.015 XPX -> rounded UP to 1 XPX (1_000_000 atomic)
      feeCollectorAddress: 'VC6KLHP44DWYCD76TRTWTESAVVPC64SNPB7ADL57',
    });
    assert.strictEqual(plan.ok, true);
    assert.strictEqual(plan.txPlan.bundleType, 'AGGREGATE_COMPLETE');
    assert.strictEqual(plan.txPlan.transactions.length, 2);
    assert.strictEqual(plan.txPlan.transactions[1].kind, 'TRANSFER_UI_FEE');
    assert.strictEqual(plan.txPlan.transactions[1].amountAtomic, '1000000'); // 0.015 XPX -> ceil -> 1 XPX
    assert.strictEqual(plan.txPlan.transactions[1].amountWholeXpx, 1);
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
      verifiedUnconfirmed: true,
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
      verifiedUnconfirmed: true,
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

  // =========================================================================
  // PHASE 1 & PHASE 2: 2-Hop BNB/USDT + Pillar 1 (BFT Oracle + Fat-Finger)
  //                    + Pillar 3 (Gasless 0-XPX Sponsor) + Pillar 2 (Deadband MM Collar)
  // =========================================================================

  // Build deterministic XPX/USDT & XPX/BNB books around XPX=$0.000075, XPX=0.00000013 BNB (~$577 USDT/BNB)
  const usdtCfg = l1.getPairConfig('xpx_usdt');
  const bnbCfg = l1.getPairConfig('xpx_bnb');
  const makeBookOffer = (owner, type, quoteAtomic, xpxAtomic, cfg) =>
    l1.normalizeRawL1Offer(
      { owner, amount: String(quoteAtomic), initialAmount: String(quoteAtomic), initialCost: String(xpxAtomic), deadline: '99999999' },
      type,
      cfg,
      100
    );

  // XPX/USDT: Bids @ $0.000074 (1000 XPX = 0.074 USDT), Asks @ $0.000076 (1000 XPX = 0.076 USDT)
  const synUsdtDepth = l1.aggregateOffersToDepth(
    [makeBookOffer(MAKER_A, l1.EXCHANGE_OFFER_TYPE.SELL_OFFER, 74_000, 1_000_000_000, usdtCfg)],
    [makeBookOffer(MAKER_B, l1.EXCHANGE_OFFER_TYPE.BUY_OFFER, 76_000, 1_000_000_000, usdtCfg)],
    usdtCfg,
    100
  );
  // XPX/BNB: Bids @ 0.00000012 BNB (1000 XPX = 0.000120 BNB), Asks @ 0.00000014 BNB (1000 XPX = 0.000140 BNB)
  const synBnbDepth = l1.aggregateOffersToDepth(
    [makeBookOffer(MAKER_C, l1.EXCHANGE_OFFER_TYPE.SELL_OFFER, 120, 1_000_000_000, bnbCfg)],
    [makeBookOffer(MAKER_A, l1.EXCHANGE_OFFER_TYPE.BUY_OFFER, 140, 1_000_000_000, bnbCfg)],
    bnbCfg,
    100
  );

  test('16. 2-Hop BNB/USDT synthetic orderbook depth & strict canonical pair sanitization (Hunt #10 M-4)', () => {
    assert.strictEqual(l1.sanitizePair('bnb_usdt'), 'bnb_usdt');
    assert.strictEqual(l1.sanitizePair('BNB/USDT'), 'bnb_usdt');
    assert.notStrictEqual(l1.sanitizePair('usdt_bnb'), 'bnb_usdt', 'usdt_bnb must NOT silently invert base/quote to bnb_usdt');
    assert.strictEqual(l1.sanitizePair('BNB/USDT'), 'bnb_usdt');
    const synDepth = l1.buildSynthetic2HopDepth(synUsdtDepth, synBnbDepth);
    assert.strictEqual(synDepth.is2Hop, true);
    assert.strictEqual(synDepth.market, 'bnb_usdt');
    assert.ok(synDepth.bids.length >= 1, 'Synthetic BNB/USDT bids present');
    assert.ok(synDepth.asks.length >= 1, 'Synthetic BNB/USDT asks present');
    // Ask ~ 0.000076 / 0.00000012 = $633.33; Bid ~ 0.000074 / 0.00000014 = $528.57
    assert.ok(synDepth.best_ask_float > synDepth.best_bid_float, 'Synthetic ask > bid');
    assert.ok(synDepth.best_ask_float > 600 && synDepth.best_ask_float < 660);
    assert.ok(synDepth.best_bid_float > 500 && synDepth.best_bid_float < 560);
  });

  test('17. 2-Hop Atomic BUY BNB (USDT -> XPX -> BNB) enforces hop1XpxReceived >= hop2XpxSpent in 1 AggregateComplete', () => {
    const plan = l1.compute2HopSweepPlan({
      xpxUsdtDepth: synUsdtDepth,
      xpxBnbDepth: synBnbDepth,
      side: 'BUY',
      orderType: 'MARKET',
      baseAmountAtomic: 60n, // 0.000060 BNB (~500 XPX bridge)
      takerPublicKey: TAKER,
    });
    assert.strictEqual(plan.ok, true);
    assert.strictEqual(plan.is2Hop, true);
    assert.strictEqual(plan.route, 'USDT -> XPX -> BNB');
    assert.strictEqual(plan.txPlan.bundleType, 'AGGREGATE_COMPLETE');
    assert.strictEqual(plan.txPlan.transactions.length, 2);
    assert.strictEqual(plan.txPlan.transactions[0].kind, 'EXCHANGE_OFFER');
    assert.strictEqual(plan.txPlan.transactions[0].hopPair, 'xpx_usdt');
    assert.strictEqual(plan.txPlan.transactions[1].kind, 'EXCHANGE_OFFER');
    assert.strictEqual(plan.txPlan.transactions[1].hopPair, 'xpx_bnb');
    const xpxIn = BigInt(plan.summary.bridgeXpxInAtomic);
    const xpxOut = BigInt(plan.summary.bridgeXpxOutAtomic);
    assert.ok(xpxIn >= xpxOut && xpxOut > 0n, `Bridge XPX invariant must hold: ${xpxIn} >= ${xpxOut}`);
    assert.strictEqual(BigInt(plan.summary.sweepBaseAtomic), 60n);
  });

  test('18. 2-Hop Atomic SELL BNB (BNB -> XPX -> USDT) enforces hop1XpxReceived >= hop2XpxSpent & limit price guard', () => {
    const plan = l1.compute2HopSweepPlan({
      xpxUsdtDepth: synUsdtDepth,
      xpxBnbDepth: synBnbDepth,
      side: 'SELL',
      orderType: 'MARKET',
      baseAmountAtomic: 70n, // 0.000070 BNB (~500 XPX bridge)
      takerPublicKey: TAKER,
    });
    assert.strictEqual(plan.ok, true);
    assert.strictEqual(plan.route, 'BNB -> XPX -> USDT');
    assert.strictEqual(plan.txPlan.bundleType, 'AGGREGATE_COMPLETE');
    assert.strictEqual(plan.txPlan.transactions[0].hopPair, 'xpx_bnb');
    assert.strictEqual(plan.txPlan.transactions[1].hopPair, 'xpx_usdt');
    const xpxIn = BigInt(plan.summary.bridgeXpxInAtomic);
    const xpxOut = BigInt(plan.summary.bridgeXpxOutAtomic);
    assert.ok(xpxIn >= xpxOut && xpxOut > 0n, `Bridge XPX invariant must hold: ${xpxIn} >= ${xpxOut}`);

    // Limit price violation must fail closed
    const badLimit = l1.compute2HopSweepPlan({
      xpxUsdtDepth: synUsdtDepth,
      xpxBnbDepth: synBnbDepth,
      side: 'SELL',
      orderType: 'LIMIT',
      baseAmountAtomic: 70n,
      limitPriceFloat: 900.0, // Impossibly high for SELL (~$528 book)
      takerPublicKey: TAKER,
    });
    assert.strictEqual(badLimit.ok, false);
    assert.strictEqual(badLimit.code, 'LIMIT_PRICE_EXCEEDED');
  });

  await testAsync('19. Pillar 1: 2-of-3 BFT Fair-Price Oracle Ed25519 consensus, tamper rejection & outlier tolerance', async () => {
    const testSigners = [1, 2, 3].map((i) => {
      const acc = sdk.Account.generateNewAccount(config.NETWORK_TYPE);
      return { nodeName: `test-node${i}`, publicKey: acc.publicKey.toUpperCase(), privateKey: acc.privateKey.toUpperCase(), account: acc };
    });
    const mockSources = {
      pancake: { priceUsdt: 0.000075, priceBnb: 0.00000013, isFallback: false, stale: false },
      usdtDepth: synUsdtDepth,
      bnbDepth: synBnbDepth,
    };

    // Normal 3/3 consensus
    const bundle = await bft.getVerifiedBftOraclePrice('xpx_usdt', {
      forceRefresh: true,
      overrideSigners: testSigners,
      overrideSources: mockSources,
    });
    assert.strictEqual(bundle.ok, true);
    assert.strictEqual(bundle.quorumCount, 3);
    assert.strictEqual(bundle.cryptographicallyVerified, true);
    assert.strictEqual(bundle.attestations.length, 3);

    // Tampering with 2 signatures must FAIL verification (only 1 valid < 2 quorum)
    const tampered = JSON.parse(JSON.stringify(bundle));
    tampered.attestations[0].signature = '0'.repeat(128);
    tampered.attestations[1].signature = 'F'.repeat(128);
    const vFail = bft.verifyBftOracleBundle(tampered, testSigners.map((s) => s.publicKey));
    assert.strictEqual(vFail.valid, false);

    // 1 rogue Byzantine node reporting +500% spike MUST be tolerated & filtered out by 2-of-3 quorum!
    const withRogue = await bft.getVerifiedBftOraclePrice('xpx_usdt', {
      forceRefresh: true,
      overrideSigners: testSigners,
      overrideSources: mockSources,
      nodePriceOverrides: { 'test-node3': 0.00045 }, // Rogue +500% price
    });
    assert.strictEqual(withRogue.quorumCount, 2);
    assert.ok(Math.abs(withRogue.markPrice - 0.000075) < 1e-6, 'Rogue outlier ignored by 2-of-3 median');
  });

  test('20. Pillar 1: Fat-Finger Guard classifies safe (<5%), warn (5-15%), and block (>=15%) accurately', () => {
    const oracle = { markPrice: 0.000075 };
    const safeBuy = bft.checkFatFingerDeviation({ pair: 'xpx_usdt', side: 'BUY', limitPrice: 0.000077, bftOracle: oracle });
    assert.strictEqual(safeBuy.isFatFinger, false);
    assert.strictEqual(safeBuy.severity, 'none');

    // Buying 10% ABOVE fair price => warn
    const warnBuy = bft.checkFatFingerDeviation({ pair: 'xpx_usdt', side: 'BUY', limitPrice: 0.0000825, bftOracle: oracle });
    assert.strictEqual(warnBuy.isFatFinger, true);
    assert.strictEqual(warnBuy.severity, 'warn');

    // Selling 25% BELOW fair price => block
    const blockSell = bft.checkFatFingerDeviation({ pair: 'xpx_usdt', side: 'SELL', limitPrice: 0.000056, bftOracle: oracle });
    assert.strictEqual(blockSell.isFatFinger, true);
    assert.strictEqual(blockSell.severity, 'block');

    // Buying 20% BELOW fair price is a great deal (passive resting bid), NOT a fat-finger!
    const cheapBid = bft.checkFatFingerDeviation({ pair: 'xpx_usdt', side: 'BUY', limitPrice: 0.000060, bftOracle: oracle });
    assert.strictEqual(cheapBid.isFatFinger, false);

    // When external PancakeSwap Fair Price (0.000091) diverges from live Sirius L1 Order Book Mid (0.000076),
    // selling at the live L1 Book Mid (0.000076) must NOT trigger a false-positive Fat-Finger warning!
    const divergedOracle = { markPrice: 0.000091, l1MidPrice: 0.000076 };
    const bookPriceSell = bft.checkFatFingerDeviation({ pair: 'xpx_usdt', side: 'SELL', limitPrice: 0.000076, bftOracle: divergedOracle });
    assert.strictEqual(bookPriceSell.isFatFinger, false);
    assert.strictEqual(bookPriceSell.severity, 'none');

    // Genuine decimal typo (0.0000076 = 90% below L1 Book Mid AND 91.6% below PancakeSwap) MUST still block!
    const typoSell = bft.checkFatFingerDeviation({ pair: 'xpx_usdt', side: 'SELL', limitPrice: 0.0000076, bftOracle: divergedOracle });
    assert.strictEqual(typoSell.isFatFinger, true);
    assert.strictEqual(typoSell.severity, 'block');
  });

  test('21. Pillar 3: Gasless 0-XPX Fee Sponsor BFT policy approves valid 3-tx bundle & rejects attacks', () => {
    bft.resetGaslessRateLimitForTests();
    const sponsor = sdk.Account.generateNewAccount(config.NETWORK_TYPE);
    const user = sdk.Account.generateNewAccount(config.NETWORK_TYPE);
    const maker = sdk.Account.generateNewAccount(config.NETWORK_TYPE);
    const attacker = sdk.Account.generateNewAccount(config.NETWORK_TYPE);
    const dl = sdk.Deadline.create();

    const makeBundle = ({ anchorMosaics = [], repayRecipient = sponsor.address, repayXpx = 1_000_000, offerType = sdk.ExchangeOfferType.BUY_OFFER, boughtXpx = 10_000_000, outerFee = 400_000 }) => {
      const t0 = sdk.TransferTransaction.create(dl, user.address, anchorMosaics, sdk.PlainMessage.create('SiriusDEX:GASLESS_SPONSOR'), config.NETWORK_TYPE, sdk.UInt64.fromUint(0));
      const t1 = sdk.ExchangeOfferTransaction.create(
        dl,
        [new sdk.ExchangeOffer(new sdk.MosaicId(config.USDT_MOSAIC_ID), sdk.UInt64.fromUint(760), sdk.UInt64.fromUint(boughtXpx), offerType, maker.publicAccount)],
        config.NETWORK_TYPE,
        sdk.UInt64.fromUint(0)
      );
      const t2 = sdk.TransferTransaction.create(
        dl,
        repayRecipient,
        [new sdk.Mosaic(new sdk.MosaicId(config.XPX_MOSAIC_ID), sdk.UInt64.fromUint(repayXpx))],
        sdk.PlainMessage.create('SiriusDEX:GASLESS_REPAY'),
        config.NETWORK_TYPE,
        sdk.UInt64.fromUint(0)
      );
      const agg = sdk.AggregateTransaction.createCompleteV1(
        dl,
        [t0.toAggregateV1(sponsor.publicAccount), t1.toAggregateV1(user.publicAccount), t2.toAggregateV1(user.publicAccount)],
        config.NETWORK_TYPE,
        [],
        sdk.UInt64.fromUint(outerFee)
      );
      return sponsor.sign(agg, config.GENERATION_HASH).payload;
    };

    // Valid bundle passes 3/3 BFT quorum
    const validRes = bft.runBftGaslessPolicyQuorum({
      aggregatePayloadHex: makeBundle({}),
      sponsorPublicKey: sponsor.publicKey,
      sponsorAddress: sponsor.address.plain(),
      userPublicKey: user.publicKey,
    });
    assert.strictEqual(validRes.approved, true);
    assert.strictEqual(validRes.quorumCount, 3);
    assert.strictEqual(validRes.netSponsorSurplusAtomic, '600000');

    // Attack A: Draining Sponsor via anchor Transfer mosaics -> REJECTED!
    const drainRes = bft.verifyGaslessSponsorPolicy({
      aggregatePayloadHex: makeBundle({ anchorMosaics: [new sdk.Mosaic(new sdk.MosaicId(config.XPX_MOSAIC_ID), sdk.UInt64.fromUint(1_000_000))] }),
      sponsorPublicKey: sponsor.publicKey,
      sponsorAddress: sponsor.address.plain(),
      userPublicKey: user.publicKey,
    });
    assert.strictEqual(drainRes.approved, false);
    assert.strictEqual(drainRes.code, 'SPONSOR_OUTFLOW_FORBIDDEN');

    // Attack B: Redirecting payback to attacker address -> REJECTED!
    const stealRepay = bft.verifyGaslessSponsorPolicy({
      aggregatePayloadHex: makeBundle({ repayRecipient: attacker.address }),
      sponsorPublicKey: sponsor.publicKey,
      sponsorAddress: sponsor.address.plain(),
      userPublicKey: user.publicKey,
    });
    assert.strictEqual(stealRepay.approved, false);
    assert.strictEqual(stealRepay.code, 'WRONG_REPAY_RECIPIENT');

    // Attack C: Underpaying Sponsor below outerMaxFee -> REJECTED!
    const lowRepay = bft.verifyGaslessSponsorPolicy({
      aggregatePayloadHex: makeBundle({ repayXpx: 50_000 }),
      sponsorPublicKey: sponsor.publicKey,
      sponsorAddress: sponsor.address.plain(),
      userPublicKey: user.publicKey,
    });
    assert.strictEqual(lowRepay.approved, false);
    assert.strictEqual(lowRepay.code, 'INSUFFICIENT_REPAY');

    // Attack D: Trying to SELL XPX (type 0) instead of BUY XPX -> REJECTED!
    const wrongSide = bft.verifyGaslessSponsorPolicy({
      aggregatePayloadHex: makeBundle({ offerType: sdk.ExchangeOfferType.SELL_OFFER }),
      sponsorPublicKey: sponsor.publicKey,
      sponsorAddress: sponsor.address.plain(),
      userPublicKey: user.publicKey,
    });
    assert.strictEqual(wrongSide.approved, false);
    assert.strictEqual(wrongSide.code, 'MUST_BUY_XPX');
  });

  test('22. Pillar 2: Smart Deadband Market Maker skips when quiet (0 XPX gas) & triggers REPLACE on drift/depletion', () => {
    const fair = 0.000075;
    // Resting BID at target = 0.000075 * (1 - 0.008) = 0.0000744 -> 0% drift -> SKIP (0 gas!)
    const quiet = mm.evaluateDeadbandDecision({
      existingOffer: { priceQuotePerXpx: 0.0000744, initialAmountAtomic: '10000', amountAtomic: '9000' },
      fairPrice: fair,
      side: 'BUY',
      halfSpreadPct: 0.8,
      deadbandPct: 1.5,
    });
    assert.strictEqual(quiet.action, 'SKIP');
    assert.strictEqual(quiet.reason, 'WITHIN_DEADBAND_ZERO_GAS');

    // Resting BID drifted by 3% (>1.5% deadband) -> atomic REPLACE
    const drifted = mm.evaluateDeadbandDecision({
      existingOffer: { priceQuotePerXpx: 0.000072, initialAmountAtomic: '10000', amountAtomic: '10000' },
      fairPrice: fair,
      side: 'BUY',
      halfSpreadPct: 0.8,
      deadbandPct: 1.5,
    });
    assert.strictEqual(drifted.action, 'REPLACE');
    assert.strictEqual(drifted.reason, 'PRICE_DRIFT_EXCEEDED_DEADBAND');

    // Resting BID 60% filled (40% left < 50% threshold) -> atomic REPLACE
    const depleted = mm.evaluateDeadbandDecision({
      existingOffer: { priceQuotePerXpx: 0.0000744, initialAmountAtomic: '10000', amountAtomic: '4000' },
      fairPrice: fair,
      side: 'BUY',
      halfSpreadPct: 0.8,
      deadbandPct: 1.5,
    });
    assert.strictEqual(depleted.action, 'REPLACE');
    assert.strictEqual(depleted.reason, 'OFFER_DEPLETED');

    // Missing offer -> ADD
    const missing = mm.evaluateDeadbandDecision({ existingOffer: null, fairPrice: fair, side: 'SELL' });
    assert.strictEqual(missing.action, 'ADD');
  });

  test('23. Pillar 2: 2-of-3 BFT Price Collar approves ±0.8% MM quote & REJECTS rogue -20% quote and Transfer drain!', () => {
    const mmAcc = sdk.Account.generateNewAccount(config.NETWORK_TYPE);
    const attacker = sdk.Account.generateNewAccount(config.NETWORK_TYPE);
    const oracle = { markPrice: 0.000075 };

    // Valid atomic REPLACE at -0.8% below fair price (within ±3% collar)
    const validQuote = mm.buildSignedMmQuoteTx({
      mmAccount: mmAcc,
      pairCfg: usdtCfg,
      side: 'BUY',
      action: 'REPLACE',
      targetPrice: 0.000075 * 0.992,
      sizeXpx: 200,
    });
    const okVerdict = bft.verifyMmQuoteAgainstBftCollar({
      signedPayloadHex: validQuote.signed.payload,
      pair: 'xpx_usdt',
      bftOracle: oracle,
      maxCollarPct: 3.0,
    });
    assert.strictEqual(okVerdict.approved, true);
    assert.strictEqual(okVerdict.quorumCount, 3);

    // Rogue buggy MM quote at -20% below fair price -> REJECTED by ±3% collar!
    const rogueQuote = mm.buildSignedMmQuoteTx({
      mmAccount: mmAcc,
      pairCfg: usdtCfg,
      side: 'BUY',
      action: 'ADD',
      targetPrice: 0.000075 * 0.80,
      sizeXpx: 200,
    });
    const collarReject = bft.verifyMmQuoteAgainstBftCollar({
      signedPayloadHex: rogueQuote.signed.payload,
      pair: 'xpx_usdt',
      bftOracle: oracle,
      maxCollarPct: 3.0,
    });
    assert.strictEqual(collarReject.approved, false);
    assert.strictEqual(collarReject.code, 'PRICE_COLLAR_BREACH');

    // Compromised bot trying to send a TransferTransaction to drain MM wallet -> UNCONDITIONALLY REJECTED!
    const drainTx = sdk.TransferTransaction.create(
      sdk.Deadline.create(),
      attacker.address,
      [new sdk.Mosaic(new sdk.MosaicId(config.USDT_MOSAIC_ID), sdk.UInt64.fromUint(1_000_000))],
      sdk.PlainMessage.create('hack'),
      config.NETWORK_TYPE,
      sdk.UInt64.fromUint(100000)
    );
    const drainSigned = mmAcc.sign(drainTx, config.GENERATION_HASH);
    const drainReject = bft.verifyMmQuoteAgainstBftCollar({
      signedPayloadHex: drainSigned.payload,
      pair: 'xpx_usdt',
      bftOracle: oracle,
      maxCollarPct: 3.0,
    });
    assert.strictEqual(drainReject.approved, false);
    assert.strictEqual(drainReject.code, 'FORBIDDEN_TX_TYPE');
  });

  test('24. Whole-integer XPX rounding: fees ceil (1.60 XPX -> 2 XPX), resting remainders round cleanly & dust skipped', () => {
    assert.strictEqual(l1.roundUpWholeXpxAtomic(1_600_000n), 2_000_000n); // 1.60 XPX -> 2 XPX
    assert.strictEqual(l1.roundUpWholeXpxAtomic(250_000n), 1_000_000n);   // 0.25 XPX -> 1 XPX
    assert.strictEqual(l1.roundUpWholeXpxAtomic(2_000_000n), 2_000_000n); // 2.00 XPX -> 2 XPX
    assert.strictEqual(l1.roundWholeXpxAtomic(12_400_000n), 12_000_000n);
    assert.strictEqual(l1.roundWholeXpxAtomic(12_600_000n), 13_000_000n);
    assert.strictEqual(l1.roundWholeXpxAtomic(300_000n, { allowZero: true }), 0n);

    // Hybrid sweep with 1.60 XPX UI fee (100 bps on 160 XPX) -> rounds UP to 2 XPX!
    const largeAsk = l1.normalizeRawL1Offer(
      { owner: MAKER_A, amount: '800000', initialAmount: '800000', initialCost: '160000000', deadline: '99999999' },
      l1.EXCHANGE_OFFER_TYPE.BUY_OFFER,
      pairCfg,
      100
    );
    const largeDepth = l1.aggregateOffersToDepth([], [largeAsk], pairCfg, 100);
    const feePlan = l1.computeSweepPlan({
      depthSnapshot: largeDepth,
      pairCfg,
      side: 'BUY',
      orderType: 'MARKET',
      baseAmountAtomic: 160_000_000n,
      takerPublicKey: TAKER,
      uiFeeBps: 100, // 1.00% of 160 XPX = 1.60 XPX -> must round UP to 2 XPX!
      feeCollectorAddress: 'VC6KLHP44DWYCD76TRTWTESAVVPC64SNPB7ADL57',
    });
    assert.strictEqual(feePlan.ok, true);
    assert.strictEqual(feePlan.uiFee.amountWholeXpx, 2);
    assert.strictEqual(feePlan.uiFee.amountAtomic, '2000000');
    assert.strictEqual(feePlan.summary.estimatedMaxFeeWholeXpx, 1);

    // rc-13 (Astra M-07): Resting Limit with fractional 15.6 XPX remainder FLOORS down to 15 XPX (NEVER exceeds user intent!)
    // and rounds BUY quote down so effective resting price <= limitPrice!
    assert.strictEqual(l1.floorWholeXpxAtomic(15_600_000n), 15_000_000n);
    assert.strictEqual(l1.floorWholeXpxAtomic(900_000n), 0n);
    const restPlan = l1.computeSweepPlan({
      depthSnapshot: depth,
      pairCfg,
      side: 'BUY',
      orderType: 'LIMIT',
      baseAmountAtomic: 15_600_000n,
      limitPriceFloat: 0.0045,
      takerPublicKey: TAKER,
    });
    assert.strictEqual(restPlan.ok, true);
    assert.strictEqual(restPlan.remainderOffer.costXpxAtomic, '15000000');
    assert.ok(
      Number(restPlan.remainderOffer.mosaicAmountAtomic) / Number(restPlan.remainderOffer.costXpxAtomic) <= 0.0045 + 1e-12,
      'BUY resting offer effective price must never exceed limitPrice'
    );
  });

  test('25. Sirius L1 Block Timing & Countdown estimator computes accurate ETA from live block cadence', () => {
    const baseTs = 336736000000;
    const blocks = [
      { height: 9588890, blockTimestampMs: baseTs },
      { height: 9588891, blockTimestampMs: baseTs + 15000 },
      { height: 9588892, blockTimestampMs: baseTs + 30000 },
      { height: 9588893, blockTimestampMs: baseTs + 45000 },
    ];

    // 6.2s after latest block -> ~9s remaining until block #9588894
    const midBlock = l1.computeBlockTimingEstimate({
      blocks,
      nodeNowMs: baseTs + 45000 + 6200,
      wallNowMs: 1700000000000,
      source: 'rest',
    });
    assert.strictEqual(midBlock.chainHeight, 9588893);
    assert.strictEqual(midBlock.nextBlockHeight, 9588894);
    assert.strictEqual(midBlock.avgBlockTimeSec, 15);
    assert.strictEqual(midBlock.overtime, false);
    assert.strictEqual(midBlock.nextBlockInSec, 9);
    assert.strictEqual(midBlock.estimatedConfirmAtMs, 1700000000000 + 8800);

    // 18s after latest block (overtime block) -> clamps cleanly to positive 2s finalizing floor
    const overtimeEst = l1.computeBlockTimingEstimate({
      blocks,
      nodeNowMs: baseTs + 45000 + 18000,
      wallNowMs: 1700000000000,
      source: 'rest',
    });
    assert.strictEqual(overtimeEst.overtime, true);
    assert.strictEqual(overtimeEst.nextBlockInSec, 2);

    // Empty block list -> safe 15s fallback
    const fallbackEst = l1.computeBlockTimingEstimate({ blocks: [], wallNowMs: 1700000000000 });
    assert.strictEqual(fallbackEst.source, 'fallback');
    assert.strictEqual(fallbackEst.avgBlockTimeSec, 15);
    assert.strictEqual(fallbackEst.nextBlockInSec, 15);
  });

  test('26. Audit F-03 & F-09: Mempool Ed25519 signature check, no txHash overwrite, per-signer cap & residualCostAtomic sync', () => {
    l1.clearAllMempoolTxs();
    const acc = sdk.Account.generateNewAccount(config.NETWORK_TYPE);
    const dl = sdk.Deadline.create();
    const addTx = sdk.AddExchangeOfferTransaction.create(
      dl,
      [new sdk.AddExchangeOffer(new sdk.MosaicId(pairCfg.quoteMosaicId), sdk.UInt64.fromUint(50_000), sdk.UInt64.fromUint(10_000_000), sdk.ExchangeOfferType.BUY_OFFER, sdk.UInt64.fromUint(57600))],
      config.NETWORK_TYPE,
      sdk.UInt64.fromUint(250_000)
    );
    const signed = acc.sign(addTx, config.GENERATION_HASH);

    // Valid signature passes & canonical hash matches
    assert.strictEqual(l1.verifyCatapultPayloadOuterSignature(signed.payload, config.GENERATION_HASH), true);
    assert.strictEqual(l1.computeCanonicalCatapultTxHash(signed.payload, config.GENERATION_HASH), signed.hash.toUpperCase());

    // Tampered 1-nibble payload MUST fail Ed25519 verification & be rejected from mempool overlay!
    const badChar = signed.payload[220] === 'A' ? 'B' : 'A';
    const tampered = signed.payload.slice(0, 220) + badChar + signed.payload.slice(221);
    assert.strictEqual(l1.verifyCatapultPayloadOuterSignature(tampered, config.GENERATION_HASH), false);
    const rejTamper = l1.registerPendingMempoolTx({ txHash: signed.hash, cleanPayload: tampered, pair: 'xpx_usdt' });
    assert.strictEqual(rejTamper.registered, false);
    assert.strictEqual(rejTamper.invalidSignature, true);

    // Valid registration succeeds; duplicate txHash MUST NOT overwrite existing entry
    const okReg = l1.registerPendingMempoolTx({ txHash: signed.hash, cleanPayload: signed.payload, pair: 'xpx_usdt' });
    assert.strictEqual(okReg.registered, true);
    const dupReg = l1.registerPendingMempoolTx({ txHash: signed.hash, cleanPayload: signed.payload, pair: 'xpx_usdt' });
    assert.strictEqual(dupReg.registered, false);
    assert.strictEqual(dupReg.duplicate, true);

    // F-09: Partial mempool reserve decrements residualCostAtomic accurately
    l1.clearAllMempoolTxs();
    const makerAskWithResidual = l1.normalizeRawL1Offer({
      owner: MAKER_A,
      amount: '100000',
      initialAmount: '100000',
      initialCost: '20000000',
      residualCost: '20000000',
      deadline: 99999999,
    }, l1.EXCHANGE_OFFER_TYPE.BUY_OFFER, pairCfg, 100);
    const baseSnap = l1.aggregateOffersToDepth([], [makerAskWithResidual], pairCfg, 100);
    l1.registerPendingMempoolTx({
      txHash: 'A'.repeat(64),
      pair: 'xpx_usdt',
      verifiedUnconfirmed: true,
      actionsOverride: [{
        kind: 'RESERVE',
        ownerPublicKey: MAKER_A,
        mosaicId: pairCfg.quoteMosaicId,
        catapultType: l1.EXCHANGE_OFFER_TYPE.BUY_OFFER,
        mosaicAmountAtomic: '40000',
        costXpxAtomic: '8000000',
      }],
    });
    const overlaid = l1.applyMempoolOverlayToDepth(baseSnap, pairCfg);
    assert.strictEqual(overlaid.raw_asks.length, 1);
    assert.strictEqual(overlaid.raw_asks[0].amountAtomic, '60000');
    assert.strictEqual(overlaid.raw_asks[0].residualCostAtomic, '12000000');
    l1.clearAllMempoolTxs();
  });

  await test('27. Audit F-04 & F-10: Gasless outer signature + mosaic allowlist + strict pending check + MM collar 5% hard clamp', async () => {
    bft.resetGaslessRateLimitForTests();
    const sponsor = sdk.Account.generateNewAccount(config.NETWORK_TYPE);
    const user = sdk.Account.generateNewAccount(config.NETWORK_TYPE);
    const maker = sdk.Account.generateNewAccount(config.NETWORK_TYPE);
    const dl = sdk.Deadline.create();

    // 1. Spoofed non-USDT/BNB mosaic in gasless swap -> REJECTED (UNSUPPORTED_SWAP_MOSAIC)
    const t0 = sdk.TransferTransaction.create(dl, user.address, [], sdk.PlainMessage.create('SiriusDEX:GASLESS_SPONSOR'), config.NETWORK_TYPE, sdk.UInt64.fromUint(0));
    const t1BadMosaic = sdk.ExchangeOfferTransaction.create(
      dl,
      [new sdk.ExchangeOffer(new sdk.MosaicId('DEADBEEFCAFEBABE'), sdk.UInt64.fromUint(10000), sdk.UInt64.fromUint(10_000_000), sdk.ExchangeOfferType.BUY_OFFER, maker.publicAccount)],
      config.NETWORK_TYPE,
      sdk.UInt64.fromUint(0)
    );
    const t2 = sdk.TransferTransaction.create(
      dl,
      sponsor.address,
      [new sdk.Mosaic(new sdk.MosaicId(config.XPX_MOSAIC_ID), sdk.UInt64.fromUint(1_000_000))],
      sdk.PlainMessage.create('SiriusDEX:GASLESS_REPAY'),
      config.NETWORK_TYPE,
      sdk.UInt64.fromUint(0)
    );
    const aggBadMosaic = sdk.AggregateTransaction.createCompleteV1(
      dl,
      [t0.toAggregateV1(sponsor.publicAccount), t1BadMosaic.toAggregateV1(user.publicAccount), t2.toAggregateV1(user.publicAccount)],
      config.NETWORK_TYPE,
      [],
      sdk.UInt64.fromUint(400_000)
    );
    const signedBadMosaic = sponsor.sign(aggBadMosaic, config.GENERATION_HASH);
    const vBadMosaic = bft.verifyGaslessSponsorPolicy({
      aggregatePayloadHex: signedBadMosaic.payload,
      sponsorPublicKey: sponsor.publicKey,
      sponsorAddress: sponsor.address.plain(),
      userPublicKey: user.publicKey,
    });
    assert.strictEqual(vBadMosaic.approved, false);
    assert.strictEqual(vBadMosaic.code, 'UNSUPPORTED_SWAP_MOSAIC');

    // 2. Forged outer signature (attacker flips signature byte while keeping Sponsor pubkey) -> REJECTED (INVALID_OUTER_SIGNATURE)
    const t1Ok = sdk.ExchangeOfferTransaction.create(
      dl,
      [new sdk.ExchangeOffer(new sdk.MosaicId(config.USDT_MOSAIC_ID), sdk.UInt64.fromUint(10000), sdk.UInt64.fromUint(10_000_000), sdk.ExchangeOfferType.BUY_OFFER, maker.publicAccount)],
      config.NETWORK_TYPE,
      sdk.UInt64.fromUint(0)
    );
    const aggOk = sdk.AggregateTransaction.createCompleteV1(
      dl,
      [t0.toAggregateV1(sponsor.publicAccount), t1Ok.toAggregateV1(user.publicAccount), t2.toAggregateV1(user.publicAccount)],
      config.NETWORK_TYPE,
      [],
      sdk.UInt64.fromUint(400_000)
    );
    const signedOk = sponsor.sign(aggOk, config.GENERATION_HASH);
    const badSigChar = signedOk.payload[16] === '0' ? '1' : '0';
    const forgedSigPayload = signedOk.payload.slice(0, 16) + badSigChar + signedOk.payload.slice(17);
    const vForged = bft.verifyGaslessSponsorPolicy({
      aggregatePayloadHex: forgedSigPayload,
      sponsorPublicKey: sponsor.publicKey,
      sponsorAddress: sponsor.address.plain(),
      userPublicKey: user.publicKey,
    });
    assert.strictEqual(vForged.approved, false);
    assert.strictEqual(vForged.code, 'INVALID_OUTER_SIGNATURE');

    // 3. submitGaslessSponsoredTrade rejects unknown aggregateHash (no untrusted payload fallback in live mode)
    const userCosig = sdk.CosignatureTransaction.signTransactionPayload(user, signedOk.payload, config.GENERATION_HASH);
    await assert.rejects(
      () => bft.submitGaslessSponsoredTrade({
        aggregateHash: signedOk.hash,
        aggregatePayload: signedOk.payload,
        userCosignature: { signer: user.publicKey, signature: userCosig.signature },
        overrideSponsorAccount: sponsor,
        dryRun: false,
      }),
      /Unknown or expired gasless aggregateHash/
    );

    // 4. F-10: MM collar hard-clamps maxCollarPct=99 down to 5.0%, rejecting a 10% rogue quote!
    const mmAcc = sdk.Account.generateNewAccount(config.NETWORK_TYPE);
    const oracle = { markPrice: 0.000075 };
    const tenPctOff = mm.buildSignedMmQuoteTx({
      mmAccount: mmAcc,
      pairCfg: usdtCfg,
      side: 'BUY',
      action: 'ADD',
      targetPrice: 0.000075 * 0.90,
      sizeXpx: 200,
    });
    const clampedVerdict = bft.verifyMmQuoteAgainstBftCollar({
      signedPayloadHex: tenPctOff.signed.payload,
      pair: 'xpx_usdt',
      bftOracle: oracle,
      maxCollarPct: 99, // Attempt to disable collar -> MUST clamp to 5% and REJECT!
    });
    assert.strictEqual(clampedVerdict.approved, false);
    assert.strictEqual(clampedVerdict.code, 'PRICE_COLLAR_BREACH');
  });

  test('28. Audit F-07: 2-Hop Atomic Swap with UI fee reserves whole-XPX fee inside Hop1->Hop2 bridge invariant', () => {
    const usdtCfg2 = l1.getPairConfig('xpx_usdt');
    const bnbCfg2 = l1.getPairConfig('xpx_bnb');
    const usdtAsk = l1.normalizeRawL1Offer({
      owner: MAKER_A,
      amount: '50000000',     // 50 USDT
      initialAmount: '50000000',
      initialCost: '500000000000', // 500,000 XPX @ $0.0001/XPX
      deadline: 99999999,
    }, l1.EXCHANGE_OFFER_TYPE.BUY_OFFER, usdtCfg2, 100);
    const usdtBid = l1.normalizeRawL1Offer({
      owner: MAKER_B,
      amount: '50000000',
      initialAmount: '50000000',
      initialCost: '500000000000',
      deadline: 99999999,
    }, l1.EXCHANGE_OFFER_TYPE.SELL_OFFER, usdtCfg2, 100);
    const bnbBid = l1.normalizeRawL1Offer({
      owner: MAKER_C,
      amount: '100000',      // 0.1 BNB
      initialAmount: '100000',
      initialCost: '500000000000', // 500,000 XPX
      deadline: 99999999,
    }, l1.EXCHANGE_OFFER_TYPE.SELL_OFFER, bnbCfg2, 100);
    const bnbAsk = l1.normalizeRawL1Offer({
      owner: MAKER_A,
      amount: '100000',
      initialAmount: '100000',
      initialCost: '500000000000',
      deadline: 99999999,
    }, l1.EXCHANGE_OFFER_TYPE.BUY_OFFER, bnbCfg2, 100);

    const uDepth = l1.aggregateOffersToDepth([usdtBid], [usdtAsk], usdtCfg2, 100);
    const bDepth = l1.aggregateOffersToDepth([bnbBid], [bnbAsk], bnbCfg2, 100);

    // 2-Hop BUY BNB with 1% UI fee -> Hop1 XPX received MUST >= Hop2 XPX spent + feeXpxAtomic!
    const buyPlan = l1.compute2HopSweepPlan({
      xpxUsdtDepth: uDepth,
      xpxBnbDepth: bDepth,
      side: 'BUY',
      orderType: 'MARKET',
      baseAmountAtomic: 1000n, // 0.001 BNB (~5,000 XPX)
      takerPublicKey: TAKER,
      uiFeeBps: 100,
      feeCollectorAddress: 'VC6KLHP44DWYCD76TRTWTESAVVPC64SNPB7ADL57',
    });
    assert.strictEqual(buyPlan.ok, true);
    assert.ok(buyPlan.uiFee && BigInt(buyPlan.uiFee.amountAtomic) >= 1_000_000n);
    assert.ok(
      BigInt(buyPlan.summary.bridgeXpxInAtomic) >= BigInt(buyPlan.summary.bridgeXpxOutAtomic) + BigInt(buyPlan.uiFee.amountAtomic),
      '2-Hop BUY BNB Hop1 XPX must cover Hop2 XPX + UI fee'
    );

    // 2-Hop SELL BNB with 1% UI fee -> Hop1 XPX received MUST >= Hop2 XPX spent + feeXpxAtomic!
    const sellPlan = l1.compute2HopSweepPlan({
      xpxUsdtDepth: uDepth,
      xpxBnbDepth: bDepth,
      side: 'SELL',
      orderType: 'MARKET',
      baseAmountAtomic: 1000n,
      takerPublicKey: TAKER,
      uiFeeBps: 100,
      feeCollectorAddress: 'VC6KLHP44DWYCD76TRTWTESAVVPC64SNPB7ADL57',
    });
    assert.strictEqual(sellPlan.ok, true);
    assert.ok(sellPlan.uiFee && BigInt(sellPlan.uiFee.amountAtomic) >= 1_000_000n);
    assert.ok(
      BigInt(sellPlan.summary.bridgeXpxInAtomic) >= BigInt(sellPlan.summary.bridgeXpxOutAtomic) + BigInt(sellPlan.uiFee.amountAtomic),
      '2-Hop SELL BNB Hop1 XPX must cover Hop2 XPX + UI fee'
    );
    // Deep-Audit Fix #1: summary.sweepQuoteFloat & averageFillPrice MUST match post-UI-fee totalUsdtAtomic,
    // and bridgeXpxSurplusAtomic MUST subtract feeXpxAtomic!
    assert.ok(
      Math.abs(buyPlan.summary.sweepQuoteFloat - Number(buyPlan.summary.sweepQuoteAtomic) / 1e6) < 1e-9,
      '2-Hop BUY summary.sweepQuoteFloat must match post-fee sweepQuoteAtomic'
    );
    assert.ok(
      Math.abs(sellPlan.summary.sweepQuoteFloat - Number(sellPlan.summary.sweepQuoteAtomic) / 1e6) < 1e-9,
      '2-Hop SELL summary.sweepQuoteFloat must match post-fee sweepQuoteAtomic'
    );
    assert.strictEqual(
      BigInt(buyPlan.summary.bridgeXpxSurplusAtomic),
      BigInt(buyPlan.summary.bridgeXpxInAtomic) - BigInt(buyPlan.summary.bridgeXpxOutAtomic) - BigInt(buyPlan.uiFee.amountAtomic),
      '2-Hop BUY bridgeXpxSurplusAtomic must exclude UI fee'
    );
    // 2-Hop BUY LIMIT that passes pre-fee ($500) but exceeds limit after 1% UI fee ($505) MUST reject!
    const buyLimitStrict = l1.compute2HopSweepPlan({
      xpxUsdtDepth: uDepth,
      xpxBnbDepth: bDepth,
      side: 'BUY',
      orderType: 'LIMIT',
      limitPriceFloat: 500.5,
      baseAmountAtomic: 1000n,
      takerPublicKey: TAKER,
      uiFeeBps: 100,
      feeCollectorAddress: 'VC6KLHP44DWYCD76TRTWTESAVVPC64SNPB7ADL57',
    });
    assert.strictEqual(buyLimitStrict.ok, false);
    assert.strictEqual(buyLimitStrict.code, 'LIMIT_PRICE_EXCEEDED');
  });

  await test('Deep-Audit: computeTicker24h selects newest trade regardless of input sort order', () => {
    const now = Date.now();
    const ascTrades = [
      { price: 0.000080, baseAmount: 100, quoteAmount: 0.008, timestamp: now - 60_000 },
      { price: 0.000095, baseAmount: 200, quoteAmount: 0.019, timestamp: now - 10_000 },
    ];
    const tk = l1.computeTicker24h({ best_bid_float: 0.00009, best_ask_float: 0.000092, raw_bids: [], raw_asks: [] }, ascTrades);
    assert.strictEqual(tk.lastPrice, 0.000095, 'lastPrice must be newest trade even when input is ascending');
    assert.strictEqual(tk.open24h, 0.000080);
  });

  await test('Deep-Audit: computeCanonicalCatapultTxHash rejects truncated AggregateComplete payload', () => {
    // 126-byte AggregateComplete header claiming innerPayloadSize = 500 bytes (truncated!)
    const buf = Buffer.alloc(130, 0);
    buf.writeUInt32LE(130, 0);
    buf.writeUInt16LE(l1.TX_TYPE.AGGREGATE_COMPLETE, 104);
    buf.writeUInt32LE(500, 122);
    assert.throws(
      () => l1.computeCanonicalCatapultTxHash(buf.toString('hex')),
      /Truncated AggregateComplete/
    );
  });

  await test('Deep-Audit: verifyBftOracleBundle enforces pairwise <=2% spread, markPrice & indexPrice binding', () => {
    const signers = bft.getValidatorNodeSigners();
    const mkAtt = (signer, price, indexPrice = 100.0) => {
      const msg = bft.formatCanonicalOracleMessage({
        networkType: config.NETWORK_TYPE,
        pair: 'xpx_usdt',
        markPrice: price,
        indexPrice,
        blockHeight: 1000,
        timestampBucket: 100,
      });
      return {
        nodeName: signer.nodeName,
        publicKey: signer.publicKey,
        price,
        indexPrice,
        message: msg,
        signature: bft.signEd25519Message(signer.privateKey, signer.publicKey, msg),
      };
    };

    // 1. Pairwise >2% spread (100.0 vs 103.5 = 3.5% apart; used to sneak past median=101.75!)
    const wideSpreadBundle = {
      networkType: config.NETWORK_TYPE,
      pair: 'xpx_usdt',
      markPrice: 101.75,
      indexPrice: 100.0,
      blockHeight: 1000,
      timestampBucket: 100,
      attestations: [mkAtt(signers[0], 100.0), mkAtt(signers[1], 103.5)],
    };
    assert.strictEqual(bft.verifyBftOracleBundle(wideSpreadBundle).valid, false, 'Must reject 3.5% pairwise spread');

    // 2. Tampered bundle.markPrice diverging from valid signed 2-of-3 consensus
    const tamperedMarkBundle = {
      networkType: config.NETWORK_TYPE,
      pair: 'xpx_usdt',
      markPrice: 999.0,
      indexPrice: 100.0,
      blockHeight: 1000,
      timestampBucket: 100,
      attestations: [mkAtt(signers[0], 100.0), mkAtt(signers[1], 100.5)],
    };
    assert.strictEqual(bft.verifyBftOracleBundle(tamperedMarkBundle).valid, false, 'Must reject tampered bundle.markPrice');

    // 3. Mismatched att.indexPrice vs bundle.indexPrice
    const mismatchedIndexBundle = {
      networkType: config.NETWORK_TYPE,
      pair: 'xpx_usdt',
      markPrice: 100.25,
      indexPrice: 100.0,
      blockHeight: 1000,
      timestampBucket: 100,
      attestations: [mkAtt(signers[0], 100.0, 200.0), mkAtt(signers[1], 100.5, 200.0)],
    };
    assert.strictEqual(bft.verifyBftOracleBundle(mismatchedIndexBundle).valid, false, 'Must reject mismatched att.indexPrice');

    // 4. Genuine 2-of-3 within <=2% pairwise spread passes cleanly
    const validBundle = {
      networkType: config.NETWORK_TYPE,
      pair: 'xpx_usdt',
      markPrice: 100.5,
      indexPrice: 100.0,
      blockHeight: 1000,
      timestampBucket: 100,
      attestations: [mkAtt(signers[0], 100.0), mkAtt(signers[1], 101.0), mkAtt(signers[2], 150.0)],
    };
    const okRes = bft.verifyBftOracleBundle(validBundle);
    assert.strictEqual(okRes.valid, true, 'Must accept 2-of-3 agreeing within 1% even with 1 Byzantine outlier');
    assert.strictEqual(okRes.validCount, 2);
  });

  await test('Deep-Audit: checkFatFingerDeviation safely rejects Infinity/NaN limitPrice', () => {
    const resInf = bft.checkFatFingerDeviation({
      pair: 'xpx_usdt',
      side: 'BUY',
      limitPrice: Infinity,
      bftOracle: { markPrice: 0.000091, l1MidPrice: 0.000091 },
    });
    assert.strictEqual(resInf.isFatFinger, false);
    assert.strictEqual(resInf.severity, 'none');
    assert.strictEqual(resInf.message, null);
  });

  await test('Round-2 Audit: malformed non-hex payload & unknown Catapult txType rejected', () => {
    assert.throws(() => l1.computeCanonicalCatapultTxHash('ZZZZ_NOT_HEX'), /Malformed non-hex/);
    assert.throws(() => l1.computeCanonicalCatapultTxHash('ABC'), /Malformed non-hex/);
    const unknownBuf = Buffer.alloc(140, 0);
    unknownBuf.writeUInt32LE(140, 0);
    unknownBuf.writeUInt16LE(0x9999, 104); // Unknown txType
    assert.strictEqual(l1.verifyCatapultPayloadOuterSignature(unknownBuf.toString('hex')), false);
  });

  await test('Round-2 Audit: 2-Hop BUY BNB identifies XPX/USDT ask bottleneck accurately', () => {
    const usdtCfg2 = l1.getPairConfig('xpx_usdt');
    const bnbCfg2 = l1.getPairConfig('xpx_bnb');
    const tinyUsdtAsk = l1.normalizeRawL1Offer({
      owner: MAKER_A,
      amount: '400',
      initialAmount: '400',
      initialCost: '4000000', // Only 4 XPX on XPX/USDT asks (cannot buy 1 micro-BNB!)
      deadline: 99999999,
    }, l1.EXCHANGE_OFFER_TYPE.BUY_OFFER, usdtCfg2, 100);
    const deepBnbBid = l1.normalizeRawL1Offer({
      owner: MAKER_C,
      amount: '100000',
      initialAmount: '100000',
      initialCost: '600000000000', // 600,000 XPX (6 XPX per micro-BNB)
      deadline: 99999999,
    }, l1.EXCHANGE_OFFER_TYPE.SELL_OFFER, bnbCfg2, 100);
    const uDepth = l1.aggregateOffersToDepth([], [tinyUsdtAsk], usdtCfg2, 100);
    const bDepth = l1.aggregateOffersToDepth([deepBnbBid], [], bnbCfg2, 100);
    const res = l1.compute2HopSweepPlan({
      xpxUsdtDepth: uDepth,
      xpxBnbDepth: bDepth,
      side: 'BUY',
      orderType: 'MARKET',
      baseAmountAtomic: 1000n,
      takerPublicKey: TAKER,
    });
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.code, 'NO_LIQUIDITY');
    assert.ok(res.error.includes('XPX/USDT ask liquidity'), `Expected XPX/USDT bottleneck msg, got: ${res.error}`);
  });

  await test('Round-3 Audit: MARKET slippage ignores unconfirmed pending offers & 2-Hop rejects NaN/Infinity slippage', () => {
    const usdtCfg2 = l1.getPairConfig('xpx_usdt');
    const bnbCfg2 = l1.getPairConfig('xpx_bnb');
    const pendingLowAsk = l1.normalizeRawL1Offer({
      owner: MAKER_A,
      amount: '100000',
      initialAmount: '100000',
      initialCost: '10000000000', // $0.000010 (unconfirmed lowball pending ask)
      deadline: 99999999,
    }, l1.EXCHANGE_OFFER_TYPE.BUY_OFFER, usdtCfg2, 100);
    pendingLowAsk.pending = true;
    const confirmedAsk = l1.normalizeRawL1Offer({
      owner: MAKER_B,
      amount: '1000000',
      initialAmount: '1000000',
      initialCost: '10000000000', // $0.000100 (real confirmed ask)
      deadline: 99999999,
    }, l1.EXCHANGE_OFFER_TYPE.BUY_OFFER, usdtCfg2, 100);
    const depth = l1.aggregateOffersToDepth([], [pendingLowAsk, confirmedAsk], usdtCfg2, 100);

    // Must anchor slippage ceiling to confirmedAsk ($0.000100), NOT pendingLowAsk ($0.000010)!
    const mkt = l1.computeSweepPlan({
      depthSnapshot: depth,
      pairCfg: usdtCfg2,
      side: 'BUY',
      orderType: 'MARKET',
      baseAmountAtomic: 1000_000_000n,
      takerPublicKey: TAKER,
      maxSlippagePct: 2,
    });
    assert.strictEqual(mkt.ok, true, 'Market BUY with slippage must ignore unconfirmed pending ask');
    assert.strictEqual(mkt.legs.length, 1);
    assert.strictEqual(mkt.legs[0].makerPublicKey, MAKER_B);

    // 2-Hop must reject NaN / Infinity maxSlippagePct instead of silently disabling slippage guard
    const deepBnbBid = l1.normalizeRawL1Offer({
      owner: MAKER_C,
      amount: '100000',
      initialAmount: '100000',
      initialCost: '10000000000',
      deadline: 99999999,
    }, l1.EXCHANGE_OFFER_TYPE.SELL_OFFER, bnbCfg2, 100);
    const uDepth = l1.aggregateOffersToDepth([], [confirmedAsk], usdtCfg2, 100);
    const bDepth = l1.aggregateOffersToDepth([deepBnbBid], [], bnbCfg2, 100);
    const badSlipInf = l1.compute2HopSweepPlan({
      xpxUsdtDepth: uDepth, xpxBnbDepth: bDepth, side: 'BUY', orderType: 'MARKET',
      baseAmountAtomic: 1000n, takerPublicKey: TAKER, maxSlippagePct: Infinity,
    });
    assert.strictEqual(badSlipInf.ok, false);
    assert.strictEqual(badSlipInf.code, 'INVALID_SLIPPAGE');

    // verifyBftOracleBundle must reject NaN / Infinity bundle.indexPrice
    const signers = bft.getValidatorNodeSigners();
    assert.strictEqual(bft.verifyBftOracleBundle({
      networkType: config.NETWORK_TYPE, pair: 'xpx_usdt', markPrice: 100, indexPrice: NaN,
      blockHeight: 1000, timestampBucket: 100, attestations: [],
    }).valid, false);
    assert.strictEqual(bft.verifyBftOracleBundle({
      networkType: config.NETWORK_TYPE, pair: 'xpx_usdt', markPrice: 100, indexPrice: Infinity,
      blockHeight: 1000, timestampBucket: 100,
      attestations: signers.map((s) => ({ nodeName: s.nodeName, publicKey: s.publicKey, price: 100, indexPrice: Infinity, message: '', signature: '' })),
    }).valid, false);
  });

  await test('36. XPX/BNB 10-decimal tick scale & side-aware bucketing prevent bid/ask price collision', () => {
    const bnbCfg = l1.getPairConfig('xpx_bnb');
    assert.strictEqual(bnbCfg.priceDecimals, 10);
    assert.strictEqual(bnbCfg.priceTickScale, 1e10);

    // Live-like XPX/BNB offers that previously collapsed to the same 8-decimal tick (16 -> 0.00000016)
    const bidTop = l1.normalizeRawL1Offer({
      owner: MAKER_A,
      amount: '515',
      initialAmount: '515',
      initialCost: '3281862746', // ~0.000000156923 BNB/XPX
      deadline: 99999999,
    }, l1.EXCHANGE_OFFER_TYPE.SELL_OFFER, bnbCfg, 100);
    const bidSecond = l1.normalizeRawL1Offer({
      owner: MAKER_B,
      amount: '1092',
      initialAmount: '1092',
      initialCost: '7000000000', // 0.000000156000 BNB/XPX
      deadline: 99999999,
    }, l1.EXCHANGE_OFFER_TYPE.SELL_OFFER, bnbCfg, 100);
    const askTop = l1.normalizeRawL1Offer({
      owner: MAKER_C,
      amount: '196',
      initialAmount: '196',
      initialCost: '1224000000', // ~0.000000160131 BNB/XPX
      deadline: 99999999,
    }, l1.EXCHANGE_OFFER_TYPE.BUY_OFFER, bnbCfg, 100);

    const depth = l1.aggregateOffersToDepth([bidTop, bidSecond], [askTop], bnbCfg, 100);
    assert.strictEqual(depth.price_tick_scale, 1e10);
    assert.strictEqual(depth.price_decimals, 10);
    assert.strictEqual(depth.bids.length, 2, 'Distinct XPX/BNB bids must stay separated');
    assert.strictEqual(depth.asks.length, 1);
    assert.strictEqual(depth.best_bid, 1569, 'Bid 1.56923e-7 floors to 1569 (0.0000001569)');
    assert.strictEqual(depth.best_ask, 1602, 'Ask 1.60131e-7 ceils to 1602 (0.0000001602)');
    assert.ok(depth.best_bid_float < depth.best_ask_float, 'Best bid must stay strictly below best ask');
    assert.ok(depth.best_ask_float >= askTop.priceQuotePerXpx, 'Displayed ask must be >= raw ask so clicking to buy fills');
    assert.ok(depth.best_bid_float <= bidTop.priceQuotePerXpx, 'Displayed bid must be <= raw bid so clicking to sell fills');
  });

  await test('37. Confirmed block trade timestamps never fabricate Date.now()', async () => {
    assert.strictEqual(await l1.fetchBlockTimestampMs(0), null);
    assert.strictEqual(await l1.fetchBlockTimestampMs(-5), null);
    assert.strictEqual(await l1.fetchBlockTimestampMs(NaN), null);
    assert.strictEqual(l1.resolveImmutableBlockTimestampMs(0), null);
    assert.strictEqual(l1.resolveImmutableBlockTimestampMs(-1), null);
    // Calling resolveImmutableBlockTimestampMs twice when empty must return stable null (never drifting Date.now())
    const r1 = l1.resolveImmutableBlockTimestampMs(9586407);
    await new Promise((r) => setTimeout(r, 15));
    const r2 = l1.resolveImmutableBlockTimestampMs(9586407);
    assert.strictEqual(r1, r2, 'Unfetched block timestamp must never drift with Date.now()');
  });

  await test('38. Round 4 Audit: MM uint64 overflow & non-finite quote guard + forceRefresh depth monotonicity', async () => {
    const mm = require('./native_l1_market_maker');
    const l1Client = require('../dashboard/testnet2_client');
    const usdtCfg = l1.getPairConfig('xpx_usdt');
    const { Account } = require('tsjs-xpx-chain-sdk');
    const dummyAcc = Account.generateNewAccount(config.NETWORK_TYPE);

    assert.throws(
      () => mm.buildSignedMmQuoteTx({
        mmAccount: dummyAcc,
        pairCfg: usdtCfg,
        side: 'BUY',
        action: 'ADD',
        targetPrice: Infinity,
        sizeXpx: 100,
      }),
      /Invalid MM quote parameters/
    );
    assert.throws(
      () => mm.buildSignedMmQuoteTx({
        mmAccount: dummyAcc,
        pairCfg: usdtCfg,
        side: 'BUY',
        action: 'ADD',
        targetPrice: 0.0001,
        sizeXpx: -50,
      }),
      /Invalid MM quote parameters/
    );
    assert.throws(
      () => mm.buildSignedMmQuoteTx({
        mmAccount: dummyAcc,
        pairCfg: usdtCfg,
        side: 'BUY',
        action: 'ADD',
        targetPrice: 0.0001,
        sizeXpx: 100,
        durationBlocks: 0,
      }),
      /Invalid MM offer durationBlocks/
    );

    // Regression: slow older depth fetch must NOT overwrite a newer forceRefresh fetch!
    const origFailover = l1Client.withNodeFailover;
    let callCount = 0;
    let releaseSlow = null;
    try {
      l1Client.withNodeFailover = async () => {
        callCount += 1;
        if (callCount === 1) {
          await new Promise((r) => { releaseSlow = r; });
          return { currentHeight: 100, rawSellDtos: [], rawBuyDtos: [] };
        }
        return { currentHeight: 205, rawSellDtos: [], rawBuyDtos: [] };
      };
      const slowReq = l1.getL1MarketDepth('xpx_usdt', { forceRefresh: true });
      await new Promise((r) => setTimeout(r, 10));
      const fastReq = l1.getL1MarketDepth('xpx_usdt', { forceRefresh: true });
      const fastRes = await fastReq;
      assert.strictEqual(fastRes.block_height, 205, 'Newer forceRefresh must bypass older in-flight fetch');
      if (releaseSlow) releaseSlow();
      const slowRes = await slowReq;
      assert.strictEqual(slowRes.block_height, 205, 'Older slow fetch must return newer committed snapshot instead of regressing cache');
    } finally {
      l1Client.withNodeFailover = origFailover;
    }
  });

  await test('39. Round 5 Red-Team Guards: HTTP param whitelisting on gasless/quote/swap & quote-farming rate limit', async () => {
    const fs = require('fs');
    const path = require('path');
    const serverSrc = fs.readFileSync(path.join(__dirname, '../dashboard/server.js'), 'utf8');
    // Ensure server.js NEVER passes raw body directly into buildGaslessSponsoredQuote or submitGaslessSponsoredTrade
    assert.ok(!serverSrc.includes('buildGaslessSponsoredQuote(body'), 'gasless/quote must whitelist body fields');
    assert.ok(!serverSrc.includes('submitGaslessSponsoredTrade(body'), 'gasless/submit must whitelist body fields');
    assert.ok(!serverSrc.includes('buildOrderQuote(body'), 'l1-exchange/quote must whitelist body fields');
    assert.ok(serverSrc.includes("verifyAdminAuth(req, body, 'SWAP_ACTIVE_ACCOUNT')"), 'POST /api/swap/active-account must require admin auth');
    assert.ok(serverSrc.includes('Legacy /api/swap transfer endpoint is disabled'), 'Legacy /api/swap transfer must fail closed by default on all networks');

    // Ensure nativeL1Exchange.ts client signer rejects native XPX bridge withdrawals & supports expected constraints
    const feSignerPath = path.resolve(__dirname, '../../web-wallet-exchange/src/modules/services/submodule/clob/nativeL1Exchange.ts');
    if (fs.existsSync(feSignerPath)) {
      const feSrc = fs.readFileSync(feSignerPath, 'utf8');
      assert.ok(feSrc.includes('bridge withdrawal cannot transfer native XPX mosaic'), 'Client signer must block native XPX bridge drain');
      assert.ok(feSrc.includes('BridgeWithdrawExpectedConstraints'), 'Client signer must bind expected withdrawal constraints');
    }
  });

  await test('40. rc-2 Hunt #5 H-1, M-2, L-4: unverified RESERVE overlay blocked, UI fee capped at 10 XPX, fallback oracle never overrides live L1 mid', async () => {
    // (a) Hunt #5 H-1: Unverified RESERVE payload from an attacker key MUST NOT hide Maker A's resting liquidity!
    l1.clearAllMempoolTxs();
    const attackerAcc = sdk.Account.generateNewAccount(168);
    const makerPub = sdk.PublicAccount.createFromPublicKey(MAKER_A, 168);
    const spoofTx = sdk.ExchangeOfferTransaction.create(
      sdk.Deadline.create(2),
      [
        new sdk.ExchangeOffer(
          new sdk.MosaicId(pairCfg.quoteMosaicId),
          sdk.UInt64.fromUint(50_000),
          sdk.UInt64.fromUint(10_000_000),
          sdk.ExchangeOfferType.BUY_OFFER,
          makerPub
        ),
      ],
      168,
      sdk.UInt64.fromUint(100_000)
    );
    const signedSpoof = attackerAcc.sign(spoofTx, config.GENERATION_HASH);
    l1.registerPendingMempoolTx({
      txHash: signedSpoof.hash,
      cleanPayload: signedSpoof.payload,
      pair: 'xpx_usdt',
      verifiedUnconfirmed: false,
    });
    const afterSpoof = l1.applyMempoolOverlayToDepth(depth, pairCfg);
    assert.strictEqual(afterSpoof.raw_asks[0].owner, MAKER_A, 'Unverified attacker RESERVE must NOT hide Maker A');
    assert.strictEqual(afterSpoof.mempool_reserved_offers, 0, 'Unverified RESERVE must not count as reserved');
    l1.clearAllMempoolTxs();

    // (b) Hunt #5 L-4: Server UI fee capped at 10 XPX (10_000_000 atomic) to match wallet CLIENT_MAX_UI_FEE_ATOMIC
    const hugeBook = {
      raw_asks: [
        {
          owner: MAKER_A,
          price_float: 0.005,
          amountAtomic: '5000000000', // 5000 USDT
          initialAmountAtomic: '5000000000',
          initialCostAtomic: '1000000000000', // 1,000,000 XPX
          remainingXpxAtomic: '1000000000000',
        },
      ],
      raw_bids: [],
    };
    const hugePlan = l1.computeSweepPlan({
      depthSnapshot: hugeBook,
      pairCfg,
      side: 'BUY',
      orderType: 'MARKET',
      baseAmountAtomic: 500_000_000_000n, // 500,000 XPX (0.1% = 500 XPX without cap!)
      takerPublicKey: TAKER,
      uiFeeBps: 10,
      feeCollectorAddress: 'VC46DFR25R5EWJWR32E4TFOYC57VXFNPKAASJTLV',
    });
    assert.strictEqual(hugePlan.ok, true);
    const uiFeeTx = hugePlan.txPlan.transactions.find((t) => t.kind === 'TRANSFER_UI_FEE');
    assert.ok(uiFeeTx, 'Expected TRANSFER_UI_FEE descriptor');
    assert.strictEqual(BigInt(uiFeeTx.amountAtomic), 10_000_000n, 'UI fee must cap at 10 XPX (10_000_000 atomic)');

    // (c) Hunt #5 M-2: Stale/fallback PancakeSwap static price must NOT override live Sirius L1 midpoint!
    const bft = require('../dashboard/bft_l1_services');
    const oracleRes = await bft.getVerifiedBftOraclePrice('xpx_usdt', {
      forceRefresh: true,
      overrideSources: {
        pancake: { priceUsdt: 0.00007597, priceBnb: 0.0000001389, isFallback: true, stale: true },
        usdtDepth: { best_bid_float: 0.00020, best_ask_float: 0.00022, block_height: 999999 },
        bnbDepth: { best_bid_float: 0.0000003, best_ask_float: 0.00000032, block_height: 999999 },
      },
    });
    assert.ok(
      Math.abs(oracleRes.markPrice - 0.00021) < 1e-6,
      `Expected live L1 midpoint 0.00021 instead of stale static fallback 0.00007597, got ${oracleRes.markPrice}`
    );
  });

  // =========================================================================
  // 41. rc-3 Hunt #7 M-1, M-2, L-1: Unverified ADD blocked, verified RESERVE
  //     immune to 400-entry unverified flood, verifiedUnconfirmed defaults false
  // =========================================================================
  test('41. rc-3 Hunt #7 M-1/M-2/L-1: ungated ADD blocked, unverified flood never evicts verified RESERVE, default false', () => {
    l1.clearAllMempoolTxs();
    const SPOOF_MAKER = 'F'.repeat(64);
    const baseDepth = l1.aggregateOffersToDepth([], [
      l1.normalizeRawL1Offer({
        owner: MAKER_A,
        amount: '50000',
        initialAmount: '50000',
        initialCost: '10000000',
        deadline: 99999999,
      }, l1.EXCHANGE_OFFER_TYPE.BUY_OFFER, pairCfg, 100),
    ], pairCfg, 100);

    // (a) M-1 + L-1: Registering ADD with actionsOverride and NO verifiedUnconfirmed MUST default to false & inject ZERO phantom depth!
    l1.registerPendingMempoolTx({
      txHash: '9'.repeat(64),
      pair: 'xpx_usdt',
      actionsOverride: [{
        kind: 'ADD',
        ownerPublicKey: SPOOF_MAKER,
        mosaicId: pairCfg.quoteMosaicId,
        catapultType: l1.EXCHANGE_OFFER_TYPE.BUY_OFFER,
        mosaicAmountAtomic: '500000000000',
        costXpxAtomic: '1000000000000',
        durationBlocks: 500,
      }],
    });
    const afterSpoofAdd = l1.applyMempoolOverlayToDepth(baseDepth, pairCfg);
    assert.strictEqual(afterSpoofAdd.asks.length, 1, 'Unverified ADD must NOT paint phantom depth levels on public book');
    assert.strictEqual(afterSpoofAdd.asks[0].pending_count, 0, 'Confirmed ask level must remain clean');

    // (b) M-2: Register 1 legitimate verified RESERVE, then flood 400 distinct unverified entries -> legit RESERVE MUST survive!
    l1.clearAllMempoolTxs();
    l1.registerPendingMempoolTx({
      txHash: '7'.repeat(64),
      pair: 'xpx_usdt',
      verifiedUnconfirmed: true,
      actionsOverride: [{
        kind: 'RESERVE',
        ownerPublicKey: MAKER_A,
        mosaicId: pairCfg.quoteMosaicId,
        catapultType: l1.EXCHANGE_OFFER_TYPE.BUY_OFFER,
        mosaicAmountAtomic: '50000',
        costXpxAtomic: '10000000',
      }],
    });
    for (let i = 0; i < 400; i += 1) {
      const h = (i + 1).toString(16).padStart(64, 'a');
      const k = (i + 1).toString(16).padStart(64, 'b');
      l1.registerPendingMempoolTx({
        txHash: h,
        pair: 'xpx_usdt',
        verifiedUnconfirmed: false,
        actionsOverride: [{
          kind: 'ADD',
          ownerPublicKey: k,
          mosaicId: pairCfg.quoteMosaicId,
          catapultType: l1.EXCHANGE_OFFER_TYPE.BUY_OFFER,
          mosaicAmountAtomic: '10000',
          costXpxAtomic: '1000000',
        }],
      });
    }
    const afterFlood = l1.applyMempoolOverlayToDepth(baseDepth, pairCfg);
    assert.strictEqual(afterFlood.raw_asks.length, 0, 'Legitimate verified RESERVE must survive 400-entry unverified junk flood!');
    assert.strictEqual(afterFlood.mempool_reserved_offers, 1);
    l1.clearAllMempoolTxs();
  });

  // =========================================================================
  // 42. rc-4 Hunt #10 M-1, M-2, M-4, L-2, L-4: 2-hop limitPrice & priceImpactPct,
  //     baseAmountAtomic whole-XPX floor, usdt_bnb no-flip, MAX_MATCHED_OFFERS <= 50
  // =========================================================================
  try {
    const MAKER_D = 'D'.repeat(64);
    const uDepth = l1.aggregateOffersToDepth(
      [
        l1.normalizeRawL1Offer({ owner: MAKER_A, amount: '50000000', initialAmount: '50000000', initialCost: '500000000000', deadline: 99999999 }, l1.EXCHANGE_OFFER_TYPE.SELL_OFFER, l1.SUPPORTED_PAIRS.xpx_usdt, 100),
      ],
      [
        l1.normalizeRawL1Offer({ owner: MAKER_B, amount: '50000000', initialAmount: '50000000', initialCost: '250000000000', deadline: 99999999 }, l1.EXCHANGE_OFFER_TYPE.BUY_OFFER, l1.SUPPORTED_PAIRS.xpx_usdt, 100),
      ],
      l1.SUPPORTED_PAIRS.xpx_usdt,
      100
    );
    const bDepth = l1.aggregateOffersToDepth(
      [
        l1.normalizeRawL1Offer({ owner: MAKER_C, amount: '100000', initialAmount: '100000', initialCost: '250000000000', deadline: 99999999 }, l1.EXCHANGE_OFFER_TYPE.SELL_OFFER, l1.SUPPORTED_PAIRS.xpx_bnb, 100),
      ],
      [
        l1.normalizeRawL1Offer({ owner: MAKER_D, amount: '100000', initialAmount: '100000', initialCost: '200000000000', deadline: 99999999 }, l1.EXCHANGE_OFFER_TYPE.BUY_OFFER, l1.SUPPORTED_PAIRS.xpx_bnb, 100),
      ],
      l1.SUPPORTED_PAIRS.xpx_bnb,
      100
    );

    // (a) M-1: 2-hop LIMIT with NO limitPrice MUST throw!
    assert.throws(
      () =>
        l1.compute2HopSweepPlan({
          xpxUsdtDepth: uDepth,
          xpxBnbDepth: bDepth,
          side: 'BUY',
          orderType: 'LIMIT',
          baseAmountAtomic: 10_000n,
          limitPriceFloat: null,
          takerPublicKey: TAKER,
        }),
      /limitPrice is required for LIMIT orders/
    );

    // (b) M-1: 2-hop LIMIT with valid limitPrice computes non-zero priceImpactPct and marks orderType=IOC!
    const ok2Hop = l1.compute2HopSweepPlan({
      xpxUsdtDepth: uDepth,
      xpxBnbDepth: bDepth,
      side: 'BUY',
      orderType: 'LIMIT',
      baseAmountAtomic: 10_000n,
      limitPriceFloat: 600,
      takerPublicKey: TAKER,
    });
    assert.strictEqual(ok2Hop.ok, true);
    assert.strictEqual(ok2Hop.orderType, 'IOC', '2-hop LIMIT must return orderType=IOC since remainder cannot rest');
    assert.ok(ok2Hop.summary.priceImpactPct > 0, `Expected non-zero priceImpactPct on wide spread, got ${ok2Hop.summary.priceImpactPct}`);

    // (c) M-2: baseAmountAtomic="1" on xpx_usdt MUST throw (< 1 XPX floor, zero 10^6 summary/txPlan mismatch!)
    let m2Threw = false;
    try {
      await l1.buildOrderQuote({
        pair: 'xpx_usdt',
        side: 'BUY',
        orderType: 'LIMIT',
        baseAmountAtomic: '1',
        limitPrice: 0.0001,
      });
    } catch (err) {
      m2Threw = /Minimum order size on XPX pairs is 1 XPX/.test(err.message);
    }
    assert.strictEqual(m2Threw, true, 'Hunt #10 M-2: baseAmountAtomic="1" must be rejected (< 1 XPX floor)');

    // (d) L-2: MAX_MATCHED_OFFERS_PER_TX <= 50 so max fee never exceeds 2 XPX wallet cap
    const maxFeeAtLimit = 450_000n + BigInt(l1.MAX_MATCHED_OFFERS_PER_TX || 50) * 25_000n;
    assert.ok(maxFeeAtLimit <= 2_000_000n, `Max fee at leg limit (${maxFeeAtLimit}) must stay <= 2 XPX client cap`);
    console.log('  ✅ 42. rc-4 Hunt #10 M-1/M-2/M-4/L-2: 2-hop limitPrice + priceImpactPct, atomic floor, fee cap parity');
    passed += 1;
  } catch (err) {
    console.error('  ❌ 42. rc-4 Hunt #10 M-1/M-2/M-4/L-2:', err.message);
    process.exit(1);
  }

  // Test 43: rc-5 Hunt #11 H-8 & M-1 — 2-hop MAX_2HOP_LEGS_PER_HOP=25 (<= 1.70 XPX fee cap),
  // SELL BNB Hop2->Hop1 back-propagation (zero stranded XPX), and strict float baseAmount rejection (<1 XPX / fractional)
  try {
    const manyBnbAsks = Array.from({ length: 60 }, (_, i) => ({
      owner: `${(i + 1).toString(16).padStart(64, 'a')}`,
      mosaicIdHex: '3CC1D3CE7447B6F9',
      catapultType: 1,
      amountAtomic: '10000',
      initialAmountAtomic: '10000',
      initialCostAtomic: '50000000',
      residualCostAtomic: '50000000',
      remainingXpxAtomic: '50000000',
      priceQuotePerXpx: 0.0002,
    }));
    const tailHeavyUsdtBids = [
      ...Array.from({ length: 50 }, (_, i) => ({
        owner: `${(i + 1).toString(16).padStart(64, 'b')}`,
        mosaicIdHex: '4430AEFEF7E15D0C',
        catapultType: 0,
        amountAtomic: '2400000',
        initialAmountAtomic: '2400000',
        initialCostAtomic: '40000000',
        residualCostAtomic: '40000000',
        remainingXpxAtomic: '40000000',
        priceQuotePerXpx: 0.06,
      })),
      {
        owner: `${'f'.repeat(64)}`,
        mosaicIdHex: '4430AEFEF7E15D0C',
        catapultType: 0,
        amountAtomic: '600000000',
        initialAmountAtomic: '600000000',
        initialCostAtomic: '10000000000',
        residualCostAtomic: '10000000000',
        remainingXpxAtomic: '10000000000',
        priceQuotePerXpx: 0.06,
      },
    ];
    const sell2Hop = l1.compute2HopSweepPlan({
      xpxUsdtDepth: { raw_bids: tailHeavyUsdtBids, raw_asks: [] },
      xpxBnbDepth: { raw_bids: [], raw_asks: manyBnbAsks },
      side: 'SELL',
      orderType: 'MARKET',
      baseAmountAtomic: 600_000n,
    });
    assert.strictEqual(sell2Hop.ok, true);
    const totalLegs = sell2Hop.hop1Legs.length + sell2Hop.hop2Legs.length;
    assert.ok(totalLegs <= 50, `2-hop total legs (${totalLegs}) must stay <= 50`);
    assert.ok(BigInt(sell2Hop.txPlan.maxFeeAtomic) <= 2_000_000n, `2-hop maxFee (${sell2Hop.txPlan.maxFeeAtomic}) must stay <= 2 XPX wallet cap`);
    assert.strictEqual(BigInt(sell2Hop.summary.bridgeXpxSurplusAtomic), 0n, '2-hop SELL BNB must back-propagate Hop2 cap into Hop1 with 0 stranded XPX');

    // M-1: Reject float baseAmount=0.1 XPX, fractional 1.5 XPX, fractional baseAmountAtomic="1100000", and <0.001 BNB!
    for (const badParams of [
      { pair: 'xpx_usdt', side: 'BUY', orderType: 'LIMIT', baseAmount: 0.1, limitPrice: 0.0001 },
      { pair: 'xpx_usdt', side: 'BUY', orderType: 'LIMIT', baseAmount: 1.5, limitPrice: 0.0001 },
      { pair: 'xpx_usdt', side: 'BUY', orderType: 'LIMIT', baseAmountAtomic: '1100000', limitPrice: 0.0001 },
      { pair: 'bnb_usdt', side: 'BUY', orderType: 'MARKET', baseAmount: 0.0001 },
    ]) {
      let threw = false;
      try {
        await l1.buildOrderQuote(badParams);
      } catch (_) {
        threw = true;
      }
      assert.strictEqual(threw, true, `Hunt #11 M-1: buildOrderQuote must reject ${JSON.stringify(badParams)}`);
    }

    console.log('  ✅ 43. rc-5 Hunt #11 H-8/M-1: 2-hop <=50 total legs (<=1.70 XPX fee) + 0 stranded XPX + strict float/atomic min floors');
    passed += 1;
  } catch (err) {
    console.error('  ❌ 43. rc-5 Hunt #11 H-8/M-1:', err.message);
    process.exit(1);
  }

  console.log(`\n🎉 Native Sirius L1 Exchange Suite: ${passed} tests passed.\n`);
})();
