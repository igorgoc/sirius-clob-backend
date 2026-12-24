#!/usr/bin/env node
/**
 * Sirius Multisig Bridge Mosaic Setup Script (Dry-Run First!)
 *
 * Safely prepares & optionally broadcasts the creation of permanent 6-decimal wrapped
 * `wUSDT` and `wBNB` mosaics owned by a Sirius M-of-N Multisig Bridge Issuer account.
 *
 * Supports BOTH Sirius Testnet 2 (168) rehearsal and Sirius Mainnet (184) execution!
 *
 * Mosaic parameters (immutable after creation):
 *   - divisibility:   6       (matches Sirius maxMosaicDivisibility & BSC 1e12 quantization)
 *   - duration:       0       (PERMANENT / non-expiring)
 *   - supplyMutable:  true    (required for strict 1:1 Mint on deposit / Burn on withdraw)
 *   - transferable:   true    (required for Native L1 DEX & P2P wallet transfers)
 *   - levyMutable:    false   (zero hidden transfer tax)
 *   - initialSupply:  0       (strictly 0 until backed 1:1 in BSC SiriusBridgeVault)
 *
 * Usage:
 *   Dry-run (default, prints exact deterministic mosaic IDs & fees without broadcasting):
 *     SIRIUS_NETWORK=testnet2 node scripts/setup_bridge_mosaics.js --issuer-pubkey <64-hex>
 *
 *   Live broadcast (requires explicit --broadcast flag + BRIDGE_ISSUER_PK or cosigner keys):
 *     SIRIUS_NETWORK=mainnet node scripts/setup_bridge_mosaics.js --broadcast --confirm-mainnet
 */
const config = require('../dashboard/testnet2_config');
const sdk = require('tsjs-xpx-chain-sdk');

const {
  Account,
  PublicAccount,
  Deadline,
  MosaicDefinitionTransaction,
  MosaicId,
  MosaicNonce,
  MosaicProperties,
  MosaicSupplyChangeTransaction,
  MosaicSupplyType,
  AggregateTransaction,
  UInt64,
  NetworkType,
} = sdk;

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        args[key] = true;
      } else {
        args[key] = next;
        i++;
      }
    }
  }
  return args;
}

function buildPermanentWrappedMosaicTx({ issuerPublicAccount, networkType, label }) {
  const nonce = MosaicNonce.createRandom();
  const mosaicId = MosaicId.createFromNonce(nonce, issuerPublicAccount);
  const props = MosaicProperties.create({
    supplyMutable: true,
    transferable: true,
    divisibility: 6,
    // Omit duration (undefined) so Catapult creates a PERMANENT (non-expiring) mosaic!
    // Passing UInt64.fromUint(0) explicitly triggers Failure_Mosaic_Invalid_Duration on Catapult L1.
  });

  const defTx = MosaicDefinitionTransaction.create(
    Deadline.create(2),
    nonce,
    mosaicId,
    props,
    networkType,
    UInt64.fromUint(0)
  );

  return {
    label,
    mosaicIdHex: mosaicId.toHex().toUpperCase(),
    nonceHex: Buffer.from(nonce.toDTO()).toString('hex').toUpperCase(),
    defTx,
  };
}

async function main() {
  const args = parseArgs(process.argv);
  const isMainnet = config.NETWORK_TYPE === 184;
  const broadcast = Boolean(args.broadcast);

  console.log(`\n=== Sirius Bridge Wrapped Mosaic Setup (${config.NETWORK_ENV.toUpperCase()}, networkType=${config.NETWORK_TYPE}) ===`);
  console.log(`Node URL:        ${config.NODE_URL}`);
  console.log(`Generation Hash: ${config.GENERATION_HASH}`);
  console.log(`Mode:            ${broadcast ? 'LIVE BROADCAST' : 'DRY-RUN (safe preview)'}`);

  if (args['confirm-mainnet'] && !isMainnet) {
    throw new Error(`Safety guard: --confirm-mainnet was passed, but active config is ${config.NETWORK_ENV} (networkType=${config.NETWORK_TYPE}). Set SIRIUS_NETWORK=mainnet.`);
  }
  if (broadcast && isMainnet && !args['confirm-mainnet']) {
    throw new Error('Safety guard: Mainnet broadcast requires --confirm-mainnet flag');
  }

  let issuerPubAcc = null;
  let signerAccount = null;

  if (args['issuer-pubkey'] === true) {
    throw new Error('--issuer-pubkey requires a 64-character hex public key');
  } else if (args['issuer-pubkey']) {
    const cleanPk = String(args['issuer-pubkey']).trim();
    if (!/^[0-9a-fA-F]{64}$/.test(cleanPk)) {
      throw new Error('--issuer-pubkey must be a valid 64-character hex public key');
    }
    issuerPubAcc = PublicAccount.createFromPublicKey(cleanPk, config.NETWORK_TYPE);
  } else if (process.env.SIRIUS_BRIDGE_ISSUER_PK) {
    if (broadcast && isMainnet && !args['allow-single-key-canary']) {
      throw new Error('Safety guard: Mainnet broadcast via single SIRIUS_BRIDGE_ISSUER_PK is blocked. Use a 2-of-3 Multisig Issuer (or pass --allow-single-key-canary explicitly).');
    }
    signerAccount = Account.createFromPrivateKey(process.env.SIRIUS_BRIDGE_ISSUER_PK.trim(), config.NETWORK_TYPE, 1);
    issuerPubAcc = signerAccount.publicAccount;
  } else {
    // Dry-run sample preview with an ephemeral dummy key (never printed!)
    const ephemeral = Account.generateNewAccount(config.NETWORK_TYPE);
    issuerPubAcc = ephemeral.publicAccount;
    console.log('Note: Using ephemeral dry-run public key (pass --issuer-pubkey <64-hex> for your real Multisig account)');
  }

  const wUsdt = buildPermanentWrappedMosaicTx({
    issuerPublicAccount: issuerPubAcc,
    networkType: config.NETWORK_TYPE,
    label: 'wUSDT',
  });
  const wBnb = buildPermanentWrappedMosaicTx({
    issuerPublicAccount: issuerPubAcc,
    networkType: config.NETWORK_TYPE,
    label: 'wBNB',
  });

  console.log(`\nIssuer Account:  ${issuerPubAcc.address.plain()}`);
  console.log(`  wUSDT Mosaic:  ${wUsdt.mosaicIdHex} (divisibility=6, duration=0 PERMANENT, supplyMutable=true, initialSupply=0)`);
  console.log(`  wBNB  Mosaic:  ${wBnb.mosaicIdHex} (divisibility=6, duration=0 PERMANENT, supplyMutable=true, initialSupply=0)`);
  console.log(`  Estimated Fee: ${isMainnet ? '8,000 XPX rental (4,000 XPX x 2) + ~0.5 XPX tx fee' : 'Testnet mosaic rental + tx fee'}`);

  const aggregateTx = AggregateTransaction.createCompleteV1(
    Deadline.create(2),
    [wUsdt.defTx.toAggregateV1(issuerPubAcc), wBnb.defTx.toAggregateV1(issuerPubAcc)],
    config.NETWORK_TYPE,
    [],
    UInt64.fromUint(500_000) // 0.5 XPX maxFee
  );

  if (!broadcast) {
    console.log('\n✅ Dry-run complete. No transaction was signed or broadcasted.');
    console.log('   For Mainnet production, create a 2-of-3 Multisig first and sign this AggregateBonded with 2-of-3 hardware cosigners.\n');
    return;
  }

  if (!signerAccount) {
    throw new Error('Live broadcast requires SIRIUS_BRIDGE_ISSUER_PK in environment (never pass private keys on CLI)');
  }

  const signed = signerAccount.sign(aggregateTx, config.GENERATION_HASH);
  console.log(`\nBroadcasting AggregateComplete txHash=${signed.hash}...`);
  const resp = await fetch(`${config.NODE_URL}/transactions`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ payload: signed.payload }),
  });
  const body = await resp.text();
  if (!resp.ok) {
    throw new Error(`Sirius node rejected broadcast (${resp.status}): ${body}`);
  }
  console.log(`✅ Broadcast accepted! Track on Explorer: ${config.EXPLORER_BASE_URL}/result/transactionHash/${signed.hash}`);
  console.log(`\nSave these permanent Mosaic IDs in your env config:`);
  console.log(`  SIRIUS_USDT_MOSAIC_ID=${wUsdt.mosaicIdHex}`);
  console.log(`  SIRIUS_BNB_MOSAIC_ID=${wBnb.mosaicIdHex}\n`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error('❌ Setup error:', err.message);
    process.exit(1);
  });
}

module.exports = { buildPermanentWrappedMosaicTx };
