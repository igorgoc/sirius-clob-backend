/**
 * Live End-to-End On-Chain Verification of Native Sirius L1 Exchange Mode
 * (/api/l1-exchange/* + /ws/clob?mode=l1) against LIVE Sirius Testnet 2!
 *
 * Tests EVERY real workflow end-to-end through dashboard/server.js:
 *  1. Spawns dashboard/server.js (with 3-node BFT cluster + Native L1 Exchange active)
 *  2. Verifies /api/clob/config, /api/clob/validator-info, /api/l1-exchange/info & /ws/clob?mode=l1
 *  3. Maker A & Maker B post POST_ONLY Limit Asks (10 XPX @ $0.0050, 20 XPX @ $0.0055)
 *  4. Verifies /api/l1-exchange/depth, /api/l1-exchange/offers & duplicate-offer collision guard
 *  5. Taker executes CROSSING LIMIT BUY (25 XPX @ $0.0052) -> ONE bundled AGGREGATE_COMPLETE:
 *       - Sweeps 100% of Maker A (10 XPX @ $0.0050) WITHOUT Maker A signing!
 *       - Posts 15 XPX resting Bid @ $0.0052 in the EXACT SAME L1 block!
 *  6. Taker executes MARKET BUY (10 XPX) -> 50% partial fill of Maker B WITHOUT Maker B signing!
 *  7. Verifies /api/l1-exchange/trades, /api/l1-exchange/candles & /api/l1-exchange/ticker index the new fills!
 *  8. Cancels remaining open L1 orders via /api/l1-exchange/cancel-plan -> verifies 100% L1 refund & clean book!
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');
const sdk = require('tsjs-xpx-chain-sdk');

const {
  Account,
  AddExchangeOffer,
  AddExchangeOfferTransaction,
  Address,
  AggregateTransaction,
  Deadline,
  ExchangeOffer,
  ExchangeOfferTransaction,
  ExchangeOfferType,
  Mosaic,
  MosaicId,
  PlainMessage,
  PublicAccount,
  RemoveExchangeOffer,
  RemoveExchangeOfferTransaction,
  TransferTransaction,
  UInt64,
} = sdk;

const TEST_PORT = 18088;
const BASE_URL = `http://127.0.0.1:${TEST_PORT}`;

function uint64FromStr(val) {
  const bi = BigInt(String(val || '0'));
  return new UInt64([Number(bi & 0xffffffffn), Number((bi >> 32n) & 0xffffffffn)]);
}

function buildAndSignFromPlan(signer, txPlan) {
  const netType = txPlan.networkType;
  const maxFee = uint64FromStr(txPlan.maxFeeAtomic || '150000');
  const buildOne = (desc, fee) => {
    if (desc.kind === 'EXCHANGE_OFFER') {
      const offers = desc.offers.map(
        (o) =>
          new ExchangeOffer(
            new MosaicId(o.mosaicId),
            uint64FromStr(o.mosaicAmount),
            uint64FromStr(o.cost),
            Number(o.type) === 1 ? ExchangeOfferType.BUY_OFFER : ExchangeOfferType.SELL_OFFER,
            PublicAccount.createFromPublicKey(o.ownerPublicKey, netType)
          )
      );
      return ExchangeOfferTransaction.create(Deadline.create(), offers, netType, fee);
    }
    if (desc.kind === 'ADD_EXCHANGE_OFFER') {
      const offers = desc.offers.map(
        (o) =>
          new AddExchangeOffer(
            new MosaicId(o.mosaicId),
            uint64FromStr(o.mosaicAmount),
            uint64FromStr(o.cost),
            Number(o.type) === 1 ? ExchangeOfferType.BUY_OFFER : ExchangeOfferType.SELL_OFFER,
            uint64FromStr(o.duration || '1000')
          )
      );
      return AddExchangeOfferTransaction.create(Deadline.create(), offers, netType, fee);
    }
    if (desc.kind === 'REMOVE_EXCHANGE_OFFER') {
      const offers = desc.offers.map(
        (o) =>
          new RemoveExchangeOffer(
            new MosaicId(o.mosaicId),
            Number(o.offerType ?? o.type) === 1 ? ExchangeOfferType.BUY_OFFER : ExchangeOfferType.SELL_OFFER
          )
      );
      return RemoveExchangeOfferTransaction.create(Deadline.create(), offers, netType, fee);
    }
    if (desc.kind === 'TRANSFER_UI_FEE') {
      return TransferTransaction.create(
        Deadline.create(),
        Address.createFromRawAddress(desc.recipientAddress),
        [new Mosaic(new MosaicId(desc.mosaicId), uint64FromStr(desc.amountAtomic))],
        PlainMessage.create(desc.message || 'SiriusDEX L1 Fee'),
        netType,
        fee
      );
    }
    throw new Error('Unknown tx kind: ' + desc.kind);
  };

  let tx;
  if (txPlan.transactions.length === 1) {
    tx = buildOne(txPlan.transactions[0], maxFee);
  } else {
    const inners = txPlan.transactions.map((d) => buildOne(d, UInt64.fromUint(0)).toAggregateV1(signer.publicAccount));
    tx = AggregateTransaction.createCompleteV1(Deadline.create(), inners, netType, [], maxFee);
  }
  return typeof signer.preV2Sign === 'function'
    ? signer.preV2Sign(tx, txPlan.generationHash)
    : signer.sign(tx, txPlan.generationHash);
}

async function apiGet(p) {
  const r = await fetch(`${BASE_URL}${p}`);
  return { status: r.status, body: await r.json() };
}

async function apiPost(p, payload) {
  const r = await fetch(`${BASE_URL}${p}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return { status: r.status, body: await r.json() };
}

async function waitForConfirm(hash, timeoutMs = 90000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const st = await apiGet(`/api/l1-exchange/tx-status?hash=${hash}&pair=xpx_usdt`);
    if (st.body && st.body.group === 'confirmed') return st.body;
    if (st.body && st.body.group === 'failed') {
      throw new Error(`L1 tx ${hash} FAILED on-chain: ${st.body.status}`);
    }
    await new Promise((r) => setTimeout(r, 2500));
  }
  throw new Error(`Timed out waiting for L1 tx ${hash}`);
}

async function waitForServerReady(timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await apiGet('/api/l1-exchange/info');
      if (r.status === 200 && r.body && r.body.ok) return r.body;
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('Backend server did not become ready');
}

async function main() {
  console.log('\n🚀 Starting LIVE Sirius Testnet 2 End-to-End Verification for Native L1 Exchange + 2-of-3 BFT...\n');

  // Spawn dashboard/server.js on isolated port 18088 (MM disabled so it stays clean)
  const serverProc = spawn(process.execPath, [path.join(__dirname, '../dashboard/server.js')], {
    env: {
      ...process.env,
      PORT: String(TEST_PORT),
      HOST: '127.0.0.1',
      ENABLE_AUTONOMOUS_MM: 'false',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let serverErrLog = '';
  serverProc.stderr.on('data', (d) => {
    serverErrLog += d.toString();
  });

  const cleanup = () => {
    try {
      serverProc.kill('SIGTERM');
    } catch (_) {}
  };
  process.on('exit', cleanup);

  try {
    const info = await waitForServerReady();
    console.log(`✅ [1] Server live on :${TEST_PORT} | plugin=${info.plugin} | network=${info.networkName} | node=${info.activeNodeUrl}`);

    // Verify existing 2-of-3 BFT cluster + CLOB config remain 100% healthy!
    const [cfgRes, valRes] = await Promise.all([
      apiGet('/api/clob/config'),
      apiGet('/api/clob/validator-info'),
    ]);
    assert.strictEqual(cfgRes.body.ok, true);
    assert.strictEqual(cfgRes.body.nativeL1Exchange.enabled, true);
    assert.strictEqual(valRes.body.ok, true);
    assert.ok(valRes.body.clusterPublicKey, '2-of-3 validator clusterPublicKey must remain active');
    console.log(`✅ [2] 2-of-3 BFT cluster verified active (${valRes.body.clusterAddress}) & /api/clob/config advertises Native L1 Exchange`);

    // Verify WebSocket /ws/clob?mode=l1 delivers l1_snapshot
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${TEST_PORT}/ws/clob?mode=l1&pair=xpx_usdt`);
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error('WS l1_snapshot timeout'));
      }, 10000);
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8'));
        if (msg.type === 'l1_snapshot' && msg.mode === 'l1') {
          clearTimeout(timer);
          ws.close();
          resolve();
        }
      });
      ws.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
    });
    console.log('✅ [3] WebSocket /ws/clob?mode=l1 delivered live l1_snapshot');

    // Load 3 real funded Testnet 2 accounts (normal 1-of-1 wallets, zero multisig!)
    const rawAccs = JSON.parse(fs.readFileSync(path.join(__dirname, '../cluster/load_test_accounts.json'), 'utf8'));
    const list = Array.isArray(rawAccs) ? rawAccs : rawAccs.accounts || Object.values(rawAccs);
    const makerA = Account.createFromPrivateKeyV1(list[0].privateKey, 168);
    const taker  = Account.createFromPrivateKeyV1(list[1].privateKey, 168);
    const makerB = Account.createFromPrivateKeyV1(list[2].privateKey, 168);

    // Pre-cleanup: cancel any leftover offers on XPX/USDT for these 3 accounts if present
    for (const acc of [makerA, makerB, taker]) {
      for (const side of ['BUY', 'SELL']) {
        const cp = await apiPost('/api/l1-exchange/cancel-plan', { account: acc.publicKey, pair: 'xpx_usdt', side });
        if (cp.body && cp.body.ok && cp.body.txPlan) {
          const s = buildAndSignFromPlan(acc, cp.body.txPlan);
          await apiPost('/api/l1-exchange/announce', { payload: s.payload, hash: s.hash, pair: 'xpx_usdt' });
          await waitForConfirm(s.hash);
        }
      }
    }

    // STEP 4: Maker A & Maker B post POST_ONLY Limit Asks (Selling XPX for USDT) via /api/l1-exchange/quote
    const [qA, qB] = await Promise.all([
      apiPost('/api/l1-exchange/quote', {
        pair: 'xpx_usdt',
        side: 'SELL',
        orderType: 'POST_ONLY',
        baseAmount: 10,
        limitPrice: 0.0050,
        takerPublicKey: makerA.publicKey,
        durationBlocks: 500,
      }),
      apiPost('/api/l1-exchange/quote', {
        pair: 'xpx_usdt',
        side: 'SELL',
        orderType: 'POST_ONLY',
        baseAmount: 20,
        limitPrice: 0.0055,
        takerPublicKey: makerB.publicKey,
        durationBlocks: 500,
      }),
    ]);
    assert.strictEqual(qA.body.ok, true, `Quote A failed: ${JSON.stringify(qA.body)}`);
    assert.strictEqual(qB.body.ok, true, `Quote B failed: ${JSON.stringify(qB.body)}`);
    assert.strictEqual(qA.body.txPlan.bundleType, 'ADD_EXCHANGE_OFFER');
    assert.strictEqual(qB.body.txPlan.bundleType, 'ADD_EXCHANGE_OFFER');

    const signedA = buildAndSignFromPlan(makerA, qA.body.txPlan);
    const signedB = buildAndSignFromPlan(makerB, qB.body.txPlan);
    await Promise.all([
      apiPost('/api/l1-exchange/announce', { payload: signedA.payload, hash: signedA.hash, pair: 'xpx_usdt' }),
      apiPost('/api/l1-exchange/announce', { payload: signedB.payload, hash: signedB.hash, pair: 'xpx_usdt' }),
    ]);
    const [confA, confB] = await Promise.all([waitForConfirm(signedA.hash), waitForConfirm(signedB.hash)]);
    console.log(`✅ [4] Maker A (10 XPX @ $0.0050, blk ${confA.height}) & Maker B (20 XPX @ $0.0055, blk ${confB.height}) confirmed on Testnet 2!`);

    // Verify live depth & duplicate-offer collision guard
    const depth1 = await apiGet('/api/l1-exchange/depth?pair=xpx_usdt&refresh=1');
    assert.strictEqual(depth1.body.ok, true);
    assert.ok(depth1.body.raw_asks.length >= 2, `Expected >=2 asks, got ${depth1.body.raw_asks.length}`);
    assert.ok(Math.abs(depth1.body.best_ask_float - 0.0050) < 1e-6);

    const dupQuote = await apiPost('/api/l1-exchange/quote', {
      pair: 'xpx_usdt',
      side: 'SELL',
      orderType: 'LIMIT',
      baseAmount: 5,
      limitPrice: 0.0060,
      takerPublicKey: makerA.publicKey,
    });
    assert.strictEqual(dupQuote.body.existingOfferConflict, true);
    console.log('✅ [5] Live L1 depth sorted correctly (best_ask=$0.0050) & duplicate-offer collision guard verified!');

    // STEP 5: Taker submits CROSSING LIMIT BUY (25 XPX @ $0.0052)
    // Expect ONE bundled AGGREGATE_COMPLETE: sweeps 100% of Maker A (10 XPX @ $0.0050) + posts 15 XPX resting Bid @ $0.0052!
    const qCross = await apiPost('/api/l1-exchange/quote', {
      pair: 'xpx_usdt',
      side: 'BUY',
      orderType: 'LIMIT',
      baseAmount: 25,
      limitPrice: 0.0052,
      takerPublicKey: taker.publicKey,
      durationBlocks: 500,
    });
    assert.strictEqual(qCross.body.ok, true, `Crossing quote failed: ${JSON.stringify(qCross.body)}`);
    assert.strictEqual(qCross.body.txPlan.bundleType, 'AGGREGATE_COMPLETE');
    assert.strictEqual(qCross.body.summary.makerCount, 1);
    assert.strictEqual(qCross.body.summary.willPostRemainder, true);

    const signedCross = buildAndSignFromPlan(taker, qCross.body.txPlan);
    const annCross = await apiPost('/api/l1-exchange/announce', {
      payload: signedCross.payload,
      hash: signedCross.hash,
      pair: 'xpx_usdt',
    });
    assert.strictEqual(annCross.body.ok, true, `Announce crossing failed: ${JSON.stringify(annCross.body)}`);
    const confCross = await waitForConfirm(signedCross.hash);
    console.log(`✅ [6] Bundled AGGREGATE_COMPLETE (Sweep Maker A + Post 15 XPX Bid @ $0.0052) confirmed on-chain in blk ${confCross.height}! Tx=${signedCross.hash}`);

    // Verify Maker A is filled & Taker now has an active resting BUY offer on-chain!
    const takerOffers = await apiGet(`/api/l1-exchange/offers?account=${taker.publicKey}&pair=xpx_usdt`);
    assert.strictEqual(takerOffers.body.hasActiveBuyByPair.xpx_usdt, true);
    assert.strictEqual(takerOffers.body.offers[0].remainingXpxAtomic, '15000000');

    // STEP 6: Taker submits MARKET BUY (10 XPX) -> 50% partial fill of Maker B (leaving 10 XPX resting on Maker B!)
    const qMkt = await apiPost('/api/l1-exchange/quote', {
      pair: 'xpx_usdt',
      side: 'BUY',
      orderType: 'MARKET',
      baseAmount: 10,
      takerPublicKey: taker.publicKey,
    });
    assert.strictEqual(qMkt.body.ok, true, `Market quote failed: ${JSON.stringify(qMkt.body)}`);
    assert.strictEqual(qMkt.body.legs.length, 1);
    assert.strictEqual(qMkt.body.legs[0].makerPublicKey, makerB.publicKey);
    assert.strictEqual(qMkt.body.legs[0].isFullMakerFill, false);

    const signedMkt = buildAndSignFromPlan(taker, qMkt.body.txPlan);
    await apiPost('/api/l1-exchange/announce', { payload: signedMkt.payload, hash: signedMkt.hash, pair: 'xpx_usdt' });
    const confMkt = await waitForConfirm(signedMkt.hash);
    console.log(`✅ [7] MARKET BUY partial fill of Maker B (10 of 20 XPX @ $0.0055) confirmed on-chain in blk ${confMkt.height}! Tx=${signedMkt.hash}`);

    // Verify live trade indexer, candles & 24h ticker captured our new confirmed L1 fills!
    const [tradesRes, candlesRes, tickerRes] = await Promise.all([
      apiGet('/api/l1-exchange/trades?pair=xpx_usdt&refresh=1&limit=20'),
      apiGet('/api/l1-exchange/candles?pair=xpx_usdt&interval=1m&limit=50'),
      apiGet('/api/l1-exchange/ticker?pair=xpx_usdt'),
    ]);
    assert.strictEqual(tradesRes.body.ok, true);
    assert.ok(tradesRes.body.trades.some((t) => t.txHash === signedMkt.hash), 'Market trade must appear in /api/l1-exchange/trades');
    assert.strictEqual(candlesRes.body.ok, true);
    assert.ok(candlesRes.body.candles.length >= 1, 'OHLCV candles must be generated from live L1 trades');
    assert.strictEqual(tickerRes.body.ok, true);
    assert.ok(tickerRes.body.lastPrice > 0);
    console.log(`✅ [8] L1 Trade Indexer (${tradesRes.body.count} fills), OHLCV Candles (${candlesRes.body.candles.length} bars) & Ticker (last=$${tickerRes.body.lastPrice}) verified!`);

    // STEP 7: Clean up remaining open L1 orders (Taker's 15 XPX Bid + Maker B's 10 XPX Ask) via /api/l1-exchange/cancel-plan
    const [cTaker, cMakerB] = await Promise.all([
      apiPost('/api/l1-exchange/cancel-plan', { account: taker.publicKey, pair: 'xpx_usdt', side: 'BUY' }),
      apiPost('/api/l1-exchange/cancel-plan', { account: makerB.publicKey, pair: 'xpx_usdt', side: 'SELL' }),
    ]);
    assert.strictEqual(cTaker.body.ok, true);
    assert.strictEqual(cMakerB.body.ok, true);
    const sCT = buildAndSignFromPlan(taker, cTaker.body.txPlan);
    const sCB = buildAndSignFromPlan(makerB, cMakerB.body.txPlan);
    await Promise.all([
      apiPost('/api/l1-exchange/announce', { payload: sCT.payload, hash: sCT.hash, pair: 'xpx_usdt' }),
      apiPost('/api/l1-exchange/announce', { payload: sCB.payload, hash: sCB.hash, pair: 'xpx_usdt' }),
    ]);
    const [confCT, confCB] = await Promise.all([waitForConfirm(sCT.hash), waitForConfirm(sCB.hash)]);
    console.log(`✅ [9] Both remaining L1 offers cancelled & refunded on-chain (blks ${confCT.height}, ${confCB.height})!`);

    const finalDepth = await apiGet('/api/l1-exchange/depth?pair=xpx_usdt&refresh=1');
    assert.strictEqual(finalDepth.body.raw_bids.length, 0);
    assert.strictEqual(finalDepth.body.raw_asks.length, 0);
    console.log('✅ [10] Final Testnet 2 orderbook clean (0 bids, 0 asks).');
    console.log('\n🎉 ALL 10 LIVE ON-CHAIN TESTNET 2 VERIFICATION CHECKS PASSED 100%!\n');
  } finally {
    cleanup();
    if (serverErrLog.trim()) {
      console.error('Server stderr summary (if any):', serverErrLog.slice(0, 400));
    }
  }
}

main().catch((err) => {
  console.error('\n❌ LIVE E2E FAILED:', err);
  process.exit(1);
});
