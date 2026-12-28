#!/usr/bin/env node
/**
 * rc-16.4 Mainnet Node-Sync & Operator Hardening Regression Tests (100% Offline)
 *
 * Covers every fix introduced in rc-16.4:
 *   1. operator_dashboard.queryBridgeSqliteSummary uses real `fee_wei` column (never nonexistent `fee_atomic`),
 *      formats 18-dec fee_wei into 6-dec atomic fees, counts FAILED_PERMANENT as terminal, and avoids broken
 *      BscScan links for SELF_CLAIMED_ON_BSC.
 *   2. bridge_watchtower.fetchSiriusAccountMosaicBalances queries ONLY height-ranked synced Sirius nodes
 *      (never falling through to lagging peers on a transient primary blip and never returning false 0n).
 *   3. bridge_watchtower.defaultVerifySiriusBurnExists does not crash with ReferenceError on Testnet and
 *      respects height-ranked synced Sirius nodes on Mainnet.
 *   4. native_l1_exchange.getL1RecentTrades bounds historical scans with &fromHeight=<tip - lookback>
 *      so Sirius Mainnet type[]=16989 does not scan 760k+ blocks and time out.
 *   5. native_l1_exchange.getFreshBroadcastNodes excludes lagging Sirius peers.
 *   6. bridge_relayer.waitForBscTxReceipt resolves on normal confirmation and rejects cleanly on timeout
 *      so a stalled BSC RPC can never freeze tickInFlight.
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

let passed = 0;
let failed = 0;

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
  console.log('=== rc-16.4 Mainnet Hardening Regression Suite ===');

  // 1. operator_dashboard.queryBridgeSqliteSummary against real SQLite schema
  await runTest('1. operator_dashboard reads fee_wei, marks FAILED_PERMANENT terminal, and avoids broken self-claim links', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc164-op-'));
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

      const summary = operatorDashboard.queryBridgeSqliteSummary({ getDb: () => db, listWatchedBridgeForwarders: clobDb.listWatchedBridgeForwarders }, 'mainnet');
      assert.strictEqual(summary.totalTransfers, 3);
      assert.strictEqual(summary.totalDeposits, 1);
      assert.strictEqual(summary.totalWithdrawals, 1);
      assert.strictEqual(summary.nonTerminalCount, 0, 'FAILED_PERMANENT must be counted as terminal');
      assert.strictEqual(summary.totalDepositedBnb, '0.015');
      assert.strictEqual(summary.totalWithdrawnBnb, '0.015');
      const wdRow = summary.recentTransfers.find((r) => r.direction === 'SIRIUS_TO_BSC');
      assert.ok(wdRow, 'withdrawal transfer must be returned');
      assert.strictEqual(wdRow.fee, '0.002', 'fee_wei 2e15 must format as 0.002');

      const html = operatorDashboard.getOperatorDashboardHtml();
      assert.ok(html.includes('SELF_CLAIMED_ON_BSC'), 'HTML must handle SELF_CLAIMED_ON_BSC explicitly');
      assert.ok(html.includes('isValidEvmHash'), 'HTML must validate EVM tx hash before creating BscScan link');
    } finally {
      try { db.close(); } catch (_) {}
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 2. bridge_watchtower.fetchSiriusAccountMosaicBalances skips lagging peers
  await runTest('2. fetchSiriusAccountMosaicBalances uses only height-ranked synced nodes (fail-closed null on primary blip)', async () => {
    const origSelect = l1Client.selectBestSiriusNode;
    const origFetchJson = l1Client.fetchJson;
    const queried = [];
    try {
      l1Client.selectBestSiriusNode = async () => ({
        bestUrl: 'https://arcturus.xpxsirius.io',
        rankedUrls: ['https://arcturus.xpxsirius.io'],
        staleUrls: ['https://betelgeuse.xpxsirius.io', 'https://aldebaran.xpxsirius.io'],
        heightsByUrl: {
          'https://arcturus.xpxsirius.io': 14497300,
          'https://aldebaran.xpxsirius.io': 14468000,
          'https://betelgeuse.xpxsirius.io': 14402000,
        },
        maxHeight: 14497300,
      });
      // Simulate transient timeout on arcturus: must return null (indeterminate), NEVER query stale betelgeuse!
      l1Client.fetchJson = async (url) => {
        queried.push(url);
        throw new Error('ETIMEDOUT');
      };

      const res = await bridgeWatchtower.fetchSiriusAccountMosaicBalances('XCOIZWU2JTFTSYA365IEKGNI5A24D22WYIKYCQPH', [
        '1F860AF8E86E6BB0',
        '29359BDADDA3F2FD',
      ]);
      assert.strictEqual(res, null, 'Must return null (indeterminate) on synced-node timeout, never 0n');
      assert.strictEqual(queried.length, 1);
      assert.ok(queried[0].startsWith('https://arcturus.xpxsirius.io/account/'), `Unexpected queried URL: ${queried[0]}`);
      assert.ok(!queried.some((u) => u.includes('betelgeuse') || u.includes('aldebaran')), 'Must NEVER query lagging peers');
    } finally {
      l1Client.selectBestSiriusNode = origSelect;
      l1Client.fetchJson = origFetchJson;
    }
  });

  // 3. defaultVerifySiriusBurnExists does not throw ReferenceError on Testnet & uses synced nodes
  await runTest('3. defaultVerifySiriusBurnExists works cleanly on Testnet (no undeclared config ReferenceError)', async () => {
    const origSelect = l1Client.selectBestSiriusNode;
    const origFetch = global.fetch;
    const queried = [];
    try {
      l1Client.selectBestSiriusNode = async () => ({
        bestUrl: 'https://api-2.testnet2.xpxsirius.io',
        rankedUrls: ['https://api-2.testnet2.xpxsirius.io'],
        staleUrls: [],
        heightsByUrl: { 'https://api-2.testnet2.xpxsirius.io': 500000 },
        maxHeight: 500000,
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
    } finally {
      l1Client.selectBestSiriusNode = origSelect;
      global.fetch = origFetch;
    }
  });

  // 4. native_l1_exchange.getL1RecentTrades appends bounded &fromHeight=
  await runTest('4. getL1RecentTrades bounds Sirius query with fromHeight to avoid Mainnet 11s scan timeout', async () => {
    const origSelect = l1Client.selectBestSiriusNode;
    const origFailover = l1Client.withNodeFailover;
    const origFetchJson = l1Client.fetchJson;
    let capturedUrl = '';
    try {
      l1Client.selectBestSiriusNode = async () => ({
        bestUrl: 'https://arcturus.xpxsirius.io',
        rankedUrls: ['https://arcturus.xpxsirius.io'],
        staleUrls: [],
        heightsByUrl: { 'https://arcturus.xpxsirius.io': 14497500 },
        maxHeight: 14497500,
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

  // 5. native_l1_exchange.getFreshBroadcastNodes excludes lagging peers
  await runTest('5. getFreshBroadcastNodes returns only synced non-lagging Sirius nodes', async () => {
    const origSelect = l1Client.selectBestSiriusNode;
    try {
      l1Client.selectBestSiriusNode = async () => ({
        bestUrl: 'https://arcturus.xpxsirius.io',
        rankedUrls: ['https://arcturus.xpxsirius.io'],
        staleUrls: ['https://aldebaran.xpxsirius.io', 'https://betelgeuse.xpxsirius.io'],
        heightsByUrl: { 'https://arcturus.xpxsirius.io': 14497500 },
        maxHeight: 14497500,
      });
      const fresh = await nativeL1Exchange.getFreshBroadcastNodes(3);
      assert.deepStrictEqual(fresh, ['https://arcturus.xpxsirius.io']);
    } finally {
      l1Client.selectBestSiriusNode = origSelect;
    }
  });

  // 6. bridge_relayer.waitForBscTxReceipt bounds hanging tx.wait()
  await runTest('6. waitForBscTxReceipt resolves normally and rejects on stalled BSC RPC timeout', async () => {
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

  // 7. scripts/update_sirius.sh preserves SIRIUS_SIGNER_RPC_URLS on normal compose up
  await runTest('7. scripts/update_sirius.sh preserves SIRIUS_SIGNER_RPC_URLS on normal update', async () => {
    const src = fs.readFileSync(path.resolve(__dirname, 'update_sirius.sh'), 'utf8');
    const composeUpLines = src.split('\n').filter((l) => l.includes('docker compose -f "$COMPOSE_FILE" up -d'));
    assert.ok(composeUpLines.length >= 2, 'Expected both rollback and normal docker compose up lines');
    for (const line of composeUpLines) {
      assert.ok(line.includes('SIRIUS_SIGNER_RPC_URLS='), `Missing SIRIUS_SIGNER_RPC_URLS on line: ${line}`);
    }
  });

  console.log(`\n=== Result: ${passed} passed, ${failed} failed ===`);
  if (failed > 0) process.exit(1);
})();
