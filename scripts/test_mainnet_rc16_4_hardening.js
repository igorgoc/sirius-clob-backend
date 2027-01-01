#!/usr/bin/env node
/**
 * rc-16.4 / rc-16.5 / rc-16.6 Mainnet Freshness, Operator & Conservative Reconciliation Suite (100% Offline)
 *
 * Covers every fix across rc-16.4, rc-16.5, and Astra AI rc-16.5 remediation (RC165-M-01 & RC165-R-01):
 *   1.  operator_dashboard.queryBridgeSqliteSummary reads fee_wei, formats 6-dec strings, marks FAILED_PERMANENT terminal.
 *   2.  selectBestSiriusNode rejects height discovery failure, common stale wall-clock tip (equal positive height!),
 *       wrong network/genesis hash, and below-high-water regression; accepts only fully verified wall-clock fresh endpoints.
 *   3.  resolveVerifiedSiriusNodes enforces strict `verifiedFresh === true` and non-empty `verifiedUrls`.
 *   4.  bridge_watchtower.fetchSiriusAccountMosaicBalances skips lagging peers & fails closed (null) on unverified freshness.
 *   5.  bridge_watchtower.fetchSiriusMosaicSupplyAtomic fails closed (null) on unverified freshness & returns exact BigInt when fresh.
 *   6.  bridge_watchtower.defaultVerifySiriusBurnExists enforces verified freshness even when SIRIUS_MAINNET_NODE_URL is set.
 *   7.  fetchVerifiedMainnetAccountBalances & parseValidatedAccountMosaics reject incomplete/malformed 200 payloads as degraded (UNKNOWN).
 *   8.  native_l1_exchange.getL1RecentTrades ALWAYS bounds &fromHeight= on verified peers and throws explicit degraded error when unverified.
 *   9.  native_l1_exchange.getFreshBroadcastNodes excludes lagging peers & returns [] under requireVerified=true when unverified.
 *   10. bridge_relayer.waitForBscTxReceipt resolves normally and keeps event loop alive to reject with BSC_TX_WAIT_TIMEOUT.
 *   11. bridge_relayer.reconcileSubmittedBscTx conservative policy: RPC error -> UNKNOWN, provider disagreement -> UNKNOWN,
 *       absent within grace window -> UNKNOWN, pending on 1 peer -> PENDING, post-grace absent -> DROPPED, clean revert -> REVERTED.
 *   12. bridge_relayer.relaySignedBscWithdrawals persists tx.hash before timeout, defers on RPC error/grace/pending, reconciles delayed receipt.
 *   13. bridge_relayer.relaySignedBscWithdrawals restart recovery preserves saved tx.hash on-chain & retries only after grace window.
 *   14. bridge_relayer.sweepWatchedForwarders persists sweep tx.hash in SQLite across restart, defers on RPC error/pending, reconciles delayed sweep.
 *   15. Durable SQLite Sirius high-water mark survives DB close/reopen restart and blocks stale lower-height nodes in candidateUrls mode.
 *   16. scripts/update_sirius.sh preserves SIRIUS_SIGNER_RPC_URLS on both rollback and normal compose up.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { Deadline } = require('tsjs-xpx-chain-sdk');
const clobDb = require('../dashboard/clob_db');
const operatorDashboard = require('../dashboard/operator_dashboard');
const l1Client = require('../dashboard/testnet2_client');
const bridgeWatchtower = require('../dashboard/bridge_watchtower');
const nativeL1Exchange = require('../dashboard/native_l1_exchange');
const bridgeRelayer = require('../dashboard/bridge_relayer');

const MAINNET_GENESIS = '10540AD3A1BF46B1A05D8B1CF0252BC9FB2E0B53CFD748262B0CE341CEAFEB6B';
const NEMESIS_MS = Number(Deadline.timestampNemesisBlock || 1459468800) * 1000;

function toU64Pair(msBigInt) {
  const b = BigInt(msBigInt);
  return [Number(b & 0xffffffffn), Number((b >> 32n) & 0xffffffffn)];
}

function makeBlockResp(height, networkType, ageSec, nowMs) {
  const relMs = BigInt(Math.max(1000, nowMs - ageSec * 1000 - NEMESIS_MS));
  return {
    meta: { hash: 'AA'.repeat(32) },
    block: {
      height: [height, 0],
      version: ((networkType << 24) | 7) >>> 0,
      timestamp: toU64Pair(relMs),
    },
  };
}

function makeGenesisResp(genHash = MAINNET_GENESIS, networkType = 184) {
  return {
    meta: { generationHash: genHash },
    block: { height: [1, 0], version: ((networkType << 24) | 3) >>> 0, timestamp: [0, 0] },
  };
}

const EXPECTED_TESTS = 22;
let passed = 0;
let failed = 0;
let suiteFinished = false;

// RC164-M-01 completion guard: NEVER allow Node to silently exit 0 if an async test stalls or exits early!
process.on('beforeExit', () => {
  if (!suiteFinished || passed + failed !== EXPECTED_TESTS) {
    console.error(
      `\n❌ FATAL: Regression suite terminated prematurely! completed=${passed + failed}/${EXPECTED_TESTS}, passed=${passed}, failed=${failed}, suiteFinished=${suiteFinished}`
    );
    process.exitCode = 1;
  }
});

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`  [PASS] ${name}`);
    passed += 1;
  } catch (err) {
    console.error(`  [FAIL] ${name}: ${err && err.stack ? err.stack : err}`);
    failed += 1;
  }
}

(async () => {
  console.log('=== rc-16.4 / rc-16.5 / rc-16.6 / rc-16.7 Mainnet Hardening Regression Suite ===');

  // 1. operator_dashboard.queryBridgeSqliteSummary
  await runTest('1. operator_dashboard reads fee_wei, formats 6-dec amounts, marks FAILED_PERMANENT terminal, and avoids broken self-claim links', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc166-op-'));
    const dbPath = path.join(tmpDir, 'clob_state.db');
    const db = clobDb.getDb(dbPath);
    try {
      clobDb.upsertBridgeTransfer(
        {
          transferId: 'IN:56:be370b01:1',
          direction: 'BSC_TO_SIRIUS',
          networkEnv: 'mainnet',
          token: 'BNB',
          amountAtomic: '15000',
          amountWei: '15000000000000000',
          feeWei: '0',
          netPayoutWei: '15000000000000000',
          sourceTxHash: '0x' + 'aa'.repeat(32),
          sourceAddress: '0x1111111111111111111111111111111111111111',
          destAddress: 'XCOIZWU2JTFTSYA365IEKGNI5A24D22WYIKYCQPH',
          destTxHash: 'BB'.repeat(32),
          status: 'COMPLETED',
        },
        db
      );
      clobDb.upsertBridgeTransfer(
        {
          transferId: 'OUT:56:be370b01:' + 'CC'.repeat(32),
          direction: 'SIRIUS_TO_BSC',
          networkEnv: 'mainnet',
          token: 'BNB',
          amountAtomic: '15000',
          amountWei: '15000000000000000',
          feeWei: '2000000000000000',
          netPayoutWei: '13000000000000000',
          sourceTxHash: 'CC'.repeat(32),
          sourceAddress: 'XCOIZWU2JTFTSYA365IEKGNI5A24D22WYIKYCQPH',
          destAddress: '0x1111111111111111111111111111111111111111',
          destTxHash: 'SELF_CLAIMED_ON_BSC',
          status: 'COMPLETED',
        },
        db
      );
      clobDb.upsertBridgeTransfer(
        {
          transferId: 'IN:56:be370b01:2',
          direction: 'BSC_TO_SIRIUS',
          networkEnv: 'mainnet',
          token: 'USDT',
          amountAtomic: '12000000',
          amountWei: '12000000000000000000',
          feeWei: '0',
          netPayoutWei: '12000000000000000000',
          sourceTxHash: '0x' + 'dd'.repeat(32),
          sourceAddress: '0x1111111111111111111111111111111111111111',
          destAddress: 'XCOIZWU2JTFTSYA365IEKGNI5A24D22WYIKYCQPH',
          status: 'FAILED_PERMANENT',
        },
        db
      );

      const summary = operatorDashboard.queryBridgeSqliteSummary(
        { getDb: () => db, listWatchedBridgeForwarders: clobDb.listWatchedBridgeForwarders },
        'mainnet'
      );
      assert.strictEqual(summary.totalTransfers, 3);
      assert.strictEqual(summary.totalDeposits, 1);
      assert.strictEqual(summary.totalWithdrawals, 1);
      assert.strictEqual(summary.nonTerminalCount, 0);
      assert.strictEqual(summary.totalDepositedBnb, '0.015000');
      assert.strictEqual(summary.totalWithdrawnBnb, '0.015000');
      const wdRow = summary.recentTransfers.find((r) => r.direction === 'SIRIUS_TO_BSC');
      assert.ok(wdRow);
      assert.strictEqual(wdRow.fee, '0.002000');

      const html = operatorDashboard.getOperatorDashboardHtml();
      assert.ok(html.includes('SELF_CLAIMED_ON_BSC'));
      assert.ok(html.includes('isValidEvmHash'));
    } finally {
      try { db.close(); } catch (_) {}
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 2. RC165-M-01: Wall-clock tip freshness, genesis/network identity & high-water enforcement
  await runTest('2. selectBestSiriusNode rejects common stale wall-clock tips, wrong network/genesis, height outages, and high-water regressions', async () => {
    l1Client.resetNodeHeightCacheForTests();
    const nowMs = Date.now();

    // 2a. Height discovery outage -> verifiedFresh=false
    const failedSel = await l1Client.selectBestSiriusNode({
      force: true,
      requireFresh: true,
      expectedNetworkType: 184,
      expectedGenerationHash: MAINNET_GENESIS,
      candidateUrls: ['https://arcturus.xpxsirius.io', 'https://aldebaran.xpxsirius.io'],
      fetchFn: async () => { throw new Error('ECONNREFUSED'); },
      nowMs,
    });
    assert.strictEqual(failedSel.verifiedFresh, false);
    assert.deepStrictEqual(failedSel.verifiedUrls, []);

    // 2b. Equal positive height on BOTH nodes, BUT wall-clock block timestamp is 30 min old (common stale tip!) -> MUST REJECT!
    const commonStale = await l1Client.selectBestSiriusNode({
      force: true,
      requireFresh: true,
      expectedNetworkType: 184,
      expectedGenerationHash: MAINNET_GENESIS,
      candidateUrls: ['https://arcturus.xpxsirius.io', 'https://aldebaran.xpxsirius.io'],
      fetchFn: async (url) => {
        if (url.endsWith('/chain/height')) return { height: [14498000, 0] };
        if (url.endsWith('/block/1')) return makeGenesisResp(MAINNET_GENESIS, 184);
        if (url.endsWith('/block/14498000')) return makeBlockResp(14498000, 184, 1800, nowMs); // 30m stale!
        throw new Error(`unexpected ${url}`);
      },
      nowMs,
    });
    assert.strictEqual(commonStale.verifiedFresh, false, 'Common stale wall-clock tip MUST be rejected even when peers agree on height!');
    assert.deepStrictEqual(commonStale.verifiedUrls, []);
    assert.ok(String(commonStale.freshnessReason).includes('SIRIUS_TIP_STALE'));

    // 2c. Wrong genesis hash / wrong network version -> MUST REJECT!
    const wrongChain = await l1Client.selectBestSiriusNode({
      force: true,
      requireFresh: true,
      expectedNetworkType: 184,
      expectedGenerationHash: MAINNET_GENESIS,
      candidateUrls: ['https://rogue.example.invalid'],
      fetchFn: async (url) => {
        if (url.endsWith('/chain/height')) return { height: [14498500, 0] };
        if (url.endsWith('/block/1')) return makeGenesisResp('FF'.repeat(32), 184);
        if (url.endsWith('/block/14498500')) return makeBlockResp(14498500, 184, 15, nowMs);
        throw new Error(`unexpected ${url}`);
      },
      nowMs,
    });
    assert.strictEqual(wrongChain.verifiedFresh, false);
    assert.ok(String(wrongChain.freshnessReason).includes('GENESIS_HASH_MISMATCH'));

    // 2d. Valid fresh Mainnet tip + lagging peer -> ONLY fresh verified endpoint accepted!
    const mixedOk = await l1Client.selectBestSiriusNode({
      force: true,
      requireFresh: true,
      expectedNetworkType: 184,
      expectedGenerationHash: MAINNET_GENESIS,
      minHeightFloor: 14498000,
      candidateUrls: ['https://arcturus.xpxsirius.io', 'https://aldebaran.xpxsirius.io'],
      fetchFn: async (url) => {
        if (url.includes('aldebaran') && url.endsWith('/chain/height')) return { height: [14478098, 0] };
        if (url.includes('arcturus') && url.endsWith('/chain/height')) return { height: [14498353, 0] };
        if (url.includes('arcturus') && url.endsWith('/block/1')) return makeGenesisResp(MAINNET_GENESIS, 184);
        if (url.includes('arcturus') && url.endsWith('/block/14498353')) return makeBlockResp(14498353, 184, 25, nowMs);
        throw new Error(`unexpected ${url}`);
      },
      nowMs,
    });
    assert.strictEqual(mixedOk.verifiedFresh, true);
    assert.deepStrictEqual(mixedOk.verifiedUrls, ['https://arcturus.xpxsirius.io']);
    assert.deepStrictEqual(mixedOk.staleUrls, ['https://aldebaran.xpxsirius.io']);
    l1Client.resetNodeHeightCacheForTests();
  });

  // 3. RC165-M-01: Strict `verifiedFresh === true` validation
  await runTest('3. resolveVerifiedSiriusNodes enforces strict verifiedFresh === true and rejects missing flags or empty verifiedUrls', async () => {
    assert.strictEqual(
      l1Client.resolveVerifiedSiriusNodes({ rankedUrls: ['https://arcturus.xpxsirius.io'], maxHeight: 14498353 }).ok,
      false,
      'Missing verifiedFresh must fail closed'
    );
    assert.strictEqual(
      l1Client.resolveVerifiedSiriusNodes({ verifiedFresh: true, rankedUrls: ['https://arcturus.xpxsirius.io'], verifiedUrls: [], maxHeight: 14498353 }).ok,
      false,
      'Empty verifiedUrls must fail closed even if rankedUrls is non-empty'
    );
    assert.strictEqual(
      l1Client.resolveVerifiedSiriusNodes({ verifiedFresh: true, verifiedUrls: ['https://arcturus.xpxsirius.io'], maxHeight: 0 }).ok,
      false
    );
    const ok = l1Client.resolveVerifiedSiriusNodes({ verifiedFresh: true, verifiedUrls: ['https://arcturus.xpxsirius.io'], maxHeight: 14498353 });
    assert.strictEqual(ok.ok, true);
    assert.deepStrictEqual(ok.urls, ['https://arcturus.xpxsirius.io']);
  });

  // 4. bridge_watchtower.fetchSiriusAccountMosaicBalances
  await runTest('4. fetchSiriusAccountMosaicBalances skips lagging peers & fails closed (null) when freshness is unverified', async () => {
    const origSelect = l1Client.selectBestSiriusNode;
    const origFetchJson = l1Client.fetchJson;
    const queried = [];
    try {
      l1Client.selectBestSiriusNode = async () => ({
        bestUrl: 'https://arcturus.xpxsirius.io',
        rankedUrls: ['https://arcturus.xpxsirius.io'],
        verifiedUrls: ['https://arcturus.xpxsirius.io'],
        staleUrls: ['https://aldebaran.xpxsirius.io'],
        maxHeight: 14498353,
        verifiedFresh: true,
        freshnessReason: 'OK',
      });
      l1Client.fetchJson = async (url) => {
        queried.push(url);
        throw new Error('ETIMEDOUT');
      };
      assert.strictEqual(await bridgeWatchtower.fetchSiriusAccountMosaicBalances('XCOIZWU2JTFTSYA365IEKGNI5A24D22WYIKYCQPH', ['1F860AF8E86E6BB0']), null);
      assert.strictEqual(queried.length, 1);

      queried.length = 0;
      l1Client.selectBestSiriusNode = async () => ({
        bestUrl: 'https://aldebaran.xpxsirius.io',
        rankedUrls: ['https://aldebaran.xpxsirius.io'],
        verifiedUrls: [],
        maxHeight: 14478098,
        verifiedFresh: false,
        freshnessReason: 'SIRIUS_TIP_STALE',
      });
      assert.strictEqual(await bridgeWatchtower.fetchSiriusAccountMosaicBalances('XCOIZWU2JTFTSYA365IEKGNI5A24D22WYIKYCQPH', ['1F860AF8E86E6BB0']), null);
      assert.strictEqual(queried.length, 0);
    } finally {
      l1Client.selectBestSiriusNode = origSelect;
      l1Client.fetchJson = origFetchJson;
    }
  });

  // 5. bridge_watchtower.fetchSiriusMosaicSupplyAtomic
  await runTest('5. fetchSiriusMosaicSupplyAtomic fails closed (null) when freshness unverified & returns exact BigInt when verified-fresh', async () => {
    const origSelect = l1Client.selectBestSiriusNode;
    const origFetchJson = l1Client.fetchJson;
    let queries = 0;
    try {
      l1Client.selectBestSiriusNode = async () => ({
        bestUrl: 'https://aldebaran.xpxsirius.io',
        rankedUrls: ['https://aldebaran.xpxsirius.io'],
        verifiedUrls: [],
        maxHeight: 0,
        verifiedFresh: false,
        freshnessReason: 'SIRIUS_TIP_STALE',
      });
      l1Client.fetchJson = async () => {
        queries += 1;
        return { mosaic: { supply: [40000000, 0] } };
      };
      assert.strictEqual(await bridgeWatchtower.fetchSiriusMosaicSupplyAtomic('1F860AF8E86E6BB0'), null);
      assert.strictEqual(queries, 0);

      l1Client.selectBestSiriusNode = async () => ({
        bestUrl: 'https://arcturus.xpxsirius.io',
        rankedUrls: ['https://arcturus.xpxsirius.io'],
        verifiedUrls: ['https://arcturus.xpxsirius.io'],
        maxHeight: 14498353,
        verifiedFresh: true,
        freshnessReason: 'OK',
      });
      assert.strictEqual(await bridgeWatchtower.fetchSiriusMosaicSupplyAtomic('1F860AF8E86E6BB0'), 40_000_000n);
      assert.strictEqual(queries, 1);
    } finally {
      l1Client.selectBestSiriusNode = origSelect;
      l1Client.fetchJson = origFetchJson;
    }
  });

  // 6. RC165-M-01: defaultVerifySiriusBurnExists enforces verified freshness EVEN on explicit SIRIUS_MAINNET_NODE_URL pin
  await runTest('6. defaultVerifySiriusBurnExists subjects explicit SIRIUS_MAINNET_NODE_URL to verified freshness (no bypass)', async () => {
    const origSelect = l1Client.selectBestSiriusNode;
    const origFetch = global.fetch;
    const prevExplicit = process.env.SIRIUS_MAINNET_NODE_URL;
    let capturedCandidates = null;
    let burnQueries = 0;
    try {
      process.env.SIRIUS_MAINNET_NODE_URL = 'https://pinned-stale.example.invalid';
      l1Client.selectBestSiriusNode = async (opts) => {
        capturedCandidates = opts && opts.candidateUrls;
        return {
          bestUrl: 'https://pinned-stale.example.invalid',
          rankedUrls: ['https://pinned-stale.example.invalid'],
          verifiedUrls: [],
          maxHeight: 14478098,
          verifiedFresh: false,
          freshnessReason: 'SIRIUS_TIP_STALE',
        };
      };
      global.fetch = async () => {
        burnQueries += 1;
        return { ok: false, status: 404, json: async () => ({}) };
      };

      const res = await bridgeWatchtower.defaultVerifySiriusBurnExists('B'.repeat(64), {
        isMainnet: true,
        siriusNetworkType: 184,
        siriusBridgeAddress: 'XBXJ7IL2TWAHPTNSBUVO73QUY7T4KLRBKAB7CMRB',
      });
      assert.deepStrictEqual(capturedCandidates, ['https://pinned-stale.example.invalid']);
      assert.strictEqual(res.exists, null, 'Stale explicit pin MUST fail closed as inconclusive (exists: null), NEVER bypass!');
      assert.ok(String(res.reason).includes('SIRIUS_NODE_FRESHNESS_UNVERIFIED'));
      assert.strictEqual(burnQueries, 0, 'Must NOT query burn endpoint on unverified explicit pin');
    } finally {
      l1Client.selectBestSiriusNode = origSelect;
      global.fetch = origFetch;
      if (prevExplicit === undefined) delete process.env.SIRIUS_MAINNET_NODE_URL;
      else process.env.SIRIUS_MAINNET_NODE_URL = prevExplicit;
    }
  });

  // 7. RC165-M-01: Strict account payload validation (no silent zero-balance normalization!)
  await runTest('7. fetchVerifiedMainnetAccountBalances rejects incomplete/malformed 200 payloads as degraded (UNKNOWN) instead of 0 balances', async () => {
    const addr = 'XCOIZWU2JTFTSYA365IEKGNI5A24D22WYIKYCQPH';
    const freshSelect = async () => ({
      bestUrl: 'https://arcturus.xpxsirius.io',
      rankedUrls: ['https://arcturus.xpxsirius.io'],
      verifiedUrls: ['https://arcturus.xpxsirius.io'],
      maxHeight: 14498353,
      verifiedFresh: true,
      freshnessReason: 'OK',
    });

    // 7a. HTTP 200 with empty `{}` (missing account) -> MUST return degraded UNKNOWN!
    const emptyBody = await l1Client.fetchVerifiedMainnetAccountBalances(addr, {
      selectFn: freshSelect,
      fetchFn: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    });
    assert.strictEqual(emptyBody.ok, false);
    assert.strictEqual(emptyBody.degraded, true);
    assert.strictEqual(emptyBody.reason, 'INCOMPLETE_ACCOUNT_PAYLOAD');

    // 7b. HTTP 200 with `{ account: {} }` (missing mosaics array) -> MUST return degraded UNKNOWN!
    const missingMosaics = await l1Client.fetchVerifiedMainnetAccountBalances(addr, {
      selectFn: freshSelect,
      fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ account: { address: addr } }) }),
    });
    assert.strictEqual(missingMosaics.ok, false);
    assert.strictEqual(missingMosaics.degraded, true);
    assert.strictEqual(missingMosaics.reason, 'MISSING_ACCOUNT_MOSAICS_ARRAY');

    // 7c. HTTP 200 with malformed mosaic amount -> MUST return degraded UNKNOWN!
    const badAmount = await l1Client.fetchVerifiedMainnetAccountBalances(addr, {
      selectFn: freshSelect,
      fetchFn: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ account: { mosaics: [{ id: [0x9faebc59, 0x402b2f57], amount: 'not-a-number' }] } }),
      }),
    });
    assert.strictEqual(badAmount.ok, false);
    assert.strictEqual(badAmount.degraded, true);
    assert.strictEqual(badAmount.reason, 'INVALID_MOSAIC_AMOUNT');

    // 7d. Valid 200 payload -> exact BigInt map
    const okRes = await l1Client.fetchVerifiedMainnetAccountBalances(addr, {
      selectFn: freshSelect,
      fetchFn: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          account: {
            mosaics: [
              { id: [0x9faebc59, 0x402b2f57], amount: [500_000_000, 0] },
              { id: [0xe86e6bb0, 0x1f860af8], amount: [40_000_000, 0] },
            ],
          },
        }),
      }),
    });
    assert.strictEqual(okRes.ok, true);
    assert.strictEqual(okRes.degraded, false);
    assert.strictEqual(okRes.balancesMap.get('402b2f579faebc59'), 500_000_000n);
    assert.strictEqual(okRes.balancesMap.get('1f860af8e86e6bb0'), 40_000_000n);
  });

  // 8. RC165-M-01: getL1RecentTrades ALWAYS bounds &fromHeight= on verified peers and throws explicit degraded error on unverified!
  await runTest('8. getL1RecentTrades uses ONLY verified nodes with bounded fromHeight and refuses unbounded fallback when unverified', async () => {
    const origSelect = l1Client.selectBestSiriusNode;
    const origFailover = l1Client.withNodeFailover;
    const origFetchJson = l1Client.fetchJson;
    let capturedUrl = '';
    let failoverCalled = false;
    let fetchCalls = 0;
    try {
      // 8a. Unverified freshness -> MUST throw explicit degraded error, ZERO fetches, ZERO generic failover!
      l1Client.selectBestSiriusNode = async () => ({
        bestUrl: 'https://aldebaran.xpxsirius.io',
        rankedUrls: ['https://aldebaran.xpxsirius.io'],
        verifiedUrls: [],
        maxHeight: 0,
        verifiedFresh: false,
        freshnessReason: 'HEIGHT_DISCOVERY_FAILED',
      });
      l1Client.withNodeFailover = async () => {
        failoverCalled = true;
        return { data: [] };
      };
      l1Client.fetchJson = async (url) => {
        fetchCalls += 1;
        capturedUrl = url;
        return { data: [] };
      };
      let degradedErr = null;
      try {
        await nativeL1Exchange.getL1RecentTrades('xpx_usdt', { limit: 20, forceRefresh: true });
      } catch (e) {
        degradedErr = e;
      }
      assert.ok(degradedErr && degradedErr.degraded === true, 'Must throw explicit degraded error when freshness unverified');
      assert.strictEqual(failoverCalled, false, 'Must NEVER invoke generic unverified withNodeFailover');
      assert.strictEqual(fetchCalls, 0, 'Must NEVER issue unbounded trades fetch when freshness unverified');

      // 8b. Verified fresh tip -> ALWAYS queries verifiedUrls directly with bounded &fromHeight=
      l1Client.selectBestSiriusNode = async () => ({
        bestUrl: 'https://arcturus.xpxsirius.io',
        rankedUrls: ['https://arcturus.xpxsirius.io'],
        verifiedUrls: ['https://arcturus.xpxsirius.io'],
        maxHeight: 14498353,
        verifiedFresh: true,
        freshnessReason: 'OK',
      });
      const trades = await nativeL1Exchange.getL1RecentTrades('xpx_usdt', { limit: 20, forceRefresh: true });
      assert.deepStrictEqual(trades, []);
      assert.strictEqual(failoverCalled, false);
      assert.strictEqual(fetchCalls, 1);
      assert.ok(capturedUrl.startsWith('https://arcturus.xpxsirius.io/transactions/confirmed?'));
      assert.ok(capturedUrl.includes('&fromHeight=14398353'), `Expected bounded &fromHeight=14398353 in ${capturedUrl}`);
    } finally {
      l1Client.selectBestSiriusNode = origSelect;
      l1Client.withNodeFailover = origFailover;
      l1Client.fetchJson = origFetchJson;
    }
  });

  // 9. native_l1_exchange.getFreshBroadcastNodes
  await runTest('9. getFreshBroadcastNodes excludes lagging peers & returns [] under requireVerified=true when unverified', async () => {
    const origSelect = l1Client.selectBestSiriusNode;
    try {
      l1Client.selectBestSiriusNode = async () => ({
        bestUrl: 'https://arcturus.xpxsirius.io',
        rankedUrls: ['https://arcturus.xpxsirius.io'],
        verifiedUrls: ['https://arcturus.xpxsirius.io'],
        staleUrls: ['https://aldebaran.xpxsirius.io'],
        maxHeight: 14498353,
        verifiedFresh: true,
        freshnessReason: 'OK',
      });
      assert.deepStrictEqual(await nativeL1Exchange.getFreshBroadcastNodes(3, { requireVerified: true }), ['https://arcturus.xpxsirius.io']);

      l1Client.selectBestSiriusNode = async () => ({
        bestUrl: 'https://aldebaran.xpxsirius.io',
        rankedUrls: ['https://aldebaran.xpxsirius.io'],
        verifiedUrls: [],
        maxHeight: 0,
        verifiedFresh: false,
        freshnessReason: 'HEIGHT_DISCOVERY_FAILED',
      });
      assert.deepStrictEqual(await nativeL1Exchange.getFreshBroadcastNodes(3, { requireVerified: true }), []);
    } finally {
      l1Client.selectBestSiriusNode = origSelect;
    }
  });

  // 10. RC164-M-01: waitForBscTxReceipt
  await runTest('10. waitForBscTxReceipt resolves normally and keeps event loop alive to reject with BSC_TX_WAIT_TIMEOUT', async () => {
    const okReceipt = await bridgeRelayer.waitForBscTxReceipt({ hash: '0x1234', wait: async () => ({ status: 1, hash: '0x1234' }) }, 200);
    assert.strictEqual(okReceipt.status, 1);

    let timedOut = false;
    try {
      await bridgeRelayer.waitForBscTxReceipt({ hash: '0xdead', wait: () => new Promise(() => {}) }, 40);
    } catch (err) {
      timedOut = /BSC_TX_WAIT_TIMEOUT/.test(err.message || '');
    }
    assert.strictEqual(timedOut, true);
  });

  // 11. RC165-R-01: Conservative reconcileSubmittedBscTx policy matrix
  await runTest('11. reconcileSubmittedBscTx distinguishes RPC error, provider disagreement, grace-window absence (UNKNOWN) from pending/dropped/reverted', async () => {
    const txHash = '0x' + '55'.repeat(32);
    const t0 = 1_700_000_000_000;

    // 11a. Provider transport error -> UNKNOWN (NEVER conflated with null/dropped!)
    const rpcErrRes = await bridgeRelayer.reconcileSubmittedBscTx({
      txHash,
      submittedAtMs: t0 - 300_000,
      providers: [{
        getTransactionReceipt: async () => null,
        getTransaction: async () => { throw new Error('ETIMEDOUT'); },
      }],
      graceMs: 60_000,
      nowMs: t0,
    });
    assert.strictEqual(rpcErrRes.state, 'UNKNOWN');
    assert.ok(rpcErrRes.reason.includes('RPC_LOOKUP_ERROR'));

    // 11b. Multi-provider receipt disagreement (one confirmed, one reverted) -> UNKNOWN
    const disagreeRes = await bridgeRelayer.reconcileSubmittedBscTx({
      txHash,
      submittedAtMs: t0 - 300_000,
      providers: [
        { getTransactionReceipt: async () => ({ status: 1, hash: txHash }), getTransaction: async () => null },
        { getTransactionReceipt: async () => ({ status: 0, hash: txHash }), getTransaction: async () => null },
      ],
      graceMs: 60_000,
      nowMs: t0,
    });
    assert.strictEqual(disagreeRes.state, 'UNKNOWN');
    assert.strictEqual(disagreeRes.reason, 'PROVIDER_RECEIPT_DISAGREEMENT');

    // 11c. Delayed visibility: clean absent across all providers WITHIN grace window -> UNKNOWN (defer!)
    const withinGrace = await bridgeRelayer.reconcileSubmittedBscTx({
      txHash,
      submittedAtMs: t0 - 15_000,
      providers: [
        { getTransactionReceipt: async () => null, getTransaction: async () => null },
        { getTransactionReceipt: async () => null, getTransaction: async () => null },
      ],
      graceMs: 90_000,
      nowMs: t0,
    });
    assert.strictEqual(withinGrace.state, 'UNKNOWN');
    assert.ok(withinGrace.reason.includes('ABSENT_WITHIN_GRACE_WINDOW'));

    // 11d. One provider sees pending tx, another returns null -> PENDING (defer!)
    const partialPending = await bridgeRelayer.reconcileSubmittedBscTx({
      txHash,
      submittedAtMs: t0 - 300_000,
      providers: [
        { getTransactionReceipt: async () => null, getTransaction: async () => null },
        { getTransactionReceipt: async () => null, getTransaction: async () => ({ hash: txHash }) },
      ],
      graceMs: 90_000,
      nowMs: t0,
    });
    assert.strictEqual(partialPending.state, 'PENDING');

    // 11e. Clean absent across ALL providers AFTER grace window with 0 errors -> DROPPED (safe retry)
    const afterGrace = await bridgeRelayer.reconcileSubmittedBscTx({
      txHash,
      submittedAtMs: t0 - 120_000,
      providers: [
        { getTransactionReceipt: async () => null, getTransaction: async () => null },
        { getTransactionReceipt: async () => null, getTransaction: async () => null },
      ],
      graceMs: 90_000,
      nowMs: t0,
    });
    assert.strictEqual(afterGrace.state, 'DROPPED');

    // 11f. Clean on-chain revert across all providers -> REVERTED (safe retry)
    const reverted = await bridgeRelayer.reconcileSubmittedBscTx({
      txHash,
      submittedAtMs: t0 - 10_000,
      providers: [{ getTransactionReceipt: async () => ({ status: 0, hash: txHash }), getTransaction: async () => null }],
      graceMs: 90_000,
      nowMs: t0,
    });
    assert.strictEqual(reverted.state, 'REVERTED');
  });

  // 12. RC165-R-01: Withdrawal timeout -> RPC error deferral -> grace-window deferral -> delayed confirmation
  await runTest('12. relaySignedBscWithdrawals defers on RPC outage and grace-window absence (0 extra gas) before reconciling delayed receipt', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc166-relayer-delay-'));
    const dbPath = path.join(tmpDir, 'clob_state.db');
    const db = clobDb.getDb(dbPath);
    try {
      const vaultAddress = '0xBE370b017659058f83b2Ccf36C7980e086AF65a6';
      const siriusHash = 'E1'.repeat(32);
      const firstBscHash = '0x' + '11'.repeat(32);
      const proof = {
        ok: true,
        vaultAddress,
        value: {
          siriusTxHash: '0x' + siriusHash.toLowerCase(),
          token: '0x0000000000000000000000000000000000000000',
          recipient: '0x2222222222222222222222222222222222222222',
          amountWei: '15000000000000000',
          feeWei: '2000000000000000',
          deadline: Math.floor(Date.now() / 1000) + 1800,
        },
        signatures: ['0x' + 'ab'.repeat(65), '0x' + 'cd'.repeat(65)],
      };
      clobDb.upsertBridgeTransfer(
        {
          transferId: `OUT:56:be370b01:${siriusHash}`,
          direction: 'SIRIUS_TO_BSC',
          networkEnv: 'mainnet',
          token: 'BNB',
          amountAtomic: '15000',
          amountWei: '15000000000000000',
          feeWei: '2000000000000000',
          netPayoutWei: '13000000000000000',
          sourceTxHash: siriusHash,
          sourceAddress: 'XCOIZWU2JTFTSYA365IEKGNI5A24D22WYIKYCQPH',
          destAddress: proof.value.recipient,
          proofJson: JSON.stringify(proof),
          status: 'QUORUM_SIGNED',
        },
        db
      );

      let withdrawCalls = 0;
      let providerMode = 'RPC_ERROR';
      const mockVault = {
        processedWithdrawals: async () => false,
        withdraw: async () => {
          withdrawCalls += 1;
          return { hash: firstBscHash, wait: () => new Promise(() => {}) };
        },
      };
      const mockProvider = {
        getTransactionReceipt: async () => {
          if (providerMode === 'RPC_ERROR') throw new Error('503_RPC_UNAVAILABLE');
          if (providerMode === 'CONFIRMED') return { status: 1, hash: firstBscHash };
          return null;
        },
        getTransaction: async () => {
          if (providerMode === 'RPC_ERROR') throw new Error('503_RPC_UNAVAILABLE');
          if (providerMode === 'PENDING') return { hash: firstBscHash, blockNumber: null };
          return null;
        },
      };
      const cfg = { networkEnv: 'mainnet', contractsDeployed: true, vaultAddress };

      // Tick 1: Broadcasts once, persists firstBscHash, times out on waitForBscTxReceipt
      await bridgeRelayer.relaySignedBscWithdrawals({
        overrideConfig: cfg,
        overrideProvider: mockProvider,
        overrideVault: mockVault,
        waitTimeoutMs: 30,
        reconcileGraceMs: 90_000,
        customDb: db,
      });
      assert.strictEqual(withdrawCalls, 1);

      // Tick 2: Provider throws 503 -> MUST defer as deferredUnknown=1, 0 duplicate broadcasts!
      const tickRpcErr = await bridgeRelayer.relaySignedBscWithdrawals({
        overrideConfig: cfg,
        overrideProvider: mockProvider,
        overrideVault: mockVault,
        waitTimeoutMs: 30,
        reconcileGraceMs: 90_000,
        customDb: db,
      });
      assert.strictEqual(withdrawCalls, 1, 'RPC error MUST NOT trigger duplicate withdraw()');
      assert.strictEqual(tickRpcErr.deferredUnknown, 1);

      // Tick 3: Provider returns clean absent within 90s grace window -> MUST still defer as deferredUnknown=1!
      providerMode = 'ABSENT';
      const tickGrace = await bridgeRelayer.relaySignedBscWithdrawals({
        overrideConfig: cfg,
        overrideProvider: mockProvider,
        overrideVault: mockVault,
        waitTimeoutMs: 30,
        reconcileGraceMs: 90_000,
        customDb: db,
      });
      assert.strictEqual(withdrawCalls, 1, 'Absent within grace window MUST NOT trigger duplicate withdraw()');
      assert.strictEqual(tickGrace.deferredUnknown, 1);

      // Tick 4: Delayed receipt lands -> reconciles to COMPLETED with real firstBscHash!
      providerMode = 'CONFIRMED';
      const tickConfirm = await bridgeRelayer.relaySignedBscWithdrawals({
        overrideConfig: cfg,
        overrideProvider: mockProvider,
        overrideVault: mockVault,
        waitTimeoutMs: 30,
        reconcileGraceMs: 90_000,
        customDb: db,
      });
      assert.strictEqual(withdrawCalls, 1);
      assert.strictEqual(tickConfirm.reconciled, 1);
      const row = db.prepare('SELECT status, dest_tx_hash FROM bridge_transfers WHERE transfer_id = ?').get(`OUT:56:be370b01:${siriusHash}`);
      assert.strictEqual(row.status, 'COMPLETED');
      assert.strictEqual(row.dest_tx_hash, firstBscHash);
    } finally {
      try { db.close(); } catch (_) {}
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 13. RC165-R-01: Restart recovery preserves real saved tx.hash & retries dropped tx only AFTER graceMs
  await runTest('13. relaySignedBscWithdrawals restart recovery preserves saved tx.hash and safely retries dropped tx after grace window', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc166-relayer-restart-'));
    const dbPath = path.join(tmpDir, 'clob_state.db');
    let db = clobDb.getDb(dbPath);
    try {
      const vaultAddress = '0xBE370b017659058f83b2Ccf36C7980e086AF65a6';
      const hashMined = 'F1'.repeat(32);
      const hashDropped = 'F2'.repeat(32);
      const savedTxMined = '0x' + '22'.repeat(32);
      const savedTxDropped = '0x' + '33'.repeat(32);
      const retryTxHash = '0x' + '44'.repeat(32);
      const mkProof = (h) => ({
        ok: true,
        vaultAddress,
        value: {
          siriusTxHash: '0x' + h.toLowerCase(),
          token: '0x0000000000000000000000000000000000000000',
          recipient: '0x2222222222222222222222222222222222222222',
          amountWei: '15000000000000000',
          feeWei: '2000000000000000',
          deadline: Math.floor(Date.now() / 1000) + 1800,
        },
        signatures: ['0x' + 'ab'.repeat(65), '0x' + 'cd'.repeat(65)],
      });

      clobDb.upsertBridgeTransfer(
        {
          transferId: `OUT:56:be370b01:${hashMined}`,
          direction: 'SIRIUS_TO_BSC',
          networkEnv: 'mainnet',
          token: 'BNB',
          amountAtomic: '15000',
          amountWei: '15000000000000000',
          feeWei: '2000000000000000',
          netPayoutWei: '13000000000000000',
          sourceTxHash: hashMined,
          sourceAddress: 'XCOIZWU2JTFTSYA365IEKGNI5A24D22WYIKYCQPH',
          destAddress: '0x2222222222222222222222222222222222222222',
          destTxHash: savedTxMined,
          proofJson: JSON.stringify(mkProof(hashMined)),
          status: 'QUORUM_SIGNED',
        },
        db
      );
      clobDb.upsertBridgeTransfer(
        {
          transferId: `OUT:56:be370b01:${hashDropped}`,
          direction: 'SIRIUS_TO_BSC',
          networkEnv: 'mainnet',
          token: 'BNB',
          amountAtomic: '15000',
          amountWei: '15000000000000000',
          feeWei: '2000000000000000',
          netPayoutWei: '13000000000000000',
          sourceTxHash: hashDropped,
          sourceAddress: 'XCOIZWU2JTFTSYA365IEKGNI5A24D22WYIKYCQPH',
          destAddress: '0x2222222222222222222222222222222222222222',
          destTxHash: savedTxDropped,
          proofJson: JSON.stringify(mkProof(hashDropped)),
          status: 'QUORUM_SIGNED',
        },
        db
      );

      // Simulate full restart
      db.close();
      db = clobDb.getDb(dbPath);

      const submittedFor = [];
      const mockVault = {
        processedWithdrawals: async (h) => h.toLowerCase() === '0x' + hashMined.toLowerCase(),
        withdraw: async (h) => {
          submittedFor.push(h.toLowerCase());
          return { hash: retryTxHash, wait: async () => ({ status: 1, hash: retryTxHash }) };
        },
      };
      const mockProvider = {
        getTransactionReceipt: async () => null,
        getTransaction: async () => null,
      };

      const res = await bridgeRelayer.relaySignedBscWithdrawals({
        overrideConfig: { networkEnv: 'mainnet', contractsDeployed: true, vaultAddress },
        overrideProvider: mockProvider,
        overrideVault: mockVault,
        waitTimeoutMs: 100,
        reconcileGraceMs: 60_000,
        nowMs: Date.now() + 120_000, // Past graceMs -> cleanly dropped!
        customDb: db,
      });

      assert.strictEqual(res.reconciled, 1);
      assert.strictEqual(res.relayed, 1);
      assert.deepStrictEqual(submittedFor, ['0x' + hashDropped.toLowerCase()]);

      const minedRow = db.prepare('SELECT status, dest_tx_hash FROM bridge_transfers WHERE transfer_id = ?').get(`OUT:56:be370b01:${hashMined}`);
      assert.strictEqual(minedRow.status, 'COMPLETED');
      assert.strictEqual(minedRow.dest_tx_hash, savedTxMined);

      const droppedRow = db.prepare('SELECT status, dest_tx_hash FROM bridge_transfers WHERE transfer_id = ?').get(`OUT:56:be370b01:${hashDropped}`);
      assert.strictEqual(droppedRow.status, 'COMPLETED');
      assert.strictEqual(droppedRow.dest_tx_hash, retryTxHash);
    } finally {
      try { db.close(); } catch (_) {}
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 14. RC165-R-01: Durable SQLite forwarder sweep persistence & restart recovery
  await runTest('14. sweepWatchedForwarders persists sweep tx.hash in SQLite across restart, defers on RPC error/pending, and reconciles delayed confirmation', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc166-sweep-restart-'));
    const dbPath = path.join(tmpDir, 'clob_state.db');
    let db = clobDb.getDb(dbPath);
    try {
      const siriusAddr = 'XCOIZWU2JTFTSYA365IEKGNI5A24D22WYIKYCQPH';
      const fwdAddr = '0x3333333333333333333333333333333333333333';
      const sweepHash = '0x' + '77'.repeat(32);
      clobDb.registerWatchedBridgeForwarder(
        { siriusAddress: siriusAddr, forwarderAddress: fwdAddr, networkEnv: 'mainnet' },
        db
      );

      let sweepCalls = 0;
      let mode = 'PENDING';
      const mockFactory = {
        deployAndSweepBNB: async () => {
          sweepCalls += 1;
          return { hash: sweepHash, wait: () => new Promise(() => {}) }; // stalls past waitTimeoutMs!
        },
      };
      const mockProvider = {
        getBalance: async () => 20_000_000_000_000_000n, // 0.02 BNB
        getTransactionReceipt: async () => {
          if (mode === 'RPC_ERROR') throw new Error('RPC_DOWN');
          if (mode === 'CONFIRMED') return { status: 1, hash: sweepHash };
          return null;
        },
        getTransaction: async () => {
          if (mode === 'RPC_ERROR') throw new Error('RPC_DOWN');
          if (mode === 'PENDING') return { hash: sweepHash };
          return null;
        },
      };
      const cfg = {
        networkEnv: 'mainnet',
        isMainnet: true,
        ready: true,
        contractsDeployed: true,
        factoryAddress: '0xD247C951519933dCc38767a162b2f3bd204A5BB4',
        usdtContract: '',
        tokens: { BNB: { minDepositAtomic: 10_000n }, USDT: { minDepositAtomic: 10_000_000n } },
      };

      // Tick 1: Broadcasts sweep once, persists sweepHash to SQLite, times out on wait
      await bridgeRelayer.sweepWatchedForwarders({
        overrideConfig: cfg,
        overrideProvider: mockProvider,
        overrideFactory: mockFactory,
        overrideUsdt: null,
        overrideReconcileProviders: [mockProvider],
        waitTimeoutMs: 30,
        reconcileGraceMs: 90_000,
        customDb: db,
      });
      assert.strictEqual(sweepCalls, 1);

      // Simulate full container restart: close & reopen SQLite DB!
      db.close();
      db = clobDb.getDb(dbPath);
      const savedAfterRestart = bridgeRelayer.readPendingSweepRecord('mainnet', siriusAddr, 'BNB', db);
      assert.strictEqual(savedAfterRestart.state, 'PRESENT', 'Pending sweep state MUST be PRESENT after SQLite restart!');
      assert.strictEqual(savedAfterRestart.txHash, sweepHash, 'Pending sweep txHash MUST survive SQLite restart!');
      assert.ok(savedAfterRestart.submittedAt > 0, 'Pending sweep submittedAt MUST be positive');

      // Tick 2 (after restart, RPC error): MUST defer as deferredUnknown=1 with 0 duplicate sweep calls!
      mode = 'RPC_ERROR';
      const tickErr = await bridgeRelayer.sweepWatchedForwarders({
        overrideConfig: cfg,
        overrideProvider: mockProvider,
        overrideFactory: mockFactory,
        overrideUsdt: null,
        overrideReconcileProviders: [mockProvider],
        waitTimeoutMs: 30,
        reconcileGraceMs: 90_000,
        customDb: db,
      });
      assert.strictEqual(sweepCalls, 1);
      assert.strictEqual(tickErr.deferredUnknown, 1);

      // Tick 3 (after restart, delayed confirmation): reconciles swept=1 and clears durable record!
      mode = 'CONFIRMED';
      const tickDone = await bridgeRelayer.sweepWatchedForwarders({
        overrideConfig: cfg,
        overrideProvider: mockProvider,
        overrideFactory: mockFactory,
        overrideUsdt: null,
        overrideReconcileProviders: [mockProvider],
        waitTimeoutMs: 30,
        reconcileGraceMs: 90_000,
        customDb: db,
      });
      assert.strictEqual(sweepCalls, 1);
      assert.strictEqual(tickDone.swept, 1);
      assert.strictEqual(bridgeRelayer.readPendingSweepRecord('mainnet', siriusAddr, 'BNB', db).state, 'ABSENT');
    } finally {
      try { db.close(); } catch (_) {}
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 15. RC165-M-01: Durable SQLite Sirius high-water persists across restart and applies in candidateUrls mode
  await runTest('15. Durable SQLite Sirius high-water survives DB restart and blocks stale lower-height nodes in candidateUrls mode', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc166-hw-'));
    const dbPath = path.join(tmpDir, 'clob_state.db');
    let db = clobDb.getDb(dbPath);
    try {
      l1Client.resetNodeHeightCacheForTests();
      const nowMs = Date.now();
      const readHw = () => Number(clobDb.getBridgeCursor('sirius_high_water_height:mainnet', db)) || 0;
      const writeHw = (h) => {
        if (h > readHw()) clobDb.setBridgeCursor('sirius_high_water_height:mainnet', String(h), db);
      };

      // Step 1: Observe verified fresh height 14,498,500 -> persisted to SQLite!
      const sel1 = await l1Client.selectBestSiriusNode({
        force: true,
        requireFresh: true,
        expectedNetworkType: 184,
        expectedGenerationHash: MAINNET_GENESIS,
        candidateUrls: ['https://arcturus.xpxsirius.io'],
        readHighWaterFn: readHw,
        persistHighWaterFn: writeHw,
        fetchFn: async (url) => {
          if (url.endsWith('/chain/height')) return { height: [14498500, 0] };
          if (url.endsWith('/block/1')) return makeGenesisResp(MAINNET_GENESIS, 184);
          if (url.endsWith('/block/14498500')) return makeBlockResp(14498500, 184, 15, nowMs);
          throw new Error(`unexpected ${url}`);
        },
        nowMs,
      });
      assert.strictEqual(sel1.verifiedFresh, true);
      assert.strictEqual(readHw(), 14498500);

      // Step 2: Simulate full process restart (clear in-memory cache + close & reopen SQLite DB)
      l1Client.resetNodeHeightCacheForTests();
      db.close();
      db = clobDb.getDb(dbPath);
      const readHwAfterRestart = () => Number(clobDb.getBridgeCursor('sirius_high_water_height:mainnet', db)) || 0;
      assert.strictEqual(readHwAfterRestart(), 14498500);

      // Step 3: Only a lagging node at 14,478,098 responds (even with a forged recent timestamp!) -> BLOCKED by durable high-water!
      const sel2 = await l1Client.selectBestSiriusNode({
        force: true,
        requireFresh: true,
        expectedNetworkType: 184,
        expectedGenerationHash: MAINNET_GENESIS,
        candidateUrls: ['https://aldebaran.xpxsirius.io'],
        readHighWaterFn: readHwAfterRestart,
        fetchFn: async (url) => {
          if (url.endsWith('/chain/height')) return { height: [14478098, 0] };
          if (url.endsWith('/block/1')) return makeGenesisResp(MAINNET_GENESIS, 184);
          if (url.endsWith('/block/14478098')) return makeBlockResp(14478098, 184, 15, nowMs);
          throw new Error(`unexpected ${url}`);
        },
        nowMs,
      });
      assert.strictEqual(sel2.verifiedFresh, false);
      assert.ok(String(sel2.freshnessReason).startsWith('ALL_NODES_BELOW_HIGH_WATER'));
    } finally {
      l1Client.resetNodeHeightCacheForTests();
      try { db.close(); } catch (_) {}
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 16. scripts/update_sirius.sh preserves SIRIUS_SIGNER_RPC_URLS
  await runTest('16. scripts/update_sirius.sh preserves SIRIUS_SIGNER_RPC_URLS on normal update', async () => {
    const src = fs.readFileSync(path.resolve(__dirname, 'update_sirius.sh'), 'utf8');
    const composeUpLines = src.split('\n').filter((l) => l.includes('docker compose -f "$COMPOSE_FILE" up -d'));
    assert.ok(composeUpLines.length >= 2);
    for (const line of composeUpLines) {
      assert.ok(line.includes('SIRIUS_SIGNER_RPC_URLS='), `Missing SIRIUS_SIGNER_RPC_URLS on line: ${line}`);
    }
  });

  // 17. RC166-L-01: High-water storage read/write faults fail closed with storageDegraded=true (never silent 0!)
  await runTest('17. RC166-L-01: Durable Sirius high-water read/write storage faults fail closed (storageDegraded=true) & never persist unverified tips', async () => {
    l1Client.resetNodeHeightCacheForTests();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc167-hw-fault-'));
    const dbPath = path.join(tmpDir, 'clob_state.db');
    const db = clobDb.getDb(dbPath);
    const nowMs = Date.now();
    try {
      // 17a. Closed DB triggers real SQLite storage read error -> readDurableSiriusHighWater returns ok: false (NEVER 0!)
      db.close();
      const closedRead = l1Client.readDurableSiriusHighWater(184, db);
      assert.strictEqual(closedRead.ok, false);
      assert.ok(closedRead.error);

      // 17b. selectBestSiriusNode({ requireFresh: true }) fails closed on high-water read error (restart under storage fault)
      const readFaultSel = await l1Client.selectBestSiriusNode({
        force: true,
        requireFresh: true,
        expectedNetworkType: 184,
        expectedGenerationHash: MAINNET_GENESIS,
        candidateUrls: ['https://arcturus.xpxsirius.io'],
        readHighWaterFn: () => { throw new Error('SQLITE_IOERR'); },
        fetchFn: async (url) => {
          if (url.endsWith('/chain/height')) return { height: [14499500, 0] };
          if (url.endsWith('/block/1')) return makeGenesisResp(MAINNET_GENESIS, 184);
          if (url.endsWith('/block/14499500')) return makeBlockResp(14499500, 184, 15, nowMs);
          throw new Error(`unexpected ${url}`);
        },
        nowMs,
      });
      assert.strictEqual(readFaultSel.verifiedFresh, false);
      assert.strictEqual(readFaultSel.storageDegraded, true);
      assert.deepStrictEqual(readFaultSel.verifiedUrls, []);
      assert.ok(String(readFaultSel.freshnessReason).includes('HIGH_WATER_STORAGE_READ_FAILED'));

      // 17c. High-water write failure fails closed with storageDegraded=true & verifiedFresh=false
      const writeFaultSel = await l1Client.selectBestSiriusNode({
        force: true,
        requireFresh: true,
        expectedNetworkType: 184,
        expectedGenerationHash: MAINNET_GENESIS,
        candidateUrls: ['https://arcturus.xpxsirius.io'],
        readHighWaterFn: () => ({ ok: true, height: 14499000 }),
        persistHighWaterFn: () => { throw new Error('SQLITE_READONLY'); },
        fetchFn: async (url) => {
          if (url.endsWith('/chain/height')) return { height: [14499500, 0] };
          if (url.endsWith('/block/1')) return makeGenesisResp(MAINNET_GENESIS, 184);
          if (url.endsWith('/block/14499500')) return makeBlockResp(14499500, 184, 15, nowMs);
          throw new Error(`unexpected ${url}`);
        },
        nowMs,
      });
      assert.strictEqual(writeFaultSel.verifiedFresh, false);
      assert.strictEqual(writeFaultSel.storageDegraded, true);
      assert.deepStrictEqual(writeFaultSel.verifiedUrls, []);
      assert.ok(String(writeFaultSel.freshnessReason).includes('HIGH_WATER_STORAGE_WRITE_FAILED'));

      // 17d. Stale/unverified tip MUST NEVER call persistHighWaterFn
      let persistedUnverified = false;
      const staleSel = await l1Client.selectBestSiriusNode({
        force: true,
        requireFresh: true,
        expectedNetworkType: 184,
        expectedGenerationHash: MAINNET_GENESIS,
        candidateUrls: ['https://arcturus.xpxsirius.io'],
        readHighWaterFn: () => ({ ok: true, height: 0 }),
        persistHighWaterFn: () => { persistedUnverified = true; },
        fetchFn: async (url) => {
          if (url.endsWith('/chain/height')) return { height: [14499500, 0] };
          if (url.endsWith('/block/1')) return makeGenesisResp(MAINNET_GENESIS, 184);
          if (url.endsWith('/block/14499500')) return makeBlockResp(14499500, 184, 1800, nowMs); // stale!
          throw new Error(`unexpected ${url}`);
        },
        nowMs,
      });
      assert.strictEqual(staleSel.verifiedFresh, false);
      assert.strictEqual(persistedUnverified, false, 'Unverified observation MUST NEVER persist high-water');
    } finally {
      l1Client.resetNodeHeightCacheForTests();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 18. RC166-R-01: Typed ABSENT/PRESENT/UNKNOWN sweep records + fail-closed deferral on corrupt JSON or unwritable SQLite
  await runTest('18. RC166-R-01: Typed sweep records (ABSENT/PRESENT/UNKNOWN) defer & alert on corrupt JSON, read fault, or unwritable SQLite', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc167-sweep-fault-'));
    const dbPath = path.join(tmpDir, 'clob_state.db');
    let db = clobDb.getDb(dbPath);
    try {
      const siriusAddr = 'XBW7GQUWJ2ILUZPZJ3FUPTVLNCWPKSYLFDIF5HYF';
      const fwdAddr = '0xC643399BEF3c08f70b03cCAe198549c00ACCADF1';
      clobDb.registerWatchedBridgeForwarder({ siriusAddress: siriusAddr, forwarderAddress: fwdAddr, networkEnv: 'mainnet' }, db);

      // 18a. Clean absent record -> { state: 'ABSENT' }
      assert.strictEqual(bridgeRelayer.readPendingSweepRecord('mainnet', siriusAddr, 'BNB', db).state, 'ABSENT');

      // 18b. Corrupt JSON in bridge_kv_state -> { state: 'UNKNOWN' } (NEVER ABSENT!)
      const key = `pending_sweep:mainnet:${siriusAddr}:BNB`;
      db.prepare('INSERT OR REPLACE INTO bridge_kv_state (state_key, state_json, updated_at) VALUES (?, ?, ?)').run(key, '{bad-json', Date.now());
      const corruptRes = bridgeRelayer.readPendingSweepRecord('mainnet', siriusAddr, 'BNB', db);
      assert.strictEqual(corruptRes.state, 'UNKNOWN');
      assert.ok(corruptRes.reason.startsWith('CORRUPT_SWEEP_JSON'));

      // 18c. sweepWatchedForwarders MUST defer (deferredUnknown=1, 0 broadcasts!) on corrupt sweep record
      let sweepBroadcasts = 0;
      const mockFactory = {
        deployAndSweepBNB: async () => {
          sweepBroadcasts += 1;
          return { hash: '0x' + '88'.repeat(32), wait: async () => ({ status: 1, hash: '0x' + '88'.repeat(32) }) };
        },
      };
      const mockProvider = {
        getBalance: async () => 20_000_000_000_000_000n,
        getTransactionReceipt: async () => null,
        getTransaction: async () => null,
      };
      const cfg = {
        networkEnv: 'mainnet',
        isMainnet: true,
        ready: true,
        contractsDeployed: true,
        factoryAddress: '0xD247C951519933dCc38767a162b2f3bd204A5BB4',
        usdtContract: '',
        tokens: { BNB: { minDepositAtomic: 10_000n }, USDT: { minDepositAtomic: 10_000_000n } },
      };

      const resCorrupt = await bridgeRelayer.sweepWatchedForwarders({
        overrideConfig: cfg,
        overrideProvider: mockProvider,
        overrideFactory: mockFactory,
        overrideUsdt: null,
        overrideReconcileProviders: [mockProvider],
        customDb: db,
      });
      assert.strictEqual(sweepBroadcasts, 0, 'Corrupt sweep storage MUST NOT trigger blind sweep broadcast');
      assert.strictEqual(resCorrupt.deferredUnknown, 1);

      // 18d. Invalid timestamp (0) in sweep record -> UNKNOWN
      db.prepare('INSERT OR REPLACE INTO bridge_kv_state (state_key, state_json, updated_at) VALUES (?, ?, ?)').run(
        key,
        JSON.stringify({ txHash: '0x' + '99'.repeat(32), submittedAt: 0 }),
        Date.now()
      );
      const badTsRes = bridgeRelayer.readPendingSweepRecord('mainnet', siriusAddr, 'BNB', db);
      assert.strictEqual(badTsRes.state, 'UNKNOWN');
      assert.strictEqual(badTsRes.reason, 'INVALID_SWEEP_TIMESTAMP');

      // 18e. Clean absent record, BUT SQLite is unwritable (read-only proxy DB) -> refuses broadcast BEFORE spending gas!
      db.prepare('DELETE FROM bridge_kv_state WHERE state_key = ?').run(key);
      const readOnlyDbProxy = {
        prepare: (sql) => {
          if (/INSERT|DELETE|UPDATE/i.test(sql)) {
            return { run: () => { throw new Error('SQLITE_READONLY'); } };
          }
          return db.prepare(sql);
        },
        transaction: (fn) => (...args) => fn(...args),
      };
      const resReadOnly = await bridgeRelayer.sweepWatchedForwarders({
        overrideConfig: cfg,
        overrideProvider: mockProvider,
        overrideFactory: mockFactory,
        overrideUsdt: null,
        overrideReconcileProviders: [mockProvider],
        customDb: readOnlyDbProxy,
      });
      assert.strictEqual(sweepBroadcasts, 0, 'Unwritable SQLite MUST refuse sweep broadcast before spending gas');
      assert.strictEqual(resReadOnly.deferredUnknown, 1);

      // 18f. Closed DB triggers real SQLite read error -> UNKNOWN (NEVER ABSENT!)
      db.close();
      const closedSweep = bridgeRelayer.readPendingSweepRecord('mainnet', siriusAddr, 'BNB', db);
      assert.strictEqual(closedSweep.state, 'UNKNOWN');
      assert.ok(closedSweep.reason.startsWith('STORAGE_READ_ERROR'));
    } finally {
      try { db.close(); } catch (_) {}
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // ---------------------------------------------------------------------------
  // Test 19: Stage 7.6 (Astra rc-16.7 follow-up #1) — Verified-Only High-Water Persistence
  // ---------------------------------------------------------------------------
  await runTest('19. selectBestSiriusNode derives persisted high-water strictly from max(verifiedEndpointHeights)', async () => {
    l1Client.resetNodeHeightCacheForTests();
    const nowMs = Date.now();
    const persisted = [];

    // Rogue node claims huge height 99_999_999 with bogus genesis hash; honest node is verified fresh at 14_517_800
    const sel = await l1Client.selectBestSiriusNode({
      force: true,
      requireFresh: true,
      expectedNetworkType: 184,
      expectedGenerationHash: MAINNET_GENESIS,
      nowMs,
      candidateUrls: ['https://rogue-high.example', 'https://honest-tip.example'],
      readHighWaterFn: () => ({ ok: true, height: 14_517_000 }),
      persistHighWaterFn: (h) => {
        persisted.push(h);
        return { ok: true };
      },
      fetchFn: async (url) => {
        if (url === 'https://rogue-high.example/chain/height') return { height: [99_999_999, 0] };
        if (url === 'https://rogue-high.example/block/1') return makeGenesisResp('00'.repeat(32), 184);
        if (url === 'https://honest-tip.example/chain/height') return { height: [14_517_800, 0] };
        if (url === 'https://honest-tip.example/block/1') return makeGenesisResp(MAINNET_GENESIS, 184);
        if (url === 'https://honest-tip.example/block/14517800') return makeBlockResp(14_517_800, 184, 15, nowMs);
        throw new Error(`Unexpected URL ${url}`);
      },
    });
    assert.strictEqual(sel.verifiedFresh, true, 'Honest node must still pass freshness despite unverified rogue height claim');
    assert.deepStrictEqual(sel.verifiedUrls, ['https://honest-tip.example']);
    assert.strictEqual(sel.maxHeight, 14_517_800, 'maxHeight must reflect verifiedMaxHeight, not rogue raw height');
    assert.deepStrictEqual(persisted, [14_517_800], 'Persisted high-water MUST equal max(verifiedEndpointHeights), NEVER 99_999_999');

    // Rogue high endpoint + honest endpoint BELOW high-water floor -> MUST fail closed and NOT persist
    const persisted2 = [];
    const selBelow = await l1Client.selectBestSiriusNode({
      force: true,
      requireFresh: true,
      expectedNetworkType: 184,
      expectedGenerationHash: MAINNET_GENESIS,
      nowMs,
      candidateUrls: ['https://rogue-high.example', 'https://old-verified.example'],
      readHighWaterFn: () => ({ ok: true, height: 14_517_800 }),
      persistHighWaterFn: (h) => {
        persisted2.push(h);
        return { ok: true };
      },
      fetchFn: async (url) => {
        if (url === 'https://rogue-high.example/chain/height') return { height: [99_999_999, 0] };
        if (url === 'https://rogue-high.example/block/1') return makeGenesisResp('00'.repeat(32), 184);
        if (url === 'https://old-verified.example/chain/height') return { height: [14_510_000, 0] };
        if (url === 'https://old-verified.example/block/1') return makeGenesisResp(MAINNET_GENESIS, 184);
        if (url === 'https://old-verified.example/block/14510000') return makeBlockResp(14_510_000, 184, 15, nowMs);
        throw new Error(`Unexpected URL ${url}`);
      },
    });
    assert.strictEqual(selBelow.verifiedFresh, false);
    assert.ok(String(selBelow.freshnessReason).includes('ALL_NODES_BELOW_HIGH_WATER'));
    assert.deepStrictEqual(persisted2, [], 'Must never persist when verifiedMaxHeight is below durable high-water floor');
  });

  // ---------------------------------------------------------------------------
  // Test 20: Stage 7.6 (Astra rc-16.7 follow-up #2) — Pre-Submission Sweep Intent + Storage-Uncertainty Interlock
  // ---------------------------------------------------------------------------
  await runTest('20. bridge_relayer journals pre-submission SUBMITTING intent & latches storage-uncertainty interlock on post-broadcast write fault', async () => {
    bridgeRelayer.resetPendingForwarderSweepsForTests();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sirius_stage76_sweep_'));
    const dbPath = path.join(tmpDir, 'test.db');
    const db = clobDb.getDb(dbPath);
    try {
      const siriusAddr = 'XBW7GQUWJ2ILUZPZJ3FUPTVLNCWPKSYLFDIF5HYF';
      const fwdAddr = '0xC643399BEF3c08f70b03cCAe198549c00ACCADF1';
      clobDb.registerWatchedBridgeForwarder({ siriusAddress: siriusAddr, forwarderAddress: fwdAddr, networkEnv: 'mainnet' }, db);

      // 20a. Pre-submission SUBMITTING intent MUST resolve to UNKNOWN (fail closed!)
      const intentRes = bridgeRelayer.writePendingSweepIntent('mainnet', siriusAddr, 'BNB', Date.now(), db);
      assert.strictEqual(intentRes.ok, true);
      const readIntent = bridgeRelayer.readPendingSweepRecord('mainnet', siriusAddr, 'BNB', db);
      assert.strictEqual(readIntent.state, 'UNKNOWN');
      assert.strictEqual(readIntent.reason, 'SWEEP_SUBMITTING_UNRESOLVED_INTENT');

      const mockCfg = {
        networkEnv: 'mainnet',
        isMainnet: true,
        ready: true,
        contractsDeployed: true,
        bscChainId: 56,
        bscRpcUrls: ['https://bsc.mock'],
        factoryAddress: '0xD247C951519933dCc38767a162b2f3bd204A5BB4',
        vaultAddress: '0xBE370b017659058f83b2Ccf36C7980e086AF65a6',
        usdtContract: '',
        tokens: {
          BNB: { minDepositAtomic: 10_000n },
          USDT: { minDepositAtomic: 10_000_000n },
        },
      };
      let broadcasts = 0;
      const mockProvider = {
        getBalance: async () => 15_000_000_000_000_000n,
        getTransactionReceipt: async () => null,
        getTransaction: async () => null,
      };
      const mockFactory = {
        deployAndSweepBNB: async () => {
          broadcasts += 1;
          return {
            hash: '0x' + 'ab'.repeat(32),
            wait: async () => {
              throw new Error('simulated_wait_timeout');
            },
          };
        },
      };

      const resBlockedByIntent = await bridgeRelayer.sweepWatchedForwarders({
        overrideConfig: mockCfg,
        overrideProvider: mockProvider,
        overrideFactory: mockFactory,
        overrideUsdt: null,
        overrideReconcileProviders: [mockProvider],
        customDb: db,
      });
      assert.strictEqual(broadcasts, 0, 'Unresolved SUBMITTING intent MUST block duplicate sweep broadcast');
      assert.strictEqual(resBlockedByIntent.deferredUnknown, 1);

      // 20b. Clear intent, then fail SQLite write ONLY AFTER broadcast returns tx.hash -> MUST latch in-process interlock!
      bridgeRelayer.clearPendingSweepRecord('mainnet', siriusAddr, 'BNB', db);
      let kvInsertCalls = 0;
      const flakyDbProxy = new Proxy(db, {
        get(target, prop) {
          if (prop === 'prepare') {
            return (sql) => {
              const stmt = target.prepare(sql);
              if (/INSERT INTO bridge_kv_state/i.test(sql)) {
                return {
                  run: (...args) => {
                    kvInsertCalls += 1;
                    // Call 1: write probe; Call 2: SUBMITTING intent; Call 3: post-broadcast tx.hash write -> FAIL!
                    if (kvInsertCalls >= 3) {
                      throw new Error('SQLITE_IOERR_POST_BROADCAST');
                    }
                    return stmt.run(...args);
                  },
                };
              }
              return stmt;
            };
          }
          const v = target[prop];
          return typeof v === 'function' ? v.bind(target) : v;
        },
      });

      await bridgeRelayer.sweepWatchedForwarders({
        overrideConfig: mockCfg,
        overrideProvider: mockProvider,
        overrideFactory: mockFactory,
        overrideUsdt: null,
        overrideReconcileProviders: [mockProvider],
        customDb: flakyDbProxy,
      });
      assert.strictEqual(broadcasts, 1, 'First sweep broadcast proceeds after probe + SUBMITTING intent succeed');

      // Interlock MUST now block subsequent ticks even on a healthy DB!
      const afterInterlock = bridgeRelayer.readPendingSweepRecord('mainnet', siriusAddr, 'BNB', db);
      assert.strictEqual(afterInterlock.state, 'UNKNOWN');
      assert.ok(afterInterlock.reason.startsWith('SWEEP_STORAGE_INTERLOCK_ACTIVE:'));

      const resSecondTick = await bridgeRelayer.sweepWatchedForwarders({
        overrideConfig: mockCfg,
        overrideProvider: mockProvider,
        overrideFactory: mockFactory,
        overrideUsdt: null,
        overrideReconcileProviders: [mockProvider],
        customDb: db,
      });
      assert.strictEqual(broadcasts, 1, 'Latched storage-uncertainty interlock MUST prevent duplicate sweep on next tick');
      assert.strictEqual(resSecondTick.deferredUnknown, 1);
    } finally {
      bridgeRelayer.resetPendingForwarderSweepsForTests();
      try { db.close(); } catch (_) {}
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // ---------------------------------------------------------------------------
  // Test 21: Stage 7.6 — Plain-English Watchtower Telemetry Alert + 1-Hour Backoff + RECOVERED
  // ---------------------------------------------------------------------------
  await runTest('21. bridge_watchtower sends plain-English hourly telemetry halt alert and RECOVERED message on recovery', async () => {
    const bridgeAlerts = require('../dashboard/bridge_alerts');
    const bridgeQuorum = require('../dashboard/bsc_bridge_quorum');
    const origSendAlert = bridgeAlerts.sendBridgeAlert;
    const origSelectBest = l1Client.selectBestSiriusNode;
    const origResolveVerified = l1Client.resolveVerifiedSiriusNodes;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sirius_stage76_wt_'));
    const db = clobDb.getDb(path.join(tmpDir, 'wt.db'));
    const captured = [];
    try {
      bridgeWatchtower.resetMissingTelemetryStreakForTests();
      bridgeAlerts.sendBridgeAlert = async (title, body, opts) => {
        captured.push({ title, body, opts });
        return { sent: true };
      };
      l1Client.selectBestSiriusNode = async () => ({
        bestUrl: 'https://arcturus.xpxsirius.io',
        rankedUrls: ['https://arcturus.xpxsirius.io'],
        verifiedUrls: [],
        staleUrls: ['https://arcturus.xpxsirius.io'],
        heightsByUrl: { 'https://arcturus.xpxsirius.io': 14_504_131 },
        maxHeight: 14_504_131,
        verifiedFresh: false,
        freshnessReason: 'https://arcturus.xpxsirius.io:SIRIUS_TIP_STALE(ageSec=900,maxSec=600)',
      });
      l1Client.resolveVerifiedSiriusNodes = () => ({
        ok: false,
        urls: [],
        maxHeight: 14_504_131,
        reason: 'https://arcturus.xpxsirius.io:SIRIUS_TIP_STALE(ageSec=900,maxSec=600)',
      });

      const mockCfg = {
        networkEnv: 'mainnet',
        isMainnet: true,
        contractsDeployed: true,
        bscChainId: 56,
        bscNetworkName: 'BSC Mainnet',
        bscExplorerBase: 'https://bscscan.com',
        siriusExplorerBase: 'https://explorer.xpxsirius.io/#',
        vaultAddress: '0xBE370b017659058f83b2Ccf36C7980e086AF65a6',
        factoryAddress: '0xD247C951519933dCc38767a162b2f3bd204A5BB4',
        siriusBridgeAddress: 'XBXJ7IL2TWAHPTNSBUVO73QUY7T4KLRBKAB7CMRB',
        siriusHotFloatAddress: 'XCOIZWU2JTFTSYA365IEKGNI5A24D22WYIKYCQPH',
        bscRpcUrls: ['https://bsc.mock'],
        tokens: {
          USDT: { bscTokenAddress: '0x55d398326f99059fF775485246999027B3197955', siriusMosaicId: '1F860AF8E86E6BB0', maxDailyWithdrawAtomic: 40_000_000n, siriusHotFloatLimitAtomic: 60_000_000n },
          BNB: { bscTokenAddress: '0x0000000000000000000000000000000000000000', siriusMosaicId: '29359BDADDA3F2FD', maxDailyWithdrawAtomic: 100_000n, siriusHotFloatLimitAtomic: 150_000n },
        },
      };
      const mockVaultProvider = {
        call: async () => {
          const { ethers } = require('ethers');
          return ethers.AbiCoder.defaultAbiCoder().encode(
            ['uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'bool'],
            [0n, 0n, 0n, 0n, 40_000_000_000_000_000_000n, false]
          );
        },
      };

      // Trigger 3 consecutive missing-telemetry ticks -> trips halt alert with 1-hour cooldown & plain-English body
      for (let i = 0; i < 3; i += 1) {
        await bridgeWatchtower.runReservesAudit({
          overrideConfig: mockCfg,
          overrideBscProvider: mockVaultProvider,
          autoPauseOnDeficit: true,
          customDb: db,
        });
      }
      assert.strictEqual(captured.length, 1, 'Expected exactly 1 telemetry halt alert at streak=3');
      assert.strictEqual(captured[0].title, 'WATCHTOWER TELEMETRY HALT (mainnet)');
      assert.strictEqual(captured[0].opts.cooldownMs, 3_600_000, 'Telemetry halt reminders must back off to 1 hour');
      assert.ok(captured[0].body.includes('SIRIUS_TIP_STALE'), 'Plain-English alert must include real Sirius freshness cause');
      assert.ok(captured[0].body.includes('On-chain BSC Vault: ACTIVE'), 'Plain-English alert must clarify BSC Vault status');
      assert.ok(captured[0].body.includes('lyrasithara'), 'Plain-English alert must list all 4 Sirius API nodes');

      // Recovery tick with healthy reserves -> sends WATCHTOWER TELEMETRY RECOVERED
      await bridgeWatchtower.runReservesAudit({
        overrideConfig: mockCfg,
        overrideBscProvider: mockVaultProvider,
        overrideSiriusSupply: { USDT: 0n, BNB: 0n },
        overrideSiriusInventory: { USDT: 0n, BNB: 0n },
        autoPauseOnDeficit: true,
        customDb: db,
      });
      assert.strictEqual(captured.length, 2, 'Expected RECOVERED alert once fresh telemetry returns');
      assert.strictEqual(captured[1].title, 'WATCHTOWER TELEMETRY RECOVERED (mainnet)');
      assert.ok(captured[1].body.includes('confirmedSolvent=true'));
      bridgeQuorum.setBridgeCircuitBreaker(false, null, { networkEnv: 'mainnet', customDb: db });
    } finally {
      bridgeWatchtower.resetMissingTelemetryStreakForTests();
      bridgeAlerts.sendBridgeAlert = origSendAlert;
      l1Client.selectBestSiriusNode = origSelectBest;
      l1Client.resolveVerifiedSiriusNodes = origResolveVerified;
      try { db.close(); } catch (_) {}
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // ---------------------------------------------------------------------------
  // Test 22: Stage 7.6 — Proactive Relayer Low-Gas Alert & 4-Node lyrasithara Defaults
  // ---------------------------------------------------------------------------
  await runTest('22. checkRelayerLowGasBalance alerts below threshold & lyrasithara.xpxsirius.io wired in all Mainnet defaults', async () => {
    bridgeRelayer.resetPendingForwarderSweepsForTests();
    const alerts = [];
    const mockCfg = { networkEnv: 'mainnet', bscNetworkName: 'BSC Mainnet', bscChainId: 56, bscRpcUrls: [] };

    const lowRes = await bridgeRelayer.checkRelayerLowGasBalance({
      overrideConfig: mockCfg,
      overrideSigner: { address: '0xC022a434dE59508Ed8c970b511956CCF22cCa599' },
      overrideBalanceWei: 3_000_000_000_000_000n, // 0.003 BNB < 0.005 BNB threshold
      thresholdBnb: 0.005,
      forceCheck: true,
      alertFn: async (title, body, opts) => {
        alerts.push({ title, body, opts });
      },
    });
    assert.strictEqual(lowRes.ok, true);
    assert.strictEqual(lowRes.low, true);
    assert.strictEqual(alerts.length, 1);
    assert.ok(alerts[0].title.includes('BSC RELAYER LOW GAS'));
    assert.strictEqual(alerts[0].opts.cooldownMs, 3_600_000);
    assert.ok(alerts[0].body.includes('0.003000 BNB'));

    const okRes = await bridgeRelayer.checkRelayerLowGasBalance({
      overrideConfig: mockCfg,
      overrideSigner: { address: '0xC022a434dE59508Ed8c970b511956CCF22cCa599' },
      overrideBalanceWei: 14_600_000_000_000_000n, // 0.0146 BNB >= 0.005 BNB
      thresholdBnb: 0.005,
      forceCheck: true,
      alertFn: async (title, body, opts) => {
        alerts.push({ title, body, opts });
      },
    });
    assert.strictEqual(okRes.ok, true);
    assert.strictEqual(okRes.low, false);
    assert.strictEqual(alerts.length, 1, 'Healthy relayer balance must NOT fire low-gas alert');

    // Static check: lyrasithara.xpxsirius.io present across all Mainnet defaults
    const root = path.resolve(__dirname, '..');
    const mustContainLyrasithara = [
      'cloudflare-watchtower/wrangler.toml',
      'docker-compose.prod.yml',
      'dashboard/testnet2_config.js',
      'dashboard/bsc_evm_signer_daemon.js',
      'dashboard/server.js',
      'dashboard/bridge_watchtower.js',
      'env.template',
    ];
    for (const rel of mustContainLyrasithara) {
      const content = fs.readFileSync(path.join(root, rel), 'utf8');
      assert.ok(content.includes('https://lyrasithara.xpxsirius.io'), `${rel} must include https://lyrasithara.xpxsirius.io`);
    }
  });

  suiteFinished = true;
  console.log(`\n=== Result: ${passed} passed, ${failed} failed ===`);
  if (passed !== EXPECTED_TESTS || failed > 0) {
    process.exit(1);
  }
})();
