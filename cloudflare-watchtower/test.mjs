#!/usr/bin/env node
import assert from 'node:assert';
import { createRequire } from 'node:module';
import worker, { TOPICS, encodedHexToSiriusPlain, runWatchtowerCycle } from './src/index.js';

const require = createRequire(import.meta.url);
const { ethers } = require('../node_modules/ethers');
const sdk = require('../node_modules/tsjs-xpx-chain-sdk');
const abi = require('../dashboard/bridge_abi.json');

console.log('\n=== Cloudflare External Watchtower Unit Tests ===');

// 1. Verify EVERY event topic0 hash matches dashboard/bridge_abi.json bit-for-bit!
const vIface = new ethers.Interface(abi.vaultAbi);
const expectedVaultTopics = {
  WITHDRAWN: vIface.getEvent('Withdrawn').topicHash,
  PAUSED: vIface.getEvent('Paused').topicHash,
  VALIDATOR_SET_UPDATED: vIface.getEvent('ValidatorSetUpdated').topicHash,
  TOKEN_CONFIGURED: vIface.getEvent('TokenConfigured').topicHash,
  EMERGENCY_CAPS_LOWERED: vIface.getEvent('EmergencyCapsLowered').topicHash,
  EMERGENCY_TOKEN_DISABLED: vIface.getEvent('EmergencyTokenDisabled').topicHash,
  EMERGENCY_VALIDATOR_REMOVED: vIface.getEvent('EmergencyValidatorRemoved').topicHash,
};
for (const [k, v] of Object.entries(expectedVaultTopics)) {
  assert.strictEqual(TOPICS[k], v, `Topic mismatch for ${k}`);
}
const tlIface = new ethers.Interface([
  'event CallScheduled(bytes32 indexed id, uint256 indexed index, address target, uint256 value, bytes data, bytes32 predecessor, uint256 delay)',
  'event CallExecuted(bytes32 indexed id, uint256 indexed index, address target, uint256 value, bytes data)',
]);
assert.strictEqual(TOPICS.CALL_SCHEDULED, tlIface.getEvent('CallScheduled').topicHash);
assert.strictEqual(TOPICS.CALL_EXECUTED, tlIface.getEvent('CallExecuted').topicHash);
console.log('  [PASS] 1. All 9 event topic0 hashes match bridge_abi.json & TimelockController bit-for-bit');

// 2. Verify Catapult Base32 encodedHexToSiriusPlain matches tsjs-xpx-chain-sdk
const bridgeAddr = 'VC46DFR25R5EWJWR32E4TFOYC57VXFNPKAASJTLV';
const encodedHex = Buffer.from(sdk.RawAddress.stringToAddress(bridgeAddr)).toString('hex').toUpperCase();
assert.strictEqual(encodedHexToSiriusPlain(encodedHex), bridgeAddr);
console.log('  [PASS] 2. encodedHexToSiriusPlain matches Catapult SDK exact address');

// 3. Full Watchtower cycle: catches forged withdrawal, catches Vault Paused, passes valid withdrawal, pings healthchecks.io!
const validHash = 'AA'.repeat(32);
const forgedHash = 'FF'.repeat(32);
const bnbMosaic = '3CC1D3CE7447B6F9';
const recipient = '0xC2be0F77ff7688437e276Ab52F91d830185E5B83';
const vaultAddr = '0x1602f94cB0e3A989F2C6e3bAd99c2C85b21860f3';
const timelockAddr = '0x8D06449F624903eC8d4F6C42C363C9B2190269a0';

const makeWithdrawnLog = (siriusHash, amountWei, bscTx, blk) => {
  const enc = vIface.encodeEventLog('Withdrawn', [
    '0x' + siriusHash.toLowerCase(),
    ethers.ZeroAddress,
    recipient,
    amountWei,
    ethers.parseEther('0.002'),
    amountWei - ethers.parseEther('0.002'),
    '0x750aA6c7B8Ca31c32d52bfA22b4db2F51411b18C',
  ]);
  return { address: vaultAddr, blockNumber: `0x${blk.toString(16)}`, transactionHash: bscTx, topics: enc.topics, data: enc.data };
};

const withdrawnLogs = [
  makeWithdrawnLog(validHash, ethers.parseEther('0.05'), '0x' + '11'.repeat(32), 4990),
  makeWithdrawnLog(forgedHash, ethers.parseEther('0.05'), '0x' + '22'.repeat(32), 4995),
];
const pausedEnc = vIface.encodeEventLog('Paused', [recipient]);
const govLogs = [{ address: vaultAddr, blockNumber: `0x${(4996).toString(16)}`, transactionHash: '0x' + '33'.repeat(32), topics: pausedEnc.topics, data: pausedEnc.data }];

const sentTelegram = [];
let heartbeatPinged = false;

const mockFetch = async (url, opts = {}) => {
  const s = String(url);
  if (s.includes('/api/clob/health')) {
    return { ok: true, status: 200, json: async () => ({ ok: true, network: 'testnet2' }) };
  }
  if (s.includes('api.telegram.org')) {
    sentTelegram.push(JSON.parse(opts.body));
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  }
  if (s.includes('hc-ping.com')) {
    heartbeatPinged = true;
    return { ok: true, status: 200 };
  }
  if (s.includes('/transactions/confirmed/' + validHash)) {
    const mBi = BigInt('0x' + bnbMosaic);
    return {
      ok: true,
      status: 200,
      json: async () => ({
        meta: { height: [1000, 0], hash: validHash },
        transaction: {
          type: 16724,
          recipient: encodedHex,
          mosaics: [{ id: [Number(mBi & 0xffffffffn), Number((mBi >> 32n) & 0xffffffffn)], amount: [50_000, 0] }],
          message: { type: 0, payload: Buffer.from(`BSC:${recipient}`, 'utf8').toString('hex') },
        },
      }),
    };
  }
  if (s.includes('/transactions/confirmed/' + forgedHash)) {
    return { ok: false, status: 404 };
  }
  if (s.includes('bsc-rpc.test')) {
    const body = JSON.parse(opts.body);
    if (body.method === 'eth_blockNumber') {
      return { ok: true, status: 200, json: async () => ({ result: `0x${(5000).toString(16)}` }) };
    }
    if (body.method === 'eth_getLogs') {
      const f = body.params[0];
      const fb = Number(BigInt(f.fromBlock));
      const tb = Number(BigInt(f.toBlock));
      const t0 = f.topics?.[0];
      let pool = [];
      if (t0 === TOPICS.WITHDRAWN) pool = withdrawnLogs;
      else if (Array.isArray(t0) && t0.includes(TOPICS.PAUSED)) pool = govLogs;
      const filtered = pool.filter((l) => {
        const b = Number(BigInt(l.blockNumber));
        return b >= fb && b <= tb;
      });
      return { ok: true, status: 200, json: async () => ({ result: filtered }) };
    }
  }
  throw new Error(`Unexpected mockFetch URL: ${s}`);
};

const env = {
  SIRIUS_NETWORK: 'testnet2',
  WATCHTOWER_API_BASE_URL: 'https://thinkpad.test',
  BSC_RPC_URLS: 'https://bsc-rpc.test',
  BSC_VAULT_ADDRESS: vaultAddr,
  BSC_TIMELOCK_ADDRESS: timelockAddr,
  BSC_USDT_ADDRESS: '0x337610d27c682E347C9cD60BD4b3b107C9d34dDd',
  SIRIUS_RPC_URLS: 'https://sirius-rpc.test',
  SIRIUS_BRIDGE_ADDRESS: bridgeAddr,
  SIRIUS_BNB_MOSAIC_ID: bnbMosaic,
  SIRIUS_USDT_MOSAIC_ID: '4430AEFEF7E15D0C',
  BRIDGE_TELEGRAM_BOT_TOKEN: 'fake-bot-token',
  BRIDGE_TELEGRAM_CHAT_ID: '12345',
  WATCHTOWER_HEARTBEAT_URL: 'https://hc-ping.com/test-uuid',
};

const res = await runWatchtowerCycle(env, mockFetch);
assert.strictEqual(res.ok, true);
assert.strictEqual(res.health.ok, true);
assert.strictEqual(res.checkedWithdrawals, 2);
assert.strictEqual(res.alertsCount, 2, `Expected 2 alerts (1 forged withdrawal + 1 Paused), got ${res.alertsCount}`);
assert.strictEqual(sentTelegram.length, 2);
assert.ok(sentTelegram[0].text.includes('UNMATCHED BSC WITHDRAWAL'));
assert.ok(sentTelegram[1].text.includes('BRIDGE VAULT Paused'));
assert.strictEqual(heartbeatPinged, true);
console.log('  [PASS] 3. Watchtower detects forged withdrawal & Vault Paused, passes valid burn, alerts Telegram, pings healthchecks.io');

// 4. Verify HTTP /health endpoint returns zero-key status
const healthResp = await worker.fetch(new Request('https://watchtower.test/health'), env);
assert.strictEqual(healthResp.status, 200);
const healthJson = await healthResp.json();
assert.strictEqual(healthJson.ok, true);
assert.strictEqual(healthJson.zeroKeys, true);
console.log('  [PASS] 4. GET /health returns zero-key status cleanly\n');
