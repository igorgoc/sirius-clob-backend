/**
 * Sirius DEX & BSC Bridge — Zero-Key External Cloudflare Watchtower
 *
 * Runs every 10 minutes on Cloudflare's edge (completely independent of the ThinkPad and GitHub).
 * Holds ZERO private keys (read-only alerts + dead-man's-switch heartbeat only).
 *
 * Checks every 10 minutes:
 *   1. ThinkPad API health (GET /api/clob/health)
 *   2. BSC Vault & Timelock governance/security events (Paused, ValidatorSetUpdated,
 *      TokenConfigured, EmergencyCapsLowered, EmergencyTokenDisabled,
 *      EmergencyValidatorRemoved, CallScheduled, CallExecuted)
 *   3. EVERY BSC Vault Withdrawn(siriusTxHash, ...) release cross-checked against
 *      Sirius L1 (/transactions/confirmed/<hash>) for exact existence, mosaic, amount,
 *      and BSC recipient memo
 *   4. Optional 1:1 Proof-of-Reserves check (enabled on Mainnet via ALERT_ON_RESERVE_DEFICIT=true)
 *   5. Pings healthchecks.io dead-man's-switch ONLY after the cycle finishes cleanly
 */

// Exact keccak256 event topic0 hashes & function selectors derived from dashboard/bridge_abi.json (verified in test.mjs)
export const SELECTORS = {
  ACCRUED_FEES: '0x07311283',      // accruedFees(address)
  ERC20_BALANCE_OF: '0x70a08231',  // balanceOf(address)
};

export const TOPICS = {
  WITHDRAWN: '0xb56baf01d976ca7b0dc3f6d8d8500af1c47821e447fd42ae5c7ac721d46f2a37',
  PAUSED: '0x62e78cea01bee320cd4e420270b5ea74000d11b0c9f74754ebdbfc544b05a258',
  VALIDATOR_SET_UPDATED: '0x1eb323543b198ba3bfd5228d5a306101a17cd1b64db20c53d442aa8c11c8b4a3',
  TOKEN_CONFIGURED: '0x92107722fd6d601efad413be8fb6d114e9747937021a2db829707af76ca0bd52',
  EMERGENCY_CAPS_LOWERED: '0xe5d4586e9db356a66b8eb2f64cb57dbabe8217b1dc34896946ab3632727caaad',
  EMERGENCY_TOKEN_DISABLED: '0x3a5a26600cab8f6a7a83671b7cc7f96906f169dde957b73549bed0144c226da6',
  EMERGENCY_VALIDATOR_REMOVED: '0x512455fa65526697b7c50e312730538596620a39d20d0823703a00eb24150ea7',
  CALL_SCHEDULED: '0x4cf4410cc57040e44862ef0f45f3dd5a5e02db8eb8add648d4b0e236f1d07dca',
  CALL_EXECUTED: '0xc2617efa69bab66782fa219543714338489c4e9e178271560a91b82c3f612b58',
};

const TOPIC_NAMES = {
  [TOPICS.PAUSED]: 'Paused',
  [TOPICS.VALIDATOR_SET_UPDATED]: 'ValidatorSetUpdated',
  [TOPICS.TOKEN_CONFIGURED]: 'TokenConfigured',
  [TOPICS.EMERGENCY_CAPS_LOWERED]: 'EmergencyCapsLowered',
  [TOPICS.EMERGENCY_TOKEN_DISABLED]: 'EmergencyTokenDisabled',
  [TOPICS.EMERGENCY_VALIDATOR_REMOVED]: 'EmergencyValidatorRemoved',
  [TOPICS.CALL_SCHEDULED]: 'CallScheduled',
  [TOPICS.CALL_EXECUTED]: 'CallExecuted',
};

const LOOKBACK_BLOCKS = 4800; // Hunt #11 M-4: Covers ~36-60 min on fast 0.45s-0.75s BSC blocks with safety overlap
const CHUNK_SIZE = 1000; // Supported by publicnode & thirdweb (cuts eth_getLogs burst volume by 50%)
const BSC_TO_SIRIUS_SCALE = 1_000_000_000_000n; // 1e12 (18 dec -> 6 dec)
const ZERO_ADDR = '0x0000000000000000000000000000000000000000';

function parseList(raw) {
  return String(raw || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function u64PairToBigInt(pair) {
  if (Array.isArray(pair) && pair.length === 2) {
    return BigInt(pair[0] >>> 0) + (BigInt(pair[1] >>> 0) << 32n);
  }
  return BigInt(pair || 0);
}

function hexToUtf8(hex) {
  const clean = String(hex || '').replace(/^0x/i, '').trim();
  if (!clean || clean.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(clean)) return '';
  const bytes = new Uint8Array(clean.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return new TextDecoder().decode(bytes);
}

function topicToAddress(topicHex) {
  const clean = String(topicHex || '').replace(/^0x/i, '').toLowerCase();
  if (clean.length !== 64) return '';
  return `0x${clean.slice(24)}`;
}

function readUint256Word(dataHex, wordIndex) {
  const clean = String(dataHex || '').replace(/^0x/i, '');
  const start = wordIndex * 64;
  if (clean.length < start + 64) return 0n;
  return BigInt(`0x${clean.slice(start, start + 64)}`);
}

// Base32 encode (RFC 4648 without padding) to convert Catapult 25-byte encoded recipient hex -> Sirius plain address
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function encodedHexToSiriusPlain(hex50) {
  const clean = String(hex50 || '').replace(/^0x/i, '').trim().toUpperCase();
  if (/^[VX][A-Z2-7]{39}$/.test(clean)) return clean;
  if (!/^[0-9A-F]{50}$/.test(clean)) return '';
  const bytes = new Uint8Array(25);
  for (let i = 0; i < 25; i += 1) {
    bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  let out = '';
  let bits = 0;
  let value = 0;
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return out;
}

export async function sendTelegramAlert(env, title, body, fetchFn = fetch) {
  const botToken = String(env.BRIDGE_TELEGRAM_BOT_TOKEN || '').trim();
  const chatId = String(env.BRIDGE_TELEGRAM_CHAT_ID || '').trim();
  if (!botToken || !chatId) return { sent: false, reason: 'telegram_not_configured' };

  const text = `🚨 ${title}\n\n${body}`;
  const res = await fetchFn(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text }),
  });
  return { sent: res.ok, status: res.status };
}

async function bscRpcCall(rpcUrls, method, params, fetchFn = fetch) {
  const errors = [];
  for (const url of rpcUrls) {
    try {
      const res = await fetchFn(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (json.error) throw new Error(json.error.message || 'RPC error');
      return json.result;
    } catch (err) {
      let host = url;
      try { host = new URL(url).host; } catch (_) {}
      errors.push(`${host}: ${err?.message || err}`);
    }
  }
  throw new Error(errors.length > 0 ? errors.join('; ') : `All BSC RPC URLs failed for ${method}`);
}

/**
 * rc-10 (Hunt #21 I-10): Verify BSC RPC serves the expected chainId (0x38 = 56 on Mainnet)
 * so a stale testnet RPC URL or misconfigured endpoint can NEVER fool Mainnet solvency/log checks!
 */
async function assertMainnetBscChainId(rpcUrls, fetchFn = fetch) {
  const rawChainId = await bscRpcCall(rpcUrls, 'eth_chainId', [], fetchFn);
  const parsedChainId = Number(BigInt(rawChainId));
  if (parsedChainId !== 56) {
    throw new Error(`BSC_CHAIN_ID_MISMATCH: expected BSC Mainnet chainId 56 (0x38), got ${parsedChainId} (${rawChainId})`);
  }
  return parsedChainId;
}

export async function checkApiHealth(env, fetchFn = fetch) {
  const base = String(env.WATCHTOWER_API_BASE_URL || '').replace(/\/$/, '');
  if (!base) return { ok: true, skipped: true };
  try {
    const res = await fetchFn(`${base}/api/clob/health`, { method: 'GET' });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data && data.ok === true) {
      return { ok: true, status: res.status, network: data.network };
    }
    await sendTelegramAlert(
      env,
      `EXTERNAL WATCHTOWER: API UNHEALTHY (${env.SIRIUS_NETWORK || 'unknown'})`,
      `Health check returned HTTP ${res.status} from ${base}/api/clob/health`,
      fetchFn
    );
    return { ok: false, status: res.status };
  } catch (err) {
    await sendTelegramAlert(
      env,
      `EXTERNAL WATCHTOWER: API UNREACHABLE (${env.SIRIUS_NETWORK || 'unknown'})`,
      `Could not reach ${base}/api/clob/health: ${err.message}`,
      fetchFn
    );
    return { ok: false, error: err.message };
  }
}

export async function verifySiriusBurnMatchesWithdrawn(
  env,
  { siriusTxHash, token, recipient, amountWei },
  fetchFn = fetch,
  sharedForbiddenPubkeys = null
) {
  const cleanHash = String(siriusTxHash || '').replace(/^0x/i, '').trim().toUpperCase();
  if (!/^[0-9A-F]{64}$/.test(cleanHash)) {
    return { valid: false, reason: 'INVALID_SIRIUS_HASH' };
  }
  const isMainnet = String(env.SIRIUS_NETWORK || 'testnet2').trim().toLowerCase() === 'mainnet';
  const expectedNetByte = isMainnet ? 184 : 168;
  const siriusUrls = parseList(env.SIRIUS_RPC_URLS);
  const bridgeAddr = String(env.SIRIUS_BRIDGE_ADDRESS || '').replace(/[- ]/g, '').trim().toUpperCase();
  const bnbMosaic = String(env.SIRIUS_BNB_MOSAIC_ID || '').trim().toUpperCase();
  const usdtMosaic = String(env.SIRIUS_USDT_MOSAIC_ID || '').trim().toUpperCase();
  const usdtBsc = String(env.BSC_USDT_ADDRESS || '').trim().toLowerCase();

  const forbiddenBurnPubkeys =
    sharedForbiddenPubkeys instanceof Set
      ? sharedForbiddenPubkeys
      : new Set(
          [
            env.SIRIUS_BRIDGE_PUBLIC_KEY,
            env.SIRIUS_HOT_FLOAT_PUBLIC_KEY,
            env.SIRIUS_COLD_ISSUER_PUBLIC_KEY,
            ...parseList(env.SIRIUS_FORBIDDEN_BURN_PUBKEYS),
          ]
            .map((k) => String(k || '').trim().toUpperCase())
            .filter((k) => /^[0-9A-F]{64}$/.test(k))
        );
  const forbiddenBurnAddrs =
    sharedForbiddenPubkeys instanceof Set
      ? []
      : Array.from(
          new Set(
            [
              env.SIRIUS_BRIDGE_ADDRESS,
              env.SIRIUS_HOT_FLOAT_ADDRESS,
              env.SIRIUS_COLD_ISSUER_ADDRESS,
              ...parseList(env.SIRIUS_INVENTORY_ADDRESSES),
            ]
              .map((a) => String(a || '').replace(/[- ]/g, '').trim().toUpperCase())
              .filter((a) => /^[VX][A-Z2-7]{39}$/.test(a))
          )
        );

  let anyReachable = false;
  let all404 = true;

  for (const rawBase of siriusUrls) {
    const base = rawBase.replace(/\/$/, '');
    try {
      const res = await fetchFn(`${base}/transactions/confirmed/${cleanHash}`, { method: 'GET' });
      if (res.status === 404) {
        anyReachable = true;
        continue;
      }
      if (!res.ok) continue;
      anyReachable = true;
      all404 = false;

      const wrap = await res.json();
      const tx = wrap?.transaction;
      const meta = wrap?.meta || {};
      if (!tx || Number(tx.type) !== 16724) return { valid: false, reason: 'NOT_TRANSFER_TX' };
      if (meta.aggregateHash) return { valid: false, reason: 'AGGREGATE_INNER_TX' };
      if (meta.hash && String(meta.hash).toUpperCase() !== cleanHash) return { valid: false, reason: 'META_HASH_MISMATCH' };

      // Hunt #11 H-6: Enforce Sirius network byte when tx.version is present
      if (tx.version !== undefined && tx.version !== null) {
        const txNetByte = (Number(tx.version) >>> 24) & 0xff;
        if (!Number.isFinite(Number(tx.version)) || txNetByte !== expectedNetByte) {
          return { valid: false, reason: `WRONG_SIRIUS_NETWORK_BYTE (${txNetByte} != ${expectedNetByte})` };
        }
      }

      // Hunt #11 H-6: Reject forbidden self-transfers / hot-float / cold-issuer burns!
      const signerPub = String(tx.signer || '').trim().toUpperCase();
      if (signerPub) {
        if (forbiddenBurnPubkeys.has(signerPub)) {
          return { valid: false, reason: `FORBIDDEN_BURN_SENDER (${signerPub.slice(0, 12)}...)` };
        }
        // Also cross-check /account/<forbiddenAddr> publicKey if configured (best-effort without failing when unmocked)
        for (const fAddr of forbiddenBurnAddrs) {
          try {
            const aRes = await fetchFn(`${base}/account/${fAddr}`, { method: 'GET' });
            if (aRes && aRes.ok) {
              const aJson = await aRes.json().catch(() => null);
              const fPub = String(aJson?.account?.publicKey || '').trim().toUpperCase();
              if (/^[0-9A-F]{64}$/.test(fPub)) {
                forbiddenBurnPubkeys.add(fPub);
                if (fPub === signerPub) {
                  return { valid: false, reason: `FORBIDDEN_BURN_SENDER (${fAddr})` };
                }
              }
            }
          } catch (_) {}
        }
      }

      const recipPlain = encodedHexToSiriusPlain(tx.recipient);
      if (bridgeAddr && recipPlain !== bridgeAddr) {
        return { valid: false, reason: `RECIPIENT_MISMATCH (${recipPlain} != ${bridgeAddr})` };
      }

      const mosaics = Array.isArray(tx.mosaics) ? tx.mosaics : [];
      if (mosaics.length !== 1) return { valid: false, reason: `INVALID_MOSAIC_COUNT (${mosaics.length})` };

      const rawId = mosaics[0].id;
      const mosaicHex =
        typeof rawId === 'string'
          ? rawId.replace(/^0x/i, '').toUpperCase().padStart(16, '0')
          : u64PairToBigInt(rawId).toString(16).toUpperCase().padStart(16, '0');
      const burnedWei = u64PairToBigInt(mosaics[0].amount) * BSC_TO_SIRIUS_SCALE;

      const tokenLower = String(token || '').toLowerCase();
      const expectedMosaic = tokenLower === ZERO_ADDR ? bnbMosaic : (tokenLower === usdtBsc ? usdtMosaic : '');
      // Hunt #11 M-4 / H-6: Fail CLOSED if BSC token is unknown or Sirius mosaic ID is unconfigured!
      if (!expectedMosaic) {
        return { valid: false, reason: `UNKNOWN_BSC_TOKEN_OR_UNCONFIGURED_MOSAIC (${tokenLower})` };
      }
      if (mosaicHex !== expectedMosaic) {
        return { valid: false, reason: `TOKEN_MOSAIC_MISMATCH (${mosaicHex} != ${expectedMosaic})` };
      }
      if (burnedWei !== BigInt(amountWei)) {
        return { valid: false, reason: `AMOUNT_MISMATCH (sirius=${burnedWei} != bsc=${amountWei})` };
      }

      const msg = tx.message || {};
      const msgText = Number(msg.type) === 0 ? hexToUtf8(msg.payload) : '';
      const memoMatch = msgText.match(/^BSC:(0x[0-9a-fA-F]{40})$/);
      if (!memoMatch || memoMatch[1].toLowerCase() !== String(recipient || '').toLowerCase()) {
        return { valid: false, reason: `MEMO_RECIPIENT_MISMATCH (${msgText || 'empty'} != ${recipient})` };
      }

      return { valid: true, reason: 'MATCHED_ON_SIRIUS' };
    } catch (_) {}
  }

  if (!anyReachable) return { valid: null, reason: 'SIRIUS_NODES_UNREACHABLE' };
  if (all404) return { valid: false, reason: 'NOT_FOUND_ON_SIRIUS' };
  return { valid: null, reason: 'SIRIUS_INCONCLUSIVE' };
}

function encodeAddressCall(selector, address) {
  const clean = String(address || '').replace(/^0x/i, '').toLowerCase().padStart(64, '0');
  return `${selector}${clean}`;
}

function parseNonNegBigInt(raw) {
  const s = String(raw ?? '0').trim();
  if (!/^\d+$/.test(s)) return 0n;
  return BigInt(s);
}

// Hunt #11 H-6: Never treat HTTP 404 on /mosaic/<id> as 0 supply!
// - allow404=false (for /mosaic/<id>): HTTP 404 is treated as an error and fails over across siriusUrls.
// - allow404=true  (for /account/<addr>): tries remaining siriusUrls on 404 and only returns null if all reachable nodes returned 404.
async function fetchSiriusJson(siriusUrls, path, fetchFn = fetch, { allow404 = false } = {}) {
  let lastErr = null;
  let saw404 = false;
  for (const rawBase of siriusUrls) {
    const base = rawBase.replace(/\/$/, '');
    try {
      const res = await fetchFn(`${base}${path}`, { method: 'GET' });
      if (res.status === 404) {
        if (!allow404) {
          throw new Error(`HTTP 404 on ${path} from ${base}`);
        }
        saw404 = true;
        continue;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (err) {
      lastErr = err;
    }
  }
  if (allow404 && saw404 && !lastErr) {
    return null;
  }
  throw lastErr || new Error(`All Sirius RPC URLs failed for ${path}`);
}

/**
 * 1:1 Proof-of-Reserves solvency check (BSC Vault net backing vs Sirius circulating supply).
 * - On Mainnet: faucet exclusions are strictly IGNORED (always 0) and any deficit alerts Telegram.
 * - On Testnet: shadow solvency mode exercises the exact same deficit logic while subtracting
 *   documented faucet-minted Testnet baseline amounts (SHADOW_SOLVENCY_EXCLUDE_*_ATOMIC).
 */
export async function checkReserveSolvency(env, fetchFn = fetch) {
  const network = env.SIRIUS_NETWORK || 'testnet2';
  const isMainnet = String(network).toLowerCase() === 'mainnet';
  const rpcUrls = parseList(env.BSC_RPC_URLS);
  const siriusUrls = parseList(env.SIRIUS_RPC_URLS);
  const vaultAddr = String(env.BSC_VAULT_ADDRESS || '').trim();
  const usdtBsc = String(env.BSC_USDT_ADDRESS || '').trim();
  const bnbMosaic = String(env.SIRIUS_BNB_MOSAIC_ID || '').trim().toUpperCase();
  const usdtMosaic = String(env.SIRIUS_USDT_MOSAIC_ID || '').trim().toUpperCase();

  if (rpcUrls.length === 0 || siriusUrls.length === 0 || !vaultAddr) {
    return { ok: false, skipped: true, reason: 'MISSING_RPC_OR_VAULT' };
  }
  if (isMainnet) {
    await assertMainnetBscChainId(rpcUrls, fetchFn);
  }

  const inventoryAddrs = Array.from(
    new Set(
      [
        env.SIRIUS_BRIDGE_ADDRESS,
        env.SIRIUS_HOT_FLOAT_ADDRESS,
        env.SIRIUS_COLD_ISSUER_ADDRESS,
        ...parseList(env.SIRIUS_INVENTORY_ADDRESSES),
      ]
        .map((a) => String(a || '').replace(/[- ]/g, '').trim().toUpperCase())
        .filter((a) => /^[VX][A-Z2-7]{39}$/.test(a))
    )
  );

  // Fetch Sirius bridge-held inventory balances once across all configured bridge addresses
  const heldByMosaic = new Map();
  for (const addr of inventoryAddrs) {
    const acctWrap = await fetchSiriusJson(siriusUrls, `/account/${addr}`, fetchFn, { allow404: true });
    const mosaics = acctWrap?.account?.mosaics || [];
    for (const m of mosaics) {
      const rawId = m.id;
      const mHex =
        typeof rawId === 'string'
          ? rawId.replace(/^0x/i, '').toUpperCase().padStart(16, '0')
          : u64PairToBigInt(rawId).toString(16).toUpperCase().padStart(16, '0');
      heldByMosaic.set(mHex, (heldByMosaic.get(mHex) || 0n) + u64PairToBigInt(m.amount));
    }
  }

  const assetsToCheck = [];
  if (bnbMosaic) {
    assetsToCheck.push({
      symbol: 'BNB',
      isNative: true,
      bscToken: ZERO_ADDR,
      siriusMosaicId: bnbMosaic,
      // On Mainnet, NEVER allow faucet exclusions to mask a reserve deficit
      excludedFaucetAtomic: isMainnet ? 0n : parseNonNegBigInt(env.SHADOW_SOLVENCY_EXCLUDE_BNB_ATOMIC),
    });
  }
  if (usdtMosaic && usdtBsc) {
    assetsToCheck.push({
      symbol: 'USDT',
      isNative: false,
      bscToken: usdtBsc,
      siriusMosaicId: usdtMosaic,
      excludedFaucetAtomic: isMainnet ? 0n : parseNonNegBigInt(env.SHADOW_SOLVENCY_EXCLUDE_USDT_ATOMIC),
    });
  }

  const assets = {};
  const deficits = [];

  for (const asset of assetsToCheck) {
    // 1. Net BSC Vault backing (gross balance minus accrued protocol fees)
    let grossWei = 0n;
    if (asset.isNative) {
      const balHex = await bscRpcCall(rpcUrls, 'eth_getBalance', [vaultAddr, 'latest'], fetchFn);
      grossWei = BigInt(balHex || '0x0');
    } else {
      const balHex = await bscRpcCall(
        rpcUrls,
        'eth_call',
        [{ to: asset.bscToken, data: encodeAddressCall(SELECTORS.ERC20_BALANCE_OF, vaultAddr) }, 'latest'],
        fetchFn
      );
      grossWei = BigInt(balHex && balHex !== '0x' ? balHex : '0x0');
    }
    const feeHex = await bscRpcCall(
      rpcUrls,
      'eth_call',
      [{ to: vaultAddr, data: encodeAddressCall(SELECTORS.ACCRUED_FEES, asset.bscToken) }, 'latest'],
      fetchFn
    );
    const accruedFeesWei = BigInt(feeHex && feeHex !== '0x' ? feeHex : '0x0');
    const netBackingWei = grossWei > accruedFeesWei ? grossWei - accruedFeesWei : 0n;
    const bscReserveAtomic = netBackingWei / BSC_TO_SIRIUS_SCALE;

    // 2. Sirius circulating wrapped supply (totalSupply - bridge inventory) — FAIL CLOSED if supply is missing!
    const mosaicWrap = await fetchSiriusJson(siriusUrls, `/mosaic/${asset.siriusMosaicId}`, fetchFn, { allow404: false });
    if (mosaicWrap?.mosaic?.supply === undefined || mosaicWrap?.mosaic?.supply === null) {
      throw new Error(`Missing mosaic supply payload for ${asset.symbol} (${asset.siriusMosaicId})`);
    }
    const totalSupplyAtomic = u64PairToBigInt(mosaicWrap.mosaic.supply);
    const heldAtomic = heldByMosaic.get(asset.siriusMosaicId) || 0n;
    const circulatingAtomic = totalSupplyAtomic > heldAtomic ? totalSupplyAtomic - heldAtomic : 0n;

    // 3. Compare effective liability (circulating - testnet faucet exclusion) against BSC backing
    const effectiveLiabilityAtomic =
      circulatingAtomic > asset.excludedFaucetAtomic ? circulatingAtomic - asset.excludedFaucetAtomic : 0n;
    const deficitAtomic =
      effectiveLiabilityAtomic > bscReserveAtomic ? effectiveLiabilityAtomic - bscReserveAtomic : 0n;
    const solvent = deficitAtomic === 0n;

    assets[asset.symbol] = {
      bscReserveAtomic: bscReserveAtomic.toString(),
      totalSupplyAtomic: totalSupplyAtomic.toString(),
      heldInventoryAtomic: heldAtomic.toString(),
      circulatingAtomic: circulatingAtomic.toString(),
      excludedFaucetAtomic: asset.excludedFaucetAtomic.toString(),
      effectiveLiabilityAtomic: effectiveLiabilityAtomic.toString(),
      deficitAtomic: deficitAtomic.toString(),
      solvent,
    };

    if (!solvent) {
      deficits.push({ symbol: asset.symbol, ...assets[asset.symbol] });
    }
  }

  return {
    ok: true,
    mode: isMainnet ? 'mainnet_enforced' : 'testnet_shadow',
    solvent: deficits.length === 0,
    deficits,
    assets,
  };
}

export async function runWatchtowerCycle(env, fetchFn = fetch) {
  const network = env.SIRIUS_NETWORK || 'testnet2';
  const isMainnet = String(network).toLowerCase() === 'mainnet';
  const alertOnReserveDeficit = String(env.ALERT_ON_RESERVE_DEFICIT || '').trim().toLowerCase() === 'true';
  const shadowSolvencyEnabled = String(env.SHADOW_SOLVENCY_ENABLED || '').trim().toLowerCase() === 'true';
  const alertOnShadowDeficit = String(env.ALERT_ON_SHADOW_DEFICIT || '').trim().toLowerCase() === 'true';

  // Mainnet Guard: refuse to run silently if reserve-deficit alerting is disabled on Mainnet!
  if (isMainnet && !alertOnReserveDeficit) {
    const title = 'CRITICAL: WATCHTOWER MISCONFIGURED — ALERT_ON_RESERVE_DEFICIT IS OFF ON MAINNET';
    const body =
      `SIRIUS_NETWORK=mainnet requires ALERT_ON_RESERVE_DEFICIT="true" (got "${env.ALERT_ON_RESERVE_DEFICIT ?? ''}").\n` +
      `Refusing to suppress reserve-deficit checks and skipping dead-man's-switch heartbeat until fixed!`;
    await sendTelegramAlert(env, title, body, fetchFn);
    return {
      ok: false,
      error: 'MAINNET_ALERT_ON_RESERVE_DEFICIT_REQUIRED',
      network,
      alertsCount: 1,
      alerts: [{ type: 'misconfig_reserve_alert_disabled', title, body }],
      heartbeatOk: false,
    };
  }

  // Hunt #12 L-3: Fail closed if critical BSC or Sirius bridge / mosaic bindings are missing!
  const missingBindings = [];
  if (parseList(env.BSC_RPC_URLS).length === 0) {
    missingBindings.push('BSC_RPC_URLS');
  }
  if (parseList(env.SIRIUS_RPC_URLS).length === 0) {
    missingBindings.push('SIRIUS_RPC_URLS');
  }
  if (!String(env.BSC_VAULT_ADDRESS || '').trim()) {
    missingBindings.push('BSC_VAULT_ADDRESS');
  }
  if (!String(env.SIRIUS_BRIDGE_ADDRESS || '').replace(/[- ]/g, '').trim()) {
    missingBindings.push('SIRIUS_BRIDGE_ADDRESS');
  }
  if (!String(env.SIRIUS_BNB_MOSAIC_ID || '').replace(/^0x/i, '').trim()) {
    missingBindings.push('SIRIUS_BNB_MOSAIC_ID');
  }
  if (String(env.BSC_USDT_ADDRESS || '').trim() && !String(env.SIRIUS_USDT_MOSAIC_ID || '').replace(/^0x/i, '').trim()) {
    missingBindings.push('SIRIUS_USDT_MOSAIC_ID');
  }
  if (missingBindings.length > 0) {
    const title = `CRITICAL: WATCHTOWER MISSING REQUIRED CONFIG (${network})`;
    const body =
      `Missing required watchtower binding(s): ${missingBindings.join(', ')}.\n` +
      `Refusing to run weakened verification and suppressing dead-man's-switch heartbeat until configured!`;
    await sendTelegramAlert(env, title, body, fetchFn);
    return {
      ok: false,
      error: 'WATCHTOWER_CONFIG_INCOMPLETE',
      missingBindings,
      network,
      alertsCount: 1,
      alerts: [{ type: 'misconfig_missing_bindings', missingBindings, title, body }],
      heartbeatOk: false,
    };
  }

  const rpcUrls = parseList(env.BSC_RPC_URLS);
  const vaultAddr = String(env.BSC_VAULT_ADDRESS || '').trim();
  const timelockAddr = String(env.BSC_TIMELOCK_ADDRESS || '').trim();
  const kv = env.WATCHTOWER_KV || null;

  // 1. Check ThinkPad API liveness
  const health = await checkApiHealth(env, fetchFn);

  const alerts = [];
  let telegramDeliveryFailed = false;
  const cycleAlertKeys = new Set();
  const trackTelegram = async (title, body, dedupeKey = '') => {
    const cleanKey = String(dedupeKey || '').trim();
    if (cleanKey) {
      if (cycleAlertKeys.has(cleanKey)) return { sent: false, deduped: true };
      cycleAlertKeys.add(cleanKey);
      if (kv && typeof kv.get === 'function') {
        try {
          const already = await kv.get(`alerted:${network}:${cleanKey}`);
          if (already) return { sent: false, deduped: true };
        } catch (_) {}
      }
    }
    try {
      const r = await sendTelegramAlert(env, title, body, fetchFn);
      const hasTgCfg = Boolean(String(env.BRIDGE_TELEGRAM_BOT_TOKEN || '').trim() && String(env.BRIDGE_TELEGRAM_CHAT_ID || '').trim());
      if (hasTgCfg && (!r || !r.sent)) {
        telegramDeliveryFailed = true;
      } else if (r && r.sent && cleanKey && kv && typeof kv.put === 'function') {
        try {
          const isCritical = String(title || '').toUpperCase().includes('CRITICAL');
          await kv.put(`alerted:${network}:${cleanKey}`, '1', { expirationTtl: isCritical ? 3600 : 43200 });
        } catch (_) {}
      }
      return r;
    } catch (_) {
      telegramDeliveryFailed = true;
      return { sent: false };
    }
  };
  let latestBlock = null;
  let checkedWithdrawals = 0;
  let scanOk = true;

  // 2. Scan recent BSC Vault & Timelock events (persisted KV cursor + gap alert; fallback 4,800 blocks)
  if (rpcUrls.length > 0 && vaultAddr) {
    try {
    if (isMainnet) {
      await assertMainnetBscChainId(rpcUrls, fetchFn);
    }
    const latestHex = await bscRpcCall(rpcUrls, 'eth_blockNumber', [], fetchFn);
    latestBlock = Number(BigInt(latestHex));
    const cursorKey = `last_verified_block:${network}:${vaultAddr.toLowerCase()}`;
    let storedLastBlock = null;
    if (kv && typeof kv.get === 'function') {
      try {
        const raw = await kv.get(cursorKey);
        if (raw !== null && raw !== undefined && /^\d+$/.test(String(raw).trim())) {
          storedLastBlock = Number(raw);
        }
      } catch (_) {}
    }

    let fromBlock = Math.max(0, latestBlock - LOOKBACK_BLOCKS);
    if (storedLastBlock !== null) {
      if (storedLastBlock >= latestBlock) {
        // Hunt #11 M-4: Equal or ahead stored cursor must be a no-op (NEVER fall back to re-scanning LOOKBACK_BLOCKS!)
        fromBlock = latestBlock + 1;
      } else {
        const missedBlocks = latestBlock - storedLastBlock;
        if (missedBlocks > LOOKBACK_BLOCKS) {
          const title = `WARNING: WATCHTOWER SCAN GAP DETECTED (${network})`;
          const body =
            `Watchtower missed ${missedBlocks} BSC blocks (lastVerifiedBlock=${storedLastBlock}, latestBlock=${latestBlock}, lookback=${LOOKBACK_BLOCKS}).\n` +
            `Older blocks beyond lookback may not have been scanned automatically — inspect BscScan manually!`;
          alerts.push({ type: 'scan_gap', missedBlocks, storedLastBlock, latestBlock, title, body });
          await trackTelegram(title, body);
          fromBlock = Math.max(0, latestBlock - LOOKBACK_BLOCKS);
        } else {
          fromBlock = Math.max(0, storedLastBlock + 1);
        }
      }
    }

    const govTopics = [
      TOPICS.PAUSED,
      TOPICS.VALIDATOR_SET_UPDATED,
      TOPICS.TOKEN_CONFIGURED,
      TOPICS.EMERGENCY_CAPS_LOWERED,
      TOPICS.EMERGENCY_TOKEN_DISABLED,
      TOPICS.EMERGENCY_VALIDATOR_REMOVED,
    ].filter((t) => t !== '0x' + '0'.repeat(64));

    const tlTopics = [TOPICS.CALL_SCHEDULED, TOPICS.CALL_EXECUTED];
    const vaultAllTopics = [TOPICS.WITHDRAWN, ...govTopics];
    const govTopicsSet = new Set(govTopics);
    let firstUnverifiedBlock = null;
    // Resolve forbidden burn sender pubkeys at most once per cycle (prevents Workers 50-subrequest exhaustion!)
    let cycleForbiddenPubkeys = null;
    let cycleForbiddenFailed = false;
    const ensureCycleForbiddenPubkeys = async () => {
      if (cycleForbiddenPubkeys) return cycleForbiddenPubkeys;
      if (cycleForbiddenFailed) return null;
      cycleForbiddenPubkeys = new Set(
        [
          env.SIRIUS_BRIDGE_PUBLIC_KEY,
          env.SIRIUS_HOT_FLOAT_PUBLIC_KEY,
          env.SIRIUS_COLD_ISSUER_PUBLIC_KEY,
          ...parseList(env.SIRIUS_FORBIDDEN_BURN_PUBKEYS),
        ]
          .map((k) => String(k || '').trim().toUpperCase())
          .filter((k) => /^[0-9A-F]{64}$/.test(k))
      );
      const siriusUrls = parseList(env.SIRIUS_RPC_URLS);
      const fAddrs = Array.from(
        new Set(
          [
            env.SIRIUS_BRIDGE_ADDRESS,
            env.SIRIUS_HOT_FLOAT_ADDRESS,
            env.SIRIUS_COLD_ISSUER_ADDRESS,
            ...parseList(env.SIRIUS_INVENTORY_ADDRESSES),
          ]
            .map((a) => String(a || '').replace(/[- ]/g, '').trim().toUpperCase())
            .filter((a) => /^[VX][A-Z2-7]{39}$/.test(a))
        )
      );
      let allResolved = true;
      if (siriusUrls.length > 0 && fAddrs.length > 0) {
        for (const fAddr of fAddrs) {
          try {
            // Hunt #15 L-3: Fail over across ALL configured SIRIUS_RPC_URLS when resolving forbidden burn pubkeys
            const aJson = await fetchSiriusJson(siriusUrls, `/account/${fAddr}`, fetchFn, { allow404: true });
            const fPub = String(aJson?.account?.publicKey || '').trim().toUpperCase();
            if (/^[0-9A-F]{64}$/.test(fPub)) cycleForbiddenPubkeys.add(fPub);
          } catch (_) {
            allResolved = false;
            break;
          }
        }
      }
      const resSet = cycleForbiddenPubkeys;
      if (!allResolved) {
        // rc-8 (Hunt #16 I-1 + cold audit): Fail closed (inconclusive) AND memoize failure for the rest of
        // this tick so repeated Withdrawn events cannot exhaust Cloudflare Workers' 50-subrequest limit!
        cycleForbiddenPubkeys = null;
        cycleForbiddenFailed = true;
        return null;
      }
      return resSet;
    };

    for (let start = fromBlock; start <= latestBlock; start += CHUNK_SIZE) {
      const end = Math.min(latestBlock, start + CHUNK_SIZE - 1);
      const fromHex = `0x${start.toString(16)}`;
      const toHex = `0x${end.toString(16)}`;

      // 2a+2b. Single merged eth_getLogs call per chunk for BOTH Vault Withdrawn + governance events (cuts subrequests by 33%!)
      const vaultLogs = await bscRpcCall(
        rpcUrls,
        'eth_getLogs',
        [{ address: vaultAddr, fromBlock: fromHex, toBlock: toHex, topics: [vaultAllTopics] }],
        fetchFn
      );
      for (const log of vaultLogs || []) {
        const t0 = String(log.topics?.[0] || '').toLowerCase();
        if (t0 === TOPICS.WITHDRAWN) {
          checkedWithdrawals += 1;
          const logBlock = log.blockNumber !== undefined ? Number(BigInt(log.blockNumber)) : start;
          const siriusTxHash = String(log.topics?.[1] || '').replace(/^0x/i, '').toUpperCase();
          const token = topicToAddress(log.topics?.[2]);
          const recipient = topicToAddress(log.topics?.[3]);
          const amountWei = readUint256Word(log.data, 0).toString();
          const forbiddenSet = await ensureCycleForbiddenPubkeys();
          const verdict =
            forbiddenSet === null
              ? { valid: null, reason: 'FORBIDDEN_BURN_PUBKEY_RESOLUTION_FAILED' }
              : await verifySiriusBurnMatchesWithdrawn(
                  env,
                  { siriusTxHash, token, recipient, amountWei },
                  fetchFn,
                  forbiddenSet
                );
          if (verdict.valid === false) {
            const title = `CRITICAL: UNMATCHED BSC WITHDRAWAL (${network})`;
            const body =
              `BSC Vault released funds without a matching Sirius burn!\n` +
              `BSC Tx: ${log.transactionHash}\n` +
              `Sirius Tx: ${siriusTxHash}\n` +
              `Recipient: ${recipient}\n` +
              `AmountWei: ${amountWei}\n` +
              `Reason: ${verdict.reason}\n` +
              `ACTION: Pause the Vault immediately via /guardian-pause.html!`;
            alerts.push({ type: 'unmatched_withdrawal', title, body });
            await trackTelegram(title, body, `unmatched:${log.transactionHash}:${siriusTxHash}`);
          } else if (verdict.valid !== true) {
            if (Number.isFinite(logBlock) && (firstUnverifiedBlock === null || logBlock < firstUnverifiedBlock)) {
              firstUnverifiedBlock = logBlock;
            }
            const title = `WARNING: UNVERIFIABLE BSC WITHDRAWAL — DO NOT ASSUME SAFE (${network})`;
            const body =
              `BSC Vault released funds, but Watchtower could NOT verify the matching Sirius burn!\n` +
              `BSC Tx: ${log.transactionHash}\n` +
              `Sirius Tx: ${siriusTxHash}\n` +
              `Recipient: ${recipient}\n` +
              `AmountWei: ${amountWei}\n` +
              `Reason: ${verdict.reason || 'SIRIUS_INCONCLUSIVE'}\n` +
              `ACTION: Verify manually on Sirius Explorer immediately; pause Vault if unauthorized!`;
            alerts.push({ type: 'unverifiable_withdrawal', reason: verdict.reason, title, body });
            await trackTelegram(title, body, `unverifiable:${log.transactionHash}:${siriusTxHash}`);
          }
        } else if (govTopicsSet.has(t0)) {
          const evName = TOPIC_NAMES[t0] || 'GovernanceEvent';
          const title = `BRIDGE VAULT ${evName} (${network})`;
          const body = `Vault=${vaultAddr}\nEvent=${evName}\nTx=${log.transactionHash}`;
          alerts.push({ type: 'vault_gov', event: evName, title, body });
          await trackTelegram(title, body, `vault_gov:${evName}:${log.transactionHash}:${log.logIndex ?? ''}`);
        }
      }

      // 2c. Timelock CallScheduled / CallExecuted logs
      if (timelockAddr) {
        const tlLogs = await bscRpcCall(
          rpcUrls,
          'eth_getLogs',
          [{ address: timelockAddr, fromBlock: fromHex, toBlock: toHex, topics: [tlTopics] }],
          fetchFn
        );
        for (const log of tlLogs || []) {
          const evName = log.topics?.[0] === TOPICS.CALL_SCHEDULED ? 'CallScheduled' : 'CallExecuted';
          const title = `BRIDGE TIMELOCK ${evName} (${network})`;
          const body = `Timelock=${timelockAddr}\nTx=${log.transactionHash}\nOperationId=${log.topics?.[1] || ''}`;
          alerts.push({ type: 'timelock_gov', title, body });
          await trackTelegram(title, body, `tl_gov:${evName}:${log.transactionHash}:${log.logIndex ?? log.topics?.[1] ?? ''}`);
        }
      }
    }

    // Hunt #6 M-2 + Hunt #11 M-4: Do NOT advance KV cursor past an unverified withdrawal block!
    const nextCursorBlock =
      firstUnverifiedBlock !== null
        ? Math.max(0, firstUnverifiedBlock - 1)
        : (storedLastBlock !== null ? Math.max(storedLastBlock, latestBlock) : latestBlock);
    if (kv && typeof kv.put === 'function' && Number.isFinite(nextCursorBlock) && nextCursorBlock >= 0) {
      try {
        await kv.put(cursorKey, String(nextCursorBlock));
      } catch (_) {}
    }
    } catch (scanErr) {
      // Hunt #12 / Hunt #13 Info: Never crash silently on BSC RPC outage — alert Telegram and suppress heartbeat!
      // Pass a KV dedupeKey so repeated CRITICAL scan errors (e.g. public RPC HTTP 429) alert at most once/hour
      // instead of spamming every 10-minute cron tick, while still suppressing the dead-man's-switch heartbeat.
      scanOk = false;
      const errSlug = String(scanErr?.message || 'unknown').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 32) || 'unknown';
      const title = `CRITICAL: WATCHTOWER BSC RPC SCAN FAILED (${network})`;
      const body = `Watchtower could not scan BSC Vault/Timelock logs on ${network}: ${scanErr.message}`;
      alerts.push({ type: 'bsc_scan_error', title, body });
      await trackTelegram(title, body, `bsc_scan_error:${errSlug}`);
    }
  }

  // 3. Proof-of-Reserves Solvency Check (enforced on Mainnet; shadow-tested on Testnet soak)
  let solvency = null;
  if (isMainnet || alertOnReserveDeficit || shadowSolvencyEnabled) {
    try {
      solvency = await checkReserveSolvency(env, fetchFn);
      if (solvency.ok && !solvency.solvent) {
        const shouldAlert = isMainnet || alertOnReserveDeficit || alertOnShadowDeficit;
        const summary = solvency.deficits
          .map(
            (d) =>
              `${d.symbol}: bscReserve=${d.bscReserveAtomic}, effectiveLiability=${d.effectiveLiabilityAtomic}, ` +
              `deficit=${d.deficitAtomic} (circulating=${d.circulatingAtomic}, excludedFaucet=${d.excludedFaucetAtomic})`
          )
          .join('\n');
        const title = isMainnet
          ? `CRITICAL: RESERVE DEFICIT DETECTED (${network})`
          : `SHADOW SOLVENCY DEFICIT (${network})`;
        const body =
          `BSC Vault backing is below Sirius wrapped circulating liability!\n${summary}\n` +
          (isMainnet ? 'ACTION: Pause the Vault immediately via /guardian-pause.html!' : '(Testnet shadow check)');
        if (shouldAlert) {
          alerts.push({ type: isMainnet ? 'reserve_deficit' : 'shadow_reserve_deficit', title, body });
          await trackTelegram(title, body);
        }
      }
    } catch (err) {
      solvency = { ok: false, error: err.message };
      const title = `CRITICAL: RESERVE SOLVENCY CHECK FAILED (${network})`;
      const body = `Could not complete 1:1 reserve check on ${network}: ${err.message}`;
      alerts.push({ type: 'reserve_check_error', title, body });
      await trackTelegram(title, body);
    }
  }

  // 4. Hunt #11 M-4: Ping healthchecks.io dead-man's-switch ONLY when API health, solvency check (if enabled),
  // and Telegram alert delivery all succeeded without error!
  let heartbeatOk = false;
  const hbUrl = String(env.WATCHTOWER_HEARTBEAT_URL || '').trim();
  const solvencyCheckClean = solvency === null || solvency.ok === true;
  const healthCheckClean = !health || health.ok === true;
  if (hbUrl && scanOk && solvencyCheckClean && healthCheckClean && !telegramDeliveryFailed) {
    try {
      const hbRes = await fetchFn(hbUrl, { method: 'GET' });
      heartbeatOk = hbRes.ok;
    } catch (_) {}
  }

  return {
    ok: true,
    network,
    health,
    latestBlock,
    checkedWithdrawals,
    solvency,
    alertsCount: alerts.length,
    alerts,
    heartbeatOk,
  };
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runWatchtowerCycle(env));
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/health' || url.pathname === '/') {
      return new Response(
        JSON.stringify({
          ok: true,
          service: 'sirius-external-watchtower',
          network: env.SIRIUS_NETWORK || 'testnet2',
          zeroKeys: true,
        }),
        { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } }
      );
    }
    return new Response('Not Found', { status: 404 });
  },
};
