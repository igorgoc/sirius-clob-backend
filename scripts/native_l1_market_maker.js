#!/usr/bin/env node
/**
 * Pillar 2: Collar-Guarded 2-of-3 Autonomous Native L1 Market Maker (Smart Deadband Re-Quoting)
 *
 * Maintains tight Bid/Ask spreads directly on Sirius Native L1 (`catapult.plugins.exchange`)
 * for `XPX/USDT` and `XPX/BNB` with near-zero gas cost (~$0.03/month on Mainnet):
 *
 *   1. Smart Deadband Rule (default ±1.5%):
 *      - Only submits an on-chain tx when the 2-of-3 BFT Fair Price moves >1.5% away from
 *        our resting quote OR when a resting offer is filled >50% (or missing).
 *      - Sends ZERO transactions when price is quiet (0 XPX spent!).
 *   2. 1-Block Atomic Re-Quote:
 *      - Uses `[RemoveExchangeOffer, AddExchangeOffer]` inside ONE `AggregateCompleteTransaction`
 *        so resting liquidity refreshes in 1 block (~15s) with zero book gap.
 *   3. 2-of-3 BFT Price Collar + Non-Drain Guard:
 *      - Every signed payload is independently verified by `bftServices.verifyMmQuoteAgainstBftCollar`
 *        (±3% max deviation from 2-of-3 BFT Fair Price + ZERO Transfer transactions allowed!).
 *
 * Usage:
 *   node scripts/native_l1_market_maker.js --step [--dry-run] [--pair xpx_usdt]
 *   node scripts/native_l1_market_maker.js --daemon [--interval 30000]
 */

'use strict';

const fs = require('fs');
const path = require('path');
const sdk = require('tsjs-xpx-chain-sdk');
const {
  Account,
  AddExchangeOffer,
  AddExchangeOfferTransaction,
  AggregateTransaction,
  Deadline,
  ExchangeOfferType,
  MosaicId,
  RemoveExchangeOffer,
  RemoveExchangeOfferTransaction,
  UInt64,
} = sdk;

const config = require('../dashboard/testnet2_config');
const nativeL1 = require('../dashboard/native_l1_exchange');
const bftServices = require('../dashboard/bft_l1_services');

const DEFAULT_DEADBAND_PCT = Number(process.env.SIRIUS_L1_MM_DEADBAND_PCT || 1.5);
const DEFAULT_HALF_SPREAD_PCT = Number(process.env.SIRIUS_L1_MM_HALF_SPREAD_PCT || 0.8);
const DEFAULT_COLLAR_PCT = Number(process.env.SIRIUS_MM_MAX_COLLAR_PCT || 3.0);
const DEFAULT_MIN_REMAINING_RATIO = Number(process.env.SIRIUS_L1_MM_MIN_REMAINING_RATIO || 0.5);
const DEFAULT_OFFER_DURATION_BLOCKS = 57600;
const ESTIMATED_XPX_PER_REQUOTE = 0.28;
const MM_ADD_MAX_FEE_ATOMIC = 250000;
const MM_REPLACE_MAX_FEE_ATOMIC = 380000;
const MM_IN_FLIGHT_COOLDOWN_MS = Number(process.env.SIRIUS_L1_MM_COOLDOWN_MS || 90000);
const mmInFlightByKey = new Map(); // "<pubKey>:pair:side" -> { txHash, sentAtMs }

/**
 * Default 5-Tier Ladder Configuration (all tiers stay strictly inside the ±5.0% F-10 BFT hard collar).
 * Each tier runs on its own Sirius sub-account because Catapult Exchange V1 allows 1 Buy + 1 Sell per pair per account.
 *   - 5 accounts × (1 Buy + 1 Sell) = 5 Bid levels + 5 Ask levels on XPX/USDT and XPX/BNB,
 *     plus deep multi-level synthetic liquidity on 2-hop BNB/USDT.
 */
const DEFAULT_LADDER_TIERS = Object.freeze([
  Object.freeze({ tier: 1, name: 'MM-1', halfSpreadPct: 0.8, sizeWeight: 0.15, deadbandPct: 1.5 }),
  Object.freeze({ tier: 2, name: 'MM-2', halfSpreadPct: 1.5, sizeWeight: 0.20, deadbandPct: 1.5 }),
  Object.freeze({ tier: 3, name: 'MM-3', halfSpreadPct: 2.4, sizeWeight: 0.20, deadbandPct: 1.8 }),
  Object.freeze({ tier: 4, name: 'MM-4', halfSpreadPct: 3.4, sizeWeight: 0.22, deadbandPct: 2.0 }),
  Object.freeze({ tier: 5, name: 'MM-5', halfSpreadPct: 4.5, sizeWeight: 0.23, deadbandPct: 2.2 }),
]);
const MIN_XPX_BY_PAIR = Object.freeze({ xpx_usdt: 250, xpx_bnb: 1000 });

const mmTelemetry = {
  startedAt: Date.now(),
  lastRunAt: null,
  totalSteps: 0,
  txsSent: 0,
  txsSkippedByDeadband: 0,
  estimatedXpxSaved: 0,
  collarApprovals: 0,
  collarRejections: 0,
  lastOracleFairPrices: {},
  lastActions: [],
};

const MAX_UINT64 = (1n << 64n) - 1n;
let mmStepInFlight = false;

function uint64FromBigInt(bi) {
  const v = BigInt(bi);
  if (v < 0n || v > MAX_UINT64) {
    throw new Error(`uint64 out of range: ${v.toString()}`);
  }
  return new UInt64([Number(v & 0xffffffffn), Number((v >> 32n) & 0xffffffffn)]);
}

/**
 * Pure Smart Deadband Decision Engine:
 * Decides whether a side (`BUY` or `SELL`) needs an on-chain ADD, atomic REPLACE, or SKIP (0 gas!).
 */
function evaluateDeadbandDecision({
  existingOffer = null,
  fairPrice,
  side, // 'BUY' (Bid = SELL_OFFER) or 'SELL' (Ask = BUY_OFFER)
  halfSpreadPct = DEFAULT_HALF_SPREAD_PCT,
  deadbandPct = DEFAULT_DEADBAND_PCT,
  minRemainingRatio = DEFAULT_MIN_REMAINING_RATIO,
}) {
  const normSide = String(side || '').toUpperCase();
  const fp = Number(fairPrice);
  if (!(fp > 0) || !Number.isFinite(fp)) {
    return { action: 'SKIP', reason: 'INVALID_FAIR_PRICE', targetPrice: null, driftPct: 0 };
  }

  const spreadFrac = Math.max(0.0005, Number(halfSpreadPct) / 100);
  const targetPrice = normSide === 'BUY' ? fp * (1 - spreadFrac) : fp * (1 + spreadFrac);

  if (!existingOffer) {
    return {
      action: 'ADD',
      reason: 'NO_RESTING_OFFER',
      targetPrice,
      currentPrice: null,
      driftPct: 100,
      remainingRatio: 0,
    };
  }

  const currentPrice = Number(existingOffer.priceQuotePerXpx || 0);
  const driftPct = currentPrice > 0 ? Math.abs((currentPrice - targetPrice) / targetPrice) * 100 : 100;
  const initAmt = Number(existingOffer.initialAmountAtomic || 0);
  const remAmt = Number(existingOffer.amountAtomic || 0);
  const remainingRatio = initAmt > 0 ? remAmt / initAmt : 1;

  if (remainingRatio < Number(minRemainingRatio)) {
    return {
      action: 'REPLACE',
      reason: 'OFFER_DEPLETED',
      targetPrice,
      currentPrice,
      driftPct: Number(driftPct.toFixed(3)),
      remainingRatio: Number(remainingRatio.toFixed(3)),
    };
  }

  if (driftPct > Number(deadbandPct)) {
    return {
      action: 'REPLACE',
      reason: 'PRICE_DRIFT_EXCEEDED_DEADBAND',
      targetPrice,
      currentPrice,
      driftPct: Number(driftPct.toFixed(3)),
      remainingRatio: Number(remainingRatio.toFixed(3)),
    };
  }

  return {
    action: 'SKIP',
    reason: 'WITHIN_DEADBAND_ZERO_GAS',
    targetPrice,
    currentPrice,
    driftPct: Number(driftPct.toFixed(3)),
    remainingRatio: Number(remainingRatio.toFixed(3)),
  };
}

function readSecretFileSafe(filePath) {
  const p = String(filePath || '').trim();
  if (!p) return '';
  if (!fs.existsSync(p)) {
    throw new Error(`MM secret file not found: ${p}`);
  }
  return fs.readFileSync(p, 'utf8').trim();
}

function parseHexKeysList(rawText) {
  if (!rawText) return [];
  return String(rawText)
    .split(/[\r\n,;]+/)
    .map((line) => line.replace(/#.*$/, '').trim())
    .filter((k) => /^[0-9a-fA-F]{64}$/.test(k));
}

/**
 * Load dedicated L1 Market Maker account (RAM secret file / env var on Mainnet, or dedicated funded account on Testnet 2).
 */
function loadMarketMakerAccount(overrideAccount = null) {
  if (overrideAccount) return overrideAccount;

  const envPrivFile = String(process.env.SIRIUS_L1_MM_PRIVATE_KEY_FILE || '').trim();
  if (envPrivFile) {
    const fileKey = readSecretFileSafe(envPrivFile);
    if (/^[0-9a-fA-F]{64}$/.test(fileKey)) {
      return Account.createFromPrivateKey(fileKey, config.NETWORK_TYPE, 1);
    }
  }

  const envPriv = String(process.env.SIRIUS_L1_MM_PRIVATE_KEY || '').trim();
  if (/^[0-9a-fA-F]{64}$/.test(envPriv)) {
    return Account.createFromPrivateKey(envPriv, config.NETWORK_TYPE, 1);
  }

  // F-05: Testnet 2 ONLY fallback — NEVER load load_test_accounts.json on Sirius Mainnet!
  if (config.NETWORK_TYPE === 168) {
    const loadAccsPath = path.join(config.STATE_DIR, 'load_test_accounts.json');
    if (fs.existsSync(loadAccsPath)) {
      try {
        const arr = JSON.parse(fs.readFileSync(loadAccsPath, 'utf8'));
        const accObj = Array.isArray(arr) ? (arr[11] || arr[0]) : null;
        if (accObj && /^[0-9a-fA-F]{64}$/.test(String(accObj.privateKey || ''))) {
          return Account.createFromPrivateKey(accObj.privateKey, config.NETWORK_TYPE, 1);
        }
      } catch (_) {}
    }
  }
  return null;
}

/**
 * Load 1..5 distinct Market Maker sub-accounts for the 5-Tier Ladder.
 * Priority:
 *   1. `overrideAccounts` array (for tests)
 *   2. `SIRIUS_L1_MM_LADDER_KEYS_FILE` (RAM-only tmpfs secret file with 1..5 64-hex keys, one per line)
 *   3. `SIRIUS_L1_MM_LADDER_KEYS` (comma/newline-separated 64-hex keys)
 *   4. Individual `SIRIUS_L1_MM_PRIVATE_KEY_1_FILE..5_FILE` / `SIRIUS_L1_MM_PRIVATE_KEY_1..5`
 *   5. Testnet 2 ONLY (`NETWORK_TYPE === 168`) when `useTestnetLadder` or `SIRIUS_L1_MM_LADDER_ENABLED=true`
 *      -> loads 5 distinct accounts from `load_test_accounts.json` (`arr[11..15]`)
 *   6. Fallback to single-account `loadMarketMakerAccount()` (1-tier backward compatibility)
 */
function loadMarketMakerLadderAccounts(options = {}) {
  const seenPubs = new Set();
  const accounts = [];
  const pushAccount = (acc) => {
    if (!acc || !acc.publicKey) return;
    const pub = acc.publicKey.toUpperCase();
    if (seenPubs.has(pub)) return; // Enforce distinct accounts per tier (Catapult allows 1 Buy + 1 Sell/pair/account)
    seenPubs.add(pub);
    accounts.push(acc);
  };

  if (Array.isArray(options.overrideAccounts) && options.overrideAccounts.length > 0) {
    for (const acc of options.overrideAccounts) pushAccount(acc);
    return accounts.slice(0, DEFAULT_LADDER_TIERS.length);
  }

  const ladderFile = String(process.env.SIRIUS_L1_MM_LADDER_KEYS_FILE || '').trim();
  if (ladderFile) {
    for (const hex of parseHexKeysList(readSecretFileSafe(ladderFile))) {
      pushAccount(Account.createFromPrivateKey(hex, config.NETWORK_TYPE, 1));
    }
  }

  if (accounts.length === 0 && process.env.SIRIUS_L1_MM_LADDER_KEYS) {
    for (const hex of parseHexKeysList(process.env.SIRIUS_L1_MM_LADDER_KEYS)) {
      pushAccount(Account.createFromPrivateKey(hex, config.NETWORK_TYPE, 1));
    }
  }

  if (accounts.length === 0) {
    for (let i = 1; i <= DEFAULT_LADDER_TIERS.length; i += 1) {
      const f = String(process.env[`SIRIUS_L1_MM_PRIVATE_KEY_${i}_FILE`] || '').trim();
      const raw = f ? readSecretFileSafe(f) : String(process.env[`SIRIUS_L1_MM_PRIVATE_KEY_${i}`] || '').trim();
      if (/^[0-9a-fA-F]{64}$/.test(raw)) {
        pushAccount(Account.createFromPrivateKey(raw, config.NETWORK_TYPE, 1));
      }
    }
  }

  // F-05: Testnet 2 ONLY ladder fallback — NEVER load load_test_accounts.json on Sirius Mainnet!
  const allowTestnetLadder =
    Boolean(options.useTestnetLadder) || String(process.env.SIRIUS_L1_MM_LADDER_ENABLED || '').toLowerCase() === 'true';
  if (accounts.length === 0 && config.NETWORK_TYPE === 168 && allowTestnetLadder) {
    const loadAccsPath = path.join(config.STATE_DIR, 'load_test_accounts.json');
    if (fs.existsSync(loadAccsPath)) {
      try {
        const arr = JSON.parse(fs.readFileSync(loadAccsPath, 'utf8'));
        const indices = [11, 12, 13, 14, 15];
        for (const idx of indices) {
          const accObj = Array.isArray(arr) ? arr[idx] : null;
          if (accObj && /^[0-9a-fA-F]{64}$/.test(String(accObj.privateKey || ''))) {
            pushAccount(Account.createFromPrivateKey(accObj.privateKey, config.NETWORK_TYPE, 1));
          }
        }
      } catch (_) {}
    }
  }

  if (accounts.length === 0) {
    const single = loadMarketMakerAccount(options.overrideAccount);
    if (single) pushAccount(single);
  }

  return accounts.slice(0, DEFAULT_LADDER_TIERS.length);
}

/**
 * Build and sign an ADD or atomic 1-block REPLACE (`[RemoveExchangeOffer, AddExchangeOffer]`) tx.
 */
function buildSignedMmQuoteTx({
  mmAccount,
  pairCfg,
  side, // 'BUY' or 'SELL'
  action, // 'ADD' or 'REPLACE'
  targetPrice,
  sizeXpx,
  durationBlocks = DEFAULT_OFFER_DURATION_BLOCKS,
}) {
  const normSide = String(side || '').toUpperCase();
  const catapultType = normSide === 'BUY' ? ExchangeOfferType.SELL_OFFER : ExchangeOfferType.BUY_OFFER;
  const numSize = Number(sizeXpx);
  const numPrice = Number(targetPrice);
  const numDur = Number(durationBlocks);
  if (!Number.isFinite(numSize) || numSize <= 0 || !Number.isFinite(numPrice) || numPrice <= 0) {
    throw new Error(`Invalid MM quote parameters (sizeXpx=${sizeXpx}, targetPrice=${targetPrice})`);
  }
  if (!Number.isFinite(numDur) || numDur <= 0) {
    throw new Error(`Invalid MM offer durationBlocks: ${durationBlocks}`);
  }
  const rawXpx = Math.max(1_000_000, Math.round(numSize * Math.pow(10, pairCfg.baseDecimals)));
  const rawQuote = Math.max(1, Math.round(numSize * numPrice * Math.pow(10, pairCfg.quoteDecimals)));
  if (!Number.isFinite(rawXpx) || !Number.isFinite(rawQuote)) {
    throw new Error(`MM atomic quote overflow (sizeXpx=${numSize}, targetPrice=${numPrice})`);
  }
  const xpxAtomic = BigInt(rawXpx);
  const quoteAtomic = BigInt(rawQuote);

  const deadline = Deadline.create();
  const addTx = AddExchangeOfferTransaction.create(
    deadline,
    [
      new AddExchangeOffer(
        new MosaicId(pairCfg.quoteMosaicId),
        uint64FromBigInt(quoteAtomic),
        uint64FromBigInt(xpxAtomic),
        catapultType,
        uint64FromBigInt(BigInt(durationBlocks))
      ),
    ],
    config.NETWORK_TYPE,
    action === 'REPLACE' ? UInt64.fromUint(0) : UInt64.fromUint(MM_ADD_MAX_FEE_ATOMIC)
  );

  let finalTx = addTx;
  if (action === 'REPLACE') {
    const remTx = RemoveExchangeOfferTransaction.create(
      deadline,
      [new RemoveExchangeOffer(new MosaicId(pairCfg.quoteMosaicId), catapultType)],
      config.NETWORK_TYPE,
      UInt64.fromUint(0)
    );
    finalTx = AggregateTransaction.createCompleteV1(
      deadline,
      [remTx.toAggregateV1(mmAccount.publicAccount), addTx.toAggregateV1(mmAccount.publicAccount)],
      config.NETWORK_TYPE,
      [],
      UInt64.fromUint(MM_REPLACE_MAX_FEE_ATOMIC)
    );
  }

  const signed = mmAccount.sign(finalTx, config.GENERATION_HASH);
  return {
    signed,
    xpxAtomic: xpxAtomic.toString(),
    quoteAtomic: quoteAtomic.toString(),
    catapultType,
    isAtomicReplace: action === 'REPLACE',
  };
}

/**
 * Execute ONE Deadband Market-Making Step across requested pairs (`['xpx_usdt', 'xpx_bnb']`).
 * Enforces Smart Deadband (0 gas when quiet) AND 2-of-3 BFT Price Collar Verification!
 */
async function runMarketMakerStep(options = {}) {
  const mmAccount = loadMarketMakerAccount(options.overrideAccount);
  if (!mmAccount) {
    throw new Error('Market Maker account not configured (set SIRIUS_L1_MM_PRIVATE_KEY)');
  }

  const pairs = Array.isArray(options.pairs) && options.pairs.length > 0
    ? options.pairs.map((p) => nativeL1.sanitizePair(p)).filter((p) => p === 'xpx_usdt' || p === 'xpx_bnb')
    : ['xpx_usdt', 'xpx_bnb'];
  const sides = Array.isArray(options.sides) && options.sides.length > 0 ? options.sides : ['BUY', 'SELL'];
  const halfSpreadPct = options.halfSpreadPct !== undefined ? Number(options.halfSpreadPct) : DEFAULT_HALF_SPREAD_PCT;
  const deadbandPct = options.deadbandPct !== undefined ? Number(options.deadbandPct) : DEFAULT_DEADBAND_PCT;
  // F-10: Hard-clamp maxCollarPct to [0.5%, 5.0%]
  const maxCollarPct = Math.min(5.0, Math.max(0.5, options.maxCollarPct !== undefined ? Number(options.maxCollarPct) : DEFAULT_COLLAR_PCT));
  // F-11: Default xpx_bnb size >= 1000 XPX to prevent micro-BNB quantization error (>150 micro-BNB)
  const sizeByPair = options.sizeByPair || { xpx_usdt: 250, xpx_bnb: 1000 };
  const dryRun = Boolean(options.dryRun);
  if (!dryRun && mmStepInFlight) {
    return { ok: true, skipped: true, reason: 'MM_STEP_ALREADY_IN_FLIGHT', results: [], telemetry: getMarketMakerStatus() };
  }
  if (!dryRun) mmStepInFlight = true;

  const stepResults = [];
  mmTelemetry.totalSteps += 1;
  mmTelemetry.lastRunAt = Date.now();

  try {
  // Fetch current active L1 offers for our MM account
  const acctOffers = await nativeL1.getAccountL1Offers(mmAccount.publicKey);

  for (const pair of pairs) {
    const pairCfg = nativeL1.getPairConfig(pair);
    const bftOracle = options.overrideOracle?.[pair] || (await bftServices.getVerifiedBftOraclePrice(pair));
    const oracleMark = Number(bftOracle?.markPrice);
    if (!bftOracle || !Number.isFinite(oracleMark) || oracleMark <= 0) {
      for (const side of sides) {
        stepResults.push({ pair, side, action: 'SKIP', reason: 'INVALID_FAIR_PRICE', gasSpentXpx: 0 });
      }
      continue;
    }
    mmTelemetry.lastOracleFairPrices[pair] = oracleMark;

    for (const side of sides) {
      // F-06: Skip side while a previous re-quote tx is still in-flight (prevents duplicate broadcast storms)
      const flightKey = `${mmAccount.publicKey.toUpperCase()}:${pair}:${side}`;
      const prevFlight = mmInFlightByKey.get(flightKey);
      if (!dryRun && prevFlight) {
        const ageMs = Date.now() - prevFlight.sentAtMs;
        if (ageMs < MM_IN_FLIGHT_COOLDOWN_MS) {
          let stillPending = true;
          try {
            const st = await nativeL1.getL1TransactionStatus(prevFlight.txHash, pair);
            if (st && (st.stage === 'confirmed' || st.stage === 'failed')) {
              mmInFlightByKey.delete(flightKey);
              stillPending = false;
            }
          } catch (_) {}
          if (stillPending) {
            stepResults.push({
              pair,
              side,
              action: 'SKIP',
              reason: 'PREVIOUS_REQUOTE_IN_FLIGHT',
              inFlightTxHash: prevFlight.txHash,
              ageSec: Number((ageMs / 1000).toFixed(1)),
              gasSpentXpx: 0,
            });
            continue;
          }
        } else {
          mmInFlightByKey.delete(flightKey);
        }
      }

      const existing = acctOffers.offers.find((o) => o.pair === pair && o.dexSide === side) || null;
      const decision = evaluateDeadbandDecision({
        existingOffer: existing,
        fairPrice: bftOracle.markPrice,
        side,
        halfSpreadPct,
        deadbandPct,
      });

      if (decision.action === 'SKIP') {
        mmTelemetry.txsSkippedByDeadband += 1;
        mmTelemetry.estimatedXpxSaved = Number((mmTelemetry.estimatedXpxSaved + ESTIMATED_XPX_PER_REQUOTE).toFixed(4));
        stepResults.push({
          pair,
          side,
          action: 'SKIP',
          reason: decision.reason,
          fairPrice: bftOracle.markPrice,
          currentPrice: decision.currentPrice,
          targetPrice: decision.targetPrice,
          driftPct: decision.driftPct,
          gasSpentXpx: 0,
        });
        continue;
      }

      const quoteSizeXpx = Number(sizeByPair[pair] || 250);
      const built = buildSignedMmQuoteTx({
        mmAccount,
        pairCfg,
        side,
        action: decision.action,
        targetPrice: decision.targetPrice,
        sizeXpx: quoteSizeXpx,
      });

      // Mandatory 2-of-3 BFT Price Collar + Non-Drain Verification BEFORE broadcast!
      const collarVerdict = bftServices.verifyMmQuoteAgainstBftCollar({
        signedPayloadHex: built.signed.payload,
        pair,
        bftOracle,
        maxCollarPct,
      });

      if (!collarVerdict.approved) {
        mmTelemetry.collarRejections += 1;
        stepResults.push({
          pair,
          side,
          action: 'REJECTED_BY_BFT_COLLAR',
          code: collarVerdict.code,
          reason: collarVerdict.reason,
          fairPrice: bftOracle.markPrice,
          targetPrice: decision.targetPrice,
        });
        continue;
      }

      mmTelemetry.collarApprovals += 1;

      if (dryRun) {
        stepResults.push({
          pair,
          side,
          action: `${decision.action}_DRY_RUN`,
          reason: decision.reason,
          fairPrice: bftOracle.markPrice,
          targetPrice: decision.targetPrice,
          sizeXpx: quoteSizeXpx,
          isAtomicReplace: built.isAtomicReplace,
          txHash: built.signed.hash,
          bftCollarQuorum: `${collarVerdict.quorumCount}/${collarVerdict.quorumRequired}`,
        });
        continue;
      }

      const ann = await nativeL1.announceSignedL1Payload({
        payload: built.signed.payload,
        hash: built.signed.hash,
        pair,
      });
      mmInFlightByKey.set(flightKey, { txHash: built.signed.hash.toUpperCase(), sentAtMs: Date.now() });
      mmTelemetry.txsSent += 1;
      stepResults.push({
        pair,
        side,
        action: decision.action,
        reason: decision.reason,
        fairPrice: bftOracle.markPrice,
        targetPrice: decision.targetPrice,
        sizeXpx: quoteSizeXpx,
        isAtomicReplace: built.isAtomicReplace,
        txHash: built.signed.hash,
        bftCollarQuorum: `${collarVerdict.quorumCount}/${collarVerdict.quorumRequired}`,
        broadcastLatencyMs: ann.broadcastLatencyMs,
      });
    }
  }

  mmTelemetry.lastActions = stepResults.slice(-20);
  return {
    ok: true,
    dryRun,
    mmPublicKey: mmAccount.publicKey.toUpperCase(),
    mmAddress: mmAccount.address.plain(),
    config: {
      halfSpreadPct,
      deadbandPct,
      maxCollarPct,
    },
    results: stepResults,
    telemetry: getMarketMakerStatus(),
  };
  } finally {
    if (!dryRun) mmStepInFlight = false;
  }
}

/**
 * Execute ONE 5-Tier Ladder Market-Making Step across 1..5 distinct Sirius sub-accounts.
 * Each tier uses its own half-spread (0.8% .. 4.5%, all strictly inside F-10's ±5.0% BFT collar),
 * size weight, and smart deadband so the order book displays 5 Bid + 5 Ask levels on Day 1.
 */
async function runMarketMakerLadderStep(options = {}) {
  const ladderAccounts = loadMarketMakerLadderAccounts({
    overrideAccounts: options.overrideAccounts,
    overrideAccount: options.overrideAccount,
    useTestnetLadder: options.useTestnetLadder,
  });
  if (ladderAccounts.length === 0) {
    throw new Error('Market Maker ladder not configured (set SIRIUS_L1_MM_LADDER_KEYS_FILE or SIRIUS_L1_MM_PRIVATE_KEY)');
  }

  const tierConfigs = Array.isArray(options.tiers) && options.tiers.length > 0 ? options.tiers : DEFAULT_LADDER_TIERS;
  const totalSizeByPair = options.totalSizeByPair || { xpx_usdt: 2500, xpx_bnb: 7500 };
  const pairs = Array.isArray(options.pairs) && options.pairs.length > 0
    ? options.pairs.map((p) => nativeL1.sanitizePair(p)).filter((p) => p === 'xpx_usdt' || p === 'xpx_bnb')
    : ['xpx_usdt', 'xpx_bnb'];
  const sides = Array.isArray(options.sides) && options.sides.length > 0 ? options.sides : ['BUY', 'SELL'];
  const dryRun = Boolean(options.dryRun);

  const tierSummaries = [];
  const allResults = [];

  for (let i = 0; i < ladderAccounts.length; i += 1) {
    const acc = ladderAccounts[i];
    const tCfg = tierConfigs[i] || DEFAULT_LADDER_TIERS[Math.min(i, DEFAULT_LADDER_TIERS.length - 1)];
    const halfSpreadPct = Number(tCfg.halfSpreadPct);
    const deadbandPct = Number(tCfg.deadbandPct || DEFAULT_DEADBAND_PCT);
    const sizeWeight = Number(tCfg.sizeWeight || 1 / ladderAccounts.length);
    // Respect F-10 ±5.0% hard BFT collar cap: every tier stays strictly within [0.5%, 5.0%]
    const tierCollarPct = Math.min(5.0, Math.max(DEFAULT_COLLAR_PCT, Number((halfSpreadPct + 0.5).toFixed(2))));

    const sizeByPair = {};
    for (const p of pairs) {
      const minXpx = MIN_XPX_BY_PAIR[p] || 250;
      sizeByPair[p] = Math.max(minXpx, Math.round(Number(totalSizeByPair[p] || minXpx * ladderAccounts.length) * sizeWeight));
    }

    const res = await runMarketMakerStep({
      overrideAccount: acc,
      overrideOracle: options.overrideOracle,
      pairs,
      sides,
      halfSpreadPct,
      deadbandPct,
      maxCollarPct: tierCollarPct,
      sizeByPair,
      dryRun,
    });

    const taggedResults = (res.results || []).map((r) => ({
      tier: tCfg.tier || i + 1,
      tierName: tCfg.name || `MM-${i + 1}`,
      mmAddress: acc.address.plain(),
      halfSpreadPct,
      ...r,
    }));
    allResults.push(...taggedResults);
    tierSummaries.push({
      tier: tCfg.tier || i + 1,
      name: tCfg.name || `MM-${i + 1}`,
      mmAddress: acc.address.plain(),
      mmPublicKey: acc.publicKey.toUpperCase(),
      halfSpreadPct,
      deadbandPct,
      maxCollarPct: tierCollarPct,
      sizeWeight,
      sizeByPair,
      results: taggedResults,
    });
  }

  return {
    ok: true,
    mode: 'ladder',
    dryRun,
    totalTiers: tierSummaries.length,
    tiers: tierSummaries,
    results: allResults,
    telemetry: getMarketMakerStatus(),
  };
}

function getMarketMakerStatus() {
  const mmAcc = loadMarketMakerAccount();
  let ladderAccounts = [];
  try {
    ladderAccounts = loadMarketMakerLadderAccounts();
  } catch (_) {}
  return {
    ok: true,
    configured: Boolean(mmAcc) || ladderAccounts.length > 0,
    mmAddress: mmAcc ? mmAcc.address.plain() : (ladderAccounts[0] ? ladderAccounts[0].address.plain() : null),
    mmPublicKey: mmAcc ? mmAcc.publicKey.toUpperCase() : (ladderAccounts[0] ? ladderAccounts[0].publicKey.toUpperCase() : null),
    ladderMode: ladderAccounts.length > 1,
    ladderTierCount: ladderAccounts.length,
    ladderAccounts: ladderAccounts.map((acc, i) => ({
      tier: (DEFAULT_LADDER_TIERS[i] && DEFAULT_LADDER_TIERS[i].tier) || i + 1,
      name: (DEFAULT_LADDER_TIERS[i] && DEFAULT_LADDER_TIERS[i].name) || `MM-${i + 1}`,
      address: acc.address.plain(),
      halfSpreadPct: (DEFAULT_LADDER_TIERS[i] && DEFAULT_LADDER_TIERS[i].halfSpreadPct) || DEFAULT_HALF_SPREAD_PCT,
      sizeWeight: (DEFAULT_LADDER_TIERS[i] && DEFAULT_LADDER_TIERS[i].sizeWeight) || 1,
    })),
    config: {
      halfSpreadPct: DEFAULT_HALF_SPREAD_PCT,
      deadbandPct: DEFAULT_DEADBAND_PCT,
      maxCollarPct: DEFAULT_COLLAR_PCT,
      minRemainingRatio: DEFAULT_MIN_REMAINING_RATIO,
    },
    ...mmTelemetry,
  };
}

// CLI entrypoint
if (require.main === module) {
  const args = process.argv.slice(2);
  const isDaemon = args.includes('--daemon');
  const isLadder = args.includes('--ladder');
  const dryRun = args.includes('--dry-run');
  const pairIdx = args.indexOf('--pair');
  const pairs = pairIdx >= 0 && args[pairIdx + 1] ? [args[pairIdx + 1]] : ['xpx_usdt', 'xpx_bnb'];
  const intervalIdx = args.indexOf('--interval');
  const intervalMs = intervalIdx >= 0 ? Math.max(5000, Number(args[intervalIdx + 1]) || 30000) : 30000;

  (async () => {
    const runOnce = async () => {
      try {
        const res = isLadder
          ? await runMarketMakerLadderStep({ pairs, dryRun, useTestnetLadder: config.NETWORK_TYPE === 168 })
          : await runMarketMakerStep({ pairs, dryRun });
        console.log(JSON.stringify(res, null, 2));
      } catch (err) {
        console.error('[Native L1 MM] Step error:', err.message);
        if (!isDaemon) process.exit(1);
      }
    };

    await runOnce();
    if (isDaemon) {
      console.log(`[Native L1 MM] ${isLadder ? '5-Tier Ladder ' : ''}Daemon running every ${intervalMs}ms (deadband=±${DEFAULT_DEADBAND_PCT}%, collar=±${DEFAULT_COLLAR_PCT}%)...`);
      setInterval(runOnce, intervalMs);
    } else {
      process.exit(0);
    }
  })();
}

module.exports = {
  DEFAULT_DEADBAND_PCT,
  DEFAULT_HALF_SPREAD_PCT,
  DEFAULT_COLLAR_PCT,
  DEFAULT_LADDER_TIERS,
  evaluateDeadbandDecision,
  loadMarketMakerAccount,
  loadMarketMakerLadderAccounts,
  buildSignedMmQuoteTx,
  runMarketMakerStep,
  runMarketMakerLadderStep,
  getMarketMakerStatus,
};
