#!/usr/bin/env node
'use strict';

/**
 * Mainnet-shaped 2-of-3 Timelock Validator Rotation (and Rollback) for Live Testnet Vault v4.
 *
 * Uses BridgeTimelock (300s delay) to schedule -> wait -> execute:
 *   - Default (--rotate): rotates SiriusBridgeVault to 3 separate validator keys with threshold 2.
 *   - Rollback (--rollback): rotates back to the 1-of-1 rehearsal validator key.
 *   - Dry run (--dry-run): prints calldata, operationId, and current on-chain state without sending txs.
 *
 * Usage:
 *   node scripts/testnet_rotate_to_2of3_timelock.js --dry-run
 *   node scripts/testnet_rotate_to_2of3_timelock.js --rotate --key-file ~/.sirius-testnet-rehearsal.key --out-dir /run/sirius-secrets/soak-validators
 *   node scripts/testnet_rotate_to_2of3_timelock.js --rollback --key-file ~/.sirius-testnet-rehearsal.key
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { ethers } = require('ethers');

const DEFAULT_RPC = process.env.BSC_TESTNET_RPC_URL || 'https://data-seed-prebsc-1-s1.bnbchain.org:8545/';
const DEFAULT_VAULT = '0x1602f94cB0e3A989F2C6e3bAd99c2C85b21860f3';
const DEFAULT_TIMELOCK = '0x8D06a6D31B625FD143deE45179e21B7E324EB9a0';

const VAULT_ABI = [
  'function setValidatorSet(address[] newValidators, uint256 newThreshold) external',
  'function getValidators() external view returns (address[])',
  'function validatorThreshold() external view returns (uint256)',
];

const TIMELOCK_ABI = [
  'function getMinDelay() external view returns (uint256)',
  'function hashOperation(address target, uint256 value, bytes data, bytes32 predecessor, bytes32 salt) external pure returns (bytes32)',
  'function schedule(address target, uint256 value, bytes data, bytes32 predecessor, bytes32 salt, uint256 delay) external',
  'function execute(address target, uint256 value, bytes data, bytes32 predecessor, bytes32 salt) external payable',
  'function isOperationReady(bytes32 id) external view returns (bool)',
  'function isOperationDone(bytes32 id) external view returns (bool)',
];

function parseArgs(argv) {
  const out = {
    mode: 'rotate',
    dryRun: false,
    rpc: DEFAULT_RPC,
    vault: DEFAULT_VAULT,
    timelock: DEFAULT_TIMELOCK,
    keyFile: path.join(process.env.HOME || '', '.sirius-testnet-rehearsal.key'),
    outDir: '/run/sirius-secrets/soak-validators',
    validators: null,
    rollbackAddress: null,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--rotate') out.mode = 'rotate';
    else if (a === '--rollback') out.mode = 'rollback';
    else if (a === '--dry-run') out.dryRun = true;
    else if (a === '--rpc') out.rpc = argv[++i];
    else if (a === '--vault') out.vault = argv[++i];
    else if (a === '--timelock') out.timelock = argv[++i];
    else if (a === '--key-file') out.keyFile = argv[++i];
    else if (a === '--out-dir') out.outDir = argv[++i];
    else if (a === '--validators') out.validators = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--rollback-address') out.rollbackAddress = argv[++i];
    else if (a === '-h' || a === '--help') {
      console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(2, 20).join('\n'));
      process.exit(0);
    }
  }
  return out;
}

function loadOrGenerateSoakValidators(outDir) {
  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const wallets = [];
  for (let idx = 1; idx <= 3; idx++) {
    const keyPath = path.join(outDir, `validator_${idx}.key`);
    let pk;
    if (fs.existsSync(keyPath)) {
      pk = fs.readFileSync(keyPath, 'utf8').trim();
    } else {
      const w = ethers.Wallet.createRandom();
      pk = w.privateKey;
      fs.writeFileSync(keyPath, `${pk}\n`, { mode: 0o600 });
    }
    const normalized = pk.startsWith('0x') ? pk : `0x${pk}`;
    wallets.push(new ethers.Wallet(normalized));
  }
  const metaPath = path.join(outDir, 'soak_validators.public.json');
  fs.writeFileSync(
    metaPath,
    JSON.stringify(
      {
        createdAt: new Date().toISOString(),
        threshold: 2,
        validators: wallets.map((w, i) => ({ node: `node${i + 1}`, address: w.address })),
      },
      null,
      2
    ) + '\n',
    { mode: 0o600 }
  );
  return wallets.map((w) => w.address);
}

async function main() {
  const args = parseArgs(process.argv);
  const provider = new ethers.JsonRpcProvider(args.rpc);
  const vaultRead = new ethers.Contract(args.vault, VAULT_ABI, provider);
  const tlRead = new ethers.Contract(args.timelock, TIMELOCK_ABI, provider);

  const [curVals, curThreshold, minDelay] = await Promise.all([
    vaultRead.getValidators(),
    vaultRead.validatorThreshold(),
    tlRead.getMinDelay(),
  ]);

  console.log('=== Current Live Testnet Vault State ===');
  console.log(`Vault      : ${args.vault}`);
  console.log(`Timelock   : ${args.timelock} (minDelay=${minDelay.toString()}s)`);
  console.log(`Validators : ${curVals.join(', ')}`);
  console.log(`Threshold  : ${curThreshold.toString()}`);

  let targetValidators;
  let targetThreshold;

  if (args.mode === 'rollback') {
    let rbAddr = args.rollbackAddress;
    if (!rbAddr && fs.existsSync(args.keyFile)) {
      const pk = fs.readFileSync(args.keyFile, 'utf8').trim();
      rbAddr = new ethers.Wallet(pk.startsWith('0x') ? pk : `0x${pk}`).address;
    }
    if (!rbAddr) throw new Error('Specify --rollback-address or --key-file for rollback');
    targetValidators = [ethers.getAddress(rbAddr)];
    targetThreshold = 1;
  } else {
    if (args.validators) {
      if (args.validators.length !== 3) throw new Error('--validators must contain exactly 3 comma-separated addresses');
      targetValidators = args.validators.map((a) => ethers.getAddress(a));
    } else if (args.dryRun) {
      targetValidators = [
        '0x0000000000000000000000000000000000000001',
        '0x0000000000000000000000000000000000000002',
        '0x0000000000000000000000000000000000000003',
      ];
    } else {
      targetValidators = loadOrGenerateSoakValidators(args.outDir);
    }
    targetThreshold = 2;
  }

  const iface = new ethers.Interface(VAULT_ABI);
  const calldata = iface.encodeFunctionData('setValidatorSet', [targetValidators, targetThreshold]);
  const predecessor = ethers.ZeroHash;
  const salt = '0x' + crypto.randomBytes(32).toString('hex');
  const opId = await tlRead.hashOperation(args.vault, 0, calldata, predecessor, salt);

  console.log(`\n=== Planned Timelock Operation (${args.mode.toUpperCase()}) ===`);
  console.log(`Target Validators : ${targetValidators.join(', ')}`);
  console.log(`Target Threshold  : ${targetThreshold}`);
  console.log(`Operation ID      : ${opId}`);
  console.log(`Salt              : ${salt}`);
  console.log(`Calldata          : ${calldata}`);

  if (args.dryRun) {
    console.log('\n[DRY-RUN] No transactions sent.');
    return;
  }

  const rawPk = fs.readFileSync(args.keyFile, 'utf8').trim();
  const signer = new ethers.Wallet(rawPk.startsWith('0x') ? rawPk : `0x${rawPk}`, provider);
  const tl = new ethers.Contract(args.timelock, TIMELOCK_ABI, signer);

  console.log(`\n[1/3] Scheduling on Timelock from ${signer.address}...`);
  const schedTx = await tl.schedule(args.vault, 0, calldata, predecessor, salt, minDelay);
  console.log(`      schedule tx: ${schedTx.hash}`);
  await schedTx.wait(1);
  console.log('      Confirmed on-chain.');

  const waitSec = Number(minDelay) + 10;
  console.log(`\n[2/3] Waiting ${waitSec}s for Timelock delay (${minDelay}s + 10s buffer)...`);
  for (let remaining = waitSec; remaining > 0; remaining -= 15) {
    process.stdout.write(`      ${remaining}s remaining...\r`);
    await new Promise((r) => setTimeout(r, Math.min(15, remaining) * 1000));
  }
  console.log('\n      Checking isOperationReady...');
  while (!(await tlRead.isOperationReady(opId))) {
    await new Promise((r) => setTimeout(r, 5000));
  }

  console.log('\n[3/3] Executing on Timelock...');
  const execTx = await tl.execute(args.vault, 0, calldata, predecessor, salt);
  console.log(`      execute tx: ${execTx.hash}`);
  await execTx.wait(1);

  const [newVals, newThreshold] = await Promise.all([
    vaultRead.getValidators(),
    vaultRead.validatorThreshold(),
  ]);
  console.log('\n=== Rotation Verified On-Chain ===');
  console.log(`Validators : ${newVals.join(', ')}`);
  console.log(`Threshold  : ${newThreshold.toString()}`);
}

main().catch((err) => {
  console.error('[ERROR]', err.message || err);
  process.exit(1);
});
