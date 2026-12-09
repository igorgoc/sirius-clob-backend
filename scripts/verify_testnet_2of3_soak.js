#!/usr/bin/env node
'use strict';

/**
 * Verifies a Mainnet-shaped 2-of-3 Testnet Soak:
 *   1. Checks on-chain SiriusBridgeVault has 3 validators & threshold == 2.
 *   2. Checks live API /api/bridge/info matches the 2-of-3 validator set.
 *   3. Optionally verifies a specific deposit tx (--deposit-tx 0x...) and
 *      a specific withdrawal Sirius burn tx (--withdraw-tx <64-hex>) settled
 *      to COMPLETED with >= 2 distinct validator EIP-712 signatures.
 *
 * Usage:
 *   node scripts/verify_testnet_2of3_soak.js --api https://sirius-server.tail4843ae.ts.net
 *   node scripts/verify_testnet_2of3_soak.js --api http://127.0.0.1:8088 --deposit-tx 0x... --withdraw-tx <SIRIUS_HASH>
 */

const { ethers } = require('ethers');

const DEFAULT_RPC = process.env.BSC_TESTNET_RPC_URL || 'https://data-seed-prebsc-1-s1.bnbchain.org:8545/';
const DEFAULT_VAULT = '0x1602f94cB0e3A989F2C6e3bAd99c2C85b21860f3';
const VAULT_ABI = [
  'function getValidators() external view returns (address[])',
  'function validatorThreshold() external view returns (uint256)',
  'function paused() external view returns (bool)',
];

function parseArgs(argv) {
  const out = {
    api: 'http://127.0.0.1:8088',
    rpc: DEFAULT_RPC,
    vault: DEFAULT_VAULT,
    depositTx: null,
    withdrawTx: null,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--api') out.api = argv[++i].replace(/\/$/, '');
    else if (a === '--rpc') out.rpc = argv[++i];
    else if (a === '--vault') out.vault = argv[++i];
    else if (a === '--deposit-tx') out.depositTx = argv[++i];
    else if (a === '--withdraw-tx') out.withdrawTx = argv[++i];
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv);
  const provider = new ethers.JsonRpcProvider(args.rpc);
  const vault = new ethers.Contract(args.vault, VAULT_ABI, provider);

  const [onChainVals, onChainThreshold, isPaused] = await Promise.all([
    vault.getValidators(),
    vault.validatorThreshold(),
    vault.paused(),
  ]);

  console.log('=== 1. On-Chain Vault Check ===');
  console.log(`Vault      : ${args.vault}`);
  console.log(`Paused     : ${isPaused}`);
  console.log(`Threshold  : ${onChainThreshold.toString()}`);
  console.log(`Validators : ${onChainVals.join(', ')}`);

  if (Number(onChainThreshold) !== 2 || onChainVals.length !== 3) {
    throw new Error(`Expected 2-of-3 on-chain, got ${onChainThreshold}-of-${onChainVals.length}`);
  }
  if (isPaused) {
    throw new Error('Vault is currently PAUSED');
  }
  console.log('[OK] On-chain 2-of-3 validator configuration verified.');

  console.log('\n=== 2. Live API Quorum Check ===');
  const infoRes = await fetch(`${args.api}/api/bridge/info`);
  if (!infoRes.ok) throw new Error(`/api/bridge/info HTTP ${infoRes.status}`);
  const info = await infoRes.json();
  const apiThreshold = info?.quorum?.threshold;
  const apiValidators = (info?.quorum?.validators || []).map((v) => String(v.address || v).toLowerCase());
  console.log(`API threshold  : ${apiThreshold}`);
  console.log(`API validators : ${apiValidators.join(', ')}`);

  if (apiThreshold !== 2 || apiValidators.length !== 3) {
    throw new Error(`API quorum mismatch: expected 2-of-3, got ${apiThreshold}-of-${apiValidators.length}`);
  }
  for (const v of onChainVals) {
    if (!apiValidators.includes(v.toLowerCase())) {
      throw new Error(`On-chain validator ${v} missing from API quorum list`);
    }
  }
  console.log('[OK] API quorum matches on-chain 2-of-3 validator set.');

  if (args.depositTx) {
    console.log(`\n=== 3. Deposit Verification (${args.depositTx}) ===`);
    const dRes = await fetch(`${args.api}/api/bridge/deposit/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bscTxHash: args.depositTx }),
    });
    const dJson = await dRes.json();
    console.log(JSON.stringify(dJson, null, 2));
    if (dJson?.status !== 'COMPLETED') {
      throw new Error(`Deposit not COMPLETED yet (status=${dJson?.status})`);
    }
    console.log('[OK] Deposit settled to COMPLETED.');
  }

  if (args.withdrawTx) {
    console.log(`\n=== 4. 2-of-3 Withdrawal Verification (${args.withdrawTx}) ===`);
    const wRes = await fetch(`${args.api}/api/bridge/withdraw/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ siriusTxHash: args.withdrawTx }),
    });
    const wJson = await wRes.json();
    console.log(JSON.stringify(wJson, null, 2));
    const quorumCount = wJson?.proof?.quorumCount || 0;
    const sigCount = (wJson?.proof?.signatures || []).length;
    if (quorumCount < 2 || sigCount < 2) {
      throw new Error(`Withdrawal did not collect 2-of-3 signatures (quorumCount=${quorumCount}, sigs=${sigCount})`);
    }
    if (wJson?.status !== 'COMPLETED') {
      throw new Error(`Withdrawal not COMPLETED yet (status=${wJson?.status})`);
    }
    console.log(`[OK] Withdrawal verified with ${quorumCount}/3 EIP-712 signatures and settled to COMPLETED.`);
  }

  console.log('\n[PASS] 2-of-3 Testnet Soak Verification complete.');
}

main().catch((err) => {
  console.error('[FAIL]', err.message || err);
  process.exit(1);
});
