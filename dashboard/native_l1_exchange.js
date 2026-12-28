/**
 * Sirius Native L1 Exchange Engine (catapult.plugins.exchange — V1, LIVE on Mainnet & Testnet 2)
 *
 * 100% NON-CUSTODIAL (ZERO private keys held by backend):
 * - Indexes live resting offers directly from Sirius L1 (/exchange/sell/{mosaic}, /exchange/buy/{mosaic})
 * - Indexes confirmed on-chain trades (/transactions/confirmed?type[]=16989&embedded=true) + OHLCV candles
 * - Smart Order Router computes multi-maker sweeps (up to 255 makers per tx) using exact Catapult C++
 *   SellOffer::cost (std::ceil) & BuyOffer::cost (std::floor) rounding math
 * - Emits unsigned SDK transaction descriptors (AddExchangeOffer, ExchangeOffer, RemoveExchangeOffer,
 *   or bundled AggregateComplete for hybrid sweep + resting remainder + optional transparent UI fee)
 * - Broadcasts client-signed payloads with automatic multi-node failover
 *
 * Orientation convention (Base = XPX, Quote = USDT / BNB, Price = Quote per 1 XPX):
 * - Catapult SELL_OFFER (type = 0) on QuoteMosaic: Maker sells Quote to get XPX  => BID on XPX/Quote
 * - Catapult BUY_OFFER  (type = 1) on QuoteMosaic: Maker buys Quote by paying XPX => ASK on XPX/Quote
 */

'use strict';

const WebSocket = require('ws');
const { TransactionMapping, KeyPair, DerivationScheme } = require('tsjs-xpx-chain-sdk');
const { VerifiableTransaction } = require('tsjs-xpx-chain-sdk/dist/src/infrastructure/builders/VerifiableTransaction');
const config = require('./testnet2_config');
const l1Client = require('./testnet2_client');

// Catapult Exchange V1 constants (verified against live Mainnet & Testnet 2)
const EXCHANGE_OFFER_TYPE = {
  SELL_OFFER: 0, // Maker sells Quote mosaic for XPX => BID on XPX/Quote
  BUY_OFFER: 1,  // Maker buys Quote mosaic with XPX => ASK on XPX/Quote
};

const TX_TYPE = {
  TRANSFER: 16724,              // 0x4154
  AGGREGATE_COMPLETE: 16705,    // 0x4141
  ADD_EXCHANGE_OFFER: 16733,    // 0x415D (v4)
  EXCHANGE_OFFER: 16989,        // 0x425D (v2)
  REMOVE_EXCHANGE_OFFER: 17245, // 0x435D (v2)
};

const MAX_OFFER_DURATION_BLOCKS = 57600; // ~10 days at 15s/block on Mainnet & Testnet 2
const DEFAULT_OFFER_DURATION_BLOCKS = 57600;
// Hunt #10 L-2 + Hunt #11 H-8: Cap matched legs at 50 total (25 per hop on 2-hop swaps) so
// maxFee (450k + 50*25k = 1.70 XPX) NEVER exceeds the wallet's 2.00 XPX hard cap!
const MAX_MATCHED_OFFERS_PER_TX = 50;
const MAX_2HOP_LEGS_PER_HOP = Math.floor(MAX_MATCHED_OFFERS_PER_TX / 2);
const BASE_DECIMALS = 6; // XPX has 6 decimals (1 XPX = 1,000,000 micro-XPX)
const ONE_XPX_ATOMIC = 1_000_000n;
const PRICE_TICK_SCALE = 1e8; // Compatible with existing CLOB depth ladder price_tick (10^8 scale)

/**
 * Round an XPX atomic amount UP to whole integer XPX (e.g. 1.60 XPX -> 2 XPX, 0.25 XPX -> 1 XPX).
 */
function roundUpWholeXpxAtomic(atomicBi) {
  const bi = BigInt(atomicBi || 0n);
  if (bi <= 0n) return 0n;
  return ((bi + ONE_XPX_ATOMIC - 1n) / ONE_XPX_ATOMIC) * ONE_XPX_ATOMIC;
}

/**
 * Floor an XPX atomic amount down to whole integer XPX (NEVER exceeds user's requested amount! rc-13 Astra M-07).
 */
function floorWholeXpxAtomic(atomicBi) {
  const bi = BigInt(atomicBi || 0n);
  if (bi <= 0n) return 0n;
  return (bi / ONE_XPX_ATOMIC) * ONE_XPX_ATOMIC;
}

/**
 * Round an XPX atomic amount to nearest whole integer XPX (drops sub-0.5 XPX dust when allowZero=true).
 */
function roundWholeXpxAtomic(atomicBi, { allowZero = false } = {}) {
  const bi = BigInt(atomicBi || 0n);
  if (bi <= 0n) return 0n;
  const whole = ((bi + ONE_XPX_ATOMIC / 2n) / ONE_XPX_ATOMIC) * ONE_XPX_ATOMIC;
  if (whole <= 0n) return allowZero ? 0n : ONE_XPX_ATOMIC;
  return whole;
}

// Sirius / Catapult Nemesis epoch offset (1459468800s = 2016-04-01T00:00:00.000Z)
const NEMESIS_EPOCH_MS = 1459468800 * 1000;

const SUPPORTED_PAIRS = {
  xpx_usdt: {
    market: 'xpx_usdt',
    symbol: 'XPX/USDT',
    baseSymbol: 'XPX',
    quoteSymbol: 'USDT',
    baseMosaicId: String(config.XPX_MOSAIC_ID || '').toUpperCase(),
    quoteMosaicId: String(config.USDT_MOSAIC_ID || '').toUpperCase(),
    baseDecimals: 6,
    quoteDecimals: 6,
    priceDecimals: 6,
    priceTickScale: PRICE_TICK_SCALE,
    minBaseAtomic: 1_000_000n, // 1 XPX minimum practical order
  },
  xpx_bnb: {
    market: 'xpx_bnb',
    symbol: 'XPX/BNB',
    baseSymbol: 'XPX',
    quoteSymbol: 'BNB',
    baseMosaicId: String(config.XPX_MOSAIC_ID || '').toUpperCase(),
    quoteMosaicId: String(config.BNB_MOSAIC_ID || '').toUpperCase(),
    baseDecimals: 6,
    quoteDecimals: 6,
    priceDecimals: 10,
    priceTickScale: 1e10, // 10-decimal precision so ~1.5e-7 BNB/XPX levels never collapse into 8-decimal buckets
    minBaseAtomic: 1_000_000n,
  },
  bnb_usdt: {
    market: 'bnb_usdt',
    symbol: 'BNB/USDT',
    baseSymbol: 'BNB',
    quoteSymbol: 'USDT',
    baseMosaicId: String(config.BNB_MOSAIC_ID || '').toUpperCase(),
    quoteMosaicId: String(config.USDT_MOSAIC_ID || '').toUpperCase(),
    bridgeMosaicId: String(config.XPX_MOSAIC_ID || '').toUpperCase(),
    is2Hop: true,
    hopMarkets: ['xpx_usdt', 'xpx_bnb'],
    baseDecimals: 6,
    quoteDecimals: 6,
    priceDecimals: 2,
    priceTickScale: PRICE_TICK_SCALE,
    minBaseAtomic: 1_000n, // 0.001 BNB minimum practical 2-hop swap
  },
};

const DIRECT_L1_MARKETS = ['xpx_usdt', 'xpx_bnb'];

function sanitizePair(raw) {
  const s = String(raw || 'xpx_usdt').trim().toLowerCase().replace('/', '_');
  return SUPPORTED_PAIRS[s] ? s : 'xpx_usdt';
}

function getPairConfig(raw) {
  return SUPPORTED_PAIRS[sanitizePair(raw)];
}

/**
 * Convert Catapult REST [low, high] uint32 array to BigInt
 */
function u64DtoToBigInt(arr) {
  if (typeof arr === 'bigint') return arr;
  if (typeof arr === 'number' && Number.isFinite(arr)) return BigInt(Math.trunc(arr));
  if (typeof arr === 'string' && /^\d+$/.test(arr)) return BigInt(arr);
  if (Array.isArray(arr) && arr.length === 2) {
    const lo = BigInt(arr[0] >>> 0);
    const hi = BigInt(arr[1] >>> 0);
    return (hi << 32n) + lo;
  }
  return 0n;
}

function u64DtoToHex(arr) {
  return u64DtoToBigInt(arr).toString(16).toUpperCase().padStart(16, '0');
}

function normalizePubKey(raw) {
  const s = String(raw || '').trim().toUpperCase();
  return /^[0-9A-F]{64}$/.test(s) ? s : null;
}

function normalizeAccountId(raw) {
  const cleaned = String(raw || '').replace(/[- ]/g, '').trim().toUpperCase();
  if (/^[0-9A-F]{64}$/.test(cleaned)) return cleaned;
  if (/^[A-Z2-7]{40}$/.test(cleaned)) return cleaned;
  return null;
}

/**
 * EXACT Catapult C++ ExchangeEntry.cpp cost formulas!
 *
 * SellOffer::cost(amount) [ExchangeEntry.cpp:20]:
 *   std::ceil(double(InitialCost) * double(amount) / double(InitialAmount))
 *
 * BuyOffer::cost(amount) [ExchangeEntry.cpp:49]:
 *   std::floor(double(InitialCost) * double(amount) / double(InitialAmount))
 */
function computeSellOfferCost(initialCost, initialAmount, matchMosaicAmount) {
  const ic = Number(initialCost);
  const ia = Number(initialAmount);
  const ma = Number(matchMosaicAmount);
  if (!(ic > 0) || !(ia > 0) || !(ma > 0)) return 0n;
  const cost = Math.ceil((ic * ma) / ia);
  if (!Number.isFinite(cost) || cost <= 0) return 0n;
  return BigInt(Math.trunc(cost));
}

function computeBuyOfferCost(initialCost, initialAmount, matchMosaicAmount) {
  const ic = Number(initialCost);
  const ia = Number(initialAmount);
  const ma = Number(matchMosaicAmount);
  if (!(ic > 0) || !(ia > 0) || !(ma > 0)) return 0n;
  const cost = Math.floor((ic * ma) / ia);
  if (!Number.isFinite(cost) || cost <= 0) return 0n;
  return BigInt(Math.trunc(cost));
}

/**
 * Given a resting Catapult offer and a desired target XPX (cost) amount to trade against it,
 * find the largest valid integer `matchMosaicAmount` (<= offer.amount) whose exact Catapult
 * cost(matchMosaicAmount) does not exceed desiredXpxAtomic (and respects residualCost for BuyOffer).
 */
function solveMatchMosaicForTargetXpx(offer, desiredXpxAtomic) {
  const availMosaic = BigInt(offer.amountAtomic);
  const initialAmount = BigInt(offer.initialAmountAtomic);
  const initialCost = BigInt(offer.initialCostAtomic);
  const maxXpx = BigInt(desiredXpxAtomic);
  if (availMosaic <= 0n || initialAmount <= 0n || initialCost <= 0n || maxXpx <= 0n) {
    return { mosaicAmount: 0n, costXpx: 0n };
  }

  const costFn = offer.catapultType === EXCHANGE_OFFER_TYPE.SELL_OFFER
    ? computeSellOfferCost
    : computeBuyOfferCost;

  // Compute max deliverable XPX on this offer
  const maxOfferXpx = offer.residualCostAtomic !== null && offer.residualCostAtomic !== undefined
    ? BigInt(offer.residualCostAtomic)
    : costFn(initialCost, initialAmount, availMosaic);

  const fullCost = costFn(initialCost, initialAmount, availMosaic);
  const effectiveMaxXpx = maxOfferXpx < maxXpx ? maxOfferXpx : maxXpx;

  if (fullCost > 0n && fullCost <= effectiveMaxXpx) {
    return { mosaicAmount: availMosaic, costXpx: fullCost };
  }

  // Binary search on [1, availMosaic] since costFn is monotonically non-decreasing
  let lo = 1n;
  let hi = availMosaic;
  let bestMosaic = 0n;
  let bestCost = 0n;

  while (lo <= hi) {
    const mid = (lo + hi) >> 1n;
    const c = costFn(initialCost, initialAmount, mid);
    if (c <= effectiveMaxXpx) {
      if (c > 0n) {
        bestMosaic = mid;
        bestCost = c;
      }
      lo = mid + 1n;
    } else {
      hi = mid - 1n;
    }
  }

  // Safety re-verify exact Catapult invariant
  if (bestMosaic > 0n) {
    const verifiedCost = costFn(initialCost, initialAmount, bestMosaic);
    if (verifiedCost <= 0n || verifiedCost > effectiveMaxXpx) {
      return { mosaicAmount: 0n, costXpx: 0n };
    }
    return { mosaicAmount: bestMosaic, costXpx: verifiedCost };
  }
  return { mosaicAmount: 0n, costXpx: 0n };
}

/**
 * Given a resting Catapult offer and a minimum required XPX (`minXpxAtomic`),
 * find the SMALLEST integer `matchMosaicAmount` (<= offer.amount) whose exact Catapult
 * cost(matchMosaicAmount) is >= minXpxAtomic (or return the full offer if fullCost < minXpxAtomic).
 * Used by 2-hop atomic routing so Hop 1 ALWAYS credits >= exact XPX needed by Hop 2.
 */
function solveMinMosaicForAtLeastXpx(offer, minXpxAtomic) {
  const availMosaic = BigInt(offer.amountAtomic);
  const initialAmount = BigInt(offer.initialAmountAtomic);
  const initialCost = BigInt(offer.initialCostAtomic);
  const needXpx = BigInt(minXpxAtomic);
  if (availMosaic <= 0n || initialAmount <= 0n || initialCost <= 0n || needXpx <= 0n) {
    return { mosaicAmount: 0n, costXpx: 0n };
  }

  const costFn = offer.catapultType === EXCHANGE_OFFER_TYPE.SELL_OFFER
    ? computeSellOfferCost
    : computeBuyOfferCost;

  const maxOfferXpx = offer.residualCostAtomic !== null && offer.residualCostAtomic !== undefined
    ? BigInt(offer.residualCostAtomic)
    : costFn(initialCost, initialAmount, availMosaic);

  const fullCost = costFn(initialCost, initialAmount, availMosaic);
  const cappedMaxXpx = fullCost < maxOfferXpx ? fullCost : maxOfferXpx;
  if (cappedMaxXpx <= 0n) return { mosaicAmount: 0n, costXpx: 0n };

  // If the entire offer delivers <= needXpx, consume the maximum valid amount of this offer
  if (cappedMaxXpx <= needXpx) {
    return solveMatchMosaicForTargetXpx(offer, cappedMaxXpx);
  }

  // Binary search on [1, availMosaic] for smallest mid with costFn(mid) >= needXpx
  let lo = 1n;
  let hi = availMosaic;
  let bestMosaic = 0n;
  let bestCost = 0n;

  while (lo <= hi) {
    const mid = (lo + hi) >> 1n;
    const c = costFn(initialCost, initialAmount, mid);
    if (c >= needXpx) {
      if (c <= cappedMaxXpx) {
        bestMosaic = mid;
        bestCost = c;
      }
      hi = mid - 1n;
    } else {
      lo = mid + 1n;
    }
  }

  if (bestMosaic > 0n && bestCost >= needXpx && bestCost <= cappedMaxXpx) {
    return { mosaicAmount: bestMosaic, costXpx: bestCost };
  }
  return solveMatchMosaicForTargetXpx(offer, cappedMaxXpx);
}

/**
 * Normalize raw Catapult REST /exchange/sell or /exchange/buy DTO into canonical offer object.
 */
function normalizeRawL1Offer(dto, catapultType, pairCfg, currentHeight = 0) {
  const amountAtomic = u64DtoToBigInt(dto.amount);
  const initialAmountAtomic = u64DtoToBigInt(dto.initialAmount);
  const initialCostAtomic = u64DtoToBigInt(dto.initialCost);
  const deadlineHeight = Number(u64DtoToBigInt(dto.deadline));
  const owner = normalizePubKey(dto.owner);
  if (!owner || amountAtomic <= 0n || initialAmountAtomic <= 0n || initialCostAtomic <= 0n) {
    return null;
  }
  if (currentHeight > 0 && deadlineHeight <= currentHeight) {
    return null; // Expired on-chain
  }

  const remainingXpxAtomic = catapultType === EXCHANGE_OFFER_TYPE.SELL_OFFER
    ? computeSellOfferCost(initialCostAtomic, initialAmountAtomic, amountAtomic)
    : computeBuyOfferCost(initialCostAtomic, initialAmountAtomic, amountAtomic);

  if (remainingXpxAtomic <= 0n) return null;

  // Price in Quote per 1 XPX (adjusting for base/quote decimals)
  const baseScale = Math.pow(10, pairCfg.baseDecimals);
  const quoteScale = Math.pow(10, pairCfg.quoteDecimals);
  const initialBaseFloat = Number(initialCostAtomic) / baseScale;
  const initialQuoteFloat = Number(initialAmountAtomic) / quoteScale;
  const priceQuotePerXpx = initialBaseFloat > 0 ? initialQuoteFloat / initialBaseFloat : 0;
  if (!(priceQuotePerXpx > 0) || !Number.isFinite(priceQuotePerXpx)) return null;

  const tickScale = Number(pairCfg.priceTickScale) > 0 ? Number(pairCfg.priceTickScale) : PRICE_TICK_SCALE;
  const scaledPrice = priceQuotePerXpx * tickScale;
  // Side-aware tick quantization: bids floor (never round up into asks), asks ceil (never round down into bids)
  const priceTick = catapultType === EXCHANGE_OFFER_TYPE.SELL_OFFER
    ? Math.max(1, Math.floor(scaledPrice + 1e-9))
    : Math.max(1, Math.ceil(scaledPrice - 1e-9));
  const residualCostAtomic = dto.residualCost !== undefined ? u64DtoToBigInt(dto.residualCost) : null;

  return {
    owner,
    catapultType, // 0 = SELL_OFFER (Bid on XPX/Quote), 1 = BUY_OFFER (Ask on XPX/Quote)
    dexSide: catapultType === EXCHANGE_OFFER_TYPE.SELL_OFFER ? 'BUY' : 'SELL',
    mosaicId: pairCfg.quoteMosaicId,
    amountAtomic: amountAtomic.toString(),
    initialAmountAtomic: initialAmountAtomic.toString(),
    initialCostAtomic: initialCostAtomic.toString(),
    residualCostAtomic: residualCostAtomic !== null ? residualCostAtomic.toString() : null,
    remainingXpxAtomic: remainingXpxAtomic.toString(),
    remainingQuoteFloat: Number(amountAtomic) / quoteScale,
    remainingXpxFloat: Number(remainingXpxAtomic) / baseScale,
    priceQuotePerXpx,
    priceTick,
    catapultPriceXpxPerQuote: Number(initialCostAtomic) / Number(initialAmountAtomic),
    deadlineHeight,
    blocksRemaining: currentHeight > 0 ? Math.max(0, deadlineHeight - currentHeight) : null,
  };
}

/**
 * Aggregate normalized raw L1 offers into CLOB-compatible depth ladder (`bids`, `asks`, `best_bid`, `best_ask`).
 */
function aggregateOffersToDepth(rawBids, rawAsks, pairCfg, currentHeight = 0) {
  // Sort raw bids: HIGHEST Quote/XPX first (best for XPX sellers), tie-break largest amount then earliest deadline
  const sortedBids = [...rawBids].sort((a, b) => {
    if (b.priceQuotePerXpx !== a.priceQuotePerXpx) return b.priceQuotePerXpx - a.priceQuotePerXpx;
    if (b.remainingXpxFloat !== a.remainingXpxFloat) return b.remainingXpxFloat - a.remainingXpxFloat;
    return a.deadlineHeight - b.deadlineHeight;
  });

  // Sort raw asks: LOWEST Quote/XPX first (best for XPX buyers), tie-break largest amount then earliest deadline
  const sortedAsks = [...rawAsks].sort((a, b) => {
    if (a.priceQuotePerXpx !== b.priceQuotePerXpx) return a.priceQuotePerXpx - b.priceQuotePerXpx;
    if (b.remainingXpxFloat !== a.remainingXpxFloat) return b.remainingXpxFloat - a.remainingXpxFloat;
    return a.deadlineHeight - b.deadlineHeight;
  });

  const tickScale = Number(pairCfg.priceTickScale) > 0 ? Number(pairCfg.priceTickScale) : PRICE_TICK_SCALE;

  const groupLevels = (offers, desc) => {
    const map = new Map();
    for (const o of offers) {
      const key = String(o.priceTick);
      const prev = map.get(key);
      if (prev) {
        const nextTotal = BigInt(prev.total_amount) + BigInt(o.remainingXpxAtomic);
        prev.total_amount = nextTotal.toString();
        prev.total_depth = Number(nextTotal);
        prev.total_quote = (BigInt(prev.total_quote) + BigInt(o.amountAtomic)).toString();
        prev.order_count += 1;
        if (o.pending) prev.pending_count = (prev.pending_count || 0) + 1;
      } else {
        const bucketFloat = o.priceTick / tickScale;
        map.set(key, {
          price: o.priceTick,
          price_float: bucketFloat,
          total_depth: Number(o.remainingXpxAtomic),
          total_amount: o.remainingXpxAtomic,
          total_quote: o.amountAtomic,
          order_count: 1,
          pending_count: o.pending ? 1 : 0,
        });
      }
    }
    return Array.from(map.values()).sort((a, b) => (desc ? b.price - a.price : a.price - b.price));
  };

  const bids = groupLevels(sortedBids, true);
  const asks = groupLevels(sortedAsks, false);
  const bestBid = bids.length > 0 ? bids[0].price : null;
  const bestAsk = asks.length > 0 ? asks[0].price : null;
  const bestBidFloat = bids.length > 0 ? bids[0].price_float : null;
  const bestAskFloat = asks.length > 0 ? asks[0].price_float : null;
  const spread = bestBidFloat !== null && bestAskFloat !== null ? Math.max(0, bestAskFloat - bestBidFloat) : null;

  return {
    mode: 'native_l1_exchange',
    plugin: 'catapult.plugins.exchange',
    market: pairCfg.market,
    symbol: pairCfg.symbol,
    base_mosaic_hex: '0x' + pairCfg.baseMosaicId,
    quote_mosaic_hex: '0x' + pairCfg.quoteMosaicId,
    price_tick_scale: tickScale,
    price_decimals: pairCfg.priceDecimals,
    block_height: currentHeight,
    updated_at: Date.now(),
    best_bid: bestBid,
    best_ask: bestAsk,
    best_bid_float: bestBidFloat,
    best_ask_float: bestAskFloat,
    spread,
    bids,
    asks,
    raw_bids: sortedBids,
    raw_asks: sortedAsks,
  };
}

/**
 * Pure Smart Order Router:
 * Computes exact multi-maker sweep legs + optional resting Limit Offer + unsigned Catapult tx descriptors.
 */
function computeSweepPlan({
  depthSnapshot,
  pairCfg,
  side,
  orderType = 'LIMIT',
  baseAmountAtomic,
  limitPriceFloat = null,
  takerPublicKey = null,
  durationBlocks = DEFAULT_OFFER_DURATION_BLOCKS,
  maxSlippagePct = null,
  takerHasExistingOfferOnSide = false,
  existingOfferOnSide = null,
  replaceExisting = false,
  uiFeeBps = 0,
  feeCollectorAddress = null,
}) {
  const normSide = String(side || '').trim().toUpperCase();
  if (normSide !== 'BUY' && normSide !== 'SELL') {
    throw new Error('Invalid side: expected BUY or SELL');
  }
  const normType = String(orderType || 'LIMIT').trim().toUpperCase();
  if (!['MARKET', 'LIMIT', 'IOC', 'POST_ONLY'].includes(normType)) {
    throw new Error('Invalid orderType: expected MARKET, LIMIT, IOC, or POST_ONLY');
  }

  const targetXpxAtomic = BigInt(baseAmountAtomic);
  if (targetXpxAtomic <= 0n) {
    throw new Error('baseAmountAtomic must be positive');
  }

  if (normType !== 'MARKET') {
    if (!(Number(limitPriceFloat) > 0) || !Number.isFinite(Number(limitPriceFloat))) {
      throw new Error(`limitPrice is required for ${normType} orders`);
    }
  }

  const safeDuration = Math.min(
    MAX_OFFER_DURATION_BLOCKS,
    Math.max(1, Math.floor(Number(durationBlocks) || DEFAULT_OFFER_DURATION_BLOCKS))
  );
  const normTakerPk = normalizePubKey(takerPublicKey);
  const limitPrice = normType === 'MARKET' ? null : Number(limitPriceFloat);

  // If BUY XPX: we sweep resting ASKS (raw_asks, Catapult BUY_OFFER = 1, sorted lowest price first)
  // If SELL XPX: we sweep resting BIDS (raw_bids, Catapult SELL_OFFER = 0, sorted highest price first)
  const bookSide = normSide === 'BUY' ? (depthSnapshot.raw_asks || []) : (depthSnapshot.raw_bids || []);
  const warnings = [];
  let skippedSelfOffers = 0;

  // Slippage ceiling/floor for MARKET orders (anchor only to confirmed non-self offers!)
  let effectiveLimitPrice = limitPrice;
  if (normType === 'MARKET' && maxSlippagePct !== null && Number.isFinite(Number(maxSlippagePct)) && Number(maxSlippagePct) > 0 && bookSide.length > 0) {
    const firstNonSelf = bookSide.find((o) => !o.pending && (!normTakerPk || o.owner !== normTakerPk));
    if (firstNonSelf) {
      const slip = Number(maxSlippagePct) / 100;
      effectiveLimitPrice = normSide === 'BUY'
        ? firstNonSelf.priceQuotePerXpx * (1 + slip)
        : firstNonSelf.priceQuotePerXpx * Math.max(0.0001, 1 - slip);
    }
  }

  const legs = [];
  let remainingXpx = targetXpxAtomic;
  let totalFilledXpx = 0n;
  let totalFilledQuote = 0n;
  const usedOwners = new Set(); // Catapult ExchangeValidator forbids duplicate (owner, mosaicId) in 1 tx

  // POST_ONLY crossing check (ignore optimistic unconfirmed offers & self offers)
  if (normType === 'POST_ONLY') {
    for (const offer of bookSide) {
      if (offer.pending) continue;
      if (normTakerPk && offer.owner === normTakerPk) continue;
      const crosses = normSide === 'BUY'
        ? offer.priceQuotePerXpx <= limitPrice
        : offer.priceQuotePerXpx >= limitPrice;
      if (crosses) {
        return {
          ok: false,
          code: 'POST_ONLY_WOULD_CROSS',
          error: `Post-Only ${normSide} at ${limitPrice} would cross resting ${normSide === 'BUY' ? 'ask' : 'bid'} at ${offer.priceQuotePerXpx}`,
          bestCrossingPrice: offer.priceQuotePerXpx,
        };
      }
    }
  } else {
    for (const offer of bookSide) {
      if (remainingXpx <= 0n || legs.length >= MAX_MATCHED_OFFERS_PER_TX) break;
      // Never route a taker into an unconfirmed optimistic ADD offer (not yet in Catapult state!)
      if (offer.pending) continue;
      if (normTakerPk && offer.owner === normTakerPk) {
        skippedSelfOffers += 1;
        continue;
      }
      if (usedOwners.has(offer.owner)) continue;

      if (effectiveLimitPrice !== null) {
        const priceOk = normSide === 'BUY'
          ? offer.priceQuotePerXpx <= effectiveLimitPrice + 1e-12
          : offer.priceQuotePerXpx >= effectiveLimitPrice - 1e-12;
        if (!priceOk) break; // Book is sorted; no further offers can satisfy limitPrice
      }

      const { mosaicAmount, costXpx } = solveMatchMosaicForTargetXpx(offer, remainingXpx);
      if (mosaicAmount <= 0n || costXpx <= 0n) continue;

      usedOwners.add(offer.owner);
      const isFullMakerFill = mosaicAmount === BigInt(offer.amountAtomic);
      legs.push({
        makerPublicKey: offer.owner,
        catapultOfferType: offer.catapultType,
        mosaicId: pairCfg.quoteMosaicId,
        mosaicAmountAtomic: mosaicAmount.toString(),
        costXpxAtomic: costXpx.toString(),
        executionPriceQuotePerXpx: (Number(mosaicAmount) / Math.pow(10, pairCfg.quoteDecimals)) / (Number(costXpx) / Math.pow(10, pairCfg.baseDecimals)),
        makerPriceQuotePerXpx: offer.priceQuotePerXpx,
        isFullMakerFill,
      });

      totalFilledXpx += costXpx;
      totalFilledQuote += mosaicAmount;
      remainingXpx -= costXpx;
    }
  }

  if (skippedSelfOffers > 0) {
    warnings.push(`Self-Trade Prevention skipped ${skippedSelfOffers} of your own resting L1 offer(s).`);
  }

  // Decide whether to post resting remainder as AddExchangeOffer (or atomically Replace existing offer!)
  // rc-13 (Astra M-07): Floor resting XPX remainder down to whole integer XPX so signed quantity NEVER exceeds user intent,
  // and round quote side-safely (BUY floors quote spent <= limitPrice; SELL ceils quote received >= limitPrice).
  let remainderOffer = null;
  let existingOfferConflict = false;
  let willReplaceExisting = false;
  const roundedRemainderXpx = (normType === 'LIMIT' || normType === 'POST_ONLY') && remainingXpx > 0n
    ? floorWholeXpxAtomic(remainingXpx)
    : 0n;
  if ((normType === 'LIMIT' || normType === 'POST_ONLY') && roundedRemainderXpx > 0n) {
    const baseScale = Math.pow(10, pairCfg.baseDecimals);
    const quoteScale = Math.pow(10, pairCfg.quoteDecimals);
    const exactQuoteAtomic = (Number(roundedRemainderXpx) / baseScale) * limitPrice * quoteScale;
    const remainderQuoteAtomic = BigInt(
      normSide === 'BUY'
        ? Math.max(1, Math.floor(exactQuoteAtomic + 1e-9))
        : Math.max(1, Math.ceil(exactQuoteAtomic - 1e-9))
    );
    // BUY XPX => SELL_OFFER (0) on QuoteMosaic (Maker sells Quote to get XPX)
    // SELL XPX => BUY_OFFER (1) on QuoteMosaic (Maker buys Quote by locking XPX)
    const addType = normSide === 'BUY' ? EXCHANGE_OFFER_TYPE.SELL_OFFER : EXCHANGE_OFFER_TYPE.BUY_OFFER;

    if (takerHasExistingOfferOnSide) {
      if (replaceExisting) {
        // Feature #2: 1-Click Atomic Replace ([RemoveExchangeOffer, AddExchangeOffer]) in ONE 15s block!
        willReplaceExisting = true;
      } else {
        existingOfferConflict = true;
        warnings.push(
          `Your account already has an active L1 ${normSide} offer on ${pairCfg.symbol}. Catapult allows 1 active ${normSide} offer per pair per account—enable Atomic Replace or cancel your existing offer first.`
        );
      }
    }

    remainderOffer = {
      catapultOfferType: addType,
      dexSide: normSide,
      mosaicId: pairCfg.quoteMosaicId,
      mosaicAmountAtomic: remainderQuoteAtomic.toString(),
      costXpxAtomic: roundedRemainderXpx.toString(),
      durationBlocks: safeDuration,
      limitPriceQuotePerXpx: limitPrice,
    };
  }

  if (normType === 'MARKET' && legs.length === 0) {
    return {
      ok: false,
      code: 'NO_LIQUIDITY',
      error: `No resting L1 ${normSide === 'BUY' ? 'asks' : 'bids'} available on ${pairCfg.symbol} to match Market ${normSide}.`,
      warnings,
    };
  }

  if (normType === 'IOC' && legs.length === 0) {
    return {
      ok: false,
      code: 'IOC_NO_FILL',
      error: `No resting L1 liquidity on ${pairCfg.symbol} satisfies IOC ${normSide} limit price ${limitPrice}.`,
      warnings,
    };
  }

  // Build unsigned Catapult SDK transaction plan
  const txDescriptors = [];

  // If replacing an existing offer atomically, REMOVE_EXCHANGE_OFFER MUST execute FIRST
  // so Catapult refunds the locked balance and clears buyOffers()/sellOffers() before ADD_EXCHANGE_OFFER!
  if (willReplaceExisting && remainderOffer) {
    txDescriptors.push({
      kind: 'REMOVE_EXCHANGE_OFFER',
      entityType: TX_TYPE.REMOVE_EXCHANGE_OFFER,
      version: 2,
      offers: [
        {
          mosaicId: pairCfg.quoteMosaicId,
          offerType: existingOfferOnSide ? existingOfferOnSide.catapultType : remainderOffer.catapultOfferType,
        },
      ],
    });
  }

  if (legs.length > 0) {
    txDescriptors.push({
      kind: 'EXCHANGE_OFFER',
      entityType: TX_TYPE.EXCHANGE_OFFER,
      version: 2,
      offers: legs.map((l) => ({
        mosaicId: l.mosaicId,
        mosaicAmount: l.mosaicAmountAtomic,
        cost: l.costXpxAtomic,
        type: l.catapultOfferType,
        ownerPublicKey: l.makerPublicKey,
      })),
    });
  }

  if (remainderOffer && !existingOfferConflict) {
    txDescriptors.push({
      kind: 'ADD_EXCHANGE_OFFER',
      entityType: TX_TYPE.ADD_EXCHANGE_OFFER,
      version: 4,
      offers: [
        {
          mosaicId: remainderOffer.mosaicId,
          mosaicAmount: remainderOffer.mosaicAmountAtomic,
          cost: remainderOffer.costXpxAtomic,
          type: remainderOffer.catapultOfferType,
          duration: String(remainderOffer.durationBlocks),
        },
      ],
    });
  }

  // Optional transparent UI/Router fee (always rounded UP to whole integer XPX, capped at 10 XPX to match wallet CLIENT_MAX_UI_FEE_ATOMIC)
  const MAX_UI_FEE_ATOMIC = 10n * ONE_XPX_ATOMIC;
  const safeFeeBps = Math.min(100, Math.max(0, Math.floor(Number(uiFeeBps) || 0)));
  let uiFeeDescriptor = null;
  if (safeFeeBps > 0 && totalFilledXpx >= 5n * ONE_XPX_ATOMIC && feeCollectorAddress) {
    const rawFeeXpxAtomic = (totalFilledXpx * BigInt(safeFeeBps)) / 10000n;
    const roundedFee = roundUpWholeXpxAtomic(rawFeeXpxAtomic);
    const feeXpxAtomic = roundedFee > MAX_UI_FEE_ATOMIC ? MAX_UI_FEE_ATOMIC : roundedFee;
    if (feeXpxAtomic > 0n) {
      uiFeeDescriptor = {
        kind: 'TRANSFER_UI_FEE',
        entityType: TX_TYPE.TRANSFER,
        recipientAddress: feeCollectorAddress,
        mosaicId: pairCfg.baseMosaicId,
        amountAtomic: feeXpxAtomic.toString(),
        amountWholeXpx: Number(feeXpxAtomic / ONE_XPX_ATOMIC),
        feeBps: safeFeeBps,
        message: `SiriusDEX:L1_ROUTER_FEE:${pairCfg.symbol}`,
      };
      txDescriptors.push(uiFeeDescriptor);
    }
  }

  const requiresAggregate = txDescriptors.length > 1;
  // Catapult only charges (block.feeMultiplier * txSize) up to maxFee; setting a comfortable
  // ceiling (~0.25-0.45 XPX = ~$0.00002) guarantees next-block (15s) inclusion across ALL harvesters!
  const estimatedMaxFeeAtomic = requiresAggregate
    ? 400_000n + BigInt(legs.length) * 25_000n
    : 250_000n + BigInt(legs.length) * 35_000n;

  const baseScale = Math.pow(10, pairCfg.baseDecimals);
  const quoteScale = Math.pow(10, pairCfg.quoteDecimals);
  const filledBaseFloat = Number(totalFilledXpx) / baseScale;
  const filledQuoteFloat = Number(totalFilledQuote) / quoteScale;
  const averageFillPrice = filledBaseFloat > 0 ? filledQuoteFloat / filledBaseFloat : null;
  const worstFillPrice = legs.length > 0 ? legs[legs.length - 1].executionPriceQuotePerXpx : null;
  const bestBookPrice = legs.length > 0 ? legs[0].executionPriceQuotePerXpx : null;
  const priceImpactPct =
    bestBookPrice && averageFillPrice
      ? Math.abs((averageFillPrice - bestBookPrice) / bestBookPrice) * 100
      : 0;

  return {
    ok: !existingOfferConflict || legs.length > 0,
    mode: 'native_l1_exchange',
    pair: pairCfg.market,
    symbol: pairCfg.symbol,
    side: normSide,
    orderType: normType,
    existingOfferConflict,
    existingOfferOnSide: existingOfferOnSide || null,
    summary: {
      requestedBaseAtomic: targetXpxAtomic.toString(),
      requestedBaseFloat: Number(targetXpxAtomic) / baseScale,
      sweepBaseAtomic: totalFilledXpx.toString(),
      sweepBaseFloat: filledBaseFloat,
      sweepQuoteAtomic: totalFilledQuote.toString(),
      sweepQuoteFloat: filledQuoteFloat,
      remainderBaseAtomic: remainingXpx.toString(),
      remainderBaseFloat: Number(remainingXpx) / baseScale,
      willPostRemainder: Boolean(remainderOffer && !existingOfferConflict),
      willReplaceExisting,
      makerCount: legs.length,
      averageFillPrice,
      worstFillPrice,
      priceImpactPct: Number(priceImpactPct.toFixed(4)),
      estimatedMaxFeeAtomic: estimatedMaxFeeAtomic.toString(),
      estimatedMaxFeeXpx: Number(estimatedMaxFeeAtomic) / baseScale,
      estimatedMaxFeeWholeXpx: Math.ceil(Number(estimatedMaxFeeAtomic) / baseScale),
    },
    legs,
    remainderOffer,
    uiFee: uiFeeDescriptor,
    warnings,
    txPlan: {
      networkType: config.NETWORK_TYPE,
      generationHash: config.GENERATION_HASH,
      bundleType: requiresAggregate ? 'AGGREGATE_COMPLETE' : (txDescriptors[0] ? txDescriptors[0].kind : 'NONE'),
      maxFeeAtomic: estimatedMaxFeeAtomic.toString(),
      transactions: txDescriptors,
    },
  };
}

/**
 * Build synthetic BNB/USDT orderbook depth from the two live Sirius Native L1 books:
 *   - XPX/USDT (`xpxUsdtDepth`)
 *   - XPX/BNB  (`xpxBnbDepth`)
 *
 * Orientation: Base = BNB, Quote = USDT, Price = USDT per 1 BNB.
 * - Synthetic ASKS (User BUYS BNB with USDT): cross `xpxUsdt.raw_asks` (USDT->XPX) × `xpxBnb.raw_bids` (XPX->BNB)
 * - Synthetic BIDS (User SELLS BNB for USDT): cross `xpxBnb.raw_asks` (BNB->XPX) × `xpxUsdt.raw_bids` (XPX->USDT)
 */
function buildSynthetic2HopDepth(xpxUsdtDepth, xpxBnbDepth) {
  const pairCfg = SUPPORTED_PAIRS.bnb_usdt;
  const height = Math.max(Number(xpxUsdtDepth?.block_height || 0), Number(xpxBnbDepth?.block_height || 0));

  const walkSyntheticSide = (usdtOffers, bnbOffers) => {
    const uList = (usdtOffers || [])
      .filter((o) => !o.pending && BigInt(o.remainingXpxAtomic || 0) > 0n && o.priceQuotePerXpx > 0)
      .map((o) => ({ remXpx: Number(o.remainingXpxAtomic), price: o.priceQuotePerXpx }));
    const bList = (bnbOffers || [])
      .filter((o) => !o.pending && BigInt(o.remainingXpxAtomic || 0) > 0n && o.priceQuotePerXpx > 0)
      .map((o) => ({ remXpx: Number(o.remainingXpxAtomic), price: o.priceQuotePerXpx }));

    const levelsMap = new Map();
    let ui = 0;
    let bi = 0;
    while (ui < uList.length && bi < bList.length) {
      const u = uList[ui];
      const b = bList[bi];
      const xpxAtomic = Math.min(u.remXpx, b.remXpx);
      if (xpxAtomic > 0) {
        // Price in USDT per 1 BNB = (USDT per XPX) / (BNB per XPX)
        const usdtPerBnb = u.price / b.price;
        if (Number.isFinite(usdtPerBnb) && usdtPerBnb > 0) {
          const xpxFloat = xpxAtomic / 1e6;
          const bnbAtomic = Math.max(1, Math.round(xpxFloat * b.price * 1e6));
          const usdtAtomic = Math.max(1, Math.round(xpxFloat * u.price * 1e6));
          // Group to $0.10 ticks for a clean readable ladder
          const roundedPrice = Math.round(usdtPerBnb * 10) / 10;
          const tick = Math.round(roundedPrice * PRICE_TICK_SCALE);
          const key = String(tick);
          const prev = levelsMap.get(key);
          if (prev) {
            const nextBnb = BigInt(prev.total_amount) + BigInt(bnbAtomic);
            prev.total_amount = nextBnb.toString();
            prev.total_depth = Number(nextBnb);
            prev.total_quote = (BigInt(prev.total_quote) + BigInt(usdtAtomic)).toString();
            prev.order_count += 1;
          } else {
            levelsMap.set(key, {
              price: tick,
              price_float: roundedPrice,
              total_depth: bnbAtomic,
              total_amount: String(bnbAtomic),
              total_quote: String(usdtAtomic),
              order_count: 1,
              pending_count: 0,
            });
          }
        }
      }
      u.remXpx -= xpxAtomic;
      b.remXpx -= xpxAtomic;
      if (u.remXpx <= 0) ui += 1;
      if (b.remXpx <= 0) bi += 1;
    }
    return Array.from(levelsMap.values());
  };

  const asks = walkSyntheticSide(xpxUsdtDepth?.raw_asks, xpxBnbDepth?.raw_bids).sort((a, b) => a.price - b.price);
  const bids = walkSyntheticSide(xpxUsdtDepth?.raw_bids, xpxBnbDepth?.raw_asks).sort((a, b) => b.price - a.price);

  const bestBid = bids.length > 0 ? bids[0].price : null;
  const bestAsk = asks.length > 0 ? asks[0].price : null;
  const bestBidFloat = bids.length > 0 ? bids[0].price_float : null;
  const bestAskFloat = asks.length > 0 ? asks[0].price_float : null;
  const spread = bestBidFloat !== null && bestAskFloat !== null ? Math.max(0, bestAskFloat - bestBidFloat) : null;

  return {
    mode: 'native_l1_exchange',
    plugin: 'catapult.plugins.exchange',
    is2Hop: true,
    route: 'USDT <-> XPX <-> BNB',
    market: pairCfg.market,
    symbol: pairCfg.symbol,
    base_mosaic_hex: '0x' + pairCfg.baseMosaicId,
    quote_mosaic_hex: '0x' + pairCfg.quoteMosaicId,
    bridge_mosaic_hex: '0x' + pairCfg.bridgeMosaicId,
    price_tick_scale: Number(pairCfg.priceTickScale) > 0 ? Number(pairCfg.priceTickScale) : PRICE_TICK_SCALE,
    price_decimals: pairCfg.priceDecimals,
    block_height: height,
    updated_at: Date.now(),
    best_bid: bestBid,
    best_ask: bestAsk,
    best_bid_float: bestBidFloat,
    best_ask_float: bestAskFloat,
    spread,
    bids,
    asks,
    raw_bids: [],
    raw_asks: [],
    mempool_pending_txs: (xpxUsdtDepth?.mempool_pending_txs || 0) + (xpxBnbDepth?.mempool_pending_txs || 0),
    mempool_reserved_offers: (xpxUsdtDepth?.mempool_reserved_offers || 0) + (xpxBnbDepth?.mempool_reserved_offers || 0),
  };
}

/**
 * 2-Hop Atomic Smart Order Router for `BNB/USDT` (`USDT <-> XPX <-> BNB` in 1 signature & 1 block):
 * Bundles `[Hop1 ExchangeOfferTransaction, Hop2 ExchangeOfferTransaction]` inside ONE
 * `AggregateCompleteTransaction`, leveraging Catapult's strict sequential inner-tx execution
 * (`AggregateTransactionPlugin.cpp:101-127`).
 *
 * Mathematical invariant enforced: `hop1XpxReceivedAtomic >= hop2XpxSpentAtomic`
 * (so Hop 2 NEVER reverts for insufficient XPX, even if the user holds only minimal XPX for gas!).
 */
function compute2HopSweepPlan({
  xpxUsdtDepth,
  xpxBnbDepth,
  side, // 'BUY' = Buy BNB with USDT (USDT->XPX->BNB); 'SELL' = Sell BNB for USDT (BNB->XPX->USDT)
  orderType = 'MARKET',
  baseAmountAtomic, // BNB amount in 6-decimal atomic units
  limitPriceFloat = null, // Optional USDT per 1 BNB protection bound
  takerPublicKey = null,
  maxSlippagePct = null,
  uiFeeBps = 0,
  feeCollectorAddress = null,
}) {
  const pairCfg = SUPPORTED_PAIRS.bnb_usdt;
  const normSide = String(side || '').trim().toUpperCase();
  if (normSide !== 'BUY' && normSide !== 'SELL') {
    throw new Error('Invalid side: expected BUY or SELL');
  }
  const normType = String(orderType || 'MARKET').trim().toUpperCase();
  if (normType === 'POST_ONLY') {
    return {
      ok: false,
      code: 'TWO_HOP_INSTANT_ONLY',
      error: 'BNB/USDT uses 2-hop atomic routing (USDT <-> XPX <-> BNB) and executes immediately in 1 block. Use Market or Limit (IOC) instead of Post-Only.',
    };
  }
  const targetBnbAtomic = BigInt(baseAmountAtomic);
  if (targetBnbAtomic <= 0n) {
    throw new Error('baseAmountAtomic must be positive');
  }
  const normTakerPk = normalizePubKey(takerPublicKey);
  const limitPrice = limitPriceFloat !== null && Number(limitPriceFloat) > 0 && Number.isFinite(Number(limitPriceFloat))
    ? Number(limitPriceFloat)
    : null;
  // Hunt #10 M-1: Require explicit limitPrice on 2-hop LIMIT orders just like direct pairs!
  if (normType === 'LIMIT' && limitPrice === null) {
    throw new Error('limitPrice is required for LIMIT orders');
  }
  const warnings = [];
  let skippedSelfOffers = 0;

  const filterEligible = (rawList) => {
    const out = [];
    const seen = new Set();
    for (const o of rawList || []) {
      if (o.pending) continue;
      if (normTakerPk && o.owner === normTakerPk) {
        skippedSelfOffers += 1;
        continue;
      }
      const key = `${o.owner}|${o.mosaicId || ''}|${o.catapultType ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(o);
    }
    return out;
  };

  let hop1Legs = [];
  let hop2Legs = [];
  let totalBnbAtomic = 0n;
  let totalUsdtAtomic = 0n;
  let hop1XpxReceived = 0n;
  let hop2XpxSpent = 0n;
  let hop1Pair = '';
  let hop2Pair = '';

  if (normSide === 'BUY') {
    // BUY BNB paying USDT => Hop 1: USDT -> XPX (xpx_usdt raw_asks), Hop 2: XPX -> BNB (xpx_bnb raw_bids)
    hop1Pair = 'xpx_usdt';
    hop2Pair = 'xpx_bnb';
    const hop1Book = filterEligible(xpxUsdtDepth?.raw_asks).slice(0, MAX_2HOP_LEGS_PER_HOP);
    const hop2Book = filterEligible(xpxBnbDepth?.raw_bids).slice(0, MAX_2HOP_LEGS_PER_HOP);

    // Maximum XPX Hop 1 can produce (strictly within the reachable MAX_2HOP_LEGS_PER_HOP cap!)
    let maxHop1Xpx = 0n;
    for (const o of hop1Book) {
      maxHop1Xpx += BigInt(o.remainingXpxAtomic || 0);
    }
    if (maxHop1Xpx <= 0n || hop2Book.length === 0) {
      return {
        ok: false,
        code: 'NO_LIQUIDITY',
        error: 'Insufficient resting L1 liquidity on XPX/USDT or XPX/BNB to complete 2-hop BUY BNB.',
        warnings,
      };
    }

    const solveHop2WithBudget = (xpxBudget) => {
      const legs = [];
      let remBnb = targetBnbAtomic;
      let remXpx = xpxBudget;
      let gotBnb = 0n;
      let spentXpx = 0n;
      for (const o of hop2Book) {
        if (remBnb <= 0n || remXpx <= 0n || legs.length >= MAX_2HOP_LEGS_PER_HOP) break;
        const availBnb = BigInt(o.amountAtomic);
        let matchBnb = remBnb < availBnb ? remBnb : availBnb;
        let costXpx = computeSellOfferCost(BigInt(o.initialCostAtomic), BigInt(o.initialAmountAtomic), matchBnb);
        if (costXpx > remXpx) {
          const capped = solveMatchMosaicForTargetXpx(o, remXpx);
          matchBnb = capped.mosaicAmount;
          costXpx = capped.costXpx;
        }
        if (matchBnb <= 0n || costXpx <= 0n) continue;
        legs.push({
          hop: 2,
          makerPublicKey: o.owner,
          catapultOfferType: o.catapultType,
          mosaicId: SUPPORTED_PAIRS.xpx_bnb.quoteMosaicId,
          mosaicAmountAtomic: matchBnb.toString(),
          costXpxAtomic: costXpx.toString(),
          makerPriceQuotePerXpx: o.priceQuotePerXpx,
        });
        gotBnb += matchBnb;
        spentXpx += costXpx;
        remBnb -= matchBnb;
        remXpx -= costXpx;
      }
      return { legs, gotBnb, spentXpx };
    };

    let h2 = solveHop2WithBudget(maxHop1Xpx);
    if (h2.legs.length === 0 || h2.spentXpx <= 0n) {
      const hop1Short = maxHop1Xpx < 10_000_000n; // < 10 XPX available on XPX/USDT asks
      return {
        ok: false,
        code: 'NO_LIQUIDITY',
        error: hop1Short
          ? `Insufficient XPX/USDT ask liquidity (${(Number(maxHop1Xpx) / 1e6).toFixed(2)} XPX available) to fill BUY BNB.`
          : 'Insufficient XPX/BNB resting bids to fill BUY BNB.',
        warnings,
      };
    }

    // Now solve Hop 1 (USDT -> XPX) to acquire AT LEAST h2.spentXpx
    const solveHop1ForMinXpx = (neededXpx) => {
      const legs = [];
      let gotXpx = 0n;
      let spentUsdt = 0n;
      for (const o of hop1Book) {
        if (gotXpx >= neededXpx || legs.length >= MAX_2HOP_LEGS_PER_HOP) break;
        const needMore = neededXpx - gotXpx;
        const res = solveMinMosaicForAtLeastXpx(o, needMore);
        if (res.mosaicAmount <= 0n || res.costXpx <= 0n) continue;
        legs.push({
          hop: 1,
          makerPublicKey: o.owner,
          catapultOfferType: o.catapultType,
          mosaicId: SUPPORTED_PAIRS.xpx_usdt.quoteMosaicId,
          mosaicAmountAtomic: res.mosaicAmount.toString(),
          costXpxAtomic: res.costXpx.toString(),
          makerPriceQuotePerXpx: o.priceQuotePerXpx,
        });
        gotXpx += res.costXpx;
        spentUsdt += res.mosaicAmount;
      }
      return { legs, gotXpx, spentUsdt };
    };

    let h1 = solveHop1ForMinXpx(h2.spentXpx);
    // Strict safety invariant: bounded convergence loop if rounding caused h1.gotXpx < h2.spentXpx!
    for (let iter = 0; iter < 3 && h1.gotXpx < h2.spentXpx && h1.gotXpx > 0n; iter++) {
      h2 = solveHop2WithBudget(h1.gotXpx);
      if (h2.spentXpx <= 0n) break;
      h1 = solveHop1ForMinXpx(h2.spentXpx);
    }
    if (h1.legs.length === 0 || h2.legs.length === 0 || h1.gotXpx < h2.spentXpx) {
      return {
        ok: false,
        code: 'NO_LIQUIDITY',
        error: 'Unable to satisfy atomic XPX bridge invariant across XPX/USDT and XPX/BNB books.',
        warnings,
      };
    }

    hop1Legs = h1.legs;
    hop2Legs = h2.legs;
    hop1XpxReceived = h1.gotXpx;
    hop2XpxSpent = h2.spentXpx;
    totalUsdtAtomic = h1.spentUsdt;
    totalBnbAtomic = h2.gotBnb;
  } else {
    // SELL BNB for USDT => Hop 1: BNB -> XPX (xpx_bnb raw_asks), Hop 2: XPX -> USDT (xpx_usdt raw_bids)
    hop1Pair = 'xpx_bnb';
    hop2Pair = 'xpx_usdt';
    const hop1Book = filterEligible(xpxBnbDepth?.raw_asks).slice(0, MAX_2HOP_LEGS_PER_HOP);
    const hop2Book = filterEligible(xpxUsdtDepth?.raw_bids).slice(0, MAX_2HOP_LEGS_PER_HOP);

    // Sum strictly over the reachable top MAX_2HOP_LEGS_PER_HOP offers (Hunt #11 H-8)
    let maxHop2Xpx = 0n;
    for (const o of hop2Book) {
      maxHop2Xpx += BigInt(o.remainingXpxAtomic || 0);
    }
    if (maxHop2Xpx <= 0n || hop1Book.length === 0) {
      return {
        ok: false,
        code: 'NO_LIQUIDITY',
        error: 'Insufficient resting L1 liquidity on XPX/BNB or XPX/USDT to complete 2-hop SELL BNB.',
        warnings,
      };
    }

    const solveSellHop1 = (xpxCap) => {
      const legs = [];
      let remBnb = targetBnbAtomic;
      let remXpxCap = xpxCap;
      let spentBnb = 0n;
      let gotXpx = 0n;
      for (const o of hop1Book) {
        if (remBnb <= 0n || remXpxCap <= 0n || legs.length >= MAX_2HOP_LEGS_PER_HOP) break;
        const availBnb = BigInt(o.amountAtomic);
        let matchBnb = remBnb < availBnb ? remBnb : availBnb;
        let recvXpx = computeBuyOfferCost(BigInt(o.initialCostAtomic), BigInt(o.initialAmountAtomic), matchBnb);
        const maxOfferXpx = o.residualCostAtomic !== null && o.residualCostAtomic !== undefined
          ? BigInt(o.residualCostAtomic)
          : recvXpx;
        const effectiveCap = maxOfferXpx < remXpxCap ? maxOfferXpx : remXpxCap;
        if (recvXpx > effectiveCap) {
          const capped = solveMatchMosaicForTargetXpx(o, effectiveCap);
          matchBnb = capped.mosaicAmount;
          recvXpx = capped.costXpx;
        }
        if (matchBnb <= 0n || recvXpx <= 0n) continue;
        legs.push({
          hop: 1,
          makerPublicKey: o.owner,
          catapultOfferType: o.catapultType,
          mosaicId: SUPPORTED_PAIRS.xpx_bnb.quoteMosaicId,
          mosaicAmountAtomic: matchBnb.toString(),
          costXpxAtomic: recvXpx.toString(),
          makerPriceQuotePerXpx: o.priceQuotePerXpx,
        });
        spentBnb += matchBnb;
        gotXpx += recvXpx;
        remBnb -= matchBnb;
        remXpxCap -= recvXpx;
      }
      return { legs, spentBnb, gotXpx };
    };

    const solveSellHop2 = (xpxBudget) => {
      const legs = [];
      let remXpxToSpend = xpxBudget;
      let spentXpx = 0n;
      let gotUsdt = 0n;
      for (const o of hop2Book) {
        if (remXpxToSpend <= 0n || legs.length >= MAX_2HOP_LEGS_PER_HOP) break;
        const res = solveMatchMosaicForTargetXpx(o, remXpxToSpend);
        if (res.mosaicAmount <= 0n || res.costXpx <= 0n) continue;
        legs.push({
          hop: 2,
          makerPublicKey: o.owner,
          catapultOfferType: o.catapultType,
          mosaicId: SUPPORTED_PAIRS.xpx_usdt.quoteMosaicId,
          mosaicAmountAtomic: res.mosaicAmount.toString(),
          costXpxAtomic: res.costXpx.toString(),
          makerPriceQuotePerXpx: o.priceQuotePerXpx,
        });
        spentXpx += res.costXpx;
        gotUsdt += res.mosaicAmount;
        remXpxToSpend -= res.costXpx;
      }
      return { legs, spentXpx, gotUsdt };
    };

    let h1 = solveSellHop1(maxHop2Xpx);
    if (h1.legs.length === 0 || h1.gotXpx <= 0n) {
      return {
        ok: false,
        code: 'NO_LIQUIDITY',
        error: 'Insufficient XPX/BNB resting asks to fill 2-hop SELL BNB.',
        warnings,
      };
    }

    let h2 = solveSellHop2(h1.gotXpx);
    // Hunt #11 H-8: Back-propagate Hop 2 XPX absorption into Hop 1 so SELL BNB never strands excess unconverted XPX!
    for (let iter = 0; iter < 3 && h2.spentXpx > 0n && h1.gotXpx > h2.spentXpx; iter++) {
      const nextH1 = solveSellHop1(h2.spentXpx);
      if (nextH1.legs.length === 0 || nextH1.gotXpx <= 0n) break;
      const nextH2 = solveSellHop2(nextH1.gotXpx);
      if (nextH2.legs.length === 0 || nextH2.gotUsdt <= 0n || nextH2.spentXpx > nextH1.gotXpx) break;
      h1 = nextH1;
      h2 = nextH2;
    }

    if (h2.legs.length === 0 || h2.gotUsdt <= 0n || h2.spentXpx > h1.gotXpx) {
      return {
        ok: false,
        code: 'NO_LIQUIDITY',
        error: 'Insufficient XPX/USDT resting bids to complete Hop 2 of SELL BNB.',
        warnings,
      };
    }

    hop1Legs = h1.legs;
    hop2Legs = h2.legs;
    hop1XpxReceived = h1.gotXpx;
    hop2XpxSpent = h2.spentXpx;
    totalBnbAtomic = h1.spentBnb;
    totalUsdtAtomic = h2.gotUsdt;
  }

  if (skippedSelfOffers > 0) {
    warnings.push(`Self-Trade Prevention skipped ${skippedSelfOffers} of your own resting L1 offer(s).`);
  }

  const baseScale = Math.pow(10, pairCfg.baseDecimals);
  const quoteScale = Math.pow(10, pairCfg.quoteDecimals);
  let filledBnbFloat = Number(totalBnbAtomic) / baseScale;
  let filledUsdtFloat = Number(totalUsdtAtomic) / quoteScale;
  let averageFillPrice = filledBnbFloat > 0 ? filledUsdtFloat / filledBnbFloat : null;

  const validate2HopPriceBounds = () => {
    if (!Number.isFinite(filledBnbFloat) || !Number.isFinite(filledUsdtFloat) || (averageFillPrice !== null && !Number.isFinite(averageFillPrice))) {
      return {
        ok: false,
        code: 'PRICE_CALC_OVERFLOW',
        error: 'Price calculation overflowed for this trade size.',
        warnings,
      };
    }
    // Enforce Limit / Slippage Price Bound if requested
    if (limitPrice !== null && averageFillPrice !== null) {
      const violatesLimit = normSide === 'BUY'
        ? averageFillPrice > limitPrice * 1.000001
        : averageFillPrice < limitPrice * 0.999999;
      if (violatesLimit) {
        return {
          ok: false,
          code: 'LIMIT_PRICE_EXCEEDED',
          error: `2-Hop ${normSide} BNB effective price ($${averageFillPrice.toFixed(2)}/BNB) is worse than your limit ($${limitPrice.toFixed(2)}/BNB).`,
          averageFillPrice,
          warnings,
        };
      }
    }

    // Optional maxSlippagePct check against top-of-book synthetic price
    if (maxSlippagePct !== null && maxSlippagePct !== undefined) {
      const slipCap = Number(maxSlippagePct);
      if (!Number.isFinite(slipCap) || slipCap < 0) {
        return {
          ok: false,
          code: 'INVALID_SLIPPAGE',
          error: 'maxSlippagePct must be a non-negative finite number.',
          warnings,
        };
      }
      if (slipCap > 0 && averageFillPrice !== null) {
        const syn = buildSynthetic2HopDepth(xpxUsdtDepth, xpxBnbDepth);
        const refTop = normSide === 'BUY' ? syn.best_ask_float : syn.best_bid_float;
        if (refTop && refTop > 0) {
          const slipPct = normSide === 'BUY'
            ? ((averageFillPrice - refTop) / refTop) * 100
            : ((refTop - averageFillPrice) / refTop) * 100;
          if (slipPct > slipCap) {
            return {
              ok: false,
              code: 'SLIPPAGE_EXCEEDED',
              error: `2-Hop swap slippage (${slipPct.toFixed(2)}%) exceeds max allowed (${slipCap}%).`,
              averageFillPrice,
              warnings,
            };
          }
        }
      }
    }
    return null;
  };

  const preFeeBoundErr = validate2HopPriceBounds();
  if (preFeeBoundErr) return preFeeBoundErr;

  const txDescriptors = [
    {
      kind: 'EXCHANGE_OFFER',
      entityType: TX_TYPE.EXCHANGE_OFFER,
      version: 2,
      hop: 1,
      hopPair: hop1Pair,
      offers: hop1Legs.map((l) => ({
        mosaicId: l.mosaicId,
        mosaicAmount: l.mosaicAmountAtomic,
        cost: l.costXpxAtomic,
        type: l.catapultOfferType,
        ownerPublicKey: l.makerPublicKey,
      })),
    },
    {
      kind: 'EXCHANGE_OFFER',
      entityType: TX_TYPE.EXCHANGE_OFFER,
      version: 2,
      hop: 2,
      hopPair: hop2Pair,
      offers: hop2Legs.map((l) => ({
        mosaicId: l.mosaicId,
        mosaicAmount: l.mosaicAmountAtomic,
        cost: l.costXpxAtomic,
        type: l.catapultOfferType,
        ownerPublicKey: l.makerPublicKey,
      })),
    },
  ];

  // Optional transparent UI fee (always rounded UP to whole integer XPX, capped at 10 XPX matching 1-hop & FE)
  const MAX_UI_FEE_ATOMIC = 10n * ONE_XPX_ATOMIC;
  const safeFeeBps = Math.min(100, Math.max(0, Math.floor(Number(uiFeeBps) || 0)));
  let uiFeeDescriptor = null;
  let appliedFeeXpxAtomic = 0n;
  let feeAdjusted = false;
  // rc-8 (Hunt #16 L-1 + cold audit): Apply both the >= 5 XPX waiver and 10 XPX hard cap matching 1-hop & frontend!
  if (safeFeeBps > 0 && hop1XpxReceived >= 5n * ONE_XPX_ATOMIC && feeCollectorAddress) {
    const rawFeeXpxAtomic = (hop1XpxReceived * BigInt(safeFeeBps)) / 10000n;
    const roundedFee = roundUpWholeXpxAtomic(rawFeeXpxAtomic);
    const feeXpxAtomic = roundedFee > MAX_UI_FEE_ATOMIC ? MAX_UI_FEE_ATOMIC : roundedFee;
    if (feeXpxAtomic > 0n) {
      // F-07: Ensure Hop 1 XPX output covers BOTH Hop 2 XPX spend AND whole-XPX UI fee!
      if (hop1XpxReceived < hop2XpxSpent + feeXpxAtomic) {
        if (normSide === 'SELL') {
          // Re-cap Hop 2 spend to leave exact room for feeXpxAtomic from Hop 1 XPX proceeds
          const hop2Book = filterEligible(xpxUsdtDepth?.raw_bids).slice(0, MAX_2HOP_LEGS_PER_HOP);
          const budgetAfterFee = hop1XpxReceived > feeXpxAtomic ? hop1XpxReceived - feeXpxAtomic : 0n;
          if (budgetAfterFee <= 0n) {
            return {
              ok: false,
              code: 'INSUFFICIENT_BRIDGE_FOR_FEE',
              error: `2-Hop swap output (${(Number(hop1XpxReceived) / 1e6).toFixed(2)} XPX) is too small to cover the ${Number(feeXpxAtomic / ONE_XPX_ATOMIC)} XPX UI fee.`,
              warnings,
            };
          }
          const recappedLegs = [];
          let remXpx = budgetAfterFee;
          let newSpentXpx = 0n;
          let newGotUsdt = 0n;
          for (const o of hop2Book) {
            if (remXpx <= 0n || recappedLegs.length >= MAX_2HOP_LEGS_PER_HOP) break;
            const res = solveMatchMosaicForTargetXpx(o, remXpx);
            if (res.mosaicAmount <= 0n || res.costXpx <= 0n) continue;
            recappedLegs.push({
              hop: 2,
              makerPublicKey: o.owner,
              catapultOfferType: o.catapultType,
              mosaicId: SUPPORTED_PAIRS.xpx_usdt.quoteMosaicId,
              mosaicAmountAtomic: res.mosaicAmount.toString(),
              costXpxAtomic: res.costXpx.toString(),
              makerPriceQuotePerXpx: o.priceQuotePerXpx,
            });
            newSpentXpx += res.costXpx;
            newGotUsdt += res.mosaicAmount;
            remXpx -= res.costXpx;
          }
          if (recappedLegs.length === 0 || newGotUsdt <= 0n || newSpentXpx + feeXpxAtomic > hop1XpxReceived) {
            return {
              ok: false,
              code: 'INSUFFICIENT_BRIDGE_FOR_FEE',
              error: `Unable to reserve ${Number(feeXpxAtomic / ONE_XPX_ATOMIC)} XPX UI fee from 2-Hop SELL BNB bridge proceeds.`,
              warnings,
            };
          }
          hop2Legs = recappedLegs;
          hop2XpxSpent = newSpentXpx;
          totalUsdtAtomic = newGotUsdt;
          feeAdjusted = true;
          txDescriptors[1].offers = hop2Legs.map((l) => ({
            mosaicId: l.mosaicId,
            mosaicAmount: l.mosaicAmountAtomic,
            cost: l.costXpxAtomic,
            type: l.catapultOfferType,
            ownerPublicKey: l.makerPublicKey,
          }));
        } else {
          // BUY BNB: expand Hop 1 (USDT -> XPX) to acquire at least hop2XpxSpent + feeXpxAtomic
          const hop1Book = filterEligible(xpxUsdtDepth?.raw_asks).slice(0, MAX_2HOP_LEGS_PER_HOP);
          const neededWithFee = hop2XpxSpent + feeXpxAtomic;
          const expandedLegs = [];
          let gotXpx = 0n;
          let spentUsdt = 0n;
          for (const o of hop1Book) {
            if (gotXpx >= neededWithFee || expandedLegs.length >= MAX_2HOP_LEGS_PER_HOP) break;
            const res = solveMinMosaicForAtLeastXpx(o, neededWithFee - gotXpx);
            if (res.mosaicAmount <= 0n || res.costXpx <= 0n) continue;
            expandedLegs.push({
              hop: 1,
              makerPublicKey: o.owner,
              catapultOfferType: o.catapultType,
              mosaicId: SUPPORTED_PAIRS.xpx_usdt.quoteMosaicId,
              mosaicAmountAtomic: res.mosaicAmount.toString(),
              costXpxAtomic: res.costXpx.toString(),
              makerPriceQuotePerXpx: o.priceQuotePerXpx,
            });
            gotXpx += res.costXpx;
            spentUsdt += res.mosaicAmount;
          }
          if (expandedLegs.length > 0 && gotXpx >= neededWithFee) {
            hop1Legs = expandedLegs;
            hop1XpxReceived = gotXpx;
            totalUsdtAtomic = spentUsdt;
            feeAdjusted = true;
            txDescriptors[0].offers = hop1Legs.map((l) => ({
              mosaicId: l.mosaicId,
              mosaicAmount: l.mosaicAmountAtomic,
              cost: l.costXpxAtomic,
              type: l.catapultOfferType,
              ownerPublicKey: l.makerPublicKey,
            }));
          } else {
            return {
              ok: false,
              code: 'INSUFFICIENT_BRIDGE_FOR_FEE',
              error: `Insufficient XPX/USDT depth to cover both 2-Hop BUY BNB and the ${Number(feeXpxAtomic / ONE_XPX_ATOMIC)} XPX UI fee.`,
              warnings,
            };
          }
        }
      }

      appliedFeeXpxAtomic = feeXpxAtomic;
      uiFeeDescriptor = {
        kind: 'TRANSFER_UI_FEE',
        entityType: TX_TYPE.TRANSFER,
        recipientAddress: feeCollectorAddress,
        mosaicId: pairCfg.bridgeMosaicId,
        amountAtomic: feeXpxAtomic.toString(),
        amountWholeXpx: Number(feeXpxAtomic / ONE_XPX_ATOMIC),
        feeBps: safeFeeBps,
        message: `SiriusDEX:L1_2HOP_FEE:${pairCfg.symbol}`,
      };
      txDescriptors.push(uiFeeDescriptor);
    }
  }

  // Recompute summary floats & re-verify limit/slippage if UI fee adjustment changed totalUsdtAtomic!
  if (feeAdjusted) {
    filledBnbFloat = Number(totalBnbAtomic) / baseScale;
    filledUsdtFloat = Number(totalUsdtAtomic) / quoteScale;
    averageFillPrice = filledBnbFloat > 0 ? filledUsdtFloat / filledBnbFloat : null;
    const postFeeBoundErr = validate2HopPriceBounds();
    if (postFeeBoundErr) return postFeeBoundErr;
  }

  const totalLegsCount = hop1Legs.length + hop2Legs.length;
  const estimatedMaxFeeAtomic = 450_000n + BigInt(totalLegsCount) * 25_000n;
  const leftoverBridgeXpxAtomic = hop1XpxReceived > hop2XpxSpent + appliedFeeXpxAtomic
    ? hop1XpxReceived - hop2XpxSpent - appliedFeeXpxAtomic
    : 0n;
  const remainingBnbAtomic = targetBnbAtomic > totalBnbAtomic ? targetBnbAtomic - totalBnbAtomic : 0n;
  // Hunt #10 M-1: Compute real priceImpactPct against synthetic 2-hop mid/top instead of hardcoded 0!
  const synDepth = buildSynthetic2HopDepth(xpxUsdtDepth, xpxBnbDepth);
  const refMid =
    synDepth.best_bid_float && synDepth.best_ask_float
      ? (synDepth.best_bid_float + synDepth.best_ask_float) / 2
      : (normSide === 'BUY' ? synDepth.best_ask_float : synDepth.best_bid_float);
  const priceImpactPct =
    refMid && refMid > 0 && averageFillPrice !== null
      ? Number((Math.abs((averageFillPrice - refMid) / refMid) * 100).toFixed(4))
      : 0;

  if (remainingBnbAtomic > 0n) {
    warnings.push(
      `Partial 2-hop fill (IOC): ${filledBnbFloat.toFixed(6)} BNB of ${(Number(targetBnbAtomic) / baseScale).toFixed(6)} BNB available across both books.`
    );
  }

  return {
    ok: true,
    mode: 'native_l1_exchange',
    is2Hop: true,
    route: normSide === 'BUY' ? 'USDT -> XPX -> BNB' : 'BNB -> XPX -> USDT',
    pair: pairCfg.market,
    symbol: pairCfg.symbol,
    side: normSide,
    // 2-hop orders are atomic immediate-or-cancel (cannot rest remainder on L1)
    orderType: normType === 'LIMIT' ? 'IOC' : normType,
    existingOfferConflict: false,
    existingOfferOnSide: null,
    summary: {
      requestedBaseAtomic: targetBnbAtomic.toString(),
      requestedBaseFloat: Number(targetBnbAtomic) / baseScale,
      sweepBaseAtomic: totalBnbAtomic.toString(),
      sweepBaseFloat: filledBnbFloat,
      sweepQuoteAtomic: totalUsdtAtomic.toString(),
      sweepQuoteFloat: filledUsdtFloat,
      remainderBaseAtomic: remainingBnbAtomic.toString(),
      remainderBaseFloat: Number(remainingBnbAtomic) / baseScale,
      bridgeXpxInAtomic: hop1XpxReceived.toString(),
      bridgeXpxOutAtomic: hop2XpxSpent.toString(),
      bridgeXpxSurplusAtomic: leftoverBridgeXpxAtomic.toString(),
      bridgeXpxFloat: Number(hop2XpxSpent) / 1e6,
      willPostRemainder: false,
      willReplaceExisting: false,
      makerCount: totalLegsCount,
      hop1MakerCount: hop1Legs.length,
      hop2MakerCount: hop2Legs.length,
      averageFillPrice,
      worstFillPrice: averageFillPrice,
      priceImpactPct,
      estimatedMaxFeeAtomic: estimatedMaxFeeAtomic.toString(),
      estimatedMaxFeeXpx: Number(estimatedMaxFeeAtomic) / 1e6,
      estimatedMaxFeeWholeXpx: Math.ceil(Number(estimatedMaxFeeAtomic) / 1e6),
    },
    legs: [...hop1Legs, ...hop2Legs],
    hop1Legs,
    hop2Legs,
    remainderOffer: null,
    uiFee: uiFeeDescriptor,
    warnings,
    txPlan: {
      networkType: config.NETWORK_TYPE,
      generationHash: config.GENERATION_HASH,
      bundleType: 'AGGREGATE_COMPLETE',
      maxFeeAtomic: estimatedMaxFeeAtomic.toString(),
      transactions: txDescriptors,
    },
  };
}

/**
 * Build OHLCV candles from L1 trade records.
 */
function buildCandlesFromTrades(trades, intervalSec = 60, limit = 200) {
  const stepMs = Math.max(60, Number(intervalSec) || 60) * 1000;
  const maxCandles = Math.min(500, Math.max(1, Number(limit) || 200));
  if (!Array.isArray(trades) || trades.length === 0) return [];

  const chronological = [...trades].sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
  const buckets = new Map();
  for (const t of chronological) {
    const price = Number(t.price);
    const vol = Number(t.baseAmount || 0);
    const ts = Number(t.timestamp || 0);
    if (!(price > 0) || !(ts > 0)) continue;
    const bucketStartSec = Math.floor(Math.floor(ts / stepMs) * (stepMs / 1000));
    const cur = buckets.get(bucketStartSec);
    if (!cur) {
      buckets.set(bucketStartSec, {
        time: bucketStartSec,
        open: price,
        high: price,
        low: price,
        close: price,
        volume: vol,
      });
    } else {
      if (price > cur.high) cur.high = price;
      if (price < cur.low) cur.low = price;
      cur.close = price;
      cur.volume += vol;
    }
  }
  return Array.from(buckets.values())
    .sort((a, b) => a.time - b.time)
    .slice(-maxCandles);
}

/**
 * Compute 24h market ticker stats from L1 trades + current depth snapshot.
 */
function computeTicker24h(depthSnapshot, trades) {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  const allTrades = Array.isArray(trades) ? trades : [];
  const recent24h = allTrades.filter((t) => Number(t.timestamp || 0) >= cutoff);
  const chronological = [...recent24h].sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));

  let lastTrade = chronological.length > 0 ? chronological[chronological.length - 1] : null;
  if (!lastTrade && allTrades.length > 0) {
    lastTrade = allTrades.reduce((best, cur) => (Number(cur.timestamp || 0) >= Number(best.timestamp || 0) ? cur : best), allTrades[0]);
  }
  const lastPrice = lastTrade ? Number(lastTrade.price) : (depthSnapshot.best_bid_float || depthSnapshot.best_ask_float || null);
  const open24h = chronological.length > 0 ? Number(chronological[0].price) : lastPrice;
  let high24h = null;
  let low24h = null;
  let volumeBase24h = 0;
  let volumeQuote24h = 0;

  for (const t of chronological) {
    const p = Number(t.price);
    if (high24h === null || p > high24h) high24h = p;
    if (low24h === null || p < low24h) low24h = p;
    volumeBase24h += Number(t.baseAmount || 0);
    volumeQuote24h += Number(t.quoteAmount || 0);
  }

  const change24hPct = open24h && lastPrice ? ((lastPrice - open24h) / open24h) * 100 : 0;
  return {
    lastPrice,
    open24h,
    high24h,
    low24h,
    change24hPct: Number(change24hPct.toFixed(2)),
    volumeBase24h: Number(volumeBase24h.toFixed(6)),
    volumeQuote24h: Number(volumeQuote24h.toFixed(6)),
    tradeCount24h: chronological.length,
    bestBid: depthSnapshot.best_bid_float,
    bestAsk: depthSnapshot.best_ask_float,
    spread: depthSnapshot.spread,
    activeBidOffers: (depthSnapshot.raw_bids || []).length,
    activeAskOffers: (depthSnapshot.raw_asks || []).length,
  };
}

// ============================================================================
// Live L1 State Cache, Optimistic Mempool Overlay, Anti-Collision & Sirius WS
// ============================================================================

const DEPTH_CACHE_TTL_MS = 4000;
const TRADES_CACHE_TTL_MS = 8000;
const BLOCK_TS_CACHE_MAX = 5000;
const MEMPOOL_TX_TTL_MS = 45000; // Auto-expire pending reservation if not confirmed within 45s (~3 blocks)
const MAX_MEMPOOL_ENTRIES = 250; // Bounded anti-DoS cap (Hunt #5 M-4)
const MAX_MEMPOOL_TXS_PER_SIGNER = 4; // Anti-DoS cap per signer publicKey

/**
 * Cryptographically verify the outer Ed25519 (SHA3-512) signature of a signed Catapult payload
 * (supports both standalone transactions and AggregateComplete transactions with or without cosignatures).
 */
const ALLOWED_OUTER_TX_TYPES = new Set([
  TX_TYPE.AGGREGATE_COMPLETE,
  TX_TYPE.EXCHANGE_OFFER,
  TX_TYPE.ADD_EXCHANGE_OFFER,
  TX_TYPE.REMOVE_EXCHANGE_OFFER,
  TX_TYPE.TRANSFER,
]);

function verifyCatapultPayloadOuterSignature(payloadHex, generationHashHex = config.GENERATION_HASH) {
  try {
    const cleanHex = String(payloadHex || '').trim().toUpperCase();
    const genHex = String(generationHashHex || '').trim().toUpperCase();
    if (!/^[0-9A-F]{216,}$/.test(cleanHex) || cleanHex.length % 2 !== 0) return false;
    if (!/^[0-9A-F]{64}$/.test(genHex)) return false;

    const buf = Buffer.from(cleanHex, 'hex');
    const declaredSize = buf.readUInt32LE(0);
    if (declaredSize !== buf.length) return false;

    const signature = buf.subarray(4, 68);
    const signerPubKey = buf.subarray(68, 100);
    const txType = buf.readUInt16LE(104);
    if (!ALLOWED_OUTER_TX_TYPES.has(txType)) return false;

    let signingBody;
    if (txType === TX_TYPE.AGGREGATE_COMPLETE) {
      if (buf.length < 126) return false;
      const innerPayloadSize = buf.readUInt32LE(122);
      const baseLen = 126 + innerPayloadSize;
      if (baseLen > buf.length) return false;
      signingBody = buf.subarray(100, baseLen);
    } else {
      signingBody = buf.subarray(100);
    }

    const msg = Buffer.concat([Buffer.from(genHex, 'hex'), signingBody]);
    return KeyPair.verify(signerPubKey, msg, signature, DerivationScheme.Ed25519Sha3);
  } catch (_) {
    return false;
  }
}

/**
 * Compute the canonical Catapult transaction hash directly from the signed binary payload
 * (strips trailing cosignatures on AggregateComplete so hash matches Sirius L1 /transactionStatus/{hash}).
 */
function computeCanonicalCatapultTxHash(payloadHex, generationHashHex = config.GENERATION_HASH) {
  const cleanHex = String(payloadHex || '').trim().toUpperCase();
  const genHex = String(generationHashHex || '').trim().toUpperCase();
  if (!/^[0-9A-F]+$/.test(cleanHex) || cleanHex.length % 2 !== 0) {
    throw new Error('Malformed non-hex Catapult payload');
  }
  if (!/^[0-9A-F]{64}$/.test(genHex)) {
    throw new Error('Invalid 64-hex Catapult generation hash');
  }
  const buf = Buffer.from(cleanHex, 'hex');
  if (buf.length < 108) {
    throw new Error('Signed Catapult payload too short to compute canonical hash');
  }
  const txType = buf.readUInt16LE(104);
  let hashInputHex = cleanHex;
  if (txType === TX_TYPE.AGGREGATE_COMPLETE) {
    if (buf.length < 126) {
      throw new Error('Truncated AggregateComplete payload: header shorter than 126 bytes');
    }
    const innerPayloadSize = buf.readUInt32LE(122);
    const baseLen = 126 + innerPayloadSize;
    if (baseLen > buf.length) {
      throw new Error(`Truncated AggregateComplete payload: expected at least ${baseLen} bytes, got ${buf.length}`);
    }
    if (buf.length > baseLen) {
      const baseBuf = Buffer.from(buf.subarray(0, baseLen));
      baseBuf.writeUInt32LE(baseLen, 0);
      hashInputHex = baseBuf.toString('hex').toUpperCase();
    }
  }
  return VerifiableTransaction.createTransactionHash(
    hashInputHex,
    Array.from(Buffer.from(genHex, 'hex'))
  ).toUpperCase();
}

const depthCache = new Map();          // market -> { ts, data (confirmed) }
const depthInFlight = new Map();       // market -> Promise
const depthSeqCounter = new Map();     // market -> monotonic request seq
const depthCommittedSeq = new Map();   // market -> last committed seq (prevents stale overwrite)
const tradesCache = new Map();         // market -> { ts, trades }
const tradesInFlight = new Map();      // market -> Promise
const tradesSeqCounter = new Map();    // market -> monotonic request seq
const tradesCommittedSeq = new Map();  // market -> last committed seq (prevents stale overwrite)
const blockTimestampCache = new Map(); // height -> immutable on-chain unixMs
const blockTimestampInFlight = new Map(); // height -> Promise<number|null>
const mempoolTxMap = new Map();        // txHash -> { txHash, createdAtMs, expiresAtMs, pair, actions: [...] }
const recentWsBlocks = [];             // ring buffer of recent Sirius WS blocks for exact real-time block cadence
let chainTimingCache = null;           // { ts, data }
let chainTimingInFlight = null;

const DEFAULT_BLOCK_TIME_MS = 15000;
const CHAIN_TIMING_CACHE_TTL_MS = 3000;

let pollTimer = null;
let onUpdateCallback = null;
let siriusWs = null;
let siriusWsReconnectTimer = null;
let siriusWsDisposed = false;
let siriusWsNodeIdx = 0;
let wsBlockWorkInFlight = false;
let wsBlockWorkPending = false;

// Real-time operational metrics (exposed via GET /api/l1-exchange/metrics)
const metrics = {
  wsConnected: false,
  wsNodeUrl: null,
  wsBlockEventsCount: 0,
  lastWsBlockHeight: 0,
  lastWsBlockReceivedAt: 0,
  totalBroadcasts: 0,
  totalParallelNodesAccepted: 0,
  lastBroadcastLatencyMs: 0,
  broadcastLatencySumMs: 0,
  totalOptimisticOverlaysApplied: 0,
  totalCollisionsAvoided: 0,
  totalAtomicReplacesQuoted: 0,
  total2HopSwapsQuoted: 0,
};

function sdkU64ToBigInt(u64Obj) {
  if (!u64Obj) return 0n;
  if (typeof u64Obj.toHex === 'function') {
    return BigInt('0x' + u64Obj.toHex());
  }
  if (typeof u64Obj.compact === 'function') {
    return BigInt(u64Obj.compact());
  }
  return u64DtoToBigInt(u64Obj);
}

/**
 * Decode a signed Catapult binary hex payload (standalone or AggregateComplete) into
 * structured exchange mempool actions (RESERVE / ADD / REMOVE).
 * Never trusts untrusted client metadata—reads directly from the signed Catapult bytes!
 */
function decodeSignedExchangePayload(cleanHexPayload, txHash = null) {
  const actions = [];
  if (!cleanHexPayload || cleanHexPayload.length < 200) return actions;
  try {
    // Catapult signed tx binary header: [size:4][signature:64][signerPubKey:32] => hex chars 136..200
    const outerSigner = normalizePubKey(cleanHexPayload.slice(136, 200)) || '';
    const decoded = TransactionMapping.createFromPayload(cleanHexPayload);
    if (!decoded) return actions;

    const innerList =
      decoded.type === TX_TYPE.AGGREGATE_COMPLETE && Array.isArray(decoded.innerTransactions)
        ? decoded.innerTransactions
        : [decoded];

    for (const tx of innerList) {
      const txSigner = (tx.signer && normalizePubKey(tx.signer.publicKey)) || outerSigner;
      const offers = Array.isArray(tx.offers) ? tx.offers : [];

      if (tx.type === TX_TYPE.EXCHANGE_OFFER) {
        for (const o of offers) {
          const mosaicId = o.mosaicId && typeof o.mosaicId.toHex === 'function' ? o.mosaicId.toHex().toUpperCase() : '';
          const owner = o.owner && normalizePubKey(o.owner.publicKey);
          const mosaicAmountAtomic = sdkU64ToBigInt(o.mosaicAmount);
          const costXpxAtomic = sdkU64ToBigInt(o.cost);
          const catapultType = Number(o.type);
          if (mosaicId && owner && mosaicAmountAtomic > 0n && costXpxAtomic > 0n) {
            actions.push({
              kind: 'RESERVE',
              txHash,
              takerPublicKey: txSigner,
              ownerPublicKey: owner,
              mosaicId,
              catapultType,
              mosaicAmountAtomic: mosaicAmountAtomic.toString(),
              costXpxAtomic: costXpxAtomic.toString(),
            });
          }
        }
      } else if (tx.type === TX_TYPE.ADD_EXCHANGE_OFFER) {
        for (const o of offers) {
          const mosaicId = o.mosaicId && typeof o.mosaicId.toHex === 'function' ? o.mosaicId.toHex().toUpperCase() : '';
          const mosaicAmountAtomic = sdkU64ToBigInt(o.mosaicAmount);
          const costXpxAtomic = sdkU64ToBigInt(o.cost);
          const durationBlocks = Number(sdkU64ToBigInt(o.duration)) || DEFAULT_OFFER_DURATION_BLOCKS;
          const catapultType = Number(o.type);
          if (mosaicId && txSigner && mosaicAmountAtomic > 0n && costXpxAtomic > 0n) {
            actions.push({
              kind: 'ADD',
              txHash,
              ownerPublicKey: txSigner,
              mosaicId,
              catapultType,
              mosaicAmountAtomic: mosaicAmountAtomic.toString(),
              costXpxAtomic: costXpxAtomic.toString(),
              durationBlocks,
            });
          }
        }
      } else if (tx.type === TX_TYPE.REMOVE_EXCHANGE_OFFER) {
        for (const o of offers) {
          const mosaicId = o.mosaicId && typeof o.mosaicId.toHex === 'function' ? o.mosaicId.toHex().toUpperCase() : '';
          const catapultType = Number(o.offerType !== undefined ? o.offerType : o.type);
          if (mosaicId && txSigner) {
            actions.push({
              kind: 'REMOVE',
              txHash,
              ownerPublicKey: txSigner,
              mosaicId,
              catapultType,
            });
          }
        }
      }
    }
  } catch (_) {
    // Non-exchange or unparseable payload safely yields no overlay actions
  }
  return actions;
}

function pruneExpiredMempoolTxs(nowMs = Date.now()) {
  let pruned = 0;
  for (const [k, entry] of mempoolTxMap.entries()) {
    if (nowMs >= entry.expiresAtMs) {
      mempoolTxMap.delete(k);
      pruned += 1;
    }
  }
  return pruned;
}

function registerPendingMempoolTx({
  txHash,
  cleanPayload,
  pair = null,
  actionsOverride = null,
  skipSignatureCheck = false,
  verifiedUnconfirmed = undefined,
}) {
  pruneExpiredMempoolTxs();
  const key = (txHash && String(txHash).trim().toUpperCase()) || `MEM_${Date.now()}_${Math.random().toString(16).slice(2, 10)}`;

  // F-03: Never allow overwriting an existing live mempool entry with the same txHash
  if (mempoolTxMap.has(key)) {
    return { registered: false, duplicate: true, actionsCount: 0, actions: [] };
  }

  // F-03: Verify Ed25519 signature when registering from raw binary payload (unless internal test override)
  if (!Array.isArray(actionsOverride) && !skipSignatureCheck) {
    if (!verifyCatapultPayloadOuterSignature(cleanPayload, config.GENERATION_HASH)) {
      return { registered: false, invalidSignature: true, actionsCount: 0, actions: [] };
    }
  }

  const actions = Array.isArray(actionsOverride) ? actionsOverride : decodeSignedExchangePayload(cleanPayload, key);
  if (actions.length === 0) return { registered: false, actionsCount: 0, actions: [] };

  // Per-signer DoS cap: prevent a single pubkey from flooding mempoolTxMap
  const payloadSignerKey =
    cleanPayload && cleanPayload.length >= 200 ? normalizePubKey(cleanPayload.slice(136, 200)) : null;
  const signerKey =
    payloadSignerKey ||
    (Array.isArray(actionsOverride) && actions[0] ? (actions[0].takerPublicKey || actions[0].ownerPublicKey) : null) ||
    null;
  if (!Array.isArray(actionsOverride) && !skipSignatureCheck && !signerKey) {
    return { registered: false, invalidSigner: true, actionsCount: 0, actions: [] };
  }
  if (signerKey) {
    let signerEntries = 0;
    for (const existing of mempoolTxMap.values()) {
      if (existing.signerPublicKey === signerKey) signerEntries += 1;
    }
    if (signerEntries >= MAX_MEMPOOL_TXS_PER_SIGNER) {
      return { registered: false, rateLimited: true, actionsCount: 0, actions: [] };
    }
  }

  // Hunt #7 L-1: Default verifiedUnconfirmed strictly to false (even when actionsOverride is passed!).
  const isVerifiedUnconfirmed = Boolean(verifiedUnconfirmed);

  // Hunt #7 M-2: Evict oldest UNVERIFIED entry first when at capacity; NEVER let an unverified
  // junk flood evict legitimate node-verified in-flight reservations!
  if (mempoolTxMap.size >= MAX_MEMPOOL_ENTRIES) {
    let evictKey = null;
    for (const [k, v] of mempoolTxMap.entries()) {
      if (!v.verifiedUnconfirmed) {
        evictKey = k;
        break;
      }
    }
    if (evictKey) {
      mempoolTxMap.delete(evictKey);
    } else if (!isVerifiedUnconfirmed) {
      return { registered: false, poolFull: true, actionsCount: 0, actions: [] };
    } else {
      const oldestKey = mempoolTxMap.keys().next().value;
      if (oldestKey) mempoolTxMap.delete(oldestKey);
    }
  }
  const now = Date.now();
  mempoolTxMap.set(key, {
    txHash: key,
    signerPublicKey: signerKey,
    pair: pair ? sanitizePair(pair) : null,
    createdAtMs: now,
    expiresAtMs: now + MEMPOOL_TX_TTL_MS,
    verifiedUnconfirmed: isVerifiedUnconfirmed,
    actions,
  });
  return { registered: true, txHash: key, actionsCount: actions.length, actions };
}

function clearPendingMempoolTx(txHash) {
  if (!txHash) return false;
  return mempoolTxMap.delete(String(txHash).trim().toUpperCase());
}

function clearAllMempoolTxs() {
  mempoolTxMap.clear();
}

/**
 * Pure Mempool Overlay Transformer:
 * Applies active in-flight mempool REMOVE, RESERVE (anti-collision), and optimistic ADD actions
 * on top of a confirmed Sirius L1 depth snapshot.
 */
function applyMempoolOverlayToDepth(confirmedDepth, pairCfg, nowMs = Date.now()) {
  pruneExpiredMempoolTxs(nowMs);
  if (!confirmedDepth || mempoolTxMap.size === 0) {
    return {
      ...confirmedDepth,
      mempool_pending_txs: 0,
      mempool_reserved_offers: 0,
    };
  }

  const cloneOffer = (o) => ({ ...o });
  let bids = (confirmedDepth.raw_bids || []).map(cloneOffer);
  let asks = (confirmedDepth.raw_asks || []).map(cloneOffer);

  const orderedEntries = Array.from(mempoolTxMap.values()).sort((a, b) => a.createdAtMs - b.createdAtMs);
  let appliedTxCount = 0;
  let reservedOffersCount = 0;

  for (const entry of orderedEntries) {
    let touchedMarket = false;
    for (const act of entry.actions) {
      if (act.mosaicId !== pairCfg.quoteMosaicId) continue;
      touchedMarket = true;

      if (act.kind === 'REMOVE') {
        // Hunt #5 H-1: Only allow self-cancel REMOVE overlays where the tx signer IS the offer owner!
        if (entry.signerPublicKey && act.ownerPublicKey !== entry.signerPublicKey) continue;
        if (act.catapultType === EXCHANGE_OFFER_TYPE.SELL_OFFER) {
          bids = bids.filter((o) => o.owner !== act.ownerPublicKey);
        } else {
          asks = asks.filter((o) => o.owner !== act.ownerPublicKey);
        }
      } else if (act.kind === 'RESERVE') {
        // Hunt #5 H-1: Never allow unverified/unfunded announce payloads to subtract another maker's liquidity!
        // RESERVE overlays apply ONLY once the Sirius node confirms the tx is in /transactionStatus (unconfirmed).
        if (!entry.verifiedUnconfirmed) continue;
        const list = act.catapultType === EXCHANGE_OFFER_TYPE.SELL_OFFER ? bids : asks;
        const target = list.find((o) => !o.pending && o.owner === act.ownerPublicKey);
        if (target) {
          const curAmt = BigInt(target.amountAtomic);
          const resAmt = BigInt(act.mosaicAmountAtomic);
          const nextAmt = curAmt > resAmt ? curAmt - resAmt : 0n;
          reservedOffersCount += 1;
          metrics.totalCollisionsAvoided += 1;

          if (nextAmt <= 0n) {
            const idx = list.indexOf(target);
            if (idx >= 0) list.splice(idx, 1);
          } else {
            target.amountAtomic = nextAmt.toString();
            const costFn = act.catapultType === EXCHANGE_OFFER_TYPE.SELL_OFFER ? computeSellOfferCost : computeBuyOfferCost;
            const nextXpx = costFn(BigInt(target.initialCostAtomic), BigInt(target.initialAmountAtomic), nextAmt);
            if (nextXpx <= 0n) {
              const idx = list.indexOf(target);
              if (idx >= 0) list.splice(idx, 1);
            } else {
              target.remainingXpxAtomic = nextXpx.toString();
              target.remainingXpxFloat = Number(nextXpx) / Math.pow(10, pairCfg.baseDecimals);
              target.remainingQuoteFloat = Number(nextAmt) / Math.pow(10, pairCfg.quoteDecimals);
              // F-09: Keep residualCostAtomic in sync after partial mempool reservation!
              if (target.residualCostAtomic !== null && target.residualCostAtomic !== undefined) {
                const curRes = BigInt(target.residualCostAtomic);
                const subCost = BigInt(act.costXpxAtomic || '0');
                const nextRes = curRes > subCost ? curRes - subCost : 0n;
                target.residualCostAtomic = nextRes.toString();
              }
              target.mempoolReserved = true;
            }
          }
        }
      } else if (act.kind === 'ADD') {
        // Hunt #7 M-1: Gate optimistic ADD overlays on verifiedUnconfirmed just like RESERVE so
        // unfunded/unmined zero-cost announces cannot paint phantom depth onto the public book!
        if (!entry.verifiedUnconfirmed) continue;
        const fakeDto = {
          owner: act.ownerPublicKey,
          amount: act.mosaicAmountAtomic,
          initialAmount: act.mosaicAmountAtomic,
          initialCost: act.costXpxAtomic,
          deadline: (confirmedDepth.block_height || 0) + (act.durationBlocks || DEFAULT_OFFER_DURATION_BLOCKS),
        };
        const norm = normalizeRawL1Offer(fakeDto, act.catapultType, pairCfg, 0);
        if (norm) {
          norm.pending = true;
          norm.txHash = act.txHash || entry.txHash;
          norm.blocksRemaining = act.durationBlocks || DEFAULT_OFFER_DURATION_BLOCKS;
          if (act.catapultType === EXCHANGE_OFFER_TYPE.SELL_OFFER) {
            bids = bids.filter((o) => !(o.owner === norm.owner && o.pending));
            bids.push(norm);
          } else {
            asks = asks.filter((o) => !(o.owner === norm.owner && o.pending));
            asks.push(norm);
          }
        }
      }
    }
    if (touchedMarket) appliedTxCount += 1;
  }

  if (appliedTxCount === 0) {
    return {
      ...confirmedDepth,
      mempool_pending_txs: 0,
      mempool_reserved_offers: 0,
    };
  }

  metrics.totalOptimisticOverlaysApplied += 1;
  const rebuilt = aggregateOffersToDepth(bids, asks, pairCfg, confirmedDepth.block_height || 0);
  return {
    ...rebuilt,
    mempool_pending_txs: appliedTxCount,
    mempool_reserved_offers: reservedOffersCount,
  };
}

async function fetchBlockTimestampMs(height) {
  const h = Number(height);
  if (!Number.isFinite(h) || h <= 0) return null;
  if (blockTimestampCache.has(h)) return blockTimestampCache.get(h);
  if (blockTimestampInFlight.has(h)) return blockTimestampInFlight.get(h);

  const req = (async () => {
    try {
      const blk = await l1Client.withNodeFailover(async (_, nodeUrl) => {
        return await l1Client.fetchJson(`${nodeUrl}/block/${h}`, 4000);
      });
      const rawTs = u64DtoToBigInt(blk && blk.block && blk.block.timestamp);
      if (!(rawTs > 0n)) return null;
      const unixMs = NEMESIS_EPOCH_MS + Number(rawTs);
      if (blockTimestampCache.size >= BLOCK_TS_CACHE_MAX) {
        const firstKey = blockTimestampCache.keys().next().value;
        blockTimestampCache.delete(firstKey);
      }
      blockTimestampCache.set(h, unixMs);
      return unixMs;
    } catch (_) {
      return null;
    } finally {
      blockTimestampInFlight.delete(h);
    }
  })();

  blockTimestampInFlight.set(h, req);
  return req;
}

/**
 * Fetch immutable on-chain timestamps for ALL uncached block heights in bounded parallel batches.
 */
async function ensureBlockTimestampsLoaded(heights, batchSize = 10) {
  const uncached = Array.from(
    new Set((heights || []).map((h) => Number(h)).filter((h) => Number.isFinite(h) && h > 0 && !blockTimestampCache.has(h)))
  );
  for (let i = 0; i < uncached.length; i += batchSize) {
    const slice = uncached.slice(i, i + batchSize);
    await Promise.allSettled(slice.map((h) => fetchBlockTimestampMs(h)));
  }
}

/**
 * Resolve a deterministic historical timestamp for a confirmed block height.
 * Never fabricates Date.now() — uses exact cached block header timestamp, or deterministically
 * interpolates from the nearest known cached block header if a single RPC call transiently failed.
 */
function resolveImmutableBlockTimestampMs(height) {
  const h = Number(height);
  if (!Number.isFinite(h) || h <= 0) return null;
  if (blockTimestampCache.has(h)) return blockTimestampCache.get(h);

  let nearestHeight = null;
  let nearestTs = null;
  let minDiff = Infinity;
  for (const [cachedH, cachedTs] of blockTimestampCache.entries()) {
    const diff = Math.abs(cachedH - h);
    if (diff < minDiff) {
      minDiff = diff;
      nearestHeight = cachedH;
      nearestTs = cachedTs;
    }
  }
  if (nearestHeight !== null && nearestTs !== null) {
    const est = nearestTs + (h - nearestHeight) * DEFAULT_BLOCK_TIME_MS;
    return est > NEMESIS_EPOCH_MS ? est : null;
  }
  return null;
}

/**
 * Fetch live Native L1 Exchange depth for a pair from Sirius L1 (/exchange/sell & /exchange/buy)
 * and overlay active mempool reservations / optimistic adds / removes.
 */
async function getL1MarketDepth(rawPair, { forceRefresh = false, includeMempoolOverlay = true } = {}) {
  const pairCfg = getPairConfig(rawPair);
  if (pairCfg.is2Hop) {
    const [usdtDepth, bnbDepth] = await Promise.all([
      getL1MarketDepth('xpx_usdt', { forceRefresh, includeMempoolOverlay }),
      getL1MarketDepth('xpx_bnb', { forceRefresh, includeMempoolOverlay }),
    ]);
    return buildSynthetic2HopDepth(usdtDepth, bnbDepth);
  }
  const cached = depthCache.get(pairCfg.market);
  if (!forceRefresh && cached && Date.now() - cached.ts < DEPTH_CACHE_TTL_MS) {
    return includeMempoolOverlay ? applyMempoolOverlayToDepth(cached.data, pairCfg) : cached.data;
  }
  if (!forceRefresh && depthInFlight.has(pairCfg.market)) {
    const confirmed = await depthInFlight.get(pairCfg.market);
    return includeMempoolOverlay ? applyMempoolOverlayToDepth(confirmed, pairCfg) : confirmed;
  }

  const reqSeq = (depthSeqCounter.get(pairCfg.market) || 0) + 1;
  depthSeqCounter.set(pairCfg.market, reqSeq);

  const p = (async () => {
    try {
      const result = await l1Client.withNodeFailover(async (_, nodeUrl) => {
        const [heightRes, sellRes, buyRes] = await Promise.all([
          l1Client.fetchJson(`${nodeUrl}/chain/height`, 4000),
          l1Client.fetchJson(`${nodeUrl}/exchange/sell/${pairCfg.quoteMosaicId}`, 5000).catch((e) => {
            if (e && e.status === 404) return [];
            throw e;
          }),
          l1Client.fetchJson(`${nodeUrl}/exchange/buy/${pairCfg.quoteMosaicId}`, 5000).catch((e) => {
            if (e && e.status === 404) return [];
            throw e;
          }),
        ]);
        const currentHeight = Number(u64DtoToBigInt(heightRes && heightRes.height));
        const rawSellDtos = Array.isArray(sellRes) ? sellRes : [];
        const rawBuyDtos = Array.isArray(buyRes) ? buyRes : [];
        return { currentHeight, rawSellDtos, rawBuyDtos };
      });

      const rawBids = result.rawSellDtos
        .map((dto) => normalizeRawL1Offer(dto, EXCHANGE_OFFER_TYPE.SELL_OFFER, pairCfg, result.currentHeight))
        .filter(Boolean);
      const rawAsks = result.rawBuyDtos
        .map((dto) => normalizeRawL1Offer(dto, EXCHANGE_OFFER_TYPE.BUY_OFFER, pairCfg, result.currentHeight))
        .filter(Boolean);

      const snapshot = aggregateOffersToDepth(rawBids, rawAsks, pairCfg, result.currentHeight);
      const committedSeq = depthCommittedSeq.get(pairCfg.market) || 0;
      if (reqSeq >= committedSeq) {
        depthCommittedSeq.set(pairCfg.market, reqSeq);
        depthCache.set(pairCfg.market, { ts: Date.now(), data: snapshot });
        return snapshot;
      }
      const newer = depthCache.get(pairCfg.market);
      return (newer && newer.data) || snapshot;
    } catch (err) {
      const latestCached = depthCache.get(pairCfg.market);
      if (latestCached && latestCached.data) return latestCached.data;
      return aggregateOffersToDepth([], [], pairCfg, 0);
    } finally {
      if (depthInFlight.get(pairCfg.market) === p) {
        depthInFlight.delete(pairCfg.market);
      }
    }
  })();

  depthInFlight.set(pairCfg.market, p);
  const confirmed = await p;
  return includeMempoolOverlay ? applyMempoolOverlayToDepth(confirmed, pairCfg) : confirmed;
}

/**
 * Fetch an account's active on-chain L1 Exchange offers (/account/{accountId}/exchange)
 */
async function getAccountL1Offers(accountIdRaw, pairFilter = null) {
  const accountId = normalizeAccountId(accountIdRaw);
  if (!accountId) {
    throw new Error('Invalid Sirius address or 64-hex publicKey');
  }

  const { currentHeight, exchangeData } = await l1Client.withNodeFailover(async (_, nodeUrl) => {
    const [heightRes, exRes] = await Promise.all([
      l1Client.fetchJson(`${nodeUrl}/chain/height`, 4000),
      l1Client.fetchJson(`${nodeUrl}/account/${accountId}/exchange`, 5000).catch((e) => {
        if (e && e.status === 404) return { exchange: { buyOffers: [], sellOffers: [] } };
        throw e;
      }),
    ]);
    return {
      currentHeight: Number(u64DtoToBigInt(heightRes && heightRes.height)),
      exchangeData: (exRes && exRes.exchange) || { buyOffers: [], sellOffers: [] },
    };
  });

  const requestedPairCfg = pairFilter ? getPairConfig(pairFilter) : null;
  const targetPairs = requestedPairCfg && !requestedPairCfg.is2Hop
    ? [requestedPairCfg]
    : Object.values(SUPPORTED_PAIRS).filter((p) => !p.is2Hop);
  const byQuoteHex = new Map(targetPairs.map((p) => [p.quoteMosaicId, p]));
  const ownerPub = normalizePubKey(exchangeData.owner) || (accountId.length === 64 ? accountId : '');

  const offers = [];
  const parseList = (list, catapultType) => {
    for (const dto of Array.isArray(list) ? list : []) {
      const mHex = u64DtoToHex(dto.mosaicId);
      const pairCfg = byQuoteHex.get(mHex);
      if (!pairCfg) continue;
      const norm = normalizeRawL1Offer(
        { ...dto, owner: dto.owner || ownerPub },
        catapultType,
        pairCfg,
        currentHeight
      );
      if (norm) {
        offers.push({
          ...norm,
          pair: pairCfg.market,
          symbol: pairCfg.symbol,
          filledPct: Number(
            (
              ((Number(norm.initialAmountAtomic) - Number(norm.amountAtomic)) /
                Math.max(1, Number(norm.initialAmountAtomic))) *
              100
            ).toFixed(2)
          ),
          estimatedSecondsRemaining: norm.blocksRemaining !== null ? norm.blocksRemaining * 15 : null,
        });
      }
    }
  };

  parseList(exchangeData.sellOffers, EXCHANGE_OFFER_TYPE.SELL_OFFER);
  parseList(exchangeData.buyOffers, EXCHANGE_OFFER_TYPE.BUY_OFFER);

  return {
    ok: true,
    accountId,
    ownerPublicKey: ownerPub || null,
    blockHeight: currentHeight,
    offers,
    hasActiveBuyByPair: Object.fromEntries(
      targetPairs.map((p) => [p.market, offers.some((o) => o.pair === p.market && o.dexSide === 'BUY')])
    ),
    hasActiveSellByPair: Object.fromEntries(
      targetPairs.map((p) => [p.market, offers.some((o) => o.pair === p.market && o.dexSide === 'SELL')])
    ),
  };
}

/**
 * Fetch confirmed on-chain ExchangeOffer transactions (type 16989, including embedded inside AggregateComplete)
 * and convert matching legs into canonical trade history for the requested pair.
 */
async function getL1RecentTrades(rawPair, { limit = 100, forceRefresh = false } = {}) {
  const pairCfg = getPairConfig(rawPair);
  const safeLimit = Math.min(200, Math.max(1, Number(limit) || 100));
  if (pairCfg.is2Hop) {
    // Reconstruct confirmed 2-hop BNB/USDT trades from aggregate hashes containing BOTH USDT and BNB ExchangeOffers
    const [usdtTrades, bnbTrades] = await Promise.all([
      getL1RecentTrades('xpx_usdt', { limit: 200, forceRefresh }),
      getL1RecentTrades('xpx_bnb', { limit: 200, forceRefresh }),
    ]);
    const usdtByHash = new Map();
    for (const t of usdtTrades) {
      if (!t.txHash) continue;
      const arr = usdtByHash.get(t.txHash) || [];
      arr.push(t);
      usdtByHash.set(t.txHash, arr);
    }
    const bnbByHash = new Map();
    for (const t of bnbTrades) {
      if (!t.txHash) continue;
      const arr = bnbByHash.get(t.txHash) || [];
      arr.push(t);
      bnbByHash.set(t.txHash, arr);
    }
    const syntheticTrades = [];
    for (const [txHash, uLegs] of usdtByHash.entries()) {
      const bLegs = bnbByHash.get(txHash);
      if (!bLegs || bLegs.length === 0) continue;
      let usdtAtomicBi = 0n;
      for (const x of uLegs) {
        const raw = x.quoteAmountAtomic !== undefined ? String(x.quoteAmountAtomic) : String(Math.round(Number(x.quoteAmount || 0) * 1e6));
        if (/^\d+$/.test(raw)) usdtAtomicBi += BigInt(raw);
      }
      let bnbAtomicBi = 0n;
      for (const x of bLegs) {
        const raw = x.quoteAmountAtomic !== undefined ? String(x.quoteAmountAtomic) : String(Math.round(Number(x.quoteAmount || 0) * 1e6));
        if (/^\d+$/.test(raw)) bnbAtomicBi += BigInt(raw);
      }
      if (usdtAtomicBi <= 0n || bnbAtomicBi <= 0n) continue;
      const totalUsdt = Number(usdtAtomicBi) / 1e6;
      const totalBnb = Number(bnbAtomicBi) / 1e6;
      const price = totalUsdt / totalBnb;
      if (!Number.isFinite(price) || !(price > 0)) continue;
      // If taker bought XPX with USDT on leg 1 (uLegs[0].side === 'BUY'), then taker BOUGHT BNB with USDT!
      const rawLegSide = String(uLegs[0].side || '').toUpperCase();
      if (rawLegSide !== 'BUY' && rawLegSide !== 'SELL') continue;
      const side = rawLegSide;
      const tsMs = uLegs[0].timestamp || bLegs[0].timestamp || null;
      const bnbAtomic = Number(bnbAtomicBi);
      const usdtAtomic = Number(usdtAtomicBi);
      syntheticTrades.push({
        id: `${txHash}_2hop`,
        maker_order_id: `${txHash.slice(0, 12)}_2hop`,
        txHash,
        blockHeight: uLegs[0].blockHeight || bLegs[0].blockHeight || 0,
        pair: 'bnb_usdt',
        symbol: 'BNB/USDT',
        side,
        taker_side: side === 'BUY' ? 'Buy' : 'Sell',
        price,
        price_tick: Math.round(price * PRICE_TICK_SCALE),
        baseAmount: totalBnb,
        quoteAmount: totalUsdt,
        base_amount: bnbAtomic,
        quote_amount: usdtAtomic,
        baseAmountAtomic: bnbAtomicBi.toString(),
        quoteAmountAtomic: usdtAtomicBi.toString(),
        makerPublicKey: bLegs[0].makerPublicKey || '',
        takerPublicKey: uLegs[0].takerPublicKey || '',
        maker_pubkey: bLegs[0].makerPublicKey || '',
        taker_pubkey: uLegs[0].takerPublicKey || '',
        timestamp: tsMs,
        time: tsMs ? new Date(tsMs).toISOString() : '',
        source: 'native_l1_2hop_exchange',
      });
    }
    syntheticTrades.sort((a, b) => (b.blockHeight - a.blockHeight) || ((b.timestamp || 0) - (a.timestamp || 0)));
    return syntheticTrades.slice(0, safeLimit);
  }
  const cached = tradesCache.get(pairCfg.market);
  if (!forceRefresh && cached && Date.now() - cached.ts < TRADES_CACHE_TTL_MS) {
    return cached.trades.slice(0, safeLimit);
  }
  if (!forceRefresh && tradesInFlight.has(pairCfg.market)) {
    const all = await tradesInFlight.get(pairCfg.market);
    return all.slice(0, safeLimit);
  }

  const reqSeq = (tradesSeqCounter.get(pairCfg.market) || 0) + 1;
  tradesSeqCounter.set(pairCfg.market, reqSeq);

  const p = (async () => {
    try {
      // rc-16.6 (RC165-M-01): Require strict verified-fresh Sirius endpoints and ALWAYS attach a bounded
      // `&fromHeight=` lower bound — NEVER fall back to generic unverified failover or unbounded scans!
      const lookbackBlocks = Math.max(1000, Number(process.env.L1_TRADES_LOOKBACK_BLOCKS) || 100_000);
      if (typeof l1Client.selectBestSiriusNode !== 'function' || typeof l1Client.resolveVerifiedSiriusNodes !== 'function') {
        const err = new Error('Sirius node freshness selector unavailable for L1 trades');
        err.degraded = true;
        err.reason = 'SELECTOR_UNAVAILABLE';
        throw err;
      }
      const sel = await l1Client.selectBestSiriusNode({ requireFresh: true });
      const verified = l1Client.resolveVerifiedSiriusNodes(sel);
      if (!verified.ok || verified.urls.length === 0 || !Number.isFinite(verified.maxHeight) || verified.maxHeight <= 0) {
        metrics.tradesDegraded = true;
        metrics.tradesDegradedReason = verified.reason || 'SIRIUS_NODE_FRESHNESS_UNVERIFIED';
        const err = new Error(`Sirius node freshness unverified for bounded L1 trades (${metrics.tradesDegradedReason})`);
        err.degraded = true;
        err.reason = metrics.tradesDegradedReason;
        throw err;
      }
      const fromHeight = Math.max(1, Math.floor(verified.maxHeight - lookbackBlocks));
      let resp = null;
      let lastErr = null;
      for (const nodeUrl of verified.urls) {
        try {
          resp = await l1Client.fetchJson(
            `${nodeUrl}/transactions/confirmed?type[]=16989&embedded=true&pageSize=50&order=desc&fromHeight=${fromHeight}`,
            8000
          );
          break;
        } catch (err) {
          lastErr = err;
        }
      }
      if (!resp) {
        metrics.tradesDegraded = true;
        metrics.tradesDegradedReason = 'VERIFIED_NODES_TRADES_QUERY_FAILED';
        const err = new Error(
          `All verified Sirius nodes failed bounded L1 trades query: ${lastErr && lastErr.message ? lastErr.message : 'unknown'}`
        );
        err.degraded = true;
        err.reason = 'VERIFIED_NODES_TRADES_QUERY_FAILED';
        throw err;
      }
      metrics.tradesDegraded = false;
      metrics.tradesDegradedReason = null;

      const txRows = Array.isArray(resp && resp.data) ? resp.data : [];
      const parsed = [];
      const baseScale = Math.pow(10, pairCfg.baseDecimals);
      const quoteScale = Math.pow(10, pairCfg.quoteDecimals);

      // Fetch immutable on-chain block timestamps for ALL unique heights in txRows (batched; never falls back to Date.now())
      const uniqueHeights = Array.from(
        new Set(txRows.map((r) => Number(u64DtoToBigInt(r && r.meta && r.meta.height))).filter((h) => h > 0))
      );
      await ensureBlockTimestampsLoaded(uniqueHeights, 10);

      for (const row of txRows) {
        const meta = row.meta || {};
        const tx = row.transaction || {};
        const height = Number(u64DtoToBigInt(meta.height));
        const txHash = String(meta.hash || meta.aggregateHash || '').toUpperCase();
        const taker = normalizePubKey(tx.signer) || '';
        const tsMs = resolveImmutableBlockTimestampMs(height);
        const offers = Array.isArray(tx.offers) ? tx.offers : [];

        for (let idx = 0; idx < offers.length; idx++) {
          const o = offers[idx];
          const mHex = u64DtoToHex(o.mosaicId);
          if (mHex !== pairCfg.quoteMosaicId) continue;

          const quoteAtomic = u64DtoToBigInt(o.mosaicAmount);
          const baseAtomic = u64DtoToBigInt(o.cost);
          if (quoteAtomic <= 0n || baseAtomic <= 0n) continue;

          const baseAmount = Number(baseAtomic) / baseScale;
          const quoteAmount = Number(quoteAtomic) / quoteScale;
          const price = quoteAmount / baseAmount;
          // If Catapult offer type == 0 (Maker SELL_OFFER = Bid on XPX), Taker SOLD XPX
          // If Catapult offer type == 1 (Maker BUY_OFFER = Ask on XPX), Taker BOUGHT XPX
          const takerSide = Number(o.type) === EXCHANGE_OFFER_TYPE.BUY_OFFER ? 'BUY' : 'SELL';

          parsed.push({
            id: `${txHash}_${idx}`,
            maker_order_id: `${txHash.slice(0, 12)}_${idx}`,
            txHash,
            blockHeight: height,
            pair: pairCfg.market,
            symbol: pairCfg.symbol,
            side: takerSide,
            taker_side: takerSide === 'BUY' ? 'Buy' : 'Sell',
            price,
            price_tick: Math.round(price * (Number(pairCfg.priceTickScale) > 0 ? Number(pairCfg.priceTickScale) : PRICE_TICK_SCALE)),
            baseAmount,
            quoteAmount,
            base_amount: Number(baseAtomic),
            quote_amount: Number(quoteAtomic),
            baseAmountAtomic: baseAtomic.toString(),
            quoteAmountAtomic: quoteAtomic.toString(),
            makerPublicKey: normalizePubKey(o.owner) || '',
            takerPublicKey: taker,
            maker_pubkey: normalizePubKey(o.owner) || '',
            taker_pubkey: taker,
            timestamp: tsMs,
            time: tsMs ? new Date(tsMs).toISOString() : '',
            source: 'native_l1_exchange',
          });
        }
      }

      parsed.sort((a, b) => (b.blockHeight - a.blockHeight) || ((b.timestamp || 0) - (a.timestamp || 0)));
      const committedSeq = tradesCommittedSeq.get(pairCfg.market) || 0;
      if (reqSeq >= committedSeq) {
        tradesCommittedSeq.set(pairCfg.market, reqSeq);
        tradesCache.set(pairCfg.market, { ts: Date.now(), trades: parsed });
        return parsed;
      }
      const newer = tradesCache.get(pairCfg.market);
      return (newer && newer.trades) || parsed;
    } catch (err) {
      // rc-16.6 (RC165-M-01): Preserve explicit degraded errors when freshness cannot be verified
      // instead of silently swallowing them as an empty [] trade list!
      if (err && err.degraded) {
        throw err;
      }
      const latestCached = tradesCache.get(pairCfg.market);
      return (latestCached && latestCached.trades) || [];
    } finally {
      if (tradesInFlight.get(pairCfg.market) === p) {
        tradesInFlight.delete(pairCfg.market);
      }
    }
  })();

  tradesInFlight.set(pairCfg.market, p);
  const all = await p;
  return all.slice(0, safeLimit);
}

/**
 * High-level Smart Quote endpoint helper: fetches live depth + optional account offer conflict check
 * and returns complete non-custodial sweep plan + unsigned SDK transaction descriptors.
 */
async function buildOrderQuote(params = {}) {
  const pairCfg = getPairConfig(params.pair || params.market || params.symbol);
  const side = String(params.side || '').trim().toUpperCase();
  const orderType = String(params.orderType || 'LIMIT').trim().toUpperCase();

  // Accept either atomic string/BigInt OR human float baseAmount (XPX)
  let baseAmountAtomic = 0n;
  if (params.baseAmountAtomic !== undefined && params.baseAmountAtomic !== null && String(params.baseAmountAtomic).trim() !== '') {
    if (!/^\d+$/.test(String(params.baseAmountAtomic).trim())) {
      throw new Error('baseAmountAtomic must be a positive integer string');
    }
    baseAmountAtomic = BigInt(String(params.baseAmountAtomic).trim());
    if (baseAmountAtomic <= 0n) {
      throw new Error('baseAmountAtomic must be positive');
    }
    // Hunt #10 M-2 + Hunt #11 M-1: Reject sub-1 XPX AND fractional XPX inputs on direct XPX pairs
    // (never silently round 0.1 -> 1.0 XPX = 10x or 1.1 -> 2.0 XPX!), and enforce minBaseAtomic on bnb_usdt!
    if (!pairCfg.is2Hop && pairCfg.baseSymbol === 'XPX') {
      if (baseAmountAtomic < ONE_XPX_ATOMIC) {
        throw new Error('Minimum order size on XPX pairs is 1 XPX (1000000 atomic units)');
      }
      if (baseAmountAtomic % ONE_XPX_ATOMIC !== 0n) {
        throw new Error('Direct XPX pairs require whole integer XPX amounts (multiples of 1000000 atomic units)');
      }
    } else if (pairCfg.minBaseAtomic && baseAmountAtomic < BigInt(pairCfg.minBaseAtomic)) {
      throw new Error(`Minimum order size on ${pairCfg.symbol} is ${Number(pairCfg.minBaseAtomic) / Math.pow(10, pairCfg.baseDecimals)} ${pairCfg.baseSymbol}`);
    }
  } else {
    const f = Number(params.baseAmount ?? params.amount);
    if (!(f > 0) || !Number.isFinite(f)) {
      throw new Error('baseAmount must be a positive number');
    }
    // Enforce whole integer XPX >= 1 on direct XPX pairs (never floor-up 0.1 -> 1.0 XPX!); enforce minBaseAtomic on bnb_usdt
    if (!pairCfg.is2Hop && pairCfg.baseSymbol === 'XPX') {
      if (f < 1) {
        throw new Error('Minimum order size on XPX pairs is 1 whole XPX');
      }
      if (Math.abs(f - Math.round(f)) > 1e-9) {
        throw new Error('Direct XPX pairs require whole integer XPX amounts');
      }
      baseAmountAtomic = BigInt(Math.round(f)) * ONE_XPX_ATOMIC;
    } else {
      baseAmountAtomic = BigInt(Math.round(f * Math.pow(10, pairCfg.baseDecimals)));
      if (pairCfg.minBaseAtomic && baseAmountAtomic < BigInt(pairCfg.minBaseAtomic)) {
        throw new Error(`Minimum order size on ${pairCfg.symbol} is ${Number(pairCfg.minBaseAtomic) / Math.pow(10, pairCfg.baseDecimals)} ${pairCfg.baseSymbol}`);
      }
    }
  }

  const limitPriceFloat =
    params.limitPrice !== undefined && params.limitPrice !== null && String(params.limitPrice).trim() !== ''
      ? Number(params.limitPrice)
      : (params.price !== undefined && params.price !== null && String(params.price).trim() !== '' ? Number(params.price) : null);

  const takerPublicKey = normalizePubKey(params.takerPublicKey || params.publicKey);
  // Use mempool-overlaid depth (fresh cache if WS is warm, or force refresh if stale)
  const useMempoolOverlay = params.useMempoolOverlay !== false;
  const uiFeeBps = params.uiFeeBps !== undefined
    ? Number(params.uiFeeBps)
    : Number(process.env.L1_EXCHANGE_UI_FEE_BPS || 0);

  // 2-Hop Atomic BNB/USDT Routing (USDT <-> XPX <-> BNB in 1 signature & 1 block!)
  if (pairCfg.is2Hop) {
    const [xpxUsdtDepth, xpxBnbDepth] = await Promise.all([
      getL1MarketDepth('xpx_usdt', {
        forceRefresh: !metrics.wsConnected || params.forceRefresh === true,
        includeMempoolOverlay: useMempoolOverlay,
      }),
      getL1MarketDepth('xpx_bnb', {
        forceRefresh: !metrics.wsConnected || params.forceRefresh === true,
        includeMempoolOverlay: useMempoolOverlay,
      }),
    ]);
    const twoHopPlan = compute2HopSweepPlan({
      xpxUsdtDepth,
      xpxBnbDepth,
      side,
      orderType,
      baseAmountAtomic,
      limitPriceFloat,
      takerPublicKey,
      maxSlippagePct: params.maxSlippagePct,
      uiFeeBps,
      feeCollectorAddress: config.FEE_COLLECTOR_ADDRESS || null,
    });
    if (twoHopPlan && twoHopPlan.ok) {
      metrics.total2HopSwapsQuoted = (metrics.total2HopSwapsQuoted || 0) + 1;
    }
    return twoHopPlan;
  }

  const depthSnapshot = await getL1MarketDepth(pairCfg.market, {
    forceRefresh: !metrics.wsConnected || params.forceRefresh === true,
    includeMempoolOverlay: useMempoolOverlay,
  });

  // Check if taker already has an active offer on the same (pair, side) when posting a resting remainder
  let takerHasExistingOfferOnSide = false;
  let existingOfferOnSide = null;
  if (takerPublicKey && (orderType === 'LIMIT' || orderType === 'POST_ONLY')) {
    try {
      const acctOffers = await getAccountL1Offers(takerPublicKey, pairCfg.market);
      const match = acctOffers.offers.find((o) => o.pair === pairCfg.market && o.dexSide === side);
      if (match) {
        takerHasExistingOfferOnSide = true;
        existingOfferOnSide = match;
      }
    } catch (_) {}
  }

  const replaceExisting = Boolean(params.replaceExisting);

  const plan = computeSweepPlan({
    depthSnapshot,
    pairCfg,
    side,
    orderType,
    baseAmountAtomic,
    limitPriceFloat,
    takerPublicKey,
    durationBlocks: params.durationBlocks,
    maxSlippagePct: params.maxSlippagePct,
    takerHasExistingOfferOnSide,
    existingOfferOnSide,
    replaceExisting,
    uiFeeBps,
    feeCollectorAddress: config.FEE_COLLECTOR_ADDRESS || null,
  });

  if (plan && plan.summary && plan.summary.willReplaceExisting) {
    metrics.totalAtomicReplacesQuoted += 1;
  }
  return plan;
}

/**
 * Feature #2: Dedicated 1-Click Atomic Edit / Replace Plan builder.
 * Atomically bundles [RemoveExchangeOffer, (optional ExchangeOffer sweep), AddExchangeOffer]
 * inside ONE AggregateCompleteTransaction so modifying a limit order completes in 1 signature & 1 block!
 */
async function buildReplacePlan({
  accountId,
  pair,
  side,
  baseAmount,
  baseAmountAtomic,
  limitPrice,
  durationBlocks,
  orderType = 'LIMIT',
}) {
  const pairCfg = getPairConfig(pair);
  const normSide = String(side || '').trim().toUpperCase();
  if (normSide !== 'BUY' && normSide !== 'SELL') {
    throw new Error('Invalid side: expected BUY or SELL');
  }
  const acct = await getAccountL1Offers(accountId, pairCfg.market);
  const activeOffer = acct.offers.find((o) => o.pair === pairCfg.market && o.dexSide === normSide);
  if (!activeOffer) {
    return {
      ok: false,
      code: 'OFFER_NOT_FOUND',
      error: `No active L1 ${normSide} offer found on ${pairCfg.symbol} to replace.`,
    };
  }
  const pubKey = acct.ownerPublicKey || normalizePubKey(accountId);
  return buildOrderQuote({
    pair: pairCfg.market,
    side: normSide,
    orderType: orderType === 'POST_ONLY' ? 'POST_ONLY' : 'LIMIT',
    baseAmount,
    baseAmountAtomic,
    limitPrice,
    takerPublicKey: pubKey,
    durationBlocks,
    replaceExisting: true,
    forceRefresh: true,
  });
}

/**
 * Build a validated unsigned RemoveExchangeOffer plan for cancelling a user's active L1 offer.
 */
async function buildCancelPlan({ accountId, pair, side }) {
  const pairCfg = getPairConfig(pair);
  const normSide = String(side || '').trim().toUpperCase();
  if (normSide !== 'BUY' && normSide !== 'SELL') {
    throw new Error('Invalid side: expected BUY or SELL');
  }
  const acct = await getAccountL1Offers(accountId, pairCfg.market);
  const activeOffer = acct.offers.find((o) => o.pair === pairCfg.market && o.dexSide === normSide);
  if (!activeOffer) {
    return {
      ok: false,
      code: 'OFFER_NOT_FOUND',
      error: `No active L1 ${normSide} offer found on ${pairCfg.symbol} for this account.`,
    };
  }

  return {
    ok: true,
    pair: pairCfg.market,
    symbol: pairCfg.symbol,
    side: normSide,
    activeOffer,
    txPlan: {
      networkType: config.NETWORK_TYPE,
      generationHash: config.GENERATION_HASH,
      bundleType: 'REMOVE_EXCHANGE_OFFER',
      maxFeeAtomic: '250000',
      transactions: [
        {
          kind: 'REMOVE_EXCHANGE_OFFER',
          entityType: TX_TYPE.REMOVE_EXCHANGE_OFFER,
          version: 2,
          offers: [
            {
              mosaicId: pairCfg.quoteMosaicId,
              offerType: activeOffer.catapultType,
            },
          ],
        },
      ],
    },
  };
}

function dedupeNodesByHost(rawUrls, maxNodes = 3) {
  // Deduplicate by hostname so we broadcast to truly distinct Sirius nodes in parallel
  const byHost = new Map();
  for (const url of rawUrls || []) {
    try {
      const parsed = new URL(url);
      const host = parsed.hostname.toLowerCase();
      const existing = byHost.get(host);
      // Prefer HTTPS over HTTP for same host
      if (!existing || (parsed.protocol === 'https:' && !existing.startsWith('https:'))) {
        byHost.set(host, url.replace(/\/+$/, ''));
      }
    } catch (_) {}
  }
  return Array.from(byHost.values()).slice(0, maxNodes);
}

function getUniqueBroadcastNodes(maxNodes = 3) {
  const raw = [l1Client.getActiveNodeUrl(), config.NODE_URL, ...(config.FALLBACK_NODE_URLS || [])].filter(Boolean);
  return dedupeNodesByHost(raw, maxNodes);
}

/**
 * rc-16.5 (RC164-M-02): Height-aware broadcast & WS node selector with affirmative freshness check.
 * Excludes lagging/stale Sirius peers and, when `requireVerified: true`, returns [] on height-discovery
 * failure so Mainnet broadcasts and WebSocket feeds enter an explicit degraded state instead of
 * blindly targeting unverified/stale nodes.
 */
async function getFreshBroadcastNodes(maxNodes = 3, { requireVerified = false } = {}) {
  if (typeof l1Client.selectBestSiriusNode === 'function' && typeof l1Client.resolveVerifiedSiriusNodes === 'function') {
    try {
      const sel = await l1Client.selectBestSiriusNode({ requireFresh: true });
      const verified = l1Client.resolveVerifiedSiriusNodes(sel);
      if (verified.ok && verified.urls.length > 0) {
        const fresh = dedupeNodesByHost(verified.urls, maxNodes);
        if (fresh.length > 0) return fresh;
      }
    } catch (_) {}
  }
  if (requireVerified) return [];
  return getUniqueBroadcastNodes(maxNodes);
}

/**
 * Announce a client-signed Catapult L1 exchange transaction payload via MULTI-NODE PARALLEL BROADCAST
 * + immediate Optimistic Mempool Overlay registration (<200ms UI update & anti-collision reservation!).
 * NEVER touches private keys!
 */
async function announceSignedL1Payload({ payload, hash = null, pair = null }) {
  const cleanPayload = String(payload || '').trim().toUpperCase();
  if (!/^[0-9A-F]{120,65536}$/.test(cleanPayload) || cleanPayload.length % 2 !== 0) {
    throw new Error('Invalid signed Catapult transaction hex payload');
  }
  const suppliedHash = hash ? String(hash).trim().toUpperCase() : null;
  if (suppliedHash && !/^[0-9A-F]{64}$/.test(suppliedHash)) {
    throw new Error('Invalid transaction hash format');
  }

  // F-03: Cryptographically verify outer Ed25519 signature & derive canonical Catapult txHash server-side!
  if (!verifyCatapultPayloadOuterSignature(cleanPayload, config.GENERATION_HASH)) {
    throw new Error('Invalid Ed25519 signature on signed Catapult transaction payload');
  }
  const cleanHash = computeCanonicalCatapultTxHash(cleanPayload, config.GENERATION_HASH);
  if (suppliedHash && suppliedHash !== cleanHash) {
    throw new Error(`Transaction hash mismatch: supplied ${suppliedHash} does not match payload hash ${cleanHash}`);
  }

  const startMs = Date.now();
  const requireVerifiedBroadcast = Number(config.NETWORK_TYPE) === 184;
  const targetNodes = await getFreshBroadcastNodes(3, { requireVerified: requireVerifiedBroadcast });
  if (targetNodes.length === 0) {
    throw new Error('Sirius Mainnet node freshness unverified — refusing to broadcast transaction to unverified/lagging nodes');
  }
  const bodyJson = JSON.stringify({ payload: cleanPayload });

  const announceOne = async (nodeUrl) => {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 4500) : null;
    try {
      const res = await fetch(`${nodeUrl}/transactions`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: bodyJson,
        signal: controller ? controller.signal : undefined,
      });
      const text = await res.text();
      let parsedBody = text;
      try {
        parsedBody = JSON.parse(text);
      } catch (_) {}
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} on ${nodeUrl}: ${typeof parsedBody === 'string' ? parsedBody : JSON.stringify(parsedBody)}`);
      }
      return { status: res.status, body: parsedBody, nodeUrl, latencyMs: Date.now() - startMs };
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  // Race for fastest node acceptance while propagating to all parallel nodes for P2P resilience!
  const parallelPromises = targetNodes.map((u) => announceOne(u));
  let firstAccepted;
  try {
    firstAccepted = await Promise.any(parallelPromises);
  } catch (aggErr) {
    const msgs = (aggErr && Array.isArray(aggErr.errors) ? aggErr.errors : [aggErr])
      .map((e) => (e && e.message) || String(e))
      .join(' | ');
    throw new Error(`Sirius L1 parallel announce failed across ${targetNodes.length} node(s): ${msgs}`);
  }

  const broadcastLatencyMs = firstAccepted.latencyMs;
  metrics.totalBroadcasts += 1;
  metrics.lastBroadcastLatencyMs = broadcastLatencyMs;
  metrics.broadcastLatencySumMs += broadcastLatencyMs;

  // Count total nodes accepting in background without blocking the HTTP response
  Promise.allSettled(parallelPromises).then((results) => {
    const okCount = results.filter((r) => r.status === 'fulfilled').length;
    metrics.totalParallelNodesAccepted += okCount;
  });

  // Immediately decode signed Catapult binary & register Optimistic Mempool Overlay!
  // Hunt #5 H-1: verifiedUnconfirmed starts FALSE so unverified/unfunded payloads can NEVER poison
  // other makers' liquidity via RESERVE; promoted to true only after /transactionStatus reports unconfirmed.
  const overlayStartMs = Date.now();
  const reg = registerPendingMempoolTx({
    txHash: cleanHash,
    cleanPayload,
    pair,
    skipSignatureCheck: true,
    verifiedUnconfirmed: false,
  });
  const overlayLatencyMs = Date.now() - overlayStartMs;

  // F-03 + Hunt #5 H-1: Verify node acceptance at +1500ms; promote to verifiedUnconfirmed on 'unconfirmed',
  // or immediately purge on 'failed', 'confirmed', or 404 (unknown/dropped)!
  if (reg.registered && cleanHash) {
    const purgeTimer = setTimeout(async () => {
      try {
        const entry = mempoolTxMap.get(cleanHash);
        if (!entry) return;
        let st = null;
        try {
          st = await l1Client.withNodeFailover(async (_, nodeUrl) => {
            return await l1Client.fetchJson(`${nodeUrl}/transactionStatus/${cleanHash}`, 3000);
          });
        } catch (fetchErr) {
          if (fetchErr && (fetchErr.status === 404 || String(fetchErr.message || '').includes('404'))) {
            st = { group: 'not_found' };
          } else {
            throw fetchErr;
          }
        }
        if (st && st.group === 'unconfirmed') {
          entry.verifiedUnconfirmed = true;
          if (pair) depthCache.delete(sanitizePair(pair));
          if (typeof onUpdateCallback === 'function') {
            try { onUpdateCallback(pair ? sanitizePair(pair) : 'xpx_usdt'); } catch (_) {}
          }
        } else if (st && (st.group === 'failed' || st.group === 'confirmed' || st.group === 'not_found')) {
          clearPendingMempoolTx(cleanHash);
          if (pair) depthCache.delete(sanitizePair(pair));
          if (typeof onUpdateCallback === 'function') {
            try { onUpdateCallback(pair ? sanitizePair(pair) : 'xpx_usdt'); } catch (_) {}
          }
        }
      } catch (_) {}
    }, 1500);
    if (purgeTimer.unref) purgeTimer.unref();
  }

  // Hunt #8 L-3: Derive affected markets strictly from decoded transaction mosaicId (ignore untrusted client pair)
  if (reg.registered && typeof onUpdateCallback === 'function') {
    const affectedMarkets = new Set();
    for (const act of reg.actions) {
      for (const m of DIRECT_L1_MARKETS) {
        if (act.mosaicId === SUPPORTED_PAIRS[m].quoteMosaicId) affectedMarkets.add(m);
      }
    }
    for (const m of affectedMarkets) {
      const cached = depthCache.get(m);
      if (cached && cached.data) {
        try {
          const optimisticSnap = applyMempoolOverlayToDepth(cached.data, getPairConfig(m));
          onUpdateCallback(m, optimisticSnap);
        } catch (_) {}
      }
    }
    // Also broadcast updated synthetic 2-hop BNB/USDT depth if both underlying books are cached
    const uCached = depthCache.get('xpx_usdt');
    const bCached = depthCache.get('xpx_bnb');
    if (affectedMarkets.size > 0 && uCached?.data && bCached?.data) {
      try {
        const uOpt = applyMempoolOverlayToDepth(uCached.data, SUPPORTED_PAIRS.xpx_usdt);
        const bOpt = applyMempoolOverlayToDepth(bCached.data, SUPPORTED_PAIRS.xpx_bnb);
        onUpdateCallback('bnb_usdt', buildSynthetic2HopDepth(uOpt, bOpt));
      } catch (_) {}
    }
  }

  // Attach real Sirius L1 block timing (non-blocking race so announce latency stays minimal)
  let chainTiming = null;
  try {
    chainTiming = await Promise.race([
      getL1ChainTiming(),
      new Promise((resolve) => setTimeout(() => resolve(null), 900)),
    ]);
  } catch (_) {}

  return {
    ok: true,
    hash: cleanHash,
    status: firstAccepted.status,
    message: (firstAccepted.body && firstAccepted.body.message) || 'Announced to Sirius L1',
    nodeUrl: firstAccepted.nodeUrl,
    nodesAttempted: targetNodes.length,
    broadcastLatencyMs,
    overlayLatencyMs,
    mempoolActionsRegistered: reg.actionsCount || 0,
    chainTiming,
  };
}

/**
 * Pure block-cadence & next-block countdown calculator from recent Sirius L1 block headers.
 * Uses Sirius node's own clock (/node/time) or live WS block arrival time to avoid clock skew.
 */
function computeBlockTimingEstimate({
  blocks = [],
  nodeNowMs = 0,
  wallNowMs = Date.now(),
  source = 'rest',
} = {}) {
  const byHeight = new Map();
  for (const b of blocks) {
    const h = Number(b && b.height);
    const t = Number(b && b.blockTimestampMs);
    if (Number.isFinite(h) && h > 0 && Number.isFinite(t) && t >= 0) {
      byHeight.set(h, { height: h, blockTimestampMs: t, receivedAtMs: Number(b.receivedAtMs || 0) });
    }
  }
  const sorted = Array.from(byHeight.values()).sort((a, b) => a.height - b.height);
  if (sorted.length === 0) {
    return {
      ok: true,
      chainHeight: Number(metrics.lastWsBlockHeight || 0),
      nextBlockHeight: Number(metrics.lastWsBlockHeight || 0) + 1,
      avgBlockTimeMs: DEFAULT_BLOCK_TIME_MS,
      avgBlockTimeSec: Number((DEFAULT_BLOCK_TIME_MS / 1000).toFixed(1)),
      lastBlockAgeMs: 0,
      lastBlockAgeSec: 0,
      nextBlockInMs: DEFAULT_BLOCK_TIME_MS,
      nextBlockInSec: Math.ceil(DEFAULT_BLOCK_TIME_MS / 1000),
      overtime: false,
      estimatedConfirmAtMs: wallNowMs + DEFAULT_BLOCK_TIME_MS,
      measuredBlocksCount: 0,
      source: 'fallback',
      measuredAtMs: wallNowMs,
    };
  }

  const diffs = [];
  for (let i = 1; i < sorted.length; i++) {
    const dh = sorted[i].height - sorted[i - 1].height;
    const dt = sorted[i].blockTimestampMs - sorted[i - 1].blockTimestampMs;
    if (dh >= 1 && dh <= 5 && dt > 0 && dt <= 180000) {
      diffs.push(dt / dh);
    }
  }
  const rawAvg = diffs.length > 0
    ? diffs.reduce((acc, v) => acc + v, 0) / diffs.length
    : DEFAULT_BLOCK_TIME_MS;
  const avgBlockTimeMs = Math.min(35000, Math.max(8000, Math.round(rawAvg)));

  const latest = sorted[sorted.length - 1];
  let lastBlockAgeMs = 0;
  if (nodeNowMs > 0 && nodeNowMs >= latest.blockTimestampMs) {
    lastBlockAgeMs = nodeNowMs - latest.blockTimestampMs;
  } else if (latest.receivedAtMs > 0 && wallNowMs >= latest.receivedAtMs) {
    lastBlockAgeMs = wallNowMs - latest.receivedAtMs;
  }
  lastBlockAgeMs = Math.min(120000, Math.max(0, Math.round(lastBlockAgeMs)));

  const rawRemainingMs = avgBlockTimeMs - lastBlockAgeMs;
  const overtime = rawRemainingMs <= 0;
  const nextBlockInMs = overtime ? 2000 : Math.max(1000, Math.round(rawRemainingMs));
  const nextBlockInSec = Math.max(1, Math.ceil(nextBlockInMs / 1000));

  return {
    ok: true,
    chainHeight: latest.height,
    nextBlockHeight: latest.height + 1,
    avgBlockTimeMs,
    avgBlockTimeSec: Number((avgBlockTimeMs / 1000).toFixed(1)),
    lastBlockAgeMs,
    lastBlockAgeSec: Number((lastBlockAgeMs / 1000).toFixed(1)),
    nextBlockInMs,
    nextBlockInSec,
    overtime,
    estimatedConfirmAtMs: wallNowMs + nextBlockInMs,
    measuredBlocksCount: sorted.length,
    source,
    measuredAtMs: wallNowMs,
  };
}

function recordWsBlockTiming(height, blockTimestampMs, receivedAtMs = Date.now()) {
  const h = Number(height);
  const t = Number(blockTimestampMs);
  if (!Number.isFinite(h) || h <= 0 || !Number.isFinite(t) || t < 0) return;
  const prevHeight = chainTimingCache && chainTimingCache.data ? Number(chainTimingCache.data.chainHeight || 0) : 0;
  if (prevHeight > 0 && h < prevHeight) return; // Never regress chain height backward

  const existingIdx = recentWsBlocks.findIndex((b) => b.height === h);
  if (existingIdx >= 0) {
    recentWsBlocks[existingIdx] = { height: h, blockTimestampMs: t, receivedAtMs };
  } else {
    recentWsBlocks.push({ height: h, blockTimestampMs: t, receivedAtMs });
    if (recentWsBlocks.length > 15) {
      recentWsBlocks.splice(0, recentWsBlocks.length - 15);
    }
  }
  // Immediately refresh timing cache on every real Sirius L1 block push!
  const computed = computeBlockTimingEstimate({
    blocks: recentWsBlocks,
    nodeNowMs: 0,
    wallNowMs: receivedAtMs,
    source: 'ws',
  });
  // Preserve warm multi-block REST average cadence while WS ring buffer has < 2 blocks
  if (recentWsBlocks.length < 2 && chainTimingCache && chainTimingCache.data && chainTimingCache.data.measuredBlocksCount >= 2) {
    const prevAvg = Number(chainTimingCache.data.avgBlockTimeMs || DEFAULT_BLOCK_TIME_MS);
    computed.avgBlockTimeMs = prevAvg;
    computed.avgBlockTimeSec = Number((prevAvg / 1000).toFixed(1));
    computed.nextBlockInMs = Math.max(1000, prevAvg);
    computed.nextBlockInSec = Math.max(1, Math.ceil(computed.nextBlockInMs / 1000));
    computed.estimatedConfirmAtMs = receivedAtMs + computed.nextBlockInMs;
  }
  chainTimingCache = { ts: receivedAtMs, data: computed };
}

function advanceCachedTiming(cachedData, nowMs = Date.now()) {
  const elapsed = Math.max(0, nowMs - Number(cachedData.measuredAtMs || nowMs));
  const lastBlockAgeMs = Math.min(120000, Number(cachedData.lastBlockAgeMs || 0) + elapsed);
  const avgBlockTimeMs = Number(cachedData.avgBlockTimeMs || DEFAULT_BLOCK_TIME_MS);
  const rawRemainingMs = avgBlockTimeMs - lastBlockAgeMs;
  const overtime = rawRemainingMs <= 0;
  const nextBlockInMs = overtime ? 2000 : Math.max(1000, Math.round(rawRemainingMs));
  return {
    ...cachedData,
    lastBlockAgeMs: Math.round(lastBlockAgeMs),
    lastBlockAgeSec: Number((lastBlockAgeMs / 1000).toFixed(1)),
    nextBlockInMs,
    nextBlockInSec: Math.max(1, Math.ceil(nextBlockInMs / 1000)),
    overtime,
    estimatedConfirmAtMs: nowMs + nextBlockInMs,
    measuredAtMs: nowMs,
  };
}

/**
 * Live Sirius L1 block timing & next-block inclusion ETA.
 * Uses real-time WS block stream when warm, or REST /node/time + /blocks/{h-9}/limit/12.
 */
async function getL1ChainTiming({ forceRefresh = false } = {}) {
  const now = Date.now();
  if (!forceRefresh && chainTimingCache && now - chainTimingCache.ts < CHAIN_TIMING_CACHE_TTL_MS) {
    return advanceCachedTiming(chainTimingCache.data, now);
  }

  // Zero-RPC fast path when Sirius WS block stream is actively receiving consecutive blocks
  if (!forceRefresh && recentWsBlocks.length >= 2) {
    const latestWs = recentWsBlocks[recentWsBlocks.length - 1];
    const prevWs = recentWsBlocks[recentWsBlocks.length - 2];
    if (now - latestWs.receivedAtMs < 25000 && latestWs.receivedAtMs - prevWs.receivedAtMs < 120000) {
      const est = computeBlockTimingEstimate({
        blocks: recentWsBlocks,
        nodeNowMs: 0,
        wallNowMs: now,
        source: 'ws',
      });
      chainTimingCache = { ts: now, data: est };
      return est;
    }
  }

  if (chainTimingInFlight) return chainTimingInFlight;

  chainTimingInFlight = (async () => {
    try {
      const fetched = await l1Client.withNodeFailover(async (_, nodeUrl) => {
        const [timeDto, heightDto] = await Promise.all([
          l1Client.fetchJson(`${nodeUrl}/node/time`, 3500),
          l1Client.fetchJson(`${nodeUrl}/chain/height`, 3500),
        ]);
        const chainHeight = Number(u64DtoToBigInt(heightDto && heightDto.height));
        const recvTs = timeDto && timeDto.communicationTimestamps && timeDto.communicationTimestamps.receiveTimestamp;
        const nodeNowMs = recvTs ? Number(u64DtoToBigInt(recvTs)) : 0;
        const startHeight = Math.max(1, chainHeight - 10);
        const blocksDto = await l1Client.fetchJson(`${nodeUrl}/blocks/${startHeight}/limit/12`, 3500);
        const blocks = (Array.isArray(blocksDto) ? blocksDto : []).map((item) => ({
          height: Number(u64DtoToBigInt(item && item.block && item.block.height)),
          blockTimestampMs: Number(u64DtoToBigInt(item && item.block && item.block.timestamp)),
        }));
        return { blocks, nodeNowMs };
      });

      const est = computeBlockTimingEstimate({
        blocks: fetched.blocks,
        nodeNowMs: fetched.nodeNowMs,
        wallNowMs: Date.now(),
        source: 'rest',
      });
      chainTimingCache = { ts: Date.now(), data: est };
      return est;
    } catch (_) {
      if (chainTimingCache && chainTimingCache.data) {
        return advanceCachedTiming(chainTimingCache.data, Date.now());
      }
      return computeBlockTimingEstimate({ blocks: [], wallNowMs: Date.now(), source: 'fallback' });
    } finally {
      chainTimingInFlight = null;
    }
  })();

  return chainTimingInFlight;
}

/**
 * Query live transaction confirmation status on Sirius L1 (/transactionStatus/{hash})
 * enriched with real-time Sirius L1 block timing & estimated seconds until inclusion.
 */
async function getL1TransactionStatus(txHashRaw, pair = null) {
  const txHash = String(txHashRaw || '').trim().toUpperCase();
  if (!/^[0-9A-F]{64}$/.test(txHash)) {
    throw new Error('Invalid 64-hex transaction hash');
  }

  const [statusObj, chainTiming] = await Promise.all([
    l1Client.withNodeFailover(async (_, nodeUrl) => {
      try {
        return await l1Client.fetchJson(`${nodeUrl}/transactionStatus/${txHash}`, 4000);
      } catch (e) {
        if (e && e.status === 404) {
          return { group: 'not_found', status: 'NotFound', hash: txHash };
        }
        throw e;
      }
    }),
    getL1ChainTiming().catch(() => computeBlockTimingEstimate({ blocks: [], wallNowMs: Date.now(), source: 'fallback' })),
  ]);

  const group = (statusObj && statusObj.group) || 'unknown';
  const confirmedHeight = statusObj && statusObj.height ? Number(u64DtoToBigInt(statusObj.height)) : null;

  if (group === 'confirmed' || group === 'failed') {
    // Hunt #10 L-4: Only clear pair-scoped caches & fire WS updates if this hash was ACTUALLY tracked
    // in mempoolTxMap! Never wipe all caches globally for an arbitrary historical confirmed hash.
    const trackedEntry = mempoolTxMap.get(txHash) || null;
    const wasTracked = clearPendingMempoolTx(txHash);
    if (wasTracked) {
      const targetPairs = new Set();
      if (trackedEntry && Array.isArray(trackedEntry.actions)) {
        for (const act of trackedEntry.actions) {
          for (const m of DIRECT_L1_MARKETS) {
            if (act.mosaicId === SUPPORTED_PAIRS[m].quoteMosaicId) targetPairs.add(m);
          }
        }
      }
      if (targetPairs.size === 0 && pair) {
        const sp = sanitizePair(pair);
        if (DIRECT_L1_MARKETS.includes(sp)) targetPairs.add(sp);
      }
      for (const p of targetPairs) {
        depthCache.delete(p);
        tradesCache.delete(p);
        if (typeof onUpdateCallback === 'function') {
          try { onUpdateCallback(p); } catch (_) {}
        }
      }
    }
  }

  const isFinal = group === 'confirmed' || group === 'failed';
  const stage =
    group === 'confirmed'
      ? 'confirmed'
      : group === 'failed'
        ? 'failed'
        : group === 'unconfirmed'
          ? 'unconfirmed'
          : 'broadcasting';

  return {
    ok: true,
    hash: txHash,
    group,
    stage,
    status: (statusObj && statusObj.status) || 'Unknown',
    height: confirmedHeight,
    chainHeight: chainTiming.chainHeight,
    targetBlockHeight: isFinal ? confirmedHeight : chainTiming.nextBlockHeight,
    avgBlockTimeSec: chainTiming.avgBlockTimeSec,
    estimatedSecondsRemaining: isFinal ? 0 : chainTiming.nextBlockInSec,
    estimatedConfirmAtMs: isFinal ? null : chainTiming.estimatedConfirmAtMs,
    overtime: isFinal ? false : Boolean(chainTiming.overtime),
    chainTiming,
  };
}

async function reconcilePendingMempoolTxsOnBlock() {
  pruneExpiredMempoolTxs();
  if (mempoolTxMap.size === 0) return;
  const allKeys = Array.from(mempoolTxMap.keys()).filter((k) => /^[0-9A-F]{64}$/.test(k));
  const CONCURRENCY = 15;
  for (let i = 0; i < allKeys.length; i += CONCURRENCY) {
    const chunk = allKeys.slice(i, i + CONCURRENCY);
    await Promise.all(
      chunk.map(async (txHash) => {
        try {
          const st = await l1Client.withNodeFailover(async (_, nodeUrl) => {
            return await l1Client.fetchJson(`${nodeUrl}/transactionStatus/${txHash}`, 3000);
          });
          if (st && (st.group === 'confirmed' || st.group === 'failed')) {
            mempoolTxMap.delete(txHash);
          }
        } catch (err) {
          // Hunt #5 M-4: Purge unknown/dropped hashes (404) instead of retaining them until TTL!
          if (err && (err.status === 404 || String(err.message || '').includes('404'))) {
            mempoolTxMap.delete(txHash);
          }
        }
      })
    );
  }
}

async function runCoalescedWsBlockRefresh() {
  if (wsBlockWorkInFlight) {
    wsBlockWorkPending = true;
    return;
  }
  wsBlockWorkInFlight = true;
  try {
    do {
      wsBlockWorkPending = false;
      await reconcilePendingMempoolTxsOnBlock();
      const refreshed = {};
      for (const market of DIRECT_L1_MARKETS) {
        depthCache.delete(market);
        tradesCache.delete(market);
        const freshSnap = await getL1MarketDepth(market, { forceRefresh: true });
        refreshed[market] = freshSnap;
        if (typeof onUpdateCallback === 'function') {
          onUpdateCallback(market, freshSnap);
        }
      }
      if (refreshed.xpx_usdt && refreshed.xpx_bnb && typeof onUpdateCallback === 'function') {
        onUpdateCallback('bnb_usdt', buildSynthetic2HopDepth(refreshed.xpx_usdt, refreshed.xpx_bnb));
      }
    } while (wsBlockWorkPending && !siriusWsDisposed);
  } catch (_) {
  } finally {
    wsBlockWorkInFlight = false;
  }
}

function buildSiriusWsUrl(httpUrl) {
  return String(httpUrl || '')
    .replace(/\/+$/, '')
    .replace(/^https:/i, 'wss:')
    .replace(/^http:/i, 'ws:') + '/ws';
}

let siriusWsConnectGen = 0;

/**
 * Connect directly to Sirius L1 Node WebSocket (/ws) and subscribe to `block` events
 * for near-zero-latency confirmed orderbook & trade updates (replaces 6s blind polling!).
 * rc-16.4: Height-aware node selection + runtime lag guard prevents pinning WS to a syncing peer!
 */
function startSiriusL1WsListener() {
  if (siriusWsDisposed) return;
  if (siriusWs && (siriusWs.readyState === WebSocket.OPEN || siriusWs.readyState === WebSocket.CONNECTING)) {
    return;
  }
  const gen = ++siriusWsConnectGen;
  let lastKnownTipHeight = 0;

  Promise.resolve()
    .then(async () => {
      let nodes = [];
      let freshnessOk = false;
      if (typeof l1Client.selectBestSiriusNode === 'function' && typeof l1Client.resolveVerifiedSiriusNodes === 'function') {
        try {
          const sel = await l1Client.selectBestSiriusNode({ requireFresh: true });
          const verified = l1Client.resolveVerifiedSiriusNodes(sel);
          if (verified.ok && verified.urls.length > 0) {
            freshnessOk = true;
            lastKnownTipHeight = verified.maxHeight;
            nodes = dedupeNodesByHost(verified.urls, 3);
          }
        } catch (_) {}
      }
      if (!freshnessOk || nodes.length === 0) {
        if (siriusWsDisposed || gen !== siriusWsConnectGen) return;
        metrics.wsConnected = false;
        metrics.wsDegraded = true;
        metrics.wsNodeUrl = null;
        if (siriusWsReconnectTimer) clearTimeout(siriusWsReconnectTimer);
        siriusWsReconnectTimer = setTimeout(() => {
          startSiriusL1WsListener();
        }, 4000);
        if (siriusWsReconnectTimer.unref) siriusWsReconnectTimer.unref();
        return;
      }
      metrics.wsDegraded = false;
      if (siriusWsDisposed || gen !== siriusWsConnectGen || nodes.length === 0) return;
      if (siriusWs && (siriusWs.readyState === WebSocket.OPEN || siriusWs.readyState === WebSocket.CONNECTING)) {
        return;
      }

      const chosenHttp = nodes[siriusWsNodeIdx % nodes.length];
      siriusWsNodeIdx += 1;
      const wsUrl = buildSiriusWsUrl(chosenHttp);

      const ws = new WebSocket(wsUrl, { handshakeTimeout: 5000 });
      siriusWs = ws;

      const scheduleReconnect = () => {
        if (siriusWs !== ws) return;
        metrics.wsConnected = false;
        siriusWs = null;
        try { ws.removeAllListeners(); } catch (_) {}
        if (siriusWsDisposed) return;
        if (siriusWsReconnectTimer) clearTimeout(siriusWsReconnectTimer);
        siriusWsReconnectTimer = setTimeout(() => {
          startSiriusL1WsListener();
        }, 4000);
        if (siriusWsReconnectTimer.unref) siriusWsReconnectTimer.unref();
      };

      ws.on('open', () => {
        if (siriusWs !== ws) return;
        metrics.wsConnected = true;
        metrics.wsNodeUrl = wsUrl;
      });

      ws.on('message', (raw) => {
        if (siriusWs !== ws) return;
        try {
          const msg = JSON.parse(raw.toString('utf8'));
          if (msg && msg.uid) {
            ws.send(JSON.stringify({ uid: msg.uid, subscribe: 'block' }));
            return;
          }
          if (msg && msg.block) {
            const blkHeight = Number(u64DtoToBigInt(msg.block.height));
            if (lastKnownTipHeight > 0 && blkHeight > 0 && lastKnownTipHeight - blkHeight > 50) {
              console.warn(
                `[Native L1 WS] Disconnecting lagging WS ${wsUrl} (block=${blkHeight}, knownTip=${lastKnownTipHeight}); reconnecting to synced tip.`
              );
              scheduleReconnect();
              try { ws.terminate(); } catch (_) {}
              return;
            }
            if (blkHeight > lastKnownTipHeight) lastKnownTipHeight = blkHeight;
            const blkTs = msg.block.timestamp ? Number(u64DtoToBigInt(msg.block.timestamp)) : 0;
            const nowMs = Date.now();
            metrics.wsBlockEventsCount += 1;
            metrics.lastWsBlockHeight = blkHeight;
            metrics.lastWsBlockReceivedAt = nowMs;
            if (blkTs > 0) {
              recordWsBlockTiming(blkHeight, blkTs, nowMs);
            }

            // Immediately reconcile pending mempool txs & push fresh confirmed depth (coalesced, race-free!)
            runCoalescedWsBlockRefresh();
          }
        } catch (_) {}
      });

      ws.on('close', scheduleReconnect);
      ws.on('error', () => {
        scheduleReconnect();
        try { ws.terminate(); } catch (_) {}
      });
    })
    .catch(() => {});
}

function stopSiriusL1WsListener() {
  siriusWsDisposed = true;
  siriusWsConnectGen += 1;
  metrics.wsConnected = false;
  if (siriusWsReconnectTimer) {
    clearTimeout(siriusWsReconnectTimer);
    siriusWsReconnectTimer = null;
  }
  if (siriusWs) {
    const oldWs = siriusWs;
    siriusWs = null;
    try { oldWs.removeAllListeners(); } catch (_) {}
    try { oldWs.close(); } catch (_) {}
  }
}

function getMetrics() {
  pruneExpiredMempoolTxs();
  let activeReservations = 0;
  for (const e of mempoolTxMap.values()) {
    for (const a of e.actions) {
      if (a.kind === 'RESERVE') activeReservations += 1;
    }
  }
  return {
    ok: true,
    wsConnected: metrics.wsConnected,
    wsNodeUrl: metrics.wsNodeUrl,
    wsBlockEventsCount: metrics.wsBlockEventsCount,
    lastWsBlockHeight: metrics.lastWsBlockHeight,
    lastWsBlockReceivedAt: metrics.lastWsBlockReceivedAt || null,
    mempoolPendingCount: mempoolTxMap.size,
    mempoolActiveReservations: activeReservations,
    totalBroadcasts: metrics.totalBroadcasts,
    avgBroadcastLatencyMs:
      metrics.totalBroadcasts > 0 ? Math.round(metrics.broadcastLatencySumMs / metrics.totalBroadcasts) : 0,
    lastBroadcastLatencyMs: metrics.lastBroadcastLatencyMs,
    totalParallelNodesAccepted: metrics.totalParallelNodesAccepted,
    totalOptimisticOverlaysApplied: metrics.totalOptimisticOverlaysApplied,
    totalCollisionsAvoided: metrics.totalCollisionsAvoided,
    totalAtomicReplacesQuoted: metrics.totalAtomicReplacesQuoted,
    total2HopSwapsQuoted: metrics.total2HopSwapsQuoted || 0,
  };
}

function getInfo() {
  return {
    ok: true,
    mode: 'native_l1_exchange',
    plugin: 'catapult.plugins.exchange',
    custodyModel: '100% Non-Custodial Native Sirius L1 (Direct Main Wallet Signing + 2-of-3 BFT Behind-the-Scenes Services)',
    features: {
      siriusL1WebSocket: true,
      optimisticMempoolOverlay: true,
      antiCollisionRouter: true,
      multiNodeParallelBroadcast: true,
      atomicOneBlockOrderReplace: true,
      twoHopAtomicRouting: true,
      bftSignedFairPriceOracle: true,
      gaslessFirstTradeSponsor: true,
      collarGuardedMarketMaker: true,
    },
    network: config.NETWORK_ENV,
    networkName: config.NETWORK_NAME,
    networkType: config.NETWORK_TYPE,
    generationHash: config.GENERATION_HASH,
    activeNodeUrl: l1Client.getActiveNodeUrl(),
    wsConnected: metrics.wsConnected,
    explorerBaseUrl: config.EXPLORER_BASE_URL,
    maxOfferDurationBlocks: MAX_OFFER_DURATION_BLOCKS,
    maxMatchedOffersPerTx: MAX_MATCHED_OFFERS_PER_TX,
    uiFeeBps: config.FEE_COLLECTOR_ADDRESS
      ? Math.min(100, Math.max(0, Math.floor(Number(process.env.L1_EXCHANGE_UI_FEE_BPS || 0))))
      : 0,
    feeCollectorAddress: config.FEE_COLLECTOR_ADDRESS || null,
    pairs: Object.values(SUPPORTED_PAIRS),
  };
}

function startBackgroundPoller(callback, intervalMs = 12000) {
  onUpdateCallback = typeof callback === 'function' ? callback : null;
  siriusWsDisposed = false;
  // Primary: Real-time Sirius L1 Node WebSocket (/ws block stream)
  startSiriusL1WsListener();

  if (pollTimer) return;
  const lastDepthFingerprint = { xpx_usdt: '', xpx_bnb: '', bnb_usdt: '' };

  // Fallback / reconciliation timer (runs faster only if WS is disconnected)
  pollTimer = setInterval(async () => {
    await reconcilePendingMempoolTxsOnBlock();
    for (const market of DIRECT_L1_MARKETS) {
      try {
        const snap = await getL1MarketDepth(market, { forceRefresh: !metrics.wsConnected });
        const fp = `${snap.block_height}:${snap.mempool_pending_txs || 0}:${JSON.stringify(snap.bids)}:${JSON.stringify(snap.asks)}`;
        if (fp !== lastDepthFingerprint[market]) {
          lastDepthFingerprint[market] = fp;
          if (typeof onUpdateCallback === 'function') {
            onUpdateCallback(market, snap);
          }
        }
      } catch (_) {}
    }
    try {
      const synSnap = await getL1MarketDepth('bnb_usdt', { forceRefresh: false });
      const synFp = `${synSnap.block_height}:${synSnap.mempool_pending_txs || 0}:${JSON.stringify(synSnap.bids)}:${JSON.stringify(synSnap.asks)}`;
      if (synFp !== lastDepthFingerprint.bnb_usdt) {
        lastDepthFingerprint.bnb_usdt = synFp;
        if (typeof onUpdateCallback === 'function') {
          onUpdateCallback('bnb_usdt', synSnap);
        }
      }
    } catch (_) {}
  }, Math.max(4000, Number(intervalMs) || 12000));
  if (pollTimer.unref) pollTimer.unref();
}

function stopBackgroundPoller() {
  stopSiriusL1WsListener();
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

module.exports = {
  EXCHANGE_OFFER_TYPE,
  TX_TYPE,
  MAX_OFFER_DURATION_BLOCKS,
  MAX_MATCHED_OFFERS_PER_TX,
  MAX_2HOP_LEGS_PER_HOP,
  SUPPORTED_PAIRS,
  sanitizePair,
  getPairConfig,
  u64DtoToBigInt,
  u64DtoToHex,
  roundWholeXpxAtomic,
  floorWholeXpxAtomic,
  roundUpWholeXpxAtomic,
  computeSellOfferCost,
  computeBuyOfferCost,
  solveMatchMosaicForTargetXpx,
  solveMinMosaicForAtLeastXpx,
  normalizeRawL1Offer,
  aggregateOffersToDepth,
  computeSweepPlan,
  buildSynthetic2HopDepth,
  compute2HopSweepPlan,
  verifyCatapultPayloadOuterSignature,
  computeCanonicalCatapultTxHash,
  decodeSignedExchangePayload,
  registerPendingMempoolTx,
  clearPendingMempoolTx,
  clearAllMempoolTxs,
  applyMempoolOverlayToDepth,
  buildCandlesFromTrades,
  computeTicker24h,
  getL1MarketDepth,
  getAccountL1Offers,
  getL1RecentTrades,
  fetchBlockTimestampMs,
  resolveImmutableBlockTimestampMs,
  buildOrderQuote,
  buildReplacePlan,
  buildCancelPlan,
  announceSignedL1Payload,
  getFreshBroadcastNodes,
  computeBlockTimingEstimate,
  recordWsBlockTiming,
  getL1ChainTiming,
  getL1TransactionStatus,
  getMetrics,
  getInfo,
  startSiriusL1WsListener,
  stopSiriusL1WsListener,
  startBackgroundPoller,
  stopBackgroundPoller,
};
