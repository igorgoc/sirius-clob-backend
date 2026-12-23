#!/usr/bin/env node
'use strict';

/**
 * Adversarial & Liveness Test Suite for Isolated Local BSC EVM Signers (`bsc-signer-1..3`)
 *
 * Covers all 8 security & liveness invariants from docs/LOCAL_BSC_SIGNER_SEPARATION_DESIGN.md:
 *  1. Forged non-existent burn refused (404 BURN_NOT_FOUND, 0 signatures)
 *  2. Unauthorized caller (missing/wrong X-Signer-Auth) refused (401)
 *  3. Unconfirmed / low-confirmation burn refused (409 PENDING_FINALITY)
 *  4. Wrong bridge recipient, mixed mosaics, or invalid memo refused (422)
 *  5. Compromised API passing tampered recipient/amount fails VALUE_MISMATCH (0 forged sigs)
 *  6. Local SQLite journal refuses conflicting re-sign (409 CONFLICTING_RESIGN) while allowing fresh deadline
 *  7. 2-of-3 liveness with 1 signer down (clob-api holds ZERO validator keys) + ascending EIP-712 parity
 *  8. Fail-closed with 2 signers down + static assertion that clob-api mounts ZERO validator keys in Compose
 */

const assert = require('assert');
const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { ethers } = require('ethers');
const sdk = require('tsjs-xpx-chain-sdk');
const bridgeQuorum = require('../dashboard/bsc_bridge_quorum');
const { createBscEvmSignerServer } = require('../dashboard/bsc_evm_signer_daemon');

const AUTH_TOKEN = 'test-signer-auth-token-' + crypto.randomBytes(16).toString('hex');
const VAULT_ADDR = '0x1602f94cB0e3A989F2C6e3bAd99c2C85b21860f3';
const BRIDGE_ACCOUNT = sdk.Account.generateNewAccount(168, 1);
const BRIDGE_ADDR = BRIDGE_ACCOUNT.address.plain();
const HOT_FLOAT_ACCOUNT = sdk.Account.generateNewAccount(168, 1);
const HOT_FLOAT_ADDR = HOT_FLOAT_ACCOUNT.address.plain();
const COLD_ISSUER_ACCOUNT = sdk.Account.generateNewAccount(168, 1);
const COLD_ISSUER_ADDR = COLD_ISSUER_ACCOUNT.address.plain();
const HONEST_USER_ACCOUNT = sdk.Account.generateNewAccount(168, 1);
const OTHER_SIRIUS_ADDR = 'VAOWUS66CI4S4FOUHCG3XPJZYWRQMW6KGJNLFXNG';
const HONEST_RECIPIENT = '0xC2be0F77ff7688437e276Ab52F91d830185E5B83';
const ATTACKER_RECIPIENT = '0x000000000000000000000000000000000000dEaD';
const BNB_MOSAIC_HEX = '3CC1D3CE7447B6F9';
const XPX_MOSAIC_HEX = '13BFC518E40549D7';

function hexToUInt64Pair(hex) {
  const bi = BigInt('0x' + hex);
  return [Number(bi & 0xffffffffn), Number((bi >> 32n) & 0xffffffffn)];
}

function buildMockSiriusBurnTx({
  hash = null,
  height = 1000,
  recipient = BRIDGE_ADDR,
  signer = HONEST_USER_ACCOUNT.publicKey,
  mosaics = [{ id: hexToUInt64Pair(BNB_MOSAIC_HEX), amount: [100_000, 0] }], // 0.10 wbnb
  memo = `BSC:${HONEST_RECIPIENT}`,
  type = 16724,
  version = ((168 << 24) | 3) >>> 0,
  aggregateHash = undefined,
} = {}) {
  const meta = { height: [height, 0] };
  if (hash) meta.hash = hash;
  if (aggregateHash) meta.aggregateHash = aggregateHash;
  return {
    meta,
    transaction: {
      type,
      version,
      signer,
      recipient: Buffer.from(sdk.RawAddress.stringToAddress(recipient)).toString('hex').toUpperCase(),
      mosaics,
      message: {
        type: 0,
        payload: Buffer.from(memo, 'utf8').toString('hex'),
      },
    },
  };
}

function buildTestConfig() {
  const base = bridgeQuorum.getActiveBridgeConfig();
  return {
    ...base,
    isMainnet: false,
    networkEnv: 'testnet2',
    ready: true,
    bscChainId: 97,
    bscRpcUrls: [],
    vaultAddress: VAULT_ADDR,
    siriusBridgeAddress: BRIDGE_ADDR,
    siriusHotFloatAddress: HOT_FLOAT_ADDR,
    siriusColdIssuerAddress: COLD_ISSUER_ADDR,
    minSiriusConfirmations: 2,
    threshold: 2,
    tokens: {
      ...base.tokens,
      BNB: {
        ...base.tokens.BNB,
        bscTokenAddress: ethers.ZeroAddress,
        siriusMosaicId: BNB_MOSAIC_HEX,
        minWithdrawAtomic: 10_000n,
        maxSingleWithdrawAtomic: 10_000_000n,
        minFeeAtomic: 2_000n,
        feeBps: 10,
      },
    },
  };
}

async function listenEphemeral(instance) {
  await new Promise((resolve) => instance.server.listen(0, '127.0.0.1', resolve));
  const addr = instance.server.address();
  return `http://127.0.0.1:${addr.port}`;
}

async function run() {
  console.log('\n🔐 Running Isolated Local BSC EVM Signer Separation Adversarial Suite...\n');
  let passed = 0;

  async function test(name, fn) {
    await fn();
    passed++;
    console.log(`  ✅ ${name}`);
  }

  const cfg = buildTestConfig();
  const mockChainState = { chainHeight: 1010, txs: new Map() };
  const fetchMock = async (cleanHash) => {
    const tx = mockChainState.txs.get(cleanHash) || null;
    if (tx && tx.meta && !tx.meta.hash) {
      tx.meta.hash = cleanHash;
    }
    return { tx, chainHeight: mockChainState.chainHeight };
  };

  const valWallets = [ethers.Wallet.createRandom(), ethers.Wallet.createRandom(), ethers.Wallet.createRandom()];
  const signers = [];
  const endpoints = [];

  for (let i = 0; i < 3; i++) {
    const inst = createBscEvmSignerServer({
      nodeName: `bsc-signer-${i + 1}`,
      privateKey: valWallets[i].privateKey,
      authToken: AUTH_TOKEN,
      overrideConfig: cfg,
      dbPath: ':memory:',
      fetchSiriusTxAndHeight: fetchMock,
    });
    const url = await listenEphemeral(inst);
    signers.push(inst);
    endpoints.push(url);
  }

  const prevEndpoints = process.env.BSC_SIGNER_ENDPOINTS;
  const prevAuth = process.env.BSC_SIGNER_AUTH_TOKEN;
  const prevSinglePk = process.env.BSC_BRIDGE_SIGNER_PK;
  const prevV1 = process.env.BSC_BRIDGE_VALIDATOR_1_PK;
  const prevV2 = process.env.BSC_BRIDGE_VALIDATOR_2_PK;
  const prevV3 = process.env.BSC_BRIDGE_VALIDATOR_3_PK;

  try {
    // Strip ALL validator private keys from API process env to prove zero-key-in-API
    delete process.env.BSC_BRIDGE_SIGNER_PK;
    delete process.env.BSC_BRIDGE_VALIDATOR_1_PK;
    delete process.env.BSC_BRIDGE_VALIDATOR_2_PK;
    delete process.env.BSC_BRIDGE_VALIDATOR_3_PK;
    process.env.BSC_SIGNER_ENDPOINTS = endpoints.join(',');
    process.env.BSC_SIGNER_AUTH_TOKEN = AUTH_TOKEN;

    await test('1. Forged non-existent burn is refused by all 3 signers (404 BURN_NOT_FOUND, 0 sigs)', async () => {
      const fakeHash = 'AA'.repeat(32);
      const res = await fetch(`${endpoints[0]}/sign-withdrawal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Signer-Auth': AUTH_TOKEN },
        body: JSON.stringify({ siriusTxHash: fakeHash }),
      });
      assert.strictEqual(res.status, 404);
      const data = await res.json();
      assert.strictEqual(data.ok, false);
      assert.strictEqual(data.code, 'BURN_NOT_FOUND');

      const q = await bridgeQuorum.signWithdrawalQuorum(
        {
          siriusTxHash: fakeHash,
          token: 'BNB',
          recipient: HONEST_RECIPIENT,
          amountWei: (100_000n * 1_000_000_000_000n).toString(),
          feeWei: (2_000n * 1_000_000_000_000n).toString(),
        },
        { overrideConfig: cfg }
      );
      assert.strictEqual(q.ok, false);
      assert.strictEqual(q.code, 'INSUFFICIENT_REMOTE_QUORUM');
      assert.strictEqual(q.quorumCount, 0);
    });

    await test('2. Unauthorized caller (missing or wrong X-Signer-Auth) is rejected with 401', async () => {
      const res = await fetch(`${endpoints[0]}/sign-withdrawal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Signer-Auth': 'wrong-token' },
        body: JSON.stringify({ siriusTxHash: 'BB'.repeat(32) }),
      });
      assert.strictEqual(res.status, 401);
      const data = await res.json();
      assert.strictEqual(data.code, 'UNAUTHORIZED');
    });

    await test('3. Unconfirmed / low-confirmation burn is refused (409 PENDING_FINALITY)', async () => {
      const hash = '11'.repeat(32);
      mockChainState.txs.set(hash, buildMockSiriusBurnTx({ height: 1010 })); // only 1 conf, need 2
      const res = await fetch(`${endpoints[0]}/sign-withdrawal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Signer-Auth': AUTH_TOKEN },
        body: JSON.stringify({ siriusTxHash: hash }),
      });
      assert.strictEqual(res.status, 409);
      const data = await res.json();
      assert.strictEqual(data.code, 'PENDING_FINALITY');
    });

    await test('4. Wrong destination address, mixed mosaics, and invalid memo are refused (422)', async () => {
      const hWrongAddr = '22'.repeat(32);
      mockChainState.txs.set(hWrongAddr, buildMockSiriusBurnTx({ recipient: OTHER_SIRIUS_ADDR }));
      let r = await fetch(`${endpoints[0]}/sign-withdrawal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Signer-Auth': AUTH_TOKEN },
        body: JSON.stringify({ siriusTxHash: hWrongAddr }),
      });
      assert.strictEqual(r.status, 422);
      assert.strictEqual((await r.json()).code, 'WRONG_BRIDGE_ADDRESS');

      const hMixed = '33'.repeat(32);
      mockChainState.txs.set(
        hMixed,
        buildMockSiriusBurnTx({
          mosaics: [
            { id: hexToUInt64Pair(BNB_MOSAIC_HEX), amount: [100_000, 0] },
            { id: hexToUInt64Pair(XPX_MOSAIC_HEX), amount: [1_000, 0] },
          ],
        })
      );
      r = await fetch(`${endpoints[0]}/sign-withdrawal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Signer-Auth': AUTH_TOKEN },
        body: JSON.stringify({ siriusTxHash: hMixed }),
      });
      assert.strictEqual(r.status, 422);
      assert.strictEqual((await r.json()).code, 'UNSUPPORTED_OR_MIXED_MOSAIC');

      const hBadMemo = '44'.repeat(32);
      mockChainState.txs.set(hBadMemo, buildMockSiriusBurnTx({ memo: 'not-a-bsc-address' }));
      r = await fetch(`${endpoints[0]}/sign-withdrawal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Signer-Auth': AUTH_TOKEN },
        body: JSON.stringify({ siriusTxHash: hBadMemo }),
      });
      assert.strictEqual(r.status, 422);
      assert.strictEqual((await r.json()).code, 'INVALID_WITHDRAW_MEMO');
    });

    await test('5. Compromised API requesting tampered recipient/amount cannot forge valid quorum (VALUE_MISMATCH)', async () => {
      const hash = '55'.repeat(32);
      mockChainState.txs.set(hash, buildMockSiriusBurnTx({ height: 1005 })); // Honest burn for HONEST_RECIPIENT
      const q = await bridgeQuorum.signWithdrawalQuorum(
        {
          siriusTxHash: hash,
          token: 'BNB',
          recipient: ATTACKER_RECIPIENT, // API tries to redirect funds!
          amountWei: (100_000n * 1_000_000_000_000n).toString(),
          feeWei: (2_000n * 1_000_000_000_000n).toString(),
        },
        { overrideConfig: cfg }
      );
      assert.strictEqual(q.ok, false);
      assert.strictEqual(q.code, 'INSUFFICIENT_REMOTE_QUORUM');
      assert.ok(q.signerErrors.every((e) => e.includes('VALUE_MISMATCH')));
    });

    await test('6. SQLite anti-equivocation journal refuses conflicting re-sign (409), throttles active deadline & allows expiring refresh', async () => {
      const hash = '66'.repeat(32);
      mockChainState.txs.set(hash, buildMockSiriusBurnTx({ hash, height: 1005 }));
      const nowSec = Math.floor(Date.now() / 1000);

      // Initial sign (long deadline)
      let r = await fetch(`${endpoints[0]}/sign-withdrawal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Signer-Auth': AUTH_TOKEN },
        body: JSON.stringify({ siriusTxHash: hash, deadline: nowSec + 1800 }),
      });
      assert.strictEqual(r.status, 200);
      const first = await r.json();
      assert.strictEqual(first.ok, true);

      // Different deadline while prior deadline still has >5 min left -> 409 DEADLINE_STILL_ACTIVE
      r = await fetch(`${endpoints[0]}/sign-withdrawal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Signer-Auth': AUTH_TOKEN },
        body: JSON.stringify({ siriusTxHash: hash, deadline: nowSec + 3600 }),
      });
      assert.strictEqual(r.status, 409);
      assert.strictEqual((await r.json()).code, 'DEADLINE_STILL_ACTIVE');

      // Burn with near-expiry deadline (120s left <= 300s window) -> fresh deadline refresh allowed
      const hashRefresh = '67'.repeat(32);
      mockChainState.txs.set(hashRefresh, buildMockSiriusBurnTx({ hash: hashRefresh, height: 1005 }));
      r = await fetch(`${endpoints[0]}/sign-withdrawal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Signer-Auth': AUTH_TOKEN },
        body: JSON.stringify({ siriusTxHash: hashRefresh, deadline: nowSec + 120 }),
      });
      assert.strictEqual(r.status, 200);
      r = await fetch(`${endpoints[0]}/sign-withdrawal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Signer-Auth': AUTH_TOKEN },
        body: JSON.stringify({ siriusTxHash: hashRefresh, deadline: nowSec + 3600 }),
      });
      assert.strictEqual(r.status, 200);

      // Simulate equivocation / RPC tampering with different recipient for same hash -> MUST refuse 409!
      mockChainState.txs.set(hash, buildMockSiriusBurnTx({ hash, height: 1005, memo: `BSC:${ATTACKER_RECIPIENT}` }));
      r = await fetch(`${endpoints[0]}/sign-withdrawal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Signer-Auth': AUTH_TOKEN },
        body: JSON.stringify({ siriusTxHash: hash, deadline: nowSec + 3600 }),
      });
      assert.strictEqual(r.status, 409);
      assert.strictEqual((await r.json()).code, 'CONFLICTING_RESIGN');
    });

    await test('7. 2-of-3 liveness with 1 signer down (clob-api holds 0 validator keys) + ascending EIP-712 signatures', async () => {
      const meta = await bridgeQuorum.refreshRemoteSignerMetadata();
      assert.strictEqual(meta.length, 3);
      const pubInfo = bridgeQuorum.getPublicBridgeInfo(cfg);
      assert.strictEqual(pubInfo.quorum.mode, 'isolated_local_signers');
      assert.strictEqual(pubInfo.quorum.validators.length, 3);

      // Shut down bsc-signer-3 completely!
      await signers[2].close();

      const hash = '77'.repeat(32);
      mockChainState.txs.set(hash, buildMockSiriusBurnTx({ height: 1005 }));
      const q = await bridgeQuorum.signWithdrawalQuorum(
        {
          siriusTxHash: hash,
          token: 'BNB',
          recipient: HONEST_RECIPIENT,
          amountWei: (100_000n * 1_000_000_000_000n).toString(),
          feeWei: (2_000n * 1_000_000_000_000n).toString(),
        },
        { overrideConfig: cfg }
      );
      assert.strictEqual(q.ok, true);
      assert.strictEqual(q.quorumCount, 2);
      assert.strictEqual(q.signatures.length, 2);
      // Verify strictly ascending signer order required by SiriusBridgeVault.sol
      assert.ok(q.signers[0].address.toLowerCase() < q.signers[1].address.toLowerCase());
      for (let i = 0; i < 2; i++) {
        const rec = ethers.verifyTypedData(q.domain, q.types, q.value, q.signatures[i]);
        assert.strictEqual(rec.toLowerCase(), q.signers[i].address.toLowerCase());
      }
    });

    await test('8. Fail-closed with 2 signers down + Compose files mount ZERO validator keys in clob-api', async () => {
      // Shut down bsc-signer-2 too (only 1 of 3 alive, threshold = 2)
      await signers[1].close();

      const hash = '88'.repeat(32);
      mockChainState.txs.set(hash, buildMockSiriusBurnTx({ height: 1005 }));
      const q = await bridgeQuorum.signWithdrawalQuorum(
        {
          siriusTxHash: hash,
          token: 'BNB',
          recipient: HONEST_RECIPIENT,
          amountWei: (100_000n * 1_000_000_000_000n).toString(),
          feeWei: (2_000n * 1_000_000_000_000n).toString(),
        },
        { overrideConfig: cfg }
      );
      assert.strictEqual(q.ok, false);
      assert.strictEqual(q.code, 'INSUFFICIENT_REMOTE_QUORUM');
      assert.strictEqual(q.quorumCount, 1);

      // Static assertion: clob-api section in both Compose files must NOT reference bsc_bridge_validator_*
      // AND bsc-signer-1..3 must sit on dedicated bsc-signer-net (unreachable from signer-1..3)
      for (const file of ['docker-compose.prod.yml', 'docker-compose.testnet-2of3-soak.yml']) {
        const yaml = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
        const apiSection = yaml.split('  clob-api:')[1].split('\nsecrets:')[0];
        assert.ok(
          !apiSection.includes('bsc_bridge_validator_'),
          `${file} clob-api section must NOT mount any bsc_bridge_validator_* key!`
        );
        assert.ok(apiSection.includes('BSC_SIGNER_ENDPOINTS:'), `${file} clob-api must configure BSC_SIGNER_ENDPOINTS`);
        assert.ok(apiSection.includes('bsc-signer-net'), `${file} clob-api must attach to dedicated bsc-signer-net`);
        assert.ok(apiSection.includes('/etc/sirius-clob/telegram.env'), `${file} clob-api must wire /etc/sirius-clob/telegram.env in env_file`);
        const bscSignerSections = yaml.split('  bsc-signer-1:')[1].split('  clob-api:')[0];
        assert.ok(!bscSignerSections.includes('telegram.env'), `${file} bsc-signer-1..3 must NOT mount telegram.env`);
        assert.ok(yaml.includes('\n  bsc-signer-net:'), `${file} must declare dedicated bsc-signer-net network`);
        const s1Section = yaml.split('  signer-1:')[1].split('  bsc-signer-1:')[0];
        assert.ok(!s1Section.includes('bsc-signer-net'), `${file} signer-1..3 must NOT attach to bsc-signer-net`);
        assert.strictEqual(
          (s1Section.match(/profiles:\s*\["legacy-clob"\]/g) || []).length,
          3,
          `${file} legacy signer-1..3 must be gated behind profiles: ["legacy-clob"] (OFF by default)`
        );
        assert.ok(
          !apiSection.includes('- signer-1') && !apiSection.includes('- signer-2') && !apiSection.includes('- signer-3'),
          `${file} clob-api must NOT depend on legacy signer-1..3`
        );
      }
    });

    await test('9. Real HTTP Catapult REST test: defaultFetchSiriusTxAndHeight uses /transactions/confirmed/<hash> (never /transaction/)', async () => {
      const hash = '99'.repeat(32);
      const seenPaths = [];
      const mockCatapultServer = http.createServer((req, res) => {
        seenPaths.push(req.url);
        if (req.url === `/transactions/confirmed/${hash}`) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(buildMockSiriusBurnTx({ hash, height: 1005 })));
          return;
        }
        if (req.url === '/chain/height') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ height: [1050, 0] }));
          return;
        }
        // Explicitly return 404 for wrong /transaction/<hash> or unknown hashes
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'ResourceNotFound' }));
      });

      await new Promise((resolve) => mockCatapultServer.listen(0, '127.0.0.1', resolve));
      const rpcPort = mockCatapultServer.address().port;

      // Start a real signer with NO mocked fetchSiriusTxAndHeight — exercises real defaultFetchSiriusTxAndHeight over HTTP
      const realHttpSigner = createBscEvmSignerServer({
        nodeName: 'bsc-signer-http-test',
        privateKey: valWallets[0].privateKey,
        authToken: AUTH_TOKEN,
        overrideConfig: cfg,
        siriusRpcUrl: `http://127.0.0.1:${rpcPort}`,
        dbPath: path.join(os.tmpdir(), `signer-http-test-${Date.now()}.db`),
      });
      await new Promise((resolve) => realHttpSigner.server.listen(0, '127.0.0.1', resolve));
      const signerUrl = `http://127.0.0.1:${realHttpSigner.server.address().port}`;

      try {
        const deadline = Math.floor(Date.now() / 1000) + 1800;
        const okRes = await fetch(`${signerUrl}/sign-withdrawal`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Signer-Auth': AUTH_TOKEN },
          body: JSON.stringify({ siriusTxHash: hash, deadline }),
        });
        const okBody = await okRes.json();
        assert.strictEqual(okRes.status, 200, `Expected 200 over real HTTP, got ${okRes.status}: ${JSON.stringify(okBody)}`);
        assert.strictEqual(okBody.ok, true);
        assert.ok(seenPaths.includes(`/transactions/confirmed/${hash}`), `Expected /transactions/confirmed/${hash}, saw ${JSON.stringify(seenPaths)}`);
        assert.ok(seenPaths.includes('/chain/height'), `Expected /chain/height, saw ${JSON.stringify(seenPaths)}`);
        assert.ok(!seenPaths.some((p) => p.startsWith('/transaction/')), `Must NEVER call /transaction/ singular path!`);

        const recovered = ethers.verifyTypedData(okBody.domain, okBody.types, okBody.value, okBody.signature);
        assert.strictEqual(recovered.toLowerCase(), valWallets[0].address.toLowerCase());

        // Missing burn over real HTTP must still return 404 BURN_NOT_FOUND
        const missingRes = await fetch(`${signerUrl}/sign-withdrawal`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Signer-Auth': AUTH_TOKEN },
          body: JSON.stringify({ siriusTxHash: 'AB'.repeat(32), deadline }),
        });
        const missingBody = await missingRes.json();
        assert.strictEqual(missingRes.status, 404);
        assert.strictEqual(missingBody.code, 'BURN_NOT_FOUND');
      } finally {
        await realHttpSigner.close();
        await new Promise((resolve) => mockCatapultServer.close(resolve));
      }
    });

    await test('10. Red-team guards: rejects bridge self-transfer (422), wrong network (422), aggregate inner tx (422) & fails over RPC', async () => {
      const deadline = Math.floor(Date.now() / 1000) + 1800;

      // 10a. Compromised clob-api self-transfer attack (BRIDGE_ADDR -> BRIDGE_ADDR with attacker memo) MUST be refused!
      const selfHash = 'A1'.repeat(32);
      mockChainState.txs.set(
        selfHash,
        buildMockSiriusBurnTx({
          hash: selfHash,
          height: 1005,
          signer: BRIDGE_ACCOUNT.publicKey,
          recipient: BRIDGE_ADDR,
          memo: `BSC:${ATTACKER_RECIPIENT}`,
        })
      );
      let r = await fetch(`${endpoints[0]}/sign-withdrawal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Signer-Auth': AUTH_TOKEN },
        body: JSON.stringify({ siriusTxHash: selfHash, deadline }),
      });
      assert.strictEqual(r.status, 422);
      assert.strictEqual((await r.json()).code, 'SELF_TRANSFER_REJECTED');

      // 10b. Wrong Sirius network byte (Mainnet 184 tx fed to Testnet 168 signer) -> 422 WRONG_NETWORK
      const wrongNetHash = 'A2'.repeat(32);
      mockChainState.txs.set(
        wrongNetHash,
        buildMockSiriusBurnTx({
          hash: wrongNetHash,
          height: 1005,
          version: ((184 << 24) | 3) >>> 0,
        })
      );
      r = await fetch(`${endpoints[0]}/sign-withdrawal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Signer-Auth': AUTH_TOKEN },
        body: JSON.stringify({ siriusTxHash: wrongNetHash, deadline }),
      });
      assert.strictEqual(r.status, 422);
      assert.strictEqual((await r.json()).code, 'WRONG_NETWORK');

      // 10c. Embedded aggregate inner tx -> 422 AGGREGATE_INNER_REJECTED
      const aggHash = 'A3'.repeat(32);
      mockChainState.txs.set(
        aggHash,
        buildMockSiriusBurnTx({
          hash: aggHash,
          height: 1005,
          aggregateHash: 'FF'.repeat(32),
        })
      );
      r = await fetch(`${endpoints[0]}/sign-withdrawal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Signer-Auth': AUTH_TOKEN },
        body: JSON.stringify({ siriusTxHash: aggHash, deadline }),
      });
      assert.strictEqual(r.status, 422);
      assert.strictEqual((await r.json()).code, 'AGGREGATE_INNER_REJECTED');

      // 10d. Multi-RPC failover: first URL returns 503, second URL returns valid burn -> 200 OK
      const failHash = 'A4'.repeat(32);
      const deadSrv = http.createServer((_, res) => { res.writeHead(503); res.end('down'); });
      const liveSrv = http.createServer((req, res) => {
        if (req.url === `/transactions/confirmed/${failHash}`) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(buildMockSiriusBurnTx({ hash: failHash, height: 1005 })));
          return;
        }
        if (req.url === '/chain/height') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ height: [1050, 0] }));
          return;
        }
        res.writeHead(404); res.end();
      });
      await new Promise((resolve) => deadSrv.listen(0, '127.0.0.1', resolve));
      await new Promise((resolve) => liveSrv.listen(0, '127.0.0.1', resolve));
      const failoverSigner = createBscEvmSignerServer({
        nodeName: 'bsc-signer-failover-test',
        privateKey: valWallets[0].privateKey,
        authToken: AUTH_TOKEN,
        overrideConfig: cfg,
        siriusRpcUrls: `http://127.0.0.1:${deadSrv.address().port},http://127.0.0.1:${liveSrv.address().port}`,
        dbPath: path.join(os.tmpdir(), `signer-failover-${Date.now()}.db`),
      });
      await new Promise((resolve) => failoverSigner.server.listen(0, '127.0.0.1', resolve));
      try {
        const fr = await fetch(`http://127.0.0.1:${failoverSigner.server.address().port}/sign-withdrawal`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Signer-Auth': AUTH_TOKEN },
          body: JSON.stringify({ siriusTxHash: failHash, deadline }),
        });
        assert.strictEqual(fr.status, 200);
        assert.strictEqual((await fr.json()).ok, true);
      } finally {
        await failoverSigner.close();
        await new Promise((resolve) => deadSrv.close(resolve));
        await new Promise((resolve) => liveSrv.close(resolve));
      }
    });

    await test('11. Byzantine Sirius RPC test: 1 lying RPC fabricating a burn is blocked by 2-of-3 quorum; real burn still succeeds', async () => {
      const fakeHash = 'CC'.repeat(32);
      const realHash = 'DD'.repeat(32);
      const byzWallets = [ethers.Wallet.createRandom(), ethers.Wallet.createRandom(), ethers.Wallet.createRandom()];
      const byzSigners = [];
      const byzEndpoints = [];

      // Signer 1's RPC LIES: claims fakeHash exists, and lies (404) about realHash!
      const lyingFetch = async (cleanHash) => {
        if (cleanHash === fakeHash) {
          return { tx: buildMockSiriusBurnTx({ hash: fakeHash, height: 1005 }), chainHeight: 1050 };
        }
        return { tx: null, chainHeight: 1050 };
      };
      // Signers 2 & 3 have HONEST RPCs: fakeHash is 404, realHash exists & is finalized!
      const honestFetch = async (cleanHash) => {
        if (cleanHash === realHash) {
          return { tx: buildMockSiriusBurnTx({ hash: realHash, height: 1005 }), chainHeight: 1050 };
        }
        return { tx: null, chainHeight: 1050 };
      };

      const prevEp = process.env.BSC_SIGNER_ENDPOINTS;
      try {
        for (let i = 0; i < 3; i++) {
          const s = createBscEvmSignerServer({
            nodeName: `byz-signer-${i + 1}`,
            privateKey: byzWallets[i].privateKey,
            authToken: AUTH_TOKEN,
            overrideConfig: cfg,
            fetchSiriusTxAndHeight: i === 0 ? lyingFetch : honestFetch,
            dbPath: path.join(os.tmpdir(), `byz-signer-${i + 1}-${Date.now()}.db`),
          });
          const ep = await listenEphemeral(s);
          byzSigners.push(s);
          byzEndpoints.push(ep);
        }
        process.env.BSC_SIGNER_ENDPOINTS = byzEndpoints.join(',');

        // 11a. Lying RPC tries to forge fakeHash -> only signer 1 signs (1/2 < threshold 2) -> REFUSED!
        const forgedQuorum = await bridgeQuorum.signWithdrawalQuorum(
          {
            siriusTxHash: fakeHash,
            token: 'BNB',
            recipient: HONEST_RECIPIENT,
            amountWei: (100_000n * 1_000_000_000_000n).toString(),
            feeWei: (2_000n * 1_000_000_000_000n).toString(),
          },
          { overrideConfig: cfg }
        );
        assert.strictEqual(forgedQuorum.ok, false, '1 lying Sirius RPC MUST NOT produce a valid 2-of-3 quorum');
        assert.strictEqual(forgedQuorum.code, 'INSUFFICIENT_REMOTE_QUORUM');
        assert.strictEqual(forgedQuorum.quorumCount, 1);
        assert.strictEqual(forgedQuorum.threshold, 2);

        // 11b. Real burn exists on the 2 honest RPCs -> succeeds 2-of-3 despite lying signer 1 returning 404!
        const honestQuorum = await bridgeQuorum.signWithdrawalQuorum(
          {
            siriusTxHash: realHash,
            token: 'BNB',
            recipient: HONEST_RECIPIENT,
            amountWei: (100_000n * 1_000_000_000_000n).toString(),
            feeWei: (2_000n * 1_000_000_000_000n).toString(),
          },
          { overrideConfig: cfg }
        );
        assert.strictEqual(honestQuorum.ok, true, `Expected honest 2-of-3 quorum to succeed: ${JSON.stringify(honestQuorum)}`);
        assert.strictEqual(honestQuorum.quorumCount, 2);
        const signedAddrs = honestQuorum.signers.map((s) => s.address.toLowerCase()).sort();
        const expectedHonestAddrs = [byzWallets[1].address.toLowerCase(), byzWallets[2].address.toLowerCase()].sort();
        assert.deepStrictEqual(signedAddrs, expectedHonestAddrs);
      } finally {
        process.env.BSC_SIGNER_ENDPOINTS = prevEp;
        for (const s of byzSigners) {
          try { await s.close(); } catch (_) {}
        }
      }
    });

    await test('12. Mainnet boot guard enforces >= threshold distinct BSC_SIGNER_ENDPOINTS & ZERO validator keys in clob-api env or /run/secrets', async () => {
      const mainnetCfg = {
        ...cfg,
        isMainnet: true,
        networkEnv: 'mainnet',
        siriusNetworkType: 184,
        threshold: 2,
        bscRpcUrls: ['https://bsc-mainnet-a.example.com', 'https://bsc-mainnet-b.example.com'],
      };
      const cleanSecretsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sirius-clean-secrets-'));
      fs.writeFileSync(path.join(cleanSecretsDir, 'bsc_bridge_relayer_pk'), '0x' + '11'.repeat(32));
      fs.writeFileSync(path.join(cleanSecretsDir, 'sirius_bridge_hot_float_pk'), '22'.repeat(32));
      fs.writeFileSync(path.join(cleanSecretsDir, 'bsc_signer_auth_token_api'), '33'.repeat(32));

      const baseMainnetEnv = {
        BRIDGE_MODE: 'single_host_capped',
        BSC_MAINNET_BRIDGE_ENABLED: 'true',
        BSC_MAINNET_BNB_MAX_DAILY: '1',
        BSC_MAINNET_USDT_MAX_DAILY: '500',
        BSC_MAINNET_BNB_MAX_TOTAL_DEPOSIT: '5',
        BSC_MAINNET_BNB_MAX_SINGLE: '0.25',
        BSC_MAINNET_USDT_MAX_SINGLE: '100',
        BSC_MAINNET_USDT_MAX_TOTAL_DEPOSIT: '2500',
        SIRIUS_MAINNET_BNB_HOT_FLOAT_LIMIT: '2',
        SIRIUS_MAINNET_USDT_HOT_FLOAT_LIMIT: '1000',
        BSC_SIGNER_ENDPOINTS: 'http://bsc-signer-1:7001,http://bsc-signer-2:7002,http://bsc-signer-3:7003',
      };

      try {
        // 12a. Missing BSC_SIGNER_ENDPOINTS -> refuse
        assert.throws(
          () => bridgeQuorum.assertMainnetIsolatedSignersBoot(mainnetCfg, {}, { secretsDir: cleanSecretsDir }),
          /requires at least 2 distinct BSC_SIGNER_ENDPOINTS/
        );
        // 12b. Fewer than threshold distinct endpoints (only 1, or duplicates) -> refuse
        assert.throws(
          () => bridgeQuorum.assertMainnetIsolatedSignersBoot(mainnetCfg, { BSC_SIGNER_ENDPOINTS: 'http://bsc-signer-1:7001' }, { secretsDir: cleanSecretsDir }),
          /requires at least 2 distinct BSC_SIGNER_ENDPOINTS/
        );
        assert.throws(
          () => bridgeQuorum.assertMainnetIsolatedSignersBoot(
            mainnetCfg,
            { BSC_SIGNER_ENDPOINTS: 'http://bsc-signer-1:7001,http://bsc-signer-1:7001/' },
            { secretsDir: cleanSecretsDir }
          ),
          /requires at least 2 distinct BSC_SIGNER_ENDPOINTS/
        );
        // 12c. Any forbidden validator key env var present in clob-api -> refuse
        const forbiddenEnvVars = [
          'BSC_BRIDGE_VALIDATOR_1_PK',
          'BSC_BRIDGE_VALIDATOR_2_PK_FILE',
          'BSC_BRIDGE_SIGNER_PK',
          'BSC_BRIDGE_SIGNER_PK_FILE',
          'BSC_SIGNER_PK',
          'BSC_SIGNER_PK_FILE',
        ];
        for (const k of forbiddenEnvVars) {
          assert.throws(
            () => bridgeQuorum.assertMainnetIsolatedSignersBoot(
              mainnetCfg,
              { ...baseMainnetEnv, [k]: '/run/secrets/leaked' },
              { secretsDir: cleanSecretsDir }
            ),
            /MUST NOT hold validator signing key env/,
            `Expected Mainnet boot guard to reject ${k}`
          );
        }
        // 12d. Any forbidden validator secret file mounted in /run/secrets -> refuse
        for (const fname of ['bsc_bridge_validator_1_pk', 'bsc_bridge_signer_pk', 'bsc_signer_pk']) {
          const badDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sirius-bad-secrets-'));
          try {
            fs.writeFileSync(path.join(badDir, fname), '0x' + '44'.repeat(32));
            assert.throws(
              () => bridgeQuorum.assertMainnetIsolatedSignersBoot(mainnetCfg, baseMainnetEnv, { secretsDir: badDir }),
              /MUST NOT have validator secret file/,
              `Expected Mainnet boot guard to reject mounted ${fname}`
            );
          } finally {
            fs.rmSync(badDir, { recursive: true, force: true });
          }
        }
        // 12e. Clean Mainnet config with 3 distinct endpoints & zero validator keys -> PASSES
        const okMainnet = bridgeQuorum.assertMainnetSingleHostCappedBoot(mainnetCfg, baseMainnetEnv, { secretsDir: cleanSecretsDir });
        assert.strictEqual(okMainnet.ok, true);

        // 12f. Runtime Mainnet signWithdrawalQuorum without remote endpoints -> refuses in-process fallback
        const prevEp2 = process.env.BSC_SIGNER_ENDPOINTS;
        delete process.env.BSC_SIGNER_ENDPOINTS;
        try {
          const resInProc = await bridgeQuorum.signWithdrawalQuorum(
            {
              siriusTxHash: 'EE'.repeat(32),
              token: 'BNB',
              recipient: HONEST_RECIPIENT,
              amountWei: (100_000n * 1_000_000_000_000n).toString(),
              feeWei: (2_000n * 1_000_000_000_000n).toString(),
            },
            { overrideConfig: mainnetCfg }
          );
          assert.strictEqual(resInProc.ok, false);
          assert.strictEqual(resInProc.code, 'MAINNET_ISOLATED_SIGNERS_REQUIRED');
        } finally {
          if (prevEp2 !== undefined) process.env.BSC_SIGNER_ENDPOINTS = prevEp2;
        }

        // 12g. Testnet still allows in-process mode (guard is Mainnet-only)
        const okTestnet = bridgeQuorum.assertMainnetIsolatedSignersBoot(cfg, {}, { secretsDir: cleanSecretsDir });
        assert.strictEqual(okTestnet.ok, true);
        assert.strictEqual(okTestnet.mode, 'testnet');
      } finally {
        fs.rmSync(cleanSecretsDir, { recursive: true, force: true });
      }
    });

    // 13. Signer sender guard: refuses to start unless bridge, hot-float AND cold issuer are all valid
    await test('13. Signer refuses startup if hot-float, cold-issuer, or bridge address is missing/wrong-network & exposes list in /health', async () => {
      const savedEnvKeys = [
        'SIRIUS_TESTNET_HOT_FLOAT_ADDRESS',
        'SIRIUS_MAINNET_HOT_FLOAT_ADDRESS',
        'SIRIUS_BRIDGE_HOT_FLOAT_ADDRESS',
        'SIRIUS_HOT_FLOAT_ADDRESS',
        'SIRIUS_TESTNET_COLD_ISSUER_ADDRESS',
        'SIRIUS_MAINNET_COLD_ISSUER_ADDRESS',
        'SIRIUS_BRIDGE_COLD_ISSUER_ADDRESS',
        'SIRIUS_COLD_ISSUER_ADDRESS',
      ];
      const savedEnv = Object.fromEntries(savedEnvKeys.map((k) => [k, process.env[k]]));
      for (const k of savedEnvKeys) delete process.env[k];

      try {
        const makeSigner = (cfgOverride) =>
          createBscEvmSignerServer({
            nodeName: 'guard-test-signer',
            privateKey: valWallets[0].privateKey,
            authToken: AUTH_TOKEN,
            overrideConfig: cfgOverride,
            dbPath: ':memory:',
            fetchSiriusTxAndHeight: fetchMock,
            quietStartup: true,
          });

        // 13a. Missing hot-float address on Testnet => REFUSED
        assert.throws(
          () => makeSigner({ ...cfg, siriusHotFloatAddress: '' }),
          /FAIL-CLOSED: forbiddenBurnSenders is missing required testnet2 \(V\.\.\.\) address\(es\):.*siriusHotFloatAddress/,
          'Missing hot-float address on Testnet must refuse startup'
        );

        // 13b. Missing cold-issuer address on Testnet => REFUSED
        assert.throws(
          () => makeSigner({ ...cfg, siriusColdIssuerAddress: '' }),
          /FAIL-CLOSED: forbiddenBurnSenders is missing required testnet2 \(V\.\.\.\) address\(es\):.*siriusColdIssuerAddress/,
          'Missing cold-issuer address on Testnet must refuse startup'
        );

        // 13c. Missing bridge address on Testnet => REFUSED
        assert.throws(
          () => makeSigner({ ...cfg, siriusBridgeAddress: '' }),
          /FAIL-CLOSED: forbiddenBurnSenders is missing required testnet2 \(V\.\.\.\) address\(es\):.*siriusBridgeAddress/,
          'Missing bridge address on Testnet must refuse startup'
        );

        // 13d. Mainnet missing hot-float or using V... (Testnet prefix) => REFUSED
        const mainnetBridge = sdk.Account.generateNewAccount(184, 1).address.plain();
        const mainnetHot = sdk.Account.generateNewAccount(184, 1).address.plain();
        const mainnetCold = sdk.Account.generateNewAccount(184, 1).address.plain();
        const mainnetCfgBase = {
          ...cfg,
          isMainnet: true,
          networkEnv: 'mainnet',
          bscChainId: 56,
          siriusBridgeAddress: mainnetBridge,
          siriusHotFloatAddress: mainnetHot,
          siriusColdIssuerAddress: mainnetCold,
        };
        assert.throws(
          () => makeSigner({ ...mainnetCfgBase, siriusHotFloatAddress: '' }),
          /FAIL-CLOSED: forbiddenBurnSenders is missing required mainnet \(X\.\.\.\) address\(es\):.*siriusHotFloatAddress/,
          'Missing hot-float address on Mainnet must refuse startup'
        );
        assert.throws(
          () => makeSigner({ ...mainnetCfgBase, siriusHotFloatAddress: HOT_FLOAT_ADDR }),
          /FAIL-CLOSED: forbiddenBurnSenders is missing required mainnet \(X\.\.\.\) address\(es\):.*siriusHotFloatAddress/,
          'Testnet V... hot-float address on Mainnet must refuse startup'
        );

        // 13e. Valid all 3 => boots cleanly & /health exposes forbiddenBurnSenders + roles
        const healthyInst = makeSigner(cfg);
        const healthyUrl = await listenEphemeral(healthyInst);
        try {
          const hRes = await fetch(`${healthyUrl}/health`);
          assert.strictEqual(hRes.status, 200);
          const hJson = await hRes.json();
          assert.strictEqual(hJson.ok, true);
          assert.ok(Array.isArray(hJson.forbiddenBurnSenders));
          assert.ok(hJson.forbiddenBurnSenders.includes(BRIDGE_ADDR));
          assert.ok(hJson.forbiddenBurnSenders.includes(HOT_FLOAT_ADDR));
          assert.ok(hJson.forbiddenBurnSenders.includes(COLD_ISSUER_ADDR));
          assert.deepStrictEqual(hJson.forbiddenBurnSenderRoles, {
            bridge: BRIDGE_ADDR,
            hotFloat: HOT_FLOAT_ADDR,
            coldIssuer: COLD_ISSUER_ADDR,
          });
        } finally {
          await healthyInst.close();
        }
      } finally {
        for (const [k, v] of Object.entries(savedEnv)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
    });

    // 14. Real config path (ENV ONLY, zero test options): burn FROM hot-float & cold issuer refused!
    await test('14. Real config path (env only, no overrideConfig/forbiddenBurnSenders options) blocks burns FROM hot-float & cold issuer', async () => {
      const envBridgeAcct = sdk.Account.generateNewAccount(168, 1);
      const envHotFloatAcct = sdk.Account.generateNewAccount(168, 1);
      const envColdIssuerAcct = sdk.Account.generateNewAccount(168, 1);
      const envHonestUserAcct = sdk.Account.generateNewAccount(168, 1);

      const envBridgeAddr = envBridgeAcct.address.plain();
      const envHotFloatAddr = envHotFloatAcct.address.plain();
      const envColdIssuerAddr = envColdIssuerAcct.address.plain();

      const envPatch = {
        SIRIUS_NETWORK: 'testnet2',
        SIRIUS_TESTNET_BRIDGE_ADDRESS: envBridgeAddr,
        SIRIUS_TESTNET_HOT_FLOAT_ADDRESS: envHotFloatAddr,
        SIRIUS_TESTNET_COLD_ISSUER_ADDRESS: envColdIssuerAddr,
        BSC_SIGNER_NODE_NAME: 'env-only-signer-1',
        BSC_SIGNER_PK: valWallets[0].privateKey,
        BSC_SIGNER_AUTH_TOKEN: AUTH_TOKEN,
        BSC_SIGNER_DB_PATH: ':memory:',
        BSC_TESTNET_VAULT_ADDRESS: VAULT_ADDR,
        BSC_BRIDGE_MIN_SIRIUS_CONFIRMATIONS: '2',
      };
      const prevEnv = {};
      for (const [k, v] of Object.entries(envPatch)) {
        prevEnv[k] = process.env[k];
        process.env[k] = v;
      }

      const envTxs = new Map();
      const envFetchMock = async (cleanHash) => {
        const tx = envTxs.get(cleanHash) || null;
        if (tx && tx.meta && !tx.meta.hash) tx.meta.hash = cleanHash;
        return { tx, chainHeight: 2050 };
      };

      let envSigner = null;
      try {
        // Boot using ONLY real process.env config path (NO overrideConfig, NO forbiddenBurnSenders, NO privateKey/authToken options!)
        envSigner = createBscEvmSignerServer({ fetchSiriusTxAndHeight: envFetchMock });
        const envUrl = await listenEphemeral(envSigner);

        assert.strictEqual(envSigner.forbiddenBurnSenderRoles.bridge, envBridgeAddr);
        assert.strictEqual(envSigner.forbiddenBurnSenderRoles.hotFloat, envHotFloatAddr);
        assert.strictEqual(envSigner.forbiddenBurnSenderRoles.coldIssuer, envColdIssuerAddr);

        const hotFloatBurnHash = 'A1'.repeat(32);
        const coldIssuerBurnHash = 'A2'.repeat(32);
        const bridgeSelfBurnHash = 'A3'.repeat(32);
        const honestUserBurnHash = 'A4'.repeat(32);

        // Put confirmed burn txs into mock chain for each sender -> bridge address
        envTxs.set(
          hotFloatBurnHash,
          buildMockSiriusBurnTx({
            hash: hotFloatBurnHash,
            height: 2000,
            recipient: envBridgeAddr,
            signer: envHotFloatAcct.publicKey,
            memo: `BSC:${ATTACKER_RECIPIENT}`,
          })
        );
        envTxs.set(
          coldIssuerBurnHash,
          buildMockSiriusBurnTx({
            hash: coldIssuerBurnHash,
            height: 2000,
            recipient: envBridgeAddr,
            signer: envColdIssuerAcct.publicKey,
            memo: `BSC:${ATTACKER_RECIPIENT}`,
          })
        );
        envTxs.set(
          bridgeSelfBurnHash,
          buildMockSiriusBurnTx({
            hash: bridgeSelfBurnHash,
            height: 2000,
            recipient: envBridgeAddr,
            signer: envBridgeAcct.publicKey,
            memo: `BSC:${ATTACKER_RECIPIENT}`,
          })
        );
        envTxs.set(
          honestUserBurnHash,
          buildMockSiriusBurnTx({
            hash: honestUserBurnHash,
            height: 2000,
            recipient: envBridgeAddr,
            signer: envHonestUserAcct.publicKey,
            memo: `BSC:${HONEST_RECIPIENT}`,
          })
        );

        const postSign = async (hash) => {
          const r = await fetch(`${envUrl}/sign-withdrawal`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Signer-Auth': AUTH_TOKEN },
            body: JSON.stringify({ siriusTxHash: hash }),
          });
          return { status: r.status, body: await r.json() };
        };

        // 14a. Burn FROM hot-float address => REFUSED (422 SELF_TRANSFER_REJECTED)
        const rHot = await postSign(hotFloatBurnHash);
        assert.strictEqual(rHot.status, 422, `Expected 422 for hot-float burn, got ${rHot.status}`);
        assert.strictEqual(rHot.body.code, 'SELF_TRANSFER_REJECTED');

        // 14b. Burn FROM cold issuer address => REFUSED (422 SELF_TRANSFER_REJECTED)
        const rCold = await postSign(coldIssuerBurnHash);
        assert.strictEqual(rCold.status, 422, `Expected 422 for cold-issuer burn, got ${rCold.status}`);
        assert.strictEqual(rCold.body.code, 'SELF_TRANSFER_REJECTED');

        // 14c. Burn FROM bridge address => REFUSED (422 SELF_TRANSFER_REJECTED)
        const rBridge = await postSign(bridgeSelfBurnHash);
        assert.strictEqual(rBridge.status, 422, `Expected 422 for bridge self-burn, got ${rBridge.status}`);
        assert.strictEqual(rBridge.body.code, 'SELF_TRANSFER_REJECTED');

        // 14d. Burn FROM honest user => ACCEPTED (200 ok: true)
        const rHonest = await postSign(honestUserBurnHash);
        assert.strictEqual(rHonest.status, 200, `Expected 200 for honest burn, got ${rHonest.status}: ${JSON.stringify(rHonest.body)}`);
        assert.strictEqual(rHonest.body.ok, true);
        assert.ok(rHonest.body.signature && rHonest.body.signature.startsWith('0x'));
      } finally {
        if (envSigner) await envSigner.close();
        for (const [k, v] of Object.entries(prevEnv)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
    });

    await test('15. rc-1.1 B-1(e): isolated signers anti-equivocation journal accepts fresh-deadline retry once prior deadline expires', async () => {
      const Database = require('better-sqlite3');
      const retryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sirius-signer-retry-'));
      const retrySigners = [];
      const retryUrls = [];
      const retryDbPaths = [];
      const retryHash = 'E5E5E5E5'.repeat(8);
      const retryMockTx = buildMockSiriusBurnTx({ hash: retryHash, height: 1005 });

      try {
        for (let i = 0; i < 3; i += 1) {
          const dbFile = path.join(retryDir, `signer-${i + 1}.db`);
          retryDbPaths.push(dbFile);
          const inst = createBscEvmSignerServer({
            nodeName: `bsc-signer-retry-${i + 1}`,
            privateKey: valWallets[i].privateKey,
            authToken: AUTH_TOKEN,
            overrideConfig: cfg,
            dbPath: dbFile,
            fetchSiriusTxAndHeight: async (h) => ({ tx: h === retryHash ? retryMockTx : null, chainHeight: 1050 }),
          });
          retrySigners.push(inst);
          retryUrls.push(await listenEphemeral(inst));
        }

        process.env.BSC_SIGNER_ENDPOINTS = retryUrls.join(',');
        process.env.BSC_SIGNER_AUTH_TOKEN = AUTH_TOKEN;

        const nowSec = Math.floor(Date.now() / 1000);
        const deadline1 = nowSec + 1800;
        const q1 = await bridgeQuorum.signWithdrawalQuorum(
          {
            siriusTxHash: retryHash,
            token: 'BNB',
            recipient: HONEST_RECIPIENT,
            amountWei: (100_000n * bridgeQuorum.BSC_TO_SIRIUS_SCALE).toString(),
            feeWei: (2_000n * bridgeQuorum.BSC_TO_SIRIUS_SCALE).toString(),
            deadline: deadline1,
          },
          { overrideConfig: cfg }
        );
        assert.strictEqual(q1.ok, true, `Initial signing must succeed: ${JSON.stringify(q1)}`);
        assert.strictEqual(q1.quorumCount, 3);

        // While deadline1 still has >5 min left, a different deadline MUST be rejected (anti-spam DEADLINE_STILL_ACTIVE)
        const spamResp = await fetch(`${retryUrls[0]}/sign-withdrawal`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Signer-Auth': AUTH_TOKEN },
          body: JSON.stringify({ siriusTxHash: retryHash, deadline: nowSec + 2400 }),
        });
        assert.strictEqual(spamResp.status, 409);
        assert.strictEqual((await spamResp.json()).code, 'DEADLINE_STILL_ACTIVE');

        // Age every signer's anti-equivocation journal row to an expired deadline (simulating time passing after expiry)
        const expiredTs = nowSec - 60;
        for (const dbFile of retryDbPaths) {
          const jdb = new Database(dbFile);
          jdb.prepare('UPDATE signed_burns SET deadline = ? WHERE sirius_tx_hash = ?').run(expiredTs, retryHash);
          jdb.close();
        }

        // Now request a fresh-deadline retry -> all 3 isolated signers MUST accept and return new valid signatures!
        const deadline2 = nowSec + 3600;
        const q2 = await bridgeQuorum.signWithdrawalQuorum(
          {
            siriusTxHash: retryHash,
            token: 'BNB',
            recipient: HONEST_RECIPIENT,
            amountWei: (100_000n * bridgeQuorum.BSC_TO_SIRIUS_SCALE).toString(),
            feeWei: (2_000n * bridgeQuorum.BSC_TO_SIRIUS_SCALE).toString(),
            deadline: deadline2,
          },
          { overrideConfig: cfg }
        );
        assert.strictEqual(q2.ok, true, `Fresh-deadline retry must succeed after expiry: ${JSON.stringify(q2)}`);
        assert.strictEqual(q2.quorumCount, 3);
        assert.strictEqual(Number(q2.value.deadline), deadline2);
        assert.notStrictEqual(
          JSON.stringify(q2.signatures),
          JSON.stringify(q1.signatures),
          'Fresh-deadline signatures must differ from expired proof signatures'
        );

        // Confirm every signer's SQLite journal recorded deadline2
        for (const dbFile of retryDbPaths) {
          const jdb = new Database(dbFile, { readonly: true });
          const row = jdb.prepare('SELECT deadline FROM signed_burns WHERE sirius_tx_hash = ?').get(retryHash);
          jdb.close();
          assert.strictEqual(Number(row.deadline), deadline2);
        }
      } finally {
        for (const s of retrySigners) {
          try { await s.close(); } catch (_) {}
        }
        fs.rmSync(retryDir, { recursive: true, force: true });
      }
    });

    await test('16. Hunt #11 L-3 (rc-6): Mainnet isolated signer fails closed if < 2 distinct Sirius RPC URLs configured', () => {
      const { createBscEvmSignerServer: createSigner } = require('../dashboard/bsc_evm_signer_daemon');
      const mPk = ethers.Wallet.createRandom().privateKey;
      const mBridge = sdk.Account.generateNewAccount(184).address.plain();
      const mFloat = sdk.Account.generateNewAccount(184).address.plain();
      const mCold = sdk.Account.generateNewAccount(184).address.plain();
      assert.throws(
        () =>
          createSigner({
            nodeName: 'mainnet-single-rpc-test',
            privateKey: mPk,
            authToken: 'a'.repeat(32),
            dbPath: ':memory:',
            quietStartup: true,
            siriusRpcUrls: 'https://arcturus.xpxsirius.io', // only 1 URL!
            overrideConfig: {
              networkEnv: 'mainnet',
              isMainnet: true,
              bscChainId: 56,
              vaultAddress: '0x1602f94cB0e3A989F2C6e3bAd99c2C85b21860f3',
              siriusBridgeAddress: mBridge,
              siriusHotFloatAddress: mFloat,
              siriusColdIssuerAddress: mCold,
              tokens: {},
            },
          }),
        /FAIL-CLOSED: Mainnet isolated signer requires >= 2 distinct HTTPS Sirius RPC URLs/
      );
    });

    await test('17. rc-10 (Hunt #21 M-1/L-5/L-3): Same-host path/case/localhost RPC bypasses refused, minAgreement never silently downgraded, and non-whitelisted signer filtered out', async () => {
      const signerDaemon = require('../dashboard/bsc_evm_signer_daemon');
      const mPk = ethers.Wallet.createRandom().privateKey;
      const mBridge = sdk.Account.generateNewAccount(184).address.plain();
      const mFloat = sdk.Account.generateNewAccount(184).address.plain();
      const mCold = sdk.Account.generateNewAccount(184).address.plain();
      const mainCfg = {
        networkEnv: 'mainnet',
        isMainnet: true,
        bscChainId: 56,
        vaultAddress: '0x1602f94cB0e3A989F2C6e3bAd99c2C85b21860f3',
        siriusBridgeAddress: mBridge,
        siriusHotFloatAddress: mFloat,
        siriusColdIssuerAddress: mCold,
        tokens: {},
      };
      // (a) Same host with 2 different paths MUST be refused on Mainnet
      assert.throws(
        () =>
          createBscEvmSignerServer({
            nodeName: 'mainnet-same-host-paths',
            privateKey: mPk,
            authToken: 'a'.repeat(32),
            dbPath: ':memory:',
            quietStartup: true,
            siriusRpcUrls: 'https://rpc.example.com/a,https://rpc.example.com/b',
            overrideConfig: mainCfg,
          }),
        /requires >= 2 distinct HTTPS Sirius RPC URLs/
      );
      // (b) http://127.0.0.1 MUST be refused on Mainnet
      assert.throws(
        () =>
          createBscEvmSignerServer({
            nodeName: 'mainnet-localhost-http',
            privateKey: mPk,
            authToken: 'a'.repeat(32),
            dbPath: ':memory:',
            quietStartup: true,
            siriusRpcUrls: 'http://127.0.0.1:26657,http://localhost:26658',
            overrideConfig: mainCfg,
          }),
        /Non-HTTPS or private\/loopback Sirius signer RPC URL refused/
      );
      // (c) defaultFetchSiriusTxAndHeight MUST dedupe host-case duplicates & refuse minAgreement > distinct hosts
      let caseErr = null;
      try {
        await signerDaemon.defaultFetchSiriusTxAndHeight(
          'https://rpc.example.com/a,https://RPC.example.com/a',
          'AB'.repeat(32),
          { minAgreement: 2, isMainnet: true, fetchFn: async () => { throw new Error('should not fetch'); } }
        );
      } catch (e) {
        caseErr = e;
      }
      assert.ok(caseErr && /exceeds distinct configured RPC host count \(1\)/.test(caseErr.message));
      // (d) Hunt #21 L-3: filter non-whitelisted signer out of 3-signer quorum cleanly
      const w0 = ethers.Wallet.createRandom();
      const w1 = ethers.Wallet.createRandom();
      const wRogue = ethers.Wallet.createRandom();
      const testHash = '0x' + '19'.repeat(32);
      const dl = Math.floor(Date.now() / 1000) + 1800;
      const wlCfg = {
        ...bridgeQuorum.getActiveBridgeConfig(),
        isMainnet: false,
        threshold: 2,
        vaultAddress: '0x1602f94cB0e3A989F2C6e3bAd99c2C85b21860f3',
        bscChainId: 97,
        bscRpcUrls: [],
      };
      const dom = { name: 'SiriusBridgeVault', version: '1', chainId: 97, verifyingContract: wlCfg.vaultAddress };
      const amt = (50_000n * bridgeQuorum.BSC_TO_SIRIUS_SCALE).toString();
      const fee = (2_000n * bridgeQuorum.BSC_TO_SIRIUS_SCALE).toString();
      const rec = '0x000000000000000000000000000000000000bEEF';
      const val = {
        siriusTxHash: testHash,
        token: ethers.ZeroAddress,
        recipient: ethers.getAddress(rec),
        amountWei: BigInt(amt),
        feeWei: BigInt(fee),
        deadline: BigInt(dl),
      };
      const prevFetch = global.fetch;
      const prevEps = process.env.BSC_SIGNER_ENDPOINTS;
      const prevTok = process.env.BSC_SIGNER_AUTH_TOKEN;
      try {
        process.env.BSC_SIGNER_ENDPOINTS = 'http://s1:7001,http://s2:7002,http://s3:7003';
        process.env.BSC_SIGNER_AUTH_TOKEN = 'test-auth-token-0123456789';
        const byEp = { 'http://s1:7001': w0, 'http://s2:7002': w1, 'http://s3:7003': wRogue };
        global.fetch = async (url) => {
          const ep = String(url).replace(/\/sign-withdrawal$/, '');
          const w = byEp[ep];
          const sig = await w.signTypedData(dom, bridgeQuorum.WITHDRAW_EIP712_TYPES, val);
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              nodeName: ep,
              signerAddress: w.address,
              signature: sig,
              value: {
                siriusTxHash: testHash,
                token: ethers.ZeroAddress,
                recipient: val.recipient,
                amountWei: amt,
                feeWei: fee,
                deadline: String(dl),
              },
            }),
          };
        };
        const q = await bridgeQuorum.signWithdrawalQuorum(
          { siriusTxHash: testHash, token: 'BNB', recipient: rec, amountWei: amt, feeWei: fee, deadline: dl },
          { overrideConfig: wlCfg, overrideValidatorWhitelist: new Set([w0.address, w1.address]) }
        );
        assert.strictEqual(q.ok, true);
        assert.strictEqual(q.quorumCount, 2, 'Rogue 3rd signer must be stripped by Vault validator whitelist');
        assert.strictEqual(q.signatures.length, 2);
        assert.strictEqual(
          q.signers.some((s) => s.address.toLowerCase() === wRogue.address.toLowerCase()),
          false,
          'Non-whitelisted signer must never be included in withdrawal proof'
        );
      } finally {
        global.fetch = prevFetch;
        if (prevEps === undefined) delete process.env.BSC_SIGNER_ENDPOINTS;
        else process.env.BSC_SIGNER_ENDPOINTS = prevEps;
        if (prevTok === undefined) delete process.env.BSC_SIGNER_AUTH_TOKEN;
        else process.env.BSC_SIGNER_AUTH_TOKEN = prevTok;
      }
    });
  } finally {
    for (const s of signers) {
      try { await s.close(); } catch (_) {}
    }
    if (prevEndpoints === undefined) delete process.env.BSC_SIGNER_ENDPOINTS;
    else process.env.BSC_SIGNER_ENDPOINTS = prevEndpoints;
    if (prevAuth === undefined) delete process.env.BSC_SIGNER_AUTH_TOKEN;
    else process.env.BSC_SIGNER_AUTH_TOKEN = prevAuth;
    if (prevSinglePk !== undefined) process.env.BSC_BRIDGE_SIGNER_PK = prevSinglePk;
    if (prevV1 !== undefined) process.env.BSC_BRIDGE_VALIDATOR_1_PK = prevV1;
    if (prevV2 !== undefined) process.env.BSC_BRIDGE_VALIDATOR_2_PK = prevV2;
    if (prevV3 !== undefined) process.env.BSC_BRIDGE_VALIDATOR_3_PK = prevV3;
  }

  console.log(`\n🎉 Isolated Local BSC EVM Signer Separation Suite: ${passed} tests passed.\n`);
}

run().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
