#!/usr/bin/env node
import assert from 'node:assert';
import { createRequire } from 'node:module';
import worker, { SELECTORS, TOPICS, encodedHexToSiriusPlain, runWatchtowerCycle } from './src/index.js';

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
assert.strictEqual(SELECTORS.ACCRUED_FEES, vIface.getFunction('accruedFees').selector);
const erc20Iface = new ethers.Interface(['function balanceOf(address) view returns (uint256)']);
assert.strictEqual(SELECTORS.ERC20_BALANCE_OF, erc20Iface.getFunction('balanceOf').selector);
console.log('  [PASS] 1. All 9 event topic0 hashes & 2 ABI selectors match bridge_abi.json & TimelockController bit-for-bit');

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
const timelockAddr = '0x8D06a6D31B625FD143deE45179e21B7E324EB9a0';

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
let fetchCount = 0;

const mockFetch = async (url, opts = {}) => {
  fetchCount += 1;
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
  if (s.includes('/account/' + bridgeAddr)) {
    return { ok: true, status: 200, json: async () => ({ account: { publicKey: 'CC'.repeat(32) } }) };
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
      const pool = [];
      if (t0 === TOPICS.WITHDRAWN || (Array.isArray(t0) && t0.includes(TOPICS.WITHDRAWN))) {
        pool.push(...withdrawnLogs);
      }
      if (Array.isArray(t0) && t0.includes(TOPICS.PAUSED)) {
        pool.push(...govLogs);
      }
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
assert.ok(fetchCount <= 45, `Watchtower must stay under Workers 50-subrequest limit, used ${fetchCount}`);
console.log(`  [PASS] 3. Watchtower detects forged withdrawal & Vault Paused, passes valid burn, alerts Telegram, pings healthchecks.io (${fetchCount} subrequests)`);

// 4. Verify HTTP /health endpoint returns zero-key status
const healthResp = await worker.fetch(new Request('https://watchtower.test/health'), env);
assert.strictEqual(healthResp.status, 200);
const healthJson = await healthResp.json();
assert.strictEqual(healthJson.ok, true);
assert.strictEqual(healthJson.zeroKeys, true);
console.log('  [PASS] 4. GET /health returns zero-key status cleanly');

// Helper for solvency mock fetch
function makeSolvencyMockFetch({
  bscBnbGrossWei,
  bscBnbFeesWei = 0n,
  bscUsdtGrossWei = 0n,
  bscUsdtFeesWei = 0n,
  siriusBnbSupplyAtomic,
  siriusBnbHeldAtomic = 0n,
  siriusUsdtSupplyAtomic = 0n,
  siriusUsdtHeldAtomic = 0n,
  telegramSink,
  heartbeatFlag,
}) {
  const toHexWord = (bi) => '0x' + bi.toString(16).padStart(64, '0');
  const bnbBi = BigInt('0x' + bnbMosaic);
  const usdtMosaic = '4430AEFEF7E15D0C';
  const usdtBi = BigInt('0x' + usdtMosaic);
  const toPair = (bi) => [Number(bi & 0xffffffffn), Number((bi >> 32n) & 0xffffffffn)];

  return async (url, opts = {}) => {
    const s = String(url);
    if (s.includes('/api/clob/health')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, network: 'mainnet' }) };
    }
    if (s.includes('api.telegram.org')) {
      telegramSink.push(JSON.parse(opts.body));
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    if (s.includes('hc-ping.com')) {
      heartbeatFlag.pinged = true;
      return { ok: true, status: 200 };
    }
    if (s.includes(`/mosaic/${bnbMosaic}`)) {
      return { ok: true, status: 200, json: async () => ({ mosaic: { supply: toPair(siriusBnbSupplyAtomic) } }) };
    }
    if (s.includes(`/mosaic/${usdtMosaic}`)) {
      return { ok: true, status: 200, json: async () => ({ mosaic: { supply: toPair(siriusUsdtSupplyAtomic) } }) };
    }
    if (s.includes('/account/')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          account: {
            mosaics: [
              { id: toPair(bnbBi), amount: toPair(siriusBnbHeldAtomic) },
              { id: toPair(usdtBi), amount: toPair(siriusUsdtHeldAtomic) },
            ],
          },
        }),
      };
    }
    if (s.includes('bsc-rpc.test')) {
      const body = JSON.parse(opts.body);
      if (body.method === 'eth_chainId') {
        return { ok: true, status: 200, json: async () => ({ result: '0x38' }) };
      }
      if (body.method === 'eth_blockNumber') {
        return { ok: true, status: 200, json: async () => ({ result: '0x100' }) };
      }
      if (body.method === 'eth_getLogs') {
        return { ok: true, status: 200, json: async () => ({ result: [] }) };
      }
      if (body.method === 'eth_getBalance') {
        return { ok: true, status: 200, json: async () => ({ result: '0x' + bscBnbGrossWei.toString(16) }) };
      }
      if (body.method === 'eth_call') {
        const callData = String(body.params[0]?.data || '').toLowerCase();
        if (callData.startsWith(SELECTORS.ERC20_BALANCE_OF)) {
          return { ok: true, status: 200, json: async () => ({ result: toHexWord(bscUsdtGrossWei) }) };
        }
        if (callData.startsWith(SELECTORS.ACCRUED_FEES)) {
          const isZero = callData.endsWith('0'.repeat(40));
          return {
            ok: true,
            status: 200,
            json: async () => ({ result: toHexWord(isZero ? bscBnbFeesWei : bscUsdtFeesWei) }),
          };
        }
      }
    }
    throw new Error(`Unexpected mockFetch URL in solvency test: ${s}`);
  };
}

// 5. Mainnet Guard: SIRIUS_NETWORK=mainnet with ALERT_ON_RESERVE_DEFICIT != "true" alerts loudly & refuses to run!
{
  const tg = [];
  const hb = { pinged: false };
  const badMainnetEnv = {
    ...env,
    SIRIUS_NETWORK: 'mainnet',
    ALERT_ON_RESERVE_DEFICIT: 'false',
  };
  const rBad = await runWatchtowerCycle(
    badMainnetEnv,
    makeSolvencyMockFetch({
      bscBnbGrossWei: ethers.parseEther('1'),
      siriusBnbSupplyAtomic: 1_000_000n,
      telegramSink: tg,
      heartbeatFlag: hb,
    })
  );
  assert.strictEqual(rBad.ok, false);
  assert.strictEqual(rBad.error, 'MAINNET_ALERT_ON_RESERVE_DEFICIT_REQUIRED');
  assert.strictEqual(rBad.alertsCount, 1);
  assert.strictEqual(tg.length, 1);
  assert.ok(tg[0].text.includes('ALERT_ON_RESERVE_DEFICIT IS OFF ON MAINNET'));
  assert.strictEqual(hb.pinged, false, 'Must NOT ping healthchecks.io when Mainnet reserve alert is disabled');
  console.log('  [PASS] 5. Mainnet refuses silent run & alerts loudly on every tick when ALERT_ON_RESERVE_DEFICIT != "true"');
}

// 6. Mainnet Solvency: passes when 1:1 backed; alerts on deficit & IGNORES faucet exclusions on Mainnet!
{
  const tgOk = [];
  const hbOk = { pinged: false };
  const mainnetEnv = {
    ...env,
    SIRIUS_NETWORK: 'mainnet',
    ALERT_ON_RESERVE_DEFICIT: 'true',
    // Even if someone left a faucet exclusion env var set, Mainnet MUST ignore it!
    SHADOW_SOLVENCY_EXCLUDE_BNB_ATOMIC: '999999999',
  };
  // 6a. Solvent: 2.00 BNB in Vault (0.05 fee -> 1.95 net = 1_950_000 atomic) vs 1.90 circulating (2.00 supply - 0.10 held)
  const rSolvent = await runWatchtowerCycle(
    mainnetEnv,
    makeSolvencyMockFetch({
      bscBnbGrossWei: ethers.parseEther('2.00'),
      bscBnbFeesWei: ethers.parseEther('0.05'),
      siriusBnbSupplyAtomic: 2_000_000n,
      siriusBnbHeldAtomic: 100_000n,
      bscUsdtGrossWei: ethers.parseEther('500'),
      siriusUsdtSupplyAtomic: 500_000_000n,
      telegramSink: tgOk,
      heartbeatFlag: hbOk,
    })
  );
  assert.strictEqual(rSolvent.ok, true);
  assert.strictEqual(rSolvent.solvency.mode, 'mainnet_enforced');
  assert.strictEqual(rSolvent.solvency.solvent, true);
  assert.strictEqual(rSolvent.solvency.assets.BNB.excludedFaucetAtomic, '0');
  assert.strictEqual(tgOk.length, 0);
  assert.strictEqual(hbOk.pinged, true);

  // 6b. Deficit: 1.00 BNB in Vault vs 1.50 circulating -> MUST alert loudly despite SHADOW_SOLVENCY_EXCLUDE_BNB_ATOMIC!
  const tgDef = [];
  const hbDef = { pinged: false };
  const rDef = await runWatchtowerCycle(
    mainnetEnv,
    makeSolvencyMockFetch({
      bscBnbGrossWei: ethers.parseEther('1.00'),
      siriusBnbSupplyAtomic: 1_500_000n,
      siriusBnbHeldAtomic: 0n,
      bscUsdtGrossWei: ethers.parseEther('500'),
      siriusUsdtSupplyAtomic: 500_000_000n,
      telegramSink: tgDef,
      heartbeatFlag: hbDef,
    })
  );
  assert.strictEqual(rDef.ok, true);
  assert.strictEqual(rDef.solvency.solvent, false);
  assert.strictEqual(rDef.solvency.assets.BNB.excludedFaucetAtomic, '0', 'Mainnet MUST ignore faucet exclusions');
  assert.strictEqual(rDef.solvency.assets.BNB.deficitAtomic, '500000');
  assert.strictEqual(tgDef.length, 1);
  assert.ok(tgDef[0].text.includes('RESERVE DEFICIT DETECTED (mainnet)'));
  console.log('  [PASS] 6. Mainnet 1:1 solvency passes when backed, alerts on deficit, and strictly ignores faucet exclusions');
}

// 7. Testnet Shadow Solvency: exercises real deficit logic while subtracting faucet-minted Testnet baseline!
{
  const tgShadowOk = [];
  const hbShadowOk = { pinged: false };
  const testnetShadowEnv = {
    ...env,
    SIRIUS_NETWORK: 'testnet2',
    ALERT_ON_RESERVE_DEFICIT: 'false',
    SHADOW_SOLVENCY_ENABLED: 'true',
    SHADOW_SOLVENCY_EXCLUDE_BNB_ATOMIC: '10000000', // 10.00 wBNB legacy faucet minted on Testnet
    SHADOW_SOLVENCY_EXCLUDE_USDT_ATOMIC: '500000000', // 500 wUSDT legacy faucet minted on Testnet
    ALERT_ON_SHADOW_DEFICIT: 'true',
  };

  // 7a. Testnet has 10.50 wBNB circulating (10.00 faucet + 0.50 bridged) and 0.50 BNB in Vault -> shadow solvent!
  const rShadowOk = await runWatchtowerCycle(
    testnetShadowEnv,
    makeSolvencyMockFetch({
      bscBnbGrossWei: ethers.parseEther('0.50'),
      siriusBnbSupplyAtomic: 10_500_000n,
      bscUsdtGrossWei: ethers.parseEther('100'),
      siriusUsdtSupplyAtomic: 600_000_000n,
      telegramSink: tgShadowOk,
      heartbeatFlag: hbShadowOk,
    })
  );
  assert.strictEqual(rShadowOk.ok, true);
  assert.strictEqual(rShadowOk.solvency.mode, 'testnet_shadow');
  assert.strictEqual(rShadowOk.solvency.solvent, true);
  assert.strictEqual(rShadowOk.solvency.assets.BNB.effectiveLiabilityAtomic, '500000');
  assert.strictEqual(rShadowOk.solvency.assets.BNB.deficitAtomic, '0');
  assert.strictEqual(tgShadowOk.length, 0);

  // 7b. Testnet circulates 0.25 wBNB MORE than faucet + vault -> shadow solvency catches the exact 250_000 deficit!
  const tgShadowDef = [];
  const hbShadowDef = { pinged: false };
  const rShadowDef = await runWatchtowerCycle(
    testnetShadowEnv,
    makeSolvencyMockFetch({
      bscBnbGrossWei: ethers.parseEther('0.50'),
      siriusBnbSupplyAtomic: 10_750_000n,
      bscUsdtGrossWei: ethers.parseEther('100'),
      siriusUsdtSupplyAtomic: 600_000_000n,
      telegramSink: tgShadowDef,
      heartbeatFlag: hbShadowDef,
    })
  );
  assert.strictEqual(rShadowDef.ok, true);
  assert.strictEqual(rShadowDef.solvency.solvent, false);
  assert.strictEqual(rShadowDef.solvency.assets.BNB.deficitAtomic, '250000');
  assert.strictEqual(tgShadowDef.length, 1);
  assert.ok(tgShadowDef[0].text.includes('SHADOW SOLVENCY DEFICIT (testnet2)'));
  console.log('  [PASS] 7. Testnet shadow solvency exercises deficit logic excluding faucet-minted baselines');
}

// 8. Hunt #6 M-1 & M-2: Alert loudly on Sirius RPC outage (valid === null) AND detect KV scan gap!
{
  const tg8 = [];
  const kvStore = new Map();
  const mockKv = {
    get: async (k) => kvStore.get(k) ?? null,
    put: async (k, v) => { kvStore.set(k, v); },
  };
  // Seed lastVerifiedBlock 5000 blocks behind tip (0x10000 = 65536, stored = 60000 -> gap = 5536 > 1200!)
  kvStore.set(`last_verified_block:testnet2:${env.BSC_VAULT_ADDRESS.toLowerCase()}`, '60000');

  const unverifiedHash = '99'.repeat(32);
  const wLog = makeWithdrawnLog(unverifiedHash, ethers.parseEther('0.1'), '0x' + 'aa'.repeat(32), 65000);

  const mockFetch8 = async (url, opts) => {
    const u = String(url);
    if (u.includes('/api/clob/health')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, network: 'testnet2' }) };
    }
    if (u.includes('api.telegram.org')) {
      tg8.push(JSON.parse(opts.body));
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    if (u.includes('hc-ping.com')) return { ok: true, status: 200, text: async () => 'OK' };
    if (u.includes('bsc-rpc.test')) {
      const body = JSON.parse(opts.body);
      if (body.method === 'eth_blockNumber') return { ok: true, status: 200, json: async () => ({ result: '0x10000' }) };
      if (body.method === 'eth_getLogs') {
        const topics = body.params?.[0]?.topics?.[0];
        const wantsWithdrawn = topics === TOPICS.WITHDRAWN || (Array.isArray(topics) && topics.includes(TOPICS.WITHDRAWN));
        if (wantsWithdrawn && Number(BigInt(body.params[0].fromBlock)) <= 65000 && Number(BigInt(body.params[0].toBlock)) >= 65000) {
          return { ok: true, status: 200, json: async () => ({ result: [wLog] }) };
        }
        return { ok: true, status: 200, json: async () => ({ result: [] }) };
      }
    }
    if (u.includes('sirius-rpc.test')) {
      throw new Error('Sirius RPC unreachable outage');
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  const r8 = await runWatchtowerCycle({ ...env, WATCHTOWER_KV: mockKv }, mockFetch8);
  assert.strictEqual(r8.ok, true);
  assert.ok(
    r8.alerts.some((a) => a.type === 'scan_gap' && a.missedBlocks === 5536),
    'Must alert on scan gap when lastVerifiedBlock lags > LOOKBACK_BLOCKS'
  );
  assert.ok(
    r8.alerts.some((a) => a.type === 'unverifiable_withdrawal'),
    'Must alert loudly when Sirius RPC outage makes withdrawal verification inconclusive (valid === null)'
  );
  assert.strictEqual(
    kvStore.get(`last_verified_block:testnet2:${env.BSC_VAULT_ADDRESS.toLowerCase()}`),
    '64999',
    'Hunt #11 M-4: Must hold KV cursor right before unverified withdrawal block (65000 - 1 = 64999) so next tick re-verifies'
  );
  console.log('  [PASS] 8. Hunt #6 M-1/M-2 & Hunt #11 M-4: Watchtower alerts on Sirius RPC outage, detects KV gap, and holds cursor before unverified withdrawal');
}

// 9. Hunt #11 H-6 & M-4: First-node 404 on /mosaic/<id> fails over (never 0 supply), equal head does not re-fire duplicate alerts, and failed solvency suppresses dead-man's-switch!
{
  const tg9 = [];
  const hb9 = { pinged: false };
  const bnbBi = BigInt('0x' + bnbMosaic);
  const toPair = (bi) => [Number(bi & 0xffffffffn), Number((bi >> 32n) & 0xffffffffn)];

  const multiNodeEnv = {
    ...env,
    SIRIUS_NETWORK: 'mainnet',
    ALERT_ON_RESERVE_DEFICIT: 'true',
    SIRIUS_RPC_URLS: 'https://lagging-node1.sirius.test,https://healthy-node2.sirius.test',
    BSC_USDT_ADDRESS: '',
    SIRIUS_USDT_MOSAIC_ID: '',
  };

  const mockFetch9 = async (url, opts = {}) => {
    const s = String(url);
    if (s.includes('/api/clob/health')) return { ok: true, status: 200, json: async () => ({ ok: true, network: 'mainnet' }) };
    if (s.includes('api.telegram.org')) {
      tg9.push(JSON.parse(opts.body));
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    if (s.includes('hc-ping.com')) {
      hb9.pinged = true;
      return { ok: true, status: 200 };
    }
    if (s.startsWith('https://lagging-node1.sirius.test/mosaic/')) {
      // Node 1 returns HTTP 404 on /mosaic/<id> — MUST NOT zero out supply!
      return { ok: false, status: 404 };
    }
    if (s.startsWith('https://healthy-node2.sirius.test/mosaic/')) {
      return { ok: true, status: 200, json: async () => ({ mosaic: { supply: toPair(100_000_000n) } }) };
    }
    if (s.includes('/account/')) {
      return { ok: false, status: 404 };
    }
    if (s.includes('bsc-rpc.test')) {
      const body = JSON.parse(opts.body);
      if (body.method === 'eth_chainId') return { ok: true, status: 200, json: async () => ({ result: '0x38' }) };
      if (body.method === 'eth_blockNumber') return { ok: true, status: 200, json: async () => ({ result: '0x200' }) };
      if (body.method === 'eth_getLogs') return { ok: true, status: 200, json: async () => ({ result: [] }) };
      if (body.method === 'eth_getBalance') return { ok: true, status: 200, json: async () => ({ result: '0x0' }) };
      if (body.method === 'eth_call') return { ok: true, status: 200, json: async () => ({ result: '0x' + '0'.repeat(64) }) };
    }
    throw new Error(`Unexpected URL in test 9: ${s}`);
  };

  const r9 = await runWatchtowerCycle(multiNodeEnv, mockFetch9);
  assert.strictEqual(r9.solvency.solvent, false, 'Node 1 HTTP 404 on /mosaic must fail over to Node 2 and catch 0-Vault deficit');
  assert.strictEqual(r9.solvency.assets.BNB.totalSupplyAtomic, '100000000');
  assert.strictEqual(tg9.length, 1);
  assert.ok(tg9[0].text.includes('CRITICAL: RESERVE DEFICIT DETECTED'));

  // Equal storedLastBlock === latestBlock MUST NOT re-scan or fire duplicate alerts!
  const kv9 = new Map([[`last_verified_block:testnet2:${env.BSC_VAULT_ADDRESS.toLowerCase()}`, '5000']]);
  const tgEq = [];
  const rEq = await runWatchtowerCycle(
    {
      ...env,
      WATCHTOWER_KV: { get: async (k) => kv9.get(k) ?? null, put: async (k, v) => kv9.set(k, v) },
    },
    async (u, o) => {
      if (String(u).includes('api.telegram.org')) {
        tgEq.push(JSON.parse(o.body));
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      return mockFetch(u, o);
    }
  );
  assert.strictEqual(rEq.checkedWithdrawals, 0, 'Equal storedLastBlock===latestBlock must not re-scan past blocks');
  assert.strictEqual(tgEq.length, 0, 'Equal storedLastBlock===latestBlock must fire 0 duplicate alerts');
  console.log('  [PASS] 9. Hunt #11 H-6 & M-4: /mosaic 404 failover catches deficit & equal head fires 0 duplicate alerts');
}

// 10. Hunt #12 L-3 & Hunt #15 L-2/L-3 (rc-6): Missing required config fails closed, BSC RPC outage alerts Telegram + suppresses heartbeat, and KV dedupes repeated alerts!
{
  const tg10a = [];
  const rMissing = await runWatchtowerCycle(
    { ...env, SIRIUS_BRIDGE_ADDRESS: '' },
    async (u, o) => {
      if (String(u).includes('api.telegram.org')) {
        tg10a.push(JSON.parse(o.body));
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      return mockFetch(u, o);
    }
  );
  assert.strictEqual(rMissing.ok, false);
  assert.strictEqual(rMissing.error, 'WATCHTOWER_CONFIG_INCOMPLETE');
  assert.strictEqual(rMissing.heartbeatOk, false);
  assert.strictEqual(tg10a.length, 1);

  const tg10b = [];
  let hb10b = false;
  const rRpcDown = await runWatchtowerCycle(env, async (u, o) => {
    const s = String(u);
    if (s.includes('/api/clob/health')) return { ok: true, status: 200, json: async () => ({ ok: true, network: 'testnet2' }) };
    if (s.includes('api.telegram.org')) {
      tg10b.push(JSON.parse(o.body));
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    if (s.includes('hc-ping.com')) {
      hb10b = true;
      return { ok: true, status: 200 };
    }
    if (s.includes('bsc-rpc.test')) {
      throw new Error('BSC RPC unreachable');
    }
    return mockFetch(u, o);
  });
  assert.strictEqual(rRpcDown.heartbeatOk, false, 'BSC RPC outage must suppress dead-man-switch heartbeat');
  assert.strictEqual(hb10b, false);
  assert.ok(rRpcDown.alerts.some((a) => a.type === 'bsc_scan_error'), 'BSC RPC outage must emit explicit bsc_scan_error alert');
  assert.ok(tg10b.some((m) => m.text.includes('WATCHTOWER BSC RPC SCAN FAILED')));

  // KV-backed alert deduplication when cursor is held across ticks
  const kv10 = new Map();
  const mockKv10 = {
    get: async (k) => kv10.get(k) ?? null,
    put: async (k, v) => { kv10.set(k, v); },
  };
  const tg10c = [];
  const fetch10c = async (u, o) => {
    if (String(u).includes('api.telegram.org')) {
      tg10c.push(JSON.parse(o.body));
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    if (String(u).includes('sirius-rpc.test')) throw new Error('Sirius RPC down');
    return mockFetch(u, o);
  };
  await runWatchtowerCycle({ ...env, WATCHTOWER_KV: mockKv10 }, fetch10c);
  const sentAfterTick1 = tg10c.length;
  assert.ok(sentAfterTick1 >= 2, 'Tick 1 should send alerts for unverifiable withdrawals + paused');
  await runWatchtowerCycle({ ...env, WATCHTOWER_KV: mockKv10 }, fetch10c);
  assert.strictEqual(tg10c.length, sentAfterTick1, 'Tick 2 with held KV cursor must dedupe already-sent alerts instead of spamming Telegram');

  // Verify bsc_scan_error (e.g. HTTP 429) also obeys KV 1h cooldown instead of spamming every 10 minutes
  const kv10d = new Map();
  const mockKv10d = { get: async (k) => kv10d.get(k) ?? null, put: async (k, v) => { kv10d.set(k, v); } };
  const tg10d = [];
  const fetch10d = async (u, o) => {
    const s = String(u);
    if (s.includes('/api/clob/health')) return { ok: true, status: 200, json: async () => ({ ok: true, network: 'testnet2' }) };
    if (s.includes('api.telegram.org')) {
      tg10d.push(JSON.parse(o.body));
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    if (s.includes('bsc-rpc.test')) return { ok: false, status: 429, json: async () => ({}) };
    return mockFetch(u, o);
  };
  const r429a = await runWatchtowerCycle({ ...env, WATCHTOWER_KV: mockKv10d }, fetch10d);
  assert.strictEqual(r429a.heartbeatOk, false);
  const sentAfter429 = tg10d.length;
  assert.strictEqual(sentAfter429, 1, 'First HTTP 429 scan error should alert Telegram once');
  const r429b = await runWatchtowerCycle({ ...env, WATCHTOWER_KV: mockKv10d }, fetch10d);
  assert.strictEqual(r429b.heartbeatOk, false, 'Repeated HTTP 429 must still suppress heartbeat');
  assert.strictEqual(tg10d.length, sentAfter429, 'Repeated HTTP 429 inside 1h cooldown must NOT re-spam Telegram');
  console.log('  [PASS] 10. Hunt #12 L-3 & Hunt #15 L-2/L-3 (rc-6): config fail-closed, BSC RPC outage alert, and KV alert deduplication');
}

// 11. Hunt #16 I-1 (rc-8): Missing SIRIUS_RPC_URLS fails closed & failed forbidden-sender pubkey resolution marks tick inconclusive (cursor held + alert)
{
  const rNoSiriusRpc = await runWatchtowerCycle(
    { ...env, SIRIUS_RPC_URLS: '' },
    async (u, o) => {
      if (String(u).includes('api.telegram.org')) return { ok: true, status: 200, json: async () => ({ ok: true }) };
      return mockFetch(u, o);
    }
  );
  assert.strictEqual(rNoSiriusRpc.ok, false);
  assert.strictEqual(rNoSiriusRpc.error, 'WATCHTOWER_CONFIG_INCOMPLETE');
  assert.ok(rNoSiriusRpc.missingBindings.includes('SIRIUS_RPC_URLS'));

  // Simulate /account/<forbiddenAddr> throwing 503 on ALL Sirius RPCs while /transactions/confirmed succeeds
  const kv11 = new Map();
  const mockKv11 = { get: async (k) => kv11.get(k) ?? null, put: async (k, v) => { kv11.set(k, v); } };
  let accountFetchCalls11 = 0;
  const rForbiddenErr = await runWatchtowerCycle(
    { ...env, WATCHTOWER_KV: mockKv11 },
    async (u, o) => {
      const s = String(u);
      if (s.includes('/account/')) {
        accountFetchCalls11 += 1;
        throw new Error('Sirius /account 503 outage');
      }
      if (s.includes('api.telegram.org')) return { ok: true, status: 200, json: async () => ({ ok: true }) };
      if (s.includes('hc-ping.com')) return { ok: true, status: 200 };
      return mockFetch(u, o);
    }
  );
  assert.strictEqual(
    accountFetchCalls11,
    1,
    `Failed /account/ resolution must memoize failure within the tick (not retry per withdrawal); saw ${accountFetchCalls11}`
  );
  assert.ok(
    rForbiddenErr.alerts.some((a) => a.type === 'unverifiable_withdrawal' && a.reason === 'FORBIDDEN_BURN_PUBKEY_RESOLUTION_FAILED'),
    'Failed forbidden-sender pubkey resolution must treat withdrawal as inconclusive instead of accepting best-effort'
  );
  assert.strictEqual(
    kv11.get(`last_verified_block:testnet2:${env.BSC_VAULT_ADDRESS.toLowerCase()}`),
    '4989',
    'KV cursor must hold before unverified withdrawal block 4990'
  );
  console.log('  [PASS] 11. Hunt #16 I-1 (rc-8): Missing SIRIUS_RPC_URLS fails closed & failed forbidden-sender pubkey resolution holds cursor');
}

// 12. Hunt #21 I-10 (rc-10): Mainnet watchtower asserts eth_chainId === 0x38 (56) and fails closed on wrong chain!
{
  const tg12 = [];
  const mainWrongChainEnv = {
    ...env,
    SIRIUS_NETWORK: 'mainnet',
    ALERT_ON_RESERVE_DEFICIT: 'true',
    SIRIUS_BRIDGE_ADDRESS: 'XC46DFR25R5EWJWR32E4TFOYC57VXFNPKAASJTLV',
    SIRIUS_HOT_FLOAT_ADDRESS: 'XCVBGX22LJSOBSXNYNCD5DTGEBSSGTNYWWA6N3HR',
    SIRIUS_COLD_ISSUER_ADDRESS: 'XC46DFR25R5EWJWR32E4TFOYC57VXFNPKAASJTLV',
  };
  let hb12 = false;
  const fetchWrongChain = async (u, o = {}) => {
    const s = String(u);
    if (s.includes('/api/clob/health')) return { ok: true, status: 200, json: async () => ({ ok: true, network: 'mainnet' }) };
    if (s.includes('api.telegram.org')) {
      tg12.push(JSON.parse(o.body));
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    if (s.includes('hc-ping.com')) {
      hb12 = true;
      return { ok: true, status: 200 };
    }
    if (s.includes('bsc-rpc.test')) {
      const body = JSON.parse(o.body);
      if (body.method === 'eth_chainId') {
        return { ok: true, status: 200, json: async () => ({ result: '0x61' }) }; // BSC Testnet 97 on Mainnet!
      }
    }
    return mockFetch(u, o);
  };
  const rWrongChain = await runWatchtowerCycle(mainWrongChainEnv, fetchWrongChain);
  assert.strictEqual(rWrongChain.heartbeatOk, false, 'Wrong BSC chainId on Mainnet must suppress heartbeat');
  assert.strictEqual(hb12, false);
  assert.ok(
    rWrongChain.alerts.some((a) => String(a.body || '').includes('BSC_CHAIN_ID_MISMATCH')),
    'Wrong BSC chainId on Mainnet must raise BSC_CHAIN_ID_MISMATCH CRITICAL alert'
  );
  assert.ok(tg12.length >= 1, 'Telegram alert must fire on BSC_CHAIN_ID_MISMATCH');
  console.log('  [PASS] 12. Hunt #21 I-10 (rc-10): Mainnet watchtower rejects wrong eth_chainId (0x61 != 0x38) with alert & suppressed heartbeat\n');
}
