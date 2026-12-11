#!/usr/bin/env node
'use strict';

/**
 * Explicit Vault Redeploy Archive & Switch CLI (RC-1)
 *
 * When SiriusBridgeVault is redeployed at a new address, clob-api REFUSES to start
 * if bridge_meta.active_vault_address:<networkEnv> differs from the manifest/configured vault.
 *
 * This script:
 *  1. Takes a consistent SQLite snapshot (VACUUM INTO) before mutating bridge_meta.
 *  2. Migrates any unscoped legacy IN:<chainId>:<depositId> rows under the old vault tag.
 *  3. Archives the old vault address in bridge_meta and switches active_vault_address to --new-vault.
 *  4. Resets the BSC deposit block scan cursor so the new vault starts cleanly.
 *
 * Usage:
 *   node scripts/archive_bridge_vault_state.js --confirm-archive-vault --network testnet2 --new-vault 0x...
 */

const fs = require('fs');
const path = require('path');
const clobDb = require('../dashboard/clob_db');

function parseArgs(argv) {
  const out = { confirm: false, network: process.env.SIRIUS_NETWORK || 'testnet2', newVault: '', dbPath: null };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--confirm-archive-vault') out.confirm = true;
    else if (a === '--network' && argv[i + 1]) out.network = argv[++i];
    else if (a === '--new-vault' && argv[i + 1]) out.newVault = argv[++i];
    else if (a === '--db' && argv[i + 1]) out.dbPath = argv[++i];
  }
  return out;
}

function main() {
  const args = parseArgs(process.argv);
  if (!args.confirm) {
    console.error('[REFUSED] Pass --confirm-archive-vault to confirm archiving the previous vault state.');
    process.exit(1);
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(args.newVault)) {
    console.error(`[REFUSED] Pass a valid --new-vault 0x... address (got "${args.newVault}").`);
    process.exit(1);
  }
  const networkEnv = String(args.network || 'testnet2').trim().toLowerCase();
  const bscChainId = networkEnv === 'mainnet' ? 56 : 97;

  const db = clobDb.getDb(args.dbPath || undefined);
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const dbDir = path.dirname(db.name || path.join(__dirname, '..', 'cluster', 'clob_state.db'));
  const backupPath = path.join(dbDir, `pre-vault-archive-${networkEnv}-${stamp}.db`);
  if (db.name && db.name !== ':memory:') {
    fs.mkdirSync(dbDir, { recursive: true });
    db.exec(`VACUUM INTO '${backupPath.replace(/'/g, "''")}'`);
    try { fs.chmodSync(backupPath, 0o600); } catch (_) {}
    console.log(`[OK] Consistent SQLite snapshot saved before vault archive: ${backupPath}`);
  }

  const res = clobDb.archiveAndSwitchBridgeVault(
    { networkEnv, bscChainId, newVaultAddress: args.newVault },
    db
  );
  console.log('[OK] Bridge vault archived and switched:', JSON.stringify(res, null, 2));
}

if (require.main === module) {
  main();
}
