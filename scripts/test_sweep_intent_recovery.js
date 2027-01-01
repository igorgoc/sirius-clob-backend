/**
 * Offline Regression Suite: Pre-Submission Sweep Intent & Automatic Nonce/Balance Recovery
 *
 * Covers:
 *   1. Crash between SUBMITTING intent write and broadcast -> defers inside grace window,
 *      then auto-clears and retries cleanly once pendingNonce === latestNonce and balance > 0.
 *   2. Ambiguous RPC failure after broadcast when tx actually confirmed on-chain (balance === 0
 *      after grace window) -> auto-clears intent with ZERO duplicate broadcast.
 *   3. Ambiguous RPC failure after broadcast when tx is still pending in mempool
 *      (pendingNonce > latestNonce, balance > 0) -> defers and alerts operator (zero duplicate).
 *   4. Nonce RPC failure during intent reconciliation -> fails closed (defers + alerts).
 *   5. Post-broadcast SQLite write fault latches in-process storage-uncertainty interlock and
 *      blocks subsequent ticks even after SQLite recovers.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const clobDb = require('../dashboard/clob_db');
const bridgeRelayer = require('../dashboard/bridge_relayer');
const bridgeAlerts = require('../dashboard/bridge_alerts');

const EXPECTED_TESTS = 5;
let passed = 0;
let failed = 0;
let suiteFinished = false;

process.on('beforeExit', () => {
  if (!suiteFinished || passed + failed !== EXPECTED_TESTS) {
    console.error(`\n❌ Sweep-intent recovery suite terminated prematurely (${passed + failed}/${EXPECTED_TESTS})`);
    process.exitCode = 1;
  }
});

async function runTest(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  [FAIL] ${name}:`, err && err.stack ? err.stack : err);
  }
}

const SIRIUS_ADDR = 'XBW7GQUWJ2ILUZPZJ3FUPTVLNCWPKSYLFDIF5HYF';
const FWD_ADDR = '0xC643399BEF3c08f70b03cCAe198549c00ACCADF1';
const RELAYER_ADDR = '0xC022a434dE59508Ed8c970b511956CCF22cCa599';

const MOCK_CFG = {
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

function makeTmpDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sirius_sweep_intent_'));
  const db = clobDb.getDb(path.join(dir, 'test.db'));
  clobDb.registerWatchedBridgeForwarder(
    { siriusAddress: SIRIUS_ADDR, forwarderAddress: FWD_ADDR, networkEnv: 'mainnet' },
    db
  );
  return { dir, db };
}

(async () => {
  console.log('\n=== Pre-Submission Sweep Intent & Automatic Recovery Suite ===');

  // 1. Crash between intent write and broadcast
  await runTest('1. Crash between intent write and broadcast defers inside grace, then auto-clears & retries when pendingNonce === latestNonce', async () => {
    bridgeRelayer.resetPendingForwarderSweepsForTests();
    const { dir, db } = makeTmpDb();
    try {
      const t0 = 1_798_900_000_000;
      const wr = bridgeRelayer.writePendingSweepIntent('mainnet', SIRIUS_ADDR, 'BNB', t0, db);
      assert.strictEqual(wr.ok, true);
      const rec0 = bridgeRelayer.readPendingSweepRecord('mainnet', SIRIUS_ADDR, 'BNB', db);
      assert.strictEqual(rec0.state, 'SUBMITTING');

      let broadcasts = 0;
      const provider = {
        getBalance: async () => 15_000_000_000_000_000n,
        getTransactionCount: async (_addr, tag) => (tag === 'pending' ? 7 : 7),
        getTransactionReceipt: async () => null,
        getTransaction: async () => null,
      };
      const factory = {
        deployAndSweepBNB: async () => {
          broadcasts += 1;
          return {
            hash: '0x' + '11'.repeat(32),
            wait: async () => ({ status: 1, hash: '0x' + '11'.repeat(32) }),
          };
        },
      };

      // (a) Inside grace window (t0 + 30s < 90s): MUST defer without broadcasting
      const resGrace = await bridgeRelayer.sweepWatchedForwarders({
        overrideConfig: MOCK_CFG,
        overrideProvider: provider,
        overrideSigner: { address: RELAYER_ADDR, provider },
        overrideFactory: factory,
        overrideUsdt: null,
        overrideReconcileProviders: [provider],
        reconcileGraceMs: 90_000,
        nowMs: t0 + 30_000,
        customDb: db,
      });
      assert.strictEqual(broadcasts, 0, 'Must defer inside grace window');
      assert.strictEqual(resGrace.deferredPending, 1);

      // (b) After grace window (t0 + 120s) with pendingNonce === latestNonce && balance > 0 -> clears & retries!
      const resRetry = await bridgeRelayer.sweepWatchedForwarders({
        overrideConfig: MOCK_CFG,
        overrideProvider: provider,
        overrideSigner: { address: RELAYER_ADDR, provider },
        overrideFactory: factory,
        overrideUsdt: null,
        overrideReconcileProviders: [provider],
        reconcileGraceMs: 90_000,
        nowMs: t0 + 120_000,
        customDb: db,
      });
      assert.strictEqual(broadcasts, 1, 'Must clear stale SUBMITTING intent & retry when no relayer tx is pending');
      assert.strictEqual(resRetry.swept, 1);
      assert.strictEqual(bridgeRelayer.readPendingSweepRecord('mainnet', SIRIUS_ADDR, 'BNB', db).state, 'ABSENT');
    } finally {
      bridgeRelayer.resetPendingForwarderSweepsForTests();
      try { db.close(); } catch (_) {}
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // 2. Ambiguous RPC failure after broadcast when sweep actually landed (balance drops to 0)
  await runTest('2. Ambiguous RPC failure after broadcast auto-clears with ZERO duplicate sweep once forwarder balance is 0', async () => {
    bridgeRelayer.resetPendingForwarderSweepsForTests();
    const { dir, db } = makeTmpDb();
    try {
      const t0 = 1_798_900_000_000;
      let bal = 15_000_000_000_000_000n;
      let broadcasts = 0;
      const provider = {
        getBalance: async () => bal,
        getTransactionCount: async (_addr, tag) => (tag === 'pending' ? 8 : 8),
        getTransactionReceipt: async () => null,
        getTransaction: async () => null,
      };
      const factory = {
        deployAndSweepBNB: async () => {
          broadcasts += 1;
          // Simulate ambiguous transport timeout AFTER node actually received & mined the sweep
          bal = 0n;
          throw new Error('ETIMEDOUT while awaiting eth_sendRawTransaction response');
        },
      };

      // Tick 1: writes SUBMITTING intent, broadcasts, then hits ambiguous RPC timeout -> intent MUST stay persisted!
      await bridgeRelayer.sweepWatchedForwarders({
        overrideConfig: MOCK_CFG,
        overrideProvider: provider,
        overrideSigner: { address: RELAYER_ADDR, provider },
        overrideFactory: factory,
        overrideUsdt: null,
        overrideReconcileProviders: [provider],
        reconcileGraceMs: 90_000,
        nowMs: t0,
        customDb: db,
      });
      assert.strictEqual(broadcasts, 1);
      assert.strictEqual(bridgeRelayer.readPendingSweepRecord('mainnet', SIRIUS_ADDR, 'BNB', db).state, 'SUBMITTING');

      // Tick 2: after grace window, forwarder balance is now 0 -> clears intent cleanly, ZERO duplicate broadcast!
      const resAfter = await bridgeRelayer.sweepWatchedForwarders({
        overrideConfig: MOCK_CFG,
        overrideProvider: provider,
        overrideSigner: { address: RELAYER_ADDR, provider },
        overrideFactory: factory,
        overrideUsdt: null,
        overrideReconcileProviders: [provider],
        reconcileGraceMs: 90_000,
        nowMs: t0 + 120_000,
        customDb: db,
      });
      assert.strictEqual(broadcasts, 1, 'Must NOT broadcast duplicate sweep when balance is already 0');
      assert.strictEqual(resAfter.deferredUnknown, 0);
      assert.strictEqual(bridgeRelayer.readPendingSweepRecord('mainnet', SIRIUS_ADDR, 'BNB', db).state, 'ABSENT');
    } finally {
      bridgeRelayer.resetPendingForwarderSweepsForTests();
      try { db.close(); } catch (_) {}
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // 3. Ambiguous RPC failure after broadcast when relayer tx is still pending in mempool
  await runTest('3. Ambiguous RPC failure with pendingNonce > latestNonce defers & alerts operator without duplicate sweep', async () => {
    bridgeRelayer.resetPendingForwarderSweepsForTests();
    const { dir, db } = makeTmpDb();
    const origAlert = bridgeAlerts.sendBridgeAlert;
    const alerts = [];
    try {
      bridgeAlerts.sendBridgeAlert = async (title, body, opts) => {
        alerts.push({ title, body, opts });
        return { sent: true };
      };
      const t0 = 1_798_900_000_000;
      bridgeRelayer.writePendingSweepIntent('mainnet', SIRIUS_ADDR, 'BNB', t0, db);

      let broadcasts = 0;
      const provider = {
        getBalance: async () => 15_000_000_000_000_000n,
        getTransactionCount: async (_addr, tag) => (tag === 'pending' ? 10 : 9), // pending > latest!
        getTransactionReceipt: async () => null,
        getTransaction: async () => null,
      };
      const factory = {
        deployAndSweepBNB: async () => {
          broadcasts += 1;
          return { hash: '0x' + '22'.repeat(32), wait: async () => ({ status: 1 }) };
        },
      };

      const res = await bridgeRelayer.sweepWatchedForwarders({
        overrideConfig: MOCK_CFG,
        overrideProvider: provider,
        overrideSigner: { address: RELAYER_ADDR, provider },
        overrideFactory: factory,
        overrideUsdt: null,
        overrideReconcileProviders: [provider],
        reconcileGraceMs: 90_000,
        nowMs: t0 + 120_000,
        customDb: db,
      });
      assert.strictEqual(broadcasts, 0, 'Must NOT retry while relayer pendingNonce > latestNonce');
      assert.strictEqual(res.deferredUnknown, 1);
      assert.strictEqual(alerts.length, 1);
      assert.ok(alerts[0].title.includes('Sweep Intent Unresolved'));
      assert.ok(alerts[0].body.includes('RELAYER_TX_STILL_PENDING_IN_MEMPOOL'));
      assert.strictEqual(bridgeRelayer.readPendingSweepRecord('mainnet', SIRIUS_ADDR, 'BNB', db).state, 'SUBMITTING');
    } finally {
      bridgeAlerts.sendBridgeAlert = origAlert;
      bridgeRelayer.resetPendingForwarderSweepsForTests();
      try { db.close(); } catch (_) {}
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // 4. Nonce query RPC error fails closed
  await runTest('4. Nonce RPC error during SUBMITTING resolution fails closed (defers & alerts)', async () => {
    const res = await bridgeRelayer.reconcileUnresolvedSweepIntent({
      balanceWei: 15_000_000_000_000_000n,
      minDepositWei: 10_000_000_000_000_000n,
      submittedAtMs: 1_798_900_000_000,
      relayerAddress: RELAYER_ADDR,
      providers: [
        {
          getTransactionCount: async () => {
            throw new Error('HTTP 503 RPC down');
          },
        },
      ],
      graceMs: 90_000,
      nowMs: 1_798_900_120_000,
    });
    assert.strictEqual(res.action, 'ALERT_AND_DEFER');
    assert.ok(res.reason.startsWith('NONCE_QUERY_ERROR:'));
  });

  // 5. Post-broadcast SQLite write fault latches in-process interlock
  await runTest('5. Post-broadcast SQLite write fault latches storage-uncertainty interlock & blocks subsequent ticks', async () => {
    bridgeRelayer.resetPendingForwarderSweepsForTests();
    const { dir, db } = makeTmpDb();
    try {
      let kvInsertCalls = 0;
      const flakyDb = new Proxy(db, {
        get(target, prop) {
          if (prop === 'prepare') {
            return (sql) => {
              const stmt = target.prepare(sql);
              if (/INSERT INTO bridge_kv_state/i.test(sql)) {
                return {
                  run: (...args) => {
                    kvInsertCalls += 1;
                    // Call 1: probe, Call 2: SUBMITTING intent, Call 3: post-broadcast tx.hash write -> fail!
                    if (kvInsertCalls >= 3) throw new Error('SQLITE_IOERR_POST_BROADCAST');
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
      let broadcasts = 0;
      const provider = {
        getBalance: async () => 15_000_000_000_000_000n,
        getTransactionCount: async () => 5,
        getTransactionReceipt: async () => null,
        getTransaction: async () => null,
      };
      const factory = {
        deployAndSweepBNB: async () => {
          broadcasts += 1;
          return {
            hash: '0x' + 'ab'.repeat(32),
            wait: async () => {
              throw new Error('wait_timeout');
            },
          };
        },
      };

      await bridgeRelayer.sweepWatchedForwarders({
        overrideConfig: MOCK_CFG,
        overrideProvider: provider,
        overrideSigner: { address: RELAYER_ADDR, provider },
        overrideFactory: factory,
        overrideUsdt: null,
        overrideReconcileProviders: [provider],
        customDb: flakyDb,
      });
      assert.strictEqual(broadcasts, 1);

      const after = bridgeRelayer.readPendingSweepRecord('mainnet', SIRIUS_ADDR, 'BNB', db);
      assert.strictEqual(after.state, 'UNKNOWN');
      assert.ok(after.reason.startsWith('SWEEP_STORAGE_INTERLOCK_ACTIVE:'));

      const tick2 = await bridgeRelayer.sweepWatchedForwarders({
        overrideConfig: MOCK_CFG,
        overrideProvider: provider,
        overrideSigner: { address: RELAYER_ADDR, provider },
        overrideFactory: factory,
        overrideUsdt: null,
        overrideReconcileProviders: [provider],
        customDb: db,
      });
      assert.strictEqual(broadcasts, 1, 'Interlock MUST prevent duplicate sweep on subsequent tick');
      assert.strictEqual(tick2.deferredUnknown, 1);
    } finally {
      bridgeRelayer.resetPendingForwarderSweepsForTests();
      try { db.close(); } catch (_) {}
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  suiteFinished = true;
  console.log(`\n=== Result: ${passed} passed, ${failed} failed ===`);
  if (passed !== EXPECTED_TESTS || failed > 0) {
    process.exit(1);
  }
})();
