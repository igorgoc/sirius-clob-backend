/**
 * Autonomous Two-Way BSC <-> Sirius L1 Bridge Relayer Daemon
 *
 * Orchestrates 4 idempotent, crash-safe workers under a single non-overlapping tick lock:
 *   1. sweepWatchedForwarders()    — Detects BNB/USDT landing on keyless CREATE2 personal deposit
 *                                    addresses and calls DepositForwarderFactory.deployAndSweep*().
 *   2. scanAndSettleBscDeposits()  — Scans finalized SiriusBridgeVault Deposited(...) logs using
 *                                    monotonic SQLite block cursors and settles exact 6-decimal
 *                                    wUSDT/wBNB onto Sirius L1.
 *   3. scanSiriusBurnWithdrawals() — Scans confirmed Sirius incoming transfers to siriusBridgeAddress
 *                                    with valid BSC:0x... memos and produces 2-of-3 EIP-712 proofs.
 *   4. relaySignedBscWithdrawals() — Submits QUORUM_SIGNED EIP-712 proofs to SiriusBridgeVault.withdraw()
 *                                    on BSC (skipping gas if user already self-claimed on-chain!).
 *
 * Network-isolated & Mainnet fail-closed:
 *   - Automatically switches between Testnet (97 <-> 168) and Mainnet (56 <-> 184) via bsc_bridge_quorum.
 *   - Halts immediately whenever the Proof-of-Reserves Watchtower trips the circuit breaker or vault is paused.
 *   - Never double-mints or double-releases: every transfer transitions forward-only in SQLite `bridge_transfers`
 *     AND is protected on-chain by `processedWithdrawals[siriusTxHash]`.
 */
const { ethers } = require('ethers');
const sdk = require('tsjs-xpx-chain-sdk');
const siriusConfig = require('./testnet2_config');
const l1Client = require('./testnet2_client');
const clobDb = require('./clob_db');
const bridgeQuorum = require('./bsc_bridge_quorum');
const bridgeAlerts = require('./bridge_alerts');

const WELCOME_XPX_MAX_WHOLE = 10; // Hard ceiling: never drip > 10 XPX (~$0.0006) per deposit
const WELCOME_XPX_RECIPIENT_THRESHOLD_ATOMIC = 2_000_000n; // Only drip when recipient holds < 2 XPX
const WELCOME_XPX_HOT_FLOAT_MIN_RESERVE_ATOMIC = 50_000_000n; // Keep >= 50 XPX gas reserve on Hot Float

function getConfiguredWelcomeXpxDripWhole() {
  const raw = process.env.BRIDGE_WELCOME_XPX_DRIP;
  if (raw === undefined || raw === null || String(raw).trim() === '') return 5;
  const n = Number(String(raw).trim());
  if (!Number.isInteger(n) || n < 0) return 0;
  return Math.min(WELCOME_XPX_MAX_WHOLE, n);
}

function extractSiriusXpxAtomic(accountResp) {
  const xpxHex = String(siriusConfig.XPX_MOSAIC_ID || '').replace(/^0x/i, '').toUpperCase().padStart(16, '0');
  const mosaics = Array.isArray(accountResp?.account?.mosaics) ? accountResp.account.mosaics : [];
  for (const m of mosaics) {
    const idHex = Array.isArray(m.id)
      ? (((m.id[1] >>> 0).toString(16).padStart(8, '0')) + ((m.id[0] >>> 0).toString(16).padStart(8, '0'))).toUpperCase()
      : String(m.id || '').replace(/^0x/i, '').toUpperCase().padStart(16, '0');
    if (idHex === xpxHex) {
      return Array.isArray(m.amount)
        ? (BigInt(m.amount[1] >>> 0) << 32n) | BigInt(m.amount[0] >>> 0)
        : BigInt(m.amount || 0);
    }
  }
  return 0n;
}

/**
 * rc-11: Best-effort 5 XPX Welcome Gas Drip bundled inside the BSC->Sirius deposit transfer for
 * brand-new wallets holding < 2 XPX, so new depositors can immediately trade or withdraw on Sirius L1
 * with ZERO extra hot keys, ZERO new endpoints, and ZERO risk of ever blocking deposit settlement.
 */
async function resolveWelcomeGasDripAtomic({
  recipientAddress,
  deliveryAddress,
  tokenMosaicId,
  overrideFetchAccountFn = null,
} = {}) {
  const dripWhole = getConfiguredWelcomeXpxDripWhole();
  if (dripWhole <= 0) return 0n;
  const dripAtomic = BigInt(dripWhole) * 1_000_000n;

  const xpxHex = String(siriusConfig.XPX_MOSAIC_ID || '').replace(/^0x/i, '').toUpperCase().padStart(16, '0');
  const tokHex = String(tokenMosaicId || '').replace(/^0x/i, '').toUpperCase().padStart(16, '0');
  if (!xpxHex || tokHex === xpxHex) return 0n;

  const cleanRec = String(recipientAddress || '').replace(/[- ]/g, '').trim().toUpperCase();
  const cleanDel = String(deliveryAddress || '').replace(/[- ]/g, '').trim().toUpperCase();
  if (!cleanRec || !cleanDel || cleanRec === cleanDel) return 0n;

  const fetchAccount = overrideFetchAccountFn || (async (addr) => {
    return await l1Client.withNodeFailover(async (_, nodeUrl) => {
      try {
        return await l1Client.fetchJson(`${nodeUrl}/account/${addr}`, 4000);
      } catch (err) {
        if (err && (err.status === 404 || String(err.message || '').includes('404'))) {
          return { notFound: true };
        }
        throw err;
      }
    });
  });

  try {
    const [recResp, delResp] = await Promise.all([fetchAccount(cleanRec), fetchAccount(cleanDel)]);
    const recXpx = recResp && recResp.notFound ? 0n : extractSiriusXpxAtomic(recResp);
    if (recXpx >= WELCOME_XPX_RECIPIENT_THRESHOLD_ATOMIC) {
      return 0n;
    }
    if (!delResp || delResp.notFound) return 0n;
    const delXpx = extractSiriusXpxAtomic(delResp);
    if (delXpx < WELCOME_XPX_HOT_FLOAT_MIN_RESERVE_ATOMIC + dripAtomic) {
      return 0n;
    }
    return dripAtomic;
  } catch (_) {
    // Best-effort ONLY: never delay or fail a user's wrapped token deposit if balance lookup fails
    return 0n;
  }
}

const verifiedHotFloatNonOwner = new Set(); // mosaicIdHex:pubKey -> verified not mosaic creator

const RELAYER_INTERVAL_MS = Math.max(5_000, Number(process.env.BRIDGE_RELAYER_INTERVAL_MS) || 20_000);
const MAX_BSC_LOG_SPAN = Math.max(50, Math.min(2000, Number(process.env.BRIDGE_RELAYER_LOG_SPAN) || 500));
const BSC_REORG_LOOKBACK = 5;
const BSC_TX_WAIT_TIMEOUT_MS = Math.max(5_000, Number(process.env.BSC_TX_WAIT_TIMEOUT_MS) || 120_000);
// rc-16.6 (RC165-R-01): Minimum visibility grace window before treating clean absent lookups across
// all queried BSC RPCs as definitively dropped from mempool (prevents premature re-submission!).
const BSC_TX_RECONCILE_GRACE_MS = Math.max(5_000, Number(process.env.BSC_TX_RECONCILE_GRACE_MS) || 90_000);
// Stage 7.6: Proactive low-gas threshold for BSC Relayer (B6) derived from measured Mainnet costs
// (~0.000103 BNB first CREATE2 deploy+sweep, ~0.000074 BNB repeat sweep, ~0.000009 BNB withdraw).
// Note: A fixed BNB threshold is an early-warning floor, not a guarantee under extreme BSC gas spikes.
const DEFAULT_RELAYER_LOW_GAS_BNB = 0.005;
const RELAYER_LOW_GAS_CHECK_INTERVAL_MS = 15 * 60 * 1000;
const RELAYER_LOW_GAS_ALERT_COOLDOWN_MS = 60 * 60 * 1000;
let lastLowGasCheckAt = 0;

function getConfiguredRelayerLowGasBnb() {
  const raw = process.env.BSC_RELAYER_LOW_GAS_BNB;
  if (raw === undefined || raw === null || String(raw).trim() === '') return DEFAULT_RELAYER_LOW_GAS_BNB;
  const n = Number(String(raw).trim());
  if (!Number.isFinite(n) || n < 0) return DEFAULT_RELAYER_LOW_GAS_BNB;
  return n;
}

// In-process storage-uncertainty interlock latched whenever post-broadcast sweep persistence fails,
// preventing subsequent ticks from blind re-broadcast until cleared or reconciled.
const sweepStorageInterlocks = new Map();

function isPreBroadcastSweepError(err) {
  const code = String(err && err.code || '').toUpperCase();
  return (
    code === 'CALL_EXCEPTION' ||
    code === 'INSUFFICIENT_FUNDS' ||
    code === 'UNPREDICTABLE_GAS_LIMIT' ||
    code === 'NONCE_EXPIRED' ||
    code === 'ACTION_REJECTED'
  );
}

/**
 * rc-16.5 (RC164-M-01): Bound tx.wait() so a stalled BSC RPC or dropped pending tx can NEVER hang
 * tickInFlight permanently. Keep the timeout timer referenced (always cleared in `finally`) so
 * standalone scripts and test runners reliably fire BSC_TX_WAIT_TIMEOUT instead of exiting 0 early.
 */
async function waitForBscTxReceipt(tx, timeoutMs = BSC_TX_WAIT_TIMEOUT_MS) {
  let timer = null;
  try {
    return await Promise.race([
      tx.wait(),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`BSC_TX_WAIT_TIMEOUT after ${timeoutMs}ms (txHash=${tx && tx.hash ? tx.hash : 'unknown'})`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function isValidBscTxHash(raw) {
  return /^0x[0-9a-fA-F]{64}$/.test(String(raw || '').trim());
}

/**
 * rc-16.6 (RC165-R-01): Durable SQLite persistence for pending forwarder sweep submission identities.
 * Survives process/container restarts so pending sweeps are reconciled conservatively on reboot!
 */
function pendingSweepCursorKey(networkEnv, siriusAddr, asset) {
  return `pending_sweep:${String(networkEnv || 'testnet2').toLowerCase()}:${String(siriusAddr || '').toUpperCase()}:${String(asset || '').toUpperCase()}`;
}

/**
 * Typed durable SQLite reader for pending forwarder sweep submission identities.
 * NEVER collapses storage or parse errors into ABSENT!
 * Returns:
 *   - { state: 'ABSENT' }
 *   - { state: 'SUBMITTING', txHash: null, submittedAt } (pre-submission intent without finalized txHash)
 *   - { state: 'PRESENT', txHash, submittedAt }
 *   - { state: 'UNKNOWN', reason }
 */
function readPendingSweepRecord(networkEnv, siriusAddr, asset, customDb = null) {
  const key = pendingSweepCursorKey(networkEnv, siriusAddr, asset);
  const interlock = sweepStorageInterlocks.get(key);
  if (interlock) {
    return {
      state: 'UNKNOWN',
      reason: `SWEEP_STORAGE_INTERLOCK_ACTIVE:${interlock.error || 'POST_BROADCAST_PERSIST_FAILED'}(tx=${interlock.txHash || 'unknown'})`,
    };
  }
  try {
    const db = customDb || clobDb.getDb();
    const row = db
      .prepare('SELECT state_json FROM bridge_kv_state WHERE state_key = ?')
      .get(key);
    if (!row) {
      return { state: 'ABSENT', reason: 'NO_RECORD' };
    }
    if (typeof row.state_json !== 'string' || !row.state_json.trim()) {
      return { state: 'UNKNOWN', reason: 'EMPTY_SWEEP_STATE_JSON' };
    }
    let parsed = null;
    try {
      parsed = JSON.parse(row.state_json);
    } catch (parseErr) {
      return { state: 'UNKNOWN', reason: `CORRUPT_SWEEP_JSON:${parseErr && parseErr.message ? parseErr.message : 'PARSE_ERROR'}` };
    }
    const submittedAt = Number(parsed && parsed.submittedAt);
    if (parsed && typeof parsed === 'object' && parsed.state === 'SUBMITTING') {
      if (!Number.isFinite(submittedAt) || submittedAt <= 0) {
        return { state: 'UNKNOWN', reason: 'INVALID_SWEEP_INTENT_TIMESTAMP' };
      }
      return {
        state: 'SUBMITTING',
        txHash: null,
        submittedAt: Math.floor(submittedAt),
      };
    }
    if (!parsed || typeof parsed !== 'object' || !isValidBscTxHash(parsed.txHash)) {
      return { state: 'UNKNOWN', reason: 'INVALID_SWEEP_TX_HASH' };
    }
    if (!Number.isFinite(submittedAt) || submittedAt <= 0) {
      return { state: 'UNKNOWN', reason: 'INVALID_SWEEP_TIMESTAMP' };
    }
    return {
      state: 'PRESENT',
      txHash: String(parsed.txHash).trim(),
      submittedAt: Math.floor(submittedAt),
    };
  } catch (err) {
    return {
      state: 'UNKNOWN',
      reason: `STORAGE_READ_ERROR:${err && err.message ? err.message : String(err)}`,
    };
  }
}

/**
 * Write pre-submission durable sweep intent BEFORE calling deployAndSweep*.
 * Survives process crash or ambiguous RPC errors between intent write and receipt/txHash persistence.
 */
function writePendingSweepIntent(networkEnv, siriusAddr, asset, submittedAt = Date.now(), customDb = null) {
  const ts = Math.floor(Number(submittedAt));
  if (!Number.isFinite(ts) || ts <= 0) {
    return { ok: false, error: 'INVALID_SWEEP_TIMESTAMP' };
  }
  try {
    const db = customDb || clobDb.getDb();
    const payload = JSON.stringify({ state: 'SUBMITTING', txHash: null, submittedAt: ts });
    const info = db.prepare(`
      INSERT INTO bridge_kv_state (state_key, state_json, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(state_key) DO UPDATE SET
        state_json = excluded.state_json,
        updated_at = excluded.updated_at
    `).run(pendingSweepCursorKey(networkEnv, siriusAddr, asset), payload, Date.now());
    if (!info || Number(info.changes) < 1) {
      return { ok: false, error: 'NO_ROWS_WRITTEN' };
    }
    return { ok: true, error: null };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
}

/**
 * Automatic conservative resolution of a no-txHash SUBMITTING sweep intent:
 *   1. Within graceMs: defer (do not race a just-broadcast tx).
 *   2. After graceMs, if forwarder balance == 0 (or < minDepositWei): sweep already landed -> CLEAR_DONE.
 *   3. After graceMs, if balance >= minDepositWei: query relayer pending vs latest nonce across all providers.
 *      - If every provider succeeds and pendingNonce === latestNonce -> CLEAR_AND_RETRY.
 *      - Otherwise (pendingNonce > latestNonce, missing relayer address, or RPC error) -> ALERT_AND_DEFER.
 */
async function reconcileUnresolvedSweepIntent({
  balanceWei,
  minDepositWei = 1n,
  submittedAtMs = 0,
  relayerAddress = null,
  providers = [],
  graceMs = BSC_TX_RECONCILE_GRACE_MS,
  nowMs = Date.now(),
} = {}) {
  const bal = BigInt(balanceWei ?? 0n);
  const minDep = BigInt(minDepositWei ?? 1n);
  const elapsedMs = submittedAtMs > 0 ? nowMs - Number(submittedAtMs) : 0;

  if (submittedAtMs <= 0 || elapsedMs < graceMs) {
    return {
      action: 'DEFER',
      reason: `SWEEP_INTENT_WITHIN_GRACE_WINDOW(elapsedMs=${Math.max(0, Math.round(elapsedMs))},graceMs=${graceMs})`,
    };
  }
  if (bal === 0n || bal < minDep) {
    return {
      action: 'CLEAR_DONE',
      reason: bal === 0n ? 'FORWARDER_BALANCE_ZERO_ALREADY_SWEPT' : 'FORWARDER_BELOW_MIN_DEPOSIT',
    };
  }

  const cleanRelayer = String(relayerAddress || '').trim();
  if (!ethers.isAddress(cleanRelayer)) {
    return { action: 'ALERT_AND_DEFER', reason: 'MISSING_RELAYER_ADDRESS_FOR_NONCE_CHECK' };
  }
  const activeProviders = (Array.isArray(providers) ? providers : []).filter(
    (p) => p && typeof p.getTransactionCount === 'function'
  );
  if (activeProviders.length === 0) {
    return { action: 'ALERT_AND_DEFER', reason: 'NO_PROVIDERS_SUPPORT_GET_TRANSACTION_COUNT' };
  }

  for (const p of activeProviders) {
    let latestNonce;
    let pendingNonce;
    try {
      [latestNonce, pendingNonce] = await Promise.all([
        p.getTransactionCount(cleanRelayer, 'latest'),
        p.getTransactionCount(cleanRelayer, 'pending'),
      ]);
    } catch (err) {
      return {
        action: 'ALERT_AND_DEFER',
        reason: `NONCE_QUERY_ERROR:${err && err.message ? err.message : String(err)}`,
      };
    }
    const latestN = Number(latestNonce);
    const pendingN = Number(pendingNonce);
    if (!Number.isInteger(latestN) || !Number.isInteger(pendingN) || latestN < 0 || pendingN < latestN) {
      return {
        action: 'ALERT_AND_DEFER',
        reason: `INVALID_RELAYER_NONCE_PAIR(latest=${latestNonce},pending=${pendingNonce})`,
      };
    }
    if (pendingN > latestN) {
      return {
        action: 'ALERT_AND_DEFER',
        reason: `RELAYER_TX_STILL_PENDING_IN_MEMPOOL(latest=${latestN},pending=${pendingN})`,
      };
    }
  }

  return {
    action: 'CLEAR_AND_RETRY',
    reason: 'RELAYER_PENDING_NONCE_EQUALS_LATEST_SAFE_TO_RETRY',
  };
}

/**
 * Verify durable SQLite sweep storage is writable BEFORE broadcasting a forwarder sweep tx
 * so we do not broadcast blind when SQLite is read-only, locked, or corrupt (RC166-R-01).
 */
function verifySweepStorageWritable(customDb = null) {
  try {
    const db = customDb || clobDb.getDb();
    const probeKey = '__pending_sweep_write_probe__';
    const tx = db.transaction(() => {
      db.prepare(`
        INSERT INTO bridge_kv_state (state_key, state_json, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(state_key) DO UPDATE SET
          state_json = excluded.state_json,
          updated_at = excluded.updated_at
      `).run(probeKey, '{"ok":true}', Date.now());
      db.prepare('DELETE FROM bridge_kv_state WHERE state_key = ?').run(probeKey);
    });
    tx();
    return { ok: true, error: null };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
}

function writePendingSweepRecord(networkEnv, siriusAddr, asset, txHash, submittedAt = Date.now(), customDb = null) {
  const cleanHash = String(txHash || '').trim();
  const ts = Math.floor(Number(submittedAt));
  if (!isValidBscTxHash(cleanHash)) {
    return { ok: false, error: 'INVALID_SWEEP_TX_HASH' };
  }
  if (!Number.isFinite(ts) || ts <= 0) {
    return { ok: false, error: 'INVALID_SWEEP_TIMESTAMP' };
  }
  try {
    const db = customDb || clobDb.getDb();
    const payload = JSON.stringify({ txHash: cleanHash, submittedAt: ts });
    const info = db.prepare(`
      INSERT INTO bridge_kv_state (state_key, state_json, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(state_key) DO UPDATE SET
        state_json = excluded.state_json,
        updated_at = excluded.updated_at
    `).run(pendingSweepCursorKey(networkEnv, siriusAddr, asset), payload, Date.now());
    if (!info || Number(info.changes) < 1) {
      return { ok: false, error: 'NO_ROWS_WRITTEN' };
    }
    return { ok: true, error: null };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
}

function clearPendingSweepRecord(networkEnv, siriusAddr, asset, customDb = null) {
  const key = pendingSweepCursorKey(networkEnv, siriusAddr, asset);
  sweepStorageInterlocks.delete(key);
  try {
    const db = customDb || clobDb.getDb();
    db.prepare('DELETE FROM bridge_kv_state WHERE state_key = ?').run(key);
    return { ok: true, error: null };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
}

function resetPendingForwarderSweepsForTests() {
  sweepStorageInterlocks.clear();
  lastLowGasCheckAt = 0;
}

/**
 * Build reconciliation provider list: always includes the active provider plus any distinct
 * configured BSC RPC fallback providers so multi-RPC disagreement or lag is caught conservatively.
 */
function buildBscReconcileProviders(cfg, primaryProvider, overrideReconcileProviders = null) {
  if (Array.isArray(overrideReconcileProviders) && overrideReconcileProviders.length > 0) {
    return overrideReconcileProviders.filter(Boolean);
  }
  const list = [];
  if (primaryProvider) list.push(primaryProvider);
  if (!overrideReconcileProviders && cfg && Array.isArray(cfg.bscRpcUrls) && cfg.bscRpcUrls.length > 1 && primaryProvider) {
    const primaryUrl = String(primaryProvider._getConnection ? primaryProvider._getConnection().url : '').trim();
    if (primaryUrl) {
      for (const u of cfg.bscRpcUrls) {
        if (String(u || '').trim() && String(u).trim() !== primaryUrl) {
          try {
            list.push(new ethers.JsonRpcProvider(u, cfg.bscChainId, { staticNetwork: true }));
          } catch (_) {}
        }
      }
    }
  }
  return list;
}

/**
 * rc-16.6 (RC165-R-01): Strictly conservative BSC transaction submission reconciler.
 * - NEVER conflates RPC/transport errors with null (absent) lookups!
 * - Any provider error or receipt disagreement -> state 'UNKNOWN' (preserve identity, defer retry, alert).
 * - Any provider seeing the tx in mempool -> state 'PENDING' (defer retry, zero wasted gas).
 * - Clean absent across ALL queried providers within grace window -> state 'UNKNOWN' (delayed visibility guard).
 * - Only confirmed status === 0 revert (with 0 errors) OR clean absent across ALL providers AFTER grace window
 *   authorizes safe re-submission ('REVERTED' / 'DROPPED').
 */
async function reconcileSubmittedBscTx({
  txHash,
  submittedAtMs = 0,
  providers = [],
  graceMs = BSC_TX_RECONCILE_GRACE_MS,
  nowMs = Date.now(),
} = {}) {
  if (!isValidBscTxHash(txHash)) {
    return { state: 'UNKNOWN', reason: 'INVALID_TX_HASH' };
  }
  const activeProviders = (Array.isArray(providers) ? providers : []).filter(
    (p) => p && typeof p.getTransactionReceipt === 'function'
  );
  if (activeProviders.length === 0) {
    return { state: 'UNKNOWN', reason: 'NO_RECONCILE_PROVIDERS' };
  }

  let confirmedReceipt = null;
  let revertedReceipt = null;
  let pendingCount = 0;
  let absentCount = 0;
  let errorCount = 0;
  const errors = [];

  for (const p of activeProviders) {
    let rec = null;
    try {
      rec = await p.getTransactionReceipt(txHash);
    } catch (err) {
      errorCount += 1;
      errors.push(`receipt:${err && err.message ? err.message : String(err)}`);
      continue;
    }
    if (rec) {
      if (Number(rec.status) === 1) {
        confirmedReceipt = rec;
      } else if (Number(rec.status) === 0) {
        revertedReceipt = rec;
      } else {
        errorCount += 1;
        errors.push(`receipt:unknown_status_${rec.status}`);
      }
      continue;
    }

    if (typeof p.getTransaction !== 'function') {
      errorCount += 1;
      errors.push('provider_missing_getTransaction');
      continue;
    }
    try {
      const pendingTx = await p.getTransaction(txHash);
      if (pendingTx) {
        pendingCount += 1;
      } else {
        absentCount += 1;
      }
    } catch (err) {
      errorCount += 1;
      errors.push(`tx:${err && err.message ? err.message : String(err)}`);
    }
  }

  if (confirmedReceipt && revertedReceipt) {
    return { state: 'UNKNOWN', reason: 'PROVIDER_RECEIPT_DISAGREEMENT', errors };
  }
  if (confirmedReceipt) {
    return { state: 'CONFIRMED', receipt: confirmedReceipt, txHash: confirmedReceipt.hash || txHash, reason: 'ONCHAIN_CONFIRMED' };
  }
  if (pendingCount > 0) {
    return { state: 'PENDING', reason: 'MEMPOOL_PENDING' };
  }
  if (revertedReceipt && errorCount === 0 && absentCount === 0) {
    return { state: 'REVERTED', receipt: revertedReceipt, reason: 'ONCHAIN_REVERTED' };
  }
  if (revertedReceipt && (errorCount > 0 || absentCount > 0)) {
    return { state: 'UNKNOWN', reason: 'PROVIDER_REVERT_DISAGREEMENT', errors };
  }
  if (errorCount > 0) {
    return { state: 'UNKNOWN', reason: `RPC_LOOKUP_ERROR(${errors[0] || 'unknown'})`, errors };
  }

  const ageMs = submittedAtMs > 0 ? Math.max(0, nowMs - submittedAtMs) : 0;
  if (submittedAtMs <= 0 || ageMs < graceMs) {
    return {
      state: 'UNKNOWN',
      reason: `ABSENT_WITHIN_GRACE_WINDOW(${ageMs}ms<${graceMs}ms)`,
    };
  }
  return {
    state: 'DROPPED',
    reason: `ABSENT_AFTER_GRACE_WINDOW(${ageMs}ms>=${graceMs}ms)`,
  };
}

const ERC20_BALANCE_ABI = ['function balanceOf(address account) external view returns (uint256)'];

let relayerTimer = null;
let tickInFlight = false;
const settlingDepositHashes = new Set();
const relayingWithdrawHashes = new Set();
const depositRetryState = new Map(); // bscTxHash -> { attempts, nextRetryAt, firstStuckAt }
const scanSkipStreaks = new Map(); // streakKey -> consecutive skip count (rc-10 Review R-3)
const STUCK_DEPOSIT_ALERT_MS = Math.max(1_000, Number(process.env.BRIDGE_STUCK_DEPOSIT_ALERT_MS) || 300_000);
// Short 5-minute Sirius Catapult deadline for bridge deposit deliveries:
// if a node silently drops an announced tx, after 6 minutes (deadline + 60s safety margin)
// the old tx is cryptographically unconfirmable forever, enabling safe zero-double-mint re-broadcast.
const SIRIUS_DEPOSIT_DEADLINE_MINUTES = Math.max(2, Math.min(60, Number(process.env.SIRIUS_DEPOSIT_DEADLINE_MINUTES) || 5));
const SIRIUS_DELIVERY_EXPIRED_RETRY_MS = Math.max(
  60_000,
  Number(process.env.SIRIUS_DELIVERY_EXPIRED_RETRY_MS) || (SIRIUS_DEPOSIT_DEADLINE_MINUTES + 1) * 60 * 1000
);

function makePreBroadcastError(message) {
  const err = new Error(message);
  err.preBroadcast = true;
  return err;
}

const relayerMetrics = {
  startedAt: null,
  lastTickAt: null,
  lastTickDurationMs: 0,
  ticksTotal: 0,
  forwardersSwept: 0,
  depositsSettled: 0,
  withdrawalsSigned: 0,
  withdrawalsRelayed: 0,
  selfClaimsReconciled: 0,
  lastError: null,
};

const FORWARDER_SWEEP_BATCH_SIZE = 50;

function getRelayerBscSigner(cfg, overrideProvider = null, overrideSigner = null, rpcIndex = 0) {
  if (overrideSigner) return overrideSigner;
  const rawPk = bridgeQuorum.readSecretEnv('BSC_BRIDGE_RELAYER_PK');
  if (!rawPk) return null;
  const pk = rawPk.startsWith('0x') ? rawPk : `0x${rawPk}`;
  const urls = Array.isArray(cfg.bscRpcUrls) ? cfg.bscRpcUrls : [];
  const rpcUrl = urls[rpcIndex] || urls[0];
  const provider =
    overrideProvider ||
    (rpcUrl
      ? new ethers.JsonRpcProvider(rpcUrl, cfg.bscChainId, { staticNetwork: true })
      : null);
  if (!provider) return null;
  return new ethers.Wallet(pk, provider);
}

async function resolveHealthyRelayerBscSigner(cfg, overrideProvider = null, overrideSigner = null) {
  if (overrideSigner || overrideProvider) {
    const signer = getRelayerBscSigner(cfg, overrideProvider, overrideSigner, 0);
    if (!signer) return { signer: null, provider: null, paused: false };
    const provider = overrideProvider || signer.provider;
    const vault = new ethers.Contract(cfg.vaultAddress, bridgeQuorum.BRIDGE_ABI.vaultAbi, provider);
    const paused = Boolean(await vault.paused());
    return { signer, provider, paused };
  }
  const urls = Array.isArray(cfg.bscRpcUrls) && cfg.bscRpcUrls.length > 0 ? cfg.bscRpcUrls : [''];
  let lastErr = null;
  for (let i = 0; i < urls.length; i += 1) {
    const signer = getRelayerBscSigner(cfg, null, null, i);
    if (!signer) return { signer: null, provider: null, paused: false };
    try {
      const vault = new ethers.Contract(cfg.vaultAddress, bridgeQuorum.BRIDGE_ABI.vaultAbi, signer.provider);
      const paused = Boolean(await vault.paused());
      return { signer, provider: signer.provider, paused };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('All BSC RPC endpoints failed for relayer signer');
}

/**
 * Worker 1: Auto-sweep keyless CREATE2 personal deposit addresses into SiriusBridgeVault.
 */
async function sweepWatchedForwarders({
  overrideConfig = null,
  overrideProvider = null,
  overrideSigner = null,
  overrideFactory = null,
  overrideUsdt = null,
  overrideReconcileProviders = null,
  waitTimeoutMs = BSC_TX_WAIT_TIMEOUT_MS,
  reconcileGraceMs = BSC_TX_RECONCILE_GRACE_MS,
  nowMs = Date.now(),
  customDb = null,
} = {}) {
  const cfg = overrideConfig || bridgeQuorum.getActiveBridgeConfig();
  const canSweepDeposits = cfg.isMainnet ? Boolean(cfg.ready) : Boolean(cfg.contractsDeployed);
  if (!canSweepDeposits || bridgeQuorum.getBridgeCircuitBreakerStatus().tripped) {
    return { swept: 0, checked: 0, deferredPending: 0, deferredUnknown: 0, skipped: true };
  }
  const { signer, provider, paused } = overrideFactory
    ? { signer: overrideSigner || { provider: overrideProvider }, provider: overrideProvider, paused: false }
    : await resolveHealthyRelayerBscSigner(cfg, overrideProvider, overrideSigner);
  if (!signer && !overrideFactory) {
    return { swept: 0, checked: 0, deferredPending: 0, deferredUnknown: 0, skipped: true, reason: 'no_relayer_signer' };
  }
  if (paused) {
    return { swept: 0, checked: 0, deferredPending: 0, deferredUnknown: 0, skipped: true, reason: 'vault_paused' };
  }

  const factory = overrideFactory || new ethers.Contract(cfg.factoryAddress, bridgeQuorum.BRIDGE_ABI.factoryAbi, signer);
  const usdt =
    overrideUsdt !== null
      ? overrideUsdt
      : ethers.isAddress(cfg.usdtContract)
      ? new ethers.Contract(cfg.usdtContract, ERC20_BALANCE_ABI, provider)
      : null;
  const reconcileProviders = buildBscReconcileProviders(cfg, provider, overrideReconcileProviders);
  let relayerAddress = signer && typeof signer.address === 'string' && ethers.isAddress(signer.address) ? signer.address : null;
  if (!relayerAddress && signer && typeof signer.getAddress === 'function') {
    try {
      const a = await signer.getAddress();
      if (ethers.isAddress(a)) relayerAddress = a;
    } catch (_) {}
  }

  const minBnbWei = cfg.tokens.BNB.minDepositAtomic * bridgeQuorum.BSC_TO_SIRIUS_SCALE;
  const minUsdtWei = cfg.tokens.USDT.minDepositAtomic * bridgeQuorum.BSC_TO_SIRIUS_SCALE;

  // Hunt #9 M-1 + Hunt #11 M-3: Sweep bounded 50-row round-robin slices (ordered by last_checked_at ASC across
  // the 500-row cap) so tickInFlight is never stalled by 1,000 sequential calls AND only mark forwarders checked
  // when BOTH balance RPC calls succeed without error!
  const watched = clobDb.listWatchedBridgeForwarders(cfg.networkEnv, FORWARDER_SWEEP_BATCH_SIZE, customDb);
  let swept = 0;
  let deferredPending = 0;
  let deferredUnknown = 0;
  let consecutiveRpcFailures = 0;
  const checkedAddrs = [];

  for (const row of watched) {
    const siriusAddr = row.sirius_address;
    const fwdAddr = row.forwarder_address;
    if (!ethers.isAddress(fwdAddr)) continue;
    let bnbCheckOk = false;
    let usdtCheckOk = !usdt;

    // 1. Check Native BNB balance on forwarder (reconciling durable pending sweep tx conservatively first!)
    try {
      const pendingBnbSweep = readPendingSweepRecord(cfg.networkEnv, siriusAddr, 'BNB', customDb);
      let skipBnbSweep = false;
      if (pendingBnbSweep.state === 'UNKNOWN') {
        deferredUnknown += 1;
        skipBnbSweep = true;
        bridgeAlerts
          .sendBridgeAlert(
            `BSC Forwarder Sweep Storage Uncertain (${cfg.networkEnv} BNB)`,
            `Forwarder ${siriusAddr.slice(0, 10)}... durable sweep record unreadable (${pendingBnbSweep.reason}). Deferring sweep to prevent duplicate gas spend.`,
            { key: `sweep_store_unk:BNB:${siriusAddr}`, cooldownMs: 300_000 }
          )
          .catch(() => {});
      } else if (pendingBnbSweep.state === 'PRESENT') {
        const recon = await reconcileSubmittedBscTx({
          txHash: pendingBnbSweep.txHash,
          submittedAtMs: pendingBnbSweep.submittedAt,
          providers: reconcileProviders,
          graceMs: reconcileGraceMs,
          nowMs,
        });
        if (recon.state === 'CONFIRMED') {
          const clr = clearPendingSweepRecord(cfg.networkEnv, siriusAddr, 'BNB', customDb);
          if (!clr.ok) {
            relayerMetrics.lastError = `clearPendingSweep(BNB): ${clr.error}`;
          }
          swept += 1;
          relayerMetrics.forwardersSwept += 1;
          clobDb.markForwarderSwept(siriusAddr, customDb);
          await bridgeQuorum
            .verifyAndIndexBscVaultDeposit(
              recon.txHash,
              cfg.isMainnet ? { overrideConfig: cfg, customDb } : { overrideProvider: provider, overrideConfig: cfg, customDb }
            )
            .catch(() => {});
          skipBnbSweep = true;
        } else if (recon.state === 'PENDING') {
          deferredPending += 1;
          skipBnbSweep = true;
        } else if (recon.state === 'UNKNOWN') {
          deferredUnknown += 1;
          skipBnbSweep = true;
          bridgeAlerts
            .sendBridgeAlert(
              `BSC Forwarder Sweep Reconciliation Uncertain (${cfg.networkEnv} BNB)`,
              `Forwarder ${siriusAddr.slice(0, 10)}... pending tx ${pendingBnbSweep.txHash}: ${recon.reason}. Preserving identity & deferring retry.`,
              { key: `sweep_unk:BNB:${pendingBnbSweep.txHash}`, cooldownMs: 300_000 }
            )
            .catch(() => {});
        } else {
          const clr = clearPendingSweepRecord(cfg.networkEnv, siriusAddr, 'BNB', customDb);
          if (!clr.ok) {
            deferredUnknown += 1;
            skipBnbSweep = true;
          }
        }
      }
      const bnbBal = BigInt(await provider.getBalance(fwdAddr));
      bnbCheckOk = true;
      consecutiveRpcFailures = 0;
      if (pendingBnbSweep.state === 'SUBMITTING') {
        const intentRes = await reconcileUnresolvedSweepIntent({
          balanceWei: bnbBal,
          minDepositWei: minBnbWei,
          submittedAtMs: pendingBnbSweep.submittedAt,
          relayerAddress,
          providers: reconcileProviders,
          graceMs: reconcileGraceMs,
          nowMs,
        });
        if (intentRes.action === 'CLEAR_DONE') {
          const clr = clearPendingSweepRecord(cfg.networkEnv, siriusAddr, 'BNB', customDb);
          if (!clr.ok) deferredUnknown += 1;
          skipBnbSweep = true;
        } else if (intentRes.action === 'CLEAR_AND_RETRY') {
          const clr = clearPendingSweepRecord(cfg.networkEnv, siriusAddr, 'BNB', customDb);
          if (!clr.ok) {
            deferredUnknown += 1;
            skipBnbSweep = true;
          }
        } else if (intentRes.action === 'DEFER') {
          deferredPending += 1;
          skipBnbSweep = true;
        } else {
          deferredUnknown += 1;
          skipBnbSweep = true;
          bridgeAlerts
            .sendBridgeAlert(
              `BSC Forwarder Sweep Intent Unresolved (${cfg.networkEnv} BNB)`,
              `Forwarder ${siriusAddr.slice(0, 10)}... has an unresolved SUBMITTING intent (${intentRes.reason}). Deferring sweep for operator verification.`,
              { key: `sweep_intent_unk:BNB:${siriusAddr}`, cooldownMs: 300_000 }
            )
            .catch(() => {});
        }
      }
      if (!skipBnbSweep && bnbBal >= minBnbWei) {
        const storageReady = verifySweepStorageWritable(customDb);
        if (!storageReady.ok) {
          deferredUnknown += 1;
          relayerMetrics.lastError = `sweepBNBStorage(${siriusAddr.slice(0, 8)}): ${storageReady.error}`;
          bridgeAlerts
            .sendBridgeAlert(
              `BSC Forwarder Sweep Storage Unavailable (${cfg.networkEnv} BNB)`,
              `Refusing to broadcast sweep for ${siriusAddr.slice(0, 10)}... because SQLite durable persistence failed health check: ${storageReady.error}`,
              { key: `sweep_store_ro:BNB:${siriusAddr}`, cooldownMs: 300_000 }
            )
            .catch(() => {});
        } else {
          const intentWr = writePendingSweepIntent(cfg.networkEnv, siriusAddr, 'BNB', nowMs, customDb);
          if (!intentWr.ok) {
            deferredUnknown += 1;
            relayerMetrics.lastError = `writePendingSweepIntent(BNB): ${intentWr.error}`;
            bridgeAlerts
              .sendBridgeAlert(
                `BSC Forwarder Sweep Storage Unavailable (${cfg.networkEnv} BNB)`,
                `Refusing to broadcast sweep for ${siriusAddr.slice(0, 10)}... because pre-submission intent could not be written: ${intentWr.error}`,
                { key: `sweep_intent_wr_err:BNB:${siriusAddr}`, cooldownMs: 300_000 }
              )
              .catch(() => {});
          } else {
            let tx = null;
            try {
              tx = await factory.deployAndSweepBNB(siriusAddr);
            } catch (broadcastErr) {
              if (isPreBroadcastSweepError(broadcastErr)) {
                clearPendingSweepRecord(cfg.networkEnv, siriusAddr, 'BNB', customDb);
              }
              throw broadcastErr;
            }
            let persistFailed = false;
            if (tx && isValidBscTxHash(tx.hash)) {
              const wr = writePendingSweepRecord(cfg.networkEnv, siriusAddr, 'BNB', tx.hash, nowMs, customDb);
              if (!wr.ok) {
                persistFailed = true;
                sweepStorageInterlocks.set(pendingSweepCursorKey(cfg.networkEnv, siriusAddr, 'BNB'), {
                  txHash: tx.hash,
                  error: wr.error,
                  latchedAt: nowMs,
                });
                deferredUnknown += 1;
                relayerMetrics.lastError = `writePendingSweep(BNB): ${wr.error}`;
                bridgeAlerts
                  .sendBridgeAlert(
                    `CRITICAL: BSC Sweep Persistence Failed (${cfg.networkEnv} BNB)`,
                    `Submitted sweep tx ${tx.hash} for ${siriusAddr} could not be persisted to SQLite (${wr.error})! Interlock latched.`,
                    { key: `sweep_wr_err:BNB:${tx.hash}`, cooldownMs: 300_000 }
                  )
                  .catch(() => {});
              }
            }
            const rec = await waitForBscTxReceipt(tx, waitTimeoutMs);
            if (rec && !persistFailed) clearPendingSweepRecord(cfg.networkEnv, siriusAddr, 'BNB', customDb);
            if (rec && rec.status === 1) {
              if (persistFailed) {
                const clr = clearPendingSweepRecord(cfg.networkEnv, siriusAddr, 'BNB', customDb);
                if (!clr.ok) {
                  sweepStorageInterlocks.set(pendingSweepCursorKey(cfg.networkEnv, siriusAddr, 'BNB'), {
                    txHash: rec.hash || (tx && tx.hash) || null,
                    error: clr.error,
                    latchedAt: nowMs,
                  });
                }
              }
              swept += 1;
              relayerMetrics.forwardersSwept += 1;
              clobDb.markForwarderSwept(siriusAddr, customDb);
              const idxRes = await bridgeQuorum
                .verifyAndIndexBscVaultDeposit(
                  rec.hash,
                  cfg.isMainnet ? { overrideConfig: cfg, customDb } : { overrideProvider: provider, overrideConfig: cfg, customDb }
                )
                .catch((err) => ({ ok: false, code: 'INDEX_EXCEPTION', error: err?.message || String(err) }));
              if (!idxRes || !idxRes.ok) {
                console.warn(
                  `[BridgeRelayer] ⚠️ Post-sweep BNB deposit index deferred (${rec.hash.slice(0, 14)}...): code=${idxRes?.code || 'UNKNOWN'}`
                );
              }
            }
          }
        }
      }
    } catch (err) {
      consecutiveRpcFailures += 1;
      relayerMetrics.lastError = `sweepBNB(${siriusAddr.slice(0, 8)}): ${err.message}`;
    }

    // 2. Check BEP-20 USDT balance on forwarder (reconciling durable pending sweep tx conservatively first!)
    if (usdt) {
      try {
        const pendingUsdtSweep = readPendingSweepRecord(cfg.networkEnv, siriusAddr, 'USDT', customDb);
        let skipUsdtSweep = false;
        if (pendingUsdtSweep.state === 'UNKNOWN') {
          deferredUnknown += 1;
          skipUsdtSweep = true;
          bridgeAlerts
            .sendBridgeAlert(
              `BSC Forwarder Sweep Storage Uncertain (${cfg.networkEnv} USDT)`,
              `Forwarder ${siriusAddr.slice(0, 10)}... durable sweep record unreadable (${pendingUsdtSweep.reason}). Deferring sweep to prevent duplicate gas spend.`,
              { key: `sweep_store_unk:USDT:${siriusAddr}`, cooldownMs: 300_000 }
            )
            .catch(() => {});
        } else if (pendingUsdtSweep.state === 'PRESENT') {
          const recon = await reconcileSubmittedBscTx({
            txHash: pendingUsdtSweep.txHash,
            submittedAtMs: pendingUsdtSweep.submittedAt,
            providers: reconcileProviders,
            graceMs: reconcileGraceMs,
            nowMs,
          });
          if (recon.state === 'CONFIRMED') {
            const clr = clearPendingSweepRecord(cfg.networkEnv, siriusAddr, 'USDT', customDb);
            if (!clr.ok) {
              relayerMetrics.lastError = `clearPendingSweep(USDT): ${clr.error}`;
            }
            swept += 1;
            relayerMetrics.forwardersSwept += 1;
            clobDb.markForwarderSwept(siriusAddr, customDb);
            await bridgeQuorum
              .verifyAndIndexBscVaultDeposit(
                recon.txHash,
                cfg.isMainnet ? { overrideConfig: cfg, customDb } : { overrideProvider: provider, overrideConfig: cfg, customDb }
              )
              .catch(() => {});
            skipUsdtSweep = true;
          } else if (recon.state === 'PENDING') {
            deferredPending += 1;
            skipUsdtSweep = true;
          } else if (recon.state === 'UNKNOWN') {
            deferredUnknown += 1;
            skipUsdtSweep = true;
            bridgeAlerts
              .sendBridgeAlert(
                `BSC Forwarder Sweep Reconciliation Uncertain (${cfg.networkEnv} USDT)`,
                `Forwarder ${siriusAddr.slice(0, 10)}... pending tx ${pendingUsdtSweep.txHash}: ${recon.reason}. Preserving identity & deferring retry.`,
                { key: `sweep_unk:USDT:${pendingUsdtSweep.txHash}`, cooldownMs: 300_000 }
              )
              .catch(() => {});
          } else {
            const clr = clearPendingSweepRecord(cfg.networkEnv, siriusAddr, 'USDT', customDb);
            if (!clr.ok) {
              deferredUnknown += 1;
              skipUsdtSweep = true;
            }
          }
        }
        const usdtBal = BigInt(await usdt.balanceOf(fwdAddr));
        usdtCheckOk = true;
        consecutiveRpcFailures = 0;
        if (pendingUsdtSweep.state === 'SUBMITTING') {
          const intentRes = await reconcileUnresolvedSweepIntent({
            balanceWei: usdtBal,
            minDepositWei: minUsdtWei,
            submittedAtMs: pendingUsdtSweep.submittedAt,
            relayerAddress,
            providers: reconcileProviders,
            graceMs: reconcileGraceMs,
            nowMs,
          });
          if (intentRes.action === 'CLEAR_DONE') {
            const clr = clearPendingSweepRecord(cfg.networkEnv, siriusAddr, 'USDT', customDb);
            if (!clr.ok) deferredUnknown += 1;
            skipUsdtSweep = true;
          } else if (intentRes.action === 'CLEAR_AND_RETRY') {
            const clr = clearPendingSweepRecord(cfg.networkEnv, siriusAddr, 'USDT', customDb);
            if (!clr.ok) {
              deferredUnknown += 1;
              skipUsdtSweep = true;
            }
          } else if (intentRes.action === 'DEFER') {
            deferredPending += 1;
            skipUsdtSweep = true;
          } else {
            deferredUnknown += 1;
            skipUsdtSweep = true;
            bridgeAlerts
              .sendBridgeAlert(
                `BSC Forwarder Sweep Intent Unresolved (${cfg.networkEnv} USDT)`,
                `Forwarder ${siriusAddr.slice(0, 10)}... has an unresolved SUBMITTING intent (${intentRes.reason}). Deferring sweep for operator verification.`,
                { key: `sweep_intent_unk:USDT:${siriusAddr}`, cooldownMs: 300_000 }
              )
              .catch(() => {});
          }
        }
        if (!skipUsdtSweep && usdtBal >= minUsdtWei) {
          const storageReady = verifySweepStorageWritable(customDb);
          if (!storageReady.ok) {
            deferredUnknown += 1;
            relayerMetrics.lastError = `sweepUSDTStorage(${siriusAddr.slice(0, 8)}): ${storageReady.error}`;
            bridgeAlerts
              .sendBridgeAlert(
                `BSC Forwarder Sweep Storage Unavailable (${cfg.networkEnv} USDT)`,
                `Refusing to broadcast sweep for ${siriusAddr.slice(0, 10)}... because SQLite durable persistence failed health check: ${storageReady.error}`,
                { key: `sweep_store_ro:USDT:${siriusAddr}`, cooldownMs: 300_000 }
              )
              .catch(() => {});
          } else {
            const intentWr = writePendingSweepIntent(cfg.networkEnv, siriusAddr, 'USDT', nowMs, customDb);
            if (!intentWr.ok) {
              deferredUnknown += 1;
              relayerMetrics.lastError = `writePendingSweepIntent(USDT): ${intentWr.error}`;
              bridgeAlerts
                .sendBridgeAlert(
                  `BSC Forwarder Sweep Storage Unavailable (${cfg.networkEnv} USDT)`,
                  `Refusing to broadcast sweep for ${siriusAddr.slice(0, 10)}... because pre-submission intent could not be written: ${intentWr.error}`,
                  { key: `sweep_intent_wr_err:USDT:${siriusAddr}`, cooldownMs: 300_000 }
                )
                .catch(() => {});
            } else {
              let tx = null;
              try {
                tx = await factory.deployAndSweepToken(siriusAddr, cfg.usdtContract);
              } catch (broadcastErr) {
                if (isPreBroadcastSweepError(broadcastErr)) {
                  clearPendingSweepRecord(cfg.networkEnv, siriusAddr, 'USDT', customDb);
                }
                throw broadcastErr;
              }
              let persistFailed = false;
              if (tx && isValidBscTxHash(tx.hash)) {
                const wr = writePendingSweepRecord(cfg.networkEnv, siriusAddr, 'USDT', tx.hash, nowMs, customDb);
                if (!wr.ok) {
                  persistFailed = true;
                  sweepStorageInterlocks.set(pendingSweepCursorKey(cfg.networkEnv, siriusAddr, 'USDT'), {
                    txHash: tx.hash,
                    error: wr.error,
                    latchedAt: nowMs,
                  });
                  deferredUnknown += 1;
                  relayerMetrics.lastError = `writePendingSweep(USDT): ${wr.error}`;
                  bridgeAlerts
                    .sendBridgeAlert(
                      `CRITICAL: BSC Sweep Persistence Failed (${cfg.networkEnv} USDT)`,
                      `Submitted sweep tx ${tx.hash} for ${siriusAddr} could not be persisted to SQLite (${wr.error})! Interlock latched.`,
                      { key: `sweep_wr_err:USDT:${tx.hash}`, cooldownMs: 300_000 }
                    )
                    .catch(() => {});
                }
              }
              const rec = await waitForBscTxReceipt(tx, waitTimeoutMs);
              if (rec && !persistFailed) clearPendingSweepRecord(cfg.networkEnv, siriusAddr, 'USDT', customDb);
              if (rec && rec.status === 1) {
                if (persistFailed) {
                  const clr = clearPendingSweepRecord(cfg.networkEnv, siriusAddr, 'USDT', customDb);
                  if (!clr.ok) {
                    sweepStorageInterlocks.set(pendingSweepCursorKey(cfg.networkEnv, siriusAddr, 'USDT'), {
                      txHash: rec.hash || (tx && tx.hash) || null,
                      error: clr.error,
                      latchedAt: nowMs,
                    });
                  }
                }
                swept += 1;
                relayerMetrics.forwardersSwept += 1;
                clobDb.markForwarderSwept(siriusAddr, customDb);
                // rc-10 (Hunt #20 B-1 / Hunt #21 M-2): Mirror BNB branch — never collapse Mainnet multi-RPC consensus to 1 provider!
                const idxRes = await bridgeQuorum
                  .verifyAndIndexBscVaultDeposit(
                    rec.hash,
                    cfg.isMainnet ? { overrideConfig: cfg, customDb } : { overrideProvider: provider, overrideConfig: cfg, customDb }
                  )
                  .catch((err) => ({ ok: false, code: 'INDEX_EXCEPTION', error: err?.message || String(err) }));
                if (!idxRes || !idxRes.ok) {
                  console.warn(
                    `[BridgeRelayer] ⚠️ Post-sweep USDT deposit index deferred (${rec.hash.slice(0, 14)}...): code=${idxRes?.code || 'UNKNOWN'}`
                  );
                }
              }
            }
          }
        }
      } catch (err) {
        consecutiveRpcFailures += 1;
        relayerMetrics.lastError = `sweepToken(${siriusAddr.slice(0, 8)}): ${err.message}`;
      }
    }

    if (bnbCheckOk && usdtCheckOk) {
      checkedAddrs.push(siriusAddr);
    } else if (consecutiveRpcFailures >= 3) {
      // Abort remainder of batch early on BSC RPC rate-limit/outage so Workers 2-4 are not delayed
      break;
    }
  }

  if (checkedAddrs.length > 0 && typeof clobDb.touchWatchedForwardersChecked === 'function') {
    try {
      clobDb.touchWatchedForwardersChecked(checkedAddrs, customDb);
    } catch (err) {
      relayerMetrics.lastError = `touchWatchedForwardersChecked: ${err && err.message ? err.message : String(err)}`;
    }
  }
  return { swept, checked: checkedAddrs.length, attempted: watched.length, deferredPending, deferredUnknown, skipped: false };
}

/**
 * Verify on Sirius L1 that the Mainnet hot-float wallet is NOT the mosaic creator/mint owner.
 * Prevents accidental operator misconfiguration where a cold mint key is placed on the hot server.
 */
async function assertHotFloatNotMosaicOwner(mosaicIdHex, hotFloatPublicKey, overrideMosaicResp = null) {
  const cleanId = String(mosaicIdHex || '').replace(/^0x/i, '').trim().toUpperCase();
  const cleanPk = String(hotFloatPublicKey || '').trim().toUpperCase();
  const cacheKey = `${cleanId}:${cleanPk}`;
  if (!overrideMosaicResp && verifiedHotFloatNonOwner.has(cacheKey)) return true;

  const resp =
    overrideMosaicResp ||
    (await l1Client.withNodeFailover(async (_, nodeUrl) => {
      return await l1Client.fetchJson(`${nodeUrl}/mosaic/${cleanId}`, 5000);
    }));
  const mosaicOwnerPk = String(resp?.mosaic?.owner || '').trim().toUpperCase();
  if (!mosaicOwnerPk) {
    throw new Error(`Unable to verify mosaic owner for ${cleanId} on Sirius L1 (fail-closed)`);
  }
  if (mosaicOwnerPk === cleanPk) {
    throw new Error(
      `SECURITY REFUSAL: SIRIUS_BRIDGE_HOT_FLOAT_PK matches mosaic ${cleanId} minting owner! Keep minting authority on your offline cold wallet and use a separate capped hot-float wallet on the server.`
    );
  }
  if (!overrideMosaicResp) verifiedHotFloatNonOwner.add(cacheKey);
  return true;
}

function getSiriusDeliveryAccount(cfg) {
  const hotFloatPk = bridgeQuorum.readSecretEnv('SIRIUS_BRIDGE_HOT_FLOAT_PK');
  if (hotFloatPk) {
    return sdk.Account.createFromPrivateKey(hotFloatPk, cfg.siriusNetworkType, 1);
  }
  if (cfg.isMainnet) {
    throw new Error(
      'FAIL-CLOSED ON MAINNET: set SIRIUS_BRIDGE_HOT_FLOAT_PK to a separate capped hot-float wallet (never your cold mosaic minting key)'
    );
  }
  const treasury = l1Client.getOrInitTreasuryAccount();
  if (!treasury) {
    throw new Error('Testnet treasury account unavailable for Sirius deposit delivery');
  }
  return treasury;
}

/**
 * Default Sirius L1 deposit settlement dispatcher.
 * - Testnet: uses SIRIUS_BRIDGE_HOT_FLOAT_PK or Testnet treasury account.
 * - Mainnet: uses a strictly separate capped hot-float account (SIRIUS_BRIDGE_HOT_FLOAT_PK)
 *   verified NOT to be the mosaic creator/minter (zero infinite-mint risk on server compromise).
 */
async function defaultDeliverSiriusDeposit({
  cfg,
  transfer,
  overrideBroadcastFn = null,
  overrideMosaicResp = null,
  overrideFetchAccountFn = null,
  customDb = null,
}) {
  let deliveryAccount;
  try {
    deliveryAccount = getSiriusDeliveryAccount(cfg);
  } catch (err) {
    err.preBroadcast = true;
    throw err;
  }
  const tok = cfg.tokens[String(transfer.token || '').toUpperCase()];
  if (!tok) throw makePreBroadcastError(`Unsupported token ${transfer.token}`);

  const destCheck = bridgeQuorum.validateSiriusAddress(transfer.dest_address, cfg.siriusNetworkType);
  if (!destCheck.valid) {
    throw makePreBroadcastError(`Invalid Sirius delivery address for ${cfg.networkEnv}: ${destCheck.error}`);
  }

  if (cfg.isMainnet) {
    try {
      await assertHotFloatNotMosaicOwner(tok.siriusMosaicId, deliveryAccount.publicKey, overrideMosaicResp);
    } catch (err) {
      err.preBroadcast = true;
      throw err;
    }
  }

  const rawAmountAtomic = String(transfer.amount_atomic || '').trim();
  if (!/^\d+$/.test(rawAmountAtomic)) {
    throw makePreBroadcastError(`Invalid transfer.amount_atomic for deposit delivery: ${rawAmountAtomic}`);
  }
  const amountAtomic = BigInt(rawAmountAtomic);
  if (amountAtomic <= 0n) {
    throw makePreBroadcastError(`Non-positive transfer.amount_atomic for deposit delivery: ${rawAmountAtomic}`);
  }
  // Exact BigInt SQL aggregate scoped by networkEnv (NO 200-row pagination cap).
  // rc-9 (Hunt #19 M-1 / Review H-1): Hard-stop Sirius delivery if off-chain net outstanding exceeds
  // configured maxTotalDepositAtomic so a drifted or forged log can never drain hot-float beyond cap.
  if (tok.maxTotalDepositAtomic && tok.maxTotalDepositAtomic > 0n && typeof clobDb.getBridgeNetOutstandingAtomic === 'function') {
    const netOutstanding = clobDb.getBridgeNetOutstandingAtomic(
      {
        token: tok.symbol,
        networkEnv: cfg.networkEnv,
        excludeTransferId: transfer.transfer_id,
      },
      customDb
    );
    if (netOutstanding + amountAtomic > tok.maxTotalDepositAtomic) {
      const msg = `Off-chain net outstanding exceeds configured cap for ${tok.symbol}: projected=${(netOutstanding + amountAtomic).toString()} > cap=${tok.maxTotalDepositAtomic.toString()} (halted delivery for tx=${transfer.source_tx_hash})`;
      console.error(`[BridgeRelayer] 🚨 ${msg}`);
      bridgeAlerts
        .sendBridgeAlert(`DEPOSIT CAP EXCEEDED — DELIVERY HALTED (${cfg.networkEnv})`, msg, { key: `depcap:${tok.symbol}`, cooldownMs: 120_000 })
        .catch(() => {});
      throw makePreBroadcastError(`DEPOSIT_CAP_EXCEEDED: ${msg}`);
    }
  }
  const memo = `BRIDGE:IN:${transfer.transfer_id}:${String(transfer.source_tx_hash).slice(0, 14)}`;
  const broadcastFn = overrideBroadcastFn || l1Client.broadcastVaultTransfer;

  // rc-11: Bundle best-effort Welcome XPX Gas Drip (default 5 XPX) for new Sirius wallets (< 2 XPX)
  // Skip live RPC check when running mocked offline broadcast tests unless overrideFetchAccountFn is supplied.
  let welcomeGasXpxAtomic = 0n;
  if (!overrideBroadcastFn || overrideFetchAccountFn) {
    welcomeGasXpxAtomic = await resolveWelcomeGasDripAtomic({
      recipientAddress: transfer.dest_address,
      deliveryAddress: deliveryAccount.address.plain(),
      tokenMosaicId: tok.siriusMosaicId,
      overrideFetchAccountFn,
    });
  }
  const extraMosaics =
    welcomeGasXpxAtomic > 0n
      ? [{ mosaicIdHex: siriusConfig.XPX_MOSAIC_ID, amountAtomic: welcomeGasXpxAtomic }]
      : [];

  const res = await broadcastFn(
    deliveryAccount,
    transfer.dest_address,
    tok.siriusMosaicId,
    amountAtomic,
    memo,
    {
      deadlineMinutes: SIRIUS_DEPOSIT_DEADLINE_MINUTES,
      extraMosaics,
      // Hunt #7 H-1 + Hunt #11 H-2: Write deterministically pre-signed txHash & deadline (+60s clock-skew margin)
      // to SQLite BEFORE PUT /transactions, and FAIL CLOSED (preBroadcast = true) if the SQLite update fails!
      onBeforeBroadcast: ({ txHash, broadcastAt, deadlineMs }) => {
        if (typeof clobDb.recordSiriusDeliveryAttempt === 'function') {
          const safeDeadlineWithMargin = Number(deadlineMs || (broadcastAt + 5 * 60_000)) + 60_000;
          const ok = clobDb.recordSiriusDeliveryAttempt(
            {
              transferId: transfer.transfer_id,
              destTxHash: txHash,
              broadcastAttemptedAt: broadcastAt,
              deadlineAt: safeDeadlineWithMargin,
            },
            customDb
          );
          if (!ok) {
            const err = new Error(`Failed to persist pre-broadcast Sirius txHash marker for ${transfer.transfer_id}`);
            err.preBroadcast = true;
            throw err;
          }
        }
      },
    }
  );
  if (!res || !res.txHash) {
    throw new Error('Sirius node did not return txHash for deposit delivery');
  }
  if (welcomeGasXpxAtomic > 0n) {
    console.log(
      `[BridgeRelayer] ⛽ Bundled ${Number(welcomeGasXpxAtomic) / 1e6} XPX welcome gas drip for new wallet ${bridgeAlerts.maskAddressForAlert(transfer.dest_address)}`
    );
  }

  return {
    siriusTxHash: String(res.txHash).toUpperCase(),
    confirmed: res.acceptedGroup === 'confirmed',
    welcomeGasXpxAtomic: welcomeGasXpxAtomic.toString(),
  };
}

/**
 * On-chain Sirius L1 idempotency lookup: checks whether a deposit with deterministic memo
 * `BRIDGE:IN:<transferId>` was already delivered to `destAddress` by our bridge delivery account
 * with the exact mosaicId and >= expectedAmountAtomic (blocks 0-mosaic memo-spoofing griefing).
 */
async function findSiriusDepositInGroup(
  group,
  destAddress,
  transferId,
  { expectedSenderPubKey = null, expectedMosaicId = null, expectedAmountAtomic = null } = {}
) {
  const cleanAddr = String(destAddress || '').replace(/[- ]/g, '').trim().toUpperCase();
  const needle = `BRIDGE:IN:${transferId}`;
  const reqSender = expectedSenderPubKey ? String(expectedSenderPubKey).trim().toUpperCase() : null;
  const reqMosaic = expectedMosaicId ? String(expectedMosaicId).replace(/^0x/i, '').trim().toUpperCase() : null;
  const reqAmount = expectedAmountAtomic !== null && expectedAmountAtomic !== undefined ? BigInt(expectedAmountAtomic) : null;
  if (!cleanAddr || !transferId) return null;
  try {
    const resp = await l1Client.withNodeFailover(async (_, nodeUrl) => {
      return await l1Client.fetchJson(
        `${nodeUrl}/transactions/${group}?recipientAddress=${cleanAddr}&type[]=16724&pageSize=50&order=desc`,
        5000
      );
    });
    const rows = Array.isArray(resp) ? resp : Array.isArray(resp?.data) ? resp.data : [];
    for (const row of rows) {
      const tx = row && row.transaction;
      const meta = row && row.meta;
      if (!tx || !meta || Number(tx.type) !== 16724) continue;
      if (reqSender) {
        const txSigner = String(tx.signer || '').trim().toUpperCase();
        if (txSigner !== reqSender) continue;
      }
      const hex = String(tx.message?.payload || '');
      const text = /^[0-9a-fA-F]+$/.test(hex) && hex.length % 2 === 0
        ? Buffer.from(hex, 'hex').toString('utf8')
        : hex;
      // Exact delimiter match so `IN:97:1602f94c:1` NEVER prefix-matches `IN:97:1602f94c:10`
      if (text !== needle && !text.startsWith(`${needle}:`)) continue;

      if (reqMosaic && reqAmount !== null) {
        let matchedAmt = 0n;
        for (const m of tx.mosaics || []) {
          const idHex = Array.isArray(m.id)
            ? (((m.id[1] >>> 0).toString(16).padStart(8, '0')) + ((m.id[0] >>> 0).toString(16).padStart(8, '0'))).toUpperCase()
            : String(m.id || '').replace(/^0x/i, '').toUpperCase();
          if (idHex !== reqMosaic) continue;
          const amtBi = Array.isArray(m.amount)
            ? (BigInt(m.amount[1] >>> 0) << 32n) | BigInt(m.amount[0] >>> 0)
            : BigInt(m.amount || 0);
          if (amtBi > 0n) matchedAmt += amtBi;
        }
        if (matchedAmt < reqAmount) continue;
      }

      const h = String(meta.hash || '').trim().toUpperCase();
      if (/^[0-9A-F]{64}$/.test(h)) return h;
    }
  } catch (_) {}
  return null;
}

async function findExistingSiriusDepositDelivery(destAddress, transferId, opts = {}) {
  return await findSiriusDepositInGroup('confirmed', destAddress, transferId, opts);
}

async function findUnconfirmedSiriusDepositDelivery(destAddress, transferId, opts = {}) {
  return await findSiriusDepositInGroup('unconfirmed', destAddress, transferId, opts);
}

/**
 * Compute the highest BSC block safe to settle:
 *   min(latestBlock - minConfirmations + 1, finalizedBlockNumber)
 * Falls back cleanly to `latestBlock - minConfirmations + 1` if the RPC provider does not support
 * the `'finalized'` block tag (e.g., some public test endpoints or mock providers).
 */
async function resolveSafeFinalizedBscBlock(provider, latestBlock, minConfirmations) {
  if (!Number.isInteger(minConfirmations) || minConfirmations < 1 || minConfirmations >= Number.MAX_SAFE_INTEGER) {
    throw new Error(`Invalid minConfirmations (${String(minConfirmations)}) for BSC finality window`);
  }
  const confSafe = latestBlock - minConfirmations + 1;
  if (confSafe < 0) return confSafe;
  if (provider && typeof provider.getBlock === 'function') {
    try {
      const finBlk = await provider.getBlock('finalized');
      const finNum = Number(finBlk?.number);
      if (Number.isInteger(finNum) && finNum >= 0 && finNum <= latestBlock) {
        return Math.min(confSafe, finNum);
      }
    } catch (_) {
      // Graceful fallback when an RPC node does not implement the 'finalized' tag
    }
  }
  return confSafe;
}

/**
 * Worker 2: Scan finalized BSC SiriusBridgeVault Deposited(...) events and settle onto Sirius L1.
 * Crash-safe two-phase settlement: transitions to QUORUM_SIGNED before Sirius broadcast and
 * reconciles against on-chain Sirius incoming transfers on crash-recovery to eliminate double-mint.
 * rc-9 (Hunt #19 M-1 / Review H-1): On Mainnet, requires multi-RPC agreement (>= 2 BSC RPCs)
 * for both finalized block height and individual Deposited receipt verification.
 */
async function scanAndSettleBscDeposits({
  overrideConfig = null,
  overrideProvider = null,
  overrideProviders = null,
  overrideDeliverSiriusFn = null,
  overrideFindExistingDeliveryFn = null,
  overrideFindUnconfirmedDeliveryFn = null,
  overrideCheckSiriusTxFn = null,
  overrideVerifySiriusTipFreshnessFn = null,
  overrideExpiredRetryMs = null,
  customDb = null,
} = {}) {
  const cfg = overrideConfig || bridgeQuorum.getActiveBridgeConfig();
  const canIndexDeposits = cfg.isMainnet ? Boolean(cfg.ready) : Boolean(cfg.contractsDeployed);
  if (!canIndexDeposits || bridgeQuorum.getBridgeCircuitBreakerStatus(cfg.networkEnv, customDb).tripped) {
    return { scannedBlocks: 0, settled: 0, skipped: true };
  }

  let provider = overrideProvider || null;
  let latestBlock = null;
  let fromBlock = 0;
  let toBlock = 0;
  let events = [];

  const requiredBscAgreement = cfg.isMainnet ? Math.max(2, Number(cfg.minBscRpcAgreement) || 2) : 1;
  const candidateProviders = Array.isArray(overrideProviders)
    ? overrideProviders.filter(Boolean)
    : overrideProvider
      ? [overrideProvider]
      : (cfg.bscRpcUrls || []).map((u) => new ethers.JsonRpcProvider(u, cfg.bscChainId, { staticNetwork: true }));
  if (candidateProviders.length < requiredBscAgreement) {
    // rc-11 (Hunt #22 M-1): Positional sendBridgeAlert(title, message, opts) with 15m cooldown
    bridgeAlerts
      .sendBridgeAlert(
        `CRITICAL: BSC Deposit Scan Stalled (${cfg.networkEnv})`,
        `Deposit scan skipped: only ${candidateProviders.length}/${requiredBscAgreement} ` +
          `distinct BSC RPC provider(s) configured/available.`,
        { key: `bsc_rpc_agreement_skip:${cfg.networkEnv}`, cooldownMs: 15 * 60 * 1000 }
      )
      .catch(() => {});
    return { scannedBlocks: 0, settled: 0, skipped: true, reason: 'INSUFFICIENT_BSC_RPC_AGREEMENT' };
  }
  scanSkipStreaks.set(`bsc_rpc_skip:${cfg.networkEnv}`, 0);

  const cursorKey = `bsc_deposits:${cfg.networkEnv}:${cfg.vaultAddress.toLowerCase()}`;
  const savedCursor = clobDb.getBridgeCursor(cursorKey, customDb);

  if (requiredBscAgreement === 1) {
    let scanErr = null;
    for (const cand of candidateProviders) {
      try {
        const lb = Number(await cand.getBlockNumber());
        const safeLatest = await resolveSafeFinalizedBscBlock(cand, lb, cfg.minBscConfirmations);
        if (safeLatest < 0) return { scannedBlocks: 0, settled: 0, skipped: false };

        let fb;
        if (savedCursor === null) {
          fb = Math.max(0, safeLatest - Math.min(200, MAX_BSC_LOG_SPAN));
        } else if (safeLatest < savedCursor - BSC_REORG_LOOKBACK) {
          console.warn(`[BridgeRelayer] ⚠️ safeLatest (${safeLatest}) < savedCursor (${savedCursor}) - ${BSC_REORG_LOOKBACK}; rescanning from ${Math.max(0, safeLatest - Math.min(200, MAX_BSC_LOG_SPAN))}`);
          fb = Math.max(0, safeLatest - Math.min(200, MAX_BSC_LOG_SPAN));
        } else {
          fb = Math.max(0, savedCursor - BSC_REORG_LOOKBACK);
        }
        const tb = Math.min(safeLatest, fb + MAX_BSC_LOG_SPAN);
        if (tb < fb) {
          provider = cand;
          latestBlock = lb;
          fromBlock = fb;
          toBlock = tb;
          events = [];
          scanErr = null;
          break;
        }

        const vault = new ethers.Contract(cfg.vaultAddress, bridgeQuorum.BRIDGE_ABI.vaultAbi, cand);
        const evs = await vault.queryFilter(vault.filters.Deposited(), fb, tb);
        provider = cand;
        latestBlock = lb;
        fromBlock = fb;
        toBlock = tb;
        events = evs;
        scanErr = null;
        break;
      } catch (err) {
        scanErr = err;
      }
    }
    if (scanErr && !provider) {
      throw scanErr;
    }
  } else {
    // Mainnet multi-RPC deposit scan: require >= requiredBscAgreement healthy providers,
    // use conservative minimum safeLatest across them, and union candidate txHashes for multi-RPC verification.
    const heightResults = await Promise.allSettled(
      candidateProviders.map(async (cand) => {
        const lb = Number(await cand.getBlockNumber());
        const sl = await resolveSafeFinalizedBscBlock(cand, lb, cfg.minBscConfirmations);
        return { cand, lb, sl };
      })
    );
    const healthyHeights = heightResults
      .filter((r) => r.status === 'fulfilled' && Number.isInteger(r.value.sl))
      .map((r) => r.value);
    if (healthyHeights.length < requiredBscAgreement) {
      const msg = `INSUFFICIENT_BSC_RPC_AGREEMENT: Only ${healthyHeights.length}/${requiredBscAgreement} BSC RPC endpoints returned valid finalized height`;
      // rc-11 (Hunt #22 M-1): Never fail silently on a 1-of-2 Mainnet BSC RPC outage — fire deduped CRITICAL Telegram alert!
      bridgeAlerts
        .sendBridgeAlert(
          `CRITICAL: BSC Deposit Scan Stalled (${cfg.networkEnv})`,
          `${msg}. User deposits cannot settle until >= ${requiredBscAgreement} independent BSC RPCs respond.`,
          { key: `bsc_rpc_agreement_outage:${cfg.networkEnv}`, cooldownMs: 15 * 60 * 1000 }
        )
        .catch(() => {});
      throw new Error(msg);
    }
    const safeLatest = healthyHeights.reduce((min, x) => Math.min(min, x.sl), healthyHeights[0].sl);
    latestBlock = healthyHeights.reduce((min, x) => Math.min(min, x.lb), healthyHeights[0].lb);
    if (safeLatest < 0) return { scannedBlocks: 0, settled: 0, skipped: false };

    let fb;
    if (savedCursor === null) {
      fb = Math.max(0, safeLatest - Math.min(200, MAX_BSC_LOG_SPAN));
    } else if (safeLatest < savedCursor - BSC_REORG_LOOKBACK) {
      console.warn(`[BridgeRelayer] ⚠️ safeLatest (${safeLatest}) < savedCursor (${savedCursor}) - ${BSC_REORG_LOOKBACK}; rescanning from ${Math.max(0, safeLatest - Math.min(200, MAX_BSC_LOG_SPAN))}`);
      fb = Math.max(0, safeLatest - Math.min(200, MAX_BSC_LOG_SPAN));
    } else {
      fb = Math.max(0, savedCursor - BSC_REORG_LOOKBACK);
    }
    const tb = Math.min(safeLatest, fb + MAX_BSC_LOG_SPAN);
    fromBlock = fb;
    toBlock = tb;
    if (tb >= fb) {
      const scanResults = await Promise.allSettled(
        healthyHeights.map(async ({ cand }) => {
          const vault = new ethers.Contract(cfg.vaultAddress, bridgeQuorum.BRIDGE_ABI.vaultAbi, cand);
          return await vault.queryFilter(vault.filters.Deposited(), fb, tb);
        })
      );
      const okScans = scanResults.filter((r) => r.status === 'fulfilled');
      if (okScans.length < requiredBscAgreement) {
        const msg = `INSUFFICIENT_BSC_RPC_AGREEMENT: Only ${okScans.length}/${requiredBscAgreement} BSC RPC endpoints completed Deposited log scan`;
        // rc-11 (Hunt #22 M-1): Alert operators immediately (15m dedupe) when Mainnet BSC log scan consensus is lost!
        bridgeAlerts
          .sendBridgeAlert(
            `CRITICAL: BSC Deposit Scan Stalled (${cfg.networkEnv})`,
            `${msg}. User deposits cannot settle until >= ${requiredBscAgreement} independent BSC RPCs respond.`,
            { key: `bsc_rpc_agreement_outage:${cfg.networkEnv}`, cooldownMs: 15 * 60 * 1000 }
          )
          .catch(() => {});
        throw new Error(msg);
      }
      events = okScans.flatMap((r) => r.value || []);
    } else {
      events = [];
    }
    provider = healthyHeights[0].cand;
  }

  // Also include any pending/indexed BSC_TO_SIRIUS deposits already in SQLite (e.g. from /deposit/verify or Worker 1 sweeps)
  const txHashSet = new Set();
  for (const ev of events) {
    const h = String(ev.transactionHash || '').toLowerCase();
    if (h) txHashSet.add(h);
  }
  for (const st of ['DETECTED', 'CONFIRMING', 'QUORUM_SIGNED']) {
    const rows = clobDb.listBridgeTransfersByStatus(
      { direction: 'BSC_TO_SIRIUS', status: st, networkEnv: cfg.networkEnv, limit: 25 },
      customDb
    );
    for (const r of rows) {
      const h = String(r.source_tx_hash || '').toLowerCase();
      if (h) txHashSet.add(h);
    }
  }

  const deliverFn = overrideDeliverSiriusFn || defaultDeliverSiriusDeposit;
  const findExistingFn = overrideFindExistingDeliveryFn || findExistingSiriusDepositDelivery;
  const findUnconfirmedFn =
    overrideFindUnconfirmedDeliveryFn ||
    (overrideFindExistingDeliveryFn ? async () => null : findUnconfirmedSiriusDepositDelivery);
  const checkSiriusTxFn = overrideCheckSiriusTxFn || l1Client.checkSiriusTxStatus;
  const expiredRetryMs =
    overrideExpiredRetryMs !== null && overrideExpiredRetryMs !== undefined
      ? Math.max(0, Number(overrideExpiredRetryMs))
      : SIRIUS_DELIVERY_EXPIRED_RETRY_MS;
  const requireOnChainConfirm = !overrideDeliverSiriusFn || Boolean(overrideCheckSiriusTxFn);
  let settled = 0;
  let allEventsIndexed = true;
  const retryBaseMs = Number.isFinite(Number(process.env.BRIDGE_DEPOSIT_RETRY_BASE_MS))
    ? Math.max(0, Number(process.env.BRIDGE_DEPOSIT_RETRY_BASE_MS))
    : 5_000;

  const markDepositCompletedAndAlert = (existingRow, bscTxHash, siriusTxHash, confirmations) => {
    const cleanSirHash = String(siriusTxHash).toUpperCase();
    clobDb.upsertBridgeTransfer(
      {
        transferId: existingRow.transfer_id,
        direction: 'BSC_TO_SIRIUS',
        networkEnv: cfg.networkEnv,
        token: existingRow.token,
        amountAtomic: existingRow.amount_atomic,
        amountWei: existingRow.amount_wei,
        feeWei: '0',
        netPayoutWei: existingRow.amount_wei,
        sourceTxHash: bscTxHash,
        sourceBlock: existingRow.source_block,
        confirmations,
        sourceAddress: existingRow.source_address,
        destAddress: existingRow.dest_address,
        destTxHash: cleanSirHash,
        status: 'COMPLETED',
      },
      customDb
    );
    depositRetryState.delete(existingRow.transfer_id);
    settled += 1;
    relayerMetrics.depositsSettled += 1;
    const tokSym = String(existingRow.token || '').toUpperCase();
    const amtFloat = (Number(existingRow.amount_atomic || 0) / 1e6).toFixed(tokSym === 'BNB' ? 4 : 2);
    bridgeAlerts
      .sendBridgeAlert(
        `Deposit Settled (${cfg.networkEnv})`,
        `+${amtFloat} ${tokSym} -> ${bridgeAlerts.maskAddressForAlert(existingRow.dest_address)}\nTransfer: ${existingRow.transfer_id}\nSirius Tx: ${cleanSirHash}`,
        { key: `dep:${existingRow.transfer_id}`, cooldownMs: 300_000 }
      )
      .catch(() => {});
  };

  for (const bscTxHash of txHashSet) {
    if (!bscTxHash) continue;
    let verified;
    try {
      verified = await bridgeQuorum.verifyAndIndexBscVaultDeposit(bscTxHash, {
        overrideProviders: requiredBscAgreement > 1 ? candidateProviders : null,
        overrideProvider: requiredBscAgreement === 1 ? provider : null,
        overrideConfig: cfg,
        customDb,
      });
    } catch (err) {
      allEventsIndexed = false;
      relayerMetrics.lastError = `indexDeposit(${bscTxHash.slice(0, 10)}): ${err.message}`;
      continue;
    }
    if (!verified.ok && verified.code === 'BSC_RPC_DEPOSIT_MISMATCH') {
      bridgeAlerts
        .sendBridgeAlert(
          `CRITICAL: BSC RPC DEPOSIT MISMATCH (${cfg.networkEnv})`,
          `Independent BSC RPC endpoints disagreed on deposit tx ${bscTxHash.slice(0, 14)}... — cursor held and delivery refused.`,
          { key: `bsc_dep_mismatch:${bscTxHash}`, cooldownMs: 300_000 }
        )
        .catch(() => {});
    }
    const badDeposits = Array.isArray(verified.invalidDeposits)
      ? verified.invalidDeposits
      : (verified.invalidDeposit ? [verified.invalidDeposit] : []);
    for (const inv of badDeposits) {
      // Hunt #12 M-2 / Hunt #14 M-5 / Hunt #23 P-3: Alert for EVERY typo'd Sirius deposit with masked user addresses!
      bridgeAlerts
        .sendBridgeAlert(
          `ALERT: BSC Deposit With Invalid Sirius Address (${cfg.networkEnv})`,
          `An on-chain BSC Vault deposit has a checksum-invalid Sirius address and CANNOT be credited automatically.\n` +
            `BSC Tx: ${bscTxHash} (block #${inv.blockNumber || '?'})\n` +
            `Token: ${inv.token || '?'} | AmountWei: ${inv.amountWei || '?'}\n` +
            `Depositor: ${bridgeAlerts.maskAddressForAlert(inv.depositor || '?')}\n` +
            `Bad Sirius Address: ${bridgeAlerts.maskAddressForAlert(inv.siriusAddress || '?')}\n` +
            `Reason: ${inv.error || verified.error || 'INVALID_SIRIUS_ADDRESS'}\n` +
            `Recorded in SQLite as FAILED_PERMANENT (${inv.transferId || 'DEP_INVALID'}) for manual operator review.`,
          { key: `dep_invalid_addr:${bscTxHash}:${inv.depositId || '0'}`, cooldownMs: 3_600_000 }
        )
        .catch(() => {});
    }
    if (!verified.ok) {
      if (verified.code === 'INVALID_SIRIUS_ADDRESS') {
        continue;
      }
      allEventsIndexed = false;
      continue;
    }
    if (!verified.finalConfirmed) {
      continue;
    }

    const transfersInTx = Array.isArray(verified.transfers) && verified.transfers.length > 0
      ? verified.transfers
      : (verified.transfer ? [verified.transfer] : []);

    for (const verifiedTransfer of transfersInTx) {
      const transferId = verifiedTransfer.transfer_id;
      if (!transferId || settlingDepositHashes.has(transferId)) continue;
      const retryInfo = depositRetryState.get(transferId);
      if (retryInfo && retryInfo.nextRetryAt && Date.now() < retryInfo.nextRetryAt) {
        continue;
      }
      settlingDepositHashes.add(transferId);
      try {
        const existing = clobDb.getBridgeTransferById(transferId, customDb) || verifiedTransfer;
        if (existing && existing.status === 'COMPLETED') {
          depositRetryState.delete(transferId);
          continue;
        }

        // Crash-recovery & Sirius finality confirmation path for QUORUM_SIGNED deposits:
        // NEVER mark COMPLETED until confirmed on-chain on a synced Sirius L1 node!
        if (existing && existing.status === 'QUORUM_SIGNED') {
          let txCheck = null;
          if (existing.dest_tx_hash) {
            try {
              txCheck = await checkSiriusTxFn(existing.dest_tx_hash);
            } catch (checkErr) {
              relayerMetrics.lastError = `checkSiriusDelivery(${transferId}): ${checkErr.message}`;
              continue;
            }
            if (txCheck && txCheck.state === 'confirmed') {
              markDepositCompletedAndAlert(existing, bscTxHash, existing.dest_tx_hash, existing.confirmations);
              continue;
            }
          }

          let expectedSenderPubKey = null;
          try { expectedSenderPubKey = getSiriusDeliveryAccount(cfg).publicKey; } catch (_) {}
          const tokMeta = cfg.tokens[String(existing.token || '').toUpperCase()] || null;
          const alreadyOnSirius = await findExistingFn(existing.dest_address, existing.transfer_id, {
            expectedSenderPubKey,
            expectedMosaicId: tokMeta ? tokMeta.siriusMosaicId : null,
            expectedAmountAtomic: existing.amount_atomic,
          });
          if (alreadyOnSirius) {
            markDepositCompletedAndAlert(existing, bscTxHash, alreadyOnSirius, existing.confirmations);
            continue;
          }

          // Hunt #4 M-1 + Hunt #11 H-2 (rc-5 strict): Before trusting a negative lookup to reset a QUORUM_SIGNED deposit,
          // verify the Sirius node tip is fresh, non-regressing against persisted high-water height, AND has finalized
          // a Catapult block timestamp strictly >= requiredMinWallMs (the tx's cryptographic deadline + skew margin)!
          const isSiriusNodeSyncedForReset = async (requiredMinWallMs = 0) => {
            if (typeof overrideVerifySiriusTipFreshnessFn === 'function') {
              const res = await overrideVerifySiriusTipFreshnessFn({ minBlockWallMs: requiredMinWallMs });
              if (!res || res.ok !== true) return false;
              if (
                requiredMinWallMs > 0 &&
                Number.isFinite(Number(res.blockWallMs)) &&
                Number(res.blockWallMs) > 0 &&
                Number(res.blockWallMs) < requiredMinWallMs
              ) {
                return false;
              }
              return true;
            }
            if (overrideCheckSiriusTxFn) return true;
            try {
              const res = await l1Client.verifySiriusTipFreshness({
                force: false,
                minBlockWallMs: requiredMinWallMs,
                readHighWaterFn: () => Number(clobDb.getBridgeMeta('last_good_sirius_height', customDb) || 0),
                persistHighWaterFn: (h) => clobDb.setBridgeMeta('last_good_sirius_height', String(h), customDb),
              });
              if (!res || !res.ok) {
                console.warn(`[BridgeRelayer] ⚠️ Refusing negative-lookup reset for ${transferId}: Sirius tip not fresh (${res?.reason || 'unknown'})`);
                return false;
              }
              return true;
            } catch (_) {
              return false;
            }
          };

          // If a previously broadcast dest_tx_hash explicitly failed on-chain OR its short Catapult deadline
          // has cryptographically expired while still not_found in BOTH confirmed and unconfirmed on a node
          // whose finalized block timestamp is >= deadlineAt, safely clear dest_tx_hash and revert to CONFIRMING.
          if (existing.dest_tx_hash && txCheck) {
            let broadcastMeta = null;
            if (existing.proof_json) {
              try { broadcastMeta = JSON.parse(existing.proof_json); } catch (_) {}
            }
            const broadcastAt = Number(broadcastMeta?.siriusBroadcastAt || existing.created_at || existing.updated_at || 0);
            const deadlineAt = Number(broadcastMeta?.siriusDeadlineAt || (broadcastAt + expiredRetryMs));
            const nowMs = Date.now();
            const ageMs = Math.max(0, nowMs - broadcastAt);
            const isDefinitivelyFailed = txCheck.state === 'failed';
            const isExpiredDropped = txCheck.state === 'not_found' && nowMs >= deadlineAt && ageMs >= expiredRetryMs;
            let pendingUnconfirmed = null;
            if (!isDefinitivelyFailed && isExpiredDropped) {
              pendingUnconfirmed = await findUnconfirmedFn(existing.dest_address, existing.transfer_id, {
                expectedSenderPubKey,
                expectedMosaicId: tokMeta ? tokMeta.siriusMosaicId : null,
                expectedAmountAtomic: existing.amount_atomic,
              });
            }
            if (isDefinitivelyFailed || (isExpiredDropped && !pendingUnconfirmed && (await isSiriusNodeSyncedForReset(deadlineAt)))) {
              const reason = isDefinitivelyFailed
                ? `Sirius tx ${existing.dest_tx_hash} failed (${txCheck.status || 'rejected'})`
                : `Sirius tx ${existing.dest_tx_hash} unconfirmed/not_found past deadline (${Math.round(ageMs / 1000)}s)`;
              console.warn(`[BridgeRelayer] ⚠️ Resetting unconfirmed deposit delivery ${transferId} for safe retry: ${reason}`);
              bridgeAlerts
                .sendBridgeAlert(
                  `Retrying Unconfirmed Sirius Deposit (${cfg.networkEnv})`,
                  `Deposit ${transferId} (${existing.token} atomic=${existing.amount_atomic}): ${reason}. Re-broadcasting on synced Sirius node.`,
                  { key: `retry_sir:${transferId}:${existing.dest_tx_hash}`, cooldownMs: 120_000 }
                )
                .catch(() => {});
              clobDb.resetFailedOrExpiredSiriusDelivery(
                { transferId, expectedDestTxHash: existing.dest_tx_hash },
                customDb
              );
              depositRetryState.delete(transferId);
              relayerMetrics.lastError = `retrySiriusDelivery(${transferId}): ${reason}`;
              continue;
            }
          } else if (!existing.dest_tx_hash) {
            // Hunt #7 H-1 (strict zero-double-delivery): Measure release strictly from the write-ahead
            // siriusDeadlineAt / siriusBroadcastAttemptedAt (or updated_at for legacy rows — NEVER created_at!),
            // verify the transfer is NOT pending in /transactions/unconfirmed, AND confirm fresh Sirius tip >= safeDeadlineAt!
            let attemptMeta = null;
            if (existing.proof_json) {
              try { attemptMeta = JSON.parse(existing.proof_json); } catch (_) {}
            }
            const attemptAt = Number(
              attemptMeta?.siriusBroadcastAttemptedAt ||
              attemptMeta?.siriusBroadcastAt ||
              Math.max(Number(existing.updated_at || 0), Number(existing.created_at || 0))
            );
            const safeDeadlineAt = Number(attemptMeta?.siriusDeadlineAt || (attemptAt + expiredRetryMs));
            const nowMs = Date.now();
            const elapsedFromAttemptMs = Math.max(0, nowMs - attemptAt);
            if (nowMs >= safeDeadlineAt && elapsedFromAttemptMs >= expiredRetryMs) {
              const pendingUnconfirmed = await findUnconfirmedFn(existing.dest_address, existing.transfer_id, {
                expectedSenderPubKey,
                expectedMosaicId: tokMeta ? tokMeta.siriusMosaicId : null,
                expectedAmountAtomic: existing.amount_atomic,
              });
              if (!pendingUnconfirmed && (await isSiriusNodeSyncedForReset(safeDeadlineAt))) {
                const released = clobDb.releaseBridgeTransferClaim(
                  { transferId, revertToStatus: 'CONFIRMING' },
                  customDb
                );
                if (released) {
                  console.warn(
                    `[BridgeRelayer] ⚠️ Released stranded QUORUM_SIGNED (dest_tx_hash=NULL) deposit ${transferId} back to CONFIRMING after ${Math.round(elapsedFromAttemptMs / 1000)}s post-attempt`
                  );
                  bridgeAlerts
                    .sendBridgeAlert(
                      `Recovering Stranded Deposit (${cfg.networkEnv})`,
                      `Deposit ${transferId} (${existing.token} atomic=${existing.amount_atomic}) was in QUORUM_SIGNED with dest_tx_hash=NULL past deadline (${Math.round(elapsedFromAttemptMs / 1000)}s post-attempt) and not found in Sirius confirmed/unconfirmed. Released to CONFIRMING for retry.`,
                      { key: `recover_null:${transferId}`, cooldownMs: 120_000 }
                    )
                    .catch(() => {});
                  depositRetryState.delete(transferId);
                  relayerMetrics.lastError = `recoverNullHashDeposit(${transferId}): released after ${Math.round(elapsedFromAttemptMs / 1000)}s`;
                  continue;
                }
              }
            }
          }

          // Row is already safely indexed in SQLite — do NOT freeze the BSC block cursor for other users.
          // Hunt #7 M-5: Touch dedicated last_examined_at so queue rotates without clobbering updated_at!
          clobDb.touchBridgeTransferExaminedAt(transferId, customDb);
          // Alert operator if an ambiguous QUORUM_SIGNED row remains unconfirmed past STUCK_DEPOSIT_ALERT_MS.
          const st = depositRetryState.get(transferId) || { attempts: 0, nextRetryAt: 0, firstStuckAt: Date.now() };
          if (!st.firstStuckAt) st.firstStuckAt = Date.now();
          depositRetryState.set(transferId, st);
          const stuckMs = Date.now() - st.firstStuckAt;
          if (stuckMs >= STUCK_DEPOSIT_ALERT_MS) {
            bridgeAlerts
              .sendBridgeAlert(
                `STUCK DEPOSIT IN QUORUM_SIGNED (${cfg.networkEnv})`,
                `Deposit ${transferId} (${bscTxHash}, ${existing.token} atomic=${existing.amount_atomic}) has been in QUORUM_SIGNED (dest_tx_hash=${existing.dest_tx_hash || 'NULL'}) for ${Math.round(stuckMs / 1000)}s.`,
                { key: `stuck:${transferId}`, cooldownMs: 300_000 }
              )
              .catch(() => {});
          }
          relayerMetrics.lastError = `deposit(${transferId}) awaiting Sirius L1 confirmation (QUORUM_SIGNED)`;
          continue;
        }

        // Phase 1 (atomic SQLite CAS claim BEFORE Sirius L1 broadcast): only ONE process can win QUORUM_SIGNED!
        const claimed = clobDb.claimBridgeTransferTransition(
          {
            transferId,
            allowedFromStatuses: ['DETECTED', 'CONFIRMING'],
            nextStatus: 'QUORUM_SIGNED',
            confirmations: verified.confirmations,
          },
          customDb
        );
        if (!claimed) {
          continue;
        }

        // Phase 1a (Hunt #11 H-2 pre-broadcast idempotency guard): Right after winning QUORUM_SIGNED claim
        // and BEFORE signing/broadcasting a new Sirius delivery tx, check if an earlier delivery attempt
        // already confirmed (or is pending in /transactions/unconfirmed) on Sirius L1!
        if (!overrideDeliverSiriusFn || overrideFindExistingDeliveryFn || overrideFindUnconfirmedDeliveryFn) {
          let expectedSenderPubKey = null;
          try { expectedSenderPubKey = getSiriusDeliveryAccount(cfg).publicKey; } catch (_) {}
          const tokMeta = cfg.tokens[String(existing.token || '').toUpperCase()] || null;
          const priorConfirmedHash = await findExistingFn(existing.dest_address, existing.transfer_id, {
            expectedSenderPubKey,
            expectedMosaicId: tokMeta ? tokMeta.siriusMosaicId : null,
            expectedAmountAtomic: existing.amount_atomic,
          });
          if (priorConfirmedHash) {
            markDepositCompletedAndAlert(existing, bscTxHash, priorConfirmedHash, verified.confirmations);
            continue;
          }
          const priorUnconfirmed = await findUnconfirmedFn(existing.dest_address, existing.transfer_id, {
            expectedSenderPubKey,
            expectedMosaicId: tokMeta ? tokMeta.siriusMosaicId : null,
            expectedAmountAtomic: existing.amount_atomic,
          });
          if (priorUnconfirmed) {
            const unconfHash = typeof priorUnconfirmed === 'string' ? priorUnconfirmed : priorUnconfirmed.txHash || null;
            clobDb.recordSiriusDeliveryAttempt(
              {
                transferId,
                destTxHash: unconfHash ? String(unconfHash).toUpperCase() : undefined,
                broadcastAttemptedAt: Date.now(),
                deadlineAt: Date.now() + expiredRetryMs,
              },
              customDb
            );
            continue;
          }
        }

        // Phase 1b (Hunt #7 H-1 + Hunt #9 L-2 write-ahead marker BEFORE broadcast): persist
        // siriusBroadcastAttemptedAt & siriusDeadlineAt BEFORE calling deliverFn, and FAIL CLOSED
        // (preBroadcast = true) if the SQLite marker write returns false so we NEVER broadcast unmarked!
        const attemptStartMs = Date.now();
        const attemptRecorded = clobDb.recordSiriusDeliveryAttempt(
          {
            transferId,
            broadcastAttemptedAt: attemptStartMs,
            deadlineAt: attemptStartMs + expiredRetryMs,
          },
          customDb
        );
        if (!attemptRecorded) {
          throw makePreBroadcastError(`Failed to persist write-ahead Sirius delivery marker for ${transferId}`);
        }

        // Phase 2: Deliver exact 6-decimal atomic units on Sirius L1
        const delivery = await deliverFn({ cfg, transfer: existing, customDb });
        if (delivery && delivery.siriusTxHash) {
          const sirHash = String(delivery.siriusTxHash).toUpperCase();
          let isConfirmedOnSirius = !requireOnChainConfirm && delivery.confirmed !== false;
          if (!isConfirmedOnSirius) {
            if (delivery.confirmed === true) {
              isConfirmedOnSirius = true;
            } else {
              try {
                const postCheck = await checkSiriusTxFn(sirHash);
                isConfirmedOnSirius = Boolean(postCheck && postCheck.state === 'confirmed');
              } catch (_) {
                isConfirmedOnSirius = false;
              }
            }
          }

          if (isConfirmedOnSirius) {
            markDepositCompletedAndAlert(existing, bscTxHash, sirHash, verified.confirmations);
          } else {
            // Persist announced dest_tx_hash + broadcast deadline metadata while keeping status QUORUM_SIGNED
            // until Sirius confirms it on-chain (immune to updated_at refreshes and process restarts!)
            const broadcastNow = Date.now();
            clobDb.upsertBridgeTransfer(
              {
                transferId,
                direction: 'BSC_TO_SIRIUS',
                networkEnv: cfg.networkEnv,
                token: existing.token,
                amountAtomic: existing.amount_atomic,
                amountWei: existing.amount_wei,
                feeWei: '0',
                netPayoutWei: existing.amount_wei,
                sourceTxHash: bscTxHash,
                sourceBlock: existing.source_block,
                confirmations: verified.confirmations,
                sourceAddress: existing.source_address,
                destAddress: existing.dest_address,
                destTxHash: sirHash,
                proofJson: {
                  siriusBroadcastAt: broadcastNow,
                  siriusDeadlineAt: broadcastNow + expiredRetryMs,
                },
                status: 'QUORUM_SIGNED',
              },
              customDb
            );
          }
        }
      } catch (err) {
        if (err && err.preBroadcast === true) {
          // Strictly pre-broadcast failure: guaranteed zero Sirius tx sent -> release claim for automatic backoff retry
          clobDb.releaseBridgeTransferClaim({ transferId, revertToStatus: 'CONFIRMING' }, customDb);
          const prev = depositRetryState.get(transferId) || { attempts: 0, nextRetryAt: 0, firstStuckAt: Date.now() };
          const attempts = prev.attempts + 1;
          const delayMs = retryBaseMs > 0 ? Math.min(300_000, retryBaseMs * Math.pow(2, attempts - 1)) : 0;
          depositRetryState.set(transferId, { attempts, nextRetryAt: Date.now() + delayMs, firstStuckAt: prev.firstStuckAt || Date.now() });
        } else {
          // Ambiguous / post-broadcast error: keep QUORUM_SIGNED to guarantee zero double-mint, reconcile on next tick
          const prev = depositRetryState.get(transferId) || { attempts: 0, nextRetryAt: 0, firstStuckAt: Date.now() };
          depositRetryState.set(transferId, { attempts: prev.attempts + 1, nextRetryAt: 0, firstStuckAt: prev.firstStuckAt || Date.now() });
        }
        relayerMetrics.lastError = `settleDeposit(${transferId}): ${err.message}`;
      } finally {
        settlingDepositHashes.delete(transferId);
      }
    }
  }

  // Advance block cursor whenever all BSC events in [fromBlock, toBlock] were successfully indexed in SQLite
  // (individual delivery retries/reconciliations are tracked in SQLite and never stall other users' deposits).
  if (allEventsIndexed && toBlock >= fromBlock) {
    clobDb.setBridgeCursor(cursorKey, toBlock, customDb);
  }

  return { scannedBlocks: toBlock >= fromBlock ? toBlock - fromBlock + 1 : 0, eventsFound: events.length, settled, skipped: false };
}

/**
 * Worker 3: Scan confirmed Sirius incoming transfers to siriusBridgeAddress and sign 2-of-3 EIP-712 proofs.
 */
async function scanSiriusBurnWithdrawals({
  overrideConfig = null,
  overrideIncomingTxs = null,
  overrideChainHeight = null,
  overrideWallets = null,
  overrideDeadlineSec = null,
  customDb = null,
} = {}) {
  const cfg = overrideConfig || bridgeQuorum.getActiveBridgeConfig();
  if (!cfg.siriusBridgeAddress || !cfg.contractsDeployed || bridgeQuorum.getBridgeCircuitBreakerStatus().tripped) {
    return { checked: 0, signed: 0, skipped: true };
  }

  let rows = overrideIncomingTxs;
  let currentHeight = overrideChainHeight;

  if (!rows) {
    try {
      const resp = await l1Client.withNodeFailover(async (_, nodeUrl) => {
        return await l1Client.fetchJson(
          `${nodeUrl}/transactions/confirmed?recipientAddress=${cfg.siriusBridgeAddress}&type[]=16724&pageSize=50&order=desc`,
          6000
        );
      });
      rows = Array.isArray(resp) ? resp : Array.isArray(resp?.data) ? resp.data : [];
    } catch (err) {
      relayerMetrics.lastError = `scanSiriusIncoming: ${err.message}`;
      return { checked: 0, signed: 0, skipped: false, error: err.message };
    }
  }

  if (!currentHeight) {
    try {
      const hResp = await l1Client.withNodeFailover(async (_, nodeUrl) => {
        return await l1Client.fetchJson(`${nodeUrl}/chain/height`, 5000);
      });
      currentHeight = Number(hResp?.height?.[1] || 0) * 4294967296 + Number(hResp?.height?.[0] || 0);
    } catch (_) {}
  }
  if (!Number.isFinite(currentHeight) || currentHeight <= 0) {
    relayerMetrics.lastError = 'scanSiriusBurnWithdrawals: unable to fetch current Sirius chain height';
    return { checked: rows.length, signed: 0, skipped: false, error: 'Unable to fetch current Sirius chain height' };
  }

  let signed = 0;
  const processedBurnHashes = new Set();
  for (const row of rows) {
    const tx = row && row.transaction;
    const meta = row && row.meta;
    if (!tx || !meta || Number(tx.type) !== 16724) continue;
    const txHash = String(meta.hash || '').trim().toUpperCase();
    if (!/^[0-9A-F]{64}$/.test(txHash)) continue;
    processedBurnHashes.add(txHash);

    // Fast skip if already COMPLETED
    const existing = clobDb.getBridgeTransferBySourceTx(txHash, customDb);
    if (existing && existing.status === 'COMPLETED') continue;

    try {
      const res = await bridgeQuorum.processSiriusWithdrawalTx(txHash, {
        overrideSiriusTx: row,
        overrideChainHeight: currentHeight,
        overrideWallets,
        overrideConfig: cfg,
        overrideDeadlineSec,
        customDb,
      });
      if (res.ok && res.finalConfirmed && !res.idempotent) {
        signed += 1;
        relayerMetrics.withdrawalsSigned += 1;
      }
    } catch (err) {
      relayerMetrics.lastError = `signBurn(${txHash.slice(0, 10)}): ${err.message}`;
    }
  }

  // Hunt #11 M-2: Also advance/re-sign SQLite SIRIUS_TO_BSC rows in CONFIRMING / BURNED / expired QUORUM_SIGNED
  // that have aged out of the newest pageSize=50 incoming transfer window!
  if (!overrideIncomingTxs) {
    const nowSec = Math.floor(Date.now() / 1000);
    for (const status of ['CONFIRMING', 'BURNED', 'QUORUM_SIGNED']) {
      const dbPending = clobDb.listBridgeTransfersByStatus(
        { direction: 'SIRIUS_TO_BSC', status, networkEnv: cfg.networkEnv, limit: 25 },
        customDb
      );
      for (const dbRow of dbPending) {
        clobDb.touchBridgeTransferExaminedAt(dbRow.transfer_id, customDb);
        const txHash = String(dbRow.source_tx_hash || '').trim().toUpperCase();
        if (!/^[0-9A-F]{64}$/.test(txHash) || processedBurnHashes.has(txHash)) continue;
        if (status === 'QUORUM_SIGNED') {
          let proof = null;
          try { proof = JSON.parse(dbRow.proof_json || 'null'); } catch (_) {}
          const expSec = Number(proof?.value?.deadline || 0);
          if (proof?.ok && expSec > nowSec + 120) continue;
        }
        processedBurnHashes.add(txHash);
        try {
          const res = await bridgeQuorum.processSiriusWithdrawalTx(txHash, {
            overrideChainHeight: currentHeight,
            overrideWallets,
            overrideConfig: cfg,
            overrideDeadlineSec,
            customDb,
          });
          if (res.ok && res.finalConfirmed && !res.idempotent) {
            signed += 1;
            relayerMetrics.withdrawalsSigned += 1;
          }
        } catch (err) {
          relayerMetrics.lastError = `resignDbBurn(${txHash.slice(0, 10)}): ${err.message}`;
        }
      }
    }
  }

  return { checked: rows.length, signed, skipped: false };
}

/**
 * Worker 4: Auto-relay QUORUM_SIGNED EIP-712 proofs to SiriusBridgeVault.withdraw() on BSC.
 * Reconciles cleanly with zero wasted gas if a user already self-claimed on BSC.
 */
async function relaySignedBscWithdrawals({
  overrideConfig = null,
  overrideProvider = null,
  overrideSigner = null,
  overrideVault = null,
  overrideReconcileProviders = null,
  waitTimeoutMs = BSC_TX_WAIT_TIMEOUT_MS,
  reconcileGraceMs = BSC_TX_RECONCILE_GRACE_MS,
  nowMs = Date.now(),
  customDb = null,
} = {}) {
  const cfg = overrideConfig || bridgeQuorum.getActiveBridgeConfig();
  if (!cfg.contractsDeployed || bridgeQuorum.getBridgeCircuitBreakerStatus().tripped) {
    return { checked: 0, relayed: 0, reconciled: 0, deferredPending: 0, deferredUnknown: 0, skipped: true };
  }

  const { signer, provider: resolvedProvider, paused } = overrideVault
    ? { signer: overrideSigner || { provider: overrideProvider }, provider: overrideProvider, paused: false }
    : await resolveHealthyRelayerBscSigner(cfg, overrideProvider, overrideSigner);
  if (!signer && !overrideVault) {
    return { checked: 0, relayed: 0, reconciled: 0, deferredPending: 0, deferredUnknown: 0, skipped: true, reason: 'no_relayer_signer' };
  }
  if (paused) {
    return { checked: 0, relayed: 0, reconciled: 0, deferredPending: 0, deferredUnknown: 0, skipped: true, reason: 'vault_paused' };
  }
  const vault = overrideVault || new ethers.Contract(cfg.vaultAddress, bridgeQuorum.BRIDGE_ABI.vaultAbi, signer);
  const txProvider = overrideProvider || resolvedProvider || (signer && signer.provider) || null;
  const reconcileProviders = buildBscReconcileProviders(cfg, txProvider, overrideReconcileProviders);

  const pending = clobDb.listBridgeTransfersByStatus(
    { direction: 'SIRIUS_TO_BSC', status: 'QUORUM_SIGNED', networkEnv: cfg.networkEnv, limit: 25 },
    customDb
  );

  let relayed = 0;
  let reconciled = 0;
  let deferredPending = 0;
  let deferredUnknown = 0;

  for (const row of pending) {
    const siriusHash = String(row.source_tx_hash || '').toUpperCase();
    if (!siriusHash) {
      clobDb.touchBridgeTransferExaminedAt(row.transfer_id, customDb);
      continue;
    }
    if (relayingWithdrawHashes.has(siriusHash)) continue;
    relayingWithdrawHashes.add(siriusHash);
    let completedThisTick = false;

    try {
      let proof = null;
      try { proof = JSON.parse(row.proof_json || 'null'); } catch (_) {}
      if (!proof || !proof.ok || !proof.value || !Array.isArray(proof.signatures)) continue;

      const v = proof.value;
      const existingDestTxHash = isValidBscTxHash(row.dest_tx_hash) ? String(row.dest_tx_hash).trim() : null;

      // 1. Check on-chain replay flag first (handles user self-claim AND post-restart/delayed confirmation!)
      const alreadyOnChain = await vault.processedWithdrawals(v.siriusTxHash);
      if (alreadyOnChain) {
        clobDb.upsertBridgeTransfer(
          {
            transferId: row.transfer_id,
            direction: 'SIRIUS_TO_BSC',
            networkEnv: cfg.networkEnv,
            token: row.token,
            amountAtomic: row.amount_atomic,
            amountWei: row.amount_wei,
            feeWei: row.fee_wei,
            netPayoutWei: row.net_payout_wei,
            sourceTxHash: siriusHash,
            destAddress: row.dest_address,
            destTxHash: existingDestTxHash || 'SELF_CLAIMED_ON_BSC',
            status: 'COMPLETED',
          },
          customDb
        );
        completedThisTick = true;
        reconciled += 1;
        if (!existingDestTxHash) {
          relayerMetrics.selfClaimsReconciled += 1;
        }
        continue;
      }

      // 1b. rc-16.6 (RC165-R-01): Strictly conservative reconciliation of any previously submitted BSC tx hash.
      // Distinguishes RPC errors / provider disagreement / grace-window absence (UNKNOWN -> defer + alert)
      // from definitive mempool pending (PENDING -> defer) and definitive revert/post-grace drop (safe retry)!
      if (existingDestTxHash) {
        const recon = await reconcileSubmittedBscTx({
          txHash: existingDestTxHash,
          submittedAtMs: Number(row.updated_at || row.created_at || 0),
          providers: reconcileProviders,
          graceMs: reconcileGraceMs,
          nowMs,
        });
        if (recon.state === 'CONFIRMED') {
          const finalHash = recon.txHash || existingDestTxHash;
          clobDb.upsertBridgeTransfer(
            {
              transferId: row.transfer_id,
              direction: 'SIRIUS_TO_BSC',
              networkEnv: cfg.networkEnv,
              token: row.token,
              amountAtomic: row.amount_atomic,
              amountWei: row.amount_wei,
              feeWei: row.fee_wei,
              netPayoutWei: row.net_payout_wei,
              sourceTxHash: siriusHash,
              destAddress: row.dest_address,
              destTxHash: finalHash,
              status: 'COMPLETED',
            },
            customDb
          );
          completedThisTick = true;
          reconciled += 1;
          const netFloat = (Number(BigInt(row.net_payout_wei || '0') / bridgeQuorum.BSC_TO_SIRIUS_SCALE) / 1e6).toFixed(row.token === 'BNB' ? 4 : 2);
          bridgeAlerts
            .sendBridgeAlert(
              `Withdrawal Paid on BSC (${cfg.networkEnv})`,
              `${netFloat} ${row.token} -> ${bridgeAlerts.maskAddressForAlert(row.dest_address)}\nBSC Tx: ${finalHash} (reconciled delayed receipt)`,
              { key: `wd:${siriusHash}`, cooldownMs: 300_000 }
            )
            .catch(() => {});
          continue;
        }
        if (recon.state === 'PENDING') {
          deferredPending += 1;
          continue;
        }
        if (recon.state === 'UNKNOWN') {
          deferredUnknown += 1;
          bridgeAlerts
            .sendBridgeAlert(
              `BSC Withdrawal Reconciliation Uncertain (${cfg.networkEnv})`,
              `Sirius Tx ${siriusHash.slice(0, 12)}... previously submitted BSC Tx ${existingDestTxHash}: ${recon.reason}. Preserving submission identity and deferring retry.`,
              { key: `wd_unk:${siriusHash}:${existingDestTxHash}`, cooldownMs: 300_000 }
            )
            .catch(() => {});
          continue;
        }
        // Only REVERTED (status === 0 with 0 RPC errors) or DROPPED (absent across all providers after graceMs) falls through to re-submit!
      }

      // 2. Skip expired deadline (Worker 3 will re-sign on next cycle)
      const nowSec = Math.floor(Date.now() / 1000);
      if (Number(v.deadline) <= nowSec + 15) continue;

      // 3. Verify vault address match
      if (String(proof.vaultAddress || '').toLowerCase() !== cfg.vaultAddress.toLowerCase()) continue;

      // 4. Broadcast withdraw(...) on BSC and IMMEDIATELY persist tx.hash before awaiting receipt
      const tx = await vault.withdraw(
        v.siriusTxHash,
        v.token,
        v.recipient,
        v.amountWei,
        v.feeWei,
        v.deadline,
        proof.signatures
      );
      if (tx && isValidBscTxHash(tx.hash)) {
        clobDb.upsertBridgeTransfer(
          {
            transferId: row.transfer_id,
            direction: 'SIRIUS_TO_BSC',
            networkEnv: cfg.networkEnv,
            token: row.token,
            amountAtomic: row.amount_atomic,
            amountWei: row.amount_wei,
            feeWei: row.fee_wei,
            netPayoutWei: row.net_payout_wei,
            sourceTxHash: siriusHash,
            destAddress: row.dest_address,
            destTxHash: tx.hash,
            proofJson: row.proof_json,
            status: 'QUORUM_SIGNED',
          },
          customDb
        );
      }
      const rec = await waitForBscTxReceipt(tx, waitTimeoutMs);
      if (rec && rec.status === 1) {
        clobDb.upsertBridgeTransfer(
          {
            transferId: row.transfer_id,
            direction: 'SIRIUS_TO_BSC',
            networkEnv: cfg.networkEnv,
            token: row.token,
            amountAtomic: row.amount_atomic,
            amountWei: row.amount_wei,
            feeWei: row.fee_wei,
            netPayoutWei: row.net_payout_wei,
            sourceTxHash: siriusHash,
            destAddress: row.dest_address,
            destTxHash: rec.hash || (tx && tx.hash) || null,
            status: 'COMPLETED',
          },
          customDb
        );
        completedThisTick = true;
        relayed += 1;
        relayerMetrics.withdrawalsRelayed += 1;
        const netFloat = (Number(BigInt(row.net_payout_wei || '0') / bridgeQuorum.BSC_TO_SIRIUS_SCALE) / 1e6).toFixed(row.token === 'BNB' ? 4 : 2);
        bridgeAlerts
          .sendBridgeAlert(
            `Withdrawal Paid on BSC (${cfg.networkEnv})`,
            `${netFloat} ${row.token} -> ${bridgeAlerts.maskAddressForAlert(row.dest_address)}\nBSC Tx: ${rec.hash}`,
            { key: `wd:${siriusHash}`, cooldownMs: 300_000 }
          )
          .catch(() => {});
      }
    } catch (err) {
      relayerMetrics.lastError = `relayWithdraw(${siriusHash.slice(0, 10)}): ${err.message}`;
      if (/InsufficientBackingReserve|DailyWithdrawCapExceeded|SingleWithdrawCapExceeded/i.test(err.message || '')) {
        bridgeAlerts
          .sendBridgeAlert(
            `Withdrawal Cap/Reserve Attention (${cfg.networkEnv})`,
            `Sirius Tx ${siriusHash.slice(0, 12)}... (${row.token}): ${err.message}`,
            { key: `wd_err:${siriusHash}`, cooldownMs: 600_000 }
          )
          .catch(() => {});
      }
    } finally {
      // Hunt #11 M-2: Always rotate last_examined_at on non-completing rows so 25 reverting/expired rows
      // can NEVER head-of-line block honest withdrawal #26+ in the LIMIT 25 window!
      if (!completedThisTick) {
        clobDb.touchBridgeTransferExaminedAt(row.transfer_id, customDb);
      }
      relayingWithdrawHashes.delete(siriusHash);
    }
  }

  return { checked: pending.length, relayed, reconciled, deferredPending, deferredUnknown, skipped: false };
}

/**
 * Stage 7.6: Proactive BSC Relayer (B6) low-gas balance check & hourly Telegram alert.
 * Threshold defaults to 0.005 BNB (configurable via BSC_RELAYER_LOW_GAS_BNB), derived from measured
 * BSC Mainnet costs (~0.000103 BNB first deploy+sweep, ~0.000074 BNB repeat sweep, ~0.000009 BNB withdraw).
 */
async function checkRelayerLowGasBalance({
  overrideConfig = null,
  overrideProvider = null,
  overrideSigner = null,
  overrideBalanceWei = null,
  thresholdBnb = null,
  nowMs = Date.now(),
  forceCheck = false,
  alertFn = null,
} = {}) {
  const cfg = overrideConfig || bridgeQuorum.getActiveBridgeConfig();
  if (!forceCheck && nowMs - lastLowGasCheckAt < RELAYER_LOW_GAS_CHECK_INTERVAL_MS) {
    return { ok: true, skipped: true, reason: 'throttled' };
  }
  const effThresholdBnb =
    thresholdBnb !== null && thresholdBnb !== undefined && Number.isFinite(Number(thresholdBnb))
      ? Math.max(0, Number(thresholdBnb))
      : getConfiguredRelayerLowGasBnb();
  if (effThresholdBnb <= 0) {
    return { ok: true, skipped: true, reason: 'disabled' };
  }
  let balanceWei = overrideBalanceWei !== null && overrideBalanceWei !== undefined ? BigInt(overrideBalanceWei) : null;
  let relayerAddress = overrideSigner && overrideSigner.address ? String(overrideSigner.address) : null;
  if (balanceWei === null) {
    const rawPk = bridgeQuorum.readSecretEnv('BSC_BRIDGE_RELAYER_PK');
    if (!relayerAddress && rawPk) {
      try {
        relayerAddress = new ethers.Wallet(rawPk.startsWith('0x') ? rawPk : `0x${rawPk}`).address;
      } catch (_) {}
    }
    if (!relayerAddress) {
      return { ok: true, skipped: true, reason: 'no_relayer_address' };
    }
    const providers = overrideProvider
      ? [overrideProvider]
      : (cfg.bscRpcUrls || []).map((u) => new ethers.JsonRpcProvider(u, cfg.bscChainId, { staticNetwork: true }));
    for (const p of providers) {
      try {
        balanceWei = BigInt(await p.getBalance(relayerAddress));
        break;
      } catch (_) {}
    }
  }
  if (balanceWei === null) {
    return { ok: false, skipped: false, reason: 'rpc_unavailable' };
  }
  lastLowGasCheckAt = nowMs;
  const thresholdWei = ethers.parseEther(effThresholdBnb.toFixed(6));
  const balanceBnb = Number(ethers.formatEther(balanceWei));
  const isLow = balanceWei < thresholdWei;
  if (isLow) {
    const sendAlert = typeof alertFn === 'function' ? alertFn : bridgeAlerts.sendBridgeAlert;
    const maskedAddr = relayerAddress ? bridgeAlerts.maskAddressForAlert(relayerAddress) : 'relayer';
    const title = `WARNING: BSC RELAYER LOW GAS (${cfg.networkEnv})`;
    const body =
      `BSC Relayer wallet (${maskedAddr}) BNB gas balance is low: ${balanceBnb.toFixed(6)} BNB (threshold: ${effThresholdBnb.toFixed(4)} BNB).\n` +
      `Measured Mainnet gas: ~0.000103 BNB (first forwarder deploy+sweep), ~0.000074 BNB (repeat sweep), ~0.000009 BNB (withdraw).\n` +
      `ACTION: Top up the BSC Relayer gas wallet with ~0.015 BNB on ${cfg.bscNetworkName || 'BSC'} so deposits & withdrawals do not stall.`;
    await Promise.resolve(
      sendAlert(title, body, {
        key: `relayer_low_gas:${cfg.networkEnv}`,
        cooldownMs: RELAYER_LOW_GAS_ALERT_COOLDOWN_MS,
      })
    ).catch(() => {});
  }
  return {
    ok: true,
    skipped: false,
    low: isLow,
    balanceWei: balanceWei.toString(),
    balanceBnb: Number(balanceBnb.toFixed(6)),
    thresholdBnb: effThresholdBnb,
    relayerAddress,
  };
}

/**
 * Execute one full non-overlapping relayer cycle across all 4 workers.
 */
async function runRelayerTick(opts = {}) {
  if (tickInFlight) return { skipped: true, reason: 'tick_in_flight' };
  tickInFlight = true;
  const t0 = Date.now();
  const safeRun = async (label, fn) => {
    try {
      return await fn();
    } catch (err) {
      relayerMetrics.lastError = `${label}: ${err.message}`;
      console.error(`[BridgeRelayer] ⚠️ ${label} error:`, err.message);
      return { error: err.message, skipped: false };
    }
  };
  try {
    const w1 = await safeRun('sweepWatchedForwarders', () => sweepWatchedForwarders(opts));
    const w2 = await safeRun('scanAndSettleBscDeposits', () => scanAndSettleBscDeposits(opts));
    const w3 = await safeRun('scanSiriusBurnWithdrawals', () => scanSiriusBurnWithdrawals(opts));
    const w4 = await safeRun('relaySignedBscWithdrawals', () => relaySignedBscWithdrawals(opts));
    await safeRun('checkRelayerLowGasBalance', () => checkRelayerLowGasBalance(opts));

    relayerMetrics.lastTickAt = Date.now();
    relayerMetrics.lastTickDurationMs = Date.now() - t0;
    relayerMetrics.ticksTotal += 1;

    return { ok: true, sweep: w1, deposits: w2, burns: w3, relays: w4 };
  } finally {
    tickInFlight = false;
  }
}

function getRelayerStatus() {
  const cfg = bridgeQuorum.getActiveBridgeConfig();
  return {
    ok: true,
    running: Boolean(relayerTimer),
    tickInFlight,
    networkEnv: cfg.networkEnv,
    contractsDeployed: cfg.contractsDeployed,
    hasBscRelayerKey: Boolean(bridgeQuorum.readSecretEnv('BSC_BRIDGE_RELAYER_PK')),
    telegramAlertsEnabled: bridgeAlerts.isTelegramConfigured(),
    intervalMs: RELAYER_INTERVAL_MS,
    circuitBreaker: bridgeQuorum.getBridgeCircuitBreakerStatus(),
    metrics: { ...relayerMetrics },
  };
}

function startBridgeRelayer() {
  if (relayerTimer) return;
  relayerMetrics.startedAt = Date.now();
  runRelayerTick().catch(() => {});
  relayerTimer = setInterval(() => {
    runRelayerTick().catch(() => {});
  }, RELAYER_INTERVAL_MS);
  if (typeof relayerTimer.unref === 'function') relayerTimer.unref();
}

function stopBridgeRelayer() {
  if (relayerTimer) {
    clearInterval(relayerTimer);
    relayerTimer = null;
  }
}

module.exports = {
  assertHotFloatNotMosaicOwner,
  getSiriusDeliveryAccount,
  getConfiguredWelcomeXpxDripWhole,
  resolveWelcomeGasDripAtomic,
  waitForBscTxReceipt,
  reconcileSubmittedBscTx,
  readPendingSweepRecord,
  verifySweepStorageWritable,
  writePendingSweepIntent,
  reconcileUnresolvedSweepIntent,
  writePendingSweepRecord,
  clearPendingSweepRecord,
  resetPendingForwarderSweepsForTests,
  getConfiguredRelayerLowGasBnb,
  checkRelayerLowGasBalance,
  defaultDeliverSiriusDeposit,
  findExistingSiriusDepositDelivery,
  sweepWatchedForwarders,
  resolveSafeFinalizedBscBlock,
  scanAndSettleBscDeposits,
  scanSiriusBurnWithdrawals,
  relaySignedBscWithdrawals,
  runRelayerTick,
  getRelayerStatus,
  startBridgeRelayer,
  stopBridgeRelayer,
};
