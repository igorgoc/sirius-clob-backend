/**
 * Continuous Proof-of-Reserves Watchtower & Auto-Pause Guardian
 *
 * Audits the 1:1 solvency invariant every 60 seconds:
 *   BSC Vault Backing Reserve (BNB & USDT) >= Sirius L1 Circulating Supply (wBNB & wUSDT)
 *
 * If undercollateralized by even 1 micro-unit (0.000001):
 *   1. Immediately trips local bridge circuit breaker (halts all validator signing).
 *   2. If BSC_BRIDGE_GUARDIAN_PK is configured and vault is unpaused, broadcasts vault.pause() on BSC.
 *   3. Persists audit trail in SQLite (`bridge_reserves_log`).
 */
const { ethers } = require('ethers');
const l1Client = require('./testnet2_client');
const clobDb = require('./clob_db');
const bridgeQuorum = require('./bsc_bridge_quorum');
const bridgeAlerts = require('./bridge_alerts');

const WATCHTOWER_INTERVAL_MS = Math.max(5_000, Number(process.env.BRIDGE_WATCHTOWER_INTERVAL_MS) || 60_000);
const MAINNET_MISSING_TELEMETRY_PAUSE_STREAK = 3;
const TELEMETRY_HALT_ALERT_COOLDOWN_MS = 3_600_000; // 1 hour anti-spam backoff while latched on missing telemetry
const DEFICIT_ALERT_COOLDOWN_MS = 120_000; // 2 min high-urgency cadence for genuine reserve deficit
const GOV_POLL_LOOKBACK_BLOCKS = 2400; // Hunt #11 M-4: Covers ~30m on fast BSC blocks with safety margin for 10m cron
const GOV_POLL_MAX_RANGE = 2400;
const GOV_POLL_CHUNK_SIZE = 500;
let watchtowerTimer = null;
let lastReport = null;
let consecutiveMissingStreak = 0;
let telemetryHaltNotified = false;
let lastSiriusSelectionTelemetry = null;

function formatTelemetryHaltAlert({ networkEnv, streak, threshold, assets, pausedOnBsc, siriusTelemetry }) {
  const missingAssets = Object.entries(assets || {})
    .filter(([, a]) => a && a.solvent === null)
    .map(([sym]) => sym);
  const causeDetail =
    siriusTelemetry && siriusTelemetry.freshnessReason && siriusTelemetry.freshnessReason !== 'OK'
      ? `Sirius API freshness check failed (${siriusTelemetry.freshnessReason})`
      : 'Could not read fresh Sirius wrapped token supply/inventory or BSC Vault state';
  const nodeHeights =
    siriusTelemetry && siriusTelemetry.heightsByUrl && Object.keys(siriusTelemetry.heightsByUrl).length > 0
      ? Object.entries(siriusTelemetry.heightsByUrl)
          .map(([u, h]) => `${u.replace(/^https?:\/\//, '')}=${h}`)
          .join(', ')
      : null;
  const vaultLine = pausedOnBsc
    ? 'On-chain BSC Vault: PAUSED'
    : 'On-chain BSC Vault: ACTIVE (funds untouched; no deficit observed)';
  return [
    `What happened: ${causeDetail}${missingAssets.length ? ` [affected: ${missingAssets.join(', ')}]` : ''} (${streak}/${threshold} consecutive checks).`,
    nodeHeights ? `Observed Sirius node heights: ${nodeHeights}.` : null,
    `Safety status: Local bridge signing is safely PAUSED (fail-closed circuit breaker). ${vaultLine}.`,
    `Next step: Check Sirius API nodes (arcturus, lyrasithara, betelgeuse, aldebaran). Once synced, confirm /api/bridge/reserves is green and clear the local breaker in /operator.`,
    `(Hourly reminder while halted; a RECOVERED message will be sent automatically once live telemetry returns.)`,
  ]
    .filter(Boolean)
    .join('\n');
}

const VAULT_GOV_IFACE = new ethers.Interface([
  'event Paused(address account)',
  'event ValidatorSetUpdated(address[] validators, uint256 threshold)',
  'event TokenConfigured(address indexed token, bool enabled, uint256 minDepositWei, uint256 maxSingleWithdrawWei, uint256 maxDailyWithdrawWei, uint256 maxTotalDepositWei, uint256 minFeeWei, uint16 feeBps)',
  'event EmergencyCapsLowered(address indexed token, uint256 maxSingleWithdrawWei, uint256 maxDailyWithdrawWei, uint256 maxTotalDepositWei)',
  'event EmergencyTokenDisabled(address indexed token)',
  'event EmergencyValidatorRemoved(address indexed validator)',
]);

const TIMELOCK_GOV_IFACE = new ethers.Interface([
  'event CallScheduled(bytes32 indexed id, uint256 indexed index, address target, uint256 value, bytes data, bytes32 predecessor, uint256 delay)',
  'event CallExecuted(bytes32 indexed id, uint256 indexed index, address target, uint256 value, bytes data)',
  'event Cancelled(bytes32 indexed id)',
]);

const VAULT_GOV_TOPICS = [
  VAULT_GOV_IFACE.getEvent('Paused').topicHash,
  VAULT_GOV_IFACE.getEvent('ValidatorSetUpdated').topicHash,
  VAULT_GOV_IFACE.getEvent('TokenConfigured').topicHash,
  VAULT_GOV_IFACE.getEvent('EmergencyCapsLowered').topicHash,
  VAULT_GOV_IFACE.getEvent('EmergencyTokenDisabled').topicHash,
  VAULT_GOV_IFACE.getEvent('EmergencyValidatorRemoved').topicHash,
];

const TIMELOCK_GOV_TOPICS = [
  TIMELOCK_GOV_IFACE.getEvent('CallScheduled').topicHash,
  TIMELOCK_GOV_IFACE.getEvent('CallExecuted').topicHash,
  TIMELOCK_GOV_IFACE.getEvent('Cancelled').topicHash,
];

function u64DtoToBigInt(dto) {
  if (dto === undefined || dto === null) return null;
  if (typeof dto === 'bigint') return dto >= 0n ? dto : null;
  if (typeof dto === 'number') return Number.isSafeInteger(dto) && dto >= 0 ? BigInt(dto) : null;
  if (typeof dto === 'string') return /^\d+$/.test(dto.trim()) ? BigInt(dto.trim()) : null;
  if (Array.isArray(dto) && dto.length === 2) {
    const lo = Number(dto[0]);
    const hi = Number(dto[1]);
    if (
      !Number.isSafeInteger(lo) ||
      !Number.isSafeInteger(hi) ||
      lo < 0 ||
      hi < 0 ||
      lo > 0xffffffff ||
      hi > 0xffffffff
    ) {
      return null;
    }
    return (BigInt(hi >>> 0) << 32n) | BigInt(lo >>> 0);
  }
  return null;
}

/**
 * Fetch exact atomic balances of target mosaic IDs held by a Sirius L1 account
 * (e.g. Bridge Burn Vault or Capped Hot-Float Wallet).
 * - HTTP 404 (account has never received an on-chain tx yet) -> 0n for all requested mosaics.
 * - Any non-404 RPC/network error -> returns null (fail-closed so Watchtower never undercounts circulating supply).
 */
async function fetchSiriusAccountMosaicBalances(address, mosaicIds, overrideResponse = null) {
  const cleanAddr = String(address || '').replace(/[- ]/g, '').trim().toUpperCase();
  const wanted = new Set(
    (Array.isArray(mosaicIds) ? mosaicIds : [])
      .map((m) => String(m || '').replace(/^0x/i, '').trim().toUpperCase())
      .filter((m) => /^[0-9A-F]{16}$/.test(m))
  );
  const zeroMap = {};
  for (const id of wanted) zeroMap[id] = 0n;
  if (!cleanAddr || wanted.size === 0) return zeroMap;

  try {
    let resp = overrideResponse;
    if (resp === null) {
      // rc-16.6 (RC165-M-01): Require strict verifiedFresh === true from selectBestSiriusNode({ requireFresh: true }).
      if (typeof l1Client.selectBestSiriusNode !== 'function' || typeof l1Client.resolveVerifiedSiriusNodes !== 'function') {
        return null;
      }
      let sel = null;
      try {
        sel = await l1Client.selectBestSiriusNode({ requireFresh: true });
      } catch (_) {
        return null;
      }
      const verified = l1Client.resolveVerifiedSiriusNodes(sel);
      lastSiriusSelectionTelemetry = {
        ok: verified.ok,
        freshnessReason: verified.ok ? 'OK' : verified.reason,
        heightsByUrl: sel && sel.heightsByUrl ? { ...sel.heightsByUrl } : {},
      };
      if (!verified.ok || verified.urls.length === 0) {
        return null;
      }
      const urls = verified.urls;
      let notFoundCount = 0;
      let non404Errors = 0;
      let foundResp = null;
      for (const nodeUrl of urls) {
        try {
          foundResp = await l1Client.fetchJson(`${nodeUrl}/account/${cleanAddr}`, 5000);
          break;
        } catch (err) {
          if (err && (err.status === 404 || String(err.message || '').includes('HTTP 404'))) {
            notFoundCount += 1;
            continue;
          }
          non404Errors += 1;
        }
      }
      if (foundResp) {
        resp = foundResp;
      } else if (notFoundCount > 0 && non404Errors === 0) {
        // Every reachable candidate node agreed the account has no on-chain history yet
        return zeroMap;
      } else {
        // Mixed 404 + RPC error or all RPC errors -> fail closed (null), never falsely assume 0n!
        return null;
      }
    }
    if (resp && resp.__notFound) return zeroMap;
    const mosaics = resp && resp.account && Array.isArray(resp.account.mosaics) ? resp.account.mosaics : null;
    if (!mosaics) return null;
    const out = { ...zeroMap };
    for (const m of mosaics) {
      let idHex = '';
      if (Array.isArray(m.id) && m.id.length === 2) {
        const lo = Number(m.id[0]);
        const hi = Number(m.id[1]);
        if (!Number.isSafeInteger(lo) || !Number.isSafeInteger(hi) || lo < 0 || hi < 0 || lo > 0xffffffff || hi > 0xffffffff) {
          continue;
        }
        idHex = ((hi >>> 0).toString(16).padStart(8, '0') + (lo >>> 0).toString(16).padStart(8, '0')).toUpperCase();
      } else if (typeof m.id === 'string') {
        idHex = m.id.replace(/^0x/i, '').trim().toUpperCase();
      }
      if (!wanted.has(idHex)) continue;
      const amt = u64DtoToBigInt(m.amount);
      if (amt === null) return null;
      out[idHex] = amt;
    }
    return out;
  } catch (_) {
    return null;
  }
}

/**
 * Resolve all bridge-controlled Sirius inventory addresses (burn vault + capped hot-float wallet)
 * whose wrapped token holdings are NOT in user circulation.
 */
function getBridgeInventoryAddresses(cfg) {
  const addrs = new Set();
  const addClean = (raw) => {
    const clean = String(raw || '').replace(/[- ]/g, '').trim().toUpperCase();
    if (/^[VX][A-Z2-7]{39}$/.test(clean)) addrs.add(clean);
  };
  addClean(cfg.siriusBridgeAddress);
  addClean(cfg.siriusHotFloatAddress);
  if (Array.isArray(cfg.siriusInventoryAddresses)) {
    for (const a of cfg.siriusInventoryAddresses) addClean(a);
  }
  return Array.from(addrs);
}

async function fetchSiriusMosaicSupplyAtomic(mosaicIdHex, overrideResponse = null) {
  const cleanId = String(mosaicIdHex || '').replace(/^0x/i, '').trim().toUpperCase();
  if (!/^[0-9A-F]{16}$/.test(cleanId)) return null;
  try {
    let resp = overrideResponse;
    if (resp === null) {
      // rc-16.6 (RC165-M-01): Require strict verifiedFresh === true for total mosaic supply too!
      if (typeof l1Client.selectBestSiriusNode !== 'function' || typeof l1Client.resolveVerifiedSiriusNodes !== 'function') return null;
      const sel = await l1Client.selectBestSiriusNode({ requireFresh: true });
      const verified = l1Client.resolveVerifiedSiriusNodes(sel);
      lastSiriusSelectionTelemetry = {
        ok: verified.ok,
        freshnessReason: verified.ok ? 'OK' : verified.reason,
        heightsByUrl: sel && sel.heightsByUrl ? { ...sel.heightsByUrl } : {},
      };
      if (!verified.ok || verified.urls.length === 0) return null;
      let foundResp = null;
      for (const nodeUrl of verified.urls) {
        try {
          foundResp = await l1Client.fetchJson(`${nodeUrl}/mosaic/${cleanId}`, 5000);
          break;
        } catch (_) {}
      }
      if (!foundResp) return null;
      resp = foundResp;
    }
    const rawSupply = resp && resp.mosaic ? resp.mosaic.supply : undefined;
    if (rawSupply === undefined || rawSupply === null) return null;
    return u64DtoToBigInt(rawSupply);
  } catch (_) {
    return null;
  }
}

async function fetchBscVaultReserveAtomic(cfg, tokenAddress, overrideProvider = null) {
  if (!ethers.isAddress(cfg.vaultAddress)) return null;
  const run = async (provider) => {
    const vault = new ethers.Contract(cfg.vaultAddress, bridgeQuorum.BRIDGE_ABI.vaultAbi, provider);
    const snap = await vault.getReserveSnapshot(tokenAddress);
    return {
      totalBalanceWei: BigInt(snap.totalBalanceWei ?? snap[0]),
      accruedFeesWei: BigInt(snap.accruedFeesWei ?? snap[1]),
      backingReserveWei: BigInt(snap.backingReserveWei ?? snap[2]),
      backingReserveSiriusAtomic: BigInt(snap.backingReserveSiriusAtomic ?? snap[3]),
      remainingDailyCapWei: BigInt(snap.remainingDailyCapWei ?? snap[4]),
      isPaused: Boolean(snap.isPaused ?? snap[5]),
    };
  };
  if (overrideProvider) return await run(overrideProvider);
  for (const url of cfg.bscRpcUrls) {
    try {
      const provider = new ethers.JsonRpcProvider(url, cfg.bscChainId, { staticNetwork: true });
      return await run(provider);
    } catch (_) {}
  }
  return null;
}

/**
 * Pure solvency evaluator (unit-testable without network calls).
 */
function evaluateSolvency({ bscReserveAtomic, siriusCirculatingAtomic }) {
  const bsc = BigInt(bscReserveAtomic);
  const sir = BigInt(siriusCirculatingAtomic);
  const surplusAtomic = bsc - sir;
  const solvent = surplusAtomic >= 0n;
  const coverageRatio =
    sir === 0n ? (bsc >= 0n ? 1.0 : 0.0) : Number((bsc * 10_000n) / sir) / 10_000;
  return {
    solvent,
    bscReserveAtomic: bsc.toString(),
    siriusCirculatingAtomic: sir.toString(),
    surplusAtomic: surplusAtomic.toString(),
    bscReserveFloat: Number(bsc) / 1e6,
    siriusCirculatingFloat: Number(sir) / 1e6,
    surplusFloat: Number(surplusAtomic) / 1e6,
    coveragePct: Number((coverageRatio * 100).toFixed(2)),
  };
}

async function runReservesAudit({
  overrideConfig = null,
  overrideBscProvider = null,
  overrideSiriusSupply = null,
  overrideSiriusInventory = null,
  autoPauseOnDeficit = true,
  customDb = null,
} = {}) {
  const cfg = overrideConfig || bridgeQuorum.getActiveBridgeConfig();
  const checkedAt = Date.now();
  const assets = {};
  let allSolvent = true;
  let anyPausedOnBsc = false;
  let bscVaultReachable = false;

  // Fetch unissued/returned bridge inventory (burn vault + capped hot-float wallet) so pre-minted
  // unissued float sitting in bridge wallets is NOT counted as user circulating supply.
  // When overrideSiriusSupply is provided without overrideSiriusInventory (legacy unit tests),
  // treat overrideSiriusSupply directly as circulating supply (inventory = 0n).
  const inventoryAddresses = getBridgeInventoryAddresses(cfg);
  const mosaicIdBySym = {
    USDT: String(cfg.tokens?.USDT?.siriusMosaicId || '').replace(/^0x/i, '').trim().toUpperCase(),
    BNB: String(cfg.tokens?.BNB?.siriusMosaicId || '').replace(/^0x/i, '').trim().toUpperCase(),
  };
  let bridgeInventoryBySym = { USDT: 0n, BNB: 0n };
  let hotFloatBySym = { USDT: null, BNB: null };
  let inventoryFetchFailed = false;
  const hotFloatAddrClean = String(cfg.siriusHotFloatAddress || '').replace(/[- ]/g, '').trim().toUpperCase();

  if (overrideSiriusInventory !== null) {
    for (const sym of ['USDT', 'BNB']) {
      if (overrideSiriusInventory[sym] !== undefined) {
        bridgeInventoryBySym[sym] = BigInt(overrideSiriusInventory[sym]);
      }
    }
  } else if (!overrideSiriusSupply && inventoryAddresses.length > 0) {
    const wantedMosaicIds = Object.values(mosaicIdBySym).filter((id) => /^[0-9A-F]{16}$/.test(id));
    if (wantedMosaicIds.length > 0) {
      const results = await Promise.all(
        inventoryAddresses.map((addr) => fetchSiriusAccountMosaicBalances(addr, wantedMosaicIds))
      );
      for (let idx = 0; idx < results.length; idx++) {
        const balMap = results[idx];
        const addr = inventoryAddresses[idx];
        if (!balMap) {
          inventoryFetchFailed = true;
          break;
        }
        for (const sym of ['USDT', 'BNB']) {
          const mId = mosaicIdBySym[sym];
          if (mId && balMap[mId] !== undefined) {
            bridgeInventoryBySym[sym] += balMap[mId];
            if (hotFloatAddrClean && addr === hotFloatAddrClean) {
              hotFloatBySym[sym] = balMap[mId];
            }
          }
        }
      }
    }
  }

  for (const sym of ['USDT', 'BNB']) {
    const tok = cfg.tokens[sym];
    const [siriusTotalSupply, bscSnap] = await Promise.all([
      overrideSiriusSupply && overrideSiriusSupply[sym] !== undefined
        ? Promise.resolve(BigInt(overrideSiriusSupply[sym]))
        : fetchSiriusMosaicSupplyAtomic(tok.siriusMosaicId),
      fetchBscVaultReserveAtomic(cfg, tok.bscTokenAddress, overrideBscProvider),
    ]);

    if (bscSnap) {
      bscVaultReachable = true;
      if (bscSnap.isPaused) anyPausedOnBsc = true;
    }

    const invAtomic = inventoryFetchFailed ? null : bridgeInventoryBySym[sym];
    const siriusCirculating =
      siriusTotalSupply !== null && invAtomic !== null
        ? siriusTotalSupply > invAtomic
          ? siriusTotalSupply - invAtomic
          : 0n
        : null;

    if (bscSnap && siriusCirculating !== null) {
      const ev = evaluateSolvency({
        bscReserveAtomic: bscSnap.backingReserveSiriusAtomic,
        siriusCirculatingAtomic: siriusCirculating,
      });
      if (!ev.solvent) allSolvent = false;
      // Item 4f: Alert when daily outflow approaches >= 80% of maxDailyWithdrawAtomic
      const maxDailyWei = BigInt(tok.maxDailyWithdrawAtomic || 0n) * bridgeQuorum.BSC_TO_SIRIUS_SCALE;
      const dailyUsedWei = maxDailyWei > bscSnap.remainingDailyCapWei ? maxDailyWei - bscSnap.remainingDailyCapWei : 0n;
      const dailyCapUsedPct = maxDailyWei > 0n ? Number((dailyUsedWei * 10_000n) / maxDailyWei) / 100 : 0;
      if (maxDailyWei > 0n && dailyCapUsedPct >= 80) {
        bridgeAlerts
          .sendBridgeAlert(
            `DAILY OUTFLOW CAP APPROACHING (${cfg.networkEnv} ${sym})`,
            `${sym} daily outflow at ${dailyCapUsedPct.toFixed(1)}% of cap (remaining: ${(Number(bscSnap.remainingDailyCapWei / bridgeQuorum.BSC_TO_SIRIUS_SCALE) / 1e6).toFixed(4)} ${sym})`,
            { key: `dailycap:${cfg.networkEnv}:${sym}`, cooldownMs: 300_000 }
          )
          .catch(() => {});
      }
      // Hunt #3 M-2: Monitor Sirius hot-float balance against configured siriusHotFloatLimitAtomic
      const hotFloatLimitAtomic = BigInt(tok.siriusHotFloatLimitAtomic || 0n);
      const hotFloatBalanceAtomic = hotFloatBySym[sym];
      const hotFloatExceeded =
        hotFloatLimitAtomic > 0n && hotFloatBalanceAtomic !== null && hotFloatBalanceAtomic > hotFloatLimitAtomic;
      if (hotFloatExceeded) {
        bridgeAlerts
          .sendBridgeAlert(
            `HOT-FLOAT CAP EXCEEDED (${cfg.networkEnv} ${sym})`,
            `Sirius hot-float wallet holds ${(Number(hotFloatBalanceAtomic) / 1e6).toFixed(4)} ${sym}, exceeding configured limit ${(Number(hotFloatLimitAtomic) / 1e6).toFixed(4)} ${sym}. Sweep excess back to Cold Issuer!`,
            { key: `hotfloat:${cfg.networkEnv}:${sym}`, cooldownMs: 300_000 }
          )
          .catch(() => {});
      }
      assets[sym] = {
        ...ev,
        siriusTotalSupplyAtomic: siriusTotalSupply.toString(),
        siriusTotalSupplyFloat: Number(siriusTotalSupply) / 1e6,
        siriusBridgeInventoryAtomic: invAtomic.toString(),
        siriusBridgeInventoryFloat: Number(invAtomic) / 1e6,
        hotFloatBalanceFloat: hotFloatBalanceAtomic !== null ? Number(hotFloatBalanceAtomic) / 1e6 : null,
        hotFloatLimitFloat: hotFloatLimitAtomic > 0n ? Number(hotFloatLimitAtomic) / 1e6 : null,
        hotFloatExceeded,
        status: ev.solvent ? 'BACKED_1_TO_1' : 'DEFICIT_ALERT',
        remainingDailyCapFloat: Number(bscSnap.remainingDailyCapWei / bridgeQuorum.BSC_TO_SIRIUS_SCALE) / 1e6,
        dailyCapUsedPct: Number(dailyCapUsedPct.toFixed(2)),
        bscPaused: bscSnap.isPaused,
        bscTokenAddress: tok.bscTokenAddress,
        siriusMosaicId: tok.siriusMosaicId,
      };
    } else {
      assets[sym] = {
        solvent: null,
        status: !cfg.contractsDeployed ? 'AWAITING_VAULT_DEPLOYMENT' : 'RPC_UNAVAILABLE',
        bscReserveFloat: bscSnap ? Number(bscSnap.backingReserveSiriusAtomic) / 1e6 : null,
        siriusTotalSupplyFloat: siriusTotalSupply !== null ? Number(siriusTotalSupply) / 1e6 : null,
        siriusBridgeInventoryFloat: invAtomic !== null ? Number(invAtomic) / 1e6 : null,
        siriusCirculatingFloat: siriusCirculating !== null ? Number(siriusCirculating) / 1e6 : null,
        bscTokenAddress: tok.bscTokenAddress,
        siriusMosaicId: tok.siriusMosaicId,
      };
    }
  }

  const anyDataMissing = Object.values(assets).some((a) => a.solvent === null);
  const confirmedSolvent = bscVaultReachable && !anyDataMissing && allSolvent;
  if (bscVaultReachable && anyDataMissing) {
    consecutiveMissingStreak += 1;
  } else {
    consecutiveMissingStreak = 0;
  }

  let autoPauseTxHash = null;
  const allowAutoPause = cfg.isMainnet
    ? Boolean(autoPauseOnDeficit) // Mainnet ALWAYS enforces auto-pause when enabled (cannot be disabled via env)
    : Boolean(autoPauseOnDeficit && String(process.env.BRIDGE_WATCHTOWER_AUTO_PAUSE || 'true').toLowerCase() !== 'false');
  // rc-9 (Hunt #19 L-2 / Review M-3): Immediate trip on confirmed insolvency (!allSolvent),
  // but require MAINNET_MISSING_TELEMETRY_PAUSE_STREAK (3) consecutive misses before halting on transient RPC blips.
  const missingTelemetryTripReached =
    cfg.isMainnet && anyDataMissing && consecutiveMissingStreak >= MAINNET_MISSING_TELEMETRY_PAUSE_STREAK;
  if (bscVaultReachable && (!allSolvent || missingTelemetryTripReached) && allowAutoPause) {
    const isDeficit = !allSolvent;
    const reason = isDeficit
      ? `Proof-of-Reserves deficit detected on ${cfg.networkEnv} — halting bridge`
      : `Proof-of-Reserves supply telemetry unavailable on ${cfg.networkEnv} (streak=${consecutiveMissingStreak}/${MAINNET_MISSING_TELEMETRY_PAUSE_STREAK}) — fail-closed halt`;
    bridgeQuorum.setBridgeCircuitBreaker(true, reason, { networkEnv: cfg.networkEnv, customDb });
    console.error(`[Watchtower] 🚨 ${reason}`);
    if (isDeficit) {
      bridgeAlerts
        .sendBridgeAlert(
          `CRITICAL: RESERVE DEFICIT DETECTED (${cfg.networkEnv})`,
          `${reason}\nACTION: Pause the BSC Vault immediately via /guardian-pause.html and investigate reserves!`,
          { key: `wt:deficit:${cfg.networkEnv}`, cooldownMs: DEFICIT_ALERT_COOLDOWN_MS }
        )
        .catch(() => {});
    } else {
      telemetryHaltNotified = true;
      const body = formatTelemetryHaltAlert({
        networkEnv: cfg.networkEnv,
        streak: consecutiveMissingStreak,
        threshold: MAINNET_MISSING_TELEMETRY_PAUSE_STREAK,
        assets,
        pausedOnBsc: anyPausedOnBsc,
        siriusTelemetry: lastSiriusSelectionTelemetry,
      });
      bridgeAlerts
        .sendBridgeAlert(`WATCHTOWER TELEMETRY HALT (${cfg.networkEnv})`, body, {
          key: `wt:telemetry:${cfg.networkEnv}`,
          cooldownMs: TELEMETRY_HALT_ALERT_COOLDOWN_MS,
        })
        .catch(() => {});
    }

    // Item 4c & 4f: Server Watchtower is strictly ALERT-ONLY + local circuit-breaker halt.
    // The guardian key NEVER resides on the VPS; on-chain vault.pause() is executed manually
    // by the guardian from a hardware or mobile wallet upon receiving the Telegram alert.
  } else if (bscVaultReachable && cfg.isMainnet && anyDataMissing && allowAutoPause) {
    console.warn(
      `[Watchtower] ⚠️ Proof-of-Reserves supply telemetry unavailable on ${cfg.networkEnv} ` +
        `(streak=${consecutiveMissingStreak}/${MAINNET_MISSING_TELEMETRY_PAUSE_STREAK}; awaiting streak threshold before breaker trip)`
    );
  } else if (confirmedSolvent && telemetryHaltNotified) {
    telemetryHaltNotified = false;
    const breakerNow = bridgeQuorum.getBridgeCircuitBreakerStatus(cfg.networkEnv, customDb);
    const breakerNote = breakerNow && breakerNow.tripped
      ? 'Local circuit breaker is still latched from the outage — review /api/bridge/reserves and clear it in /operator when ready.'
      : 'Local bridge circuit breaker is clear and bridge operations are active.';
    bridgeAlerts
      .sendBridgeAlert(
        `WATCHTOWER TELEMETRY RECOVERED (${cfg.networkEnv})`,
        `Live 1:1 Proof-of-Reserves telemetry is healthy again on ${cfg.networkEnv} (confirmedSolvent=true).\n${breakerNote}`,
        { key: `wt:recovered:${cfg.networkEnv}`, cooldownMs: 60_000 }
      )
      .catch(() => {});
  }

  const report = {
    ok: true,
    checkedAt,
    checkedAtIso: new Date(checkedAt).toISOString(),
    networkEnv: cfg.networkEnv,
    bscChainId: cfg.bscChainId,
    bscNetworkName: cfg.bscNetworkName,
    vaultAddress: cfg.vaultAddress || null,
    factoryAddress: cfg.factoryAddress || null,
    siriusBridgeAddress: cfg.siriusBridgeAddress || null,
    bscExplorerUrl: cfg.vaultAddress ? `${cfg.bscExplorerBase}/address/${cfg.vaultAddress}` : null,
    siriusExplorerUrl: cfg.siriusBridgeAddress ? `${cfg.siriusExplorerBase}/account/${cfg.siriusBridgeAddress}` : null,
    contractsDeployed: cfg.contractsDeployed,
    bscVaultReachable,
    confirmedSolvent,
    allSolvent: bscVaultReachable && !anyDataMissing ? allSolvent : null,
    consecutiveMissingStreak,
    pausedOnBsc: anyPausedOnBsc,
    circuitBreaker: bridgeQuorum.getBridgeCircuitBreakerStatus(cfg.networkEnv, customDb),
    autoPauseTxHash,
    assets,
  };

  const prevReport = lastReport;
  lastReport = report;
  // Hunt #3 L-6: Avoid unauthenticated SQLite write amplification on unchanged ?refresh=1 polls
  const shouldPersistSnapshot =
    !prevReport ||
    prevReport.confirmedSolvent !== confirmedSolvent ||
    prevReport.pausedOnBsc !== anyPausedOnBsc ||
    checkedAt - Number(prevReport.checkedAt || 0) >= 60_000;
  if (shouldPersistSnapshot) {
    try {
      clobDb.recordBridgeReserveSnapshot(
        {
          networkEnv: cfg.networkEnv,
          solvent: confirmedSolvent,
          pausedOnBsc: anyPausedOnBsc,
          snapshot: report,
        },
        customDb
      );
    } catch (_) {}
  }

  return report;
}

async function getPublicReservesReport({ forceRefresh = false, allowBypassCooldown = false } = {}) {
  const liveBreakerTripped = Boolean(bridgeQuorum.getBridgeCircuitBreakerStatus()?.tripped);
  const cachedBreakerTripped = Boolean(lastReport?.circuitBreaker?.tripped);
  const cacheAgeMs = lastReport ? Date.now() - lastReport.checkedAt : Infinity;
  // Unauthenticated callers can trigger refresh at most once every 10s (prevents RPC amplification DoS)
  const effectiveForce = forceRefresh && (allowBypassCooldown || cacheAgeMs >= 10_000);
  if (
    !effectiveForce &&
    lastReport &&
    cacheAgeMs < 30_000 &&
    liveBreakerTripped === cachedBreakerTripped
  ) {
    return lastReport;
  }
  return await runReservesAudit({ autoPauseOnDeficit: false });
}

/**
 * Monitor BridgeTimelock & SiriusBridgeVault on-chain governance/security events and fire
 * immediate Telegram alerts via bridge_alerts.js so the timelock delay actually warns operators.
 *
 * Monitored events:
 *  - TimelockController: CallScheduled, CallExecuted, Cancelled
 *  - SiriusBridgeVault:  Paused, ValidatorSetUpdated, TokenConfigured
 */
async function pollGovernanceEvents({
  overrideConfig = null,
  overrideBscProvider = null,
  customDb = null,
  alertFn = null,
} = {}) {
  const cfg = overrideConfig || bridgeQuorum.getActiveBridgeConfig();
  const hasVault = ethers.isAddress(cfg.vaultAddress);
  const hasTimelock = ethers.isAddress(cfg.timelockAddress);
  if (!hasVault && !hasTimelock) {
    return { ok: true, skipped: true, reason: 'no_contracts_configured', alerts: [] };
  }

  const sendAlert = typeof alertFn === 'function' ? alertFn : bridgeAlerts.sendBridgeAlert;
  const cursorKey = `watchtower_gov_block_${cfg.networkEnv}`;

  const runWithProvider = async (provider) => {
    const latestBlock = Number(await provider.getBlockNumber());
    if (!Number.isFinite(latestBlock) || latestBlock < 0) {
      throw new Error('Invalid latestBlock from BSC RPC');
    }

    const savedRaw = clobDb.getBridgeCursor(cursorKey, customDb);
    const savedBlock = savedRaw !== null && /^\d+$/.test(String(savedRaw)) ? Number(savedRaw) : null;
    const fromBlock =
      savedBlock !== null
        ? savedBlock + 1
        : Math.max(0, latestBlock - GOV_POLL_LOOKBACK_BLOCKS);

    if (fromBlock > latestBlock) {
      return { ok: true, fromBlock, toBlock: latestBlock, alerts: [] };
    }

    const toBlock = Math.min(latestBlock, fromBlock + GOV_POLL_MAX_RANGE - 1);
    const alerts = [];

    if (hasVault) {
      const vaultLogs = [];
      const seenVaultLogKeys = new Set();
      for (let start = fromBlock; start <= toBlock; start += GOV_POLL_CHUNK_SIZE) {
        const end = Math.min(toBlock, start + GOV_POLL_CHUNK_SIZE - 1);
        const chunk = await provider.getLogs({
          address: cfg.vaultAddress,
          fromBlock: start,
          toBlock: end,
          topics: [VAULT_GOV_TOPICS],
        });
        for (const l of chunk || []) {
          const lk = `${l.transactionHash || ''}:${l.index ?? l.logIndex ?? 0}`;
          if (!seenVaultLogKeys.has(lk)) {
            seenVaultLogKeys.add(lk);
            vaultLogs.push(l);
          }
        }
      }
      for (const log of vaultLogs) {
        let parsed = null;
        try {
          parsed = VAULT_GOV_IFACE.parseLog(log);
        } catch (_) {
          continue;
        }
        if (!parsed) continue;
        let title = `BRIDGE VAULT ${parsed.name} (${cfg.networkEnv})`;
        let body = `Block #${log.blockNumber} tx=${log.transactionHash}\nVault=${cfg.vaultAddress}`;
        if (parsed.name === 'Paused') {
          body += `\nPausedBy=${parsed.args.account}`;
        } else if (parsed.name === 'ValidatorSetUpdated') {
          const vals = Array.from(parsed.args.validators || []);
          body += `\nThreshold=${parsed.args.threshold.toString()}/${vals.length}\nValidators=${vals.join(', ')}`;
        } else if (parsed.name === 'TokenConfigured') {
          body +=
            `\nToken=${parsed.args.token} enabled=${parsed.args.enabled}` +
            `\nMaxSingle=${parsed.args.maxSingleWithdrawWei.toString()} MaxDaily=${parsed.args.maxDailyWithdrawWei.toString()} MaxTotalDeposit=${parsed.args.maxTotalDepositWei.toString()}` +
            `\nMinFee=${parsed.args.minFeeWei.toString()} FeeBps=${parsed.args.feeBps.toString()}`;
        } else if (parsed.name === 'EmergencyCapsLowered') {
          body +=
            `\nToken=${parsed.args.token}` +
            `\nNewMaxSingle=${parsed.args.maxSingleWithdrawWei.toString()} NewMaxDaily=${parsed.args.maxDailyWithdrawWei.toString()} NewMaxTotalDeposit=${parsed.args.maxTotalDepositWei.toString()}`;
        } else if (parsed.name === 'EmergencyTokenDisabled') {
          body += `\nToken=${parsed.args.token} DISABLED via RISK_REDUCER_ROLE`;
        } else if (parsed.name === 'EmergencyValidatorRemoved') {
          body += `\nRemovedValidator=${parsed.args.validator} via RISK_REDUCER_ROLE`;
        }
        const key = `gov:vault:${parsed.name}:${log.transactionHash}:${log.index ?? log.logIndex ?? 0}`;
        alerts.push({ source: 'vault', event: parsed.name, blockNumber: log.blockNumber, txHash: log.transactionHash, title, body });
        await Promise.resolve(sendAlert(title, body, { key, cooldownMs: 300_000 })).catch(() => {});
      }
    }

    if (hasTimelock) {
      const tlLogs = [];
      const seenTlLogKeys = new Set();
      for (let start = fromBlock; start <= toBlock; start += GOV_POLL_CHUNK_SIZE) {
        const end = Math.min(toBlock, start + GOV_POLL_CHUNK_SIZE - 1);
        const chunk = await provider.getLogs({
          address: cfg.timelockAddress,
          fromBlock: start,
          toBlock: end,
          topics: [TIMELOCK_GOV_TOPICS],
        });
        for (const l of chunk || []) {
          const lk = `${l.transactionHash || ''}:${l.index ?? l.logIndex ?? 0}`;
          if (!seenTlLogKeys.has(lk)) {
            seenTlLogKeys.add(lk);
            tlLogs.push(l);
          }
        }
      }
      for (const log of tlLogs) {
        let parsed = null;
        try {
          parsed = TIMELOCK_GOV_IFACE.parseLog(log);
        } catch (_) {
          continue;
        }
        if (!parsed) continue;
        let title = `BRIDGE TIMELOCK ${parsed.name} (${cfg.networkEnv})`;
        let body = `Block #${log.blockNumber} tx=${log.transactionHash}\nTimelock=${cfg.timelockAddress}\nOperationId=${parsed.args.id}`;
        if (parsed.name === 'CallScheduled') {
          body +=
            `\nTarget=${parsed.args.target} Value=${parsed.args.value.toString()}` +
            `\nDelay=${parsed.args.delay.toString()}s Selector=${String(parsed.args.data || '').slice(0, 10)}`;
        } else if (parsed.name === 'CallExecuted') {
          body +=
            `\nTarget=${parsed.args.target} Value=${parsed.args.value.toString()}` +
            `\nSelector=${String(parsed.args.data || '').slice(0, 10)}`;
        }
        const key = `gov:timelock:${parsed.name}:${log.transactionHash}:${log.index ?? log.logIndex ?? 0}`;
        alerts.push({ source: 'timelock', event: parsed.name, blockNumber: log.blockNumber, txHash: log.transactionHash, title, body });
        await Promise.resolve(sendAlert(title, body, { key, cooldownMs: 300_000 })).catch(() => {});
      }
    }

    clobDb.setBridgeCursor(cursorKey, String(toBlock), customDb);
    return { ok: true, fromBlock, toBlock, alerts };
  };

  if (overrideBscProvider) {
    return await runWithProvider(overrideBscProvider);
  }
  for (const url of cfg.bscRpcUrls || []) {
    try {
      const provider = new ethers.JsonRpcProvider(url, cfg.bscChainId, { staticNetwork: true });
      return await runWithProvider(provider);
    } catch (_) {}
  }
  return { ok: false, error: 'All BSC RPC URLs unavailable for governance event polling', alerts: [] };
}

const VAULT_WITHDRAWN_IFACE = new ethers.Interface([
  'event Withdrawn(bytes32 indexed siriusTxHash, address indexed token, address indexed recipient, uint256 amountWei, uint256 feeWei, uint256 netPayoutWei, address relayer)',
]);
const VAULT_WITHDRAWN_TOPIC = VAULT_WITHDRAWN_IFACE.getEvent('Withdrawn').topicHash;
const WITHDRAWN_AUDIT_LOOKBACK_BLOCKS = 4800; // Hunt #12 M-1 / Hunt #15 I-1: Aligned with Cloudflare watchtower 4,800-block window (~1h-4h on BSC)
const WITHDRAWN_AUDIT_CHUNK_SIZE = 500;

async function defaultVerifySiriusBurnExists(siriusTxHash, cfg, expectedEvent = null) {
  const cleanHash = String(siriusTxHash || '').replace(/^0x/i, '').trim().toUpperCase();
  if (!/^[0-9A-F]{64}$/.test(cleanHash)) {
    return { exists: false, reason: 'INVALID_HASH' };
  }
  const expectedNetType = Number(cfg.siriusNetworkType || (cfg.isMainnet ? 184 : 168));
  const explicitMainnetNode = cfg.isMainnet ? String(process.env.SIRIUS_MAINNET_NODE_URL || '').trim() : '';
  let nodes = [];
  let freshnessFailureReason = 'SIRIUS_NODE_FRESHNESS_UNVERIFIED';
  // rc-16.6 (RC165-M-01): Treat explicitMainnetNode as a candidate INSIDE verified selection (NEVER outside!).
  // Every endpoint MUST pass height, network identity, genesis hash & wall-clock freshness verification.
  if (typeof l1Client.selectBestSiriusNode === 'function' && typeof l1Client.resolveVerifiedSiriusNodes === 'function') {
    try {
      const candidates = explicitMainnetNode
        ? Array.from(new Set([explicitMainnetNode, ...(Array.isArray(cfg.siriusRpcUrls) ? cfg.siriusRpcUrls : [])].filter(Boolean)))
        : cfg.isMainnet
        ? Array.from(new Set([
            process.env.SIRIUS_NODE_URL,
            ...(Array.isArray(l1Client.CANDIDATE_NODE_URLS) ? l1Client.CANDIDATE_NODE_URLS : []),
            'https://arcturus.xpxsirius.io',
            'https://lyrasithara.xpxsirius.io',
            'https://betelgeuse.xpxsirius.io',
            'https://aldebaran.xpxsirius.io',
          ].filter(Boolean)))
        : (Array.isArray(l1Client.CANDIDATE_NODE_URLS) && l1Client.CANDIDATE_NODE_URLS.length > 0
            ? l1Client.CANDIDATE_NODE_URLS
            : ['https://api-2.testnet2.xpxsirius.io', 'https://api-1.testnet2.xpxsirius.io']);
      const sel = await l1Client.selectBestSiriusNode({
        candidateUrls: candidates,
        requireFresh: true,
        expectedNetworkType: expectedNetType,
        expectedGenerationHash: cfg.siriusGenerationHash || null,
        customDb: cfg.customDb || null,
      });
      const verified = l1Client.resolveVerifiedSiriusNodes(sel);
      if (verified.ok && verified.urls.length > 0) {
        nodes = verified.urls;
      } else if (verified.reason) {
        freshnessFailureReason = verified.reason;
      }
    } catch (err) {
      freshnessFailureReason = `HEIGHT_PROBE_ERROR:${err && err.message ? err.message : String(err)}`;
    }
  }
  // rc-16.6 (RC165-M-01): If no verified-fresh Sirius nodes exist, fail closed as INCONCLUSIVE (exists: null)
  // so Watchtower holds its cursor instead of querying unverified/stale nodes!
  if (nodes.length === 0) {
    return { exists: null, reason: `SIRIUS_NODE_FRESHNESS_UNVERIFIED:${freshnessFailureReason}` };
  }

  let anyNodeReachable = false;
  let allReturned404 = true;
  const sdk = require('tsjs-xpx-chain-sdk');
  const forbiddenSenders = new Set(
    [cfg.siriusBridgeAddress, cfg.siriusHotFloatAddress, cfg.siriusColdIssuerAddress]
      .map((a) => String(a || '').replace(/[- ]/g, '').trim().toUpperCase())
      .filter((a) => /^[VX][A-Z2-7]{39}$/.test(a))
  );

  for (const rawBase of nodes) {
    const base = String(rawBase || '').replace(/\/$/, '');
    if (!base) continue;
    try {
      const res = await fetch(`${base}/transactions/confirmed/${cleanHash}`, { signal: AbortSignal.timeout(7000) });
      if (res.status === 404) {
        anyNodeReachable = true;
        continue;
      }
      if (!res.ok) continue;
      anyNodeReachable = true;
      allReturned404 = false;
      const txWrap = await res.json();
      const tx = txWrap?.transaction;
      const meta = txWrap?.meta || {};
      if (!tx || Number(tx.type) !== 16724) {
        return { exists: false, reason: 'NOT_TRANSFER_TX' };
      }
      if (meta.aggregateHash) {
        return { exists: false, reason: 'AGGREGATE_INNER_TX' };
      }
      if (meta.hash && String(meta.hash).replace(/^0x/i, '').toUpperCase() !== cleanHash) {
        return { exists: false, reason: 'META_HASH_MISMATCH' };
      }
      if (tx.version !== undefined && ((Number(tx.version) >>> 24) & 0xff) !== expectedNetType) {
        return { exists: false, reason: 'WRONG_SIRIUS_NETWORK' };
      }

      // Reject bridge self-transfers / hot-float / issuer burns
      const signerPub = String(tx.signer || '').trim().toUpperCase();
      if (/^[0-9A-F]{64}$/.test(signerPub)) {
        try {
          const senderPlain = sdk.Address.createFromPublicKey(signerPub, expectedNetType).plain().toUpperCase();
          if (forbiddenSenders.has(senderPlain)) {
            return { exists: false, reason: `SELF_TRANSFER_DETECTED (${senderPlain})` };
          }
        } catch (_) {}
      }

      let recipientPlain = '';
      try {
        const rawRecip = String(tx.recipient || '');
        recipientPlain = /^[VX][A-Z2-7]{39}$/i.test(rawRecip)
          ? rawRecip.toUpperCase()
          : sdk.Address.createFromEncoded(rawRecip).plain().toUpperCase();
      } catch (_) {
        return { exists: false, reason: 'UNPARSEABLE_RECIPIENT' };
      }
      if (cfg.siriusBridgeAddress && recipientPlain !== cfg.siriusBridgeAddress.toUpperCase()) {
        return { exists: false, reason: `RECIPIENT_MISMATCH (${recipientPlain} != ${cfg.siriusBridgeAddress})` };
      }

      // Cross-check exact token mosaic, exact amountWei, and exact BSC recipient memo against the BSC Withdrawn event
      if (expectedEvent) {
        const mosaics = Array.isArray(tx.mosaics) ? tx.mosaics : [];
        if (mosaics.length !== 1) {
          return { exists: false, reason: `INVALID_MOSAIC_COUNT (${mosaics.length})` };
        }
        const rawId = mosaics[0].id;
        const mosaicHex =
          typeof rawId === 'string'
            ? rawId.replace(/^0x/i, '').toUpperCase().padStart(16, '0')
            : u64DtoToBigInt(rawId).toString(16).toUpperCase().padStart(16, '0');
        const burnedAtomic = u64DtoToBigInt(mosaics[0].amount);
        const burnedWei = burnedAtomic * bridgeQuorum.BSC_TO_SIRIUS_SCALE;

        const tokEntries = Object.values(cfg.tokens || {});
        if (tokEntries.length > 0 && expectedEvent.token) {
          const expectedTok = tokEntries.find(
            (t) => String(t.bscTokenAddress || '').toLowerCase() === String(expectedEvent.token).toLowerCase()
          );
          if (!expectedTok || String(expectedTok.siriusMosaicId || '').toUpperCase() !== mosaicHex) {
            return { exists: false, reason: `TOKEN_MOSAIC_MISMATCH (sirius=${mosaicHex}, bscToken=${expectedEvent.token})` };
          }
        }
        if (expectedEvent.amountWei !== undefined && burnedWei.toString() !== String(expectedEvent.amountWei)) {
          return {
            exists: false,
            reason: `AMOUNT_MISMATCH (siriusBurnWei=${burnedWei.toString()} != bscWithdrawnWei=${expectedEvent.amountWei})`,
          };
        }
        if (expectedEvent.recipient) {
          const msg = tx.message || {};
          const msgHex = Number(msg.type) === 0 ? String(msg.payload || '').replace(/^0x/i, '').trim() : '';
          const msgText =
            msgHex && msgHex.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(msgHex)
              ? Buffer.from(msgHex, 'hex').toString('utf8')
              : '';
          const memoCheck = bridgeQuorum.parseBscWithdrawMemo(msgText);
          if (!memoCheck.valid || memoCheck.address.toLowerCase() !== String(expectedEvent.recipient).toLowerCase()) {
            return {
              exists: false,
              reason: `MEMO_RECIPIENT_MISMATCH (memo=${memoCheck.address || 'invalid'} != bscRecipient=${expectedEvent.recipient})`,
            };
          }
        }
      }

      return { exists: true, reason: 'CONFIRMED_ON_SIRIUS' };
    } catch (_) {}
  }

  if (!anyNodeReachable) {
    return { exists: null, reason: 'ALL_SIRIUS_NODES_UNREACHABLE' };
  }
  if (allReturned404) {
    return { exists: false, reason: 'NOT_FOUND_ON_SIRIUS' };
  }
  return { exists: null, reason: 'SIRIUS_RPC_INCONCLUSIVE' };
}

/**
 * Audit every recent BSC Vault `Withdrawn(siriusTxHash, ...)` event against Sirius L1.
 * Fires an immediate CRITICAL Telegram alert on ANY BSC payout that has NO matching confirmed Sirius burn
 * (or mismatched token/amount/recipient/self-transfer), even if well below the 80% daily cap threshold.
 */
async function auditRecentBscWithdrawalsAgainstSirius({
  overrideConfig = null,
  overrideBscProvider = null,
  overrideSiriusCheckFn = null,
  alertFn = null,
  customDb = null,
} = {}) {
  const cfg = overrideConfig || bridgeQuorum.getActiveBridgeConfig();
  if (!cfg.vaultAddress || !ethers.isAddress(cfg.vaultAddress)) {
    return { ok: true, skipped: true, checked: 0, unmatched: [] };
  }
  const sendAlert = alertFn || bridgeAlerts.sendBridgeAlert;
  const checkSiriusBurn = overrideSiriusCheckFn || ((hash, ev) => defaultVerifySiriusBurnExists(hash, cfg, ev));
  const cursorKey = `wt_withdrawn:${cfg.networkEnv}:${cfg.vaultAddress.toLowerCase()}`;

  const runWithProvider = async (provider) => {
    const latestBlock = Number(await provider.getBlockNumber());
    if (!Number.isFinite(latestBlock) || latestBlock < 0) {
      throw new Error('Invalid latestBlock from BSC RPC');
    }
    const savedRaw = clobDb.getBridgeCursor(cursorKey, customDb);
    const savedBlock = savedRaw !== null && /^\d+$/.test(String(savedRaw)) ? Number(savedRaw) : null;
    const fromBlock =
      savedBlock !== null ? savedBlock + 1 : Math.max(0, latestBlock - WITHDRAWN_AUDIT_LOOKBACK_BLOCKS);
    if (fromBlock > latestBlock) {
      return { ok: true, fromBlock, toBlock: latestBlock, checked: 0, unmatched: [] };
    }
    const toBlock = Math.min(latestBlock, fromBlock + WITHDRAWN_AUDIT_LOOKBACK_BLOCKS);
    const logs = [];
    for (let start = fromBlock; start <= toBlock; start += WITHDRAWN_AUDIT_CHUNK_SIZE) {
      const end = Math.min(toBlock, start + WITHDRAWN_AUDIT_CHUNK_SIZE - 1);
      const chunkLogs = await provider.getLogs({
        address: cfg.vaultAddress,
        fromBlock: start,
        toBlock: end,
        topics: [VAULT_WITHDRAWN_TOPIC],
      });
      if (Array.isArray(chunkLogs)) logs.push(...chunkLogs);
    }

    const unmatched = [];
    const inconclusive = [];
    let firstInconclusiveBlock = null;
    let checked = 0;
    for (const log of logs) {
      let parsed = null;
      try {
        parsed = VAULT_WITHDRAWN_IFACE.parseLog(log);
      } catch (_) {
        continue;
      }
      if (!parsed) continue;
      checked += 1;
      const logBlock = Number(log.blockNumber);
      const siriusHash = String(parsed.args.siriusTxHash || '').replace(/^0x/i, '').toUpperCase();
      const verdict = await checkSiriusBurn(siriusHash, {
        token: parsed.args.token,
        recipient: parsed.args.recipient,
        amountWei: parsed.args.amountWei.toString(),
        netPayoutWei: parsed.args.netPayoutWei.toString(),
        bscTxHash: log.transactionHash,
        blockNumber: log.blockNumber,
      });

      if (verdict && verdict.exists === false) {
        const title = `CRITICAL: UNMATCHED BSC WITHDRAWAL WITHOUT SIRIUS BURN (${cfg.networkEnv})`;
        const body =
          `BSC Vault released funds with NO matching confirmed Sirius burn!\n` +
          `BSC Tx: ${log.transactionHash} (block #${log.blockNumber})\n` +
          `Claimed Sirius Tx: ${siriusHash}\n` +
          `Recipient: ${parsed.args.recipient}\n` +
          `AmountWei: ${parsed.args.amountWei.toString()} (Net: ${parsed.args.netPayoutWei.toString()})\n` +
          `Reason: ${verdict.reason || 'NOT_FOUND_ON_SIRIUS'}\n` +
          `ACTION: Guardian should IMMEDIATELY pause the Vault!`;
        const key = `wt:unmatched:${log.transactionHash}:${siriusHash}`;
        unmatched.push({
          bscTxHash: log.transactionHash,
          blockNumber: log.blockNumber,
          siriusTxHash: siriusHash,
          recipient: parsed.args.recipient,
          amountWei: parsed.args.amountWei.toString(),
          reason: verdict.reason || 'NOT_FOUND_ON_SIRIUS',
        });
        await Promise.resolve(sendAlert(title, body, { key, cooldownMs: 300_000 })).catch(() => {});
      } else if (!verdict || verdict.exists !== true) {
        // Hunt #12 M-1 / Hunt #14 M-4: NEVER silently advance cursor past an inconclusive Sirius RPC check!
        if (Number.isFinite(logBlock) && (firstInconclusiveBlock === null || logBlock < firstInconclusiveBlock)) {
          firstInconclusiveBlock = logBlock;
        }
        const reason = (verdict && verdict.reason) || 'SIRIUS_RPC_INCONCLUSIVE';
        inconclusive.push({
          bscTxHash: log.transactionHash,
          blockNumber: log.blockNumber,
          siriusTxHash: siriusHash,
          recipient: parsed.args.recipient,
          amountWei: parsed.args.amountWei.toString(),
          reason,
        });
        const title = `WARNING: UNVERIFIABLE BSC WITHDRAWAL — SIRIUS RPC INCONCLUSIVE (${cfg.networkEnv})`;
        const body =
          `BSC Vault released funds, but on-host Watchtower could NOT verify the matching Sirius burn!\n` +
          `BSC Tx: ${log.transactionHash} (block #${log.blockNumber})\n` +
          `Claimed Sirius Tx: ${siriusHash}\n` +
          `Recipient: ${parsed.args.recipient}\n` +
          `AmountWei: ${parsed.args.amountWei.toString()}\n` +
          `Reason: ${reason}\n` +
          `Cursor held before block #${logBlock} so the next tick will re-audit.`;
        const key = `wt:inconclusive:${log.transactionHash}:${siriusHash}`;
        await Promise.resolve(sendAlert(title, body, { key, cooldownMs: 600_000 })).catch(() => {});
      }
    }

    // Hold cursor right before the earliest inconclusive block (never rewinding backward past savedBlock!)
    const nextCursorBlock =
      firstInconclusiveBlock !== null
        ? Math.max(savedBlock !== null ? savedBlock : 0, Math.max(0, firstInconclusiveBlock - 1))
        : toBlock;
    if (savedBlock === null || nextCursorBlock >= savedBlock) {
      clobDb.setBridgeCursor(cursorKey, String(nextCursorBlock), customDb);
    }
    return {
      ok: true,
      fromBlock,
      toBlock,
      cursorBlock: nextCursorBlock,
      checked,
      unmatched,
      inconclusive,
    };
  };

  if (overrideBscProvider) {
    return await runWithProvider(overrideBscProvider);
  }
  for (const url of cfg.bscRpcUrls || []) {
    try {
      const provider = new ethers.JsonRpcProvider(url, cfg.bscChainId, { staticNetwork: true });
      return await runWithProvider(provider);
    } catch (_) {}
  }
  return { ok: false, error: 'All BSC RPC URLs unavailable for withdrawal audit', checked: 0, unmatched: [] };
}

function startWatchtower() {
  if (watchtowerTimer) return;
  runReservesAudit({ autoPauseOnDeficit: true }).catch(() => {});
  pollGovernanceEvents().catch(() => {});
  auditRecentBscWithdrawalsAgainstSirius().catch(() => {});
  watchtowerTimer = setInterval(() => {
    runReservesAudit({ autoPauseOnDeficit: true }).catch(() => {});
    pollGovernanceEvents().catch(() => {});
    auditRecentBscWithdrawalsAgainstSirius().catch(() => {});
  }, WATCHTOWER_INTERVAL_MS);
  if (typeof watchtowerTimer.unref === 'function') watchtowerTimer.unref();
}

function stopWatchtower() {
  if (watchtowerTimer) {
    clearInterval(watchtowerTimer);
    watchtowerTimer = null;
  }
}

function resetMissingTelemetryStreakForTests() {
  consecutiveMissingStreak = 0;
  telemetryHaltNotified = false;
  lastSiriusSelectionTelemetry = null;
}

module.exports = {
  MAINNET_MISSING_TELEMETRY_PAUSE_STREAK,
  TELEMETRY_HALT_ALERT_COOLDOWN_MS,
  formatTelemetryHaltAlert,
  u64DtoToBigInt,
  fetchSiriusMosaicSupplyAtomic,
  fetchSiriusAccountMosaicBalances,
  getBridgeInventoryAddresses,
  evaluateSolvency,
  runReservesAudit,
  pollGovernanceEvents,
  defaultVerifySiriusBurnExists,
  auditRecentBscWithdrawalsAgainstSirius,
  getPublicReservesReport,
  startWatchtower,
  stopWatchtower,
  resetMissingTelemetryStreakForTests,
};
