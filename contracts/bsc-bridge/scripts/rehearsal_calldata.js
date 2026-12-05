#!/usr/bin/env node
/**
 * Zero-Key Governance Rehearsal Calldata Builder (Item E)
 *
 * Prints exact ABI-encoded calldata for BSC Testnet rehearsal actions so you can
 * submit them through TestSafeMultisig (or Safe Transaction Builder) without touching
 * private keys in scripts.
 *
 * Usage:
 *   node contracts/bsc-bridge/scripts/rehearsal_calldata.js --vault 0x... --action unpause
 *   node contracts/bsc-bridge/scripts/rehearsal_calldata.js --vault 0x... --action lower-caps --token 0x0000000000000000000000000000000000000000 --max-single 0.1 --max-daily 0.5
 *   node contracts/bsc-bridge/scripts/rehearsal_calldata.js --vault 0x... --action lower-tvl --token 0x0000000000000000000000000000000000000000 --max-tvl 2
 *   node contracts/bsc-bridge/scripts/rehearsal_calldata.js --vault 0x... --action remove-validator --validator 0x...
 *   node contracts/bsc-bridge/scripts/rehearsal_calldata.js --vault 0x... --timelock 0x... --action schedule-validators --validators 0x...,0x...,0x... --threshold 2 --delay 300
 */
'use strict';

const { ethers } = require('ethers');

const VAULT_IFACE = new ethers.Interface([
  'function pause()',
  'function unpause()',
  'function emergencyLowerCaps(address token, uint256 newMaxSingleWithdrawWei, uint256 newMaxDailyWithdrawWei)',
  'function emergencyLowerTotalDepositCap(address token, uint256 newMaxTotalDepositWei)',
  'function emergencyDisableToken(address token)',
  'function emergencyRemoveValidator(address validator)',
  'function setValidatorSet(address[] newValidators, uint256 newThreshold)',
]);

const TL_IFACE = new ethers.Interface([
  'function schedule(address target, uint256 value, bytes data, bytes32 predecessor, bytes32 salt, uint256 delay)',
  'function execute(address target, uint256 value, bytes data, bytes32 predecessor, bytes32 salt)',
]);

function getArg(argv, flag, def = '') {
  const idx = argv.indexOf(flag);
  return idx >= 0 && argv[idx + 1] ? argv[idx + 1] : def;
}

function main() {
  const argv = process.argv.slice(2);
  const action = getArg(argv, '--action');
  const vault = getArg(argv, '--vault');
  if (!action || !ethers.isAddress(vault)) {
    console.log('Usage: node rehearsal_calldata.js --vault <0x...> --action <unpause|lower-caps|lower-tvl|remove-validator|schedule-validators>');
    process.exit(0);
  }

  const vaultAddr = ethers.getAddress(vault);
  if (action === 'unpause') {
    console.log(JSON.stringify({ to: vaultAddr, value: '0', data: VAULT_IFACE.encodeFunctionData('unpause', []) }, null, 2));
  } else if (action === 'lower-caps') {
    const token = ethers.getAddress(getArg(argv, '--token', ethers.ZeroAddress));
    const maxSingle = ethers.parseEther(getArg(argv, '--max-single', '0.1'));
    const maxDaily = ethers.parseEther(getArg(argv, '--max-daily', '0.5'));
    console.log(JSON.stringify({ to: vaultAddr, value: '0', data: VAULT_IFACE.encodeFunctionData('emergencyLowerCaps', [token, maxSingle, maxDaily]) }, null, 2));
  } else if (action === 'lower-tvl') {
    const token = ethers.getAddress(getArg(argv, '--token', ethers.ZeroAddress));
    const maxTvl = ethers.parseEther(getArg(argv, '--max-tvl', '2'));
    console.log(JSON.stringify({ to: vaultAddr, value: '0', data: VAULT_IFACE.encodeFunctionData('emergencyLowerTotalDepositCap', [token, maxTvl]) }, null, 2));
  } else if (action === 'remove-validator') {
    const val = ethers.getAddress(getArg(argv, '--validator'));
    console.log(JSON.stringify({ to: vaultAddr, value: '0', data: VAULT_IFACE.encodeFunctionData('emergencyRemoveValidator', [val]) }, null, 2));
  } else if (action === 'schedule-validators') {
    const tl = ethers.getAddress(getArg(argv, '--timelock'));
    const vals = getArg(argv, '--validators').split(',').map((s) => ethers.getAddress(s.trim()));
    const threshold = Number(getArg(argv, '--threshold', '2'));
    const delay = Number(getArg(argv, '--delay', '300'));
    const salt = getArg(argv, '--salt', ethers.id(`REHEARSAL_${Date.now()}`));
    const inner = VAULT_IFACE.encodeFunctionData('setValidatorSet', [vals, threshold]);
    console.log(JSON.stringify({
      timelock: tl,
      salt,
      delay,
      scheduleTx: { to: tl, value: '0', data: TL_IFACE.encodeFunctionData('schedule', [vaultAddr, 0, inner, ethers.ZeroHash, salt, delay]) },
      executeTx: { to: tl, value: '0', data: TL_IFACE.encodeFunctionData('execute', [vaultAddr, 0, inner, ethers.ZeroHash, salt]) },
    }, null, 2));
  } else {
    throw new Error(`Unknown --action: ${action}`);
  }
}

main();
