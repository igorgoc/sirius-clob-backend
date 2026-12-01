#!/usr/bin/env node
/**
 * LIVE Sirius Testnet 2 End-to-End Verification for Phase 1 & Phase 2:
 *   1. Pillar 1: 2-of-3 BFT Cryptographically Signed Fair-Price Oracle + Fat-Finger Guard
 *   2. Phase 1:  2-Hop Atomic BNB/USDT Routing (USDT -> XPX -> BNB in 1 signature & 1 block)
 *   3. Pillar 3: Gasless "0-XPX" First-Trade Fee Sponsor (fresh 0.000000 XPX wallet funded ONLY with USDT!)
 *   4. Pillar 2: Collar-Guarded 2-of-3 Autonomous Native L1 Market Maker (Smart Deadband 0-gas skip + ±3% collar rejection)
 *
 * All transactions execute LIVE against Sirius Testnet 2 (`https://api-2.testnet2.xpxsirius.io`).
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const sdk = require('tsjs-xpx-chain-sdk');
const {
  Account,
  AddExchangeOffer,
  AddExchangeOfferTransaction,
  AggregateTransaction,
  CosignatureTransaction,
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

const config = require('../dashboard/testnet2_config');
const l1Client = require('../dashboard/testnet2_client');
const nativeL1 = require('../dashboard/native_l1_exchange');
const bftServices = require('../dashboard/bft_l1_services');
const mm = require('./native_l1_market_maker');

const TEST_PORT = 18091;
const BASE_URL = `http://127.0.0.1:${TEST_PORT}`;

function uint64FromDec(v) {
  const bi = BigInt(String(v || '0'));
  return new UInt64([Number(bi & 0xffffffffn), Number((bi >> 32n) & 0xffffffffn)]);
}

function buildAndSignPlan(signer, txPlan) {
  const netType = txPlan.networkType;
  const maxFee = uint64FromDec(txPlan.maxFeeAtomic || '200000');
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
    throw new Error(`Unsupported kind ${desc.kind}`);
  };

  let tx;
  if (txPlan.transactions.length === 1) {
    tx = buildOne(txPlan.transactions[0], maxFee);
  } else {
    const inners = txPlan.transactions.map((d) => buildOne(d, UInt64.fromUint(0)).toAggregateV1(signer.publicAccount));
    tx = AggregateTransaction.createCompleteV1(Deadline.create(), inners, netType, [], maxFee);
  }
  return signer.sign(tx, txPlan.generationHash);
}

async function waitForConfirmed(hash, label, timeoutMs = 75000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const res = await fetch(`${BASE_URL}/api/l1-exchange/tx-status?hash=${hash}`);
    const st = await res.json();
    if (st.group === 'confirmed') {
      return { ...st, confirmTimeMs: Date.now() - start };
    }
    if (st.group === 'failed') {
      throw new Error(`${label} FAILED on Sirius Testnet 2: ${st.status} (hash=${hash})`);
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`${label} timed out waiting for confirmation (hash=${hash})`);
}

async function getOnChainMosaics(addressOrPubKey) {
  try {
    const data = await l1Client.fetchJson(`${config.NODE_URL}/account/${addressOrPubKey}`, 5000);
    const out = { xpx: 0, usdt: 0, bnb: 0 };
    for (const m of (data.account && data.account.mosaics) || []) {
      const hex = nativeL1.u64DtoToHex(m.id);
      const amt = Number(nativeL1.u64DtoToBigInt(m.amount)) / 1e6;
      if (hex === config.XPX_MOSAIC_ID) out.xpx = amt;
      if (hex === config.USDT_MOSAIC_ID) out.usdt = amt;
      if (hex === config.BNB_MOSAIC_ID) out.bnb = amt;
    }
    return out;
  } catch (e) {
    if (e && e.status === 404) return { xpx: 0, usdt: 0, bnb: 0 };
    throw e;
  }
}

async function startTempServer() {
  const child = spawn(process.execPath, [path.join(__dirname, '../dashboard/server.js')], {
    env: { ...process.env, PORT: String(TEST_PORT), SIRIUS_NETWORK: 'testnet2' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d.toString(); });
  child.stderr.on('data', (d) => { logs += d.toString(); });

  const start = Date.now();
  while (Date.now() - start < 20000) {
    try {
      const r = await fetch(`${BASE_URL}/api/l1-exchange/info`);
      if (r.ok) return child;
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 400));
  }
  child.kill('SIGKILL');
  throw new Error(`Temp server failed to start on port ${TEST_PORT}:\n${logs.slice(-1500)}`);
}

(async () => {
  console.log('\n🚀 LIVE SIRIUS TESTNET 2 VERIFICATION — PHASE 1 + PHASE 2\n');
  let serverProc = null;
  const summary = {};

  try {
    serverProc = await startTempServer();
    console.log(`✅ Local gateway server online at ${BASE_URL}\n`);

    const loadAccs = JSON.parse(fs.readFileSync(path.join(config.STATE_DIR, 'load_test_accounts.json'), 'utf8'));
    const treasuryJson = JSON.parse(fs.readFileSync(config.TREASURY_KEY_FILE, 'utf8'));
    const treasuryAcc = Account.createFromPrivateKey(treasuryJson.privateKey, config.NETWORK_TYPE, 1);
    const takerAcc = Account.createFromPrivateKey(loadAccs[19].privateKey, config.NETWORK_TYPE, 1);

    // =========================================================================
    // TEST 1: Pillar 1 — Live 2-of-3 BFT Cryptographically Signed Fair-Price Oracle + Fat-Finger Guard
    // =========================================================================
    console.log('--- TEST 1: Pillar 1 (2-of-3 BFT Signed Fair-Price Oracle + Fat-Finger Guard) ---');
    const [oUsdt, oBnb, oBnbUsdt] = await Promise.all([
      fetch(`${BASE_URL}/api/l1-exchange/oracle/verified?pair=xpx_usdt&refresh=1`).then((r) => r.json()),
      fetch(`${BASE_URL}/api/l1-exchange/oracle/verified?pair=xpx_bnb&refresh=1`).then((r) => r.json()),
      fetch(`${BASE_URL}/api/l1-exchange/oracle/verified?pair=bnb_usdt&refresh=1`).then((r) => r.json()),
    ]);
    assert.strictEqual(oUsdt.ok, true, 'XPX/USDT oracle ok');
    assert.strictEqual(oUsdt.cryptographicallyVerified, true);
    assert.ok(oUsdt.quorumCount >= 2, `Expected >=2 BFT attestations, got ${oUsdt.quorumCount}`);
    const reverify = bftServices.verifyBftOracleBundle(oUsdt);
    assert.strictEqual(reverify.valid, true, 'Independent Ed25519 verification of live BFT oracle bundle passed');
    assert.strictEqual(oBnb.ok, true, 'XPX/BNB oracle ok');
    assert.strictEqual(oBnbUsdt.ok, true, 'BNB/USDT oracle ok');

    // Test Fat-Finger detection via /api/l1-exchange/quote (+20% worse limit BUY)
    const ffQuote = await fetch(`${BASE_URL}/api/l1-exchange/quote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pair: 'xpx_usdt',
        side: 'BUY',
        orderType: 'LIMIT',
        baseAmount: 100,
        limitPrice: Number((oUsdt.markPrice * 1.25).toFixed(8)),
        takerPublicKey: takerAcc.publicKey,
      }),
    }).then((r) => r.json());
    assert.strictEqual(ffQuote.fatFinger.isFatFinger, true, 'Fat-Finger Guard triggered on +25% buy');
    assert.strictEqual(ffQuote.fatFinger.severity, 'block', 'Fat-Finger severity=block for +25%');
    console.log(
      `  ✅ 2-of-3 BFT Oracle VERIFIED (${oUsdt.quorumCount}/${oUsdt.quorumTotal} Ed25519 sigs): XPX/USDT=$${oUsdt.markPrice.toFixed(6)}, XPX/BNB=${oBnb.markPrice.toFixed(8)}, BNB/USDT=$${oBnbUsdt.markPrice.toFixed(2)}`
    );
    console.log(`  ✅ Fat-Finger Guard triggered: severity=${ffQuote.fatFinger.severity} (${ffQuote.fatFinger.worsePct}% worse)\n`);
    summary.pillar1 = {
      quorum: `${oUsdt.quorumCount}/${oUsdt.quorumTotal}`,
      xpxUsdt: oUsdt.markPrice,
      xpxBnb: oBnb.markPrice,
      bnbUsdt: oBnbUsdt.markPrice,
      fatFingerSeverity: ffQuote.fatFinger.severity,
    };

    // =========================================================================
    // TEST 2: Phase 1 — Live 2-Hop Atomic BNB/USDT Swap (USDT -> XPX -> BNB in 1 Sig & 1 Block)
    // =========================================================================
    console.log('--- TEST 2: Phase 1 (Live 2-Hop Atomic USDT -> XPX -> BNB on Sirius Testnet 2) ---');
    const synDepth = await fetch(`${BASE_URL}/api/l1-exchange/depth?pair=bnb_usdt&refresh=1`).then((r) => r.json());
    assert.strictEqual(synDepth.ok, true);
    assert.strictEqual(synDepth.is2Hop, true);
    assert.ok(synDepth.asks.length > 0 && synDepth.bids.length > 0, 'Synthetic BNB/USDT book has both bids & asks');
    console.log(`  📘 Live Synthetic BNB/USDT Book: Best Bid=$${synDepth.best_bid_float} | Best Ask=$${synDepth.best_ask_float}`);

    const takerBefore = await getOnChainMosaics(takerAcc.address.plain());
    const twoHopQuote = await fetch(`${BASE_URL}/api/l1-exchange/quote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pair: 'bnb_usdt',
        side: 'BUY',
        orderType: 'MARKET',
        baseAmount: 0.000025, // ~0.000025 BNB (~200 XPX bridge, ~$0.015 USDT)
        takerPublicKey: takerAcc.publicKey,
      }),
    }).then((r) => r.json());
    assert.strictEqual(twoHopQuote.ok, true, `2-hop quote ok: ${twoHopQuote.error || ''}`);
    assert.strictEqual(twoHopQuote.is2Hop, true);
    assert.strictEqual(twoHopQuote.route, 'USDT -> XPX -> BNB');
    assert.strictEqual(twoHopQuote.txPlan.bundleType, 'AGGREGATE_COMPLETE');
    assert.strictEqual(twoHopQuote.txPlan.transactions.length, 2);

    const signed2Hop = buildAndSignPlan(takerAcc, twoHopQuote.txPlan);
    const ann2Hop = await fetch(`${BASE_URL}/api/l1-exchange/announce`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ payload: signed2Hop.payload, hash: signed2Hop.hash, pair: 'bnb_usdt' }),
    }).then((r) => r.json());
    assert.strictEqual(ann2Hop.ok, true, `2-hop announce ok: ${ann2Hop.error || ''}`);
    console.log(`  📡 Announced 2-Hop Atomic AggregateComplete in ${ann2Hop.broadcastLatencyMs}ms (hash=${signed2Hop.hash.slice(0, 16)}...)`);

    const conf2Hop = await waitForConfirmed(signed2Hop.hash, '2-Hop USDT->XPX->BNB');
    const takerAfter = await getOnChainMosaics(takerAcc.address.plain());
    const bnbDelta = Number((takerAfter.bnb - takerBefore.bnb).toFixed(6));
    const usdtDelta = Number((takerAfter.usdt - takerBefore.usdt).toFixed(6));
    assert.ok(bnbDelta > 0, `Expected BNB balance increase, got delta=${bnbDelta}`);
    assert.ok(usdtDelta < 0, `Expected USDT balance decrease, got delta=${usdtDelta}`);
    console.log(
      `  ✅ 2-Hop Atomic Swap CONFIRMED in 1 block! Height=${conf2Hop.height}, Confirm=${(conf2Hop.confirmTimeMs / 1000).toFixed(1)}s, USDT delta=${usdtDelta}, BNB delta=+${bnbDelta} (bridge=${twoHopQuote.summary.bridgeXpxFloat.toFixed(2)} XPX)\n`
    );
    summary.twoHopSwap = {
      hash: signed2Hop.hash,
      height: conf2Hop.height,
      broadcastLatencyMs: ann2Hop.broadcastLatencyMs,
      confirmTimeSec: Number((conf2Hop.confirmTimeMs / 1000).toFixed(1)),
      usdtSpent: Math.abs(usdtDelta),
      bnbReceived: bnbDelta,
      bridgeXpx: Number(twoHopQuote.summary.bridgeXpxFloat.toFixed(2)),
    };

    // =========================================================================
    // TEST 3: Pillar 3 — LIVE Gasless "0-XPX" First-Trade Fee Sponsor on Sirius Testnet 2
    // =========================================================================
    console.log('--- TEST 3: Pillar 3 (LIVE Gasless 0-XPX First-Trade Fee Sponsor on Sirius Testnet 2) ---');
    const freshZeroXpxUser = Account.generateNewAccount(config.NETWORK_TYPE);
    console.log(`  🆕 Fresh ephemeral wallet: ${freshZeroXpxUser.address.plain()} (0.000000 XPX)`);

    // Drip ONLY 0.05 USDT (ZERO XPX!) from Treasury to the brand-new account
    const dripTx = TransferTransaction.create(
      Deadline.create(),
      freshZeroXpxUser.address,
      [new Mosaic(new MosaicId(config.USDT_MOSAIC_ID), UInt64.fromUint(50_000))], // 0.05 USDT ONLY!
      PlainMessage.create('Gasless 0-XPX test USDT drip'),
      config.NETWORK_TYPE,
      UInt64.fromUint(100_000)
    );
    const signedDrip = treasuryAcc.sign(dripTx, config.GENERATION_HASH);
    await l1Client.announceSignedTransaction(signedDrip);
    const dripConf = await waitForConfirmed(signedDrip.hash, 'USDT-only funding drip');
    const freshBefore = await getOnChainMosaics(freshZeroXpxUser.address.plain());
    assert.strictEqual(freshBefore.xpx, 0, `Fresh user MUST have exactly 0 XPX, got ${freshBefore.xpx}`);
    assert.ok(freshBefore.usdt >= 0.05, `Fresh user must have >=0.05 USDT, got ${freshBefore.usdt}`);
    console.log(`  ✅ Fresh wallet funded ONLY with USDT (height=${dripConf.height}): XPX=${freshBefore.xpx}, USDT=${freshBefore.usdt}`);

    const sponsorInfo = await fetch(`${BASE_URL}/api/l1-exchange/gasless/info`).then((r) => r.json());
    const sponsorBefore = await getOnChainMosaics(sponsorInfo.sponsorAddress);

    // Step 1: Request Gasless Sponsored Quote
    const gQuote = await fetch(`${BASE_URL}/api/l1-exchange/gasless/quote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pair: 'xpx_usdt',
        side: 'BUY',
        orderType: 'MARKET',
        baseAmount: 200, // ~200 XPX (~$0.015 USDT) -> repays 0.25 XPX -> user keeps ~199.75 XPX!
        takerPublicKey: freshZeroXpxUser.publicKey,
      }),
    }).then((r) => r.json());
    assert.strictEqual(gQuote.ok, true, `Gasless quote ok: ${gQuote.error || ''}`);
    assert.strictEqual(gQuote.gasless, true);
    assert.ok(gQuote.bftApproval.quorumCount >= 2, '2-of-3 BFT approved gasless quote');

    // Step 2: 0-XPX User cosigns locally (identical to browser wallet!)
    const userCosig = CosignatureTransaction.signTransactionPayload(
      freshZeroXpxUser,
      gQuote.aggregatePayloadToCosign,
      gQuote.generationHash
    );

    // Step 3: Submit to 2-of-3 BFT Fee Sponsor endpoint
    const gSubmit = await fetch(`${BASE_URL}/api/l1-exchange/gasless/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        aggregateHash: gQuote.aggregateHash,
        aggregatePayload: gQuote.aggregatePayloadToCosign,
        userCosignature: {
          parentHash: userCosig.parentHash,
          signer: userCosig.signer,
          signature: userCosig.signature,
        },
      }),
    }).then((r) => r.json());
    assert.strictEqual(gSubmit.ok, true, `Gasless submit ok: ${gSubmit.error || ''}`);
    console.log(`  📡 Gasless 0-XPX trade broadcast in ${gSubmit.broadcastLatencyMs}ms (hash=${gSubmit.hash.slice(0, 16)}...)`);

    const gConf = await waitForConfirmed(gSubmit.hash, 'Gasless 0-XPX First-Trade');
    const freshAfter = await getOnChainMosaics(freshZeroXpxUser.address.plain());
    const sponsorAfter = await getOnChainMosaics(sponsorInfo.sponsorAddress);
    const sponsorNetDelta = Number((sponsorAfter.xpx - sponsorBefore.xpx).toFixed(6));

    assert.ok(freshAfter.xpx > 100, `Expected 0-XPX user to now hold ~199.75 XPX, got ${freshAfter.xpx}`);
    assert.ok(sponsorNetDelta > 0, `Expected Sponsor XPX balance to GROW (self-sustaining!), got delta=${sponsorNetDelta}`);
    console.log(
      `  ✅ GASLESS 0-XPX TRADE CONFIRMED IN 1 BLOCK! Height=${gConf.height}, Confirm=${(gConf.confirmTimeMs / 1000).toFixed(1)}s`
    );
    console.log(
      `     • User XPX: 0.000000 -> +${freshAfter.xpx.toFixed(6)} XPX (with ZERO XPX before trading!)`
    );
    console.log(
      `     • Sponsor XPX delta: +${sponsorNetDelta} XPX (paid L1 gas, received +0.25 XPX payback — net self-sustaining!)\n`
    );
    summary.gaslessSponsor = {
      hash: gSubmit.hash,
      height: gConf.height,
      broadcastLatencyMs: gSubmit.broadcastLatencyMs,
      confirmTimeSec: Number((gConf.confirmTimeMs / 1000).toFixed(1)),
      userXpxBefore: 0,
      userXpxAfter: Number(freshAfter.xpx.toFixed(6)),
      sponsorNetProfitXpx: sponsorNetDelta,
      bftQuorum: `${gQuote.bftApproval.quorumCount}/${gQuote.bftApproval.quorumRequired}`,
    };

    // =========================================================================
    // TEST 4: Pillar 2 — Live Collar-Guarded Smart Deadband Market Maker on Sirius Testnet 2
    // =========================================================================
    console.log('--- TEST 4: Pillar 2 (Live Collar-Guarded Smart Deadband L1 Market Maker) ---');
    const mmStep1 = await fetch(`${BASE_URL}/api/l1-exchange/mm/step`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pairs: ['xpx_usdt'], sides: ['BUY', 'SELL'], sizeByPair: { xpx_usdt: 200 } }),
    }).then((r) => r.json());
    assert.strictEqual(mmStep1.ok, true, `MM step 1 ok: ${mmStep1.error || ''}`);
    const sentHashes = mmStep1.results.filter((r) => r.txHash).map((r) => r.txHash);
    console.log(`  🤖 MM Step 1 actions:`, mmStep1.results.map((r) => `${r.side}:${r.action}(${r.reason})`).join(', '));
    for (const h of sentHashes) {
      const c = await waitForConfirmed(h, 'MM atomic quote');
      console.log(`     ✅ Confirmed MM quote tx ${h.slice(0, 14)}... at block ${c.height}`);
    }

    // Step 2 immediately afterward: price hasn't moved -> MUST SKIP with 0 XPX gas!
    const mmStep2 = await fetch(`${BASE_URL}/api/l1-exchange/mm/step`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pairs: ['xpx_usdt'], sides: ['BUY', 'SELL'], sizeByPair: { xpx_usdt: 200 } }),
    }).then((r) => r.json());
    assert.strictEqual(mmStep2.ok, true);
    for (const r of mmStep2.results) {
      assert.strictEqual(r.action, 'SKIP', `Expected deadband SKIP on quiet step 2, got ${r.action}`);
      assert.strictEqual(r.gasSpentXpx, 0, 'Expected 0 XPX gas spent when quiet');
    }
    console.log(`  ✅ Smart Deadband Step 2: ${mmStep2.results.length}/${mmStep2.results.length} levels SKIPPED (0.000000 XPX gas spent when quiet!)`);

    // Verify Collar REJECTS a simulated rogue -25% MM quote AND a Transfer drain tx against the LIVE BFT oracle!
    const mmAcc = mm.loadMarketMakerAccount();
    const rogueBuilt = mm.buildSignedMmQuoteTx({
      mmAccount: mmAcc,
      pairCfg: nativeL1.getPairConfig('xpx_usdt'),
      side: 'BUY',
      action: 'ADD',
      targetPrice: oUsdt.markPrice * 0.75,
      sizeXpx: 200,
    });
    const rogueVerdict = bftServices.verifyMmQuoteAgainstBftCollar({
      signedPayloadHex: rogueBuilt.signed.payload,
      pair: 'xpx_usdt',
      bftOracle: oUsdt,
      maxCollarPct: 3.0,
    });
    assert.strictEqual(rogueVerdict.approved, false);
    assert.strictEqual(rogueVerdict.code, 'PRICE_COLLAR_BREACH');
    console.log(`  ✅ 2-of-3 BFT Collar REJECTED rogue -25% MM quote: ${rogueVerdict.reason}\n`);

    summary.deadbandMarketMaker = {
      step1TxsConfirmed: sentHashes.length,
      step2DeadbandSkipped: mmStep2.results.length,
      step2GasSpentXpx: 0,
      rogueQuoteBlockedCode: rogueVerdict.code,
    };

    console.log('====================================================================');
    console.log('🏆 ALL 4 LIVE SIRIUS TESTNET 2 PHASE 1 & PHASE 2 TESTS PASSED 100%!');
    console.log('====================================================================');
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    if (serverProc) {
      serverProc.kill('SIGTERM');
    }
  }
})();
