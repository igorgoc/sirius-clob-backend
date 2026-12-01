/**
 * Seed a deep, realistic Native Sirius L1 Exchange (catapult.plugins.exchange) order book
 * on Sirius Testnet 2 for both XPX/USDT (10 Bids + 10 Asks) and XPX/BNB (5 Bids + 5 Asks).
 *
 * Uses funded accounts from cluster/load_test_accounts.json and optional BNB drip from Treasury.
 * Duration: 57,600 blocks (~10 days).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const sdk = require('tsjs-xpx-chain-sdk');

const {
  Account,
  AddExchangeOffer,
  AddExchangeOfferTransaction,
  Address,
  Deadline,
  ExchangeOfferType,
  Mosaic,
  MosaicId,
  NetworkType,
  PlainMessage,
  TransferTransaction,
  UInt64,
} = sdk;

const REST_URL = 'https://api-2.testnet2.xpxsirius.io';
const RENDER_URL = 'https://sirius-clob-backend.onrender.com';
const GEN_HASH = '56D112C98F7A7E34D1AEDC4BD01BC06CA2276DD546A93E36690B785E82439CA9';
const NET_TYPE = NetworkType.TEST_NET;
const USDT_HEX = '4430AEFEF7E15D0C';
const BNB_HEX  = '3CC1D3CE7447B6F9';
const DURATION = 57600;

function u64(n) {
  const bi = BigInt(n);
  return new UInt64([Number(bi & 0xffffffffn), Number((bi >> 32n) & 0xffffffffn)]);
}

async function announce(signed) {
  const r = await fetch(`${REST_URL}/transactions`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ payload: signed.payload }),
  });
  return { status: r.status, hash: signed.hash };
}

async function waitConfirmed(hashes, timeoutMs = 90000) {
  const pending = new Set(hashes);
  const confirmed = [];
  const failed = [];
  const start = Date.now();
  while (pending.size > 0 && Date.now() - start < timeoutMs) {
    for (const h of Array.from(pending)) {
      try {
        const r = await fetch(`${REST_URL}/transactionStatus/${h}`);
        if (r.ok) {
          const j = await r.json();
          if (j.group === 'confirmed') {
            confirmed.push({ hash: h, height: j.height ? j.height[0] : null });
            pending.delete(h);
          } else if (j.group === 'failed') {
            failed.push({ hash: h, status: j.status });
            pending.delete(h);
          }
        }
      } catch (_) {}
    }
    if (pending.size > 0) await new Promise((r) => setTimeout(r, 2500));
  }
  return { confirmed, failed, timedOut: Array.from(pending) };
}

async function getAccountBnbAtomic(addr) {
  try {
    const r = await fetch(`${REST_URL}/account/${addr}`).then((x) => x.json());
    for (const m of (r.account && r.account.mosaics) || []) {
      const hex = ((BigInt(m.id[1]) << 32n) + BigInt(m.id[0])).toString(16).toUpperCase().padStart(16, '0');
      if (hex === BNB_HEX) return (BigInt(m.amount[1]) << 32n) + BigInt(m.amount[0]);
    }
  } catch (_) {}
  return 0n;
}

async function main() {
  const raw = JSON.parse(fs.readFileSync(path.join(__dirname, '../cluster/load_test_accounts.json'), 'utf8'));
  const list = Array.isArray(raw) ? raw : raw.accounts || Object.values(raw);
  const accounts = list.map((a) => Account.createFromPrivateKeyV1(a.privateKey, NET_TYPE));

  // Fetch live PancakeSwap mid price (fallback 0.000075 USDT, 0.00000013 BNB)
  let midUsdt = 0.000075;
  let midBnb = 0.00000013;
  try {
    const o = await fetch(`${RENDER_URL}/api/clob/oracle/pancakeswap`).then((r) => r.json());
    if (o && o.ok && o.priceUsdt > 0) midUsdt = Math.round(o.priceUsdt * 1e6) / 1e6;
    if (o && o.ok && o.priceBnb > 0) midBnb = Math.round(o.priceBnb * 1e8) / 1e8;
  } catch (_) {}
  console.log(`\n🌱 Seeding Native L1 DEX Order Books on Sirius Testnet 2`);
  console.log(`   Reference mid prices: XPX/USDT = $${midUsdt.toFixed(6)} | XPX/BNB = ${midBnb.toFixed(8)} BNB\n`);

  // Step 1: Drip 0.01 BNB (10,000 micro-BNB) from Treasury to accounts 10..14 if needed for XPX/BNB Bids
  const treasuryFile = path.join(__dirname, '../cluster/treasury_account.json');
  const bnbDripHashes = [];
  if (fs.existsSync(treasuryFile)) {
    const trData = JSON.parse(fs.readFileSync(treasuryFile, 'utf8'));
    const treasury = Account.createFromPrivateKeyV1(trData.privateKey, NET_TYPE);
    for (let i = 10; i < 15; i++) {
      const bal = await getAccountBnbAtomic(accounts[i].address.plain());
      if (bal < 5000n) {
        const tx = TransferTransaction.create(
          Deadline.create(),
          Address.createFromRawAddress(accounts[i].address.plain()),
          [new Mosaic(new MosaicId(BNB_HEX), u64(10_000))], // 0.010000 BNB
          PlainMessage.create('L1 DEX Seed BNB'),
          NET_TYPE,
          u64(100_000)
        );
        const signed = treasury.sign(tx, GEN_HASH);
        await announce(signed);
        bnbDripHashes.push(signed.hash);
      }
    }
    if (bnbDripHashes.length > 0) {
      console.log(`⏳ Dripping 0.01 BNB to ${bnbDripHashes.length} accounts for XPX/BNB bids...`);
      const dripRes = await waitConfirmed(bnbDripHashes);
      console.log(`   BNB drip confirmed: ${dripRes.confirmed.length}, failed: ${dripRes.failed.length}`);
    }
  }

  // Step 2: Build 10 Asks (accounts 0..9) + 10 Bids (accounts 10..19) on XPX/USDT
  // Plus 5 Asks (accounts 0..4) + 5 Bids (accounts 10..14) on XPX/BNB (Catapult allows 1 offer per mosaic per tx!)
  const hashes = [];
  const askAmounts = [400, 500, 600, 700, 750, 800, 850, 850, 900, 900];
  const bidAmounts = [400, 500, 600, 700, 800, 900, 1000, 1100, 1200, 1300];

  for (let i = 0; i < 10; i++) {
    const acc = accounts[i];
    const tickStep = (i + 1) * 0.000001; // +1..+10 ticks above mid
    const askPriceUsdt = Number((midUsdt + tickStep).toFixed(6));
    const xpxQty = askAmounts[i];
    const xpxAtomic = BigInt(xpxQty) * 1_000_000n;
    const usdtAtomic = BigInt(Math.round(xpxQty * askPriceUsdt * 1e6));

    const offers = [
      // Ask on XPX/USDT => BUY_OFFER (1) on USDT (locking XPX, wanting USDT)
      new AddExchangeOffer(
        new MosaicId(USDT_HEX),
        u64(usdtAtomic),
        u64(xpxAtomic),
        ExchangeOfferType.BUY_OFFER,
        u64(DURATION)
      ),
    ];

    // Accounts 0..4 also post an Ask on XPX/BNB (300..500 XPX)
    if (i < 5) {
      const bnbQtyXpx = 200 + i * 50;
      const askPriceBnb = Number((midBnb + (i + 1) * 0.00000001).toFixed(8));
      const bnbAtomic = BigInt(Math.max(1, Math.round(bnbQtyXpx * askPriceBnb * 1e6)));
      offers.push(
        new AddExchangeOffer(
          new MosaicId(BNB_HEX),
          u64(bnbAtomic),
          u64(BigInt(bnbQtyXpx) * 1_000_000n),
          ExchangeOfferType.BUY_OFFER,
          u64(DURATION)
        )
      );
    }

    const tx = AddExchangeOfferTransaction.create(Deadline.create(), offers, NET_TYPE, u64(150_000));
    const signed = acc.sign(tx, GEN_HASH);
    await announce(signed);
    hashes.push(signed.hash);
  }

  for (let i = 0; i < 10; i++) {
    const acc = accounts[10 + i];
    const tickStep = (i + 1) * 0.000001; // -1..-10 ticks below mid
    const bidPriceUsdt = Math.max(0.000001, Number((midUsdt - tickStep).toFixed(6)));
    const xpxQty = bidAmounts[i];
    const xpxAtomic = BigInt(xpxQty) * 1_000_000n;
    const usdtAtomic = BigInt(Math.max(1, Math.round(xpxQty * bidPriceUsdt * 1e6)));

    const offers = [
      // Bid on XPX/USDT => SELL_OFFER (0) on USDT (locking USDT, wanting XPX)
      new AddExchangeOffer(
        new MosaicId(USDT_HEX),
        u64(usdtAtomic),
        u64(xpxAtomic),
        ExchangeOfferType.SELL_OFFER,
        u64(DURATION)
      ),
    ];

    // Accounts 10..14 also post a Bid on XPX/BNB
    if (i < 5) {
      const bnbQtyXpx = 200 + i * 50;
      const bidPriceBnb = Math.max(0.00000001, Number((midBnb - (i + 1) * 0.00000001).toFixed(8)));
      const bnbAtomic = BigInt(Math.max(1, Math.round(bnbQtyXpx * bidPriceBnb * 1e6)));
      offers.push(
        new AddExchangeOffer(
          new MosaicId(BNB_HEX),
          u64(bnbAtomic),
          u64(BigInt(bnbQtyXpx) * 1_000_000n),
          ExchangeOfferType.SELL_OFFER,
          u64(DURATION)
        )
      );
    }

    const tx = AddExchangeOfferTransaction.create(Deadline.create(), offers, NET_TYPE, u64(150_000));
    const signed = acc.sign(tx, GEN_HASH);
    await announce(signed);
    hashes.push(signed.hash);
  }

  console.log(`⏳ Broadcast ${hashes.length} native L1 AddExchangeOffer transactions (30 resting offers across XPX/USDT & XPX/BNB). Waiting for block confirmation...`);
  const res = await waitConfirmed(hashes);
  console.log(`✅ Confirmed: ${res.confirmed.length} | Failed: ${res.failed.length} | TimedOut: ${res.timedOut.length}`);
  if (res.failed.length > 0) {
    console.log('   Failed details:', JSON.stringify(res.failed));
  }

  // Verify live Render API immediately returns the populated Native L1 order books!
  const [usdtBook, bnbBook] = await Promise.all([
    fetch(`${RENDER_URL}/api/l1-exchange/depth?pair=xpx_usdt&refresh=1`).then((r) => r.json()),
    fetch(`${RENDER_URL}/api/l1-exchange/depth?pair=xpx_bnb&refresh=1`).then((r) => r.json()),
  ]);

  console.log('\n📊 LIVE RENDER NATIVE L1 ORDER BOOK STATUS:');
  console.log(`   XPX/USDT -> Bids: ${(usdtBook.bids || []).length} levels (best $${usdtBook.best_bid_float}) | Asks: ${(usdtBook.asks || []).length} levels (best $${usdtBook.best_ask_float})`);
  console.log(`   XPX/BNB  -> Bids: ${(bnbBook.bids || []).length} levels (best ${bnbBook.best_bid_float} BNB) | Asks: ${(bnbBook.asks || []).length} levels (best ${bnbBook.best_ask_float} BNB)\n`);
}

main().catch((err) => {
  console.error('FATAL:', err);
  process.exit(1);
});
