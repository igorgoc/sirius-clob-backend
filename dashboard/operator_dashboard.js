/**
 * Private Read-Only Founder Operator Dashboard (`/operator` & `/api/admin/operator-summary`)
 *
 * Security invariants:
 * - Strictly READ-ONLY: zero write actions, zero withdrawal/halt triggers, zero private keys.
 * - `/operator` HTML shell rejects any proxied/public request (`cf-connecting-ip`, `x-forwarded-for`,
 *   `forwarded`, `cf-ray`, `x-real-ip`) and non-loopback `Host` headers with HTTP 403.
 * - `/api/admin/operator-summary` requires `isTelemetryAllowed(req)` (timing-safe `X-Admin-Key`
 *   in Docker or direct localhost in non-Docker dev) and sets `Cache-Control: no-store`.
 * - Zero external CDN dependencies; strict CSP and HTML escaping on every dynamic field.
 */

const fs = require('fs');
const path = require('path');
const { ethers } = require('ethers');

let Address = null;
try {
  Address = require('tsjs-xpx-chain-sdk').Address;
} catch (_) {}

const VAULT_VIEW_ABI = [
  'function paused() view returns (bool)',
  'function validatorThreshold() view returns (uint256)',
  'function accruedFees(address token) view returns (uint256)',
];

const SUMMARY_CACHE_TTL_MS = 5000;
const FORCE_REFRESH_MIN_INTERVAL_MS = 2000;

let cachedSummary = null;
let cachedSummaryAt = 0;

function resetOperatorSummaryCache() {
  cachedSummary = null;
  cachedSummaryAt = 0;
}

function hasExternalProxyHeaders(req) {
  const h = (req && req.headers) || {};
  return Boolean(
    h['cf-connecting-ip'] ||
      h['cf-ray'] ||
      h['x-forwarded-for'] ||
      h['forwarded'] ||
      h['x-real-ip'] ||
      h['tailscale-user-login']
  );
}

function isLoopbackHostHeader(req) {
  const rawHost = String((req && req.headers && req.headers.host) || '').trim().toLowerCase();
  if (!rawHost) return false;
  // Strip optional :port (handle bracketed IPv6 [::1]:8088)
  let hostname = rawHost;
  if (hostname.startsWith('[')) {
    const closeIdx = hostname.indexOf(']');
    hostname = closeIdx >= 0 ? hostname.slice(0, closeIdx + 1) : hostname;
  } else {
    hostname = hostname.split(':')[0];
  }
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]';
}

/**
 * Gate for the static `/operator` HTML shell (contains ZERO live data):
 * - Always rejects any request carrying reverse-proxy / Cloudflare / Tailscale Funnel headers.
 * - Requires either a loopback `Host` header (SSH tunnel `127.0.0.1:8088`) or valid `isTelemetryAllowed`.
 */
function isOperatorShellRequestAllowed(req, isTelemetryAllowedFn) {
  if (hasExternalProxyHeaders(req)) return false;
  if (isLoopbackHostHeader(req)) return true;
  if (typeof isTelemetryAllowedFn === 'function' && isTelemetryAllowedFn(req)) return true;
  return false;
}

function formatAtomic6(rawAtomic) {
  try {
    const bi = BigInt(rawAtomic || 0);
    const neg = bi < 0n;
    const abs = neg ? -bi : bi;
    const whole = abs / 1_000_000n;
    const frac = (abs % 1_000_000n).toString().padStart(6, '0');
    return `${neg ? '-' : ''}${whole.toString()}.${frac}`;
  } catch (_) {
    return '0.000000';
  }
}

function formatWei18(rawWei, decimals = 6) {
  try {
    const str = ethers.formatEther(BigInt(rawWei || 0));
    const [whole, frac = ''] = str.split('.');
    return `${whole}.${frac.padEnd(decimals, '0').slice(0, decimals)}`;
  } catch (_) {
    return '0.000000';
  }
}

function pubkeyToSiriusAddress(pubHex, netType) {
  const clean = String(pubHex || '').trim();
  if (!Address || !/^[0-9a-fA-F]{64}$/.test(clean)) return clean;
  try {
    return Address.createFromPublicKey(clean, Number(netType) || 168).plain();
  } catch (_) {
    return clean;
  }
}

async function withTimeout(promise, ms, fallback = null) {
  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timeout_${ms}ms`)), ms);
        if (typeof timer.unref === 'function') timer.unref();
      }),
    ]);
  } catch (_) {
    return fallback;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function loadMatchingDeploymentManifest(cfg) {
  try {
    const file = path.join(
      __dirname,
      '../contracts/bsc-bridge/deployments',
      cfg.isMainnet ? 'bscMainnet.json' : 'bscTestnet.json'
    );
    if (!fs.existsSync(file)) return null;
    const m = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (
      cfg.vaultAddress &&
      m.vaultAddress &&
      String(m.vaultAddress).toLowerCase() !== String(cfg.vaultAddress).toLowerCase()
    ) {
      return null;
    }
    return m;
  } catch (_) {
    return null;
  }
}

async function fetchBscLiveMetrics(cfg, bscBridgeQuorum) {
  let relayerAddress = null;
  try {
    const rawRelayerPk = bscBridgeQuorum.readSecretEnv('BSC_BRIDGE_RELAYER_PK');
    if (rawRelayerPk) {
      const normalized = rawRelayerPk.startsWith('0x') ? rawRelayerPk : `0x${rawRelayerPk}`;
      relayerAddress = new ethers.Wallet(normalized).address;
    }
  } catch (_) {}

  const manifest = loadMatchingDeploymentManifest(cfg);
  const pickEvm = (...candidates) => {
    for (const c of candidates) {
      const s = String(c || '').trim();
      if (s && ethers.isAddress(s)) return ethers.getAddress(s);
    }
    return null;
  };
  const adminAddress = pickEvm(process.env.BSC_BRIDGE_ADMIN_ADDRESS, manifest && manifest.admin);
  const guardianAddress = pickEvm(process.env.BSC_BRIDGE_GUARDIAN_ADDRESS, manifest && manifest.guardian);
  const timelockMinDelaySec =
    manifest && Number.isFinite(Number(manifest.timelockMinDelay))
      ? Number(manifest.timelockMinDelay)
      : (cfg.isMainnet ? 172800 : 300);

  const out = {
    relayerAddress,
    relayerBnbBalance: null,
    relayerLowGas: false,
    adminAddress,
    adminBnbBalance: null,
    guardianAddress,
    guardianBnbBalance: null,
    guardianLowGas: false,
    timelockMinDelaySec,
    vaultPaused: null,
    vaultThreshold: null,
    accruedFeesBnb: null,
    accruedFeesUsdt: null,
    rpcOk: false,
    rpcError: null,
  };

  const rpcUrls = Array.isArray(cfg.bscRpcUrls) ? cfg.bscRpcUrls : [];
  if (rpcUrls.length === 0) {
    out.rpcError = 'No BSC RPC URLs configured';
    return out;
  }

  for (const rpcUrl of rpcUrls.slice(0, 3)) {
    try {
      const provider = new ethers.JsonRpcProvider(rpcUrl, cfg.bscChainId, { staticNetwork: true });
      const tasks = [];
      tasks.push(relayerAddress ? withTimeout(provider.getBalance(relayerAddress), 4000, null) : Promise.resolve(null));
      tasks.push(guardianAddress ? withTimeout(provider.getBalance(guardianAddress), 4000, null) : Promise.resolve(null));
      tasks.push(adminAddress ? withTimeout(provider.getBalance(adminAddress), 4000, null) : Promise.resolve(null));

      if (cfg.vaultAddress && ethers.isAddress(cfg.vaultAddress)) {
        const vault = new ethers.Contract(cfg.vaultAddress, VAULT_VIEW_ABI, provider);
        tasks.push(withTimeout(vault.paused(), 4000, null));
        tasks.push(withTimeout(vault.validatorThreshold(), 4000, null));
        tasks.push(withTimeout(vault.accruedFees(ethers.ZeroAddress), 4000, null));
        tasks.push(
          cfg.usdtContract && ethers.isAddress(cfg.usdtContract)
            ? withTimeout(vault.accruedFees(cfg.usdtContract), 4000, null)
            : Promise.resolve(null)
        );
      } else {
        tasks.push(Promise.resolve(null), Promise.resolve(null), Promise.resolve(null), Promise.resolve(null));
      }

      const [relayerBalWei, guardianBalWei, adminBalWei, paused, threshold, feesBnbWei, feesUsdtWei] = await Promise.all(tasks);
      if (relayerBalWei === null && guardianBalWei === null && paused === null && feesBnbWei === null) {
        continue;
      }
      out.rpcOk = true;
      if (relayerBalWei !== null) {
        out.relayerBnbBalance = formatWei18(relayerBalWei, 6);
        out.relayerLowGas = BigInt(relayerBalWei) < ethers.parseEther('0.03');
      }
      if (guardianBalWei !== null) {
        out.guardianBnbBalance = formatWei18(guardianBalWei, 6);
        out.guardianLowGas = BigInt(guardianBalWei) < ethers.parseEther('0.005');
      }
      if (adminBalWei !== null) {
        out.adminBnbBalance = formatWei18(adminBalWei, 6);
      }
      if (paused !== null) out.vaultPaused = Boolean(paused);
      if (threshold !== null) out.vaultThreshold = Number(threshold);
      if (feesBnbWei !== null) out.accruedFeesBnb = formatWei18(feesBnbWei, 6);
      if (feesUsdtWei !== null) out.accruedFeesUsdt = formatWei18(feesUsdtWei, 2);
      return out;
    } catch (err) {
      out.rpcError = err && err.message ? err.message : 'BSC RPC query failed';
    }
  }
  return out;
}

async function fetchIsolatedSignersHealth(bscBridgeQuorum) {
  const endpoints = bscBridgeQuorum.getRemoteBscSignerEndpoints();
  if (!Array.isArray(endpoints) || endpoints.length === 0) {
    return { configured: 0, healthyCount: 0, nodes: [] };
  }
  const results = await Promise.all(
    endpoints.map(async (endpoint, idx) => {
      const cleanBase = String(endpoint || '').replace(/\/+$/, '');
      const fallbackName = `bsc-signer-${idx + 1}`;
      try {
        const res = await fetch(`${cleanBase}/health`, {
          method: 'GET',
          signal: AbortSignal.timeout(2500),
        });
        if (!res.ok) {
          return { nodeName: fallbackName, endpoint: cleanBase, healthy: false, error: `HTTP ${res.status}` };
        }
        const j = await res.json();
        return {
          nodeName: j.nodeName || fallbackName,
          endpoint: cleanBase,
          healthy: Boolean(j && j.ok),
          signerAddress: j.signerAddress || null,
          networkEnv: j.networkEnv || null,
          bscChainId: j.bscChainId || null,
          vaultAddress: j.vaultAddress || null,
          minSiriusConfirmations: j.minSiriusConfirmations ?? null,
          requiredAgreement: j.requiredAgreement ?? null,
          distinctSiriusRpcHosts: j.distinctSiriusRpcHosts ?? null,
          error: null,
        };
      } catch (err) {
        return {
          nodeName: fallbackName,
          endpoint: cleanBase,
          healthy: false,
          signerAddress: null,
          error: err && err.message ? err.message : 'unreachable',
        };
      }
    })
  );
  return {
    configured: results.length,
    healthyCount: results.filter((r) => r.healthy).length,
    nodes: results,
  };
}

async function fetchSiriusSystemWallets(cfg, l1Config, l1Client) {
  const roles = [
    { key: 'hotFloat', label: 'Sirius Hot Float (Cashier Drawer)', address: cfg.siriusHotFloatAddress || '' },
    { key: 'bridge', label: 'Sirius Bridge / Burn Address', address: cfg.siriusBridgeAddress || '' },
    { key: 'coldIssuer', label: 'Sirius Cold Mosaic Creator', address: cfg.siriusColdIssuerAddress || '' },
    { key: 'feeCollector', label: 'DEX UI Fee Collector', address: l1Config.FEE_COLLECTOR_ADDRESS || '' },
  ];

  const xpxHex = String(l1Config.XPX_MOSAIC_ID || '').toLowerCase();
  const usdtHex = String(cfg.tokens?.USDT?.siriusMosaicId || l1Config.USDT_MOSAIC_ID || '').toLowerCase();
  const bnbHex = String(cfg.tokens?.BNB?.siriusMosaicId || l1Config.BNB_MOSAIC_ID || '').toLowerCase();

  const uniqueAddrs = Array.from(new Set(roles.map((r) => r.address).filter(Boolean)));
  const balanceByAddr = new Map();

  await Promise.all(
    uniqueAddrs.map(async (addr) => {
      const m = await withTimeout(l1Client.getAccountOnChainBalances(addr), 4000, null);
      if (m instanceof Map) {
        balanceByAddr.set(addr, m);
      }
    })
  );

  return roles.map((role) => {
    const m = role.address ? balanceByAddr.get(role.address) : null;
    const xpxAtomic = m && xpxHex ? m.get(xpxHex) || 0n : 0n;
    const usdtAtomic = m && usdtHex ? m.get(usdtHex) || 0n : 0n;
    const bnbAtomic = m && bnbHex ? m.get(bnbHex) || 0n : 0n;
    return {
      key: role.key,
      label: role.label,
      address: role.address || null,
      loaded: Boolean(m),
      xpx: m ? formatAtomic6(xpxAtomic) : null,
      usdt: m ? formatAtomic6(usdtAtomic) : null,
      bnb: m ? formatAtomic6(bnbAtomic) : null,
      lowXpx: role.key === 'hotFloat' && Boolean(m) && xpxAtomic < 50_000_000n,
    };
  });
}

async function fetchDexLiveActivity(nativeL1Exchange, l1Config) {
  const netType = Number(l1Config.NETWORK_TYPE || 168);
  const directPairs = ['xpx_usdt', 'xpx_bnb'];
  const allPairs = ['xpx_usdt', 'xpx_bnb', 'bnb_usdt'];

  const [depths, tradesLists] = await Promise.all([
    Promise.all(
      allPairs.map((p) =>
        withTimeout(nativeL1Exchange.getL1MarketDepth(p, { forceRefresh: false, includeMempoolOverlay: true }), 4000, null)
      )
    ),
    Promise.all(
      allPairs.map((p) => withTimeout(nativeL1Exchange.getL1RecentTrades(p, { limit: 30, forceRefresh: false }), 8000, []))
    ),
  ]);

  const markets = [];
  const makerMap = new Map();
  const recentTrades = [];

  for (let i = 0; i < allPairs.length; i++) {
    const pairKey = allPairs[i];
    const depth = depths[i];
    const trades = Array.isArray(tradesLists[i]) ? tradesLists[i] : [];
    const ticker = depth ? nativeL1Exchange.computeTicker24h(depth, trades) : null;

    markets.push({
      pair: pairKey,
      symbol: pairKey.toUpperCase().replace('_', '/'),
      bestBid:
        depth && Number.isFinite(Number(depth.best_bid_float))
          ? Number(depth.best_bid_float)
          : (depth && Array.isArray(depth.bids) && depth.bids[0] ? (depth.bids[0].price_float ?? null) : null),
      bestAsk:
        depth && Number.isFinite(Number(depth.best_ask_float))
          ? Number(depth.best_ask_float)
          : (depth && Array.isArray(depth.asks) && depth.asks[0] ? (depth.asks[0].price_float ?? null) : null),
      bidLevels: depth && Array.isArray(depth.bids) ? depth.bids.length : 0,
      askLevels: depth && Array.isArray(depth.asks) ? depth.asks.length : 0,
      trades24h: ticker ? Number(ticker.tradeCount24h || 0) : trades.length,
      volumeBase24h: ticker && ticker.volumeBase24h !== undefined ? Number(ticker.volumeBase24h) : 0,
      volumeQuote24h: ticker && ticker.volumeQuote24h !== undefined ? Number(ticker.volumeQuote24h) : 0,
      lastPrice: ticker && ticker.lastPrice !== undefined ? ticker.lastPrice : null,
    });

    for (const t of trades.slice(0, 15)) {
      const takerPub = t.takerPublicKey || t.taker_pubkey || '';
      const makerPub = t.makerPublicKey || t.maker_pubkey || '';
      recentTrades.push({
        pair: pairKey.toUpperCase().replace('_', '/'),
        side: String(t.side || t.takerSide || t.taker_side || '-').toUpperCase(),
        price: t.price ?? null,
        baseAmount: t.baseAmount ?? t.amount ?? null,
        quoteAmount: t.quoteAmount ?? null,
        takerAddress: takerPub ? pubkeyToSiriusAddress(takerPub, netType) : null,
        makerAddress: makerPub ? pubkeyToSiriusAddress(makerPub, netType) : null,
        txHash: t.txHash || t.hash || null,
        timestampMs: Number(t.timestampMs || t.timestamp || 0),
      });
    }

    if (directPairs.includes(pairKey) && depth) {
      const addOffers = (rawList, sideLabel) => {
        for (const o of rawList || []) {
          const ownerPub = String(o.owner || '').trim().toUpperCase();
          if (!ownerPub) continue;
          const addr = pubkeyToSiriusAddress(ownerPub, netType);
          let entry = makerMap.get(addr);
          if (!entry) {
            entry = {
              address: addr,
              publicKey: ownerPub,
              openOrders: 0,
              pairs: new Set(),
              sides: new Set(),
              totalXpxAtomic: 0n,
            };
            makerMap.set(addr, entry);
          }
          entry.openOrders += 1;
          entry.pairs.add(pairKey.toUpperCase().replace('_', '/'));
          entry.sides.add(sideLabel);
          try {
            entry.totalXpxAtomic += BigInt(o.remainingXpxAtomic || 0);
          } catch (_) {}
        }
      };
      addOffers(depth.raw_bids, 'BUY');
      addOffers(depth.raw_asks, 'SELL');
    }
  }

  recentTrades.sort((a, b) => (b.timestampMs || 0) - (a.timestampMs || 0));

  const activeMakerWallets = Array.from(makerMap.values())
    .map((e) => ({
      address: e.address,
      openOrders: e.openOrders,
      pairs: Array.from(e.pairs),
      sides: Array.from(e.sides),
      totalXpx: formatAtomic6(e.totalXpxAtomic),
    }))
    .sort((a, b) => b.openOrders - a.openOrders);

  return {
    markets,
    activeMakerWallets,
    recentTrades: recentTrades.slice(0, 20),
  };
}

function queryBridgeSqliteSummary(clobDb, networkEnv) {
  const db = clobDb.getDb();
  const envName = String(networkEnv || 'testnet2');

  const statusRows = db
    .prepare('SELECT status, COUNT(*) AS cnt FROM bridge_transfers WHERE network_env = ? GROUP BY status')
    .all(envName);
  const statusCounts = {};
  let totalTransfers = 0;
  let nonTerminalCount = 0;
  const TERMINAL = new Set(['COMPLETED', 'FAILED', 'FAILED_PERMANENT', 'EXPIRED', 'REJECTED']);
  for (const r of statusRows) {
    const st = String(r.status || 'UNKNOWN').toUpperCase();
    const cnt = Number(r.cnt || 0);
    statusCounts[st] = cnt;
    totalTransfers += cnt;
    if (!TERMINAL.has(st)) nonTerminalCount += cnt;
  }

  const allTransfers = db
    .prepare(
      `SELECT transfer_id, direction, token, amount_atomic, fee_wei, source_tx_hash, dest_tx_hash,
              source_address, dest_address, status, error_message, created_at, updated_at
       FROM bridge_transfers
       WHERE network_env = ?
       ORDER BY created_at DESC
       LIMIT 500`
    )
    .all(envName);

  const forwarders = clobDb.listWatchedBridgeForwarders(envName, 500, db);

  const walletMap = new Map();
  const ensureWallet = (siriusAddr) => {
    const key = String(siriusAddr || '').replace(/[- ]/g, '').trim().toUpperCase();
    if (!key) return null;
    let w = walletMap.get(key);
    if (!w) {
      w = {
        siriusAddress: key,
        forwarderAddress: null,
        swept: false,
        depositsCount: 0,
        withdrawalsCount: 0,
        depositedBnbAtomic: 0n,
        depositedUsdtAtomic: 0n,
        withdrawnBnbAtomic: 0n,
        withdrawnUsdtAtomic: 0n,
        lastActivityAt: 0,
      };
      walletMap.set(key, w);
    }
    return w;
  };

  for (const f of forwarders) {
    const w = ensureWallet(f.sirius_address);
    if (!w) continue;
    w.forwarderAddress = f.forwarder_address || null;
    w.swept = Boolean(f.last_swept_at);
    const ts = Math.max(Number(f.last_swept_at || 0), Number(f.last_seen_at || 0), Number(f.created_at || 0));
    if (ts > w.lastActivityAt) w.lastActivityAt = ts;
  }

  let totalDeposits = 0;
  let totalWithdrawals = 0;
  let totalDepBnb = 0n;
  let totalDepUsdt = 0n;
  let totalWdBnb = 0n;
  let totalWdUsdt = 0n;

  for (const t of allTransfers) {
    const dir = String(t.direction || '').toUpperCase();
    const tok = String(t.token || '').toUpperCase();
    const st = String(t.status || '').toUpperCase();
    let amt = 0n;
    try {
      amt = BigInt(t.amount_atomic || 0);
    } catch (_) {}

    const siriusAddr = dir === 'BSC_TO_SIRIUS' ? t.dest_address : t.source_address;
    const w = ensureWallet(siriusAddr);
    const ts = Number(t.updated_at || t.created_at || 0);
    if (w && ts > w.lastActivityAt) w.lastActivityAt = ts;

    if (dir === 'BSC_TO_SIRIUS') {
      if (st === 'COMPLETED') {
        totalDeposits += 1;
        if (tok === 'BNB') totalDepBnb += amt;
        if (tok === 'USDT') totalDepUsdt += amt;
      }
      if (w) {
        w.depositsCount += 1;
        if (st === 'COMPLETED') {
          if (tok === 'BNB') w.depositedBnbAtomic += amt;
          if (tok === 'USDT') w.depositedUsdtAtomic += amt;
        }
      }
    } else if (dir === 'SIRIUS_TO_BSC') {
      if (st === 'COMPLETED') {
        totalWithdrawals += 1;
        if (tok === 'BNB') totalWdBnb += amt;
        if (tok === 'USDT') totalWdUsdt += amt;
      }
      if (w) {
        w.withdrawalsCount += 1;
        if (st === 'COMPLETED') {
          if (tok === 'BNB') w.withdrawnBnbAtomic += amt;
          if (tok === 'USDT') w.withdrawnUsdtAtomic += amt;
        }
      }
    }
  }

  const bridgedWallets = Array.from(walletMap.values())
    .map((w) => ({
      siriusAddress: w.siriusAddress,
      forwarderAddress: w.forwarderAddress,
      swept: w.swept,
      depositsCount: w.depositsCount,
      withdrawalsCount: w.withdrawalsCount,
      depositedBnb: formatAtomic6(w.depositedBnbAtomic),
      depositedUsdt: formatAtomic6(w.depositedUsdtAtomic),
      withdrawnBnb: formatAtomic6(w.withdrawnBnbAtomic),
      withdrawnUsdt: formatAtomic6(w.withdrawnUsdtAtomic),
      lastActivityAt: w.lastActivityAt,
    }))
    .sort((a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0));

  const weiToAtomic6 = (rawWei) => {
    try {
      const w = BigInt(rawWei || 0);
      return w > 0n ? w / 1_000_000_000_000n : 0n;
    } catch (_) {
      return 0n;
    }
  };

  const recentTransfers = allTransfers.slice(0, 30).map((t) => ({
    transferId: t.transfer_id,
    direction: t.direction,
    token: t.token,
    amount: formatAtomic6(t.amount_atomic),
    fee: formatAtomic6(weiToAtomic6(t.fee_wei)),
    sourceAddress: t.source_address || null,
    destAddress: t.dest_address || null,
    sourceTxHash: t.source_tx_hash || null,
    destTxHash: t.dest_tx_hash || null,
    status: t.status,
    errorMessage: t.error_message || null,
    createdAt: Number(t.created_at || 0),
    updatedAt: Number(t.updated_at || 0),
  }));

  return {
    totalTransfers,
    nonTerminalCount,
    statusCounts,
    totalDeposits,
    totalWithdrawals,
    totalDepositedBnb: formatAtomic6(totalDepBnb),
    totalDepositedUsdt: formatAtomic6(totalDepUsdt),
    totalWithdrawnBnb: formatAtomic6(totalWdBnb),
    totalWithdrawnUsdt: formatAtomic6(totalWdUsdt),
    uniqueBridgedWallets: bridgedWallets.length,
    watchedForwardersCount: forwarders.length,
    bridgedWallets: bridgedWallets.slice(0, 200),
    recentTransfers,
  };
}

async function buildOperatorSummary({
  l1Config,
  l1Client,
  nativeL1Exchange,
  bscBridgeQuorum,
  bridgeWatchtower,
  bridgeRelayer,
  clobDb,
  clobWsHub,
  buildCommit,
  serverStartedAt,
  forceRefresh = false,
}) {
  const now = Date.now();
  if (
    cachedSummary &&
    ((!forceRefresh && now - cachedSummaryAt < SUMMARY_CACHE_TTL_MS) ||
      (forceRefresh && now - cachedSummaryAt < FORCE_REFRESH_MIN_INTERVAL_MS))
  ) {
    return cachedSummary;
  }

  const cfg = bscBridgeQuorum.getActiveBridgeConfig();
  const l1Info = nativeL1Exchange.getInfo();
  const relayerStatus = bridgeRelayer.getRelayerStatus();

  const [reservesReport, bscLive, isolatedSigners, siriusWallets, dexActivity, siriusHeight] = await Promise.all([
    withTimeout(
      bridgeWatchtower.getPublicReservesReport({ forceRefresh: false, allowBypassCooldown: false }),
      5000,
      null
    ),
    fetchBscLiveMetrics(cfg, bscBridgeQuorum),
    fetchIsolatedSignersHealth(bscBridgeQuorum),
    fetchSiriusSystemWallets(cfg, l1Config, l1Client),
    fetchDexLiveActivity(nativeL1Exchange, l1Config),
    withTimeout(l1Client.getLatestHeight(), 3500, null),
  ]);

  let bridgeSqlite;
  try {
    bridgeSqlite = queryBridgeSqliteSummary(clobDb, cfg.networkEnv);
  } catch (err) {
    bridgeSqlite = {
      error: err && err.message ? err.message : 'SQLite query failed',
      totalTransfers: 0,
      nonTerminalCount: 0,
      statusCounts: {},
      totalDeposits: 0,
      totalWithdrawals: 0,
      uniqueBridgedWallets: 0,
      watchedForwardersCount: 0,
      bridgedWallets: [],
      recentTransfers: [],
    };
  }

  const warnings = [];
  const vaultPaused = bscLive.vaultPaused ?? (reservesReport ? reservesReport.pausedOnBsc : null);
  if (vaultPaused === true) warnings.push('BSC Bridge Vault is currently PAUSED on-chain.');
  if (reservesReport && reservesReport.confirmedSolvent === false) {
    if (cfg.isMainnet) {
      warnings.push('Proof-of-Reserves reports NOT confirmed solvent — inspect reserves immediately!');
    } else {
      warnings.push('Testnet PoR shows expected faucet offset (Testnet faucet tokens are unbacked; Mainnet enforces strict 1:1).');
    }
  }
  if (relayerStatus && relayerStatus.circuitBreaker && relayerStatus.circuitBreaker.tripped) {
    warnings.push(`Bridge circuit breaker is TRIPPED (${relayerStatus.circuitBreaker.reason || 'auto-halt'}).`);
  }
  if (isolatedSigners.configured > 0 && isolatedSigners.healthyCount < cfg.threshold) {
    warnings.push(
      `Isolated BSC signers below quorum (${isolatedSigners.healthyCount}/${isolatedSigners.configured} UP, need ${cfg.threshold}).`
    );
  }
  if (bscLive.relayerLowGas) {
    warnings.push(`BSC Relayer gas wallet is low (${bscLive.relayerBnbBalance} BNB < 0.03 BNB) — top up soon.`);
  }
  if (bscLive.guardianLowGas) {
    warnings.push(`Phone Guardian wallet gas is low (${bscLive.guardianBnbBalance} BNB < 0.005 BNB) — top up so emergency Pause always works.`);
  }
  const hotFloatWallet = siriusWallets.find((w) => w.key === 'hotFloat');
  if (hotFloatWallet && hotFloatWallet.lowXpx) {
    warnings.push(`Sirius Hot Float XPX is low (${hotFloatWallet.xpx} XPX < 50 XPX) — refill XPX for delivery gas & welcome drips.`);
  }
  if (bridgeSqlite.nonTerminalCount > 0) {
    warnings.push(`${bridgeSqlite.nonTerminalCount} bridge transfer(s) currently in progress / non-terminal.`);
  }

  const startedMs = Date.parse(serverStartedAt || '') || now;
  const summary = {
    generatedAt: new Date(now).toISOString(),
    warnings,
    system: {
      networkEnv: cfg.networkEnv,
      isMainnet: cfg.isMainnet,
      networkType: l1Config.NETWORK_TYPE,
      bscChainId: cfg.bscChainId,
      bscNetworkName: cfg.bscNetworkName,
      commit: buildCommit || 'unknown',
      startedAt: serverStartedAt || null,
      uptimeSec: Math.max(0, Math.floor((now - startedMs) / 1000)),
      bridgeReady: cfg.ready,
      bridgeMode: cfg.bridgeMode || null,
      threshold: cfg.threshold,
      vaultPaused,
      vaultThreshold: bscLive.vaultThreshold,
      liveWsClients: clobWsHub && typeof clobWsHub.getClientCount === 'function' ? clobWsHub.getClientCount() : 0,
      siriusWsConnected: Boolean(l1Info && l1Info.wsConnected),
      siriusHeight: siriusHeight ? Number(siriusHeight) : null,
      siriusNodeUrl: l1Info ? l1Info.activeNodeUrl : l1Config.NODE_URL,
      siriusExplorerBase: l1Config.EXPLORER_BASE_URL || '',
      bscExplorerBase: cfg.bscExplorerBase || '',
      uiFeeBps: l1Info ? l1Info.uiFeeBps : 0,
      welcomeGasXpx: bridgeRelayer.getConfiguredWelcomeXpxDripWhole(),
      telegramAlertsEnabled: Boolean(relayerStatus && relayerStatus.telegramAlertsEnabled),
      relayerRunning: Boolean(relayerStatus && relayerStatus.running),
      relayerMetrics: relayerStatus ? relayerStatus.metrics : null,
      circuitBreaker: relayerStatus ? relayerStatus.circuitBreaker : null,
    },
    reserves: reservesReport,
    bsc: {
      vaultAddress: cfg.vaultAddress || null,
      factoryAddress: cfg.factoryAddress || null,
      timelockAddress: cfg.timelockAddress || null,
      usdtContract: cfg.usdtContract || null,
      relayerAddress: bscLive.relayerAddress,
      relayerBnbBalance: bscLive.relayerBnbBalance,
      relayerLowGas: bscLive.relayerLowGas,
      adminAddress: bscLive.adminAddress,
      adminBnbBalance: bscLive.adminBnbBalance,
      guardianAddress: bscLive.guardianAddress,
      guardianBnbBalance: bscLive.guardianBnbBalance,
      guardianLowGas: bscLive.guardianLowGas,
      timelockMinDelaySec: bscLive.timelockMinDelaySec,
      accruedFeesBnb: bscLive.accruedFeesBnb,
      accruedFeesUsdt: bscLive.accruedFeesUsdt,
      rpcOk: bscLive.rpcOk,
      rpcError: bscLive.rpcError,
      rpcCount: Array.isArray(cfg.bscRpcUrls) ? cfg.bscRpcUrls.length : 0,
    },
    siriusWallets,
    isolatedSigners,
    dex: dexActivity,
    bridge: bridgeSqlite,
  };

  cachedSummary = summary;
  cachedSummaryAt = now;
  return summary;
}

function getOperatorDashboardHtml() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Sirius DEX &amp; Bridge — Founder Operator Dashboard</title>
  <style>
    :root {
      --bg: #070b14;
      --surface: #0f172a;
      --surface-2: #111c33;
      --border: #1e293b;
      --text: #e2e8f0;
      --muted: #94a3b8;
      --blue: #38bdf8;
      --green: #10b981;
      --amber: #f59e0b;
      --red: #f43f5e;
      --purple: #a78bfa;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 20px;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
      font-size: 14px;
      line-height: 1.5;
    }
    .wrap { max-width: 1320px; margin: 0 auto; }
    header {
      display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center;
      gap: 12px; padding-bottom: 16px; border-bottom: 1px solid var(--border); margin-bottom: 18px;
    }
    h1 { margin: 0; font-size: 20px; font-weight: 700; letter-spacing: -0.01em; }
    .sub { color: var(--muted); font-size: 12px; margin-top: 3px; }
    .row { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
    .pill {
      display: inline-flex; align-items: center; gap: 6px; padding: 3px 10px; border-radius: 999px;
      font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em;
      border: 1px solid transparent;
    }
    .pill-green { background: rgba(16,185,129,0.14); color: #34d399; border-color: rgba(16,185,129,0.35); }
    .pill-amber { background: rgba(245,158,11,0.14); color: #fbbf24; border-color: rgba(245,158,11,0.35); }
    .pill-red { background: rgba(244,63,94,0.16); color: #fb7185; border-color: rgba(244,63,94,0.4); }
    .pill-blue { background: rgba(56,189,248,0.14); color: #38bdf8; border-color: rgba(56,189,248,0.35); }
    .pill-muted { background: rgba(148,163,184,0.12); color: #cbd5e1; border-color: rgba(148,163,184,0.25); }
    button {
      background: var(--surface-2); color: var(--text); border: 1px solid var(--border);
      border-radius: 8px; padding: 7px 12px; font-size: 12px; font-weight: 600; cursor: pointer;
    }
    button:hover { border-color: var(--blue); color: #fff; }
    button.primary { background: #0284c7; border-color: #0369a1; color: #fff; }
    button.primary:hover { background: #0369a1; }
    input[type="password"], input[type="text"] {
      background: #020617; color: var(--text); border: 1px solid var(--border);
      border-radius: 8px; padding: 8px 12px; font-size: 13px; font-family: monospace;
    }
    .banner {
      padding: 12px 16px; border-radius: 10px; margin-bottom: 18px; border: 1px solid var(--border);
      background: var(--surface);
    }
    .banner-ok { border-color: rgba(16,185,129,0.4); background: rgba(16,185,129,0.08); }
    .banner-warn { border-color: rgba(245,158,11,0.45); background: rgba(245,158,11,0.09); }
    .banner-err { border-color: rgba(244,63,94,0.5); background: rgba(244,63,94,0.10); }
    .grid-4 { display: grid; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr)); gap: 14px; margin-bottom: 18px; }
    .grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(420px, 1fr)); gap: 16px; margin-bottom: 18px; }
    .card {
      background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 16px;
    }
    .card-title { font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); font-weight: 700; margin-bottom: 8px; }
    .hero { font-size: 24px; font-weight: 800; letter-spacing: -0.02em; }
    .hint { font-size: 12px; color: var(--muted); margin-top: 4px; }
    .section {
      background: var(--surface); border: 1px solid var(--border); border-radius: 12px; margin-bottom: 18px; overflow: hidden;
    }
    .section-head {
      display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 10px;
      padding: 12px 16px; border-bottom: 1px solid var(--border); background: rgba(255,255,255,0.02);
    }
    .section-head h2 { margin: 0; font-size: 13px; text-transform: uppercase; letter-spacing: 0.05em; }
    .table-wrap { overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
    th, td { padding: 10px 14px; border-bottom: 1px solid rgba(30,41,59,0.7); text-align: left; vertical-align: middle; }
    th { font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); font-weight: 700; }
    tr:last-child td { border-bottom: none; }
    .num { text-align: right; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
    a { color: var(--blue); text-decoration: none; }
    a:hover { text-decoration: underline; }
    .bar-bg { height: 7px; border-radius: 999px; background: #1e293b; overflow: hidden; margin-top: 5px; }
    .bar-fill { height: 100%; border-radius: 999px; background: var(--blue); }
    .auth-box {
      max-width: 560px; margin: 60px auto; padding: 24px; background: var(--surface);
      border: 1px solid var(--border); border-radius: 14px;
    }
    .hidden { display: none !important; }
    .empty { color: var(--muted); text-align: center; padding: 18px; }
  </style>
</head>
<body>
  <div class="wrap">
    <div id="authGate" class="auth-box hidden">
      <h1 style="margin-bottom: 8px;">🔒 Unlock Founder Dashboard (Read-Only)</h1>
      <p class="sub" style="font-size: 13px; line-height: 1.5; margin-bottom: 16px;">
        This localhost-only dashboard requires your ThinkPad's read-only <strong>Admin Key</strong>
        (saved only in this browser tab's memory and cleared when you close the tab).
      </p>
      <p class="sub" style="margin-bottom: 12px;">
        Get your key once via SSH:<br />
        <code class="mono" style="color: #38bdf8;">ssh sirius-server "sudo cat /opt/sirius-clob/data/sqlite/admin_secret.key"</code>
      </p>
      <div class="row" style="margin-top: 12px;">
        <input id="adminKeyInput" type="password" placeholder="Paste 64-char admin_secret.key..." style="flex: 1; min-width: 260px;" />
        <button class="primary" id="btnUnlock">Unlock</button>
      </div>
      <div id="authError" class="hint" style="color: var(--red); margin-top: 10px;"></div>
    </div>

    <div id="dashboardApp" class="hidden">
      <header>
        <div>
          <div class="row">
            <h1>Sirius DEX &amp; BSC Bridge — Founder Dashboard</h1>
            <span id="netBadge" class="pill pill-blue">---</span>
            <span id="vaultBadge" class="pill pill-muted">Vault ---</span>
            <span class="pill pill-muted">Read-Only</span>
          </div>
          <div class="sub" id="metaLine">Loading live status...</div>
        </div>
        <div class="row">
          <button id="btnRefresh" class="primary">↻ Refresh Now</button>
          <button id="btnAuto">Auto: ON (15s)</button>
          <button id="btnLock">🔒 Lock</button>
        </div>
      </header>

      <div id="alertsBanner" class="banner banner-ok">Checking system health...</div>

      <div class="grid-4">
        <div class="card">
          <div class="card-title">1:1 Proof-of-Reserves</div>
          <div class="hero" id="kpiSolvency">---</div>
          <div class="hint" id="kpiSolvencySub">Checking BSC Vault vs Sirius supply...</div>
        </div>
        <div class="card">
          <div class="card-title">Isolated BSC Signers</div>
          <div class="hero" id="kpiSigners">---</div>
          <div class="hint" id="kpiSignersSub">2-of-3 quorum health</div>
        </div>
        <div class="card">
          <div class="card-title">Online &amp; Active Wallets</div>
          <div class="hero" id="kpiWallets">---</div>
          <div class="hint" id="kpiWalletsSub">WebSocket visitors · Bridged · DEX makers</div>
        </div>
        <div class="card">
          <div class="card-title">Earned Bridge Fees (Vault)</div>
          <div class="hero" id="kpiFees">---</div>
          <div class="hint" id="kpiFeesSub">Claimable by your 2-of-3 Safe via Timelock</div>
        </div>
      </div>

      <!-- Proof-of-Reserves & Caps -->
      <div class="section">
        <div class="section-head">
          <h2>🛡️ Proof-of-Reserves, Daily Caps &amp; Earned Fees</h2>
          <span class="sub" id="reservesCheckedAt">---</span>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Asset</th>
                <th class="num">BSC Vault Backing</th>
                <th class="num">Sirius Circulating</th>
                <th class="num">Earned Fees</th>
                <th>Daily Outflow Cap</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody id="reservesBody"><tr><td colspan="6" class="empty">Loading...</td></tr></tbody>
          </table>
        </div>
      </div>

      <!-- System Wallets -->
      <div class="section">
        <div class="section-head">
          <h2>🏦 All System Wallets (Public Addresses &amp; Live Balances)</h2>
          <span class="sub" id="welcomeDripNote">---</span>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Role</th>
                <th>Chain</th>
                <th>Address</th>
                <th class="num">Primary Balance</th>
                <th class="num">Secondary / Tokens</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody id="systemWalletsBody"><tr><td colspan="6" class="empty">Loading...</td></tr></tbody>
          </table>
        </div>
      </div>

      <!-- Isolated Signers -->
      <div class="section">
        <div class="section-head">
          <h2>🔐 Isolated BSC Signers (bsc-signer-1..3)</h2>
          <span class="sub" id="signersSummary">---</span>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Node</th>
                <th>Status</th>
                <th>Validator EVM Address</th>
                <th class="num">Sirius RPCs</th>
                <th class="num">Required Agreement</th>
                <th class="num">Min Confirmations</th>
              </tr>
            </thead>
            <tbody id="signersBody"><tr><td colspan="6" class="empty">Loading...</td></tr></tbody>
          </table>
        </div>
      </div>

      <!-- DEX Markets & Active Maker Wallets -->
      <div class="grid-2">
        <div class="section" style="margin-bottom: 0;">
          <div class="section-head">
            <h2>📊 Native L1 DEX Markets</h2>
            <span class="sub" id="dexWsNote">---</span>
          </div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Pair</th>
                  <th class="num">Best Bid</th>
                  <th class="num">Best Ask</th>
                  <th class="num">Bids / Asks</th>
                  <th class="num">24h Trades / Vol</th>
                </tr>
              </thead>
              <tbody id="dexMarketsBody"><tr><td colspan="5" class="empty">Loading...</td></tr></tbody>
            </table>
          </div>
        </div>

        <div class="section" style="margin-bottom: 0;">
          <div class="section-head">
            <h2>👤 Active DEX Orderbook Wallets</h2>
            <span class="sub" id="dexMakersCount">0 active</span>
          </div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Sirius Wallet</th>
                  <th>Pairs</th>
                  <th>Sides</th>
                  <th class="num">Open Orders</th>
                </tr>
              </thead>
              <tbody id="dexMakersBody"><tr><td colspan="4" class="empty">No active resting orders</td></tr></tbody>
            </table>
          </div>
        </div>
      </div>

      <!-- Recent Live DEX Trades -->
      <div class="section" style="margin-top: 18px;">
        <div class="section-head">
          <h2>⚡ Recent Live DEX Trades (Latest 20 On-Chain Fills)</h2>
          <span class="sub" id="dexTradesSummary">0 recent trades</span>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Time</th>
                <th>Pair</th>
                <th>Side</th>
                <th class="num">Price</th>
                <th class="num">Amount</th>
                <th>Taker Wallet</th>
                <th>Tx</th>
              </tr>
            </thead>
            <tbody id="dexTradesBody"><tr><td colspan="7" class="empty">No confirmed trades yet</td></tr></tbody>
          </table>
        </div>
      </div>

      <!-- Bridged Wallets -->
      <div class="section" style="margin-top: 18px;">
        <div class="section-head">
          <h2>🌉 All Bridged User Wallets (Personal Deposit Addresses)</h2>
          <div class="row">
            <input id="walletSearch" type="text" placeholder="Filter by Sirius or 0x address..." style="width: 250px; padding: 5px 10px; font-size: 12px;" />
            <span class="sub" id="bridgedWalletsSummary">---</span>
          </div>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Sirius Wallet</th>
                <th>Personal BSC Deposit Address</th>
                <th class="num">Deposits / Withdrawals</th>
                <th class="num">Deposited (BNB / USDT)</th>
                <th class="num">Withdrawn (BNB / USDT)</th>
                <th>Last Activity</th>
              </tr>
            </thead>
            <tbody id="bridgedWalletsBody"><tr><td colspan="6" class="empty">No bridged wallets yet</td></tr></tbody>
          </table>
        </div>
      </div>

      <!-- Recent Bridge Transfers -->
      <div class="section">
        <div class="section-head">
          <h2>🔄 Recent Bridge Transfers (Latest 30)</h2>
          <span class="sub" id="transfersSummary">---</span>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Time</th>
                <th>Direction</th>
                <th>Asset</th>
                <th class="num">Amount</th>
                <th>Wallet</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody id="transfersBody"><tr><td colspan="6" class="empty">No bridge transfers yet</td></tr></tbody>
          </table>
        </div>
      </div>
    </div>
  </div>

  <script>
    (function () {
      const STORAGE_KEY = 'sirius_operator_admin_key';
      let autoRefresh = true;
      let timerId = null;
      let lastData = null;

      const ALLOWED_EXPLORER_PREFIXES = [
        'https://bscscan.com/',
        'https://testnet.bscscan.com/',
        'https://explorer.xpxsirius.io/',
        'https://proximax-foundry.github.io/web-explorer-vuejs/'
      ];

      function esc(v) {
        if (v === null || v === undefined) return '';
        return String(v)
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&#39;');
      }

      function shortAddr(addr) {
        const s = String(addr || '').trim();
        if (s.length <= 16) return s || '—';
        return s.slice(0, 8) + '…' + s.slice(-6);
      }

      function safeLink(url, label) {
        const u = String(url || '');
        if (!ALLOWED_EXPLORER_PREFIXES.some((p) => u.startsWith(p))) {
          return '<span class="mono">' + esc(label) + '</span>';
        }
        return '<a class="mono" href="' + esc(u) + '" target="_blank" rel="noopener noreferrer">' + esc(label) + ' ↗</a>';
      }

      function fmtUptime(sec) {
        const s = Math.max(0, Number(sec || 0));
        const d = Math.floor(s / 86400);
        const h = Math.floor((s % 86400) / 3600);
        const m = Math.floor((s % 3600) / 60);
        if (d > 0) return d + 'd ' + h + 'h ' + m + 'm';
        if (h > 0) return h + 'h ' + m + 'm';
        return m + 'm ' + (s % 60) + 's';
      }

      function fmtTime(ms) {
        if (!ms) return '—';
        try {
          return new Date(Number(ms)).toLocaleString();
        } catch (_) {
          return '—';
        }
      }

      function fmtPrice(p) {
        if (p === null || p === undefined || !Number.isFinite(Number(p))) return '—';
        const n = Number(p);
        if (n === 0) return '0';
        const abs = Math.abs(n);
        if (abs >= 1) return n.toFixed(4);
        if (abs >= 0.001) return n.toFixed(6);
        if (abs >= 0.000001) return n.toFixed(8);
        return n.toFixed(10);
      }

      function fmtAmt(v) {
        if (v === null || v === undefined || !Number.isFinite(Number(v))) return '—';
        const n = Number(v);
        if (n === 0) return '0';
        return Math.abs(n) >= 10 ? n.toFixed(2) : n.toFixed(6);
      }

      function getSavedKey() {
        try { return sessionStorage.getItem(STORAGE_KEY) || ''; } catch (_) { return ''; }
      }
      function setSavedKey(k) {
        try {
          if (k) sessionStorage.setItem(STORAGE_KEY, k);
          else sessionStorage.removeItem(STORAGE_KEY);
        } catch (_) {}
      }

      function showAuth(errMsg) {
        document.getElementById('authGate').classList.remove('hidden');
        document.getElementById('dashboardApp').classList.add('hidden');
        document.getElementById('authError').textContent = errMsg || '';
      }

      function showApp() {
        document.getElementById('authGate').classList.add('hidden');
        document.getElementById('dashboardApp').classList.remove('hidden');
      }

      function statusPill(st) {
        const up = String(st || '').toUpperCase();
        if (up === 'COMPLETED') return '<span class="pill pill-green">COMPLETED</span>';
        if (up === 'FAILED' || up === 'REJECTED' || up === 'EXPIRED') return '<span class="pill pill-red">' + esc(up) + '</span>';
        return '<span class="pill pill-amber">' + esc(up || 'PENDING') + '</span>';
      }

      function renderBridgedWallets(data) {
        const tbody = document.getElementById('bridgedWalletsBody');
        const q = String(document.getElementById('walletSearch').value || '').trim().toLowerCase();
        const list = (data.bridge && Array.isArray(data.bridge.bridgedWallets)) ? data.bridge.bridgedWallets : [];
        const filtered = q
          ? list.filter((w) =>
              String(w.siriusAddress || '').toLowerCase().includes(q) ||
              String(w.forwarderAddress || '').toLowerCase().includes(q)
            )
          : list;

        const bscExp = (data.system.bscExplorerBase || '').replace(/\\/+$/, '');
        const sirExp = (data.system.siriusExplorerBase || '').replace(/\\/+$/, '');

        if (filtered.length === 0) {
          tbody.innerHTML = '<tr><td colspan="6" class="empty">No matching bridged wallets</td></tr>';
          return;
        }
        tbody.innerHTML = filtered
          .map((w) => {
            const sirLink = sirExp ? safeLink(sirExp + '/account/' + encodeURIComponent(w.siriusAddress), w.siriusAddress) : '<span class="mono">' + esc(w.siriusAddress) + '</span>';
            const fwdCell = w.forwarderAddress
              ? (bscExp ? safeLink(bscExp + '/address/' + encodeURIComponent(w.forwarderAddress), shortAddr(w.forwarderAddress)) : '<span class="mono">' + esc(shortAddr(w.forwarderAddress)) + '</span>')
              : '<span class="sub">Direct Vault</span>';
            return (
              '<tr>' +
              '<td>' + sirLink + '</td>' +
              '<td>' + fwdCell + (w.swept ? ' <span class="pill pill-green" style="font-size:9px;padding:1px 6px;">SWEPT</span>' : '') + '</td>' +
              '<td class="num">' + esc(w.depositsCount) + ' in / ' + esc(w.withdrawalsCount) + ' out</td>' +
              '<td class="num">' + esc(w.depositedBnb) + ' BNB · ' + esc(w.depositedUsdt) + ' USDT</td>' +
              '<td class="num">' + esc(w.withdrawnBnb) + ' BNB · ' + esc(w.withdrawnUsdt) + ' USDT</td>' +
              '<td class="sub">' + esc(fmtTime(w.lastActivityAt)) + '</td>' +
              '</tr>'
            );
          })
          .join('');
      }

      function render(data) {
        lastData = data;
        showApp();
        const sys = data.system || {};
        const bsc = data.bsc || {};
        const res = data.reserves || null;
        const sig = data.isolatedSigners || { configured: 0, healthyCount: 0, nodes: [] };
        const dex = data.dex || { markets: [], activeMakerWallets: [], recentTrades: [] };
        const br = data.bridge || {};
        const bscExp = (sys.bscExplorerBase || '').replace(/\\/+$/, '');
        const sirExp = (sys.siriusExplorerBase || '').replace(/\\/+$/, '');

        // Header badges
        const netBadge = document.getElementById('netBadge');
        netBadge.textContent = sys.isMainnet ? 'MAINNET (56 ↔ 184)' : 'TESTNET 2 (97 ↔ 168)';
        netBadge.className = 'pill ' + (sys.isMainnet ? 'pill-green' : 'pill-amber');

        const vaultBadge = document.getElementById('vaultBadge');
        if (sys.vaultPaused === true) {
          vaultBadge.textContent = 'VAULT PAUSED';
          vaultBadge.className = 'pill pill-red';
        } else if (sys.vaultPaused === false) {
          vaultBadge.textContent = 'VAULT ACTIVE';
          vaultBadge.className = 'pill pill-green';
        } else {
          vaultBadge.textContent = 'VAULT UNKNOWN';
          vaultBadge.className = 'pill pill-amber';
        }

        document.getElementById('metaLine').textContent =
          'Commit ' + (sys.commit || '?') +
          ' · Uptime ' + fmtUptime(sys.uptimeSec) +
          ' · Sirius Height #' + (sys.siriusHeight || '—') +
          ' · Updated ' + fmtTime(Date.parse(data.generatedAt));

        // Warnings banner
        const banner = document.getElementById('alertsBanner');
        const warnings = Array.isArray(data.warnings) ? data.warnings : [];
        if (warnings.length === 0) {
          banner.className = 'banner banner-ok';
          banner.innerHTML = '<strong>✅ All Systems Healthy &amp; 1:1 Solvent</strong> — Zero active warnings. Relayer ' +
            (sys.relayerRunning ? 'running' : 'stopped') + ', Telegram alerts ' +
            (sys.telegramAlertsEnabled ? 'enabled' : 'disabled') + '.';
        } else {
          const isSevere = warnings.some((w) => w.includes('PAUSED') || w.includes('solvent') || w.includes('quorum') || w.includes('TRIPPED'));
          banner.className = 'banner ' + (isSevere ? 'banner-err' : 'banner-warn');
          banner.innerHTML = '<strong>⚠️ Attention Needed (' + warnings.length + ')</strong><ul style="margin:6px 0 0 18px;padding:0;">' +
            warnings.map((w) => '<li>' + esc(w) + '</li>').join('') + '</ul>';
        }

        // KPI 1: Solvency
        const kpiSol = document.getElementById('kpiSolvency');
        const kpiSolSub = document.getElementById('kpiSolvencySub');
        if (res && res.confirmedSolvent === true) {
          kpiSol.textContent = '100% SOLVENT';
          kpiSol.style.color = '#34d399';
          kpiSolSub.textContent = 'BSC Vault backing >= Sirius circulating supply';
        } else if (res && res.confirmedSolvent === false && !sys.isMainnet) {
          kpiSol.textContent = 'TESTNET OFFSET';
          kpiSol.style.color = '#fbbf24';
          kpiSolSub.textContent = 'Expected on Testnet (free faucet tokens); strict 1:1 on Mainnet';
        } else if (res && res.confirmedSolvent === false) {
          kpiSol.textContent = 'DEFICIT ALERT';
          kpiSol.style.color = '#fb7185';
          kpiSolSub.textContent = 'Unconfirmed or deficit detected — see table below';
        } else {
          kpiSol.textContent = 'PENDING';
          kpiSol.style.color = '#fbbf24';
          kpiSolSub.textContent = 'Waiting for first Watchtower snapshot';
        }

        // KPI 2: Signers
        const kpiSig = document.getElementById('kpiSigners');
        kpiSig.textContent = sig.healthyCount + ' / ' + sig.configured + ' UP';
        kpiSig.style.color = sig.healthyCount >= (sys.threshold || 2) ? '#34d399' : '#fb7185';
        document.getElementById('kpiSignersSub').textContent = 'Required threshold: ' + (sys.threshold || 2) + '-of-' + (sig.configured || 3);

        // KPI 3: Wallets & online
        document.getElementById('kpiWallets').textContent = (sys.liveWsClients || 0) + ' online';
        document.getElementById('kpiWallets').style.color = '#38bdf8';
        document.getElementById('kpiWalletsSub').textContent =
          (br.uniqueBridgedWallets || 0) + ' bridged wallets · ' +
          (dex.activeMakerWallets ? dex.activeMakerWallets.length : 0) + ' active DEX makers';

        // KPI 4: Earned fees
        document.getElementById('kpiFees').textContent =
          (bsc.accruedFeesBnb !== null ? bsc.accruedFeesBnb : '—') + ' BNB';
        document.getElementById('kpiFees').style.color = '#a78bfa';
        document.getElementById('kpiFeesSub').textContent =
          'USDT fees: ' + (bsc.accruedFeesUsdt !== null ? bsc.accruedFeesUsdt + ' USDT' : '—') +
          ' · DEX UI fee: ' + (sys.uiFeeBps || 0) + ' bps';

        // Reserves table
        document.getElementById('reservesCheckedAt').textContent =
          res && res.checkedAt ? 'Checked ' + fmtTime(res.checkedAt) : 'No snapshot yet';
        const resBody = document.getElementById('reservesBody');
        const assets = (res && res.assets) || {};
        const assetRows = ['BNB', 'USDT'].filter((s) => assets[s]);
        if (assetRows.length === 0) {
          resBody.innerHTML = '<tr><td colspan="6" class="empty">Bridge reserves snapshot unavailable</td></tr>';
        } else {
          resBody.innerHTML = assetRows
            .map((sym) => {
              const a = assets[sym];
              const pct = Math.min(100, Math.max(0, Number(a.dailyCapUsedPct || 0)));
              const fees = sym === 'BNB'
                ? (bsc.accruedFeesBnb !== null ? bsc.accruedFeesBnb + ' BNB' : '—')
                : (bsc.accruedFeesUsdt !== null ? bsc.accruedFeesUsdt + ' USDT' : '—');
              return (
                '<tr>' +
                '<td><strong>' + esc(sym) + '</strong></td>' +
                '<td class="num">' + esc(a.bscReserveFloat ?? '—') + ' ' + esc(sym) + '</td>' +
                '<td class="num">' + esc(a.siriusCirculatingFloat ?? '—') + ' w' + esc(sym) + '</td>' +
                '<td class="num" style="color:#a78bfa;">' + esc(fees) + '</td>' +
                '<td>' +
                  '<div class="sub">' + esc(pct.toFixed(1)) + '% of daily cap used</div>' +
                  '<div class="bar-bg"><div class="bar-fill" style="width:' + pct + '%;background:' + (pct > 80 ? '#f43f5e' : '#38bdf8') + ';"></div></div>' +
                '</td>' +
                '<td>' + (a.solvent ? '<span class="pill pill-green">1:1 SOLVENT</span>' : '<span class="pill pill-red">CHECK</span>') + '</td>' +
                '</tr>'
              );
            })
            .join('');
        }

        // System wallets table
        document.getElementById('welcomeDripNote').textContent =
          'Welcome gas drip: ' + (sys.welcomeGasXpx || 0) + ' XPX for new wallets (< 2 XPX)';
        const swRows = [];
        if (bsc.vaultAddress) {
          const bnbBack = assets.BNB ? assets.BNB.bscReserveFloat + ' BNB' : '—';
          const usdtBack = assets.USDT ? assets.USDT.bscReserveFloat + ' USDT' : '—';
          swRows.push(
            '<tr><td><strong>BSC Bridge Vault</strong></td><td><span class="pill pill-amber">BSC ' + esc(sys.bscChainId) + '</span></td>' +
            '<td>' + (bscExp ? safeLink(bscExp + '/address/' + encodeURIComponent(bsc.vaultAddress), bsc.vaultAddress) : esc(bsc.vaultAddress)) + '</td>' +
            '<td class="num">' + esc(bnbBack) + '</td><td class="num">' + esc(usdtBack) + '</td>' +
            '<td>' + (sys.vaultPaused ? '<span class="pill pill-red">PAUSED</span>' : '<span class="pill pill-green">ACTIVE</span>') + '</td></tr>'
          );
        }
        if (bsc.relayerAddress) {
          swRows.push(
            '<tr><td><strong>BSC Relayer Gas Wallet</strong></td><td><span class="pill pill-amber">BSC ' + esc(sys.bscChainId) + '</span></td>' +
            '<td>' + (bscExp ? safeLink(bscExp + '/address/' + encodeURIComponent(bsc.relayerAddress), bsc.relayerAddress) : esc(bsc.relayerAddress)) + '</td>' +
            '<td class="num">' + esc(bsc.relayerBnbBalance !== null ? bsc.relayerBnbBalance + ' BNB' : '—') + '</td><td class="num sub">Gas only</td>' +
            '<td>' + (bsc.relayerLowGas ? '<span class="pill pill-red">LOW GAS</span>' : '<span class="pill pill-green">OK</span>') + '</td></tr>'
          );
        }
        if (bsc.guardianAddress) {
          swRows.push(
            '<tr><td><strong>Phone Guardian (Pause Brake)</strong></td><td><span class="pill pill-amber">BSC ' + esc(sys.bscChainId) + '</span></td>' +
            '<td>' + (bscExp ? safeLink(bscExp + '/address/' + encodeURIComponent(bsc.guardianAddress), bsc.guardianAddress) : esc(bsc.guardianAddress)) + '</td>' +
            '<td class="num">' + esc(bsc.guardianBnbBalance !== null ? bsc.guardianBnbBalance + ' BNB' : '—') + '</td><td class="num sub">Pause-only role</td>' +
            '<td>' + (bsc.guardianLowGas ? '<span class="pill pill-red">LOW GAS</span>' : '<span class="pill pill-green">READY</span>') + '</td></tr>'
          );
        }
        if (bsc.adminAddress) {
          swRows.push(
            '<tr><td><strong>Governance Admin (2-of-3 Safe)</strong></td><td><span class="pill pill-amber">BSC ' + esc(sys.bscChainId) + '</span></td>' +
            '<td>' + (bscExp ? safeLink(bscExp + '/address/' + encodeURIComponent(bsc.adminAddress), bsc.adminAddress) : esc(bsc.adminAddress)) + '</td>' +
            '<td class="num">' + esc(bsc.adminBnbBalance !== null ? bsc.adminBnbBalance + ' BNB' : '—') + '</td><td class="num sub">Admin · Unpauser · Reducer</td>' +
            '<td><span class="pill pill-blue">OFFLINE SAFE</span></td></tr>'
          );
        }
        if (bsc.timelockAddress) {
          const delaySec = Number(bsc.timelockMinDelaySec || 0);
          const delayLabel = delaySec >= 3600 ? Math.round(delaySec / 3600) + 'h delay (' + delaySec + 's)' : (delaySec + 's delay');
          swRows.push(
            '<tr><td><strong>BridgeTimelock Contract</strong></td><td><span class="pill pill-amber">BSC ' + esc(sys.bscChainId) + '</span></td>' +
            '<td>' + (bscExp ? safeLink(bscExp + '/address/' + encodeURIComponent(bsc.timelockAddress), bsc.timelockAddress) : esc(bsc.timelockAddress)) + '</td>' +
            '<td class="num sub">' + esc(delayLabel) + '</td><td class="num sub">Governance waiting room</td>' +
            '<td><span class="pill pill-blue">TIMELOCK</span></td></tr>'
          );
        }
        if (bsc.factoryAddress) {
          swRows.push(
            '<tr><td><strong>DepositForwarderFactory</strong></td><td><span class="pill pill-amber">BSC ' + esc(sys.bscChainId) + '</span></td>' +
            '<td>' + (bscExp ? safeLink(bscExp + '/address/' + encodeURIComponent(bsc.factoryAddress), bsc.factoryAddress) : esc(bsc.factoryAddress)) + '</td>' +
            '<td class="num sub">CREATE2 Factory</td><td class="num sub">Keyless deposit addresses</td>' +
            '<td><span class="pill pill-green">ACTIVE</span></td></tr>'
          );
        }
        for (const w of (data.siriusWallets || [])) {
          const addrCell = w.address
            ? (sirExp ? safeLink(sirExp + '/account/' + encodeURIComponent(w.address), w.address) : '<span class="mono">' + esc(w.address) + '</span>')
            : '<span class="sub">Unset (0% Day-1 UI fee)</span>';
          const pill = !w.address
            ? '<span class="pill pill-muted">OFF</span>'
            : (w.lowXpx ? '<span class="pill pill-red">LOW XPX</span>' : '<span class="pill pill-green">OK</span>');
          swRows.push(
            '<tr><td><strong>' + esc(w.label) + '</strong></td><td><span class="pill pill-blue">Sirius ' + esc(sys.networkType) + '</span></td>' +
            '<td>' + addrCell + '</td>' +
            '<td class="num">' + esc(w.xpx !== null ? w.xpx + ' XPX' : '—') + '</td>' +
            '<td class="num">' + esc(w.loaded ? (w.bnb + ' wBNB · ' + w.usdt + ' wUSDT') : '—') + '</td>' +
            '<td>' + pill + '</td></tr>'
          );
        }
        document.getElementById('systemWalletsBody').innerHTML = swRows.join('') || '<tr><td colspan="6" class="empty">No system wallets configured</td></tr>';

        // Isolated signers
        document.getElementById('signersSummary').textContent = sig.healthyCount + ' of ' + sig.configured + ' healthy';
        const sigBody = document.getElementById('signersBody');
        if (!sig.nodes || sig.nodes.length === 0) {
          sigBody.innerHTML = '<tr><td colspan="6" class="empty">No isolated signers configured</td></tr>';
        } else {
          sigBody.innerHTML = sig.nodes
            .map((n) =>
              '<tr>' +
              '<td><strong>' + esc(n.nodeName) + '</strong></td>' +
              '<td>' + (n.healthy ? '<span class="pill pill-green">UP</span>' : '<span class="pill pill-red">DOWN (' + esc(n.error || 'err') + ')</span>') + '</td>' +
              '<td>' + (n.signerAddress && bscExp ? safeLink(bscExp + '/address/' + encodeURIComponent(n.signerAddress), n.signerAddress) : '<span class="mono">' + esc(n.signerAddress || '—') + '</span>') + '</td>' +
              '<td class="num">' + esc(n.distinctSiriusRpcHosts ?? '—') + '</td>' +
              '<td class="num">' + esc(n.requiredAgreement ?? '—') + '</td>' +
              '<td class="num">' + esc(n.minSiriusConfirmations ?? '—') + '</td>' +
              '</tr>'
            )
            .join('');
        }

        // DEX markets
        document.getElementById('dexWsNote').textContent =
          'Sirius L1 stream: ' + (sys.siriusWsConnected ? 'Connected' : 'Polling') + ' · Online WS users: ' + (sys.liveWsClients || 0);
        document.getElementById('dexMarketsBody').innerHTML = (dex.markets || [])
          .map((m) =>
            '<tr>' +
            '<td><strong>' + esc(m.symbol) + '</strong></td>' +
            '<td class="num" style="color:#34d399;">' + esc(fmtPrice(m.bestBid)) + '</td>' +
            '<td class="num" style="color:#fb7185;">' + esc(fmtPrice(m.bestAsk)) + '</td>' +
            '<td class="num">' + esc(m.bidLevels) + ' / ' + esc(m.askLevels) + '</td>' +
            '<td class="num">' + esc(m.trades24h) + ' <span class="sub">(' + esc(fmtAmt(m.volumeBase24h)) + ')</span></td>' +
            '</tr>'
          )
          .join('') || '<tr><td colspan="5" class="empty">No markets loaded</td></tr>';

        // Recent DEX Trades
        const rtList = dex.recentTrades || [];
        document.getElementById('dexTradesSummary').textContent = rtList.length + ' confirmed trade(s)';
        document.getElementById('dexTradesBody').innerHTML = rtList.length === 0
          ? '<tr><td colspan="7" class="empty">No confirmed trades yet</td></tr>'
          : rtList
              .map((t) => {
                const isBuy = String(t.side || '').toUpperCase() === 'BUY';
                const takerCell = t.takerAddress
                  ? (sirExp ? safeLink(sirExp + '/account/' + encodeURIComponent(t.takerAddress), shortAddr(t.takerAddress)) : '<span class="mono">' + esc(shortAddr(t.takerAddress)) + '</span>')
                  : '<span class="sub">—</span>';
                const txCell = t.txHash
                  ? (sirExp ? safeLink(sirExp + '/tx/' + encodeURIComponent(t.txHash), shortAddr(t.txHash)) : '<span class="mono">' + esc(shortAddr(t.txHash)) + '</span>')
                  : '<span class="sub">—</span>';
                return (
                  '<tr>' +
                  '<td class="sub">' + esc(fmtTime(t.timestampMs)) + '</td>' +
                  '<td><strong>' + esc(t.pair) + '</strong></td>' +
                  '<td>' + (isBuy ? '<span class="pill pill-green">BUY</span>' : '<span class="pill pill-red">SELL</span>') + '</td>' +
                  '<td class="num">' + esc(fmtPrice(t.price)) + '</td>' +
                  '<td class="num">' + esc(fmtAmt(t.baseAmount)) + ' <span class="sub">(' + esc(fmtAmt(t.quoteAmount)) + ')</span></td>' +
                  '<td>' + takerCell + '</td>' +
                  '<td>' + txCell + '</td>' +
                  '</tr>'
                );
              })
              .join('');

        // DEX active makers
        const makers = dex.activeMakerWallets || [];
        document.getElementById('dexMakersCount').textContent = makers.length + ' active wallet(s)';
        document.getElementById('dexMakersBody').innerHTML = makers.length === 0
          ? '<tr><td colspan="4" class="empty">No active resting orders on L1 orderbook</td></tr>'
          : makers
              .map((w) =>
                '<tr>' +
                '<td>' + (sirExp ? safeLink(sirExp + '/account/' + encodeURIComponent(w.address), shortAddr(w.address)) : '<span class="mono">' + esc(shortAddr(w.address)) + '</span>') + '</td>' +
                '<td>' + esc((w.pairs || []).join(', ')) + '</td>' +
                '<td>' + esc((w.sides || []).join(' / ')) + '</td>' +
                '<td class="num">' + esc(w.openOrders) + '</td>' +
                '</tr>'
              )
              .join('');

        // Bridged wallets
        document.getElementById('bridgedWalletsSummary').textContent =
          (br.uniqueBridgedWallets || 0) + ' unique wallet(s) · ' + (br.watchedForwardersCount || 0) + ' watched forwarders';
        renderBridgedWallets(data);

        // Recent transfers
        document.getElementById('transfersSummary').textContent =
          (br.totalDeposits || 0) + ' deposits · ' + (br.totalWithdrawals || 0) + ' withdrawals · ' + (br.nonTerminalCount || 0) + ' in-flight';
        const trList = br.recentTransfers || [];
        document.getElementById('transfersBody').innerHTML = trList.length === 0
          ? '<tr><td colspan="6" class="empty">No bridge transfers recorded yet</td></tr>'
          : trList
              .map((t) => {
                const isDep = t.direction === 'BSC_TO_SIRIUS';
                const walletCell = isDep
                  ? (t.destAddress && sirExp ? safeLink(sirExp + '/account/' + encodeURIComponent(t.destAddress), shortAddr(t.destAddress)) : esc(shortAddr(t.destAddress || t.sourceAddress)))
                  : (t.destAddress && bscExp ? safeLink(bscExp + '/address/' + encodeURIComponent(t.destAddress), shortAddr(t.destAddress)) : esc(shortAddr(t.destAddress || t.sourceAddress)));
                const isValidEvmHash = (h) => /^0x[0-9a-fA-F]{64}$/.test(String(h || '').trim());
                const isValidSiriusHash = (h) => /^[0-9a-fA-F]{64}$/.test(String(h || '').trim());
                const txLink = isDep
                  ? (isValidSiriusHash(t.destTxHash) && sirExp ? safeLink(sirExp + '/tx/' + encodeURIComponent(t.destTxHash), 'Sirius tx') : (isValidEvmHash(t.sourceTxHash) && bscExp ? safeLink(bscExp + '/tx/' + encodeURIComponent(t.sourceTxHash), 'BSC tx') : ''))
                  : (isValidEvmHash(t.destTxHash) && bscExp
                      ? safeLink(bscExp + '/tx/' + encodeURIComponent(t.destTxHash), 'BSC tx')
                      : (String(t.destTxHash || '') === 'SELF_CLAIMED_ON_BSC'
                          ? '<span class="sub">Self-claimed</span>'
                          : (isValidSiriusHash(t.sourceTxHash) && sirExp ? safeLink(sirExp + '/tx/' + encodeURIComponent(t.sourceTxHash), 'Sirius tx') : '')));
                return (
                  '<tr>' +
                  '<td class="sub">' + esc(fmtTime(t.createdAt)) + '</td>' +
                  '<td>' + (isDep ? '<span class="pill pill-green">BSC → Sirius</span>' : '<span class="pill pill-blue">Sirius → BSC</span>') + '</td>' +
                  '<td><strong>' + esc(t.token) + '</strong></td>' +
                  '<td class="num">' + esc(t.amount) + ' ' + esc(t.token) + '</td>' +
                  '<td class="mono">' + walletCell + (txLink ? ' · ' + txLink : '') + '</td>' +
                  '<td>' + statusPill(t.status) + '</td>' +
                  '</tr>'
                );
              })
              .join('');
      }

      async function loadSummary(forceRefresh) {
        const key = getSavedKey();
        const headers = {};
        if (key) headers['X-Admin-Key'] = key;
        const url = '/api/admin/operator-summary' + (forceRefresh ? '?refresh=1' : '');
        try {
          const res = await fetch(url, { headers, cache: 'no-store' });
          if (res.status === 403 || res.status === 401) {
            showAuth(key ? 'Invalid Admin Key — please check admin_secret.key and try again.' : '');
            return;
          }
          const json = await res.json();
          if (json && json.ok && json.data) {
            render(json.data);
          } else {
            showAuth((json && json.error) || 'Failed to load operator summary');
          }
        } catch (err) {
          document.getElementById('alertsBanner').className = 'banner banner-err';
          document.getElementById('alertsBanner').textContent = 'Connection error: ' + (err && err.message ? err.message : 'unreachable');
        }
      }

      function restartTimer() {
        if (timerId) clearInterval(timerId);
        if (autoRefresh) {
          timerId = setInterval(() => loadSummary(false), 15000);
        }
      }

      document.getElementById('btnUnlock').addEventListener('click', () => {
        const val = String(document.getElementById('adminKeyInput').value || '').trim();
        if (!val) {
          document.getElementById('authError').textContent = 'Please paste your admin_secret.key value.';
          return;
        }
        setSavedKey(val);
        document.getElementById('adminKeyInput').value = '';
        loadSummary(true);
      });
      document.getElementById('adminKeyInput').addEventListener('keydown', (e) => {
        if (e.key === 'Enter') document.getElementById('btnUnlock').click();
      });
      document.getElementById('btnRefresh').addEventListener('click', () => loadSummary(true));
      document.getElementById('btnAuto').addEventListener('click', (e) => {
        autoRefresh = !autoRefresh;
        e.target.textContent = autoRefresh ? 'Auto: ON (15s)' : 'Auto: OFF';
        restartTimer();
      });
      document.getElementById('btnLock').addEventListener('click', () => {
        setSavedKey('');
        showAuth('Locked. Paste your Admin Key to re-open.');
      });
      document.getElementById('walletSearch').addEventListener('input', () => {
        if (lastData) renderBridgedWallets(lastData);
      });

      loadSummary(false);
      restartTimer();
    })();
  </script>
</body>
</html>`;
}

module.exports = {
  isOperatorShellRequestAllowed,
  queryBridgeSqliteSummary,
  buildOperatorSummary,
  getOperatorDashboardHtml,
  resetOperatorSummaryCache,
};
