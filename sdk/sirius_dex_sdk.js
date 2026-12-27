/**
 * Sirius DEX Standalone JavaScript/TypeScript SDK (100% Non-Custodial Native L1 CLOB)
 *
 * Exposes the complete programmatic Make / Take / Replace / Cancel / Local-Verify /
 * Local-Sign / Announce / Independent-Confirm workflow for market makers, trading bots,
 * and third-party wallets.
 *
 * Security Invariants (Zero Blind Signing):
 * - Private keys NEVER leave the client process; transactions are signed locally using
 *   `tsjs-xpx-chain-sdk` (`ExchangeOffer`, `AddExchangeOffer`, `RemoveExchangeOffer`,
 *   or bundled atomic `AggregateComplete`).
 * - Independent Caller Authorization (RC16-SDK-H-01): Every trade workflow (including
 *   MARKET orders) requires an explicit, caller-approved worst-case `limitPrice` BEFORE
 *   requesting a quote. The SDK NEVER falls back to server-returned quote prices.
 * - Exact Arbitrary-Precision Decimal Verification (RC16-SDK-M-02): Canonical decimal
 *   price strings are parsed directly into exact BigInt rationals without passing
 *   through JavaScript `Number`. Strict zero-slack integer price comparisons apply by
 *   default; 1-atomic-unit quantization tolerance and UI fees require explicit opt-in
 *   and caller-approved caps (`maxUiFeeAtomic`, proportional to actual swept base).
 * - Independent Confirmation Trust Model (RC16-SDK-M-03): Separates relay acceptance
 *   (`finalized: false`) from confirmation, explicitly labels API-reported status
 *   (`trustModel: 'api_reported'`), and supports independent multi-node Sirius L1
 *   verification (`verifyConfirmationOnSiriusNodes`, checking canonical generationHash,
 *   tx hash, inclusion height, signer, and confirmation depth across distinct nodes).
 * - Transport Hardening: Mainnet enforces HTTPS and `redirect: 'error'` on all HTTP
 *   calls (explicit `allowInsecureLocalhost: true` available for local dev only).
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

const VALID_ORDER_TYPES = Object.freeze(new Set(['LIMIT', 'MARKET', 'POST_ONLY', 'IOC']));
const MAX_UINT64 = 18446744073709551615n;
const MAX_SAFE_INTEGER_BI = BigInt(Number.MAX_SAFE_INTEGER);
const MAX_OFFER_DURATION_BLOCKS = 57600n;
const MAX_CONFIRMATIONS_DEPTH = 100_000n;
const MAINNET_MIN_CONFIRMATIONS = 2n;
const TESTNET_MIN_CONFIRMATIONS = 1n;
const CLIENT_MAX_TX_FEE_ATOMIC = 2_000_000n;  // Hard 2 XPX outer maxFee cap
const CLIENT_MAX_UI_FEE_ATOMIC = 10_000_000n; // Hard 10 XPX UI fee cap
const MIN_UI_FEE_SWEEP_XPX_ATOMIC = 5_000_000n; // UI fee waived below 5 XPX swept
const MAX_DECIMAL_INPUT_LEN = 128;
const MAX_DECIMAL_EXPONENT = 60;
const VALIDATED_CONFIRM_CFG_BRAND = Symbol('SiriusValidatedConfirmationConfig');

/**
 * Typed error preserving deterministic recovery identity (`hash`, `signedTx`, `economics`,
 * `broadcast`, `phase`, `submissionState`) whenever broadcast or confirmation fails or is
 * ambiguous (RC161-SDK-M-02). Callers MUST NOT re-sign a new order when
 * `submissionState === 'UNKNOWN'` or `'ACCEPTED_UNCONFIRMED'`; check `hash` on-chain or
 * idempotently re-submit the exact same `signedTx`.
 */
class SiriusSubmissionError extends Error {
  constructor(message, { phase, submissionState, hash, signedTx, economics = null, broadcast = null, cause = null }) {
    super(message);
    this.name = 'SiriusSubmissionError';
    this.phase = phase;
    this.submissionState = submissionState;
    this.hash = hash;
    this.signedTx = signedTx;
    this.economics = economics;
    this.broadcast = broadcast;
    this.cause = cause;
    this.status = cause?.status ?? null;
    this.code = cause?.code ?? null;
  }
}

/**
 * Strictly validate caller `minConfirmations` depth BEFORE any network call (RC161-SDK-M-01).
 * Mainnet requires `>= 2`; Testnet 2 requires `>= 1`; rejects NaN, Infinity, fractions,
 * non-canonical strings, booleans, unsafe integers, and out-of-range values.
 */
function parseMinConfirmationsStrict(raw, networkName = 'testnet2') {
  const minAllowed = networkName === 'mainnet' ? MAINNET_MIN_CONFIRMATIONS : TESTNET_MIN_CONFIRMATIONS;
  if (raw === undefined || raw === null) {
    return minAllowed;
  }
  let bi;
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw)) {
      throw new Error(`Security refusal: minConfirmations must be a safe positive integer (got ${raw})`);
    }
    bi = BigInt(raw);
  } else if (typeof raw === 'bigint') {
    bi = raw;
  } else if (typeof raw === 'string') {
    const s = raw.trim();
    if (!/^[1-9]\d*$/.test(s)) {
      throw new Error(`Security refusal: minConfirmations must be a canonical positive integer (got '${raw}')`);
    }
    bi = BigInt(s);
  } else {
    throw new Error(`Security refusal: minConfirmations has invalid type (${typeof raw})`);
  }
  if (bi < minAllowed || bi > MAX_CONFIRMATIONS_DEPTH) {
    throw new Error(
      `Security refusal: minConfirmations (${bi.toString()}) out of allowed range [${minAllowed.toString()}, ${MAX_CONFIRMATIONS_DEPTH.toString()}] for ${networkName}`
    );
  }
  return bi;
}

/**
 * Strictly validate an optional Boolean flag (RC162-SDK-M-01).
 * Accepts ONLY `undefined` (returns `defaultValue`), `true`, or `false`.
 * Rejects `null`, strings (e.g. `"false"`, `"true"`), numbers (`0`, `1`), objects, and arrays
 * so malformed runtime configuration can NEVER accidentally enable weaker trust/rounding/transport modes.
 */
function parseStrictBoolean(raw, defaultValue, label) {
  if (raw === undefined) return defaultValue;
  if (typeof raw !== 'boolean') {
    throw new Error(`Security refusal: ${label} must be a strict boolean (got ${raw === null ? 'null' : typeof raw})`);
  }
  return raw;
}

const PRE_ADMISSION_REJECT_CODES = Object.freeze(
  new Set([
    'INVALID_PAYLOAD',
    'INVALID_TX_HASH',
    'INVALID_SIGNATURE',
    'TX_HASH_MISMATCH',
    'UNSUPPORTED_PAIR',
    'MALFORMED_JSON',
    'PAYLOAD_TOO_LARGE',
  ])
);

const PRE_ADMISSION_REJECT_PATTERNS = Object.freeze([
  /^Invalid signed Catapult transaction hex payload$/i,
  /^Invalid transaction hash format$/i,
  /^Invalid Ed25519 signature on signed Catapult transaction payload$/i,
  /^Transaction hash mismatch:/i,
  /^Invalid JSON payload$/i,
  /^Request body too large$/i,
  /^Unsupported trading pair:/i,
]);

const AMBIGUOUS_OR_DUPLICATE_BROADCAST_PATTERNS = Object.freeze([
  /already\s+(?:known|exists|announced|submitted|in\s+cache|processed|seen|pending)/i,
  /\bduplicate\b/i,
  /\bconflict\b/i,
  /\bHTTP\s+\d{3}\s+on\s+https?:\/\//i,
  /all\s+(?:broadcast|sirius)\s+nodes?\s+failed/i,
  /\b(?:timeout|timed\s*out|abort(?:ed)?|econnreset|econnrefused|etimedout|socket\s+hang\s+up)\b/i,
]);

/**
 * Conservatively classify a broadcast failure into `'REJECTED'` or `'UNKNOWN'` (RC162-SDK-R-01).
 *
 * Defaults to `'UNKNOWN'` for ALL transport failures, `409 Conflict`, duplicate/already-known
 * responses, upstream relay/node errors, and unspecified HTTP `4xx` responses.
 * Returns `'REJECTED'` ONLY for explicitly documented, pre-admission structural/signature
 * validation rejections before any Sirius node broadcast attempt.
 *
 * Callers MUST never infer absence of on-chain inclusion from HTTP status alone and MUST
 * reconcile any previously attempted transaction hash on independent Sirius nodes before
 * signing a replacement order.
 */
function classifyBroadcastFailure(err) {
  const httpStatus = Number(err?.status || 0);
  if (httpStatus !== 400 && httpStatus !== 422) {
    return 'UNKNOWN';
  }
  const code = String(err?.code || err?.response?.code || '').trim().toUpperCase();
  const rawRespError =
    typeof err?.response?.error === 'string'
      ? err.response.error.trim()
      : typeof err?.response?.message === 'string'
        ? err.response.message.trim()
        : '';
  const errMsg = typeof err?.message === 'string' ? err.message.trim() : '';
  const combined = `${code} ${rawRespError} ${errMsg}`;

  if (
    code.includes('DUPLICATE') ||
    code.includes('CONFLICT') ||
    code.includes('ALREADY') ||
    AMBIGUOUS_OR_DUPLICATE_BROADCAST_PATTERNS.some((re) => re.test(combined))
  ) {
    return 'UNKNOWN';
  }
  if (code && PRE_ADMISSION_REJECT_CODES.has(code)) {
    return 'REJECTED';
  }
  const primaryText = rawRespError || errMsg;
  if (primaryText && PRE_ADMISSION_REJECT_PATTERNS.some((re) => re.test(primaryText))) {
    return 'REJECTED';
  }
  return 'UNKNOWN';
}

function parsePositiveSafeTimeoutMs(raw, defaultMs, label) {
  if (raw === undefined || raw === null) return defaultMs;
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw <= 0) {
    throw new Error(`Security refusal: ${label} must be a positive safe integer in milliseconds (got ${raw})`);
  }
  return raw;
}

function normalizePair(pairRaw) {
  const norm = String(pairRaw || '').trim().toLowerCase().replace('/', '_');
  if (!norm) {
    throw new Error('Trading pair is required (expected xpx_usdt, xpx_bnb, or bnb_usdt)');
  }
  if (norm === 'usdt_bnb') {
    throw new Error("Unsupported pair 'usdt_bnb': use canonical pair 'bnb_usdt' (base=BNB, quote=USDT).");
  }
  if (norm !== 'xpx_usdt' && norm !== 'xpx_bnb' && norm !== 'bnb_usdt') {
    throw new Error(`Unsupported trading pair: ${pairRaw} (expected xpx_usdt, xpx_bnb, or bnb_usdt)`);
  }
  return norm;
}

function parseOrderTypeStrict(raw, defaultValue = null) {
  if ((raw === undefined || raw === null || raw === '') && defaultValue !== null) {
    return defaultValue;
  }
  const norm = String(raw ?? '').trim().toUpperCase();
  if (!VALID_ORDER_TYPES.has(norm)) {
    throw new Error(`Security refusal: unsupported orderType '${raw}' (expected LIMIT, MARKET, POST_ONLY, or IOC)`);
  }
  return norm;
}

function parseSideStrict(raw) {
  const norm = String(raw ?? '').trim().toUpperCase();
  if (norm !== 'BUY' && norm !== 'SELL') {
    throw new Error(`Security refusal: invalid order side '${raw}' (expected BUY or SELL)`);
  }
  return norm;
}

function normalizeHex16(raw) {
  return String(raw || '').replace(/^0x/i, '').trim().toUpperCase();
}

function normalizeAddress(raw) {
  return String(raw || '').replace(/[- ]/g, '').trim().toUpperCase();
}

function parsePositiveUint64BigInt(val, label) {
  const s = typeof val === 'bigint' ? val.toString() : String(val ?? '').trim();
  if (!/^\d+$/.test(s)) {
    throw new Error(`Security refusal: ${label} must be a canonical unsigned integer (got ${s || 'empty'})`);
  }
  const bi = BigInt(s);
  if (bi <= 0n || bi > MAX_UINT64) {
    throw new Error(`Security refusal: ${label} (${s}) must be in [1, MAX_UINT64]`);
  }
  return bi;
}

function parseNonNegativeUint64BigInt(val, label) {
  const s = typeof val === 'bigint' ? val.toString() : String(val ?? '').trim();
  if (!/^\d+$/.test(s)) {
    throw new Error(`Security refusal: ${label} must be a canonical non-negative integer (got ${s || 'empty'})`);
  }
  const bi = BigInt(s);
  if (bi < 0n || bi > MAX_UINT64) {
    throw new Error(`Security refusal: ${label} (${s}) exceeds uint64 range`);
  }
  return bi;
}

function uint64FromBigInt(bi) {
  if (typeof bi !== 'bigint' || bi < 0n || bi > MAX_UINT64) {
    throw new Error(`UInt64 out of range: ${bi}`);
  }
  const low = Number(bi & 0xffffffffn);
  const high = Number((bi >> 32n) & 0xffffffffn);
  return new UInt64([low, high]);
}

function uint64FromDecimalStr(val) {
  return uint64FromBigInt(parseNonNegativeUint64BigInt(val, 'UInt64'));
}

function uint64PositiveFromDecimalStr(val, label) {
  return uint64FromBigInt(parsePositiveUint64BigInt(val, label));
}

function u64DtoToBigInt(dto) {
  if (Array.isArray(dto) && dto.length === 2) {
    const lo = Number(dto[0]);
    const hi = Number(dto[1]);
    if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < 0 || hi < 0 || lo > 0xffffffff || hi > 0xffffffff) {
      throw new Error(`Invalid u64 DTO pair: ${JSON.stringify(dto)}`);
    }
    return BigInt(lo >>> 0) + (BigInt(hi >>> 0) << 32n);
  }
  if (typeof dto === 'string' && /^\d+$/.test(dto.trim())) {
    return parseNonNegativeUint64BigInt(dto.trim(), 'u64');
  }
  if (typeof dto === 'number' && Number.isSafeInteger(dto) && dto >= 0) {
    return BigInt(dto);
  }
  throw new Error(`Unsupported u64 DTO format: ${JSON.stringify(dto)}`);
}

function parseOfferTypeStrict(raw) {
  if (raw === 1 || raw === '1') return ExchangeOfferType.BUY_OFFER;
  if (raw === 0 || raw === '0') return ExchangeOfferType.SELL_OFFER;
  throw new Error(`Invalid Catapult ExchangeOfferType: ${raw} (expected 0=SELL_OFFER or 1=BUY_OFFER)`);
}

function parseBoundedOfferDuration(val, label = 'offer duration') {
  const s = typeof val === 'bigint' ? val.toString() : String(val ?? '').trim();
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

/**
 * Parse a positive decimal string (or finite positive JS number) DIRECTLY into an exact
 * arbitrary-precision BigInt rational `{ num, den, raw }` WITHOUT passing string inputs
 * through JavaScript `Number` (RC16-SDK-M-02).
 */
function parsePositiveDecimalToRational(value, label = 'limitPrice') {
  if (value === null || value === undefined || typeof value === 'boolean' || typeof value === 'object') {
    throw new Error(`Security refusal: ${label} must be a positive canonical decimal string or number`);
  }
  let raw;
  if (typeof value === 'string') {
    raw = value.trim();
  } else if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error(`Security refusal: ${label} must be a positive finite number (got ${value})`);
    }
    raw = String(value);
  } else {
    throw new Error(`Security refusal: ${label} has unsupported type (${typeof value})`);
  }

  if (!raw || raw.length > MAX_DECIMAL_INPUT_LEN) {
    throw new Error(`Security refusal: ${label} is empty or exceeds ${MAX_DECIMAL_INPUT_LEN} characters`);
  }
  const m = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(raw);
  if (!m) {
    throw new Error(`Security refusal: ${label} is not a canonical positive decimal (${raw})`);
  }
  const intPart = m[1];
  const fracPart = m[2] || '';
  const exp = m[3] ? parseInt(m[3], 10) : 0;
  if (!Number.isSafeInteger(exp) || Math.abs(exp) > MAX_DECIMAL_EXPONENT) {
    throw new Error(`Security refusal: ${label} exponent out of safe bounds (${exp})`);
  }

  const digits = (intPart + fracPart).replace(/^0+/, '');
  if (!digits) {
    throw new Error(`Security refusal: ${label} must be strictly positive (got ${raw})`);
  }
  const netExp = exp - fracPart.length;
  let num = BigInt(digits);
  let den = 1n;
  if (netExp >= 0) {
    num *= 10n ** BigInt(netExp);
  } else {
    den *= 10n ** BigInt(-netExp);
  }
  if (num <= 0n || den <= 0n) {
    throw new Error(`Security refusal: non-positive rational for ${label}`);
  }
  return { num, den, raw };
}

/**
 * Convert a positive decimal string or finite positive number to floored atomic BigInt
 * without floating-point precision loss for canonical decimal strings.
 */
function toAtomicFloor(amount, decimals = 6) {
  const dec = Math.floor(Number(decimals));
  if (!Number.isInteger(dec) || dec < 0 || dec > 18) {
    throw new Error(`Invalid decimals: ${decimals}`);
  }
  const { num, den } = parsePositiveDecimalToRational(amount, 'amount');
  const scaled = (num * 10n ** BigInt(dec)) / den;
  if (scaled <= 0n || scaled > MAX_UINT64) {
    throw new Error(`Invalid atomic amount (must be in [1, MAX_UINT64], got ${scaled})`);
  }
  return scaled;
}

function validateEndpointUrl(rawUrl, { networkName = 'testnet2', allowInsecureLocalhost = false, label = 'endpoint URL' } = {}) {
  const strictAllowInsecure = parseStrictBoolean(allowInsecureLocalhost, false, 'allowInsecureLocalhost');
  if (typeof rawUrl !== 'string') {
    throw new Error(`Security refusal: ${label} must be a non-empty URL string`);
  }
  const s = rawUrl.trim();
  if (!s) {
    throw new Error(`Security refusal: ${label} is required`);
  }
  let parsed;
  try {
    parsed = new URL(s);
  } catch (_) {
    throw new Error(`Security refusal: invalid ${label} (${s})`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Security refusal: ${label} must not embed credentials`);
  }
  const proto = parsed.protocol.toLowerCase();
  if (proto !== 'https:' && proto !== 'http:') {
    throw new Error(`Security refusal: ${label} must use https:// or http:// (got ${proto})`);
  }
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (!host) {
    throw new Error(`Security refusal: ${label} missing hostname`);
  }
  const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
  if (networkName === 'mainnet' && proto !== 'https:') {
    if (!(strictAllowInsecure === true && isLoopback)) {
      throw new Error(
        `Security refusal: Mainnet ${label} MUST use https:// (got ${s}; set allowInsecureLocalhost: true only for local loopback dev)`
      );
    }
  }
  return { normalized: s.replace(/\/+$/, ''), hostname: host };
}

function dedupeDistinctHostUrls(urls, opts) {
  if (!Array.isArray(urls)) {
    throw new Error(`Security refusal: ${opts?.label || 'endpoint URL'} list must be an array`);
  }
  const out = [];
  const seenHosts = new Set();
  for (const raw of urls) {
    if (typeof raw !== 'string' || !raw.trim()) {
      throw new Error(`Security refusal: ${opts?.label || 'endpoint URL'} entries must be non-empty URL strings`);
    }
    const { normalized, hostname } = validateEndpointUrl(raw.trim(), opts);
    if (seenHosts.has(hostname)) continue;
    seenHosts.add(hostname);
    out.push(Object.freeze({ url: normalized, hostname }));
  }
  return Object.freeze(out);
}

function resolveNetworkConfig(network, overrides = {}) {
  const key = String(network || 'testnet2').trim().toLowerCase();
  const base =
    key === 'mainnet' || key === '184'
      ? SIRIUS_NETWORKS.mainnet
      : key === 'testnet2' || key === '168'
        ? SIRIUS_NETWORKS.testnet2
        : null;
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
          uint64FromBigInt(parseBoundedOfferDuration(o.duration, 'offer duration'))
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
 * Exact BigInt price comparison helper.
 * Default (`allowOneAtomicUnitRounding = false`): strict zero-slack rational bound.
 * When explicitly opted in (`allowOneAtomicUnitRounding = true`): permits at most 1 atomic
 * unit (10^-6) quantization slack on Catapult integer offer amounts.
 */
function assertPriceWithinLimit({ side, quoteAtomic, baseAtomic, limitNum, limitDen, limitRaw, allowOneAtomicUnitRounding, context }) {
  if (side === 'BUY') {
    const allowedMax = allowOneAtomicUnitRounding
      ? baseAtomic * limitNum + limitDen
      : baseAtomic * limitNum;
    if (quoteAtomic * limitDen > allowedMax) {
      throw new Error(
        `Security refusal: ${context} BUY price (${quoteAtomic.toString()}/${baseAtomic.toString()}) exceeds limitPrice (${limitRaw})`
      );
    }
  } else {
    const lhs = allowOneAtomicUnitRounding ? (quoteAtomic + 1n) * limitDen : quoteAtomic * limitDen;
    if (lhs < baseAtomic * limitNum) {
      throw new Error(
        `Security refusal: ${context} SELL price (${quoteAtomic.toString()}/${baseAtomic.toString()}) is below limitPrice (${limitRaw})`
      );
    }
  }
}

/**
 * Verify every economic, mosaic, network, fee, duration, and direction bound on an unsigned
 * `txPlan` before constructing or signing any Catapult transaction.
 *
 * Returns exact decoded BigInt economics for caller auditing/logging.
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
  const maxFeeBi = parsePositiveUint64BigInt(txPlan.maxFeeAtomic ?? '150000', 'txPlan maxFeeAtomic');
  if (maxFeeBi > CLIENT_MAX_TX_FEE_ATOMIC) {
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
      const feeBi = parsePositiveUint64BigInt(desc.amountAtomic, 'TRANSFER_UI_FEE amountAtomic');
      if (feeBi > CLIENT_MAX_UI_FEE_ATOMIC) {
        throw new Error(`Security refusal: TRANSFER_UI_FEE (${feeBi}) exceeds 10 XPX hard cap`);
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
    const sideUpper = bounds.side ? parseSideStrict(bounds.side) : '';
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
    return {
      intent: 'CANCEL',
      signedBaseAtomic: 0n,
      signedQuoteAtomic: 0n,
      sweepBaseAtomic: 0n,
      addBaseAtomic: 0n,
      sweepQuoteAtomic: 0n,
      addQuoteAtomic: 0n,
      maxFeeAtomic: maxFeeBi,
      uiFeeAtomic: 0n,
    };
  }

  // TRADE intent verification
  if (bounds.intent !== undefined && bounds.intent !== 'TRADE') {
    throw new Error(`Security refusal: unsupported bounds intent (${bounds.intent})`);
  }
  const side = parseSideStrict(bounds.side);
  const orderType = parseOrderTypeStrict(bounds.orderType, 'LIMIT');
  const isPostOnly = orderType === 'POST_ONLY';
  const isImmediateOnly = orderType === 'MARKET' || orderType === 'IOC';
  const pinned = resolvePinnedPairMosaics(bounds.pair, netCfg);
  const is2Hop = pinned.is2Hop;
  if (isPostOnly && is2Hop) {
    throw new Error('Security refusal: POST_ONLY intent is not allowed on 2-hop swaps');
  }
  const allowReplace = parseStrictBoolean(bounds.allowReplace, false, 'bounds.allowReplace') && !isImmediateOnly && !is2Hop;
  const allowOneAtomicUnitRounding = parseStrictBoolean(
    bounds.allowOneAtomicUnitRounding,
    false,
    'bounds.allowOneAtomicUnitRounding'
  );
  const allowWholeXpxUiFeeRounding = parseStrictBoolean(
    bounds.allowWholeXpxUiFeeRounding,
    false,
    'bounds.allowWholeXpxUiFeeRounding'
  );

  const { num: limitNum, den: limitDen, raw: limitRaw } = parsePositiveDecimalToRational(
    bounds.limitPrice,
    'bounds.limitPrice'
  );
  const reqBaseBi = parsePositiveUint64BigInt(bounds.requestedBaseAtomic, 'bounds.requestedBaseAtomic');

  // Caller-approved explicit UI fee ceiling (defaults to 0n — zero unapproved fees!)
  const maxUiFeeBi =
    bounds.maxUiFeeAtomic !== undefined && bounds.maxUiFeeAtomic !== null
      ? parseNonNegativeUint64BigInt(bounds.maxUiFeeAtomic, 'bounds.maxUiFeeAtomic')
      : 0n;
  if (maxUiFeeBi > CLIENT_MAX_UI_FEE_ATOMIC) {
    throw new Error(`Security refusal: bounds.maxUiFeeAtomic (${maxUiFeeBi}) exceeds 10 XPX hard cap`);
  }
  if (totalUiFeeXpx > maxUiFeeBi) {
    throw new Error(
      `Security refusal: TRANSFER_UI_FEE (${totalUiFeeXpx}) exceeds caller-approved maxUiFeeAtomic (${maxUiFeeBi})`
    );
  }

  // Optional explicit total quote cash-flow limits
  const maxTotalQuoteSpendBi =
    bounds.maxTotalQuoteSpendAtomic !== undefined && bounds.maxTotalQuoteSpendAtomic !== null
      ? parsePositiveUint64BigInt(bounds.maxTotalQuoteSpendAtomic, 'bounds.maxTotalQuoteSpendAtomic')
      : null;
  const minTotalQuoteReceiveBi =
    bounds.minTotalQuoteReceiveAtomic !== undefined && bounds.minTotalQuoteReceiveAtomic !== null
      ? parsePositiveUint64BigInt(bounds.minTotalQuoteReceiveAtomic, 'bounds.minTotalQuoteReceiveAtomic')
      : null;

  // Catapult ExchangeOfferType pinning on XPX/Quote pairs:
  //   - Taker BUY XPX sweeps Maker ASKs (Catapult BUY_OFFER = 1); Maker resting BUY posts Catapult SELL_OFFER = 0
  //   - Taker SELL XPX sweeps Maker BIDs (Catapult SELL_OFFER = 0); Maker resting SELL posts Catapult BUY_OFFER = 1
  const expected1HopSweepOfferType = side === 'BUY' ? ExchangeOfferType.BUY_OFFER : ExchangeOfferType.SELL_OFFER;
  const expected1HopMakerOfferType = side === 'BUY' ? ExchangeOfferType.SELL_OFFER : ExchangeOfferType.BUY_OFFER;
  const pinnedHop1Mosaic = side === 'BUY' ? pinned.usdtMosaicId : pinned.bnbMosaicId;
  const pinnedHop2Mosaic = side === 'BUY' ? pinned.bnbMosaicId : pinned.usdtMosaicId;

  let totalSweepXpx = 0n;
  let totalSweepQuote = 0n;
  let totalAddXpx = 0n;
  let totalAddQuote = 0n;
  const exchangeDescs = [];

  for (const desc of txPlan.transactions) {
    if (desc.kind === 'TRANSFER_UI_FEE') continue;

    if (desc.kind === 'REMOVE_EXCHANGE_OFFER') {
      if (is2Hop || !allowReplace) {
        throw new Error('Security refusal: unexpected REMOVE_EXCHANGE_OFFER in non-replace TRADE plan');
      }
      if (!Array.isArray(desc.offers) || desc.offers.length === 0) {
        throw new Error('Security refusal: replace REMOVE_EXCHANGE_OFFER contains no offers');
      }
      for (const o of desc.offers) {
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
          totalSweepQuote += mAmt;
          assertPriceWithinLimit({
            side,
            quoteAtomic: mAmt,
            baseAtomic: cost,
            limitNum,
            limitDen,
            limitRaw,
            allowOneAtomicUnitRounding,
            context: '1-hop sweep',
          });
        }
      }
      continue;
    }

    if (desc.kind === 'ADD_EXCHANGE_OFFER') {
      if (is2Hop) throw new Error('Security refusal: 2-hop swap plan cannot contain ADD_EXCHANGE_OFFER');
      if (isImmediateOnly) {
        throw new Error(`Security refusal: ${orderType} trade plan cannot post resting ADD_EXCHANGE_OFFER`);
      }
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
        totalAddQuote += mAmt;
        assertPriceWithinLimit({
          side,
          quoteAtomic: mAmt,
          baseAtomic: cost,
          limitNum,
          limitDen,
          limitRaw,
          allowOneAtomicUnitRounding,
          context: 'resting',
        });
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
      if (hop1XpxReceived < MIN_UI_FEE_SWEEP_XPX_ATOMIC) {
        throw new Error(
          `Security refusal: 2-hop TRANSFER_UI_FEE not allowed when executed bridge XPX (${hop1XpxReceived}) < 5 XPX`
        );
      }
      const roundingAllowance = allowWholeXpxUiFeeRounding ? 1_000_000n : 0n;
      const maxFee = (hop1XpxReceived * 100n) / 10_000n + roundingAllowance;
      if (totalUiFeeXpx > maxFee) {
        throw new Error(
          `Security refusal: 2-hop TRANSFER_UI_FEE (${totalUiFeeXpx}) exceeds 1% of actual executed bridge XPX (${maxFee})`
        );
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
    assertPriceWithinLimit({
      side,
      quoteAtomic: decodedQuoteUsdt,
      baseAtomic: decodedBaseBnb,
      limitNum,
      limitDen,
      limitRaw,
      allowOneAtomicUnitRounding,
      context: '2-hop',
    });
    if (side === 'BUY' && maxTotalQuoteSpendBi !== null && decodedQuoteUsdt > maxTotalQuoteSpendBi) {
      throw new Error(
        `Security refusal: 2-hop quote spend (${decodedQuoteUsdt}) exceeds maxTotalQuoteSpendAtomic (${maxTotalQuoteSpendBi})`
      );
    }
    if (side === 'SELL' && minTotalQuoteReceiveBi !== null && decodedQuoteUsdt < minTotalQuoteReceiveBi) {
      throw new Error(
        `Security refusal: 2-hop quote receive (${decodedQuoteUsdt}) is below minTotalQuoteReceiveAtomic (${minTotalQuoteReceiveBi})`
      );
    }
    return {
      intent: 'TRADE',
      signedBaseAtomic: decodedBaseBnb,
      signedQuoteAtomic: decodedQuoteUsdt,
      sweepBaseAtomic: decodedBaseBnb,
      addBaseAtomic: 0n,
      sweepQuoteAtomic: decodedQuoteUsdt,
      addQuoteAtomic: 0n,
      maxFeeAtomic: maxFeeBi,
      uiFeeAtomic: totalUiFeeXpx,
    };
  }

  const totalSignedBase = totalSweepXpx + totalAddXpx;
  const totalSignedQuote = totalSweepQuote + totalAddQuote;
  if (totalSignedBase <= 0n) {
    throw new Error('Security refusal: 1-hop TRADE plan signed zero base XPX');
  }
  if (totalSignedBase > reqBaseBi) {
    throw new Error(`Security refusal: signed base XPX (${totalSignedBase}) exceeds requestedBaseAtomic (${reqBaseBi})`);
  }
  // Note: On mixed sweep+rest LIMIT orders, signedQuoteAtomic = sweepQuoteAtomic (immediate) + addQuoteAtomic (resting potential exposure).
  if (side === 'BUY' && maxTotalQuoteSpendBi !== null && totalSignedQuote > maxTotalQuoteSpendBi) {
    throw new Error(
      `Security refusal: 1-hop signed quote exposure (${totalSignedQuote}) exceeds maxTotalQuoteSpendAtomic (${maxTotalQuoteSpendBi})`
    );
  }
  if (side === 'SELL' && minTotalQuoteReceiveBi !== null && totalSignedQuote < minTotalQuoteReceiveBi) {
    throw new Error(
      `Security refusal: 1-hop signed quote exposure (${totalSignedQuote}) is below minTotalQuoteReceiveAtomic (${minTotalQuoteReceiveBi})`
    );
  }
  if (totalUiFeeXpx > 0n) {
    if (isPostOnly || totalSweepXpx <= 0n) {
      throw new Error('Security refusal: TRANSFER_UI_FEE is not allowed on non-sweeping / POST_ONLY maker plans');
    }
    if (totalSweepXpx < MIN_UI_FEE_SWEEP_XPX_ATOMIC) {
      throw new Error(
        `Security refusal: TRANSFER_UI_FEE not allowed when actual swept XPX (${totalSweepXpx}) < 5 XPX`
      );
    }
    // RC16-SDK-M-02: Tie proportional UI fee cap strictly to ACTUAL swept base (totalSweepXpx), never requested size!
    const roundingAllowance = allowWholeXpxUiFeeRounding ? 1_000_000n : 0n;
    const maxProportional = (totalSweepXpx * 100n) / 10_000n + roundingAllowance;
    if (totalUiFeeXpx > maxProportional) {
      throw new Error(
        `Security refusal: 1-hop TRANSFER_UI_FEE (${totalUiFeeXpx}) exceeds 1% of actual swept XPX (${maxProportional})`
      );
    }
  }

  return {
    intent: 'TRADE',
    signedBaseAtomic: totalSignedBase,
    signedQuoteAtomic: totalSignedQuote,
    sweepBaseAtomic: totalSweepXpx,
    addBaseAtomic: totalAddXpx,
    sweepQuoteAtomic: totalSweepQuote,
    addQuoteAtomic: totalAddQuote,
    maxFeeAtomic: maxFeeBi,
    uiFeeAtomic: totalUiFeeXpx,
  };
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
   * @param {string} options.apiBase - Base URL of the Sirius DEX API (HTTPS required on mainnet)
   * @param {'testnet2'|'mainnet'} [options.network='testnet2']
   * @param {string} [options.usdtMosaicId] - Required on mainnet when trading xpx_usdt or bnb_usdt
   * @param {string} [options.bnbMosaicId] - Required on mainnet when trading xpx_bnb or bnb_usdt
   * @param {string[]} [options.feeCollectorAddresses] - Pinned fee collector addresses if UI fees are enabled
   * @param {string[]} [options.siriusNodeUrls] - Trusted distinct Sirius L1 nodes for independent confirmation verification
   * @param {boolean} [options.allowInsecureLocalhost=false] - Allow http://localhost on mainnet for local dev/SSH tunnels
   * @param {typeof fetch} [options.fetchImpl] - Optional custom fetch implementation
   * @param {number} [options.timeoutMs=15000]
   */
  constructor(options = {}) {
    if (!options || !options.apiBase) {
      throw new Error('SiriusDexClient requires { apiBase }');
    }
    this.netCfg = resolveNetworkConfig(options.network || 'testnet2', {
      usdtMosaicId: options.usdtMosaicId,
      bnbMosaicId: options.bnbMosaicId,
      feeCollectorAddresses: options.feeCollectorAddresses,
    });
    this.allowInsecureLocalhost = parseStrictBoolean(options.allowInsecureLocalhost, false, 'allowInsecureLocalhost');
    this.apiBase = validateEndpointUrl(options.apiBase, {
      networkName: this.netCfg.name,
      allowInsecureLocalhost: this.allowInsecureLocalhost,
      label: 'apiBase',
    }).normalized;
    if (options.siriusNodeUrls === undefined || options.siriusNodeUrls === null) {
      this.siriusNodeUrls = Object.freeze([]);
    } else if (!Array.isArray(options.siriusNodeUrls)) {
      throw new Error(
        `Security refusal: siriusNodeUrls must be an array of endpoint URLs (got ${typeof options.siriusNodeUrls})`
      );
    } else {
      this.siriusNodeUrls = dedupeDistinctHostUrls(options.siriusNodeUrls, {
        networkName: this.netCfg.name,
        allowInsecureLocalhost: this.allowInsecureLocalhost,
        label: 'siriusNodeUrl',
      });
    }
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

  async _fetchJsonWithTimeout(url, { method = 'GET', body = null } = {}) {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), this.timeoutMs) : null;
    try {
      const res = await this.fetchImpl(url, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
        redirect: 'error',
        signal: controller ? controller.signal : undefined,
      });
      const data = await res.json().catch(() => ({}));
      return { res, data };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async _request(method, endpoint, body = null) {
    const { res, data } = await this._fetchJsonWithTimeout(`${this.apiBase}${endpoint}`, { method, body });
    if (!res.ok || data.ok === false) {
      const msg = data.error || data.message || `HTTP ${res.status} on ${method} ${endpoint}`;
      const err = new Error(msg);
      err.status = res.status;
      err.code = data.code || null;
      err.response = data;
      throw err;
    }
    return data;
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
    return this._request(
      'GET',
      `/api/l1-exchange/trades?pair=${encodeURIComponent(normalizePair(pair))}&limit=${encodeURIComponent(limit)}`
    );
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

  /**
   * Query DEX API-reported transaction status (RC161-SDK-L-01).
   * Explicitly labeled `trustModel: 'api_reported'` and `verifiedOnChain: false`.
   * NEVER fabricates the evidence hash; normalizes missing/mismatched response hash,
   * missing/invalid height on confirmed, or contradictory group/stage fields to `UNKNOWN`,
   * while preserving `rawResponse` separately.
   */
  async getTxStatus(hash, pair = null) {
    const cleanHash = String(hash || '').trim().toUpperCase();
    if (!/^[0-9A-F]{64}$/.test(cleanHash)) {
      throw new Error('Invalid 64-hex transaction hash');
    }
    const q = new URLSearchParams({ hash: cleanHash });
    if (pair) q.set('pair', normalizePair(pair));
    const res = await this._request('GET', `/api/l1-exchange/tx-status?${q.toString()}`);

    const rawHashVal = typeof res?.hash === 'string' ? res.hash.trim().toUpperCase() : '';
    const reportedHash = /^[0-9A-F]{64}$/.test(rawHashVal) ? rawHashVal : null;
    const hashMatched = reportedHash !== null && reportedHash === cleanHash;

    let validHeight = null;
    if (typeof res?.height === 'number' && Number.isSafeInteger(res.height) && res.height > 0) {
      validHeight = res.height;
    } else if (typeof res?.height === 'string' && /^[1-9]\d*$/.test(res.height.trim())) {
      const hBi = BigInt(res.height.trim());
      if (hBi <= MAX_SAFE_INTEGER_BI) validHeight = Number(hBi);
    }

    const group = String(res?.group ?? '').trim().toLowerCase();
    const stage = String(res?.stage ?? '').trim().toLowerCase();
    const saysConfirmed = group === 'confirmed' || stage === 'confirmed';
    const saysFailed = group === 'failed' || stage === 'failed';
    const saysPending = group === 'unconfirmed' || stage === 'unconfirmed' || stage === 'broadcasting';

    let status = 'UNKNOWN';
    let reason = null;
    let height = null;

    if (!hashMatched) {
      status = 'UNKNOWN';
      reason = reportedHash === null ? 'MISSING_RESPONSE_HASH' : 'MISMATCHED_RESPONSE_HASH';
    } else if ((saysConfirmed && saysFailed) || (saysConfirmed && saysPending) || (saysFailed && saysPending)) {
      status = 'UNKNOWN';
      reason = 'CONTRADICTORY_API_STATUS';
    } else if (saysConfirmed) {
      if (validHeight !== null) {
        status = 'API_REPORTED_CONFIRMED';
        height = validHeight;
      } else {
        status = 'UNKNOWN';
        reason = 'MISSING_OR_INVALID_HEIGHT';
      }
    } else if (saysFailed) {
      status = 'API_REPORTED_FAILED';
      height = validHeight;
    } else if (saysPending) {
      status = 'API_REPORTED_PENDING';
    } else {
      status = 'UNKNOWN';
      reason = 'UNRECOGNIZED_API_STATE';
    }

    return {
      status,
      trustModel: 'api_reported',
      verifiedOnChain: false,
      requestedHash: cleanHash,
      reportedHash,
      hashMatched,
      height,
      reason,
      rawResponse: res,
    };
  }

  getVerifiedOracle(pair = 'xpx_usdt', { side = null, limitPrice = null } = {}) {
    const q = new URLSearchParams({ pair: normalizePair(pair) });
    if (side) q.set('side', parseSideStrict(side).toLowerCase());
    if (limitPrice !== null && limitPrice !== undefined) {
      q.set('limitPrice', parsePositiveDecimalToRational(limitPrice, 'limitPrice').raw);
    }
    return this._request('GET', `/api/l1-exchange/oracle/verified?${q.toString()}`);
  }

  getBridgeInfo() {
    return this._request('GET', '/api/bridge/info');
  }

  /**
   * Resolve per-call `siriusNodeUrls` override consistently across preflight and verification
   * (RC162-SDK-L-01):
   * - `undefined` or `null` inherits constructor `this.siriusNodeUrls`.
   * - Any non-array override or explicit empty array `[]` is rejected immediately so preflight
   *   and verification can never disagree.
   */
  _resolveSiriusNodeUrlsOverride(siriusNodeUrls) {
    if (siriusNodeUrls === undefined || siriusNodeUrls === null) {
      return this.siriusNodeUrls;
    }
    if (!Array.isArray(siriusNodeUrls)) {
      throw new Error(
        `Security refusal: siriusNodeUrls override must be an array of endpoint URLs (got ${typeof siriusNodeUrls})`
      );
    }
    if (siriusNodeUrls.length === 0) {
      throw new Error(
        'Security refusal: explicit siriusNodeUrls override cannot be empty (omit or pass null/undefined to inherit client defaults, or provide valid node URLs)'
      );
    }
    return dedupeDistinctHostUrls(siriusNodeUrls, {
      networkName: this.netCfg.name,
      allowInsecureLocalhost: this.allowInsecureLocalhost,
      label: 'siriusNodeUrl',
    });
  }

  /**
   * Validate confirmation options BEFORE signing/broadcasting or issuing any network call
   * (RC161-SDK-M-01, RC161-SDK-M-02, RC162-SDK-M-01, RC162-SDK-L-01).
   * Returns a frozen normalized configuration object reused identically by polling.
   */
  _validateConfirmationConfig(opts = {}) {
    if (opts !== undefined && opts !== null && (typeof opts !== 'object' || Array.isArray(opts))) {
      throw new Error('Security refusal: confirmOptions must be a plain object');
    }
    const {
      pair = null,
      siriusNodeUrls = null,
      minConfirmations = null,
      expectedSignerPublicKey = null,
      allowUnverifiedApiStatus = false,
      timeoutMs = 60_000,
      pollIntervalMs = 2_000,
    } = opts || {};

    const strictAllowApiStatus = parseStrictBoolean(
      allowUnverifiedApiStatus,
      false,
      'confirmOptions.allowUnverifiedApiStatus'
    );
    const safeTimeoutMs = parsePositiveSafeTimeoutMs(timeoutMs, 60_000, 'confirmOptions.timeoutMs');
    const safePollIntervalMs = parsePositiveSafeTimeoutMs(pollIntervalMs, 2_000, 'confirmOptions.pollIntervalMs');
    const expSigner =
      expectedSignerPublicKey !== null && expectedSignerPublicKey !== undefined
        ? String(expectedSignerPublicKey).trim().toUpperCase()
        : null;
    if (expSigner !== null && !/^[0-9A-F]{64}$/.test(expSigner)) {
      throw new Error('Security refusal: expectedSignerPublicKey must be a 64-hex public key');
    }

    const nodes = this._resolveSiriusNodeUrlsOverride(siriusNodeUrls);

    if (nodes.length > 0) {
      const requiredNodes = this.netCfg.name === 'mainnet' ? 2 : 1;
      const reqConfsBi = parseMinConfirmationsStrict(minConfirmations, this.netCfg.name);
      if (nodes.length < requiredNodes) {
        throw new Error(
          `Security refusal: ${this.netCfg.name} independent confirmation requires >=${requiredNodes} distinct siriusNodeUrls (got ${nodes.length})`
        );
      }
      return Object.freeze({
        [VALIDATED_CONFIRM_CFG_BRAND]: true,
        mode: 'independent_sirius_nodes',
        pair,
        nodes,
        requiredNodes,
        reqConfsBi,
        expectedSignerPublicKey: expSigner,
        allowUnverifiedApiStatus: strictAllowApiStatus,
        timeoutMs: safeTimeoutMs,
        pollIntervalMs: safePollIntervalMs,
      });
    }

    if (this.netCfg.name === 'mainnet' && strictAllowApiStatus !== true) {
      throw new Error(
        'Security refusal: Mainnet waitForConfirmation requires >=2 trusted distinct siriusNodeUrls (or explicitly call waitForApiReportedStatus / pass allowUnverifiedApiStatus: true)'
      );
    }
    if (minConfirmations !== null && minConfirmations !== undefined) {
      parseMinConfirmationsStrict(minConfirmations, this.netCfg.name);
    }
    return Object.freeze({
      [VALIDATED_CONFIRM_CFG_BRAND]: true,
      mode: 'api_reported',
      pair,
      nodes: Object.freeze([]),
      requiredNodes: 0,
      reqConfsBi: null,
      expectedSignerPublicKey: expSigner,
      allowUnverifiedApiStatus: strictAllowApiStatus,
      timeoutMs: safeTimeoutMs,
      pollIntervalMs: safePollIntervalMs,
    });
  }

  /**
   * Independent Sirius L1 multi-node confirmation verification (RC16-SDK-M-03, RC161-SDK-M-01, RC162-SDK-L-01).
   * Strictly validates `minConfirmations` (Mainnet >= 2, Testnet 2 >= 1) and `siriusNodeUrls` override
   * BEFORE any network call, retains BigInt safely for block heights & confirmations, and requires
   * cross-node consensus.
   */
  async verifyConfirmationOnSiriusNodes(
    hash,
    {
      siriusNodeUrls = null,
      minConfirmations = null,
      expectedSignerPublicKey = null,
    } = {}
  ) {
    const cleanHash = String(hash || '').trim().toUpperCase();
    if (!/^[0-9A-F]{64}$/.test(cleanHash)) {
      throw new Error('Invalid 64-hex transaction hash');
    }
    // Validate minConfirmations, signer, and node override BEFORE issuing any network request!
    const reqConfsBi = parseMinConfirmationsStrict(minConfirmations, this.netCfg.name);
    const expSigner =
      expectedSignerPublicKey !== null && expectedSignerPublicKey !== undefined
        ? String(expectedSignerPublicKey).trim().toUpperCase()
        : null;
    if (expSigner !== null && !/^[0-9A-F]{64}$/.test(expSigner)) {
      throw new Error('Security refusal: expectedSignerPublicKey must be a 64-hex public key');
    }
    const nodes = this._resolveSiriusNodeUrlsOverride(siriusNodeUrls);
    return this._verifyConfirmationWithValidatedNodes(cleanHash, {
      nodes,
      reqConfsBi,
      expSigner,
    });
  }

  async _verifyConfirmationWithValidatedNodes(cleanHash, { nodes, reqConfsBi, expSigner }) {
    const requiredNodes = this.netCfg.name === 'mainnet' ? 2 : 1;
    if (nodes.length < requiredNodes) {
      return {
        status: 'UNKNOWN',
        verifiedOnChain: false,
        trustModel: 'independent_sirius_nodes',
        hash: cleanHash,
        agreeingNodes: 0,
        requiredNodes,
        confirmations: 0,
        confirmationsStr: '0',
        requiredConfirmations: Number(reqConfsBi),
        reason: `INSUFFICIENT_DISTINCT_SIRIUS_NODES (have ${nodes.length}, need ${requiredNodes})`,
      };
    }

    const observations = [];
    let rejectedUnsafeHeight = false;
    for (const node of nodes) {
      try {
        const [blk1, chHeight, txRes] = await Promise.all([
          this._fetchJsonWithTimeout(`${node.url}/block/1`),
          this._fetchJsonWithTimeout(`${node.url}/chain/height`),
          this._fetchJsonWithTimeout(`${node.url}/transactions/confirmed/${cleanHash}`),
        ]);
        if (!blk1.res.ok || !chHeight.res.ok || !txRes.res.ok) continue;

        const nodeGenHash = String(blk1.data?.meta?.generationHash || '').trim().toUpperCase();
        if (nodeGenHash !== this.netCfg.generationHash) continue;

        const chainHeight = u64DtoToBigInt(chHeight.data?.height);
        const metaHash = String(txRes.data?.meta?.hash || '').trim().toUpperCase();
        if (metaHash !== cleanHash) continue;

        const txHeight = u64DtoToBigInt(txRes.data?.meta?.height);
        if (txHeight <= 0n || txHeight > chainHeight) continue;
        const confirmationsBi = chainHeight - txHeight + 1n;
        if (txHeight > MAX_SAFE_INTEGER_BI || chainHeight > MAX_SAFE_INTEGER_BI || confirmationsBi > MAX_SAFE_INTEGER_BI) {
          rejectedUnsafeHeight = true;
          continue;
        }

        const txObj = txRes.data?.transaction || {};
        const versionNum = Number(txObj.version);
        if (!Number.isInteger(versionNum) || ((versionNum >>> 24) & 0xff) !== this.netCfg.networkType) continue;

        const txSigner = String(txObj.signer || '').trim().toUpperCase();
        if (!/^[0-9A-F]{64}$/.test(txSigner)) continue;
        if (expSigner && txSigner !== expSigner) continue;

        observations.push({
          hostname: node.hostname,
          txHeight,
          chainHeight,
          txSigner,
          confirmationsBi,
        });
      } catch (_) {}
    }

    if (observations.length < requiredNodes) {
      const minObsBi =
        observations.length > 0
          ? observations.reduce((m, o) => (o.confirmationsBi < m ? o.confirmationsBi : m), observations[0].confirmationsBi)
          : 0n;
      return {
        status: 'UNKNOWN',
        verifiedOnChain: false,
        trustModel: 'independent_sirius_nodes',
        hash: cleanHash,
        agreeingNodes: observations.length,
        requiredNodes,
        confirmations: Number(minObsBi),
        confirmationsStr: minObsBi.toString(),
        requiredConfirmations: Number(reqConfsBi),
        reason: rejectedUnsafeHeight ? 'UNSAFE_BLOCK_HEIGHT' : 'NOT_ENOUGH_CONFIRMING_NODES',
      };
    }

    // Group observations by (txHeight, txSigner) to require strict consensus
    const groups = new Map();
    for (const obs of observations) {
      const key = `${obs.txHeight.toString()}:${obs.txSigner}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(obs);
    }
    let bestGroup = [];
    for (const g of groups.values()) {
      if (g.length > bestGroup.length) bestGroup = g;
    }
    if (bestGroup.length < requiredNodes) {
      return {
        status: 'UNKNOWN',
        verifiedOnChain: false,
        trustModel: 'independent_sirius_nodes',
        hash: cleanHash,
        agreeingNodes: bestGroup.length,
        requiredNodes,
        confirmations: 0,
        confirmationsStr: '0',
        requiredConfirmations: Number(reqConfsBi),
        reason: 'NODE_CONSENSUS_DISAGREEMENT',
      };
    }

    const minObservedConfsBi = bestGroup.reduce(
      (m, o) => (o.confirmationsBi < m ? o.confirmationsBi : m),
      bestGroup[0].confirmationsBi
    );
    if (minObservedConfsBi < reqConfsBi) {
      return {
        status: 'UNKNOWN',
        verifiedOnChain: false,
        trustModel: 'independent_sirius_nodes',
        hash: cleanHash,
        height: Number(bestGroup[0].txHeight),
        heightStr: bestGroup[0].txHeight.toString(),
        signer: bestGroup[0].txSigner,
        agreeingNodes: bestGroup.length,
        requiredNodes,
        confirmations: Number(minObservedConfsBi),
        confirmationsStr: minObservedConfsBi.toString(),
        requiredConfirmations: Number(reqConfsBi),
        reason: `INSUFFICIENT_CONFIRMATIONS (${minObservedConfsBi.toString()} < ${reqConfsBi.toString()})`,
      };
    }

    return {
      status: 'CONFIRMED',
      verifiedOnChain: true,
      trustModel: 'independent_sirius_nodes',
      hash: cleanHash,
      height: Number(bestGroup[0].txHeight),
      heightStr: bestGroup[0].txHeight.toString(),
      signer: bestGroup[0].txSigner,
      confirmations: Number(minObservedConfsBi),
      confirmationsStr: minObservedConfsBi.toString(),
      requiredConfirmations: Number(reqConfsBi),
      agreeingNodes: bestGroup.length,
      requiredNodes,
    };
  }

  /**
   * Poll DEX API `/api/l1-exchange/tx-status` using the normalized API status contract.
   * Explicitly labeled `trustModel: 'api_reported'` and `verifiedOnChain: false`.
   */
  async waitForApiReportedStatus(hash, { pair = null, timeoutMs = 60_000, pollIntervalMs = 2_000 } = {}) {
    const cleanHash = String(hash || '').trim().toUpperCase();
    if (!/^[0-9A-F]{64}$/.test(cleanHash)) {
      throw new Error('Invalid 64-hex transaction hash');
    }
    const safeTimeoutMs = parsePositiveSafeTimeoutMs(timeoutMs, 60_000, 'timeoutMs');
    const safePollMs = parsePositiveSafeTimeoutMs(pollIntervalMs, 2_000, 'pollIntervalMs');
    const started = Date.now();
    let lastStatus = null;
    while (Date.now() - started < safeTimeoutMs) {
      const st = await this.getTxStatus(cleanHash, pair);
      lastStatus = st;
      if (st.status === 'API_REPORTED_CONFIRMED') {
        return st;
      }
      if (st.status === 'API_REPORTED_FAILED') {
        const rawErr = st.rawResponse?.status || st.rawResponse?.error || 'FAILED';
        const err = new Error(`Transaction ${cleanHash} API-reported failed: ${rawErr}`);
        err.status = 'API_REPORTED_FAILED';
        err.txStatus = st;
        throw err;
      }
      await new Promise((r) => setTimeout(r, safePollMs));
    }
    const err = new Error(
      `Timed out (UNKNOWN) waiting for API-reported status of ${cleanHash} after ${safeTimeoutMs}ms (${lastStatus?.reason || 'timeout'})`
    );
    err.status = 'UNKNOWN';
    err.lastStatus = lastStatus;
    throw err;
  }

  async _waitWithValidatedConfig(cleanHash, cfg) {
    if (cfg.mode === 'independent_sirius_nodes') {
      const started = Date.now();
      let lastCheck = null;
      while (Date.now() - started < cfg.timeoutMs) {
        const check = await this._verifyConfirmationWithValidatedNodes(cleanHash, {
          nodes: cfg.nodes,
          reqConfsBi: cfg.reqConfsBi,
          expSigner: cfg.expectedSignerPublicKey,
        });
        lastCheck = check;
        if (check.status === 'CONFIRMED' && check.verifiedOnChain === true) {
          return check;
        }
        await new Promise((r) => setTimeout(r, cfg.pollIntervalMs));
      }
      const err = new Error(
        `Confirmation status UNKNOWN for ${cleanHash} after ${cfg.timeoutMs}ms (${lastCheck?.reason || 'timeout'})`
      );
      err.status = 'UNKNOWN';
      err.lastCheck = lastCheck;
      throw err;
    }

    return this.waitForApiReportedStatus(cleanHash, {
      pair: cfg.pair,
      timeoutMs: cfg.timeoutMs,
      pollIntervalMs: cfg.pollIntervalMs,
    });
  }

  /**
   * Wait for confirmation:
   * - Validates and freezes confirmation configuration ONCE BEFORE polling.
   * - When `siriusNodeUrls` is provided (or configured in constructor), performs INDEPENDENT
   *   multi-node Sirius L1 verification (`verifiedOnChain: true`).
   * - On Mainnet without `siriusNodeUrls`, refuses to claim confirmed unless the caller
   *   explicitly passes literal boolean `allowUnverifiedApiStatus: true` (labeled `trustModel: 'api_reported'`).
   */
  async waitForConfirmation(hash, opts = {}) {
    const cleanHash = String(hash || '').trim().toUpperCase();
    if (!/^[0-9A-F]{64}$/.test(cleanHash)) {
      throw new Error('Invalid 64-hex transaction hash');
    }
    const cfg = this._validateConfirmationConfig(opts);
    return this._waitWithValidatedConfig(cleanHash, cfg);
  }

  // --- Unsigned Plan Builders ---

  quoteOrder(params = {}) {
    const pair = normalizePair(params.pair || 'xpx_usdt');
    const body = {
      pair,
      side: parseSideStrict(params.side).toLowerCase(),
      orderType: parseOrderTypeStrict(params.orderType, 'LIMIT'),
      baseAmount: params.baseAmount,
      baseAmountAtomic: params.baseAmountAtomic,
      limitPrice: params.limitPrice,
      takerPublicKey: params.takerPublicKey,
      maxSlippagePct: params.maxSlippagePct,
      replaceExisting:
        params.replaceExisting === undefined
          ? undefined
          : parseStrictBoolean(params.replaceExisting, false, 'replaceExisting'),
      durationBlocks: params.durationBlocks,
      confirmFatFinger:
        params.confirmFatFinger === undefined
          ? undefined
          : parseStrictBoolean(params.confirmFatFinger, false, 'confirmFatFinger'),
    };
    return this._request('POST', '/api/l1-exchange/quote', body);
  }

  buildReplacePlan(params = {}) {
    const pair = normalizePair(params.pair || 'xpx_usdt');
    return this._request('POST', '/api/l1-exchange/replace-plan', {
      account: params.account,
      pair,
      side: parseSideStrict(params.side).toLowerCase(),
      baseAmount: params.baseAmount,
      baseAmountAtomic: params.baseAmountAtomic,
      limitPrice: params.limitPrice,
      durationBlocks: params.durationBlocks,
      orderType: parseOrderTypeStrict(params.orderType, 'POST_ONLY'),
      confirmFatFinger:
        params.confirmFatFinger === undefined
          ? undefined
          : parseStrictBoolean(params.confirmFatFinger, false, 'confirmFatFinger'),
    });
  }

  buildCancelPlan({ account, pair = 'xpx_usdt', side }) {
    return this._request('POST', '/api/l1-exchange/cancel-plan', {
      account,
      pair: normalizePair(pair),
      side: parseSideStrict(side).toLowerCase(),
    });
  }

  // --- Verification, Local Signing & Broadcast ---

  verifyPlan(txPlan, bounds, signerPublicKey = '') {
    return verifyTxPlanBounds(txPlan, bounds, this.netCfg, signerPublicKey);
  }

  signPlan(signer, txPlan, bounds) {
    return signTxPlan(signer, txPlan, bounds, this.netCfg);
  }

  /**
   * Announce a locally signed transaction via the DEX parallel-broadcast relay.
   * NOTE: Relay HTTP 200 means accepted for broadcast (`finalized: false`), NOT on-chain finality!
   */
  async announce(signedTx, pair = 'xpx_usdt') {
    if (!signedTx || !signedTx.payload || !signedTx.hash) {
      throw new Error('signedTx must include { payload, hash }');
    }
    const resp = await this._request('POST', '/api/l1-exchange/announce', {
      payload: signedTx.payload,
      hash: signedTx.hash,
      pair: normalizePair(pair),
    });
    return {
      ...resp,
      accepted: true,
      finalized: false,
      hash: signedTx.hash,
    };
  }

  /**
   * Broadcast a locally signed Catapult transaction directly to ANY Sirius L1 REST node
   * (zero backend dependency for transaction broadcast!).
   * NOTE: HTTP 200 means node accepted packet (`finalized: false`), NOT on-chain finality!
   */
  async announceDirectToSiriusNode(siriusNodeUrl, signedTx) {
    if (!signedTx || !signedTx.payload || !signedTx.hash) {
      throw new Error('signedTx.payload and signedTx.hash are required');
    }
    const { normalized: base } = validateEndpointUrl(siriusNodeUrl, {
      networkName: this.netCfg.name,
      allowInsecureLocalhost: this.allowInsecureLocalhost,
      label: 'siriusNodeUrl',
    });
    const { res, data } = await this._fetchJsonWithTimeout(`${base}/transactions`, {
      method: 'PUT',
      body: { payload: signedTx.payload },
    });
    if (!res.ok) {
      const err = new Error(`Sirius node PUT /transactions failed (HTTP ${res.status}): ${JSON.stringify(data)}`);
      err.status = res.status;
      err.response = data;
      throw err;
    }
    return {
      ok: true,
      accepted: true,
      finalized: false,
      hash: signedTx.hash,
      node: base,
      response: data,
    };
  }

  /**
   * Submit an already-signed transaction with full recovery identity preserved on errors
   * (RC161-SDK-M-02 & RC162-SDK-R-01). Never re-signs; callers MUST reconcile `err.hash`
   * on independent Sirius nodes before replacing any previously attempted transaction.
   * Ambiguous, duplicate/conflict (`409`), upstream relay, or unspecified `4xx` responses
   * default conservatively to `submissionState: 'UNKNOWN'`.
   */
  async submitSigned(
    signedTx,
    {
      pair = 'xpx_usdt',
      directSiriusNodeUrl = null,
      waitForConfirm = false,
      confirmOptions = null,
      expectedSignerPublicKey = null,
      economics = null,
      _validatedConfirmCfg = null,
    } = {}
  ) {
    if (!signedTx || !signedTx.payload || !signedTx.hash) {
      throw new Error('signedTx must include { payload, hash }');
    }
    const cleanHash = String(signedTx.hash).trim().toUpperCase();
    if (!/^[0-9A-F]{64}$/.test(cleanHash)) {
      throw new Error('Invalid 64-hex transaction hash on signedTx');
    }
    const normPair = normalizePair(pair);
    const strictWaitForConfirm = parseStrictBoolean(waitForConfirm, false, 'waitForConfirm');
    if (directSiriusNodeUrl) {
      validateEndpointUrl(directSiriusNodeUrl, {
        networkName: this.netCfg.name,
        allowInsecureLocalhost: this.allowInsecureLocalhost,
        label: 'directSiriusNodeUrl',
      });
    }
    if (confirmOptions !== null && confirmOptions !== undefined && (typeof confirmOptions !== 'object' || Array.isArray(confirmOptions))) {
      throw new Error('Security refusal: confirmOptions must be a plain object');
    }
    const hasTrustedCfg =
      Boolean(_validatedConfirmCfg) && _validatedConfirmCfg[VALIDATED_CONFIRM_CFG_BRAND] === true;
    const validatedConfirmCfg = strictWaitForConfirm
      ? hasTrustedCfg
        ? _validatedConfirmCfg
        : this._validateConfirmationConfig({
            pair: normPair,
            expectedSignerPublicKey,
            ...(confirmOptions || {}),
          })
      : null;

    let broadcast;
    try {
      broadcast = directSiriusNodeUrl
        ? await this.announceDirectToSiriusNode(directSiriusNodeUrl, signedTx)
        : await this.announce(signedTx, normPair);
    } catch (err) {
      const submissionState = classifyBroadcastFailure(err);
      throw new SiriusSubmissionError(
        `Broadcast ${submissionState === 'REJECTED' ? 'rejected pre-admission' : 'outcome UNKNOWN'} for tx ${signedTx.hash}: ${err?.message || err}`,
        {
          phase: 'announce',
          submissionState,
          hash: signedTx.hash,
          signedTx,
          economics,
          broadcast: null,
          cause: err,
        }
      );
    }

    let confirmation = null;
    if (strictWaitForConfirm && validatedConfirmCfg) {
      try {
        confirmation = await this._waitWithValidatedConfig(cleanHash, validatedConfirmCfg);
      } catch (err) {
        throw new SiriusSubmissionError(
          `Broadcast accepted but confirmation failed/UNKNOWN for tx ${signedTx.hash}: ${err?.message || err}`,
          {
            phase: 'confirm',
            submissionState: 'ACCEPTED_UNCONFIRMED',
            hash: signedTx.hash,
            signedTx,
            economics,
            broadcast,
            cause: err,
          }
        );
      }
    }

    return {
      signedTx,
      hash: signedTx.hash,
      economics,
      broadcast,
      confirmation,
    };
  }

  // --- Explicit Two-Phase Prepare (Verify + Local Sign, Zero Broadcast) ---

  /**
   * Prepare (quote + verify bounds + sign locally) an order WITHOUT broadcasting,
   * returning durable `{ quote, signedTx, hash, economics, bounds, pair }` so callers
   * can persist recovery identity before calling `submitSigned(...)`.
   */
  async prepareOrder(
    signer,
    {
      pair = 'xpx_usdt',
      side,
      orderType = 'LIMIT',
      baseAmount,
      limitPrice,
      maxSlippagePct = 2,
      durationBlocks = 57600,
      replaceExisting = false,
      maxUiFeeAtomic = 0n,
      allowWholeXpxUiFeeRounding = false,
      allowOneAtomicUnitRounding = false,
      maxTotalQuoteSpendAtomic = null,
      minTotalQuoteReceiveAtomic = null,
      confirmFatFinger = false,
    }
  ) {
    if (!signer || !signer.address || !signer.publicAccount) {
      throw new Error('Invalid signer: expected a tsjs-xpx-chain-sdk Account instance');
    }
    const strictReplaceExisting = parseStrictBoolean(replaceExisting, false, 'replaceExisting');
    const strictAllowWholeXpxUiFeeRounding = parseStrictBoolean(
      allowWholeXpxUiFeeRounding,
      false,
      'allowWholeXpxUiFeeRounding'
    );
    const strictAllowOneAtomicUnitRounding = parseStrictBoolean(
      allowOneAtomicUnitRounding,
      false,
      'allowOneAtomicUnitRounding'
    );
    const strictConfirmFatFinger = parseStrictBoolean(confirmFatFinger, false, 'confirmFatFinger');
    const normPair = normalizePair(pair);
    const sideUpper = parseSideStrict(side);
    const typeUpper = parseOrderTypeStrict(orderType, 'LIMIT');
    const reqBaseAtomic = toAtomicFloor(baseAmount, 6);
    const { raw: validatedLimitRaw } = parsePositiveDecimalToRational(limitPrice, 'limitPrice');
    const isImmediateOnly = typeUpper === 'MARKET' || typeUpper === 'IOC';
    const validatedDuration =
      isImmediateOnly || normPair === 'bnb_usdt'
        ? null
        : Number(parseBoundedOfferDuration(durationBlocks, 'durationBlocks'));
    const validatedMaxUiFee = parseNonNegativeUint64BigInt(maxUiFeeAtomic, 'maxUiFeeAtomic');
    if (validatedMaxUiFee > CLIENT_MAX_UI_FEE_ATOMIC) {
      throw new Error(`Security refusal: maxUiFeeAtomic (${validatedMaxUiFee}) exceeds 10 XPX hard cap`);
    }

    const quote = await this.quoteOrder({
      pair: normPair,
      side: sideUpper.toLowerCase(),
      orderType: typeUpper,
      baseAmount: typeof baseAmount === 'string' ? baseAmount.trim() : baseAmount,
      baseAmountAtomic: reqBaseAtomic.toString(),
      limitPrice: typeUpper === 'MARKET' && normPair !== 'bnb_usdt' ? undefined : validatedLimitRaw,
      takerPublicKey: signer.publicKey,
      maxSlippagePct,
      replaceExisting: strictReplaceExisting,
      durationBlocks: validatedDuration === null ? undefined : validatedDuration,
      confirmFatFinger: strictConfirmFatFinger,
    });

    if (!quote.txPlan) {
      throw new Error(quote.error || 'Quote did not return an executable txPlan');
    }

    const bounds = {
      intent: 'TRADE',
      pair: normPair,
      side: sideUpper,
      orderType: typeUpper,
      limitPrice: validatedLimitRaw,
      requestedBaseAtomic: reqBaseAtomic,
      allowReplace: strictReplaceExisting,
      expectedDurationBlocks: validatedDuration,
      maxUiFeeAtomic: validatedMaxUiFee,
      allowWholeXpxUiFeeRounding: strictAllowWholeXpxUiFeeRounding,
      allowOneAtomicUnitRounding: strictAllowOneAtomicUnitRounding,
      maxTotalQuoteSpendAtomic,
      minTotalQuoteReceiveAtomic,
    };

    const economics = this.verifyPlan(quote.txPlan, bounds, signer.publicKey);
    const signedTx = this.signPlan(signer, quote.txPlan, bounds);
    return { quote, signedTx, hash: signedTx.hash, economics, bounds, pair: normPair };
  }

  /**
   * Prepare (build replace plan + verify bounds + sign locally) WITHOUT broadcasting.
   */
  async prepareReplace(
    signer,
    {
      pair = 'xpx_usdt',
      side,
      baseAmount,
      limitPrice,
      durationBlocks = 57600,
      orderType = 'POST_ONLY',
      allowOneAtomicUnitRounding = false,
      maxTotalQuoteSpendAtomic = null,
      minTotalQuoteReceiveAtomic = null,
      confirmFatFinger = false,
    }
  ) {
    if (!signer || !signer.address || !signer.publicAccount) {
      throw new Error('Invalid signer: expected a tsjs-xpx-chain-sdk Account instance');
    }
    const strictAllowOneAtomicUnitRounding = parseStrictBoolean(
      allowOneAtomicUnitRounding,
      false,
      'allowOneAtomicUnitRounding'
    );
    const strictConfirmFatFinger = parseStrictBoolean(confirmFatFinger, false, 'confirmFatFinger');
    const normPair = normalizePair(pair);
    const sideUpper = parseSideStrict(side);
    const typeUpper = parseOrderTypeStrict(orderType, 'POST_ONLY');
    if (typeUpper !== 'POST_ONLY' && typeUpper !== 'LIMIT') {
      throw new Error(`Security refusal: replaceOrder only supports POST_ONLY or LIMIT (got ${typeUpper})`);
    }
    const reqBaseAtomic = toAtomicFloor(baseAmount, 6);
    const { raw: validatedLimitRaw } = parsePositiveDecimalToRational(limitPrice, 'limitPrice');
    const validatedDuration = Number(parseBoundedOfferDuration(durationBlocks, 'durationBlocks'));

    const planRes = await this.buildReplacePlan({
      account: signer.publicKey,
      pair: normPair,
      side: sideUpper.toLowerCase(),
      baseAmount: typeof baseAmount === 'string' ? baseAmount.trim() : baseAmount,
      baseAmountAtomic: reqBaseAtomic.toString(),
      limitPrice: validatedLimitRaw,
      durationBlocks: validatedDuration,
      orderType: typeUpper,
      confirmFatFinger: strictConfirmFatFinger,
    });
    if (!planRes.txPlan) {
      throw new Error(planRes.error || 'replace-plan did not return a txPlan');
    }

    const bounds = {
      intent: 'TRADE',
      pair: normPair,
      side: sideUpper,
      orderType: typeUpper,
      limitPrice: validatedLimitRaw,
      requestedBaseAtomic: reqBaseAtomic,
      allowReplace: true,
      expectedDurationBlocks: validatedDuration,
      maxUiFeeAtomic: 0n,
      allowOneAtomicUnitRounding: strictAllowOneAtomicUnitRounding,
      maxTotalQuoteSpendAtomic,
      minTotalQuoteReceiveAtomic,
    };

    const economics = this.verifyPlan(planRes.txPlan, bounds, signer.publicKey);
    const signedTx = this.signPlan(signer, planRes.txPlan, bounds);
    return { plan: planRes, signedTx, hash: signedTx.hash, economics, bounds, pair: normPair };
  }

  /**
   * Prepare (build cancel plan + verify bounds + sign locally) WITHOUT broadcasting.
   */
  async prepareCancel(signer, { pair = 'xpx_usdt', side }) {
    if (!signer || !signer.address || !signer.publicAccount) {
      throw new Error('Invalid signer: expected a tsjs-xpx-chain-sdk Account instance');
    }
    const normPair = normalizePair(pair);
    const sideUpper = parseSideStrict(side);
    const planRes = await this.buildCancelPlan({
      account: signer.publicKey,
      pair: normPair,
      side: sideUpper.toLowerCase(),
    });
    if (!planRes.txPlan) {
      throw new Error(planRes.error || 'cancel-plan did not return a txPlan');
    }

    const bounds = { intent: 'CANCEL', pair: normPair, side: sideUpper };
    const economics = this.verifyPlan(planRes.txPlan, bounds, signer.publicKey);
    const signedTx = this.signPlan(signer, planRes.txPlan, bounds);
    return { plan: planRes, signedTx, hash: signedTx.hash, economics, bounds, pair: normPair };
  }

  // --- High-Level One-Call Non-Custodial Trading Workflows ---

  /**
   * Place a resting Maker order (POST_ONLY). Requires explicit caller `limitPrice`.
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
      allowOneAtomicUnitRounding = false,
      maxTotalQuoteSpendAtomic = null,
      minTotalQuoteReceiveAtomic = null,
      confirmFatFinger = false,
      onSigned = null,
      waitForConfirm = false,
      confirmOptions = null,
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
      maxUiFeeAtomic: 0n,
      allowOneAtomicUnitRounding,
      maxTotalQuoteSpendAtomic,
      minTotalQuoteReceiveAtomic,
      confirmFatFinger,
      onSigned,
      waitForConfirm,
      confirmOptions,
      directSiriusNodeUrl,
    });
  }

  /**
   * Take existing liquidity (MARKET, LIMIT, or IOC on 1-hop pairs or atomic 2-hop bnb_usdt).
   * RC16-SDK-H-01: Caller MUST supply an explicit independent worst-case `limitPrice`
   * (max price for BUY, min price for SELL) — even on MARKET orders!
   */
  async takeOrder(
    signer,
    {
      pair = 'xpx_usdt',
      side,
      baseAmount,
      orderType = 'MARKET',
      limitPrice,
      maxSlippagePct = 2,
      maxUiFeeAtomic = 0n,
      allowWholeXpxUiFeeRounding = false,
      allowOneAtomicUnitRounding = false,
      maxTotalQuoteSpendAtomic = null,
      minTotalQuoteReceiveAtomic = null,
      confirmFatFinger = false,
      onSigned = null,
      waitForConfirm = false,
      confirmOptions = null,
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
      maxUiFeeAtomic,
      allowWholeXpxUiFeeRounding,
      allowOneAtomicUnitRounding,
      maxTotalQuoteSpendAtomic,
      minTotalQuoteReceiveAtomic,
      confirmFatFinger,
      onSigned,
      waitForConfirm,
      confirmOptions,
      directSiriusNodeUrl,
    });
  }

  /**
   * Full end-to-end non-custodial order placement:
   *   1. Pre-flight validation of authorization, direct node URL, `onSigned`, and
   *      confirmation config BEFORE any API call, signing, or broadcast
   *   2. prepareOrder (quote + local verification + local Ed25519 signing)
   *   3. Optional durable `await onSigned({ hash, signedTx, pair, intent, economics })`
   *   4. submitSigned (broadcast + optional confirmation; preserves recovery identity on errors)
   */
  async placeOrder(
    signer,
    {
      pair = 'xpx_usdt',
      side,
      orderType = 'LIMIT',
      baseAmount,
      limitPrice,
      maxSlippagePct = 2,
      durationBlocks = 57600,
      replaceExisting = false,
      maxUiFeeAtomic = 0n,
      allowWholeXpxUiFeeRounding = false,
      allowOneAtomicUnitRounding = false,
      maxTotalQuoteSpendAtomic = null,
      minTotalQuoteReceiveAtomic = null,
      confirmFatFinger = false,
      onSigned = null,
      waitForConfirm = false,
      confirmOptions = null,
      directSiriusNodeUrl = null,
    }
  ) {
    if (onSigned !== null && onSigned !== undefined && typeof onSigned !== 'function') {
      throw new Error('onSigned must be a function when provided');
    }
    const strictWaitForConfirm = parseStrictBoolean(waitForConfirm, false, 'waitForConfirm');
    if (confirmOptions !== null && confirmOptions !== undefined && (typeof confirmOptions !== 'object' || Array.isArray(confirmOptions))) {
      throw new Error('Security refusal: confirmOptions must be a plain object');
    }
    if (directSiriusNodeUrl) {
      validateEndpointUrl(directSiriusNodeUrl, {
        networkName: this.netCfg.name,
        allowInsecureLocalhost: this.allowInsecureLocalhost,
        label: 'directSiriusNodeUrl',
      });
    }
    const normPair = normalizePair(pair);
    const validatedConfirmCfg = strictWaitForConfirm
      ? this._validateConfirmationConfig({
          pair: normPair,
          expectedSignerPublicKey: signer?.publicKey || null,
          ...(confirmOptions || {}),
        })
      : null;

    const prepared = await this.prepareOrder(signer, {
      pair: normPair,
      side,
      orderType,
      baseAmount,
      limitPrice,
      maxSlippagePct,
      durationBlocks,
      replaceExisting,
      maxUiFeeAtomic,
      allowWholeXpxUiFeeRounding,
      allowOneAtomicUnitRounding,
      maxTotalQuoteSpendAtomic,
      minTotalQuoteReceiveAtomic,
      confirmFatFinger,
    });

    if (typeof onSigned === 'function') {
      await onSigned({
        hash: prepared.hash,
        signedTx: prepared.signedTx,
        pair: prepared.pair,
        intent: 'TRADE',
        economics: prepared.economics,
      });
    }

    const submitted = await this.submitSigned(prepared.signedTx, {
      pair: prepared.pair,
      directSiriusNodeUrl,
      waitForConfirm: strictWaitForConfirm,
      confirmOptions,
      expectedSignerPublicKey: signer.publicKey,
      economics: prepared.economics,
      _validatedConfirmCfg: validatedConfirmCfg,
    });
    return {
      quote: prepared.quote,
      signedTx: prepared.signedTx,
      hash: prepared.hash,
      economics: prepared.economics,
      broadcast: submitted.broadcast,
      confirmation: submitted.confirmation,
    };
  }

  /**
   * Atomically replace an open maker order in 1 block (RemoveExchangeOffer + AddExchangeOffer AggregateComplete).
   * Requires explicit caller-approved `limitPrice`.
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
      allowOneAtomicUnitRounding = false,
      maxTotalQuoteSpendAtomic = null,
      minTotalQuoteReceiveAtomic = null,
      confirmFatFinger = false,
      onSigned = null,
      waitForConfirm = false,
      confirmOptions = null,
      directSiriusNodeUrl = null,
    }
  ) {
    if (onSigned !== null && onSigned !== undefined && typeof onSigned !== 'function') {
      throw new Error('onSigned must be a function when provided');
    }
    const strictWaitForConfirm = parseStrictBoolean(waitForConfirm, false, 'waitForConfirm');
    if (confirmOptions !== null && confirmOptions !== undefined && (typeof confirmOptions !== 'object' || Array.isArray(confirmOptions))) {
      throw new Error('Security refusal: confirmOptions must be a plain object');
    }
    if (directSiriusNodeUrl) {
      validateEndpointUrl(directSiriusNodeUrl, {
        networkName: this.netCfg.name,
        allowInsecureLocalhost: this.allowInsecureLocalhost,
        label: 'directSiriusNodeUrl',
      });
    }
    const normPair = normalizePair(pair);
    const validatedConfirmCfg = strictWaitForConfirm
      ? this._validateConfirmationConfig({
          pair: normPair,
          expectedSignerPublicKey: signer?.publicKey || null,
          ...(confirmOptions || {}),
        })
      : null;

    const prepared = await this.prepareReplace(signer, {
      pair: normPair,
      side,
      baseAmount,
      limitPrice,
      durationBlocks,
      orderType,
      allowOneAtomicUnitRounding,
      maxTotalQuoteSpendAtomic,
      minTotalQuoteReceiveAtomic,
      confirmFatFinger,
    });

    if (typeof onSigned === 'function') {
      await onSigned({
        hash: prepared.hash,
        signedTx: prepared.signedTx,
        pair: prepared.pair,
        intent: 'TRADE',
        economics: prepared.economics,
      });
    }

    const submitted = await this.submitSigned(prepared.signedTx, {
      pair: prepared.pair,
      directSiriusNodeUrl,
      waitForConfirm: strictWaitForConfirm,
      confirmOptions,
      expectedSignerPublicKey: signer.publicKey,
      economics: prepared.economics,
      _validatedConfirmCfg: validatedConfirmCfg,
    });
    return {
      plan: prepared.plan,
      signedTx: prepared.signedTx,
      hash: prepared.hash,
      economics: prepared.economics,
      broadcast: submitted.broadcast,
      confirmation: submitted.confirmation,
    };
  }

  /**
   * Cancel an open resting maker order for (pair, side).
   */
  async cancelOrder(
    signer,
    {
      pair = 'xpx_usdt',
      side,
      onSigned = null,
      waitForConfirm = false,
      confirmOptions = null,
      directSiriusNodeUrl = null,
    }
  ) {
    if (onSigned !== null && onSigned !== undefined && typeof onSigned !== 'function') {
      throw new Error('onSigned must be a function when provided');
    }
    const strictWaitForConfirm = parseStrictBoolean(waitForConfirm, false, 'waitForConfirm');
    if (confirmOptions !== null && confirmOptions !== undefined && (typeof confirmOptions !== 'object' || Array.isArray(confirmOptions))) {
      throw new Error('Security refusal: confirmOptions must be a plain object');
    }
    if (directSiriusNodeUrl) {
      validateEndpointUrl(directSiriusNodeUrl, {
        networkName: this.netCfg.name,
        allowInsecureLocalhost: this.allowInsecureLocalhost,
        label: 'directSiriusNodeUrl',
      });
    }
    const normPair = normalizePair(pair);
    const validatedConfirmCfg = strictWaitForConfirm
      ? this._validateConfirmationConfig({
          pair: normPair,
          expectedSignerPublicKey: signer?.publicKey || null,
          ...(confirmOptions || {}),
        })
      : null;

    const prepared = await this.prepareCancel(signer, { pair: normPair, side });

    if (typeof onSigned === 'function') {
      await onSigned({
        hash: prepared.hash,
        signedTx: prepared.signedTx,
        pair: prepared.pair,
        intent: 'CANCEL',
        economics: prepared.economics,
      });
    }

    const submitted = await this.submitSigned(prepared.signedTx, {
      pair: prepared.pair,
      directSiriusNodeUrl,
      waitForConfirm: strictWaitForConfirm,
      confirmOptions,
      expectedSignerPublicKey: signer.publicKey,
      economics: prepared.economics,
      _validatedConfirmCfg: validatedConfirmCfg,
    });
    return {
      plan: prepared.plan,
      signedTx: prepared.signedTx,
      hash: prepared.hash,
      economics: prepared.economics,
      broadcast: submitted.broadcast,
      confirmation: submitted.confirmation,
    };
  }
}

module.exports = {
  SiriusDexClient,
  SiriusSubmissionError,
  SIRIUS_NETWORKS,
  VALID_ORDER_TYPES,
  MAX_OFFER_DURATION_BLOCKS,
  MAX_CONFIRMATIONS_DEPTH,
  MAINNET_MIN_CONFIRMATIONS,
  TESTNET_MIN_CONFIRMATIONS,
  CLIENT_MAX_TX_FEE_ATOMIC,
  CLIENT_MAX_UI_FEE_ATOMIC,
  MIN_UI_FEE_SWEEP_XPX_ATOMIC,
  verifyTxPlanBounds,
  signTxPlan,
  parsePositiveDecimalToRational,
  parseMinConfirmationsStrict,
  parseStrictBoolean,
  classifyBroadcastFailure,
  parseBoundedOfferDuration,
  parseOrderTypeStrict,
  validateEndpointUrl,
  normalizePair,
  toAtomicFloor,
};
