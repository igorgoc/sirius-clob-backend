/**
 * Round 6 Pre-Mainnet Switch Isolation & Zero-Testnet-Leak Regression Suite
 *
 * Verifies that flipping SIRIUS_NETWORK=mainnet (184) with ZERO Mainnet keys or
 * bridge env vars leaks ZERO Testnet addresses, mosaics, chainIds, explorers,
 * faucets, or local cluster/*.json Testnet keypairs across backend & frontend.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const FE_CLOB_DIR = path.resolve(ROOT, '../web-wallet-exchange/src/modules/services/submodule/clob');

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ✅ ${name}`);
  } catch (err) {
    console.error(`  ❌ ${name}:`, err.message);
    process.exitCode = 1;
    throw err;
  }
}

console.log('\n🛡️  Running Pre-Mainnet Switch Isolation & Zero-Testnet-Leak Suite...\n');

test('1. Pure Mainnet boot (SIRIUS_NETWORK=mainnet, no Mainnet keys) leaks ZERO Testnet config/keys/addresses', () => {
  const tmpDb = path.join(os.tmpdir(), `clob_mainnet_isolation_${Date.now()}.db`);
  try {
    const script = `
      const cfg = require('./dashboard/testnet2_config');
      const l1Client = require('./dashboard/testnet2_client');
      const bft = require('./dashboard/bft_l1_services');
      const bridge = require('./dashboard/bsc_bridge_quorum');
      const swap = require('./dashboard/swap_api');
      const dbMod = require('./dashboard/clob_db');

      let vaultErr = null;
      try { l1Client.getOrInitVaultAccount(); } catch (e) { vaultErr = e.message; }

      const db = dbMod.getDb(${JSON.stringify(tmpDb)});
      const row = dbMod.upsertBridgeTransfer({
        transferId: 'IN:56:1:0x' + 'a'.repeat(16),
        direction: 'BSC_TO_SIRIUS',
        token: 'USDT',
        amountAtomic: '10000000',
        amountWei: '10000000000000000000',
        sourceTxHash: '0x' + 'a'.repeat(64),
        destAddress: 'XAEKLE3WB6XJLFW75JGJJ7Y3DVQWCWX775NQNWPP',
        status: 'DETECTED',
      }, db);
      db.close();

      console.log(JSON.stringify({
        cfg: {
          NETWORK_ENV: cfg.NETWORK_ENV,
          NETWORK_TYPE: cfg.NETWORK_TYPE,
          FAUCET_ENABLED: cfg.FAUCET_ENABLED,
          NODE_URL: cfg.NODE_URL,
          EXPLORER_BASE_URL: cfg.EXPLORER_BASE_URL,
          XPX_MOSAIC_ID: cfg.XPX_MOSAIC_ID,
          VAULT_ADDRESS: cfg.VAULT_ADDRESS,
          TREASURY_ADDRESS: cfg.TREASURY_ADDRESS,
          SUPERCONTRACT_ADDRESS: cfg.SUPERCONTRACT_ADDRESS,
          FEE_COLLECTOR_ADDRESS: cfg.FEE_COLLECTOR_ADDRESS,
          FEE_COLLECTOR_PUBKEY: cfg.FEE_COLLECTOR_PUBKEY,
        },
        vaultErr,
        treasuryAcc: l1Client.getOrInitTreasuryAccount(),
        feeCollectorAcc: l1Client.getOrInitFeeCollectorAccount(),
        gasless: bft.getGaslessSponsorInfo(),
        bridgeCfg: bridge.getActiveBridgeConfig(),
        swapDepositUsdt: swap.getDepositInfo('usdt'),
        swapDepositBnb: swap.getDepositInfo('bnb'),
        swapActiveUser: swap.getActiveUserAccount(),
        dbNetworkEnv: row.network_env,
      }));
    `;

    const cleanEnv = { ...process.env };
    for (const k of Object.keys(cleanEnv)) {
      if (
        k.startsWith('SIRIUS_') ||
        k.startsWith('BSC_') ||
        k.startsWith('TESTNET_') ||
        k.startsWith('BRIDGE_')
      ) {
        delete cleanEnv[k];
      }
    }
    cleanEnv.SIRIUS_NETWORK = 'mainnet';
    cleanEnv.SIRIUS_NETWORK_TYPE = '184';

    const out = execFileSync(process.execPath, ['-e', script], {
      cwd: ROOT,
      env: cleanEnv,
      encoding: 'utf8',
    });
    const lastLine = out.trim().split('\n').pop();
    const res = JSON.parse(lastLine);

    // Core config assertions
    assert.strictEqual(res.cfg.NETWORK_ENV, 'mainnet');
    assert.strictEqual(res.cfg.NETWORK_TYPE, 184);
    assert.strictEqual(res.cfg.FAUCET_ENABLED, false);
    assert.ok(!res.cfg.NODE_URL.includes('testnet'), 'Mainnet NODE_URL must not reference testnet');
    assert.strictEqual(res.cfg.EXPLORER_BASE_URL, 'https://explorer.xpxsirius.io/#');
    assert.strictEqual(res.cfg.XPX_MOSAIC_ID, '402B2F579FAEBC59');
    assert.strictEqual(res.cfg.VAULT_ADDRESS, '');
    assert.strictEqual(res.cfg.TREASURY_ADDRESS, '');
    assert.ok(res.cfg.SUPERCONTRACT_ADDRESS.startsWith('X'));
    assert.strictEqual(res.cfg.FEE_COLLECTOR_ADDRESS, '', 'Mainnet FEE_COLLECTOR_ADDRESS must be empty unless explicitly configured');
    assert.strictEqual(res.cfg.FEE_COLLECTOR_PUBKEY, '', 'Mainnet FEE_COLLECTOR_PUBKEY must be empty unless explicitly configured');

    // Zero local Testnet cluster/*.json key leakage on Mainnet
    assert.ok(res.vaultErr && res.vaultErr.includes('SIRIUS_VAULT_PRIVATE_KEY'), 'Vault must fail closed on Mainnet without env key');
    assert.strictEqual(res.treasuryAcc, null, 'Treasury must NOT load cluster/treasury_account.json on Mainnet');
    assert.strictEqual(res.feeCollectorAcc, null, 'FeeCollector must NOT load cluster/fee_collector_account.json on Mainnet');
    assert.strictEqual(res.gasless.enabled, false, 'Gasless sponsor must be disabled on Mainnet without explicit env key');
    assert.strictEqual(res.gasless.sponsorAddress, null);

    // Bridge config fail-closed on Mainnet
    assert.strictEqual(res.bridgeCfg.isMainnet, true);
    assert.strictEqual(res.bridgeCfg.bscChainId, 56);
    assert.strictEqual(res.bridgeCfg.siriusPrefix, 'X');
    assert.strictEqual(res.bridgeCfg.ready, false);
    assert.strictEqual(res.bridgeCfg.mainnetMosaicsConfigured, false);
    assert.deepStrictEqual(res.bridgeCfg.bscRpcUrls, []);
    assert.strictEqual(res.bridgeCfg.vaultAddress, '');
    assert.strictEqual(res.bridgeCfg.factoryAddress, '');

    // Legacy swap_api zero Testnet leaks
    assert.strictEqual(res.swapDepositUsdt.chainId, 56, 'swap_api deposit chainId must be 56 on Mainnet');
    assert.strictEqual(res.swapDepositBnb.chainId, 56, 'swap_api BNB deposit chainId must be 56 on Mainnet');
    assert.ok(!String(res.swapDepositUsdt.qrData || '').includes('@97'), 'qrData must never contain @97 on Mainnet');
    assert.strictEqual(res.swapActiveUser, '', 'swap_api active user must NOT default to Testnet V... address on Mainnet');

    // SQLite default networkEnv must be 'mainnet'
    assert.strictEqual(res.dbNetworkEnv, 'mainnet', 'clob_db default networkEnv must be mainnet on Mainnet');
  } finally {
    for (const suffix of ['', '-wal', '-shm']) {
      try { fs.unlinkSync(tmpDb + suffix); } catch (_) {}
    }
  }
});

test('2. Backend server.js has Mainnet faucet block, dynamic onchain-balance mosaics & graceful shutdown', () => {
  const srv = fs.readFileSync(path.join(ROOT, 'dashboard/server.js'), 'utf8');
  assert.ok(
    srv.includes("Faucet is permanently disabled on Sirius Mainnet"),
    '/api/swap/faucet must explicitly return 403 on Sirius Mainnet'
  );
  assert.ok(
    !srv.includes("const usdtHex = (isMainnet ? '7525381a171d1e44'"),
    '/api/clob/account/onchain-balance must not hardcode 404 placeholder USDT mosaic'
  );
  assert.ok(
    !srv.includes("const bnbHex = (isMainnet ? '1e5c5fadec7b34dd'"),
    '/api/clob/account/onchain-balance must not hardcode 404 placeholder BNB mosaic'
  );
  assert.ok(
    srv.includes('gracefulShutdown') && srv.includes("process.on('SIGTERM'"),
    'server.js must install SIGTERM/SIGINT graceful shutdown'
  );
});

test('3. Frontend BscBridgeModal & ViewClobExchange fail closed on Mainnet', () => {
  if (!fs.existsSync(FE_CLOB_DIR)) {
    console.log('    (frontend repo not co-located; skipping static FE assertion)');
    return;
  }
  const modal = fs.readFileSync(path.join(FE_CLOB_DIR, 'components/BscBridgeModal.vue'), 'utf8');
  assert.ok(
    !modal.includes('chainId || 97'),
    'BscBridgeModal.vue must NEVER silently fall back to BSC Testnet chainId 97'
  );
  assert.ok(
    modal.includes('targetChainId !== 56 && targetChainId !== 97'),
    'BscBridgeModal.vue must fail closed if targetChainId is not 56 or 97'
  );

  const clobView = fs.readFileSync(path.join(FE_CLOB_DIR, 'views/ViewClobExchange.vue'), 'utf8');
  assert.ok(
    clobView.includes('getActiveNetworkId() === 184 && !getSignerAccount()'),
    'ViewClobExchange.vue must enforce validated getSignerAccount() on Mainnet'
  );
});

test('4. Round 7 Infra, DoS & Build Hardening (Dockerfile, .dockerignore, server.js, vite.config.ts)', () => {
  const dockerfile = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
  assert.ok(dockerfile.includes('USER app'), 'Dockerfile must drop root privileges (USER app)');

  const dockerignore = fs.readFileSync(path.join(ROOT, '.dockerignore'), 'utf8');
  assert.ok(dockerignore.includes('cluster/'), '.dockerignore must exclude cluster/ runtime keys & DB');
  assert.ok(dockerignore.includes('**/.env'), '.dockerignore must exclude nested .env secret files');

  const srv = fs.readFileSync(path.join(ROOT, 'dashboard/server.js'), 'utf8');
  assert.ok(srv.includes('server.headersTimeout ='), 'server.js must set headersTimeout against Slowloris');
  assert.ok(srv.includes('server.requestTimeout ='), 'server.js must set requestTimeout against Slowloris');
  assert.ok(srv.includes('this.maxBuckets'), 'SlidingWindowRateLimiter must bound buckets map size');
  assert.ok(
    srv.includes("Forbidden: Cluster status is restricted to authorized operators"),
    '/api/status must be gated behind isTelemetryAllowed'
  );
  assert.ok(
    srv.includes('Legacy /api/swap/verify-tx is disabled'),
    '/api/swap/verify-tx must be disabled by default on all networks'
  );

  const viteCfgPath = path.resolve(ROOT, '../web-wallet-exchange/vite.config.ts');
  if (fs.existsSync(viteCfgPath)) {
    const viteCfg = fs.readFileSync(viteCfgPath, 'utf8');
    assert.ok(
      viteCfg.includes('loadEnv(mode, process.cwd(), "VITE_")'),
      'vite.config.ts must scope loadEnv strictly to VITE_ prefix'
    );
    assert.ok(
      viteCfg.includes('sourcemap: false'),
      'vite.config.ts must explicitly disable production sourcemaps'
    );
  }
});

test('5. Round 8 Day-0 Deploy, Bridge API & Frontend Race Guards', () => {
  const deployJs = fs.readFileSync(path.join(ROOT, 'contracts/bsc-bridge/scripts/deploy.js'), 'utf8');
  assert.ok(
    deployJs.includes('BridgeTimelock') && deployJs.includes('ethers.ZeroAddress'),
    'deploy.js must deploy BridgeTimelock with admin = address(0)'
  );
  assert.ok(
    deployJs.includes('FAIL-CLOSED: Post-deploy role invariants failed') &&
      deployJs.includes('deployerHasVaultAdmin') &&
      deployJs.includes('deployerHasTimelockAdmin'),
    'deploy.js must verify on-chain timelock handoff and zero deployer admin roles'
  );

  const srv = fs.readFileSync(path.join(ROOT, 'dashboard/server.js'), 'utf8');
  assert.ok(
    srv.includes('Valid 0x-prefixed 64-hex BSC transaction hash required'),
    '/api/bridge/deposit/verify must validate 64-hex BSC tx hash at HTTP layer'
  );
  assert.ok(
    srv.includes('allowBypassCooldown: isTelemetryAllowed(req)'),
    '/api/bridge/reserves must enforce refresh cooldown for unauthenticated callers'
  );

  const netStatePath = path.resolve(ROOT, '../web-wallet-exchange/src/state/utils/networkStateUtils.ts');
  if (fs.existsSync(netStatePath)) {
    const netState = fs.readFileSync(netStatePath, 'utf8');
    assert.ok(
      netState.includes('networkGeneration !== expectedGeneration'),
      'networkStateUtils.ts must guard updateNetworkConfig against cross-network async races'
    );
  }

  const modalPath = path.join(FE_CLOB_DIR, 'components/BscBridgeModal.vue');
  if (fs.existsSync(modalPath)) {
    const modal = fs.readFileSync(modalPath, 'utf8');
    assert.ok(modal.includes('reqSeq !== bridgeLoadSeq'), 'BscBridgeModal.vue must guard loadBridgeData against stale CREATE2 races');
    assert.ok(modal.includes('if (depositingMetaMask.value) return;'), 'BscBridgeModal.vue must prevent MetaMask double-submit');
    assert.ok(modal.includes('if (submittingWithdraw.value) return;'), 'BscBridgeModal.vue must prevent withdraw double-submit');
    assert.ok(modal.includes('if (claimingOnBsc.value) return;'), 'BscBridgeModal.vue must prevent self-claim double-submit');
  }
});

test('6. Mainnet FEE_COLLECTOR_ADDRESS fails closed on Testnet reuse & cleanly disables UI fee when unset', () => {
  const { Account } = require('tsjs-xpx-chain-sdk');
  const freshMainnetFeeAddr = Account.generateNewAccount(184).address.plain();

  const runSubprocess = (extraEnv, code) => {
    const cleanEnv = { ...process.env };
    for (const k of Object.keys(cleanEnv)) {
      if (
        k.startsWith('SIRIUS_') ||
        k.startsWith('BSC_') ||
        k.startsWith('TESTNET_') ||
        k.startsWith('BRIDGE_') ||
        k.startsWith('L1_EXCHANGE_')
      ) {
        delete cleanEnv[k];
      }
    }
    Object.assign(cleanEnv, { SIRIUS_NETWORK: 'mainnet', SIRIUS_NETWORK_TYPE: '184' }, extraEnv);
    return execFileSync(process.execPath, ['-e', code], { cwd: ROOT, env: cleanEnv, encoding: 'utf8' });
  };

  // (a) Unset fee collector with L1_EXCHANGE_UI_FEE_BPS=25 -> reports uiFeeBps=0 and emits 0 TRANSFER_UI_FEE descriptors
  const unsetOut = runSubprocess(
    { L1_EXCHANGE_UI_FEE_BPS: '25' },
    `
      const cfg = require('./dashboard/testnet2_config');
      const l1 = require('./dashboard/native_l1_exchange');
      const info = l1.getInfo();
      const plan = l1.computeSweepPlan({
        depthSnapshot: {
          raw_bids: [{
            owner: 'A'.repeat(64),
            catapultType: 0,
            amountAtomic: '100000000',
            initialAmountAtomic: '100000000',
            initialCostAtomic: '100000000',
            remainingXpxAtomic: '100000000',
            priceQuotePerXpx: 1,
          }],
          raw_asks: [],
        },
        pairCfg: l1.SUPPORTED_PAIRS.xpx_usdt,
        side: 'SELL',
        orderType: 'MARKET',
        baseAmountAtomic: '10000000',
        uiFeeBps: 25,
        feeCollectorAddress: cfg.FEE_COLLECTOR_ADDRESS || null,
      });
      console.log(JSON.stringify({
        feeAddr: cfg.FEE_COLLECTOR_ADDRESS,
        feePub: cfg.FEE_COLLECTOR_PUBKEY,
        infoUiFeeBps: info.uiFeeBps,
        infoFeeAddr: info.feeCollectorAddress,
        hasUiFeeTx: plan.txPlan.transactions.some((t) => t.kind === 'TRANSFER_UI_FEE'),
      }));
    `
  );
  const unsetRes = JSON.parse(unsetOut.trim().split('\n').pop());
  assert.strictEqual(unsetRes.feeAddr, '');
  assert.strictEqual(unsetRes.feePub, '');
  assert.strictEqual(unsetRes.infoUiFeeBps, 0);
  assert.strictEqual(unsetRes.infoFeeAddr, null);
  assert.strictEqual(unsetRes.hasUiFeeTx, false);

  // (b) Explicit Testnet-derived XB3QOF...V4JZ MUST throw on Mainnet
  assert.throws(
    () => runSubprocess({ SIRIUS_FEE_COLLECTOR_ADDRESS: 'XB3QOFNGGL7DENKPBW2RO3OVIXLOVLQ5F537V4JZ' }, `require('./dashboard/testnet2_config')`),
    /FAIL-CLOSED ON MAINNET: SIRIUS_FEE_COLLECTOR_ADDRESS must not reuse the Testnet-derived fee collector address/
  );

  // (c) Explicit Testnet default pubkey MUST throw on Mainnet
  assert.throws(
    () => runSubprocess({ SIRIUS_FEE_COLLECTOR_PUBKEY: '04EF8D54AAEFBC4746257723FD1EFB7B37F30452DE8BD022F5FB3CABC5246A64' }, `require('./dashboard/testnet2_config')`),
    /FAIL-CLOSED ON MAINNET: SIRIUS_FEE_COLLECTOR_PUBKEY must not reuse the Testnet default fee collector key/
  );

  // (d) Testnet V... address MUST throw on Mainnet
  assert.throws(
    () => runSubprocess({ SIRIUS_FEE_COLLECTOR_ADDRESS: 'VB3QOFNGGL7DENKPBW2RO3OVIXLOVLQ5F5WLG4XE' }, `require('./dashboard/testnet2_config')`),
    /Invalid SIRIUS_FEE_COLLECTOR_ADDRESS on Mainnet/
  );

  // (e) Fresh valid Mainnet X... address works cleanly
  const validOut = runSubprocess(
    { SIRIUS_FEE_COLLECTOR_ADDRESS: freshMainnetFeeAddr, L1_EXCHANGE_UI_FEE_BPS: '25' },
    `
      const cfg = require('./dashboard/testnet2_config');
      const l1 = require('./dashboard/native_l1_exchange');
      const info = l1.getInfo();
      console.log(JSON.stringify({ feeAddr: cfg.FEE_COLLECTOR_ADDRESS, infoUiFeeBps: info.uiFeeBps, infoFeeAddr: info.feeCollectorAddress }));
    `
  );
  const validRes = JSON.parse(validOut.trim().split('\n').pop());
  assert.strictEqual(validRes.feeAddr, freshMainnetFeeAddr);
  assert.strictEqual(validRes.infoUiFeeBps, 25);
  assert.strictEqual(validRes.infoFeeAddr, freshMainnetFeeAddr);
});

console.log(`\n🎉 Mainnet-Switch Isolation Suite: ${passed} tests passed.\n`);
