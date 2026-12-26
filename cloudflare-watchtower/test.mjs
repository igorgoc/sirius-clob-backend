#!/usr/bin/env node
import assert from 'node:assert';
import { createRequire } from 'node:module';
import worker, {
  SELECTORS,
  TOPICS,
  checkReserveSolvency,
  encodedHexToSiriusPlain,
  runWatchtowerCycle,
  verifySiriusBurnMatchesWithdrawn,
} from './src/index.js';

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
          version: (168 << 24) | 1,
          signer: '11'.repeat(32),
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
    if (s.includes('bsc-rpc')) {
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

const CANONICAL_MAINNET_USDT = '0x55d398326f99059fF775485246999027B3197955';
const VALID_MAINNET_BRIDGE = 'XB3QOFNGGL7DENKPBW2RO3OVIXLOVLQ5F537V4JZ';
const VALID_MAINNET_HOT_FLOAT = 'XARW26ZW24WKHUHWIX4YA4OZGTD2LJILR54ZH3I4';
const VALID_MAINNET_COLD = 'XCVBGX22LJSOBSXNYNCD5DTGEBSSGTNYWWA6N3HR';
const makeMemoryKv = (seed = {}) => {
  const m = new Map(Object.entries(seed));
  return { store: m, get: async (k) => (m.has(k) ? m.get(k) : null), put: async (k, v) => { m.set(k, v); } };
};
const mainnetBaseEnv = {
  ...env,
  SIRIUS_NETWORK: 'mainnet',
  ALERT_ON_RESERVE_DEFICIT: 'true',
  BSC_RPC_URLS: 'https://bsc-rpc-1.test,https://bsc-rpc-2.test',
  BSC_USDT_ADDRESS: CANONICAL_MAINNET_USDT,
  BSC_VAULT_DEPLOY_BLOCK: '100',
  SIRIUS_RPC_URLS: 'https://sirius-rpc-1.test,https://sirius-rpc-2.test',
  SIRIUS_BRIDGE_ADDRESS: VALID_MAINNET_BRIDGE,
  SIRIUS_HOT_FLOAT_ADDRESS: VALID_MAINNET_HOT_FLOAT,
  SIRIUS_COLD_ISSUER_ADDRESS: VALID_MAINNET_COLD,
  WATCHTOWER_KV: makeMemoryKv(),
};

// 6. Mainnet Solvency: passes when 1:1 backed; alerts on deficit & IGNORES faucet exclusions on Mainnet!
{
  const tgOk = [];
  const hbOk = { pinged: false };
  const mainnetEnv = {
    ...mainnetBaseEnv,
    WATCHTOWER_KV: makeMemoryKv(),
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

  // Tick 1 (60000 -> 65536, gap=5536 > 4000): scans bounded sequential batch [60001..64000], does NOT skip history, holds heartbeat!
  const r8a = await runWatchtowerCycle({ ...env, WATCHTOWER_KV: mockKv }, mockFetch8);
  assert.strictEqual(r8a.ok, true);
  assert.strictEqual(r8a.catchingUp, true, 'Must report catchingUp=true when backlog remains');
  assert.strictEqual(r8a.heartbeatOk, false, 'Must suppress dead-man-switch heartbeat while catching up backlog');
  assert.ok(
    r8a.alerts.some((a) => a.type === 'scan_gap' && a.missedBlocks === 5536 && a.scannedFrom === 60001 && a.scannedTo === 64000),
    'Must alert on scan backlog and scan strictly from storedLastBlock+1 (60001..64000)'
  );
  assert.strictEqual(
    kvStore.get(`last_verified_block:testnet2:${env.BSC_VAULT_ADDRESS.toLowerCase()}`),
    '64000',
    'KV cursor must advance only to actually scanned batch end (64000), never jump over unscanned history'
  );

  // Tick 2 (64000 -> 65536): catches up through 65536, discovers unverifiable withdrawal at 65000, holds cursor at 64999!
  const r8 = await runWatchtowerCycle({ ...env, WATCHTOWER_KV: mockKv }, mockFetch8);
  assert.strictEqual(r8.ok, true);
  assert.ok(
    r8.alerts.some((a) => a.type === 'unverifiable_withdrawal'),
    'Must alert loudly when Sirius RPC outage makes withdrawal verification inconclusive (valid === null)'
  );
  assert.strictEqual(
    kvStore.get(`last_verified_block:testnet2:${env.BSC_VAULT_ADDRESS.toLowerCase()}`),
    '64999',
    'Hunt #11 M-4: Must hold KV cursor right before unverified withdrawal block (65000 - 1 = 64999) so next tick re-verifies'
  );
  console.log('  [PASS] 8. Hunt #6 M-1/M-2, Hunt #11 M-4 & rc-13 M-03: Sequential backlog catch-up + Sirius outage alert + cursor hold');
}

// 9. Hunt #11 H-6 & M-4: First-node 404 on /mosaic/<id> fails over (never 0 supply), equal head does not re-fire duplicate alerts, and failed solvency suppresses dead-man's-switch!
{
  const tg9 = [];
  const hb9 = { pinged: false };
  const bnbBi = BigInt('0x' + bnbMosaic);
  const toPair = (bi) => [Number(bi & 0xffffffffn), Number((bi >> 32n) & 0xffffffffn)];

  const multiNodeEnv = {
    ...mainnetBaseEnv,
    WATCHTOWER_KV: makeMemoryKv(),
    SIRIUS_RPC_URLS: 'https://lagging-node1.sirius.test,https://healthy-node2.sirius.test',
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
    if (s.startsWith('https://healthy-node2.sirius.test/mosaic/' + bnbMosaic)) {
      return { ok: true, status: 200, json: async () => ({ mosaic: { supply: toPair(100_000_000n) } }) };
    }
    if (s.startsWith('https://healthy-node2.sirius.test/mosaic/')) {
      return { ok: true, status: 200, json: async () => ({ mosaic: { supply: toPair(0n) } }) };
    }
    if (s.includes('/account/')) {
      return { ok: false, status: 404 };
    }
    if (s.includes('bsc-rpc')) {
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
    if (s.includes('bsc-rpc')) {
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
    ...mainnetBaseEnv,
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
    if (s.includes('bsc-rpc')) {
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
  console.log('  [PASS] 12. Hunt #21 I-10 (rc-10): Mainnet watchtower rejects wrong eth_chainId (0x61 != 0x38) with alert & suppressed heartbeat');
}

// 13. rc-13 (Astra M-02): Mainnet MUST reject missing/non-canonical USDT, missing inventory addresses, or <2 Sirius RPC hosts
{
  const dummyTgFetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) });
  // 13a. Missing BSC_USDT_ADDRESS on Mainnet -> fail closed, NO heartbeat!
  const rNoUsdt = await runWatchtowerCycle({ ...mainnetBaseEnv, BSC_USDT_ADDRESS: '', SIRIUS_USDT_MOSAIC_ID: '' }, dummyTgFetch);
  assert.strictEqual(rNoUsdt.ok, false);
  assert.strictEqual(rNoUsdt.error, 'WATCHTOWER_CONFIG_INCOMPLETE');
  assert.strictEqual(rNoUsdt.heartbeatOk, false);
  assert.ok(rNoUsdt.missingBindings.some((m) => m.includes('BSC_USDT_ADDRESS')));

  // 13b. Testnet USDT address mistakenly set on Mainnet -> fail closed!
  const rWrongUsdt = await runWatchtowerCycle(
    { ...mainnetBaseEnv, BSC_USDT_ADDRESS: '0x337610d27c682E347C9cD60BD4b3b107C9d34dDd' },
    dummyTgFetch
  );
  assert.strictEqual(rWrongUsdt.ok, false);
  assert.strictEqual(rWrongUsdt.heartbeatOk, false);

  // 13c. Missing SIRIUS_HOT_FLOAT_ADDRESS or SIRIUS_COLD_ISSUER_ADDRESS or <2 distinct Sirius RPCs -> fail closed!
  const rNoHot = await runWatchtowerCycle({ ...mainnetBaseEnv, SIRIUS_HOT_FLOAT_ADDRESS: '' }, dummyTgFetch);
  assert.strictEqual(rNoHot.ok, false);
  assert.strictEqual(rNoHot.heartbeatOk, false);
  const rOneSirius = await runWatchtowerCycle({ ...mainnetBaseEnv, SIRIUS_RPC_URLS: 'https://only-one.test' }, dummyTgFetch);
  assert.strictEqual(rOneSirius.ok, false);
  assert.strictEqual(rOneSirius.heartbeatOk, false);
  console.log('  [PASS] 13. rc-13 (Astra M-02): Mainnet rejects missing/wrong USDT, missing inventory addresses & single Sirius RPC');
}

// 14. rc-13 (Astra M-03): Long outage (cursor=1000, tip=10000) NEVER skips historical blocks (scans 1001..5000 -> 5001..9000 -> 9001..10000)
{
  const kv14 = new Map([[`last_verified_block:testnet2:${vaultAddr.toLowerCase()}`, '1000']]);
  const mockKv14 = { get: async (k) => kv14.get(k) ?? null, put: async (k, v) => kv14.set(k, v) };
  const historicPaused = [{ address: vaultAddr, blockNumber: '0x5dc', transactionHash: '0x' + '44'.repeat(32), topics: pausedEnc.topics, data: pausedEnc.data }]; // block 1500
  const queriedRanges = [];
  const fetch14 = async (u, o = {}) => {
    const s = String(u);
    if (s.includes('/api/clob/health')) return { ok: true, status: 200, json: async () => ({ ok: true, network: 'testnet2' }) };
    if (s.includes('api.telegram.org')) return { ok: true, status: 200, json: async () => ({ ok: true }) };
    if (s.includes('hc-ping.com')) return { ok: true, status: 200 };
    if (s.includes('bsc-rpc')) {
      const body = JSON.parse(o.body);
      if (body.method === 'eth_blockNumber') return { ok: true, status: 200, json: async () => ({ result: '0x' + (10000).toString(16) }) };
      if (body.method === 'eth_getLogs') {
        const fb = Number(BigInt(body.params[0].fromBlock));
        const tb = Number(BigInt(body.params[0].toBlock));
        if (String(body.params[0].address).toLowerCase() === vaultAddr.toLowerCase()) {
          queriedRanges.push([fb, tb]);
          const hits = historicPaused.filter((l) => Number(BigInt(l.blockNumber)) >= fb && Number(BigInt(l.blockNumber)) <= tb);
          return { ok: true, status: 200, json: async () => ({ result: hits }) };
        }
        return { ok: true, status: 200, json: async () => ({ result: [] }) };
      }
    }
    throw new Error(`Unexpected URL in test 14: ${s}`);
  };

  // Tick 1: starts at 1001, stops at 5000, catches historical Paused at block 1500, holds heartbeat!
  const t1 = await runWatchtowerCycle({ ...env, WATCHTOWER_KV: mockKv14 }, fetch14);
  assert.strictEqual(queriedRanges[0][0], 1001, 'Tick 1 MUST start strictly at storedCursor + 1 (1001)');
  assert.strictEqual(kv14.get(`last_verified_block:testnet2:${vaultAddr.toLowerCase()}`), '5000');
  assert.strictEqual(t1.catchingUp, true);
  assert.strictEqual(t1.heartbeatOk, false);
  assert.ok(t1.alerts.some((a) => a.type === 'vault_gov' && a.event === 'Paused'), 'Must detect historical event at block 1500');

  // Tick 2: scans 5001..9000, holds heartbeat!
  const t2 = await runWatchtowerCycle({ ...env, WATCHTOWER_KV: mockKv14 }, fetch14);
  assert.strictEqual(kv14.get(`last_verified_block:testnet2:${vaultAddr.toLowerCase()}`), '9000');
  assert.strictEqual(t2.catchingUp, true);
  assert.strictEqual(t2.heartbeatOk, false);

  // Tick 3: scans through 10000, caught up, heartbeat resumes!
  const t3 = await runWatchtowerCycle({ ...env, WATCHTOWER_KV: mockKv14 }, fetch14);
  assert.strictEqual(kv14.get(`last_verified_block:testnet2:${vaultAddr.toLowerCase()}`), '10000');
  assert.strictEqual(t3.catchingUp, false);
  assert.strictEqual(t3.heartbeatOk, true);
  console.log('  [PASS] 14. rc-13 (Astra M-03): Long outage catches up sequentially (1001..5000..9000..10000) without skipping a single block');
}

// 15. rc-13 (Astra M-04): Incomplete Sirius burn evidence (missing hash/signer/version/height or <2 Mainnet RPCs) NEVER returns valid=true!
{
  const mainBridgeHex = Buffer.from(sdk.RawAddress.stringToAddress(VALID_MAINNET_BRIDGE)).toString('hex').toUpperCase();
  const h15 = 'AB'.repeat(32);
  const mBi = BigInt('0x' + bnbMosaic);
  const fullTx = {
    meta: { hash: h15, height: [5000, 0] },
    transaction: {
      type: 16724,
      version: (184 << 24) | 1,
      signer: '22'.repeat(32),
      recipient: mainBridgeHex,
      mosaics: [{ id: [Number(mBi & 0xffffffffn), Number((mBi >> 32n) & 0xffffffffn)], amount: [1, 0] }],
      message: { type: 0, payload: Buffer.from(`BSC:${recipient}`, 'utf8').toString('hex') },
    },
  };
  const claim = { siriusTxHash: h15, token: ethers.ZeroAddress, recipient, amountWei: '1000000000000' };

  // 15a. Missing hash, signer, version, height (Astra exact PoC!) -> MUST NOT be valid=true!
  const rIncomplete = await verifySiriusBurnMatchesWithdrawn(
    mainnetBaseEnv,
    claim,
    async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        meta: {},
        transaction: {
          type: 16724,
          recipient: mainBridgeHex,
          mosaics: [{ id: bnbMosaic, amount: [1, 0] }],
          message: { type: 0, payload: Buffer.from(`BSC:${recipient}`, 'utf8').toString('hex') },
        },
      }),
    }),
    new Set()
  );
  assert.strictEqual(rIncomplete.valid, null, 'Missing hash/signer/version/height MUST be inconclusive (null), NEVER valid=true');

  // 15b. Only 1 of 2 Mainnet Sirius RPCs agrees (node 2 unreachable) -> MUST be inconclusive (null)!
  const rSingleNode = await verifySiriusBurnMatchesWithdrawn(
    mainnetBaseEnv,
    claim,
    async (u) => {
      const s = String(u);
      if (s.includes('sirius-rpc-2.test')) throw new Error('Node 2 unreachable');
      if (s.includes('/chain/height')) return { ok: true, status: 200, json: async () => ({ height: [5010, 0] }) };
      return { ok: true, status: 200, json: async () => fullTx };
    },
    new Set()
  );
  assert.strictEqual(rSingleNode.valid, null, 'Single Sirius RPC alone MUST NOT pass Mainnet 2-node agreement');

  // 15c. Only 1 confirmation (tip == txHeight) on Mainnet -> MUST be inconclusive until >=2 confirmations!
  const rLowConf = await verifySiriusBurnMatchesWithdrawn(
    mainnetBaseEnv,
    claim,
    async (u) => {
      if (String(u).includes('/chain/height')) return { ok: true, status: 200, json: async () => ({ height: [5000, 0] }) };
      return { ok: true, status: 200, json: async () => fullTx };
    },
    new Set()
  );
  assert.strictEqual(rLowConf.valid, null, '1 confirmation (<2 floor) on Mainnet MUST be inconclusive');

  // 15d. Both independent Sirius RPCs return complete matching payload with >=2 confirmations -> valid=true!
  const rTwoNodes = await verifySiriusBurnMatchesWithdrawn(
    mainnetBaseEnv,
    claim,
    async (u) => {
      if (String(u).includes('/chain/height')) return { ok: true, status: 200, json: async () => ({ height: [5005, 0] }) };
      return { ok: true, status: 200, json: async () => fullTx };
    },
    new Set()
  );
  assert.strictEqual(rTwoNodes.valid, true);
  assert.strictEqual(rTwoNodes.agreeingNodes, 2);
  console.log('  [PASS] 15. rc-13 (Astra M-04): Watchtower enforces complete Sirius burn fields, >=2 confs & 2-node Mainnet agreement');
}

// 16. rc-13 (Astra M-05): Per-endpoint chainId verification prevents failover to unchecked/wrong-chain BSC RPC & rejects empty '0x' ABI!
{
  const wrongEndpointCalls = [];
  const fetch16 = async (u, o = {}) => {
    const s = String(u);
    if (s.includes('/account/')) return { ok: true, status: 200, json: async () => ({ account: { mosaics: [] } }) };
    if (s.includes('/mosaic/')) return { ok: true, status: 200, json: async () => ({ mosaic: { supply: [0, 0] } }) };
    if (s.includes('primary.bsc.test')) {
      const body = JSON.parse(o.body);
      if (body.method === 'eth_chainId') return { ok: true, status: 200, json: async () => ({ result: '0x38' }) };
      throw new Error('primary unavailable after eth_chainId');
    }
    if (s.includes('wrong.bsc.test')) {
      const body = JSON.parse(o.body);
      wrongEndpointCalls.push(body.method);
      if (body.method === 'eth_chainId') return { ok: true, status: 200, json: async () => ({ result: '0x61' }) }; // Wrong chain!
      return { ok: true, status: 200, json: async () => ({ result: '0x' + '0'.repeat(64) }) };
    }
    throw new Error(`Unexpected URL in test 16: ${s}`);
  };
  await assert.rejects(
    () => checkReserveSolvency({ ...mainnetBaseEnv, BSC_RPC_URLS: 'https://primary.bsc.test,https://wrong.bsc.test' }, fetch16),
    /primary unavailable/
  );
  assert.deepStrictEqual(
    wrongEndpointCalls,
    ['eth_chainId'],
    'Wrong-chain secondary BSC RPC must ONLY receive eth_chainId and NEVER be used as failover for eth_getBalance/eth_call!'
  );

  // Empty '0x' eth_call response MUST throw MALFORMED_ABI_UINT256 (never coerce to 0n!)
  await assert.rejects(
    () =>
      checkReserveSolvency(
        mainnetBaseEnv,
        async (u, o = {}) => {
          const s = String(u);
          if (s.includes('/account/')) return { ok: true, status: 200, json: async () => ({ account: { mosaics: [] } }) };
          if (s.includes('/mosaic/')) return { ok: true, status: 200, json: async () => ({ mosaic: { supply: [0, 0] } }) };
          const body = JSON.parse(o.body);
          if (body.method === 'eth_chainId') return { ok: true, status: 200, json: async () => ({ result: '0x38' }) };
          if (body.method === 'eth_getBalance') return { ok: true, status: 200, json: async () => ({ result: '0x0' }) };
          if (body.method === 'eth_call') return { ok: true, status: 200, json: async () => ({ result: '0x' }) }; // Empty ABI!
          throw new Error(`Unexpected method: ${body.method}`);
        }
      ),
    /MALFORMED_ABI_UINT256/
  );
  console.log('  [PASS] 16. rc-13 (Astra M-05): Per-endpoint BSC chainId verification blocks unchecked failover & rejects empty 0x ABI');
}

// 17. rc-14 (Astra RC13-M-01 exact PoC): KV read failure MUST NOT fall back to latest-4800, MUST NOT overwrite cursor, MUST hold heartbeat, and recovers gap-free!
{
  const cursorKey = `last_verified_block:mainnet:${vaultAddr.toLowerCase()}`;
  const kvStore17 = new Map([[cursorKey, '1000']]);
  let logCalls = [];
  const fetch17 = async (u, o = {}) => {
    const s = String(u);
    if (s.includes('/api/clob/health')) return { ok: true, status: 200, json: async () => ({ ok: true, network: 'mainnet' }) };
    if (s.includes('api.telegram.org')) return { ok: true, status: 200, json: async () => ({ ok: true }) };
    if (s.includes('hc-ping.com')) return { ok: true, status: 200 };
    if (s.includes('/account/')) return { ok: true, status: 200, json: async () => ({ account: { mosaics: [] } }) };
    if (s.includes('/mosaic/')) return { ok: true, status: 200, json: async () => ({ mosaic: { supply: [0, 0] } }) };
    if (s.includes('bsc-rpc')) {
      const body = JSON.parse(o.body);
      if (body.method === 'eth_chainId') return { ok: true, status: 200, json: async () => ({ result: '0x38' }) };
      if (body.method === 'eth_blockNumber') return { ok: true, status: 200, json: async () => ({ result: '0x' + (10000).toString(16) }) };
      if (body.method === 'eth_getBalance') return { ok: true, status: 200, json: async () => ({ result: '0x0' }) };
      if (body.method === 'eth_call') return { ok: true, status: 200, json: async () => ({ result: '0x' + '0'.repeat(64) }) };
      if (body.method === 'eth_getLogs') {
        logCalls.push([Number(BigInt(body.params[0].fromBlock)), Number(BigInt(body.params[0].toBlock))]);
        return { ok: true, status: 200, json: async () => ({ result: [] }) };
      }
    }
    throw new Error(`Unexpected URL in test 17: ${s}`);
  };

  // 17a. Failing KV.get while KV.put succeeds -> 0 eth_getLogs, cursor preserved at '1000', heartbeatOk=false!
  const rReadFail = await runWatchtowerCycle(
    {
      ...mainnetBaseEnv,
      WATCHTOWER_KV: {
        get: async () => { throw new Error('KV transient read outage'); },
        put: async (k, v) => { kvStore17.set(k, v); },
      },
    },
    fetch17
  );
  assert.strictEqual(logCalls.length, 0, 'Must NOT run fallback eth_getLogs scan when KV.get throws');
  assert.strictEqual(kvStore17.get(cursorKey), '1000', 'Durable KV cursor MUST remain 1000 (never overwritten to 10000!)');
  assert.strictEqual(rReadFail.heartbeatOk, false, 'Must suppress heartbeat on KV read failure');
  assert.ok(rReadFail.alerts.some((a) => a.type === 'kv_read_error'), 'Must emit dedicated kv_read_error alert');

  // 17b. Once KV recovers, catch-up resumes strictly from 1001..5000 (gap-free!)
  const rRecovered = await runWatchtowerCycle(
    {
      ...mainnetBaseEnv,
      WATCHTOWER_KV: { get: async (k) => kvStore17.get(k) ?? null, put: async (k, v) => { kvStore17.set(k, v); } },
    },
    fetch17
  );
  assert.strictEqual(logCalls[0][0], 1001, 'After KV recovery, scan MUST resume strictly from 1001');
  assert.strictEqual(kvStore17.get(cursorKey), '5000');
  assert.strictEqual(rRecovered.catchingUp, true);
  assert.strictEqual(rRecovered.heartbeatOk, false);
  console.log('  [PASS] 17. rc-14 (Astra RC13-M-01): KV read outage refuses fallback scan, preserves cursor, suppresses heartbeat & recovers gap-free');
}

// 18. rc-14 (Astra RC13-M-01): KV write failure, corrupt cursor, ahead-of-tip cursor, and missing Mainnet KV/deployBlock all fail closed!
{
  const cursorKey = `last_verified_block:mainnet:${vaultAddr.toLowerCase()}`;
  const fetch18 = async (u, o = {}) => {
    const s = String(u);
    if (s.includes('/api/clob/health')) return { ok: true, status: 200, json: async () => ({ ok: true, network: 'mainnet' }) };
    if (s.includes('api.telegram.org')) return { ok: true, status: 200, json: async () => ({ ok: true }) };
    if (s.includes('hc-ping.com')) return { ok: true, status: 200 };
    if (s.includes('/account/')) return { ok: true, status: 200, json: async () => ({ account: { mosaics: [] } }) };
    if (s.includes('/mosaic/')) return { ok: true, status: 200, json: async () => ({ mosaic: { supply: [0, 0] } }) };
    const body = JSON.parse(o.body);
    if (body.method === 'eth_chainId') return { ok: true, status: 200, json: async () => ({ result: '0x38' }) };
    if (body.method === 'eth_blockNumber') return { ok: true, status: 200, json: async () => ({ result: '0x' + (10000).toString(16) }) };
    if (body.method === 'eth_getBalance') return { ok: true, status: 200, json: async () => ({ result: '0x0' }) };
    if (body.method === 'eth_call') return { ok: true, status: 200, json: async () => ({ result: '0x' + '0'.repeat(64) }) };
    if (body.method === 'eth_getLogs') return { ok: true, status: 200, json: async () => ({ result: [] }) };
    throw new Error(`Unexpected: ${s}`);
  };

  // 18a. Missing WATCHTOWER_KV on Mainnet -> WATCHTOWER_CONFIG_INCOMPLETE
  const rNoKv = await runWatchtowerCycle({ ...mainnetBaseEnv, WATCHTOWER_KV: null }, fetch18);
  assert.strictEqual(rNoKv.ok, false);
  assert.strictEqual(rNoKv.heartbeatOk, false);
  assert.ok(rNoKv.missingBindings.some((b) => b.includes('WATCHTOWER_KV')));

  // 18b. Missing BSC_VAULT_DEPLOY_BLOCK on Mainnet -> WATCHTOWER_CONFIG_INCOMPLETE
  const rNoDeploy = await runWatchtowerCycle({ ...mainnetBaseEnv, BSC_VAULT_DEPLOY_BLOCK: '' }, fetch18);
  assert.strictEqual(rNoDeploy.ok, false);
  assert.strictEqual(rNoDeploy.heartbeatOk, false);
  assert.ok(rNoDeploy.missingBindings.some((b) => b.includes('BSC_VAULT_DEPLOY_BLOCK')));

  // 18c. Corrupt non-integer KV cursor -> kv_corrupt_cursor, cursor untouched, heartbeatOk=false
  const corruptKv = makeMemoryKv({ [cursorKey]: 'corrupt-value' });
  const rCorrupt = await runWatchtowerCycle({ ...mainnetBaseEnv, WATCHTOWER_KV: corruptKv }, fetch18);
  assert.strictEqual(rCorrupt.heartbeatOk, false);
  assert.ok(rCorrupt.alerts.some((a) => a.type === 'kv_corrupt_cursor'));
  assert.strictEqual(corruptKv.store.get(cursorKey), 'corrupt-value');

  // 18d. Ahead-of-tip cursor (20000 > 10000) -> cursor_ahead_of_tip, cursor untouched, heartbeatOk=false
  const aheadKv = makeMemoryKv({ [cursorKey]: '20000' });
  const rAhead = await runWatchtowerCycle({ ...mainnetBaseEnv, WATCHTOWER_KV: aheadKv }, fetch18);
  assert.strictEqual(rAhead.heartbeatOk, false);
  assert.ok(rAhead.alerts.some((a) => a.type === 'cursor_ahead_of_tip'));
  assert.strictEqual(aheadKv.store.get(cursorKey), '20000');

  // 18e. KV.put throws -> kv_write_error, heartbeatOk=false
  const rWriteFail = await runWatchtowerCycle(
    {
      ...mainnetBaseEnv,
      WATCHTOWER_KV: {
        get: async () => '9990',
        put: async () => { throw new Error('KV write quota exceeded'); },
      },
    },
    fetch18
  );
  assert.strictEqual(rWriteFail.heartbeatOk, false, 'KV write failure MUST suppress dead-man-switch heartbeat');
  assert.ok(rWriteFail.alerts.some((a) => a.type === 'kv_write_error'));

  // 18f. Fresh Mainnet KV seeds strictly from BSC_VAULT_DEPLOY_BLOCK (2000 -> 5999, NOT 5200..10000!)
  const freshKv = makeMemoryKv();
  const seedRanges = [];
  const rSeed = await runWatchtowerCycle(
    { ...mainnetBaseEnv, BSC_VAULT_DEPLOY_BLOCK: '2000', WATCHTOWER_KV: freshKv },
    async (u, o = {}) => {
      if (String(u).includes('bsc-rpc')) {
        const body = JSON.parse(o.body);
        if (body.method === 'eth_getLogs' && String(body.params[0].address).toLowerCase() === vaultAddr.toLowerCase()) {
          seedRanges.push([Number(BigInt(body.params[0].fromBlock)), Number(BigInt(body.params[0].toBlock))]);
        }
      }
      return fetch18(u, o);
    }
  );
  assert.strictEqual(seedRanges[0][0], 2000, 'Fresh Mainnet KV must seed strictly from BSC_VAULT_DEPLOY_BLOCK (2000)');
  assert.strictEqual(freshKv.store.get(cursorKey), '5999');
  assert.strictEqual(rSeed.catchingUp, true);
  assert.strictEqual(rSeed.heartbeatOk, false);
  console.log('  [PASS] 18. rc-14 (Astra RC13-M-01): Missing KV/deployBlock, corrupt/ahead cursors, KV.put failure & deploy-block seeding all verified');
}

// 19. rc-14 (Astra RC13-L-01): Same hostname on different ports MUST NOT count as 2 independent Sirius endpoints!
{
  const dummyTgFetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) });
  const rSameHostDiffPort = await runWatchtowerCycle(
    {
      ...mainnetBaseEnv,
      WATCHTOWER_KV: makeMemoryKv(),
      SIRIUS_RPC_URLS: 'https://same.sirius.test:3000,https://same.sirius.test:3001,https://same.sirius.test./',
    },
    dummyTgFetch
  );
  assert.strictEqual(rSameHostDiffPort.ok, false, 'Same hostname across ports must fail Mainnet >=2 distinct hostnames check');
  assert.strictEqual(rSameHostDiffPort.heartbeatOk, false);
  assert.ok(rSameHostDiffPort.missingBindings.some((b) => b.includes('SIRIUS_RPC_URLS')));
  console.log('  [PASS] 19. rc-14 (Astra RC13-L-01): Same-hostname different-port URLs collapse to 1 endpoint and fail Mainnet quorum check');
}

// 20. rc-15 (Hunt #26 M-26-1 exact PoC): Mainnet requires >=2 distinct BSC RPC hostnames & cross-checks eth_getLogs so a censoring primary CANNOT hide a forged Withdrawn!
{
  const dummyTg = async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) });
  // 20a. Single BSC RPC or same-host different-port BSC RPCs MUST fail Mainnet config gate
  const rSingleBsc = await runWatchtowerCycle(
    { ...mainnetBaseEnv, BSC_RPC_URLS: 'https://bsc-only.test', WATCHTOWER_KV: makeMemoryKv() },
    dummyTg
  );
  assert.strictEqual(rSingleBsc.ok, false);
  assert.strictEqual(rSingleBsc.error, 'WATCHTOWER_CONFIG_INCOMPLETE');
  assert.ok(rSingleBsc.missingBindings.some((b) => b.includes('BSC_RPC_URLS')));

  const rSameHostBsc = await runWatchtowerCycle(
    { ...mainnetBaseEnv, BSC_RPC_URLS: 'https://bsc.test:8545,https://BSC.test.:8546', WATCHTOWER_KV: makeMemoryKv() },
    dummyTg
  );
  assert.strictEqual(rSameHostBsc.ok, false);
  assert.ok(rSameHostBsc.missingBindings.some((b) => b.includes('BSC_RPC_URLS')));

  // 20b. Primary returns empty eth_getLogs (censoring), secondary holds a forged Withdrawn -> MUST catch CRITICAL unmatched withdrawal + log divergence + hold heartbeat!
  const tg20 = [];
  const forged20 = makeWithdrawnLog('EE'.repeat(32), ethers.parseEther('1'), '0x' + '66'.repeat(32), 500);
  const fetch20 = async (u, o = {}) => {
    const s = String(u);
    if (s.includes('/api/clob/health')) return { ok: true, status: 200, json: async () => ({ ok: true, network: 'mainnet' }) };
    if (s.includes('api.telegram.org')) {
      tg20.push(JSON.parse(o.body));
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    if (s.includes('hc-ping.com')) return { ok: true, status: 200 };
    if (s.includes('/transactions/confirmed/')) return { ok: false, status: 404 };
    if (s.includes('/account/')) return { ok: true, status: 200, json: async () => ({ account: { mosaics: [], publicKey: 'CC'.repeat(32) } }) };
    if (s.includes('/mosaic/')) return { ok: true, status: 200, json: async () => ({ mosaic: { supply: [0, 0] } }) };
    const body = JSON.parse(o.body);
    if (body.method === 'eth_chainId') return { ok: true, status: 200, json: async () => ({ result: '0x38' }) };
    if (body.method === 'eth_blockNumber') return { ok: true, status: 200, json: async () => ({ result: '0x200' }) };
    if (body.method === 'eth_getBalance') return { ok: true, status: 200, json: async () => ({ result: '0x0' }) };
    if (body.method === 'eth_call') return { ok: true, status: 200, json: async () => ({ result: '0x' + '0'.repeat(64) }) };
    if (body.method === 'eth_getLogs') {
      if (s.includes('bsc-b.test') && String(body.params[0].address).toLowerCase() === vaultAddr.toLowerCase()) {
        return { ok: true, status: 200, json: async () => ({ result: [forged20] }) };
      }
      return { ok: true, status: 200, json: async () => ({ result: [] }) };
    }
    throw new Error(`Unexpected URL in test 20: ${s}`);
  };
  const rCensored = await runWatchtowerCycle(
    { ...mainnetBaseEnv, BSC_RPC_URLS: 'https://bsc-a.test,https://bsc-b.test', WATCHTOWER_KV: makeMemoryKv() },
    fetch20
  );
  assert.strictEqual(rCensored.checkedWithdrawals, 1, 'Secondary RPC forged Withdrawn MUST be detected despite censoring primary');
  assert.ok(rCensored.alerts.some((a) => a.type === 'unmatched_withdrawal'), 'Must raise CRITICAL unmatched_withdrawal');
  assert.ok(rCensored.alerts.some((a) => a.type === 'bsc_rpc_log_divergence'), 'Must alert on BSC RPC log divergence');
  assert.strictEqual(rCensored.heartbeatOk, false, 'Log divergence MUST suppress dead-man-switch heartbeat');
  assert.ok(tg20.some((m) => m.text.includes('UNMATCHED BSC WITHDRAWAL')));
  console.log('  [PASS] 20. rc-15 (Hunt #26 M-26-1): Mainnet enforces >=2 distinct BSC RPC hostnames & cross-checks logs against censoring primary');
}

// 21. rc-15 (Hunt #26 L-26-3): Mainnet rejects BSC_VAULT_DEPLOY_BLOCK="0" and implausibly stale fresh seeds (>500k behind tip)
{
  const dummyTg = async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) });
  const rZeroDeploy = await runWatchtowerCycle(
    { ...mainnetBaseEnv, BSC_VAULT_DEPLOY_BLOCK: '0', WATCHTOWER_KV: makeMemoryKv() },
    dummyTg
  );
  assert.strictEqual(rZeroDeploy.ok, false, 'BSC_VAULT_DEPLOY_BLOCK="0" must fail Mainnet config gate');
  assert.strictEqual(rZeroDeploy.heartbeatOk, false);
  assert.ok(rZeroDeploy.missingBindings.some((b) => b.includes('BSC_VAULT_DEPLOY_BLOCK')));

  const rStaleSeed = await runWatchtowerCycle(
    { ...mainnetBaseEnv, BSC_VAULT_DEPLOY_BLOCK: '100', WATCHTOWER_KV: makeMemoryKv() },
    async (u, o = {}) => {
      const s = String(u);
      if (s.includes('/api/clob/health')) return { ok: true, status: 200, json: async () => ({ ok: true, network: 'mainnet' }) };
      if (s.includes('api.telegram.org')) return { ok: true, status: 200, json: async () => ({ ok: true }) };
      if (s.includes('hc-ping.com')) return { ok: true, status: 200 };
      if (s.includes('/account/')) return { ok: true, status: 200, json: async () => ({ account: { mosaics: [] } }) };
      if (s.includes('/mosaic/')) return { ok: true, status: 200, json: async () => ({ mosaic: { supply: [0, 0] } }) };
      const body = JSON.parse(o.body);
      if (body.method === 'eth_chainId') return { ok: true, status: 200, json: async () => ({ result: '0x38' }) };
      if (body.method === 'eth_blockNumber') return { ok: true, status: 200, json: async () => ({ result: '0x' + (1_000_000).toString(16) }) };
      if (body.method === 'eth_getBalance') return { ok: true, status: 200, json: async () => ({ result: '0x0' }) };
      if (body.method === 'eth_call') return { ok: true, status: 200, json: async () => ({ result: '0x' + '0'.repeat(64) }) };
      throw new Error(`Unexpected URL in test 21: ${s}`);
    }
  );
  assert.strictEqual(rStaleSeed.heartbeatOk, false);
  assert.ok(rStaleSeed.alerts.some((a) => a.type === 'deploy_block_too_stale'), 'Implausibly stale deploy block must fail closed');
  console.log('  [PASS] 21. rc-15 (Hunt #26 L-26-3): Rejects deployBlock=0 and implausibly stale fresh Mainnet seeds');
}

// 22. rc-15 (Hunt #26 L-26-1 exact PoC): KV-read outage & cursor-ahead alerts deduplicate across repeated cron ticks!
{
  let tip = 100;
  const tg22 = [];
  const fetch22 = async (u, o = {}) => {
    const s = String(u);
    if (s.includes('/api/clob/health')) return { ok: true, status: 200, json: async () => ({ ok: true, network: 'mainnet' }) };
    if (s.includes('api.telegram.org')) {
      tg22.push(JSON.parse(o.body).text || '');
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    if (s.includes('hc-ping.com')) return { ok: true, status: 200 };
    if (s.includes('/account/')) return { ok: true, status: 200, json: async () => ({ account: { mosaics: [] } }) };
    if (s.includes('/mosaic/')) return { ok: true, status: 200, json: async () => ({ mosaic: { supply: [0, 0] } }) };
    const body = JSON.parse(o.body);
    if (body.method === 'eth_chainId') return { ok: true, status: 200, json: async () => ({ result: '0x38' }) };
    if (body.method === 'eth_blockNumber') return { ok: true, status: 200, json: async () => ({ result: '0x' + tip.toString(16) }) };
    if (body.method === 'eth_getBalance') return { ok: true, status: 200, json: async () => ({ result: '0x0' }) };
    if (body.method === 'eth_call') return { ok: true, status: 200, json: async () => ({ result: '0x' + '0'.repeat(64) }) };
    if (body.method === 'eth_getLogs') return { ok: true, status: 200, json: async () => ({ result: [] }) };
    throw new Error(`Unexpected URL in test 22: ${s}`);
  };

  // 22a. 3 ticks with broken KV -> only 1 CRITICAL kv_read_error Telegram alert (not 3!)
  const brokenKv22 = {
    get: async () => { throw new Error('KV GET failed'); },
    put: async () => { throw new Error('KV PUT failed'); },
  };
  for (let i = 0; i < 3; i++) {
    const r = await runWatchtowerCycle({ ...mainnetBaseEnv, WATCHTOWER_KV: brokenKv22 }, fetch22);
    assert.strictEqual(r.heartbeatOk, false);
  }
  assert.strictEqual(
    tg22.filter((t) => t.includes('KV CHECKPOINT READ FAILED')).length,
    1,
    'Repeated KV read outages must dedupe to 1 Telegram alert within cooldown'
  );

  // 22b. 3 ticks with cursor=500 above moving tip 100..102 -> only 1 cursor_ahead Telegram alert!
  const aheadKv22 = makeMemoryKv({ [`last_verified_block:mainnet:${vaultAddr.toLowerCase()}`]: '500' });
  tg22.length = 0;
  for (let i = 0; i < 3; i++) {
    tip = 100 + i;
    const r = await runWatchtowerCycle({ ...mainnetBaseEnv, WATCHTOWER_KV: aheadKv22 }, fetch22);
    assert.strictEqual(r.heartbeatOk, false);
  }
  assert.strictEqual(
    tg22.filter((t) => t.includes('CURSOR AHEAD OF BSC TIP')).length,
    1,
    'Cursor-ahead alerts must key strictly on storedLastBlock (not moving latestBlock)'
  );
  console.log('  [PASS] 22. rc-15 (Hunt #26 L-26-1): KV outage & cursor-ahead alerts deduplicate cleanly across cron ticks\n');
}
