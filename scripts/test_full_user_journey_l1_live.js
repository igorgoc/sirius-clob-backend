#!/usr/bin/env node
/**
 * Full Live User-Journey End-to-End Test for Sirius Native L1 DEX
 * Tests directly against LIVE Render backend (https://sirius-clob-backend.onrender.com)
 * and LIVE Sirius Testnet 2 blockchain:
 *
 *   1. Brand-new Wallet Creation (Wallet A & Wallet B — 0 XPX, 0 USDT, 0 BNB)
 *   2. Live Faucet Claim (verifying +50 XPX, +100 USDT, +0.1 BNB on-chain for BOTH wallets)
 *   3. Place Resting Limit Orders (XPX/USDT SELL Limit inside spread + XPX/BNB BUY Limit)
 *   4. Partial Fill (Wallet B Market-Buys 40% of Wallet A's resting 20 XPX Limit Ask)
 *   5. Place Market Orders (XPX/USDT Market SELL, XPX/BNB Market BUY, 2-Hop BNB/USDT Market BUY)
 *   6. Cancel Remaining Partially-Filled & Resting Limit Orders + verify full on-chain refund!
 */

'use strict';

const assert = require('assert');
const sdk = require('tsjs-xpx-chain-sdk');
const {
  Account,
  AddExchangeOffer,
  AddExchangeOfferTransaction,
  AggregateTransaction,
  Deadline,
  ExchangeOffer,
  ExchangeOfferTransaction,
  ExchangeOfferType,
  MosaicId,
  PublicAccount,
  RemoveExchangeOffer,
  RemoveExchangeOfferTransaction,
  UInt64,
} = sdk;

const API_BASE = (process.env.L1_TEST_API_BASE || 'https://sirius-clob-backend.onrender.com').replace(/\/+$/, '');
const NET_TYPE = 168; // Sirius Testnet 2

function uint64FromDec(v) {
  const bi = BigInt(String(v || '0'));
  return new UInt64([Number(bi & 0xffffffffn), Number((bi >> 32n) & 0xffffffffn)]);
}

function buildAndSignL1TxPlan(signer, txPlan) {
  const netType = txPlan.networkType;
  const rawFee = BigInt(String(txPlan.maxFeeAtomic || '250000'));
  const minFastFee = txPlan.transactions.length > 1 ? 450_000n : 250_000n;
  const maxFee = uint64FromDec(rawFee > minFastFee ? rawFee : minFastFee);
  const buildOne = (desc, fee) => {
    const dl = Deadline.create();
    if (desc.kind === 'EXCHANGE_OFFER') {
      const offers = desc.offers.map(
        (o) =>
          new ExchangeOffer(
            new MosaicId(o.mosaicId),
            uint64FromDec(o.mosaicAmount),
            uint64FromDec(o.cost),
            Number(o.type) === 1 ? ExchangeOfferType.BUY_OFFER : ExchangeOfferType.SELL_OFFER,
            PublicAccount.createFromPublicKey(o.ownerPublicKey, netType)
          )
      );
      return ExchangeOfferTransaction.create(dl, offers, netType, fee);
    }
    if (desc.kind === 'ADD_EXCHANGE_OFFER') {
      const offers = desc.offers.map(
        (o) =>
          new AddExchangeOffer(
            new MosaicId(o.mosaicId),
            uint64FromDec(o.mosaicAmount),
            uint64FromDec(o.cost),
            Number(o.type) === 1 ? ExchangeOfferType.BUY_OFFER : ExchangeOfferType.SELL_OFFER,
            uint64FromDec(o.duration || '57600')
          )
      );
      return AddExchangeOfferTransaction.create(dl, offers, netType, fee);
    }
    if (desc.kind === 'REMOVE_EXCHANGE_OFFER') {
      const offers = desc.offers.map(
        (o) =>
          new RemoveExchangeOffer(
            new MosaicId(o.mosaicId),
            Number(o.offerType ?? o.type) === 1 ? ExchangeOfferType.BUY_OFFER : ExchangeOfferType.SELL_OFFER
          )
      );
      return RemoveExchangeOfferTransaction.create(dl, offers, netType, fee);
    }
    throw new Error(`Unsupported tx descriptor kind: ${desc.kind}`);
  };

  let tx;
  if (txPlan.transactions.length === 1) {
    tx = buildOne(txPlan.transactions[0], maxFee);
  } else {
    const inners = txPlan.transactions.map((d) =>
      buildOne(d, UInt64.fromUint(0)).toAggregateV1(signer.publicAccount)
    );
    tx = AggregateTransaction.createCompleteV1(Deadline.create(), inners, netType, [], maxFee);
  }
  return signer.sign(tx, txPlan.generationHash);
}

async function apiJson(method, pathUrl, body = null) {
  const opts = { method, headers: { 'Content-Type': 'application/json' } };
  if (body) opts.body = JSON.stringify(body);
  const res = await fetch(`${API_BASE}${pathUrl}`, opts);
  const data = await res.json();
  return { status: res.status, data };
}

async function waitConfirmed(txHash, label, pair = null, timeoutMs = 150000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const q = pair ? `?hash=${txHash}&pair=${pair}` : `?hash=${txHash}`;
    const { data } = await apiJson('GET', `/api/l1-exchange/tx-status${q}`);
    if (data && data.group === 'confirmed') {
      return { height: data.height, status: data.status, confirmSec: Number(((Date.now() - start) / 1000).toFixed(1)) };
    }
    if (data && data.group === 'failed') {
      throw new Error(`${label} FAILED on-chain: ${data.status} (hash=${txHash})`);
    }
    await new Promise((r) => setTimeout(r, 2500));
  }
  throw new Error(`${label} timed out after ${timeoutMs}ms (hash=${txHash})`);
}

async function getBalances(address) {
  const { data } = await apiJson('GET', `/api/clob/account/onchain-balance?address=${address}`);
  assert.strictEqual(data.ok, true, `Balance lookup failed for ${address}: ${JSON.stringify(data)}`);
  return {
    xpx: Number(data.balances.xpx || 0),
    usdt: Number(data.balances.usdt || 0),
    bnb: Number(data.balances.bnb || 0),
  };
}

(async () => {
  console.log(`\n🧪 FULL LIVE L1 EXCHANGE USER JOURNEY TEST`);
  console.log(`🌐 Target API: ${API_BASE}\n`);
  const report = {};

  // =========================================================================
  // STEP 1: Brand-New Wallet Creation (Wallet A = Maker, Wallet B = Taker)
  // =========================================================================
  console.log('--- STEP 1: Fresh Wallet Creation ---');
  const walletA = Account.generateNewAccount(NET_TYPE);
  const walletB = Account.generateNewAccount(NET_TYPE);
  const balA0 = await getBalances(walletA.address.plain());
  const balB0 = await getBalances(walletB.address.plain());
  assert.strictEqual(balA0.xpx, 0);
  assert.strictEqual(balA0.usdt, 0);
  assert.strictEqual(balA0.bnb, 0);
  assert.strictEqual(balB0.xpx, 0);
  console.log(`  ✅ Wallet A created: ${walletA.address.plain()} (0 XPX, 0 USDT, 0 BNB)`);
  console.log(`  ✅ Wallet B created: ${walletB.address.plain()} (0 XPX, 0 USDT, 0 BNB)\n`);
  report.wallets = {
    walletA: walletA.address.plain(),
    walletB: walletB.address.plain(),
  };

  // =========================================================================
  // STEP 2: Live Faucet Claim (XPX + USDT + BNB) for BOTH Wallets
  // =========================================================================
  console.log('--- STEP 2: Live Faucet Claim (XPX, USDT, BNB) ---');
  const fA = await apiJson('POST', '/api/clob/faucet', {
    publicKey: walletA.publicKey,
    address: walletA.address.plain(),
    directL1: true,
  });
  assert.strictEqual(fA.data.ok, true, `Wallet A faucet failed: ${JSON.stringify(fA.data)}`);
  console.log(`  💧 Wallet A faucet announced: ${fA.data.txHash.slice(0, 16)}... (${fA.data.message})`);

  const fB = await apiJson('POST', '/api/clob/faucet', {
    publicKey: walletB.publicKey,
    address: walletB.address.plain(),
    directL1: true,
  });
  assert.strictEqual(fB.data.ok, true, `Wallet B faucet failed: ${JSON.stringify(fB.data)}`);
  console.log(`  💧 Wallet B faucet announced: ${fB.data.txHash.slice(0, 16)}... (${fB.data.message})`);

  const [confFA, confFB] = await Promise.all([
    waitConfirmed(fA.data.txHash, 'Faucet Wallet A'),
    waitConfirmed(fB.data.txHash, 'Faucet Wallet B'),
  ]);
  const balA1 = await getBalances(walletA.address.plain());
  const balB1 = await getBalances(walletB.address.plain());
  assert.strictEqual(balA1.xpx, 50, `Expected 50 XPX for Wallet A, got ${balA1.xpx}`);
  assert.strictEqual(balA1.usdt, 100, `Expected 100 USDT for Wallet A, got ${balA1.usdt}`);
  assert.strictEqual(balA1.bnb, 0.1, `Expected 0.1 BNB for Wallet A, got ${balA1.bnb}`);
  assert.strictEqual(balB1.xpx, 50, `Expected 50 XPX for Wallet B, got ${balB1.xpx}`);
  assert.strictEqual(balB1.usdt, 100, `Expected 100 USDT for Wallet B, got ${balB1.usdt}`);
  assert.strictEqual(balB1.bnb, 0.1, `Expected 0.1 BNB for Wallet B, got ${balB1.bnb}`);
  console.log(`  ✅ Wallet A confirmed (blk ${confFA.height}, ${confFA.confirmSec}s): ${balA1.xpx} XPX | ${balA1.usdt} USDT | ${balA1.bnb} BNB`);
  console.log(`  ✅ Wallet B confirmed (blk ${confFB.height}, ${confFB.confirmSec}s): ${balB1.xpx} XPX | ${balB1.usdt} USDT | ${balB1.bnb} BNB\n`);
  report.faucet = {
    walletATx: fA.data.txHash,
    walletABlock: confFA.height,
    walletBTx: fB.data.txHash,
    walletBBlock: confFB.height,
    balancesReceived: balA1,
  };

  // =========================================================================
  // STEP 3: Place Resting Limit Orders (Wallet A on XPX/USDT & XPX/BNB)
  // =========================================================================
  console.log('--- STEP 3: Place Resting Limit Orders (Wallet A) ---');
  const { data: usdtDepth } = await apiJson('GET', '/api/l1-exchange/depth?pair=xpx_usdt&refresh=1');
  const { data: bnbDepth } = await apiJson('GET', '/api/l1-exchange/depth?pair=xpx_bnb&refresh=1');
  const bestBidUsdt = Number(usdtDepth.best_bid_float || 0.000074);
  const bestAskUsdt = Number(usdtDepth.best_ask_float || 0.000076);
  // Place Wallet A SELL Limit strictly inside the spread so it becomes #1 top-of-book Ask (non-crossing!)
  const limitAskPrice = Number(((bestBidUsdt + bestAskUsdt) / 2).toFixed(7));
  const passiveBnbBidPrice = Number((Number(bnbDepth.best_bid_float || 0.00000012) * 0.85).toFixed(8));
  console.log(`  📘 Live XPX/USDT book: Best Bid=$${bestBidUsdt} | Best Ask=$${bestAskUsdt} -> placing Wallet A Limit SELL 20 XPX @ $${limitAskPrice}`);
  console.log(`  📘 Live XPX/BNB book:  Best Bid=${bnbDepth.best_bid_float} -> placing Wallet A passive Limit BUY 15 XPX @ ${passiveBnbBidPrice} BNB`);

  const { data: qLimUsdt } = await apiJson('POST', '/api/l1-exchange/quote', {
    pair: 'xpx_usdt',
    side: 'SELL',
    orderType: 'POST_ONLY',
    baseAmount: 20,
    limitPrice: limitAskPrice,
    takerPublicKey: walletA.publicKey,
  });
  assert.strictEqual(qLimUsdt.ok, true, `XPX/USDT Limit SELL quote failed: ${JSON.stringify(qLimUsdt)}`);
  const signedLimUsdt = buildAndSignL1TxPlan(walletA, qLimUsdt.txPlan);
  const { data: annLimUsdt } = await apiJson('POST', '/api/l1-exchange/announce', {
    payload: signedLimUsdt.payload,
    hash: signedLimUsdt.hash,
    pair: 'xpx_usdt',
  });
  assert.strictEqual(annLimUsdt.ok, true, `Announce XPX/USDT Limit SELL failed: ${JSON.stringify(annLimUsdt)}`);

  const { data: qLimBnb } = await apiJson('POST', '/api/l1-exchange/quote', {
    pair: 'xpx_bnb',
    side: 'BUY',
    orderType: 'POST_ONLY',
    baseAmount: 15,
    limitPrice: passiveBnbBidPrice,
    takerPublicKey: walletA.publicKey,
  });
  assert.strictEqual(qLimBnb.ok, true, `XPX/BNB Limit BUY quote failed: ${JSON.stringify(qLimBnb)}`);
  const signedLimBnb = buildAndSignL1TxPlan(walletA, qLimBnb.txPlan);
  const { data: annLimBnb } = await apiJson('POST', '/api/l1-exchange/announce', {
    payload: signedLimBnb.payload,
    hash: signedLimBnb.hash,
    pair: 'xpx_bnb',
  });
  assert.strictEqual(annLimBnb.ok, true, `Announce XPX/BNB Limit BUY failed: ${JSON.stringify(annLimBnb)}`);

  const [confLimUsdt, confLimBnb] = await Promise.all([
    waitConfirmed(signedLimUsdt.hash, 'Wallet A XPX/USDT Limit SELL', 'xpx_usdt'),
    waitConfirmed(signedLimBnb.hash, 'Wallet A XPX/BNB Limit BUY', 'xpx_bnb'),
  ]);

  const { data: offersAfterPlace } = await apiJson('GET', `/api/l1-exchange/offers?account=${walletA.publicKey}`);
  assert.strictEqual(offersAfterPlace.ok, true);
  assert.strictEqual(offersAfterPlace.offers.length, 2, `Expected 2 active offers for Wallet A, got ${offersAfterPlace.offers.length}`);
  console.log(`  ✅ Limit SELL 20 XPX @ $${limitAskPrice} confirmed (blk ${confLimUsdt.height}, ${annLimUsdt.broadcastLatencyMs}ms announce)`);
  console.log(`  ✅ Limit BUY  15 XPX @ ${passiveBnbBidPrice} BNB confirmed (blk ${confLimBnb.height}, ${annLimBnb.broadcastLatencyMs}ms announce)`);
  console.log(`  ✅ Wallet A active L1 offers verified on-chain: ${offersAfterPlace.offers.length} open orders\n`);
  report.limitOrders = {
    xpxUsdtSellHash: signedLimUsdt.hash,
    xpxUsdtSellBlock: confLimUsdt.height,
    xpxUsdtSellPrice: limitAskPrice,
    xpxBnbBuyHash: signedLimBnb.hash,
    xpxBnbBuyBlock: confLimBnb.height,
    xpxBnbBuyPrice: passiveBnbBidPrice,
  };

  // =========================================================================
  // STEP 4: Partial Fill (Wallet B Market-Buys 8 XPX of Wallet A's 20 XPX Ask)
  // =========================================================================
  console.log('--- STEP 4: Partial Fill (Wallet B Market-Buys 8 XPX against Wallet A 20 XPX Limit Ask) ---');
  const balABeforeFill = await getBalances(walletA.address.plain());
  const balBBeforeFill = await getBalances(walletB.address.plain());

  const { data: qPartial } = await apiJson('POST', '/api/l1-exchange/quote', {
    pair: 'xpx_usdt',
    side: 'BUY',
    orderType: 'MARKET',
    baseAmount: 8,
    takerPublicKey: walletB.publicKey,
    forceRefresh: true,
  });
  assert.strictEqual(qPartial.ok, true, `Partial fill quote failed: ${JSON.stringify(qPartial)}`);
  assert.strictEqual(qPartial.legs.length, 1, `Expected 1 leg matching Wallet A, got ${qPartial.legs.length}`);
  assert.strictEqual(
    qPartial.legs[0].makerPublicKey,
    walletA.publicKey.toUpperCase(),
    `Expected Wallet B to match Wallet A (${walletA.publicKey}), matched ${qPartial.legs[0].makerPublicKey}`
  );
  assert.strictEqual(qPartial.legs[0].isFullMakerFill, false, 'Expected PARTIAL maker fill (not full fill)');

  const signedPartial = buildAndSignL1TxPlan(walletB, qPartial.txPlan);
  const { data: annPartial } = await apiJson('POST', '/api/l1-exchange/announce', {
    payload: signedPartial.payload,
    hash: signedPartial.hash,
    pair: 'xpx_usdt',
  });
  assert.strictEqual(annPartial.ok, true);
  const confPartial = await waitConfirmed(signedPartial.hash, 'Wallet B Partial Fill Market BUY', 'xpx_usdt');

  const { data: offersAfterPartial } = await apiJson('GET', `/api/l1-exchange/offers?account=${walletA.publicKey}&pair=xpx_usdt`);
  assert.strictEqual(offersAfterPartial.offers.length, 1, 'Wallet A partially filled offer must remain open');
  const partialOffer = offersAfterPartial.offers[0];
  assert.ok(partialOffer.filledPct > 30 && partialOffer.filledPct < 50, `Expected ~40% filled, got ${partialOffer.filledPct}%`);
  assert.ok(partialOffer.remainingXpxFloat > 11 && partialOffer.remainingXpxFloat < 13, `Expected ~12 XPX remaining, got ${partialOffer.remainingXpxFloat}`);

  const balAAfterFill = await getBalances(walletA.address.plain());
  const balBAfterFill = await getBalances(walletB.address.plain());
  const makerUsdtGained = Number((balAAfterFill.usdt - balABeforeFill.usdt).toFixed(6));
  const takerXpxGained = Number((balBAfterFill.xpx - balBBeforeFill.xpx).toFixed(6));
  assert.ok(makerUsdtGained > 0, `Maker Wallet A should receive USDT, got delta=${makerUsdtGained}`);
  assert.ok(takerXpxGained > 7, `Taker Wallet B should gain ~8 XPX minus tiny gas, got delta=${takerXpxGained}`);

  console.log(`  ✅ PARTIAL FILL CONFIRMED (blk ${confPartial.height}, ${annPartial.broadcastLatencyMs}ms announce):`);
  console.log(`     • Wallet A Limit Ask status: ${partialOffer.filledPct}% filled | ${partialOffer.remainingXpxFloat.toFixed(4)} XPX remaining open on L1`);
  console.log(`     • Wallet A USDT received: +${makerUsdtGained} USDT | Wallet B XPX gained: +${takerXpxGained} XPX\n`);
  report.partialFill = {
    txHash: signedPartial.hash,
    block: confPartial.height,
    broadcastLatencyMs: annPartial.broadcastLatencyMs,
    makerFilledPct: partialOffer.filledPct,
    makerRemainingXpx: Number(partialOffer.remainingXpxFloat.toFixed(6)),
    makerUsdtReceived: makerUsdtGained,
    takerXpxNetDelta: takerXpxGained,
  };

  // =========================================================================
  // STEP 5: Cancel Orders (Partially-Filled XPX/USDT SELL + Resting XPX/BNB BUY)
  //         Run BEFORE 2-Hop Market Buy so we cancel the exact partially-filled 12 XPX Ask!
  // =========================================================================
  console.log('--- STEP 5: Cancel Orders & Verify On-Chain Refund (Wallet A) ---');
  const balABeforeCancel = await getBalances(walletA.address.plain());

  const { data: cPlanUsdt } = await apiJson('POST', '/api/l1-exchange/cancel-plan', {
    account: walletA.publicKey,
    pair: 'xpx_usdt',
    side: 'SELL',
  });
  assert.strictEqual(cPlanUsdt.ok, true, `Cancel plan XPX/USDT failed: ${JSON.stringify(cPlanUsdt)}`);
  const signedCancelUsdt = buildAndSignL1TxPlan(walletA, cPlanUsdt.txPlan);
  const { data: annCancelUsdt } = await apiJson('POST', '/api/l1-exchange/announce', {
    payload: signedCancelUsdt.payload,
    hash: signedCancelUsdt.hash,
    pair: 'xpx_usdt',
  });
  assert.strictEqual(annCancelUsdt.ok, true);

  const { data: cPlanBnb } = await apiJson('POST', '/api/l1-exchange/cancel-plan', {
    account: walletA.publicKey,
    pair: 'xpx_bnb',
    side: 'BUY',
  });
  assert.strictEqual(cPlanBnb.ok, true, `Cancel plan XPX/BNB failed: ${JSON.stringify(cPlanBnb)}`);
  const signedCancelBnb = buildAndSignL1TxPlan(walletA, cPlanBnb.txPlan);
  const { data: annCancelBnb } = await apiJson('POST', '/api/l1-exchange/announce', {
    payload: signedCancelBnb.payload,
    hash: signedCancelBnb.hash,
    pair: 'xpx_bnb',
  });
  assert.strictEqual(annCancelBnb.ok, true);

  const [confCancelUsdt, confCancelBnb] = await Promise.all([
    waitConfirmed(signedCancelUsdt.hash, 'Cancel partially-filled XPX/USDT SELL', 'xpx_usdt'),
    waitConfirmed(signedCancelBnb.hash, 'Cancel resting XPX/BNB BUY', 'xpx_bnb'),
  ]);

  const balAAfterCancel = await getBalances(walletA.address.plain());
  const { data: offersAfterCancel } = await apiJson('GET', `/api/l1-exchange/offers?account=${walletA.publicKey}`);
  assert.strictEqual(offersAfterCancel.offers.length, 0, `Expected 0 open offers after cancel, got ${offersAfterCancel.offers.length}`);
  const xpxRefunded = Number((balAAfterCancel.xpx - balABeforeCancel.xpx).toFixed(6));
  assert.ok(xpxRefunded > 11, `Expected ~12 XPX refunded minus gas, got ${xpxRefunded}`);

  console.log(`  ✅ Cancelled partially-filled XPX/USDT SELL (blk ${confCancelUsdt.height}, ${annCancelUsdt.broadcastLatencyMs}ms)`);
  console.log(`  ✅ Cancelled resting XPX/BNB BUY            (blk ${confCancelBnb.height}, ${annCancelBnb.broadcastLatencyMs}ms)`);
  console.log(`  ✅ Refund verified on-chain: Wallet A XPX +${xpxRefunded} XPX unlocked | Active offers: ${offersAfterCancel.offers.length}\n`);
  report.cancellations = {
    cancelUsdtHash: signedCancelUsdt.hash,
    cancelUsdtBlock: confCancelUsdt.height,
    cancelBnbHash: signedCancelBnb.hash,
    cancelBnbBlock: confCancelBnb.height,
    xpxUnlockedNetOfGas: xpxRefunded,
    remainingOpenOffers: offersAfterCancel.offers.length,
  };

  // =========================================================================
  // STEP 6: Place Market Orders (XPX/USDT SELL, XPX/BNB BUY, 2-Hop BNB/USDT BUY)
  // =========================================================================
  console.log('--- STEP 6: Place Market Orders (XPX/USDT SELL, XPX/BNB BUY, 2-Hop BNB/USDT BUY) ---');
  // 6A. Market SELL 5 XPX on XPX/USDT
  const { data: qMktSellUsdt } = await apiJson('POST', '/api/l1-exchange/quote', {
    pair: 'xpx_usdt',
    side: 'SELL',
    orderType: 'MARKET',
    baseAmount: 5,
    takerPublicKey: walletB.publicKey,
  });
  assert.strictEqual(qMktSellUsdt.ok, true, `Market SELL XPX/USDT quote failed: ${JSON.stringify(qMktSellUsdt)}`);
  const signedMktSell = buildAndSignL1TxPlan(walletB, qMktSellUsdt.txPlan);
  const { data: annMktSell } = await apiJson('POST', '/api/l1-exchange/announce', {
    payload: signedMktSell.payload,
    hash: signedMktSell.hash,
    pair: 'xpx_usdt',
  });
  assert.strictEqual(annMktSell.ok, true);

  // 6B. Market BUY 10 XPX on XPX/BNB
  const { data: qMktBuyBnb } = await apiJson('POST', '/api/l1-exchange/quote', {
    pair: 'xpx_bnb',
    side: 'BUY',
    orderType: 'MARKET',
    baseAmount: 10,
    takerPublicKey: walletB.publicKey,
  });
  assert.strictEqual(qMktBuyBnb.ok, true, `Market BUY XPX/BNB quote failed: ${JSON.stringify(qMktBuyBnb)}`);
  const signedMktBuyBnb = buildAndSignL1TxPlan(walletB, qMktBuyBnb.txPlan);
  const { data: annMktBuyBnb } = await apiJson('POST', '/api/l1-exchange/announce', {
    payload: signedMktBuyBnb.payload,
    hash: signedMktBuyBnb.hash,
    pair: 'xpx_bnb',
  });
  assert.strictEqual(annMktBuyBnb.ok, true);

  // 6C. 2-Hop Atomic Market BUY 0.000020 BNB on BNB/USDT (USDT -> XPX -> BNB in 1 block!)
  const { data: q2Hop } = await apiJson('POST', '/api/l1-exchange/quote', {
    pair: 'bnb_usdt',
    side: 'BUY',
    orderType: 'MARKET',
    baseAmount: 0.00002,
    takerPublicKey: walletB.publicKey,
  });
  assert.strictEqual(q2Hop.ok, true, `2-Hop Market BUY BNB/USDT quote failed: ${JSON.stringify(q2Hop)}`);
  const signed2Hop = buildAndSignL1TxPlan(walletB, q2Hop.txPlan);
  const { data: ann2Hop } = await apiJson('POST', '/api/l1-exchange/announce', {
    payload: signed2Hop.payload,
    hash: signed2Hop.hash,
    pair: 'bnb_usdt',
  });
  assert.strictEqual(ann2Hop.ok, true);

  const [confMktSell, confMktBuyBnb, conf2Hop] = await Promise.all([
    waitConfirmed(signedMktSell.hash, 'Market SELL XPX/USDT', 'xpx_usdt'),
    waitConfirmed(signedMktBuyBnb.hash, 'Market BUY XPX/BNB', 'xpx_bnb'),
    waitConfirmed(signed2Hop.hash, '2-Hop Market BUY BNB/USDT', 'bnb_usdt'),
  ]);
  console.log(`  ✅ Market SELL 5 XPX (XPX/USDT) confirmed (blk ${confMktSell.height}, ${annMktSell.broadcastLatencyMs}ms)`);
  console.log(`  ✅ Market BUY 10 XPX (XPX/BNB)  confirmed (blk ${confMktBuyBnb.height}, ${annMktBuyBnb.broadcastLatencyMs}ms)`);
  console.log(`  ✅ 2-Hop Market BUY 0.00002 BNB (BNB/USDT) confirmed in 1 block (blk ${conf2Hop.height}, ${ann2Hop.broadcastLatencyMs}ms)\n`);
  report.marketOrders = {
    xpxUsdtSellHash: signedMktSell.hash,
    xpxUsdtSellBlock: confMktSell.height,
    xpxBnbBuyHash: signedMktBuyBnb.hash,
    xpxBnbBuyBlock: confMktBuyBnb.height,
    bnbUsdt2HopHash: signed2Hop.hash,
    bnbUsdt2HopBlock: conf2Hop.height,
  };

  console.log('====================================================================');
  console.log('🏆 FULL LIVE SIRIUS L1 EXCHANGE USER JOURNEY PASSED 100%!');
  console.log('====================================================================');
  console.log(JSON.stringify(report, null, 2));
})();
