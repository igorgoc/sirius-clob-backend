#!/usr/bin/env node
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sdk = require('tsjs-xpx-chain-sdk');

const config = require('../dashboard/testnet2_config');
const nativeL1 = require('../dashboard/native_l1_exchange');
const mm = require('./native_l1_market_maker');

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  [FAIL] ${name}: ${err.message}`);
  }
}

(async () => {
  console.log('\n=== 5-Tier Ladder Market Maker Test Suite ===');

  await runTest('1. DEFAULT_LADDER_TIERS has 5 strictly-widening tiers inside F-10 ±5% collar and weights sum to 1.0', async () => {
    const tiers = mm.DEFAULT_LADDER_TIERS;
    assert.strictEqual(tiers.length, 5, 'Expected 5 ladder tiers');
    let prevSpread = 0;
    let weightSum = 0;
    for (const t of tiers) {
      assert.ok(t.halfSpreadPct > prevSpread, `Tier ${t.tier} spread must strictly increase`);
      assert.ok(t.halfSpreadPct < 5.0, `Tier ${t.tier} spread (${t.halfSpreadPct}%) must stay strictly inside ±5% F-10 collar`);
      prevSpread = t.halfSpreadPct;
      weightSum += t.sizeWeight;
    }
    assert.ok(Math.abs(weightSum - 1.0) < 1e-6, `Expected weight sum 1.0, got ${weightSum}`);
  });

  await runTest('2. loadMarketMakerLadderAccounts reads RAM secret file, strips comments, and deduplicates keys', async () => {
    const tmpFile = path.join(os.tmpdir(), `sirius_mm_ladder_test_${Date.now()}.key`);
    const accs = Array.from({ length: 5 }, () => sdk.Account.generateNewAccount(config.NETWORK_TYPE, 1));
    // Include comments, blank lines, and a duplicate of accs[0]
    const content = [
      '# 5-Tier Ladder RAM secret file',
      accs[0].privateKey,
      accs[0].privateKey + '  # duplicate must be ignored',
      accs[1].privateKey,
      '',
      accs[2].privateKey,
      accs[3].privateKey,
      accs[4].privateKey,
    ].join('\n');
    fs.writeFileSync(tmpFile, content, { mode: 0o600 });

    const prevFile = process.env.SIRIUS_L1_MM_LADDER_KEYS_FILE;
    process.env.SIRIUS_L1_MM_LADDER_KEYS_FILE = tmpFile;
    try {
      const loaded = mm.loadMarketMakerLadderAccounts();
      assert.strictEqual(loaded.length, 5, 'Should load 5 unique accounts');
      for (let i = 0; i < 5; i += 1) {
        assert.strictEqual(loaded[i].publicKey.toUpperCase(), accs[i].publicKey.toUpperCase());
      }
    } finally {
      if (prevFile === undefined) delete process.env.SIRIUS_L1_MM_LADDER_KEYS_FILE;
      else process.env.SIRIUS_L1_MM_LADDER_KEYS_FILE = prevFile;
      fs.unlinkSync(tmpFile);
    }
  });

  await runTest('3. loadMarketMakerLadderAccounts fails closed if configured secret file is missing', async () => {
    const prevFile = process.env.SIRIUS_L1_MM_LADDER_KEYS_FILE;
    process.env.SIRIUS_L1_MM_LADDER_KEYS_FILE = '/nonexistent/path/sirius_mm_ladder_missing';
    try {
      assert.throws(() => mm.loadMarketMakerLadderAccounts(), /MM secret file not found/);
    } finally {
      if (prevFile === undefined) delete process.env.SIRIUS_L1_MM_LADDER_KEYS_FILE;
      else process.env.SIRIUS_L1_MM_LADDER_KEYS_FILE = prevFile;
    }
  });

  // Stub getAccountL1Offers to avoid live network dependency in unit tests
  const origGetOffers = nativeL1.getAccountL1Offers;
  nativeL1.getAccountL1Offers = async () => ({ ok: true, offers: [] });

  try {
    const mockOracle = {
      xpx_usdt: { markPrice: 0.0001, quorumCount: 3, quorumRequired: 2 },
      xpx_bnb: { markPrice: 0.00000016, quorumCount: 3, quorumRequired: 2 },
    };

    await runTest('4. runMarketMakerLadderStep generates 20 BFT-collar-approved quotes (5 tiers x 2 pairs x 2 sides) with monotonic prices', async () => {
      const accs = Array.from({ length: 5 }, () => sdk.Account.generateNewAccount(config.NETWORK_TYPE, 1));
      const res = await mm.runMarketMakerLadderStep({
        overrideAccounts: accs,
        overrideOracle: mockOracle,
        pairs: ['xpx_usdt', 'xpx_bnb'],
        dryRun: true,
      });

      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.mode, 'ladder');
      assert.strictEqual(res.totalTiers, 5);
      assert.strictEqual(res.results.length, 20, `Expected 20 quote actions, got ${res.results.length}`);

      const rejected = res.results.filter((r) => r.action === 'REJECTED_BY_BFT_COLLAR');
      assert.strictEqual(rejected.length, 0, `Expected 0 collar rejections, got ${JSON.stringify(rejected)}`);

      // Verify monotonic Bids (Tier 1 highest -> Tier 5 lowest) & Asks (Tier 1 lowest -> Tier 5 highest) on both pairs
      for (const pair of ['xpx_usdt', 'xpx_bnb']) {
        const bids = res.results.filter((r) => r.pair === pair && r.side === 'BUY').sort((a, b) => a.tier - b.tier);
        const asks = res.results.filter((r) => r.pair === pair && r.side === 'SELL').sort((a, b) => a.tier - b.tier);
        assert.strictEqual(bids.length, 5);
        assert.strictEqual(asks.length, 5);
        for (let i = 1; i < 5; i += 1) {
          assert.ok(bids[i].targetPrice < bids[i - 1].targetPrice, `${pair} BUY tier ${i + 1} must be lower than tier ${i}`);
          assert.ok(asks[i].targetPrice > asks[i - 1].targetPrice, `${pair} SELL tier ${i + 1} must be higher than tier ${i}`);
        }
        assert.ok(bids[0].targetPrice < asks[0].targetPrice, `${pair} book must never be crossed`);
      }
    });

    await runTest('5. F-10 BFT collar STILL rejects any ladder tier configured beyond ±5.0% from Fair Price', async () => {
      const accs = [sdk.Account.generateNewAccount(config.NETWORK_TYPE, 1)];
      const res = await mm.runMarketMakerLadderStep({
        overrideAccounts: accs,
        overrideOracle: mockOracle,
        pairs: ['xpx_usdt'],
        tiers: [{ tier: 1, name: 'ROGUE-TIER', halfSpreadPct: 7.5, sizeWeight: 1.0, deadbandPct: 1.5 }],
        dryRun: true,
      });

      assert.strictEqual(res.results.length, 2);
      for (const r of res.results) {
        assert.strictEqual(r.action, 'REJECTED_BY_BFT_COLLAR', `Expected F-10 BFT collar rejection, got ${r.action}`);
      }
    });
  } finally {
    nativeL1.getAccountL1Offers = origGetOffers;
  }

  console.log(`\nResult: ${passed} passed, ${failed} failed\n`);
  process.exit(failed > 0 ? 1 : 0);
})();
