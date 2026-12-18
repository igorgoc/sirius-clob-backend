/**
 * Red-Team 5-Pass Defensive Hardening Regression Suite
 * Verifies every critical & high vulnerability fixed across:
 *   Pass 1: PancakeSwap Oracle & Market Maker Vault
 *   Pass 2: Legacy Vault Deposit, Withdrawal Recovery & Emergency Unlock
 *   Pass 3: 2-of-2 Smart Trading Account Multisig & Level-2 Cluster Validation
 *   Pass 4: Cross-Chain Bridge Treasury (Finality, BigInt Math, Memo Validation, No Double-Credit)
 *   Pass 5: Deployment, Key Permissions & Container Hardening
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Isolate SQLite DB so production cluster/clob_ledger.db is never touched
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sirius-redteam-5pass-'));
process.env.CLOB_DB_FILE = path.join(tmpDir, 'test_clob.db');
process.env.SIRIUS_NETWORK = 'testnet2';

const clobApi = require('../dashboard/clob_api');
const swapApi = require('../dashboard/swap_api');
const cosigner = require('../dashboard/trading_account_cosigner');
const { ClobMarketMaker } = require('../scripts/clob_market_maker');

let passed = 0;
let failed = 0;
let skipped = 0;
async function test(name, fn) {
  try {
    const res = await fn();
    if (res && res.__skipped) {
      skipped++;
      console.log(`  ⏭️  SKIPPED: ${name} (${res.reason || 'optional external dependency unavailable'})`);
      return;
    }
    passed++;
    console.log(`  ✅ ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ❌ ${name}:`, err.message);
    process.exitCode = 1;
  }
}

async function main() {
  console.log('\n🛡️  Running Red-Team 5-Pass Defensive Hardening Regression Suite...\n');

  // --- PASS 2: Legacy Vault ---
  await test('Pass 2: creditVerifiedDeposit is strictly idempotent on duplicate txHash', () => {
    const crypto = require('crypto');
    const pub = crypto.randomBytes(32).toString('hex');
    const txHash = crypto.randomBytes(32).toString('hex');
    const depFile = path.join(__dirname, '../cluster/processed_deposits.json');
    const before = clobApi.getAccountBalance(pub);
    try {
      clobApi.creditVerifiedDeposit({
        txHash,
        senderPublicKey: pub,
        mosaicIdHex: '13BFC518E40549D7',
        amountAtomic: '5000000',
        blockHeight: 100,
      });
      const afterFirst = clobApi.getAccountBalance(pub);
      // Replay exact same deposit hash — must NOT double-credit!
      clobApi.creditVerifiedDeposit({
        txHash,
        senderPublicKey: pub,
        mosaicIdHex: '13BFC518E40549D7',
        amountAtomic: '5000000',
        blockHeight: 100,
      });
      const afterReplay = clobApi.getAccountBalance(pub);
      assert.strictEqual(BigInt(afterFirst.xpx) - BigInt(before.xpx), 5000000n);
      assert.strictEqual(BigInt(afterReplay.xpx), BigInt(afterFirst.xpx));
    } finally {
      // Remove synthetic entry from processed_deposits.json so cluster state stays pristine
      try {
        if (fs.existsSync(depFile)) {
          const d = JSON.parse(fs.readFileSync(depFile, 'utf8'));
          delete d[txHash.toLowerCase()];
          fs.writeFileSync(depFile, JSON.stringify(d, null, 2));
        }
      } catch (_) {}
    }
  });

  await test('Pass 2: creditVerifiedDeposit ignores zero or negative amounts', () => {
    const pub = 'b'.repeat(64);
    const before = clobApi.getAccountBalance(pub);
    clobApi.creditVerifiedDeposit({
      txHash: 'cafebabe'.repeat(8),
      senderPublicKey: pub,
      mosaicIdHex: '13BFC518E40549D7',
      amountAtomic: '0',
      blockHeight: 101,
    });
    const after = clobApi.getAccountBalance(pub);
    assert.strictEqual(BigInt(after.xpx), BigInt(before.xpx));
  });

  // --- PASS 3: Multisig Validation ---
  await test('Pass 3: isValidTwoOfTwoTradingMultisig rejects 2-of-3 attacker bypass', () => {
    const clusterPk = '1'.repeat(64).toUpperCase();
    const attacker1 = '2'.repeat(64).toUpperCase();
    const attacker2 = '3'.repeat(64).toUpperCase();

    // Valid exact 2-of-2
    assert.strictEqual(
      cosigner.isValidTwoOfTwoTradingMultisig(
        { minApproval: 2, minRemoval: 2, cosignatories: [attacker1, clusterPk] },
        clusterPk,
        attacker1
      ),
      true
    );

    // CRITICAL ATTACK: 2-of-3 [attacker1, attacker2, clusterPk] -> MUST BE REJECTED!
    assert.strictEqual(
      cosigner.isValidTwoOfTwoTradingMultisig(
        { minApproval: 2, minRemoval: 2, cosignatories: [attacker1, attacker2, clusterPk] },
        clusterPk
      ),
      false
    );

    // minRemoval < 2 -> MUST BE REJECTED!
    assert.strictEqual(
      cosigner.isValidTwoOfTwoTradingMultisig(
        { minApproval: 2, minRemoval: 1, cosignatories: [attacker1, clusterPk] },
        clusterPk,
        attacker1
      ),
      false
    );

    // Wrong owner -> MUST BE REJECTED!
    assert.strictEqual(
      cosigner.isValidTwoOfTwoTradingMultisig(
        { minApproval: 2, minRemoval: 2, cosignatories: [attacker2, clusterPk] },
        clusterPk,
        attacker1
      ),
      false
    );
  });

  await test('Pass 3: isValidValidatorClusterMultisig enforces exact expected validator node set', () => {
    const n1 = 'a1'.repeat(32).toUpperCase();
    const n2 = 'b2'.repeat(32).toUpperCase();
    const n3 = 'c3'.repeat(32).toUpperCase();
    const rogue = 'ff'.repeat(32).toUpperCase();
    const cfg = { nodes: [{ publicKey: n1 }, { publicKey: n2 }, { publicKey: n3 }] };

    assert.strictEqual(
      cosigner.isValidValidatorClusterMultisig(
        { minApproval: 2, minRemoval: 2, cosignatories: [n1, n2, n3] },
        cfg
      ),
      true
    );
    // Rogue cosignatory injected -> REJECT
    assert.strictEqual(
      cosigner.isValidValidatorClusterMultisig(
        { minApproval: 2, minRemoval: 2, cosignatories: [n1, n2, rogue] },
        cfg
      ),
      false
    );
    // Extra 4th cosignatory -> REJECT
    assert.strictEqual(
      cosigner.isValidValidatorClusterMultisig(
        { minApproval: 2, minRemoval: 2, cosignatories: [n1, n2, n3, rogue] },
        cfg
      ),
      false
    );
  });

  // --- PASS 4: Bridge Treasury ---
  await test('Pass 4: bscWeiToSiriusAtomic performs exact 18->6 BigInt integer division', () => {
    // 123.456789999999999999 USDT (18 decimals) -> 123456789n micro-USDT (truncates dust, no float drift)
    assert.strictEqual(
      swapApi.bscWeiToSiriusAtomic(123456789999999999999n),
      123456789n
    );
    // Huge value > Number.MAX_SAFE_INTEGER (2^53) stays exact in BigInt
    assert.strictEqual(
      swapApi.bscWeiToSiriusAtomic(100000000000000000000000000n), // 100M tokens
      100000000000000n
    );
    assert.strictEqual(swapApi.bscWeiToSiriusAtomic(999999999999n), 0n);
    assert.strictEqual(swapApi.MIN_BRIDGE_CONFIRMATIONS, 15);
  });

  await test('Pass 4: extractSiriusAddress rejects arbitrary 64-hex ABI words and invalid checksums', () => {
    // Random 32-byte ABI word must NOT be treated as a Sirius public key
    const fakeAbiWord = '0x' + '00'.repeat(32);
    assert.strictEqual(swapApi.extractSiriusAddress(fakeAbiWord), null);

    // Invalid checksum V-address must be rejected
    const badAddrHex = '0x' + Buffer.from('VAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', 'utf8').toString('hex');
    assert.strictEqual(swapApi.extractSiriusAddress(badAddrHex), null);

    // Valid Testnet2 address (VC46DFR25R5EWJWR32E4TFOYC57VXFNPKAASJTLV) must be accepted
    const goodAddrHex = '0x' + Buffer.from('VC46DFR25R5EWJWR32E4TFOYC57VXFNPKAASJTLV', 'utf8').toString('hex');
    assert.strictEqual(swapApi.extractSiriusAddress(goodAddrHex), 'VC46DFR25R5EWJWR32E4TFOYC57VXFNPKAASJTLV');
  });

  // --- PASS 1: Oracle & Market Maker ---
  await test('Pass 1: clob_market_maker.js never deletes market_state.bin in seedMarketLadder', () => {
    const mmSrc = fs.readFileSync(path.join(__dirname, 'clob_market_maker.js'), 'utf8');
    assert.strictEqual(
      mmSrc.includes('unlinkSync(stateBin)'),
      false,
      'seedMarketLadder must never delete live market_state.bin!'
    );
    assert.ok(typeof ClobMarketMaker === 'function');
  });

  // --- PASS 5: Infra Hardening ---
  await test('Pass 5: start.sh enables umask 077 and creates cluster/ before PID writes', () => {
    const startSh = fs.readFileSync(path.join(__dirname, '../start.sh'), 'utf8');
    assert.ok(startSh.includes('umask 077'), 'start.sh must set umask 077');
    assert.ok(
      startSh.indexOf('mkdir -p cluster') < startSh.indexOf('cluster/node1_vm.pid'),
      'mkdir -p cluster must precede PID file creation'
    );
  });

  await test('Pass 5: sirius-validator-node Dockerfile & docker-compose.yml drop root and preserve node.env secrets', () => {
    const valDir = path.resolve(__dirname, '../../sirius-validator-node');
    const dockerfilePath = path.join(valDir, 'Dockerfile');
    const composePath = path.join(valDir, 'docker-compose.yml');
    if (!fs.existsSync(dockerfilePath) || !fs.existsSync(composePath)) {
      return { __skipped: true, reason: 'sibling repo ../sirius-validator-node not present in standalone clone' };
    }
    const dockerfile = fs.readFileSync(dockerfilePath, 'utf8');
    const compose = fs.readFileSync(composePath, 'utf8');
    assert.ok(dockerfile.includes('USER node'), 'Dockerfile must run as non-root USER node');
    assert.strictEqual(
      compose.includes('SIRIUS_VM_AUTH_TOKEN=${SIRIUS_VM_AUTH_TOKEN:-}'),
      false,
      'docker-compose.yml must not clobber SIRIUS_VM_AUTH_TOKEN with empty default'
    );
    assert.ok(compose.includes('/app/contracts:ro'), 'contracts volume must be mounted read-only');
    assert.ok(compose.includes('no-new-privileges:true'), 'compose must enforce no-new-privileges');
  });

  await test('Pass 5: GET /api/clob/solvency and /api/clob/solvency/audit are strictly read-only', () => {
    const clobApiSrc = fs.readFileSync(path.join(__dirname, '../dashboard/clob_api.js'), 'utf8');
    const serverSrc = fs.readFileSync(path.join(__dirname, '../dashboard/server.js'), 'utf8');
    const fnStart = clobApiSrc.indexOf('function assertSolvencyReconciliation(');
    const fnEnd = clobApiSrc.indexOf('function encodePlaceOrder(', fnStart);
    assert.ok(fnStart > 0 && fnEnd > fnStart, 'Could not locate assertSolvencyReconciliation');
    const fnBody = clobApiSrc.slice(fnStart, fnEnd);
    assert.strictEqual(
      fnBody.includes('saveBalances('),
      false,
      'assertSolvencyReconciliation must never mutate balances via saveBalances()'
    );
    assert.strictEqual(
      serverSrc.includes("parsedUrl.searchParams.get('trip') === 'true'"),
      false,
      'GET /api/clob/solvency/audit must never allow public ?trip=true mutation'
    );
  });

  await test('Pass 5: Mainnet hard guard blocks legacy custodial deposits, orders, withdrawals & emergencyUnlock', async () => {
    const prevNet = process.env.SIRIUS_NETWORK;
    process.env.SIRIUS_NETWORK = 'mainnet';
    const dummyPub = 'e'.repeat(64);
    try {
      await assert.rejects(
        () => clobApi.depositTokens({ publicKey: dummyPub, amount: '10', mosaicId: 'XPX' }),
        /Legacy custodial vault deposits are permanently disabled on Mainnet/
      );
      await assert.rejects(
        () => clobApi.placeOrder({ publicKey: dummyPub, side: 'BUY', price: '0.001', amount: '10', pair: 'XPX/USDT' }),
        /Mainnet requires an active non-custodial 2-of-2 Smart Trading Account/
      );
      await assert.rejects(
        () => clobApi.withdrawTokens({ publicKey: dummyPub, amount: '10', mosaic: 'XPX', nonce: '1', expiry: Date.now() + 60000 }),
        /Legacy custodial vault withdrawals are disabled on Mainnet/
      );
      await assert.rejects(
        () => clobApi.emergencyUnlock({ publicKey: dummyPub, nonce: '1', expiry: Date.now() + 60000, signature: '0'.repeat(128) }),
        /Legacy custodial vault emergency unlock is disabled on Mainnet/
      );
    } finally {
      if (prevNet === undefined) delete process.env.SIRIUS_NETWORK;
      else process.env.SIRIUS_NETWORK = prevNet;
    }
  });

  // --- ROUND 2 HARDENING CHECKS ---
  await test('Round 2 Pass 1: registerHeartbeat & deregisterHeartbeat reject unauthenticated calls', () => {
    const victimPub = 'f'.repeat(64);
    assert.throws(
      () => clobApi.registerHeartbeat({ publicKey: victimPub, timeoutMs: 1000, markets: ['XPX/USDT'] }),
      /Missing ed25519 signature/
    );
    assert.throws(
      () => clobApi.deregisterHeartbeat({ publicKey: victimPub }),
      /Missing ed25519 signature/
    );
  });

  await test('Round 2 Pass 2: clob_db enforces forward-only state machine on bridge_swaps & settlements', () => {
    const clobDb = require('../dashboard/clob_db');
    const txHash = '0x' + 'ab'.repeat(32);
    clobDb.saveBridgeSwapRecord({
      txnHash: txHash,
      swapId: 'SWAP-TEST-1',
      network: 'BSC',
      token: 'USDT',
      amount: 10,
      recipient: 'VC46DFR25R5EWJWR32E4TFOYC57VXFNPKAASJTLV',
      status: 'CONFIRMED',
      confirmations: 15,
    });
    // Backward transition CONFIRMED -> PENDING must be rejected
    assert.throws(
      () => clobDb.saveBridgeSwapRecord({
        txnHash: txHash,
        swapId: 'SWAP-TEST-1',
        network: 'BSC',
        token: 'USDT',
        amount: 10,
        recipient: 'VC46DFR25R5EWJWR32E4TFOYC57VXFNPKAASJTLV',
        status: 'PENDING',
        confirmations: 0,
      }),
      /Invalid backward bridge swap status transition/
    );
    // Negative amount must be rejected
    assert.throws(
      () => clobDb.saveBridgeSwapRecord({
        txnHash: '0x' + 'cd'.repeat(32),
        swapId: 'SWAP-TEST-NEG',
        network: 'BSC',
        token: 'USDT',
        amount: -5,
        recipient: 'VC46DFR25R5EWJWR32E4TFOYC57VXFNPKAASJTLV',
        status: 'CONFIRMED',
      }),
      /Invalid bridge swap amount/
    );
    // LIKE wildcard injection in getPendingSettlementsForCosigner returns []
    assert.deepStrictEqual(clobDb.getPendingSettlementsForCosigner('%'), []);
  });

  await test('Round 2 Pass 4: grpc_tls fails closed on non-loopback Mainnet bind without TLS', () => {
    const grpcTls = require('../executor/grpc_tls');
    const prevNet = process.env.SIRIUS_NETWORK;
    const prevAllow = process.env.SIRIUS_VM_ALLOW_INSECURE_REMOTE;
    process.env.SIRIUS_NETWORK = 'mainnet';
    delete process.env.SIRIUS_VM_ALLOW_INSECURE_REMOTE;
    try {
      assert.throws(
        () => grpcTls.createGrpcServerCredentials('0.0.0.0:5051'),
        /Refusing to bind non-loopback validator.*without TLS on Mainnet/
      );
      // Loopback bind remains allowed for local development/tests
      const loop = grpcTls.createGrpcServerCredentials('127.0.0.1:5051');
      assert.strictEqual(loop.mode, 'insecure');
    } finally {
      if (prevNet === undefined) delete process.env.SIRIUS_NETWORK;
      else process.env.SIRIUS_NETWORK = prevNet;
      if (prevAllow !== undefined) process.env.SIRIUS_VM_ALLOW_INSECURE_REMOTE = prevAllow;
    }
  });

  await test('Round 3: grpc_vm_server verifyVmAuthMetadata fails closed on Mainnet when token unset', () => {
    const vmServer = require('../executor/grpc_vm_server');
    const prevNet = process.env.SIRIUS_NETWORK;
    const prevTok = process.env.SIRIUS_VM_AUTH_TOKEN;
    process.env.SIRIUS_NETWORK = 'mainnet';
    delete process.env.SIRIUS_VM_AUTH_TOKEN;
    try {
      assert.strictEqual(vmServer.verifyVmAuthMetadata({ metadata: { get: () => [] } }), false);
    } finally {
      if (prevNet === undefined) delete process.env.SIRIUS_NETWORK;
      else process.env.SIRIUS_NETWORK = prevNet;
      if (prevTok !== undefined) process.env.SIRIUS_VM_AUTH_TOKEN = prevTok;
    }
  });

  await test('Round 3: wasm_worker write_file_stream enforces assertWasmBounds', () => {
    const workerSrc = fs.readFileSync(path.join(__dirname, '../executor/wasm_worker.js'), 'utf8');
    const idx = workerSrc.indexOf('write_file_stream:');
    assert.ok(idx > 0);
    const snippet = workerSrc.slice(idx, idx + 200);
    assert.ok(snippet.includes('assertWasmBounds(bufPtr, bufLen)'), 'write_file_stream must call assertWasmBounds');
  });

  await test('Live10Acc P0-1: buildSettlementAggregateTx attaches 1-micro-XPX Vault anchor on pure P2P swaps', () => {
    const { Account, TransactionMapping } = require('tsjs-xpx-chain-sdk');
    const testnetClient = require('../dashboard/testnet2_client');
    const prevEphemeral = process.env.SIRIUS_ALLOW_EPHEMERAL_VAULT_INIT;
    process.env.SIRIUS_ALLOW_EPHEMERAL_VAULT_INIT = 'true';
    const vaultPub = testnetClient.getOrInitVaultAccount().publicKey.toUpperCase();
    if (prevEphemeral === undefined) delete process.env.SIRIUS_ALLOW_EPHEMERAL_VAULT_INIT;
    else process.env.SIRIUS_ALLOW_EPHEMERAL_VAULT_INIT = prevEphemeral;
    const ta1 = Account.generateNewAccount(168);
    const ta2 = Account.generateNewAccount(168);
    const o1 = Account.generateNewAccount(168);
    const o2 = Account.generateNewAccount(168);

    const pureP2p = cosigner.buildSettlementAggregateTx({
      orderId: 999,
      transfers: [
        { fromTradingPub: ta1.publicKey, fromType: 'TRADING', ownerPublicKey: o1.publicKey, toAddress: ta2.address.plain(), mosaicHex: '13BFC518E40549D7', amountAtomic: '1000000', symbol: 'XPX' },
        { fromTradingPub: ta2.publicKey, fromType: 'TRADING', ownerPublicKey: o2.publicKey, toAddress: ta1.address.plain(), mosaicHex: '4430AEFEF7E15D0C', amountAtomic: '85', symbol: 'USDT' },
      ],
    });
    assert.ok(pureP2p && pureP2p.signedByVault && pureP2p.allowedInnerSigners.has(vaultPub), 'Vault must be an eligible inner signer for pure P2P aggregate');
    const decodedP2p = TransactionMapping.createFromPayload(pureP2p.signedByVault.payload);
    assert.strictEqual(decodedP2p.innerTransactions.length, 3, 'Pure P2P aggregate must include 1-micro-XPX Vault anchor inner tx');
    assert.ok(decodedP2p.innerTransactions.some((t) => t.signer.publicKey.toUpperCase() === vaultPub), 'At least one inner tx must be signed by Vault initiator');

    // When a VAULT trade leg already exists, no extra anchor tx should be appended
    const hybrid = cosigner.buildSettlementAggregateTx({
      orderId: 1000,
      transfers: [
        { fromTradingPub: vaultPub, fromType: 'VAULT', ownerPublicKey: null, toAddress: ta2.address.plain(), mosaicHex: '13BFC518E40549D7', amountAtomic: '1000000', symbol: 'XPX' },
        { fromTradingPub: ta2.publicKey, fromType: 'TRADING', ownerPublicKey: o2.publicKey, toAddress: ta1.address.plain(), mosaicHex: '4430AEFEF7E15D0C', amountAtomic: '85', symbol: 'USDT' },
      ],
    });
    const decodedHybrid = TransactionMapping.createFromPayload(hybrid.signedByVault.payload);
    assert.strictEqual(decodedHybrid.innerTransactions.length, 2, 'Hybrid Vault+P2P aggregate should not duplicate anchor leg');
  });

  await test('Live10Acc P0-2: Smart Trading settlements emit taker fee transfers to FEE_COLLECTOR_ADDRESS on BUY & SELL', () => {
    const apiSrc = fs.readFileSync(path.join(__dirname, '../dashboard/clob_api.js'), 'utf8');
    assert.ok(apiSrc.includes('if (baseLeg.legFee > 0n && testnet2Config.FEE_COLLECTOR_ADDRESS)'), 'BUY taker fee transfer missing');
    assert.ok(apiSrc.includes('if (quoteLeg.legFee > 0n && testnet2Config.FEE_COLLECTOR_ADDRESS)'), 'SELL taker fee transfer missing');
    assert.ok(apiSrc.includes('Leg A2 (Taker Fee on BUY)') && apiSrc.includes('Leg B2 (Taker Fee on SELL)'));
  });

  await test('Live10Acc P0-3: GET /validator-info auto-refreshes L1 multisig status & modal skips admin bootstrap', () => {
    const srvSrc = fs.readFileSync(path.join(__dirname, '../dashboard/server.js'), 'utf8');
    assert.ok(srvSrc.includes('refreshValidatorClusterOnChainStatus'), 'server.js must refresh validator cluster L1 status');
    const modalPath = path.resolve(__dirname, '../../web-wallet-exchange/src/modules/services/submodule/clob/components/TradingAccountSetupModal.vue');
    if (fs.existsSync(modalPath)) {
      const modalSrc = fs.readFileSync(modalPath, 'utf8');
      assert.ok(!modalSrc.includes('/api/clob/validator-cluster/bootstrap'), 'User modal must not call admin-gated /validator-cluster/bootstrap');
    }
  });

  await test('Live10Acc P1-1/P1-2/P1-3/P2-1: Slippage floor, PartiallyFilled status, STP market_state sync & PostOnly support', () => {
    const clobApi = require('../dashboard/clob_api');
    const msg = clobApi.constructOrderMessage('XPX/USDT', 'sell', 'PostOnly', '0.000090', '10', 'n1', 9999999999999);
    assert.ok(msg.includes(':ORDER:XPX/USDT:sell:PostOnly:'), `Expected PostOnly in canonical msg, got: ${msg}`);
    const apiSrc = fs.readFileSync(path.join(__dirname, '../dashboard/clob_api.js'), 'utf8');
    assert.ok(apiSrc.includes('priceTicks = (slippageCeilingTicks / tickSize) * tickSize;'), 'Market Buy slippage ceiling must floor to tick grid');
    assert.ok(apiSrc.includes("totalFilled > 0n ? 'PartiallyFilled' : 'Open'"), 'reconcileActiveOrdersWithTrades must preserve PartiallyFilled');
    assert.ok(apiSrc.includes('function readLiveOrdersFromMarketState('), 'STP sync must reconcile against market_state.bin');
  });

  await test('Live10Acc P1-4: grpc_vm_server uses WarmWasmWorkerPool and wasm_worker supports poolMode', () => {
    const vmSrc = fs.readFileSync(path.join(__dirname, '../executor/grpc_vm_server.js'), 'utf8');
    const workerSrc = fs.readFileSync(path.join(__dirname, '../executor/wasm_worker.js'), 'utf8');
    assert.ok(vmSrc.includes('class WarmWasmWorkerPool'), 'WarmWasmWorkerPool missing from grpc_vm_server.js');
    assert.ok(workerSrc.includes('poolMode = false') && workerSrc.includes("msg.type === 'execute'"), 'poolMode missing from wasm_worker.js');
  });

  await test('Track 1: Maker/Taker participantContexts attached & ViewClobExchange strictly uses Native L1 DEX', () => {
    const apiSrc = fs.readFileSync(path.join(__dirname, '../dashboard/clob_api.js'), 'utf8');
    assert.ok(apiSrc.includes('participantContexts[mkPub]') && apiSrc.includes('signedOrderContext:'), 'clob_api.js must persist signedOrderContext and attach participantContexts for Makers');
    const vuePath = path.resolve(__dirname, '../../web-wallet-exchange/src/modules/services/submodule/clob/views/ViewClobExchange.vue');
    if (fs.existsSync(vuePath)) {
      const vueSrc = fs.readFileSync(vuePath, 'utf8');
      assert.ok(vueSrc.includes('buildAndSignL1TxPlan'), 'ViewClobExchange.vue must sign native L1 transactions locally');
      assert.ok(!vueSrc.includes('/api/clob/order'), 'Legacy /api/clob/order must be disconnected from ViewClobExchange.vue');
      assert.ok(!vueSrc.includes('/api/clob/trading-account/'), 'Legacy Smart Trading Account endpoints must be disconnected from ViewClobExchange.vue');
    }
  });

  await test('Track 2: Stuck pending_cosign settlement expires safely, releases deltas, rejects stale cosig & penalizes ONLY defaulter', async () => {
    const clobDb = require('../dashboard/clob_db');
    const { Account } = require('tsjs-xpx-chain-sdk');
    const maker = Account.generateNewAccount(168);
    const taker = Account.generateNewAccount(168);
    const makerTa = Account.generateNewAccount(168);
    const takerTa = Account.generateNewAccount(168);
    const sid = `SET_TEST_EXPIRE_${Date.now()}`;
    const oldCreatedAt = Date.now() - 48 * 60 * 60 * 1000; // 48h old (> 24h TTL)

    // Taker signed, Maker defaulted!
    clobDb.saveTradingSettlement({
      settlementId: sid,
      orderId: '777',
      ownerPublicKey: taker.publicKey,
      tradingPublicKey: takerTa.publicKey,
      counterpartyKey: maker.publicKey,
      txHash: 'AA'.repeat(32),
      aggregatePayload: '00'.repeat(120),
      requiredCosigners: [taker.publicKey.toUpperCase(), maker.publicKey.toUpperCase()],
      collectedCosigs: [{ signer: taker.publicKey.toUpperCase(), signature: 'BB'.repeat(64) }],
      transfers: [{ fromTradingPub: takerTa.publicKey, fromType: 'TRADING', ownerPublicKey: taker.publicKey, toAddress: makerTa.address.plain(), mosaicHex: '4430AEFEF7E15D0C', amountAtomic: '1000', symbol: 'USDT' }],
      delta: { xpx: '1000000', usdt: '-1000', bnb: '0' },
      status: 'pending_cosign',
      createdAt: oldCreatedAt,
    });

    const expiredList = await cosigner.expireStalePendingSettlements({ ttlMs: 60_000, now: Date.now() });
    const hit = expiredList.find((e) => e.settlementId === sid);
    assert.ok(hit, 'Stale pending_cosign settlement must be expired');
    assert.deepStrictEqual(hit.defaulters, [maker.publicKey.toUpperCase()], 'Only non-cosigning Maker should be flagged as defaulter');

    const after = clobDb.getTradingSettlement(sid);
    assert.strictEqual(after.status, 'expired');
    assert.strictEqual(cosigner.checkCosignDefaulterCooldown(taker.publicKey).restricted, false, 'Honest cosigning Taker must NOT be restricted');
    assert.strictEqual(cosigner.checkCosignDefaulterCooldown(maker.publicKey).restricted, true, 'Defaulting Maker MUST receive order-placement cooldown');

    // Stale late cosignature on expired settlement must be rejected
    await assert.rejects(
      () => cosigner.submitSettlementCosignature({ settlementId: sid, cosignature: { signer: maker.publicKey, signature: 'CC'.repeat(64) } }),
      /terminal \(expired\)/
    );
  });

  await test('Track 3: swap_api Mainnet fail-closed guard, durable PENDING reservation, oracle timeout & ws_hub right-most IP', () => {
    const swapSrc = fs.readFileSync(path.join(__dirname, '../dashboard/swap_api.js'), 'utf8');
    assert.ok(swapSrc.includes('assertBridgeNetworkConfigured'), 'swap_api.js must fail closed on Mainnet without BSC Mainnet env');
    assert.ok(swapSrc.includes("status: 'PENDING'") && swapSrc.includes('isValidSiriusAddressForActiveNetwork(normClaimRecipient)'), 'swap_api.js must reserve PENDING before L1 delivery and validate claimRecipient');
    assert.ok(swapSrc.includes('(SiriusNetwork:${config.NETWORK_TYPE}, BscChain:${ACTIVE_BSC_CHAIN_ID})'), 'swap_api.js must domain-separate EVM claim signatures');

    const oracleSrc = fs.readFileSync(path.join(__dirname, '../dashboard/pancakeswap_oracle.js'), 'utf8');
    assert.ok(oracleSrc.includes('getSharedBscProvider') && oracleSrc.includes('withTimeout('), 'pancakeswap_oracle.js must reuse provider and enforce RPC timeout');

    const wsSrc = fs.readFileSync(path.join(__dirname, '../dashboard/ws_hub.js'), 'utf8');
    const ipSrc = fs.readFileSync(path.join(__dirname, '../dashboard/client_ip.js'), 'utf8');
    assert.ok(wsSrc.includes("require('./client_ip')") && ipSrc.includes('parts.length - 1') && wsSrc.includes('MAX_WS_BUFFERED_BYTES') && wsSrc.includes("ws.on('error'"), 'ws_hub.js must use shared right-most XFF client_ip, backpressure cap, and error handler');
  });

  await test('Track 4: Fair per-pair round-robin consensus lanes prevent starvation across XPX/USDT & XPX/BNB', async () => {
    const clobApi = require('../dashboard/clob_api');
    const order = [];
    // Enqueue 3 xpx_usdt tasks + 2 xpx_bnb tasks concurrently while lane drains; xpx_bnb must interleave!
    const p1 = clobApi.withClusterConsensusLock(async () => { await new Promise((r) => setTimeout(r, 15)); order.push('usdt-1'); }, 'xpx_usdt');
    const p2 = clobApi.withClusterConsensusLock(async () => { order.push('usdt-2'); }, 'xpx_usdt');
    const p3 = clobApi.withClusterConsensusLock(async () => { order.push('usdt-3'); }, 'xpx_usdt');
    const p4 = clobApi.withClusterConsensusLock(async () => { order.push('bnb-1'); }, 'xpx_bnb');
    const p5 = clobApi.withClusterConsensusLock(async () => { order.push('bnb-2'); }, 'xpx_bnb');
    await Promise.all([p1, p2, p3, p4, p5]);
    assert.strictEqual(order.length, 5);
    assert.ok(order.indexOf('bnb-1') < order.indexOf('usdt-3'), `Expected round-robin interleaving so bnb-1 runs before usdt-3, got: ${JSON.stringify(order)}`);
  });

  await test('Settlement UX: signatureSummary distinguishes User1 (needsMySignature) & User2 (1/2 -> 2/2 both signed)', () => {
    const { Account } = require('tsjs-xpx-chain-sdk');
    const cosigner = require('../dashboard/trading_account_cosigner');
    const user1 = Account.generateNewAccount(168); // Maker (Limit Sell)
    const user2 = Account.generateNewAccount(168); // Taker (Buy)
    const baseSettlement = {
      settlementId: 'SET_UX_TEST_1',
      orderId: '102',
      ownerPublicKey: user2.publicKey.toLowerCase(),
      counterpartyKey: user1.publicKey.toLowerCase(),
      requiredCosigners: [user2.publicKey.toUpperCase(), user1.publicKey.toUpperCase()],
      collectedCosigs: [{ signer: user2.publicKey.toUpperCase(), signature: 'AA'.repeat(64) }],
      transfers: [],
      orderContext: {
        orderId: 102,
        pair: 'XPX/USDT',
        side: 'buy',
        price: '0.000085',
        amount: '100',
        participantContexts: {
          [user2.publicKey.toLowerCase()]: { orderId: 102, pair: 'XPX/USDT', side: 'buy', price: '0.000085', amount: '100', publicKey: user2.publicKey.toLowerCase() },
          [user1.publicKey.toLowerCase()]: { orderId: 101, pair: 'XPX/USDT', side: 'sell', price: '0.000085', amount: '100', publicKey: user1.publicKey.toLowerCase() },
        },
      },
      status: 'pending_cosign',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    // Stage 1: Only User2 signed
    const u1Before = cosigner.buildSettlementSignatureSummary(baseSettlement, user1.publicKey);
    const u2Before = cosigner.buildSettlementSignatureSummary(baseSettlement, user2.publicKey);
    assert.strictEqual(u1Before.myOrderId, '101', 'User1 must see their OWN Maker order ID #101');
    assert.strictEqual(u1Before.mySide, 'sell');
    assert.strictEqual(u1Before.needsMySignature, true, 'User1 must see needsMySignature=true');
    assert.strictEqual(u1Before.signedCount, 1);
    assert.strictEqual(u1Before.requiredCount, 2);

    assert.strictEqual(u2Before.myOrderId, '102', 'User2 must see their OWN Taker order ID #102');
    assert.strictEqual(u2Before.signedByMe, true);
    assert.strictEqual(u2Before.waitingForCounterparty, true, 'User2 must see waitingForCounterparty=true (1/2)');
    assert.strictEqual(u2Before.allPartiesSigned, false);

    // Stage 2: User1 signs -> broadcast / confirmed
    const afterBoth = {
      ...baseSettlement,
      collectedCosigs: [
        { signer: user2.publicKey.toUpperCase(), signature: 'AA'.repeat(64) },
        { signer: user1.publicKey.toUpperCase(), signature: 'BB'.repeat(64) },
      ],
      status: 'broadcast',
      txHash: 'DEADBEEF'.repeat(8),
    };
    const u2After = cosigner.buildSettlementSignatureSummary(afterBoth, user2.publicKey);
    assert.strictEqual(u2After.allPartiesSigned, true, 'User2 must see allPartiesSigned=true once User1 signs');
    assert.strictEqual(u2After.waitingForCounterparty, false);
    assert.strictEqual(u2After.signedCount, 2);
    assert.strictEqual(u2After.requiredCount, 2);
    assert.ok(u1Before.expiresAtMs > u1Before.createdAt && u1Before.cosignTtlMs >= 60_000, 'Pending summary must expose expiresAtMs & cosignTtlMs');
  });

  await test('Phase 1 Mainnet Polish: SQLite persistence of defaulter strikes & rebuild meta across DB reopen, swap_api labels & clobConfig fail-closed', () => {
    const { Account } = require('tsjs-xpx-chain-sdk');
    const clobDb = require('../dashboard/clob_db');
    const cosigner = require('../dashboard/trading_account_cosigner');
    const defaulter = Account.generateNewAccount(168);
    const t0 = Date.now();
    const s1 = cosigner.recordCosignDefaulterStrike(defaulter.publicKey, t0);
    assert.strictEqual(s1.strikes, 1);
    const s2 = cosigner.recordCosignDefaulterStrike(defaulter.publicKey, t0 + 1000);
    assert.strictEqual(s2.strikes, 2);
    assert.ok(s2.cooldownUntil > s1.cooldownUntil, 'Escalated strike 2 must extend cooldown');

    const sid = `SET_REBUILD_PERSIST_${t0}`;
    clobDb.incrementSettlementRebuildMeta(sid, t0);
    clobDb.incrementSettlementRebuildMeta(sid, t0 + 1000);

    // Simulate full server restart: close SQLite and reopen!
    clobDb.closeDb();
    const cdAfterRestart = cosigner.checkCosignDefaulterCooldown(defaulter.publicKey, t0 + 2000);
    assert.strictEqual(cdAfterRestart.restricted, true, 'Defaulter cooldown MUST persist in SQLite across restart');
    assert.strictEqual(cdAfterRestart.strikes, 2);
    const metaAfterRestart = clobDb.getSettlementRebuildMeta(sid);
    assert.strictEqual(metaAfterRestart.count, 2, 'Settlement rebuild counter MUST persist in SQLite across restart');
    clobDb.deleteSettlementRebuildMeta(sid);
    assert.strictEqual(clobDb.getSettlementRebuildMeta(sid).count, 0);

    // Strike decay after >24h forward time
    const sDecayed = cosigner.recordCosignDefaulterStrike(defaulter.publicKey, t0 + 25 * 60 * 60 * 1000);
    assert.strictEqual(sDecayed.strikes, 1, 'Strikes should decay back to 1 after >24h');

    // swap_api.js must never hardcode network: 'BSC_TESTNET' in records
    const swapSrc = fs.readFileSync(path.join(__dirname, '../dashboard/swap_api.js'), 'utf8');
    assert.ok(swapSrc.includes('ACTIVE_BSC_NETWORK_LABEL'), 'swap_api.js must use ACTIVE_BSC_NETWORK_LABEL');
    assert.strictEqual(/network:\s*'BSC_TESTNET'/.test(swapSrc), false, 'swap_api.js must not hardcode network: BSC_TESTNET');

    // Frontend clobConfig.ts Mainnet fail-closed guard
    const cfgPath = '/Users/igorgoc/Projects/web-wallet-exchange/src/modules/services/submodule/clob/clobConfig.ts';
    if (fs.existsSync(cfgPath)) {
      const cfgSrc = fs.readFileSync(cfgPath, 'utf8');
      assert.ok(cfgSrc.includes('VITE_CLOB_MAINNET_API_URL') && cfgSrc.includes('requireHttps'), 'clobConfig.ts must enforce Mainnet HTTPS env URL');
      assert.ok(cfgSrc.includes('formatSettlementCountdown'), 'clobConfig.ts must export formatSettlementCountdown');
    }
  });

  await test('Pre-Mainnet Batch 2 (#2): atomicWriteJsonSync crash-safe write & .bak recovery from corrupt JSON', () => {
    const { atomicWriteJsonSync, readJsonWithBackupSync } = require('../dashboard/atomic_fs');
    const jsonPath = path.join(tmpDir, 'atomic_state.json');
    atomicWriteJsonSync(jsonPath, { version: 1, orders: [101] });
    atomicWriteJsonSync(jsonPath, { version: 2, orders: [101, 102] });
    assert.ok(fs.existsSync(`${jsonPath}.bak`), 'Second atomic write must preserve previous valid state in .bak');
    assert.deepStrictEqual(readJsonWithBackupSync(jsonPath, null), { version: 2, orders: [101, 102] });

    // Simulate power-loss truncation/corruption of primary file
    fs.writeFileSync(jsonPath, '{"version": 2, "orders": [101,', 'utf8');
    const recovered = readJsonWithBackupSync(jsonPath, null);
    assert.deepStrictEqual(recovered, { version: 1, orders: [101] }, 'Corrupt primary JSON must auto-recover from .bak');
    // Primary file must also be healed on disk
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(jsonPath, 'utf8')), { version: 1, orders: [101] });
  });

  await test('Pre-Mainnet Batch 2 (#5 & #8): SQLite used_nonces replay protection & COD persistence across DB restart', () => {
    const { Account } = require('tsjs-xpx-chain-sdk');
    const clobDb = require('../dashboard/clob_db');
    const trader = Account.generateNewAccount(168);
    const pub = trader.publicKey.toLowerCase();
    const t0 = Date.now();
    const nonceVal = `${t0}001`;
    const expiryMs = t0 + 60_000;

    // #8: First consume succeeds; immediate replay fails; oversized nonce & empty pubkey rejected
    const first = clobDb.consumeReplayNonceAtomic(pub, nonceVal, expiryMs, t0);
    assert.strictEqual(first.accepted, true, 'Fresh nonce must be accepted');
    const replay = clobDb.consumeReplayNonceAtomic(pub, nonceVal, expiryMs, t0 + 100);
    assert.strictEqual(replay.accepted, false, 'Duplicate nonce MUST be rejected');
    assert.strictEqual(clobDb.consumeReplayNonceAtomic('', nonceVal, expiryMs, t0).accepted, false, 'Empty callerKey must be rejected');
    assert.strictEqual(clobDb.consumeReplayNonceAtomic(pub, '9'.repeat(200), expiryMs, t0).accepted, false, 'Oversized nonce (>128 chars) must be rejected');

    // #5: Register COD heartbeat in SQLite
    const reg = clobDb.upsertCodRegistrationAtomic(pub, { timeoutMs: 5000, markets: ['XPX/USDT', 'XPX/BNB'], now: t0 });
    assert.strictEqual(reg.heartbeatCount, 1);

    // Simulate full server restart (close & reopen SQLite)
    clobDb.closeDb();
    const replayAfterRestart = clobDb.consumeReplayNonceAtomic(pub, nonceVal, expiryMs, t0 + 500);
    assert.strictEqual(replayAfterRestart.accepted, false, 'Replay nonce MUST remain rejected across server restart');

    // Expired nonce pruning must clean old rows and allow re-use once pruned
    const pruned = clobDb.pruneExpiredNonces(expiryMs + 1000);
    assert.ok(pruned >= 1, 'Expired nonce must be pruned');
    const afterPrune = clobDb.consumeReplayNonceAtomic(pub, nonceVal, expiryMs + 60_000, expiryMs + 1001);
    assert.strictEqual(afterPrune.accepted, true, 'Pruned expired nonce slot can be reused cleanly');

    // COD registration must persist across restart and claimExpiredCodRegistrations must be atomic/one-shot
    const persistedCod = clobDb.getCodRegistration(pub);
    assert.ok(persistedCod && persistedCod.timeoutMs === 5000, 'COD registration MUST persist in SQLite across restart');
    assert.strictEqual(clobDb.claimExpiredCodRegistrations(t0 + 2000).length, 0, 'Active COD must not be claimed early');
    const claimed = clobDb.claimExpiredCodRegistrations(t0 + 6000);
    assert.strictEqual(claimed.length, 1, 'Expired COD registration must be claimed once');
    assert.strictEqual(claimed[0].publicKey, pub);
    assert.strictEqual(clobDb.claimExpiredCodRegistrations(t0 + 6001).length, 0, 'Claimed COD must not fire twice');
  });

  await test('Pre-Mainnet Batch 2 (#1 & #6): Mainnet MM hard blocks, Mainnet MM quoting & zero-trust cosign verifier, and frontend guards', () => {
    const { spawnSync } = require('child_process');
    const {
      Account,
      AggregateTransaction,
      TransferTransaction,
      Deadline,
      Mosaic,
      MosaicId,
      UInt64,
      PlainMessage,
    } = require('tsjs-xpx-chain-sdk');
    const mm = require('./clob_mainnet_market_maker');

    // 1a. Synthetic clob_market_maker.js MUST refuse to start on Mainnet
    const mmRun = spawnSync(process.execPath, [path.join(__dirname, 'clob_market_maker.js'), '--step'], {
      env: { ...process.env, SIRIUS_NETWORK: 'mainnet', SIRIUS_NETWORK_TYPE: '184' },
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.notStrictEqual(mmRun.status, 0, 'Synthetic clob_market_maker.js MUST exit non-zero on Mainnet');
    assert.ok((mmRun.stderr || '').includes('Refusing to start synthetic demo Market Maker'), 'Expected explicit Mainnet refusal message');

    // 1b. start.sh and server.js must contain Mainnet MM disable guards
    const startSh = fs.readFileSync(path.join(__dirname, '../start.sh'), 'utf8');
    assert.ok(startSh.includes('Synthetic demo Market Maker (scripts/clob_market_maker.js) is disabled'), 'start.sh must disable synthetic MM on Mainnet');
    const serverSrc = fs.readFileSync(path.join(__dirname, '../dashboard/server.js'), 'utf8');
    assert.ok(serverSrc.includes('Forbidden on Sirius Mainnet: Synthetic/demo market maker'), 'server.js must return 403 for /api/clob/mm/start & /step on Mainnet');

    // 1c. Oracle validator & fixed-point ladder quoting invariants
    const now = Date.now();
    assert.strictEqual(mm.validateOracleData({ ok: true, isFallback: true, stale: false, priceUsdt: 0.0001, priceBnb: 0.00000015, timestamp: now }, { now }).ok, false, 'Must reject fallback oracle');
    assert.strictEqual(mm.validateOracleData({ ok: true, isFallback: false, stale: false, priceUsdt: 0.0001, priceBnb: 0.00000015, timestamp: now - 120_000 }, { now, maxAgeMs: 60_000 }).ok, false, 'Must reject stale oracle');
    assert.strictEqual(mm.validateOracleData({ ok: true, isFallback: false, stale: false, priceUsdt: 0.0002, priceBnb: 0.00000015, timestamp: now }, { now, prevMidByPair: { 'XPX/USDT': 0.0001 }, maxJumpRatio: 0.2 }).ok, false, 'Must reject >20% spike');

    const ladder = mm.computeLadderQuotes({
      pair: 'XPX/USDT',
      midPrice: 0.0001,
      spreadBps: 100,
      levelStepBps: 50,
      levels: 3,
      orderSizeXpx: 10,
      availableBaseAtomic: 100_000_000n,
      availableQuoteAtomic: 50_000_000n,
      reserveBaseAtomic: 5_000_000n,
      maxInventoryShare: 0.60,
    });
    assert.strictEqual(ladder.ok, true);
    assert.strictEqual(ladder.bids.length, 3);
    assert.strictEqual(ladder.asks.length, 3);
    assert.ok(ladder.bids[0].priceTicks < ladder.asks[0].priceTicks, 'Best bid must be strictly below best ask');

    // 1d. Zero-trust settlement verifier: valid signed SELL passes; tampered outflow or personal wallet spend is blocked!
    const netType = 168;
    const genHash = '56D112C98F7A7E34D1AEDC4BD01BC06CA2276DD546A93E36690B785E82439CA9';
    const botOwner = Account.generateNewAccount(netType);
    const botTrading = Account.generateNewAccount(netType);
    const cpTrading = Account.generateNewAccount(netType);
    const xpxHex = '13BFC518E40549D7';
    const usdtHex = '4430AEFEF7E15D0C';
    const nonce = now * 1000 + 7;
    const expiry = now + 60_000;
    const orderMsg = `${netType}:SiriusCLOB-v1:ORDER:XPX/USDT:sell:PostOnly:0.000100:10:${nonce}:${expiry}`;
    const orderSig = botOwner.signData(orderMsg);

    const buildSettlement = (outXpxAmt, inUsdtAmt, signerAcc = botTrading) => {
      const t1 = TransferTransaction.create(
        Deadline.create(),
        cpTrading.address,
        [new Mosaic(new MosaicId(xpxHex), UInt64.fromUint(outXpxAmt))],
        PlainMessage.create('fill'),
        netType
      ).toAggregateV1(signerAcc.publicAccount);
      const t2 = TransferTransaction.create(
        Deadline.create(),
        botTrading.address,
        [new Mosaic(new MosaicId(usdtHex), UInt64.fromUint(inUsdtAmt))],
        PlainMessage.create('fill'),
        netType
      ).toAggregateV1(cpTrading.publicAccount);
      const agg = AggregateTransaction.createCompleteV1(Deadline.create(), [t1, t2], netType, [], UInt64.fromUint(250000));
      const signed = cpTrading.sign(agg, genHash);
      return {
        settlementId: `SET_MM_${outXpxAmt}_${inUsdtAmt}`,
        aggregatePayload: signed.payload,
        requiredCosigners: [botOwner.publicKey.toUpperCase()],
        orderContext: {
          participantContexts: {
            [botOwner.publicKey.toLowerCase()]: {
              publicKey: botOwner.publicKey.toLowerCase(),
              pair: 'XPX/USDT',
              side: 'sell',
              type: 'PostOnly',
              price: '0.000100',
              amount: '10',
              nonce,
              expiry,
              signature: orderSig,
            },
          },
        },
      };
    };

    const cumMap = new Map();
    const validSettlement = buildSettlement(10_000_000, 1000);
    const goodCheck = mm.verifySettlementForBot(validSettlement, {
      networkType: netType,
      ownerPublicKey: botOwner.publicKey,
      tradingPublicKey: botTrading.publicKey,
      tradingAddress: botTrading.address.plain(),
      mosaicIds: { XPX: xpxHex, USDT: usdtHex, BNB: '3CC1D3CE7447B6F9' },
      cumulativeOrderOutflows: cumMap,
    });
    assert.strictEqual(goodCheck.ok, true, `Valid settlement must pass verification (got ${goodCheck.error})`);
    // Verify CosignatureTransaction.signTransactionPayload succeeds in Node SDK
    const { CosignatureTransaction } = require('tsjs-xpx-chain-sdk');
    const cosig = CosignatureTransaction.signTransactionPayload(botOwner, validSettlement.aggregatePayload, genHash);
    assert.strictEqual(cosig.signer.toUpperCase(), botOwner.publicKey.toUpperCase());
    assert.strictEqual(cosig.signature.length, 128);

    // Malicious gateway trying to drain 20 XPX on a 10 XPX signed order -> BLOCKED
    const overDrainCheck = mm.verifySettlementForBot(buildSettlement(20_000_000, 2000), {
      networkType: netType,
      ownerPublicKey: botOwner.publicKey,
      tradingPublicKey: botTrading.publicKey,
      tradingAddress: botTrading.address.plain(),
      mosaicIds: { XPX: xpxHex, USDT: usdtHex, BNB: '3CC1D3CE7447B6F9' },
      cumulativeOrderOutflows: cumMap,
    });
    assert.strictEqual(overDrainCheck.ok, false, 'Over-drain settlement MUST be blocked');

    // Malicious gateway trying to spend directly from owner Main Wallet -> BLOCKED
    const mainWalletDrainCheck = mm.verifySettlementForBot(buildSettlement(10_000_000, 1000, botOwner), {
      networkType: netType,
      ownerPublicKey: botOwner.publicKey,
      tradingPublicKey: botTrading.publicKey,
      tradingAddress: botTrading.address.plain(),
      mosaicIds: { XPX: xpxHex, USDT: usdtHex, BNB: '3CC1D3CE7447B6F9' },
      cumulativeOrderOutflows: cumMap,
    });
    assert.strictEqual(mainWalletDrainCheck.ok, false, 'Direct spend from Main Wallet MUST be blocked');

    // Misconfigured identical ownerPublicKey === tradingPublicKey -> BLOCKED
    const sameKeyCheck = mm.verifySettlementForBot(validSettlement, {
      networkType: netType,
      ownerPublicKey: botOwner.publicKey,
      tradingPublicKey: botOwner.publicKey,
      tradingAddress: botOwner.address.plain(),
      mosaicIds: { XPX: xpxHex, USDT: usdtHex, BNB: '3CC1D3CE7447B6F9' },
      cumulativeOrderOutflows: cumMap,
    });
    assert.strictEqual(sameKeyCheck.ok, false, 'Identical ownerPublicKey and tradingPublicKey MUST be blocked');

    // #6: Frontend fail-closed clobApiBase guards across all handlers
    const viewPath = '/Users/igorgoc/Projects/web-wallet-exchange/src/modules/services/submodule/clob/views/ViewClobExchange.vue';
    const modalPath = '/Users/igorgoc/Projects/web-wallet-exchange/src/modules/services/submodule/clob/components/TradingAccountSetupModal.vue';
    if (fs.existsSync(viewPath) && fs.existsSync(modalPath)) {
      const viewSrc = fs.readFileSync(viewPath, 'utf8');
      const modalSrc = fs.readFileSync(modalPath, 'utf8');
      const guardMatches = viewSrc.match(/if\s*\(\s*!clobApiBase\.value\s*\)/g) || [];
      assert.ok(guardMatches.length >= 10, `ViewClobExchange.vue must guard all CLOB handlers with if (!clobApiBase.value), found ${guardMatches.length}`);
      assert.ok(modalSrc.includes('if (!props.clobApiBase)'), 'TradingAccountSetupModal.vue must guard against empty props.clobApiBase');
    }
  });

  await test('Final 4-File Audit (ws_hub, oracle, deposit_indexer, batch_settler): Mainnet guard, in-flight dedup, atomic writes & WS upgrade cap', async () => {
    const wsSrc = fs.readFileSync(path.join(__dirname, '../dashboard/ws_hub.js'), 'utf8');
    const ipSrc = fs.readFileSync(path.join(__dirname, '../dashboard/client_ip.js'), 'utf8');
    assert.ok(wsSrc.includes('pendingUpgrades') && wsSrc.includes('pendingByIp'), 'ws_hub must reserve capacity atomically before handleUpgrade');
    assert.ok(wsSrc.includes("require('./client_ip')") && ipSrc.includes('isTrustedProxyRemote'), 'ws_hub must not blindly trust XFF on untrusted public sockets');

    const oracleSrc = fs.readFileSync(path.join(__dirname, '../dashboard/pancakeswap_oracle.js'), 'utf8');
    assert.ok(oracleSrc.includes('inFlightOracleFetch'), 'pancakeswap_oracle must deduplicate concurrent RPC fetches');
    assert.ok(oracleSrc.includes('hasRecentBnbUsd') && oracleSrc.includes('isFallback: !hasRecentBnbUsd'), 'pancakeswap_oracle must mark hardcoded USD fallback as stale/isFallback');

    const idxSrc = fs.readFileSync(path.join(__dirname, '../dashboard/deposit_indexer.js'), 'utf8');
    assert.ok(idxSrc.includes('getRequiredConfirmationDepth') && idxSrc.includes('atomicWriteJsonSync'), 'deposit_indexer must use config confirmation depth and atomicWriteJsonSync');

    // BatchSettlerTestnet2 MUST refuse legacy Vault batch payouts on Mainnet
    const { BatchSettlerTestnet2 } = require('../dashboard/batch_settler_testnet2');
    const settler = new BatchSettlerTestnet2();
    const prevNet = process.env.SIRIUS_NETWORK;
    const prevAllow = process.env.ALLOW_MAINNET_LEGACY_VAULT;
    try {
      process.env.SIRIUS_NETWORK = 'mainnet';
      delete process.env.ALLOW_MAINNET_LEGACY_VAULT;
      let blocked = false;
      try {
        await settler.flushBatch();
      } catch (err) {
        blocked = /Mainnet security guard/i.test(err.message);
      }
      assert.strictEqual(blocked, true, 'BatchSettlerTestnet2.flushBatch() MUST fail closed on Mainnet');
    } finally {
      if (prevNet === undefined) delete process.env.SIRIUS_NETWORK;
      else process.env.SIRIUS_NETWORK = prevNet;
      if (prevAllow === undefined) delete process.env.ALLOW_MAINNET_LEGACY_VAULT;
      else process.env.ALLOW_MAINNET_LEGACY_VAULT = prevAllow;
    }
  });

  await test('Option 1 (Instant 1-Click BFT DEX): activation, multi-participant settlement, partial-fill cumulative replay protection & withdrawal owner-auth', async () => {
    const {
      Account,
      AggregateTransaction,
      ModifyMultisigAccountTransaction,
      MultisigCosignatoryModification,
      MultisigCosignatoryModificationType,
      TransferTransaction,
      Deadline,
      Mosaic,
      MosaicId,
      UInt64,
      PlainMessage,
    } = require('tsjs-xpx-chain-sdk');
    const { verifyAndCosignOnNode } = require('../executor/grpc_vm_server');

    const netType = 168;
    const genHash = '56D112C98F7A7E34D1AEDC4BD01BC06CA2276DD546A93E36690B785E82439CA9';
    const xpxHex = '13BFC518E40549D7';
    const usdtHex = '4430AEFEF7E15D0C';
    const nodeName = 'node1';
    const clusterAcc = Account.generateNewAccount(netType);
    const vaultAcc = Account.generateNewAccount(netType);
    const makerOwner = Account.generateNewAccount(netType);
    const makerTrading = Account.generateNewAccount(netType);
    const takerOwner = Account.generateNewAccount(netType);
    const takerTrading = Account.generateNewAccount(netType);
    const attacker = Account.generateNewAccount(netType);

    // 1. Instant BFT Activation (minApproval=1, [clusterAcc] + 0-mosaic owner anchor) -> APPROVED
    // Activate BOTH makerTrading (for makerOwner) AND takerTrading (for takerOwner) so validator node binds ownership!
    const modBft = ModifyMultisigAccountTransaction.create(
      Deadline.create(),
      1,
      1,
      [new MultisigCosignatoryModification(MultisigCosignatoryModificationType.Add, clusterAcc.publicAccount)],
      netType
    );
    const anchorBft = TransferTransaction.create(
      Deadline.create(),
      makerTrading.address,
      [],
      PlainMessage.create(`SiriusCLOB:ACTIVATE_BFT:${makerOwner.publicKey}`),
      netType
    );
    const aggActValid = AggregateTransaction.createCompleteV1(
      Deadline.create(),
      [modBft.toAggregateV1(makerTrading.publicAccount), anchorBft.toAggregateV1(makerOwner.publicAccount)],
      netType,
      [],
      UInt64.fromUint(250000)
    );
    const signedActValid = makerOwner.sign(aggActValid, genHash);
    const actRes = await verifyAndCosignOnNode(nodeName, {
      action: 'ACTIVATE_TRADING_ACCOUNT',
      aggregate_payload_hex: signedActValid.payload,
      generation_hash: genHash,
      caller_public_key: makerOwner.publicKey,
      trading_account_public_key: makerTrading.publicKey,
      validator_cluster_public_key: clusterAcc.publicKey,
      metadata_json: JSON.stringify({}),
    });
    assert.strictEqual(actRes.approved, true, 'Instant BFT activation with owner anchor must be approved');

    // Also activate takerTrading -> takerOwner so validator ownership registry binds takerTrading
    const anchorTaker = TransferTransaction.create(
      Deadline.create(),
      takerTrading.address,
      [],
      PlainMessage.create(`SiriusCLOB:ACTIVATE_BFT:${takerOwner.publicKey}`),
      netType
    );
    const aggActTaker = AggregateTransaction.createCompleteV1(
      Deadline.create(),
      [modBft.toAggregateV1(takerTrading.publicAccount), anchorTaker.toAggregateV1(takerOwner.publicAccount)],
      netType,
      [],
      UInt64.fromUint(250000)
    );
    const signedActTaker = takerOwner.sign(aggActTaker, genHash);
    const actTakerRes = await verifyAndCosignOnNode(nodeName, {
      action: 'ACTIVATE_TRADING_ACCOUNT',
      aggregate_payload_hex: signedActTaker.payload,
      generation_hash: genHash,
      caller_public_key: takerOwner.publicKey,
      trading_account_public_key: takerTrading.publicKey,
      validator_cluster_public_key: clusterAcc.publicKey,
      metadata_json: JSON.stringify({}),
    });
    assert.strictEqual(actTakerRes.approved, true, 'Taker Instant BFT activation must be approved');

    // 1b. Instant BFT Activation WITHOUT owner anchor -> REJECTED
    const aggActNoAnchor = AggregateTransaction.createCompleteV1(
      Deadline.create(),
      [modBft.toAggregateV1(makerTrading.publicAccount)],
      netType,
      [],
      UInt64.fromUint(250000)
    );
    const signedActNoAnchor = makerOwner.sign(aggActNoAnchor, genHash);
    let actNoAnchorBlocked = false;
    try {
      await verifyAndCosignOnNode(nodeName, {
        action: 'ACTIVATE_TRADING_ACCOUNT',
        aggregate_payload_hex: signedActNoAnchor.payload,
        generation_hash: genHash,
        caller_public_key: makerOwner.publicKey,
        trading_account_public_key: makerTrading.publicKey,
        validator_cluster_public_key: clusterAcc.publicKey,
        metadata_json: JSON.stringify({}),
      });
    } catch (e) {
      actNoAnchorBlocked = /anchor/i.test(e.message);
    }
    assert.strictEqual(actNoAnchorBlocked, true, 'Instant BFT activation without owner anchor MUST be rejected');

    // 2. Multi-participant SETTLEMENT with partial fills + cumulative outflow replay/over-drain guard
    const now = Date.now();
    const mkNonce = now * 1000 + 11;
    const mkExpiry = now + 120_000;
    const mkMsg = `${netType}:SiriusCLOB-v1:ORDER:XPX/USDT:sell:Limit:0.000100:10:${mkNonce}:${mkExpiry}`;
    const mkSig = makerOwner.signData(mkMsg);

    const makeTakerCtx = (amountStr, nonceOffset) => {
      const tkNonce = now * 1000 + nonceOffset;
      const tkExpiry = now + 120_000;
      const tkMsg = `${netType}:SiriusCLOB-v1:ORDER:XPX/USDT:buy:Limit:0.000100:${amountStr}:${tkNonce}:${tkExpiry}`;
      return {
        pair: 'XPX/USDT',
        side: 'buy',
        type: 'Limit',
        price: '0.000100',
        amount: amountStr,
        nonce: tkNonce,
        expiry: tkExpiry,
        signature: takerOwner.signData(tkMsg),
        publicKey: takerOwner.publicKey.toLowerCase(),
      };
    };

    const makerCtx = {
      pair: 'XPX/USDT',
      side: 'sell',
      type: 'Limit',
      price: '0.000100',
      amount: '10',
      nonce: mkNonce,
      expiry: mkExpiry,
      signature: mkSig,
      publicKey: makerOwner.publicKey.toLowerCase(),
    };

    const buildMatchPayload = (xpxAtomic, usdtAtomic) => {
      const tMaker = TransferTransaction.create(
        Deadline.create(),
        takerTrading.address,
        [new Mosaic(new MosaicId(xpxHex), UInt64.fromUint(xpxAtomic))],
        PlainMessage.create('fill'),
        netType
      ).toAggregateV1(makerTrading.publicAccount);
      const tTaker = TransferTransaction.create(
        Deadline.create(),
        makerTrading.address,
        [new Mosaic(new MosaicId(usdtHex), UInt64.fromUint(usdtAtomic))],
        PlainMessage.create('fill'),
        netType
      ).toAggregateV1(takerTrading.publicAccount);
      const agg = AggregateTransaction.createCompleteV1(
        Deadline.create(),
        [tMaker, tTaker],
        netType,
        [],
        UInt64.fromUint(250000)
      );
      return vaultAcc.sign(agg, genHash).payload;
    };

    const participantTradingMap = {
      [makerTrading.publicKey.toUpperCase()]: makerOwner.publicKey.toUpperCase(),
      [takerTrading.publicKey.toUpperCase()]: takerOwner.publicKey.toUpperCase(),
    };
    const allowedSigners = [makerTrading.publicKey.toUpperCase(), takerTrading.publicKey.toUpperCase()];

    // Partial fill 1: 4 XPX @ 0.0001 USDT (= 400 atomic USDT) -> APPROVED
    const tkCtx1 = makeTakerCtx('4', 21);
    const fill1 = await verifyAndCosignOnNode(nodeName, {
      action: 'SETTLEMENT',
      aggregate_payload_hex: buildMatchPayload(4_000_000, 400),
      generation_hash: genHash,
      caller_public_key: takerOwner.publicKey,
      trading_account_public_key: takerTrading.publicKey,
      metadata_json: JSON.stringify({
        settlementId: `SET_OPT1_FILL1_${now}`,
        allowedSigners,
        vaultPublicKey: vaultAcc.publicKey.toUpperCase(),
        participantTradingMap,
        requireAllParticipantsVerified: true,
        orderContext: {
          ...tkCtx1,
          participantContexts: {
            [makerOwner.publicKey.toLowerCase()]: makerCtx,
            [takerOwner.publicKey.toLowerCase()]: tkCtx1,
          },
        },
      }),
    });
    assert.strictEqual(fill1.approved, true, 'Partial fill 1 (4/10 XPX) must be approved');

    // Partial fill 2: remaining 6 XPX @ 0.0001 USDT (= 600 atomic USDT) -> APPROVED (4 + 6 = 10 XPX)
    const tkCtx2 = makeTakerCtx('6', 22);
    const fill2 = await verifyAndCosignOnNode(nodeName, {
      action: 'SETTLEMENT',
      aggregate_payload_hex: buildMatchPayload(6_000_000, 600),
      generation_hash: genHash,
      caller_public_key: takerOwner.publicKey,
      trading_account_public_key: takerTrading.publicKey,
      metadata_json: JSON.stringify({
        settlementId: `SET_OPT1_FILL2_${now}`,
        allowedSigners,
        vaultPublicKey: vaultAcc.publicKey.toUpperCase(),
        participantTradingMap,
        requireAllParticipantsVerified: true,
        orderContext: {
          ...tkCtx2,
          participantContexts: {
            [makerOwner.publicKey.toLowerCase()]: makerCtx,
            [takerOwner.publicKey.toLowerCase()]: tkCtx2,
          },
        },
      }),
    });
    assert.strictEqual(fill2.approved, true, 'Partial fill 2 (6/10 XPX, cumulative 10/10) must be approved');

    // Replay / Over-drain fill 3: +1 XPX on same Maker order (cumulative 11 > 10 XPX) -> REJECTED!
    const tkCtx3 = makeTakerCtx('1', 23);
    let overDrainBlocked = false;
    try {
      await verifyAndCosignOnNode(nodeName, {
        action: 'SETTLEMENT',
        aggregate_payload_hex: buildMatchPayload(1_000_000, 100),
        generation_hash: genHash,
        caller_public_key: takerOwner.publicKey,
        trading_account_public_key: takerTrading.publicKey,
        metadata_json: JSON.stringify({
          settlementId: `SET_OPT1_OVERDRAIN_${now}`,
          allowedSigners,
          vaultPublicKey: vaultAcc.publicKey.toUpperCase(),
          participantTradingMap,
          requireAllParticipantsVerified: true,
          orderContext: {
            ...tkCtx3,
            participantContexts: {
              [makerOwner.publicKey.toLowerCase()]: makerCtx,
              [takerOwner.publicKey.toLowerCase()]: tkCtx3,
            },
          },
        }),
      });
    } catch (e) {
      overDrainBlocked = /exceeds signed amount|exceeds signed limit/i.test(e.message);
    }
    assert.strictEqual(overDrainBlocked, true, 'Cumulative replay/over-drain beyond Maker signed order MUST be rejected by validator');

    // Forged Maker signature -> REJECTED!
    const tkCtx4 = makeTakerCtx('1', 24);
    let forgedMakerBlocked = false;
    try {
      await verifyAndCosignOnNode(nodeName, {
        action: 'SETTLEMENT',
        aggregate_payload_hex: buildMatchPayload(1_000_000, 100),
        generation_hash: genHash,
        caller_public_key: takerOwner.publicKey,
        trading_account_public_key: takerTrading.publicKey,
        metadata_json: JSON.stringify({
          settlementId: `SET_OPT1_FORGED_${now}`,
          allowedSigners,
          vaultPublicKey: vaultAcc.publicKey.toUpperCase(),
          participantTradingMap,
          requireAllParticipantsVerified: true,
          orderContext: {
            ...tkCtx4,
            participantContexts: {
              [makerOwner.publicKey.toLowerCase()]: { ...makerCtx, signature: '00'.repeat(64) },
              [takerOwner.publicKey.toLowerCase()]: tkCtx4,
            },
          },
        }),
      });
    } catch (e) {
      forgedMakerBlocked = /signature/i.test(e.message);
    }
    assert.strictEqual(forgedMakerBlocked, true, 'Forged Maker Ed25519 signature MUST be rejected by validator');

    // 3. WITHDRAWAL on minApproval=1: valid owner-initiated with 0-mosaic anchor -> APPROVED; forged initiator -> REJECTED
    const origFetch = global.fetch;
    global.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        account: {
          mosaics: [{ id: [0xE40549D7, 0x13BFC518], amount: [5_000_000, 0] }],
        },
      }),
    });
    try {
      const wdTx = TransferTransaction.create(
        Deadline.create(),
        makerOwner.address,
        [new Mosaic(new MosaicId(xpxHex), UInt64.fromUint(2_000_000))],
        PlainMessage.create('wd'),
        netType
      ).toAggregateV1(makerTrading.publicAccount);
      const wdAnchor = TransferTransaction.create(
        Deadline.create(),
        makerTrading.address,
        [],
        PlainMessage.create('SiriusCLOB:WITHDRAW_AUTH'),
        netType
      ).toAggregateV1(makerOwner.publicAccount);
      const aggWd = AggregateTransaction.createCompleteV1(
        Deadline.create(),
        [wdTx, wdAnchor],
        netType,
        [],
        UInt64.fromUint(250000)
      );
      const signedWdValid = makerOwner.sign(aggWd, genHash);
      const wdOk = await verifyAndCosignOnNode(nodeName, {
        action: 'WITHDRAWAL',
        aggregate_payload_hex: signedWdValid.payload,
        generation_hash: genHash,
        caller_public_key: makerOwner.publicKey,
        trading_account_public_key: makerTrading.publicKey,
        metadata_json: JSON.stringify({
          recipientAddress: makerOwner.address.plain(),
          mosaics: [{ mosaicHex: xpxHex, maxWithdrawableAtomic: '5000000', requestedAmountAtomic: '2000000' }],
        }),
      });
      assert.strictEqual(wdOk.approved, true, 'Owner-initiated WITHDRAWAL with 0-mosaic anchor must be approved');

      // Compromised gateway forging outer initiator as attacker -> REJECTED!
      const signedWdForged = attacker.sign(aggWd, genHash);
      let wdForgedBlocked = false;
      try {
        await verifyAndCosignOnNode(nodeName, {
          action: 'WITHDRAWAL',
          aggregate_payload_hex: signedWdForged.payload,
          generation_hash: genHash,
          caller_public_key: makerOwner.publicKey,
          trading_account_public_key: makerTrading.publicKey,
          metadata_json: JSON.stringify({
            recipientAddress: makerOwner.address.plain(),
            mosaics: [{ mosaicHex: xpxHex, maxWithdrawableAtomic: '5000000', requestedAmountAtomic: '2000000' }],
          }),
        });
      } catch (e) {
        wdForgedBlocked = /outer initiator/i.test(e.message);
      }
      assert.strictEqual(wdForgedBlocked, true, 'Forged outer initiator on WITHDRAWAL MUST be rejected');

      // 4. ADVERSARIAL RED-TEAM: Compromised Gateway cross-account hijacking on WITHDRAWAL -> REJECTED!
      // Attacker signs outer WITHDRAWAL with attacker's own key, trying to drain makerTrading!
      const wdHijackTx = TransferTransaction.create(
        Deadline.create(),
        attacker.address,
        [new Mosaic(new MosaicId(xpxHex), UInt64.fromUint(2_000_000))],
        PlainMessage.create('hijack'),
        netType
      ).toAggregateV1(makerTrading.publicAccount);
      const wdHijackAnchor = TransferTransaction.create(
        Deadline.create(),
        makerTrading.address,
        [],
        PlainMessage.create('hijack-auth'),
        netType
      ).toAggregateV1(attacker.publicAccount);
      const aggWdHijack = AggregateTransaction.createCompleteV1(
        Deadline.create(),
        [wdHijackTx, wdHijackAnchor],
        netType,
        [],
        UInt64.fromUint(250000)
      );
      const signedWdHijack = attacker.sign(aggWdHijack, genHash);
      let wdHijackBlocked = false;
      try {
        await verifyAndCosignOnNode(nodeName, {
          action: 'WITHDRAWAL',
          aggregate_payload_hex: signedWdHijack.payload,
          generation_hash: genHash,
          caller_public_key: attacker.publicKey,
          trading_account_public_key: makerTrading.publicKey,
          metadata_json: JSON.stringify({
            recipientAddress: attacker.address.plain(),
            mosaics: [{ mosaicHex: xpxHex, maxWithdrawableAtomic: '5000000', requestedAmountAtomic: '2000000' }],
          }),
        });
      } catch (e) {
        wdHijackBlocked = /bound to a different owner/i.test(e.message);
      }
      assert.strictEqual(wdHijackBlocked, true, 'Cross-account WITHDRAWAL hijacking MUST be blocked by validator ownership registry');

      // 5. ADVERSARIAL RED-TEAM: Compromised Gateway cross-account hijacking on SETTLEMENT -> REJECTED!
      // Attacker maps makerTrading -> attacker in participantTradingMap and signs an order with attacker's key!
      const atkNonce = now * 1000 + 77;
      const atkMsg = `${netType}:SiriusCLOB-v1:ORDER:XPX/USDT:sell:Limit:0.000100:5:${atkNonce}:${mkExpiry}`;
      const atkCtx = {
        pair: 'XPX/USDT',
        side: 'sell',
        type: 'Limit',
        price: '0.000100',
        amount: '5',
        nonce: atkNonce,
        expiry: mkExpiry,
        signature: attacker.signData(atkMsg),
        publicKey: attacker.publicKey.toLowerCase(),
      };
      const tkCtx5 = makeTakerCtx('5', 78);
      let settleHijackBlocked = false;
      try {
        await verifyAndCosignOnNode(nodeName, {
          action: 'SETTLEMENT',
          aggregate_payload_hex: buildMatchPayload(5_000_000, 500),
          generation_hash: genHash,
          caller_public_key: takerOwner.publicKey,
          trading_account_public_key: takerTrading.publicKey,
          metadata_json: JSON.stringify({
            settlementId: `SET_OPT1_HIJACK_${now}`,
            allowedSigners,
            vaultPublicKey: vaultAcc.publicKey.toUpperCase(),
            participantTradingMap: {
              [makerTrading.publicKey.toUpperCase()]: attacker.publicKey.toUpperCase(),
              [takerTrading.publicKey.toUpperCase()]: takerOwner.publicKey.toUpperCase(),
            },
            requireAllParticipantsVerified: true,
            orderContext: {
              ...tkCtx5,
              participantContexts: {
                [attacker.publicKey.toLowerCase()]: atkCtx,
                [takerOwner.publicKey.toLowerCase()]: tkCtx5,
              },
            },
          }),
        });
      } catch (e) {
        settleHijackBlocked = /bound to a different owner/i.test(e.message);
      }
      assert.strictEqual(settleHijackBlocked, true, 'Cross-account SETTLEMENT hijacking MUST be blocked by validator ownership registry');

      // 6. ADVERSARIAL RED-TEAM: Concurrent split-settlement race (7 XPX + 7 XPX > 10 XPX) -> exactly 1 approved, 1 rejected!
      const raceNonce = now * 1000 + 88;
      const raceMsg = `${netType}:SiriusCLOB-v1:ORDER:XPX/USDT:sell:Limit:0.000100:10:${raceNonce}:${mkExpiry}`;
      const raceMakerCtx = {
        pair: 'XPX/USDT',
        side: 'sell',
        type: 'Limit',
        price: '0.000100',
        amount: '10',
        nonce: raceNonce,
        expiry: mkExpiry,
        signature: makerOwner.signData(raceMsg),
        publicKey: makerOwner.publicKey.toLowerCase(),
      };
      const tkRace1 = makeTakerCtx('7', 89);
      const tkRace2 = makeTakerCtx('7', 90);
      const [r1, r2] = await Promise.allSettled([
        verifyAndCosignOnNode(nodeName, {
          action: 'SETTLEMENT',
          aggregate_payload_hex: buildMatchPayload(7_000_000, 700),
          generation_hash: genHash,
          caller_public_key: takerOwner.publicKey,
          trading_account_public_key: takerTrading.publicKey,
          metadata_json: JSON.stringify({
            settlementId: `SET_OPT1_RACE1_${now}`,
            allowedSigners,
            vaultPublicKey: vaultAcc.publicKey.toUpperCase(),
            participantTradingMap,
            requireAllParticipantsVerified: true,
            orderContext: {
              ...tkRace1,
              participantContexts: {
                [makerOwner.publicKey.toLowerCase()]: raceMakerCtx,
                [takerOwner.publicKey.toLowerCase()]: tkRace1,
              },
            },
          }),
        }),
        verifyAndCosignOnNode(nodeName, {
          action: 'SETTLEMENT',
          aggregate_payload_hex: buildMatchPayload(7_000_000, 700),
          generation_hash: genHash,
          caller_public_key: takerOwner.publicKey,
          trading_account_public_key: takerTrading.publicKey,
          metadata_json: JSON.stringify({
            settlementId: `SET_OPT1_RACE2_${now}`,
            allowedSigners,
            vaultPublicKey: vaultAcc.publicKey.toUpperCase(),
            participantTradingMap,
            requireAllParticipantsVerified: true,
            orderContext: {
              ...tkRace2,
              participantContexts: {
                [makerOwner.publicKey.toLowerCase()]: raceMakerCtx,
                [takerOwner.publicKey.toLowerCase()]: tkRace2,
              },
            },
          }),
        }),
      ]);
      const fulfilledCount = [r1, r2].filter((x) => x.status === 'fulfilled').length;
      const rejectedCount = [r1, r2].filter((x) => x.status === 'rejected').length;
      assert.strictEqual(fulfilledCount, 1, 'Exactly 1 concurrent split-settlement may pass');
      assert.strictEqual(rejectedCount, 1, 'The 2nd concurrent over-drain settlement MUST be rejected by withNodeCosignLock');

      // 7. Same-Maker multi-order sweep (additionalOrderContexts: 5 XPX + 5 XPX = 10 XPX) -> APPROVED!
      const mo1Nonce = now * 1000 + 91;
      const mo2Nonce = now * 1000 + 92;
      const mo1Ctx = {
        pair: 'XPX/USDT',
        side: 'sell',
        type: 'Limit',
        price: '0.000100',
        amount: '5',
        nonce: mo1Nonce,
        expiry: mkExpiry,
        signature: makerOwner.signData(`${netType}:SiriusCLOB-v1:ORDER:XPX/USDT:sell:Limit:0.000100:5:${mo1Nonce}:${mkExpiry}`),
        publicKey: makerOwner.publicKey.toLowerCase(),
      };
      const mo2Ctx = {
        pair: 'XPX/USDT',
        side: 'sell',
        type: 'Limit',
        price: '0.000100',
        amount: '5',
        nonce: mo2Nonce,
        expiry: mkExpiry,
        signature: makerOwner.signData(`${netType}:SiriusCLOB-v1:ORDER:XPX/USDT:sell:Limit:0.000100:5:${mo2Nonce}:${mkExpiry}`),
        publicKey: makerOwner.publicKey.toLowerCase(),
      };
      const tkSweep = makeTakerCtx('10', 93);
      const sweepRes = await verifyAndCosignOnNode(nodeName, {
        action: 'SETTLEMENT',
        aggregate_payload_hex: buildMatchPayload(10_000_000, 1000),
        generation_hash: genHash,
        caller_public_key: takerOwner.publicKey,
        trading_account_public_key: takerTrading.publicKey,
        metadata_json: JSON.stringify({
          settlementId: `SET_OPT1_SWEEP_${now}`,
          allowedSigners,
          vaultPublicKey: vaultAcc.publicKey.toUpperCase(),
          participantTradingMap,
          requireAllParticipantsVerified: true,
          orderContext: {
            ...tkSweep,
            participantContexts: {
              [makerOwner.publicKey.toLowerCase()]: { ...mo1Ctx, additionalOrderContexts: [mo2Ctx] },
              [takerOwner.publicKey.toLowerCase()]: tkSweep,
            },
          },
        }),
      });
      assert.strictEqual(sweepRes.approved, true, 'Same-Maker multi-order sweep (5 + 5 = 10 XPX) must be approved');
    } finally {
      global.fetch = origFetch;
    }
  });

  await test('Encrypted Validator Keystore (AES-256-GCM + scrypt): round-trip, tamper/AAD rejection, fail-closed & CLI migration', () => {
    const { spawnSync } = require('child_process');
    const { Account } = require('tsjs-xpx-chain-sdk');
    const ks = require('../executor/validator_keystore');

    const acc = Account.generateNewAccount(168);
    const pass = 'correct-horse-battery-staple-2026!';
    // Use lower N=16384 in unit test for speed while verifying full AES-256-GCM + scrypt + AAD path
    const env = ks.encryptValidatorKeyRecord(
      {
        nodeName: 'node-enc-test',
        networkType: 168,
        address: acc.address.plain(),
        publicKey: acc.publicKey,
        privateKey: acc.privateKey,
      },
      pass,
      { N: 16384 }
    );
    assert.strictEqual(env.cipher, 'aes-256-gcm');
    assert.strictEqual(env.kdf, 'scrypt');
    assert.strictEqual(JSON.stringify(env).includes(acc.privateKey), false, 'Plaintext privateKey MUST NEVER appear in encrypted envelope');

    // Valid decrypt succeeds
    const dec = ks.decryptValidatorKeyEnvelope(env, pass);
    assert.strictEqual(dec.privateKey.toUpperCase(), acc.privateKey.toUpperCase());
    assert.strictEqual(dec.publicKey.toUpperCase(), acc.publicKey.toUpperCase());

    // Wrong passphrase -> REJECTED
    assert.throws(() => ks.decryptValidatorKeyEnvelope(env, 'wrong-passphrase-123'), /Failed to decrypt|invalid passphrase/i);

    // Tampered AAD metadata (swapped nodeName or publicKey) -> REJECTED by GCM authTag!
    assert.throws(() => ks.decryptValidatorKeyEnvelope({ ...env, nodeName: 'rogue-node' }, pass), /Failed to decrypt/i);

    // Tampered ciphertext -> REJECTED by GCM authTag!
    const flipped = (env.ciphertext[0] === '0' ? 'f' : '0') + env.ciphertext.slice(1);
    assert.throws(() => ks.decryptValidatorKeyEnvelope({ ...env, ciphertext: flipped }, pass), /Failed to decrypt/i);

    // End-to-end CLI test against sibling sirius-validator-node/scripts/keystore.js when present
    const cliPath = path.resolve(__dirname, '../../sirius-validator-node/scripts/keystore.js');
    if (fs.existsSync(cliPath)) {
      const ksDir = path.join(tmpDir, 'ks_cli_cluster');
      const passFile = path.join(tmpDir, 'ks_pass.txt');
      fs.writeFileSync(passFile, pass, { mode: 0o600 });
      const cliEnv = {
        ...process.env,
        SIRIUS_CLUSTER_DIR: ksDir,
        SIRIUS_KEYSTORE_PASSPHRASE_FILE: passFile,
      };

      const initRun = spawnSync(process.execPath, [cliPath, 'init', '--node', 'node1'], { env: cliEnv, encoding: 'utf8' });
      assert.strictEqual(initRun.status, 0, `keystore init failed: ${initRun.stderr}`);
      const encFile = path.join(ksDir, 'node1', 'validator_key.enc');
      assert.ok(fs.existsSync(encFile), 'validator_key.enc must be created');
      assert.strictEqual(fs.existsSync(path.join(ksDir, 'node1', 'validator_key.json')), false, 'Plaintext validator_key.json must NOT be created on init');

      const inspectRun = spawnSync(process.execPath, [cliPath, 'inspect', '--node', 'node1'], { env: { ...process.env, SIRIUS_CLUSTER_DIR: ksDir }, encoding: 'utf8' });
      assert.strictEqual(inspectRun.status, 0, `keystore inspect failed: ${inspectRun.stderr}`);
      assert.ok(inspectRun.stdout.includes('"cipher": "aes-256-gcm"'));

      const verifyRun = spawnSync(process.execPath, [cliPath, 'verify', '--node', 'node1'], { env: cliEnv, encoding: 'utf8' });
      assert.strictEqual(verifyRun.status, 0, `keystore verify failed: ${verifyRun.stderr}`);

      // Test encrypt migration from plaintext validator_key.json -> validator_key.enc + secure shred
      const n2Dir = path.join(ksDir, 'node2');
      fs.mkdirSync(n2Dir, { recursive: true });
      const plainPath = path.join(n2Dir, 'validator_key.json');
      fs.writeFileSync(plainPath, JSON.stringify({ nodeName: 'node2', networkType: 168, address: acc.address.plain(), publicKey: acc.publicKey, privateKey: acc.privateKey }), { mode: 0o600 });
      const encRun = spawnSync(process.execPath, [cliPath, 'encrypt', '--node', 'node2'], { env: cliEnv, encoding: 'utf8' });
      assert.strictEqual(encRun.status, 0, `keystore encrypt failed: ${encRun.stderr}`);
      assert.ok(fs.existsSync(path.join(n2Dir, 'validator_key.enc')), 'Encrypted validator_key.enc must exist after migration');
      assert.strictEqual(fs.existsSync(plainPath), false, 'Plaintext validator_key.json MUST be shredded & removed after encrypt');
    }
  });

  await test('P1-5: clob_api.normalizeKey rejects missing/short keys with 400 instead of falling back to ALICE', () => {
    assert.throws(() => clobApi.normalizeKey(undefined), (err) => err && err.statusCode === 400);
    assert.throws(() => clobApi.normalizeKey(''), (err) => err && err.statusCode === 400);
    assert.throws(() => clobApi.normalizeKey('short_key'), (err) => err && err.statusCode === 400);
    assert.throws(() => clobApi.getOpenOrders('short_key'), (err) => err && err.statusCode === 400);
    const valid = 'A'.repeat(64);
    assert.strictEqual(clobApi.normalizeKey(valid), valid.toLowerCase());
  });

  await test('Hunt #13 (rc-6): Executor closes deterministic DRIVE_KEY_HEX default, expired orders, non-loopback blank token & fail-closed multi-participant settlement', () => {
    const vmServer = require('../executor/grpc_vm_server');
    const vmSrc = fs.readFileSync(path.join(__dirname, '../executor/grpc_vm_server.js'), 'utf8');
    // H-1: No default deterministic derivation from DRIVE_KEY_HEX without explicit ALLOW_INSECURE_TESTNET_DETERMINISTIC_KEYS
    assert.ok(vmSrc.includes('ALLOW_INSECURE_TESTNET_DETERMINISTIC_KEYS'), 'DRIVE_KEY_HEX fallback must require explicit opt-in');
    // M-3: No opt-in metadata.requireAllParticipantsVerified bypass
    assert.ok(!vmSrc.includes('metadata.requireAllParticipantsVerified'), 'Missing participantContext must unconditionally fail closed');
    // M-4: Server-derived txHashKey (not caller metadata.settlementId) + writable data/ persistence
    assert.ok(vmSrc.includes("path.join(CLUSTER_DIR, nodeName, 'data', 'cosigned_order_outflows.json')"), 'Outflow file must persist under writable data/');
    assert.ok(vmSrc.includes("`TX_${crypto.createHash('sha256')"), 'Settlement idempotency key must derive server-side from payload hash');
    // L-2: Expiry check present
    assert.ok(vmSrc.includes('signed orderContext has expired'), 'Signed orderContext expiry must be enforced');
    // L-3: Non-loopback bind without token fails closed even on non-Mainnet
    const prevNet = process.env.SIRIUS_NETWORK;
    const prevHost = process.env.SIRIUS_VM_BIND_HOST;
    const prevTok = process.env.SIRIUS_VM_AUTH_TOKEN;
    try {
      process.env.SIRIUS_NETWORK = 'testnet2';
      process.env.SIRIUS_VM_BIND_HOST = '0.0.0.0';
      delete process.env.SIRIUS_VM_AUTH_TOKEN;
      assert.strictEqual(vmServer.verifyVmAuthMetadata({ metadata: { get: () => [] } }), false, 'Non-loopback bind without token must fail closed even on Testnet');
    } finally {
      if (prevNet === undefined) delete process.env.SIRIUS_NETWORK; else process.env.SIRIUS_NETWORK = prevNet;
      if (prevHost === undefined) delete process.env.SIRIUS_VM_BIND_HOST; else process.env.SIRIUS_VM_BIND_HOST = prevHost;
      if (prevTok === undefined) delete process.env.SIRIUS_VM_AUTH_TOKEN; else process.env.SIRIUS_VM_AUTH_TOKEN = prevTok;
    }
    // L-4: Non-zero default WASM execution gas limit
    assert.ok(vmSrc.includes("'50000000'"), 'Default WASM execution gas limit must be non-zero');
    // Hunt #14 L-1: setup_server.sh defaults TRUST_CLOUDFLARE_PROXY=false
    const setupSrc = fs.readFileSync(path.join(__dirname, '../scripts/setup_server.sh'), 'utf8');
    assert.ok(setupSrc.includes('TRUST_CLOUDFLARE_PROXY=false'), 'setup_server.sh must default TRUST_CLOUDFLARE_PROXY=false');
  });

  await test('Hunt #16 (rc-8): SIRIUS_VAULT_PUBLIC_KEY wired into signer-1..3 compose/scripts + Vault-anchor settlement test + 2-hop <5 XPX fee waiver', async () => {
    const prodCompose = fs.readFileSync(path.join(__dirname, '../docker-compose.prod.yml'), 'utf8');
    const soakCompose = fs.readFileSync(path.join(__dirname, '../docker-compose.testnet-2of3-soak.yml'), 'utf8');
    assert.strictEqual((prodCompose.match(/^\s+SIRIUS_VAULT_PUBLIC_KEY:/gm) || []).length, 3, 'docker-compose.prod.yml must pass SIRIUS_VAULT_PUBLIC_KEY to all 3 signers');
    assert.strictEqual((soakCompose.match(/^\s+SIRIUS_VAULT_PUBLIC_KEY:/gm) || []).length, 3, 'docker-compose.testnet-2of3-soak.yml must pass SIRIUS_VAULT_PUBLIC_KEY to all 3 signers');
    const updateSrc = fs.readFileSync(path.join(__dirname, '../scripts/update_sirius.sh'), 'utf8');
    const unlockSrc = fs.readFileSync(path.join(__dirname, '../scripts/unlock_thinkpad_ram_keys.sh'), 'utf8');
    assert.ok(updateSrc.includes('resolve_vault_pubkey_for_compose'), 'update_sirius.sh must propagate SIRIUS_VAULT_PUBLIC_KEY');
    assert.ok(unlockSrc.includes('SIRIUS_VAULT_PUBLIC_KEY='), 'unlock_thinkpad_ram_keys.sh must propagate SIRIUS_VAULT_PUBLIC_KEY');
    const l1Src = fs.readFileSync(path.join(__dirname, '../dashboard/native_l1_exchange.js'), 'utf8');
    assert.ok(l1Src.includes('hop1XpxReceived >= 5n * ONE_XPX_ATOMIC'), '2-hop UI fee must apply >= 5 XPX waiver matching 1-hop & FE');

    // Functional check: Vault-anchor inner leg fails closed when SIRIUS_VAULT_PUBLIC_KEY is unset and passes when set!
    const vmServer = require('../executor/grpc_vm_server');
    const {
      Account, AggregateTransaction, ModifyMultisigAccountTransaction,
      MultisigCosignatoryModification, MultisigCosignatoryModificationType,
      TransferTransaction, Deadline, Mosaic, MosaicId, UInt64, PlainMessage,
    } = require('tsjs-xpx-chain-sdk');
    const netType = 168;
    const genHash = '56D112C98F7A7E34D1AEDC4BD01BC06CA2276DD546A93E36690B785E82439CA9';
    const xpxHex = '13BFC518E40549D7';
    const usdtHex = '4430AEFEF7E15D0C';
    const clusterAcc = Account.generateNewAccount(netType);
    const vaultAcc = Account.generateNewAccount(netType);
    const feeCollector = Account.generateNewAccount(netType);
    const mkOwner = Account.generateNewAccount(netType);
    const mkTrade = Account.generateNewAccount(netType);
    const tkOwner = Account.generateNewAccount(netType);
    const tkTrade = Account.generateNewAccount(netType);
    const activatePair = async (owner, trade) => {
      const mod = ModifyMultisigAccountTransaction.create(
        Deadline.create(), 1, 1,
        [new MultisigCosignatoryModification(MultisigCosignatoryModificationType.Add, clusterAcc.publicAccount)],
        netType
      );
      const anc = TransferTransaction.create(Deadline.create(), trade.address, [], PlainMessage.create(`SiriusCLOB:ACTIVATE_BFT:${owner.publicKey}`), netType);
      const a = AggregateTransaction.createCompleteV1(Deadline.create(), [mod.toAggregateV1(trade.publicAccount), anc.toAggregateV1(owner.publicAccount)], netType, [], UInt64.fromUint(250000));
      const s = owner.sign(a, genHash);
      await vmServer.verifyAndCosignOnNode('node1', {
        action: 'ACTIVATE_TRADING_ACCOUNT',
        aggregate_payload_hex: s.payload,
        generation_hash: genHash,
        caller_public_key: owner.publicKey,
        trading_account_public_key: trade.publicKey,
        validator_cluster_public_key: clusterAcc.publicKey,
        metadata_json: JSON.stringify({}),
      });
    };
    await activatePair(mkOwner, mkTrade);
    await activatePair(tkOwner, tkTrade);
    const now = Date.now();
    const mkNonce = now * 1000 + 31;
    const tkNonce = now * 1000 + 41;
    const exp = now + 120_000;
    const mkCtx = { pair: 'XPX/USDT', side: 'sell', type: 'Limit', price: '0.000100', amount: '10', nonce: mkNonce, expiry: exp, signature: mkOwner.signData(`${netType}:SiriusCLOB-v1:ORDER:XPX/USDT:sell:Limit:0.000100:10:${mkNonce}:${exp}`), publicKey: mkOwner.publicKey.toLowerCase() };
    const tkCtx = { pair: 'XPX/USDT', side: 'buy', type: 'Limit', price: '0.000100', amount: '4', nonce: tkNonce, expiry: exp, signature: tkOwner.signData(`${netType}:SiriusCLOB-v1:ORDER:XPX/USDT:buy:Limit:0.000100:4:${tkNonce}:${exp}`), publicKey: tkOwner.publicKey.toLowerCase() };
    const t1 = TransferTransaction.create(Deadline.create(), tkTrade.address, [new Mosaic(new MosaicId(xpxHex), UInt64.fromUint(4_000_000))], PlainMessage.create('CLOB_P2P_SETTLE:R8'), netType).toAggregateV1(mkTrade.publicAccount);
    const t2 = TransferTransaction.create(Deadline.create(), mkTrade.address, [new Mosaic(new MosaicId(usdtHex), UInt64.fromUint(400))], PlainMessage.create('CLOB_P2P_SETTLE:R8'), netType).toAggregateV1(tkTrade.publicAccount);
    const vAnc = TransferTransaction.create(Deadline.create(), feeCollector.address, [new Mosaic(new MosaicId(xpxHex), UInt64.fromUint(1))], PlainMessage.create('CLOB_P2P_SPONSOR:R8'), netType).toAggregateV1(vaultAcc.publicAccount);
    const agg = AggregateTransaction.createCompleteV1(Deadline.create(), [t1, t2, vAnc], netType, [], UInt64.fromUint(250000));
    const signedAgg = vaultAcc.sign(agg, genHash);
    const metaJson = JSON.stringify({
      allowedSigners: [mkTrade.publicKey.toUpperCase(), tkTrade.publicKey.toUpperCase(), vaultAcc.publicKey.toUpperCase()],
      participantTradingMap: { [mkTrade.publicKey.toUpperCase()]: mkOwner.publicKey.toUpperCase(), [tkTrade.publicKey.toUpperCase()]: tkOwner.publicKey.toUpperCase() },
      orderContext: { ...tkCtx, participantContexts: { [mkOwner.publicKey.toLowerCase()]: mkCtx, [tkOwner.publicKey.toLowerCase()]: tkCtx } },
    });
    const prevVaultPub = process.env.SIRIUS_VAULT_PUBLIC_KEY;
    try {
      delete process.env.SIRIUS_VAULT_PUBLIC_KEY;
      await assert.rejects(
        () => vmServer.verifyAndCosignOnNode('node1', { action: 'SETTLEMENT', aggregate_payload_hex: signedAgg.payload, generation_hash: genHash, caller_public_key: tkOwner.publicKey, trading_account_public_key: tkTrade.publicKey, metadata_json: metaJson }),
        /missing signed participantContext/
      );
      process.env.SIRIUS_VAULT_PUBLIC_KEY = vaultAcc.publicKey;
      const okRes = await vmServer.verifyAndCosignOnNode('node1', { action: 'SETTLEMENT', aggregate_payload_hex: signedAgg.payload, generation_hash: genHash, caller_public_key: tkOwner.publicKey, trading_account_public_key: tkTrade.publicKey, metadata_json: metaJson });
      assert.strictEqual(okRes.approved, true, 'Vault-anchor settlement must succeed when SIRIUS_VAULT_PUBLIC_KEY is configured');
    } finally {
      if (prevVaultPub === undefined) delete process.env.SIRIUS_VAULT_PUBLIC_KEY;
      else process.env.SIRIUS_VAULT_PUBLIC_KEY = prevVaultPub;
    }
  });

  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}

  if (failed > 0 || process.exitCode) {
    console.error(`\n❌ Red-Team 5-Pass Hardening Suite FAILED: ${failed} failed, ${passed} passed, ${skipped} skipped.\n`);
    process.exit(1);
  }
  console.log(`\n🎉 Red-Team 5-Pass Hardening Suite: ${passed} tests passed${skipped ? ` (${skipped} skipped)` : ''}.\n`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
