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
const MAX_MATCHED_OFFERS_PER_TX = 255; // uint8_t OfferCount in Catapult C++
const BASE_DECIMALS = 6; // XPX has 6 decimals (1 XPX = 1,000,000 micro-XPX)
const PRICE_TICK_SCALE = 1e8; // Compatible with existing CLOB depth ladder price_tick (10^8 scale)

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
    priceDecimals: 8,
    minBaseAtomic: 1_000_000n,
  },
};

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

  const priceTick = Math.round(priceQuotePerXpx * PRICE_TICK_SCALE);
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
      } else {
        map.set(key, {
          price: o.priceTick,
          price_float: o.priceQuotePerXpx,
          total_depth: Number(o.remainingXpxAtomic),
          total_amount: o.remainingXpxAtomic,
          total_quote: o.amountAtomic,
          order_count: 1,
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

  // Slippage ceiling/floor for MARKET orders
  let effectiveLimitPrice = limitPrice;
  if (normType === 'MARKET' && maxSlippagePct !== null && Number(maxSlippagePct) > 0 && bookSide.length > 0) {
    const firstNonSelf = bookSide.find((o) => !normTakerPk || o.owner !== normTakerPk);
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

  // POST_ONLY crossing check
  if (normType === 'POST_ONLY') {
    for (const offer of bookSide) {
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

  // Decide whether to post resting remainder as AddExchangeOffer
  let remainderOffer = null;
  let existingOfferConflict = false;
  if ((normType === 'LIMIT' || normType === 'POST_ONLY') && remainingXpx > 0n) {
    const baseScale = Math.pow(10, pairCfg.baseDecimals);
    const quoteScale = Math.pow(10, pairCfg.quoteDecimals);
    const remainderQuoteAtomic = BigInt(
      Math.max(1, Math.round((Number(remainingXpx) / baseScale) * limitPrice * quoteScale))
    );
    // BUY XPX => SELL_OFFER (0) on QuoteMosaic (Maker sells Quote to get XPX)
    // SELL XPX => BUY_OFFER (1) on QuoteMosaic (Maker buys Quote by locking XPX)
    const addType = normSide === 'BUY' ? EXCHANGE_OFFER_TYPE.SELL_OFFER : EXCHANGE_OFFER_TYPE.BUY_OFFER;

    if (takerHasExistingOfferOnSide) {
      existingOfferConflict = true;
      warnings.push(
        `Your account already has an active L1 ${normSide} offer on ${pairCfg.symbol}. Catapult allows 1 active ${normSide} offer per pair per account—cancel your existing offer first or wait for it to fill.`
      );
    }

    remainderOffer = {
      catapultOfferType: addType,
      dexSide: normSide,
      mosaicId: pairCfg.quoteMosaicId,
      mosaicAmountAtomic: remainderQuoteAtomic.toString(),
      costXpxAtomic: remainingXpx.toString(),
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

  // Optional transparent UI/Router fee (only if explicitly > 0 bps and feeCollectorAddress configured)
  const safeFeeBps = Math.min(100, Math.max(0, Math.floor(Number(uiFeeBps) || 0)));
  let uiFeeDescriptor = null;
  if (safeFeeBps > 0 && totalFilledXpx > 0n && feeCollectorAddress) {
    const feeXpxAtomic = (totalFilledXpx * BigInt(safeFeeBps)) / 10000n;
    if (feeXpxAtomic > 0n) {
      uiFeeDescriptor = {
        kind: 'TRANSFER_UI_FEE',
        entityType: TX_TYPE.TRANSFER,
        recipientAddress: feeCollectorAddress,
        mosaicId: pairCfg.baseMosaicId,
        amountAtomic: feeXpxAtomic.toString(),
        feeBps: safeFeeBps,
        message: `SiriusDEX:L1_ROUTER_FEE:${pairCfg.symbol}`,
      };
      txDescriptors.push(uiFeeDescriptor);
    }
  }

  const requiresAggregate = txDescriptors.length > 1;
  const estimatedMaxFeeAtomic = requiresAggregate
    ? 200_000n + BigInt(legs.length) * 15_000n
    : 100_000n + BigInt(legs.length) * 20_000n;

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
      makerCount: legs.length,
      averageFillPrice,
      worstFillPrice,
      priceImpactPct: Number(priceImpactPct.toFixed(4)),
      estimatedMaxFeeAtomic: estimatedMaxFeeAtomic.toString(),
      estimatedMaxFeeXpx: Number(estimatedMaxFeeAtomic) / baseScale,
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
  const recent24h = (trades || []).filter((t) => Number(t.timestamp || 0) >= cutoff);
  const chronological = [...recent24h].sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));

  const lastTrade = trades && trades.length > 0 ? trades[0] : null;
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
// Live L1 State Cache & Indexer
// ============================================================================

const DEPTH_CACHE_TTL_MS = 4000;
const TRADES_CACHE_TTL_MS = 8000;
const BLOCK_TS_CACHE_MAX = 500;

const depthCache = new Map();       // market -> { ts, data }
const depthInFlight = new Map();    // market -> Promise
const tradesCache = new Map();      // market -> { ts, trades }
const tradesInFlight = new Map();   // market -> Promise
const blockTimestampCache = new Map(); // height -> unixMs

let pollTimer = null;
let onUpdateCallback = null;

async function fetchBlockTimestampMs(height) {
  const h = Number(height);
  if (!(h > 0)) return Date.now();
  if (blockTimestampCache.has(h)) return blockTimestampCache.get(h);
  try {
    const blk = await l1Client.withNodeFailover(async (_, nodeUrl) => {
      return await l1Client.fetchJson(`${nodeUrl}/block/${h}`, 4000);
    });
    const rawTs = u64DtoToBigInt(blk && blk.block && blk.block.timestamp);
    const unixMs = rawTs > 0n ? NEMESIS_EPOCH_MS + Number(rawTs) : Date.now();
    if (blockTimestampCache.size >= BLOCK_TS_CACHE_MAX) {
      const firstKey = blockTimestampCache.keys().next().value;
      blockTimestampCache.delete(firstKey);
    }
    blockTimestampCache.set(h, unixMs);
    return unixMs;
  } catch (_) {
    return Date.now();
  }
}

/**
 * Fetch live Native L1 Exchange depth for a pair from Sirius L1 (/exchange/sell & /exchange/buy)
 */
async function getL1MarketDepth(rawPair, { forceRefresh = false } = {}) {
  const pairCfg = getPairConfig(rawPair);
  const cached = depthCache.get(pairCfg.market);
  if (!forceRefresh && cached && Date.now() - cached.ts < DEPTH_CACHE_TTL_MS) {
    return cached.data;
  }
  if (depthInFlight.has(pairCfg.market)) {
    return depthInFlight.get(pairCfg.market);
  }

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
      depthCache.set(pairCfg.market, { ts: Date.now(), data: snapshot });
      return snapshot;
    } catch (err) {
      if (cached && cached.data) return cached.data;
      return aggregateOffersToDepth([], [], pairCfg, 0);
    } finally {
      depthInFlight.delete(pairCfg.market);
    }
  })();

  depthInFlight.set(pairCfg.market, p);
  return p;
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

  const targetPairs = pairFilter ? [getPairConfig(pairFilter)] : Object.values(SUPPORTED_PAIRS);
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
  const cached = tradesCache.get(pairCfg.market);
  if (!forceRefresh && cached && Date.now() - cached.ts < TRADES_CACHE_TTL_MS) {
    return cached.trades.slice(0, safeLimit);
  }
  if (tradesInFlight.has(pairCfg.market)) {
    const all = await tradesInFlight.get(pairCfg.market);
    return all.slice(0, safeLimit);
  }

  const p = (async () => {
    try {
      const resp = await l1Client.withNodeFailover(async (_, nodeUrl) => {
        return await l1Client.fetchJson(
          `${nodeUrl}/transactions/confirmed?type[]=16989&embedded=true&pageSize=50&order=desc`,
          6000
        );
      });

      const txRows = Array.isArray(resp && resp.data) ? resp.data : [];
      const parsed = [];
      const baseScale = Math.pow(10, pairCfg.baseDecimals);
      const quoteScale = Math.pow(10, pairCfg.quoteDecimals);

      // Collect unique heights for batch timestamp lookup (bounded to latest 25 heights)
      const uniqueHeights = Array.from(
        new Set(txRows.map((r) => Number(u64DtoToBigInt(r && r.meta && r.meta.height))).filter((h) => h > 0))
      ).slice(0, 25);
      await Promise.all(uniqueHeights.map((h) => fetchBlockTimestampMs(h)));

      for (const row of txRows) {
        const meta = row.meta || {};
        const tx = row.transaction || {};
        const height = Number(u64DtoToBigInt(meta.height));
        const txHash = String(meta.hash || meta.aggregateHash || '').toUpperCase();
        const taker = normalizePubKey(tx.signer) || '';
        const tsMs = blockTimestampCache.get(height) || Date.now();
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
            price_tick: Math.round(price * PRICE_TICK_SCALE),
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
            time: new Date(tsMs).toISOString(),
            source: 'native_l1_exchange',
          });
        }
      }

      parsed.sort((a, b) => (b.blockHeight - a.blockHeight) || (b.timestamp - a.timestamp));
      tradesCache.set(pairCfg.market, { ts: Date.now(), trades: parsed });
      return parsed;
    } catch (err) {
      return (cached && cached.trades) || [];
    } finally {
      tradesInFlight.delete(pairCfg.market);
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
  } else {
    const f = Number(params.baseAmount ?? params.amount);
    if (!(f > 0) || !Number.isFinite(f)) {
      throw new Error('baseAmount must be a positive number');
    }
    baseAmountAtomic = BigInt(Math.round(f * Math.pow(10, pairCfg.baseDecimals)));
  }

  const limitPriceFloat =
    params.limitPrice !== undefined && params.limitPrice !== null && String(params.limitPrice).trim() !== ''
      ? Number(params.limitPrice)
      : (params.price !== undefined && params.price !== null && String(params.price).trim() !== '' ? Number(params.price) : null);

  const takerPublicKey = normalizePubKey(params.takerPublicKey || params.publicKey);
  const depthSnapshot = await getL1MarketDepth(pairCfg.market, { forceRefresh: true });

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

  const uiFeeBps = params.uiFeeBps !== undefined
    ? Number(params.uiFeeBps)
    : Number(process.env.L1_EXCHANGE_UI_FEE_BPS || 0);

  return computeSweepPlan({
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
    uiFeeBps,
    feeCollectorAddress: config.FEE_COLLECTOR_ADDRESS || null,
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
      maxFeeAtomic: '100000',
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

/**
 * Announce a client-signed Catapult L1 exchange transaction payload via Sirius REST failover.
 * NEVER touches private keys!
 */
async function announceSignedL1Payload({ payload, hash = null, pair = null }) {
  const cleanPayload = String(payload || '').trim().toUpperCase();
  if (!/^[0-9A-F]{120,65536}$/.test(cleanPayload) || cleanPayload.length % 2 !== 0) {
    throw new Error('Invalid signed Catapult transaction hex payload');
  }
  const cleanHash = hash ? String(hash).trim().toUpperCase() : null;
  if (cleanHash && !/^[0-9A-F]{64}$/.test(cleanHash)) {
    throw new Error('Invalid transaction hash format');
  }

  const announceRes = await l1Client.withNodeFailover(async (_, nodeUrl) => {
    const res = await fetch(`${nodeUrl}/transactions`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ payload: cleanPayload }),
    });
    const text = await res.text();
    let parsedBody = text;
    try {
      parsedBody = JSON.parse(text);
    } catch (_) {}
    if (!res.ok) {
      throw new Error(`Sirius L1 announce failed (HTTP ${res.status}): ${typeof parsedBody === 'string' ? parsedBody : JSON.stringify(parsedBody)}`);
    }
    return { status: res.status, body: parsedBody, nodeUrl };
  });

  // Invalidate L1 caches so next poll reflects confirmed state quickly
  if (pair) {
    const p = sanitizePair(pair);
    depthCache.delete(p);
    tradesCache.delete(p);
  } else {
    depthCache.clear();
    tradesCache.clear();
  }

  return {
    ok: true,
    hash: cleanHash,
    status: announceRes.status,
    message: (announceRes.body && announceRes.body.message) || 'Announced to Sirius L1',
    nodeUrl: announceRes.nodeUrl,
  };
}

/**
 * Query live transaction confirmation status on Sirius L1 (/transactionStatus/{hash}).
 */
async function getL1TransactionStatus(txHashRaw, pair = null) {
  const txHash = String(txHashRaw || '').trim().toUpperCase();
  if (!/^[0-9A-F]{64}$/.test(txHash)) {
    throw new Error('Invalid 64-hex transaction hash');
  }

  const statusObj = await l1Client.withNodeFailover(async (_, nodeUrl) => {
    try {
      return await l1Client.fetchJson(`${nodeUrl}/transactionStatus/${txHash}`, 4000);
    } catch (e) {
      if (e && e.status === 404) {
        return { group: 'not_found', status: 'NotFound', hash: txHash };
      }
      throw e;
    }
  });

  if (statusObj && statusObj.group === 'confirmed') {
    if (pair) {
      const p = sanitizePair(pair);
      depthCache.delete(p);
      tradesCache.delete(p);
    } else {
      depthCache.clear();
      tradesCache.clear();
    }
    if (typeof onUpdateCallback === 'function') {
      try {
        const targetPair = pair ? sanitizePair(pair) : 'xpx_usdt';
        onUpdateCallback(targetPair);
      } catch (_) {}
    }
  }

  return {
    ok: true,
    hash: txHash,
    group: statusObj.group || 'unknown',
    status: statusObj.status || 'Unknown',
    height: statusObj.height ? Number(u64DtoToBigInt(statusObj.height)) : null,
  };
}

function getInfo() {
  return {
    ok: true,
    mode: 'native_l1_exchange',
    plugin: 'catapult.plugins.exchange',
    custodyModel: '100% Non-Custodial Native Sirius L1 (Zero Validators, Zero Multisig)',
    network: config.NETWORK_ENV,
    networkName: config.NETWORK_NAME,
    networkType: config.NETWORK_TYPE,
    generationHash: config.GENERATION_HASH,
    activeNodeUrl: l1Client.getActiveNodeUrl(),
    explorerBaseUrl: config.EXPLORER_BASE_URL,
    maxOfferDurationBlocks: MAX_OFFER_DURATION_BLOCKS,
    maxMatchedOffersPerTx: MAX_MATCHED_OFFERS_PER_TX,
    uiFeeBps: Math.min(100, Math.max(0, Math.floor(Number(process.env.L1_EXCHANGE_UI_FEE_BPS || 0)))),
    feeCollectorAddress: config.FEE_COLLECTOR_ADDRESS || null,
    pairs: Object.values(SUPPORTED_PAIRS),
  };
}

function startBackgroundPoller(callback, intervalMs = 6000) {
  onUpdateCallback = typeof callback === 'function' ? callback : null;
  if (pollTimer) return;
  const lastDepthFingerprint = { xpx_usdt: '', xpx_bnb: '' };

  pollTimer = setInterval(async () => {
    for (const market of Object.keys(SUPPORTED_PAIRS)) {
      try {
        const snap = await getL1MarketDepth(market, { forceRefresh: true });
        const fp = `${snap.block_height}:${JSON.stringify(snap.bids)}:${JSON.stringify(snap.asks)}`;
        if (fp !== lastDepthFingerprint[market]) {
          lastDepthFingerprint[market] = fp;
          if (typeof onUpdateCallback === 'function') {
            onUpdateCallback(market, snap);
          }
        }
      } catch (_) {}
    }
  }, Math.max(3000, Number(intervalMs) || 6000));
  if (pollTimer.unref) pollTimer.unref();
}

function stopBackgroundPoller() {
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
  SUPPORTED_PAIRS,
  sanitizePair,
  getPairConfig,
  u64DtoToBigInt,
  u64DtoToHex,
  computeSellOfferCost,
  computeBuyOfferCost,
  solveMatchMosaicForTargetXpx,
  normalizeRawL1Offer,
  aggregateOffersToDepth,
  computeSweepPlan,
  buildCandlesFromTrades,
  computeTicker24h,
  getL1MarketDepth,
  getAccountL1Offers,
  getL1RecentTrades,
  buildOrderQuote,
  buildCancelPlan,
  announceSignedL1Payload,
  getL1TransactionStatus,
  getInfo,
  startBackgroundPoller,
  stopBackgroundPoller,
};
