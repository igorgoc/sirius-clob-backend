#!/usr/bin/env node
'use strict';
/**
 * Air-Gapped Offline 2-of-2 Sirius Cold Mosaic Creator & Refill Helper
 *
 * Allows a non-technical operator to convert a Sirius Cold Mosaic Creator into a
 * 2-of-2 Multisig and later mint + transfer wrapped mosaic refills (wBNB / wUSDT)
 * to the ThinkPad Hot Float WITHOUT EVER placing a paper private key on a
 * networked machine (or using 2 separate devices).
 *
 * Uses Sirius Native `AggregateCompleteV1` + offline `Cosignature` appending
 * (`BuilderAgg.appendSignaturesV1`) — ZERO 10 XPX HashLock required, settles in 1 block!
 *
 * Offline Ceremony Commands (ZERO private keys ever passed via CLI arguments!):
 *   1. (Online, 0 keys)   node scripts/sirius_multisig_mosaic_helper.js build-refill \
 *                           --network mainnet --cold-pubkey <64-hex> --mosaic <16-hex> \
 *                           --amount <decimal, e.g. 0.5> --recipient <X...> --out refill_unsigned.json
 *   2. (Offline Device 1) node scripts/sirius_multisig_mosaic_helper.js sign-cosigner1 \
 *                           --in refill_unsigned.json --out refill_step1.json
 *   3. (Offline Device 2) node scripts/sirius_multisig_mosaic_helper.js sign-cosigner2 \
 *                           --in refill_step1.json --out refill_ready.json
 *   4. (Online, 0 keys)   node scripts/sirius_multisig_mosaic_helper.js broadcast \
 *                           --in refill_ready.json
 *
 * Also supports `build-convert-multisig` -> `sign-convert-cosigners` -> `broadcast`,
 * plus a strictly Testnet-2-ONLY end-to-end live dry run (`--testnet2-dry-run`).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const sdk = require('tsjs-xpx-chain-sdk');
const {
  AggregateTransaction: BuilderAgg,
} = require('tsjs-xpx-chain-sdk/dist/src/infrastructure/builders/AggregateTransaction');

const {
  Account,
  Address,
  AggregateTransaction,
  CosignatureTransaction,
  Deadline,
  ModifyMultisigAccountTransaction,
  Mosaic,
  MosaicDefinitionTransaction,
  MosaicId,
  MosaicNonce,
  MosaicProperties,
  MosaicSupplyChangeTransaction,
  MosaicSupplyType,
  MultisigCosignatoryModification,
  MultisigCosignatoryModificationType,
  PlainMessage,
  PublicAccount,
  RawAddress,
  TransactionMapping,
  TransactionType,
  TransferTransaction,
  UInt64,
} = sdk;

const NETWORK_PARAMS = {
  mainnet: {
    networkType: 184,
    prefix: 'X',
    generationHash: '10540AD3A1BF46B1A05D8B1CF0252BC9FB2E0B53CFD748262B0CE341CEAFEB6B',
    nodeUrl: 'https://betelgeuse.xpxsirius.io',
    explorerBase: 'https://explorer.xpxsirius.io/#',
  },
  testnet2: {
    networkType: 168,
    prefix: 'V',
    generationHash: '56D112C98F7A7E34D1AEDC4BD01BC06CA2276DD546A93E36690B785E82439CA9',
    nodeUrl: 'https://api-2.testnet2.xpxsirius.io',
    explorerBase: 'https://proximax-foundry.github.io/web-explorer-vuejs/#',
  },
};

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        out[k] = true;
      } else {
        out[k] = next;
        i++;
      }
    } else {
      out._.push(a);
    }
  }
  return out;
}

function uint64FromDecimalStr(val) {
  const bi = BigInt(String(val ?? '0').trim());
  if (bi < 0n || bi > 0xffffffffffffffffn) throw new Error(`uint64 out of bounds: ${val}`);
  return new UInt64([Number(bi & 0xffffffffn), Number((bi >> 32n) & 0xffffffffn)]);
}

function u64DtoToBigInt(dto) {
  if (!Array.isArray(dto) || dto.length !== 2) return 0n;
  return (BigInt(dto[1] >>> 0) << 32n) | BigInt(dto[0] >>> 0);
}

function parseDecimalToAtomic6(raw) {
  const s = String(raw || '').trim();
  if (!/^(0|[1-9]\d*)(\.\d{1,6})?$/.test(s)) {
    throw new Error(`Invalid positive decimal (up to 6 decimals): "${raw}"`);
  }
  const [w, f = ''] = s.split('.');
  const atomic = BigInt(w) * 1_000_000n + BigInt(f.padEnd(6, '0'));
  if (atomic <= 0n) throw new Error(`Amount must be > 0 (got "${raw}")`);
  return atomic;
}

function formatAtomic6(bi) {
  const v = BigInt(bi || 0);
  const w = v / 1_000_000n;
  const f = (v % 1_000_000n).toString().padStart(6, '0');
  return `${w}.${f}`;
}

function assertValidSiriusAddress(rawAddr, expectedPrefix) {
  const clean = String(rawAddr || '').replace(/[- ]/g, '').trim().toUpperCase();
  const re = expectedPrefix === 'X' ? /^X[A-Z2-7]{39}$/ : /^V[A-Z2-7]{39}$/;
  if (!re.test(clean)) {
    throw new Error(`Invalid Sirius ${expectedPrefix}... address: "${rawAddr}"`);
  }
  const decoded = RawAddress.stringToAddress(clean);
  const expectedNetByte = expectedPrefix === 'X' ? 184 : 168;
  if (decoded[0] !== expectedNetByte || !RawAddress.isValidAddress(decoded)) {
    throw new Error(`Sirius address checksum failed: "${clean}"`);
  }
  return clean;
}

function promptHidden(label) {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) {
      reject(new Error('Interactive TTY required for hidden private-key prompt (never pass private keys on CLI).'));
      return;
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true });
    const origWrite = rl._writeToOutput;
    rl._writeToOutput = function _writeToOutput(stringToWrite) {
      if (stringToWrite.includes(label)) {
        rl.output.write(stringToWrite);
      }
    };
    rl.question(`${label}: `, (answer) => {
      rl._writeToOutput = origWrite;
      rl.output.write('\n');
      rl.close();
      resolve(String(answer || '').trim());
    });
  });
}

function buildRefillAggregateTx(spec) {
  const net = NETWORK_PARAMS[spec.network];
  if (!net) throw new Error(`Unknown network "${spec.network}" (expected mainnet or testnet2)`);
  const coldPubAcc = PublicAccount.createFromPublicKey(spec.coldIssuerPubKey, net.networkType);
  const mosaicId = new MosaicId(spec.mosaicIdHex);
  const amountU64 = uint64FromDecimalStr(spec.amountAtomic);
  const recipientAddr = Address.createFromRawAddress(spec.recipientHotFloat);
  const deadlineHours = Math.min(24, Math.max(1, Number(spec.deadlineHours || 6)));
  const maxFeeU64 = uint64FromDecimalStr(spec.maxFeeAtomic || '500000');

  const mintTx = MosaicSupplyChangeTransaction.create(
    Deadline.create(deadlineHours),
    mosaicId,
    MosaicSupplyType.Increase,
    amountU64,
    net.networkType
  ).toAggregateV1(coldPubAcc);

  const transferTx = TransferTransaction.create(
    Deadline.create(deadlineHours),
    recipientAddr,
    [new Mosaic(mosaicId, amountU64)],
    PlainMessage.create(spec.memo || 'SiriusBridge:ColdRefill'),
    net.networkType
  ).toAggregateV1(coldPubAcc);

  return AggregateTransaction.createCompleteV1(
    Deadline.create(deadlineHours),
    [mintTx, transferTx],
    net.networkType,
    [],
    maxFeeU64
  );
}

function signRefillStep1(spec, cosigner1Account) {
  const net = NETWORK_PARAMS[spec.network];
  const aggTx = buildRefillAggregateTx(spec);
  const signed1 = cosigner1Account.sign(aggTx, net.generationHash);
  return {
    kind: 'SIRIUS_2OF2_REFILL_STEP1',
    network: spec.network,
    networkType: net.networkType,
    generationHash: net.generationHash,
    coldIssuerPubKey: spec.coldIssuerPubKey.toUpperCase(),
    coldIssuerAddress: PublicAccount.createFromPublicKey(spec.coldIssuerPubKey, net.networkType).address.plain(),
    mosaicIdHex: spec.mosaicIdHex.toUpperCase(),
    amountAtomic: String(spec.amountAtomic),
    amountFormatted: formatAtomic6(spec.amountAtomic),
    recipientHotFloat: spec.recipientHotFloat,
    cosigner1PublicKey: cosigner1Account.publicKey.toUpperCase(),
    txHash: signed1.hash,
    step1Payload: signed1.payload,
  };
}

/**
 * Cryptographically decodes the actual binary AggregateCompleteV1 payload BEFORE Cosigner #2 signs
 * (zero blind signing: verifies exact networkType, Cold Issuer, MosaicSupplyChange INCREASE, and
 * TransferTransaction recipient & amount!).
 */
function verifyAndCosignStep2(step1Artifact, cosigner2Account) {
  const net = NETWORK_PARAMS[step1Artifact.network];
  if (!net) throw new Error(`Invalid network in step1 artifact: ${step1Artifact.network}`);
  if (cosigner2Account.publicKey.toUpperCase() === String(step1Artifact.cosigner1PublicKey || '').toUpperCase()) {
    throw new Error('SECURITY REFUSAL: Cosigner #2 key is identical to Cosigner #1 key — 2 distinct cosigners are required!');
  }

  const decoded = TransactionMapping.createFromPayload(step1Artifact.step1Payload);
  if (decoded.type !== TransactionType.AGGREGATE_COMPLETE_V1) {
    throw new Error(`SECURITY REFUSAL: Expected AGGREGATE_COMPLETE_V1, got type ${decoded.type}`);
  }
  const decodedNet = decoded.networkType ?? (decoded.version && decoded.version.networkType);
  if (Number(decodedNet) !== net.networkType) {
    throw new Error(`SECURITY REFUSAL: Decoded networkType (${decodedNet}) != expected (${net.networkType})`);
  }
  if (!Array.isArray(decoded.innerTransactions) || decoded.innerTransactions.length !== 2) {
    throw new Error(`SECURITY REFUSAL: Refill aggregate must contain strictly 2 inner txs (got ${decoded.innerTransactions?.length})`);
  }

  const [inner0, inner1] = decoded.innerTransactions;
  if (inner0.type !== TransactionType.MOSAIC_SUPPLY_CHANGE || inner1.type !== TransactionType.TRANSFER) {
    throw new Error(`SECURITY REFUSAL: Unexpected inner transaction types (${inner0.type}, ${inner1.type})`);
  }
  const expectedColdPub = String(step1Artifact.coldIssuerPubKey || '').toUpperCase();
  if (
    String(inner0.signer?.publicKey || '').toUpperCase() !== expectedColdPub ||
    String(inner1.signer?.publicKey || '').toUpperCase() !== expectedColdPub
  ) {
    throw new Error('SECURITY REFUSAL: Inner transaction signer does not match Cold Mosaic Creator public key');
  }
  if (inner0.direction !== MosaicSupplyType.Increase) {
    throw new Error('SECURITY REFUSAL: MosaicSupplyChange direction must be Increase');
  }
  const mintMosaicHex = inner0.mosaicId.toHex().toUpperCase();
  const mintAmountAtomic = BigInt('0x' + inner0.delta.toHex()).toString();
  const xferRecipient = inner1.recipient.plain().toUpperCase();
  if (!Array.isArray(inner1.mosaics) || inner1.mosaics.length !== 1) {
    throw new Error('SECURITY REFUSAL: Transfer inner tx must contain strictly 1 mosaic');
  }
  const xferMosaicHex = inner1.mosaics[0].id.toHex().toUpperCase();
  const xferAmountAtomic = BigInt('0x' + inner1.mosaics[0].amount.toHex()).toString();

  if (mintMosaicHex !== xferMosaicHex || mintAmountAtomic !== xferAmountAtomic) {
    throw new Error('SECURITY REFUSAL: Minted mosaic/amount disagrees with transferred mosaic/amount');
  }
  if (
    mintMosaicHex !== String(step1Artifact.mosaicIdHex || '').toUpperCase() ||
    mintAmountAtomic !== String(step1Artifact.amountAtomic || '') ||
    xferRecipient !== String(step1Artifact.recipientHotFloat || '').toUpperCase()
  ) {
    throw new Error('SECURITY REFUSAL: Decoded binary payload disagrees with step1 JSON metadata!');
  }

  const signed1Obj = {
    payload: step1Artifact.step1Payload,
    hash: step1Artifact.txHash,
    signer: step1Artifact.cosigner1PublicKey,
    type: TransactionType.AGGREGATE_COMPLETE_V1,
    networkType: net.networkType,
  };
  const cosig2 = CosignatureTransaction.signTransactionPayload(cosigner2Account, step1Artifact.step1Payload, net.generationHash);
  const combined = BuilderAgg.appendSignaturesV1(signed1Obj, [cosig2]);

  return {
    verifiedSummary: {
      network: step1Artifact.network,
      coldIssuerAddress: step1Artifact.coldIssuerAddress,
      mosaicIdHex: mintMosaicHex,
      amountAtomic: mintAmountAtomic,
      amountFormatted: formatAtomic6(mintAmountAtomic),
      recipientHotFloat: xferRecipient,
    },
    readyArtifact: {
      kind: 'SIRIUS_2OF2_REFILL_READY',
      network: step1Artifact.network,
      networkType: net.networkType,
      generationHash: net.generationHash,
      txHash: combined.hash,
      payload: combined.payload,
      cosigner1PublicKey: step1Artifact.cosigner1PublicKey,
      cosigner2PublicKey: cosigner2Account.publicKey.toUpperCase(),
      mosaicIdHex: mintMosaicHex,
      amountAtomic: mintAmountAtomic,
      recipientHotFloat: xferRecipient,
    },
  };
}

async function fetchJson(url, opts = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(20000), ...opts });
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch (_) {}
      return { ok: res.ok, status: res.status, json, text };
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  throw lastErr;
}

async function announceAndWaitConfirmed(nodeUrl, payload, txHash, { timeoutSec = 90 } = {}) {
  const putRes = await fetchJson(`${nodeUrl}/transactions`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ payload }),
  });
  if (!putRes.ok) {
    throw new Error(`Node rejected PUT /transactions (${putRes.status}): ${putRes.text}`);
  }
  const deadline = Date.now() + timeoutSec * 1000;
  while (Date.now() < deadline) {
    try {
      const st = await fetchJson(`${nodeUrl}/transactionStatus/${txHash}`);
      if (st.ok && st.json) {
        if (st.json.group === 'confirmed') return { confirmed: true, status: st.json.status, height: st.json.height };
        if (st.json.group === 'failed') return { confirmed: false, failed: true, status: st.json.status };
      }
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 2500));
  }
  return { confirmed: false, failed: false, status: 'TIMEOUT' };
}

async function getAccountMosaicAtomic(nodeUrl, addr, mosaicHex) {
  const r = await fetchJson(`${nodeUrl}/account/${addr}`);
  if (!r.ok || !r.json || !r.json.account) return 0n;
  const target = mosaicHex.toUpperCase();
  for (const m of r.json.account.mosaics || []) {
    const hex = u64DtoToBigInt(m.id).toString(16).toUpperCase().padStart(16, '0');
    if (hex === target) return u64DtoToBigInt(m.amount);
  }
  return 0n;
}

async function runTestnet2DryRun() {
  if (String(process.env.SIRIUS_NETWORK || '').toLowerCase() === 'mainnet') {
    throw new Error('SAFETY REFUSAL: --testnet2-dry-run is strictly forbidden when SIRIUS_NETWORK=mainnet');
  }
  const net = NETWORK_PARAMS.testnet2;
  const nodeUrl = net.nodeUrl;
  const XPX_HEX = '13BFC518E40549D7';

  // Pick highest-balance funded V... Testnet 2 account (>= 1,050 XPX for Testnet 1,000 XPX mosaic rental)
  const accountsFile = path.join(__dirname, '../cluster/load_test_accounts.json');
  if (!fs.existsSync(accountsFile)) {
    throw new Error(`Missing local Testnet 2 accounts file: ${accountsFile}`);
  }
  const rawAccounts = JSON.parse(fs.readFileSync(accountsFile, 'utf8'));
  const accList = Array.isArray(rawAccounts) ? rawAccounts : Object.values(rawAccounts);
  let funderRaw = null;
  let funderXpx = 0n;
  for (const cand of accList) {
    if (!cand || !cand.privateKey || !cand.address || !String(cand.address).startsWith('V')) continue;
    const bal = await getAccountMosaicAtomic(nodeUrl, cand.address, XPX_HEX);
    if (bal > funderXpx) {
      funderXpx = bal;
      funderRaw = cand;
    }
    if (funderXpx >= 1_050_000_000n) break;
  }
  if (!funderRaw) throw new Error('No funded V... Testnet 2 account found in cluster/load_test_accounts.json');
  const funder = Account.createFromPrivateKey(funderRaw.privateKey, net.networkType, 1);

  console.log(`\n=== Live Sirius Testnet 2 — 2-of-2 Cold Mosaic Creator & Offline Signing Dry Run ===`);
  console.log(`Node:           ${nodeUrl}`);
  console.log(`Testnet Funder: ${funder.address.plain()} (${formatAtomic6(funderXpx)} XPX)`);
  if (funderXpx < 1_020_000_000n) {
    throw new Error(`Testnet funder needs >= 1,020 XPX for 1,000 XPX Testnet mosaic rental (has ${formatAtomic6(funderXpx)} XPX)`);
  }

  // Generate 4 fresh ephemeral Testnet 2 accounts (explicit Ed25519Sha3 scheme=1; never printed or persisted!)
  const coldIssuer = Account.generateNewAccount(net.networkType, 1);
  const cosigner1 = Account.generateNewAccount(net.networkType, 1);
  const cosigner2 = Account.generateNewAccount(net.networkType, 1);
  const hotFloat = Account.generateNewAccount(net.networkType, 1);

  console.log(`Cold Issuer:    ${coldIssuer.address.plain()}`);
  console.log(`Cosigner #1:    ${cosigner1.address.plain()}`);
  console.log(`Cosigner #2:    ${cosigner2.address.plain()}`);
  console.log(`Hot Float:      ${hotFloat.address.plain()}`);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sirius-2of2-dryrun-'));
  try {
    // 1. Fund Cold Issuer (1,005 XPX for 1,000 XPX Testnet mosaic rental + fees) & Cosigner #1 (5 XPX for refill tx fee)
    console.log('\n[1/5] Funding ephemeral Cold Issuer (1,005 XPX) & Cosigner #1 (5 XPX) in 1 AggregateComplete...');
    const fundCold = TransferTransaction.create(
      Deadline.create(2),
      coldIssuer.address,
      [new Mosaic(new MosaicId(XPX_HEX), UInt64.fromUint(1_005_000_000))],
      PlainMessage.create('2of2-dryrun-cold'),
      net.networkType
    ).toAggregateV1(funder.publicAccount);
    const fundC1 = TransferTransaction.create(
      Deadline.create(2),
      cosigner1.address,
      [new Mosaic(new MosaicId(XPX_HEX), UInt64.fromUint(5_000_000))],
      PlainMessage.create('2of2-dryrun-c1'),
      net.networkType
    ).toAggregateV1(funder.publicAccount);
    const fundAgg = AggregateTransaction.createCompleteV1(
      Deadline.create(2),
      [fundCold, fundC1],
      net.networkType,
      [],
      UInt64.fromUint(400_000)
    );
    const fundSigned = funder.sign(fundAgg, net.generationHash);
    const fundRes = await announceAndWaitConfirmed(nodeUrl, fundSigned.payload, fundSigned.hash);
    if (!fundRes.confirmed) throw new Error(`Funding failed: ${fundRes.status}`);
    console.log(`  ✅ Funded! txHash=${fundSigned.hash} (height=${fundRes.height})`);

    // 2. Cold Issuer creates permanent 6-dec supplyMutable mosaic (initialSupply=0)
    console.log('\n[2/5] Cold Issuer creating permanent 6-decimal supplyMutable mosaic (initialSupply=0)...');
    const nonce = MosaicNonce.createRandom();
    const mosaicId = MosaicId.createFromNonce(nonce, coldIssuer.publicAccount);
    const mosaicHex = mosaicId.toHex().toUpperCase();
    const defTx = MosaicDefinitionTransaction.create(
      Deadline.create(2),
      nonce,
      mosaicId,
      MosaicProperties.create({
        supplyMutable: true,
        transferable: true,
        divisibility: 6,
        // Omit duration (undefined) so Catapult creates a PERMANENT non-expiring mosaic
      }),
      net.networkType,
      UInt64.fromUint(500_000)
    );
    const defSigned = coldIssuer.sign(defTx, net.generationHash);
    const defRes = await announceAndWaitConfirmed(nodeUrl, defSigned.payload, defSigned.hash);
    if (!defRes.confirmed) throw new Error(`Mosaic creation failed: ${defRes.status}`);
    console.log(`  ✅ Permanent Mosaic created: ${mosaicHex} | txHash=${defSigned.hash} (height=${defRes.height})`);

    // 3. Convert Cold Issuer into 2-of-2 Sirius Multisig (Cosigner #1 + Cosigner #2)
    console.log('\n[3/5] Converting Cold Issuer into 2-of-2 Multisig (Cosigner #1 + Cosigner #2)...');
    const modTx = ModifyMultisigAccountTransaction.create(
      Deadline.create(2),
      2,
      2,
      [
        new MultisigCosignatoryModification(MultisigCosignatoryModificationType.Add, cosigner1.publicAccount),
        new MultisigCosignatoryModification(MultisigCosignatoryModificationType.Add, cosigner2.publicAccount),
      ],
      net.networkType
    ).toAggregateV1(coldIssuer.publicAccount);
    const convAgg = AggregateTransaction.createCompleteV1(
      Deadline.create(2),
      [modTx],
      net.networkType,
      [],
      UInt64.fromUint(400_000)
    );
    const convSignedCold = coldIssuer.sign(convAgg, net.generationHash);
    const convCosig1 = CosignatureTransaction.signTransactionPayload(cosigner1, convSignedCold.payload, net.generationHash);
    const convCosig2 = CosignatureTransaction.signTransactionPayload(cosigner2, convSignedCold.payload, net.generationHash);
    const convCombined = BuilderAgg.appendSignaturesV1(convSignedCold, [convCosig1, convCosig2]);
    const convRes = await announceAndWaitConfirmed(nodeUrl, convCombined.payload, convCombined.hash);
    if (!convRes.confirmed) throw new Error(`2-of-2 multisig conversion failed: ${convRes.status}`);

    const msInfo = await fetchJson(`${nodeUrl}/account/${coldIssuer.address.plain()}/multisig`);
    if (
      !msInfo.ok ||
      !msInfo.json?.multisig ||
      msInfo.json.multisig.minApproval !== 2 ||
      msInfo.json.multisig.minRemoval !== 2
    ) {
      throw new Error(`Multisig on-chain verification failed: ${msInfo.text}`);
    }
    console.log(`  ✅ 2-of-2 Multisig confirmed on-chain (minApproval=2, minRemoval=2) | txHash=${convCombined.hash}`);

    // 4. Negative security check: Cosigner #1 ALONE tries to mint -> MUST BE REJECTED by Sirius L1!
    console.log('\n[4/5] Negative Security Check: Cosigner #1 ALONE tries to mint (MUST fail)...');
    const rogueSpec = {
      network: 'testnet2',
      coldIssuerPubKey: coldIssuer.publicKey,
      mosaicIdHex: mosaicHex,
      amountAtomic: '1000000',
      recipientHotFloat: hotFloat.address.plain(),
      deadlineHours: 2,
      maxFeeAtomic: '400000',
      memo: 'RogueSingleSignerTest',
    };
    const rogueStep1 = signRefillStep1(rogueSpec, cosigner1);
    const rogueRes = await announceAndWaitConfirmed(nodeUrl, rogueStep1.step1Payload, rogueStep1.txHash, { timeoutSec: 30 });
    if (rogueRes.confirmed || !rogueRes.failed) {
      throw new Error(`CRITICAL: Single cosigner was NOT rejected! Result: ${JSON.stringify(rogueRes)}`);
    }
    console.log(`  ✅ Single-cosigner mint REJECTED on-chain as expected: ${rogueRes.status}`);

    // 5. Full Offline-Artifact 2-of-2 Refill Ceremony (JSON file handoff: build -> sign1 -> verify+sign2 -> broadcast)
    console.log('\n[5/5] Full Offline-File 2-of-2 Refill Ceremony (Mint 50.000000 -> Hot Float)...');
    const unsignedPath = path.join(tmpDir, 'refill_unsigned.json');
    const step1Path = path.join(tmpDir, 'refill_step1.json');
    const readyPath = path.join(tmpDir, 'refill_ready.json');

    const refillSpec = {
      kind: 'SIRIUS_2OF2_REFILL_UNSIGNED',
      network: 'testnet2',
      coldIssuerPubKey: coldIssuer.publicKey.toUpperCase(),
      mosaicIdHex: mosaicHex,
      amountAtomic: '50000000', // 50.000000
      recipientHotFloat: hotFloat.address.plain(),
      deadlineHours: 2,
      maxFeeAtomic: '400000',
      memo: 'SiriusBridge:2of2DryRunRefill',
    };
    fs.writeFileSync(unsignedPath, JSON.stringify(refillSpec, null, 2));

    // Offline Device 1 signs
    const step1Obj = signRefillStep1(JSON.parse(fs.readFileSync(unsignedPath, 'utf8')), cosigner1);
    fs.writeFileSync(step1Path, JSON.stringify(step1Obj, null, 2));

    // Offline Device 2 cryptographically verifies binary payload & cosigns
    const { verifiedSummary, readyArtifact } = verifyAndCosignStep2(JSON.parse(fs.readFileSync(step1Path, 'utf8')), cosigner2);
    fs.writeFileSync(readyPath, JSON.stringify(readyArtifact, null, 2));
    console.log(`  Verified binary payload on Device 2: mint ${verifiedSummary.amountFormatted} of ${verifiedSummary.mosaicIdHex} -> ${verifiedSummary.recipientHotFloat}`);

    // Online broadcaster submits combined AggregateCompleteV1
    const readyJson = JSON.parse(fs.readFileSync(readyPath, 'utf8'));
    const refillRes = await announceAndWaitConfirmed(nodeUrl, readyJson.payload, readyJson.txHash);
    if (!refillRes.confirmed) throw new Error(`2-of-2 refill failed: ${refillRes.status}`);

    const hotBal = await getAccountMosaicAtomic(nodeUrl, hotFloat.address.plain(), mosaicHex);
    if (hotBal !== 50_000_000n) {
      throw new Error(`Expected Hot Float balance 50.000000, got ${formatAtomic6(hotBal)}`);
    }
    console.log(`  ✅ 2-of-2 Offline Refill CONFIRMED in 1 block! txHash=${readyJson.txHash} (height=${refillRes.height})`);
    console.log(`  ✅ Verified on-chain Hot Float balance: ${formatAtomic6(hotBal)} of mosaic ${mosaicHex}`);
    console.log('\n🎉 LIVE TESTNET 2 2-OF-2 COLD MOSAIC CREATOR & OFFLINE REFILL DRY RUN PASSED 100%!\n');
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args['testnet2-dry-run']) {
    await runTestnet2DryRun();
    return;
  }

  const cmd = args._[0] || '';
  if (cmd === 'build-refill') {
    const network = String(args.network || 'mainnet').toLowerCase();
    const net = NETWORK_PARAMS[network];
    if (!net) throw new Error('Use --network mainnet or --network testnet2');
    const coldPub = String(args['cold-pubkey'] || '').trim().toUpperCase();
    if (!/^[0-9A-F]{64}$/.test(coldPub)) throw new Error('Valid 64-hex --cold-pubkey required');
    const mosaicHex = String(args.mosaic || '').trim().toUpperCase();
    if (!/^[0-9A-F]{16}$/.test(mosaicHex)) throw new Error('Valid 16-hex --mosaic required');
    const amountAtomic = parseDecimalToAtomic6(args.amount).toString();
    const recipient = assertValidSiriusAddress(args.recipient, net.prefix);
    const outFile = args.out || 'refill_unsigned.json';

    const spec = {
      kind: 'SIRIUS_2OF2_REFILL_UNSIGNED',
      network,
      coldIssuerPubKey: coldPub,
      coldIssuerAddress: PublicAccount.createFromPublicKey(coldPub, net.networkType).address.plain(),
      mosaicIdHex: mosaicHex,
      amountAtomic,
      amountFormatted: formatAtomic6(amountAtomic),
      recipientHotFloat: recipient,
      deadlineHours: Math.min(24, Math.max(1, Number(args['deadline-hours'] || 6))),
      maxFeeAtomic: String(args['max-fee-atomic'] || '500000'),
      memo: String(args.memo || 'SiriusBridge:ColdRefill'),
    };
    fs.writeFileSync(outFile, JSON.stringify(spec, null, 2), { mode: 0o600 });
    console.log(`✅ Wrote unsigned refill spec (ZERO private keys) to ${outFile}`);
    console.log(JSON.stringify(spec, null, 2));
    return;
  }

  if (cmd === 'sign-cosigner1') {
    const inFile = args.in || 'refill_unsigned.json';
    const outFile = args.out || 'refill_step1.json';
    const spec = JSON.parse(fs.readFileSync(inFile, 'utf8'));
    if (spec.kind !== 'SIRIUS_2OF2_REFILL_UNSIGNED') throw new Error('Invalid unsigned refill JSON');
    const net = NETWORK_PARAMS[spec.network];
    console.log('\n=== OFFLINE COSIGNER #1 REVIEW ===');
    console.log(`  Network:       ${spec.network.toUpperCase()} (${net.networkType})`);
    console.log(`  Cold Issuer:   ${spec.coldIssuerAddress}`);
    console.log(`  Mint Mosaic:   ${spec.mosaicIdHex}`);
    console.log(`  Mint Amount:   ${formatAtomic6(spec.amountAtomic)}`);
    console.log(`  Send To Float: ${spec.recipientHotFloat}`);
    const pk1 = await promptHidden('Enter Cosigner #1 64-hex private key (hidden)');
    if (!/^[0-9a-fA-F]{64}$/.test(pk1)) throw new Error('Expected 64-hex private key');
    const acc1 = Account.createFromPrivateKey(pk1, net.networkType, 1);
    const step1 = signRefillStep1(spec, acc1);
    fs.writeFileSync(outFile, JSON.stringify(step1, null, 2), { mode: 0o600 });
    console.log(`✅ Signed by Cosigner #1 (${acc1.address.plain()}). Wrote ${outFile} (ZERO private keys).`);
    console.log(`   Carry ${outFile} to Offline Device #2 and run sign-cosigner2.`);
    return;
  }

  if (cmd === 'sign-cosigner2') {
    const inFile = args.in || 'refill_step1.json';
    const outFile = args.out || 'refill_ready.json';
    const step1 = JSON.parse(fs.readFileSync(inFile, 'utf8'));
    if (step1.kind !== 'SIRIUS_2OF2_REFILL_STEP1') throw new Error('Invalid step1 signed JSON');
    const net = NETWORK_PARAMS[step1.network];
    // Decode BEFORE prompting for key so Cosigner #2 inspects exact binary contents
    const preview = TransactionMapping.createFromPayload(step1.step1Payload);
    if (!Array.isArray(preview.innerTransactions) || preview.innerTransactions.length !== 2) {
      throw new Error('Malformed binary payload');
    }
    console.log('\n=== OFFLINE COSIGNER #2 CRYPTOGRAPHIC BINARY REVIEW ===');
    console.log(`  Network:       ${step1.network.toUpperCase()} (${net.networkType})`);
    console.log(`  Tx Hash:       ${step1.txHash}`);
    console.log(`  Cold Issuer:   ${step1.coldIssuerAddress}`);
    console.log(`  Mint Mosaic:   ${preview.innerTransactions[0].mosaicId.toHex().toUpperCase()}`);
    console.log(`  Mint Amount:   ${formatAtomic6(BigInt('0x' + preview.innerTransactions[0].delta.toHex()))}`);
    console.log(`  Send To Float: ${preview.innerTransactions[1].recipient.plain()}`);
    const pk2 = await promptHidden('Enter Cosigner #2 64-hex private key (hidden)');
    if (!/^[0-9a-fA-F]{64}$/.test(pk2)) throw new Error('Expected 64-hex private key');
    const acc2 = Account.createFromPrivateKey(pk2, net.networkType, 1);
    const { readyArtifact } = verifyAndCosignStep2(step1, acc2);
    fs.writeFileSync(outFile, JSON.stringify(readyArtifact, null, 2), { mode: 0o600 });
    console.log(`✅ Cosigned by Cosigner #2 (${acc2.address.plain()}). Wrote ${outFile} (ZERO private keys).`);
    console.log(`   Carry ${outFile} to an online computer and run broadcast.`);
    return;
  }

  if (cmd === 'build-convert') {
    const network = String(args.network || 'mainnet').toLowerCase();
    const net = NETWORK_PARAMS[network];
    if (!net) throw new Error('Use --network mainnet or --network testnet2');
    const coldPub = String(args['cold-pubkey'] || '').trim().toUpperCase();
    const c1Pub = String(args['cosigner1-pubkey'] || '').trim().toUpperCase();
    const c2Pub = String(args['cosigner2-pubkey'] || '').trim().toUpperCase();
    for (const [label, pk] of [['--cold-pubkey', coldPub], ['--cosigner1-pubkey', c1Pub], ['--cosigner2-pubkey', c2Pub]]) {
      if (!/^[0-9A-F]{64}$/.test(pk)) throw new Error(`Valid 64-hex ${label} required`);
    }
    if (new Set([coldPub, c1Pub, c2Pub]).size !== 3) {
      throw new Error('Cold Issuer, Cosigner #1, and Cosigner #2 must be 3 distinct public keys');
    }
    const outFile = args.out || 'convert_2of2_unsigned.json';
    const spec = {
      kind: 'SIRIUS_2OF2_CONVERT_UNSIGNED',
      network,
      networkType: net.networkType,
      generationHash: net.generationHash,
      coldIssuerPubKey: coldPub,
      coldIssuerAddress: PublicAccount.createFromPublicKey(coldPub, net.networkType).address.plain(),
      cosigner1PubKey: c1Pub,
      cosigner1Address: PublicAccount.createFromPublicKey(c1Pub, net.networkType).address.plain(),
      cosigner2PubKey: c2Pub,
      cosigner2Address: PublicAccount.createFromPublicKey(c2Pub, net.networkType).address.plain(),
      minApproval: 2,
      minRemoval: 2,
      deadlineHours: Math.min(24, Math.max(1, Number(args['deadline-hours'] || 6))),
      maxFeeAtomic: String(args['max-fee-atomic'] || '500000'),
    };
    fs.writeFileSync(outFile, JSON.stringify(spec, null, 2), { mode: 0o600 });
    console.log(`✅ Wrote unsigned 2-of-2 conversion spec (ZERO keys) to ${outFile}`);
    console.log(JSON.stringify(spec, null, 2));
    return;
  }

  if (cmd === 'sign-convert-cold') {
    const inFile = args.in || 'convert_2of2_unsigned.json';
    const outFile = args.out || 'convert_2of2_step1.json';
    const spec = JSON.parse(fs.readFileSync(inFile, 'utf8'));
    if (spec.kind !== 'SIRIUS_2OF2_CONVERT_UNSIGNED') throw new Error('Invalid unsigned conversion JSON');
    const net = NETWORK_PARAMS[spec.network];
    console.log('\n=== OFFLINE COLD ISSUER: CONVERT TO 2-OF-2 MULTISIG ===');
    console.log(`  Network:      ${spec.network.toUpperCase()} (${net.networkType})`);
    console.log(`  Cold Issuer:  ${spec.coldIssuerAddress}`);
    console.log(`  Cosigner #1:  ${spec.cosigner1Address}`);
    console.log(`  Cosigner #2:  ${spec.cosigner2Address}`);
    const pkCold = await promptHidden('Enter Cold Issuer 64-hex private key (hidden)');
    if (!/^[0-9a-fA-F]{64}$/.test(pkCold)) throw new Error('Expected 64-hex private key');
    const accCold = Account.createFromPrivateKey(pkCold, net.networkType, 1);
    if (accCold.publicKey.toUpperCase() !== spec.coldIssuerPubKey) {
      throw new Error('Private key does not match coldIssuerPubKey in unsigned spec');
    }
    const modTx = ModifyMultisigAccountTransaction.create(
      Deadline.create(spec.deadlineHours || 6),
      2,
      2,
      [
        new MultisigCosignatoryModification(
          MultisigCosignatoryModificationType.Add,
          PublicAccount.createFromPublicKey(spec.cosigner1PubKey, net.networkType)
        ),
        new MultisigCosignatoryModification(
          MultisigCosignatoryModificationType.Add,
          PublicAccount.createFromPublicKey(spec.cosigner2PubKey, net.networkType)
        ),
      ],
      net.networkType
    ).toAggregateV1(accCold.publicAccount);
    const aggTx = AggregateTransaction.createCompleteV1(
      Deadline.create(spec.deadlineHours || 6),
      [modTx],
      net.networkType,
      [],
      uint64FromDecimalStr(spec.maxFeeAtomic || '500000')
    );
    const signedCold = accCold.sign(aggTx, net.generationHash);
    const step1 = {
      ...spec,
      kind: 'SIRIUS_2OF2_CONVERT_PARTIAL',
      txHash: signedCold.hash,
      basePayload: signedCold.payload,
      cosignatures: [],
    };
    fs.writeFileSync(outFile, JSON.stringify(step1, null, 2), { mode: 0o600 });
    console.log(`✅ Cold Issuer signed. Carry ${outFile} to Offline Cosigner #1 and #2 (run sign-convert-cosigner on each).`);
    return;
  }

  if (cmd === 'sign-convert-cosigner') {
    const inFile = args.in || 'convert_2of2_step1.json';
    const outFile = args.out || inFile;
    const artifact = JSON.parse(fs.readFileSync(inFile, 'utf8'));
    if (artifact.kind !== 'SIRIUS_2OF2_CONVERT_PARTIAL') throw new Error('Invalid partial conversion JSON');
    const net = NETWORK_PARAMS[artifact.network];
    const decoded = TransactionMapping.createFromPayload(artifact.basePayload);
    if (
      decoded.type !== TransactionType.AGGREGATE_COMPLETE_V1 ||
      !Array.isArray(decoded.innerTransactions) ||
      decoded.innerTransactions.length !== 1 ||
      decoded.innerTransactions[0].type !== TransactionType.MODIFY_MULTISIG_ACCOUNT
    ) {
      throw new Error('SECURITY REFUSAL: Binary payload is not a single ModifyMultisigAccount AggregateCompleteV1');
    }
    const inner = decoded.innerTransactions[0];
    console.log('\n=== OFFLINE COSIGNER REVIEW: 2-OF-2 MULTISIG CONVERSION ===');
    console.log(`  Network:       ${artifact.network.toUpperCase()} (${net.networkType})`);
    console.log(`  Cold Issuer:   ${artifact.coldIssuerAddress}`);
    console.log(`  Threshold:     minApproval=${inner.minApprovalDelta}, minRemoval=${inner.minRemovalDelta}`);
    console.log(`  Adding:        ${(inner.modifications || []).map((m) => m.cosignatoryPublicAccount.address.plain()).join(', ')}`);
    const pk = await promptHidden('Enter Cosigner 64-hex private key (hidden)');
    if (!/^[0-9a-fA-F]{64}$/.test(pk)) throw new Error('Expected 64-hex private key');
    const acc = Account.createFromPrivateKey(pk, net.networkType, 1);
    const pub = acc.publicKey.toUpperCase();
    if (pub !== artifact.cosigner1PubKey && pub !== artifact.cosigner2PubKey) {
      throw new Error('Private key does not match Cosigner #1 or Cosigner #2 in artifact');
    }
    const cosig = CosignatureTransaction.signTransactionPayload(acc, artifact.basePayload, net.generationHash);
    const existing = (artifact.cosignatures || []).filter((c) => String(c.signer || '').toUpperCase() !== pub);
    existing.push({ parentHash: cosig.parentHash, signature: cosig.signature, signer: cosig.signer });
    const nextArtifact = { ...artifact, cosignatures: existing };
    if (existing.length >= 2) {
      const combined = BuilderAgg.appendSignaturesV1(
        {
          payload: artifact.basePayload,
          hash: artifact.txHash,
          signer: artifact.coldIssuerPubKey,
          type: TransactionType.AGGREGATE_COMPLETE_V1,
          networkType: net.networkType,
        },
        existing
      );
      nextArtifact.kind = 'SIRIUS_2OF2_CONVERT_READY';
      nextArtifact.payload = combined.payload;
      console.log(`✅ Both cosigners signed! Wrote ready-to-broadcast artifact to ${outFile}`);
    } else {
      console.log(`✅ Cosigner signed (${existing.length}/2). Carry ${outFile} to the 2nd offline cosigner.`);
    }
    fs.writeFileSync(outFile, JSON.stringify(nextArtifact, null, 2), { mode: 0o600 });
    return;
  }

  if (cmd === 'broadcast') {
    const inFile = args.in || 'refill_ready.json';
    const ready = JSON.parse(fs.readFileSync(inFile, 'utf8'));
    if (ready.kind !== 'SIRIUS_2OF2_REFILL_READY' && ready.kind !== 'SIRIUS_2OF2_CONVERT_READY') {
      throw new Error('Invalid ready-to-broadcast JSON (expected SIRIUS_2OF2_REFILL_READY or SIRIUS_2OF2_CONVERT_READY)');
    }
    const net = NETWORK_PARAMS[ready.network];
    const nodeUrl = args.node || net.nodeUrl;
    console.log(`Broadcasting ${ready.kind} txHash=${ready.txHash} to ${nodeUrl}...`);
    const res = await announceAndWaitConfirmed(nodeUrl, ready.payload, ready.txHash);
    if (!res.confirmed) throw new Error(`Broadcast did not confirm: ${JSON.stringify(res)}`);
    console.log(`✅ CONFIRMED on ${ready.network.toUpperCase()} at height ${res.height}!`);
    console.log(`   Explorer: ${net.explorerBase}/tx/${ready.txHash}`);
    if (ready.kind === 'SIRIUS_2OF2_REFILL_READY') {
      const newBal = await getAccountMosaicAtomic(nodeUrl, ready.recipientHotFloat, ready.mosaicIdHex);
      console.log(`   Hot Float (${ready.recipientHotFloat}) balance of ${ready.mosaicIdHex}: ${formatAtomic6(newBal)}`);
    } else {
      const ms = await fetchJson(`${nodeUrl}/account/${ready.coldIssuerAddress}/multisig`);
      console.log(`   Verified on-chain multisig: ${JSON.stringify(ms.json && ms.json.multisig)}`);
    }
    return;
  }

  console.log(
    'Usage: node scripts/sirius_multisig_mosaic_helper.js ' +
      '<build-convert|sign-convert-cold|sign-convert-cosigner|build-refill|sign-cosigner1|sign-cosigner2|broadcast|--testnet2-dry-run>'
  );
}

if (require.main === module) {
  main().catch((err) => {
    console.error('❌ Error:', err.message);
    process.exit(1);
  });
}

module.exports = {
  buildRefillAggregateTx,
  signRefillStep1,
  verifyAndCosignStep2,
};
