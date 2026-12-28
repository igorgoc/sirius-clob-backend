#!/usr/bin/env node
/**
 * rc-16.4 / rc-16.5 Mainnet Node-Sync, Freshness, Operator & Receipt-Reconciliation Regression Suite (100% Offline)
 *
 * Covers every fix in rc-16.4 and Astra AI rc-16.4 remediation (RC164-M-01, RC164-M-02, RC164-R-01):
 *   1.  operator_dashboard.queryBridgeSqliteSummary uses real `fee_wei`, formats 6-dec numeric strings
 *       ('0.015000', '0.002000'), marks FAILED_PERMANENT terminal, and avoids broken self-claim BscScan links.
 *   2.  testnet2_client.selectBestSiriusNode & resolveVerifiedSiriusNodes distinguish verified-fresh nodes
 *       from unverified fallbacks on height discovery failure AND incomplete sync below high-water mark.
 *   3.  bridge_watchtower.fetchSiriusAccountMosaicBalances skips lagging peers on transient primary blip
 *       AND fails closed (null) when node freshness cannot be verified.
 *   4.  bridge_watchtower.fetchSiriusMosaicSupplyAtomic fails closed (null) when freshness cannot be verified
 *       and returns exact BigInt supply when verified-fresh.
 *   5.  bridge_watchtower.defaultVerifySiriusBurnExists works cleanly on Testnet AND fails closed as
 *       inconclusive (exists: null) when Sirius Mainnet freshness cannot be verified.
 *   6.  testnet2_client.fetchVerifiedMainnetAccountBalances returns explicit degraded state when height
 *       freshness is unverified or verified nodes error, and returns verified balances when fresh.
 *   7.  native_l1_exchange.getL1RecentTrades bounds Sirius query with &fromHeight=<tip - lookback>.
 *   8.  native_l1_exchange.getFreshBroadcastNodes excludes lagging peers when fresh and returns [] under
 *       { requireVerified: true } when height discovery fails.
 *   9.  bridge_relayer.waitForBscTxReceipt resolves on normal confirmation AND keeps event loop alive to
 *       reliably reject with BSC_TX_WAIT_TIMEOUT on a never-settling tx.wait() (RC164-M-01).
 *   10. bridge_relayer.relaySignedBscWithdrawals persists tx.hash before receipt timeout, avoids redundant
 *       gas spend while tx remains pending in mempool, and reconciles delayed confirmation (RC164-R-01).
 *   11. bridge_relayer.relaySignedBscWithdrawals restart recovery: preserves real saved tx.hash when
 *       confirmed on-chain after restart, and safely re-submits if original tx was dropped from mempool.
 *   12. scripts/update_sirius.sh preserves SIRIUS_SIGNER_RPC_URLS on both rollback and normal compose up.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const clobDb = require('../dashboard/clob_db');
const operatorDashboard = require('../dashboard/operator_dashboard');
const l1Client = require('../dashboard/testnet2_client');
const bridgeWatchtower = require('../dashboard/bridge_watchtower');
const nativeL1Exchange = require('../dashboard/native_l1_exchange');
const bridgeRelayer = require('../dashboard/bridge_relayer');

const EXPECTED_TESTS = 12;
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
  console.log('=== rc-16.4 / rc-16.5 Mainnet Hardening Regression Suite ===');

  // 1. operator_dashboard.queryBridgeSqliteSummary against real SQLite schema
  await runTest('1. operator_dashboard reads fee_wei, formats 6-dec amounts, marks FAILED_PERMANENT terminal, and avoids broken self-claim links', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc165-op-'));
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
          feeWei: '2000000000000000', // 0.002 BNB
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
      assert.strictEqual(summary.nonTerminalCount, 0, 'FAILED_PERMANENT must be counted as terminal');
      assert.strictEqual(summary.totalDepositedBnb, '0.015000');
      assert.strictEqual(summary.totalWithdrawnBnb, '0.015000');
      const wdRow = summary.recentTransfers.find((r) => r.direction === 'SIRIUS_TO_BSC');
      assert.ok(wdRow, 'withdrawal transfer must be returned');
      assert.strictEqual(wdRow.fee, '0.002000', 'fee_wei 2e15 must format as 0.002000');

      const html = operatorDashboard.getOperatorDashboardHtml();
      assert.ok(html.includes('SELF_CLAIMED_ON_BSC'), 'HTML must handle SELF_CLAIMED_ON_BSC explicitly');
      assert.ok(html.includes('isValidEvmHash'), 'HTML must validate EVM tx hash before creating BscScan link');
    } finally {
      try { db.close(); } catch (_) {}
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 2. RC164-M-02: selectBestSiriusNode distinguishes verified-fresh nodes from unverified fallbacks
  await runTest('2. selectBestSiriusNode flags verifiedFresh=false on height discovery failure & incomplete sync below high-water', async () => {
    l1Client.resetNodeHeightCacheForTests();
    // 2a. Total height discovery failure -> verifiedFresh=false, verifiedUrls=[], maxHeight=0
    const failedSel = await l1Client.selectBestSiriusNode({
      force: true,
      requireFresh: true,
      candidateUrls: ['https://arcturus.xpxsirius.io', 'https://aldebaran.xpxsirius.io'],
      fetchFn: async () => {
        throw new Error('ECONNREFUSED');
      },
    });
    assert.strictEqual(failedSel.verifiedFresh, false);
    assert.deepStrictEqual(failedSel.verifiedUrls, []);
    assert.strictEqual(failedSel.maxHeight, 0);
    assert.strictEqual(failedSel.freshnessReason, 'HEIGHT_DISCOVERY_FAILED');
    const vFailed = l1Client.resolveVerifiedSiriusNodes(failedSel);
    assert.strictEqual(vFailed.ok, false);
    assert.deepStrictEqual(vFailed.urls, []);

    // 2b. Single candidate with requireFresh=true MUST still probe /chain/height!
    const singleOk = await l1Client.selectBestSiriusNode({
      requireFresh: true,
      candidateUrls: ['https://arcturus.xpxsirius.io'],
      fetchFn: async () => ({ height: [14497800, 0] }),
    });
    assert.strictEqual(singleOk.verifiedFresh, true);
    assert.deepStrictEqual(singleOk.verifiedUrls, ['https://arcturus.xpxsirius.io']);
    assert.strictEqual(singleOk.maxHeight, 14497800);

    // 2c. Incomplete synchronization: only lagging nodes respond below high-water floor -> verifiedFresh=false!
    const laggingOnly = await l1Client.selectBestSiriusNode({
      force: true,
      requireFresh: true,
      minHeightFloor: 14497800,
      candidateUrls: ['https://aldebaran.xpxsirius.io', 'https://betelgeuse.xpxsirius.io'],
      fetchFn: async (url) => {
        if (url.includes('aldebaran')) return { height: [14478000, 0] };
        return { height: [14409000, 0] };
      },
    });
    assert.strictEqual(laggingOnly.verifiedFresh, false);
    assert.deepStrictEqual(laggingOnly.verifiedUrls, []);
    assert.ok(String(laggingOnly.freshnessReason).startsWith('ALL_NODES_BELOW_HIGH_WATER'));
    assert.strictEqual(l1Client.resolveVerifiedSiriusNodes(laggingOnly).ok, false);

    // 2d. Mixed synced + lagging nodes -> ONLY synced node in verifiedUrls, lagging in staleUrls
    const mixed = await l1Client.selectBestSiriusNode({
      force: true,
      requireFresh: true,
      minHeightFloor: 14497800,
      candidateUrls: ['https://arcturus.xpxsirius.io', 'https://aldebaran.xpxsirius.io'],
      fetchFn: async (url) => {
        if (url.includes('arcturus')) return { height: [14497810, 0] };
        return { height: [14478000, 0] };
      },
    });
    assert.strictEqual(mixed.verifiedFresh, true);
    assert.deepStrictEqual(mixed.verifiedUrls, ['https://arcturus.xpxsirius.io']);
    assert.deepStrictEqual(mixed.staleUrls, ['https://aldebaran.xpxsirius.io']);
    assert.strictEqual(l1Client.resolveVerifiedSiriusNodes(mixed).ok, true);
    l1Client.resetNodeHeightCacheForTests();
  });

  // 3. bridge_watchtower.fetchSiriusAccountMosaicBalances skips lagging peers & fails closed when freshness unverified
  await runTest('3. fetchSiriusAccountMosaicBalances uses only verified-fresh nodes and fails closed (null) when height discovery fails', async () => {
    const origSelect = l1Client.selectBestSiriusNode;
    const origFetchJson = l1Client.fetchJson;
    const queried = [];
    try {
      // 3a. Transient blip on verified synced node: NEVER fall back to lagging peers
      l1Client.selectBestSiriusNode = async () => ({
        bestUrl: 'https://arcturus.xpxsirius.io',
        rankedUrls: ['https://arcturus.xpxsirius.io'],
        verifiedUrls: ['https://arcturus.xpxsirius.io'],
        staleUrls: ['https://betelgeuse.xpxsirius.io', 'https://aldebaran.xpxsirius.io'],
        heightsByUrl: { 'https://arcturus.xpxsirius.io': 14497800 },
        maxHeight: 14497800,
        verifiedFresh: true,
        freshnessReason: 'OK',
      });
      l1Client.fetchJson = async (url) => {
        queried.push(url);
        throw new Error('ETIMEDOUT');
      };

      const resBlip = await bridgeWatchtower.fetchSiriusAccountMosaicBalances('XCOIZWU2JTFTSYA365IEKGNI5A24D22WYIKYCQPH', [
        '1F860AF8E86E6BB0',
        '29359BDADDA3F2FD',
      ]);
      assert.strictEqual(resBlip, null, 'Must return null (indeterminate) on synced-node timeout, never 0n');
      assert.strictEqual(queried.length, 1);
      assert.ok(queried[0].startsWith('https://arcturus.xpxsirius.io/account/'));

      // 3b. Unverified height discovery (non-empty rankedUrls, verifiedFresh=false) -> ZERO queries, return null!
      queried.length = 0;
      l1Client.selectBestSiriusNode = async () => ({
        bestUrl: 'https://betelgeuse.xpxsirius.io',
        rankedUrls: ['https://betelgeuse.xpxsirius.io', 'https://aldebaran.xpxsirius.io'],
        verifiedUrls: [],
        staleUrls: [],
        heightsByUrl: {},
        maxHeight: 0,
        verifiedFresh: false,
        freshnessReason: 'HEIGHT_DISCOVERY_FAILED',
      });
      const resUnverified = await bridgeWatchtower.fetchSiriusAccountMosaicBalances('XCOIZWU2JTFTSYA365IEKGNI5A24D22WYIKYCQPH', [
        '1F860AF8E86E6BB0',
      ]);
      assert.strictEqual(resUnverified, null, 'Must return null fail-closed when verifiedFresh is false');
      assert.strictEqual(queried.length, 0, 'Must NOT query any unverified fallback node');
    } finally {
      l1Client.selectBestSiriusNode = origSelect;
      l1Client.fetchJson = origFetchJson;
    }
  });

  // 4. bridge_watchtower.fetchSiriusMosaicSupplyAtomic fails closed on unverified freshness
  await runTest('4. fetchSiriusMosaicSupplyAtomic fails closed (null) on unverified freshness and returns exact supply when verified-fresh', async () => {
    const origSelect = l1Client.selectBestSiriusNode;
    const origFetchJson = l1Client.fetchJson;
    let queries = 0;
    try {
      l1Client.selectBestSiriusNode = async () => ({
        bestUrl: 'https://betelgeuse.xpxsirius.io',
        rankedUrls: ['https://betelgeuse.xpxsirius.io'],
        verifiedUrls: [],
        staleUrls: [],
        heightsByUrl: {},
        maxHeight: 0,
        verifiedFresh: false,
        freshnessReason: 'HEIGHT_DISCOVERY_FAILED',
      });
      l1Client.fetchJson = async () => {
        queries += 1;
        return { mosaic: { supply: [40000000, 0] } };
      };
      const unverifiedSupply = await bridgeWatchtower.fetchSiriusMosaicSupplyAtomic('1F860AF8E86E6BB0');
      assert.strictEqual(unverifiedSupply, null, 'Must return null when node freshness is unverified');
      assert.strictEqual(queries, 0, 'Must not query unverified fallback node for mosaic supply');

      l1Client.selectBestSiriusNode = async () => ({
        bestUrl: 'https://arcturus.xpxsirius.io',
        rankedUrls: ['https://arcturus.xpxsirius.io'],
        verifiedUrls: ['https://arcturus.xpxsirius.io'],
        staleUrls: [],
        heightsByUrl: { 'https://arcturus.xpxsirius.io': 14497800 },
        maxHeight: 14497800,
        verifiedFresh: true,
        freshnessReason: 'OK',
      });
      const verifiedSupply = await bridgeWatchtower.fetchSiriusMosaicSupplyAtomic('1F860AF8E86E6BB0');
      assert.strictEqual(verifiedSupply, 40_000_000n);
      assert.strictEqual(queries, 1);
    } finally {
      l1Client.selectBestSiriusNode = origSelect;
      l1Client.fetchJson = origFetchJson;
    }
  });

  // 5. defaultVerifySiriusBurnExists works cleanly on Testnet & returns inconclusive when freshness unverified on Mainnet
  await runTest('5. defaultVerifySiriusBurnExists works on Testnet and returns inconclusive (exists: null) when freshness is unverified', async () => {
    const origSelect = l1Client.selectBestSiriusNode;
    const origFetch = global.fetch;
    const prevExplicit = process.env.SIRIUS_MAINNET_NODE_URL;
    delete process.env.SIRIUS_MAINNET_NODE_URL;
    const queried = [];
    try {
      // 5a. Verified-fresh Testnet node
      l1Client.selectBestSiriusNode = async () => ({
        bestUrl: 'https://api-2.testnet2.xpxsirius.io',
        rankedUrls: ['https://api-2.testnet2.xpxsirius.io'],
        verifiedUrls: ['https://api-2.testnet2.xpxsirius.io'],
        staleUrls: [],
        heightsByUrl: { 'https://api-2.testnet2.xpxsirius.io': 500000 },
        maxHeight: 500000,
        verifiedFresh: true,
        freshnessReason: 'OK',
      });
      global.fetch = async (url) => {
        queried.push(String(url));
        return { ok: false, status: 404, json: async () => ({}) };
      };
      const out = await bridgeWatchtower.defaultVerifySiriusBurnExists('A'.repeat(64), {
        isMainnet: false,
        siriusNetworkType: 168,
        siriusBridgeAddress: 'VC46DFR25R5EWJWR32E4TFOYC57VXFNPKAASJTLV',
      });
      assert.strictEqual(out.exists, false);
      assert.strictEqual(out.reason, 'NOT_FOUND_ON_SIRIUS');
      assert.ok(queried.length >= 1 && queried[0].startsWith('https://api-2.testnet2.xpxsirius.io/transactions/confirmed/'));

      // 5b. Unverified Mainnet height discovery -> MUST return inconclusive (exists: null), NEVER NOT_FOUND_ON_SIRIUS!
      queried.length = 0;
      l1Client.selectBestSiriusNode = async () => ({
        bestUrl: 'https://aldebaran.xpxsirius.io',
        rankedUrls: ['https://aldebaran.xpxsirius.io'],
        verifiedUrls: [],
        staleUrls: ['https://aldebaran.xpxsirius.io'],
        heightsByUrl: {},
        maxHeight: 0,
        verifiedFresh: false,
        freshnessReason: 'HEIGHT_DISCOVERY_FAILED',
      });
      const outDegraded = await bridgeWatchtower.defaultVerifySiriusBurnExists('B'.repeat(64), {
        isMainnet: true,
        siriusNetworkType: 184,
        siriusBridgeAddress: 'XBXJ7IL2TWAHPTNSBUVO73QUY7T4KLRBKAB7CMRB',
      });
      assert.strictEqual(outDegraded.exists, null, 'Unverified freshness MUST be inconclusive (exists: null) so cursor holds');
      assert.ok(String(outDegraded.reason).startsWith('SIRIUS_NODE_FRESHNESS_UNVERIFIED'));
      assert.strictEqual(queried.length, 0, 'Must NOT query unverified nodes for burn existence');
    } finally {
      l1Client.selectBestSiriusNode = origSelect;
      global.fetch = origFetch;
      if (prevExplicit !== undefined) process.env.SIRIUS_MAINNET_NODE_URL = prevExplicit;
    }
  });

  // 6. fetchVerifiedMainnetAccountBalances returns degraded state when freshness cannot be established
  await runTest('6. fetchVerifiedMainnetAccountBalances returns explicit degraded state when freshness unverified or verified nodes fail', async () => {
    const addr = 'XCOIZWU2JTFTSYA365IEKGNI5A24D22WYIKYCQPH';

    // 6a. Unverified freshness -> degraded: true, freshnessVerified: false (never silent 0 balances!)
    const unverified = await l1Client.fetchVerifiedMainnetAccountBalances(addr, {
      selectFn: async () => ({
        bestUrl: 'https://betelgeuse.xpxsirius.io',
        rankedUrls: ['https://betelgeuse.xpxsirius.io'],
        verifiedUrls: [],
        staleUrls: [],
        heightsByUrl: {},
        maxHeight: 0,
        verifiedFresh: false,
        freshnessReason: 'HEIGHT_DISCOVERY_FAILED',
      }),
      fetchFn: async () => {
        throw new Error('SHOULD_NOT_BE_CALLED');
      },
    });
    assert.strictEqual(unverified.ok, false);
    assert.strictEqual(unverified.degraded, true);
    assert.strictEqual(unverified.freshnessVerified, false);
    assert.strictEqual(unverified.reason, 'HEIGHT_DISCOVERY_FAILED');

    // 6b. Verified node errors -> degraded: true (never silent 0 balances!)
    const queryFailed = await l1Client.fetchVerifiedMainnetAccountBalances(addr, {
      selectFn: async () => ({
        bestUrl: 'https://arcturus.xpxsirius.io',
        rankedUrls: ['https://arcturus.xpxsirius.io'],
        verifiedUrls: ['https://arcturus.xpxsirius.io'],
        staleUrls: [],
        heightsByUrl: { 'https://arcturus.xpxsirius.io': 14497800 },
        maxHeight: 14497800,
        verifiedFresh: true,
        freshnessReason: 'OK',
      }),
      fetchFn: async () => ({ ok: false, status: 503 }),
    });
    assert.strictEqual(queryFailed.ok, false);
    assert.strictEqual(queryFailed.degraded, true);
    assert.strictEqual(queryFailed.reason, 'VERIFIED_NODES_QUERY_FAILED');

    // 6c. Verified node returns 200 -> ok: true, exact balances parsed
    const okRes = await l1Client.fetchVerifiedMainnetAccountBalances(addr, {
      selectFn: async () => ({
        bestUrl: 'https://arcturus.xpxsirius.io',
        rankedUrls: ['https://arcturus.xpxsirius.io'],
        verifiedUrls: ['https://arcturus.xpxsirius.io'],
        staleUrls: [],
        heightsByUrl: { 'https://arcturus.xpxsirius.io': 14497800 },
        maxHeight: 14497800,
        verifiedFresh: true,
        freshnessReason: 'OK',
      }),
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
    assert.strictEqual(okRes.freshnessVerified, true);
    assert.strictEqual(okRes.balancesMap.get('402b2f579faebc59'), 500_000_000n);
    assert.strictEqual(okRes.balancesMap.get('1f860af8e86e6bb0'), 40_000_000n);
  });

  // 7. native_l1_exchange.getL1RecentTrades appends bounded &fromHeight=
  await runTest('7. getL1RecentTrades bounds Sirius query with fromHeight when node freshness is verified', async () => {
    const origSelect = l1Client.selectBestSiriusNode;
    const origFailover = l1Client.withNodeFailover;
    const origFetchJson = l1Client.fetchJson;
    let capturedUrl = '';
    try {
      l1Client.selectBestSiriusNode = async () => ({
        bestUrl: 'https://arcturus.xpxsirius.io',
        rankedUrls: ['https://arcturus.xpxsirius.io'],
        verifiedUrls: ['https://arcturus.xpxsirius.io'],
        staleUrls: [],
        heightsByUrl: { 'https://arcturus.xpxsirius.io': 14497500 },
        maxHeight: 14497500,
        verifiedFresh: true,
        freshnessReason: 'OK',
      });
      l1Client.withNodeFailover = async (fn) => fn(null, 'https://arcturus.xpxsirius.io');
      l1Client.fetchJson = async (url) => {
        capturedUrl = url;
        return { data: [] };
      };
      const trades = await nativeL1Exchange.getL1RecentTrades('xpx_usdt', { limit: 20, forceRefresh: true });
      assert.deepStrictEqual(trades, []);
      assert.ok(capturedUrl.includes('type[]=16989'), `Expected type[]=16989 in ${capturedUrl}`);
      assert.ok(capturedUrl.includes('&fromHeight=14397500'), `Expected bounded &fromHeight=14397500 in ${capturedUrl}`);
    } finally {
      l1Client.selectBestSiriusNode = origSelect;
      l1Client.withNodeFailover = origFailover;
      l1Client.fetchJson = origFetchJson;
    }
  });

  // 8. native_l1_exchange.getFreshBroadcastNodes excludes lagging peers & respects requireVerified
  await runTest('8. getFreshBroadcastNodes excludes lagging peers and returns [] under requireVerified=true when height discovery fails', async () => {
    const origSelect = l1Client.selectBestSiriusNode;
    try {
      l1Client.selectBestSiriusNode = async () => ({
        bestUrl: 'https://arcturus.xpxsirius.io',
        rankedUrls: ['https://arcturus.xpxsirius.io'],
        verifiedUrls: ['https://arcturus.xpxsirius.io'],
        staleUrls: ['https://aldebaran.xpxsirius.io', 'https://betelgeuse.xpxsirius.io'],
        heightsByUrl: { 'https://arcturus.xpxsirius.io': 14497500 },
        maxHeight: 14497500,
        verifiedFresh: true,
        freshnessReason: 'OK',
      });
      const fresh = await nativeL1Exchange.getFreshBroadcastNodes(3, { requireVerified: true });
      assert.deepStrictEqual(fresh, ['https://arcturus.xpxsirius.io']);

      l1Client.selectBestSiriusNode = async () => ({
        bestUrl: 'https://aldebaran.xpxsirius.io',
        rankedUrls: ['https://aldebaran.xpxsirius.io'],
        verifiedUrls: [],
        staleUrls: [],
        heightsByUrl: {},
        maxHeight: 0,
        verifiedFresh: false,
        freshnessReason: 'HEIGHT_DISCOVERY_FAILED',
      });
      const degraded = await nativeL1Exchange.getFreshBroadcastNodes(3, { requireVerified: true });
      assert.deepStrictEqual(degraded, [], 'Strict Mainnet callers must receive [] when freshness is unverified');
    } finally {
      l1Client.selectBestSiriusNode = origSelect;
    }
  });

  // 9. RC164-M-01: bridge_relayer.waitForBscTxReceipt keeps event loop alive & reliably rejects on timeout
  await runTest('9. waitForBscTxReceipt resolves normally and keeps event loop alive to reject with BSC_TX_WAIT_TIMEOUT', async () => {
    const okReceipt = await bridgeRelayer.waitForBscTxReceipt({ hash: '0x1234', wait: async () => ({ status: 1, hash: '0x1234' }) }, 200);
    assert.strictEqual(okReceipt.status, 1);

    let timedOut = false;
    try {
      await bridgeRelayer.waitForBscTxReceipt({ hash: '0xdead', wait: () => new Promise(() => {}) }, 40);
    } catch (err) {
      timedOut = /BSC_TX_WAIT_TIMEOUT/.test(err.message || '');
    }
    assert.strictEqual(timedOut, true, 'Must reject with BSC_TX_WAIT_TIMEOUT when tx.wait() stalls');
  });

  // 10. RC164-R-01: Delayed BSC receipt confirmation & avoidance of redundant gas spend while tx is pending
  await runTest('10. relaySignedBscWithdrawals persists tx.hash before timeout, defers while pending (0 extra gas), and reconciles delayed receipt', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc165-relayer-delay-'));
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
      let txState = 'PENDING'; // 'PENDING' -> 'CONFIRMED'
      const mockVault = {
        processedWithdrawals: async () => false,
        withdraw: async () => {
          withdrawCalls += 1;
          return { hash: firstBscHash, wait: () => new Promise(() => {}) }; // stalls past waitTimeoutMs!
        },
      };
      const mockProvider = {
        getTransactionReceipt: async (h) =>
          h === firstBscHash && txState === 'CONFIRMED' ? { status: 1, hash: firstBscHash } : null,
        getTransaction: async (h) =>
          h === firstBscHash && txState === 'PENDING' ? { hash: firstBscHash, blockNumber: null } : null,
      };
      const cfg = { networkEnv: 'mainnet', contractsDeployed: true, vaultAddress };

      // Tick 1: Broadcasts once, persists firstBscHash to SQLite, then times out on waitForBscTxReceipt
      const tick1 = await bridgeRelayer.relaySignedBscWithdrawals({
        overrideConfig: cfg,
        overrideProvider: mockProvider,
        overrideVault: mockVault,
        waitTimeoutMs: 30,
        customDb: db,
      });
      assert.strictEqual(withdrawCalls, 1);
      assert.strictEqual(tick1.relayed, 0);
      const afterTick1 = db.prepare('SELECT status, dest_tx_hash FROM bridge_transfers WHERE transfer_id = ?').get(`OUT:56:be370b01:${siriusHash}`);
      assert.strictEqual(afterTick1.status, 'QUORUM_SIGNED');
      assert.strictEqual(afterTick1.dest_tx_hash, firstBscHash, 'Submitted tx.hash must be persisted before wait timeout');

      // Tick 2: Tx is still pending in BSC mempool -> MUST NOT re-broadcast (zero wasted gas!)
      const tick2 = await bridgeRelayer.relaySignedBscWithdrawals({
        overrideConfig: cfg,
        overrideProvider: mockProvider,
        overrideVault: mockVault,
        waitTimeoutMs: 30,
        customDb: db,
      });
      assert.strictEqual(withdrawCalls, 1, 'Must NOT submit duplicate withdraw() while first tx is still pending');
      assert.strictEqual(tick2.deferredPending, 1);

      // Tick 3: Delayed confirmation lands -> reconciles to COMPLETED with real firstBscHash and 0 extra broadcasts!
      txState = 'CONFIRMED';
      const tick3 = await bridgeRelayer.relaySignedBscWithdrawals({
        overrideConfig: cfg,
        overrideProvider: mockProvider,
        overrideVault: mockVault,
        waitTimeoutMs: 30,
        customDb: db,
      });
      assert.strictEqual(withdrawCalls, 1, 'Must NOT re-broadcast once delayed receipt confirms');
      assert.strictEqual(tick3.reconciled, 1);
      const afterTick3 = db.prepare('SELECT status, dest_tx_hash FROM bridge_transfers WHERE transfer_id = ?').get(`OUT:56:be370b01:${siriusHash}`);
      assert.strictEqual(afterTick3.status, 'COMPLETED');
      assert.strictEqual(afterTick3.dest_tx_hash, firstBscHash);
    } finally {
      try { db.close(); } catch (_) {}
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 11. RC164-R-01: Restart recovery (preserves saved tx.hash if mined; safely re-submits if dropped from mempool)
  await runTest('11. relaySignedBscWithdrawals restart recovery preserves saved tx.hash on-chain and safely retries dropped tx', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc165-relayer-restart-'));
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

      // Seed both rows as if saved before a container crash/restart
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

      // Simulate full container restart: close & reopen SQLite DB cleanly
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
        getTransactionReceipt: async () => null, // dropped tx not mined
        getTransaction: async () => null,        // dropped tx evicted from mempool
      };

      const res = await bridgeRelayer.relaySignedBscWithdrawals({
        overrideConfig: { networkEnv: 'mainnet', contractsDeployed: true, vaultAddress },
        overrideProvider: mockProvider,
        overrideVault: mockVault,
        waitTimeoutMs: 100,
        customDb: db,
      });

      assert.strictEqual(res.reconciled, 1);
      assert.strictEqual(res.relayed, 1);
      assert.deepStrictEqual(submittedFor, ['0x' + hashDropped.toLowerCase()], 'Only dropped tx should be re-submitted');

      const minedRow = db.prepare('SELECT status, dest_tx_hash FROM bridge_transfers WHERE transfer_id = ?').get(`OUT:56:be370b01:${hashMined}`);
      assert.strictEqual(minedRow.status, 'COMPLETED');
      assert.strictEqual(minedRow.dest_tx_hash, savedTxMined, 'Restart reconciliation must preserve real saved tx.hash, not SELF_CLAIMED_ON_BSC');

      const droppedRow = db.prepare('SELECT status, dest_tx_hash FROM bridge_transfers WHERE transfer_id = ?').get(`OUT:56:be370b01:${hashDropped}`);
      assert.strictEqual(droppedRow.status, 'COMPLETED');
      assert.strictEqual(droppedRow.dest_tx_hash, retryTxHash, 'Dropped tx retry must update dest_tx_hash to newly confirmed tx.hash');
    } finally {
      try { db.close(); } catch (_) {}
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 12. scripts/update_sirius.sh preserves SIRIUS_SIGNER_RPC_URLS on normal compose up
  await runTest('12. scripts/update_sirius.sh preserves SIRIUS_SIGNER_RPC_URLS on normal update', async () => {
    const src = fs.readFileSync(path.resolve(__dirname, 'update_sirius.sh'), 'utf8');
    const composeUpLines = src.split('\n').filter((l) => l.includes('docker compose -f "$COMPOSE_FILE" up -d'));
    assert.ok(composeUpLines.length >= 2, 'Expected both rollback and normal docker compose up lines');
    for (const line of composeUpLines) {
      assert.ok(line.includes('SIRIUS_SIGNER_RPC_URLS='), `Missing SIRIUS_SIGNER_RPC_URLS on line: ${line}`);
    }
  });

  suiteFinished = true;
  console.log(`\n=== Result: ${passed} passed, ${failed} failed ===`);
  if (passed !== EXPECTED_TESTS || failed > 0) {
    process.exit(1);
  }
})();
