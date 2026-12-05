#!/usr/bin/env node
/**
 * Zero-Key Emergency Pause Drill Helper (Item D)
 *
 * Prepares the exact unsigned SiriusBridgeVault.pause() transaction payload
 * (target, calldata, chainId, BscScan Write URL, EIP-681 URI) for signing
 * from an offline Guardian hardware or mobile wallet.
 *
 * NEVER reads any private key (refuses to run if any *_PK env var is set).
 *
 * Usage:
 *   node scripts/pause_drill.js --network bscTestnet --vault 0x...
 *   node scripts/pause_drill.js --network bscMainnet --vault 0x...
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { ethers } = require('ethers');

const FORBIDDEN_KEY_PATTERN = /(?:_PK$|PRIVATE_KEY|MNEMONIC)/i;

function assertZeroKeys(env = process.env) {
  const present = Object.keys(env).filter(
    (k) => FORBIDDEN_KEY_PATTERN.test(k) && String(env[k] || '').trim().length > 0
  );
  if (present.length > 0) {
    throw new Error(
      `REFUSED: pause_drill.js must NEVER read or run with private keys in env (found: ${present.join(', ')})`
    );
  }
}

function parseArgs(argv) {
  const out = { network: 'bscTestnet', vault: '' };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--network' && argv[i + 1]) out.network = argv[++i];
    else if (argv[i] === '--vault' && argv[i + 1]) out.vault = argv[++i];
  }
  return out;
}

function buildPauseTx({ network = 'bscTestnet', vaultAddress = '' } = {}) {
  const isMainnet = network === 'bscMainnet' || network === 'mainnet' || network === '56';
  const chainId = isMainnet ? 56 : 97;
  const explorerBase = isMainnet ? 'https://bscscan.com' : 'https://testnet.bscscan.com';

  let resolvedVault = String(vaultAddress || '').trim();
  if (!resolvedVault) {
    const manifestPath = path.join(
      __dirname,
      '..',
      'contracts',
      'bsc-bridge',
      'deployments',
      `${isMainnet ? 'bscMainnet' : 'bscTestnet'}.json`
    );
    if (fs.existsSync(manifestPath)) {
      const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (m && ethers.isAddress(m.vaultAddress)) resolvedVault = m.vaultAddress;
    }
  }
  if (!ethers.isAddress(resolvedVault)) {
    throw new Error('Provide a valid --vault 0x... address (or ensure deployment manifest exists).');
  }

  const checksummedVault = ethers.getAddress(resolvedVault);
  const iface = new ethers.Interface(['function pause()']);
  const calldata = iface.encodeFunctionData('pause', []);

  return {
    network: isMainnet ? 'bscMainnet' : 'bscTestnet',
    chainId,
    to: checksummedVault,
    value: '0x0',
    data: calldata,
    gasLimit: '100000',
    functionSignature: 'pause()',
    bscScanWriteUrl: `${explorerBase}/address/${checksummedVault}#writeContract`,
    eip681Uri: `ethereum:${checksummedVault}@${chainId}/pause`,
  };
}

if (require.main === module) {
  try {
    assertZeroKeys(process.env);
    const args = parseArgs(process.argv.slice(2));
    const tx = buildPauseTx({ network: args.network, vaultAddress: args.vault });
    console.log('\n🛑 UNSIGNED GUARDIAN PAUSE TRANSACTION (ZERO KEYS USED)\n');
    console.log(JSON.stringify(tx, null, 2));
    console.log('\nSign & broadcast from your offline Guardian hardware/mobile wallet:');
    console.log(`  1. BscScan Write Contract: ${tx.bscScanWriteUrl} -> pause()`);
    console.log(`  2. Raw Tx: to=${tx.to} value=0 data=${tx.data} chainId=${tx.chainId}`);
    console.log(`  3. Mobile EIP-681 URI: ${tx.eip681Uri}\n`);
  } catch (err) {
    console.error('ERROR:', err.message);
    process.exit(1);
  }
}

module.exports = { assertZeroKeys, buildPauseTx };
