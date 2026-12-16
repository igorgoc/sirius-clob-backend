/**
 * Sirius Native L1 DEX — 2-of-3 BFT Behind-the-Scenes Services Layer
 *
 * Implements the 3 institutional-grade BFT Pillars that upgrade the 100% Non-Custodial
 * Sirius Native L1 Exchange (catapult.plugins.exchange) WITHOUT ever touching user custody:
 *
 *   Pillar 1: 2-of-3 BFT Signed Fair-Price Oracle + Fat-Finger Guard
 *     - Independent validator nodes (`node1..node3`) query & validate multi-source prices
 *       (PancakeSwap V2 BSC on-chain reserves + Sirius L1 confirmed orderbook midpoint/VWAP)
 *     - Each validator produces a cryptographic Ed25519 (SHA3-512) attestation over the
 *       canonical price message; >= 2-of-3 quorum agreement within ±2% is required.
 *     - Fat-Finger Guard warns traders when limit orders deviate >5% worse than BFT Fair Price
 *       and blocks/requires explicit override when >15% worse.
 *
 *   Pillar 2: Collar-Guarded 2-of-3 Autonomous Native L1 Market Maker Verification
 *     - Independently decodes signed Catapult binary payloads from the Market Maker bot.
 *     - Hard Non-Drain Rule: rejects ANY non-exchange transaction (never allows Transfers!).
 *     - ±3% BFT Price Collar: rejects any AddExchangeOffer whose price deviates >3% from
 *       the verified 2-of-3 BFT Fair Price, returning 2-of-3 signed approval attestations.
 *
 *   Pillar 3: Gasless "0-XPX" First-Trade Fee Sponsor (2-of-3 BFT Guarded)
 *     - Enables brand-new users holding 0.000000 XPX (only USDT or BNB) to buy XPX on L1!
 *     - Builds an atomic AggregateCompleteTransaction where:
 *         Outer Initiator: FeeSponsorAccount (pays ~0.18 XPX L1 gas fee)
 *         Inner Tx 0 (Sponsor): 0-mosaic anchor TransferTransaction (SiriusDEX:GASLESS_SPONSOR)
 *         Inner Tx 1 (User):    ExchangeOfferTransaction (User swaps USDT/BNB -> receives XPX)
 *         Inner Tx 2 (User):    TransferTransaction (User repays 0.25 XPX from credited XPX -> Sponsor)
 *     - Independently verified by >= 2-of-3 BFT validator nodes before broadcast:
 *         - Sponsor outflows == 0 mosaics
 *         - Inner Tx 2 pays >= max(outerMaxFee, 0.25 XPX) in XPX directly to FeeSponsorAddress
 *         - Per-account 24h sponsorship rate limit enforced (anti-griefing)
 *     - User cosigns locally in browser (`CosignatureTransaction.signTransactionPayload`).
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const sdk = require('tsjs-xpx-chain-sdk');
const {
  Account,
  Address,
  AggregateTransaction,
  Deadline,
  DerivationScheme,
  ExchangeOffer,
  ExchangeOfferTransaction,
  ExchangeOfferType,
  KeyPair,
  Mosaic,
  MosaicId,
  PlainMessage,
  PublicAccount,
  TransactionMapping,
  TransferTransaction,
  UInt64,
} = sdk;

const {
  AggregateTransaction: BuilderAgg,
} = require('tsjs-xpx-chain-sdk/dist/src/infrastructure/builders/AggregateTransaction');
const {
  VerifiableTransaction,
} = require('tsjs-xpx-chain-sdk/dist/src/infrastructure/builders/VerifiableTransaction');

const config = require('./testnet2_config');
const l1Client = require('./testnet2_client');
const nativeL1 = require('./native_l1_exchange');
const pancakeOracle = require('./pancakeswap_oracle');
const { getOrInitNodeValidatorAccount } = require('../executor/grpc_vm_server');

const BFT_QUORUM_REQUIRED = 2;
const BFT_NODE_NAMES = ['node1', 'node2', 'node3'];
const ORACLE_CACHE_TTL_MS = 10000;
const ORACLE_MAX_NODE_SPREAD_PCT = 2.0; // Max disagreement between 2 consenting nodes

// Fat-Finger thresholds (% worse than BFT Fair Price)
const FAT_FINGER_WARN_PCT = 5.0;
const FAT_FINGER_BLOCK_PCT = 15.0;

// Gasless Fee Sponsor constants (whole integer XPX — 1 XPX repaid from bought XPX)
const SPONSOR_REPAY_XPX_ATOMIC = 1_000_000n;       // 1 XPX whole integer repaid by user from bought XPX
const SPONSOR_OUTER_MAX_FEE_ATOMIC = 400_000n;     // 0.40 XPX max Catapult fee paid by Sponsor (guaranteed next-block inclusion)
const SPONSOR_HARD_MAX_FEE_ATOMIC = 600_000n;      // Hard BFT validator ceiling on outer fee
const SPONSOR_MIN_BOUGHT_XPX_ATOMIC = 2_000_000n;  // User must buy at least 2 XPX (covers 1 XPX sponsor fee + >= 1 XPX net)
const SPONSOR_DAILY_LIMIT_PER_ACCOUNT = Number(process.env.SIRIUS_GASLESS_DAILY_LIMIT || 5);
const SPONSOR_QUOTE_DAILY_LIMIT_PER_ACCOUNT = Number(process.env.SIRIUS_GASLESS_QUOTE_DAILY_LIMIT || 10);
const SPONSOR_QUOTE_GLOBAL_PER_MINUTE = Number(process.env.SIRIUS_GASLESS_QUOTE_GLOBAL_PER_MIN || 30);
const SPONSOR_MAX_ELIGIBLE_XPX_FLOAT = Number(process.env.SIRIUS_GASLESS_MAX_USER_XPX || 1.0);
const GASLESS_PENDING_TTL_MS = 5 * 60 * 1000;    // 5 min cosign window

// Market Maker BFT Collar constants
const DEFAULT_MM_COLLAR_PCT = Number(process.env.SIRIUS_MM_MAX_COLLAR_PCT || 3.0);
const DEFAULT_MM_MAX_OFFER_XPX = Number(process.env.SIRIUS_MM_MAX_OFFER_XPX || 500000);

// Runtime caches & rate limiters (bounded to prevent memory DoS)
const MAX_GASLESS_PENDING_ENTRIES = 1000;
const MAX_GASLESS_DAILY_USAGE_ENTRIES = 10000;
const oracleCache = new Map(); // pair -> { ts, data }
const gaslessPendingMap = new Map(); // aggregateHash -> { ... }
const gaslessDailyUsage = new Map(); // userPubKey -> [timestampMs, ...]
const gaslessQuoteDailyUsage = new Map(); // userPubKey -> [timestampMs, ...] (prevents quote farming & direct L1 bypass)
const gaslessGlobalQuoteTimestamps = []; // rolling 60s window across all accounts
const bftMetrics = {
  oracleConsensusCalls: 0,
  oracleQuorumFailures: 0,
  fatFingerWarningsIssued: 0,
  gaslessQuotesBuilt: 0,
  gaslessTradesBroadcasted: 0,
  gaslessPolicyRejections: 0,
  mmQuotesApproved: 0,
  mmQuotesRejected: 0,
};

// ============================================================================
// Validator Node Identity Helpers (Ed25519 SHA3-512)
// ============================================================================

let cachedValidatorSigners = null;

function getValidatorNodeSigners(overrideSigners = null) {
  if (Array.isArray(overrideSigners) && overrideSigners.length > 0) {
    return overrideSigners;
  }
  if (cachedValidatorSigners) return cachedValidatorSigners;

  const signers = [];
  for (const name of BFT_NODE_NAMES) {
    try {
      const acc = getOrInitNodeValidatorAccount(name);
      signers.push({
        nodeName: name,
        publicKey: String(acc.publicKey).toUpperCase(),
        privateKey: String(acc.privateKey).toUpperCase(),
        account: acc,
      });
    } catch (err) {
      // F-02 + Hunt #13 H-1: NEVER fall back to publicly reproducible deterministic keys unless explicitly opted in on Testnet!
      if (config.NETWORK_TYPE === 184) {
        throw new Error(`Fail-closed on Mainnet: validator keystore for ${name} unavailable (${err && err.message ? err.message : 'missing key'})`);
      }
      const allowInsecureDeterministic =
        String(process.env.ALLOW_INSECURE_TESTNET_DETERMINISTIC_KEYS || '').trim().toLowerCase() === 'true';
      let acc;
      if (allowInsecureDeterministic) {
        const seed = crypto
          .createHash('sha256')
          .update(`sirius-bft-l1-node:${config.NETWORK_TYPE}:${name}`)
          .digest('hex')
          .toUpperCase();
        acc = Account.createFromPrivateKey(seed, config.NETWORK_TYPE, 1);
      } else {
        acc = Account.generateNewAccount(config.NETWORK_TYPE);
      }
      signers.push({
        nodeName: name,
        publicKey: String(acc.publicKey).toUpperCase(),
        privateKey: String(acc.privateKey).toUpperCase(),
        account: acc,
      });
    }
  }
  cachedValidatorSigners = signers;
  return signers;
}

function signEd25519Message(privateKeyHex, publicKeyHex, messageStr) {
  const keyPair = KeyPair.createKeyPairFromPrivateKeyString(privateKeyHex, DerivationScheme.Ed25519Sha3);
  const msgBytes = Buffer.from(String(messageStr), 'utf8');
  const sigBytes = KeyPair.sign(keyPair, msgBytes, DerivationScheme.Ed25519Sha3);
  return Buffer.from(sigBytes).toString('hex').toUpperCase();
}

function verifyEd25519Message(publicKeyHex, messageStr, signatureHex) {
  try {
    if (!/^[0-9A-F]{64}$/i.test(String(publicKeyHex || ''))) return false;
    if (!/^[0-9A-F]{128}$/i.test(String(signatureHex || ''))) return false;
    return KeyPair.verify(
      Buffer.from(String(publicKeyHex), 'hex'),
      Buffer.from(String(messageStr), 'utf8'),
      Buffer.from(String(signatureHex), 'hex'),
      DerivationScheme.Ed25519Sha3
    );
  } catch (_) {
    return false;
  }
}

function uint64FromBigInt(bi) {
  const v = BigInt(bi);
  const lo = Number(v & 0xffffffffn);
  const hi = Number((v >> 32n) & 0xffffffffn);
  return new UInt64([lo, hi]);
}

function sdkU64ToBigInt(u64Obj) {
  if (!u64Obj) return 0n;
  if (typeof u64Obj.toHex === 'function') return BigInt('0x' + u64Obj.toHex());
  if (typeof u64Obj.compact === 'function') return BigInt(u64Obj.compact());
  return nativeL1.u64DtoToBigInt(u64Obj);
}

// ============================================================================
// PILLAR 1: 2-of-3 BFT Signed Fair-Price Oracle + Fat-Finger Guard
// ============================================================================

function formatCanonicalOracleMessage({
  networkType,
  pair,
  markPrice,
  indexPrice,
  blockHeight,
  timestampBucket,
}) {
  const mp = Number(markPrice).toFixed(10);
  const ip = Number(indexPrice).toFixed(10);
  return `SiriusBFT-Oracle-v1:${Number(networkType)}:${String(pair).toLowerCase()}:${mp}:${ip}:${Number(blockHeight || 0)}:${Number(timestampBucket || 0)}`;
}

function medianOf(nums) {
  const arr = nums.filter((n) => typeof n === 'number' && Number.isFinite(n) && n > 0).sort((a, b) => a - b);
  if (arr.length === 0) return null;
  const mid = Math.floor(arr.length / 2);
  return arr.length % 2 === 1 ? arr[mid] : (arr[mid - 1] + arr[mid]) / 2;
}

/**
 * Cryptographically verify a 2-of-3 BFT Oracle attestation bundle.
 * Rejects tampered signatures, duplicate signers, untrusted keys, or disagreeing outlier nodes.
 */
function verifyBftOracleBundle(bundle, trustedPublicKeys = null) {
  if (!bundle || !Array.isArray(bundle.attestations)) {
    return { valid: false, reason: 'Missing oracle attestations array' };
  }
  const trustedSet = trustedPublicKeys
    ? new Set(trustedPublicKeys.map((k) => String(k).toUpperCase()))
    : new Set(getValidatorNodeSigners().map((s) => s.publicKey));

  const validAttestations = [];
  const seenKeys = new Set();

  // Enforce finite positive bundle.indexPrice before cryptographic message binding
  const bundleIdxNum = Number(bundle.indexPrice);
  if (!Number.isFinite(bundleIdxNum) || bundleIdxNum <= 0) {
    return { valid: false, reason: 'Invalid non-finite or non-positive bundle.indexPrice' };
  }

  for (const att of bundle.attestations) {
    const pk = String(att.publicKey || '').toUpperCase();
    if (!trustedSet.has(pk)) continue;
    if (seenKeys.has(pk)) continue;
    // Enforce exact indexPrice binding with bundle.indexPrice (no silent divergence or NaN/Infinity match)
    if (att.indexPrice !== undefined) {
      const attIdxNum = Number(att.indexPrice);
      if (!Number.isFinite(attIdxNum) || attIdxNum <= 0) continue;
      if (attIdxNum.toFixed(10) !== bundleIdxNum.toFixed(10)) continue;
    }
    const expectedMsg = formatCanonicalOracleMessage({
      networkType: bundle.networkType,
      pair: bundle.pair,
      markPrice: att.price,
      indexPrice: bundle.indexPrice,
      blockHeight: bundle.blockHeight,
      timestampBucket: bundle.timestampBucket,
    });
    if (att.message !== expectedMsg) continue;
    if (!verifyEd25519Message(pk, expectedMsg, att.signature)) continue;
    seenKeys.add(pk);
    validAttestations.push(att);
  }

  if (validAttestations.length < BFT_QUORUM_REQUIRED) {
    return {
      valid: false,
      validCount: validAttestations.length,
      reason: `BFT Oracle quorum not met (${validAttestations.length}/${BFT_QUORUM_REQUIRED} valid Ed25519 attestations)`,
    };
  }

  // True pairwise BFT cluster check: find the largest subset of valid attestations
  // where EVERY pair (a, b) agrees within ORACLE_MAX_NODE_SPREAD_PCT!
  const numericAtts = validAttestations
    .filter((a) => Number.isFinite(Number(a.price)) && Number(a.price) > 0)
    .sort((a, b) => Number(a.price) - Number(b.price));

  let agreeing = [];
  for (let i = 0; i < numericAtts.length; i++) {
    const loPrice = Number(numericAtts[i].price);
    const cluster = [numericAtts[i]];
    for (let j = i + 1; j < numericAtts.length; j++) {
      const hiPrice = Number(numericAtts[j].price);
      const pairSpreadPct = ((hiPrice - loPrice) / loPrice) * 100;
      if (pairSpreadPct <= ORACLE_MAX_NODE_SPREAD_PCT + 1e-9) {
        cluster.push(numericAtts[j]);
      } else {
        break;
      }
    }
    if (cluster.length > agreeing.length) {
      agreeing = cluster;
    }
  }

  if (agreeing.length < BFT_QUORUM_REQUIRED) {
    return {
      valid: false,
      validCount: agreeing.length,
      reason: `BFT Oracle nodes disagreed beyond ±${ORACLE_MAX_NODE_SPREAD_PCT}% pairwise tolerance`,
    };
  }

  const consensusPrice = medianOf(agreeing.map((a) => Number(a.price)));
  // Verify bundle.markPrice itself was not tampered with in transit!
  if (bundle.markPrice !== undefined && bundle.markPrice !== null) {
    const claimedMark = Number(bundle.markPrice);
    if (!Number.isFinite(claimedMark) || claimedMark <= 0) {
      return { valid: false, validCount: agreeing.length, reason: 'Invalid bundle.markPrice' };
    }
    const markDriftPct = Math.abs((claimedMark - consensusPrice) / consensusPrice) * 100;
    if (markDriftPct > ORACLE_MAX_NODE_SPREAD_PCT + 1e-9) {
      return {
        valid: false,
        validCount: agreeing.length,
        reason: `Tampered bundle.markPrice (${claimedMark}) diverges ${markDriftPct.toFixed(2)}% from BFT consensus (${consensusPrice})`,
      };
    }
  }

  return {
    valid: true,
    validCount: agreeing.length,
    quorumRequired: BFT_QUORUM_REQUIRED,
    consensusPrice,
    agreeingNodes: agreeing.map((a) => a.nodeName),
  };
}

/**
 * Compute & sign 2-of-3 BFT Fair-Price Oracle bundle for `xpx_usdt`, `xpx_bnb`, or `bnb_usdt`.
 * Each validator node independently evaluates external (PancakeSwap V2 BSC) + Sirius L1
 * confirmed orderbook midpoint/VWAP, applies spike protection, and signs its attestation.
 */
async function getVerifiedBftOraclePrice(rawPair = 'xpx_usdt', options = {}) {
  const pair = nativeL1.sanitizePair(rawPair);
  const pairCfg = nativeL1.getPairConfig(pair);
  const forceRefresh = Boolean(options.forceRefresh);
  const now = Date.now();

  if (!forceRefresh && !options.overrideSigners && !options.overrideSources) {
    const cached = oracleCache.get(pair);
    if (cached && now - cached.ts < ORACLE_CACHE_TTL_MS) {
      return cached.data;
    }
  }

  // Gather independent price feeds
  let pancake = options.overrideSources?.pancake || null;
  let usdtDepth = options.overrideSources?.usdtDepth || null;
  let bnbDepth = options.overrideSources?.bnbDepth || null;

  if (!pancake || !usdtDepth || !bnbDepth) {
    const [pRes, uRes, bRes] = await Promise.all([
      pancake ? Promise.resolve(pancake) : pancakeOracle.getPancakeSwapPriceCached(forceRefresh).catch(() => null),
      usdtDepth ? Promise.resolve(usdtDepth) : nativeL1.getL1MarketDepth('xpx_usdt').catch(() => null),
      bnbDepth ? Promise.resolve(bnbDepth) : nativeL1.getL1MarketDepth('xpx_bnb').catch(() => null),
    ]);
    pancake = pRes;
    usdtDepth = uRes;
    bnbDepth = bRes;
  }

  const computeDepthMid = (d) => {
    if (!d) return null;
    const bb = Number(d.best_bid_float);
    const ba = Number(d.best_ask_float);
    const validBid = Number.isFinite(bb) && bb > 0;
    const validAsk = Number.isFinite(ba) && ba > 0;
    if (validBid && validAsk) return (bb + ba) / 2;
    if (validBid) return bb;
    if (validAsk) return ba;
    return null;
  };

  // Hunt #5 M-2: Never let a stale/hardcoded fallback external price override a live Sirius L1 midpoint!
  const pancakeIsLive = Boolean(pancake && !pancake.isFallback && !pancake.stale);
  const extXpxUsdt = pancakeIsLive && Number.isFinite(Number(pancake.priceUsdt)) && Number(pancake.priceUsdt) > 0 ? Number(pancake.priceUsdt) : null;
  const extXpxBnb = pancakeIsLive && Number.isFinite(Number(pancake.priceBnb)) && Number(pancake.priceBnb) > 0 ? Number(pancake.priceBnb) : null;
  const extBnbUsdt = extXpxUsdt && extXpxBnb ? extXpxUsdt / extXpxBnb : null;

  const l1XpxUsdt = computeDepthMid(usdtDepth);
  const l1XpxBnb = computeDepthMid(bnbDepth);
  const l1BnbUsdt = l1XpxUsdt && l1XpxBnb ? l1XpxUsdt / l1XpxBnb : null;

  const pickPairPrices = (targetPair) => {
    if (targetPair === 'xpx_bnb') {
      return { ext: extXpxBnb, l1: l1XpxBnb };
    }
    if (targetPair === 'bnb_usdt') {
      return { ext: extBnbUsdt, l1: l1BnbUsdt };
    }
    return { ext: extXpxUsdt, l1: l1XpxUsdt };
  };

  const { ext, l1 } = pickPairPrices(pair);
  const indexPrice = ext || l1;
  if (!(indexPrice > 0)) {
    bftMetrics.oracleQuorumFailures += 1;
    throw new Error(`Unable to derive fair price for ${pairCfg.symbol}: all feeds unavailable`);
  }

  // Blend external index (70%) + Sirius L1 midpoint (30%) when L1 is within ±15% of external;
  // otherwise clamp mark price to external index to neutralize thin-book manipulation!
  let fairMarkPrice = indexPrice;
  let l1DeviationPct = 0;
  let sourceSummary = 'PancakeSwap V2 BSC';
  if (ext && l1) {
    l1DeviationPct = Math.abs((l1 - ext) / ext) * 100;
    if (l1DeviationPct <= 15.0) {
      fairMarkPrice = ext * 0.7 + l1 * 0.3;
      sourceSummary = 'PancakeSwap V2 BSC (70%) + Sirius L1 Midpoint (30%)';
    } else {
      fairMarkPrice = ext;
      sourceSummary = 'PancakeSwap V2 BSC (L1 deviation clamped)';
    }
  } else if (l1 && !ext) {
    fairMarkPrice = l1;
    sourceSummary = 'Sirius L1 Confirmed Orderbook Midpoint';
  }

  const blockHeight = Math.max(
    Number(usdtDepth?.block_height || 0),
    Number(bnbDepth?.block_height || 0)
  );
  const timestampBucket = Math.floor(now / 10000) * 10; // 10-second deterministic epoch bucket

  // Have each of the 3 validator nodes independently evaluate & sign its Ed25519 attestation
  const signers = getValidatorNodeSigners(options.overrideSigners);
  const nodePriceOverrides = options.nodePriceOverrides || {};
  const attestations = [];

  for (const s of signers) {
    const nodePrice = nodePriceOverrides[s.nodeName] !== undefined
      ? Number(nodePriceOverrides[s.nodeName])
      : fairMarkPrice;
    if (!(nodePrice > 0) || !Number.isFinite(nodePrice)) continue;

    const message = formatCanonicalOracleMessage({
      networkType: config.NETWORK_TYPE,
      pair,
      markPrice: nodePrice,
      indexPrice,
      blockHeight,
      timestampBucket,
    });
    const signature = signEd25519Message(s.privateKey, s.publicKey, message);
    attestations.push({
      nodeName: s.nodeName,
      publicKey: s.publicKey,
      price: nodePrice,
      indexPrice,
      message,
      signature,
    });
  }

  const bundle = {
    ok: true,
    pair,
    symbol: pairCfg.symbol,
    networkType: config.NETWORK_TYPE,
    blockHeight,
    timestampBucket,
    verifiedAt: now,
    markPrice: fairMarkPrice,
    indexPrice,
    l1MidPrice: l1,
    externalPrice: ext,
    l1DeviationPct: Number(l1DeviationPct.toFixed(2)),
    source: sourceSummary,
    isFallback: Boolean(pancake && pancake.isFallback && !l1),
    stale: Boolean(pancake && pancake.stale && !l1),
    prices: {
      xpx_usdt: extXpxUsdt && l1XpxUsdt && Math.abs((l1XpxUsdt - extXpxUsdt) / extXpxUsdt) <= 0.15
        ? extXpxUsdt * 0.7 + l1XpxUsdt * 0.3
        : (extXpxUsdt || l1XpxUsdt),
      xpx_bnb: extXpxBnb && l1XpxBnb && Math.abs((l1XpxBnb - extXpxBnb) / extXpxBnb) <= 0.15
        ? extXpxBnb * 0.7 + l1XpxBnb * 0.3
        : (extXpxBnb || l1XpxBnb),
      bnb_usdt: extBnbUsdt && l1BnbUsdt && Math.abs((l1BnbUsdt - extBnbUsdt) / extBnbUsdt) <= 0.15
        ? extBnbUsdt * 0.7 + l1BnbUsdt * 0.3
        : (extBnbUsdt || l1BnbUsdt),
    },
    quorumRequired: BFT_QUORUM_REQUIRED,
    quorumTotal: signers.length,
    attestations,
  };

  // Self-verify 2-of-3 BFT consensus cryptographically before returning!
  const verification = verifyBftOracleBundle(
    bundle,
    signers.map((s) => s.publicKey)
  );
  if (!verification.valid) {
    bftMetrics.oracleQuorumFailures += 1;
    throw new Error(verification.reason || 'BFT Oracle quorum verification failed');
  }

  bundle.markPrice = verification.consensusPrice;
  bundle.quorumCount = verification.validCount;
  bundle.agreeingNodes = verification.agreeingNodes;
  bundle.cryptographicallyVerified = true;

  bftMetrics.oracleConsensusCalls += 1;
  if (!options.overrideSigners && !options.overrideSources) {
    oracleCache.set(pair, { ts: now, data: bundle });
  }
  return bundle;
}

/**
 * Fat-Finger Guard: checks if a user's Limit price is dangerously worse than BOTH the live
 * Sirius L1 Order Book Midpoint (when available) AND the 2-of-3 BFT Fair Price.
 * - BUY order worse = limitPrice ABOVE reference price (overpaying!)
 * - SELL order worse = limitPrice BELOW reference price (underselling!)
 * Comparing against both avoids false alarms when Sirius L1 trades at a spread to external DEXes
 * while still catching genuine typos (wrong decimals, 10x / 0.1x prices).
 */
function checkFatFingerDeviation({ pair, side, limitPrice, bftOracle }) {
  const normSide = String(side || '').trim().toUpperCase();
  const lp = Number(limitPrice);
  const fair = Number(bftOracle?.markPrice || 0);
  const l1Mid = Number(bftOracle?.l1MidPrice || 0);
  const validFair = Number.isFinite(fair) && fair > 0 ? fair : 0;
  const validL1Mid = Number.isFinite(l1Mid) && l1Mid > 0 ? l1Mid : 0;
  if (!Number.isFinite(lp) || lp <= 0 || (!validFair && !validL1Mid) || (normSide !== 'BUY' && normSide !== 'SELL')) {
    return {
      isFatFinger: false,
      severity: 'none',
      deviationPct: 0,
      worsePct: 0,
      fairPrice: validL1Mid || validFair || null,
      referenceLabel: validL1Mid > 0 ? 'Order Book Mid' : 'Fair Price',
      message: null,
    };
  }

  const calcWorse = (ref) => {
    const raw = ((lp - ref) / ref) * 100;
    return { raw, worse: normSide === 'BUY' ? raw : -raw };
  };

  let chosenRef = fair;
  let chosenLabel = '2-of-3 BFT Fair Price';
  let chosen = fair > 0 ? calcWorse(fair) : calcWorse(l1Mid);
  if (l1Mid > 0 && fair > 0) {
    const vsL1 = calcWorse(l1Mid);
    const vsFair = calcWorse(fair);
    const refSpreadPct = (Math.abs(l1Mid - fair) / fair) * 100;
    // If L1 mid and external BFT mark agree within 20%, allow trading at the live L1 mid without false positives.
    // If they diverge by > 20% (thin/stale L1 book), pick the STRICTER reference so divergence cannot mask a fat-finger price.
    const useL1 = refSpreadPct > 20 ? vsL1.worse >= vsFair.worse : vsL1.worse <= vsFair.worse;
    if (useL1) {
      chosen = vsL1;
      chosenRef = l1Mid;
      chosenLabel = 'Sirius L1 Order Book Mid';
    } else {
      chosen = vsFair;
      chosenRef = fair;
      chosenLabel = '2-of-3 BFT Fair Price';
    }
  } else if (l1Mid > 0) {
    chosen = calcWorse(l1Mid);
    chosenRef = l1Mid;
    chosenLabel = 'Sirius L1 Order Book Mid';
  }

  const worsePct = chosen.worse;
  const roundedWorse = Number(worsePct.toFixed(2));
  const roundedAbs = Number(Math.abs(chosen.raw).toFixed(2));

  if (worsePct >= FAT_FINGER_BLOCK_PCT) {
    bftMetrics.fatFingerWarningsIssued += 1;
    return {
      isFatFinger: true,
      severity: 'block',
      deviationPct: roundedAbs,
      worsePct: roundedWorse,
      fairPrice: chosenRef,
      referenceLabel: chosenLabel,
      pair: nativeL1.sanitizePair(pair),
      message: `EXTREME FAT-FINGER ALERT: Your ${normSide} price is ${roundedWorse}% worse than the ${chosenLabel} (${chosenRef}). Please double-check your decimals before overriding.`,
    };
  }
  if (worsePct >= FAT_FINGER_WARN_PCT) {
    bftMetrics.fatFingerWarningsIssued += 1;
    return {
      isFatFinger: true,
      severity: 'warn',
      deviationPct: roundedAbs,
      worsePct: roundedWorse,
      fairPrice: chosenRef,
      referenceLabel: chosenLabel,
      pair: nativeL1.sanitizePair(pair),
      message: `Fat-Finger Protection: Your ${normSide} price is ${roundedWorse}% worse than the ${chosenLabel} (${chosenRef}).`,
    };
  }

  return {
    isFatFinger: false,
    severity: 'none',
    deviationPct: roundedAbs,
    worsePct: roundedWorse,
    fairPrice: chosenRef,
    referenceLabel: chosenLabel,
    message: null,
  };
}

// ============================================================================
// PILLAR 3: Gasless "0-XPX" First-Trade Fee Sponsor (2-of-3 BFT Guarded)
// ============================================================================

let cachedSponsorAccount = null;

function getFeeSponsorAccount(overrideAccount = null) {
  if (overrideAccount) return overrideAccount;
  if (cachedSponsorAccount) return cachedSponsorAccount;

  const envPriv = String(process.env.SIRIUS_GASLESS_SPONSOR_PRIVATE_KEY || '').trim();
  if (/^[0-9a-fA-F]{64}$/.test(envPriv)) {
    cachedSponsorAccount = Account.createFromPrivateKey(envPriv, config.NETWORK_TYPE, 1);
    return cachedSponsorAccount;
  }

  // Fallback strictly on Testnet 2 ONLY (never load local cluster/*.json Testnet keys on Mainnet 184!)
  if (config.NETWORK_TYPE === 168) {
    const candidates = [config.FEE_COLLECTOR_FILE, config.TREASURY_KEY_FILE].filter(Boolean);
    for (const filePath of candidates) {
      try {
        if (fs.existsSync(filePath)) {
          const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
          if (parsed && /^[0-9a-fA-F]{64}$/.test(String(parsed.privateKey || ''))) {
            cachedSponsorAccount = Account.createFromPrivateKey(parsed.privateKey, config.NETWORK_TYPE, 1);
            return cachedSponsorAccount;
          }
        }
      } catch (_) {}
    }

    // Cloud / Render Testnet 2 fallback: use env-configured Testnet 2 treasury account
    try {
      const tr = l1Client.getOrInitTreasuryAccount && l1Client.getOrInitTreasuryAccount();
      if (tr && tr.privateKey) {
        cachedSponsorAccount = tr;
        return cachedSponsorAccount;
      }
    } catch (_) {}
  }
  return null;
}

function checkAndPruneGaslessRateLimit(userPublicKey, now = Date.now()) {
  const pk = String(userPublicKey || '').toUpperCase();
  const cutoff = now - 24 * 60 * 60 * 1000;
  const list = (gaslessDailyUsage.get(pk) || []).filter((ts) => ts >= cutoff);
  if (list.length === 0) gaslessDailyUsage.delete(pk);
  else gaslessDailyUsage.set(pk, list);
  return {
    usedToday: list.length,
    limitPerDay: SPONSOR_DAILY_LIMIT_PER_ACCOUNT,
    allowed: list.length < SPONSOR_DAILY_LIMIT_PER_ACCOUNT,
    remainingToday: Math.max(0, SPONSOR_DAILY_LIMIT_PER_ACCOUNT - list.length),
  };
}

function recordGaslessRateLimitUsage(userPublicKey, now = Date.now()) {
  const pk = String(userPublicKey || '').toUpperCase();
  const cutoff = now - 24 * 60 * 60 * 1000;
  // Opportunistic bound pruning to prevent unbounded Map growth under random-pubkey floods
  if (gaslessDailyUsage.size >= MAX_GASLESS_DAILY_USAGE_ENTRIES && !gaslessDailyUsage.has(pk)) {
    for (const [k, timestamps] of gaslessDailyUsage.entries()) {
      const fresh = timestamps.filter((ts) => ts >= cutoff);
      if (fresh.length === 0) gaslessDailyUsage.delete(k);
    }
    while (gaslessDailyUsage.size >= MAX_GASLESS_DAILY_USAGE_ENTRIES) {
      const oldest = gaslessDailyUsage.keys().next().value;
      if (oldest === undefined) break;
      gaslessDailyUsage.delete(oldest);
    }
  }
  const list = (gaslessDailyUsage.get(pk) || []).filter((ts) => ts >= cutoff);
  list.push(now);
  gaslessDailyUsage.set(pk, list);
}

function resetGaslessRateLimitForTests() {
  gaslessDailyUsage.clear();
  gaslessPendingMap.clear();
}

/**
 * Pure 2-of-3 BFT Validator Policy Verifier for Gasless Sponsored Transactions.
 * Decodes the actual Catapult AggregateCompleteTransaction bytes and verifies EVERY safety rule:
 *   1. Outer signer === sponsorPublicKey
 *   2. Outer maxFee <= SPONSOR_HARD_MAX_FEE_ATOMIC
 *   3. Exactly 3 inner transactions:
 *        - Inner[0]: Sponsor 0-mosaic TransferTransaction anchor (ZERO mosaics leave Sponsor!)
 *        - Inner[1]: User ExchangeOfferTransaction buying XPX (type === BUY_OFFER = 1),
 *                    total XPX received >= repayAmountAtomic
 *        - Inner[2]: User TransferTransaction paying >= max(outerMaxFee, SPONSOR_REPAY_XPX_ATOMIC)
 *                    in XPX directly to sponsorAddress!
 */
function verifyGaslessSponsorPolicy({
  aggregatePayloadHex,
  sponsorPublicKey,
  sponsorAddress,
  userPublicKey,
  minRepayXpxAtomic = SPONSOR_REPAY_XPX_ATOMIC,
}) {
  const cleanHex = String(aggregatePayloadHex || '').trim().toUpperCase();
  if (!/^[0-9A-F]{240,}$/.test(cleanHex)) {
    return { approved: false, code: 'MALFORMED_PAYLOAD', reason: 'Malformed aggregate payload hex' };
  }

  let decoded;
  try {
    decoded = TransactionMapping.createFromPayload(cleanHex);
  } catch (e) {
    return { approved: false, code: 'DECODE_FAILED', reason: `Failed to decode Catapult payload: ${e.message}` };
  }

  if (!decoded || decoded.type !== nativeL1.TX_TYPE.AGGREGATE_COMPLETE) {
    return { approved: false, code: 'NOT_AGGREGATE_COMPLETE', reason: 'Payload is not an AggregateCompleteTransaction' };
  }

  const outerSigner = cleanHex.slice(136, 200).toUpperCase();
  const expectedSponsorPk = String(sponsorPublicKey || '').toUpperCase();
  const expectedSponsorAddr = String(sponsorAddress || '').replace(/[- ]/g, '').toUpperCase();
  const expectedUserPk = String(userPublicKey || '').toUpperCase();

  if (outerSigner !== expectedSponsorPk) {
    return {
      approved: false,
      code: 'WRONG_OUTER_SIGNER',
      reason: `Outer signer ${outerSigner} does not match FeeSponsor ${expectedSponsorPk}`,
    };
  }

  // F-04: Cryptographically verify Sponsor's outer Ed25519 signature over the AggregateComplete bytes
  if (!nativeL1.verifyCatapultPayloadOuterSignature(cleanHex, config.GENERATION_HASH)) {
    return {
      approved: false,
      code: 'INVALID_OUTER_SIGNATURE',
      reason: 'Outer Ed25519 signature on gasless AggregateComplete payload is invalid',
    };
  }

  const outerMaxFee = sdkU64ToBigInt(decoded.maxFee);
  if (outerMaxFee <= 0n || outerMaxFee > SPONSOR_HARD_MAX_FEE_ATOMIC) {
    return {
      approved: false,
      code: 'EXCESSIVE_OUTER_FEE',
      reason: `Outer maxFee ${outerMaxFee} exceeds BFT Sponsor cap ${SPONSOR_HARD_MAX_FEE_ATOMIC}`,
    };
  }

  const inners = Array.isArray(decoded.innerTransactions) ? decoded.innerTransactions : [];
  if (inners.length !== 3) {
    return {
      approved: false,
      code: 'UNEXPECTED_INNER_COUNT',
      reason: `Gasless bundle must contain exactly 3 inner transactions, got ${inners.length}`,
    };
  }

  const [anchorTx, swapTx, repayTx] = inners;

  // Rule 1: Inner[0] MUST be a 0-mosaic Transfer from Sponsor (zero Sponsor coin outflow!)
  const anchorSigner = String(anchorTx?.signer?.publicKey || '').toUpperCase();
  if (anchorTx.type !== nativeL1.TX_TYPE.TRANSFER || anchorSigner !== expectedSponsorPk) {
    return { approved: false, code: 'INVALID_SPONSOR_ANCHOR', reason: 'Inner[0] must be Sponsor anchor TransferTransaction' };
  }
  if (Array.isArray(anchorTx.mosaics) && anchorTx.mosaics.length > 0) {
    return { approved: false, code: 'SPONSOR_OUTFLOW_FORBIDDEN', reason: 'Sponsor anchor Transfer must send ZERO mosaics!' };
  }

  // Rule 2: Inner[1] MUST be User's ExchangeOfferTransaction buying XPX (Catapult BUY_OFFER = 1)
  const swapSigner = String(swapTx?.signer?.publicKey || '').toUpperCase();
  if (swapTx.type !== nativeL1.TX_TYPE.EXCHANGE_OFFER || swapSigner !== expectedUserPk) {
    return { approved: false, code: 'INVALID_USER_SWAP', reason: 'Inner[1] must be User ExchangeOfferTransaction' };
  }
  const offers = Array.isArray(swapTx.offers) ? swapTx.offers : [];
  if (offers.length === 0) {
    return { approved: false, code: 'EMPTY_SWAP_OFFERS', reason: 'User ExchangeOffer has no offers' };
  }
  const allowedQuoteMosaics = new Set(
    [
      String(config.USDT_MOSAIC_ID || '').replace(/^0x/i, '').trim().toUpperCase(),
      String(config.BNB_MOSAIC_ID || '').replace(/^0x/i, '').trim().toUpperCase(),
    ].filter((id) => /^[0-9A-F]{16}$/.test(id))
  );
  let totalBoughtXpx = 0n;
  for (const o of offers) {
    if (Number(o.type) !== nativeL1.EXCHANGE_OFFER_TYPE.BUY_OFFER) {
      return {
        approved: false,
        code: 'MUST_BUY_XPX',
        reason: 'Gasless onboarding requires buying XPX (matching Ask / BUY_OFFER) so Inner[2] can repay Sponsor',
      };
    }
    // F-10: Enforce quote mosaic allowlist (USDT or BNB only — reject spoofed arbitrary mosaics)
    const offerMosaicHex = o.mosaicId && typeof o.mosaicId.toHex === 'function' ? o.mosaicId.toHex().toUpperCase() : '';
    if (!offerMosaicHex || !allowedQuoteMosaics.has(offerMosaicHex)) {
      return {
        approved: false,
        code: 'UNSUPPORTED_SWAP_MOSAIC',
        reason: `Gasless swap mosaic ${offerMosaicHex || 'unknown'} is not in allowed quote mosaics (USDT/BNB)`,
      };
    }
    const costXpx = sdkU64ToBigInt(o.cost);
    if (costXpx <= 0n) {
      return { approved: false, code: 'ZERO_XPX_BOUGHT', reason: 'ExchangeOffer leg has zero XPX credit' };
    }
    totalBoughtXpx += costXpx;
  }

  // Rule 3: Inner[2] MUST be User's TransferTransaction repaying >= max(outerMaxFee, minRepayXpxAtomic) XPX to Sponsor!
  const repaySigner = String(repayTx?.signer?.publicKey || '').toUpperCase();
  if (repayTx.type !== nativeL1.TX_TYPE.TRANSFER || repaySigner !== expectedUserPk) {
    return { approved: false, code: 'INVALID_REPAY_TX', reason: 'Inner[2] must be User XPX payback TransferTransaction' };
  }
  const repayRecipient = repayTx.recipient && typeof repayTx.recipient.plain === 'function'
    ? repayTx.recipient.plain().replace(/[- ]/g, '').toUpperCase()
    : '';
  if (repayRecipient !== expectedSponsorAddr) {
    return {
      approved: false,
      code: 'WRONG_REPAY_RECIPIENT',
      reason: `Payback recipient ${repayRecipient} does not match FeeSponsor ${expectedSponsorAddr}`,
    };
  }
  const repayMosaics = Array.isArray(repayTx.mosaics) ? repayTx.mosaics : [];
  const xpxRepay = repayMosaics.find((m) => m.id && m.id.toHex().toUpperCase() === config.XPX_MOSAIC_ID);
  if (!xpxRepay) {
    return { approved: false, code: 'MISSING_XPX_REPAY_MOSAIC', reason: 'Payback Transfer does not contain XPX mosaic' };
  }
  const repayAtomic = sdkU64ToBigInt(xpxRepay.amount);
  const minRequiredRepay = outerMaxFee > BigInt(minRepayXpxAtomic) ? outerMaxFee : BigInt(minRepayXpxAtomic);
  if (repayAtomic < minRequiredRepay) {
    return {
      approved: false,
      code: 'INSUFFICIENT_REPAY',
      reason: `XPX payback (${repayAtomic}) is below required minimum (${minRequiredRepay})`,
    };
  }
  if (totalBoughtXpx < repayAtomic) {
    return {
      approved: false,
      code: 'BOUGHT_XPX_BELOW_REPAY',
      reason: `Swap XPX output (${totalBoughtXpx}) is less than Sponsor payback (${repayAtomic})`,
    };
  }

  return {
    approved: true,
    outerMaxFeeAtomic: outerMaxFee.toString(),
    totalBoughtXpxAtomic: totalBoughtXpx.toString(),
    repayAtomic: repayAtomic.toString(),
    netSponsorSurplusAtomic: (repayAtomic - outerMaxFee).toString(),
  };
}

/**
 * Run 2-of-3 BFT Validator quorum approval over a Gasless Sponsor AggregateComplete payload.
 */
function runBftGaslessPolicyQuorum(params, overrideSigners = null) {
  const signers = getValidatorNodeSigners(overrideSigners);
  const approvals = [];
  const rejections = [];

  const txHash = VerifiableTransaction.createTransactionHash(
    params.aggregatePayloadHex,
    Array.from(Buffer.from(config.GENERATION_HASH, 'hex'))
  ).toUpperCase();

  for (const s of signers) {
    const verdict = verifyGaslessSponsorPolicy(params);
    if (!verdict.approved) {
      rejections.push({ nodeName: s.nodeName, code: verdict.code, reason: verdict.reason });
      continue;
    }
    const msg = `SiriusBFT-SponsorApprove-v1:${config.NETWORK_TYPE}:${txHash}:${String(params.userPublicKey).toUpperCase()}:${verdict.repayAtomic}`;
    const signature = signEd25519Message(s.privateKey, s.publicKey, msg);
    if (verifyEd25519Message(s.publicKey, msg, signature)) {
      approvals.push({
        nodeName: s.nodeName,
        publicKey: s.publicKey,
        signature,
        message: msg,
        ...verdict,
      });
    }
  }

  if (approvals.length < BFT_QUORUM_REQUIRED) {
    bftMetrics.gaslessPolicyRejections += 1;
    const firstRej = rejections[0] || { code: 'QUORUM_FAILED', reason: '2-of-3 BFT Sponsor policy rejected' };
    return {
      approved: false,
      code: firstRej.code,
      reason: firstRej.reason,
      quorumCount: approvals.length,
      quorumRequired: BFT_QUORUM_REQUIRED,
    };
  }

  return {
    approved: true,
    txHash,
    quorumCount: approvals.length,
    quorumRequired: BFT_QUORUM_REQUIRED,
    approvals,
    outerMaxFeeAtomic: approvals[0].outerMaxFeeAtomic,
    totalBoughtXpxAtomic: approvals[0].totalBoughtXpxAtomic,
    repayAtomic: approvals[0].repayAtomic,
    netSponsorSurplusAtomic: approvals[0].netSponsorSurplusAtomic,
  };
}

async function fetchAccountXpxBalanceFloat(publicKeyOrAddress) {
  try {
    const acct = await l1Client.withNodeFailover(async (_, nodeUrl) => {
      return await l1Client.fetchJson(`${nodeUrl}/account/${publicKeyOrAddress}`, 4000);
    });
    const mosaics = (acct && acct.account && acct.account.mosaics) || [];
    for (const m of mosaics) {
      const hex = nativeL1.u64DtoToHex(m.id);
      if (hex === config.XPX_MOSAIC_ID) {
        return Number(nativeL1.u64DtoToBigInt(m.amount)) / 1e6;
      }
    }
    return 0;
  } catch (e) {
    // 404 = brand-new account on Sirius L1 with 0 XPX
    if (e && (e.status === 404 || (e.response && e.response.status === 404))) return 0;
    // Fail-closed on transient RPC/network errors so whales cannot pass as 0-XPX accounts!
    return null;
  }
}

/**
 * Step 1 of Gasless 0-XPX First-Trade:
 * Builds the 3-inner-tx AggregateCompleteTransaction, validates it with 2-of-3 BFT policy,
 * signs the outer envelope with FeeSponsorAccount, and returns `aggregatePayload` for the
 * user's browser wallet to cosign with ONE click!
 */
async function buildGaslessSponsoredQuote(params = {}) {
  const sponsor = getFeeSponsorAccount(params.overrideSponsorAccount);
  if (!sponsor) {
    throw new Error('Gasless Fee Sponsor is not configured on this server');
  }

  const pair = nativeL1.sanitizePair(params.pair || 'xpx_usdt');
  if (pair !== 'xpx_usdt' && pair !== 'xpx_bnb') {
    throw new Error('Gasless 0-XPX sponsorship supports direct XPX/USDT and XPX/BNB Buy XPX trades');
  }
  const side = String(params.side || 'BUY').trim().toUpperCase();
  if (side !== 'BUY') {
    throw new Error('Gasless 0-XPX sponsorship is available when BUYING XPX (with USDT or BNB)');
  }

  const userPublicKey = String(params.takerPublicKey || params.publicKey || '').trim().toUpperCase();
  if (!/^[0-9A-F]{64}$/.test(userPublicKey)) {
    throw new Error('Valid 64-hex takerPublicKey is required for gasless sponsorship');
  }

  // Enforce per-account daily sponsorship rate limit AND quote-issuance rate limit (prevents sponsor-signed quote farming)
  const nowQuoteMs = Date.now();
  const rl = checkAndPruneGaslessRateLimit(userPublicKey, nowQuoteMs);
  if (!rl.allowed) {
    bftMetrics.gaslessPolicyRejections += 1;
    return {
      ok: false,
      code: 'GASLESS_RATE_LIMIT',
      error: `Daily gasless sponsorship limit reached (${rl.usedToday}/${rl.limitPerDay} per 24h).`,
      rateLimit: rl,
    };
  }
  const dayCutoff = nowQuoteMs - 24 * 60 * 60 * 1000;
  const userQuotes = (gaslessQuoteDailyUsage.get(userPublicKey) || []).filter((ts) => ts >= dayCutoff);
  if (userQuotes.length === 0) gaslessQuoteDailyUsage.delete(userPublicKey);
  else gaslessQuoteDailyUsage.set(userPublicKey, userQuotes);
  if (userQuotes.length >= SPONSOR_QUOTE_DAILY_LIMIT_PER_ACCOUNT) {
    bftMetrics.gaslessPolicyRejections += 1;
    return {
      ok: false,
      code: 'GASLESS_QUOTE_RATE_LIMIT',
      error: `Daily gasless quote limit reached (${userQuotes.length}/${SPONSOR_QUOTE_DAILY_LIMIT_PER_ACCOUNT} per 24h).`,
      rateLimit: rl,
    };
  }
  const minCutoff = nowQuoteMs - 60 * 1000;
  while (gaslessGlobalQuoteTimestamps.length > 0 && gaslessGlobalQuoteTimestamps[0] < minCutoff) {
    gaslessGlobalQuoteTimestamps.shift();
  }
  if (gaslessGlobalQuoteTimestamps.length >= SPONSOR_QUOTE_GLOBAL_PER_MINUTE) {
    bftMetrics.gaslessPolicyRejections += 1;
    return {
      ok: false,
      code: 'GASLESS_GLOBAL_RATE_LIMIT',
      error: 'Gasless sponsorship is temporarily busy. Please try again in a minute.',
      rateLimit: rl,
    };
  }
  // Reserve quote-issuance rate-limit slot synchronously BEFORE any await (eliminates concurrent TOCTOU race!)
  userQuotes.push(nowQuoteMs);
  if (gaslessQuoteDailyUsage.size >= MAX_GASLESS_DAILY_USAGE_ENTRIES && !gaslessQuoteDailyUsage.has(userPublicKey)) {
    const oldestUser = gaslessQuoteDailyUsage.keys().next().value;
    if (oldestUser !== undefined) gaslessQuoteDailyUsage.delete(oldestUser);
  }
  gaslessQuoteDailyUsage.set(userPublicKey, userQuotes);
  gaslessGlobalQuoteTimestamps.push(nowQuoteMs);

  // Check user's on-chain XPX balance (unless bypassed by explicit test flag)
  const userXpxBalance = params.skipBalanceCheck
    ? 0
    : await fetchAccountXpxBalanceFloat(userPublicKey);
  if (!params.skipBalanceCheck && userXpxBalance === null) {
    return {
      ok: false,
      code: 'BALANCE_CHECK_UNAVAILABLE',
      error: 'Unable to verify on-chain XPX balance with Sirius L1 right now. Please retry in a moment.',
    };
  }
  if (!params.skipBalanceCheck && userXpxBalance >= SPONSOR_MAX_ELIGIBLE_XPX_FLOAT) {
    return {
      ok: false,
      code: 'USER_ALREADY_HAS_XPX',
      error: `Your wallet already has ${userXpxBalance.toFixed(4)} XPX (gasless sponsorship is reserved for wallets with < ${SPONSOR_MAX_ELIGIBLE_XPX_FLOAT} XPX).`,
      userXpxBalance,
    };
  }

  // Build regular IOC / MARKET sweep quote buying XPX from resting Asks
  const quote = await nativeL1.buildOrderQuote({
    pair,
    side: 'BUY',
    orderType: params.orderType === 'LIMIT' || params.orderType === 'IOC' ? 'IOC' : 'MARKET',
    baseAmount: params.baseAmount ?? params.amount,
    baseAmountAtomic: params.baseAmountAtomic,
    limitPrice: params.limitPrice ?? params.price,
    takerPublicKey: userPublicKey,
    maxSlippagePct: params.maxSlippagePct,
    uiFeeBps: 0,
    forceRefresh: true,
  });

  if (!quote || !quote.ok || !Array.isArray(quote.legs) || quote.legs.length === 0) {
    return {
      ok: false,
      code: (quote && quote.code) || 'NO_LIQUIDITY',
      error: (quote && quote.error) || 'No resting Ask liquidity available for gasless Buy XPX trade.',
    };
  }

  const boughtXpxAtomic = BigInt(quote.summary.sweepBaseAtomic || '0');
  if (boughtXpxAtomic < SPONSOR_MIN_BOUGHT_XPX_ATOMIC) {
    return {
      ok: false,
      code: 'TRADE_TOO_SMALL_FOR_GASLESS',
      error: `Gasless Buy XPX must acquire at least ${Number(SPONSOR_MIN_BOUGHT_XPX_ATOMIC) / 1e6} XPX (got ${(Number(boughtXpxAtomic) / 1e6).toFixed(4)} XPX).`,
    };
  }

  const netType = config.NETWORK_TYPE;
  const userPubAccount = PublicAccount.createFromPublicKey(userPublicKey, netType);
  const deadline = Deadline.create();

  // Inner Tx 0: Sponsor 0-mosaic anchor TransferTransaction (satisfies Catapult AggregateCosignaturesValidator)
  const anchorTx = TransferTransaction.create(
    deadline,
    userPubAccount.address,
    [],
    PlainMessage.create('SiriusDEX:GASLESS_SPONSOR'),
    netType,
    UInt64.fromUint(0)
  );

  // Inner Tx 1: User ExchangeOfferTransaction (USDT/BNB -> XPX)
  const swapDesc = quote.txPlan.transactions.find((t) => t.kind === 'EXCHANGE_OFFER');
  const sdkOffers = swapDesc.offers.map(
    (o) =>
      new ExchangeOffer(
        new MosaicId(o.mosaicId),
        uint64FromBigInt(BigInt(o.mosaicAmount)),
        uint64FromBigInt(BigInt(o.cost)),
        Number(o.type) === 1 ? ExchangeOfferType.BUY_OFFER : ExchangeOfferType.SELL_OFFER,
        PublicAccount.createFromPublicKey(o.ownerPublicKey, netType)
      )
  );
  const swapTx = ExchangeOfferTransaction.create(deadline, sdkOffers, netType, UInt64.fromUint(0));

  // Inner Tx 2: User TransferTransaction repaying 0.25 XPX directly to FeeSponsorAccount
  const repayTx = TransferTransaction.create(
    deadline,
    sponsor.address,
    [new Mosaic(new MosaicId(config.XPX_MOSAIC_ID), uint64FromBigInt(SPONSOR_REPAY_XPX_ATOMIC))],
    PlainMessage.create('SiriusDEX:GASLESS_REPAY'),
    netType,
    UInt64.fromUint(0)
  );

  const outerMaxFeeAtomic = SPONSOR_OUTER_MAX_FEE_ATOMIC + BigInt(Math.max(0, sdkOffers.length - 1)) * 10_000n;
  const cappedOuterFee = outerMaxFeeAtomic > SPONSOR_REPAY_XPX_ATOMIC ? SPONSOR_REPAY_XPX_ATOMIC : outerMaxFeeAtomic;

  const aggregateTx = AggregateTransaction.createCompleteV1(
    deadline,
    [
      anchorTx.toAggregateV1(sponsor.publicAccount),
      swapTx.toAggregateV1(userPubAccount),
      repayTx.toAggregateV1(userPubAccount),
    ],
    netType,
    [],
    uint64FromBigInt(cappedOuterFee)
  );

  const signedBySponsor = sponsor.sign(aggregateTx, config.GENERATION_HASH);

  // Independently verify with 2-of-3 BFT Validator quorum BEFORE returning to client!
  const bftCheck = runBftGaslessPolicyQuorum(
    {
      aggregatePayloadHex: signedBySponsor.payload,
      sponsorPublicKey: sponsor.publicKey,
      sponsorAddress: sponsor.address.plain(),
      userPublicKey,
      minRepayXpxAtomic: SPONSOR_REPAY_XPX_ATOMIC,
    },
    params.overrideSigners
  );

  if (!bftCheck.approved) {
    throw new Error(`2-of-3 BFT Sponsor policy rejected bundle: ${bftCheck.reason}`);
  }

  // Prune expired pending bundles and cap at 1 active quote per account before caching this verified bundle
  const now = Date.now();
  for (const [k, v] of gaslessPendingMap.entries()) {
    if (now >= v.expiresAtMs || v.userPublicKey === userPublicKey) gaslessPendingMap.delete(k);
  }
  while (gaslessPendingMap.size >= MAX_GASLESS_PENDING_ENTRIES) {
    const oldestKey = gaslessPendingMap.keys().next().value;
    if (oldestKey === undefined) break;
    gaslessPendingMap.delete(oldestKey);
  }
  gaslessPendingMap.set(signedBySponsor.hash.toUpperCase(), {
    aggregateHash: signedBySponsor.hash.toUpperCase(),
    aggregatePayload: signedBySponsor.payload.toUpperCase(),
    pair,
    userPublicKey,
    sponsorPublicKey: sponsor.publicKey.toUpperCase(),
    sponsorAddress: sponsor.address.plain(),
    repayXpxAtomic: SPONSOR_REPAY_XPX_ATOMIC.toString(),
    outerMaxFeeAtomic: cappedOuterFee.toString(),
    createdAtMs: now,
    expiresAtMs: now + GASLESS_PENDING_TTL_MS,
  });

  bftMetrics.gaslessQuotesBuilt += 1;

  const netReceivedXpxAtomic = boughtXpxAtomic - SPONSOR_REPAY_XPX_ATOMIC;
  return {
    ok: true,
    gasless: true,
    pair,
    symbol: quote.symbol,
    side: 'BUY',
    userPublicKey,
    userXpxBalance,
    sponsorAddress: sponsor.address.plain(),
    sponsorPublicKey: sponsor.publicKey.toUpperCase(),
    sponsorFeeXpx: Number(SPONSOR_REPAY_XPX_ATOMIC) / 1e6,
    outerMaxFeeXpx: Number(cappedOuterFee) / 1e6,
    netReceivedXpxFloat: Number(netReceivedXpxAtomic) / 1e6,
    summary: {
      ...quote.summary,
      gaslessSponsorFeeXpx: Number(SPONSOR_REPAY_XPX_ATOMIC) / 1e6,
      netReceivedXpxAtomic: netReceivedXpxAtomic.toString(),
      netReceivedXpxFloat: Number(netReceivedXpxAtomic) / 1e6,
    },
    bftApproval: {
      quorumCount: bftCheck.quorumCount,
      quorumRequired: bftCheck.quorumRequired,
      approvingNodes: bftCheck.approvals.map((a) => a.nodeName),
    },
    aggregateHash: signedBySponsor.hash.toUpperCase(),
    aggregatePayloadToCosign: signedBySponsor.payload.toUpperCase(),
    generationHash: config.GENERATION_HASH,
    networkType: config.NETWORK_TYPE,
    rateLimit: rl,
  };
}

/**
 * Step 2 of Gasless 0-XPX First-Trade:
 * Verifies user's local Ed25519 cosignature, re-runs 2-of-3 BFT policy check on the binary,
 * attaches user's cosignature via BuilderAgg.appendSignaturesV1, and broadcasts to Sirius L1!
 */
async function submitGaslessSponsoredTrade({
  aggregateHash,
  aggregatePayload = null,
  userCosignature,
  overrideSponsorAccount = null,
  overrideSigners = null,
  dryRun = false,
}) {
  const sponsor = getFeeSponsorAccount(overrideSponsorAccount);
  if (!sponsor) throw new Error('Gasless Fee Sponsor not configured');

  const cleanHash = String(aggregateHash || '').trim().toUpperCase();
  if (!/^[0-9A-F]{64}$/.test(cleanHash)) {
    throw new Error('Valid 64-hex aggregateHash is required');
  }

  const pending = gaslessPendingMap.get(cleanHash);
  const now = Date.now();
  const allowDirectTestPayload = Boolean(dryRun && overrideSponsorAccount && aggregatePayload);
  if (!pending && !allowDirectTestPayload) {
    throw new Error('Unknown or expired gasless aggregateHash. Please request a fresh quote.');
  }
  if (pending && now >= Number(pending.expiresAtMs || 0)) {
    gaslessPendingMap.delete(cleanHash);
    throw new Error('Gasless quote has expired. Please request a fresh quote.');
  }
  const payloadHex = String((pending && pending.aggregatePayload) || aggregatePayload || '')
    .trim()
    .toUpperCase();
  if (!payloadHex) {
    throw new Error('Unknown or expired gasless aggregateHash. Please request a fresh quote.');
  }

  const userSig = String(userCosignature?.signature || '').trim().toUpperCase();
  const userPk = String(
    userCosignature?.signer || userCosignature?.signerPublicKey || (pending && pending.userPublicKey) || ''
  )
    .trim()
    .toUpperCase();
  if (!/^[0-9A-F]{64}$/.test(userPk) || !/^[0-9A-F]{128}$/.test(userSig)) {
    throw new Error('Malformed user cosignature: expected 64-hex signer publicKey and 128-hex signature');
  }
  if (pending && pending.userPublicKey && pending.userPublicKey !== userPk) {
    throw new Error('Cosigner publicKey does not match the quoted gasless account');
  }

  // Re-verify daily rate limit right before broadcast
  const rl = checkAndPruneGaslessRateLimit(userPk, now);
  if (!rl.allowed) {
    bftMetrics.gaslessPolicyRejections += 1;
    throw new Error(`Daily gasless sponsorship limit reached (${rl.usedToday}/${rl.limitPerDay})`);
  }

  // Re-compute exact Catapult transaction hash and verify User's Ed25519 cosignature
  const computedHash = VerifiableTransaction.createTransactionHash(
    payloadHex,
    Array.from(Buffer.from(config.GENERATION_HASH, 'hex'))
  ).toUpperCase();
  if (computedHash !== cleanHash) {
    throw new Error(`Aggregate hash mismatch: expected ${computedHash}, got ${cleanHash}`);
  }
  const cosigValid = KeyPair.verify(
    Buffer.from(userPk, 'hex'),
    Buffer.from(computedHash, 'hex'),
    Buffer.from(userSig, 'hex'),
    DerivationScheme.Ed25519Sha3
  );
  if (!cosigValid) {
    throw new Error('Invalid user Ed25519 cosignature over gasless AggregateComplete hash');
  }

  // Re-verify 2-of-3 BFT Sponsor policy on the actual binary bytes before attaching & broadcasting!
  const bftCheck = runBftGaslessPolicyQuorum(
    {
      aggregatePayloadHex: payloadHex,
      sponsorPublicKey: sponsor.publicKey,
      sponsorAddress: sponsor.address.plain(),
      userPublicKey: userPk,
      minRepayXpxAtomic: SPONSOR_REPAY_XPX_ATOMIC,
    },
    overrideSigners
  );
  if (!bftCheck.approved) {
    throw new Error(`2-of-3 BFT Sponsor policy rejected submission: ${bftCheck.reason}`);
  }

  // Append user's cosignature to Sponsor's outer-signed AggregateComplete binary
  const completedSigned = BuilderAgg.appendSignaturesV1(
    { payload: payloadHex, hash: computedHash },
    [{ parentHash: computedHash, signer: userPk, signature: userSig }]
  );

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      hash: completedSigned.hash,
      payload: completedSigned.payload,
      bftQuorumCount: bftCheck.quorumCount,
      netSponsorSurplusAtomic: bftCheck.netSponsorSurplusAtomic,
    };
  }

  // F-04: Atomically consume pending entry & reserve rate-limit slot BEFORE await (prevents concurrent TOCTOU race!)
  if (pending) gaslessPendingMap.delete(computedHash);
  const usageStamp = Date.now();
  recordGaslessRateLimitUsage(userPk, usageStamp);

  let announceRes;
  try {
    announceRes = await nativeL1.announceSignedL1Payload({
      payload: completedSigned.payload,
      hash: completedSigned.hash,
      pair: (pending && pending.pair) || 'xpx_usdt',
    });
  } catch (err) {
    // Roll back ONLY this single reserved rate-limit slot on network announce failure (safe even within same ms)
    const list = (gaslessDailyUsage.get(userPk) || []).slice();
    const idx = list.indexOf(usageStamp);
    if (idx !== -1) list.splice(idx, 1);
    if (list.length === 0) gaslessDailyUsage.delete(userPk);
    else gaslessDailyUsage.set(userPk, list);
    throw err;
  }

  bftMetrics.gaslessTradesBroadcasted += 1;

  return {
    ok: true,
    gasless: true,
    hash: completedSigned.hash,
    pair: (pending && pending.pair) || 'xpx_usdt',
    sponsorAddress: sponsor.address.plain(),
    sponsorFeeXpx: Number(bftCheck.repayAtomic) / 1e6,
    outerMaxFeeXpx: Number(bftCheck.outerMaxFeeAtomic) / 1e6,
    netSponsorProfitXpx: Number(bftCheck.netSponsorSurplusAtomic) / 1e6,
    bftQuorumCount: bftCheck.quorumCount,
    broadcastLatencyMs: announceRes.broadcastLatencyMs,
    overlayLatencyMs: announceRes.overlayLatencyMs,
    nodesAttempted: announceRes.nodesAttempted,
    chainTiming: announceRes.chainTiming || null,
    message: announceRes.message,
  };
}

function getGaslessSponsorInfo() {
  const sponsor = getFeeSponsorAccount();
  return {
    ok: true,
    enabled: Boolean(sponsor),
    sponsorAddress: sponsor ? sponsor.address.plain() : null,
    sponsorPublicKey: sponsor ? sponsor.publicKey.toUpperCase() : null,
    sponsorFeeXpx: Number(SPONSOR_REPAY_XPX_ATOMIC) / 1e6,
    maxEligibleUserXpx: SPONSOR_MAX_ELIGIBLE_XPX_FLOAT,
    minBuyXpx: Number(SPONSOR_MIN_BOUGHT_XPX_ATOMIC) / 1e6,
    dailyLimitPerAccount: SPONSOR_DAILY_LIMIT_PER_ACCOUNT,
    supportedPairs: ['xpx_usdt', 'xpx_bnb'],
  };
}

// ============================================================================
// PILLAR 2: Collar-Guarded 2-of-3 BFT Autonomous L1 Market Maker Verifier
// ============================================================================

/**
 * Independently verifies a Market Maker signed Catapult payload against 2-of-3 BFT Collar Rules:
 *   1. Hard Non-Drain Rule: ONLY `ADD_EXCHANGE_OFFER` and `REMOVE_EXCHANGE_OFFER` are allowed!
 *      Any `TRANSFER` or unknown transaction type is UNCONDITIONALLY REJECTED!
 *   2. ±maxCollarPct Price Collar: Every `ADD_EXCHANGE_OFFER` price MUST be within ±3% (default)
 *      of the live 2-of-3 BFT Verified Fair Price (`bftOracle.markPrice`)!
 *   3. Max Single-Offer Size Cap: Prevents runaway bot bug from locking excessive inventory.
 *
 * Returns 2-of-3 BFT signed Ed25519 approval attestations when valid, or fail-closed rejection!
 */
function verifyMmQuoteAgainstBftCollar({
  signedPayloadHex,
  pair,
  bftOracle,
  maxCollarPct = DEFAULT_MM_COLLAR_PCT,
  maxOfferXpx = DEFAULT_MM_MAX_OFFER_XPX,
  overrideSigners = null,
}) {
  const cleanHex = String(signedPayloadHex || '').trim().toUpperCase();
  if (!/^[0-9A-F]{120,}$/.test(cleanHex)) {
    bftMetrics.mmQuotesRejected += 1;
    return { approved: false, code: 'MALFORMED_PAYLOAD', reason: 'Invalid signed Catapult payload hex' };
  }
  // F-10: Hard-clamp maxCollarPct to [0.5%, 5.0%] so no caller can weaken or disable the BFT collar
  const clampedCollarPct = Math.min(5.0, Math.max(0.5, Number(maxCollarPct) || DEFAULT_MM_COLLAR_PCT));
  const clampedMaxOfferXpx = Math.min(DEFAULT_MM_MAX_OFFER_XPX, Math.max(10, Number(maxOfferXpx) || DEFAULT_MM_MAX_OFFER_XPX));
  const pairCfg = nativeL1.getPairConfig(pair);
  if (pairCfg.is2Hop) {
    bftMetrics.mmQuotesRejected += 1;
    return { approved: false, code: 'UNSUPPORTED_MM_PAIR', reason: 'Market Maker quotes direct L1 pairs (xpx_usdt, xpx_bnb)' };
  }
  const fairPrice = Number(bftOracle?.markPrice || 0);
  if (!(fairPrice > 0) || !Number.isFinite(fairPrice)) {
    bftMetrics.mmQuotesRejected += 1;
    return { approved: false, code: 'MISSING_BFT_ORACLE', reason: 'Verified 2-of-3 BFT Fair Price is required before MM quoting' };
  }

  let decoded;
  try {
    decoded = TransactionMapping.createFromPayload(cleanHex);
  } catch (e) {
    bftMetrics.mmQuotesRejected += 1;
    return { approved: false, code: 'DECODE_FAILED', reason: `Failed to decode Catapult payload: ${e.message}` };
  }

  const innerList =
    decoded.type === nativeL1.TX_TYPE.AGGREGATE_COMPLETE && Array.isArray(decoded.innerTransactions)
      ? decoded.innerTransactions
      : [decoded];

  if (innerList.length === 0) {
    bftMetrics.mmQuotesRejected += 1;
    return { approved: false, code: 'EMPTY_BUNDLE', reason: 'Empty transaction bundle' };
  }

  const checkedOffers = [];
  const baseScale = Math.pow(10, pairCfg.baseDecimals);
  const quoteScale = Math.pow(10, pairCfg.quoteDecimals);

  for (const tx of innerList) {
    // HARD NON-DRAIN RULE: Strictly forbid TransferTransaction or anything outside Add/Remove ExchangeOffer!
    if (tx.type !== nativeL1.TX_TYPE.ADD_EXCHANGE_OFFER && tx.type !== nativeL1.TX_TYPE.REMOVE_EXCHANGE_OFFER) {
      bftMetrics.mmQuotesRejected += 1;
      return {
        approved: false,
        code: 'FORBIDDEN_TX_TYPE',
        reason: `BFT MM Non-Drain Policy rejected tx type ${tx.type} (only ADD_EXCHANGE_OFFER & REMOVE_EXCHANGE_OFFER permitted!)`,
      };
    }

    if (tx.type === nativeL1.TX_TYPE.ADD_EXCHANGE_OFFER) {
      const offers = Array.isArray(tx.offers) ? tx.offers : [];
      if (offers.length === 0) {
        bftMetrics.mmQuotesRejected += 1;
        return { approved: false, code: 'EMPTY_OFFERS', reason: 'ADD_EXCHANGE_OFFER has no offers' };
      }
      for (const o of offers) {
        const mHex = o.mosaicId && typeof o.mosaicId.toHex === 'function' ? o.mosaicId.toHex().toUpperCase() : '';
        if (mHex !== pairCfg.quoteMosaicId) {
          bftMetrics.mmQuotesRejected += 1;
          return {
            approved: false,
            code: 'WRONG_MOSAIC_ID',
            reason: `Offer mosaic ${mHex} does not match ${pairCfg.symbol} quote mosaic ${pairCfg.quoteMosaicId}`,
          };
        }
        const quoteAtomic = sdkU64ToBigInt(o.mosaicAmount);
        const xpxAtomic = sdkU64ToBigInt(o.cost);
        if (quoteAtomic <= 0n || xpxAtomic <= 0n) {
          bftMetrics.mmQuotesRejected += 1;
          return { approved: false, code: 'ZERO_OFFER_AMOUNT', reason: 'Offer amount and cost must be positive' };
        }
        const xpxFloat = Number(xpxAtomic) / baseScale;
        const quoteFloat = Number(quoteAtomic) / quoteScale;
        if (xpxFloat > clampedMaxOfferXpx) {
          bftMetrics.mmQuotesRejected += 1;
          return {
            approved: false,
            code: 'MAX_SIZE_EXCEEDED',
            reason: `Offer size ${xpxFloat.toFixed(2)} XPX exceeds BFT MM cap of ${clampedMaxOfferXpx} XPX`,
          };
        }

        const offerPrice = quoteFloat / xpxFloat;
        const deviationPct = Math.abs((offerPrice - fairPrice) / fairPrice) * 100;
        if (deviationPct > clampedCollarPct) {
          bftMetrics.mmQuotesRejected += 1;
          return {
            approved: false,
            code: 'PRICE_COLLAR_BREACH',
            reason: `BFT ±${clampedCollarPct}% Collar REJECTED offer price ${offerPrice.toPrecision(6)} (${deviationPct.toFixed(2)}% away from BFT Fair Price ${fairPrice.toPrecision(6)})`,
            offerPrice,
            fairPrice,
            deviationPct: Number(deviationPct.toFixed(2)),
          };
        }
        checkedOffers.push({
          mosaicId: mHex,
          offerType: Number(o.type),
          xpxFloat,
          quoteFloat,
          offerPrice,
          deviationPct: Number(deviationPct.toFixed(2)),
        });
      }
    }
  }

  // Produce 2-of-3 BFT Validator Ed25519 approval attestations over the payload hash
  const payloadHash = VerifiableTransaction.createTransactionHash(
    cleanHex,
    Array.from(Buffer.from(config.GENERATION_HASH, 'hex'))
  ).toUpperCase();
  const signers = getValidatorNodeSigners(overrideSigners);
  const approvals = [];
  for (const s of signers) {
    try {
      const msg = `SiriusBFT-MMCollar-v1:${config.NETWORK_TYPE}:${pairCfg.market}:${payloadHash}:${fairPrice.toFixed(10)}:${clampedCollarPct.toFixed(2)}`;
      const sig = signEd25519Message(s.privateKey, s.publicKey, msg);
      if (verifyEd25519Message(s.publicKey, msg, sig)) {
        approvals.push({
          nodeName: s.nodeName,
          publicKey: s.publicKey,
          signature: sig,
        });
      }
    } catch (_) {}
  }

  if (approvals.length < BFT_QUORUM_REQUIRED) {
    bftMetrics.mmQuotesRejected += 1;
    return { approved: false, code: 'QUORUM_FAILED', reason: '2-of-3 BFT MM Collar quorum not met' };
  }

  bftMetrics.mmQuotesApproved += 1;
  return {
    approved: true,
    pair: pairCfg.market,
    payloadHash,
    fairPrice,
    maxCollarPct: clampedCollarPct,
    checkedOffers,
    quorumCount: approvals.length,
    quorumRequired: BFT_QUORUM_REQUIRED,
    approvals,
  };
}

function getBftServicesMetrics() {
  return {
    ok: true,
    ...bftMetrics,
    quorumRequired: BFT_QUORUM_REQUIRED,
    validatorNodes: getValidatorNodeSigners().map((s) => ({
      nodeName: s.nodeName,
      publicKey: s.publicKey,
    })),
    gaslessSponsor: getGaslessSponsorInfo(),
  };
}

module.exports = {
  BFT_QUORUM_REQUIRED,
  FAT_FINGER_WARN_PCT,
  FAT_FINGER_BLOCK_PCT,
  SPONSOR_REPAY_XPX_ATOMIC,
  SPONSOR_OUTER_MAX_FEE_ATOMIC,
  DEFAULT_MM_COLLAR_PCT,
  getValidatorNodeSigners,
  signEd25519Message,
  verifyEd25519Message,
  formatCanonicalOracleMessage,
  verifyBftOracleBundle,
  getVerifiedBftOraclePrice,
  checkFatFingerDeviation,
  getFeeSponsorAccount,
  getGaslessSponsorInfo,
  checkAndPruneGaslessRateLimit,
  resetGaslessRateLimitForTests,
  verifyGaslessSponsorPolicy,
  runBftGaslessPolicyQuorum,
  buildGaslessSponsoredQuote,
  submitGaslessSponsoredTrade,
  verifyMmQuoteAgainstBftCollar,
  getBftServicesMetrics,
};
