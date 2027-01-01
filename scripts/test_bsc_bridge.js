#!/usr/bin/env node
/**
 * Comprehensive Automated Security & Integration Test Suite for the
 * World-Class BSC <-> Sirius L1 Bridge (BNB & USDT).
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { ethers } = require('ethers');

const clobDb = require('../dashboard/clob_db');
const bridge = require('../dashboard/bsc_bridge_quorum');
const watchtower = require('../dashboard/bridge_watchtower');
const { buildPermanentWrappedMosaicTx } = require('./setup_bridge_mosaics');
const sdk = require('tsjs-xpx-chain-sdk');

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✅ ${name}`);
  } catch (err) {
    console.error(`  ❌ ${name}`);
    console.error(err);
    process.exit(1);
  }
}

function createTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sirius-bridge-test-'));
  const dbPath = path.join(dir, 'bridge_test.db');
  return clobDb.getDb(dbPath);
}

(async () => {
  console.log('\n🌉 Running World-Class BSC <-> Sirius Bridge Test Suite...\n');

  const VALID_TESTNET_SIRIUS = 'VB3QOFNGGL7DENKPBW2RO3OVIXLOVLQ5F5WLG4XE';
  const VALID_MAINNET_SIRIUS = 'XB3QOFNGGL7DENKPBW2RO3OVIXLOVLQ5F537V4JZ';
  const SAMPLE_VAULT = '0x1111111111111111111111111111111111111111';
  const SAMPLE_FACTORY = '0x2222222222222222222222222222222222222222';
  const SAMPLE_BSC_USER = ethers.getAddress('0x71c8363837918a02b9131939994522411a8373b0');

  const baseCfg = {
    ...bridge.getActiveBridgeConfig(),
    vaultAddress: SAMPLE_VAULT,
    factoryAddress: SAMPLE_FACTORY,
    threshold: 2,
    contractsDeployed: true,
    ready: true,
  };

  await test('1. Address & memo validation enforces strict network prefix & EVM checksum', () => {
    assert.strictEqual(bridge.validateSiriusAddress(VALID_TESTNET_SIRIUS, 168).valid, true);
    assert.strictEqual(bridge.validateSiriusAddress(VALID_MAINNET_SIRIUS, 168).valid, false);
    assert.strictEqual(bridge.validateSiriusAddress(VALID_MAINNET_SIRIUS, 184).valid, true);
    assert.strictEqual(bridge.validateSiriusAddress('VB3QOFNGGL7DENKPBW2RO3OVIXLOVLQ5F5WLG4XX', 168).valid, false, 'Bad checksum must fail');

    assert.strictEqual(bridge.parseBscWithdrawMemo(`BSC:${SAMPLE_BSC_USER}`).valid, true);
    assert.strictEqual(bridge.parseBscWithdrawMemo('BSC:0x0000000000000000000000000000000000000000').valid, false);
    assert.strictEqual(bridge.parseBscWithdrawMemo('hello world').valid, false);
  });

  await test('2. Keyless CREATE2 personal deposit address is deterministic and network-isolated', () => {
    const a1 = bridge.computePersonalDepositAddress(VALID_TESTNET_SIRIUS, baseCfg);
    const a2 = bridge.computePersonalDepositAddress(VALID_TESTNET_SIRIUS, baseCfg);
    assert.strictEqual(a1.mode, 'create2_keyless_forwarder');
    assert.ok(ethers.isAddress(a1.depositAddress));
    assert.strictEqual(a1.depositAddress, a2.depositAddress);
    assert.throws(() => bridge.computePersonalDepositAddress(VALID_MAINNET_SIRIUS, baseCfg));
  });

  await test('3. Withdrawal fee quoting enforces minFee, 0.15% bps ceiling & single-tx caps', () => {
    // 100 USDT: 0.15% = 0.15 USDT < $1.00 min => fee = $1.00, net = $99.00
    const q1 = bridge.quoteWithdrawal({ token: 'USDT', amount: '100', overrideConfig: baseCfg });
    assert.strictEqual(q1.ok, true);
    assert.strictEqual(q1.feeFloat, 1);
    assert.strictEqual(q1.netFloat, 99);
    assert.strictEqual(BigInt(q1.grossWei) % bridge.BSC_TO_SIRIUS_SCALE, 0n);

    // 1000 USDT: 0.15% = $1.50 > $1.00 min => fee = $1.50, net = $998.50
    const q2 = bridge.quoteWithdrawal({ token: 'USDT', amount: '1000', overrideConfig: baseCfg });
    assert.strictEqual(q2.ok, true);
    assert.strictEqual(q2.feeFloat, 1.5);
    assert.strictEqual(q2.netFloat, 998.5);

    // 0.5 BNB: 0.15% = 0.00075 < 0.002 min => fee = 0.002 BNB, net = 0.498 BNB
    const q3 = bridge.quoteWithdrawal({ token: 'BNB', amount: '0.5', overrideConfig: baseCfg });
    assert.strictEqual(q3.ok, true);
    assert.strictEqual(q3.feeFloat, 0.002);
    assert.strictEqual(q3.netFloat, 0.498);

    // Below minimum rejected
    const qLow = bridge.quoteWithdrawal({ token: 'USDT', amount: '2', overrideConfig: baseCfg });
    assert.strictEqual(qLow.ok, false);
    assert.strictEqual(qLow.code, 'BELOW_MIN_WITHDRAW');

    // Above single cap rejected
    const qHigh = bridge.quoteWithdrawal({ token: 'USDT', amount: '5000', overrideConfig: baseCfg });
    assert.strictEqual(qHigh.ok, false);
    assert.strictEqual(qHigh.code, 'EXCEEDS_SINGLE_CAP');
  });

  await test('4. 2-of-3 EVM Validator EIP-712 quorum produces ascending-sorted verified signatures', async () => {
    const siriusHash = 'A'.repeat(64);
    const quorum = await bridge.signWithdrawalQuorum(
      {
        siriusTxHash: siriusHash,
        token: 'USDT',
        recipient: SAMPLE_BSC_USER,
        amountWei: ethers.parseEther('100').toString(),
        feeWei: ethers.parseEther('1').toString(),
      },
      { overrideConfig: baseCfg }
    );
    assert.strictEqual(quorum.ok, true);
    assert.strictEqual(quorum.quorumCount, 3);
    assert.strictEqual(quorum.threshold, 2);
    // Verify strictly ascending signer order (required by SiriusBridgeVault.sol)
    for (let i = 1; i < quorum.signers.length; i++) {
      assert.ok(
        quorum.signers[i - 1].address.toLowerCase() < quorum.signers[i].address.toLowerCase(),
        'Validator signatures must be strictly sorted ascending'
      );
    }
    // Re-verify each signature against EIP-712 domain
    const typedValue = {
      siriusTxHash: quorum.value.siriusTxHash,
      token: quorum.value.token,
      recipient: quorum.value.recipient,
      amountWei: BigInt(quorum.value.amountWei),
      feeWei: BigInt(quorum.value.feeWei),
      deadline: BigInt(quorum.value.deadline),
    };
    for (let i = 0; i < quorum.signatures.length; i++) {
      const rec = ethers.verifyTypedData(quorum.domain, bridge.WITHDRAW_EIP712_TYPES, typedValue, quorum.signatures[i]);
      assert.strictEqual(rec.toLowerCase(), quorum.signers[i].address.toLowerCase());
    }
  });

  await test('5. Full Sirius burn -> SQLite forward-only state machine -> 2-of-3 EIP-712 self-claim proof', async () => {
    const db = createTempDb();
    const senderAcc = sdk.Account.generateNewAccount(168);
    const fakeSiriusTxHash = 'B1C2D3E4'.repeat(8);
    const usdtId = baseCfg.tokens.USDT.siriusMosaicId;
    const mockSiriusTx = {
      meta: { height: [9590000, 0], hash: fakeSiriusTxHash },
      transaction: {
        type: 16724,
        signer: senderAcc.publicKey,
        recipient: baseCfg.siriusBridgeAddress,
        mosaics: [{ id: usdtId, amount: '250000000' }], // 250 wUSDT
        message: { type: 0, payload: Buffer.from(`BSC:${SAMPLE_BSC_USER}`, 'utf8').toString('hex') },
      },
    };

    // (a) Before 2 confirmations -> CONFIRMING, no proof yet
    const early = await bridge.processSiriusWithdrawalTx(fakeSiriusTxHash, {
      overrideSiriusTx: mockSiriusTx,
      overrideChainHeight: 9590000, // 1 confirmation (< 2)
      overrideConfig: baseCfg,
      customDb: db,
    });
    assert.strictEqual(early.ok, true);
    assert.strictEqual(early.finalConfirmed, false);
    assert.strictEqual(early.transfer.status, 'CONFIRMING');
    assert.strictEqual(early.proof, null);

    // (b) After >=2 confirmations -> BURNED -> QUORUM_SIGNED with self-claimable proof!
    const ready = await bridge.processSiriusWithdrawalTx(fakeSiriusTxHash, {
      overrideSiriusTx: mockSiriusTx,
      overrideChainHeight: 9590005, // 6 confirmations
      overrideConfig: baseCfg,
      customDb: db,
    });
    assert.strictEqual(ready.ok, true);
    assert.strictEqual(ready.finalConfirmed, true);
    assert.strictEqual(ready.transfer.status, 'QUORUM_SIGNED');
    assert.strictEqual(ready.proof.quorumCount, 3);

    // (c) Self-claim proof lookup works cleanly
    const claim = bridge.getWithdrawalClaimProof(fakeSiriusTxHash, db);
    assert.strictEqual(claim.ok, true);
    assert.strictEqual(claim.canSelfClaim, true);
    assert.strictEqual(claim.proof.netPayoutWei, ethers.parseEther('249').toString());

    // (d) Mark COMPLETED and verify backward transition is strictly rejected!
    clobDb.upsertBridgeTransfer(
      {
        transferId: `OUT:${fakeSiriusTxHash}`,
        direction: 'SIRIUS_TO_BSC',
        networkEnv: 'testnet2',
        token: 'USDT',
        amountAtomic: '250000000',
        amountWei: ethers.parseEther('250').toString(),
        feeWei: ethers.parseEther('1').toString(),
        netPayoutWei: ethers.parseEther('249').toString(),
        sourceTxHash: fakeSiriusTxHash,
        destAddress: SAMPLE_BSC_USER,
        destTxHash: '0x' + 'f'.repeat(64),
        status: 'COMPLETED',
      },
      db
    );
    assert.throws(() => {
      clobDb.upsertBridgeTransfer(
        {
          transferId: `OUT:${fakeSiriusTxHash}`,
          direction: 'SIRIUS_TO_BSC',
          networkEnv: 'testnet2',
          token: 'USDT',
          amountAtomic: '250000000',
          amountWei: ethers.parseEther('250').toString(),
          feeWei: ethers.parseEther('1').toString(),
          netPayoutWei: ethers.parseEther('249').toString(),
          sourceTxHash: fakeSiriusTxHash,
          destAddress: SAMPLE_BSC_USER,
          status: 'CONFIRMING',
        },
        db
      );
    }, /Cannot mutate COMPLETED/);
    db.close();
  });

  await test('6. Proof-of-Reserves Watchtower detects 1 micro-unit deficit and halts validator quorum', async () => {
    bridge.setBridgeCircuitBreaker(false);
    const okEval = watchtower.evaluateSolvency({ bscReserveAtomic: 500_000_000n, siriusCirculatingAtomic: 500_000_000n });
    assert.strictEqual(okEval.solvent, true);
    assert.strictEqual(okEval.coveragePct, 100);

    // 1 micro-unit deficit (499.999999 vs 500.000000) MUST flag insolvent!
    const badEval = watchtower.evaluateSolvency({ bscReserveAtomic: 499_999_999n, siriusCirculatingAtomic: 500_000_000n });
    assert.strictEqual(badEval.solvent, false);
    assert.strictEqual(badEval.surplusAtomic, '-1');

    // Simulate deficit via Watchtower and confirm bridgeCircuitBreaker trips immediately
    const db = createTempDb();
    const fakeVaultProvider = {
      call: async () => {
        const iface = new ethers.Interface(bridge.BRIDGE_ABI.vaultAbi);
        // Return 100 USDT reserve while Sirius has 101 USDT supply!
        return iface.encodeFunctionResult('getReserveSnapshot', [
          ethers.parseEther('100'),
          0n,
          ethers.parseEther('100'),
          100_000_000n,
          ethers.parseEther('5000'),
          false,
        ]);
      },
    };
    const report = await watchtower.runReservesAudit({
      overrideConfig: baseCfg,
      overrideBscProvider: fakeVaultProvider,
      overrideSiriusSupply: { USDT: 101_000_000n, BNB: 100_000_000n },
      autoPauseOnDeficit: true,
      customDb: db,
    });
    assert.strictEqual(report.allSolvent, false);
    assert.strictEqual(bridge.getBridgeCircuitBreakerStatus().tripped, true);

    // While circuit breaker is tripped, signWithdrawalQuorum MUST refuse to sign!
    const halted = await bridge.signWithdrawalQuorum(
      {
        siriusTxHash: 'C'.repeat(64),
        token: 'USDT',
        recipient: SAMPLE_BSC_USER,
        amountWei: ethers.parseEther('50').toString(),
        feeWei: ethers.parseEther('1').toString(),
      },
      { overrideConfig: baseCfg }
    );
    assert.strictEqual(halted.ok, false);
    assert.strictEqual(halted.code, 'CIRCUIT_BREAKER_TRIPPED');

    // Reset circuit breaker for clean exit
    bridge.setBridgeCircuitBreaker(false);
    db.close();
  });

  await test('7. Mainnet fail-closed guard blocks bridge & setup_bridge_mosaics creates permanent 6-dec mosaics', () => {
    const fakeMainnetCfg = {
      ...baseCfg,
      isMainnet: true,
      networkEnv: 'mainnet',
      bscChainId: 56,
      siriusNetworkType: 184,
      siriusPrefix: 'X',
      ready: false,
    };
    const blocked = bridge.buildSiriusWithdrawInstruction({
      token: 'USDT',
      amount: '50',
      bscRecipient: SAMPLE_BSC_USER,
      overrideConfig: fakeMainnetCfg,
    });
    assert.strictEqual(blocked.ok, false);
    assert.strictEqual(blocked.code, 'MAINNET_BRIDGE_DISABLED');

    const issuer = sdk.Account.generateNewAccount(184);
    const m = buildPermanentWrappedMosaicTx({
      issuerPublicAccount: issuer.publicAccount,
      networkType: 184,
      label: 'wUSDT',
    });
    assert.ok(/^[0-9A-F]{16}$/.test(m.mosaicIdHex));
    assert.strictEqual(m.defTx.mosaicProperties.divisibility, 6);
    assert.strictEqual(m.defTx.mosaicProperties.supplyMutable, true);
    assert.strictEqual(m.defTx.mosaicProperties.transferable, true);
    assert.strictEqual(
      m.defTx.mosaicProperties.duration,
      undefined,
      'Permanent Catapult mosaic must omit duration (explicit 0 triggers Failure_Mosaic_Invalid_Duration)'
    );
  });

  await test('8. Post-audit hardening: Watchtower fails closed on missing supply (never 0n) & dedups concurrent withdrawals', async () => {
    // Missing/malformed mosaic.supply must return null (NEVER 0n!)
    assert.strictEqual(watchtower.u64DtoToBigInt(undefined), null);
    assert.strictEqual(watchtower.u64DtoToBigInt(null), null);
    assert.strictEqual(watchtower.u64DtoToBigInt('not-a-num'), null);
    assert.strictEqual(await watchtower.fetchSiriusMosaicSupplyAtomic('4430AEFEF7E15D0C', { mosaic: {} }), null);
    assert.strictEqual(await watchtower.fetchSiriusMosaicSupplyAtomic('4430AEFEF7E15D0C', { mosaic: { supply: [1000, 0] } }), 1000n);

    // Concurrent calls for the same siriusTxHash coalesce cleanly and return identical proof
    const db = createTempDb();
    const senderAcc = sdk.Account.generateNewAccount(168);
    const dupHash = 'E1F2A3B4'.repeat(8);
    const mockTx = {
      meta: { height: [9590010, 0], hash: dupHash },
      transaction: {
        type: 16724,
        signer: senderAcc.publicKey,
        recipient: baseCfg.siriusBridgeAddress,
        mosaics: [{ id: baseCfg.tokens.USDT.siriusMosaicId, amount: '50000000' }],
        message: { type: 0, payload: Buffer.from(`BSC:${SAMPLE_BSC_USER}`, 'utf8').toString('hex') },
      },
    };
    const [r1, r2] = await Promise.all([
      bridge.processSiriusWithdrawalTx(dupHash, { overrideSiriusTx: mockTx, overrideChainHeight: 9590020, overrideConfig: baseCfg, customDb: db }),
      bridge.processSiriusWithdrawalTx(dupHash, { overrideSiriusTx: mockTx, overrideChainHeight: 9590020, overrideConfig: baseCfg, customDb: db }),
    ]);
    assert.strictEqual(r1.ok, true);
    assert.strictEqual(r2.ok, true);
    assert.strictEqual(r1.proof.value.deadline, r2.proof.value.deadline);
    db.close();
  });

  await test('9. 1-Server Capped Hot-Float mode: 1-of-1 EIP-712 signer, cold mint-key separation guard & Telegram alerts', async () => {
    const relayer = require('../dashboard/bridge_relayer');
    const alerts = require('../dashboard/bridge_alerts');

    // (a) 1-of-1 single hot signer signs valid EIP-712 proof when threshold=1
    const singleWallet = ethers.Wallet.createRandom();
    const singleCfg = { ...baseCfg, threshold: 1 };
    const q1 = await bridge.signWithdrawalQuorum(
      {
        siriusTxHash: '9'.repeat(64),
        token: 'USDT',
        recipient: SAMPLE_BSC_USER,
        amountWei: ethers.parseEther('50').toString(),
        feeWei: ethers.parseEther('1').toString(),
      },
      {
        overrideWallets: [{ nodeName: 'bridge-signer', address: singleWallet.address, wallet: singleWallet }],
        overrideConfig: singleCfg,
      }
    );
    assert.strictEqual(q1.ok, true);
    assert.strictEqual(q1.quorumCount, 1);
    assert.strictEqual(q1.threshold, 1);
    assert.strictEqual(q1.signers[0].address, singleWallet.address);

    // (b) Mainnet hot-float guard MUST REFUSE if hot-float key === mosaic creator/mint owner!
    const coldOwner = sdk.Account.generateNewAccount(184);
    const hotFloat = sdk.Account.generateNewAccount(184);
    await assert.rejects(
      () => relayer.assertHotFloatNotMosaicOwner('7525381A171D1E44', coldOwner.publicKey, { mosaic: { owner: coldOwner.publicKey } }),
      /SECURITY REFUSAL/
    );
    assert.strictEqual(
      await relayer.assertHotFloatNotMosaicOwner('7525381A171D1E44', hotFloat.publicKey, { mosaic: { owner: coldOwner.publicKey } }),
      true
    );

    // (c) Mainnet defaultDeliverSiriusDeposit succeeds with separate SIRIUS_BRIDGE_HOT_FLOAT_PK & fails closed without it
    const prevHotPk = process.env.SIRIUS_BRIDGE_HOT_FLOAT_PK;
    try {
      delete process.env.SIRIUS_BRIDGE_HOT_FLOAT_PK;
      const mainnetCfg = { ...singleCfg, isMainnet: true, networkEnv: 'mainnet', siriusNetworkType: 184 };
      await assert.rejects(
        () => relayer.defaultDeliverSiriusDeposit({
          cfg: mainnetCfg,
          transfer: { transfer_id: 'IN:56:1', source_tx_hash: '0x' + 'a'.repeat(64), token: 'USDT', amount_atomic: '25000000', dest_address: VALID_MAINNET_SIRIUS },
        }),
        /SIRIUS_BRIDGE_HOT_FLOAT_PK/
      );

      process.env.SIRIUS_BRIDGE_HOT_FLOAT_PK = hotFloat.privateKey;
      const delivered = await relayer.defaultDeliverSiriusDeposit({
        cfg: mainnetCfg,
        transfer: { transfer_id: 'IN:56:1', source_tx_hash: '0x' + 'a'.repeat(64), token: 'USDT', amount_atomic: '25000000', dest_address: VALID_MAINNET_SIRIUS },
        overrideMosaicResp: { mosaic: { owner: coldOwner.publicKey } },
        overrideBroadcastFn: async (acc, dest, mosaicId, amt) => {
          assert.strictEqual(acc.publicKey, hotFloat.publicKey);
          assert.strictEqual(dest, VALID_MAINNET_SIRIUS);
          assert.strictEqual(amt, 25_000_000n);
          return { txHash: 'AB'.repeat(32) };
        },
      });
      assert.strictEqual(delivered.siriusTxHash, 'AB'.repeat(32));
    } finally {
      if (prevHotPk === undefined) delete process.env.SIRIUS_BRIDGE_HOT_FLOAT_PK;
      else process.env.SIRIUS_BRIDGE_HOT_FLOAT_PK = prevHotPk;
    }

    // (d) Optional Telegram alert sends when configured and respects cooldown
    const prevTok = process.env.BRIDGE_TELEGRAM_BOT_TOKEN;
    const prevChat = process.env.BRIDGE_TELEGRAM_CHAT_ID;
    try {
      alerts.resetAlertCooldownsForTests();
      process.env.BRIDGE_TELEGRAM_BOT_TOKEN = 'test-bot-token';
      process.env.BRIDGE_TELEGRAM_CHAT_ID = '123456';
      let calls = 0;
      const mockFetch = async () => { calls++; return { ok: true, status: 200 }; };
      const a1 = await alerts.sendBridgeAlert('Test', 'Hello', { key: 'k1', cooldownMs: 60000, fetchImpl: mockFetch });
      const a2 = await alerts.sendBridgeAlert('Test', 'Hello', { key: 'k1', cooldownMs: 60000, fetchImpl: mockFetch });
      assert.strictEqual(a1.sent, true);
      assert.strictEqual(a2.sent, false);
      assert.strictEqual(a2.reason, 'cooldown');
      assert.strictEqual(calls, 1);
    } finally {
      if (prevTok === undefined) delete process.env.BRIDGE_TELEGRAM_BOT_TOKEN;
      else process.env.BRIDGE_TELEGRAM_BOT_TOKEN = prevTok;
      if (prevChat === undefined) delete process.env.BRIDGE_TELEGRAM_CHAT_ID;
      else process.env.BRIDGE_TELEGRAM_CHAT_ID = prevChat;
    }
  });

  await test('10. Round 4 Audit: saveBridgeSwapRecord rejects unknown status & Watchtower cache invalidates on circuit breaker flip', async () => {
    const db = createTempDb();
    assert.throws(
      () => clobDb.saveBridgeSwapRecord({
        txnHash: '0x' + 'c'.repeat(64),
        swapId: 'swap-bad',
        token: 'USDT',
        amount: '10',
        recipient: VALID_TESTNET_SIRIUS,
        status: 'BOGUS_STATUS',
      }, db),
      /Invalid bridge swap status/
    );

    // Prime Watchtower cache with breaker OFF, then flip breaker ON -> getPublicReservesReport must NOT serve stale breaker=false!
    bridge.setBridgeCircuitBreaker(false, null);
    await watchtower.runReservesAudit({
      overrideConfig: {
        ...bridge.getActiveBridgeConfig(),
        contractsDeployed: false,
        vaultAddress: '',
      },
      autoPauseOnDeficit: false,
      customDb: db,
    });
    const r1 = await watchtower.getPublicReservesReport();
    assert.strictEqual(r1.circuitBreaker.tripped, false);

    bridge.setBridgeCircuitBreaker(true, 'Round 4 test trip');
    try {
      const r2 = await watchtower.getPublicReservesReport();
      assert.strictEqual(r2.circuitBreaker.tripped, true, 'Circuit breaker trip must immediately bypass 30s reserves cache');
    } finally {
      bridge.setBridgeCircuitBreaker(false, null);
      db.close();
    }
  });

  await test('11. Round 5 Red-Team Coin-Theft Guards: dual-mosaic mixing, self-transfer, mainnet fail-closed, atomic CAS & memo spoof', async () => {
    const db = createTempDb();
    const relayer = require('../dashboard/bridge_relayer');
    const l1Client = require('../dashboard/testnet2_client');
    const attackerAcc = sdk.Account.generateNewAccount(168);
    const bridgeAcc = sdk.Account.generateNewAccount(168);
    const cfg = {
      ...baseCfg,
      siriusBridgeAddress: bridgeAcc.address.plain(),
      minSiriusConfirmations: 2,
    };
    const memoHex = Buffer.from(`BSC:${SAMPLE_BSC_USER}`, 'utf8').toString('hex');

    // (a) CRITICAL: Dual-mosaic mixing (10 wUSDT + 0.000001 wBNB in one transfer) MUST be rejected!
    const dualHash = 'D1'.repeat(32);
    const dualRes = await bridge.processSiriusWithdrawalTx(dualHash, {
      overrideConfig: cfg,
      overrideChainHeight: 500,
      overrideSiriusTx: {
        meta: { hash: dualHash, height: [490, 0] },
        transaction: {
          type: 16724,
          signer: attackerAcc.publicKey,
          recipient: bridgeAcc.address.plain(),
          message: { type: 0, payload: memoHex },
          mosaics: [
            { id: cfg.tokens.USDT.siriusMosaicId, amount: '10000000' }, // 10 USDT
            { id: cfg.tokens.BNB.siriusMosaicId, amount: '1' },         // 0.000001 BNB
          ],
        },
      },
      customDb: db,
    });
    assert.strictEqual(dualRes.ok, false);
    assert.strictEqual(dualRes.code, 'MULTIPLE_BRIDGED_MOSAICS', 'Dual-mosaic mixing drain MUST be blocked');

    // (b) Bridge self-transfer MUST be rejected
    const selfHash = 'D2'.repeat(32);
    const selfRes = await bridge.processSiriusWithdrawalTx(selfHash, {
      overrideConfig: cfg,
      overrideChainHeight: 500,
      overrideSiriusTx: {
        meta: { hash: selfHash, height: [490, 0] },
        transaction: {
          type: 16724,
          signer: bridgeAcc.publicKey,
          recipient: bridgeAcc.address.plain(),
          message: { type: 0, payload: memoHex },
          mosaics: [{ id: cfg.tokens.USDT.siriusMosaicId, amount: '20000000' }],
        },
      },
      customDb: db,
    });
    assert.strictEqual(selfRes.ok, false);
    assert.strictEqual(selfRes.code, 'SELF_TRANSFER_REJECTED');

    // (c) Direct signWithdrawalQuorum on Mainnet with ready=false MUST fail closed
    const mainRes = await bridge.signWithdrawalQuorum(
      {
        siriusTxHash: 'D3'.repeat(32),
        token: 'USDT',
        recipient: SAMPLE_BSC_USER,
        amountWei: (20_000_000n * bridge.BSC_TO_SIRIUS_SCALE).toString(),
        feeWei: (1_000_000n * bridge.BSC_TO_SIRIUS_SCALE).toString(),
      },
      { overrideConfig: { ...cfg, isMainnet: true, ready: false } }
    );
    assert.strictEqual(mainRes.ok, false);
    assert.strictEqual(mainRes.code, 'MAINNET_BRIDGE_DISABLED');

    // (d) >6 decimal withdrawal input MUST be rejected instead of silently truncated
    const decRes = bridge.quoteWithdrawal({ token: 'USDT', amount: '10.123456789', overrideConfig: cfg });
    assert.strictEqual(decRes.ok, false);
    assert.strictEqual(decRes.code, 'TOO_MANY_DECIMALS');

    // (e) Atomic SQLite CAS claim: strictly ONE process wins DETECTED -> QUORUM_SIGNED
    const depHash = '0x' + 'e'.repeat(64);
    clobDb.upsertBridgeTransfer({
      transferId: 'IN:97:55',
      direction: 'BSC_TO_SIRIUS',
      networkEnv: 'testnet2',
      token: 'USDT',
      amountAtomic: '25000000',
      amountWei: (25_000_000n * bridge.BSC_TO_SIRIUS_SCALE).toString(),
      feeWei: '0',
      netPayoutWei: (25_000_000n * bridge.BSC_TO_SIRIUS_SCALE).toString(),
      sourceTxHash: depHash,
      destAddress: VALID_TESTNET_SIRIUS,
      status: 'DETECTED',
    }, db);
    const win1 = clobDb.claimBridgeTransferTransition({
      sourceTxHash: depHash,
      allowedFromStatuses: ['DETECTED', 'CONFIRMING'],
      nextStatus: 'QUORUM_SIGNED',
      confirmations: 15,
    }, db);
    const win2 = clobDb.claimBridgeTransferTransition({
      sourceTxHash: depHash,
      allowedFromStatuses: ['DETECTED', 'CONFIRMING'],
      nextStatus: 'QUORUM_SIGNED',
      confirmations: 15,
    }, db);
    assert.strictEqual(win1, true, 'First worker must win atomic claim');
    assert.strictEqual(win2, false, 'Second concurrent worker must NOT double-mint');

    // (f) Crash-recovery memo spoofing: 0-mosaic attacker tx with matching memo MUST be ignored!
    const origFailover = l1Client.withNodeFailover;
    try {
      const realDeliveryAcc = sdk.Account.generateNewAccount(168);
      const fakeTxHash = 'F1'.repeat(32);
      const realTxHash = 'F2'.repeat(32);
      const deliveryMemoHex = Buffer.from('BRIDGE:IN:IN:97:55:0xeeeeeeeeeeee', 'utf8').toString('hex');
      l1Client.withNodeFailover = async () => ({
        data: [
          {
            meta: { hash: fakeTxHash },
            transaction: {
              type: 16724,
              signer: attackerAcc.publicKey, // attacker spoofing memo!
              message: { type: 0, payload: deliveryMemoHex },
              mosaics: [],
            },
          },
          {
            meta: { hash: realTxHash },
            transaction: {
              type: 16724,
              signer: realDeliveryAcc.publicKey,
              message: { type: 0, payload: deliveryMemoHex },
              mosaics: [{ id: cfg.tokens.USDT.siriusMosaicId, amount: '10000000' }], // underpaid!
            },
          },
        ],
      });
      const spoofCheck = await relayer.findExistingSiriusDepositDelivery(VALID_TESTNET_SIRIUS, 'IN:97:55', {
        expectedSenderPubKey: realDeliveryAcc.publicKey,
        expectedMosaicId: cfg.tokens.USDT.siriusMosaicId,
        expectedAmountAtomic: '25000000',
      });
      assert.strictEqual(spoofCheck, null, 'Spoofed attacker or underpaid delivery tx must NEVER mark deposit completed');
    } finally {
      l1Client.withNodeFailover = origFailover;
      db.close();
    }
  });

  await test('16. 1-Server Capped Hot-Float Watchtower circulating-supply math & fail-closed RPC', async () => {
    bridge.setBridgeCircuitBreaker(false);
    const db = createTempDb();
    const iface = new ethers.Interface(bridge.BRIDGE_ABI.vaultAbi);

    const makeMockProvider = (usdtAtomic, bnbAtomic) => ({
      call: async (tx) => {
        const parsed = iface.parseTransaction({ data: tx.data });
        const tokAddr = String(parsed.args[0] || '').toLowerCase();
        const isBnb = tokAddr === ethers.ZeroAddress.toLowerCase();
        const amtAtomic = isBnb ? bnbAtomic : usdtAtomic;
        const amtWei = amtAtomic * bridge.BSC_TO_SIRIUS_SCALE;
        return iface.encodeFunctionResult('getReserveSnapshot', [
          amtWei,
          0n,
          amtWei,
          amtAtomic,
          ethers.parseEther('5000'),
          false,
        ]);
      },
    });

    // (a) Day-1 pre-minted unissued float: totalSupply = 1000 USDT & 2 BNB all sitting in hot-float, 0 in BSC vault
    //     => userCirculating = 0 => 100% Backed, NO false circuit-breaker trip!
    const day1 = await watchtower.runReservesAudit({
      overrideConfig: baseCfg,
      overrideBscProvider: makeMockProvider(0n, 0n),
      overrideSiriusSupply: { USDT: 1_000_000_000n, BNB: 2_000_000n },
      overrideSiriusInventory: { USDT: 1_000_000_000n, BNB: 2_000_000n },
      autoPauseOnDeficit: true,
      customDb: db,
    });
    assert.strictEqual(day1.allSolvent, true);
    assert.strictEqual(day1.assets.USDT.siriusTotalSupplyFloat, 1000);
    assert.strictEqual(day1.assets.USDT.siriusBridgeInventoryFloat, 1000);
    assert.strictEqual(day1.assets.USDT.siriusCirculatingFloat, 0);
    assert.strictEqual(bridge.getBridgeCircuitBreakerStatus().tripped, false);

    // (b) User deposits 100 USDT on BSC; hot-float delivers 100 USDT to user
    //     => totalSupply = 1000, hotFloat = 900, userCirculating = 100, bscReserve = 100 => 100% Backed!
    const afterDep = await watchtower.runReservesAudit({
      overrideConfig: baseCfg,
      overrideBscProvider: makeMockProvider(100_000_000n, 0n),
      overrideSiriusSupply: { USDT: 1_000_000_000n, BNB: 2_000_000n },
      overrideSiriusInventory: { USDT: 900_000_000n, BNB: 2_000_000n },
      autoPauseOnDeficit: true,
      customDb: db,
    });
    assert.strictEqual(afterDep.allSolvent, true);
    assert.strictEqual(afterDep.assets.USDT.siriusCirculatingFloat, 100);
    assert.strictEqual(afterDep.assets.USDT.coveragePct, 100);
    assert.strictEqual(bridge.getBridgeCircuitBreakerStatus().tripped, false);

    // (c) Attacker steals 1 micro-unit (0.000001 USDT) from hot-float (inventory drops to 899.999999)
    //     => userCirculating = 100.000001 > bscReserve 100.000000 => IMMEDIATE DEFICIT_ALERT + breaker trip!
    const stolen = await watchtower.runReservesAudit({
      overrideConfig: baseCfg,
      overrideBscProvider: makeMockProvider(100_000_000n, 0n),
      overrideSiriusSupply: { USDT: 1_000_000_000n, BNB: 2_000_000n },
      overrideSiriusInventory: { USDT: 899_999_999n, BNB: 2_000_000n },
      autoPauseOnDeficit: true,
      customDb: db,
    });
    assert.strictEqual(stolen.allSolvent, false);
    assert.strictEqual(stolen.assets.USDT.status, 'DEFICIT_ALERT');
    assert.strictEqual(stolen.assets.USDT.surplusAtomic, '-1');
    assert.strictEqual(bridge.getBridgeCircuitBreakerStatus().tripped, true);

    // (d) fetchSiriusAccountMosaicBalances: 404 => 0n, valid mosaics => exact BigInt, bad DTO => null
    const zero404 = await watchtower.fetchSiriusAccountMosaicBalances(
      VALID_TESTNET_SIRIUS,
      ['4430AEFEF7E15D0C'],
      { __notFound: true }
    );
    assert.strictEqual(zero404['4430AEFEF7E15D0C'], 0n);

    const parsedBal = await watchtower.fetchSiriusAccountMosaicBalances(
      VALID_TESTNET_SIRIUS,
      ['4430AEFEF7E15D0C', '3CC1D3CE7447B6F9'],
      {
        account: {
          mosaics: [
            { id: '4430AEFEF7E15D0C', amount: [500_000_000, 0] },
            { id: [0x7447b6f9, 0x3cc1d3ce], amount: '1250000' },
          ],
        },
      }
    );
    assert.strictEqual(parsedBal['4430AEFEF7E15D0C'], 500_000_000n);
    assert.strictEqual(parsedBal['3CC1D3CE7447B6F9'], 1_250_000n);

    // u64DtoToBigInt rejects out-of-range 32-bit limbs
    assert.strictEqual(watchtower.u64DtoToBigInt([0x1_0000_0000, 0]), null);
    assert.strictEqual(watchtower.u64DtoToBigInt([0, 0x1_0000_0000]), null);

    bridge.setBridgeCircuitBreaker(false);
    db.close();
  });

  await test('17. Mainnet bridge config rejects placeholder/Testnet mosaics and requires explicit real mosaics', () => {
    const { execFileSync } = require('child_process');
    const runCfgCheck = (extraEnv) => {
      const out = execFileSync(
        process.execPath,
        [
          '-e',
          'const b = require("./dashboard/bsc_bridge_quorum"); const c = b.getActiveBridgeConfig(); console.log(JSON.stringify({ isMainnet: c.isMainnet, ready: c.ready, mainnetMosaicsConfigured: c.mainnetMosaicsConfigured, bscChainId: c.bscChainId }));',
        ],
        {
          cwd: path.resolve(__dirname, '..'),
          env: {
            ...process.env,
            SIRIUS_NETWORK: 'mainnet',
            SIRIUS_NETWORK_TYPE: '184',
            BSC_MAINNET_BRIDGE_ENABLED: 'true',
            BSC_MAINNET_VAULT_ADDRESS: '0x1111111111111111111111111111111111111111',
            BSC_MAINNET_FACTORY_ADDRESS: '0x2222222222222222222222222222222222222222',
            BSC_MAINNET_USDT_CONTRACT: '0x55d398326f99059fF775485246999027B3197955',
            BSC_MAINNET_RPC_URLS: 'https://bsc-dataseed.binance.org,https://bsc-rpc.publicnode.com',
            SIRIUS_MAINNET_BRIDGE_ADDRESS: 'XAEKLE3WB6XJLFW75JGJJ7Y3DVQWCWX775NQNWPP',
            ...extraEnv,
          },
          encoding: 'utf8',
        }
      ).trim();
      return JSON.parse(out.split('\n').pop());
    };

    // Placeholder Mainnet mosaics (default 7525381A171D1E44 / 1E5C5FADEC7B34DD) MUST keep ready=false!
    const withPlaceholders = runCfgCheck({ SIRIUS_USDT_MOSAIC_ID: '', SIRIUS_BNB_MOSAIC_ID: '' });
    assert.strictEqual(withPlaceholders.isMainnet, true);
    assert.strictEqual(withPlaceholders.bscChainId, 56);
    assert.strictEqual(withPlaceholders.mainnetMosaicsConfigured, false);
    assert.strictEqual(withPlaceholders.ready, false);

    // Testnet mosaics explicitly passed on Mainnet MUST STILL keep ready=false!
    const withTestnetMosaics = runCfgCheck({
      SIRIUS_USDT_MOSAIC_ID: '4430AEFEF7E15D0C',
      SIRIUS_BNB_MOSAIC_ID: '3CC1D3CE7447B6F9',
    });
    assert.strictEqual(withTestnetMosaics.mainnetMosaicsConfigured, false);
    assert.strictEqual(withTestnetMosaics.ready, false);

    // Real newly minted 16-hex Mainnet mosaics flip mainnetMosaicsConfigured=true & ready=true!
    const withRealMainnetMosaics = runCfgCheck({
      SIRIUS_USDT_MOSAIC_ID: 'AABBCCDDEEFF0011',
      SIRIUS_BNB_MOSAIC_ID: '1122334455667788',
    });
    assert.strictEqual(withRealMainnetMosaics.mainnetMosaicsConfigured, true);
    assert.strictEqual(withRealMainnetMosaics.ready, true);
  });

  await test('18. Round 7 Audit: Mainnet delivery prefix guard, Solidity fee-ceiling parity & cross-network DB isolation', async () => {
    const relayer = require('../dashboard/bridge_relayer');
    // (a) signWithdrawalQuorum mirrors Solidity 5% / quoted fee ceiling
    const overFee = await bridge.signWithdrawalQuorum(
      {
        siriusTxHash: 'D'.repeat(64),
        token: 'USDT',
        recipient: SAMPLE_BSC_USER,
        amountWei: ethers.parseEther('100').toString(),
        feeWei: ethers.parseEther('10').toString(), // 10% > 5% MAX_FEE_BPS and > 1 USDT quoted fee
      },
      { overrideConfig: baseCfg }
    );
    assert.strictEqual(overFee.ok, false);
    assert.strictEqual(overFee.code, 'FEE_EXCEEDS_CEILING');

    // (b) defaultDeliverSiriusDeposit rejects Testnet V... recipient when configured for Mainnet (184)
    const hotAcc = sdk.Account.generateNewAccount(184);
    const coldOwner = sdk.Account.generateNewAccount(184);
    const prevHotPk = process.env.SIRIUS_BRIDGE_HOT_FLOAT_PK;
    process.env.SIRIUS_BRIDGE_HOT_FLOAT_PK = hotAcc.privateKey;
    try {
      const mainnetCfg = {
        ...baseCfg,
        isMainnet: true,
        networkEnv: 'mainnet',
        bscChainId: 56,
        siriusNetworkType: 184,
        siriusPrefix: 'X',
        ready: true,
      };
      await assert.rejects(
        () =>
          relayer.defaultDeliverSiriusDeposit({
            cfg: mainnetCfg,
            transfer: {
              transfer_id: 'IN:56:999:0xabc',
              source_tx_hash: '0x' + '9'.repeat(64),
              token: 'USDT',
              amount_atomic: '10000000',
              dest_address: VALID_TESTNET_SIRIUS, // Testnet V... address!
            },
            overrideMosaicResp: { mosaic: { owner: coldOwner.publicKey } },
            overrideBroadcastFn: async () => {
              throw new Error('MUST_NOT_BROADCAST');
            },
          }),
        /Invalid Sirius delivery address for mainnet/
      );
    } finally {
      if (prevHotPk === undefined) delete process.env.SIRIUS_BRIDGE_HOT_FLOAT_PK;
      else process.env.SIRIUS_BRIDGE_HOT_FLOAT_PK = prevHotPk;
    }

    // (c) Cross-network SQLite isolation: leftover testnet2 QUORUM_SIGNED rows are never returned for mainnet
    const db = createTempDb();
    clobDb.upsertBridgeTransfer(
      {
        transferId: 'OUT:TESTNET_LEFTOVER',
        direction: 'SIRIUS_TO_BSC',
        networkEnv: 'testnet2',
        token: 'USDT',
        amountAtomic: '50000000',
        amountWei: ethers.parseEther('50').toString(),
        feeWei: ethers.parseEther('1').toString(),
        netPayoutWei: ethers.parseEther('49').toString(),
        sourceTxHash: 'e'.repeat(64),
        destAddress: SAMPLE_BSC_USER,
        status: 'QUORUM_SIGNED',
      },
      db
    );
    const mainnetPending = clobDb.listBridgeTransfersByStatus(
      { direction: 'SIRIUS_TO_BSC', status: 'QUORUM_SIGNED', networkEnv: 'mainnet', limit: 25 },
      db
    );
    assert.strictEqual(mainnetPending.length, 0, 'Mainnet relayer must NEVER pick up leftover testnet2 rows');
    db.close();
  });

  await test('19. Round 8 Audit: Watchtower multi-node 404 cross-check, cold-issuer inventory & pre-launch no-pause', async () => {
    const l1Client = require('../dashboard/testnet2_client');
    const origFetchJson = l1Client.fetchJson;
    const origSelectBest = l1Client.selectBestSiriusNode;
    const origResolveVerified = l1Client.resolveVerifiedSiriusNodes;
    try {
      // Hermetic offline stubs: prevent live Sirius height discovery during Test 19
      const stubUrls = ['https://mock-sirius-1.local', 'https://mock-sirius-2.local'];
      l1Client.selectBestSiriusNode = async () => ({
        bestUrl: stubUrls[0],
        rankedUrls: stubUrls,
        verifiedUrls: stubUrls,
        staleUrls: [],
        heightsByUrl: { [stubUrls[0]]: 9_700_000, [stubUrls[1]]: 9_700_000 },
        maxHeight: 9_700_000,
        verifiedFresh: true,
        freshnessReason: 'OK',
      });
      l1Client.resolveVerifiedSiriusNodes = () => ({
        ok: true,
        urls: stubUrls,
        maxHeight: 9_700_000,
        reason: 'OK',
      });

      // (a) Node #1 returns stale 404, Node #2 returns real hot-float balance -> MUST use Node #2 balance (never 0n!)
      let calls = 0;
      l1Client.fetchJson = async (url) => {
        calls += 1;
        if (calls === 1) {
          const err = new Error('HTTP 404 for ' + url);
          err.status = 404;
          throw err;
        }
        return {
          account: {
            mosaics: [{ id: '4430AEFEF7E15D0C', amount: '900000000' }],
          },
        };
      };
      const recovered = await watchtower.fetchSiriusAccountMosaicBalances(
        VALID_TESTNET_SIRIUS,
        ['4430AEFEF7E15D0C']
      );
      assert.strictEqual(recovered['4430AEFEF7E15D0C'], 900_000_000n, 'Must cross-check 404 on second Sirius node');

      // (b) Node #1 returns 404, other nodes throw 503 network error -> MUST fail closed (null, never 0n!)
      let calls2 = 0;
      l1Client.fetchJson = async (url) => {
        calls2 += 1;
        if (calls2 === 1) {
          const err = new Error('HTTP 404 for ' + url);
          err.status = 404;
          throw err;
        }
        const err = new Error('HTTP 503 for ' + url);
        err.status = 503;
        throw err;
      };
      const failClosed = await watchtower.fetchSiriusAccountMosaicBalances(
        VALID_TESTNET_SIRIUS,
        ['4430AEFEF7E15D0C']
      );
      assert.strictEqual(failClosed, null, 'Mixed 404 + 503 must fail closed (null), never assume 0n inventory');

      // (c) All nodes agree on 404 -> cleanly returns 0n
      l1Client.fetchJson = async (url) => {
        const err = new Error('HTTP 404 for ' + url);
        err.status = 404;
        throw err;
      };
      const all404 = await watchtower.fetchSiriusAccountMosaicBalances(
        VALID_TESTNET_SIRIUS,
        ['4430AEFEF7E15D0C']
      );
      assert.strictEqual(all404['4430AEFEF7E15D0C'], 0n, 'Unanimous 404 across all nodes must resolve to 0n');
    } finally {
      l1Client.fetchJson = origFetchJson;
      l1Client.selectBestSiriusNode = origSelectBest;
      l1Client.resolveVerifiedSiriusNodes = origResolveVerified;
    }

    // (d) getBridgeInventoryAddresses includes optional siriusInventoryAddresses (cold issuer) and deduplicates
    const coldAddr = sdk.Account.generateNewAccount(168).address.plain();
    const invAddrs = watchtower.getBridgeInventoryAddresses({
      siriusBridgeAddress: VALID_TESTNET_SIRIUS,
      siriusHotFloatAddress: VALID_TESTNET_SIRIUS,
      siriusInventoryAddresses: [VALID_TESTNET_SIRIUS, coldAddr],
    });
    assert.strictEqual(invAddrs.length, 2);
    assert.ok(invAddrs.includes(coldAddr));
  });

  await test('21. P0-3 Governance Watchtower Alerts (Timelock + Vault events) & Tightened Quorum Fee Parity', async () => {
    const db = createTempDb();
    const vaultAddr = '0x1111111111111111111111111111111111111111';
    const timelockAddr = '0x2222222222222222222222222222222222222222';
    const guardianAddr = '0x3333333333333333333333333333333333333333';

    const vaultIface = new ethers.Interface([
      'event Paused(address account)',
      'event ValidatorSetUpdated(address[] validators, uint256 threshold)',
      'event TokenConfigured(address indexed token, bool enabled, uint256 minDepositWei, uint256 maxSingleWithdrawWei, uint256 maxDailyWithdrawWei, uint256 maxTotalDepositWei, uint256 minFeeWei, uint16 feeBps)',
      'event EmergencyCapsLowered(address indexed token, uint256 maxSingleWithdrawWei, uint256 maxDailyWithdrawWei, uint256 maxTotalDepositWei)',
      'event EmergencyTokenDisabled(address indexed token)',
      'event EmergencyValidatorRemoved(address indexed validator)',
    ]);
    const tlIface = new ethers.Interface([
      'event CallScheduled(bytes32 indexed id, uint256 indexed index, address target, uint256 value, bytes data, bytes32 predecessor, uint256 delay)',
      'event CallExecuted(bytes32 indexed id, uint256 indexed index, address target, uint256 value, bytes data)',
      'event Cancelled(bytes32 indexed id)',
    ]);

    const encodeLog = (iface, name, args, address, blockNumber, txHash, index) => {
      const encoded = iface.encodeEventLog(iface.getEvent(name), args);
      return { address, topics: encoded.topics, data: encoded.data, blockNumber, transactionHash: txHash, index };
    };

    const opId = ethers.id('OP_TEST_1');
    const vaultLogs = [
      encodeLog(vaultIface, 'Paused', [guardianAddr], vaultAddr, 500, '0x' + '11'.repeat(32), 0),
      encodeLog(vaultIface, 'ValidatorSetUpdated', [[vaultAddr, timelockAddr, guardianAddr], 2], vaultAddr, 501, '0x' + '22'.repeat(32), 1),
      encodeLog(vaultIface, 'TokenConfigured', [ethers.ZeroAddress, true, 10000000000000000n, 250000000000000000n, 1000000000000000000n, 5000000000000000000n, 2000000000000000n, 15], vaultAddr, 502, '0x' + '33'.repeat(32), 2),
      encodeLog(vaultIface, 'EmergencyCapsLowered', [ethers.ZeroAddress, 100000000000000000n, 500000000000000000n, 3000000000000000000n], vaultAddr, 502, '0x' + '34'.repeat(32), 3),
      encodeLog(vaultIface, 'EmergencyTokenDisabled', [ethers.ZeroAddress], vaultAddr, 502, '0x' + '35'.repeat(32), 4),
      encodeLog(vaultIface, 'EmergencyValidatorRemoved', [guardianAddr], vaultAddr, 502, '0x' + '36'.repeat(32), 5),
    ];
    const tlLogs = [
      encodeLog(tlIface, 'CallScheduled', [opId, 0n, vaultAddr, 0n, '0x12345678', ethers.ZeroHash, 172800n], timelockAddr, 503, '0x' + '44'.repeat(32), 0),
      encodeLog(tlIface, 'CallExecuted', [opId, 0n, vaultAddr, 0n, '0x12345678'], timelockAddr, 504, '0x' + '55'.repeat(32), 1),
      encodeLog(tlIface, 'Cancelled', [opId], timelockAddr, 505, '0x' + '66'.repeat(32), 2),
    ];

    const mockProvider = {
      async getBlockNumber() { return 510; },
      async getLogs(filter) {
        if (filter.address.toLowerCase() === vaultAddr.toLowerCase()) return vaultLogs;
        if (filter.address.toLowerCase() === timelockAddr.toLowerCase()) return tlLogs;
        return [];
      },
    };

    const sentAlerts = [];
    const govCfg = { ...baseCfg, vaultAddress: vaultAddr, timelockAddress: timelockAddr };
    const r1 = await watchtower.pollGovernanceEvents({
      overrideConfig: govCfg,
      overrideBscProvider: mockProvider,
      customDb: db,
      alertFn: async (title, body, opts) => {
        sentAlerts.push({ title, body, opts });
        return { ok: true, sent: true };
      },
    });
    assert.strictEqual(r1.ok, true);
    assert.strictEqual(r1.alerts.length, 9);
    assert.strictEqual(sentAlerts.length, 9);
    const eventNames = r1.alerts.map((a) => a.event);
    for (const expected of [
      'Paused',
      'ValidatorSetUpdated',
      'TokenConfigured',
      'EmergencyCapsLowered',
      'EmergencyTokenDisabled',
      'EmergencyValidatorRemoved',
      'CallScheduled',
      'CallExecuted',
      'Cancelled',
    ]) {
      assert.ok(eventNames.includes(expected), `Missing governance alert for ${expected}`);
    }

    // Valid abiVersion-4 bscTestnet.json with timelockAddress MUST be loaded cleanly by getActiveBridgeConfig()
    const liveCfg = bridge.getActiveBridgeConfig();
    assert.ok(/^0x[0-9a-fA-F]{40}$/.test(liveCfg.vaultAddress), 'abiVersion-4 bscTestnet.json vaultAddress must be loaded');
    assert.ok(/^0x[0-9a-fA-F]{40}$/.test(liveCfg.timelockAddress), 'abiVersion-4 bscTestnet.json timelockAddress must be loaded');
    assert.strictEqual(liveCfg.contractsDeployed, true, 'abiVersion-4 bscTestnet.json must report contractsDeployed=true');
    assert.strictEqual(liveCfg.ready, true, 'abiVersion-4 bscTestnet.json must report ready=true');

    // Second poll at same latestBlock MUST NOT duplicate alerts (cursor persisted at 510)
    const r2 = await watchtower.pollGovernanceEvents({
      overrideConfig: govCfg,
      overrideBscProvider: mockProvider,
      customDb: db,
      alertFn: async () => { throw new Error('Should not fire duplicate alerts'); },
    });
    assert.strictEqual(r2.ok, true);
    assert.strictEqual(r2.alerts.length, 0);
    db.close();

    // Tightened quorum fee check parity:
    // (a) fee > quote ($2 on $100 USDT where quote=$1 and 5%=$5) MUST be rejected
    const badFeeQ = await bridge.signWithdrawalQuorum(
      {
        siriusTxHash: 'A'.repeat(64),
        token: 'USDT',
        recipient: SAMPLE_BSC_USER,
        amountWei: ethers.parseEther('100').toString(),
        feeWei: ethers.parseEther('2').toString(),
      },
      { overrideConfig: baseCfg }
    );
    assert.strictEqual(badFeeQ.ok, false);
    assert.strictEqual(badFeeQ.code, 'FEE_EXCEEDS_CEILING');

    // (b) Small withdrawal where minFee > 5% (0.02 BNB: 5%=0.001, minFee=0.002) MUST pass at fee == quote
    const smallFeeQ = await bridge.signWithdrawalQuorum(
      {
        siriusTxHash: 'B'.repeat(64),
        token: 'BNB',
        recipient: SAMPLE_BSC_USER,
        amountWei: ethers.parseEther('0.02').toString(),
        feeWei: ethers.parseEther('0.002').toString(),
      },
      { overrideConfig: baseCfg }
    );
    assert.strictEqual(smallFeeQ.ok, true);
  });

  await test('22. Item 4a/4c/4f: Mainnet BRIDGE_MODE=single_host_capped boot guard, forbidden offline keys & zero-key external watchtower', async () => {
    const extWt = require('../scripts/external_watchtower');
    const mainnetCfg = { ...baseCfg, isMainnet: true, networkEnv: 'mainnet', siriusNetworkType: 184 };

    // Refuses Mainnet boot without BRIDGE_MODE=single_host_capped
    assert.throws(
      () => bridge.assertMainnetSingleHostCappedBoot(mainnetCfg, {}),
      /BRIDGE_MODE must be explicitly set to "single_host_capped"/
    );

    // Refuses Mainnet boot if any required cap is missing
    assert.throws(
      () => bridge.assertMainnetSingleHostCappedBoot(mainnetCfg, { BRIDGE_MODE: 'single_host_capped' }),
      /requires explicit positive caps/
    );

    // Refuses Mainnet boot if admin, unpauser, or guardian PK is present in env
    const validCapsEnv = {
      BRIDGE_MODE: 'single_host_capped',
      BSC_MAINNET_BRIDGE_ENABLED: 'true',
      BSC_MAINNET_BNB_MAX_SINGLE: '0.25',
      BSC_MAINNET_USDT_MAX_SINGLE: '100',
      BSC_MAINNET_BNB_MAX_DAILY: '1',
      BSC_MAINNET_USDT_MAX_DAILY: '500',
      BSC_MAINNET_BNB_MAX_TOTAL_DEPOSIT: '5',
      BSC_MAINNET_USDT_MAX_TOTAL_DEPOSIT: '2500',
      SIRIUS_MAINNET_BNB_HOT_FLOAT_LIMIT: '2',
      SIRIUS_MAINNET_USDT_HOT_FLOAT_LIMIT: '1000',
      BSC_SIGNER_ENDPOINTS: 'http://bsc-signer-1:7001,http://bsc-signer-2:7002,http://bsc-signer-3:7003',
    };
    assert.throws(
      () => bridge.assertMainnetSingleHostCappedBoot(mainnetCfg, { ...validCapsEnv, BSC_MAINNET_USDT_MAX_SINGLE: '' }),
      /requires explicit positive caps.*BSC_MAINNET_USDT_MAX_SINGLE/
    );
    assert.throws(
      () => bridge.assertMainnetSingleHostCappedBoot(mainnetCfg, { ...validCapsEnv, BSC_MAINNET_USDT_MAX_SINGLE: '600' }),
      /BSC_MAINNET_USDT_MAX_SINGLE cannot exceed BSC_MAINNET_USDT_MAX_DAILY/
    );
    for (const badKey of ['BSC_BRIDGE_ADMIN_PK', 'BSC_BRIDGE_UNPAUSER_PK', 'BSC_BRIDGE_GUARDIAN_PK']) {
      assert.throws(
        () => bridge.assertMainnetSingleHostCappedBoot(mainnetCfg, { ...validCapsEnv, [badKey]: '0x' + '11'.repeat(32) }),
        /Forbidden offline key env var/
      );
    }

    // Succeeds when BRIDGE_MODE=single_host_capped + all caps set + no offline keys; returns loud warning
    const okBoot = bridge.assertMainnetSingleHostCappedBoot(mainnetCfg, validCapsEnv);
    assert.strictEqual(okBoot.ok, true);
    assert.strictEqual(okBoot.mode, 'single_host_capped');
    assert.match(okBoot.warning, /ALL VALIDATOR SIGNING KEYS RESIDE ON ONE HOST/);

    // External watchtower refuses to run if any *_PK env var is set
    assert.throws(() => extWt.assertZeroKeys({ BSC_BRIDGE_GUARDIAN_PK: '0x1234' }), /must hold ZERO private keys/);
    assert.doesNotThrow(() => extWt.assertZeroKeys({ BRIDGE_TELEGRAM_BOT_TOKEN: 'tok', SIRIUS_NETWORK: 'mainnet' }));

    // Item C: dead-man's-switch heartbeat rejects non-HTTPS & pings HTTPS cleanly; --test-alert calls alertFn
    await assert.rejects(() => extWt.pingDeadMansSwitch('http://insecure.example/ping'), /must use https:\/\//);
    let pingedUrl = '';
    const hb = await extWt.pingDeadMansSwitch('https://hc-ping.com/test-uuid', async (u) => {
      pingedUrl = u;
      return { ok: true, status: 200 };
    });
    assert.strictEqual(hb.ok, true);
    assert.strictEqual(pingedUrl, 'https://hc-ping.com/test-uuid');

    let testAlertTitle = '';
    const ta = await extWt.sendTestAlert({
      cfg: mainnetCfg,
      alertFn: async (title) => {
        testAlertTitle = title;
        return { ok: true, sent: true };
      },
    });
    assert.strictEqual(ta.sent, true);
    assert.match(testAlertTitle, /TEST ALERT/);

    // Surplus backing (e.g. forced BNB via selfdestruct or donated ERC-20) must be treated as solvent (no false alarm)
    const surplusEval = watchtower.evaluateSolvency({
      bscReserveAtomic: 2_000_000n, // 1.0 honest + 1.0 forced surplus
      siriusCirculatingAtomic: 1_000_000n,
    });
    assert.strictEqual(surplusEval.solvent, true);
    assert.strictEqual(surplusEval.surplusAtomic, '1000000');
  });

  await test('23. Hunt2 Batch 1: C-1 pre-broadcast retry & cursor non-freeze, H-3/H-2 >200-row SQL sum, H-3 persisted breaker, M-6 strict normalizeKey', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sirius-hunt2-b1-'));
    const db = clobDb.getDb(path.join(tmpDir, 'bridge_b1.sqlite'));
    const relayer = require('../dashboard/bridge_relayer');
    const clobApi = require('../dashboard/clob_api');
    const SAMPLE_SIRIUS_TESTNET_ADDR = 'V' + 'A'.repeat(39);

    // (a) Pass 1 H-3 / Pass 2 H-2: Exact BigInt SQL sum handles > 200 transfers and isolates networkEnv
    for (let i = 0; i < 225; i++) {
      clobDb.upsertBridgeTransfer(
        {
          transferId: `IN_T_${i}`,
          direction: 'BSC_TO_SIRIUS',
          networkEnv: 'testnet2',
          token: 'BNB',
          amountAtomic: '1000000', // 1.0 BNB each -> 225.0 BNB total
          amountWei: '1000000000000000000',
          sourceTxHash: `0x${String(i).padStart(64, 'a')}`,
          sourceBlock: 100 + i,
          confirmations: 20,
          sourceAddress: SAMPLE_BSC_USER,
          destAddress: SAMPLE_SIRIUS_TESTNET_ADDR,
          destTxHash: `S${String(i).padStart(63, 'b')}`,
          status: 'COMPLETED',
        },
        db
      );
    }
    // Add 10 mainnet rows that MUST NOT pollute testnet2 sum
    for (let i = 0; i < 10; i++) {
      clobDb.upsertBridgeTransfer(
        {
          transferId: `IN_M_${i}`,
          direction: 'BSC_TO_SIRIUS',
          networkEnv: 'mainnet',
          token: 'BNB',
          amountAtomic: '5000000',
          amountWei: '5000000000000000000',
          sourceTxHash: `0x${String(i).padStart(64, 'c')}`,
          sourceBlock: 200 + i,
          confirmations: 20,
          sourceAddress: SAMPLE_BSC_USER,
          destAddress: SAMPLE_SIRIUS_TESTNET_ADDR,
          destTxHash: `M${String(i).padStart(63, 'd')}`,
          status: 'COMPLETED',
        },
        db
      );
    }
    const netTestnet = clobDb.getBridgeNetOutstandingAtomic({ token: 'BNB', networkEnv: 'testnet2' }, db);
    const netMainnet = clobDb.getBridgeNetOutstandingAtomic({ token: 'BNB', networkEnv: 'mainnet' }, db);
    assert.strictEqual(netTestnet, 225_000_000n, 'Must sum all 225 rows beyond the old 200-row pagination cap');
    assert.strictEqual(netMainnet, 50_000_000n, 'Mainnet sum must be isolated from testnet2 rows');

    // (b) Pass 2 C-1: releaseBridgeTransferClaim reverts QUORUM_SIGNED -> CONFIRMING when dest_tx_hash IS NULL,
    //     and refuses to revert once COMPLETED / dest_tx_hash IS NOT NULL
    const stuckTx = '0x' + 'ee'.repeat(32);
    clobDb.upsertBridgeTransfer(
      {
        transferId: 'STUCK_1',
        direction: 'BSC_TO_SIRIUS',
        networkEnv: 'testnet2',
        token: 'BNB',
        amountAtomic: '500000',
        amountWei: '500000000000000000',
        sourceTxHash: stuckTx,
        sourceBlock: 500,
        confirmations: 20,
        sourceAddress: SAMPLE_BSC_USER,
        destAddress: SAMPLE_SIRIUS_TESTNET_ADDR,
        status: 'CONFIRMING',
      },
      db
    );
    assert.strictEqual(
      clobDb.claimBridgeTransferTransition(
        { sourceTxHash: stuckTx, allowedFromStatuses: ['CONFIRMING'], nextStatus: 'QUORUM_SIGNED' },
        db
      ),
      true
    );
    assert.strictEqual(clobDb.releaseBridgeTransferClaim({ sourceTxHash: stuckTx, revertToStatus: 'CONFIRMING' }, db), true);
    assert.strictEqual(clobDb.getBridgeTransferBySourceTx(stuckTx, db).status, 'CONFIRMING');

    // (c) Pass 2 H-3: bridgeCircuitBreaker persists in SQLite across simulated restarts
    bridge.setBridgeCircuitBreaker(true, 'Test deficit persistence', { networkEnv: 'testnet2', customDb: db });
    const reloaded = bridge.loadBridgeCircuitBreakerState('testnet2', db);
    assert.strictEqual(reloaded.tripped, true);
    assert.strictEqual(reloaded.reason, 'Test deficit persistence');
    // Reset cleanly so subsequent tests aren't tripped
    bridge.setBridgeCircuitBreaker(false, null, { networkEnv: 'testnet2', customDb: db });
    assert.strictEqual(bridge.loadBridgeCircuitBreakerState('testnet2', db).tripped, false);

    // (d) Pass 1 M-6: normalizeKey rejects arbitrary 40-char garbage and accepts valid 64-hex & Sirius Base32 addresses
    assert.throws(() => clobApi.normalizeKey('z'.repeat(40)), /Invalid public key or address/);
    assert.throws(() => clobApi.normalizeKey('1234567890'.repeat(4)), /Invalid public key or address/);
    assert.strictEqual(clobApi.normalizeKey('a'.repeat(64)), 'a'.repeat(64));
    assert.strictEqual(
      clobApi.normalizeKey(SAMPLE_SIRIUS_TESTNET_ADDR).toUpperCase(),
      SAMPLE_SIRIUS_TESTNET_ADDR.toUpperCase()
    );

    db.close();
  });

  await test('24. Hunt2 Batch 2: Testnet ready requires contractsDeployed, production deterministic key block, strict fatFinger & lock-key rejection', async () => {
    const clobApi = require('../dashboard/clob_api');
    const bftL1 = require('../dashboard/bft_l1_services');

    // (a) Pass 1 H-2: Testnet ready MUST be false when contractsDeployed is false
    const liveCfg = bridge.getActiveBridgeConfig();
    if (!liveCfg.contractsDeployed) {
      assert.strictEqual(liveCfg.ready, false, 'Testnet ready must be false when vault/factory are not deployed');
    }

    // (b) Pass 2 M-4: Deterministic test validator keys blocked when NODE_ENV=production unless explicitly allowed
    const prevNodeEnv = process.env.NODE_ENV;
    const prevAllow = process.env.ALLOW_DETERMINISTIC_TEST_VALIDATORS;
    try {
      process.env.NODE_ENV = 'production';
      delete process.env.ALLOW_DETERMINISTIC_TEST_VALIDATORS;
      assert.throws(
        () => bridge.getEvmValidatorWallets(null, { ...baseCfg, isMainnet: false, bscChainId: 97 }),
        /FAIL-CLOSED IN PRODUCTION/
      );
      process.env.ALLOW_DETERMINISTIC_TEST_VALIDATORS = 'true';
      const allowed = bridge.getEvmValidatorWallets(null, { ...baseCfg, isMainnet: false, bscChainId: 97 });
      assert.strictEqual(allowed.length, 3);
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prevNodeEnv;
      if (prevAllow === undefined) delete process.env.ALLOW_DETERMINISTIC_TEST_VALIDATORS; else process.env.ALLOW_DETERMINISTIC_TEST_VALIDATORS = prevAllow;
    }

    // (c) Pass 1 M-7: checkFatFingerDeviation picks stricter (larger worse-side deviation) of markPrice vs l1MidPrice
    const ff = bftL1.checkFatFingerDeviation({
      pair: 'xpx_usdt',
      side: 'BUY',
      limitPrice: 0.00013, // +60.6% above markPrice (0.00008094) vs +23.2% above l1MidPrice (0.0001055)
      bftOracle: { markPrice: 0.00008094, l1MidPrice: 0.0001055 },
    });
    assert.strictEqual(ff.severity, 'block', 'Diverging l1MidPrice must not mask >50% deviation from external markPrice');
    assert.strictEqual(ff.referenceLabel, '2-of-3 BFT Fair Price');

    // (d) Pass 1 M-4 / M-5 / L-4: Server guards present for UNSUPPORTED_PAIR, FAT_FINGER_BLOCKED, and circuit-breaker gate
    const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'dashboard', 'server.js'), 'utf8');
    assert.ok(serverSrc.includes("code: 'UNSUPPORTED_PAIR'"), 'Quote endpoint must reject unknown pairs');
    assert.ok(serverSrc.includes("code: 'FAT_FINGER_BLOCKED'"), 'Quote endpoint must block fat-finger severity=block');
    assert.ok(serverSrc.includes("pathname === '/api/bridge/circuit-breaker'"), 'Admin bridge circuit-breaker route must exist');
    assert.ok(serverSrc.includes('assertAdminNotTestMultisigOnMainnet'), 'Mainnet boot must invoke assertAdminNotTestMultisigOnMainnet');
    // Verify malformed key throws in normalizeKey (no global mutex aliasing)
    assert.throws(() => clobApi.normalizeKey('not-a-valid-key'), /Invalid public key or address/);
  });

  await test('25. Secret *_FILE loading reads Docker RAM secrets without env plaintext and throws clear ENOENT/EACCES errors', async () => {
    const relayer = require('../dashboard/bridge_relayer');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sirius-secret-file-test-'));
    const relayerFile = path.join(tmpDir, 'bsc_bridge_relayer_pk');
    const hotFloatFile = path.join(tmpDir, 'sirius_bridge_hot_float_pk');
    const unreadableFile = path.join(tmpDir, 'unreadable_pk');
    const fakeRelayerPk = '0x' + '11'.repeat(32);
    const fakeHotFloatPk = '22'.repeat(32);
    fs.writeFileSync(relayerFile, `${fakeRelayerPk}\n`, { mode: 0o600 });
    fs.writeFileSync(hotFloatFile, `${fakeHotFloatPk}\n`, { mode: 0o600 });
    fs.writeFileSync(unreadableFile, `${fakeRelayerPk}\n`, { mode: 0o000 });

    const prevRelayerFile = process.env.BSC_BRIDGE_RELAYER_PK_FILE;
    const prevRelayer = process.env.BSC_BRIDGE_RELAYER_PK;
    const prevHotFile = process.env.SIRIUS_BRIDGE_HOT_FLOAT_PK_FILE;
    const prevHot = process.env.SIRIUS_BRIDGE_HOT_FLOAT_PK;
    try {
      delete process.env.BSC_BRIDGE_RELAYER_PK;
      delete process.env.SIRIUS_BRIDGE_HOT_FLOAT_PK;
      process.env.BSC_BRIDGE_RELAYER_PK_FILE = relayerFile;
      process.env.SIRIUS_BRIDGE_HOT_FLOAT_PK_FILE = hotFloatFile;

      assert.strictEqual(bridge.readSecretEnv('BSC_BRIDGE_RELAYER_PK'), fakeRelayerPk);
      assert.strictEqual(bridge.readSecretEnv('SIRIUS_BRIDGE_HOT_FLOAT_PK'), fakeHotFloatPk);
      assert.strictEqual(relayer.getRelayerStatus().hasBscRelayerKey, true);

      // Missing *_FILE MUST throw clear ENOENT error naming the file (never silently fall back)
      const missingPath = path.join(tmpDir, 'does_not_exist');
      process.env.BSC_BRIDGE_RELAYER_PK = '0x' + '99'.repeat(32);
      process.env.BSC_BRIDGE_RELAYER_PK_FILE = missingPath;
      assert.throws(
        () => bridge.readSecretEnv('BSC_BRIDGE_RELAYER_PK'),
        (err) => err.message.includes(missingPath) && err.message.includes('not found') && err.message.includes('ENOENT')
      );

      // Permission-denied *_FILE MUST throw clear EACCES error naming the file (skip only if running as root uid 0)
      if (typeof process.getuid === 'function' && process.getuid() !== 0) {
        process.env.BSC_BRIDGE_RELAYER_PK_FILE = unreadableFile;
        assert.throws(
          () => bridge.readSecretEnv('BSC_BRIDGE_RELAYER_PK'),
          (err) => err.message.includes(unreadableFile) && err.message.includes('Permission denied') && /EACCES|EPERM/.test(err.message)
        );
      }
    } finally {
      try { fs.chmodSync(unreadableFile, 0o600); } catch (_) {}
      if (prevRelayerFile === undefined) delete process.env.BSC_BRIDGE_RELAYER_PK_FILE;
      else process.env.BSC_BRIDGE_RELAYER_PK_FILE = prevRelayerFile;
      if (prevRelayer === undefined) delete process.env.BSC_BRIDGE_RELAYER_PK;
      else process.env.BSC_BRIDGE_RELAYER_PK = prevRelayer;
      if (prevHotFile === undefined) delete process.env.SIRIUS_BRIDGE_HOT_FLOAT_PK_FILE;
      else process.env.SIRIUS_BRIDGE_HOT_FLOAT_PK_FILE = prevHotFile;
      if (prevHot === undefined) delete process.env.SIRIUS_BRIDGE_HOT_FLOAT_PK;
      else process.env.SIRIUS_BRIDGE_HOT_FLOAT_PK = prevHot;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await test('26. Watchtower alerts on ANY unmatched BSC Withdrawn release & Relayer enforces BSC finalized block tag', async () => {
    const relayer = require('../dashboard/bridge_relayer');
    // 26a. BSC finalized block tag clamping in bridge_relayer
    assert.strictEqual(
      await relayer.resolveSafeFinalizedBscBlock({ getBlock: async () => ({ number: 950 }) }, 1000, 20),
      950,
      'Must clamp to finalized block when finalized < tip - minConf'
    );
    assert.strictEqual(
      await relayer.resolveSafeFinalizedBscBlock({ getBlock: async () => ({ number: 995 }) }, 1000, 20),
      981,
      'Must clamp to tip - minConf + 1 when finalized > tip - minConf'
    );
    assert.strictEqual(
      await relayer.resolveSafeFinalizedBscBlock({ getBlock: async () => { throw new Error('unsupported tag'); } }, 1000, 20),
      981,
      'Must fall back gracefully when RPC does not support finalized tag'
    );

    // 26b. Watchtower unmatched BSC withdrawal alert
    const iface = new ethers.Interface([
      'event Withdrawn(bytes32 indexed siriusTxHash, address indexed token, address indexed recipient, uint256 amountWei, uint256 feeWei, uint256 netPayoutWei, address relayer)',
    ]);
    const validBurnHash = '0x' + 'AA'.repeat(32);
    const forgedBurnHash = '0x' + 'FF'.repeat(32);
    const recipient = '0x1111111111111111111111111111111111111111';
    const relayerAddr = '0x2222222222222222222222222222222222222222';
    const vaultAddr = '0x3333333333333333333333333333333333333333';

    const makeLog = (siriusHash, bscTx, blk) => {
      const enc = iface.encodeEventLog('Withdrawn', [
        siriusHash,
        ethers.ZeroAddress,
        recipient,
        ethers.parseEther('0.01'),
        ethers.parseEther('0.001'),
        ethers.parseEther('0.009'),
        relayerAddr,
      ]);
      return {
        address: vaultAddr,
        blockNumber: blk,
        transactionHash: bscTx,
        topics: enc.topics,
        data: enc.data,
      };
    };

    const allLogs = [
      makeLog(validBurnHash, '0x' + '11'.repeat(32), 4998),
      makeLog(forgedBurnHash, '0x' + '22'.repeat(32), 4999),
    ];
    const mockProvider = {
      getBlockNumber: async () => 5000,
      getLogs: async ({ fromBlock, toBlock }) =>
        allLogs.filter((l) => l.blockNumber >= fromBlock && l.blockNumber <= toBlock),
    };

    const alerts = [];
    const customDb = clobDb.getDb(path.join(os.tmpdir(), `wt_unmatched_${Date.now()}.sqlite`));
    try {
      const res = await watchtower.auditRecentBscWithdrawalsAgainstSirius({
        overrideConfig: {
          networkEnv: 'testnet2',
          vaultAddress: vaultAddr,
          bscChainId: 97,
          siriusBridgeAddress: 'VAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        },
        overrideBscProvider: mockProvider,
        overrideSiriusCheckFn: async (hash) => {
          if (hash === 'AA'.repeat(32)) return { exists: true, reason: 'CONFIRMED_ON_SIRIUS' };
          return { exists: false, reason: 'NOT_FOUND_ON_SIRIUS' };
        },
        alertFn: async (title, body) => { alerts.push({ title, body }); },
        customDb,
      });

      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.checked, 2);
      assert.strictEqual(res.unmatched.length, 1);
      assert.strictEqual(res.unmatched[0].siriusTxHash, 'FF'.repeat(32));
      assert.strictEqual(alerts.length, 1);
      assert.ok(alerts[0].title.includes('UNMATCHED BSC WITHDRAWAL'));
    } finally {
      customDb.close();
    }
  });

  await test('27. Watchtower defaultVerifySiriusBurnExists catches inflated-amount, wrong-recipient & self-transfer withdrawals over real HTTP', async () => {
    const http = require('http');
    const sdk = require('tsjs-xpx-chain-sdk');
    const bridgeAcc = sdk.Account.generateNewAccount(168, 1);
    const honestAcc = sdk.Account.generateNewAccount(168, 1);
    const bridgeAddr = bridgeAcc.address.plain();
    const bnbMosaic = '3CC1D3CE7447B6F9';
    const recipient = '0xC2be0F77ff7688437e276Ab52F91d830185E5B83';
    const attacker = '0x000000000000000000000000000000000000dEaD';

    const mkTx = (hash, signerPub, amountAtomic, memoAddr) => ({
      meta: { height: [1000, 0], hash },
      transaction: {
        type: 16724,
        version: ((168 << 24) | 3) >>> 0,
        signer: signerPub,
        recipient: Buffer.from(sdk.RawAddress.stringToAddress(bridgeAddr)).toString('hex').toUpperCase(),
        mosaics: [{ id: [Number(BigInt('0x' + bnbMosaic) & 0xffffffffn), Number((BigInt('0x' + bnbMosaic) >> 32n) & 0xffffffffn)], amount: [amountAtomic, 0] }],
        message: { type: 0, payload: Buffer.from(`BSC:${memoAddr}`, 'utf8').toString('hex') },
      },
    });

    const honestHash = 'B1'.repeat(32);
    const selfHash = 'B2'.repeat(32);
    const nemesisMs = Number(sdk.Deadline.timestampNemesisBlock || 1459468800) * 1000;
    const freshRelBig = BigInt(Math.max(1000, Date.now() - nemesisMs - 15_000));
    const freshRelU64 = [Number(freshRelBig & 0xffffffffn), Number((freshRelBig >> 32n) & 0xffffffffn)];
    const srv = http.createServer((req, res) => {
      if (req.url === '/chain/height') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ height: [1000, 0] }));
        return;
      }
      if (req.url === '/block/1') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          meta: { generationHash: '56D112C98F7A7E34D1AEDC4BD01BC06CA2276DD546A93E36690B785E82439CA9' },
          block: { height: [1, 0], version: ((168 << 24) | 3) >>> 0, timestamp: [0, 0] },
        }));
        return;
      }
      if (req.url === '/block/1000') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          meta: { hash: 'AA'.repeat(32) },
          block: { height: [1000, 0], version: ((168 << 24) | 3) >>> 0, timestamp: freshRelU64 },
        }));
        return;
      }
      if (req.url === `/transactions/confirmed/${honestHash}`) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(mkTx(honestHash, honestAcc.publicKey, 100_000, recipient))); // 0.10 BNB
        return;
      }
      if (req.url === `/transactions/confirmed/${selfHash}`) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(mkTx(selfHash, bridgeAcc.publicKey, 100_000, attacker)));
        return;
      }
      res.writeHead(404); res.end();
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const prevNodes = process.env.SIRIUS_MAINNET_NODE_URL;
    process.env.SIRIUS_MAINNET_NODE_URL = `http://127.0.0.1:${srv.address().port}`;
    const l1ClientLocal = require('../dashboard/testnet2_client');
    l1ClientLocal.resetNodeHeightCacheForTests();
    const t27Db = createTempDb();
    const testCfg = {
      isMainnet: true, // forces use of SIRIUS_MAINNET_NODE_URL inside verified freshness selection!
      siriusNetworkType: 168,
      siriusBridgeAddress: bridgeAddr,
      tokens: { BNB: { bscTokenAddress: ethers.ZeroAddress, siriusMosaicId: bnbMosaic } },
      customDb: t27Db,
    };
    try {
      // Exact match -> exists: true
      const ok = await watchtower.defaultVerifySiriusBurnExists(honestHash, testCfg, {
        token: ethers.ZeroAddress,
        recipient,
        amountWei: (100_000n * 1_000_000_000_000n).toString(),
      });
      assert.strictEqual(ok.exists, true);

      // Inflated BSC payout (burned 0.10 BNB on Sirius, withdrew 10 BNB on BSC!) -> exists: false AMOUNT_MISMATCH
      const inflated = await watchtower.defaultVerifySiriusBurnExists(honestHash, testCfg, {
        token: ethers.ZeroAddress,
        recipient,
        amountWei: (10_000_000n * 1_000_000_000_000n).toString(),
      });
      assert.strictEqual(inflated.exists, false);
      assert.ok(inflated.reason.includes('AMOUNT_MISMATCH'));

      // Wrong recipient on BSC -> exists: false MEMO_RECIPIENT_MISMATCH
      const wrongRecip = await watchtower.defaultVerifySiriusBurnExists(honestHash, testCfg, {
        token: ethers.ZeroAddress,
        recipient: attacker,
        amountWei: (100_000n * 1_000_000_000_000n).toString(),
      });
      assert.strictEqual(wrongRecip.exists, false);
      assert.ok(wrongRecip.reason.includes('MEMO_RECIPIENT_MISMATCH'));

      // Bridge self-transfer -> exists: false SELF_TRANSFER_DETECTED
      const selfRes = await watchtower.defaultVerifySiriusBurnExists(selfHash, testCfg, {
        token: ethers.ZeroAddress,
        recipient: attacker,
        amountWei: (100_000n * 1_000_000_000_000n).toString(),
      });
      assert.strictEqual(selfRes.exists, false);
      assert.ok(selfRes.reason.includes('SELF_TRANSFER_DETECTED'));
    } finally {
      if (prevNodes === undefined) delete process.env.SIRIUS_MAINNET_NODE_URL;
      else process.env.SIRIUS_MAINNET_NODE_URL = prevNodes;
      l1ClientLocal.resetNodeHeightCacheForTests();
      try { t27Db.close(); } catch (_) {}
      await new Promise((r) => srv.close(r));
    }
  });

  await test('28. Hunt #3 H-1: multi-Deposited BSC tx indexes & settles ALL deposits (plus live SQLite UNIQUE migration)', async () => {
    const Database = require('better-sqlite3');
    const relayer = require('../dashboard/bridge_relayer');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sirius-h1-multidep-'));
    const dbPath = path.join(tmpDir, 'legacy_bridge.db');
    try {
      // 26a. Create a legacy DB with the old UNIQUE(source_tx_hash) constraint and 1 existing row
      const legacyDb = new Database(dbPath);
      legacyDb.exec(`
        CREATE TABLE bridge_transfers (
          transfer_id TEXT PRIMARY KEY,
          direction TEXT NOT NULL CHECK(direction IN ('BSC_TO_SIRIUS', 'SIRIUS_TO_BSC')),
          network_env TEXT NOT NULL,
          token TEXT NOT NULL,
          amount_atomic TEXT NOT NULL,
          amount_wei TEXT NOT NULL,
          fee_wei TEXT NOT NULL DEFAULT '0',
          net_payout_wei TEXT NOT NULL,
          source_tx_hash TEXT UNIQUE NOT NULL,
          source_block INTEGER,
          confirmations INTEGER NOT NULL DEFAULT 0,
          source_address TEXT,
          dest_address TEXT NOT NULL,
          sirius_burn_tx_hash TEXT,
          dest_tx_hash TEXT,
          proof_json TEXT,
          status TEXT NOT NULL,
          error_message TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        INSERT INTO bridge_transfers VALUES (
          'IN:97:1', 'BSC_TO_SIRIUS', 'testnet2', 'BNB', '10000', '10000000000000000', '0', '10000000000000000',
          '0x${'11'.repeat(32)}', 100, 25, '${SAMPLE_BSC_USER}', '${VALID_TESTNET_SIRIUS}',
          NULL, '${'AA'.repeat(32)}', NULL, 'COMPLETED', NULL, 1000, 1000
        );
      `);
      legacyDb.close();

      // Re-open via clobDb.getDb -> must migrate cleanly without losing IN:97:1
      const migratedDb = clobDb.getDb(dbPath);
      const preserved = clobDb.getBridgeTransferById('IN:97:1', migratedDb);
      assert.ok(preserved && preserved.status === 'COMPLETED', 'Legacy row must be preserved across migration');

      // 26b. Single BSC tx with TWO Deposited logs (depositId 101 = 0.02 BNB, depositId 102 = 0.03 BNB)
      const iface = new ethers.Interface(bridge.BRIDGE_ABI.vaultAbi);
      const multiTxHash = '0x' + '99'.repeat(32);
      const log1 = iface.encodeEventLog('Deposited', [
        101n,
        ethers.ZeroAddress,
        SAMPLE_BSC_USER,
        ethers.parseEther('0.02'),
        20_000n,
        VALID_TESTNET_SIRIUS,
      ]);
      const log2 = iface.encodeEventLog('Deposited', [
        102n,
        ethers.ZeroAddress,
        SAMPLE_BSC_USER,
        ethers.parseEther('0.03'),
        30_000n,
        VALID_TESTNET_SIRIUS,
      ]);
      const mockReceipt = {
        status: 1,
        blockNumber: 500,
        logs: [
          { address: baseCfg.vaultAddress, topics: log1.topics, data: log1.data },
          { address: baseCfg.vaultAddress, topics: log2.topics, data: log2.data },
        ],
      };
      const mockProvider = {
        getBlockNumber: async () => 550,
        getTransactionReceipt: async (h) => (h.toLowerCase() === multiTxHash ? mockReceipt : null),
        getLogs: async () => [
          { address: baseCfg.vaultAddress, transactionHash: multiTxHash, blockNumber: 500, topics: log1.topics, data: log1.data },
          { address: baseCfg.vaultAddress, transactionHash: multiTxHash, blockNumber: 500, topics: log2.topics, data: log2.data },
        ],
        call: async () => '0x',
      };
      mockProvider.provider = mockProvider;

      const vRes = await bridge.verifyAndIndexBscVaultDeposit(multiTxHash, {
        overrideProvider: mockProvider,
        overrideConfig: baseCfg,
        customDb: migratedDb,
      });
      assert.strictEqual(vRes.ok, true);
      assert.strictEqual(vRes.transfers.length, 2, `Expected 2 indexed deposits, got ${vRes.transfers.length}`);

      const vaultShort = bridge.formatVaultShortTag(baseCfg.vaultAddress);
      const id101 = `IN:97:${vaultShort}:101`;
      const id102 = `IN:97:${vaultShort}:102`;
      const rows = clobDb.listBridgeTransfersBySourceTx(multiTxHash, migratedDb);
      assert.strictEqual(rows.length, 2, 'SQLite must store BOTH Deposited events from the same BSC txHash');
      assert.strictEqual(rows[0].transfer_id, id101);
      assert.strictEqual(rows[0].amount_atomic, '20000');
      assert.strictEqual(rows[1].transfer_id, id102);
      assert.strictEqual(rows[1].amount_atomic, '30000');

      // 26c. Relayer scanAndSettleBscDeposits must settle BOTH deposits (settled === 2)
      const deliveredIds = [];
      let txSeq = 0;
      const relRes = await relayer.scanAndSettleBscDeposits({
        overrideConfig: baseCfg,
        overrideProvider: mockProvider,
        customDb: migratedDb,
        overrideFindExistingDeliveryFn: async () => null,
        overrideDeliverSiriusFn: async ({ transfer }) => {
          deliveredIds.push(transfer.transfer_id);
          txSeq += 1;
          return { siriusTxHash: (txSeq === 1 ? 'C1' : 'C2').repeat(32) };
        },
      });
      assert.strictEqual(relRes.settled, 2, `Expected relayer to settle BOTH deposits, got ${relRes.settled}`);
      assert.deepStrictEqual(deliveredIds.sort(), [id101, id102]);
      assert.strictEqual(clobDb.getBridgeTransferById(id101, migratedDb).status, 'COMPLETED');
      assert.strictEqual(clobDb.getBridgeTransferById(id102, migratedDb).status, 'COMPLETED');
      migratedDb.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await test('29. RC-1 Vault Redeploy & Meta Guard: vault-scoped IDs + legacy migration + refusal until archive + depositId=1 credited exactly once', async () => {
    const relayer = require('../dashboard/bridge_relayer');
    const l1Client = require('../dashboard/testnet2_client');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sirius-rc1-vault-redeploy-'));
    const dbPath = path.join(tmpDir, 'redeploy.db');
    const vaultA = '0x1111111111111111111111111111111111111111';
    const vaultB = '0x2222222222222222222222222222222222222222';
    const cfgA = { ...baseCfg, vaultAddress: vaultA };
    const cfgB = { ...baseCfg, vaultAddress: vaultB };
    const db = clobDb.getDb(dbPath);
    try {
      // 29a. Seed a legacy unscoped row IN:97:1 (COMPLETED) + test fail-closed refusal on non-terminal legacy rows!
      clobDb.upsertBridgeTransfer(
        {
          transferId: 'IN:97:1',
          direction: 'BSC_TO_SIRIUS',
          networkEnv: 'testnet2',
          token: 'BNB',
          amountAtomic: '10000',
          amountWei: ethers.parseEther('0.01').toString(),
          feeWei: '0',
          netPayoutWei: ethers.parseEther('0.01').toString(),
          sourceTxHash: '0x' + 'aa'.repeat(32),
          sourceBlock: 100,
          confirmations: 30,
          sourceAddress: SAMPLE_BSC_USER,
          destAddress: VALID_TESTNET_SIRIUS,
          destTxHash: 'AA'.repeat(32),
          status: 'COMPLETED',
        },
        db
      );

      // Non-terminal legacy rows (CONFIRMING & QUORUM_SIGNED) MUST refuse migration (fail-closed)
      // so an in-flight Sirius delivery memo is never mismatched against a rewritten transfer_id!
      clobDb.upsertBridgeTransfer(
        {
          transferId: 'IN:97:2',
          direction: 'BSC_TO_SIRIUS',
          networkEnv: 'testnet2',
          token: 'BNB',
          amountAtomic: '10000',
          amountWei: ethers.parseEther('0.01').toString(),
          feeWei: '0',
          netPayoutWei: ethers.parseEther('0.01').toString(),
          sourceTxHash: '0x' + 'a2'.repeat(32),
          sourceBlock: 101,
          confirmations: 25,
          sourceAddress: SAMPLE_BSC_USER,
          destAddress: VALID_TESTNET_SIRIUS,
          status: 'CONFIRMING',
        },
        db
      );
      assert.throws(
        () => clobDb.assertBridgeVaultMatchesMeta({ networkEnv: 'testnet2', bscChainId: 97, vaultAddress: vaultA }, db),
        /FAIL-CLOSED: Cannot migrate legacy deposit transfer_id\(s\) while non-terminal BSC_TO_SIRIUS row\(s\) exist: IN:97:2\(CONFIRMING\)/,
        'Legacy CONFIRMING row must refuse migration fail-closed'
      );
      // bridge_meta must remain untouched after failed migration
      assert.strictEqual(clobDb.getBridgeMeta('active_vault_address:testnet2', db), null);

      // Advance IN:97:2 to QUORUM_SIGNED -> STILL must refuse migration fail-closed!
      clobDb.upsertBridgeTransfer(
        {
          transferId: 'IN:97:2',
          direction: 'BSC_TO_SIRIUS',
          networkEnv: 'testnet2',
          token: 'BNB',
          amountAtomic: '10000',
          amountWei: ethers.parseEther('0.01').toString(),
          feeWei: '0',
          netPayoutWei: ethers.parseEther('0.01').toString(),
          sourceTxHash: '0x' + 'a2'.repeat(32),
          sourceBlock: 101,
          confirmations: 25,
          sourceAddress: SAMPLE_BSC_USER,
          destAddress: VALID_TESTNET_SIRIUS,
          status: 'QUORUM_SIGNED',
        },
        db
      );
      assert.throws(
        () => clobDb.assertBridgeVaultMatchesMeta({ networkEnv: 'testnet2', bscChainId: 97, vaultAddress: vaultA }, db),
        /FAIL-CLOSED: Cannot migrate legacy deposit transfer_id\(s\) while non-terminal BSC_TO_SIRIUS row\(s\) exist: IN:97:2\(QUORUM_SIGNED\)/,
        'Legacy QUORUM_SIGNED row must refuse migration fail-closed'
      );
      assert.strictEqual(clobDb.getBridgeMeta('active_vault_address:testnet2', db), null);

      // Once IN:97:2 finishes (COMPLETED), migration & bridge_meta init succeed cleanly!
      clobDb.upsertBridgeTransfer(
        {
          transferId: 'IN:97:2',
          direction: 'BSC_TO_SIRIUS',
          networkEnv: 'testnet2',
          token: 'BNB',
          amountAtomic: '10000',
          amountWei: ethers.parseEther('0.01').toString(),
          feeWei: '0',
          netPayoutWei: ethers.parseEther('0.01').toString(),
          sourceTxHash: '0x' + 'a2'.repeat(32),
          sourceBlock: 101,
          confirmations: 25,
          sourceAddress: SAMPLE_BSC_USER,
          destAddress: VALID_TESTNET_SIRIUS,
          destTxHash: 'A2'.repeat(32),
          status: 'COMPLETED',
        },
        db
      );

      // First boot with Vault A initializes bridge_meta and migrates IN:97:1 & IN:97:2 -> IN:97:11111111:{1,2}
      const initRes = clobDb.assertBridgeVaultMatchesMeta(
        { networkEnv: 'testnet2', bscChainId: 97, vaultAddress: vaultA },
        db
      );
      assert.strictEqual(initRes.ok, true);
      assert.strictEqual(initRes.migratedCount, 2);
      assert.strictEqual(clobDb.getBridgeTransferById('IN:97:1', db), undefined);
      assert.strictEqual(clobDb.getBridgeTransferById('IN:97:2', db), undefined);
      assert.strictEqual(clobDb.getBridgeTransferById('IN:97:11111111:1', db).status, 'COMPLETED');
      assert.strictEqual(clobDb.getBridgeTransferById('IN:97:11111111:2', db).status, 'COMPLETED');

      // 29b. Redeploy to Vault B WITHOUT running archive step -> MUST REFUSE TO START!
      assert.throws(
        () => clobDb.assertBridgeVaultMatchesMeta({ networkEnv: 'testnet2', bscChainId: 97, vaultAddress: vaultB }, db),
        /FAIL-CLOSED: Configured BSC Vault .* differs from stored bridge_meta vault/
      );

      // 29c. Run explicit archive-and-switch step -> succeeds, archives Vault A, activates Vault B
      const archRes = clobDb.archiveAndSwitchBridgeVault(
        { networkEnv: 'testnet2', bscChainId: 97, newVaultAddress: vaultB },
        db
      );
      assert.strictEqual(archRes.ok, true);
      assert.strictEqual(archRes.previousVault, vaultA);
      assert.strictEqual(archRes.activeVault, vaultB);
      const afterArch = clobDb.assertBridgeVaultMatchesMeta(
        { networkEnv: 'testnet2', bscChainId: 97, vaultAddress: vaultB },
        db
      );
      assert.strictEqual(afterArch.ok, true);

      // 29d. Vault B emits depositId = 1 (restarted counter!) -> MUST get ID IN:97:22222222:1 and credit EXACTLY ONCE!
      const iface = new ethers.Interface(bridge.BRIDGE_ABI.vaultAbi);
      const txHashB1 = '0x' + 'bb'.repeat(32);
      const logB1 = iface.encodeEventLog('Deposited', [
        1n,
        ethers.ZeroAddress,
        SAMPLE_BSC_USER,
        ethers.parseEther('0.05'),
        50_000n,
        VALID_TESTNET_SIRIUS,
      ]);
      const mockProviderB = {
        getBlockNumber: async () => 900,
        getBlock: async () => ({ number: 880 }),
        getTransactionReceipt: async (h) =>
          h.toLowerCase() === txHashB1
            ? { status: 1, blockNumber: 850, logs: [{ address: vaultB, topics: logB1.topics, data: logB1.data }] }
            : null,
        getLogs: async () => [
          {
            address: vaultB,
            transactionHash: txHashB1,
            blockNumber: 850,
            blockHash: '0x' + 'cc'.repeat(32),
            transactionIndex: 0,
            index: 0,
            removed: false,
            topics: logB1.topics,
            data: logB1.data,
          },
        ],
        call: async () => '0x',
      };
      mockProviderB.provider = mockProviderB;

      let deliverCalls = 0;
      const deliveredMemos = [];
      const tick1 = await relayer.scanAndSettleBscDeposits({
        overrideConfig: cfgB,
        overrideProvider: mockProviderB,
        customDb: db,
        overrideFindExistingDeliveryFn: async () => null,
        overrideDeliverSiriusFn: async ({ transfer }) => {
          deliverCalls += 1;
          deliveredMemos.push(`BRIDGE:IN:${transfer.transfer_id}:${transfer.source_tx_hash.slice(0, 14)}`);
          return { siriusTxHash: 'B1'.repeat(32) };
        },
      });
      assert.strictEqual(tick1.settled, 1, 'Vault B depositId=1 must be settled once');
      assert.strictEqual(deliverCalls, 1);
      assert.strictEqual(deliveredMemos[0], `BRIDGE:IN:IN:97:22222222:1:${txHashB1.slice(0, 14)}`);
      assert.strictEqual(clobDb.getBridgeTransferById('IN:97:22222222:1', db).status, 'COMPLETED');
      assert.strictEqual(clobDb.getBridgeTransferById('IN:97:11111111:1', db).status, 'COMPLETED');

      // Second tick on the same block / tx MUST NOT double-credit Vault B depositId=1!
      const tick2 = await relayer.scanAndSettleBscDeposits({
        overrideConfig: cfgB,
        overrideProvider: mockProviderB,
        customDb: db,
        overrideFindExistingDeliveryFn: async () => null,
        overrideDeliverSiriusFn: async () => {
          deliverCalls += 1;
          return { siriusTxHash: 'B2'.repeat(32) };
        },
      });
      assert.strictEqual(tick2.settled, 0, 'Vault B depositId=1 must NOT double-credit on repeat scan');
      assert.strictEqual(deliverCalls, 1);

      // 29e. Verify findExistingSiriusDepositDelivery exact boundary:
      // Vault A's memo (11111111:1) and Vault B's depositId=10 (22222222:10) MUST NOT match 22222222:1!
      const origFailover = l1Client.withNodeFailover;
      try {
        l1Client.withNodeFailover = async () => [
          {
            meta: { hash: 'FA'.repeat(32) },
            transaction: {
              type: 16724,
              signer: '11'.repeat(32),
              message: { payload: Buffer.from('BRIDGE:IN:IN:97:11111111:1:0xaaaaaaaaaaaa', 'utf8').toString('hex') },
              mosaics: [],
            },
          },
          {
            meta: { hash: 'FB'.repeat(32) },
            transaction: {
              type: 16724,
              signer: '11'.repeat(32),
              message: { payload: Buffer.from('BRIDGE:IN:IN:97:22222222:10:0xbbbbbbbbbbbb', 'utf8').toString('hex') },
              mosaics: [],
            },
          },
        ];
        const noMatch = await relayer.findExistingSiriusDepositDelivery(VALID_TESTNET_SIRIUS, 'IN:97:22222222:1');
        assert.strictEqual(noMatch, null, 'Vault A memo and depositId=10 memo must NOT false-match Vault B depositId=1');
      } finally {
        l1Client.withNodeFailover = origFailover;
      }
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await test('30. rc-1.1 B-1: expired QUORUM_SIGNED re-signs cleanly via relayer tick & /api/bridge/withdraw/verify; COMPLETED is never re-signed', async () => {
    const http = require('http');
    const { spawn } = require('child_process');
    const relayer = require('../dashboard/bridge_relayer');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sirius-rc11-b1-'));
    const dbPath = path.join(tmpDir, 'rc11.db');
    const db = clobDb.getDb(dbPath);

    try {
      const cfg = {
        ...baseCfg,
        networkEnv: 'testnet2',
        contractsDeployed: true,
        vaultAddress: '0x1602f94cB0e3A989F2C6e3bAd99c2C85b21860f3',
        minSiriusConfirmations: 2,
      };
      const senderAcc = sdk.Account.generateNewAccount(168);
      const usdtId = cfg.tokens.USDT.siriusMosaicId;
      const nowSec = Math.floor(Date.now() / 1000);

      const makeBurnTx = (hash, height = 9590000) => ({
        meta: { height: [height, 0], hash },
        transaction: {
          type: 16724,
          signer: senderAcc.publicKey,
          recipient: cfg.siriusBridgeAddress,
          mosaics: [{ id: usdtId, amount: '10000000' }], // 10 wUSDT
          message: { type: 0, payload: Buffer.from(`BSC:${SAMPLE_BSC_USER}`, 'utf8').toString('hex') },
        },
      });

      // Helper to age a stored QUORUM_SIGNED/COMPLETED row's proof_json deadline into the past (simulating TTL expiry)
      const expireStoredProof = (transferId, expiredTs) => {
        const row = clobDb.getBridgeTransferById(transferId, db);
        const p = JSON.parse(row.proof_json);
        p.value.deadline = String(expiredTs);
        db.prepare('UPDATE bridge_transfers SET proof_json = ? WHERE transfer_id = ?').run(JSON.stringify(p), transferId);
      };

      // (a) Relayer tick (scanSiriusBurnWithdrawals) re-signs an expired QUORUM_SIGNED row
      const hashA = 'AA57F33B'.repeat(8);
      const txA = makeBurnTx(hashA, 9590000);
      const expiredDeadlineA = nowSec - 120;
      const initialA = await bridge.processSiriusWithdrawalTx(hashA, {
        overrideSiriusTx: txA,
        overrideChainHeight: 9590005, // 6 confirmations
        overrideConfig: cfg,
        overrideDeadlineSec: nowSec + 1800,
        customDb: db,
      });
      assert.strictEqual(initialA.ok, true, `Initial sign A failed: ${JSON.stringify(initialA)}`);
      assert.strictEqual(initialA.transfer.status, 'QUORUM_SIGNED');
      expireStoredProof(`OUT:${hashA}`, expiredDeadlineA);
      assert.strictEqual(Number(JSON.parse(clobDb.getBridgeTransferById(`OUT:${hashA}`, db).proof_json).value.deadline), expiredDeadlineA);

      // Next relayer tick with higher chain height must NOT throw QUORUM_SIGNED -> BURNED!
      const freshDeadlineA = nowSec + 3600;
      const tickRes = await relayer.scanSiriusBurnWithdrawals({
        overrideConfig: cfg,
        overrideIncomingTxs: [txA],
        overrideChainHeight: 9590020, // 21 confirmations
        overrideDeadlineSec: freshDeadlineA,
        customDb: db,
      });
      assert.strictEqual(tickRes.signed, 1, 'Relayer tick must re-sign expired QUORUM_SIGNED row');
      const afterA = clobDb.getBridgeTransferById(`OUT:${hashA}`, db);
      assert.strictEqual(afterA.status, 'QUORUM_SIGNED', 'Status must remain QUORUM_SIGNED');
      assert.strictEqual(afterA.confirmations, 21, 'Confirmations must refresh to latest height');
      const proofAfterA = JSON.parse(afterA.proof_json);
      assert.strictEqual(Number(proofAfterA.value.deadline), freshDeadlineA, 'proof_json must be replaced with fresh deadline');
      assert.ok(Array.isArray(proofAfterA.signatures) && proofAfterA.signatures.length >= 2);
      assert.notStrictEqual(
        JSON.stringify(proofAfterA.signatures),
        JSON.stringify(initialA.proof.signatures),
        'Re-signed signatures must reflect the new deadline'
      );

      // Also verify a lagging Sirius RPC (< minSiriusConfirmations) never regresses QUORUM_SIGNED -> CONFIRMING
      const lagRes = await bridge.processSiriusWithdrawalTx(hashA, {
        overrideSiriusTx: txA,
        overrideChainHeight: 9590000, // 1 confirmation (< 2)
        overrideConfig: cfg,
        customDb: db,
      });
      assert.strictEqual(lagRes.ok, true);
      assert.strictEqual(clobDb.getBridgeTransferById(`OUT:${hashA}`, db).status, 'QUORUM_SIGNED');

      // (c) COMPLETED row is NEVER re-signed (both with expired proof_json AND with proof_json = null)
      const hashC1 = 'CC11DD22'.repeat(8);
      const txC1 = makeBurnTx(hashC1, 9590000);
      const initC1 = await bridge.processSiriusWithdrawalTx(hashC1, {
        overrideSiriusTx: txC1,
        overrideChainHeight: 9590005,
        overrideConfig: cfg,
        overrideDeadlineSec: nowSec + 1800,
        customDb: db,
      });
      assert.strictEqual(initC1.ok, true);
      const expiredDeadlineC1 = nowSec - 600;
      expireStoredProof(`OUT:${hashC1}`, expiredDeadlineC1);
      clobDb.upsertBridgeTransfer(
        {
          transferId: `OUT:${hashC1}`,
          direction: 'SIRIUS_TO_BSC',
          networkEnv: 'testnet2',
          token: 'USDT',
          amountAtomic: '10000000',
          amountWei: ethers.parseEther('10').toString(),
          feeWei: ethers.parseEther('1').toString(),
          netPayoutWei: ethers.parseEther('9').toString(),
          sourceTxHash: hashC1,
          destAddress: SAMPLE_BSC_USER,
          destTxHash: '0x' + 'ee'.repeat(32),
          status: 'COMPLETED',
        },
        db
      );

      let signCalls = 0;
      const spyWallets = [
        {
          address: ethers.Wallet.createRandom().address,
          signTypedData: async () => {
            signCalls += 1;
            throw new Error('MUST NEVER SIGN COMPLETED ROW');
          },
        },
      ];
      const c1Res = await bridge.processSiriusWithdrawalTx(hashC1, {
        overrideSiriusTx: txC1,
        overrideChainHeight: 9590050,
        overrideWallets: spyWallets,
        overrideConfig: cfg,
        customDb: db,
      });
      assert.strictEqual(c1Res.ok, true);
      assert.strictEqual(c1Res.idempotent, true);
      assert.strictEqual(c1Res.transfer.status, 'COMPLETED');
      assert.strictEqual(signCalls, 0, 'COMPLETED row with expired proof must NEVER invoke signers');
      assert.strictEqual(
        Number(JSON.parse(clobDb.getBridgeTransferById(`OUT:${hashC1}`, db).proof_json).value.deadline),
        expiredDeadlineC1,
        'COMPLETED row proof_json must remain untouched'
      );

      // COMPLETED row with proof_json = NULL must also never be re-signed
      const hashC2 = 'CC33DD44'.repeat(8);
      clobDb.upsertBridgeTransfer(
        {
          transferId: `OUT:${hashC2}`,
          direction: 'SIRIUS_TO_BSC',
          networkEnv: 'testnet2',
          token: 'USDT',
          amountAtomic: '10000000',
          amountWei: ethers.parseEther('10').toString(),
          feeWei: ethers.parseEther('1').toString(),
          netPayoutWei: ethers.parseEther('9').toString(),
          sourceTxHash: hashC2,
          destAddress: SAMPLE_BSC_USER,
          destTxHash: '0x' + 'ef'.repeat(32),
          status: 'COMPLETED',
        },
        db
      );
      const c2Res = await bridge.processSiriusWithdrawalTx(hashC2, {
        overrideSiriusTx: makeBurnTx(hashC2, 9590000),
        overrideChainHeight: 9590050,
        overrideWallets: spyWallets,
        overrideConfig: cfg,
        customDb: db,
      });
      assert.strictEqual(c2Res.ok, true);
      assert.strictEqual(c2Res.idempotent, true);
      assert.strictEqual(c2Res.transfer.status, 'COMPLETED');
      assert.strictEqual(signCalls, 0, 'COMPLETED row with null proof_json must NEVER invoke signers');

      // (b) Real HTTP POST /api/bridge/withdraw/verify against spawned dashboard/server.js
      const hashB = 'BB66EE77'.repeat(8);
      const txB = makeBurnTx(hashB, 9590000);
      const expiredDeadlineB = nowSec - 180;
      const initB = await bridge.processSiriusWithdrawalTx(hashB, {
        overrideSiriusTx: txB,
        overrideChainHeight: 9590005, // 6 confirmations
        overrideConfig: cfg,
        overrideDeadlineSec: nowSec + 1800,
        customDb: db,
      });
      assert.strictEqual(initB.ok, true);
      assert.strictEqual(initB.transfer.status, 'QUORUM_SIGNED');
      expireStoredProof(`OUT:${hashB}`, expiredDeadlineB);
      assert.strictEqual(Number(JSON.parse(clobDb.getBridgeTransferById(`OUT:${hashB}`, db).proof_json).value.deadline), expiredDeadlineB);
      db.close();

      // Spin up local mock Sirius Catapult HTTP node serving hashB + chain height
      const mockCatapult = http.createServer((req, res) => {
        if (req.url === `/transactions/confirmed/${hashB}`) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(txB));
          return;
        }
        if (req.url === '/chain/height') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ height: [9590030, 0] })); // 31 confirmations
          return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'ResourceNotFound' }));
      });
      await new Promise((resolve) => mockCatapult.listen(0, '127.0.0.1', resolve));
      const mockSiriusPort = mockCatapult.address().port;

      const gwPort = 15994;
      const w1 = ethers.Wallet.createRandom();
      const w2 = ethers.Wallet.createRandom();
      const w3 = ethers.Wallet.createRandom();
      const gwProc = spawn(process.execPath, [path.join(__dirname, '../dashboard/server.js')], {
        env: {
          ...process.env,
          PORT: String(gwPort),
          HOST: '127.0.0.1',
          SIRIUS_NETWORK: 'testnet2',
          CLOB_DB_FILE: dbPath,
          SIRIUS_NODE_URL: `http://127.0.0.1:${mockSiriusPort}`,
          SIRIUS_FALLBACK_NODE_URLS: `http://127.0.0.1:${mockSiriusPort}`,
          BSC_TESTNET_VAULT_ADDRESS: cfg.vaultAddress,
          BSC_BRIDGE_VALIDATOR_1_PK: w1.privateKey,
          BSC_BRIDGE_VALIDATOR_2_PK: w2.privateKey,
          BSC_BRIDGE_VALIDATOR_3_PK: w3.privateKey,
          BSC_SIGNER_ENDPOINTS: '',
          BRIDGE_RELAYER_INTERVAL_MS: '600000',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      try {
        const readyDeadline = Date.now() + 10000;
        let isUp = false;
        while (Date.now() < readyDeadline) {
          try {
            const h = await fetch(`http://127.0.0.1:${gwPort}/api/clob/health`);
            if (h.status === 200) {
              isUp = true;
              break;
            }
          } catch (_) {}
          await new Promise((r) => setTimeout(r, 150));
        }
        assert.ok(isUp, 'dashboard/server.js must start for /api/bridge/withdraw/verify test');

        const verifyResp = await fetch(`http://127.0.0.1:${gwPort}/api/bridge/withdraw/verify`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ siriusTxHash: hashB }),
        });
        const verifyJson = await verifyResp.json();
        assert.strictEqual(verifyResp.status, 200, `Expected 200 from /api/bridge/withdraw/verify, got ${verifyResp.status}: ${JSON.stringify(verifyJson)}`);
        assert.strictEqual(verifyJson.ok, true);
        assert.strictEqual(verifyJson.idempotent, undefined, 'Expired QUORUM_SIGNED row must be freshly re-signed, not returned as stale cache');
        assert.strictEqual(verifyJson.transfer.status, 'QUORUM_SIGNED', 'Status must remain QUORUM_SIGNED');
        assert.strictEqual(verifyJson.transfer.confirmations, 31, 'Confirmations must refresh via /api/bridge/withdraw/verify');
        const newDeadlineB = Number(verifyJson.proof?.value?.deadline || 0);
        assert.ok(newDeadlineB > nowSec + 1800, `Expected fresh future deadline > ${nowSec + 1800}, got ${newDeadlineB}`);

        // Verify persisted DB row has the new proof_json and status QUORUM_SIGNED
        const checkDb = clobDb.getDb(dbPath);
        try {
          const persistedB = clobDb.getBridgeTransferById(`OUT:${hashB}`, checkDb);
          assert.strictEqual(persistedB.status, 'QUORUM_SIGNED');
          assert.strictEqual(Number(JSON.parse(persistedB.proof_json).value.deadline), newDeadlineB);
        } finally {
          checkDb.close();
        }
      } finally {
        gwProc.kill('SIGTERM');
        await new Promise((r) => setTimeout(r, 200));
        await new Promise((resolve) => mockCatapult.close(resolve));
      }
    } finally {
      try { db.close(); } catch (_) {}
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await test('31. rc-1.1 B-3: FAILED_PERMANENT is terminal in legacy migration and update_sirius.sh in-flight check', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sirius-rc11-b3-'));
    const dbPath = path.join(tmpDir, 'rc11-b3.db');
    const db = clobDb.getDb(dbPath);

    try {
      const vaultA = '0x1111111111111111111111111111111111111111';
      clobDb.upsertBridgeTransfer(
        {
          transferId: 'IN:97:55',
          direction: 'BSC_TO_SIRIUS',
          networkEnv: 'testnet2',
          token: 'BNB',
          amountAtomic: '10000',
          amountWei: ethers.parseEther('0.01').toString(),
          feeWei: '0',
          netPayoutWei: ethers.parseEther('0.01').toString(),
          sourceTxHash: '0x' + '55'.repeat(32),
          sourceBlock: 500,
          confirmations: 25,
          sourceAddress: SAMPLE_BSC_USER,
          destAddress: VALID_TESTNET_SIRIUS,
          status: 'FAILED_PERMANENT',
          errorMessage: 'Permanently invalid recipient',
        },
        db
      );
      clobDb.upsertBridgeTransfer(
        {
          transferId: 'IN:97:56',
          direction: 'BSC_TO_SIRIUS',
          networkEnv: 'testnet2',
          token: 'BNB',
          amountAtomic: '10000',
          amountWei: ethers.parseEther('0.01').toString(),
          feeWei: '0',
          netPayoutWei: ethers.parseEther('0.01').toString(),
          sourceTxHash: '0x' + '56'.repeat(32),
          sourceBlock: 501,
          confirmations: 25,
          sourceAddress: SAMPLE_BSC_USER,
          destAddress: VALID_TESTNET_SIRIUS,
          destTxHash: '56'.repeat(32),
          status: 'COMPLETED',
        },
        db
      );

      // Legacy migration MUST accept FAILED_PERMANENT as terminal and migrate both rows cleanly
      const migRes = clobDb.assertBridgeVaultMatchesMeta(
        { networkEnv: 'testnet2', bscChainId: 97, vaultAddress: vaultA },
        db
      );
      assert.strictEqual(migRes.ok, true);
      assert.strictEqual(migRes.migratedCount, 2);
      assert.strictEqual(clobDb.getBridgeTransferById('IN:97:11111111:55', db).status, 'FAILED_PERMANENT');
      assert.strictEqual(clobDb.getBridgeTransferById('IN:97:11111111:56', db).status, 'COMPLETED');

      // Verify update_sirius.sh terminal-status SQL excludes FAILED_PERMANENT in both container and host branches
      const updateScript = fs.readFileSync(path.join(__dirname, 'update_sirius.sh'), 'utf8');
      const matches = updateScript.match(/status NOT IN \(\\x27COMPLETED\\x27,\\x27FAILED\\x27,\\x27FAILED_PERMANENT\\x27,\\x27REFUNDED\\x27\)/g) || [];
      assert.strictEqual(matches.length, 2, 'update_sirius.sh must list FAILED_PERMANENT in both docker-exec and host-python SQL queries');

      // Run the exact SQL query against our DB to confirm 0 non-terminal rows
      const nonTerm = db
        .prepare("SELECT COUNT(*) as n FROM bridge_transfers WHERE status NOT IN ('COMPLETED','FAILED','FAILED_PERMANENT','REFUNDED')")
        .get().n;
      assert.strictEqual(nonTerm, 0, 'COMPLETED + FAILED_PERMANENT rows must count as 0 non-terminal');
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await test('32. rc-1.2: BSC->Sirius never marks COMPLETED until Sirius confirms; expired/failed tx retries without double-mint; stale Sirius RPC skipped', async () => {
    const relayer = require('../dashboard/bridge_relayer');
    const l1Client = require('../dashboard/testnet2_client');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sirius-rc12-confirm-'));
    const dbPath = path.join(tmpDir, 'rc12.db');
    const db = clobDb.getDb(dbPath);

    try {
      // (d) Height-aware Sirius RPC selection skips stale node (33k blocks behind, exact live Testnet 2 failure!)
      const sel = await l1Client.selectBestSiriusNode({
        force: true,
        candidateUrls: ['https://api-1.testnet2.xpxsirius.io', 'https://api-2.testnet2.xpxsirius.io'],
        fetchFn: async (url) => {
          if (url.includes('api-1')) return { height: [9609284, 0] }; // stale!
          if (url.includes('api-2')) return { height: [9642355, 0] }; // live tip!
          throw new Error('unexpected url');
        },
      });
      assert.strictEqual(sel.bestUrl, 'https://api-2.testnet2.xpxsirius.io', 'Must pick highest-height Sirius node');
      assert.deepStrictEqual(sel.rankedUrls, ['https://api-2.testnet2.xpxsirius.io'], 'Stale node lagging >10 blocks must be excluded');
      assert.deepStrictEqual(sel.staleUrls, ['https://api-1.testnet2.xpxsirius.io']);

      const vaultAddr = '0x1602f94cB0e3A989F2C6e3bAd99c2C85b21860f3';
      const cfg = { ...baseCfg, vaultAddress: vaultAddr };
      const iface = new ethers.Interface(bridge.BRIDGE_ABI.vaultAbi);

      const makeProviderForDeposit = (depId, txHash) => {
        const log = iface.encodeEventLog('Deposited', [
          BigInt(depId),
          ethers.ZeroAddress,
          SAMPLE_BSC_USER,
          ethers.parseEther('0.012'),
          12_000n,
          VALID_TESTNET_SIRIUS,
        ]);
        const p = {
          getBlockNumber: async () => 1000,
          getBlock: async () => ({ number: 980 }),
          getTransactionReceipt: async (h) =>
            h.toLowerCase() === txHash.toLowerCase()
              ? { status: 1, blockNumber: 950, logs: [{ address: vaultAddr, topics: log.topics, data: log.data }] }
              : null,
          getLogs: async () => [
            {
              address: vaultAddr,
              transactionHash: txHash,
              blockNumber: 950,
              blockHash: '0x' + '12'.repeat(32),
              transactionIndex: 0,
              index: 0,
              removed: false,
              topics: log.topics,
              data: log.data,
            },
          ],
          call: async () => '0x',
        };
        p.provider = p;
        return p;
      };

      // (a) + (b): Announced tx returning unconfirmed/not_found MUST stay QUORUM_SIGNED (never COMPLETED),
      // then transition to COMPLETED on the next tick once /transactions/confirmed/<hash> confirms!
      const bscTx1 = '0x' + 'd1'.repeat(32);
      const prov1 = makeProviderForDeposit(101, bscTx1);
      const sirTx1 = 'A1'.repeat(32);
      let deliverCalls1 = 0;
      let tx1State = { state: 'unconfirmed', txHash: sirTx1 };

      const t1 = await relayer.scanAndSettleBscDeposits({
        overrideConfig: cfg,
        overrideProvider: prov1,
        customDb: db,
        overrideFindExistingDeliveryFn: async () => null,
        overrideCheckSiriusTxFn: async () => tx1State,
        overrideDeliverSiriusFn: async () => {
          deliverCalls1 += 1;
          return { siriusTxHash: sirTx1, confirmed: false };
        },
      });
      assert.strictEqual(t1.settled, 0, 'Unconfirmed Sirius broadcast must NOT count as settled');
      assert.strictEqual(deliverCalls1, 1);
      const row1AfterBroadcast = clobDb.getBridgeTransferById('IN:97:1602f94c:101', db);
      assert.strictEqual(row1AfterBroadcast.status, 'QUORUM_SIGNED', 'Status must stay QUORUM_SIGNED until Sirius confirms');
      assert.strictEqual(row1AfterBroadcast.dest_tx_hash, sirTx1);

      // Next tick: Sirius confirms sirTx1 -> MUST transition to COMPLETED without re-broadcasting!
      tx1State = { state: 'confirmed', txHash: sirTx1 };
      const t2 = await relayer.scanAndSettleBscDeposits({
        overrideConfig: cfg,
        overrideProvider: prov1,
        customDb: db,
        overrideFindExistingDeliveryFn: async () => null,
        overrideCheckSiriusTxFn: async () => tx1State,
        overrideDeliverSiriusFn: async () => {
          deliverCalls1 += 1;
          return { siriusTxHash: 'FF'.repeat(32), confirmed: false };
        },
      });
      assert.strictEqual(t2.settled, 1, 'Confirmed Sirius tx must settle on reconciliation tick');
      assert.strictEqual(deliverCalls1, 1, 'Must NEVER double-broadcast once confirmed');
      assert.strictEqual(clobDb.getBridgeTransferById('IN:97:1602f94c:101', db).status, 'COMPLETED');

      // (c) Dropped tx (not_found past deadline) resets QUORUM_SIGNED -> CONFIRMING and safely re-broadcasts once!
      const bscTx2 = '0x' + 'd2'.repeat(32);
      const prov2 = makeProviderForDeposit(102, bscTx2);
      const droppedHash = 'B1'.repeat(32);
      const retryHash = 'B2'.repeat(32);
      let deliverCalls2 = 0;

      // Tick 1: broadcast to stale node (not_found on synced node) -> stays QUORUM_SIGNED
      await relayer.scanAndSettleBscDeposits({
        overrideConfig: cfg,
        overrideProvider: prov2,
        customDb: db,
        overrideFindExistingDeliveryFn: async () => null,
        overrideCheckSiriusTxFn: async () => ({ state: 'not_found', txHash: droppedHash }),
        overrideDeliverSiriusFn: async () => {
          deliverCalls2 += 1;
          return { siriusTxHash: droppedHash, confirmed: false };
        },
      });
      assert.strictEqual(deliverCalls2, 1);
      assert.strictEqual(clobDb.getBridgeTransferById('IN:97:1602f94c:102', db).status, 'QUORUM_SIGNED');

      // Age stored broadcast deadline metadata past the 6-minute deadline window
      const pastTs = Date.now() - 10 * 60 * 1000;
      db.prepare('UPDATE bridge_transfers SET proof_json = ?, updated_at = ? WHERE transfer_id = ?').run(
        JSON.stringify({ siriusBroadcastAt: pastTs, siriusDeadlineAt: pastTs + 6 * 60 * 1000 }),
        pastTs,
        'IN:97:1602f94c:102'
      );

      // Tick 2: expired & not_found on synced node (and findExisting returns null) -> safely resets to CONFIRMING
      const tDrop = await relayer.scanAndSettleBscDeposits({
        overrideConfig: cfg,
        overrideProvider: prov2,
        customDb: db,
        overrideExpiredRetryMs: 6 * 60 * 1000,
        overrideFindExistingDeliveryFn: async () => null,
        overrideCheckSiriusTxFn: async () => ({ state: 'not_found', txHash: droppedHash }),
        overrideDeliverSiriusFn: async () => {
          deliverCalls2 += 1;
          return { siriusTxHash: retryHash, confirmed: false };
        },
      });
      assert.strictEqual(tDrop.settled, 0);
      const afterReset = clobDb.getBridgeTransferById('IN:97:1602f94c:102', db);
      assert.strictEqual(afterReset.status, 'CONFIRMING', 'Expired dropped tx must reset to CONFIRMING for retry');
      assert.strictEqual(afterReset.dest_tx_hash, null);

      // Tick 3: re-broadcasts retryHash and confirms on synced node -> COMPLETED!
      const tRetry = await relayer.scanAndSettleBscDeposits({
        overrideConfig: cfg,
        overrideProvider: prov2,
        customDb: db,
        overrideFindExistingDeliveryFn: async () => null,
        overrideCheckSiriusTxFn: async (h) =>
          h === retryHash ? { state: 'confirmed', txHash: retryHash } : { state: 'not_found', txHash: h },
        overrideDeliverSiriusFn: async () => {
          deliverCalls2 += 1;
          return { siriusTxHash: retryHash, confirmed: false };
        },
      });
      assert.strictEqual(tRetry.settled, 1);
      assert.strictEqual(deliverCalls2, 2);
      const final2 = clobDb.getBridgeTransferById('IN:97:1602f94c:102', db);
      assert.strictEqual(final2.status, 'COMPLETED');
      assert.strictEqual(final2.dest_tx_hash, retryHash);

      // Verify resetFailedOrExpiredSiriusDelivery NEVER touches a COMPLETED row!
      const cannotTouch = clobDb.resetFailedOrExpiredSiriusDelivery(
        { transferId: 'IN:97:1602f94c:102', expectedDestTxHash: retryHash },
        db
      );
      assert.strictEqual(cannotTouch, false, 'CAS reset must NEVER mutate COMPLETED row');
      assert.strictEqual(clobDb.getBridgeTransferById('IN:97:1602f94c:102', db).status, 'COMPLETED');
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await test('33. rc-2 Hunt #4 H-1 & M-2: QUORUM_SIGNED with dest_tx_hash=NULL recovers after grace window & 25-row window rotates cleanly', async () => {
    const relayer = require('../dashboard/bridge_relayer');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sirius-rc2-hunt4-'));
    const dbPath = path.join(tmpDir, 'rc2.db');
    const db = clobDb.getDb(dbPath);
    try {
      const vaultAddr = '0x1602f94cB0e3A989F2C6e3bAd99c2C85b21860f3';
      const cfg = { ...baseCfg, vaultAddress: vaultAddr };
      const iface = new ethers.Interface(bridge.BRIDGE_ABI.vaultAbi);

      // (a) H-1: QUORUM_SIGNED row with dest_tx_hash = NULL past grace window & not on Sirius -> releases to CONFIRMING & retries!
      const bscTx = '0x' + 'e1'.repeat(32);
      const log = iface.encodeEventLog('Deposited', [
        201n,
        ethers.ZeroAddress,
        SAMPLE_BSC_USER,
        ethers.parseEther('0.012'),
        12_000n,
        VALID_TESTNET_SIRIUS,
      ]);
      const prov = {
        getBlockNumber: async () => 1000,
        getBlock: async () => ({ number: 980 }),
        getTransactionReceipt: async (h) =>
          h.toLowerCase() === bscTx.toLowerCase()
            ? { status: 1, blockNumber: 950, logs: [{ address: vaultAddr, topics: log.topics, data: log.data }] }
            : null,
        getLogs: async () => [
          {
            address: vaultAddr,
            transactionHash: bscTx,
            blockNumber: 950,
            blockHash: '0x' + '34'.repeat(32),
            transactionIndex: 0,
            index: 0,
            removed: false,
            topics: log.topics,
            data: log.data,
          },
        ],
        call: async () => '0x',
      };
      prov.provider = prov;

      // Simulate crash/non-preBroadcast throw leaving QUORUM_SIGNED with dest_tx_hash = NULL
      await relayer.scanAndSettleBscDeposits({
        overrideConfig: cfg,
        overrideProvider: prov,
        customDb: db,
        overrideFindExistingDeliveryFn: async () => null,
        overrideCheckSiriusTxFn: async () => ({ state: 'not_found' }),
        overrideDeliverSiriusFn: async () => {
          throw new Error('Sirius node did not return txHash for deposit delivery');
        },
      });
      const stranded = clobDb.getBridgeTransferById('IN:97:1602f94c:201', db);
      assert.strictEqual(stranded.status, 'QUORUM_SIGNED');
      assert.strictEqual(stranded.dest_tx_hash, null);

      // Age broadcast attempt & deadline past the 6-minute grace window
      const oldTs = Date.now() - 10 * 60 * 1000;
      const expiredProof = JSON.stringify({
        siriusBroadcastAt: oldTs,
        siriusBroadcastAttemptedAt: oldTs,
        siriusDeadlineAt: oldTs + 6 * 60 * 1000,
        preBroadcastWritten: true,
      });
      db.prepare('UPDATE bridge_transfers SET created_at = ?, updated_at = ?, proof_json = ? WHERE transfer_id = ?').run(
        oldTs,
        oldTs,
        expiredProof,
        'IN:97:1602f94c:201'
      );

      // Next tick MUST release NULL-hash QUORUM_SIGNED -> CONFIRMING
      await relayer.scanAndSettleBscDeposits({
        overrideConfig: cfg,
        overrideProvider: prov,
        customDb: db,
        overrideExpiredRetryMs: 6 * 60 * 1000,
        overrideFindExistingDeliveryFn: async () => null,
        overrideCheckSiriusTxFn: async () => ({ state: 'not_found' }),
        overrideDeliverSiriusFn: async () => ({ siriusTxHash: 'C1'.repeat(32), confirmed: true }),
      });
      assert.strictEqual(clobDb.getBridgeTransferById('IN:97:1602f94c:201', db).status, 'CONFIRMING');

      // Following tick re-broadcasts and settles to COMPLETED!
      const recovered = await relayer.scanAndSettleBscDeposits({
        overrideConfig: cfg,
        overrideProvider: prov,
        customDb: db,
        overrideFindExistingDeliveryFn: async () => null,
        overrideCheckSiriusTxFn: async () => ({ state: 'confirmed' }),
        overrideDeliverSiriusFn: async () => ({ siriusTxHash: 'C1'.repeat(32), confirmed: true }),
      });
      assert.strictEqual(recovered.settled, 1);
      assert.strictEqual(clobDb.getBridgeTransferById('IN:97:1602f94c:201', db).status, 'COMPLETED');

      // (b) M-2: 30 QUORUM_SIGNED rows rotate cleanly via ORDER BY updated_at ASC + touchBridgeTransferUpdatedAt!
      const baseTs = Date.now() - 60_000;
      for (let i = 1; i <= 30; i += 1) {
        clobDb.upsertBridgeTransfer(
          {
            transferId: `IN:97:1602f94c:${300 + i}`,
            direction: 'BSC_TO_SIRIUS',
            networkEnv: 'testnet2',
            token: 'BNB',
            amountAtomic: '10000',
            amountWei: ethers.parseEther('0.01').toString(),
            feeWei: '0',
            netPayoutWei: ethers.parseEther('0.01').toString(),
            sourceTxHash: '0x' + i.toString(16).padStart(64, '0'),
            sourceBlock: 1000 + i,
            confirmations: 25,
            sourceAddress: SAMPLE_BSC_USER,
            destAddress: VALID_TESTNET_SIRIUS,
            status: 'QUORUM_SIGNED',
            createdAt: baseTs + i,
          },
          db
        );
        db.prepare('UPDATE bridge_transfers SET updated_at = ? WHERE transfer_id = ?').run(
          baseTs + i,
          `IN:97:1602f94c:${300 + i}`
        );
      }
      const win1 = clobDb.listBridgeTransfersByStatus(
        { direction: 'BSC_TO_SIRIUS', status: 'QUORUM_SIGNED', networkEnv: 'testnet2', limit: 25 },
        db
      );
      assert.strictEqual(win1.length, 25);
      // Touch all 25 rows from window 1 (exactly as bridge_relayer does on skip) -> window 2 MUST include rows 26..30!
      for (const r of win1) clobDb.touchBridgeTransferUpdatedAt(r.transfer_id, db);
      const win2 = clobDb.listBridgeTransfersByStatus(
        { direction: 'BSC_TO_SIRIUS', status: 'QUORUM_SIGNED', networkEnv: 'testnet2', limit: 25 },
        db
      );
      const win2Ids = new Set(win2.map((r) => r.transfer_id));
      for (let i = 26; i <= 30; i += 1) {
        assert.ok(win2Ids.has(`IN:97:1602f94c:${300 + i}`), `Row #${i} must rotate into window 2!`);
      }
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // =========================================================================
  // 34. rc-3 Hunt #4 M-1 (strict tip freshness), Hunt #5 H-2 (legacy swap
  //     relayer disabled by default), and Hunt #6 M-3 (fail-closed vault init)
  // =========================================================================
  await test('34. rc-3: Stale single Sirius node refused for NULL-hash reset, legacy swap relayer OFF by default, missing vault_account.json fails closed', async () => {
    const l1Client = require('../dashboard/testnet2_client');
    const relayer = require('../dashboard/bridge_relayer');
    const swapApi = require('../dashboard/swap_api');
    const { Deadline } = require('tsjs-xpx-chain-sdk');
    const nemesisMs = Number(Deadline.timestampNemesisBlock || 1459468800) * 1000;
    const nowMs = Date.now();

    // (a) Hunt #4 M-1: Single lagging/stale node (height=9609284 > 0, but block timestamp is 7 days old!) MUST fail freshness!
    const staleRelMs = BigInt(Math.max(1000, nowMs - 7 * 24 * 3600 * 1000 - nemesisMs));
    const staleRes = await l1Client.verifySiriusTipFreshness({
      force: true,
      nowMs,
      candidateUrls: ['https://stale-only.sirius.test'],
      fetchFn: async (url) => {
        if (url.endsWith('/chain/height')) return { height: [9609284, 0] };
        if (url.endsWith('/block/9609284')) {
          return { block: { timestamp: [Number(staleRelMs & 0xffffffffn), Number((staleRelMs >> 32n) & 0xffffffffn)] } };
        }
        throw new Error(`Unexpected URL ${url}`);
      },
    });
    assert.strictEqual(staleRes.ok, false, 'Single lagging Sirius node (7d old block) must fail tip freshness check');
    assert.ok(String(staleRes.reason).startsWith('SIRIUS_TIP_STALE'), `Expected SIRIUS_TIP_STALE, got ${staleRes.reason}`);

    // Fresh tip (15s old) MUST pass!
    const freshRelMs = BigInt(Math.max(1000, nowMs - 15_000 - nemesisMs));
    const freshRes = await l1Client.verifySiriusTipFreshness({
      force: true,
      nowMs,
      candidateUrls: ['https://fresh.sirius.test'],
      fetchFn: async (url) => {
        if (url.endsWith('/chain/height')) return { height: [9650000, 0] };
        if (url.endsWith('/block/9650000')) {
          return { block: { timestamp: [Number(freshRelMs & 0xffffffffn), Number((freshRelMs >> 32n) & 0xffffffffn)] } };
        }
        throw new Error(`Unexpected URL ${url}`);
      },
    });
    assert.strictEqual(freshRes.ok, true, 'Fresh 15s-old Sirius tip must pass freshness check');

    // Verify NULL-hash QUORUM_SIGNED claim is NOT released when overrideVerifySiriusTipFreshnessFn returns stale!
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sirius-rc3-stale-'));
    const db = clobDb.getDb(path.join(tmpDir, 'state.db'));
    try {
      const vaultAddr = '0x1602f94cB0e3A989F2C6e3bAd99c2C85b21860f3';
      const cfg = { ...baseCfg, vaultAddress: vaultAddr };
      const bscTx = '0x' + '61'.repeat(32);
      const iface = new ethers.Interface(bridge.BRIDGE_ABI.vaultAbi);
      const log = iface.encodeEventLog('Deposited', [
        202n,
        ethers.ZeroAddress,
        SAMPLE_BSC_USER,
        ethers.parseEther('0.01'),
        10_000n,
        VALID_TESTNET_SIRIUS,
      ]);
      const prov = {
        getBlockNumber: async () => 1000,
        getBlock: async () => ({ number: 980 }),
        getTransactionReceipt: async () => ({
          status: 1,
          blockNumber: 950,
          hash: bscTx,
          logs: [{ address: vaultAddr, topics: log.topics, data: log.data }],
        }),
        getLogs: async () => [
          {
            address: vaultAddr,
            transactionHash: bscTx,
            blockNumber: 950,
            blockHash: '0x' + '62'.repeat(32),
            transactionIndex: 0,
            index: 0,
            removed: false,
            topics: log.topics,
            data: log.data,
          },
        ],
        call: async () => '0x',
      };
      prov.provider = prov;

      const oldTs = Date.now() - 10 * 60 * 1000;
      clobDb.upsertBridgeTransfer(
        {
          transferId: 'IN:97:1602f94c:202',
          direction: 'BSC_TO_SIRIUS',
          networkEnv: 'testnet2',
          token: 'BNB',
          amountAtomic: '10000',
          amountWei: ethers.parseEther('0.01').toString(),
          feeWei: '0',
          netPayoutWei: ethers.parseEther('0.01').toString(),
          sourceTxHash: bscTx,
          sourceBlock: 950,
          confirmations: 50,
          sourceAddress: SAMPLE_BSC_USER,
          destAddress: VALID_TESTNET_SIRIUS,
          status: 'QUORUM_SIGNED',
          destTxHash: null,
        },
        db
      );
      db.prepare('UPDATE bridge_transfers SET created_at = ?, updated_at = ? WHERE transfer_id = ?').run(
        oldTs,
        oldTs,
        'IN:97:1602f94c:202'
      );

      await relayer.scanAndSettleBscDeposits({
        overrideConfig: cfg,
        overrideProvider: prov,
        customDb: db,
        overrideExpiredRetryMs: 6 * 60 * 1000,
        overrideFindExistingDeliveryFn: async () => null,
        overrideVerifySiriusTipFreshnessFn: async () => ({ ok: false, reason: 'SIRIUS_TIP_STALE(ageSec=600000)' }),
        overrideDeliverSiriusFn: async () => {
          throw new Error('MUST NOT re-broadcast when Sirius tip is stale!');
        },
      });
      assert.strictEqual(
        clobDb.getBridgeTransferById('IN:97:1602f94c:202', db).status,
        'QUORUM_SIGNED',
        'NULL-hash QUORUM_SIGNED must stay locked when Sirius tip is stale'
      );
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // (b) Hunt #5 H-2: Legacy swap_api relayer MUST stay disabled by default
    const prevLegacySwap = process.env.ENABLE_LEGACY_SWAP_RELAYER;
    delete process.env.ENABLE_LEGACY_SWAP_RELAYER;
    try {
      await swapApi.startAutoRelayer();
      const st = swapApi.getRelayerStatus();
      assert.strictEqual(st.active, false, 'Legacy swap_api relayer must stay inactive when ENABLE_LEGACY_SWAP_RELAYER is unset');
    } finally {
      if (prevLegacySwap !== undefined) process.env.ENABLE_LEGACY_SWAP_RELAYER = prevLegacySwap;
    }

    // (c) Hunt #6 M-3: Missing vault_account.json MUST fail closed (never silently mint a new key!)
    const { execFileSync } = require('child_process');
    const emptyCluster = fs.mkdtempSync(path.join(os.tmpdir(), 'sirius-rc3-vault-'));
    try {
      let threw = false;
      try {
        execFileSync(
          process.execPath,
          [
            '-e',
            'const cfg=require("./dashboard/testnet2_config"); cfg.VAULT_KEY_FILE=process.env.TEST_VAULT_FILE; require("./dashboard/testnet2_client").getOrInitVaultAccount();',
          ],
          {
            cwd: path.resolve(__dirname, '..'),
            env: {
              ...process.env,
              SIRIUS_NETWORK: 'testnet2',
              SIRIUS_VAULT_PRIVATE_KEY: '',
              SIRIUS_ALLOW_EPHEMERAL_VAULT_INIT: '',
              TEST_VAULT_FILE: path.join(emptyCluster, 'missing_vault.json'),
            },
            stdio: 'pipe',
          }
        );
      } catch (err) {
        threw = true;
        const msg = String(err.stderr || err.message || '');
        assert.ok(msg.includes('refusing to silently generate a new vault key'), `Expected fail-closed vault refusal, got: ${msg}`);
      }
      assert.strictEqual(threw, true, 'Missing vault_account.json must throw instead of silently generating a key');
      assert.strictEqual(fs.existsSync(path.join(emptyCluster, 'missing_vault.json')), false, 'No vault_account.json file should be created');
    } finally {
      fs.rmSync(emptyCluster, { recursive: true, force: true });
    }
  });

  // =========================================================================
  // 35. rc-3 Hunt #7 H-1 (zero double-delivery on NULL-hash + write-ahead
  //     marker + unconfirmed check), Hunt #7 M-5 (updated_at preserved),
  //     and Hunt #8 M-2 (bounded bridge_watched_forwarders cap)
  // =========================================================================
  await test('35. rc-3 Hunt #7 H-1/M-5 & Hunt #8 M-2: write-ahead broadcast guard prevents NULL-hash double-delivery, updated_at preserved, forwarders capped', async () => {
    const relayer = require('../dashboard/bridge_relayer');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sirius-rc3-h7h8-'));
    const db = clobDb.getDb(path.join(tmpDir, 'state.db'));
    try {
      const vaultAddr = '0x1602f94cB0e3A989F2C6e3bAd99c2C85b21860f3';
      const cfg = { ...baseCfg, vaultAddress: vaultAddr };
      const bscTx = '0x' + '77'.repeat(32);
      const iface = new ethers.Interface(bridge.BRIDGE_ABI.vaultAbi);
      const log = iface.encodeEventLog('Deposited', [
        501n,
        ethers.ZeroAddress,
        SAMPLE_BSC_USER,
        ethers.parseEther('0.012'),
        12_000n,
        VALID_TESTNET_SIRIUS,
      ]);
      const prov = {
        getBlockNumber: async () => 1000,
        getBlock: async () => ({ number: 980 }),
        getTransactionReceipt: async () => ({
          status: 1,
          blockNumber: 950,
          hash: bscTx,
          logs: [{ address: vaultAddr, topics: log.topics, data: log.data }],
        }),
        getLogs: async () => [
          {
            address: vaultAddr,
            transactionHash: bscTx,
            blockNumber: 950,
            blockHash: '0x' + '78'.repeat(32),
            transactionIndex: 0,
            index: 0,
            removed: false,
            topics: log.topics,
            data: log.data,
          },
        ],
        call: async () => '0x',
      };
      prov.provider = prov;

      // Seed CONFIRMING deposit with created_at backdated 10 minutes (simulating BSC finality wait)
      const tenMinAgo = Date.now() - 10 * 60 * 1000;
      clobDb.upsertBridgeTransfer(
        {
          transferId: 'IN:97:1602f94c:501',
          direction: 'BSC_TO_SIRIUS',
          networkEnv: 'testnet2',
          token: 'BNB',
          amountAtomic: '12000',
          amountWei: ethers.parseEther('0.012').toString(),
          feeWei: '0',
          netPayoutWei: ethers.parseEther('0.012').toString(),
          sourceTxHash: bscTx,
          sourceBlock: 950,
          confirmations: 50,
          sourceAddress: SAMPLE_BSC_USER,
          destAddress: VALID_TESTNET_SIRIUS,
          status: 'CONFIRMING',
          createdAt: tenMinAgo,
        },
        db
      );
      db.prepare('UPDATE bridge_transfers SET created_at = ?, updated_at = ? WHERE transfer_id = ?').run(
        tenMinAgo,
        tenMinAgo,
        'IN:97:1602f94c:501'
      );

      // Tick 1: deliverFn broadcasts to Sirius L1, then HTTP response drops -> throws non-preBroadcast error!
      let broadcasts = 0;
      await relayer.scanAndSettleBscDeposits({
        overrideConfig: cfg,
        overrideProvider: prov,
        customDb: db,
        overrideExpiredRetryMs: 360_000,
        overrideFindExistingDeliveryFn: async () => null,
        overrideFindUnconfirmedDeliveryFn: async () => null,
        overrideVerifySiriusTipFreshnessFn: async () => ({ ok: true, height: 9650000, ageMs: 5000 }),
        overrideDeliverSiriusFn: async () => {
          broadcasts += 1;
          throw new Error('socket hang up after 202 Accepted');
        },
      });
      assert.strictEqual(broadcasts, 1);
      const afterTick1 = clobDb.getBridgeTransferById('IN:97:1602f94c:501', db);
      assert.strictEqual(afterTick1.status, 'QUORUM_SIGNED');
      assert.strictEqual(afterTick1.dest_tx_hash, null);
      const proof1 = JSON.parse(afterTick1.proof_json);
      assert.ok(proof1.siriusBroadcastAttemptedAt > tenMinAgo, 'Write-ahead broadcastAttemptedAt must be persisted BEFORE deliverFn');
      assert.ok(proof1.siriusDeadlineAt > Date.now(), 'Write-ahead siriusDeadlineAt must be in the future');

      // Tick 2 (immediately after): created_at is 10min old, BUT write-ahead deadline has NOT expired -> MUST NOT release!
      const updatedBeforeTick2 = afterTick1.updated_at;
      await relayer.scanAndSettleBscDeposits({
        overrideConfig: cfg,
        overrideProvider: prov,
        customDb: db,
        overrideExpiredRetryMs: 360_000,
        overrideFindExistingDeliveryFn: async () => null,
        overrideFindUnconfirmedDeliveryFn: async () => null,
        overrideVerifySiriusTipFreshnessFn: async () => ({ ok: true, height: 9650000, ageMs: 5000 }),
        overrideDeliverSiriusFn: async () => {
          broadcasts += 1;
          return { siriusTxHash: 'EE'.repeat(32), confirmed: true };
        },
      });
      const afterTick2 = clobDb.getBridgeTransferById('IN:97:1602f94c:501', db);
      assert.strictEqual(afterTick2.status, 'QUORUM_SIGNED', 'Hunt #7 H-1: MUST NOT release before write-ahead deadline expires!');
      assert.strictEqual(broadcasts, 1, 'Hunt #7 H-1: ZERO double-delivery!');
      // Hunt #7 M-5: touching last_examined_at MUST NOT clobber updated_at!
      assert.strictEqual(afterTick2.updated_at, updatedBeforeTick2, 'Hunt #7 M-5: updated_at must stay unchanged when row is merely examined');
      assert.ok(afterTick2.last_examined_at > 0, 'Hunt #7 M-5: last_examined_at must advance for queue rotation');

      // Tick 3: even after write-ahead deadline passes, if tx is STILL in /transactions/unconfirmed -> MUST NOT release!
      const pastProof = JSON.stringify({
        siriusBroadcastAt: tenMinAgo,
        siriusBroadcastAttemptedAt: tenMinAgo,
        siriusDeadlineAt: tenMinAgo + 360_000,
        preBroadcastWritten: true,
      });
      db.prepare('UPDATE bridge_transfers SET proof_json = ? WHERE transfer_id = ?').run(pastProof, 'IN:97:1602f94c:501');
      await relayer.scanAndSettleBscDeposits({
        overrideConfig: cfg,
        overrideProvider: prov,
        customDb: db,
        overrideExpiredRetryMs: 360_000,
        overrideFindExistingDeliveryFn: async () => null,
        overrideFindUnconfirmedDeliveryFn: async () => 'AA'.repeat(32),
        overrideVerifySiriusTipFreshnessFn: async () => ({ ok: true, height: 9650000, ageMs: 5000 }),
        overrideDeliverSiriusFn: async () => {
          broadcasts += 1;
          return { siriusTxHash: 'EE'.repeat(32), confirmed: true };
        },
      });
      assert.strictEqual(
        clobDb.getBridgeTransferById('IN:97:1602f94c:501', db).status,
        'QUORUM_SIGNED',
        'MUST NOT release when original transfer is visible in /transactions/unconfirmed'
      );
      assert.strictEqual(broadcasts, 1);

      // (c) Hunt #8 M-2: bridge_watched_forwarders is strictly bounded and never evicts active swept forwarders!
      for (let i = 0; i < 5; i += 1) {
        const sir = `VACTIVE0000000000000000000000000000000${i}A`;
        clobDb.registerWatchedBridgeForwarder({ siriusAddress: sir, forwarderAddress: `0x${i.toString(16).padStart(40, '1')}`, networkEnv: 'testnet2' }, db);
        clobDb.markForwarderSwept(sir, db);
      }
      for (let i = 0; i < 550; i += 1) {
        const sir = `VSPAM${i.toString().padStart(35, '0')}`;
        clobDb.registerWatchedBridgeForwarder({ siriusAddress: sir, forwarderAddress: `0x${i.toString(16).padStart(40, '2')}`, networkEnv: 'testnet2' }, db);
      }
      const totalFwd = db.prepare("SELECT COUNT(*) AS cnt FROM bridge_watched_forwarders WHERE network_env = 'testnet2'").get().cnt;
      assert.ok(totalFwd <= 500, `bridge_watched_forwarders must stay capped <= 500 (got ${totalFwd})`);
      const sweptKept = db.prepare("SELECT COUNT(*) AS cnt FROM bridge_watched_forwarders WHERE last_swept_at IS NOT NULL").get().cnt;
      assert.strictEqual(sweptKept, 5, 'All 5 active swept forwarders must survive unswept spam flood');
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // =========================================================================
  // 36. rc-4 Hunt #10 M-6 (2-of-N signer RPC payload agreement & HTTPS-only),
  //     Hunt #10 L-3 (aggregateHash parity), Hunt #9 L-2 (fail-closed marker),
  //     and Hunt #9 M-1 (round-robin forwarder sweep & last_seen_at refresh)
  // =========================================================================
  await test('36. rc-4 Hunt #9 M-1/L-2 & Hunt #10 M-6/L-3: signer multi-RPC agreement + HTTPS-only, aggregateHash parity, marker fail-closed & forwarder rotation', async () => {
    const signerDaemon = require('../dashboard/bsc_evm_signer_daemon');
    const relayer = require('../dashboard/bridge_relayer');
    const cleanHash = 'AB'.repeat(32);
    const honestTx = {
      meta: { hash: cleanHash, height: [1000, 0] },
      transaction: {
        type: 16724,
        signer: '11'.repeat(32),
        recipient: '98000000000000000000000000000000000000000000000000',
        mosaics: [{ id: [0x7447b6f9, 0x3cc1d3ce], amount: [10_000, 0] }],
        message: { type: 0, payload: Buffer.from(`BSC:${SAMPLE_BSC_USER}`, 'utf8').toString('hex') },
      },
    };
    const lyingTx = {
      ...honestTx,
      transaction: {
        ...honestTx.transaction,
        mosaics: [{ id: [0x7447b6f9, 0x3cc1d3ce], amount: [99_999_999, 0] }], // inflated burn!
      },
    };

    // (a) M-6: Plaintext non-loopback HTTP RPC URL MUST be refused!
    let httpRefused = false;
    try {
      await signerDaemon.defaultFetchSiriusTxAndHeight('http://api-2.testnet2.xpxsirius.io:3000', cleanHash);
    } catch (err) {
      httpRefused = /Insecure non-HTTPS Sirius signer RPC URL refused/.test(err.message);
    }
    assert.strictEqual(httpRefused, true, 'Non-HTTPS external Sirius RPC URL must be rejected');

    // (b) M-6: Conflicting payloads across 2 Sirius RPC endpoints MUST throw SIRIUS_RPC_PAYLOAD_MISMATCH!
    let mismatchThrew = false;
    try {
      await signerDaemon.defaultFetchSiriusTxAndHeight(
        ['https://node-a.sirius.test', 'https://node-b.sirius.test'],
        cleanHash,
        {
          minAgreement: 2,
          fetchFn: async (url) => {
            if (url.includes('/chain/height')) return { ok: true, status: 200, json: async () => ({ height: [1050, 0] }) };
            if (url.startsWith('https://node-a.sirius.test')) return { ok: true, status: 200, json: async () => honestTx };
            return { ok: true, status: 200, json: async () => lyingTx };
          },
        }
      );
    } catch (err) {
      mismatchThrew = /SIRIUS_RPC_PAYLOAD_MISMATCH/.test(err.message);
    }
    assert.strictEqual(mismatchThrew, true, 'Conflicting Sirius RPC burn payloads must fail closed');

    // (c) M-6: Only 1/2 agreeing when minAgreement=2 MUST throw INSUFFICIENT_SIRIUS_RPC_AGREEMENT!
    let insuffThrew = false;
    try {
      await signerDaemon.defaultFetchSiriusTxAndHeight(
        ['https://node-a.sirius.test', 'https://node-b.sirius.test'],
        cleanHash,
        {
          minAgreement: 2,
          fetchFn: async (url) => {
            if (url.startsWith('https://node-b.sirius.test')) return { ok: false, status: 503, json: async () => ({}) };
            if (url.includes('/chain/height')) return { ok: true, status: 200, json: async () => ({ height: [1050, 0] }) };
            return { ok: true, status: 200, json: async () => honestTx };
          },
        }
      );
    } catch (err) {
      insuffThrew = /INSUFFICIENT_SIRIUS_RPC_AGREEMENT/.test(err.message);
    }
    assert.strictEqual(insuffThrew, true, '1/2 RPC agreement when minAgreement=2 must fail closed');

    // (d) M-6: 2/3 identical payloads MUST succeed and return conservative min chainHeight!
    const agreed = await signerDaemon.defaultFetchSiriusTxAndHeight(
      ['https://node-a.sirius.test', 'https://node-b.sirius.test', 'https://node-c.sirius.test'],
      cleanHash,
      {
        minAgreement: 2,
        fetchFn: async (url) => {
          if (url.startsWith('https://node-c.sirius.test')) return { ok: false, status: 503, json: async () => ({}) };
          if (url.includes('/chain/height')) {
            const h = url.startsWith('https://node-a') ? 1080 : 1050;
            return { ok: true, status: 200, json: async () => ({ height: [h, 0] }) };
          }
          return { ok: true, status: 200, json: async () => honestTx };
        },
      }
    );
    assert.strictEqual(agreed.agreedNodes, 2);
    assert.strictEqual(agreed.chainHeight, 1050, 'Must use conservative minimum chainHeight across agreeing nodes');

    // (e) Hunt #10 L-3: bsc_bridge_quorum rejects meta.aggregateHash inner txs (parity with daemon!)
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sirius-rc4-h9-'));
    const db = clobDb.getDb(path.join(tmpDir, 'state.db'));
    const origRecord = clobDb.recordSiriusDeliveryAttempt;
    try {
      const aggReject = await bridge.processSiriusWithdrawalTx(cleanHash, {
        overrideConfig: baseCfg,
        overrideSiriusTx: { ...honestTx, meta: { ...honestTx.meta, aggregateHash: 'CC'.repeat(32) } },
        overrideChainHeight: 1100,
        customDb: db,
      });
      assert.strictEqual(aggReject.ok, false);
      assert.strictEqual(aggReject.code, 'AGGREGATE_INNER_TX_FORBIDDEN');

      // (f) Hunt #9 L-2: Failed write-ahead marker (recordSiriusDeliveryAttempt returns false) MUST abort pre-broadcast!
      const vaultAddr = '0x1602f94cB0e3A989F2C6e3bAd99c2C85b21860f3';
      const cfg = { ...baseCfg, vaultAddress: vaultAddr };
      const bscTx = '0x' + '88'.repeat(32);
      const iface = new ethers.Interface(bridge.BRIDGE_ABI.vaultAbi);
      const log = iface.encodeEventLog('Deposited', [
        601n,
        ethers.ZeroAddress,
        SAMPLE_BSC_USER,
        ethers.parseEther('0.012'),
        12_000n,
        VALID_TESTNET_SIRIUS,
      ]);
      const prov = {
        getBlockNumber: async () => 1000,
        getBlock: async () => ({ number: 980 }),
        getTransactionReceipt: async () => ({
          status: 1,
          blockNumber: 950,
          hash: bscTx,
          logs: [{ address: vaultAddr, topics: log.topics, data: log.data }],
        }),
        getLogs: async () => [
          {
            address: vaultAddr,
            transactionHash: bscTx,
            blockNumber: 950,
            blockHash: '0x' + '89'.repeat(32),
            transactionIndex: 0,
            index: 0,
            removed: false,
            topics: log.topics,
            data: log.data,
          },
        ],
        call: async () => '0x',
      };
      prov.provider = prov;

      clobDb.recordSiriusDeliveryAttempt = () => false;
      let deliverCalled = 0;
      await relayer.scanAndSettleBscDeposits({
        overrideConfig: cfg,
        overrideProvider: prov,
        customDb: db,
        overrideFindExistingDeliveryFn: async () => null,
        overrideDeliverSiriusFn: async () => {
          deliverCalled += 1;
          return { siriusTxHash: 'DD'.repeat(32), confirmed: true };
        },
      });
      assert.strictEqual(deliverCalled, 0, 'Hunt #9 L-2: Must NOT call deliverFn when write-ahead marker fails');
      assert.strictEqual(
        clobDb.getBridgeTransferById('IN:97:1602f94c:601', db).status,
        'CONFIRMING',
        'Pre-broadcast marker failure must release claim cleanly back to CONFIRMING'
      );

      // (g) Hunt #9 M-1: Round-robin forwarder sweep touches last_checked_at so 500 rows rotate cleanly without starving older rows!
      for (let i = 0; i < 6; i += 1) {
        clobDb.registerWatchedBridgeForwarder(
          { siriusAddress: `VROTATE${String(i).padStart(33, '0')}`, forwarderAddress: `0x${(i + 1).toString(16).padStart(40, '3')}`, networkEnv: 'testnet2' },
          db
        );
      }
      const batch1 = clobDb.listWatchedBridgeForwarders('testnet2', 3, db);
      assert.strictEqual(batch1.length, 3);
      clobDb.touchWatchedForwardersChecked(batch1.map((r) => r.sirius_address), db);
      const batch2 = clobDb.listWatchedBridgeForwarders('testnet2', 3, db);
      const b1Set = new Set(batch1.map((r) => r.sirius_address));
      for (const r of batch2) {
        assert.ok(!b1Set.has(r.sirius_address), `Batch 2 must cover remaining unchecked forwarders (${r.sirius_address})`);
      }

      // (h) Hunt #10 M-6 compose alignment: all SIRIUS_SIGNER_RPC_URLS in prod + soak compose files MUST be HTTPS-only
      for (const composeFile of ['docker-compose.prod.yml', 'docker-compose.testnet-2of3-soak.yml']) {
        const composeSrc = fs.readFileSync(path.join(__dirname, '..', composeFile), 'utf8');
        const matches = [...composeSrc.matchAll(/SIRIUS_SIGNER_RPC_URLS:\s*(.+)/g)];
        assert.ok(matches.length >= 3, `${composeFile} must configure SIRIUS_SIGNER_RPC_URLS for all 3 signers`);
        for (const m of matches) {
          const rawExpr = m[1].trim();
          const defaultExpr = rawExpr.replace(/^\$\{[A-Z0-9_]+:-([^}]+)\}$/, '$1');
          const urls = defaultExpr.split(',').map((u) => u.trim()).filter(Boolean);
          assert.ok(urls.length >= 1, `${composeFile} SIRIUS_SIGNER_RPC_URLS must be non-empty`);
          for (const u of urls) {
            assert.ok(u.startsWith('https://'), `${composeFile} has non-HTTPS signer RPC URL: ${u}`);
          }
        }
      }
    } finally {
      clobDb.recordSiriusDeliveryAttempt = origRecord;
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await test('37. rc-5 Hunt #11 H-2/H-3/H-4/H-5/H-7/M-2/M-3/M-5: tip wall-clock deadline guard, signer RPC majority+max(txHeight), 2-of-3 deadline convergence, relay queue rotation & shared IPv6 /64 client_ip', async () => {
    const signerDaemon = require('../dashboard/bsc_evm_signer_daemon');
    const relayer = require('../dashboard/bridge_relayer');
    const l1Client = require('../dashboard/testnet2_client');
    const clientIp = require('../dashboard/client_ip');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sirius-rc5-h11-'));
    const db = clobDb.getDb(path.join(tmpDir, 'clob.db'));

    try {
      // (a) H-4a: 2-of-3 honest Sirius RPCs WIN even when 1 rogue RPC returns tampered payload;
      //     H-4b: conservative max(txHeight) prevents urls[0] from forging older meta.height to bypass confirmations!
      const h4Hash = 'D'.repeat(64);
      const honestTx = {
        meta: { hash: h4Hash, height: [1005, 0] },
        transaction: {
          type: 16724,
          version: ((168 << 24) | 3) >>> 0,
          signer: 'A'.repeat(64),
          recipient: '90'.repeat(25),
          mosaics: [{ id: [0x7447b6f9, 0x3cc1d3ce], amount: [100_000, 0] }],
          message: { type: 0, payload: Buffer.from(`BSC:${SAMPLE_BSC_USER}`, 'utf8').toString('hex') },
        },
      };
      const rogueTx = {
        ...honestTx,
        transaction: { ...honestTx.transaction, mosaics: [{ id: [0x7447b6f9, 0x3cc1d3ce], amount: [999_999, 0] }] },
      };
      const forgedHeightTx = { ...honestTx, meta: { hash: h4Hash, height: [1000, 0] } };

      const majRes = await signerDaemon.defaultFetchSiriusTxAndHeight(
        ['https://rogue.sirius.test', 'https://honest1.sirius.test', 'https://honest2.sirius.test'],
        h4Hash,
        {
          minAgreement: 2,
          fetchFn: async (url) => {
            if (url.endsWith('/chain/height')) return { ok: true, status: 200, json: async () => ({ height: [1010, 0] }) };
            if (url.startsWith('https://rogue.sirius.test')) return { ok: true, status: 200, json: async () => rogueTx };
            return { ok: true, status: 200, json: async () => honestTx };
          },
        }
      );
      assert.strictEqual(majRes.agreedNodes, 2, '2-of-3 honest Sirius RPCs must succeed despite 1 rogue outlier');
      assert.strictEqual(majRes.tx.transaction.mosaics[0].amount[0], 100_000);

      const heightRes = await signerDaemon.defaultFetchSiriusTxAndHeight(
        ['https://lying0.sirius.test', 'https://honest1.sirius.test'],
        h4Hash,
        {
          minAgreement: 2,
          fetchFn: async (url) => {
            if (url.endsWith('/chain/height')) return { ok: true, status: 200, json: async () => ({ height: [1005, 0] }) };
            if (url.startsWith('https://lying0.sirius.test')) return { ok: true, status: 200, json: async () => forgedHeightTx };
            return { ok: true, status: 200, json: async () => honestTx };
          },
        }
      );
      assert.strictEqual(heightRes.tx.meta.height, 1005, 'Must take conservative max(txHeight)=1005 so urls[0] cannot forge older height');

      // (b) H-2: verifySiriusTipFreshness refuses frozen node whose blockWallMs < minBlockWallMs (Catapult deadline)
      const nemesisMs = 1459468800 * 1000;
      const t0 = Date.now() - 365_000;
      const frozenRelMs = t0 - nemesisMs;
      const tipBeforeDeadline = await l1Client.verifySiriusTipFreshness({
        force: true,
        candidateUrls: ['https://frozen.sirius.test'],
        minBlockWallMs: t0 + 360_000,
        nowMs: Date.now(),
        fetchFn: async (url) => {
          if (url.endsWith('/chain/height')) return { height: [1000, 0] };
          return {
            block: {
              timestamp: [Number(BigInt(frozenRelMs) & 0xffffffffn), Number((BigInt(frozenRelMs) >> 32n) & 0xffffffffn)],
            },
          };
        },
      });
      assert.strictEqual(tipBeforeDeadline.ok, false, 'Frozen node predating tx Catapult deadline must fail verifySiriusTipFreshness');
      assert.match(tipBeforeDeadline.reason, /SIRIUS_TIP_BEFORE_DEADLINE/);

      // (c) H-5: Mainnet fallback maxSingleWithdraw matches deploy.js (0.25 BNB / 100 USDT)
      const prevNet = process.env.SIRIUS_NETWORK;
      const prevSingleU = process.env.BSC_MAINNET_USDT_MAX_SINGLE;
      const prevSingleB = process.env.BSC_MAINNET_BNB_MAX_SINGLE;
      process.env.SIRIUS_NETWORK = 'mainnet';
      delete process.env.BSC_MAINNET_USDT_MAX_SINGLE;
      delete process.env.BSC_MAINNET_BNB_MAX_SINGLE;
      try {
        const mnCfg = bridge.getActiveBridgeConfig();
        assert.strictEqual(mnCfg.tokens.USDT.maxSingleWithdrawAtomic, 100_000_000n, 'Mainnet USDT default maxSingle must be 100 USDT');
        assert.strictEqual(mnCfg.tokens.BNB.maxSingleWithdrawAtomic, 250_000n, 'Mainnet BNB default maxSingle must be 0.25 BNB');
      } finally {
        if (prevNet === undefined) delete process.env.SIRIUS_NETWORK; else process.env.SIRIUS_NETWORK = prevNet;
        if (prevSingleU === undefined) delete process.env.BSC_MAINNET_USDT_MAX_SINGLE; else process.env.BSC_MAINNET_USDT_MAX_SINGLE = prevSingleU;
        if (prevSingleB === undefined) delete process.env.BSC_MAINNET_BNB_MAX_SINGLE; else process.env.BSC_MAINNET_BNB_MAX_SINGLE = prevSingleB;
      }

      // (d) M-2: relaySignedBscWithdrawals rotates LIMIT-25 window via touchBridgeTransferExaminedAt so #26 is never starved!
      const vaultAddr = '0x1602f94cB0e3A989F2C6e3bAd99c2C85b21860f3';
      const relayCfg = { ...baseCfg, vaultAddress: vaultAddr };
      const nowSec = Math.floor(Date.now() / 1000);
      for (let i = 1; i <= 26; i += 1) {
        const sHash = i.toString(16).padStart(64, 'e');
        const isHonest26 = i === 26;
        clobDb.upsertBridgeTransfer(
          {
            transferId: `OUT:${sHash}`,
            direction: 'SIRIUS_TO_BSC',
            networkEnv: 'testnet2',
            token: 'BNB',
            amountAtomic: '20000',
            amountWei: ethers.parseEther('0.02').toString(),
            feeWei: ethers.parseEther('0.002').toString(),
            netPayoutWei: ethers.parseEther('0.018').toString(),
            sourceTxHash: sHash,
            destAddress: SAMPLE_BSC_USER,
            status: 'QUORUM_SIGNED',
            proofJson: {
              ok: true,
              vaultAddress: vaultAddr,
              value: {
                siriusTxHash: '0x' + sHash.toLowerCase(),
                token: ethers.ZeroAddress,
                recipient: SAMPLE_BSC_USER,
                amountWei: ethers.parseEther('0.02').toString(),
                feeWei: ethers.parseEther('0.002').toString(),
                // First 25 rows have expired deadlines; #26 is fresh & payable!
                deadline: String(isHonest26 ? nowSec + 1800 : nowSec - 60),
              },
              signatures: ['0x11', '0x22'],
            },
          },
          db
        );
      }
      const withdrawIface = new ethers.Interface(bridge.BRIDGE_ABI.vaultAbi);
      let withdraw26Relayed = false;
      const mockSigner = {
        provider: {
          call: async ({ data }) => {
            if (data.startsWith(withdrawIface.getFunction('paused').selector)) {
              return withdrawIface.encodeFunctionResult('paused', [false]);
            }
            if (data.startsWith(withdrawIface.getFunction('processedWithdrawals').selector)) {
              return withdrawIface.encodeFunctionResult('processedWithdrawals', [false]);
            }
            return '0x';
          },
        },
        sendTransaction: async () => {
          withdraw26Relayed = true;
          return { hash: '0x' + '77'.repeat(32), wait: async () => ({ status: 1, hash: '0x' + '77'.repeat(32) }) };
        },
      };
      await relayer.relaySignedBscWithdrawals({ overrideConfig: relayCfg, overrideSigner: mockSigner, customDb: db });
      await relayer.relaySignedBscWithdrawals({ overrideConfig: relayCfg, overrideSigner: mockSigner, customDb: db });
      assert.strictEqual(withdraw26Relayed, true, 'Hunt #11 M-2: honest withdrawal #26 must be relayed on tick 2 (not starved behind 25 stuck rows)');

      // (e) M-3: sweepWatchedForwarders must NOT mark forwarders whose RPC getBalance failed as checked!
      for (let i = 0; i < 4; i += 1) {
        clobDb.registerWatchedBridgeForwarder(
          { siriusAddress: `VM3TEST${String(i).padStart(33, '0')}`, forwarderAddress: `0x${(i + 1).toString(16).padStart(40, '5')}`, networkEnv: 'testnet2' },
          db
        );
      }
      let balCalls = 0;
      const flakyProv = {
        call: async ({ data }) => {
          if (data.startsWith(withdrawIface.getFunction('paused').selector)) {
            return withdrawIface.encodeFunctionResult('paused', [false]);
          }
          return '0x' + '0'.repeat(64);
        },
        getBalance: async () => {
          balCalls += 1;
          if (balCalls > 1) throw new Error('HTTP 429 Too Many Requests');
          return 0n;
        },
      };
      await relayer.sweepWatchedForwarders({
        overrideConfig: { ...relayCfg, usdtContract: '' },
        overrideProvider: flakyProv,
        overrideSigner: { provider: flakyProv },
        customDb: db,
      });
      const checkedRows = db.prepare("SELECT COUNT(*) as n FROM bridge_watched_forwarders WHERE last_checked_at > 0 AND sirius_address LIKE 'VM3TEST%'").get().n;
      assert.strictEqual(checkedRows, 1, 'Hunt #11 M-3: only the 1 forwarder whose RPC succeeded may have last_checked_at > 0');

      // (f) H-7 & M-5: shared client_ip normalizes IPv6 /64 prefixes & rejects proxy headers from untrusted public sockets!
      const ip6a = clientIp.getClientIp({
        socket: { remoteAddress: '127.0.0.1' },
        headers: { 'x-forwarded-for': '2001:db8:abcd:1234::1' },
      });
      const ip6b = clientIp.getClientIp({
        socket: { remoteAddress: '127.0.0.1' },
        headers: { 'x-forwarded-for': '2001:db8:abcd:1234:ffff:ffff:ffff:ffff' },
      });
      assert.strictEqual(ip6a, '2001:0db8:abcd:1234::/64');
      assert.strictEqual(ip6a, ip6b, 'Two addresses in same IPv6 /64 must share one rate-limit & WS bucket');
      const spoofedDirect = clientIp.getClientIp({
        socket: { remoteAddress: '203.0.113.55' }, // Public direct peer (NOT a trusted proxy!)
        headers: { 'x-forwarded-for': '198.51.100.1', 'cf-connecting-ip': '198.51.100.2' },
      }, { TRUST_PROXY: 'true', TRUST_CLOUDFLARE_PROXY: 'true' });
      assert.strictEqual(spoofedDirect, '203.0.113.55', 'Must ignore proxy headers from untrusted public remote socket');
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await test('38. Hunt #12/#14 (rc-6): On-host watchtower holds cursor on inconclusive, invalid Sirius deposit persists FAILED_PERMANENT, and quantized deadline <= 60m TTL', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sirius-rc6-bridge-'));
    const db = clobDb.getDb(path.join(tmpDir, 'clob.db'));
    try {
      const watchtower = require('../dashboard/bridge_watchtower');
      const quorum = require('../dashboard/bsc_bridge_quorum');
      const vaultAddr = '0x1602f94cB0e3A989F2C6e3bAd99c2C85b21860f3';
      const vIface = new ethers.Interface(require('../dashboard/bridge_abi.json').vaultAbi);
      const enc = vIface.encodeEventLog('Withdrawn', [
        '0x' + 'aa'.repeat(32),
        ethers.ZeroAddress,
        '0xC2be0F77ff7688437e276Ab52F91d830185E5B83',
        ethers.parseEther('0.05'),
        ethers.parseEther('0.002'),
        ethers.parseEther('0.048'),
        '0x750aA6c7B8Ca31c32d52bfA22b4db2F51411b18C',
      ]);
      const fakeLog = {
        address: vaultAddr,
        blockNumber: 9990,
        transactionHash: '0x' + '77'.repeat(32),
        topics: enc.topics,
        data: enc.data,
      };
      const mockProv = {
        getBlockNumber: async () => 10000,
        getLogs: async ({ fromBlock, toBlock }) => (9990 >= fromBlock && 9990 <= toBlock ? [fakeLog] : []),
      };
      const alerts1 = [];
      const r1 = await watchtower.auditRecentBscWithdrawalsAgainstSirius({
        overrideConfig: { networkEnv: 'testnet2', vaultAddress: vaultAddr },
        overrideBscProvider: mockProv,
        overrideSiriusCheckFn: async () => ({ exists: null, reason: 'ALL_SIRIUS_NODES_UNREACHABLE' }),
        alertFn: async (t, b) => { alerts1.push({ t, b }); },
        customDb: db,
      });
      assert.strictEqual(r1.inconclusive.length, 1);
      assert.strictEqual(r1.cursorBlock, 9989, 'Cursor must be held at firstInconclusiveBlock - 1 (9989)');
      assert.strictEqual(alerts1.length, 1, 'Must alert loudly on inconclusive Sirius RPC check');
      // Tick 2: Sirius recovers -> re-scans block 9990 and catches forged withdrawal!
      const alerts2 = [];
      const r2 = await watchtower.auditRecentBscWithdrawalsAgainstSirius({
        overrideConfig: { networkEnv: 'testnet2', vaultAddress: vaultAddr },
        overrideBscProvider: mockProv,
        overrideSiriusCheckFn: async () => ({ exists: false, reason: 'NOT_FOUND_ON_SIRIUS' }),
        alertFn: async (t, b) => { alerts2.push({ t, b }); },
        customDb: db,
      });
      assert.strictEqual(r2.unmatched.length, 1, 'Tick 2 must re-audit block 9990 and catch unmatched withdrawal');
      assert.strictEqual(r2.cursorBlock, 10000);
      assert.strictEqual(alerts2.length, 1);

      // (b) Hunt #12 M-2: INVALID_SIRIUS_ADDRESS persists FAILED_PERMANENT tracking row in SQLite
      const depEnc = vIface.encodeEventLog('Deposited', [
        1n,
        ethers.ZeroAddress,
        '0xC2be0F77ff7688437e276Ab52F91d830185E5B83',
        ethers.parseEther('0.1'),
        100_000n,
        'VB3QOFNGGL7DENKPBW2RO3OVIXLOVLQ5F5WLG4XF', // bad checksum (E -> F)
      ]);
      const depTxHash = '0x' + '88'.repeat(32);
      const depProv = {
        getBlockNumber: async () => 500,
        getTransactionReceipt: async () => ({
          status: 1,
          blockNumber: 480,
          from: '0xC2be0F77ff7688437e276Ab52F91d830185E5B83',
          logs: [{ address: vaultAddr, topics: depEnc.topics, data: depEnc.data }],
        }),
      };
      const depRes = await quorum.verifyAndIndexBscVaultDeposit(depTxHash, {
        overrideProvider: depProv,
        overrideConfig: {
          networkEnv: 'testnet2',
          siriusNetworkType: 168,
          vaultAddress: vaultAddr,
          usdtContract: '0x337610d27c682E347C9cD60BD4b3b107C9d34dDd',
          minBscConfirmations: 15,
        },
        customDb: db,
      });
      assert.strictEqual(depRes.ok, false);
      assert.strictEqual(depRes.code, 'INVALID_SIRIUS_ADDRESS');
      assert.ok(depRes.invalidDeposit && depRes.invalidDeposit.transferId.startsWith('DEP_INVALID_'));
      const savedBad = db.prepare('SELECT status, error_message FROM bridge_transfers WHERE transfer_id = ?').get(depRes.invalidDeposit.transferId);
      assert.strictEqual(savedBad.status, 'FAILED_PERMANENT');
      assert.ok(savedBad.error_message.includes('INVALID_SIRIUS_ADDRESS'));

      // (c) Hunt #14 L-2: Default quantized withdrawal deadline strictly <= now + 3600s (WITHDRAW_PROOF_TTL_SEC)
      const qWallets = [1, 2, 3].map((i) => {
        const w = ethers.Wallet.createRandom();
        return { nodeName: `node${i}`, address: w.address, wallet: w };
      });
      const nowBefore = Math.floor(Date.now() / 1000);
      const qSigned = await quorum.signWithdrawalQuorum(
        {
          siriusTxHash: 'bb'.repeat(32),
          token: 'BNB',
          recipient: '0xC2be0F77ff7688437e276Ab52F91d830185E5B83',
          amountWei: ethers.parseEther('0.05').toString(),
          feeWei: ethers.parseEther('0.002').toString(),
        },
        {
          overrideConfig: {
            networkEnv: 'testnet2',
            bscChainId: 97,
            vaultAddress: vaultAddr,
            threshold: 2,
            tokens: {
              BNB: {
                symbol: 'BNB',
                bscTokenAddress: ethers.ZeroAddress,
                feeBps: 10,
                minFeeAtomic: 2_000n,
                maxSingleWithdrawAtomic: 1_000_000n,
              },
            },
          },
          overrideWallets: qWallets,
        }
      );
      assert.strictEqual(qSigned.ok, true, `signWithdrawalQuorum failed: ${qSigned.error}`);
      const leadSec = Number(qSigned.value.deadline) - nowBefore;
      assert.ok(leadSec >= 900 && leadSec <= 3605, `Quantized withdrawal deadline lead must be <= 60m TTL (got ${leadSec}s)`);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await test('39. rc-7 Day-0 Mainnet & Ops Hardening: asymmetric Mainnet boot blocked, relayer gates Mainnet on ready, WAL-safe setpriv backup & expanded disk key audit', async () => {
    const quorum = require('../dashboard/bsc_bridge_quorum');
    const relayer = require('../dashboard/bridge_relayer');
    const deployedMainnetCfg = {
      isMainnet: true,
      networkEnv: 'mainnet',
      threshold: 2,
      contractsDeployed: true,
      ready: false,
      minBscConfirmations: 20,
      minSiriusConfirmations: 4,
      bscRpcUrls: ['https://bsc-dataseed.binance.org', 'https://bsc-rpc.publicnode.com'],
    };
    const fullMainnetEnv = {
      BRIDGE_MODE: 'single_host_capped',
      BSC_MAINNET_RPC_URLS: 'https://bsc-dataseed.binance.org,https://bsc-rpc.publicnode.com',
      BSC_MAINNET_BNB_MAX_SINGLE: '0.25',
      BSC_MAINNET_USDT_MAX_SINGLE: '100',
      BSC_MAINNET_BNB_MAX_DAILY: '1',
      BSC_MAINNET_USDT_MAX_DAILY: '500',
      BSC_MAINNET_BNB_MAX_TOTAL_DEPOSIT: '5',
      BSC_MAINNET_USDT_MAX_TOTAL_DEPOSIT: '2500',
      SIRIUS_MAINNET_BNB_HOT_FLOAT_LIMIT: '2',
      SIRIUS_MAINNET_USDT_HOT_FLOAT_LIMIT: '1000',
      BSC_SIGNER_ENDPOINTS: 'http://bsc-signer-1:7001,http://bsc-signer-2:7002,http://bsc-signer-3:7003',
    };
    assert.throws(
      () => quorum.assertMainnetSingleHostCappedBoot(deployedMainnetCfg, fullMainnetEnv),
      /BSC_MAINNET_BRIDGE_ENABLED is not "true"/
    );
    const enabledRes = quorum.assertMainnetSingleHostCappedBoot(
      { ...deployedMainnetCfg, ready: true },
      { ...fullMainnetEnv, BSC_MAINNET_BRIDGE_ENABLED: 'true' }
    );
    assert.strictEqual(enabledRes.ok, true);

    const swSkip = await relayer.sweepWatchedForwarders({ overrideConfig: deployedMainnetCfg });
    assert.strictEqual(swSkip.skipped, true, 'Mainnet forwarder sweep must skip when ready=false');
    const depSkip = await relayer.scanAndSettleBscDeposits({ overrideConfig: deployedMainnetCfg });
    assert.strictEqual(depSkip.skipped, true, 'Mainnet deposit scan must skip when ready=false');

    const backupSrc = fs.readFileSync(path.join(__dirname, 'backup_encrypted.sh'), 'utf8');
    assert.ok(backupSrc.includes('sqlite_backup_as_owner') && backupSrc.includes('setpriv'), 'backup_encrypted.sh must run sqlite3 as DB owner UID:GID');
    const auditSrc = fs.readFileSync(path.join(__dirname, 'check_no_keys_on_disk.sh'), 'utf8');
    assert.ok(auditSrc.includes('BSC_BRIDGE_ADMIN_PK') && auditSrc.includes('AGE-SECRET-KEY-'), 'check_no_keys_on_disk.sh must catch offline governance & age private keys');
  });

  await test('40. rc-8 (Hunt #17 M-1/L-1/L-2/I-1 & Hunt #16 I-2): Strict Mainnet cap/threshold fail-closed, compose-aware backup, UFW IP guard & majority deploy threshold', async () => {
    const quorum = require('../dashboard/bsc_bridge_quorum');
    const savedKeys = [
      'SIRIUS_NETWORK', 'BRIDGE_MODE', 'BSC_MAINNET_BRIDGE_ENABLED', 'BSC_BRIDGE_THRESHOLD',
      'BSC_MAINNET_VAULT_ADDRESS', 'BSC_MAINNET_FACTORY_ADDRESS', 'BSC_MAINNET_RPC_URLS',
      'SIRIUS_USDT_MOSAIC_ID', 'SIRIUS_BNB_MOSAIC_ID', 'SIRIUS_MAINNET_BRIDGE_ADDRESS',
      'BSC_MAINNET_BNB_MAX_SINGLE', 'BSC_MAINNET_BNB_MAX_DAILY', 'BSC_MAINNET_BNB_MAX_TOTAL_DEPOSIT',
      'SIRIUS_MAINNET_BNB_HOT_FLOAT_LIMIT', 'BSC_MAINNET_USDT_MAX_SINGLE', 'BSC_MAINNET_USDT_MAX_DAILY',
      'BSC_MAINNET_USDT_MAX_TOTAL_DEPOSIT', 'SIRIUS_MAINNET_USDT_HOT_FLOAT_LIMIT', 'BSC_SIGNER_ENDPOINTS',
    ];
    const savedEnv = Object.fromEntries(savedKeys.map((k) => [k, process.env[k]]));
    const canonicalMainnetEnv = {
      SIRIUS_NETWORK: 'mainnet',
      BRIDGE_MODE: 'single_host_capped',
      BSC_MAINNET_BRIDGE_ENABLED: 'true',
      BSC_BRIDGE_THRESHOLD: '2',
      BSC_MAINNET_VAULT_ADDRESS: '0x1602f94cB0e3A989F2C6e3bAd99c2C85b21860f3',
      BSC_MAINNET_FACTORY_ADDRESS: '0xE71D982122d597842aA8Bee924de26250DbA8132',
      BSC_MAINNET_RPC_URLS: 'https://bsc-dataseed.binance.org,https://bsc-rpc.publicnode.com',
      SIRIUS_USDT_MOSAIC_ID: 'AAAAAAAAAAAAAAAA',
      SIRIUS_BNB_MOSAIC_ID: 'BBBBBBBBBBBBBBBB',
      SIRIUS_MAINNET_BRIDGE_ADDRESS: 'XC46DFR25R5EWJWR32E4TFOYC57VXFNPKAASJTLV',
      BSC_MAINNET_BNB_MAX_SINGLE: '0.25',
      BSC_MAINNET_BNB_MAX_DAILY: '1',
      BSC_MAINNET_BNB_MAX_TOTAL_DEPOSIT: '5',
      SIRIUS_MAINNET_BNB_HOT_FLOAT_LIMIT: '2',
      BSC_MAINNET_USDT_MAX_SINGLE: '100',
      BSC_MAINNET_USDT_MAX_DAILY: '500',
      BSC_MAINNET_USDT_MAX_TOTAL_DEPOSIT: '2500',
      SIRIUS_MAINNET_USDT_HOT_FLOAT_LIMIT: '1000',
      BSC_SIGNER_ENDPOINTS: 'http://bsc-signer-1:7001,http://bsc-signer-2:7002',
    };
    try {
      // M-1: Non-canonical caps (".25", "1e0", "0,5", "0.0000001") MUST NOT inflate to defaults & MUST fail boot!
      for (const badVal of ['.25', '1e0', '0,5', '0.0000001']) {
        Object.assign(process.env, canonicalMainnetEnv, { BSC_MAINNET_USDT_MAX_SINGLE: badVal });
        const cfgBad = quorum.getActiveBridgeConfig();
        assert.strictEqual(cfgBad.tokens.USDT.maxSingleWithdrawAtomic, 0n, `Malformed cap "${badVal}" must parse to 0n (fail-closed), never 100 USDT default`);
        assert.throws(
          () => quorum.assertMainnetSingleHostCappedBoot(cfgBad, process.env, { secretsDir: null }),
          /canonical decimal up to 6 decimals/,
          `Boot guard must reject non-canonical cap "${badVal}"`
        );
      }
      // L-1: Garbage or sub-2 BSC_BRIDGE_THRESHOLD MUST fail closed on Mainnet (threshold=0, ready=false, boot throws)
      for (const badThresh of ['two', '1', '0', '2.5']) {
        Object.assign(process.env, canonicalMainnetEnv, { BSC_BRIDGE_THRESHOLD: badThresh });
        const cfgBadT = quorum.getActiveBridgeConfig();
        assert.strictEqual(cfgBadT.threshold, 0, `Invalid Mainnet threshold "${badThresh}" must fail closed to 0`);
        assert.strictEqual(cfgBadT.ready, false, `Invalid Mainnet threshold "${badThresh}" must keep ready=false`);
        assert.throws(
          () => quorum.assertMainnetSingleHostCappedBoot(cfgBadT, process.env, { secretsDir: null }),
          /BSC_BRIDGE_THRESHOLD must be an integer >= 2/
        );
      }
      // Canonical config passes cleanly
      Object.assign(process.env, canonicalMainnetEnv);
      const cfgOk = quorum.getActiveBridgeConfig();
      assert.strictEqual(cfgOk.threshold, 2);
      assert.strictEqual(cfgOk.ready, true);
      assert.strictEqual(quorum.assertMainnetSingleHostCappedBoot(cfgOk, process.env, { secretsDir: null }).ok, true);
    } finally {
      for (const k of savedKeys) {
        if (savedEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[k];
      }
    }

    // L-2, I-1, Hunt #16 I-2 static invariants
    const backupSrc = fs.readFileSync(path.join(__dirname, 'backup_encrypted.sh'), 'utf8');
    assert.ok(backupSrc.includes('SIRIUS_COMPOSE_FILE') && backupSrc.includes('LIVE_DB_MOUNT'), 'backup_encrypted.sh must be compose/container-mount aware');
    const setupSrc = fs.readFileSync(path.join(__dirname, 'setup_server.sh'), 'utf8');
    assert.ok(setupSrc.includes('Refusing wildcard SSH IP'), 'setup_server.sh must reject wildcard OPERATOR_IP');
    const deploySrc = fs.readFileSync(path.join(__dirname, '../contracts/bsc-bridge/scripts/deploy.js'), 'utf8');
    assert.ok(deploySrc.includes('Math.floor(rawValidators.length / 2) + 1'), 'deploy.js must use strict majority threshold default on Mainnet');
    assert.ok(deploySrc.includes('parseStrictCanonicalPositiveEther'), 'deploy.js must use strict canonical decimal cap parser matching runtime');
  });

  await test('41. rc-9 (Hunt #18/#19 & Review H-1/H-2/M-1..M-5/L-3): Multi-RPC Mainnet deposits, strict confirmations & signer agreement, 3-miss watchtower streak & hygiene', async () => {
    const quorum = require('../dashboard/bsc_bridge_quorum');
    const daemon = require('../dashboard/bsc_evm_signer_daemon');
    const relayer = require('../dashboard/bridge_relayer');
    const watchtower = require('../dashboard/bridge_watchtower');
    const bridgeAlerts = require('../dashboard/bridge_alerts');

    const savedKeys = [
      'SIRIUS_NETWORK', 'BRIDGE_MODE', 'BSC_MAINNET_BRIDGE_ENABLED', 'BSC_BRIDGE_THRESHOLD',
      'BSC_MAINNET_VAULT_ADDRESS', 'BSC_MAINNET_FACTORY_ADDRESS', 'BSC_MAINNET_RPC_URLS',
      'SIRIUS_USDT_MOSAIC_ID', 'SIRIUS_BNB_MOSAIC_ID', 'SIRIUS_MAINNET_BRIDGE_ADDRESS',
      'SIRIUS_MAINNET_HOT_FLOAT_ADDRESS', 'SIRIUS_MAINNET_COLD_ISSUER_ADDRESS',
      'BSC_MAINNET_BNB_MAX_SINGLE', 'BSC_MAINNET_BNB_MAX_DAILY', 'BSC_MAINNET_BNB_MAX_TOTAL_DEPOSIT',
      'SIRIUS_MAINNET_BNB_HOT_FLOAT_LIMIT', 'BSC_MAINNET_USDT_MAX_SINGLE', 'BSC_MAINNET_USDT_MAX_DAILY',
      'BSC_MAINNET_USDT_MAX_TOTAL_DEPOSIT', 'SIRIUS_MAINNET_USDT_HOT_FLOAT_LIMIT', 'BSC_SIGNER_ENDPOINTS',
      'BSC_BRIDGE_MIN_CONFIRMATIONS', 'SIRIUS_BRIDGE_MIN_CONFIRMATIONS', 'SIRIUS_SIGNER_MIN_RPC_AGREEMENT',
      'SIRIUS_SIGNER_RPC_URLS',
    ];
    const savedEnv = Object.fromEntries(savedKeys.map((k) => [k, process.env[k]]));
    const baseMainnet = {
      SIRIUS_NETWORK: 'mainnet',
      BRIDGE_MODE: 'single_host_capped',
      BSC_MAINNET_BRIDGE_ENABLED: 'true',
      BSC_BRIDGE_THRESHOLD: '2',
      BSC_MAINNET_VAULT_ADDRESS: '0x1602f94cB0e3A989F2C6e3bAd99c2C85b21860f3',
      BSC_MAINNET_FACTORY_ADDRESS: '0xE71D982122d597842aA8Bee924de26250DbA8132',
      BSC_MAINNET_RPC_URLS: 'https://bsc-dataseed.binance.org,https://bsc-rpc.publicnode.com',
      SIRIUS_USDT_MOSAIC_ID: 'AAAAAAAAAAAAAAAA',
      SIRIUS_BNB_MOSAIC_ID: 'BBBBBBBBBBBBBBBB',
      SIRIUS_MAINNET_BRIDGE_ADDRESS: 'XC4BBFQOAJNFV6BGQPRAXSPIT62FFSMXQ2YPRBAY',
      SIRIUS_MAINNET_HOT_FLOAT_ADDRESS: 'XC4BBFQOAJNFV6BGQPRAXSPIT62FFSMXQ2YPRBAY',
      SIRIUS_MAINNET_COLD_ISSUER_ADDRESS: 'XC4BBFQOAJNFV6BGQPRAXSPIT62FFSMXQ2YPRBAY',
      BSC_MAINNET_BNB_MAX_SINGLE: '0.25',
      BSC_MAINNET_BNB_MAX_DAILY: '1',
      BSC_MAINNET_BNB_MAX_TOTAL_DEPOSIT: '5',
      SIRIUS_MAINNET_BNB_HOT_FLOAT_LIMIT: '2',
      BSC_MAINNET_USDT_MAX_SINGLE: '100',
      BSC_MAINNET_USDT_MAX_DAILY: '500',
      BSC_MAINNET_USDT_MAX_TOTAL_DEPOSIT: '2500',
      SIRIUS_MAINNET_USDT_HOT_FLOAT_LIMIT: '1000',
      BSC_SIGNER_ENDPOINTS: 'http://bsc-signer-1:7001,http://bsc-signer-2:7002',
      SIRIUS_SIGNER_RPC_URLS: 'https://arcturus.xpxsirius.io,https://aldebaran.xpxsirius.io,https://betelgeuse.xpxsirius.io',
    };
    const tmpDbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc9-test-'));
    try {
      // 1. H-1: Plaintext http:// or single BSC RPC fails closed on Mainnet
      for (const badRpc of ['http://rpc.attacker.example', 'https://bsc-dataseed.binance.org', 'https://user:pass@bsc-rpc.publicnode.com,https://bsc-dataseed.binance.org']) {
        Object.assign(process.env, baseMainnet, { BSC_MAINNET_RPC_URLS: badRpc });
        delete process.env.BSC_BRIDGE_MIN_CONFIRMATIONS;
        delete process.env.SIRIUS_BRIDGE_MIN_CONFIRMATIONS;
        const c = quorum.getActiveBridgeConfig();
        assert.strictEqual(c.ready, false, `Bad Mainnet RPC "${badRpc}" must keep ready=false`);
        assert.throws(() => quorum.assertMainnetSingleHostCappedBoot(c, process.env, { secretsDir: null }), /BSC_MAINNET_RPC_URLS/);
      }

      // 2. M-2 (Hunt #18 M-1): Bad confirmation env vars fail closed (finite MAX_SAFE_INTEGER, ready=false, boot throws)
      for (const which of ['BSC_BRIDGE_MIN_CONFIRMATIONS', 'SIRIUS_BRIDGE_MIN_CONFIRMATIONS']) {
        for (const badVal of ['0', ' ', '-5', 'abc', '5x']) {
          Object.assign(process.env, baseMainnet);
          delete process.env.BSC_BRIDGE_MIN_CONFIRMATIONS;
          delete process.env.SIRIUS_BRIDGE_MIN_CONFIRMATIONS;
          process.env[which] = badVal;
          const c = quorum.getActiveBridgeConfig();
          assert.strictEqual(c.ready, false, `${which}=${JSON.stringify(badVal)} must keep ready=false`);
          assert.strictEqual(Number.isFinite(c.minBscConfirmations), true);
          assert.strictEqual(Number.isFinite(c.minSiriusConfirmations), true);
          assert.strictEqual(1 >= c.minBscConfirmations, false);
          assert.strictEqual(0 < c.minSiriusConfirmations, true);
          assert.throws(() => quorum.assertMainnetSingleHostCappedBoot(c, process.env, { secretsDir: null }));
        }
      }

      // 3. H-1: Multi-RPC deposit verification refuses single forged provider on Mainnet, succeeds when 2 agree
      Object.assign(process.env, baseMainnet);
      delete process.env.BSC_BRIDGE_MIN_CONFIRMATIONS;
      delete process.env.SIRIUS_BRIDGE_MIN_CONFIRMATIONS;
      const validMainCfg = quorum.getActiveBridgeConfig();
      assert.strictEqual(validMainCfg.ready, true);
      const db = clobDb.getDb(path.join(tmpDbDir, 'dep.db'));
      const iface = new ethers.Interface(quorum.BRIDGE_ABI.vaultAbi);
      const fakeHash = '0x' + 'ef'.repeat(32);
      const evLog = iface.encodeEventLog('Deposited', [
        999001n,
        validMainCfg.tokens.USDT.bscTokenAddress,
        '0x71c8363837918a02b9131939994522411a8373b0',
        100_000_000n * 1_000_000_000_000n,
        100_000_000n,
        'XC4BBFQOAJNFV6BGQPRAXSPIT62FFSMXQ2YPRBAY',
      ]);
      const logEntry = {
        address: validMainCfg.vaultAddress,
        transactionHash: fakeHash,
        blockNumber: 999500,
        logIndex: 0,
        topics: evLog.topics,
        data: evLog.data,
      };
      const rogueProv = {
        getBlockNumber: async () => 1000000,
        getTransactionReceipt: async () => ({ status: 1, blockNumber: 999500, blockHash: '0x' + '11'.repeat(32), logs: [logEntry] }),
      };
      const honestMissingProv = {
        getBlockNumber: async () => 1000000,
        getTransactionReceipt: async () => null,
      };
      const singleRefused = await quorum.verifyAndIndexBscVaultDeposit(fakeHash, {
        overrideProvider: rogueProv,
        overrideConfig: { ...validMainCfg, siriusNetworkType: 184 },
        customDb: db,
      });
      assert.strictEqual(singleRefused.ok, false);
      assert.strictEqual(singleRefused.code, 'INSUFFICIENT_BSC_RPC_AGREEMENT');

      const rogueVsHonest = await quorum.verifyAndIndexBscVaultDeposit(fakeHash, {
        overrideProviders: [rogueProv, honestMissingProv],
        overrideConfig: { ...validMainCfg, siriusNetworkType: 184 },
        customDb: db,
      });
      assert.strictEqual(rogueVsHonest.ok, false);
      assert.strictEqual(rogueVsHonest.code, 'INSUFFICIENT_BSC_RPC_AGREEMENT');

      const twoAgree = await quorum.verifyAndIndexBscVaultDeposit(fakeHash, {
        overrideProviders: [rogueProv, rogueProv],
        overrideConfig: { ...validMainCfg, siriusNetworkType: 184 },
        customDb: db,
      });
      assert.strictEqual(twoAgree.ok, true);
      assert.strictEqual(twoAgree.finalConfirmed, true);

      // 4. M-1 (Hunt #19 L-1): Signer daemon rejects invalid/sub-2 SIRIUS_SIGNER_MIN_RPC_AGREEMENT on Mainnet
      for (const badAgree of ['abc', '0', '1', '2x', ' ']) {
        process.env.SIRIUS_SIGNER_MIN_RPC_AGREEMENT = badAgree;
        assert.throws(
          () =>
            daemon.createBscEvmSignerServer({
              nodeName: 'rc9-test-signer',
              overrideConfig: validMainCfg,
              privateKey: '0x' + '11'.repeat(32),
              authToken: 'rc9-test-auth-token-1234567890',
              dbPath: path.join(tmpDbDir, `s-${badAgree.replace(/[^a-z0-9]/gi, '_')}.db`),
              quietStartup: true,
            }),
          /SIRIUS_SIGNER_MIN_RPC_AGREEMENT/
        );
      }
      delete process.env.SIRIUS_SIGNER_MIN_RPC_AGREEMENT;

      // 5. M-3 (Hunt #19 L-2): On-host PoR watchtower requires 3 consecutive missing-telemetry misses on Mainnet
      watchtower.resetMissingTelemetryStreakForTests();
      quorum.setBridgeCircuitBreaker(false, null, { networkEnv: 'mainnet', customDb: db });
      const vaultIface = new ethers.Interface(quorum.BRIDGE_ABI.vaultAbi);
      const snapEncoded = vaultIface.encodeFunctionResult('getReserveSnapshot', [
        ethers.parseEther('1000'), 0n, ethers.parseEther('1000'), 1_000_000_000_000n, 1_000_000_000_000n, false,
      ]);
      const mockBscProv = { call: async () => snapEncoded, getBlockNumber: async () => 10_000_000 };
      const missingBnbCfg = {
        ...validMainCfg,
        tokens: {
          ...validMainCfg.tokens,
          BNB: { ...validMainCfg.tokens.BNB, siriusMosaicId: '' },
        },
      };
      const miss1 = await watchtower.runReservesAudit({
        overrideConfig: missingBnbCfg,
        overrideBscProvider: mockBscProv,
        overrideSiriusSupply: { USDT: 500_000_000n },
        overrideSiriusInventory: { USDT: 0n },
        autoPauseOnDeficit: true,
        customDb: db,
      });
      assert.strictEqual(miss1.circuitBreaker.tripped, false, '1st transient miss must NOT trip persistent breaker');
      assert.strictEqual(miss1.consecutiveMissingStreak, 1);

      const miss2 = await watchtower.runReservesAudit({
        overrideConfig: missingBnbCfg,
        overrideBscProvider: mockBscProv,
        overrideSiriusSupply: { USDT: 500_000_000n },
        overrideSiriusInventory: { USDT: 0n },
        autoPauseOnDeficit: true,
        customDb: db,
      });
      assert.strictEqual(miss2.circuitBreaker.tripped, false, '2nd transient miss must NOT trip persistent breaker');
      assert.strictEqual(miss2.consecutiveMissingStreak, 2);

      const miss3 = await watchtower.runReservesAudit({
        overrideConfig: missingBnbCfg,
        overrideBscProvider: mockBscProv,
        overrideSiriusSupply: { USDT: 500_000_000n },
        overrideSiriusInventory: { USDT: 0n },
        autoPauseOnDeficit: true,
        customDb: db,
      });
      assert.strictEqual(miss3.circuitBreaker.tripped, true, '3rd consecutive miss MUST trip persistent Mainnet breaker');
      assert.strictEqual(miss3.consecutiveMissingStreak, 3);
      quorum.setBridgeCircuitBreaker(false, null, { networkEnv: 'mainnet', customDb: db });
      watchtower.resetMissingTelemetryStreakForTests();

      // 6. H-2 / M-4 / M-5 / L-3 static assertions
      assert.strictEqual(fs.existsSync(path.join(__dirname, '../deploy/validator-node/executor/grpc_vm_server.js')), false, 'Stale deploy/validator-node/executor must be removed');
      assert.strictEqual(bridgeAlerts.maskAddressForAlert('XC4BBFQOAJNFV6BGQPRAXSPIT62FFSMXQ2YPRBAY'), 'XC4BBF...RBAY');
      const serverSrc = fs.readFileSync(path.join(__dirname, '../dashboard/server.js'), 'utf8');
      assert.strictEqual(serverSrc.includes('initialAdminKey.slice(0, 8)'), false, 'Must not log partial admin_secret.key to stdout');
      assert.ok(serverSrc.includes('Query parameter "address" is required'), '/api/bridge/transfers must require address for public callers');
      db.close();
      void relayer;
    } finally {
      for (const k of savedKeys) {
        if (savedEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[k];
      }
      try { fs.rmSync(tmpDbDir, { recursive: true, force: true }); } catch (_) {}
    }
  });

  await test('42. rc-10 (Hunt #20 B-1/B-2/B-3 & Hunt #21 M-2/L-4/L-6): distinct-host BSC RPC dedupe, B-3 failover, USDT sweep parity & update_sirius -s check', async () => {
    const fs = require('fs');
    const path = require('path');
    const quorum = require('../dashboard/bsc_bridge_quorum');
    const clobDb = require('../dashboard/clob_db');
    // 1. B-2: Same-host different-path BSC RPC URLs collapse to 1 -> rejected on Mainnet
    const saved = {};
    const keys = [
      'SIRIUS_NETWORK', 'BRIDGE_MODE', 'BSC_MAINNET_BRIDGE_ENABLED', 'BSC_MAINNET_RPC_URLS',
      'BSC_MAINNET_VAULT_ADDRESS', 'BSC_MAINNET_FACTORY_ADDRESS', 'BSC_MAINNET_TIMELOCK_ADDRESS',
      'SIRIUS_USDT_MOSAIC_ID', 'SIRIUS_BNB_MOSAIC_ID', 'SIRIUS_MAINNET_BRIDGE_ADDRESS',
      'SIRIUS_MAINNET_HOT_FLOAT_ADDRESS', 'SIRIUS_MAINNET_COLD_ISSUER_ADDRESS',
      'BSC_MAINNET_BNB_MAX_SINGLE', 'BSC_MAINNET_BNB_MAX_DAILY', 'BSC_MAINNET_BNB_MAX_TOTAL_DEPOSIT',
      'SIRIUS_MAINNET_BNB_HOT_FLOAT_LIMIT', 'BSC_MAINNET_USDT_MAX_SINGLE', 'BSC_MAINNET_USDT_MAX_DAILY',
      'BSC_MAINNET_USDT_MAX_TOTAL_DEPOSIT', 'SIRIUS_MAINNET_USDT_HOT_FLOAT_LIMIT', 'BSC_BRIDGE_THRESHOLD',
    ];
    for (const k of keys) saved[k] = process.env[k];
    try {
      Object.assign(process.env, {
        SIRIUS_NETWORK: 'mainnet',
        BRIDGE_MODE: 'single_host_capped',
        BSC_MAINNET_BRIDGE_ENABLED: 'true',
        BSC_MAINNET_VAULT_ADDRESS: '0x1602f94cB0e3A989F2C6e3bAd99c2C85b21860f3',
        BSC_MAINNET_FACTORY_ADDRESS: '0xE71D982122d597842aA8Bee924de26250DbA8132',
        BSC_MAINNET_TIMELOCK_ADDRESS: '0x8D06a6D31B625FD143deE45179e21B7E324EB9a0',
        BSC_MAINNET_RPC_URLS: 'https://bsc.example.com/rpc/a,https://bsc.example.com/rpc/b',
        SIRIUS_USDT_MOSAIC_ID: 'AAAAAAAAAAAAAAAA',
        SIRIUS_BNB_MOSAIC_ID: 'BBBBBBBBBBBBBBBB',
        SIRIUS_MAINNET_BRIDGE_ADDRESS: 'XC46DFR25R5EWJWR32E4TFOYC57VXFNPKAASJTLV',
        SIRIUS_MAINNET_HOT_FLOAT_ADDRESS: 'XCVBGX22LJSOBSXNYNCD5DTGEBSSGTNYWWA6N3HR',
        SIRIUS_MAINNET_COLD_ISSUER_ADDRESS: 'XC46DFR25R5EWJWR32E4TFOYC57VXFNPKAASJTLV',
        BSC_MAINNET_BNB_MAX_SINGLE: '0.25',
        BSC_MAINNET_BNB_MAX_DAILY: '1',
        BSC_MAINNET_BNB_MAX_TOTAL_DEPOSIT: '5',
        SIRIUS_MAINNET_BNB_HOT_FLOAT_LIMIT: '2',
        BSC_MAINNET_USDT_MAX_SINGLE: '100',
        BSC_MAINNET_USDT_MAX_DAILY: '500',
        BSC_MAINNET_USDT_MAX_TOTAL_DEPOSIT: '2500',
        SIRIUS_MAINNET_USDT_HOT_FLOAT_LIMIT: '1000',
        BSC_BRIDGE_THRESHOLD: '2',
      });
      const sameHostCfg = quorum.getActiveBridgeConfig();
      assert.strictEqual(sameHostCfg.bscRpcUrls.length, 1, 'Same-host two-path URLs must dedupe to 1');
      assert.throws(() => quorum.assertMainnetSingleHostCappedBoot(sameHostCfg), /at least 2 distinct HTTPS/);

      // Loopback/private IP HTTPS URLs must also be rejected on Mainnet
      process.env.BSC_MAINNET_RPC_URLS = 'https://127.0.0.1:8545,https://10.0.0.2:8545';
      const privCfg = quorum.getActiveBridgeConfig();
      assert.strictEqual(privCfg.bscRpcUrls.length, 0, 'Loopback/RFC1918 HTTPS URLs must be rejected on Mainnet');

      // 2. B-3: requiredAgreement=1 tries 2nd provider when 1st returns not_found
      const laggingProv = { getTransactionReceipt: async () => null, getBlockNumber: async () => 100 };
      const vIface = new ethers.Interface(quorum.BRIDGE_ABI.vaultAbi);
      const testCfg = {
        ...quorum.getActiveBridgeConfig(),
        isMainnet: false,
        networkEnv: 'testnet2',
        ready: true,
        contractsDeployed: true,
        minBscRpcAgreement: 1,
        minBscConfirmations: 1,
        vaultAddress: '0x1602f94cB0e3A989F2C6e3bAd99c2C85b21860f3',
        tokens: {
          BNB: {
            symbol: 'BNB',
            bscTokenAddress: ethers.ZeroAddress,
            siriusMosaicId: '3CC1D3CE7447B6F9',
            minDepositAtomic: 1_000n,
            maxSingleWithdrawAtomic: 10_000_000n,
            maxTotalDepositAtomic: 500_000_000n,
            feeBps: 15,
            minFeeAtomic: 2_000n,
          },
        },
      };
      const depLog = vIface.encodeEventLog('Deposited', [
        901n,
        ethers.ZeroAddress,
        '0x1111111111111111111111111111111111111111',
        ethers.parseEther('0.05'),
        50_000n,
        'VC46DFR25R5EWJWR32E4TFOYC57VXFNPKAASJTLV',
      ]);
      const freshProv = {
        getBlockNumber: async () => 120,
        getTransactionReceipt: async () => ({
          status: 1,
          blockNumber: 115,
          blockHash: '0x' + 'aa'.repeat(32),
          logs: [{ address: testCfg.vaultAddress, topics: depLog.topics, data: depLog.data }],
        }),
      };
      const tmpDbDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'rc10-b3-'));
      const tmpDb = clobDb.getDb(path.join(tmpDbDir, 'test.db'));
      try {
        const b3Res = await quorum.verifyAndIndexBscVaultDeposit('0x' + 'ee'.repeat(32), {
          overrideProviders: [laggingProv, freshProv],
          overrideConfig: testCfg,
          customDb: tmpDb,
        });
        assert.strictEqual(b3Res.ok, true, `B-3 failover must succeed via 2nd provider: ${JSON.stringify(b3Res)}`);
      } finally {
        tmpDb.close();
        try { fs.rmSync(tmpDbDir, { recursive: true, force: true }); } catch (_) {}
      }

      // 3. Static assertions for M-2 (USDT sweep parity), L-4 (update_sirius -s), L-6 (env.template)
      const relayerSrc = fs.readFileSync(path.join(__dirname, '../dashboard/bridge_relayer.js'), 'utf8');
      assert.strictEqual(
        relayerSrc.includes('verifyAndIndexBscVaultDeposit(rec.hash, { overrideProvider: provider, overrideConfig: cfg, customDb })'),
        false,
        'USDT sweep branch must not pass overrideProvider unconditionally on Mainnet'
      );
      const updSrc = fs.readFileSync(path.join(__dirname, '../scripts/update_sirius.sh'), 'utf8');
      assert.ok(updSrc.includes('[ ! -s "$RAM_DIR/bsc_bridge_validator_1_pk" ]'), 'update_sirius.sh must use -s (non-empty) gate');
      const envTpl = fs.readFileSync(path.join(__dirname, '../env.template'), 'utf8');
      for (const reqVar of [
        'CLOB_CORS_ALLOWED_ORIGINS',
        'CLOB_WS_ALLOWED_ORIGINS',
        'BSC_BRIDGE_MIN_CONFIRMATIONS',
        'SIRIUS_BRIDGE_MIN_CONFIRMATIONS',
        'SIRIUS_SIGNER_RPC_URLS',
        'SIRIUS_SIGNER_MIN_RPC_AGREEMENT',
      ]) {
        assert.ok(envTpl.includes(reqVar), `env.template must document ${reqVar}`);
      }
    } finally {
      for (const k of keys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  });

  await test('43. rc-11 (Hunts #22/#23/#25 + 5 XPX Welcome Gas Drip): M-1 alert, L-1 trailing-dot/IPv6, L-2 whitelist agreement, A-1..A-3, and welcome XPX drip', async () => {
    const fs = require('fs');
    const path = require('path');
    const os = require('os');
    const quorum = require('../dashboard/bsc_bridge_quorum');
    const relayer = require('../dashboard/bridge_relayer');
    const clobDb = require('../dashboard/clob_db');
    const signerDaemon = require('../dashboard/bsc_evm_signer_daemon');
    const tradingCosigner = require('../dashboard/trading_account_cosigner');
    const siriusConfig = require('../dashboard/testnet2_config');

    // 1. Hunt #22 L-1: trailing-dot FQDN & IPv4-mapped IPv6 / ULA rejected on Mainnet
    const saved = {};
    const keys = [
      'SIRIUS_NETWORK', 'BRIDGE_MODE', 'BSC_MAINNET_BRIDGE_ENABLED', 'BSC_MAINNET_RPC_URLS',
      'BSC_MAINNET_VAULT_ADDRESS', 'BSC_MAINNET_FACTORY_ADDRESS', 'BSC_MAINNET_TIMELOCK_ADDRESS',
      'SIRIUS_USDT_MOSAIC_ID', 'SIRIUS_BNB_MOSAIC_ID', 'SIRIUS_MAINNET_BRIDGE_ADDRESS',
      'SIRIUS_MAINNET_HOT_FLOAT_ADDRESS', 'SIRIUS_MAINNET_COLD_ISSUER_ADDRESS',
      'BSC_MAINNET_BNB_MAX_SINGLE', 'BSC_MAINNET_BNB_MAX_DAILY', 'BSC_MAINNET_BNB_MAX_TOTAL_DEPOSIT',
      'SIRIUS_MAINNET_BNB_HOT_FLOAT_LIMIT', 'BSC_MAINNET_USDT_MAX_SINGLE', 'BSC_MAINNET_USDT_MAX_DAILY',
      'BSC_MAINNET_USDT_MAX_TOTAL_DEPOSIT', 'SIRIUS_MAINNET_USDT_HOT_FLOAT_LIMIT', 'BSC_BRIDGE_THRESHOLD',
      'BRIDGE_WELCOME_XPX_DRIP', 'BRIDGE_TELEGRAM_BOT_TOKEN', 'BRIDGE_TELEGRAM_CHAT_ID',
    ];
    for (const k of keys) saved[k] = process.env[k];
    const origFetch = global.fetch;
    try {
      Object.assign(process.env, {
        SIRIUS_NETWORK: 'mainnet',
        BRIDGE_MODE: 'single_host_capped',
        BSC_MAINNET_BRIDGE_ENABLED: 'true',
        BSC_MAINNET_VAULT_ADDRESS: '0x1602f94cB0e3A989F2C6e3bAd99c2C85b21860f3',
        BSC_MAINNET_FACTORY_ADDRESS: '0xE71D982122d597842aA8Bee924de26250DbA8132',
        BSC_MAINNET_TIMELOCK_ADDRESS: '0x8D06a6D31B625FD143deE45179e21B7E324EB9a0',
        BSC_MAINNET_RPC_URLS: 'https://rpc.example.com,https://rpc.example.com.',
        SIRIUS_USDT_MOSAIC_ID: 'AAAAAAAAAAAAAAAA',
        SIRIUS_BNB_MOSAIC_ID: 'BBBBBBBBBBBBBBBB',
        SIRIUS_MAINNET_BRIDGE_ADDRESS: 'XC46DFR25R5EWJWR32E4TFOYC57VXFNPKAASJTLV',
        SIRIUS_MAINNET_HOT_FLOAT_ADDRESS: 'XCVBGX22LJSOBSXNYNCD5DTGEBSSGTNYWWA6N3HR',
        SIRIUS_MAINNET_COLD_ISSUER_ADDRESS: 'XC46DFR25R5EWJWR32E4TFOYC57VXFNPKAASJTLV',
        BSC_MAINNET_BNB_MAX_SINGLE: '0.25',
        BSC_MAINNET_BNB_MAX_DAILY: '1',
        BSC_MAINNET_BNB_MAX_TOTAL_DEPOSIT: '5',
        SIRIUS_MAINNET_BNB_HOT_FLOAT_LIMIT: '2',
        BSC_MAINNET_USDT_MAX_SINGLE: '100',
        BSC_MAINNET_USDT_MAX_DAILY: '500',
        BSC_MAINNET_USDT_MAX_TOTAL_DEPOSIT: '2500',
        SIRIUS_MAINNET_USDT_HOT_FLOAT_LIMIT: '1000',
        BSC_BRIDGE_THRESHOLD: '2',
      });
      const dotCfg = quorum.getActiveBridgeConfig();
      assert.strictEqual(dotCfg.bscRpcUrls.length, 1, 'Trailing-dot FQDN must dedupe to 1');
      assert.throws(() => quorum.assertMainnetSingleHostCappedBoot(dotCfg), /at least 2 distinct HTTPS/);

      process.env.BSC_MAINNET_RPC_URLS = 'https://[::ffff:127.0.0.1],https://[::ffff:127.0.0.2]';
      assert.strictEqual(quorum.getActiveBridgeConfig().bscRpcUrls.length, 0, 'IPv4-mapped IPv6 loopback must be rejected');

      process.env.BSC_MAINNET_RPC_URLS = 'https://[fd00::1],https://[fd00::2]';
      assert.strictEqual(quorum.getActiveBridgeConfig().bscRpcUrls.length, 0, 'IPv6 ULA must be rejected');

      let signerDotRejected = false;
      try {
        await signerDaemon.defaultFetchSiriusTxAndHeight('https://rpc.example.com,https://rpc.example.com.', 'AB'.repeat(32), {
          minAgreement: 2,
          isMainnet: true,
          fetchFn: async () => { throw new Error('must not fetch'); },
        });
      } catch (e) {
        signerDotRejected = /exceeds distinct configured RPC host count \(1\)/.test(e.message);
      }
      assert.strictEqual(signerDotRejected, true, 'Signer daemon must dedupe trailing-dot FQDNs');

      // 2. Hunt #22 M-1: 1-of-2 Mainnet BSC RPC outage fires positional Telegram alert cleanly
      const tgHits = [];
      process.env.BRIDGE_TELEGRAM_BOT_TOKEN = '1:rc11-test';
      process.env.BRIDGE_TELEGRAM_CHAT_ID = '-100999';
      global.fetch = async (u, o = {}) => {
        if (String(u).includes('api.telegram.org')) {
          tgHits.push(String(o.body || ''));
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        }
        return origFetch(u, o);
      };
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc11-m1-'));
      const tmpDb = clobDb.getDb(path.join(tmpDir, 't.db'));
      try {
        const outageCfg = {
          ...quorum.getActiveBridgeConfig(),
          isMainnet: true,
          networkEnv: 'mainnet',
          ready: true,
          contractsDeployed: true,
          bscChainId: 56,
          minBscConfirmations: 15,
          minBscRpcAgreement: 2,
          vaultAddress: '0x1602f94cB0e3A989F2C6e3bAd99c2C85b21860f3',
          bscRpcUrls: ['https://a.example.com', 'https://b.example.com'],
          tokens: {},
        };
        const downProv = { getBlockNumber: async () => { throw new Error('ECONNREFUSED'); } };
        const upProv = { getBlockNumber: async () => 100000 };
        let threwOutage = false;
        try {
          await relayer.scanAndSettleBscDeposits({
            overrideConfig: outageCfg,
            overrideProviders: [downProv, upProv],
            customDb: tmpDb,
          });
        } catch (e) {
          threwOutage = /INSUFFICIENT_BSC_RPC_AGREEMENT/.test(e.message);
        }
        await new Promise((r) => setTimeout(r, 50));
        assert.strictEqual(threwOutage, true);
        assert.ok(tgHits.length >= 1, '1-of-2 Mainnet BSC RPC outage must fire Telegram alert (Hunt #22 M-1)');
        assert.ok(tgHits[0].includes('BSC Deposit Scan Stalled'), 'Telegram alert must contain outage title');
      } finally {
        tmpDb.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }

      // 3. Hunt #23 A-2: discoverTradingAccountStatus rejects path-traversal addresses
      let traversalRejected = false;
      try {
        await tradingCosigner.discoverTradingAccountStatus('../../node/info');
      } catch (e) {
        traversalRejected = /Invalid Sirius address/.test(e.message);
      }
      assert.strictEqual(traversalRejected, true, 'Path-traversal address must be rejected by discoverTradingAccountStatus');

      // 4. rc-11 Welcome 5 XPX Gas Drip: drips 5 XPX for 0-XPX new wallet, skips >=2 XPX wallet, skips low hot-float, respects 0 disable
      const xpxId = siriusConfig.XPX_MOSAIC_ID;
      const toPair = (bi) => [Number(bi & 0xffffffffn), Number((bi >> 32n) & 0xffffffffn)];
      const xpxIdPair = toPair(BigInt('0x' + xpxId));
      delete process.env.BRIDGE_WELCOME_XPX_DRIP; // default = 5 XPX
      const dripNew = await relayer.resolveWelcomeGasDripAtomic({
        recipientAddress: 'VC46DFR25R5EWJWR32E4TFOYC57VXFNPKAASJTLV',
        deliveryAddress: 'VCVBGX22LJSOBSXNYNCD5DTGEBSSGTNYWWA6N3HR',
        tokenMosaicId: '4430AEFEF7E15D0C',
        overrideFetchAccountFn: async (addr) => {
          if (addr === 'VC46DFR25R5EWJWR32E4TFOYC57VXFNPKAASJTLV') return { notFound: true }; // brand new 0 XPX
          return { account: { mosaics: [{ id: xpxIdPair, amount: toPair(500_000_000n) }] } }; // 500 XPX hot float
        },
      });
      assert.strictEqual(dripNew, 5_000_000n, 'New 0-XPX wallet must receive 5 XPX welcome gas drip');

      const dripFunded = await relayer.resolveWelcomeGasDripAtomic({
        recipientAddress: 'VC46DFR25R5EWJWR32E4TFOYC57VXFNPKAASJTLV',
        deliveryAddress: 'VCVBGX22LJSOBSXNYNCD5DTGEBSSGTNYWWA6N3HR',
        tokenMosaicId: '4430AEFEF7E15D0C',
        overrideFetchAccountFn: async (addr) => {
          if (addr === 'VC46DFR25R5EWJWR32E4TFOYC57VXFNPKAASJTLV') {
            return { account: { mosaics: [{ id: xpxIdPair, amount: toPair(3_000_000n) }] } }; // already has 3 XPX
          }
          return { account: { mosaics: [{ id: xpxIdPair, amount: toPair(500_000_000n) }] } };
        },
      });
      assert.strictEqual(dripFunded, 0n, 'Wallet with >= 2 XPX must NOT receive welcome drip');

      const dripLowFloat = await relayer.resolveWelcomeGasDripAtomic({
        recipientAddress: 'VC46DFR25R5EWJWR32E4TFOYC57VXFNPKAASJTLV',
        deliveryAddress: 'VCVBGX22LJSOBSXNYNCD5DTGEBSSGTNYWWA6N3HR',
        tokenMosaicId: '4430AEFEF7E15D0C',
        overrideFetchAccountFn: async (addr) => {
          if (addr === 'VC46DFR25R5EWJWR32E4TFOYC57VXFNPKAASJTLV') return { notFound: true };
          return { account: { mosaics: [{ id: xpxIdPair, amount: toPair(20_000_000n) }] } }; // only 20 XPX (< 55 reserve)
        },
      });
      assert.strictEqual(dripLowFloat, 0n, 'Low hot-float (<55 XPX) must skip drip without blocking deposit');

      process.env.BRIDGE_WELCOME_XPX_DRIP = '0';
      assert.strictEqual(relayer.getConfiguredWelcomeXpxDripWhole(), 0, 'BRIDGE_WELCOME_XPX_DRIP=0 must disable drip');
      process.env.BRIDGE_WELCOME_XPX_DRIP = '999';
      assert.strictEqual(relayer.getConfiguredWelcomeXpxDripWhole(), 10, 'BRIDGE_WELCOME_XPX_DRIP must hard-cap at 10 XPX');

      // 5. Static assertions: body.adminKey removed (Hunt #25 A-3), update_sirius.sh propagates SIRIUS_SIGNER_RPC_URLS (L-3)
      const srvSrc = fs.readFileSync(path.join(__dirname, '../dashboard/server.js'), 'utf8');
      assert.strictEqual(srvSrc.includes('body && body.adminKey'), false, 'verifyAdminAuth must not read body.adminKey');
      const updSrc = fs.readFileSync(path.join(__dirname, '../scripts/update_sirius.sh'), 'utf8');
      assert.ok(updSrc.includes('SIRIUS_SIGNER_RPC_URLS='), 'update_sirius.sh must propagate SIRIUS_SIGNER_RPC_URLS from api.env');
    } finally {
      global.fetch = origFetch;
      for (const k of keys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  });

  console.log(`\n🎉 BSC <-> Sirius Bridge Suite: ${passed} tests passed.\n`);
})();
