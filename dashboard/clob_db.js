/**
 * SiriusCLOB SQLite Unified Database Manager
 *
 * Consolidates processedDeposits, ledger credits, withdrawals, and account balances
 * into a single ACID SQLite database with unique constraints, foreign constraints,
 * and atomic transactions.
 */

const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');
const testnet2Config = require('./testnet2_config');

function defaultNetworkEnv() {
  return String(testnet2Config.NETWORK_ENV || (testnet2Config.NETWORK_TYPE === 184 ? 'mainnet' : 'testnet2'));
}

const ROOT_DIR = path.resolve(__dirname, '..');
const CLUSTER_DIR = path.join(ROOT_DIR, 'cluster');
const DB_FILE = process.env.CLOB_DB_FILE || path.join(CLUSTER_DIR, 'clob_state.db');

let dbInstance = null;

function getDb(customPath = null) {
  if (dbInstance && !customPath) return dbInstance;
  const targetPath = customPath || process.env.CLOB_DB_FILE || DB_FILE;
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });

  const db = new Database(targetPath);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');

  // Initialize schema with strict unique and integrity check constraints
  db.exec(`
    CREATE TABLE IF NOT EXISTS processed_deposits (
      tx_hash TEXT PRIMARY KEY,
      caller_key TEXT NOT NULL,
      mosaic_id TEXT NOT NULL,
      mosaic_hex TEXT,
      amount TEXT,
      height INTEGER,
      confirmation_depth INTEGER,
      status TEXT NOT NULL CHECK(status IN ('pending', 'confirmed', 'refunding', 'refunded')),
      refund_tx_hash TEXT,
      recipient_address TEXT,
      timestamp INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ledger_credits (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tx_hash TEXT UNIQUE NOT NULL,
      caller_key TEXT NOT NULL,
      mosaic_id TEXT NOT NULL,
      amount TEXT NOT NULL CHECK(CAST(amount AS INTEGER) > 0 AND amount NOT LIKE '-%' AND amount != '0'),
      source TEXT NOT NULL CHECK(source IN ('VERIFIED_DEPOSIT', 'MATCH_SETTLEMENT')),
      timestamp INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS withdrawals (
      withdrawal_key TEXT PRIMARY KEY,
      caller_key TEXT NOT NULL,
      mosaic TEXT NOT NULL,
      mosaic_id TEXT NOT NULL,
      amount TEXT NOT NULL,
      amount_atomic TEXT NOT NULL CHECK(CAST(amount_atomic AS INTEGER) > 0 AND amount_atomic NOT LIKE '-%' AND amount_atomic != '0'),
      nonce TEXT NOT NULL,
      expiry INTEGER NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('requested', 'debited', 'broadcast', 'confirmed')),
      tx_hash TEXT,
      block_height INTEGER,
      requested_at INTEGER NOT NULL,
      debited_at INTEGER,
      broadcast_at INTEGER,
      confirmed_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS account_balances (
      caller_key TEXT PRIMARY KEY,
      xpx TEXT NOT NULL DEFAULT '0' CHECK(CAST(xpx AS INTEGER) >= 0 AND xpx NOT LIKE '-%'),
      usdt TEXT NOT NULL DEFAULT '0' CHECK(CAST(usdt AS INTEGER) >= 0 AND usdt NOT LIKE '-%'),
      bnb TEXT NOT NULL DEFAULT '0' CHECK(CAST(bnb AS INTEGER) >= 0 AND bnb NOT LIKE '-%'),
      locked_xpx TEXT NOT NULL DEFAULT '0' CHECK(CAST(locked_xpx AS INTEGER) >= 0 AND locked_xpx NOT LIKE '-%'),
      locked_usdt TEXT NOT NULL DEFAULT '0' CHECK(CAST(locked_usdt AS INTEGER) >= 0 AND locked_usdt NOT LIKE '-%'),
      locked_bnb TEXT NOT NULL DEFAULT '0' CHECK(CAST(locked_bnb AS INTEGER) >= 0 AND locked_bnb NOT LIKE '-%'),
      has_traded INTEGER NOT NULL DEFAULT 0,
      last_on_chain_xpx TEXT NOT NULL DEFAULT '0',
      last_on_chain_usdt TEXT NOT NULL DEFAULT '0',
      last_on_chain_bnb TEXT NOT NULL DEFAULT '0',
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS bridge_swaps (
      txn_hash TEXT PRIMARY KEY,
      swap_id TEXT UNIQUE NOT NULL,
      network TEXT NOT NULL,
      token TEXT NOT NULL,
      amount TEXT NOT NULL,
      sender_address TEXT,
      recipient_address TEXT NOT NULL,
      sirius_tx_hash TEXT,
      block_number INTEGER,
      confirmations INTEGER,
      status TEXT NOT NULL,
      auto_detected INTEGER NOT NULL DEFAULT 0,
      timestamp TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS bridge_transfers (
      transfer_id TEXT PRIMARY KEY,
      direction TEXT NOT NULL CHECK(direction IN ('BSC_TO_SIRIUS', 'SIRIUS_TO_BSC')),
      network_env TEXT NOT NULL,
      token TEXT NOT NULL,
      amount_atomic TEXT NOT NULL,
      amount_wei TEXT NOT NULL,
      fee_wei TEXT NOT NULL DEFAULT '0',
      net_payout_wei TEXT NOT NULL,
      source_tx_hash TEXT NOT NULL,
      source_block INTEGER,
      confirmations INTEGER NOT NULL DEFAULT 0,
      source_address TEXT,
      dest_address TEXT NOT NULL,
      sirius_burn_tx_hash TEXT,
      dest_tx_hash TEXT,
      proof_json TEXT,
      status TEXT NOT NULL,
      error_message TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_examined_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_bridge_transfers_source_tx ON bridge_transfers(source_tx_hash);
    CREATE INDEX IF NOT EXISTS idx_bridge_transfers_dest ON bridge_transfers(dest_address);
    CREATE INDEX IF NOT EXISTS idx_bridge_transfers_src ON bridge_transfers(source_address);
    CREATE INDEX IF NOT EXISTS idx_bridge_transfers_status ON bridge_transfers(status);
    CREATE INDEX IF NOT EXISTS idx_bridge_transfers_created ON bridge_transfers(created_at);

    CREATE TABLE IF NOT EXISTS bridge_reserves_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      network_env TEXT NOT NULL,
      solvent INTEGER NOT NULL,
      paused_on_bsc INTEGER NOT NULL DEFAULT 0,
      snapshot_json TEXT NOT NULL,
      checked_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_bridge_reserves_checked ON bridge_reserves_log(checked_at);

    CREATE TABLE IF NOT EXISTS bridge_cursors (
      cursor_key TEXT PRIMARY KEY,
      block_height INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS bridge_kv_state (
      state_key TEXT PRIMARY KEY,
      state_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS bridge_meta (
      meta_key TEXT PRIMARY KEY,
      meta_value TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS bridge_watched_forwarders (
      sirius_address TEXT PRIMARY KEY,
      forwarder_address TEXT NOT NULL,
      network_env TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_swept_at INTEGER,
      last_seen_at INTEGER NOT NULL DEFAULT 0,
      last_checked_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_bridge_forwarders_env ON bridge_watched_forwarders(network_env);

    CREATE TABLE IF NOT EXISTS collected_fees (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      fee_type TEXT NOT NULL,
      mosaic TEXT NOT NULL,
      mosaic_id TEXT NOT NULL,
      amount TEXT NOT NULL,
      amount_atomic TEXT NOT NULL CHECK(CAST(amount_atomic AS INTEGER) > 0 AND amount_atomic NOT LIKE '-%' AND amount_atomic != '0'),
      reference_id TEXT,
      caller_key TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_collected_fees_mosaic ON collected_fees(mosaic);
    CREATE INDEX IF NOT EXISTS idx_collected_fees_created ON collected_fees(created_at);

    CREATE TABLE IF NOT EXISTS faucet_claims (
      recipient TEXT PRIMARY KEY,
      last_claim_time INTEGER NOT NULL,
      amount_xpx INTEGER NOT NULL,
      claim_date TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS trading_accounts (
      trading_public_key TEXT PRIMARY KEY,
      trading_address TEXT UNIQUE NOT NULL,
      owner_public_key TEXT NOT NULL,
      owner_address TEXT NOT NULL,
      validator_cluster_public_key TEXT NOT NULL,
      validator_cluster_address TEXT NOT NULL,
      min_approval INTEGER NOT NULL DEFAULT 2,
      activation_tx_hash TEXT,
      status TEXT NOT NULL CHECK(status IN ('pending', 'active', 'revoked')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_trading_accounts_owner_pk ON trading_accounts(owner_public_key);
    CREATE INDEX IF NOT EXISTS idx_trading_accounts_owner_addr ON trading_accounts(owner_address);

    CREATE TABLE IF NOT EXISTS trading_withdrawals (
      withdrawal_id TEXT PRIMARY KEY,
      owner_public_key TEXT NOT NULL,
      trading_public_key TEXT NOT NULL,
      mosaic TEXT NOT NULL,
      mosaic_hex TEXT NOT NULL,
      amount_atomic TEXT NOT NULL,
      recipient_address TEXT NOT NULL,
      tx_hash TEXT,
      status TEXT NOT NULL CHECK(status IN ('pending', 'broadcast', 'confirmed', 'failed')),
      block_height INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_trading_withdrawals_owner ON trading_withdrawals(owner_public_key, status);

    CREATE TABLE IF NOT EXISTS trading_settlements (
      settlement_id TEXT PRIMARY KEY,
      order_id TEXT,
      owner_public_key TEXT NOT NULL,
      trading_public_key TEXT NOT NULL,
      counterparty_key TEXT,
      tx_hash TEXT,
      aggregate_payload TEXT NOT NULL,
      required_cosigners_json TEXT NOT NULL,
      collected_cosigs_json TEXT NOT NULL,
      transfers_json TEXT NOT NULL,
      delta_json TEXT NOT NULL,
      order_context_json TEXT,
      status TEXT NOT NULL CHECK(status IN ('pending_cosign', 'ready', 'broadcast', 'confirmed', 'failed', 'expired')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_trading_settlements_owner ON trading_settlements(owner_public_key, status);

    CREATE TABLE IF NOT EXISTS cosign_defaulter_penalties (
      owner_public_key TEXT PRIMARY KEY,
      strikes INTEGER NOT NULL DEFAULT 0 CHECK(strikes >= 0),
      cooldown_until INTEGER NOT NULL DEFAULT 0,
      last_default_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS settlement_rebuild_meta (
      settlement_id TEXT PRIMARY KEY,
      rebuild_count INTEGER NOT NULL DEFAULT 0 CHECK(rebuild_count >= 0),
      last_rebuilt_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS used_nonces (
      caller_key TEXT NOT NULL,
      nonce TEXT NOT NULL,
      expiry_ms INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (caller_key, nonce)
    );
    CREATE INDEX IF NOT EXISTS idx_used_nonces_expiry ON used_nonces(expiry_ms);

    CREATE TABLE IF NOT EXISTS cod_registrations (
      caller_key TEXT PRIMARY KEY,
      timeout_ms INTEGER NOT NULL CHECK(timeout_ms >= 1000),
      last_heartbeat INTEGER NOT NULL,
      registered_at INTEGER NOT NULL,
      markets_json TEXT NOT NULL,
      heartbeat_count INTEGER NOT NULL DEFAULT 1 CHECK(heartbeat_count >= 0),
      updated_at INTEGER NOT NULL
    );
  `);

  try {
    const settlementCols = db.prepare("PRAGMA table_info(trading_settlements)").all().map((c) => c.name);
    if (!settlementCols.includes('order_context_json')) {
      db.exec('ALTER TABLE trading_settlements ADD COLUMN order_context_json TEXT;');
    }
  } catch (_) {}

  // Automated schema migration (Hunt #3 H-1): allow multiple Deposited events per BSC txHash
  // by keying strictly on transfer_id (IN:<chainId>:<depositId>) instead of UNIQUE(source_tx_hash).
  const bridgeTransfersTable = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='bridge_transfers'").get();
  if (bridgeTransfersTable && /source_tx_hash\s+TEXT\s+UNIQUE/i.test(bridgeTransfersTable.sql)) {
    db.transaction(() => {
      db.exec(`
        CREATE TABLE bridge_transfers_migrated (
          transfer_id TEXT PRIMARY KEY,
          direction TEXT NOT NULL CHECK(direction IN ('BSC_TO_SIRIUS', 'SIRIUS_TO_BSC')),
          network_env TEXT NOT NULL,
          token TEXT NOT NULL,
          amount_atomic TEXT NOT NULL,
          amount_wei TEXT NOT NULL,
          fee_wei TEXT NOT NULL DEFAULT '0',
          net_payout_wei TEXT NOT NULL,
          source_tx_hash TEXT NOT NULL,
          source_block INTEGER,
          confirmations INTEGER NOT NULL DEFAULT 0,
          source_address TEXT,
          dest_address TEXT NOT NULL,
          sirius_burn_tx_hash TEXT,
          dest_tx_hash TEXT,
          proof_json TEXT,
          status TEXT NOT NULL,
          error_message TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        INSERT INTO bridge_transfers_migrated SELECT * FROM bridge_transfers;
        DROP TABLE bridge_transfers;
        ALTER TABLE bridge_transfers_migrated RENAME TO bridge_transfers;
        CREATE INDEX IF NOT EXISTS idx_bridge_transfers_source_tx ON bridge_transfers(source_tx_hash);
        CREATE INDEX IF NOT EXISTS idx_bridge_transfers_dest ON bridge_transfers(dest_address);
        CREATE INDEX IF NOT EXISTS idx_bridge_transfers_src ON bridge_transfers(source_address);
        CREATE INDEX IF NOT EXISTS idx_bridge_transfers_status ON bridge_transfers(status);
        CREATE INDEX IF NOT EXISTS idx_bridge_transfers_created ON bridge_transfers(created_at);
      `);
    })();
  }

  // Automated schema migration to ensure CHECK constraints on pre-existing databases
  const balancesTable = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='account_balances'").get();
  if (balancesTable && !balancesTable.sql.includes('CAST(xpx AS INTEGER) >= 0')) {
    db.transaction(() => {
      db.exec(`
        CREATE TABLE account_balances_migrated (
          caller_key TEXT PRIMARY KEY,
          xpx TEXT NOT NULL DEFAULT '0' CHECK(CAST(xpx AS INTEGER) >= 0 AND xpx NOT LIKE '-%'),
          usdt TEXT NOT NULL DEFAULT '0' CHECK(CAST(usdt AS INTEGER) >= 0 AND usdt NOT LIKE '-%'),
          bnb TEXT NOT NULL DEFAULT '0' CHECK(CAST(bnb AS INTEGER) >= 0 AND bnb NOT LIKE '-%'),
          locked_xpx TEXT NOT NULL DEFAULT '0' CHECK(CAST(locked_xpx AS INTEGER) >= 0 AND locked_xpx NOT LIKE '-%'),
          locked_usdt TEXT NOT NULL DEFAULT '0' CHECK(CAST(locked_usdt AS INTEGER) >= 0 AND locked_usdt NOT LIKE '-%'),
          locked_bnb TEXT NOT NULL DEFAULT '0' CHECK(CAST(locked_bnb AS INTEGER) >= 0 AND locked_bnb NOT LIKE '-%'),
          updated_at INTEGER NOT NULL
        );
        INSERT INTO account_balances_migrated SELECT * FROM account_balances;
        DROP TABLE account_balances;
        ALTER TABLE account_balances_migrated RENAME TO account_balances;
      `);
    })();
  }

  // Automated schema migration (Hunt #7 M-5): separate last_examined_at for round-robin queue rotation
  // so updated_at preserves true last-state-change semantics for stuck-transfer monitoring.
  try {
    const btCols = db.prepare("PRAGMA table_info(bridge_transfers)").all().map((c) => c.name);
    if (btCols.length > 0 && !btCols.includes('last_examined_at')) {
      db.exec('ALTER TABLE bridge_transfers ADD COLUMN last_examined_at INTEGER NOT NULL DEFAULT 0');
    }
  } catch (_) {}

  // Automated schema migration (Hunt #9 M-1): track last_seen_at & last_checked_at on bridge_watched_forwarders
  // for least-recently-seen eviction and round-robin zero-starvation sweeping.
  try {
    const fwCols = db.prepare("PRAGMA table_info(bridge_watched_forwarders)").all().map((c) => c.name);
    if (fwCols.length > 0 && !fwCols.includes('last_seen_at')) {
      db.exec('ALTER TABLE bridge_watched_forwarders ADD COLUMN last_seen_at INTEGER NOT NULL DEFAULT 0');
    }
    if (fwCols.length > 0 && !fwCols.includes('last_checked_at')) {
      db.exec('ALTER TABLE bridge_watched_forwarders ADD COLUMN last_checked_at INTEGER NOT NULL DEFAULT 0');
    }
  } catch (_) {}

  // Automated schema migration for trade persistence & on-chain delta tracking
  try {
    const balanceCols = db.prepare("PRAGMA table_info(account_balances)").all().map(c => c.name);
    if (!balanceCols.includes('has_traded')) {
      db.exec(`
        ALTER TABLE account_balances ADD COLUMN has_traded INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE account_balances ADD COLUMN last_on_chain_xpx TEXT NOT NULL DEFAULT '0';
        ALTER TABLE account_balances ADD COLUMN last_on_chain_usdt TEXT NOT NULL DEFAULT '0';
        ALTER TABLE account_balances ADD COLUMN last_on_chain_bnb TEXT NOT NULL DEFAULT '0';
      `);
    }
  } catch (_) {}

  const creditsTable = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='ledger_credits'").get();
  if (creditsTable && !creditsTable.sql.includes('CAST(amount AS INTEGER) > 0')) {
    db.transaction(() => {
      db.exec(`
        CREATE TABLE ledger_credits_migrated (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          tx_hash TEXT UNIQUE NOT NULL,
          caller_key TEXT NOT NULL,
          mosaic_id TEXT NOT NULL,
          amount TEXT NOT NULL CHECK(CAST(amount AS INTEGER) > 0 AND amount NOT LIKE '-%' AND amount != '0'),
          source TEXT NOT NULL CHECK(source IN ('VERIFIED_DEPOSIT', 'MATCH_SETTLEMENT')),
          timestamp INTEGER NOT NULL
        );
        INSERT INTO ledger_credits_migrated SELECT * FROM ledger_credits;
        DROP TABLE ledger_credits;
        ALTER TABLE ledger_credits_migrated RENAME TO ledger_credits;
      `);
    })();
  }

  const withdrawalsTable = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='withdrawals'").get();
  if (withdrawalsTable && !withdrawalsTable.sql.includes('CAST(amount_atomic AS INTEGER) > 0')) {
    db.transaction(() => {
      db.exec(`
        CREATE TABLE withdrawals_migrated (
          withdrawal_key TEXT PRIMARY KEY,
          caller_key TEXT NOT NULL,
          mosaic TEXT NOT NULL,
          mosaic_id TEXT NOT NULL,
          amount TEXT NOT NULL,
          amount_atomic TEXT NOT NULL CHECK(CAST(amount_atomic AS INTEGER) > 0 AND amount_atomic NOT LIKE '-%' AND amount_atomic != '0'),
          nonce TEXT NOT NULL,
          expiry INTEGER NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('requested', 'debited', 'broadcast', 'confirmed')),
          tx_hash TEXT,
          block_height INTEGER,
          requested_at INTEGER NOT NULL,
          debited_at INTEGER,
          broadcast_at INTEGER,
          confirmed_at INTEGER
        );
        INSERT INTO withdrawals_migrated SELECT * FROM withdrawals;
        DROP TABLE withdrawals;
        ALTER TABLE withdrawals_migrated RENAME TO withdrawals;
      `);
    })();
  }

  if (!customPath) {
    dbInstance = db;
  }
  return db;
}

// -----------------------------------------------------------------------------
// Deposit Operations
// -----------------------------------------------------------------------------

function getDeposit(txHash, customDb = null) {
  const db = customDb || getDb();
  const row = db.prepare('SELECT * FROM processed_deposits WHERE tx_hash = ?').get(txHash.toLowerCase());
  return row || null;
}

function getLedgerCredit(txHash, customDb = null) {
  const db = customDb || getDb();
  const row = db.prepare('SELECT * FROM ledger_credits WHERE tx_hash = ?').get(txHash.toLowerCase());
  return row || null;
}

function reserveDepositPending(txHash, callerKey, mosaicId, customDb = null) {
  const db = customDb || getDb();
  const normHash = txHash.toLowerCase();

  const reserveTx = db.transaction(() => {
    const existing = db.prepare('SELECT * FROM processed_deposits WHERE tx_hash = ?').get(normHash);
    if (existing) {
      if (existing.status === 'confirmed') {
        throw new Error(`Deposit tx ${normHash} has already been credited (duplicate deposit rejected)`);
      }
      if (existing.status === 'refunding') {
        throw new Error(`Deposit tx ${normHash} is currently being refunded (cannot be credited)`);
      }
      if (existing.status === 'refunded') {
        throw new Error(`Deposit tx ${normHash} has already been refunded to original sender (cannot be credited)`);
      }
      if (existing.status === 'pending') {
        // Different caller or altered mosaic trying to claim a pending deposit is strictly rejected
        if (existing.caller_key !== callerKey) {
          throw new Error(`Deposit tx ${normHash} is currently being verified (pending) and already reserved by caller ${existing.caller_key}`);
        }
        if (existing.mosaic_id && existing.mosaic_id !== mosaicId) {
          throw new Error(`Deposit tx ${normHash} is already reserved for mosaic ${existing.mosaic_id} (cannot change to ${mosaicId})`);
        }
      }
    }

    const now = Date.now();
    db.prepare(`
      INSERT INTO processed_deposits (tx_hash, caller_key, mosaic_id, status, timestamp, updated_at)
      VALUES (?, ?, ?, 'pending', ?, ?)
      ON CONFLICT(tx_hash) DO UPDATE SET
        status = 'pending',
        caller_key = excluded.caller_key,
        mosaic_id = excluded.mosaic_id,
        updated_at = excluded.updated_at
    `).run(normHash, callerKey, mosaicId, now, now);
  });

  reserveTx();
}

function confirmDeposit(depositData, customDb = null) {
  const db = customDb || getDb();
  const normHash = depositData.txHash.toLowerCase();
  const now = Date.now();

  const confirmTx = db.transaction(() => {
    const existing = db.prepare('SELECT * FROM processed_deposits WHERE tx_hash = ?').get(normHash);
    if (!existing) {
      throw new Error(`Cannot confirm unreserved deposit ${normHash}`);
    }
    if (existing.status !== 'pending') {
      throw new Error(`Deposit ${normHash} is in status '${existing.status}', expected 'pending'`);
    }

    const amtStr = (depositData.onChainAmountAtomic || depositData.amountAtomic || 0n).toString();
    const caller = depositData.callerKey || depositData.sender;

    if (existing.caller_key && existing.caller_key !== caller) {
      throw new Error(`Caller mismatch on deposit confirmation: reserved for ${existing.caller_key}, attempting to confirm for ${caller}`);
    }

    // 1. Update processed_deposits to confirmed checking status='pending' atomically
    const updateRes = db.prepare(`
      UPDATE processed_deposits SET
        status = 'confirmed',
        caller_key = ?,
        mosaic_id = ?,
        mosaic_hex = ?,
        amount = ?,
        height = ?,
        confirmation_depth = ?,
        updated_at = ?
      WHERE tx_hash = ? AND status = 'pending'
    `).run(
      caller,
      depositData.mosaicId,
      depositData.mosaicHex,
      amtStr,
      depositData.height,
      depositData.confirmationDepth,
      now,
      normHash
    );

    if (updateRes.changes !== 1) {
      throw new Error(`Failed to transition deposit ${normHash} to confirmed (conflict detected)`);
    }

    // 2. Insert into ledger_credits with unique constraint
    db.prepare(`
      INSERT INTO ledger_credits (tx_hash, caller_key, mosaic_id, amount, source, timestamp)
      VALUES (?, ?, ?, ?, 'VERIFIED_DEPOSIT', ?)
    `).run(
      normHash,
      caller,
      depositData.mosaicId,
      amtStr,
      now
    );
  });

  confirmTx();
}

function clearPendingDeposit(txHash, customDb = null) {
  const db = customDb || getDb();
  const normHash = txHash.toLowerCase();
  db.prepare("DELETE FROM processed_deposits WHERE tx_hash = ? AND status = 'pending'").run(normHash);
}

function markDepositRefunding(txHash, customDb = null) {
  const db = customDb || getDb();
  const normHash = txHash.toLowerCase();
  const now = Date.now();

  const refundingTx = db.transaction(() => {
    const existing = db.prepare('SELECT * FROM processed_deposits WHERE tx_hash = ?').get(normHash);
    if (existing && existing.status === 'confirmed') {
      throw new Error(`Deposit tx ${normHash} has already been credited to ledger; cannot be refunded`);
    }
    if (existing && existing.status === 'refunded') {
      throw new Error(`Deposit tx ${normHash} has already been refunded (Refund Tx: ${existing.refund_tx_hash})`);
    }
    if (existing && existing.status === 'refunding') {
      // Resuming refund after crash: update timestamp and allow broadcast to proceed
      db.prepare(`UPDATE processed_deposits SET updated_at = ? WHERE tx_hash = ?`).run(now, normHash);
      return;
    }

    if (existing && existing.status === 'pending') {
      const res = db.prepare(`
        UPDATE processed_deposits SET
          status = 'refunding',
          updated_at = ?
        WHERE tx_hash = ? AND status = 'pending'
      `).run(now, normHash);
      if (res.changes !== 1) {
        throw new Error(`Failed to transition deposit ${normHash} to refunding`);
      }
      return;
    }

    db.prepare(`
      INSERT INTO processed_deposits (tx_hash, caller_key, mosaic_id, status, timestamp, updated_at)
      VALUES (?, 'refund_vault', 'unknown', 'refunding', ?, ?)
    `).run(normHash, now, now);
  });

  refundingTx();
}

function markDepositRefunded(txHash, refundTxHash, recipientAddr, mosaicIdHex, amountAtomic, customDb = null) {
  const db = customDb || getDb();
  const normHash = txHash.toLowerCase();
  const now = Date.now();

  const refundedTx = db.transaction(() => {
    const existing = db.prepare('SELECT * FROM processed_deposits WHERE tx_hash = ?').get(normHash);
    if (!existing || existing.status !== 'refunding') {
      throw new Error(`Deposit ${normHash} must be in status 'refunding' prior to being marked refunded`);
    }

    const res = db.prepare(`
      UPDATE processed_deposits SET
        status = 'refunded',
        refund_tx_hash = ?,
        recipient_address = ?,
        mosaic_hex = ?,
        amount = ?,
        updated_at = ?
      WHERE tx_hash = ? AND status = 'refunding'
    `).run(
      refundTxHash,
      recipientAddr,
      mosaicIdHex,
      amountAtomic ? amountAtomic.toString() : '0',
      now,
      normHash
    );

    if (res.changes !== 1) {
      throw new Error(`Failed to transition deposit ${normHash} to refunded`);
    }
  });

  refundedTx();
}

// -----------------------------------------------------------------------------
// Withdrawal Operations
// -----------------------------------------------------------------------------

function getWithdrawal(key, customDb = null) {
  const db = customDb || getDb();
  const row = db.prepare('SELECT * FROM withdrawals WHERE withdrawal_key = ?').get(key);
  if (!row) return null;
  return {
    key: row.withdrawal_key,
    callerKey: row.caller_key,
    mosaic: row.mosaic,
    mosaicId: row.mosaic_id,
    amount: row.amount,
    amountAtomic: row.amount_atomic,
    nonce: row.nonce,
    expiry: row.expiry,
    status: row.status,
    txHash: row.tx_hash,
    blockHeight: row.block_height,
    requestedAt: row.requested_at,
    debitedAt: row.debited_at,
    broadcastAt: row.broadcast_at,
    confirmedAt: row.confirmed_at,
  };
}

function saveWithdrawalRecord(record, customDb = null) {
  const db = customDb || getDb();
  const key = record.key || `${record.callerKey}:${record.nonce}`;
  const statusRank = { requested: 1, debited: 2, broadcast: 3, confirmed: 4, failed: 0 };
  const saveTx = db.transaction(() => {
    const existing = db.prepare('SELECT status FROM withdrawals WHERE withdrawal_key = ?').get(key);
    if (existing && (statusRank[existing.status] || 0) > (statusRank[record.status] || 0) && record.status !== 'failed') {
      throw new Error(`Invalid backward withdrawal state transition for ${key}: ${existing.status} -> ${record.status}`);
    }
    db.prepare(`
      INSERT INTO withdrawals (
        withdrawal_key, caller_key, mosaic, mosaic_id, amount, amount_atomic,
        nonce, expiry, status, tx_hash, block_height,
        requested_at, debited_at, broadcast_at, confirmed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(withdrawal_key) DO UPDATE SET
        status = excluded.status,
        tx_hash = COALESCE(excluded.tx_hash, withdrawals.tx_hash),
        block_height = COALESCE(excluded.block_height, withdrawals.block_height),
        debited_at = COALESCE(excluded.debited_at, withdrawals.debited_at),
        broadcast_at = COALESCE(excluded.broadcast_at, withdrawals.broadcast_at),
        confirmed_at = COALESCE(excluded.confirmed_at, withdrawals.confirmed_at)
    `).run(
      key,
      record.callerKey,
      record.mosaic || 'XPX',
      record.mosaicId,
      record.amount,
      record.amountAtomic,
      record.nonce,
      record.expiry,
      record.status,
      record.txHash || null,
      record.blockHeight || null,
      record.requestedAt || Date.now(),
      record.debitedAt || null,
      record.broadcastAt || null,
      record.confirmedAt || null
    );
  });
  saveTx();
}

function getAllPendingWithdrawals(customDb = null) {
  const db = customDb || getDb();
  const rows = db.prepare("SELECT * FROM withdrawals WHERE status IN ('requested', 'debited', 'broadcast')").all();
  return rows.map((r) => ({
    key: r.withdrawal_key,
    callerKey: r.caller_key,
    mosaic: r.mosaic,
    mosaicId: r.mosaic_id,
    amount: r.amount,
    amountAtomic: r.amount_atomic,
    nonce: r.nonce,
    expiry: r.expiry,
    status: r.status,
    txHash: r.tx_hash,
    blockHeight: r.block_height,
    requestedAt: r.requested_at,
    debitedAt: r.debited_at,
    broadcastAt: r.broadcast_at,
    confirmedAt: r.confirmed_at,
  }));
}

// -----------------------------------------------------------------------------
// Account Balance Operations
// -----------------------------------------------------------------------------

function getDbAccountBalance(callerKey, customDb = null) {
  const db = customDb || getDb();
  const row = db.prepare('SELECT * FROM account_balances WHERE caller_key = ?').get(callerKey.toLowerCase());
  if (!row) {
    return {
      xpx: 0n,
      usdt: 0n,
      bnb: 0n,
      lockedXpx: 0n,
      lockedUsdt: 0n,
      lockedBnb: 0n,
      hasTraded: false,
      lastOnChainXpx: 0n,
      lastOnChainUsdt: 0n,
      lastOnChainBnb: 0n,
    };
  }
  return {
    xpx: BigInt(row.xpx || '0'),
    usdt: BigInt(row.usdt || '0'),
    bnb: BigInt(row.bnb || '0'),
    lockedXpx: BigInt(row.locked_xpx || '0'),
    lockedUsdt: BigInt(row.locked_usdt || '0'),
    lockedBnb: BigInt(row.locked_bnb || '0'),
    hasTraded: Boolean(row.has_traded),
    lastOnChainXpx: BigInt(row.last_on_chain_xpx || '0'),
    lastOnChainUsdt: BigInt(row.last_on_chain_usdt || '0'),
    lastOnChainBnb: BigInt(row.last_on_chain_bnb || '0'),
  };
}

function updateDbAccountBalance(callerKey, updaterFn, options = {}, customDb = null) {
  const db = customDb || getDb();
  const normKey = callerKey.toLowerCase();
  const now = Date.now();

  const updateTx = db.transaction(() => {
    const current = getDbAccountBalance(normKey, db);
    const prevTotal = current.xpx + current.usdt + current.bnb + current.lockedXpx + current.lockedUsdt + current.lockedBnb;

    const modified = { ...current };
    updaterFn(modified);

    const newTotal = BigInt(modified.xpx || 0n) + BigInt(modified.usdt || 0n) + BigInt(modified.bnb || 0n) +
                     BigInt(modified.lockedXpx || 0n) + BigInt(modified.lockedUsdt || 0n) + BigInt(modified.lockedBnb || 0n);

    // Provenance invariant: balance increases must have explicit authorized source
    if (newTotal > prevTotal) {
      const source = options.source;
      if (
        source !== 'VERIFIED_DEPOSIT' &&
        source !== 'MATCH_SETTLEMENT' &&
        source !== 'ESCROW_REFUND' &&
        source !== 'BRIDGE_DELIVERY' &&
        source !== 'FAUCET' &&
        source !== 'ON_CHAIN_SYNC'
      ) {
        throw new Error(
          'Unauthorized direct credit rejected: Total balance increases are strictly forbidden. All credits must route through verified on-chain deposits (depositTokens) or matching engine trade settlement.'
        );
      }
    }

    db.prepare(`
      INSERT INTO account_balances (
        caller_key, xpx, usdt, bnb, locked_xpx, locked_usdt, locked_bnb,
        has_traded, last_on_chain_xpx, last_on_chain_usdt, last_on_chain_bnb, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(caller_key) DO UPDATE SET
        xpx = excluded.xpx,
        usdt = excluded.usdt,
        bnb = excluded.bnb,
        locked_xpx = excluded.locked_xpx,
        locked_usdt = excluded.locked_usdt,
        locked_bnb = excluded.locked_bnb,
        has_traded = excluded.has_traded,
        last_on_chain_xpx = excluded.last_on_chain_xpx,
        last_on_chain_usdt = excluded.last_on_chain_usdt,
        last_on_chain_bnb = excluded.last_on_chain_bnb,
        updated_at = excluded.updated_at
    `).run(
      normKey,
      (modified.xpx || 0n).toString(),
      (modified.usdt || 0n).toString(),
      (modified.bnb || 0n).toString(),
      (modified.lockedXpx || 0n).toString(),
      (modified.lockedUsdt || 0n).toString(),
      (modified.lockedBnb || 0n).toString(),
      modified.hasTraded ? 1 : 0,
      (modified.lastOnChainXpx || 0n).toString(),
      (modified.lastOnChainUsdt || 0n).toString(),
      (modified.lastOnChainBnb || 0n).toString(),
      now
    );
  });

  updateTx();
}

function closeDb() {
  if (dbInstance) {
    try {
      dbInstance.close();
    } catch (_) {}
    dbInstance = null;
  }
}

function saveBridgeSwapRecord(record, customDb = null) {
  const db = customDb || getDb();
  const numAmt = Number(record.amount);
  if (!Number.isFinite(numAmt) || numAmt <= 0) {
    throw new Error(`Invalid bridge swap amount: ${record.amount}`);
  }
  const normHash = (record.txnHash || '').toLowerCase();
  const statusRank = { PENDING: 1, CONFIRMED: 2, DELIVERED: 3, FAUCET_DELIVERED: 3 };
  const nextStatus = String(record.status || 'CONFIRMED').toUpperCase();
  if (!statusRank[nextStatus]) {
    throw new Error(`Invalid bridge swap status: ${nextStatus}`);
  }

  const saveTx = db.transaction(() => {
    const existing = db.prepare('SELECT status FROM bridge_swaps WHERE txn_hash = ?').get(normHash);
    if (existing) {
      const prevRank = statusRank[String(existing.status || '').toUpperCase()] || 0;
      const nextRank = statusRank[nextStatus] || 0;
      if (prevRank > nextRank) {
        throw new Error(`Invalid backward bridge swap status transition for ${normHash}: ${existing.status} -> ${nextStatus}`);
      }
    }
    const stmt = db.prepare(`
      INSERT INTO bridge_swaps (
        txn_hash, swap_id, network, token, amount, sender_address,
        recipient_address, sirius_tx_hash, block_number, confirmations,
        status, auto_detected, timestamp, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(txn_hash) DO UPDATE SET
        status = excluded.status,
        confirmations = MAX(bridge_swaps.confirmations, excluded.confirmations),
        sirius_tx_hash = COALESCE(excluded.sirius_tx_hash, bridge_swaps.sirius_tx_hash)
    `);
    stmt.run(
      normHash,
      record.swapId,
      record.network || 'BSC',
      record.token,
      String(record.amount),
      record.from || record.sender_address || null,
      record.recipient || record.recipient_address,
      record.siriusTxHash || null,
      record.blockNumber || null,
      record.confirmations || 0,
      nextStatus,
      record.autoDetected ? 1 : 0,
      record.timestamp || new Date().toISOString(),
      Date.now()
    );
  });
  saveTx();
}

function getBridgeSwapRecord(txnHash, customDb = null) {
  const db = customDb || getDb();
  return db.prepare('SELECT * FROM bridge_swaps WHERE txn_hash = ?').get((txnHash || '').toLowerCase());
}

function getBridgeRolling24hVolume(tokenSymbol, customDb = null) {
  const db = customDb || getDb();
  const since = Date.now() - 24 * 60 * 60 * 1000;
  const rows = db.prepare(`
    SELECT amount FROM bridge_swaps
    WHERE token = ? AND status IN ('CONFIRMED', 'DELIVERED') AND created_at >= ?
  `).all(tokenSymbol.toUpperCase(), since);
  let total = 0;
  for (const r of rows) {
    total += parseFloat(r.amount) || 0;
  }
  return total;
}

const BRIDGE_TRANSFER_RANK = {
  DETECTED: 1,
  CONFIRMING: 2,
  BURNED: 3,
  QUORUM_SIGNED: 4,
  COMPLETED: 5,
  FAILED_PERMANENT: 6,
};

function upsertBridgeTransfer(record, customDb = null) {
  const db = customDb || getDb();
  const transferId = String(record.transferId || '').trim();
  const sourceTxHash = String(record.sourceTxHash || '').trim().toLowerCase();
  const direction = String(record.direction || '').trim().toUpperCase();
  const nextStatus = String(record.status || 'DETECTED').trim().toUpperCase();
  if (!transferId || !sourceTxHash) throw new Error('transferId and sourceTxHash are required');
  if (direction !== 'BSC_TO_SIRIUS' && direction !== 'SIRIUS_TO_BSC') {
    throw new Error(`Invalid bridge transfer direction: ${direction}`);
  }
  if (!BRIDGE_TRANSFER_RANK[nextStatus]) {
    throw new Error(`Invalid bridge transfer status: ${nextStatus}`);
  }
  const now = Date.now();
  const tx = db.transaction(() => {
    const existing = db.prepare(
      'SELECT status, transfer_id FROM bridge_transfers WHERE transfer_id = ?'
    ).get(transferId);
    if (existing) {
      const prevStatus = String(existing.status || '').toUpperCase();
      if (prevStatus === 'COMPLETED' && nextStatus !== 'COMPLETED') {
        throw new Error(`Cannot mutate COMPLETED bridge transfer ${transferId} to ${nextStatus}`);
      }
      if ((BRIDGE_TRANSFER_RANK[prevStatus] || 0) > (BRIDGE_TRANSFER_RANK[nextStatus] || 0)) {
        throw new Error(`Backward bridge transfer transition rejected for ${transferId}: ${prevStatus} -> ${nextStatus}`);
      }
    }
    db.prepare(`
      INSERT INTO bridge_transfers (
        transfer_id, direction, network_env, token, amount_atomic, amount_wei, fee_wei, net_payout_wei,
        source_tx_hash, source_block, confirmations, source_address, dest_address,
        sirius_burn_tx_hash, dest_tx_hash, proof_json, status, error_message, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(transfer_id) DO UPDATE SET
        confirmations = MAX(bridge_transfers.confirmations, excluded.confirmations),
        source_block = COALESCE(excluded.source_block, bridge_transfers.source_block),
        sirius_burn_tx_hash = COALESCE(excluded.sirius_burn_tx_hash, bridge_transfers.sirius_burn_tx_hash),
        dest_tx_hash = COALESCE(excluded.dest_tx_hash, bridge_transfers.dest_tx_hash),
        proof_json = COALESCE(excluded.proof_json, bridge_transfers.proof_json),
        status = excluded.status,
        error_message = COALESCE(excluded.error_message, bridge_transfers.error_message),
        updated_at = CASE
          WHEN bridge_transfers.status != excluded.status
            OR (excluded.dest_tx_hash IS NOT NULL AND COALESCE(bridge_transfers.dest_tx_hash, '') != excluded.dest_tx_hash)
            OR (excluded.proof_json IS NOT NULL AND COALESCE(bridge_transfers.proof_json, '') != excluded.proof_json)
          THEN excluded.updated_at
          ELSE bridge_transfers.updated_at
        END
    `).run(
      transferId,
      direction,
      String(record.networkEnv || defaultNetworkEnv()),
      String(record.token || '').toUpperCase(),
      String(record.amountAtomic || '0'),
      String(record.amountWei || '0'),
      String(record.feeWei || '0'),
      String(record.netPayoutWei || record.amountWei || '0'),
      sourceTxHash,
      record.sourceBlock != null ? Number(record.sourceBlock) : null,
      Number(record.confirmations || 0),
      record.sourceAddress ? String(record.sourceAddress) : null,
      String(record.destAddress || ''),
      record.siriusBurnTxHash ? String(record.siriusBurnTxHash).toUpperCase() : null,
      record.destTxHash ? String(record.destTxHash) : null,
      record.proofJson ? (typeof record.proofJson === 'string' ? record.proofJson : JSON.stringify(record.proofJson)) : null,
      nextStatus,
      record.errorMessage ? String(record.errorMessage).slice(0, 400) : null,
      record.createdAt || now,
      now
    );
  });
  tx();
  return getBridgeTransferById(transferId, db);
}

function getBridgeTransferBySourceTx(sourceTxHash, customDb = null) {
  const db = customDb || getDb();
  return db.prepare('SELECT * FROM bridge_transfers WHERE source_tx_hash = ?').get(String(sourceTxHash || '').trim().toLowerCase());
}

function listBridgeTransfersBySourceTx(sourceTxHash, customDb = null) {
  const db = customDb || getDb();
  return db
    .prepare('SELECT * FROM bridge_transfers WHERE source_tx_hash = ? ORDER BY transfer_id ASC')
    .all(String(sourceTxHash || '').trim().toLowerCase());
}

/**
 * Atomic SQLite Compare-And-Swap status claim for crash-safe & multi-process bridge settlement.
 * Supports keying by unique transferId (preferred for multi-deposit BSC txs) or sourceTxHash.
 * Returns true ONLY for the single caller whose UPDATE transitioned the row from allowedFromStatuses -> nextStatus.
 */
function claimBridgeTransferTransition(
  { transferId = null, sourceTxHash = null, allowedFromStatuses, nextStatus, confirmations = null },
  customDb = null
) {
  const db = customDb || getDb();
  const cleanId = String(transferId || '').trim();
  const cleanHash = String(sourceTxHash || '').trim().toLowerCase();
  const normNext = String(nextStatus || '').trim().toUpperCase();
  const allowed = (Array.isArray(allowedFromStatuses) ? allowedFromStatuses : [])
    .map((s) => String(s || '').trim().toUpperCase())
    .filter((s) => Boolean(BRIDGE_TRANSFER_RANK[s]));
  if ((!cleanId && !cleanHash) || !BRIDGE_TRANSFER_RANK[normNext] || allowed.length === 0) {
    return false;
  }
  const placeholders = allowed.map(() => '?').join(', ');
  const now = Date.now();
  const confVal = confirmations != null ? Number(confirmations) : null;
  const whereCol = cleanId ? 'transfer_id' : 'source_tx_hash';
  const whereVal = cleanId || cleanHash;
  const info = db
    .prepare(
      `UPDATE bridge_transfers
         SET status = ?,
             confirmations = CASE WHEN ? IS NOT NULL THEN MAX(confirmations, ?) ELSE confirmations END,
             updated_at = ?
       WHERE ${whereCol} = ? AND status IN (${placeholders}) AND dest_tx_hash IS NULL`
    )
    .run(normNext, confVal, confVal, now, whereVal, ...allowed);
  return info.changes === 1;
}

/**
 * Hunt #7 H-1: Write-ahead persistence of Sirius delivery broadcast attempt metadata
 * (and deterministically pre-signed dest_tx_hash when available) BEFORE PUT /transactions.
 * Guarantees that an HTTP timeout / crash / SQLITE_BUSY after broadcast NEVER leaves an
 * un-marked NULL-hash row that could be prematurely released before Catapult deadline expiry.
 */
function recordSiriusDeliveryAttempt(
  { transferId, destTxHash = null, broadcastAttemptedAt = Date.now(), deadlineAt = null },
  customDb = null
) {
  const db = customDb || getDb();
  const cleanId = String(transferId || '').trim();
  if (!cleanId) return false;
  const cleanDest = destTxHash ? String(destTxHash).trim().toUpperCase() : null;
  const attemptTs = Number(broadcastAttemptedAt) || Date.now();
  const proofPayload = JSON.stringify({
    siriusBroadcastAt: attemptTs,
    siriusBroadcastAttemptedAt: attemptTs,
    siriusDeadlineAt: Number(deadlineAt) || null,
    preBroadcastWritten: true,
  });
  const info = db
    .prepare(
      `UPDATE bridge_transfers
         SET dest_tx_hash = COALESCE(?, dest_tx_hash),
             proof_json = ?,
             updated_at = ?
       WHERE transfer_id = ? AND status = 'QUORUM_SIGNED'`
    )
    .run(cleanDest, proofPayload, Date.now(), cleanId);
  return info.changes === 1;
}

/**
 * Safely release a QUORUM_SIGNED claim back to CONFIRMING ONLY when dest_tx_hash IS NULL
 * and the failure occurred strictly BEFORE any Sirius L1 broadcast (prevents permanent stranding
 * while preserving zero double-mint guarantees).
 */
function releaseBridgeTransferClaim(
  { transferId = null, sourceTxHash = null, revertToStatus = 'CONFIRMING' },
  customDb = null
) {
  const db = customDb || getDb();
  const cleanId = String(transferId || '').trim();
  const cleanHash = String(sourceTxHash || '').trim().toLowerCase();
  const normRevert = String(revertToStatus || 'CONFIRMING').trim().toUpperCase();
  if ((!cleanId && !cleanHash) || (normRevert !== 'CONFIRMING' && normRevert !== 'DETECTED')) {
    return false;
  }
  const whereCol = cleanId ? 'transfer_id' : 'source_tx_hash';
  const whereVal = cleanId || cleanHash;
  const info = db
    .prepare(
      `UPDATE bridge_transfers
         SET status = ?,
             updated_at = ?
       WHERE ${whereCol} = ? AND status = 'QUORUM_SIGNED' AND dest_tx_hash IS NULL`
    )
    .run(normRevert, Date.now(), whereVal);
  return info.changes === 1;
}

/**
 * Safely clear a FAILED or cryptographically EXPIRED unconfirmed Sirius delivery tx_hash
 * on a QUORUM_SIGNED BSC_TO_SIRIUS row so the relayer can re-broadcast on a synced node.
 * CAS-guarded by exact expectedDestTxHash and status='QUORUM_SIGNED' (can NEVER touch COMPLETED).
 */
function resetFailedOrExpiredSiriusDelivery(
  { transferId, expectedDestTxHash },
  customDb = null
) {
  const db = customDb || getDb();
  const cleanId = String(transferId || '').trim();
  const cleanDest = String(expectedDestTxHash || '').trim().toUpperCase();
  if (!cleanId || !cleanDest) return false;
  const info = db
    .prepare(
      `UPDATE bridge_transfers
         SET status = 'CONFIRMING',
             dest_tx_hash = NULL,
             proof_json = NULL,
             updated_at = ?
       WHERE transfer_id = ?
         AND UPPER(direction) = 'BSC_TO_SIRIUS'
         AND UPPER(status) = 'QUORUM_SIGNED'
         AND UPPER(dest_tx_hash) = ?`
    )
    .run(Date.now(), cleanId, cleanDest);
  return info.changes === 1;
}

/**
 * Exact BigInt sum of ALL COMPLETED bridge transfers for a given (direction, token, networkEnv)
 * with NO pagination cap (replaces the 200-row clamped listBridgeTransfers scan).
 */
function sumCompletedBridgeTransferAtomic(
  { direction, token, networkEnv = null, excludeTransferId = null },
  customDb = null
) {
  const db = customDb || getDb();
  const normDir = String(direction || '').trim().toUpperCase();
  const normTok = String(token || '').trim().toUpperCase();
  const env = String(networkEnv || defaultNetworkEnv()).trim();
  const rows = db
    .prepare(
      `SELECT transfer_id, amount_atomic
         FROM bridge_transfers
        WHERE UPPER(direction) = ?
          AND UPPER(token) = ?
          AND UPPER(status) = 'COMPLETED'
          AND network_env = ?`
    )
    .all(normDir, normTok, env);
  let total = 0n;
  for (const r of rows) {
    if (excludeTransferId && r.transfer_id === excludeTransferId) continue;
    const raw = String(r.amount_atomic || '').trim();
    if (/^\d+$/.test(raw)) {
      total += BigInt(raw);
    }
  }
  return total;
}

function getBridgeNetOutstandingAtomic(
  { token, networkEnv = null, excludeTransferId = null },
  customDb = null
) {
  const totalIn = sumCompletedBridgeTransferAtomic(
    { direction: 'BSC_TO_SIRIUS', token, networkEnv, excludeTransferId },
    customDb
  );
  const totalOut = sumCompletedBridgeTransferAtomic(
    { direction: 'SIRIUS_TO_BSC', token, networkEnv },
    customDb
  );
  return totalIn > totalOut ? totalIn - totalOut : 0n;
}

function getBridgeCircuitBreakerState(networkEnv = null, customDb = null) {
  const db = customDb || getDb();
  const key = `bridge_circuit_breaker:${String(networkEnv || defaultNetworkEnv()).trim()}`;
  const row = db.prepare('SELECT state_json FROM bridge_kv_state WHERE state_key = ?').get(key);
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.state_json);
    return {
      tripped: Boolean(parsed.tripped),
      reason: parsed.reason || null,
      trippedAt: parsed.trippedAt || null,
    };
  } catch (err) {
    // Fail closed if persisted breaker state is corrupt
    return {
      tripped: true,
      reason: `Corrupt persisted bridge circuit-breaker state (${err.message}) — fail-closed halt`,
      trippedAt: Date.now(),
    };
  }
}

function saveBridgeCircuitBreakerState(networkEnv = null, state = {}, customDb = null) {
  const db = customDb || getDb();
  const key = `bridge_kv_state:${String(networkEnv || defaultNetworkEnv()).trim()}`;
  const breakerKey = `bridge_circuit_breaker:${String(networkEnv || defaultNetworkEnv()).trim()}`;
  void key;
  const payload = JSON.stringify({
    tripped: Boolean(state.tripped),
    reason: state.reason || null,
    trippedAt: state.tripped ? Number(state.trippedAt || Date.now()) : null,
  });
  db.prepare(`
    INSERT INTO bridge_kv_state (state_key, state_json, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(state_key) DO UPDATE SET
      state_json = excluded.state_json,
      updated_at = excluded.updated_at
  `).run(breakerKey, payload, Date.now());
}

function getBridgeTransferById(transferId, customDb = null) {
  const db = customDb || getDb();
  return db.prepare('SELECT * FROM bridge_transfers WHERE transfer_id = ?').get(String(transferId || '').trim());
}

function listBridgeTransfers({ address = null, direction = null, networkEnv = null, limit = 50 } = {}, customDb = null) {
  const db = customDb || getDb();
  const safeLimit = Math.min(200, Math.max(1, Number(limit) || 50));
  const clauses = [];
  const params = [];
  if (networkEnv) {
    clauses.push('network_env = ?');
    params.push(String(networkEnv));
  }
  if (direction) {
    clauses.push('direction = ?');
    params.push(String(direction).toUpperCase());
  }
  if (address) {
    const clean = String(address).replace(/[- ]/g, '').trim();
    clauses.push('(UPPER(dest_address) = UPPER(?) OR UPPER(source_address) = UPPER(?))');
    params.push(clean, clean);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  params.push(safeLimit);
  return db.prepare(`SELECT * FROM bridge_transfers ${where} ORDER BY created_at DESC LIMIT ?`).all(...params);
}

function recordBridgeReserveSnapshot({ networkEnv, solvent, pausedOnBsc = false, snapshot }, customDb = null) {
  const db = customDb || getDb();
  const now = Date.now();
  db.prepare(`
    INSERT INTO bridge_reserves_log (network_env, solvent, paused_on_bsc, snapshot_json, checked_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(
    String(networkEnv || defaultNetworkEnv()),
    solvent ? 1 : 0,
    pausedOnBsc ? 1 : 0,
    typeof snapshot === 'string' ? snapshot : JSON.stringify(snapshot || {}),
    now
  );
  // Keep latest 1000 snapshots bounded
  db.prepare(`
    DELETE FROM bridge_reserves_log WHERE id NOT IN (
      SELECT id FROM bridge_reserves_log ORDER BY id DESC LIMIT 1000
    )
  `).run();
}

function getLatestBridgeReserveSnapshot(networkEnv = null, customDb = null) {
  const db = customDb || getDb();
  const row = networkEnv
    ? db.prepare('SELECT * FROM bridge_reserves_log WHERE network_env = ? ORDER BY id DESC LIMIT 1').get(String(networkEnv))
    : db.prepare('SELECT * FROM bridge_reserves_log ORDER BY id DESC LIMIT 1').get();
  if (!row) return null;
  let parsed = null;
  try { parsed = JSON.parse(row.snapshot_json); } catch (_) {}
  return { ...row, solvent: Boolean(row.solvent), pausedOnBsc: Boolean(row.paused_on_bsc), snapshot: parsed };
}

function getBridgeMeta(metaKey, customDb = null) {
  const db = customDb || getDb();
  const row = db.prepare('SELECT meta_value, updated_at FROM bridge_meta WHERE meta_key = ?').get(String(metaKey || '').trim());
  return row ? row.meta_value : null;
}

function setBridgeMeta(metaKey, metaValue, customDb = null) {
  const db = customDb || getDb();
  const k = String(metaKey || '').trim();
  const v = String(metaValue ?? '').trim();
  if (!k) throw new Error('bridge_meta key is required');
  db.prepare(`
    INSERT INTO bridge_meta (meta_key, meta_value, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(meta_key) DO UPDATE SET
      meta_value = excluded.meta_value,
      updated_at = excluded.updated_at
  `).run(k, v, Date.now());
  return v;
}

/**
 * Migrates legacy unscoped deposit IDs (`IN:<chainId>:<depositId>`) in bridge_transfers
 * to vault-scoped IDs (`IN:<chainId>:<vaultShort8>:<depositId>`) inside a single transaction.
 */
function migrateLegacyDepositTransferIds({ networkEnv, bscChainId, vaultAddress }, customDb = null) {
  const db = customDb || getDb();
  const cleanVault = String(vaultAddress || '').trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(cleanVault)) {
    throw new Error(`Invalid vaultAddress for legacy transfer ID migration: "${vaultAddress}"`);
  }
  const vaultShort = cleanVault.slice(2, 10).toLowerCase();
  const prefix = `IN:${Number(bscChainId)}:`;
  const legacyPattern = new RegExp(`^IN:${Number(bscChainId)}:(\\d+)$`);

  const rows = db
    .prepare("SELECT transfer_id, status FROM bridge_transfers WHERE direction = 'BSC_TO_SIRIUS' AND network_env = ? AND transfer_id LIKE ?")
    .all(String(networkEnv || defaultNetworkEnv()), `${prefix}%`);

  const TERMINAL_STATUSES = new Set(['COMPLETED', 'FAILED', 'FAILED_PERMANENT', 'REFUNDED']);
  const legacyRows = [];
  const nonTerminalLegacy = [];
  for (const r of rows) {
    const m = String(r.transfer_id || '').match(legacyPattern);
    if (!m) continue;
    const status = String(r.status || '').toUpperCase();
    legacyRows.push({ transfer_id: r.transfer_id, depositId: m[1], status });
    if (!TERMINAL_STATUSES.has(status)) {
      nonTerminalLegacy.push(`${r.transfer_id}(${status})`);
    }
  }

  // Fail closed: never rewrite transfer_id while any legacy BSC_TO_SIRIUS deposit is non-terminal,
  // because an in-flight Sirius delivery memo (`BRIDGE:IN:IN:<chain>:<id>`) would no longer match the
  // new vault-scoped needle (`BRIDGE:IN:IN:<chain>:<vault8>:<id>`) and could cause a double delivery!
  if (nonTerminalLegacy.length > 0) {
    throw new Error(
      `FAIL-CLOSED: Cannot migrate legacy deposit transfer_id(s) while non-terminal BSC_TO_SIRIUS row(s) exist: ` +
        `${nonTerminalLegacy.join(', ')}. Wait for in-flight deposits to reach COMPLETED/FAILED/FAILED_PERMANENT/REFUNDED or reconcile ` +
        `manually before upgrading to vault-scoped IDs.`
    );
  }

  let migratedCount = 0;
  const updateStmt = db.prepare('UPDATE bridge_transfers SET transfer_id = ?, updated_at = ? WHERE transfer_id = ?');
  const existsStmt = db.prepare('SELECT 1 FROM bridge_transfers WHERE transfer_id = ?');

  const tx = db.transaction(() => {
    const now = Date.now();
    for (const r of legacyRows) {
      const newId = `IN:${Number(bscChainId)}:${vaultShort}:${r.depositId}`;
      if (existsStmt.get(newId)) continue;
      updateStmt.run(newId, now, r.transfer_id);
      migratedCount += 1;
    }
  });
  tx();
  return { migratedCount, vaultShort };
}

/**
 * Startup Vault Identity Guard:
 * Stores active_vault_address:<networkEnv> in bridge_meta on first boot (and migrates legacy IN:<chainId>:<id> rows).
 * On subsequent boots, REFUSES to start if the configured/manifest vaultAddress differs from the stored one,
 * unless the operator has explicitly run the documented archive step (`scripts/archive_bridge_vault_state.js`).
 */
function assertBridgeVaultMatchesMeta({ networkEnv, bscChainId, vaultAddress }, customDb = null) {
  const db = customDb || getDb();
  const envName = String(networkEnv || defaultNetworkEnv()).trim().toLowerCase();
  const cleanVault = String(vaultAddress || '').trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(cleanVault)) {
    return { ok: true, skipped: true, reason: 'NO_VAULT_CONFIGURED' };
  }
  const normVault = cleanVault.toLowerCase();
  const metaKey = `active_vault_address:${envName}`;
  const stored = getBridgeMeta(metaKey, db);

  if (!stored) {
    // Run legacy migration FIRST so a refusal on non-terminal legacy rows leaves bridge_meta untouched
    const mig = migrateLegacyDepositTransferIds({ networkEnv: envName, bscChainId, vaultAddress: normVault }, db);
    setBridgeMeta(metaKey, normVault, db);
    return { ok: true, initialized: true, vaultAddress: normVault, migratedCount: mig.migratedCount };
  }

  if (stored.toLowerCase() !== normVault) {
    throw new Error(
      `FAIL-CLOSED: Configured BSC Vault (${cleanVault}) differs from stored bridge_meta vault (${stored}) for ${envName}. ` +
        `Refusing to start to prevent depositId/cursor collisions across vault redeploys. ` +
        `Run the documented archive step first: node scripts/archive_bridge_vault_state.js --confirm-archive-vault --network ${envName} --new-vault ${cleanVault}`
    );
  }

  const mig = migrateLegacyDepositTransferIds({ networkEnv: envName, bscChainId, vaultAddress: normVault }, db);
  return { ok: true, initialized: false, vaultAddress: normVault, migratedCount: mig.migratedCount };
}

/**
 * Explicit archive-and-switch step for Vault redeploys:
 * Archives the previous active_vault_address in bridge_meta, migrates any unscoped legacy rows under the old vault,
 * resets the BSC deposit scan cursor so the new vault scans cleanly, and records the new active vault address.
 */
function archiveAndSwitchBridgeVault({ networkEnv, bscChainId, newVaultAddress }, customDb = null) {
  const db = customDb || getDb();
  const envName = String(networkEnv || defaultNetworkEnv()).trim().toLowerCase();
  const cleanNew = String(newVaultAddress || '').trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(cleanNew)) {
    throw new Error(`Invalid newVaultAddress: "${newVaultAddress}"`);
  }
  const normNew = cleanNew.toLowerCase();
  const metaKey = `active_vault_address:${envName}`;
  const oldVault = getBridgeMeta(metaKey, db);

  const result = db.transaction(() => {
    const now = Date.now();
    let migratedLegacy = 0;
    if (oldVault && /^0x[0-9a-fA-F]{40}$/.test(oldVault)) {
      migratedLegacy = migrateLegacyDepositTransferIds(
        { networkEnv: envName, bscChainId, vaultAddress: oldVault },
        db
      ).migratedCount;
      setBridgeMeta(`archived_vault:${envName}:${oldVault.toLowerCase()}:${now}`, oldVault.toLowerCase(), db);
    }
    setBridgeMeta(metaKey, normNew, db);
    // Reset BSC deposit scan cursor(s) for this network so the new vault starts fresh without stale block height
    const delInfo = db
      .prepare('DELETE FROM bridge_cursors WHERE cursor_key LIKE ? OR cursor_key LIKE ? OR cursor_key LIKE ?')
      .run(`bsc_deposits:${envName}:%`, `bsc_deposit_scan:${envName}:%`, `bsc_deposits_${Number(bscChainId)}%`);
    return {
      ok: true,
      networkEnv: envName,
      previousVault: oldVault ? oldVault.toLowerCase() : null,
      activeVault: normNew,
      migratedLegacy,
      cursorsReset: delInfo.changes,
    };
  })();
  return result;
}

function getBridgeCursor(cursorKey, customDb = null) {
  const db = customDb || getDb();
  const row = db.prepare('SELECT block_height FROM bridge_cursors WHERE cursor_key = ?').get(String(cursorKey || ''));
  return row ? Number(row.block_height) : null;
}

function setBridgeCursor(cursorKey, blockHeight, customDb = null) {
  const db = customDb || getDb();
  const h = Number(blockHeight);
  if (!Number.isFinite(h) || h < 0) return;
  db.prepare(`
    INSERT INTO bridge_cursors (cursor_key, block_height, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(cursor_key) DO UPDATE SET
      block_height = MAX(bridge_cursors.block_height, excluded.block_height),
      updated_at = excluded.updated_at
  `).run(String(cursorKey), Math.floor(h), Date.now());
}

const MAX_WATCHED_FORWARDERS = Math.max(50, Number(process.env.BRIDGE_MAX_WATCHED_FORWARDERS) || 500);
const WATCHED_FORWARDER_STALE_TTL_MS = 24 * 60 * 60 * 1000;
const WATCHED_FORWARDER_MIN_EVICT_AGE_MS = 6 * 60 * 60 * 1000;

function hasWatchedBridgeForwarder(siriusAddress, customDb = null) {
  const db = customDb || getDb();
  const sir = String(siriusAddress || '').replace(/[- ]/g, '').trim().toUpperCase();
  if (!sir) return false;
  return Boolean(db.prepare('SELECT 1 FROM bridge_watched_forwarders WHERE sirius_address = ?').get(sir));
}

function registerWatchedBridgeForwarder({ siriusAddress, forwarderAddress, networkEnv }, customDb = null) {
  const db = customDb || getDb();
  const sir = String(siriusAddress || '').replace(/[- ]/g, '').trim().toUpperCase();
  const fwd = String(forwarderAddress || '').trim();
  if (!sir || !fwd) return null;
  const envName = String(networkEnv || defaultNetworkEnv());
  const now = Date.now();

  // Hunt #8 M-2 + Hunt #9 M-1 + rc-11 (Hunt #23 A-1):
  // Keep bridge_watched_forwarders strictly bounded; NEVER evict swept forwarders OR fresh unswept
  // rows (< 6h old), and base eviction strictly on immutable `created_at` so attackers cannot keep
  // squatted rows immortal by re-touching `last_seen_at`!
  const countRow = db.prepare('SELECT COUNT(*) AS cnt FROM bridge_watched_forwarders WHERE network_env = ?').get(envName);
  const existing = db.prepare('SELECT sirius_address FROM bridge_watched_forwarders WHERE sirius_address = ?').get(sir);
  if (!existing && Number(countRow?.cnt || 0) >= MAX_WATCHED_FORWARDERS) {
    db.prepare(
      'DELETE FROM bridge_watched_forwarders WHERE network_env = ? AND last_swept_at IS NULL AND created_at < ?'
    ).run(envName, now - WATCHED_FORWARDER_STALE_TTL_MS);
    const afterPrune = db.prepare('SELECT COUNT(*) AS cnt FROM bridge_watched_forwarders WHERE network_env = ?').get(envName);
    const excess = Number(afterPrune?.cnt || 0) - MAX_WATCHED_FORWARDERS + 1;
    if (excess > 0) {
      db.prepare(`
        DELETE FROM bridge_watched_forwarders
        WHERE sirius_address IN (
          SELECT sirius_address FROM bridge_watched_forwarders
          WHERE network_env = ? AND last_swept_at IS NULL AND created_at < ?
          ORDER BY created_at ASC
          LIMIT ?
        )
      `).run(envName, now - WATCHED_FORWARDER_MIN_EVICT_AGE_MS, excess);
    }
    const finalCount = db.prepare('SELECT COUNT(*) AS cnt FROM bridge_watched_forwarders WHERE network_env = ?').get(envName);
    if (Number(finalCount?.cnt || 0) >= MAX_WATCHED_FORWARDERS) {
      return null;
    }
  }

  db.prepare(`
    INSERT INTO bridge_watched_forwarders (sirius_address, forwarder_address, network_env, created_at, last_seen_at, last_checked_at)
    VALUES (?, ?, ?, ?, ?, 0)
    ON CONFLICT(sirius_address) DO UPDATE SET
      forwarder_address = excluded.forwarder_address,
      network_env = excluded.network_env
  `).run(sir, fwd, envName, now, now);
  return db.prepare('SELECT * FROM bridge_watched_forwarders WHERE sirius_address = ?').get(sir);
}

function listWatchedBridgeForwarders(networkEnv = null, limit = 500, customDb = null) {
  const db = customDb || getDb();
  const safeLimit = Math.min(2000, Math.max(1, Number(limit) || 500));
  if (networkEnv) {
    return db
      .prepare(
        'SELECT * FROM bridge_watched_forwarders WHERE network_env = ? ORDER BY COALESCE(last_checked_at, 0) ASC, COALESCE(NULLIF(last_seen_at, 0), created_at) DESC LIMIT ?'
      )
      .all(String(networkEnv), safeLimit);
  }
  return db
    .prepare(
      'SELECT * FROM bridge_watched_forwarders ORDER BY COALESCE(last_checked_at, 0) ASC, COALESCE(NULLIF(last_seen_at, 0), created_at) DESC LIMIT ?'
    )
    .all(safeLimit);
}

function touchWatchedForwardersChecked(siriusAddresses, customDb = null) {
  if (!Array.isArray(siriusAddresses) || siriusAddresses.length === 0) return 0;
  const db = customDb || getDb();
  const now = Date.now();
  const stmt = db.prepare('UPDATE bridge_watched_forwarders SET last_checked_at = ? WHERE sirius_address = ?');
  const tx = db.transaction((addrs) => {
    let changed = 0;
    for (const raw of addrs) {
      const sir = String(raw || '').replace(/[- ]/g, '').trim().toUpperCase();
      if (!sir) continue;
      changed += stmt.run(now, sir).changes;
    }
    return changed;
  });
  return tx(siriusAddresses);
}

function markForwarderSwept(siriusAddress, customDb = null) {
  const db = customDb || getDb();
  const sir = String(siriusAddress || '').replace(/[- ]/g, '').trim().toUpperCase();
  db.prepare('UPDATE bridge_watched_forwarders SET last_swept_at = ? WHERE sirius_address = ?').run(Date.now(), sir);
}

function listBridgeTransfersByStatus({ direction = null, status, networkEnv = null, limit = 50 } = {}, customDb = null) {
  const db = customDb || getDb();
  const safeLimit = Math.min(200, Math.max(1, Number(limit) || 50));
  const clauses = ['status = ?'];
  const params = [String(status || '').toUpperCase()];
  if (direction) {
    clauses.push('direction = ?');
    params.push(String(direction).toUpperCase());
  }
  if (networkEnv) {
    clauses.push('network_env = ?');
    params.push(String(networkEnv));
  }
  params.push(safeLimit);
  // Hunt #7 M-5: Rotate recovery window by dedicated last_examined_at ASC so stuck rows never
  // permanently starve rows #26+ while keeping updated_at accurate for last state transition time!
  return db
    .prepare(
      `SELECT * FROM bridge_transfers WHERE ${clauses.join(' AND ')} ORDER BY COALESCE(last_examined_at, 0) ASC, created_at ASC LIMIT ?`
    )
    .all(...params);
}

function touchBridgeTransferExaminedAt(transferId, customDb = null) {
  const db = customDb || getDb();
  const cleanId = String(transferId || '').trim();
  if (!cleanId) return false;
  const info = db.prepare('UPDATE bridge_transfers SET last_examined_at = ? WHERE transfer_id = ?').run(Date.now(), cleanId);
  return info.changes === 1;
}

// Backwards-compatible alias delegating to last_examined_at (never clobbers updated_at!)
function touchBridgeTransferUpdatedAt(transferId, customDb = null) {
  return touchBridgeTransferExaminedAt(transferId, customDb);
}

function recordCollectedFee(feeRecord, customDb = null) {
  const db = customDb || getDb();
  const amtAtomic = BigInt(feeRecord.amountAtomic || 0);
  if (amtAtomic <= 0n) return null;
  const stmt = db.prepare(`
    INSERT INTO collected_fees (
      fee_type, mosaic, mosaic_id, amount, amount_atomic, reference_id, caller_key, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const res = stmt.run(
    feeRecord.feeType || 'TRADE',
    (feeRecord.mosaic || 'XPX').toUpperCase(),
    String(feeRecord.mosaicId || ''),
    String(feeRecord.amount || '0'),
    amtAtomic.toString(),
    feeRecord.referenceId || null,
    feeRecord.callerKey || null,
    feeRecord.createdAt || Date.now()
  );
  return res.lastInsertRowid;
}

function getCollectedFeesSummary(customDb = null) {
  const db = customDb || getDb();
  let allRows = [];
  try {
    allRows = db.prepare('SELECT * FROM collected_fees ORDER BY id DESC').all();
  } catch (_) {
    return {
      total: { xpx: '0.0000', usdt: '0.0000', bnb: '0.0000', xpxAtomic: '0', usdtAtomic: '0', bnbAtomic: '0', count: 0 },
      byType: {
        trade: { xpx: '0.0000', usdt: '0.0000', bnb: '0.0000', count: 0 },
        withdrawal: { xpx: '0.0000', usdt: '0.0000', bnb: '0.0000', count: 0 },
        bridge: { xpx: '0.0000', usdt: '0.0000', bnb: '0.0000', count: 0 },
      },
      recent: [],
    };
  }

  let totalXpxAtomic = 0n;
  let totalUsdtAtomic = 0n;
  let totalBnbAtomic = 0n;

  const byType = {
    TRADE: { xpx: 0n, usdt: 0n, bnb: 0n, count: 0 },
    WITHDRAWAL: { xpx: 0n, usdt: 0n, bnb: 0n, count: 0 },
    BRIDGE: { xpx: 0n, usdt: 0n, bnb: 0n, count: 0 },
  };

  for (const r of allRows) {
    const amt = BigInt(r.amount_atomic || '0');
    const mos = (r.mosaic || 'XPX').toUpperCase();
    const type = r.fee_type.startsWith('TRADE') ? 'TRADE' : (r.fee_type === 'WITHDRAWAL' ? 'WITHDRAWAL' : 'BRIDGE');

    if (byType[type]) {
      byType[type].count++;
      if (mos === 'XPX') byType[type].xpx += amt;
      else if (mos === 'USDT') byType[type].usdt += amt;
      else if (mos === 'BNB') byType[type].bnb += amt;
    }

    if (mos === 'XPX') totalXpxAtomic += amt;
    else if (mos === 'USDT') totalUsdtAtomic += amt;
    else if (mos === 'BNB') totalBnbAtomic += amt;
  }

  const recent = allRows.slice(0, 30).map((r) => ({
    id: r.id,
    type: r.fee_type,
    mosaic: r.mosaic,
    amount: r.amount,
    amountAtomic: r.amount_atomic,
    referenceId: r.reference_id,
    callerKey: r.caller_key ? (r.caller_key.slice(0, 8) + '...' + r.caller_key.slice(-6)) : null,
    timestamp: r.created_at,
    time: new Date(r.created_at).toLocaleTimeString(),
  }));

  return {
    total: {
      xpx: (Number(totalXpxAtomic) / 1e6).toFixed(4),
      usdt: (Number(totalUsdtAtomic) / 1e6).toFixed(4),
      bnb: (Number(totalBnbAtomic) / 1e6).toFixed(6),
      xpxAtomic: totalXpxAtomic.toString(),
      usdtAtomic: totalUsdtAtomic.toString(),
      bnbAtomic: totalBnbAtomic.toString(),
      count: allRows.length,
    },
    byType: {
      trade: {
        xpx: (Number(byType.TRADE.xpx) / 1e6).toFixed(4),
        usdt: (Number(byType.TRADE.usdt) / 1e6).toFixed(4),
        bnb: (Number(byType.TRADE.bnb) / 1e6).toFixed(6),
        count: byType.TRADE.count,
      },
      withdrawal: {
        xpx: (Number(byType.WITHDRAWAL.xpx) / 1e6).toFixed(4),
        usdt: (Number(byType.WITHDRAWAL.usdt) / 1e6).toFixed(4),
        bnb: (Number(byType.WITHDRAWAL.bnb) / 1e6).toFixed(6),
        count: byType.WITHDRAWAL.count,
      },
      bridge: {
        xpx: (Number(byType.BRIDGE.xpx) / 1e6).toFixed(4),
        usdt: (Number(byType.BRIDGE.usdt) / 1e6).toFixed(4),
        bnb: (Number(byType.BRIDGE.bnb) / 1e6).toFixed(6),
        count: byType.BRIDGE.count,
      },
    },
    recent,
  };
}

function recordFaucetClaim(recipient, amountXpx, timestamp) {
  const db = getDb();
  const dateStr = new Date(timestamp).toDateString();
  const stmt = db.prepare(`
    INSERT INTO faucet_claims (recipient, last_claim_time, amount_xpx, claim_date)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(recipient) DO UPDATE SET
      last_claim_time = excluded.last_claim_time,
      amount_xpx = excluded.amount_xpx,
      claim_date = excluded.claim_date
  `);
  stmt.run(recipient, timestamp, amountXpx, dateStr);
}

function getLastFaucetClaim(recipient) {
  const db = getDb();
  const row = db.prepare('SELECT last_claim_time FROM faucet_claims WHERE recipient = ?').get(recipient);
  return row ? row.last_claim_time : 0;
}

function getDailyFaucetDisbursed(dateStr) {
  const db = getDb();
  const row = db.prepare('SELECT SUM(amount_xpx) as total FROM faucet_claims WHERE claim_date = ?').get(dateStr);
  return (row && row.total) ? Number(row.total) : 0;
}

// === Smart Trading Account (Solution 2 Model A) Persistence Helpers ===

function saveTradingAccount(rec) {
  const db = getDb();
  const now = Date.now();
  db.prepare(`
    INSERT INTO trading_accounts (
      trading_public_key, trading_address, owner_public_key, owner_address,
      validator_cluster_public_key, validator_cluster_address, min_approval,
      activation_tx_hash, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(trading_public_key) DO UPDATE SET
      validator_cluster_public_key = excluded.validator_cluster_public_key,
      validator_cluster_address = excluded.validator_cluster_address,
      min_approval = excluded.min_approval,
      activation_tx_hash = COALESCE(excluded.activation_tx_hash, trading_accounts.activation_tx_hash),
      status = excluded.status,
      updated_at = excluded.updated_at
  `).run(
    String(rec.tradingPublicKey).toLowerCase(),
    String(rec.tradingAddress).replace(/[- ]/g, '').toUpperCase(),
    String(rec.ownerPublicKey).toLowerCase(),
    String(rec.ownerAddress).replace(/[- ]/g, '').toUpperCase(),
    String(rec.validatorClusterPublicKey).toLowerCase(),
    String(rec.validatorClusterAddress).replace(/[- ]/g, '').toUpperCase(),
    Number(rec.minApproval || 2),
    rec.activationTxHash || null,
    rec.status || 'pending',
    rec.createdAt || now,
    now
  );
  return getTradingAccountByTradingKey(rec.tradingPublicKey);
}

function getTradingAccountByTradingKey(tradingKeyOrAddr) {
  if (!tradingKeyOrAddr) return null;
  const db = getDb();
  const norm = String(tradingKeyOrAddr).replace(/[- ]/g, '').trim();
  if (norm.length === 64) {
    return db.prepare('SELECT * FROM trading_accounts WHERE trading_public_key = ?').get(norm.toLowerCase()) || null;
  }
  return db.prepare('SELECT * FROM trading_accounts WHERE trading_address = ?').get(norm.toUpperCase()) || null;
}

function getTradingAccountByOwner(ownerKeyOrAddr) {
  if (!ownerKeyOrAddr) return null;
  const db = getDb();
  const norm = String(ownerKeyOrAddr).replace(/[- ]/g, '').trim();
  if (norm.length === 64) {
    return db.prepare(
      "SELECT * FROM trading_accounts WHERE owner_public_key = ? AND status IN ('active', 'pending') ORDER BY CASE WHEN status='active' THEN 0 ELSE 1 END, updated_at DESC LIMIT 1"
    ).get(norm.toLowerCase()) || null;
  }
  return db.prepare(
    "SELECT * FROM trading_accounts WHERE owner_address = ? AND status IN ('active', 'pending') ORDER BY CASE WHEN status='active' THEN 0 ELSE 1 END, updated_at DESC LIMIT 1"
  ).get(norm.toUpperCase()) || null;
}

function getTradingAccountsByStatus(status) {
  const db = getDb();
  return db.prepare('SELECT * FROM trading_accounts WHERE status = ?').all(status);
}

function updateTradingAccountStatus(tradingPublicKey, status, activationTxHash = null) {
  const db = getDb();
  const normPk = String(tradingPublicKey).toLowerCase();
  if (status === 'pending') {
    // Never downgrade an already active trading account back to pending
    db.prepare(`
      UPDATE trading_accounts
      SET status = ?, activation_tx_hash = COALESCE(?, activation_tx_hash), updated_at = ?
      WHERE trading_public_key = ? AND status != 'active'
    `).run(status, activationTxHash, Date.now(), normPk);
    return;
  }
  db.prepare(`
    UPDATE trading_accounts
    SET status = ?, activation_tx_hash = COALESCE(?, activation_tx_hash), updated_at = ?
    WHERE trading_public_key = ?
  `).run(status, activationTxHash, Date.now(), normPk);
}

function saveTradingWithdrawal(rec) {
  const db = getDb();
  const now = Date.now();
  db.prepare(`
    INSERT INTO trading_withdrawals (
      withdrawal_id, owner_public_key, trading_public_key, mosaic, mosaic_hex,
      amount_atomic, recipient_address, tx_hash, status, block_height, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(withdrawal_id) DO UPDATE SET
      tx_hash = COALESCE(excluded.tx_hash, trading_withdrawals.tx_hash),
      status = excluded.status,
      block_height = COALESCE(excluded.block_height, trading_withdrawals.block_height),
      updated_at = excluded.updated_at
  `).run(
    rec.withdrawalId,
    String(rec.ownerPublicKey).toLowerCase(),
    String(rec.tradingPublicKey).toLowerCase(),
    rec.mosaic,
    String(rec.mosaicHex).toUpperCase(),
    String(rec.amountAtomic),
    String(rec.recipientAddress).replace(/[- ]/g, '').toUpperCase(),
    rec.txHash || null,
    rec.status || 'pending',
    rec.blockHeight || null,
    rec.createdAt || now,
    now
  );
}

function getPendingTradingWithdrawals(ownerPublicKey) {
  const db = getDb();
  return db.prepare(
    "SELECT * FROM trading_withdrawals WHERE owner_public_key = ? AND status IN ('pending', 'broadcast')"
  ).all(String(ownerPublicKey).toLowerCase());
}

function getAllInFlightTradingWithdrawals() {
  const db = getDb();
  return db.prepare("SELECT * FROM trading_withdrawals WHERE status IN ('pending', 'broadcast')").all();
}

function updateTradingWithdrawalStatus(withdrawalId, status, txHash = null, blockHeight = null) {
  const db = getDb();
  // Forward-only finality guard: never revert a confirmed withdrawal
  db.prepare(`
    UPDATE trading_withdrawals
    SET status = ?, tx_hash = COALESCE(?, tx_hash), block_height = COALESCE(?, block_height), updated_at = ?
    WHERE withdrawal_id = ? AND status != 'confirmed'
  `).run(status, txHash, blockHeight, Date.now(), withdrawalId);
}

function saveTradingSettlement(rec) {
  const db = getDb();
  const now = Date.now();
  db.prepare(`
    INSERT INTO trading_settlements (
      settlement_id, order_id, owner_public_key, trading_public_key, counterparty_key,
      tx_hash, aggregate_payload, required_cosigners_json, collected_cosigs_json,
      transfers_json, delta_json, order_context_json, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(settlement_id) DO UPDATE SET
      tx_hash = COALESCE(excluded.tx_hash, trading_settlements.tx_hash),
      aggregate_payload = excluded.aggregate_payload,
      collected_cosigs_json = excluded.collected_cosigs_json,
      order_context_json = COALESCE(excluded.order_context_json, trading_settlements.order_context_json),
      status = excluded.status,
      updated_at = excluded.updated_at
  `).run(
    rec.settlementId,
    rec.orderId ? String(rec.orderId) : null,
    String(rec.ownerPublicKey).toLowerCase(),
    String(rec.tradingPublicKey).toLowerCase(),
    rec.counterpartyKey ? String(rec.counterpartyKey).toLowerCase() : null,
    rec.txHash || null,
    rec.aggregatePayload,
    JSON.stringify(rec.requiredCosigners || []),
    JSON.stringify(rec.collectedCosigs || []),
    JSON.stringify(rec.transfers || []),
    JSON.stringify(rec.delta || {}),
    rec.orderContext ? JSON.stringify(rec.orderContext) : null,
    rec.status || 'pending_cosign',
    rec.createdAt || now,
    now
  );
  return getTradingSettlement(rec.settlementId);
}

function getTradingSettlement(settlementId) {
  const db = getDb();
  const row = db.prepare('SELECT * FROM trading_settlements WHERE settlement_id = ?').get(settlementId);
  return row ? hydrateSettlementRow(row) : null;
}

function hydrateSettlementRow(row) {
  let orderContext = null;
  try {
    orderContext = row.order_context_json ? JSON.parse(row.order_context_json) : null;
  } catch (_) {}
  return {
    settlementId: row.settlement_id,
    orderId: row.order_id,
    ownerPublicKey: row.owner_public_key,
    tradingPublicKey: row.trading_public_key,
    counterpartyKey: row.counterparty_key,
    txHash: row.tx_hash,
    aggregatePayload: row.aggregate_payload,
    requiredCosigners: JSON.parse(row.required_cosigners_json || '[]'),
    collectedCosigs: JSON.parse(row.collected_cosigs_json || '[]'),
    transfers: JSON.parse(row.transfers_json || '[]'),
    delta: JSON.parse(row.delta_json || '{}'),
    orderContext,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function getPendingSettlementsForOwner(ownerPublicKey) {
  const db = getDb();
  const rows = db.prepare(
    "SELECT * FROM trading_settlements WHERE owner_public_key = ? AND status IN ('pending_cosign', 'ready', 'broadcast') ORDER BY created_at ASC"
  ).all(String(ownerPublicKey).toLowerCase());
  return rows.map(hydrateSettlementRow);
}

function getPendingSettlementsForCosigner(publicKey) {
  const db = getDb();
  const pkLower = String(publicKey || '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(pkLower)) return [];
  const rows = db.prepare(
    `SELECT * FROM trading_settlements
     WHERE status IN ('pending_cosign', 'ready', 'broadcast')
       AND (owner_public_key = ? OR counterparty_key = ? OR LOWER(required_cosigners_json) LIKE ?)
     ORDER BY created_at ASC`
  ).all(pkLower, pkLower, `%${pkLower}%`);
  return rows
    .map(hydrateSettlementRow)
    .filter((s) => (
      s.ownerPublicKey === pkLower ||
      s.counterpartyKey === pkLower ||
      (Array.isArray(s.requiredCosigners) && s.requiredCosigners.some((r) => String(r || '').toLowerCase() === pkLower))
    ));
}

function getRecentSettlementsForCosigner(publicKey, limit = 25) {
  const db = getDb();
  const pkLower = String(publicKey || '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(pkLower)) return [];
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 25));
  const rows = db.prepare(
    `SELECT * FROM trading_settlements
     WHERE (owner_public_key = ? OR counterparty_key = ? OR LOWER(required_cosigners_json) LIKE ?)
     ORDER BY updated_at DESC
     LIMIT ?`
  ).all(pkLower, pkLower, `%${pkLower}%`, safeLimit);
  return rows
    .map(hydrateSettlementRow)
    .filter((s) => (
      s.ownerPublicKey === pkLower ||
      s.counterpartyKey === pkLower ||
      (Array.isArray(s.requiredCosigners) && s.requiredCosigners.some((r) => String(r || '').toLowerCase() === pkLower))
    ));
}

function getAllInFlightTradingSettlements() {
  const db = getDb();
  const rows = db.prepare("SELECT * FROM trading_settlements WHERE status IN ('ready', 'broadcast')").all();
  return rows.map(hydrateSettlementRow);
}

function getAllPendingCosignSettlements() {
  const db = getDb();
  const rows = db.prepare("SELECT * FROM trading_settlements WHERE status = 'pending_cosign' ORDER BY created_at ASC").all();
  return rows.map(hydrateSettlementRow);
}

/**
 * Atomically expire a stuck pending_cosign settlement.
 * Guarded by `WHERE status = 'pending_cosign'` so broadcast/confirmed settlements can NEVER be expired.
 */
function expirePendingCosignSettlement(settlementId) {
  const db = getDb();
  const now = Date.now();
  try {
    const res = db.prepare(`
      UPDATE trading_settlements
      SET status = 'expired', collected_cosigs_json = '[]', updated_at = ?
      WHERE settlement_id = ? AND status = 'pending_cosign'
    `).run(now, settlementId);
    return res.changes === 1;
  } catch (err) {
    if (String(err && err.message || '').includes('CHECK constraint failed')) {
      // Legacy pre-existing DB whose CHECK constraint predates 'expired': fall back safely to terminal 'failed'
      const res = db.prepare(`
        UPDATE trading_settlements
        SET status = 'failed', collected_cosigs_json = '[]', updated_at = ?
        WHERE settlement_id = ? AND status = 'pending_cosign'
      `).run(now, settlementId);
      return res.changes === 1;
    }
    throw err;
  }
}

function updateTradingSettlementStatus(settlementId, status, txHash = null, collectedCosigs = null) {
  const db = getDb();
  // Forward-only finality guard: never overwrite an already confirmed settlement
  if (collectedCosigs !== null) {
    db.prepare(`
      UPDATE trading_settlements
      SET status = ?, tx_hash = COALESCE(?, tx_hash), collected_cosigs_json = ?, updated_at = ?
      WHERE settlement_id = ? AND status != 'confirmed'
    `).run(status, txHash, JSON.stringify(collectedCosigs), Date.now(), settlementId);
  } else {
    db.prepare(`
      UPDATE trading_settlements
      SET status = ?, tx_hash = COALESCE(?, tx_hash), updated_at = ?
      WHERE settlement_id = ? AND status != 'confirmed'
    `).run(status, txHash, Date.now(), settlementId);
  }
}

function updateTradingSettlementPayload(settlementId, { txHash, aggregatePayload, collectedCosigs = [], status = 'pending_cosign' }) {
  const db = getDb();
  // Forward-only finality guard: never rebuild/overwrite a confirmed settlement
  db.prepare(`
    UPDATE trading_settlements
    SET tx_hash = ?, aggregate_payload = ?, collected_cosigs_json = ?, status = ?, updated_at = ?
    WHERE settlement_id = ? AND status != 'confirmed'
  `).run(txHash, aggregatePayload, JSON.stringify(collectedCosigs), status, Date.now(), settlementId);
  return getTradingSettlement(settlementId);
}

function getCosignDefaulterPenalty(ownerPublicKey) {
  const db = getDb();
  const key = String(ownerPublicKey || '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(key)) return null;
  const row = db.prepare(
    'SELECT owner_public_key, strikes, cooldown_until, last_default_at, updated_at FROM cosign_defaulter_penalties WHERE owner_public_key = ?'
  ).get(key);
  if (!row) return null;
  return {
    ownerPublicKey: row.owner_public_key,
    strikes: Math.max(0, Math.trunc(Number(row.strikes) || 0)),
    cooldownUntil: Math.max(0, Math.trunc(Number(row.cooldown_until) || 0)),
    lastDefaultAt: Math.max(0, Math.trunc(Number(row.last_default_at) || 0)),
    updatedAt: Math.max(0, Math.trunc(Number(row.updated_at) || 0)),
  };
}

function recordCosignDefaulterStrikeAtomic(
  ownerPublicKey,
  {
    now = Date.now(),
    decayMs = 24 * 60 * 60 * 1000,
    baseCooldownMs = 5 * 60 * 1000,
    maxCooldownMs = 60 * 60 * 1000,
    maxStrikes = 100,
  } = {}
) {
  const db = getDb();
  const key = String(ownerPublicKey || '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(key)) return null;
  const safeNow = Number.isFinite(Number(now)) && Number(now) > 0 ? Math.trunc(Number(now)) : Date.now();
  const safeBase = Math.max(0, Math.trunc(Number(baseCooldownMs) || 0));
  const safeMaxCd = Math.max(safeBase, Math.trunc(Number(maxCooldownMs) || safeBase));
  const safeDecay = Math.max(1000, Math.trunc(Number(decayMs) || 24 * 60 * 60 * 1000));
  const safeMaxStrikes = Math.max(1, Math.trunc(Number(maxStrikes) || 100));

  const tx = db.transaction(() => {
    const row = db.prepare(
      'SELECT strikes, cooldown_until, last_default_at FROM cosign_defaulter_penalties WHERE owner_public_key = ?'
    ).get(key);
    const prevStrikes = Math.max(0, Math.trunc(Number(row && row.strikes) || 0));
    const prevLast = Math.max(0, Math.trunc(Number(row && row.last_default_at) || 0));
    const prevCooldownUntil = Math.max(0, Math.trunc(Number(row && row.cooldown_until) || 0));

    // Decay strikes only if > decayMs elapsed in forward time (immune to negative clock skew)
    const decayedStrikes = prevLast > 0 && safeNow > prevLast && (safeNow - prevLast) > safeDecay ? 0 : prevStrikes;
    const strikes = Math.min(safeMaxStrikes, decayedStrikes + 1);
    const mult = strikes === 1 ? 1 : (strikes === 2 ? 3 : 12);
    const cooldownMs = Math.min(safeMaxCd, safeBase * mult);
    // Never shorten an active cooldown if clock skew occurs
    const cooldownUntil = Math.max(prevCooldownUntil, safeNow + cooldownMs);

    db.prepare(`
      INSERT INTO cosign_defaulter_penalties (owner_public_key, strikes, cooldown_until, last_default_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(owner_public_key) DO UPDATE SET
        strikes = excluded.strikes,
        cooldown_until = excluded.cooldown_until,
        last_default_at = excluded.last_default_at,
        updated_at = excluded.updated_at
    `).run(key, strikes, cooldownUntil, safeNow, safeNow);

    return { strikes, cooldownUntil, lastDefaultAt: safeNow };
  });

  return tx.immediate();
}

function getSettlementRebuildMeta(settlementId) {
  const db = getDb();
  const id = String(settlementId || '').trim();
  if (!id) return { count: 0, lastRebuiltAt: 0 };
  const row = db.prepare(
    'SELECT rebuild_count, last_rebuilt_at FROM settlement_rebuild_meta WHERE settlement_id = ?'
  ).get(id);
  if (!row) return { count: 0, lastRebuiltAt: 0 };
  return {
    count: Math.max(0, Math.trunc(Number(row.rebuild_count) || 0)),
    lastRebuiltAt: Math.max(0, Math.trunc(Number(row.last_rebuilt_at) || 0)),
  };
}

function incrementSettlementRebuildMeta(settlementId, now = Date.now()) {
  const db = getDb();
  const id = String(settlementId || '').trim();
  if (!id) return { count: 0, lastRebuiltAt: 0 };
  const safeNow = Number.isFinite(Number(now)) && Number(now) > 0 ? Math.trunc(Number(now)) : Date.now();
  const tx = db.transaction(() => {
    const row = db.prepare(
      'SELECT rebuild_count FROM settlement_rebuild_meta WHERE settlement_id = ?'
    ).get(id);
    const nextCount = Math.max(0, Math.trunc(Number(row && row.rebuild_count) || 0)) + 1;
    db.prepare(`
      INSERT INTO settlement_rebuild_meta (settlement_id, rebuild_count, last_rebuilt_at, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(settlement_id) DO UPDATE SET
        rebuild_count = excluded.rebuild_count,
        last_rebuilt_at = excluded.last_rebuilt_at,
        updated_at = excluded.updated_at
    `).run(id, nextCount, safeNow, safeNow);
    return { count: nextCount, lastRebuiltAt: safeNow };
  });
  return tx.immediate();
}

function deleteSettlementRebuildMeta(settlementId) {
  const db = getDb();
  const id = String(settlementId || '').trim();
  if (!id) return;
  db.prepare('DELETE FROM settlement_rebuild_meta WHERE settlement_id = ?').run(id);
}

let nonceConsumeCounter = 0;

/**
 * Atomically check and record a replay-protection nonce in SQLite using BEGIN IMMEDIATE.
 * Returns { accepted: true } if newly consumed, or { accepted: false } if unexpired replay.
 */
function consumeReplayNonceAtomic(callerKey, nonce, expiryMs, now = Date.now()) {
  const db = getDb();
  const key = String(callerKey || '').trim().toLowerCase();
  const nonceStr = String(nonce ?? '').trim();
  const safeNow = Number.isFinite(Number(now)) && Number(now) > 0 ? Math.trunc(Number(now)) : Date.now();
  const safeExp = Math.trunc(Number(expiryMs) || 0);
  if (!key || !nonceStr || nonceStr.length > 128 || safeExp <= safeNow) {
    return { accepted: false, reason: 'invalid_or_expired' };
  }

  const tx = db.transaction(() => {
    const existing = db.prepare(
      'SELECT expiry_ms FROM used_nonces WHERE caller_key = ? AND nonce = ?'
    ).get(key, nonceStr);
    if (existing && Math.trunc(Number(existing.expiry_ms) || 0) > safeNow) {
      return { accepted: false, reason: 'replay' };
    }
    db.prepare(`
      INSERT OR REPLACE INTO used_nonces (caller_key, nonce, expiry_ms, created_at)
      VALUES (?, ?, ?, ?)
    `).run(key, nonceStr, safeExp, safeNow);

    nonceConsumeCounter++;
    if (nonceConsumeCounter % 250 === 0) {
      db.prepare('DELETE FROM used_nonces WHERE expiry_ms <= ?').run(safeNow);
    }
    return { accepted: true };
  });

  return tx.immediate();
}

function pruneExpiredNonces(now = Date.now()) {
  const db = getDb();
  const safeNow = Number.isFinite(Number(now)) && Number(now) > 0 ? Math.trunc(Number(now)) : Date.now();
  const res = db.prepare('DELETE FROM used_nonces WHERE expiry_ms <= ?').run(safeNow);
  return res.changes || 0;
}

function importLegacyUsedNonces(noncesObj, now = Date.now()) {
  if (!noncesObj || typeof noncesObj !== 'object') return 0;
  const db = getDb();
  const safeNow = Number.isFinite(Number(now)) && Number(now) > 0 ? Math.trunc(Number(now)) : Date.now();
  const insertStmt = db.prepare(`
    INSERT OR IGNORE INTO used_nonces (caller_key, nonce, expiry_ms, created_at)
    VALUES (?, ?, ?, ?)
  `);
  let imported = 0;
  const tx = db.transaction(() => {
    for (const [rawKey, mapObj] of Object.entries(noncesObj)) {
      if (!mapObj || typeof mapObj !== 'object') continue;
      const key = String(rawKey).trim().toLowerCase();
      if (!key) continue;
      for (const [nStr, exp] of Object.entries(mapObj)) {
        const expMs = Math.trunc(Number(exp) || 0);
        if (expMs > safeNow) {
          const r = insertStmt.run(key, String(nStr), expMs, safeNow);
          if (r.changes > 0) imported++;
        }
      }
    }
  });
  tx.immediate();
  return imported;
}

function hydrateCodRow(row) {
  if (!row) return null;
  let markets = ['XPX/USDT', 'XPX/BNB'];
  try {
    const parsed = JSON.parse(row.markets_json || '["XPX/USDT","XPX/BNB"]');
    if (Array.isArray(parsed)) {
      const cleaned = parsed.map((m) => (typeof m === 'string' ? m.trim() : '')).filter(Boolean);
      if (cleaned.length > 0) markets = cleaned;
    }
  } catch (_) {}
  return {
    publicKey: row.caller_key,
    timeoutMs: Math.max(1000, Math.trunc(Number(row.timeout_ms) || 10000)),
    lastHeartbeat: Math.max(0, Math.trunc(Number(row.last_heartbeat) || 0)),
    registeredAt: Math.max(0, Math.trunc(Number(row.registered_at) || 0)),
    markets,
    heartbeatCount: Math.max(0, Math.trunc(Number(row.heartbeat_count) || 0)),
    updatedAt: Math.max(0, Math.trunc(Number(row.updated_at) || 0)),
  };
}

function upsertCodRegistrationAtomic(callerKey, { timeoutMs, markets, now = Date.now() }) {
  const db = getDb();
  const key = String(callerKey || '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(key)) return null;
  const safeNow = Number.isFinite(Number(now)) && Number(now) > 0 ? Math.trunc(Number(now)) : Date.now();
  const safeTimeout = Math.max(1000, Math.min(120000, Math.trunc(Number(timeoutMs) || 10000)));
  const filteredMarkets = Array.isArray(markets)
    ? markets.map((m) => (typeof m === 'string' ? m.trim() : '')).filter(Boolean)
    : [];
  const cleanMarkets = filteredMarkets.length > 0 ? filteredMarkets : ['XPX/USDT'];

  const tx = db.transaction(() => {
    const prev = db.prepare(
      'SELECT registered_at, heartbeat_count FROM cod_registrations WHERE caller_key = ?'
    ).get(key);
    const registeredAt = prev ? Math.max(0, Math.trunc(Number(prev.registered_at) || safeNow)) : safeNow;
    const heartbeatCount = (prev ? Math.max(0, Math.trunc(Number(prev.heartbeat_count) || 0)) : 0) + 1;
    db.prepare(`
      INSERT INTO cod_registrations (caller_key, timeout_ms, last_heartbeat, registered_at, markets_json, heartbeat_count, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(caller_key) DO UPDATE SET
        timeout_ms = excluded.timeout_ms,
        last_heartbeat = excluded.last_heartbeat,
        markets_json = excluded.markets_json,
        heartbeat_count = excluded.heartbeat_count,
        updated_at = excluded.updated_at
    `).run(key, safeTimeout, safeNow, registeredAt, JSON.stringify(cleanMarkets), heartbeatCount, safeNow);
    return {
      publicKey: key,
      timeoutMs: safeTimeout,
      lastHeartbeat: safeNow,
      registeredAt,
      markets: cleanMarkets,
      heartbeatCount,
    };
  });

  return tx.immediate();
}

function getCodRegistration(callerKey) {
  const db = getDb();
  const key = String(callerKey || '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(key)) return null;
  const row = db.prepare('SELECT * FROM cod_registrations WHERE caller_key = ?').get(key);
  return hydrateCodRow(row);
}

function getAllCodRegistrations() {
  const db = getDb();
  const rows = db.prepare('SELECT * FROM cod_registrations ORDER BY last_heartbeat ASC').all();
  return rows.map(hydrateCodRow);
}

function deleteCodRegistration(callerKey) {
  const db = getDb();
  const key = String(callerKey || '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(key)) return false;
  const res = db.prepare('DELETE FROM cod_registrations WHERE caller_key = ?').run(key);
  return res.changes > 0;
}

/**
 * Atomically claim (select + delete) all expired COD registrations inside BEGIN IMMEDIATE
 * so overlapping watchdog ticks or restarts never double-trigger cancellations.
 */
function claimExpiredCodRegistrations(now = Date.now()) {
  const db = getDb();
  const safeNow = Number.isFinite(Number(now)) && Number(now) > 0 ? Math.trunc(Number(now)) : Date.now();
  const tx = db.transaction(() => {
    const expiredRows = db.prepare(
      'SELECT * FROM cod_registrations WHERE (? - last_heartbeat) > timeout_ms'
    ).all(safeNow);
    if (expiredRows.length === 0) return [];
    const delStmt = db.prepare('DELETE FROM cod_registrations WHERE caller_key = ? AND (? - last_heartbeat) > timeout_ms');
    const claimed = [];
    for (const row of expiredRows) {
      const r = delStmt.run(row.caller_key, safeNow);
      if (r.changes > 0) {
        claimed.push(hydrateCodRow(row));
      }
    }
    return claimed;
  });
  return tx.immediate();
}

module.exports = {
  DB_FILE,
  getDb,
  closeDb,
  getDeposit,
  getLedgerCredit,
  reserveDepositPending,
  confirmDeposit,
  clearPendingDeposit,
  markDepositRefunding,
  markDepositRefunded,
  getWithdrawal,
  saveWithdrawalRecord,
  getAllPendingWithdrawals,
  getDbAccountBalance,
  updateDbAccountBalance,
  saveBridgeSwapRecord,
  getBridgeSwapRecord,
  getBridgeRolling24hVolume,
  BRIDGE_TRANSFER_RANK,
  upsertBridgeTransfer,
  claimBridgeTransferTransition,
  recordSiriusDeliveryAttempt,
  releaseBridgeTransferClaim,
  resetFailedOrExpiredSiriusDelivery,
  sumCompletedBridgeTransferAtomic,
  getBridgeNetOutstandingAtomic,
  getBridgeCircuitBreakerState,
  saveBridgeCircuitBreakerState,
  getBridgeTransferBySourceTx,
  listBridgeTransfersBySourceTx,
  getBridgeTransferById,
  listBridgeTransfers,
  listBridgeTransfersByStatus,
  touchBridgeTransferExaminedAt,
  touchBridgeTransferUpdatedAt,
  recordBridgeReserveSnapshot,
  getLatestBridgeReserveSnapshot,
  getBridgeMeta,
  setBridgeMeta,
  migrateLegacyDepositTransferIds,
  assertBridgeVaultMatchesMeta,
  archiveAndSwitchBridgeVault,
  getBridgeCursor,
  setBridgeCursor,
  hasWatchedBridgeForwarder,
  registerWatchedBridgeForwarder,
  listWatchedBridgeForwarders,
  touchWatchedForwardersChecked,
  markForwarderSwept,
  recordCollectedFee,
  getCollectedFeesSummary,
  recordFaucetClaim,
  getLastFaucetClaim,
  getDailyFaucetDisbursed,
  saveTradingAccount,
  getTradingAccountByTradingKey,
  getTradingAccountByOwner,
  getTradingAccountsByStatus,
  updateTradingAccountStatus,
  saveTradingWithdrawal,
  getPendingTradingWithdrawals,
  getAllInFlightTradingWithdrawals,
  updateTradingWithdrawalStatus,
  saveTradingSettlement,
  getTradingSettlement,
  getPendingSettlementsForOwner,
  getPendingSettlementsForCosigner,
  getRecentSettlementsForCosigner,
  getAllInFlightTradingSettlements,
  getAllPendingCosignSettlements,
  expirePendingCosignSettlement,
  updateTradingSettlementStatus,
  updateTradingSettlementPayload,
  getCosignDefaulterPenalty,
  recordCosignDefaulterStrikeAtomic,
  getSettlementRebuildMeta,
  incrementSettlementRebuildMeta,
  deleteSettlementRebuildMeta,
  consumeReplayNonceAtomic,
  pruneExpiredNonces,
  importLegacyUsedNonces,
  upsertCodRegistrationAtomic,
  getCodRegistration,
  getAllCodRegistrations,
  deleteCodRegistration,
  claimExpiredCodRegistrations,
};
