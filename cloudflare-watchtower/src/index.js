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

const LOOKBACK_BLOCKS = 4800; // Initial bootstrap lookback when KV has no prior cursor
const MAX_BLOCKS_PER_CYCLE = 4000; // rc-13 (Astra M-03): Bounded forward catch-up per tick (never skip historical blocks!)
const MAX_INITIAL_SEED_LAG_BLOCKS = 500_000; // rc-15 (Hunt #26 L-26-3): Refuse implausibly stale fresh Mainnet deploy-block seeds (~17d on BSC)
const REORG_OVERLAP_BLOCKS = 12; // Overlap window to catch shallow BSC reorgs without losing history
const CHUNK_SIZE = 1000; // Supported by publicnode & thirdweb (cuts eth_getLogs burst volume by 50%)
const BSC_TO_SIRIUS_SCALE = 1_000_000_000_000n; // 1e12 (18 dec -> 6 dec)
const ZERO_ADDR = '0x0000000000000000000000000000000000000000';
const CANONICAL_BSC_MAINNET_USDT = '0x55d398326f99059ff775485246999027b3197955';

// rc-15 (Hunt #26 L-26-1): Per-KV-binding in-isolate alert cooldown fallback so a dead KV store
// cannot bypass alert deduplication and spam Telegram every 10-minute cron tick!
const isolateKvCooldowns = new WeakMap();

function parseList(raw) {
  return String(raw || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function dedupeDistinctHostUrls(urls) {
  // rc-14 (Astra RC13-L-01): Normalize on URL.hostname (NOT URL.host, which includes :port)
  // so two URLs on the same host with different ports never count as independent endpoints!
  const seenHostnames = new Set();
  const out = [];
  for (const raw of urls) {
    try {
      const u = new URL(raw);
      const hostname = u.hostname.toLowerCase().replace(/\.$/, '');
      if (!hostname || seenHostnames.has(hostname)) continue;
      seenHostnames.add(hostname);
      out.push(raw);
    } catch (_) {}
  }
  return out;
}

function parseStrictHexQuantity(raw, label) {
  const s = String(raw ?? '').trim();
  if (!/^0x[0-9a-fA-F]+$/.test(s)) {
    throw new Error(`MALFORMED_HEX_QUANTITY (${label}): got "${s}"`);
  }
  return BigInt(s);
}

function parseStrictAbiUint256(raw, label) {
  const s = String(raw ?? '').trim();
  // Reject empty '0x' or truncated/non-hex ABI responses (never silently coerce missing contract calls to 0n!)
  if (!/^0x[0-9a-fA-F]{64}$/.test(s)) {
    throw new Error(`MALFORMED_ABI_UINT256 (${label}): expected 32-byte hex word, got "${s}"`);
  }
  return BigInt(s);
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

async function bscRpcCallSingle(url, method, params, fetchFn = fetch) {
  const res = await fetchFn(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  if (json.error) throw new Error(json.error.message || 'RPC error');
  if (!Object.prototype.hasOwnProperty.call(json, 'result') || json.result === undefined || json.result === null) {
    throw new Error(`Missing JSON-RPC result for ${method}`);
  }
  return json.result;
}

async function bscRpcCall(rpcUrls, method, params, fetchFn = fetch) {
  const errors = [];
  for (const url of rpcUrls) {
    try {
      return await bscRpcCallSingle(url, method, params, fetchFn);
    } catch (err) {
      let host = url;
      try { host = new URL(url).host; } catch (_) {}
      errors.push(`${host}: ${err?.message || err}`);
    }
  }
  throw new Error(errors.length > 0 ? errors.join('; ') : `All BSC RPC URLs failed for ${method}`);
}

/**
 * rc-13 (Astra M-05) + rc-15 (Hunt #26 M-26-1): Independently verify eth_chainId on EVERY distinct-hostname
 * candidate BSC RPC endpoint before marking it eligible for any subsequent read/log failover.
 */
async function resolveVerifiedMainnetBscRpcUrls(rpcUrls, fetchFn = fetch) {
  const distinctUrls = dedupeDistinctHostUrls(rpcUrls);
  const verified = [];
  const mismatches = [];
  const errors = [];
  for (const url of distinctUrls) {
    let host = url;
    try { host = new URL(url).hostname.toLowerCase().replace(/\.$/, ''); } catch (_) {}
    try {
      const rawChainId = await bscRpcCallSingle(url, 'eth_chainId', [], fetchFn);
      const parsedChainId = Number(parseStrictHexQuantity(rawChainId, `eth_chainId@${host}`));
      if (parsedChainId !== 56) {
        mismatches.push(`${host}: got chainId ${parsedChainId} (${rawChainId}), expected 56 (0x38)`);
        continue;
      }
      verified.push(url);
    } catch (err) {
      errors.push(`${host}: ${err?.message || err}`);
    }
  }
  if (verified.length === 0) {
    const detail = [...mismatches, ...errors].join('; ');
    throw new Error(`BSC_CHAIN_ID_MISMATCH: zero BSC Mainnet (chainId 56) endpoints verified (${detail || 'no endpoints'})`);
  }
  return { verified, mismatches, errors };
}

/**
 * rc-15 (Hunt #26 M-26-1): On Mainnet, cross-check eth_getLogs across >=2 distinct chain-verified
 * BSC RPC endpoints (taking the union of logs and reporting divergence or degraded quorum) so a
 * single censoring or lagging primary BSC RPC can NEVER hide Withdrawn/Paused/Timelock logs!
 */
async function bscGetLogsCrossChecked(rpcUrls, filter, fetchFn = fetch, { crossCheck = false } = {}) {
  if (!crossCheck) {
    const logs = await bscRpcCall(rpcUrls, 'eth_getLogs', [filter], fetchFn);
    return { logs: Array.isArray(logs) ? logs : [], queriedCount: 1, respondingCount: 1, diverged: false, errors: [] };
  }
  const targets = rpcUrls.slice(0, 2);
  const settled = await Promise.allSettled(
    targets.map(async (url) => {
      const res = await bscRpcCallSingle(url, 'eth_getLogs', [filter], fetchFn);
      if (!Array.isArray(res)) throw new Error('eth_getLogs did not return an array');
      return { url, logs: res };
    })
  );
  const successes = [];
  const errors = [];
  for (let i = 0; i < settled.length; i++) {
    const item = settled[i];
    if (item.status === 'fulfilled') {
      successes.push(item.value);
    } else {
      let host = targets[i];
      try { host = new URL(targets[i]).hostname; } catch (_) {}
      errors.push(`${host}: ${item.reason?.message || item.reason}`);
    }
  }
  if (successes.length < 2 && rpcUrls.length > 2) {
    for (const url of rpcUrls.slice(2)) {
      if (successes.length >= 2) break;
      try {
        const res = await bscRpcCallSingle(url, 'eth_getLogs', [filter], fetchFn);
        if (!Array.isArray(res)) throw new Error('eth_getLogs did not return an array');
        successes.push({ url, logs: res });
      } catch (err) {
        let host = url;
        try { host = new URL(url).hostname; } catch (_) {}
        errors.push(`${host}: ${err?.message || err}`);
      }
    }
  }
  if (successes.length === 0) {
    throw new Error(errors.length > 0 ? errors.join('; ') : 'All BSC RPC URLs failed for eth_getLogs');
  }
  const logKeyOf = (l) =>
    [
      String(l?.transactionHash || '').toLowerCase(),
      String(l?.logIndex ?? '').toLowerCase(),
      String(l?.blockNumber ?? '').toLowerCase(),
      String(l?.topics?.[0] || '').toLowerCase(),
      String(l?.topics?.[1] || '').toLowerCase(),
      String(l?.data || '').toLowerCase(),
    ].join('|');

  const unionByKey = new Map();
  const keySets = [];
  for (const s of successes) {
    const set = new Set();
    for (const l of s.logs) {
      const k = logKeyOf(l);
      set.add(k);
      if (!unionByKey.has(k)) unionByKey.set(k, l);
    }
    keySets.push(set);
  }
  let diverged = false;
  if (keySets.length >= 2) {
    const totalKeys = unionByKey.size;
    for (const set of keySets) {
      if (set.size !== totalKeys) {
        diverged = true;
        break;
      }
    }
  }
  return {
    logs: Array.from(unionByKey.values()),
    queriedCount: targets.length,
    respondingCount: successes.length,
    diverged,
    errors,
  };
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
  sharedForbiddenPubkeys = null,
  sharedSiriusChainHeights = null
) {
  const cleanHash = String(siriusTxHash || '').replace(/^0x/i, '').trim().toUpperCase();
  if (!/^[0-9A-F]{64}$/.test(cleanHash)) {
    return { valid: false, reason: 'INVALID_SIRIUS_HASH' };
  }
  const isMainnet = String(env.SIRIUS_NETWORK || 'testnet2').trim().toLowerCase() === 'mainnet';
  const expectedNetByte = isMainnet ? 184 : 168;
  const siriusUrls = dedupeDistinctHostUrls(parseList(env.SIRIUS_RPC_URLS));
  const minSiriusAgreement = isMainnet ? 2 : Math.min(2, Math.max(1, siriusUrls.length));
  const minConfirmations = isMainnet ? 2n : 1n;
  const bridgeAddr = String(env.SIRIUS_BRIDGE_ADDRESS || '').replace(/[- ]/g, '').trim().toUpperCase();
  const bnbMosaic = String(env.SIRIUS_BNB_MOSAIC_ID || '').trim().toUpperCase();
  const usdtMosaic = String(env.SIRIUS_USDT_MOSAIC_ID || '').trim().toUpperCase();
  const usdtBsc = String(env.BSC_USDT_ADDRESS || '').trim().toLowerCase();

  if (siriusUrls.length < minSiriusAgreement) {
    return { valid: null, reason: `INSUFFICIENT_SIRIUS_RPC_URLS (${siriusUrls.length}/${minSiriusAgreement})` };
  }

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

  const chainHeightsMap = sharedSiriusChainHeights instanceof Map ? sharedSiriusChainHeights : new Map();

  let anyReachable = false;
  let all404 = true;
  let hardInvalidReasons = [];
  let incompleteReasons = [];
  const validFingerprints = new Map(); // fingerprint -> count of agreeing distinct-host Sirius RPCs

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
      const meta = wrap?.meta;
      if (!tx || typeof tx !== 'object' || !meta || typeof meta !== 'object') {
        incompleteReasons.push('MISSING_TX_OR_META');
        continue;
      }
      if (Number(tx.type) !== 16724) {
        hardInvalidReasons.push('NOT_TRANSFER_TX');
        continue;
      }
      if (meta.aggregateHash) {
        hardInvalidReasons.push('AGGREGATE_INNER_TX');
        continue;
      }

      // rc-13 (Astra M-04): Require ALL mandatory identity fields — NEVER skip missing hash, height, version, or signer!
      const metaHash = String(meta.hash || '').trim().toUpperCase();
      if (!/^[0-9A-F]{64}$/.test(metaHash)) {
        incompleteReasons.push('MISSING_META_HASH');
        continue;
      }
      if (metaHash !== cleanHash) {
        hardInvalidReasons.push('META_HASH_MISMATCH');
        continue;
      }

      if (meta.height === undefined || meta.height === null) {
        incompleteReasons.push('MISSING_META_HEIGHT');
        continue;
      }
      const txHeight = u64PairToBigInt(meta.height);
      if (txHeight <= 0n) {
        incompleteReasons.push('INVALID_META_HEIGHT');
        continue;
      }

      if (tx.version === undefined || tx.version === null || !Number.isFinite(Number(tx.version))) {
        incompleteReasons.push('MISSING_TX_VERSION');
        continue;
      }
      const txNetByte = (Number(tx.version) >>> 24) & 0xff;
      if (txNetByte !== expectedNetByte) {
        hardInvalidReasons.push(`WRONG_SIRIUS_NETWORK_BYTE (${txNetByte} != ${expectedNetByte})`);
        continue;
      }

      const signerPub = String(tx.signer || '').trim().toUpperCase();
      if (!/^[0-9A-F]{64}$/.test(signerPub)) {
        incompleteReasons.push('MISSING_TX_SIGNER');
        continue;
      }

      // Conservative confirmation floor check on Mainnet (or whenever chain height is available)
      if (minConfirmations > 1n) {
        let tipHeight = chainHeightsMap.get(base);
        if (tipHeight === undefined) {
          try {
            const hRes = await fetchFn(`${base}/chain/height`, { method: 'GET' });
            if (hRes && hRes.ok) {
              const hJson = await hRes.json();
              if (hJson && hJson.height !== undefined && hJson.height !== null) {
                tipHeight = u64PairToBigInt(hJson.height);
                chainHeightsMap.set(base, tipHeight);
              }
            }
          } catch (_) {}
        }
        if (tipHeight === undefined || tipHeight < txHeight) {
          incompleteReasons.push('UNVERIFIED_CHAIN_HEIGHT');
          continue;
        }
        const confirmations = tipHeight - txHeight + 1n;
        if (confirmations < minConfirmations) {
          incompleteReasons.push(`INSUFFICIENT_CONFIRMATIONS (${confirmations} < ${minConfirmations})`);
          continue;
        }
      }

      // Reject forbidden self-transfers / hot-float / cold-issuer burns!
      if (forbiddenBurnPubkeys.has(signerPub)) {
        hardInvalidReasons.push(`FORBIDDEN_BURN_SENDER (${signerPub.slice(0, 12)}...)`);
        continue;
      }
      let forbiddenCheckComplete = true;
      for (const fAddr of forbiddenBurnAddrs) {
        try {
          const aRes = await fetchFn(`${base}/account/${fAddr}`, { method: 'GET' });
          if (aRes && aRes.ok) {
            const aJson = await aRes.json().catch(() => null);
            const fPub = String(aJson?.account?.publicKey || '').trim().toUpperCase();
            if (/^[0-9A-F]{64}$/.test(fPub)) {
              forbiddenBurnPubkeys.add(fPub);
              if (fPub === signerPub) {
                hardInvalidReasons.push(`FORBIDDEN_BURN_SENDER (${fAddr})`);
                forbiddenCheckComplete = false;
                break;
              }
            }
          } else if (aRes && aRes.status !== 404) {
            incompleteReasons.push(`FORBIDDEN_ACCOUNT_LOOKUP_FAILED (${fAddr})`);
            forbiddenCheckComplete = false;
            break;
          }
        } catch (_) {
          incompleteReasons.push(`FORBIDDEN_ACCOUNT_LOOKUP_ERROR (${fAddr})`);
          forbiddenCheckComplete = false;
          break;
        }
      }
      if (!forbiddenCheckComplete) continue;

      const recipPlain = encodedHexToSiriusPlain(tx.recipient);
      if (!recipPlain || (bridgeAddr && recipPlain !== bridgeAddr)) {
        hardInvalidReasons.push(`RECIPIENT_MISMATCH (${recipPlain || 'empty'} != ${bridgeAddr})`);
        continue;
      }

      const mosaics = Array.isArray(tx.mosaics) ? tx.mosaics : [];
      if (mosaics.length !== 1) {
        hardInvalidReasons.push(`INVALID_MOSAIC_COUNT (${mosaics.length})`);
        continue;
      }

      const rawId = mosaics[0].id;
      const mosaicHex =
        typeof rawId === 'string'
          ? rawId.replace(/^0x/i, '').toUpperCase().padStart(16, '0')
          : u64PairToBigInt(rawId).toString(16).toUpperCase().padStart(16, '0');
      const burnedWei = u64PairToBigInt(mosaics[0].amount) * BSC_TO_SIRIUS_SCALE;

      const tokenLower = String(token || '').toLowerCase();
      const expectedMosaic = tokenLower === ZERO_ADDR ? bnbMosaic : (tokenLower === usdtBsc ? usdtMosaic : '');
      if (!expectedMosaic) {
        hardInvalidReasons.push(`UNKNOWN_BSC_TOKEN_OR_UNCONFIGURED_MOSAIC (${tokenLower})`);
        continue;
      }
      if (mosaicHex !== expectedMosaic) {
        hardInvalidReasons.push(`TOKEN_MOSAIC_MISMATCH (${mosaicHex} != ${expectedMosaic})`);
        continue;
      }
      if (burnedWei !== BigInt(amountWei)) {
        hardInvalidReasons.push(`AMOUNT_MISMATCH (sirius=${burnedWei} != bsc=${amountWei})`);
        continue;
      }

      const msg = tx.message || {};
      const msgText = Number(msg.type) === 0 ? hexToUtf8(msg.payload) : '';
      const memoMatch = msgText.match(/^BSC:(0x[0-9a-fA-F]{40})$/);
      if (!memoMatch || memoMatch[1].toLowerCase() !== String(recipient || '').toLowerCase()) {
        hardInvalidReasons.push(`MEMO_RECIPIENT_MISMATCH (${msgText || 'empty'} != ${recipient})`);
        continue;
      }

      const fp = `${metaHash}|${txHeight}|${txNetByte}|${signerPub}|${recipPlain}|${mosaicHex}|${burnedWei}|${memoMatch[1].toLowerCase()}`;
      const agreeCount = (validFingerprints.get(fp) || 0) + 1;
      validFingerprints.set(fp, agreeCount);
      if (agreeCount >= minSiriusAgreement) {
        return { valid: true, reason: 'MATCHED_ON_SIRIUS', agreeingNodes: agreeCount };
      }
    } catch (_) {}
  }

  if (validFingerprints.size > 1) {
    return { valid: null, reason: 'SIRIUS_RPC_EVIDENCE_CONFLICT' };
  }
  if (hardInvalidReasons.length > 0 && validFingerprints.size === 0) {
    return { valid: false, reason: hardInvalidReasons[0] };
  }
  if (incompleteReasons.length > 0) {
    return { valid: null, reason: `INCOMPLETE_SIRIUS_EVIDENCE (${incompleteReasons[0]})` };
  }
  if (!anyReachable) return { valid: null, reason: 'SIRIUS_NODES_UNREACHABLE' };
  if (all404) return { valid: false, reason: 'NOT_FOUND_ON_SIRIUS' };
  if (validFingerprints.size === 1) {
    return { valid: null, reason: `INSUFFICIENT_SIRIUS_RPC_AGREEMENT (1/${minSiriusAgreement})` };
  }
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
export async function checkReserveSolvency(env, fetchFn = fetch, preVerifiedBscUrls = null) {
  const network = env.SIRIUS_NETWORK || 'testnet2';
  const isMainnet = String(network).toLowerCase() === 'mainnet';
  const rawRpcUrls = parseList(env.BSC_RPC_URLS);
  const siriusUrls = dedupeDistinctHostUrls(parseList(env.SIRIUS_RPC_URLS));
  const vaultAddr = String(env.BSC_VAULT_ADDRESS || '').trim();
  const usdtBsc = String(env.BSC_USDT_ADDRESS || '').trim();
  const bnbMosaic = String(env.SIRIUS_BNB_MOSAIC_ID || '').replace(/^0x/i, '').trim().toUpperCase();
  const usdtMosaic = String(env.SIRIUS_USDT_MOSAIC_ID || '').replace(/^0x/i, '').trim().toUpperCase();

  if (rawRpcUrls.length === 0 || siriusUrls.length === 0 || !vaultAddr) {
    return { ok: false, skipped: true, reason: 'MISSING_RPC_OR_VAULT' };
  }

  // rc-13 (Astra M-02): Mainnet MUST enforce both canonical BNB + USDT bindings and inventory addresses!
  if (isMainnet) {
    if (!usdtBsc || usdtBsc.toLowerCase() !== CANONICAL_BSC_MAINNET_USDT) {
      throw new Error(`MAINNET_USDT_BINDING_INVALID: expected canonical BSC USDT ${CANONICAL_BSC_MAINNET_USDT}, got "${usdtBsc}"`);
    }
    if (!/^[0-9A-F]{16}$/.test(bnbMosaic) || !/^[0-9A-F]{16}$/.test(usdtMosaic) || bnbMosaic === usdtMosaic) {
      throw new Error(`MAINNET_MOSAIC_BINDINGS_INVALID: BNB=${bnbMosaic || 'missing'}, USDT=${usdtMosaic || 'missing'}`);
    }
    for (const [label, val] of [
      ['SIRIUS_BRIDGE_ADDRESS', env.SIRIUS_BRIDGE_ADDRESS],
      ['SIRIUS_HOT_FLOAT_ADDRESS', env.SIRIUS_HOT_FLOAT_ADDRESS],
      ['SIRIUS_COLD_ISSUER_ADDRESS', env.SIRIUS_COLD_ISSUER_ADDRESS],
    ]) {
      const clean = String(val || '').replace(/[- ]/g, '').trim().toUpperCase();
      if (!/^X[A-Z2-7]{39}$/.test(clean)) {
        throw new Error(`MAINNET_INVENTORY_ADDRESS_INVALID: ${label} must be a 40-char Mainnet X... address`);
      }
    }
  }

  // rc-13 (Astra M-05) + rc-15 (Hunt #26 M-26-1): Dedupe BSC RPCs by hostname & verify eth_chainId per endpoint!
  let rpcUrls = dedupeDistinctHostUrls(rawRpcUrls);
  if (isMainnet) {
    if (Array.isArray(preVerifiedBscUrls) && preVerifiedBscUrls.length > 0) {
      rpcUrls = preVerifiedBscUrls;
    } else {
      const res = await resolveVerifiedMainnetBscRpcUrls(rpcUrls, fetchFn);
      rpcUrls = res.verified;
    }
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

  if (isMainnet && assetsToCheck.length < 2) {
    throw new Error('MAINNET_DUAL_ASSET_REQUIRED: both BNB and USDT must be checked on Mainnet');
  }

  const assets = {};
  const deficits = [];

  for (const asset of assetsToCheck) {
    // 1. Net BSC Vault backing (gross balance minus accrued protocol fees) — strictly reject malformed/empty ABI results!
    let grossWei = 0n;
    if (asset.isNative) {
      const balHex = await bscRpcCall(rpcUrls, 'eth_getBalance', [vaultAddr, 'latest'], fetchFn);
      grossWei = parseStrictHexQuantity(balHex, `eth_getBalance(${asset.symbol})`);
    } else {
      const balHex = await bscRpcCall(
        rpcUrls,
        'eth_call',
        [{ to: asset.bscToken, data: encodeAddressCall(SELECTORS.ERC20_BALANCE_OF, vaultAddr) }, 'latest'],
        fetchFn
      );
      grossWei = parseStrictAbiUint256(balHex, `balanceOf(${asset.symbol})`);
    }
    const feeHex = await bscRpcCall(
      rpcUrls,
      'eth_call',
      [{ to: vaultAddr, data: encodeAddressCall(SELECTORS.ACCRUED_FEES, asset.bscToken) }, 'latest'],
      fetchFn
    );
    const accruedFeesWei = parseStrictAbiUint256(feeHex, `accruedFees(${asset.symbol})`);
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

  if (isMainnet && (!assets.BNB || !assets.USDT)) {
    throw new Error('MAINNET_DUAL_ASSET_REQUIRED: solvency result missing BNB or USDT');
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

  // Hunt #12 L-3 + rc-13 (Astra M-02 / M-04) + rc-15 (Hunt #26 M-26-1 / L-26-3):
  // Fail closed if critical BSC or Sirius bridge / mosaic / inventory bindings or >=2-host RPC quorums are missing!
  const missingBindings = [];
  const distinctBscRpcUrls = dedupeDistinctHostUrls(parseList(env.BSC_RPC_URLS));
  const distinctSiriusRpcUrls = dedupeDistinctHostUrls(parseList(env.SIRIUS_RPC_URLS));
  const cleanVault = String(env.BSC_VAULT_ADDRESS || '').trim();
  const cleanTimelock = String(env.BSC_TIMELOCK_ADDRESS || '').trim();
  const cleanUsdtBsc = String(env.BSC_USDT_ADDRESS || '').trim();
  const cleanBridgeAddr = String(env.SIRIUS_BRIDGE_ADDRESS || '').replace(/[- ]/g, '').trim().toUpperCase();
  const cleanHotFloatAddr = String(env.SIRIUS_HOT_FLOAT_ADDRESS || '').replace(/[- ]/g, '').trim().toUpperCase();
  const cleanColdIssuerAddr = String(env.SIRIUS_COLD_ISSUER_ADDRESS || '').replace(/[- ]/g, '').trim().toUpperCase();
  const cleanBnbMosaic = String(env.SIRIUS_BNB_MOSAIC_ID || '').replace(/^0x/i, '').trim().toUpperCase();
  const cleanUsdtMosaic = String(env.SIRIUS_USDT_MOSAIC_ID || '').replace(/^0x/i, '').trim().toUpperCase();
  const cleanDeployBlock = String(env.BSC_VAULT_DEPLOY_BLOCK ?? '').trim();
  const kv = env.WATCHTOWER_KV || null;
  const hasValidKv = Boolean(kv && typeof kv.get === 'function' && typeof kv.put === 'function');

  if (distinctBscRpcUrls.length === 0) {
    missingBindings.push('BSC_RPC_URLS');
  } else if (isMainnet && distinctBscRpcUrls.length < 2) {
    missingBindings.push('BSC_RPC_URLS (>=2 distinct hostnames required on mainnet)');
  }
  if (distinctSiriusRpcUrls.length === 0) {
    missingBindings.push('SIRIUS_RPC_URLS');
  } else if (isMainnet && distinctSiriusRpcUrls.length < 2) {
    missingBindings.push('SIRIUS_RPC_URLS (>=2 distinct hostnames required on mainnet)');
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(cleanVault)) {
    missingBindings.push('BSC_VAULT_ADDRESS');
  }
  if (!cleanBridgeAddr || (isMainnet && !/^X[A-Z2-7]{39}$/.test(cleanBridgeAddr))) {
    missingBindings.push('SIRIUS_BRIDGE_ADDRESS');
  }
  if (!/^[0-9A-F]{16}$/.test(cleanBnbMosaic)) {
    missingBindings.push('SIRIUS_BNB_MOSAIC_ID');
  }
  if (isMainnet) {
    // rc-13 (Astra M-02) + rc-14 (Astra RC13-M-01) + rc-15 (Hunt #26 L-26-3):
    // On Mainnet, BOTH canonical BNB & USDT, Timelock, ALL bridge inventory addresses,
    // durable WATCHTOWER_KV binding, and explicit positive BSC_VAULT_DEPLOY_BLOCK (> 0) are mandatory!
    if (!cleanUsdtBsc || cleanUsdtBsc.toLowerCase() !== CANONICAL_BSC_MAINNET_USDT) {
      missingBindings.push(`BSC_USDT_ADDRESS (must equal canonical ${CANONICAL_BSC_MAINNET_USDT})`);
    }
    if (!/^[0-9A-F]{16}$/.test(cleanUsdtMosaic) || cleanUsdtMosaic === cleanBnbMosaic) {
      missingBindings.push('SIRIUS_USDT_MOSAIC_ID');
    }
    if (!/^0x[0-9a-fA-F]{40}$/.test(cleanTimelock)) {
      missingBindings.push('BSC_TIMELOCK_ADDRESS');
    }
    if (!/^X[A-Z2-7]{39}$/.test(cleanHotFloatAddr)) {
      missingBindings.push('SIRIUS_HOT_FLOAT_ADDRESS');
    }
    if (!/^X[A-Z2-7]{39}$/.test(cleanColdIssuerAddr)) {
      missingBindings.push('SIRIUS_COLD_ISSUER_ADDRESS');
    }
    if (!hasValidKv) {
      missingBindings.push('WATCHTOWER_KV (durable checkpoint storage required on mainnet)');
    }
    if (!/^\d+$/.test(cleanDeployBlock) || !Number.isSafeInteger(Number(cleanDeployBlock)) || Number(cleanDeployBlock) <= 0) {
      missingBindings.push('BSC_VAULT_DEPLOY_BLOCK (explicit positive vault deployment block integer > 0 required on mainnet)');
    }
  } else if (cleanUsdtBsc && !/^[0-9A-F]{16}$/.test(cleanUsdtMosaic)) {
    missingBindings.push('SIRIUS_USDT_MOSAIC_ID');
  }

  if (missingBindings.length > 0) {
    const title = `CRITICAL: WATCHTOWER MISSING REQUIRED CONFIG (${network})`;
    const body =
      `Missing or invalid required watchtower binding(s): ${missingBindings.join(', ')}.\n` +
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

  const rpcUrls = distinctBscRpcUrls;
  const vaultAddr = cleanVault;
  const timelockAddr = cleanTimelock;

  // 1. Check ThinkPad API liveness
  const health = await checkApiHealth(env, fetchFn);

  const alerts = [];
  let telegramDeliveryFailed = false;
  const cycleAlertKeys = new Set();
  const trackTelegram = async (title, body, dedupeKey = '') => {
    const cleanKey = String(dedupeKey || '').trim();
    const isCritical = String(title || '').toUpperCase().includes('CRITICAL');
    const ttlMs = (isCritical ? 3600 : 43200) * 1000;
    const isolateMap = kv && typeof kv === 'object' ? isolateKvCooldowns.get(kv) : null;
    if (cleanKey) {
      if (cycleAlertKeys.has(cleanKey)) return { sent: false, deduped: true };
      cycleAlertKeys.add(cleanKey);
      const memExp = isolateMap ? isolateMap.get(`${network}:${cleanKey}`) : 0;
      if (memExp && Date.now() < memExp) return { sent: false, deduped: true };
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
      } else if (r && r.sent && cleanKey) {
        if (kv && typeof kv === 'object') {
          let map = isolateKvCooldowns.get(kv);
          if (!map) {
            map = new Map();
            isolateKvCooldowns.set(kv, map);
          }
          map.set(`${network}:${cleanKey}`, Date.now() + ttlMs);
        }
        if (kv && typeof kv.put === 'function') {
          try {
            await kv.put(`alerted:${network}:${cleanKey}`, '1', { expirationTtl: isCritical ? 3600 : 43200 });
          } catch (_) {}
        }
      }
      return r;
    } catch (_) {
      telegramDeliveryFailed = true;
      return { sent: false };
    }
  };
  let latestBlock = null;
  let scannedThroughBlock = null;
  let observedThroughBlock = null;
  let verifiedThroughBlock = null;
  let catchingUp = false;
  let checkedWithdrawals = 0;
  let scanOk = true;
  let tipQuorumOk = true;
  let verifiedMainnetBscUrls = null;

  // 2. Scan BSC Vault & Timelock events (persisted KV cursor + bounded sequential catch-up — NEVER skip historical blocks!)
  if (rpcUrls.length > 0 && vaultAddr) {
    try {
    let activeBscRpcUrls = rpcUrls;
    if (isMainnet) {
      const chainRes = await resolveVerifiedMainnetBscRpcUrls(rpcUrls, fetchFn);
      verifiedMainnetBscUrls = chainRes.verified;
      activeBscRpcUrls = chainRes.verified;
      if (chainRes.mismatches.length > 0) {
        const title = `WARNING: WATCHTOWER EXCLUDED WRONG-CHAIN BSC RPC (${network})`;
        const body = `Excluded misconfigured BSC RPC endpoint(s): ${chainRes.mismatches.join('; ')}`;
        alerts.push({ type: 'bsc_rpc_chain_mismatch', title, body });
        await trackTelegram(title, body, `bsc_rpc_mismatch:${chainRes.mismatches.join('|').slice(0, 64)}`);
      }
      if (activeBscRpcUrls.length < 2) {
        scanOk = false;
        tipQuorumOk = false;
        const title = `WARNING: WATCHTOWER BSC RPC QUORUM DEGRADED (${network})`;
        const body =
          `Only ${activeBscRpcUrls.length} distinct BSC Mainnet (chainId 56) RPC endpoint verified (need >=2).\n` +
          `Continuing scan on surviving endpoint(s) while retaining verified checkpoint and suppressing heartbeat until quorum recovers!`;
        alerts.push({ type: 'bsc_rpc_quorum_degraded', verifiedCount: activeBscRpcUrls.length, title, body });
        await trackTelegram(title, body, 'bsc_rpc_quorum_degraded');
      }
    }
    if (isMainnet && activeBscRpcUrls.length >= 2) {
      const tipSettled = await Promise.allSettled(
        activeBscRpcUrls.slice(0, 2).map(async (url) =>
          Number(parseStrictHexQuantity(await bscRpcCallSingle(url, 'eth_blockNumber', [], fetchFn), 'eth_blockNumber'))
        )
      );
      const tips = tipSettled.filter((r) => r.status === 'fulfilled').map((r) => r.value);
      if (tips.length === 0) {
        throw new Error('All verified BSC RPCs failed eth_blockNumber');
      }
      if (tips.length >= 2) {
        latestBlock = Math.min(tips[0], tips[1]);
        if (Math.abs(tips[0] - tips[1]) > 50) {
          scanOk = false;
          tipQuorumOk = false;
          const title = `WARNING: WATCHTOWER BSC RPC TIP DIVERGENCE (${network})`;
          const body = `Verified BSC RPCs disagree on chain tip (${tips[0]} vs ${tips[1]}); observing up to conservative min=${latestBlock}, retaining verified checkpoint, and holding heartbeat.`;
          alerts.push({ type: 'bsc_rpc_tip_divergence', tips, title, body });
          await trackTelegram(title, body, 'bsc_rpc_tip_divergence');
        }
      } else {
        latestBlock = tips[0];
        scanOk = false;
        tipQuorumOk = false;
        const title = `WARNING: WATCHTOWER BSC RPC QUORUM DEGRADED (${network})`;
        const body = `Only 1 of ${activeBscRpcUrls.length} verified BSC RPCs answered eth_blockNumber; retaining verified checkpoint and suppressing heartbeat.`;
        alerts.push({ type: 'bsc_rpc_quorum_degraded', title, body });
        await trackTelegram(title, body, 'bsc_rpc_quorum_degraded');
      }
    } else {
      const latestHex = await bscRpcCall(activeBscRpcUrls, 'eth_blockNumber', [], fetchFn);
      latestBlock = Number(parseStrictHexQuantity(latestHex, 'eth_blockNumber'));
    }
    const cursorKey = `last_verified_block:${network}:${vaultAddr.toLowerCase()}`;
    let storedLastBlock = null;
    let checkpointReadOk = true;
    if (hasValidKv) {
      // rc-14 (Astra RC13-M-01): NEVER swallow KV read exceptions or treat corrupt/unavailable checkpoints as first-run!
      let rawCursor;
      try {
        rawCursor = await kv.get(cursorKey);
      } catch (kvReadErr) {
        checkpointReadOk = false;
        scanOk = false;
        const title = `CRITICAL: WATCHTOWER KV CHECKPOINT READ FAILED (${network})`;
        const body =
          `Could not read durable cursor "${cursorKey}" from WATCHTOWER_KV: ${kvReadErr?.message || kvReadErr}.\n` +
          `Refusing fallback scan so historical blocks are NEVER skipped; suppressing heartbeat!`;
        alerts.push({ type: 'kv_read_error', title, body });
        await trackTelegram(title, body, 'kv_read_error');
      }
      if (checkpointReadOk && rawCursor !== null && rawCursor !== undefined) {
        const trimmed = String(rawCursor).trim();
        if (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(Number(trimmed))) {
          checkpointReadOk = false;
          scanOk = false;
          const title = `CRITICAL: WATCHTOWER KV CHECKPOINT CORRUPT (${network})`;
          const body =
            `Durable cursor "${cursorKey}" contains invalid non-integer value ("${trimmed.slice(0, 64)}").\n` +
            `Refusing fallback scan and preserving KV state; inspect manually before resuming!`;
          alerts.push({ type: 'kv_corrupt_cursor', title, body });
          await trackTelegram(title, body, 'kv_corrupt_cursor');
        } else {
          storedLastBlock = Number(trimmed);
        }
      }
    }

    if (checkpointReadOk) {
    let fromBlock = Math.max(0, latestBlock - LOOKBACK_BLOCKS);
    let scanEndBlock = latestBlock;
    let cursorValid = true;
    if (storedLastBlock !== null) {
      if (storedLastBlock > latestBlock) {
        // rc-14 (Astra RC13-M-01) + rc-15 (Hunt #26 L-26-1): Cursor ahead of reported BSC tip indicates stale RPC or corrupt checkpoint — fail degraded with stable dedupe key!
        cursorValid = false;
        scanOk = false;
        const title = `WARNING: WATCHTOWER CURSOR AHEAD OF BSC TIP (${network})`;
        const body =
          `Stored cursor (${storedLastBlock}) is ahead of BSC RPC latestBlock (${latestBlock}).\n` +
          `Refusing to advance/overwrite cursor and suppressing heartbeat until BSC RPC catches up or cursor is audited!`;
        alerts.push({ type: 'cursor_ahead_of_tip', storedLastBlock, latestBlock, title, body });
        await trackTelegram(title, body, `cursor_ahead:${storedLastBlock}`);
      } else if (storedLastBlock === latestBlock) {
        // Hunt #11 M-4: Equal stored cursor is a clean no-op (NEVER fall back to re-scanning LOOKBACK_BLOCKS!)
        fromBlock = latestBlock + 1;
        scanEndBlock = storedLastBlock;
      } else {
        const missedBlocks = latestBlock - storedLastBlock;
        if (missedBlocks > MAX_BLOCKS_PER_CYCLE) {
          // rc-13 (Astra M-03): NEVER jump forward and permanently skip historical blocks!
          // Process bounded sequential batches starting strictly at storedLastBlock + 1, retain backlog,
          // and suppress dead-man's-switch heartbeat until caught up to latestBlock.
          fromBlock = storedLastBlock + 1;
          scanEndBlock = Math.min(latestBlock, fromBlock + MAX_BLOCKS_PER_CYCLE - 1);
          catchingUp = scanEndBlock < latestBlock;
          const remainingBacklogBlocks = Math.max(0, latestBlock - scanEndBlock);
          const title = `WARNING: WATCHTOWER CATCHING UP SCAN BACKLOG (${network})`;
          const body =
            `Watchtower lagged ${missedBlocks} BSC blocks (cursor=${storedLastBlock}, tip=${latestBlock}).\n` +
            `Scanning sequential batch [${fromBlock}..${scanEndBlock}] without skipping history; ` +
            `${remainingBacklogBlocks} block(s) remain in backlog (heartbeat held until caught up).`;
          alerts.push({
            type: 'scan_gap',
            missedBlocks,
            storedLastBlock,
            scannedFrom: fromBlock,
            scannedTo: scanEndBlock,
            remainingBacklogBlocks,
            latestBlock,
            title,
            body,
          });
          await trackTelegram(title, body, `scan_backlog:${Math.floor(storedLastBlock / MAX_BLOCKS_PER_CYCLE)}`);
        } else {
          // Small overlap window catches shallow BSC reorgs while KV dedupes already-alerted events
          fromBlock = Math.max(0, storedLastBlock + 1 - REORG_OVERLAP_BLOCKS);
          scanEndBlock = latestBlock;
        }
      }
    } else if (/^\d+$/.test(cleanDeployBlock) && Number.isSafeInteger(Number(cleanDeployBlock))) {
      // rc-14 (Astra RC13-M-01) + rc-15 (Hunt #26 L-26-3): Explicit first-run seed strictly from configured BSC_VAULT_DEPLOY_BLOCK!
      const deployBlock = Number(cleanDeployBlock);
      if (deployBlock > latestBlock) {
        cursorValid = false;
        scanOk = false;
        const title = `CRITICAL: WATCHTOWER DEPLOY BLOCK AHEAD OF BSC TIP (${network})`;
        const body = `Configured BSC_VAULT_DEPLOY_BLOCK (${deployBlock}) is ahead of latestBlock (${latestBlock}).`;
        alerts.push({ type: 'deploy_block_ahead_of_tip', deployBlock, latestBlock, title, body });
        await trackTelegram(title, body, `deploy_block_ahead:${deployBlock}`);
      } else if (isMainnet && latestBlock - deployBlock > MAX_INITIAL_SEED_LAG_BLOCKS) {
        cursorValid = false;
        scanOk = false;
        const title = `CRITICAL: WATCHTOWER DEPLOY BLOCK TOO STALE FOR FRESH SEED (${network})`;
        const body =
          `Configured BSC_VAULT_DEPLOY_BLOCK (${deployBlock}) is ${latestBlock - deployBlock} blocks behind BSC tip (${latestBlock}), ` +
          `exceeding MAX_INITIAL_SEED_LAG_BLOCKS (${MAX_INITIAL_SEED_LAG_BLOCKS}).\n` +
          `Verify deployments/bscMainnet.json deployedAtBlock (or seed verified cursor explicitly) before resuming!`;
        alerts.push({ type: 'deploy_block_too_stale', deployBlock, latestBlock, title, body });
        await trackTelegram(title, body, `deploy_block_too_stale:${deployBlock}`);
      } else {
        fromBlock = deployBlock;
        scanEndBlock = Math.min(latestBlock, fromBlock + MAX_BLOCKS_PER_CYCLE - 1);
        catchingUp = scanEndBlock < latestBlock;
      }
    }

    if (cursorValid) {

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
    // rc-16 (Astra RC15-M-01): Separate observed union scan progress from verified contiguous checkpoint progress.
    // On Mainnet, a chunk advances `verifiedThroughBlock` ONLY if tip quorum, Vault log quorum, Timelock log quorum
    // (when configured), and all Sirius burn checks in that chunk succeeded contiguously from the start of the window!
    observedThroughBlock = storedLastBlock;
    verifiedThroughBlock = storedLastBlock;
    let contiguousVerified = !isMainnet || tipQuorumOk;
    const cycleSiriusChainHeights = new Map();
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
      const siriusUrls = distinctSiriusRpcUrls;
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

    for (let start = fromBlock; start <= scanEndBlock; start += CHUNK_SIZE) {
      const end = Math.min(scanEndBlock, start + CHUNK_SIZE - 1);
      const fromHex = `0x${start.toString(16)}`;
      const toHex = `0x${end.toString(16)}`;
      let chunkVaultCorroborated = true;
      let chunkTimelockCorroborated = true;
      let chunkFirstUnverifiedWithdrawalBlock = null;

      // 2a+2b. Merged eth_getLogs call per chunk for BOTH Vault Withdrawn + governance events,
      // cross-checked across >=2 distinct chain-verified BSC RPCs on Mainnet (rc-15 Hunt #26 M-26-1)!
      const vaultLogsRes = await bscGetLogsCrossChecked(
        activeBscRpcUrls,
        { address: vaultAddr, fromBlock: fromHex, toBlock: toHex, topics: [vaultAllTopics] },
        fetchFn,
        { crossCheck: isMainnet }
      );
      if (isMainnet && vaultLogsRes.diverged) {
        scanOk = false;
        chunkVaultCorroborated = false;
        const title = `WARNING: WATCHTOWER BSC RPC LOG DIVERGENCE (${network})`;
        const body =
          `Verified BSC RPC endpoints disagreed on Vault eth_getLogs for blocks [${start}..${end}].\n` +
          `Processed union of all returned logs for immediate alerts, retained verified checkpoint, and suppressed heartbeat — inspect RPC providers!`;
        alerts.push({ type: 'bsc_rpc_log_divergence', scope: 'vault', fromBlock: start, toBlock: end, title, body });
        await trackTelegram(title, body, `bsc_log_div:vault:${start}`);
      } else if (isMainnet && vaultLogsRes.respondingCount < 2) {
        scanOk = false;
        chunkVaultCorroborated = false;
        const title = `WARNING: WATCHTOWER BSC RPC QUORUM DEGRADED (${network})`;
        const body = `Only ${vaultLogsRes.respondingCount} verified BSC RPC answered Vault eth_getLogs [${start}..${end}]; retaining verified checkpoint and suppressing heartbeat.`;
        alerts.push({ type: 'bsc_rpc_quorum_degraded', scope: 'vault', fromBlock: start, toBlock: end, title, body });
        await trackTelegram(title, body, 'bsc_rpc_quorum_degraded');
      }
      const vaultLogs = vaultLogsRes.logs;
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
                  forbiddenSet,
                  cycleSiriusChainHeights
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
            scanOk = false;
            if (
              Number.isFinite(logBlock) &&
              (chunkFirstUnverifiedWithdrawalBlock === null || logBlock < chunkFirstUnverifiedWithdrawalBlock)
            ) {
              chunkFirstUnverifiedWithdrawalBlock = logBlock;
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

      // 2c. Timelock CallScheduled / CallExecuted logs (also cross-checked across >=2 BSC RPCs on Mainnet!)
      if (timelockAddr) {
        const tlLogsRes = await bscGetLogsCrossChecked(
          activeBscRpcUrls,
          { address: timelockAddr, fromBlock: fromHex, toBlock: toHex, topics: [tlTopics] },
          fetchFn,
          { crossCheck: isMainnet }
        );
        if (isMainnet && tlLogsRes.diverged) {
          scanOk = false;
          chunkTimelockCorroborated = false;
          const title = `WARNING: WATCHTOWER BSC RPC LOG DIVERGENCE (${network})`;
          const body =
            `Verified BSC RPC endpoints disagreed on Timelock eth_getLogs for blocks [${start}..${end}].\n` +
            `Processed union of all returned logs for immediate alerts, retained verified checkpoint, and suppressed heartbeat — inspect RPC providers!`;
          alerts.push({ type: 'bsc_rpc_log_divergence', scope: 'timelock', fromBlock: start, toBlock: end, title, body });
          await trackTelegram(title, body, `bsc_log_div:timelock:${start}`);
        } else if (isMainnet && tlLogsRes.respondingCount < 2) {
          scanOk = false;
          chunkTimelockCorroborated = false;
          const title = `WARNING: WATCHTOWER BSC RPC QUORUM DEGRADED (${network})`;
          const body = `Only ${tlLogsRes.respondingCount} verified BSC RPC answered Timelock eth_getLogs [${start}..${end}]; retaining verified checkpoint and suppressing heartbeat.`;
          alerts.push({ type: 'bsc_rpc_quorum_degraded', scope: 'timelock', fromBlock: start, toBlock: end, title, body });
          await trackTelegram(title, body, 'bsc_rpc_quorum_degraded');
        }
        const tlLogs = tlLogsRes.logs;
        for (const log of tlLogs || []) {
          const evName = log.topics?.[0] === TOPICS.CALL_SCHEDULED ? 'CallScheduled' : 'CallExecuted';
          const title = `BRIDGE TIMELOCK ${evName} (${network})`;
          const body = `Timelock=${timelockAddr}\nTx=${log.transactionHash}\nOperationId=${log.topics?.[1] || ''}`;
          alerts.push({ type: 'timelock_gov', title, body });
          await trackTelegram(title, body, `tl_gov:${evName}:${log.transactionHash}:${log.logIndex ?? log.topics?.[1] ?? ''}`);
        }
      }

      observedThroughBlock = end;
      if (contiguousVerified) {
        if (!chunkVaultCorroborated || !chunkTimelockCorroborated) {
          // Do NOT promote degraded/divergent chunk into durable verified coverage; retain prior contiguous checkpoint.
          contiguousVerified = false;
        } else if (chunkFirstUnverifiedWithdrawalBlock !== null) {
          const safeUpTo = Math.max(0, chunkFirstUnverifiedWithdrawalBlock - 1);
          if (storedLastBlock !== null) {
            verifiedThroughBlock = safeUpTo;
          } else if (safeUpTo >= fromBlock) {
            verifiedThroughBlock = safeUpTo;
          }
          contiguousVerified = false;
        } else {
          verifiedThroughBlock =
            verifiedThroughBlock === null ? end : Math.max(verifiedThroughBlock, end);
        }
      }
    }

    // Hunt #6 M-2 + Hunt #11 M-4 + rc-13 M-03 + rc-14 RC13-M-01 + rc-16 RC15-M-01:
    // NEVER advance KV cursor past an unverified withdrawal, degraded/divergent chunk, or tip quorum failure,
    // and NEVER silently ignore KV checkpoint write failures (suppress heartbeat + alert!).
    const nextCursorBlock = verifiedThroughBlock;
    scannedThroughBlock = nextCursorBlock;
    if (hasValidKv && nextCursorBlock !== null && Number.isFinite(nextCursorBlock) && nextCursorBlock >= 0) {
      const shouldWriteCursor = storedLastBlock === null || nextCursorBlock !== storedLastBlock;
      if (shouldWriteCursor) {
        try {
          await kv.put(cursorKey, String(nextCursorBlock));
        } catch (kvWriteErr) {
          scanOk = false;
          verifiedThroughBlock = storedLastBlock;
          scannedThroughBlock = storedLastBlock;
          const title = `CRITICAL: WATCHTOWER KV CHECKPOINT WRITE FAILED (${network})`;
          const body =
            `Could not persist durable cursor "${cursorKey}"=${nextCursorBlock} to WATCHTOWER_KV: ${kvWriteErr?.message || kvWriteErr}.\n` +
            `Suppressing dead-man's-switch heartbeat until checkpoint persistence recovers!`;
          alerts.push({ type: 'kv_write_error', nextCursorBlock, title, body });
          await trackTelegram(title, body, 'kv_write_error');
        }
      }
    }
    } // end cursorValid
    } // end checkpointReadOk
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
      solvency = await checkReserveSolvency(env, fetchFn, verifiedMainnetBscUrls);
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

  // 4. Hunt #11 M-4 + rc-13 M-03 + rc-16 RC15-M-01: Ping healthchecks.io dead-man's-switch ONLY when API health,
  // solvency check (if enabled), BSC scan quorum + verified durable checkpoint coverage up to latestBlock,
  // and Telegram alert delivery all succeeded without error!
  let heartbeatOk = false;
  const hbUrl = String(env.WATCHTOWER_HEARTBEAT_URL || '').trim();
  const solvencyCheckClean = solvency === null || solvency.ok === true;
  const healthCheckClean = !health || health.ok === true;
  const checkpointCaughtUp =
    !(rpcUrls.length > 0 && vaultAddr) ||
    (verifiedThroughBlock !== null && latestBlock !== null && verifiedThroughBlock >= latestBlock);
  if (hbUrl && scanOk && !catchingUp && checkpointCaughtUp && solvencyCheckClean && healthCheckClean && !telegramDeliveryFailed) {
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
    scannedThroughBlock,
    verifiedThroughBlock,
    observedThroughBlock,
    catchingUp,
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
