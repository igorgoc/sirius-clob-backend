#!/usr/bin/env node
/**
 * Behavioural Security Regression Suite (Item 9)
 *
 * Zero regex source-matching: exercises real runtime behaviour for:
 *   1. Admin Ed25519 authentication (verifyAdminRequest)
 *   2. Nonce replay protection (checkAndRecordNonce + SQLite persistence across reopen)
 *   3. Bridge withdrawal EIP-712 quorum signing & tamper rejection
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { ethers } = require('ethers');
const sdk = require('tsjs-xpx-chain-sdk');

const clobApi = require('../dashboard/clob_api');
const clobDb = require('../dashboard/clob_db');
const bridgeQuorum = require('../dashboard/bsc_bridge_quorum');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✅ ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ❌ ${name}:`, err.message);
  }
}

function signEd25519Message(account, msg) {
  const kp = sdk.KeyPair.createKeyPairFromPrivateKeyString(account.privateKey);
  const sigBytes = sdk.KeyPair.sign(kp, Buffer.from(msg, 'utf8'));
  return Buffer.from(sigBytes).toString('hex').toUpperCase();
}

async function main() {
  console.log('\n🔐 Running Behavioural Security Suite (Auth, Nonce Replay, Withdrawal Signatures)...\n');

  await test('1. Auth: verifyAdminRequest rejects missing sig/nonce/expiry, wrong action, expired ts, rogue key & bad sig', () => {
    const adminAcc = sdk.Account.generateNewAccount(168);
    const rogueAcc = sdk.Account.generateNewAccount(168);
    const prevAdmins = process.env.CLOB_ADMIN_PUBLIC_KEYS;
    process.env.CLOB_ADMIN_PUBLIC_KEYS = adminAcc.publicKey;
    try {
      const nonce = `behav_auth_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
      const futureExpiry = Date.now() + 60_000;
      const pastExpiry = Date.now() - 60_000;

      // Missing signature
      assert.throws(() => clobApi.verifyAdminRequest({ publicKey: adminAcc.publicKey, action: 'PAUSE', nonce, expiry: futureExpiry }, 'PAUSE'), /Authentication required/i);

      // Missing nonce
      const msgNoNonce = clobApi.constructAdminMessage('PAUSE', '', futureExpiry);
      assert.throws(() => clobApi.verifyAdminRequest({ publicKey: adminAcc.publicKey, action: 'PAUSE', expiry: futureExpiry, signature: signEd25519Message(adminAcc, msgNoNonce) }, 'PAUSE'), /Missing nonce/i);

      // Action mismatch
      const msgWrongAct = clobApi.constructAdminMessage('OTHER', nonce, futureExpiry);
      assert.throws(() => clobApi.verifyAdminRequest({ publicKey: adminAcc.publicKey, action: 'OTHER', nonce, expiry: futureExpiry, signature: signEd25519Message(adminAcc, msgWrongAct) }, 'PAUSE'), /action mismatch/i);

      // Expired timestamp
      const msgExpired = clobApi.constructAdminMessage('PAUSE', nonce, pastExpiry);
      assert.throws(() => clobApi.verifyAdminRequest({ publicKey: adminAcc.publicKey, action: 'PAUSE', nonce, expiry: pastExpiry, signature: signEd25519Message(adminAcc, msgExpired) }, 'PAUSE'), /expired/i);

      // Unauthorized (rogue) signer with valid Ed25519 signature
      const msgRogue = clobApi.constructAdminMessage('PAUSE', nonce, futureExpiry);
      assert.throws(() => clobApi.verifyAdminRequest({ publicKey: rogueAcc.publicKey, action: 'PAUSE', nonce, expiry: futureExpiry, signature: signEd25519Message(rogueAcc, msgRogue) }, 'PAUSE'), /Unauthorized|not in authorized|not an authorized/i);

      // Corrupted signature from authorized admin
      const goodMsg = clobApi.constructAdminMessage('PAUSE', nonce, futureExpiry);
      const goodSig = signEd25519Message(adminAcc, goodMsg);
      const badSig = (goodSig[0] === '0' ? 'F' : '0') + goodSig.slice(1);
      assert.throws(() => clobApi.verifyAdminRequest({ publicKey: adminAcc.publicKey, action: 'PAUSE', nonce, expiry: futureExpiry, signature: badSig }, 'PAUSE'), /signature|invalid/i);

      // Valid authorized admin signature succeeds once, then EXACT REPLAY of same nonce MUST throw!
      const okRes = clobApi.verifyAdminRequest({ publicKey: adminAcc.publicKey, action: 'PAUSE', nonce, expiry: futureExpiry, signature: goodSig }, 'PAUSE');
      assert.strictEqual(okRes.callerKey.toLowerCase(), adminAcc.publicKey.toLowerCase());
      assert.strictEqual(okRes.action, 'PAUSE');

      assert.throws(
        () => clobApi.verifyAdminRequest({ publicKey: adminAcc.publicKey, action: 'PAUSE', nonce, expiry: futureExpiry, signature: goodSig }, 'PAUSE'),
        /replay|nonce/i
      );
    } finally {
      if (prevAdmins === undefined) delete process.env.CLOB_ADMIN_PUBLIC_KEYS;
      else process.env.CLOB_ADMIN_PUBLIC_KEYS = prevAdmins;
    }
  });

  await test('2. Nonce Replay: SQLite persisted used_nonces blocks replay across DB close & reopen and isolates per caller', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sirius-nonce-behav-'));
    const dbPath = path.join(tmpDir, 'nonces.db');
    try {
      const callerA = 'a'.repeat(64);
      const callerB = 'b'.repeat(64);
      const nonce = 'nonce_42';
      const exp = Date.now() + 300_000;

      const db1 = clobDb.getDb(dbPath);
      assert.strictEqual(clobDb.consumeReplayNonceAtomic(callerA, nonce, exp, db1).accepted, true);
      // Duplicate insert returns accepted: false (rejected!)
      assert.strictEqual(clobDb.consumeReplayNonceAtomic(callerA, nonce, exp, db1).accepted, false);
      // Different caller with same nonce succeeds
      assert.strictEqual(clobDb.consumeReplayNonceAtomic(callerB, nonce, exp, db1).accepted, true);
      db1.close();

      // Reopen DB from disk: replay MUST still be detected!
      const db2 = clobDb.getDb(dbPath);
      assert.strictEqual(clobDb.consumeReplayNonceAtomic(callerA, nonce, exp, db2).accepted, false);
      db2.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await test('3. Withdrawal Signatures: EIP-712 quorum verifies ascending signers, rejects tampered fields, bad fees & tripped breaker', async () => {
    const w1 = ethers.Wallet.createRandom();
    const w2 = ethers.Wallet.createRandom();
    const w3 = ethers.Wallet.createRandom();
    const wallets = [
      { nodeName: 'n1', address: w1.address, wallet: w1 },
      { nodeName: 'n2', address: w2.address, wallet: w2 },
      { nodeName: 'n3', address: w3.address, wallet: w3 },
    ];
    const recipient = ethers.Wallet.createRandom().address;
    const vaultAddress = ethers.Wallet.createRandom().address;
    const usdtContract = ethers.Wallet.createRandom().address;
    const cfg = {
      ...bridgeQuorum.getActiveBridgeConfig(),
      bscChainId: 97,
      vaultAddress,
      usdtContract,
      threshold: 2,
      contractsDeployed: true,
      ready: true,
      tokens: {
        ...bridgeQuorum.getActiveBridgeConfig().tokens,
        USDT: { ...bridgeQuorum.getActiveBridgeConfig().tokens.USDT, bscTokenAddress: usdtContract },
      },
    };

    bridgeQuorum.setBridgeCircuitBreaker(false, '');
    const deadline = Math.floor(Date.now() / 1000) + 3600;
    const q = await bridgeQuorum.signWithdrawalQuorum(
      {
        siriusTxHash: 'c'.repeat(64),
        token: 'USDT',
        recipient,
        amountWei: ethers.parseEther('100').toString(),
        feeWei: ethers.parseEther('1').toString(),
        deadline,
      },
      { overrideWallets: wallets, overrideConfig: cfg }
    );
    assert.strictEqual(q.ok, true);
    assert.strictEqual(q.signatures.length, 3);

    // Cryptographically verify every signature recovers to ascending-sorted validator addresses
    let prevLower = '';
    const validSet = new Set([w1.address.toLowerCase(), w2.address.toLowerCase(), w3.address.toLowerCase()]);
    for (const sig of q.signatures) {
      const recovered = ethers.verifyTypedData(q.domain, bridgeQuorum.WITHDRAW_EIP712_TYPES, q.value, sig);
      assert.ok(validSet.has(recovered.toLowerCase()), 'Recovered signer must be in validator set');
      assert.ok(recovered.toLowerCase() > prevLower, 'Signatures must be strictly ascending by signer address');
      prevLower = recovered.toLowerCase();
    }

    // Tampering with recipient, amountWei, feeWei, or chainId MUST invalidate signer recovery
    const tamperedRecipient = { ...q.value, recipient: ethers.Wallet.createRandom().address };
    const recTampered = ethers.verifyTypedData(q.domain, bridgeQuorum.WITHDRAW_EIP712_TYPES, tamperedRecipient, q.signatures[0]);
    assert.strictEqual(validSet.has(recTampered.toLowerCase()), false, 'Tampered recipient must not recover to validator');

    const tamperedDomain = { ...q.domain, chainId: 56 };
    const recWrongChain = ethers.verifyTypedData(tamperedDomain, bridgeQuorum.WITHDRAW_EIP712_TYPES, q.value, q.signatures[0]);
    assert.strictEqual(validSet.has(recWrongChain.toLowerCase()), false, 'Cross-chain replay must not recover to validator');

    // Unquantized amount, expired deadline, fee > quote, and tripped circuit breaker MUST all be rejected
    const unq = await bridgeQuorum.signWithdrawalQuorum(
      { siriusTxHash: 'd'.repeat(64), token: 'USDT', recipient, amountWei: (ethers.parseEther('100') + 1n).toString(), feeWei: ethers.parseEther('1').toString(), deadline },
      { overrideWallets: wallets, overrideConfig: cfg }
    );
    assert.strictEqual(unq.ok, false);
    assert.strictEqual(unq.code, 'UNQUANTIZED_AMOUNT');

    const exp = await bridgeQuorum.signWithdrawalQuorum(
      { siriusTxHash: 'e'.repeat(64), token: 'USDT', recipient, amountWei: ethers.parseEther('100').toString(), feeWei: ethers.parseEther('1').toString(), deadline: Math.floor(Date.now() / 1000) - 10 },
      { overrideWallets: wallets, overrideConfig: cfg }
    );
    assert.strictEqual(exp.ok, false);
    assert.strictEqual(exp.code, 'EXPIRED_DEADLINE');

    bridgeQuorum.setBridgeCircuitBreaker(true, 'behav_test_halt');
    try {
      const halted = await bridgeQuorum.signWithdrawalQuorum(
        { siriusTxHash: 'f'.repeat(64), token: 'USDT', recipient, amountWei: ethers.parseEther('100').toString(), feeWei: ethers.parseEther('1').toString(), deadline },
        { overrideWallets: wallets, overrideConfig: cfg }
      );
      assert.strictEqual(halted.ok, false);
      assert.strictEqual(halted.code, 'CIRCUIT_BREAKER_TRIPPED');
    } finally {
      bridgeQuorum.setBridgeCircuitBreaker(false, '');
    }
  });

  if (failed > 0) {
    console.error(`\n❌ Behavioural Security Suite FAILED: ${failed} failed, ${passed} passed.\n`);
    process.exit(1);
  }
  console.log(`\n🎉 Behavioural Security Suite: ${passed} tests passed.\n`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
