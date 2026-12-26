/**
 * Sirius DEX Standalone JavaScript/TypeScript SDK (100% Non-Custodial Native L1 CLOB)
 *
 * Exposes the complete programmatic Make / Take / Replace / Cancel / Sign / Announce
 * workflow for market makers, trading bots, and third-party wallets.
 *
 * Security Invariants (Zero Blind Signing):
 * - Private keys NEVER leave the client process; transactions are signed locally using
 *   `tsjs-xpx-chain-sdk` (`ExchangeOffer`, `AddExchangeOffer`, `RemoveExchangeOffer`,
 *   or bundled atomic `AggregateComplete`).
 * - Enforces canonical network generationHash, pinned mosaic IDs, exact BigInt rational
 *   price limits (zero hidden worse-price slack), strict requested base caps, bounded
 *   resting-order durations [1, 57600], self-match prevention, hard 2 XPX maxFee ceiling,
 *   and pinned UI fee collector addresses.
 * - Supports announcing via the DEX relay (`POST /api/l1-exchange/announce`) OR directly
 *   to any Sirius L1 node (`PUT /transactions`).
 */

'use strict';

const {
  Account,
  AddExchangeOffer,
  AddExchangeOfferTransaction,
  Address,
  AggregateTransaction,
  Deadline,
  ExchangeOffer,
  ExchangeOfferTransaction,
  ExchangeOfferType,
  Mosaic,
  MosaicId,
  PlainMessage,
  PublicAccount,
  RawAddress,
  RemoveExchangeOffer,
  RemoveExchangeOfferTransaction,
  TransferTransaction,
  UInt64,
} = require('tsjs-xpx-chain-sdk');

const SIRIUS_NETWORKS = Object.freeze({
  testnet2: Object.freeze({
    name: 'testnet2',
    networkType: 168,
    addressPrefix: 'V',
    generationHash: '56D112C98F7A7E34D1AEDC4BD01BC06CA2276DD546A93E36690B785E82439CA9',
    xpxMosaicId: '13BFC518E40549D7',
    usdtMosaicId: '4430AEFEF7E15D0C',
    bnbMosaicId: '3CC1D3CE7447B6F9',
    officialFeeCollectors: Object.freeze(['VB3QOFNGGL7DENKPBW2RO3OVIXLOVLQ5F5WLG4XE']),
  }),
  mainnet: Object.freeze({
    name: 'mainnet',
    networkType: 184,
    addressPrefix: 'X',
    generationHash: '10540AD3A1BF46B1A05D8B1CF0252BC9FB2E0B53CFD748262B0CE341CEAFEB6B',
    xpxMosaicId: '402B2F579FAEBC59',
    usdtMosaicId: '',
    bnbMosaicId: '',
    officialFeeCollectors: Object.freeze([]),
  }),
});

const FORBIDDEN_MAINNET_MOSAICS = new Set([
  '7525381A171D1E44',
  '1E5C5FADEC7B34DD',
  '4430AEFEF7E15D0C',
  '3CC1D3CE7447B6F9',
  '13BFC518E40549D7',
  '402B2F579FAEBC59',
]);

const FORBIDDEN_MAINNET_FEE_COLLECTORS = new Set([
  'XB3QOFNGGL7DENKPBW2RO3OVIXLOVLQ5F537V4JZ',
]);

const MAX_UINT64 = 18446744073709551615n;
const MAX_OFFER_DURATION_BLOCKS = 57600n;
const CLIENT_MAX_TX_FEE_ATOMIC = 2_000_000n;  // Hard 2 XPX outer maxFee cap
const CLIENT_MAX_UI_FEE_ATOMIC = 10_000_000n; // Hard 10 XPX UI fee cap
const ATOMIC_SCALE = 1_000_000;

function normalizePair(pairRaw) {
  const norm = String(pairRaw || 'xpx_usdt').trim().toLowerCase().replace('/', '_');
  if (norm === 'usdt_bnb') {
    throw new Error("Unsupported pair 'usdt_bnb': use canonical pair 'bnb_usdt' (base=BNB, quote=USDT).");
  }
  if (norm !== 'xpx_usdt' && norm !== 'xpx_bnb' && norm !== 'bnb_usdt') {
    throw new Error(`Unsupported trading pair: ${pairRaw} (expected xpx_usdt, xpx_bnb, or bnb_usdt)`);
  }
  return norm;
}

function normalizeHex16(raw) {
  return String(raw || '').replace(/^0x/i, '').trim().toUpperCase();
}

function normalizeAddress(raw) {
  return String(raw || '').replace(/[- ]/g, '').trim().toUpperCase();
}

function uint64FromDecimalStr(val) {
  const s = String(val ?? '').trim();
  if (!/^\d+$/.test(s)) {
    throw new Error(`Invalid unsigned integer for UInt64: ${s}`);
  }
  const bi = BigInt(s);
  if (bi > MAX_UINT64) {
    throw new Error(`UInt64 overflow: ${s}`);
  }
  const low = Number(bi & 0xffffffffn);
  const high = Number((bi >> 32n) & 0xffffffffn);
  return new UInt64([low, high]);
}

function uint64PositiveFromDecimalStr(val, label) {
  const bi = parsePositiveUint64BigInt(val, label);
  const low = Number(bi & 0xffffffffn);
  const high = Number((bi >> 32n) & 0xffffffffn);
  return new UInt64([low, high]);
}

function parsePositiveUint64BigInt(val, label) {
  const s = String(val ?? '').trim();
  if (!/^\d+$/.test(s)) {
    throw new Error(`Security refusal: ${label} must be a canonical unsigned integer (got ${s || 'empty'})`);
  }
  const bi = BigInt(s);
  if (bi <= 0n || bi > MAX_UINT64) {
    throw new Error(`Security refusal: ${label} (${s}) must be in [1, MAX_UINT64]`);
  }
  return bi;
}

function parseOfferTypeStrict(raw) {
  if (raw === 1 || raw === '1') return ExchangeOfferType.BUY_OFFER;
  if (raw === 0 || raw === '0') return ExchangeOfferType.SELL_OFFER;
  throw new Error(`Invalid Catapult ExchangeOfferType: ${raw} (expected 0=SELL_OFFER or 1=BUY_OFFER)`);
}

function parseBoundedOfferDuration(val, label = 'offer duration') {
  const s = String(val ?? '').trim();
  if (!/^[1-9]\d*$/.test(s)) {
    throw new Error(`Security refusal: ${label} must be a canonical positive integer (got ${s || 'empty'})`);
  }
  const bi = BigInt(s);
  if (bi <= 0n || bi > MAX_OFFER_DURATION_BLOCKS) {
    throw new Error(
      `Security refusal: ${label} (${bi.toString()}) exceeds maximum allowed duration (${MAX_OFFER_DURATION_BLOCKS.toString()} blocks)`
    );
  }
  return bi;
}

function parsePositiveDecimalToRational(value) {
  const numVal = Number(value);
  if (!Number.isFinite(numVal) || numVal <= 0) {
    throw new Error(`Security refusal: expected positive finite price (got ${value})`);
  }
  const raw = String(numVal).trim().toLowerCase();
  const [mantissa, expPart] = raw.split('e');
  const exp = expPart ? parseInt(expPart, 10) : 0;
  const dotIdx = mantissa.indexOf('.');
  let digits = dotIdx === -1 ? mantissa : mantissa.slice(0, dotIdx) + mantissa.slice(dotIdx + 1);
  const fracLen = dotIdx === -1 ? 0 : mantissa.length - dotIdx - 1;
  digits = digits.replace(/^0+/, '') || '0';
  const netExp = exp - fracLen;
  let num = BigInt(digits);
  let den = 1n;
  if (netExp >= 0) {
    num *= BigInt('1' + '0'.repeat(netExp));
  } else {
    den *= BigInt('1' + '0'.repeat(-netExp));
  }
  if (num <= 0n || den <= 0n) {
    throw new Error(`Security refusal: non-positive price rational for ${value}`);
  }
  return { num, den };
}

function toAtomicFloor(amount, decimals = 6) {
  const dec = Math.max(0, Math.min(18, Math.floor(Number(decimals))));
  const raw = typeof amount === 'string' ? amount.trim() : String(amount ?? '').trim();
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const [wholePart, fracPart = ''] = raw.split('.');
    const paddedFrac = fracPart.slice(0, dec).padEnd(dec, '0');
    const bi = BigInt(wholePart || '0') * 10n ** BigInt(dec) + BigInt(paddedFrac || '0');
    if (bi <= 0n) {
      throw new Error(`Invalid positive amount: ${amount}`);
    }
    return bi;
  }
  const n = Number(amount);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`Invalid positive amount: ${amount}`);
  }
  const scale = 10 ** dec;
  const bi = BigInt(Math.floor(n * scale + 1e-9));
  if (bi <= 0n) {
    throw new Error(`Invalid positive amount: ${amount}`);
  }
  return bi;
}

function resolveNetworkConfig(network, overrides = {}) {
  const key = String(network || 'testnet2').trim().toLowerCase();
  const base = key === 'mainnet' || key === '184' ? SIRIUS_NETWORKS.mainnet : key === 'testnet2' || key === '168' ? SIRIUS_NETWORKS.testnet2 : null;
  if (!base) {
    throw new Error(`Unsupported Sirius network '${network}' (expected 'testnet2' or 'mainnet')`);
  }
  const usdtMosaicId = normalizeHex16(overrides.usdtMosaicId || base.usdtMosaicId);
  const bnbMosaicId = normalizeHex16(overrides.bnbMosaicId || base.bnbMosaicId);

  const feeCollectors = [];
  const rawCollectors = Array.isArray(overrides.feeCollectorAddresses)
    ? overrides.feeCollectorAddresses
    : base.officialFeeCollectors;
  for (const c of rawCollectors) {
    const addr = normalizeAddress(c);
    if (!addr || !addr.startsWith(base.addressPrefix) || addr.length !== 40) continue;
    if (base.networkType === 184 && FORBIDDEN_MAINNET_FEE_COLLECTORS.has(addr)) continue;
    try {
      const decoded = RawAddress.stringToAddress(addr);
      if (decoded[0] === base.networkType && RawAddress.isValidAddress(decoded)) {
        feeCollectors.push(addr);
      }
    } catch (_) {}
  }

  return {
    name: base.name,
    networkType: base.networkType,
    addressPrefix: base.addressPrefix,
    generationHash: base.generationHash,
    xpxMosaicId: base.xpxMosaicId,
    usdtMosaicId,
    bnbMosaicId,
    officialFeeCollectors: feeCollectors,
  };
}

function resolvePinnedPairMosaics(pair, netCfg) {
  const norm = normalizePair(pair);
  const checkValid = (id, label) => {
    if (!/^[0-9A-F]{16}$/.test(id)) {
      throw new Error(`Security refusal: ${label} mosaicId is not configured for ${netCfg.name}`);
    }
    if (netCfg.networkType === 184 && FORBIDDEN_MAINNET_MOSAICS.has(id)) {
      throw new Error(`Security refusal: forbidden Testnet/native mosaicId (${id}) for Mainnet ${label}`);
    }
    return id;
  };
  if (norm === 'xpx_usdt') {
    const usdt = checkValid(netCfg.usdtMosaicId, 'USDT');
    return { is2Hop: false, quoteMosaicId: usdt, usdtMosaicId: usdt, bnbMosaicId: netCfg.bnbMosaicId };
  }
  if (norm === 'xpx_bnb') {
    const bnb = checkValid(netCfg.bnbMosaicId, 'BNB');
    return { is2Hop: false, quoteMosaicId: bnb, usdtMosaicId: netCfg.usdtMosaicId, bnbMosaicId: bnb };
  }
  const usdt = checkValid(netCfg.usdtMosaicId, 'USDT');
  const bnb = checkValid(netCfg.bnbMosaicId, 'BNB');
  if (usdt === bnb) {
    throw new Error('Security refusal: USDT and BNB mosaicIds must be distinct');
  }
  return { is2Hop: true, quoteMosaicId: usdt, usdtMosaicId: usdt, bnbMosaicId: bnb };
}

function buildSingleTransaction(desc, netType, maxFee) {
  if (desc.kind === 'EXCHANGE_OFFER') {
    if (!Array.isArray(desc.offers) || desc.offers.length === 0) {
      throw new Error('Security refusal: EXCHANGE_OFFER plan contains no offers');
    }
    const offers = desc.offers.map(
      (o) =>
        new ExchangeOffer(
          new MosaicId(o.mosaicId),
          uint64PositiveFromDecimalStr(o.mosaicAmount ?? '', 'offer mosaicAmount'),
          uint64PositiveFromDecimalStr(o.cost ?? '', 'offer cost'),
          parseOfferTypeStrict(o.type),
          PublicAccount.createFromPublicKey(String(o.ownerPublicKey || ''), netType)
        )
    );
    return ExchangeOfferTransaction.create(Deadline.create(), offers, netType, maxFee);
  }

  if (desc.kind === 'ADD_EXCHANGE_OFFER') {
    if (!Array.isArray(desc.offers) || desc.offers.length === 0) {
      throw new Error('Security refusal: ADD_EXCHANGE_OFFER plan contains no offers');
    }
    const offers = desc.offers.map(
      (o) =>
        new AddExchangeOffer(
          new MosaicId(o.mosaicId),
          uint64PositiveFromDecimalStr(o.mosaicAmount ?? '', 'add offer mosaicAmount'),
          uint64PositiveFromDecimalStr(o.cost ?? '', 'add offer cost'),
          parseOfferTypeStrict(o.type),
          uint64FromDecimalStr(parseBoundedOfferDuration(o.duration, 'offer duration').toString())
        )
    );
    return AddExchangeOfferTransaction.create(Deadline.create(), offers, netType, maxFee);
  }

  if (desc.kind === 'REMOVE_EXCHANGE_OFFER') {
    if (!Array.isArray(desc.offers) || desc.offers.length === 0) {
      throw new Error('Security refusal: REMOVE_EXCHANGE_OFFER plan contains no offers');
    }
    const offers = desc.offers.map(
      (o) =>
        new RemoveExchangeOffer(
          new MosaicId(o.mosaicId),
          parseOfferTypeStrict(o.offerType ?? o.type)
        )
    );
    return RemoveExchangeOfferTransaction.create(Deadline.create(), offers, netType, maxFee);
  }

  if (desc.kind === 'TRANSFER_UI_FEE') {
    return TransferTransaction.create(
      Deadline.create(),
      Address.createFromRawAddress(String(desc.recipientAddress || '')),
      [new Mosaic(new MosaicId(String(desc.mosaicId || '')), uint64PositiveFromDecimalStr(desc.amountAtomic || '0', 'UI fee amount'))],
      PlainMessage.create(String(desc.message || 'SiriusDEX Fee').slice(0, 128)),
      netType,
      maxFee
    );
  }

  throw new Error(`Security refusal: unsupported L1 transaction descriptor kind (${desc.kind})`);
}

/**
 * Verify every economic, mosaic, network, fee, duration, and direction bound on an unsigned
 * `txPlan` before constructing or signing any Catapult transaction.
 */
function verifyTxPlanBounds(txPlan, bounds, netCfg, signerPublicKey = '') {
  if (!txPlan || !Array.isArray(txPlan.transactions) || txPlan.transactions.length === 0) {
    throw new Error('Security refusal: empty L1 transaction plan');
  }
  if (!bounds || typeof bounds !== 'object') {
    throw new Error('Security refusal: explicit signing bounds (TRADE or CANCEL) are required');
  }
  if (Number(txPlan.networkType) !== netCfg.networkType) {
    throw new Error(`Security refusal: txPlan networkType (${txPlan.networkType}) != expected (${netCfg.networkType})`);
  }
  const genHash = String(txPlan.generationHash || '').trim().toUpperCase();
  if (genHash !== netCfg.generationHash) {
    throw new Error('Security refusal: txPlan generationHash does not match canonical Sirius network generation hash');
  }
  const maxFeeRaw = String(txPlan.maxFeeAtomic ?? '150000').trim();
  if (!/^\d+$/.test(maxFeeRaw)) {
    throw new Error(`Security refusal: malformed txPlan maxFeeAtomic (${maxFeeRaw})`);
  }
  const maxFeeBi = BigInt(maxFeeRaw);
  if (maxFeeBi <= 0n || maxFeeBi > CLIENT_MAX_TX_FEE_ATOMIC) {
    throw new Error(`Security refusal: txPlan maxFeeAtomic (${maxFeeBi}) exceeds local 2 XPX safety cap`);
  }

  // Validate UI fee & descriptor allowlist & self-match prevention
  const myPubUpper = String(signerPublicKey || '').trim().toUpperCase();
  let uiFeeCount = 0;
  let totalUiFeeXpx = 0n;
  for (const desc of txPlan.transactions) {
    if (!desc || typeof desc !== 'object') {
      throw new Error('Security refusal: malformed descriptor in txPlan');
    }
    if (desc.kind === 'EXCHANGE_OFFER' && Array.isArray(desc.offers)) {
      for (const o of desc.offers) {
        if (myPubUpper && String(o?.ownerPublicKey || '').trim().toUpperCase() === myPubUpper) {
          throw new Error('Security refusal: EXCHANGE_OFFER attempted to self-match against own resting offer');
        }
      }
    }
    if (desc.kind === 'TRANSFER_UI_FEE') {
      uiFeeCount += 1;
      if (uiFeeCount > 1) {
        throw new Error('Security refusal: multiple TRANSFER_UI_FEE instructions in one txPlan');
      }
      const feeRecipient = normalizeAddress(desc.recipientAddress);
      if (!feeRecipient || !feeRecipient.startsWith(netCfg.addressPrefix) || feeRecipient.length !== 40) {
        throw new Error(`Security refusal: invalid TRANSFER_UI_FEE recipientAddress (${desc.recipientAddress || 'empty'})`);
      }
      if (netCfg.officialFeeCollectors.length === 0) {
        throw new Error(`Security refusal: TRANSFER_UI_FEE rejected on ${netCfg.name} (no pinned feeCollectorAddresses)`);
      }
      if (!netCfg.officialFeeCollectors.includes(feeRecipient)) {
        throw new Error(`Security refusal: unpinned TRANSFER_UI_FEE recipientAddress (${feeRecipient})`);
      }
      const mHex = normalizeHex16(desc.mosaicId);
      if (mHex !== netCfg.xpxMosaicId) {
        throw new Error(`Security refusal: TRANSFER_UI_FEE attempted non-XPX mosaic (${mHex})`);
      }
      const amtStr = String(desc.amountAtomic || '').trim();
      if (!/^\d+$/.test(amtStr)) {
        throw new Error('Security refusal: TRANSFER_UI_FEE amountAtomic is malformed');
      }
      const feeBi = BigInt(amtStr);
      if (feeBi <= 0n || feeBi > CLIENT_MAX_UI_FEE_ATOMIC) {
        throw new Error(`Security refusal: TRANSFER_UI_FEE (${feeBi}) out of safe bounds`);
      }
      totalUiFeeXpx += feeBi;
    } else if (
      desc.kind !== 'EXCHANGE_OFFER' &&
      desc.kind !== 'ADD_EXCHANGE_OFFER' &&
      desc.kind !== 'REMOVE_EXCHANGE_OFFER'
    ) {
      throw new Error(`Security refusal: unexpected transaction kind (${desc.kind})`);
    }
  }

  // CANCEL intent verification
  if (bounds.intent === 'CANCEL') {
    const pinned = resolvePinnedPairMosaics(bounds.pair, netCfg);
    if (pinned.is2Hop) {
      throw new Error('Security refusal: CANCEL intent does not apply to synthetic 2-hop pair bnb_usdt');
    }
    const sideUpper = bounds.side ? String(bounds.side).trim().toUpperCase() : '';
    const expectedOfferType =
      sideUpper === 'BUY'
        ? ExchangeOfferType.SELL_OFFER
        : sideUpper === 'SELL'
          ? ExchangeOfferType.BUY_OFFER
          : null;
    for (const desc of txPlan.transactions) {
      if (desc.kind !== 'REMOVE_EXCHANGE_OFFER' || !Array.isArray(desc.offers) || desc.offers.length === 0) {
        throw new Error(`Security refusal: CANCEL intent only allows REMOVE_EXCHANGE_OFFER (got ${desc.kind})`);
      }
      for (const o of desc.offers) {
        const legMosaic = normalizeHex16(o.mosaicId);
        if (legMosaic !== pinned.quoteMosaicId) {
          throw new Error(`Security refusal: CANCEL mosaicId (${legMosaic}) != pinned (${pinned.quoteMosaicId})`);
        }
        const remType = parseOfferTypeStrict(o.offerType ?? o.type);
        if (expectedOfferType !== null && remType !== expectedOfferType) {
          throw new Error(`Security refusal: CANCEL offerType (${remType}) != expected (${expectedOfferType})`);
        }
      }
    }
    return;
  }

  // TRADE intent verification
  const side = String(bounds.side || '').trim().toUpperCase();
  if (side !== 'BUY' && side !== 'SELL') {
    throw new Error(`Security refusal: invalid TRADE side (${bounds.side})`);
  }
  const orderType = String(bounds.orderType || 'LIMIT').trim().toUpperCase();
  const isPostOnly = orderType === 'POST_ONLY';
  const isImmediateOnly = orderType === 'MARKET' || orderType === 'IOC';
  const pinned = resolvePinnedPairMosaics(bounds.pair, netCfg);
  const is2Hop = pinned.is2Hop;
  if (isPostOnly && is2Hop) {
    throw new Error('Security refusal: POST_ONLY intent is not allowed on 2-hop swaps');
  }
  const allowReplace = Boolean(bounds.allowReplace) && !isImmediateOnly && !is2Hop;

  const { num: limitNum, den: limitDen } = parsePositiveDecimalToRational(bounds.limitPrice);
  const reqBaseStr =
    typeof bounds.requestedBaseAtomic === 'bigint'
      ? bounds.requestedBaseAtomic.toString()
      : String(bounds.requestedBaseAtomic ?? '').trim();
  if (!/^\d+$/.test(reqBaseStr) || BigInt(reqBaseStr) <= 0n) {
    throw new Error(`Security refusal: invalid requestedBaseAtomic (${reqBaseStr})`);
  }
  const reqBaseBi = BigInt(reqBaseStr);

  // Catapult ExchangeOfferType pinning on XPX/Quote pairs:
  //   - Taker BUY XPX sweeps Maker ASKs (Catapult BUY_OFFER = 1); Maker resting BUY posts Catapult SELL_OFFER = 0
  //   - Taker SELL XPX sweeps Maker BIDs (Catapult SELL_OFFER = 0); Maker resting SELL posts Catapult BUY_OFFER = 1
  const expected1HopSweepOfferType = side === 'BUY' ? ExchangeOfferType.BUY_OFFER : ExchangeOfferType.SELL_OFFER;
  const expected1HopMakerOfferType = side === 'BUY' ? ExchangeOfferType.SELL_OFFER : ExchangeOfferType.BUY_OFFER;
  const pinnedHop1Mosaic = side === 'BUY' ? pinned.usdtMosaicId : pinned.bnbMosaicId;
  const pinnedHop2Mosaic = side === 'BUY' ? pinned.bnbMosaicId : pinned.usdtMosaicId;

  let totalSweepXpx = 0n;
  let totalAddXpx = 0n;
  const exchangeDescs = [];

  for (const desc of txPlan.transactions) {
    if (desc.kind === 'TRANSFER_UI_FEE') continue;

    if (desc.kind === 'REMOVE_EXCHANGE_OFFER') {
      if (is2Hop || !allowReplace) {
        throw new Error('Security refusal: unexpected REMOVE_EXCHANGE_OFFER in non-replace TRADE plan');
      }
      for (const o of desc.offers || []) {
        if (normalizeHex16(o.mosaicId) !== pinned.quoteMosaicId) {
          throw new Error('Security refusal: replace REMOVE_EXCHANGE_OFFER mosaicId mismatch');
        }
        if (parseOfferTypeStrict(o.offerType ?? o.type) !== expected1HopMakerOfferType) {
          throw new Error('Security refusal: replace REMOVE_EXCHANGE_OFFER offerType mismatch');
        }
      }
      continue;
    }

    if (desc.kind === 'EXCHANGE_OFFER') {
      if (isPostOnly) {
        throw new Error('Security refusal: POST_ONLY plan cannot contain taker EXCHANGE_OFFER legs');
      }
      if (!Array.isArray(desc.offers) || desc.offers.length === 0) {
        throw new Error('Security refusal: EXCHANGE_OFFER descriptor contains no offers');
      }
      exchangeDescs.push(desc);
      if (!is2Hop) {
        for (const o of desc.offers) {
          if (normalizeHex16(o.mosaicId) !== pinned.quoteMosaicId) {
            throw new Error('Security refusal: EXCHANGE_OFFER mosaicId mismatch');
          }
          if (parseOfferTypeStrict(o.type) !== expected1HopSweepOfferType) {
            throw new Error('Security refusal: EXCHANGE_OFFER offerType side-flipped');
          }
          const mAmt = parsePositiveUint64BigInt(o.mosaicAmount, 'EXCHANGE_OFFER mosaicAmount');
          const cost = parsePositiveUint64BigInt(o.cost, 'EXCHANGE_OFFER cost');
          totalSweepXpx += cost;
          if (side === 'BUY' && mAmt * limitDen > cost * limitNum + limitDen) {
            throw new Error(`Security refusal: BUY leg price (${Number(mAmt) / Number(cost)}) exceeds limitPrice (${bounds.limitPrice})`);
          }
          if (side === 'SELL' && (mAmt + 1n) * limitDen < cost * limitNum) {
            throw new Error(`Security refusal: SELL leg price (${Number(mAmt) / Number(cost)}) below limitPrice (${bounds.limitPrice})`);
          }
        }
      }
      continue;
    }

    if (desc.kind === 'ADD_EXCHANGE_OFFER') {
      if (is2Hop) throw new Error('Security refusal: 2-hop swap plan cannot contain ADD_EXCHANGE_OFFER');
      if (isImmediateOnly) throw new Error(`Security refusal: ${orderType} trade plan cannot post resting ADD_EXCHANGE_OFFER`);
      if (!Array.isArray(desc.offers) || desc.offers.length === 0) {
        throw new Error('Security refusal: ADD_EXCHANGE_OFFER descriptor contains no offers');
      }
      for (const o of desc.offers) {
        if (normalizeHex16(o.mosaicId) !== pinned.quoteMosaicId) {
          throw new Error('Security refusal: ADD_EXCHANGE_OFFER mosaicId mismatch');
        }
        if (parseOfferTypeStrict(o.type) !== expected1HopMakerOfferType) {
          throw new Error('Security refusal: ADD_EXCHANGE_OFFER offerType side-flipped');
        }
        const parsedDur = parseBoundedOfferDuration(o.duration, 'ADD_EXCHANGE_OFFER duration');
        if (bounds.expectedDurationBlocks !== undefined && bounds.expectedDurationBlocks !== null) {
          const expDur = parseBoundedOfferDuration(bounds.expectedDurationBlocks, 'expectedDurationBlocks');
          if (parsedDur !== expDur) {
            throw new Error(`Security refusal: duration (${parsedDur}) != expectedDurationBlocks (${expDur})`);
          }
        }
        const mAmt = parsePositiveUint64BigInt(o.mosaicAmount, 'ADD_EXCHANGE_OFFER mosaicAmount');
        const cost = parsePositiveUint64BigInt(o.cost, 'ADD_EXCHANGE_OFFER cost');
        totalAddXpx += cost;
        if (side === 'BUY' && mAmt > 1n && mAmt * limitDen > cost * limitNum) {
          throw new Error(`Security refusal: resting BUY price (${Number(mAmt) / Number(cost)}) exceeds limitPrice (${bounds.limitPrice})`);
        }
        if (side === 'SELL' && mAmt * limitDen < cost * limitNum) {
          throw new Error(`Security refusal: resting SELL price (${Number(mAmt) / Number(cost)}) below limitPrice (${bounds.limitPrice})`);
        }
      }
    }
  }

  if (is2Hop) {
    if (exchangeDescs.length !== 2) {
      throw new Error(`Security refusal: 2-hop plan must contain exactly 2 EXCHANGE_OFFER hops (got ${exchangeDescs.length})`);
    }
    let hop1MosaicSum = 0n;
    let hop1XpxReceived = 0n;
    let hop2MosaicSum = 0n;
    let hop2XpxSpent = 0n;
    for (const o of exchangeDescs[0].offers) {
      if (normalizeHex16(o.mosaicId) !== pinnedHop1Mosaic) {
        throw new Error('Security refusal: 2-hop Hop 1 mosaicId mismatch');
      }
      if (parseOfferTypeStrict(o.type) !== ExchangeOfferType.BUY_OFFER) {
        throw new Error('Security refusal: 2-hop Hop 1 offerType must be BUY_OFFER (1)');
      }
      hop1MosaicSum += parsePositiveUint64BigInt(o.mosaicAmount, '2-hop Hop 1 mosaicAmount');
      hop1XpxReceived += parsePositiveUint64BigInt(o.cost, '2-hop Hop 1 cost');
    }
    for (const o of exchangeDescs[1].offers) {
      if (normalizeHex16(o.mosaicId) !== pinnedHop2Mosaic) {
        throw new Error('Security refusal: 2-hop Hop 2 mosaicId mismatch');
      }
      if (parseOfferTypeStrict(o.type) !== ExchangeOfferType.SELL_OFFER) {
        throw new Error('Security refusal: 2-hop Hop 2 offerType must be SELL_OFFER (0)');
      }
      hop2MosaicSum += parsePositiveUint64BigInt(o.mosaicAmount, '2-hop Hop 2 mosaicAmount');
      hop2XpxSpent += parsePositiveUint64BigInt(o.cost, '2-hop Hop 2 cost');
    }
    if (hop1XpxReceived < hop2XpxSpent + totalUiFeeXpx) {
      throw new Error('Security refusal: 2-hop intermediate XPX deficit');
    }
    if (totalUiFeeXpx > 0n) {
      const roundingAllowance = hop1XpxReceived >= 5_000_000n ? 1_000_000n : 0n;
      const maxFee = (hop1XpxReceived * 100n) / 10_000n + roundingAllowance;
      if (totalUiFeeXpx > maxFee) {
        throw new Error('Security refusal: 2-hop TRANSFER_UI_FEE exceeds 1% proportional cap');
      }
    }
    const decodedBaseBnb = side === 'BUY' ? hop2MosaicSum : hop1MosaicSum;
    const decodedQuoteUsdt = side === 'BUY' ? hop1MosaicSum : hop2MosaicSum;
    if (decodedBaseBnb <= 0n || decodedQuoteUsdt <= 0n) {
      throw new Error('Security refusal: 2-hop decoded non-positive totals');
    }
    if (decodedBaseBnb > reqBaseBi) {
      throw new Error(`Security refusal: 2-hop signed BNB (${decodedBaseBnb}) exceeds requestedBaseAtomic (${reqBaseBi})`);
    }
    if (side === 'BUY' && decodedQuoteUsdt * limitDen > decodedBaseBnb * limitNum + limitDen) {
      throw new Error(`Security refusal: 2-hop BUY price (${Number(decodedQuoteUsdt) / Number(decodedBaseBnb)}) exceeds limitPrice (${bounds.limitPrice})`);
    }
    if (side === 'SELL' && (decodedQuoteUsdt + 1n) * limitDen < decodedBaseBnb * limitNum) {
      throw new Error(`Security refusal: 2-hop SELL price (${Number(decodedQuoteUsdt) / Number(decodedBaseBnb)}) below limitPrice (${bounds.limitPrice})`);
    }
    return;
  }

  const totalSignedBase = totalSweepXpx + totalAddXpx;
  if (totalSignedBase <= 0n) {
    throw new Error('Security refusal: 1-hop TRADE plan signed zero base XPX');
  }
  if (totalSignedBase > reqBaseBi) {
    throw new Error(`Security refusal: signed base XPX (${totalSignedBase}) exceeds requestedBaseAtomic (${reqBaseBi})`);
  }
  if (totalUiFeeXpx > 0n) {
    if (isPostOnly || totalSweepXpx <= 0n) {
      throw new Error('Security refusal: TRANSFER_UI_FEE is not allowed on non-sweeping / POST_ONLY maker plans');
    }
    const roundingAllowance = reqBaseBi >= 5_000_000n ? 1_000_000n : 0n;
    const maxProportional = (reqBaseBi * 100n) / 10_000n + roundingAllowance;
    if (totalUiFeeXpx > maxProportional) {
      throw new Error('Security refusal: 1-hop TRANSFER_UI_FEE exceeds 1% proportional cap');
    }
  }
}

/**
 * Verify and locally sign an unsigned `txPlan` into a Catapult SignedTransaction.
 */
function signTxPlan(signer, txPlan, bounds, netCfg) {
  if (!signer || !signer.address || !signer.publicAccount) {
    throw new Error('Invalid signer: expected a tsjs-xpx-chain-sdk Account instance');
  }
  const signerNetType = Number(signer.address.networkType);
  const cfg = netCfg || resolveNetworkConfig(signerNetType === 184 ? 'mainnet' : 'testnet2');
  if (signerNetType !== cfg.networkType) {
    throw new Error(`Signer networkType (${signerNetType}) does not match SDK network (${cfg.networkType})`);
  }
  verifyTxPlanBounds(txPlan, bounds, cfg, signer.publicKey);

  const maxFee = uint64FromDecimalStr(String(txPlan.maxFeeAtomic ?? '150000').trim());
  let tx;
  if (txPlan.transactions.length === 1) {
    tx = buildSingleTransaction(txPlan.transactions[0], cfg.networkType, maxFee);
  } else {
    const innerTxs = txPlan.transactions.map((desc) => {
      const inner = buildSingleTransaction(desc, cfg.networkType, UInt64.fromUint(0));
      return inner.toAggregateV1(signer.publicAccount);
    });
    tx = AggregateTransaction.createCompleteV1(Deadline.create(), innerTxs, cfg.networkType, [], maxFee);
  }
  return typeof signer.preV2Sign === 'function'
    ? signer.preV2Sign(tx, cfg.generationHash)
    : signer.sign(tx, cfg.generationHash);
}

class SiriusDexClient {
  /**
   * @param {object} options
   * @param {string} options.apiBase - Base URL of the Sirius DEX API (e.g. https://sirius-server.tail4843ae.ts.net)
   * @param {'testnet2'|'mainnet'} [options.network='testnet2']
   * @param {string} [options.usdtMosaicId] - Required on mainnet when trading xpx_usdt or bnb_usdt
   * @param {string} [options.bnbMosaicId] - Required on mainnet when trading xpx_bnb or bnb_usdt
   * @param {string[]} [options.feeCollectorAddresses] - Pinned fee collector addresses if UI fees are enabled
   * @param {typeof fetch} [options.fetchImpl] - Optional custom fetch implementation
   * @param {number} [options.timeoutMs=15000]
   */
  constructor(options = {}) {
    if (!options || !options.apiBase) {
      throw new Error('SiriusDexClient requires { apiBase }');
    }
    this.apiBase = String(options.apiBase).replace(/\/+$/, '');
    this.netCfg = resolveNetworkConfig(options.network || 'testnet2', {
      usdtMosaicId: options.usdtMosaicId,
      bnbMosaicId: options.bnbMosaicId,
      feeCollectorAddresses: options.feeCollectorAddresses,
    });
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    if (typeof this.fetchImpl !== 'function') {
      throw new Error('No fetch implementation available (requires Node 18+ or pass { fetchImpl })');
    }
    this.timeoutMs = Math.max(1000, Number(options.timeoutMs || 15000));
  }

  /**
   * Convenience helper to create a tsjs-xpx-chain-sdk Account from a 64-hex private key.
   */
  static accountFromPrivateKey(privateKeyHex, network = 'testnet2') {
    const cfg = resolveNetworkConfig(network);
    const clean = String(privateKeyHex || '').replace(/^0x/i, '').trim();
    if (!/^[0-9a-fA-F]{64}$/.test(clean)) {
      throw new Error('Invalid privateKeyHex: expected 64 hex characters');
    }
    return Account.createFromPrivateKey(clean, cfg.networkType, 1);
  }

  async _request(method, endpoint, body = null) {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), this.timeoutMs) : null;
    try {
      const res = await this.fetchImpl(`${this.apiBase}${endpoint}`, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
        signal: controller ? controller.signal : undefined,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.ok === false) {
        const msg = data.error || data.message || `HTTP ${res.status} on ${method} ${endpoint}`;
        const err = new Error(msg);
        err.status = res.status;
        err.code = data.code || null;
        err.response = data;
        throw err;
      }
      return data;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // --- Market Data & Account Queries ---

  getHealth() {
    return this._request('GET', '/api/clob/health');
  }

  getInfo() {
    return this._request('GET', '/api/l1-exchange/info');
  }

  getMetrics() {
    return this._request('GET', '/api/l1-exchange/metrics');
  }

  getDepth(pair = 'xpx_usdt') {
    return this._request('GET', `/api/l1-exchange/depth?pair=${encodeURIComponent(normalizePair(pair))}`);
  }

  getTicker(pair = 'xpx_usdt') {
    return this._request('GET', `/api/l1-exchange/ticker?pair=${encodeURIComponent(normalizePair(pair))}`);
  }

  getTrades(pair = 'xpx_usdt', { limit = 100 } = {}) {
    return this._request('GET', `/api/l1-exchange/trades?pair=${encodeURIComponent(normalizePair(pair))}&limit=${encodeURIComponent(limit)}`);
  }

  getCandles(pair = 'xpx_usdt', { interval = '15m', limit = 200 } = {}) {
    return this._request(
      'GET',
      `/api/l1-exchange/candles?pair=${encodeURIComponent(normalizePair(pair))}&interval=${encodeURIComponent(interval)}&limit=${encodeURIComponent(limit)}`
    );
  }

  getOffers(account, pair = null) {
    if (!account) throw new Error('account (Sirius address or 64-hex publicKey) is required');
    const q = new URLSearchParams({ account: String(account).trim() });
    if (pair) q.set('pair', normalizePair(pair));
    return this._request('GET', `/api/l1-exchange/offers?${q.toString()}`);
  }

  getOnchainBalance(addressOrPublicKey) {
    if (!addressOrPublicKey) throw new Error('addressOrPublicKey (40-char Sirius address or 64-hex publicKey) is required');
    const raw = String(addressOrPublicKey).trim();
    let plainAddr = normalizeAddress(raw);
    if (/^[0-9a-fA-F]{64}$/.test(raw)) {
      plainAddr = PublicAccount.createFromPublicKey(raw.toUpperCase(), this.netCfg.networkType).address.plain();
    }
    if (!/^[VX][A-Z2-7]{39}$/.test(plainAddr)) {
      throw new Error(`Invalid Sirius address or publicKey: ${addressOrPublicKey}`);
    }
    return this._request('GET', `/api/clob/account/onchain-balance?address=${encodeURIComponent(plainAddr)}`);
  }

  getChainTiming() {
    return this._request('GET', '/api/l1-exchange/chain-timing');
  }

  getTxStatus(hash, pair = null) {
    const q = new URLSearchParams({ hash: String(hash || '').trim().toUpperCase() });
    if (pair) q.set('pair', normalizePair(pair));
    return this._request('GET', `/api/l1-exchange/tx-status?${q.toString()}`);
  }

  getVerifiedOracle(pair = 'xpx_usdt', { side = null, limitPrice = null } = {}) {
    const q = new URLSearchParams({ pair: normalizePair(pair) });
    if (side) q.set('side', String(side).toLowerCase());
    if (limitPrice !== null && limitPrice !== undefined) q.set('limitPrice', String(limitPrice));
    return this._request('GET', `/api/l1-exchange/oracle/verified?${q.toString()}`);
  }

  getBridgeInfo() {
    return this._request('GET', '/api/bridge/info');
  }

  async waitForConfirmation(hash, { pair = null, timeoutMs = 60_000, pollIntervalMs = 2_000 } = {}) {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      const st = await this.getTxStatus(hash, pair);
      if (st.group === 'confirmed' || st.stage === 'confirmed') return st;
      if (st.group === 'failed' || st.stage === 'failed') {
        const err = new Error(`Transaction ${hash} failed on Sirius L1: ${st.status || st.error || 'FAILED'}`);
        err.txStatus = st;
        throw err;
      }
      await new Promise((r) => setTimeout(r, pollIntervalMs));
    }
    throw new Error(`Timed out waiting for Sirius L1 confirmation of ${hash} after ${timeoutMs}ms`);
  }

  // --- Unsigned Plan Builders ---

  quoteOrder(params = {}) {
    const pair = normalizePair(params.pair || 'xpx_usdt');
    const body = {
      pair,
      side: String(params.side || '').toLowerCase(),
      orderType: String(params.orderType || 'LIMIT').toUpperCase(),
      baseAmount: params.baseAmount,
      baseAmountAtomic: params.baseAmountAtomic,
      limitPrice: params.limitPrice,
      takerPublicKey: params.takerPublicKey,
      maxSlippagePct: params.maxSlippagePct,
      replaceExisting: params.replaceExisting,
      durationBlocks: params.durationBlocks,
      confirmFatFinger: params.confirmFatFinger,
    };
    return this._request('POST', '/api/l1-exchange/quote', body);
  }

  buildReplacePlan(params = {}) {
    const pair = normalizePair(params.pair || 'xpx_usdt');
    return this._request('POST', '/api/l1-exchange/replace-plan', {
      account: params.account,
      pair,
      side: String(params.side || '').toLowerCase(),
      baseAmount: params.baseAmount,
      baseAmountAtomic: params.baseAmountAtomic,
      limitPrice: params.limitPrice,
      durationBlocks: params.durationBlocks,
      orderType: params.orderType || 'POST_ONLY',
      confirmFatFinger: params.confirmFatFinger,
    });
  }

  buildCancelPlan({ account, pair = 'xpx_usdt', side }) {
    return this._request('POST', '/api/l1-exchange/cancel-plan', {
      account,
      pair: normalizePair(pair),
      side: String(side || '').toLowerCase(),
    });
  }

  // --- Verification, Local Signing & Broadcast ---

  verifyPlan(txPlan, bounds, signerPublicKey = '') {
    return verifyTxPlanBounds(txPlan, bounds, this.netCfg, signerPublicKey);
  }

  signPlan(signer, txPlan, bounds) {
    return signTxPlan(signer, txPlan, bounds, this.netCfg);
  }

  announce(signedTx, pair = 'xpx_usdt') {
    if (!signedTx || !signedTx.payload || !signedTx.hash) {
      throw new Error('signedTx must include { payload, hash }');
    }
    return this._request('POST', '/api/l1-exchange/announce', {
      payload: signedTx.payload,
      hash: signedTx.hash,
      pair: normalizePair(pair),
    });
  }

  /**
   * Broadcast a locally signed Catapult transaction directly to ANY Sirius L1 REST node
   * (zero backend dependency for transaction broadcast!).
   */
  async announceDirectToSiriusNode(siriusNodeUrl, signedTx) {
    const base = String(siriusNodeUrl || '').replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(base) || !signedTx || !signedTx.payload) {
      throw new Error('Valid http(s) siriusNodeUrl and signedTx.payload are required');
    }
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), this.timeoutMs) : null;
    try {
      const res = await this.fetchImpl(`${base}/transactions`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ payload: signedTx.payload }),
        signal: controller ? controller.signal : undefined,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(`Sirius node PUT /transactions failed (HTTP ${res.status}): ${JSON.stringify(data)}`);
      }
      return { ok: true, hash: signedTx.hash, node: base, response: data };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // --- High-Level One-Call Non-Custodial Trading Workflows ---

  /**
   * Place a resting Maker order (POST_ONLY). Refuses to sweep existing liquidity.
   */
  async makeOrder(
    signer,
    {
      pair = 'xpx_usdt',
      side,
      baseAmount,
      limitPrice,
      durationBlocks = 57600,
      replaceExisting = true,
      confirmFatFinger = false,
      waitForConfirm = false,
      directSiriusNodeUrl = null,
    }
  ) {
    return this.placeOrder(signer, {
      pair,
      side,
      orderType: 'POST_ONLY',
      baseAmount,
      limitPrice,
      durationBlocks,
      replaceExisting,
      confirmFatFinger,
      waitForConfirm,
      directSiriusNodeUrl,
    });
  }

  /**
   * Take existing liquidity (MARKET or crossing LIMIT on 1-hop pairs or atomic 2-hop bnb_usdt).
   */
  async takeOrder(
    signer,
    {
      pair = 'xpx_usdt',
      side,
      baseAmount,
      orderType = 'MARKET',
      limitPrice = undefined,
      maxSlippagePct = 2,
      confirmFatFinger = false,
      waitForConfirm = false,
      directSiriusNodeUrl = null,
    }
  ) {
    return this.placeOrder(signer, {
      pair,
      side,
      orderType,
      baseAmount,
      limitPrice,
      maxSlippagePct,
      replaceExisting: false,
      confirmFatFinger,
      waitForConfirm,
      directSiriusNodeUrl,
    });
  }

  /**
   * Full end-to-end non-custodial order placement:
   *   1. POST /api/l1-exchange/quote
   *   2. Local client-side verification of mosaic IDs, price limits, quantities, duration, fees
   *   3. Local Ed25519 signing via tsjs-xpx-chain-sdk
   *   4. Broadcast via POST /api/l1-exchange/announce (or direct Sirius node PUT /transactions)
   *   5. Optional waitForConfirmation()
   */
  async placeOrder(
    signer,
    {
      pair = 'xpx_usdt',
      side,
      orderType = 'LIMIT',
      baseAmount,
      limitPrice = undefined,
      maxSlippagePct = 2,
      durationBlocks = 57600,
      replaceExisting = false,
      confirmFatFinger = false,
      waitForConfirm = false,
      directSiriusNodeUrl = null,
    }
  ) {
    const normPair = normalizePair(pair);
    const sideUpper = String(side || '').trim().toUpperCase();
    const typeUpper = String(orderType || 'LIMIT').trim().toUpperCase();
    if (sideUpper !== 'BUY' && sideUpper !== 'SELL') {
      throw new Error(`side must be 'buy' or 'sell' (got ${side})`);
    }
    const reqBaseAtomic = toAtomicFloor(baseAmount, 6);

    const quote = await this.quoteOrder({
      pair: normPair,
      side: sideUpper.toLowerCase(),
      orderType: typeUpper,
      baseAmount,
      baseAmountAtomic: reqBaseAtomic.toString(),
      limitPrice,
      takerPublicKey: signer.publicKey,
      maxSlippagePct,
      replaceExisting,
      durationBlocks: typeUpper === 'MARKET' || typeUpper === 'IOC' ? undefined : durationBlocks,
      confirmFatFinger,
    });

    if (!quote.txPlan) {
      throw new Error(quote.error || 'Quote did not return an executable txPlan');
    }

    // Determine explicit price ceiling/floor for strict client-side pre-sign verification
    let effectiveLimitPrice = Number(limitPrice);
    if (!Number.isFinite(effectiveLimitPrice) || effectiveLimitPrice <= 0) {
      const refPrice = Number(
        quote.summary?.worstFillPrice ||
          quote.summary?.worstExecutionPrice ||
          quote.summary?.averageFillPrice ||
          0
      );
      if (!Number.isFinite(refPrice) || refPrice <= 0) {
        throw new Error('Cannot determine safe client-side price bound for MARKET quote; pass explicit limitPrice');
      }
      const slipMult = Math.max(0, Number(maxSlippagePct || 0)) / 100;
      effectiveLimitPrice = sideUpper === 'BUY' ? refPrice * (1 + slipMult) : refPrice * Math.max(0.0001, 1 - slipMult);
    }

    const bounds = {
      intent: 'TRADE',
      pair: normPair,
      side: sideUpper,
      orderType: typeUpper,
      limitPrice: effectiveLimitPrice,
      requestedBaseAtomic: reqBaseAtomic,
      allowReplace: Boolean(replaceExisting),
      expectedDurationBlocks: typeUpper === 'MARKET' || typeUpper === 'IOC' || normPair === 'bnb_usdt' ? null : durationBlocks,
    };

    const signedTx = this.signPlan(signer, quote.txPlan, bounds);
    const broadcast = directSiriusNodeUrl
      ? await this.announceDirectToSiriusNode(directSiriusNodeUrl, signedTx)
      : await this.announce(signedTx, normPair);

    const confirmation = waitForConfirm ? await this.waitForConfirmation(signedTx.hash, { pair: normPair }) : null;
    return { quote, signedTx, hash: signedTx.hash, broadcast, confirmation };
  }

  /**
   * Atomically replace an open maker order in 1 block (RemoveExchangeOffer + AddExchangeOffer AggregateComplete).
   */
  async replaceOrder(
    signer,
    {
      pair = 'xpx_usdt',
      side,
      baseAmount,
      limitPrice,
      durationBlocks = 57600,
      orderType = 'POST_ONLY',
      confirmFatFinger = false,
      waitForConfirm = false,
      directSiriusNodeUrl = null,
    }
  ) {
    const normPair = normalizePair(pair);
    const sideUpper = String(side || '').trim().toUpperCase();
    const reqBaseAtomic = toAtomicFloor(baseAmount, 6);

    const planRes = await this.buildReplacePlan({
      account: signer.publicKey,
      pair: normPair,
      side: sideUpper.toLowerCase(),
      baseAmount,
      baseAmountAtomic: reqBaseAtomic.toString(),
      limitPrice,
      durationBlocks,
      orderType,
      confirmFatFinger,
    });
    if (!planRes.txPlan) {
      throw new Error(planRes.error || 'replace-plan did not return a txPlan');
    }

    const bounds = {
      intent: 'TRADE',
      pair: normPair,
      side: sideUpper,
      orderType: String(orderType || 'POST_ONLY').toUpperCase(),
      limitPrice: Number(limitPrice),
      requestedBaseAtomic: reqBaseAtomic,
      allowReplace: true,
      expectedDurationBlocks: durationBlocks,
    };

    const signedTx = this.signPlan(signer, planRes.txPlan, bounds);
    const broadcast = directSiriusNodeUrl
      ? await this.announceDirectToSiriusNode(directSiriusNodeUrl, signedTx)
      : await this.announce(signedTx, normPair);

    const confirmation = waitForConfirm ? await this.waitForConfirmation(signedTx.hash, { pair: normPair }) : null;
    return { plan: planRes, signedTx, hash: signedTx.hash, broadcast, confirmation };
  }

  /**
   * Cancel an open resting maker order for (pair, side).
   */
  async cancelOrder(signer, { pair = 'xpx_usdt', side, waitForConfirm = false, directSiriusNodeUrl = null }) {
    const normPair = normalizePair(pair);
    const sideUpper = String(side || '').trim().toUpperCase();
    const planRes = await this.buildCancelPlan({
      account: signer.publicKey,
      pair: normPair,
      side: sideUpper.toLowerCase(),
    });
    if (!planRes.txPlan) {
      throw new Error(planRes.error || 'cancel-plan did not return a txPlan');
    }

    const bounds = { intent: 'CANCEL', pair: normPair, side: sideUpper };
    const signedTx = this.signPlan(signer, planRes.txPlan, bounds);
    const broadcast = directSiriusNodeUrl
      ? await this.announceDirectToSiriusNode(directSiriusNodeUrl, signedTx)
      : await this.announce(signedTx, normPair);

    const confirmation = waitForConfirm ? await this.waitForConfirmation(signedTx.hash, { pair: normPair }) : null;
    return { plan: planRes, signedTx, hash: signedTx.hash, broadcast, confirmation };
  }
}

module.exports = {
  SiriusDexClient,
  SIRIUS_NETWORKS,
  MAX_OFFER_DURATION_BLOCKS,
  CLIENT_MAX_TX_FEE_ATOMIC,
  CLIENT_MAX_UI_FEE_ATOMIC,
  verifyTxPlanBounds,
  signTxPlan,
  parseBoundedOfferDuration,
  normalizePair,
  toAtomicFloor,
};
