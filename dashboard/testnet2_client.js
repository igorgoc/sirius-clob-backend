/**
 * Sirius Testnet 2 Native REST Client
 * Replaces local filesystem RocksDB index.dat checks and TXBRIDGE_BIN calls with live Catapult REST API.
 */
const nodeCrypto = require('crypto');
if (!nodeCrypto.webcrypto) {
  nodeCrypto.webcrypto = {
    getRandomValues(b) { return nodeCrypto.randomFillSync(b); }
  };
}

if (!String.prototype.replaceAll) {
  String.prototype.replaceAll = function(search, replacement) {
    if (search instanceof RegExp) {
      return this.replace(search, replacement);
    }
    return this.split(search).join(replacement);
  };
}

const fs = require('fs');
const path = require('path');
module.paths.push(path.resolve(__dirname, '../../web-wallet-vuejs/node_modules'));
const {
  Account,
  Address,
  RawAddress,
  ChainHttp,
  AccountHttp,
  TransactionHttp,
  TransferTransaction,
  Deadline,
  PlainMessage,
  Mosaic,
  MosaicId,
  UInt64,
} = require('tsjs-xpx-chain-sdk');

function uint64ToBigIntExact(u64) {
  if (!u64) return 0n;
  if (typeof u64.toHex === 'function') {
    return BigInt('0x' + u64.toHex());
  }
  return BigInt(u64.compact());
}
const { ChronoUnit } = require('@js-joda/core');
const config = require('./testnet2_config');

const CANDIDATE_NODE_URLS = Array.from(
  new Set([config.NODE_URL, ...(config.FALLBACK_NODE_URLS || [])].filter(Boolean))
);
let activeNodeUrl = CANDIDATE_NODE_URLS[0] || config.NODE_URL;

// Height-aware Sirius RPC health & staleness guard (prevents staying pinned to a frozen/lagging node)
const NODE_HEIGHT_CACHE_TTL_MS = Math.max(5_000, Number(process.env.SIRIUS_NODE_HEIGHT_TTL_MS) || 30_000);
const MAX_NODE_HEIGHT_LAG = Math.max(1, Number(process.env.SIRIUS_MAX_NODE_HEIGHT_LAG) || 10);
const MAX_TIP_BLOCK_AGE_MS = Math.max(60_000, Number(process.env.SIRIUS_MAX_TIP_BLOCK_AGE_MS) || 10 * 60 * 1000);
const CANONICAL_MAINNET_GENESIS_HASH = '10540AD3A1BF46B1A05D8B1CF0252BC9FB2E0B53CFD748262B0CE341CEAFEB6B';
const CANONICAL_TESTNET2_GENESIS_HASH = '56D112C98F7A7E34D1AEDC4BD01BC06CA2276DD546A93E36690B785E82439CA9';
const verifiedGenesisByUrl = new Map(); // url -> upper-case genesis generationHash
let cachedNodeHeights = {
  checkedAt: 0,
  rankedUrls: null,
  verifiedUrls: [],
  staleUrls: [],
  heightsByUrl: {},
  maxHeight: 0,
  verifiedFresh: false,
  storageDegraded: false,
  freshnessReason: null,
};
let lastKnownGoodSiriusHeight = 0;

function getSiriusHighWaterCursorKey(networkType = config.NETWORK_TYPE) {
  return Number(networkType) === 184 ? 'sirius_high_water_height:mainnet' : 'sirius_high_water_height:testnet2';
}

/**
 * rc-16.7 (RC166-L-01): Explicit typed high-water cursor reader.
 * Distinguishes clean absent/present values (`ok: true`) from SQLite storage errors (`ok: false`)
 * so storage faults are NEVER silently collapsed to `0`!
 */
function readDurableSiriusHighWater(networkType = config.NETWORK_TYPE, customDb = null) {
  try {
    const clobDb = require('./clob_db');
    if (!clobDb || typeof clobDb.getBridgeCursor !== 'function') {
      return { ok: false, height: 0, error: 'BRIDGE_CURSOR_READER_UNAVAILABLE' };
    }
    const raw = clobDb.getBridgeCursor(getSiriusHighWaterCursorKey(networkType), customDb);
    if (raw === null || raw === undefined) {
      return { ok: true, height: 0, error: null };
    }
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) {
      return { ok: false, height: 0, error: `CORRUPT_HIGH_WATER_VALUE(${String(raw)})` };
    }
    return { ok: true, height: Math.floor(n), error: null };
  } catch (err) {
    return { ok: false, height: 0, error: err && err.message ? err.message : String(err) };
  }
}

/**
 * rc-16.7 (RC166-L-01): Explicit typed high-water cursor writer (verified observations only).
 * Returns `{ ok: false, error }` on SQLite write failure instead of suppressing faults.
 */
function persistDurableSiriusHighWater(height, networkType = config.NETWORK_TYPE, customDb = null) {
  const h = Math.floor(Number(height));
  if (!Number.isFinite(h) || h <= 0) {
    return { ok: false, persisted: false, height: 0, error: 'INVALID_HIGH_WATER_HEIGHT' };
  }
  const prevRes = readDurableSiriusHighWater(networkType, customDb);
  if (!prevRes.ok) {
    return { ok: false, persisted: false, height: 0, error: prevRes.error };
  }
  if (h <= prevRes.height) {
    return { ok: true, persisted: false, height: prevRes.height, error: null };
  }
  try {
    const clobDb = require('./clob_db');
    if (!clobDb || typeof clobDb.setBridgeCursor !== 'function') {
      return { ok: false, persisted: false, height: prevRes.height, error: 'BRIDGE_CURSOR_WRITER_UNAVAILABLE' };
    }
    clobDb.setBridgeCursor(getSiriusHighWaterCursorKey(networkType), String(h), customDb);
    return { ok: true, persisted: true, height: h, error: null };
  } catch (err) {
    return { ok: false, persisted: false, height: prevRes.height, error: err && err.message ? err.message : String(err) };
  }
}

function getExpectedGenerationHashForNetwork(networkType = config.NETWORK_TYPE) {
  const nt = Number(networkType);
  if (nt === 184) return CANONICAL_MAINNET_GENESIS_HASH;
  if (nt === 168) return CANONICAL_TESTNET2_GENESIS_HASH;
  return String(config.GENERATION_HASH || '').trim().toUpperCase();
}

function parseSiriusU64(val) {
  if (Array.isArray(val)) {
    return Number((BigInt(val[1] >>> 0) << 32n) | BigInt(val[0] >>> 0));
  }
  return Number(val) || 0;
}

function parseSiriusHeight(resp) {
  if (!resp || !resp.height) return 0;
  return parseSiriusU64(resp.height);
}

/**
 * Hunt #4 M-1 + Hunt #11 H-2 (rc-5 strict): Verify that the selected Sirius node tip is ACTUALLY fresh,
 * non-regressing against persisted high-water height, AND (when resetting an unconfirmed/expired tx)
 * has finalized a block timestamp strictly at/past `minBlockWallMs` (the tx's Catapult deadline + skew buffer):
 *   1. Height > 0 and >= max(lastKnownGoodSiriusHeight, persistedHighWater)
 *   2. /block/<height> Catapult timestamp + nemesis epoch is within maxAgeMs of wall clock
 *   3. If minBlockWallMs > 0, blockWallMs >= minBlockWallMs (cryptographic proof tx deadline passed on-chain!)
 */
async function verifySiriusTipFreshness({
  maxAgeMs = MAX_TIP_BLOCK_AGE_MS,
  minBlockWallMs = 0,
  readHighWaterFn = null,
  persistHighWaterFn = null,
  force = false,
  candidateUrls = null,
  fetchFn = null,
  nowMs = Date.now(),
} = {}) {
  const sel = await selectBestSiriusNode({ force, candidateUrls, fetchFn });
  const height = Number(sel?.maxHeight || 0);
  const bestUrl = sel?.bestUrl || activeNodeUrl;
  if (!Number.isFinite(height) || height <= 0 || !bestUrl) {
    return { ok: false, reason: 'NO_SIRIUS_HEIGHT', height: 0, ageMs: null, bestUrl };
  }
  let persistedHighWater = 0;
  if (typeof readHighWaterFn === 'function') {
    try {
      persistedHighWater = Number(readHighWaterFn()) || 0;
    } catch (_) {}
  }
  const effectiveHighWater = Math.max(
    !candidateUrls && !fetchFn ? lastKnownGoodSiriusHeight : 0,
    persistedHighWater
  );
  if (effectiveHighWater > 0 && height < effectiveHighWater) {
    return {
      ok: false,
      reason: `SIRIUS_HEIGHT_REGRESSION(${height}<${effectiveHighWater})`,
      height,
      ageMs: null,
      bestUrl,
    };
  }
  const doFetch = fetchFn || fetchJson;
  let blockResp = null;
  try {
    blockResp = await doFetch(`${bestUrl}/block/${height}`, 3500);
  } catch (err) {
    return { ok: false, reason: `BLOCK_FETCH_FAILED:${err.message}`, height, ageMs: null, bestUrl };
  }
  const rawTs = blockResp?.block?.timestamp;
  const blockRelMs = parseSiriusU64(rawTs);
  if (!Number.isFinite(blockRelMs) || blockRelMs <= 0) {
    return { ok: false, reason: 'INVALID_BLOCK_TIMESTAMP', height, ageMs: null, bestUrl };
  }
  const nemesisEpochMs = Number(Deadline.timestampNemesisBlock || 1459468800) * 1000;
  const blockWallMs = nemesisEpochMs + blockRelMs;
  const ageMs = nowMs - blockWallMs;
  if (!Number.isFinite(ageMs) || ageMs > maxAgeMs || ageMs < -120_000) {
    return {
      ok: false,
      reason: `SIRIUS_TIP_STALE(ageSec=${Math.round(ageMs / 1000)},maxSec=${Math.round(maxAgeMs / 1000)})`,
      height,
      ageMs,
      blockWallMs,
      bestUrl,
    };
  }
  const reqMinWall = Number(minBlockWallMs) || 0;
  if (reqMinWall > 0 && blockWallMs < reqMinWall) {
    return {
      ok: false,
      reason: `SIRIUS_TIP_BEFORE_DEADLINE(blockWallMs=${blockWallMs}<required=${reqMinWall})`,
      height,
      ageMs,
      blockWallMs,
      bestUrl,
    };
  }
  if (!candidateUrls && !fetchFn && height > lastKnownGoodSiriusHeight) {
    lastKnownGoodSiriusHeight = height;
  }
  if (typeof persistHighWaterFn === 'function' && height > persistedHighWater) {
    try {
      persistHighWaterFn(height);
    } catch (_) {}
  }
  return { ok: true, reason: null, height, ageMs, blockWallMs, bestUrl };
}

function resetNodeHeightCacheForTests() {
  cachedNodeHeights = {
    checkedAt: 0,
    rankedUrls: null,
    verifiedUrls: [],
    staleUrls: [],
    heightsByUrl: {},
    maxHeight: 0,
    verifiedFresh: false,
    freshnessReason: null,
  };
  lastKnownGoodSiriusHeight = 0;
  verifiedGenesisByUrl.clear();
}

/**
 * rc-16.6 (RC165-M-01): Strict affirmative freshness validator.
 * Requires `sel.verifiedFresh === true` AND non-empty `sel.verifiedUrls` AND positive `maxHeight`.
 * Never treats missing/undefined `verifiedFresh` or unverified `rankedUrls` as fresh.
 */
function resolveVerifiedSiriusNodes(sel) {
  if (!sel || typeof sel !== 'object') {
    return { ok: false, urls: [], maxHeight: 0, reason: 'NO_SELECTION_RESULT' };
  }
  if (sel.verifiedFresh !== true) {
    return {
      ok: false,
      urls: [],
      maxHeight: Number(sel.maxHeight) || 0,
      reason: sel.freshnessReason || 'SIRIUS_NODE_FRESHNESS_UNVERIFIED',
    };
  }
  const maxHeight = Number(sel.maxHeight) || 0;
  const urls = Array.isArray(sel.verifiedUrls) ? sel.verifiedUrls.filter(Boolean) : [];
  if (!Number.isFinite(maxHeight) || maxHeight <= 0 || urls.length === 0) {
    return {
      ok: false,
      urls: [],
      maxHeight: Number.isFinite(maxHeight) ? maxHeight : 0,
      reason: sel.freshnessReason || 'SIRIUS_HEIGHT_UNAVAILABLE',
    };
  }
  return { ok: true, urls, maxHeight, reason: 'OK' };
}

/**
 * Verify a single Sirius REST endpoint's canonical network identity, header consistency,
 * and wall-clock tip block recency (RC165-M-01).
 */
async function verifyEndpointBlockFreshness(
  nodeUrl,
  claimedHeight,
  {
    doFetch,
    expectedNetworkType = config.NETWORK_TYPE,
    expectedGenerationHash = null,
    maxTipAgeMs = MAX_TIP_BLOCK_AGE_MS,
    nowMs = Date.now(),
    useGenesisCache = true,
  }
) {
  const expNet = Number(expectedNetworkType) || Number(config.NETWORK_TYPE) || 168;
  const expGen = String(expectedGenerationHash || getExpectedGenerationHashForNetwork(expNet) || '')
    .trim()
    .toUpperCase();

  // 1. Canonical network genesis hash verification (/block/1, cached per node URL in production)
  if (expGen) {
    let observedGen = useGenesisCache ? verifiedGenesisByUrl.get(nodeUrl) || null : null;
    if (!observedGen) {
      let genesisResp = null;
      try {
        genesisResp = await doFetch(`${nodeUrl}/block/1`, 3500);
      } catch (err) {
        return { ok: false, reason: `GENESIS_FETCH_FAILED:${err && err.message ? err.message : 'ERR'}` };
      }
      const gHash = String(genesisResp && genesisResp.meta && genesisResp.meta.generationHash || '')
        .trim()
        .toUpperCase();
      if (!/^[0-9A-F]{64}$/.test(gHash)) {
        return { ok: false, reason: 'INVALID_GENESIS_HASH' };
      }
      if (gHash !== expGen) {
        return { ok: false, reason: `GENESIS_HASH_MISMATCH(${gHash.slice(0, 12)}!=${expGen.slice(0, 12)})` };
      }
      observedGen = gHash;
      if (useGenesisCache) verifiedGenesisByUrl.set(nodeUrl, observedGen);
    } else if (observedGen !== expGen) {
      return { ok: false, reason: `GENESIS_HASH_MISMATCH(${observedGen.slice(0, 12)}!=${expGen.slice(0, 12)})` };
    }
  }

  // 2. Tip block header verification (/block/<height>): height match + network byte + wall-clock age
  let tipResp = null;
  try {
    tipResp = await doFetch(`${nodeUrl}/block/${claimedHeight}`, 3500);
  } catch (err) {
    return { ok: false, reason: `TIP_BLOCK_FETCH_FAILED:${err && err.message ? err.message : 'ERR'}` };
  }
  const blk = tipResp && tipResp.block;
  if (!blk || typeof blk !== 'object') {
    return { ok: false, reason: 'MISSING_TIP_BLOCK_HEADER' };
  }
  const hdrHeight = parseSiriusU64(blk.height);
  if (hdrHeight !== claimedHeight) {
    return { ok: false, reason: `TIP_HEIGHT_MISMATCH(${hdrHeight}!=${claimedHeight})` };
  }
  const hdrNetByte = (Number(blk.version) >>> 24) & 0xff;
  if (!Number.isFinite(Number(blk.version)) || hdrNetByte !== expNet) {
    return { ok: false, reason: `NETWORK_VERSION_MISMATCH(${hdrNetByte}!=${expNet})` };
  }
  const blockRelMs = parseSiriusU64(blk.timestamp);
  if (!Number.isFinite(blockRelMs) || blockRelMs <= 0) {
    return { ok: false, reason: 'INVALID_TIP_TIMESTAMP' };
  }
  const nemesisEpochMs = Number(Deadline.timestampNemesisBlock || 1459468800) * 1000;
  const blockWallMs = nemesisEpochMs + blockRelMs;
  const ageMs = nowMs - blockWallMs;
  if (!Number.isFinite(ageMs) || ageMs > maxTipAgeMs || ageMs < -120_000) {
    return {
      ok: false,
      reason: `SIRIUS_TIP_STALE(ageSec=${Math.round(ageMs / 1000)},maxSec=${Math.round(maxTipAgeMs / 1000)})`,
    };
  }
  return { ok: true, ageMs, blockWallMs };
}

/**
 * Query `/chain/height` across all candidate Sirius REST nodes and rank healthy,
 * non-lagging nodes highest-height first. Any node lagging > MAX_NODE_HEIGHT_LAG
 * blocks behind the highest healthy peer is treated as stale and excluded unless
 * every node fails.
 *
 * rc-16.6 (RC165-M-01): When `requireFresh: true`, affirmatively verifies for EVERY
 * selected endpoint:
 *   1. Height >= durable SQLite + in-memory high-water mark (minus MAX_NODE_HEIGHT_LAG)
 *   2. Relative peer lag <= MAX_NODE_HEIGHT_LAG
 *   3. Canonical `/block/1` genesis generationHash + `/block/<height>` height & network byte
 *   4. Wall-clock `/block/<height>` timestamp recency within `maxTipAgeMs` (default 10m)
 */
async function selectBestSiriusNode({
  force = false,
  candidateUrls = null,
  fetchFn = null,
  requireFresh = false,
  minHeightFloor = null,
  expectedNetworkType = null,
  expectedGenerationHash = null,
  maxTipAgeMs = MAX_TIP_BLOCK_AGE_MS,
  nowMs = Date.now(),
  readHighWaterFn = null,
  persistHighWaterFn = null,
  customDb = null,
} = {}) {
  const urls = Array.isArray(candidateUrls) && candidateUrls.length > 0
    ? Array.from(new Set(candidateUrls.filter(Boolean)))
    : CANDIDATE_NODE_URLS;
  const effNetType = Number(expectedNetworkType) || Number(config.NETWORK_TYPE) || 168;
  const effGenHash = expectedGenerationHash || getExpectedGenerationHashForNetwork(effNetType);

  if (urls.length === 0) {
    return {
      bestUrl: activeNodeUrl,
      rankedUrls: activeNodeUrl ? [activeNodeUrl] : [],
      verifiedUrls: [],
      staleUrls: [],
      heightsByUrl: {},
      maxHeight: 0,
      verifiedFresh: false,
      freshnessReason: 'NO_CANDIDATE_NODES',
    };
  }
  if (urls.length === 1 && !force && !requireFresh) {
    return {
      bestUrl: urls[0],
      rankedUrls: [urls[0]],
      verifiedUrls: [],
      staleUrls: [],
      heightsByUrl: {},
      maxHeight: 0,
      verifiedFresh: false,
      freshnessReason: 'SINGLE_NODE_UNPROBED',
    };
  }

  const now = nowMs;
  if (
    !force &&
    !candidateUrls &&
    !fetchFn &&
    !readHighWaterFn &&
    !persistHighWaterFn &&
    !expectedNetworkType &&
    !expectedGenerationHash &&
    cachedNodeHeights.rankedUrls &&
    now - cachedNodeHeights.checkedAt < NODE_HEIGHT_CACHE_TTL_MS &&
    (!requireFresh || cachedNodeHeights.verifiedFresh === true)
  ) {
    return {
      bestUrl: cachedNodeHeights.rankedUrls[0] || activeNodeUrl,
      rankedUrls: cachedNodeHeights.rankedUrls,
      verifiedUrls: cachedNodeHeights.verifiedUrls || [],
      staleUrls: cachedNodeHeights.staleUrls || [],
      heightsByUrl: cachedNodeHeights.heightsByUrl,
      maxHeight: cachedNodeHeights.maxHeight,
      verifiedFresh: cachedNodeHeights.verifiedFresh === true,
      freshnessReason: cachedNodeHeights.freshnessReason || (cachedNodeHeights.verifiedFresh === true ? 'OK' : 'UNVERIFIED'),
    };
  }

  const doFetch = fetchFn || fetchJson;
  const results = await Promise.allSettled(
    urls.map(async (u) => {
      const hResp = await doFetch(`${u}/chain/height`, 3500);
      const height = parseSiriusHeight(hResp);
      if (!Number.isFinite(height) || height <= 0) {
        throw new Error(`Invalid /chain/height from ${u}`);
      }
      return { url: u, height };
    })
  );

  const healthy = [];
  const heightsByUrl = {};
  for (const r of results) {
    if (r.status === 'fulfilled') {
      healthy.push(r.value);
      heightsByUrl[r.value.url] = r.value.height;
    }
  }

  if (healthy.length === 0) {
    return {
      bestUrl: activeNodeUrl,
      rankedUrls: urls,
      verifiedUrls: [],
      staleUrls: [],
      heightsByUrl,
      maxHeight: 0,
      verifiedFresh: false,
      freshnessReason: 'HEIGHT_DISCOVERY_FAILED',
    };
  }

  healthy.sort((a, b) => b.height - a.height);
  const rawMaxHeight = healthy[0].height;

  // rc-16.7 (RC166-L-01): Affirmative durable high-water read (never silently collapse storage faults to 0!)
  let durableHighWater = 0;
  let storageDegraded = false;
  let storageError = null;
  if (typeof readHighWaterFn === 'function') {
    try {
      const rawHw = readHighWaterFn();
      if (rawHw && typeof rawHw === 'object') {
        if (rawHw.ok === false) {
          storageDegraded = true;
          storageError = rawHw.error || 'HIGH_WATER_READ_FAILED';
        } else {
          const v = Number(rawHw.height);
          if (!Number.isFinite(v) || v < 0) {
            storageDegraded = true;
            storageError = `INVALID_HIGH_WATER_VALUE(${String(rawHw.height)})`;
          } else {
            durableHighWater = Math.floor(v);
          }
        }
      } else {
        const v = Number(rawHw);
        if (!Number.isFinite(v) || v < 0) {
          storageDegraded = true;
          storageError = `INVALID_HIGH_WATER_VALUE(${String(rawHw)})`;
        } else {
          durableHighWater = Math.floor(v);
        }
      }
    } catch (err) {
      storageDegraded = true;
      storageError = err && err.message ? err.message : String(err);
    }
  } else if (!fetchFn) {
    const hwRes = readDurableSiriusHighWater(effNetType, customDb);
    if (!hwRes.ok) {
      storageDegraded = true;
      storageError = hwRes.error || 'HIGH_WATER_READ_FAILED';
    } else {
      durableHighWater = hwRes.height;
    }
  }

  if (requireFresh && storageDegraded) {
    return {
      bestUrl: healthy[0].url,
      rankedUrls: healthy.map((n) => n.url),
      verifiedUrls: [],
      staleUrls: [],
      heightsByUrl,
      maxHeight: rawMaxHeight,
      verifiedFresh: false,
      storageDegraded: true,
      freshnessReason: `HIGH_WATER_STORAGE_READ_FAILED:${storageError}`,
    };
  }

  const inMemoryFloor = !fetchFn && effNetType === Number(config.NETWORK_TYPE) ? lastKnownGoodSiriusHeight : 0;
  const explicitFloor = Number.isFinite(Number(minHeightFloor)) && Number(minHeightFloor) > 0 ? Number(minHeightFloor) : 0;
  const effectiveFloor = Math.max(explicitFloor, durableHighWater, inMemoryFloor);

  if (effectiveFloor > 0 && rawMaxHeight < effectiveFloor - MAX_NODE_HEIGHT_LAG) {
    const laggingUrls = healthy.map((n) => n.url);
    return {
      bestUrl: healthy[0].url,
      rankedUrls: laggingUrls,
      verifiedUrls: [],
      staleUrls: laggingUrls,
      heightsByUrl,
      maxHeight: rawMaxHeight,
      verifiedFresh: false,
      storageDegraded: false,
      freshnessReason: `ALL_NODES_BELOW_HIGH_WATER(${rawMaxHeight}<${effectiveFloor})`,
    };
  }

  let maxHeight = rawMaxHeight;
  let relativeFresh = healthy.filter((n) => rawMaxHeight - n.height <= MAX_NODE_HEIGHT_LAG);
  let stale = healthy.filter((n) => rawMaxHeight - n.height > MAX_NODE_HEIGHT_LAG);

  let verifiedUrls = [];
  let verifiedFresh = false;
  let freshnessReason = 'WALLCLOCK_NOT_PROBED';
  const extraStale = [];
  let verifiedMaxHeight = 0;

  if (requireFresh) {
    // Stage 7.6 (Astra rc-16.7 follow-up): Verify ALL healthy endpoints (not just those near raw
    // unverified maxHeight) and derive the persisted high-water floor STRICTLY from
    // max(verifiedEndpointHeights) so an unverified/spoofed high /chain/height can NEVER poison
    // relative peer selection or the durable high-water floor!
    const failReasons = [];
    const checks = await Promise.all(
      healthy.map(async (n) => {
        const chk = await verifyEndpointBlockFreshness(n.url, n.height, {
          doFetch,
          expectedNetworkType: effNetType,
          expectedGenerationHash: effGenHash,
          maxTipAgeMs,
          nowMs: now,
          useGenesisCache: !fetchFn,
        });
        return { node: n, chk };
      })
    );
    const verifiedCandidates = [];
    for (const { node, chk } of checks) {
      if (chk.ok) {
        verifiedCandidates.push(node);
      } else {
        extraStale.push(node.url);
        failReasons.push(`${node.url}:${chk.reason}`);
      }
    }
    if (verifiedCandidates.length > 0) {
      verifiedCandidates.sort((a, b) => b.height - a.height);
      verifiedMaxHeight = verifiedCandidates[0].height;
      if (effectiveFloor > 0 && verifiedMaxHeight < effectiveFloor - MAX_NODE_HEIGHT_LAG) {
        verifiedUrls = [];
        verifiedFresh = false;
        freshnessReason = `ALL_NODES_BELOW_HIGH_WATER(${verifiedMaxHeight}<${effectiveFloor})`;
        for (const n of verifiedCandidates) extraStale.push(n.url);
      } else {
        maxHeight = verifiedMaxHeight;
        relativeFresh = healthy.filter((n) => verifiedMaxHeight - n.height <= MAX_NODE_HEIGHT_LAG && verifiedCandidates.some((v) => v.url === n.url));
        stale = healthy.filter((n) => verifiedMaxHeight - n.height > MAX_NODE_HEIGHT_LAG);
        for (const n of verifiedCandidates) {
          if (verifiedMaxHeight - n.height <= MAX_NODE_HEIGHT_LAG) {
            verifiedUrls.push(n.url);
          } else {
            extraStale.push(n.url);
          }
        }
        verifiedFresh = verifiedUrls.length > 0 && verifiedMaxHeight > 0;
        freshnessReason = verifiedFresh ? 'OK' : (failReasons[0] || 'NO_WALLCLOCK_FRESH_NODES');
      }
    } else {
      verifiedFresh = false;
      freshnessReason = failReasons[0] || 'NO_WALLCLOCK_FRESH_NODES';
    }
  }

  // Persist verified observations ONLY using verifiedMaxHeight (NEVER raw unverified maxHeight!);
  // fail closed with storageDegraded=true if durable write fails!
  if (verifiedFresh && verifiedMaxHeight > 0) {
    if (typeof persistHighWaterFn === 'function') {
      try {
        const pwRes = persistHighWaterFn(verifiedMaxHeight);
        if (pwRes && typeof pwRes === 'object' && pwRes.ok === false) {
          storageDegraded = true;
          storageError = pwRes.error || 'HIGH_WATER_WRITE_FAILED';
        }
      } catch (err) {
        storageDegraded = true;
        storageError = err && err.message ? err.message : String(err);
      }
    } else if (!fetchFn) {
      const pwRes = persistDurableSiriusHighWater(verifiedMaxHeight, effNetType, customDb);
      if (!pwRes.ok) {
        storageDegraded = true;
        storageError = pwRes.error || 'HIGH_WATER_WRITE_FAILED';
      }
    }
    if (storageDegraded) {
      verifiedFresh = false;
      verifiedUrls = [];
      freshnessReason = `HIGH_WATER_STORAGE_WRITE_FAILED:${storageError}`;
    } else if (!fetchFn && effNetType === Number(config.NETWORK_TYPE) && verifiedMaxHeight > lastKnownGoodSiriusHeight) {
      lastKnownGoodSiriusHeight = verifiedMaxHeight;
    }
  }

  const allStaleUrls = Array.from(new Set([...stale.map((s) => s.url), ...extraStale]));
  const rankedUrls = (
    verifiedUrls.length > 0
      ? verifiedUrls
      : relativeFresh.length > 0
      ? relativeFresh.map((n) => n.url)
      : healthy.map((n) => n.url)
  );
  const bestUrl = rankedUrls[0];

  if (!candidateUrls && !fetchFn) {
    cachedNodeHeights = {
      checkedAt: now,
      rankedUrls,
      verifiedUrls,
      staleUrls: allStaleUrls,
      heightsByUrl,
      maxHeight,
      verifiedFresh,
      storageDegraded,
      freshnessReason,
    };
    if (bestUrl && bestUrl !== activeNodeUrl && (!requireFresh || verifiedFresh)) {
      const prevH = heightsByUrl[activeNodeUrl] || 0;
      console.log(
        `[Testnet2Client] Height-aware RPC switch: ${activeNodeUrl} (h=${prevH}) -> ${bestUrl} (h=${maxHeight})`
      );
      activeNodeUrl = bestUrl;
    }
    for (const s of stale) {
      console.warn(
        `[Testnet2Client] ⚠️ Skipping stale Sirius RPC ${s.url} (height=${s.height}, lagging ${maxHeight - s.height} blocks behind ${bestUrl} height=${maxHeight})`
      );
    }
  }

  return {
    bestUrl,
    rankedUrls,
    verifiedUrls,
    staleUrls: allStaleUrls,
    heightsByUrl,
    maxHeight,
    verifiedFresh,
    storageDegraded,
    freshnessReason,
  };
}

/**
 * Strictly validate and parse a Catapult /account/<addr> JSON response.
 * rc-16.6 (RC165-M-01): Rejects incomplete/malformed payloads instead of silently
 * normalizing them to an empty zero-balance Map!
 */
function parseValidatedAccountMosaics(aData) {
  if (!aData || typeof aData !== 'object' || !aData.account || typeof aData.account !== 'object') {
    return { ok: false, reason: 'INCOMPLETE_ACCOUNT_PAYLOAD' };
  }
  if (!Array.isArray(aData.account.mosaics)) {
    return { ok: false, reason: 'MISSING_ACCOUNT_MOSAICS_ARRAY' };
  }
  const balancesMap = new Map();
  for (const m of aData.account.mosaics) {
    if (!m || typeof m !== 'object') {
      return { ok: false, reason: 'MALFORMED_MOSAIC_ENTRY' };
    }
    let mHex = '';
    if (Array.isArray(m.id) && m.id.length === 2) {
      const lo = Number(m.id[0]);
      const hi = Number(m.id[1]);
      if (
        !Number.isSafeInteger(lo) ||
        !Number.isSafeInteger(hi) ||
        lo < 0 ||
        hi < 0 ||
        lo > 0xffffffff ||
        hi > 0xffffffff
      ) {
        return { ok: false, reason: 'INVALID_MOSAIC_ID_U64' };
      }
      mHex = ((hi >>> 0).toString(16).padStart(8, '0') + (lo >>> 0).toString(16).padStart(8, '0')).toLowerCase();
    } else if (typeof m.id === 'string') {
      const cleaned = m.id.trim().replace(/^0x/i, '').toLowerCase();
      if (!/^[0-9a-f]{16}$/.test(cleaned)) {
        return { ok: false, reason: 'INVALID_MOSAIC_ID_HEX' };
      }
      mHex = cleaned;
    } else {
      return { ok: false, reason: 'MISSING_MOSAIC_ID' };
    }

    let amt = null;
    if (Array.isArray(m.amount) && m.amount.length === 2) {
      const lo = Number(m.amount[0]);
      const hi = Number(m.amount[1]);
      if (
        !Number.isSafeInteger(lo) ||
        !Number.isSafeInteger(hi) ||
        lo < 0 ||
        hi < 0 ||
        lo > 0xffffffff ||
        hi > 0xffffffff
      ) {
        return { ok: false, reason: 'INVALID_MOSAIC_AMOUNT_U64' };
      }
      amt = BigInt(hi >>> 0) * 4294967296n + BigInt(lo >>> 0);
    } else if (typeof m.amount === 'string' && /^\d+$/.test(m.amount.trim())) {
      amt = BigInt(m.amount.trim());
    } else if (typeof m.amount === 'number' && Number.isSafeInteger(m.amount) && m.amount >= 0) {
      amt = BigInt(m.amount);
    } else {
      return { ok: false, reason: 'INVALID_MOSAIC_AMOUNT' };
    }
    balancesMap.set(mHex, amt);
  }
  return { ok: true, balancesMap };
}

/**
 * rc-16.6 (RC165-M-01): Query Mainnet Catapult account mosaics ONLY from affirmatively
 * verified-fresh Sirius Mainnet nodes (networkType=184 + canonical genesis hash + wall-clock fresh tip).
 * Preserves degraded UNKNOWN state on incomplete/malformed payloads instead of returning 0 balances!
 */
async function fetchVerifiedMainnetAccountBalances(
  address,
  { candidateUrls = null, selectFn = null, fetchFn = null, timeoutMs = 4000 } = {}
) {
  const cleanAddr = String(address || '').replace(/[- ]/g, '').trim().toUpperCase();
  const selector = selectFn || selectBestSiriusNode;
  let sel = null;
  try {
    sel = await selector({
      candidateUrls,
      requireFresh: true,
      expectedNetworkType: 184,
      expectedGenerationHash: CANONICAL_MAINNET_GENESIS_HASH,
    });
  } catch (err) {
    return {
      ok: false,
      degraded: true,
      freshnessVerified: false,
      reason: `HEIGHT_PROBE_ERROR:${err && err.message ? err.message : String(err)}`,
      balancesMap: null,
      nodeUrl: null,
      chainHeight: 0,
    };
  }
  const verified = resolveVerifiedSiriusNodes(sel);
  if (!verified.ok) {
    return {
      ok: false,
      degraded: true,
      freshnessVerified: false,
      reason: verified.reason,
      balancesMap: null,
      nodeUrl: null,
      chainHeight: verified.maxHeight,
    };
  }

  const doFetch = fetchFn || fetch;
  let notFoundCount = 0;
  let errorCount = 0;
  let lastPayloadError = null;
  for (const mUrl of verified.urls) {
    let controller = null;
    let timer = null;
    if (!fetchFn && typeof AbortController !== 'undefined') {
      controller = new AbortController();
      timer = setTimeout(() => controller.abort(), timeoutMs);
    }
    try {
      const res = await doFetch(`${mUrl}/account/${cleanAddr}`, {
        headers: { 'Content-Type': 'application/json' },
        signal: controller ? controller.signal : undefined,
      });
      if (res && res.ok) {
        const aData = await res.json();
        const parsed = parseValidatedAccountMosaics(aData);
        if (!parsed.ok) {
          errorCount += 1;
          lastPayloadError = parsed.reason;
          continue;
        }
        return {
          ok: true,
          degraded: false,
          freshnessVerified: true,
          reason: 'OK',
          balancesMap: parsed.balancesMap,
          nodeUrl: mUrl,
          chainHeight: verified.maxHeight,
        };
      }
      if (res && res.status === 404) {
        notFoundCount += 1;
      } else {
        errorCount += 1;
      }
    } catch (_) {
      errorCount += 1;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  if (notFoundCount > 0 && errorCount === 0) {
    return {
      ok: true,
      degraded: false,
      freshnessVerified: true,
      reason: 'ACCOUNT_NOT_FOUND_ZERO',
      balancesMap: new Map(),
      nodeUrl: verified.urls[0],
      chainHeight: verified.maxHeight,
    };
  }
  return {
    ok: false,
    degraded: true,
    freshnessVerified: true,
    reason: lastPayloadError || 'VERIFIED_NODES_QUERY_FAILED',
    balancesMap: null,
    nodeUrl: null,
    chainHeight: verified.maxHeight,
  };
}

const httpClientsByUrl = new Map();
function getHttpClients(nodeUrl = activeNodeUrl) {
  if (!httpClientsByUrl.has(nodeUrl)) {
    httpClientsByUrl.set(nodeUrl, {
      nodeUrl,
      chainHttp: new ChainHttp(nodeUrl),
      accountHttp: new AccountHttp(nodeUrl),
      transactionHttp: new TransactionHttp(nodeUrl),
    });
  }
  return httpClientsByUrl.get(nodeUrl);
}

function getActiveNodeUrl() {
  return activeNodeUrl;
}

/**
 * Perform a JSON GET request with timeout against a specific URL
 */
async function fetchJson(url, timeoutMs = 5000) {
  let controller = null;
  let timer = null;
  const options = {};
  if (typeof AbortController !== 'undefined') {
    controller = new AbortController();
    timer = setTimeout(() => controller.abort(), timeoutMs);
    options.signal = controller.signal;
  }
  try {
    const res = await fetch(url, options);
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status} for ${url}`);
      err.status = res.status;
      throw err;
    }
    return await res.json();
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Execute an async operation across candidate Sirius REST nodes with automatic failover.
 * Also checks `/node/health` if the primary node fails so frozen nodes (`ServiceUnavailable` / 503) are skipped.
 */
async function withNodeFailover(fn) {
  let orderedUrls;
  if (CANDIDATE_NODE_URLS.length > 1) {
    try {
      const sel = await selectBestSiriusNode();
      orderedUrls = sel.rankedUrls && sel.rankedUrls.length > 0
        ? sel.rankedUrls
        : [activeNodeUrl, ...CANDIDATE_NODE_URLS.filter((u) => u !== activeNodeUrl)];
    } catch (_) {
      orderedUrls = [activeNodeUrl, ...CANDIDATE_NODE_URLS.filter((u) => u !== activeNodeUrl)];
    }
  } else {
    orderedUrls = [activeNodeUrl, ...CANDIDATE_NODE_URLS.filter((u) => u !== activeNodeUrl)];
  }
  let lastError = null;

  for (let i = 0; i < orderedUrls.length; i++) {
    const candidateUrl = orderedUrls[i];
    try {
      if (i > 0) {
        // Pre-verify candidate node health before failing over to it
        try {
          const health = await fetchJson(`${candidateUrl}/node/health`, 3000);
          if (health && health.status && (health.status.apiNode === 'down' || health.status.db === 'down')) {
            throw new Error(`Node ${candidateUrl} reported unhealthy status: ${JSON.stringify(health.status)}`);
          }
        } catch (healthErr) {
          // Only skip if explicitly 503 / ServiceUnavailable or network error
          if (healthErr.status === 503 || (healthErr.message && healthErr.message.includes('unhealthy'))) {
            lastError = healthErr;
            continue;
          }
        }
      }
      const clients = getHttpClients(candidateUrl);
      const result = await fn(clients, candidateUrl);
      if (candidateUrl !== activeNodeUrl) {
        console.log(`[Testnet2Client] Automatic RPC failover: switched active node ${activeNodeUrl} -> ${candidateUrl}`);
        activeNodeUrl = candidateUrl;
      }
      return result;
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error('All configured Sirius L1 RPC endpoints failed');
}

/**
 * Get current blockchain height from Sirius L1 with automatic multi-node failover
 */
async function getLatestHeight() {
  return withNodeFailover(
    ({ chainHttp }) =>
      new Promise((resolve, reject) => {
        chainHttp.getBlockchainHeight().subscribe(
          (h) => resolve(h.compact()),
          (err) => reject(err)
        );
      })
  );
}

const onChainBalancesCache = new Map();
const inFlightBalanceFetches = new Map();
const ONCHAIN_BALANCE_CACHE_TTL_MS = 15000; // 15s TTL to avoid flooding Sirius L1 RPC
const MAX_ONCHAIN_BALANCE_CACHE_ENTRIES = 2000; // Bound cache size to prevent memory DoS

function normalizeCacheAddress(rawAddress) {
  return String(rawAddress || '').replace(/[- ]/g, '').trim().toUpperCase();
}

function invalidateAccountBalanceCache(rawAddress) {
  if (rawAddress) {
    onChainBalancesCache.delete(normalizeCacheAddress(rawAddress));
  } else {
    onChainBalancesCache.clear();
  }
}

/**
 * Get on-chain mosaic balances for an account address with automatic failover, memory caching,
 * and in-flight promise deduplication (prevents concurrent RPC storms for the same address).
 */
async function getAccountOnChainBalances(rawAddress, forceRefresh = false) {
  const normAddr = normalizeCacheAddress(rawAddress);
  const now = Date.now();
  const cached = onChainBalancesCache.get(normAddr);
  if (!forceRefresh && cached && (now - cached.timestamp < ONCHAIN_BALANCE_CACHE_TTL_MS)) {
    return new Map(cached.balances);
  }

  if (!forceRefresh && inFlightBalanceFetches.has(normAddr)) {
    const shared = await inFlightBalanceFetches.get(normAddr);
    return new Map(shared);
  }

  const fetchPromise = withNodeFailover(
    ({ accountHttp }) =>
      new Promise((resolve, reject) => {
        try {
          const addr = Address.createFromRawAddress(normAddr);
          accountHttp.getAccountInfo(addr).subscribe(
            (info) => {
              const res = new Map();
              for (const m of info.mosaics) {
                res.set(m.id.toHex().toLowerCase(), uint64ToBigIntExact(m.amount));
              }
              resolve(res);
            },
            (err) => {
              if (
                (err.response && err.response.status === 404) ||
                (err.message && (err.message.includes('ResourceNotFound') || err.message.includes('404')))
              ) {
                resolve(new Map());
              } else {
                reject(err);
              }
            }
          );
        } catch (e) {
          reject(e);
        }
      })
  ).finally(() => {
    if (inFlightBalanceFetches.get(normAddr) === fetchPromise) {
      inFlightBalanceFetches.delete(normAddr);
    }
  });

  inFlightBalanceFetches.set(normAddr, fetchPromise);
  const balances = await fetchPromise;
  if (onChainBalancesCache.size >= MAX_ONCHAIN_BALANCE_CACHE_ENTRIES && !onChainBalancesCache.has(normAddr)) {
    const oldestKey = onChainBalancesCache.keys().next().value;
    if (oldestKey !== undefined) onChainBalancesCache.delete(oldestKey);
  }
  onChainBalancesCache.set(normAddr, { balances, timestamp: Date.now() });
  return new Map(balances);
}

/**
 * Query transaction status and details from Sirius L1 with automatic failover
 */
async function queryTransaction(txHash) {
  try {
    return await withNodeFailover(
      ({ transactionHttp }) =>
        new Promise((resolve, reject) => {
          transactionHttp.getTransaction(txHash).subscribe(
            (tx) => {
              resolve({
                found: true,
                height: tx.transactionInfo ? tx.transactionInfo.height.compact() : 0,
                type: tx.type === 16724 ? 'Transfer' : tx.type,
                typeHex: tx.type === 16724 ? '4154' : (tx.type ? tx.type.toString(16) : ''),
                recipient: tx.recipient ? tx.recipient.plain() : '',
                signer: tx.signer ? tx.signer.address.plain() : '',
                sender: tx.signer ? tx.signer.publicKey : '',
                senderAddress: tx.signer ? tx.signer.address.plain() : '',
                signerPublicKey: tx.signer ? tx.signer.publicKey : '',
                mosaics: (tx.mosaics || []).map((m) => {
                  const hex = m.id.toHex().toUpperCase();
                  return {
                    mosaicIdHex: hex,
                    mosaicIdDec: BigInt('0x' + hex).toString(10),
                    amount: uint64ToBigIntExact(m.amount),
                  };
                }),
              });
            },
            (err) => {
              if (
                (err.response && err.response.status === 404) ||
                (err.message && (err.message.includes('ResourceNotFound') || err.message.includes('404')))
              ) {
                resolve({ found: false });
              } else {
                reject(err);
              }
            }
          );
        })
    );
  } catch (_) {
    return { found: false };
  }
}

/**
 * Announce a signed transaction with automatic multi-node failover
 */
async function announceSignedTransaction(signedTx) {
  return withNodeFailover(
    ({ transactionHttp }, nodeUrl) =>
      new Promise((resolve, reject) => {
        transactionHttp.announce(signedTx).subscribe(
          (r) => resolve({ response: r, nodeUrl }),
          (err) => reject(err)
        );
      })
  );
}

/**
 * Verify a transaction was accepted on-chain (not rejected in group === 'failed')
 */
async function verifyTransactionAccepted(txHash, maxWaitMs = 6000, pollIntervalMs = 600) {
  const start = Date.now();
  const sleepMs = Math.max(200, Number(pollIntervalMs) || 600);
  while (Date.now() - start < maxWaitMs) {
    try {
      const status = await withNodeFailover(async (_, nodeUrl) => {
        try {
          return await fetchJson(`${nodeUrl}/transactionStatus/${txHash}`, 3000);
        } catch (e) {
          if (e.status === 404 || (e.message && e.message.includes('404'))) {
            // 404 on /transactionStatus simply means not indexed yet; do not treat as node down
            return { group: 'not_found' };
          }
          throw e;
        }
      });
      if (status && status.group) {
        if (status.group === 'failed') {
          throw new Error(`Sirius node rejected transaction ${txHash}: ${status.status || 'Validation failed'}`);
        }
        if (status.group === 'unconfirmed' || status.group === 'confirmed') {
          return status;
        }
      }
    } catch (err) {
      if (err.message && err.message.startsWith('Sirius node rejected transaction')) {
        throw err;
      }
    }
    await new Promise((r) => setTimeout(r, sleepMs));
  }
  return { hash: txHash, group: 'announced' };
}

/**
 * Authoritative Sirius L1 transaction confirmation check on the highest-height synced node.
 * Returns:
 *   - { state: 'confirmed', txHash, height }  ONLY when `/transactions/confirmed/<hash>` confirms inclusion
 *   - { state: 'failed', txHash, status }     when `/transactionStatus/<hash>` reports group === 'failed'
 *   - { state: 'unconfirmed', txHash }        when in mempool (not yet in a confirmed block)
 *   - { state: 'not_found', txHash }          when unknown to the synced node
 */
async function checkSiriusTxStatus(txHash, { fetchFn = null } = {}) {
  const cleanHash = String(txHash || '').trim().toUpperCase();
  if (!/^[0-9A-F]{64}$/.test(cleanHash)) {
    return { state: 'not_found', txHash: cleanHash };
  }
  const doFetch = fetchFn || fetchJson;
  const runOnNode = async (_, nodeUrl) => {
    try {
      const conf = await doFetch(`${nodeUrl}/transactions/confirmed/${cleanHash}`, 4000);
      const returnedHash = String(conf?.meta?.hash || '').trim().toUpperCase();
      if (conf && conf.transaction && (!returnedHash || returnedHash === cleanHash)) {
        return { state: 'confirmed', txHash: cleanHash, height: parseSiriusHeight({ height: conf.meta?.height }) };
      }
    } catch (e) {
      if (e.status !== 404 && !(e.message && e.message.includes('404'))) {
        throw e;
      }
    }
    try {
      const st = await doFetch(`${nodeUrl}/transactionStatus/${cleanHash}`, 3500);
      if (st && st.group === 'confirmed') {
        return { state: 'confirmed', txHash: cleanHash };
      }
      if (st && st.group === 'failed') {
        return { state: 'failed', txHash: cleanHash, status: st.status || 'Validation failed' };
      }
      if (st && st.group === 'unconfirmed') {
        return { state: 'unconfirmed', txHash: cleanHash };
      }
    } catch (e) {
      if (e.status !== 404 && !(e.message && e.message.includes('404'))) {
        throw e;
      }
    }
    return { state: 'not_found', txHash: cleanHash };
  };
  if (fetchFn) {
    return await runOnNode(null, activeNodeUrl);
  }
  return await withNodeFailover(runOnNode);
}

/**
 * Broadcast an on-chain transfer from the Exchange Vault to a user
 */
async function broadcastVaultTransfer(
  vaultAccount,
  recipientAddressStr,
  mosaicIdHex,
  amountAtomic,
  messageStr = 'CLOB Withdrawal',
  { deadlineMinutes = null, onBeforeBroadcast = null, extraMosaics = [] } = {}
) {
  // Always select the highest-height synced Sirius node right before broadcasting a bridge/vault transfer!
  if (CANDIDATE_NODE_URLS.length > 1) {
    try {
      await selectBestSiriusNode({ force: true });
    } catch (_) {}
  }
  const amt = BigInt(amountAtomic);
  if (amt <= 0n || amt > 0xFFFFFFFFFFFFFFFFn) {
    throw new Error(`Invalid transfer amount: ${amt.toString()}`);
  }
  const cleanMosaicHex = (mosaicIdHex || '').replace(/^0x/i, '').toUpperCase().padStart(16, '0');
  const onChainMosaicHex = (
    cleanMosaicHex === config.WASM_XPX_HEX ||
    cleanMosaicHex === config.XPX_NAMESPACE_ID.toUpperCase() ||
    cleanMosaicHex === config.XPX_MOSAIC_ID
  ) ? config.XPX_MOSAIC_ID : cleanMosaicHex;

  const cleanRecipient = String(recipientAddressStr || '').replace(/[- ]/g, '').trim().toUpperCase();
  if (RawAddress && typeof RawAddress.isValidAddress === 'function') {
    if (!RawAddress.isValidAddress(RawAddress.stringToAddress(cleanRecipient))) {
      throw new Error(`Invalid Sirius recipient address checksum: ${recipientAddressStr}`);
    }
  }
  const recipient = Address.createFromRawAddress(cleanRecipient);
  if (recipient.networkType !== config.NETWORK_TYPE) {
    throw new Error(
      `Recipient address network mismatch: address ${cleanRecipient} has networkType ${recipient.networkType}, expected ${config.NETWORK_TYPE}`
    );
  }
  const mosaicEntries = [{ hex: onChainMosaicHex, amount: amt }];
  if (Array.isArray(extraMosaics) && extraMosaics.length > 0) {
    const seen = new Set([onChainMosaicHex]);
    for (const extra of extraMosaics) {
      if (!extra) continue;
      const eHexRaw = String(extra.mosaicIdHex || '').replace(/^0x/i, '').toUpperCase().padStart(16, '0');
      const eHex = (
        eHexRaw === config.WASM_XPX_HEX ||
        eHexRaw === config.XPX_NAMESPACE_ID.toUpperCase() ||
        eHexRaw === config.XPX_MOSAIC_ID
      ) ? config.XPX_MOSAIC_ID : eHexRaw;
      const eAmt = BigInt(extra.amountAtomic || 0);
      if (!/^[0-9A-F]{16}$/.test(eHex) || seen.has(eHex) || eAmt <= 0n || eAmt > 0xFFFFFFFFFFFFFFFFn) {
        continue;
      }
      seen.add(eHex);
      mosaicEntries.push({ hex: eHex, amount: eAmt });
    }
  }
  // Catapult protocol requires mosaics in a TransferTransaction to be sorted strictly ascending by uint64 ID
  mosaicEntries.sort((a, b) => (BigInt('0x' + a.hex) < BigInt('0x' + b.hex) ? -1 : 1));
  const txMosaics = mosaicEntries.map(
    (entry) => new Mosaic(new MosaicId(entry.hex), UInt64.fromHex(entry.amount.toString(16).padStart(16, '0')))
  );

  const safeMsg = String(messageStr || 'CLOB Withdrawal').slice(0, 250);
  const useMinutes = Number.isFinite(Number(deadlineMinutes)) && Number(deadlineMinutes) > 0 && Number(deadlineMinutes) < 1440;
  const txDeadline = useMinutes
    ? Deadline.create(Math.round(Number(deadlineMinutes)), ChronoUnit.MINUTES)
    : Deadline.create();
  const transferTx = TransferTransaction.create(
    txDeadline,
    recipient,
    txMosaics,
    PlainMessage.create(safeMsg),
    config.NETWORK_TYPE,
    UInt64.fromUint(200000) // Default fee units
  );

  const signedTx = typeof vaultAccount.preV2Sign === 'function'
    ? vaultAccount.preV2Sign(transferTx, config.GENERATION_HASH)
    : vaultAccount.sign(transferTx, config.GENERATION_HASH);

  const broadcastAt = Date.now();
  const deadlineMs = broadcastAt + (useMinutes ? Math.round(Number(deadlineMinutes)) * 60_000 : 2 * 60 * 60_000);
  if (typeof onBeforeBroadcast === 'function') {
    await onBeforeBroadcast({ txHash: signedTx.hash, broadcastAt, deadlineMs });
  }

  const { response: res, nodeUrl } = await announceSignedTransaction(signedTx);

  const accepted = await verifyTransactionAccepted(signedTx.hash);

  return {
    txHash: signedTx.hash,
    payload: signedTx.payload,
    status: res.message,
    endpoint: nodeUrl,
    acceptedGroup: accepted && accepted.group ? accepted.group : 'announced',
    deadlineMs,
  };
}

/**
 * Load or initialize Exchange Vault account (supports env var, file, or safe initialization)
 */
function getOrInitVaultAccount() {
  if (process.env.SIRIUS_VAULT_PRIVATE_KEY && /^[0-9a-fA-F]{64}$/.test(process.env.SIRIUS_VAULT_PRIVATE_KEY.trim())) {
    return Account.createFromPrivateKey(process.env.SIRIUS_VAULT_PRIVATE_KEY.trim(), config.NETWORK_TYPE, 1);
  }

  if (config.NETWORK_TYPE === 168 && fs.existsSync(config.VAULT_KEY_FILE)) {
    const raw = fs.readFileSync(config.VAULT_KEY_FILE, 'utf8');
    const data = JSON.parse(raw);
    if (!data || !data.privateKey || !/^[0-9a-fA-F]{64}$/.test(data.privateKey)) {
      throw new Error(`CRITICAL: Vault key file ${config.VAULT_KEY_FILE} exists but is malformed. Refusing to overwrite.`);
    }
    return Account.createFromPrivateKey(data.privateKey, config.NETWORK_TYPE, 1);
  }

  if (config.NETWORK_TYPE === 184) {
    throw new Error('CRITICAL: SIRIUS_VAULT_PRIVATE_KEY env var is required on Sirius Mainnet (184); refusing to load or generate local cluster keyfiles.');
  }

  // Hunt #6 M-3: Fail closed instead of silently minting a brand-new random vault key on missing vault_account.json!
  if (process.env.SIRIUS_ALLOW_EPHEMERAL_VAULT_INIT !== 'true') {
    throw new Error(
      `CRITICAL: Missing ${config.VAULT_KEY_FILE} and SIRIUS_VAULT_PRIVATE_KEY; refusing to silently generate a new vault key. ` +
      'Set SIRIUS_ALLOW_EPHEMERAL_VAULT_INIT=true ONLY for explicit first-time local dev bootstrap.'
    );
  }

  // Generate fresh vault account ONLY when explicitly opted in for local dev bootstrap
  const newVault = Account.generateNewAccount(config.NETWORK_TYPE);
  const payload = {
    address: newVault.address.plain(),
    publicKey: newVault.publicKey,
    privateKey: newVault.privateKey,
    createdAt: new Date().toISOString(),
    network: config.NETWORK_NAME,
  };

  fs.mkdirSync(path.dirname(config.VAULT_KEY_FILE), { recursive: true, mode: 0o700 });
  fs.writeFileSync(config.VAULT_KEY_FILE, JSON.stringify(payload, null, 2), { mode: 0o600 });
  return newVault;
}

/**
 * Load Treasury account from env var or cluster/treasury_account.json
 */
function getOrInitTreasuryAccount() {
  if (process.env.SIRIUS_TREASURY_PRIVATE_KEY && /^[0-9a-fA-F]{64}$/.test(process.env.SIRIUS_TREASURY_PRIVATE_KEY.trim())) {
    return Account.createFromPrivateKey(process.env.SIRIUS_TREASURY_PRIVATE_KEY.trim(), config.NETWORK_TYPE, 1);
  }

  // Local cluster/treasury_account.json fallback is strictly Testnet 2 only (never load on Mainnet 184!)
  if (config.NETWORK_TYPE === 168) {
    const treasuryFile = config.TREASURY_KEY_FILE || path.join(config.STATE_DIR, 'treasury_account.json');
    if (fs.existsSync(treasuryFile)) {
      const raw = fs.readFileSync(treasuryFile, 'utf8');
      const data = JSON.parse(raw);
      if (data && data.privateKey && /^[0-9a-fA-F]{64}$/.test(data.privateKey)) {
        return Account.createFromPrivateKey(data.privateKey, config.NETWORK_TYPE, 1);
      }
    }
  }
  return null;
}

/**
 * Load Fee Collector account from env var or cluster/fee_collector_account.json
 */
function getOrInitFeeCollectorAccount() {
  if (process.env.SIRIUS_FEE_COLLECTOR_PRIVATE_KEY && /^[0-9a-fA-F]{64}$/.test(process.env.SIRIUS_FEE_COLLECTOR_PRIVATE_KEY.trim())) {
    return Account.createFromPrivateKey(process.env.SIRIUS_FEE_COLLECTOR_PRIVATE_KEY.trim(), config.NETWORK_TYPE, 1);
  }

  // Local cluster/fee_collector_account.json fallback is strictly Testnet 2 only (never load on Mainnet 184!)
  if (config.NETWORK_TYPE === 168) {
    const feeFile = config.FEE_COLLECTOR_FILE || path.join(config.STATE_DIR, 'fee_collector_account.json');
    if (fs.existsSync(feeFile)) {
      const raw = fs.readFileSync(feeFile, 'utf8');
      const data = JSON.parse(raw);
      if (data && data.privateKey && /^[0-9a-fA-F]{64}$/.test(data.privateKey)) {
        return Account.createFromPrivateKey(data.privateKey, config.NETWORK_TYPE, 1);
      }
    }
  }
  return null;
}

module.exports = {
  CANDIDATE_NODE_URLS,
  fetchJson,
  withNodeFailover,
  getActiveNodeUrl,
  selectBestSiriusNode,
  resolveVerifiedSiriusNodes,
  readDurableSiriusHighWater,
  persistDurableSiriusHighWater,
  parseValidatedAccountMosaics,
  fetchVerifiedMainnetAccountBalances,
  verifySiriusTipFreshness,
  checkSiriusTxStatus,
  resetNodeHeightCacheForTests,
  announceSignedTransaction,
  verifyTransactionAccepted,
  getLatestHeight,
  getAccountOnChainBalances,
  invalidateAccountBalanceCache,
  queryTransaction,
  broadcastVaultTransfer,
  getOrInitVaultAccount,
  getOrInitTreasuryAccount,
  getOrInitFeeCollectorAccount,
};
