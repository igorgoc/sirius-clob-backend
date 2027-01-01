#!/usr/bin/env node
'use strict';

/**
 * Isolated BSC EVM Bridge Signer Daemon (`bsc-signer-1..3`)
 *
 * Security properties:
 *  1. Holds ONLY a single BSC EVM validator private key (via BSC_SIGNER_PK_FILE).
 *  2. Zero public exposure — binds to internal-only Docker network; requires
 *     timing-safe X-Signer-Auth token (BSC_SIGNER_AUTH_TOKEN_FILE).
 *  3. NEVER trusts recipient, token, amount, or fee from clob-api.
 *     Independently queries its own Sirius L1 RPC to verify:
 *       - Burn transaction exists and is confirmed
 *       - Confirmations >= minSiriusConfirmations
 *       - Transfer destination == configured siriusBridgeAddress
 *       - Single allowlisted mosaic (BNB or USDT) with exact 1e12 quantization
 *       - Valid BSC:0x... withdrawal memo
 *       - Amount within [minWithdraw, maxSingleWithdraw] and deterministic fee
 *  4. Persists every signed burn to its own local SQLite journal (`signed_burns`)
 *     and refuses conflicting re-signs (409 Conflict).
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { ethers } = require('ethers');
const sdk = require('tsjs-xpx-chain-sdk');
const bridgeQuorum = require('./bsc_bridge_quorum');

const MAX_BODY_BYTES = 16 * 1024;
const MIN_DEADLINE_LEAD_SEC = 60;
const MAX_DEADLINE_LEAD_SEC = 2 * 3600;
const RESIGN_REFRESH_WINDOW_SEC = 300;

function timingSafeEqualStr(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function uint64PairToBigInt(pair) {
  if (Array.isArray(pair) && pair.length === 2) {
    return BigInt(pair[0] >>> 0) + (BigInt(pair[1] >>> 0) << 32n);
  }
  if (typeof pair === 'string' || typeof pair === 'number' || typeof pair === 'bigint') {
    return BigInt(pair);
  }
  return 0n;
}

function mosaicIdPairToHex(pair) {
  if (typeof pair === 'string') return pair.replace(/^0x/i, '').toUpperCase().padStart(16, '0');
  return uint64PairToBigInt(pair).toString(16).toUpperCase().padStart(16, '0');
}

function decodePlainMessageHex(hexPayload) {
  const clean = String(hexPayload || '').replace(/^0x/i, '').trim();
  if (!clean || clean.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(clean)) return '';
  return Buffer.from(clean, 'hex').toString('utf8');
}

function initSignerDb(dbPath) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
  }
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS signed_burns (
      sirius_tx_hash TEXT PRIMARY KEY,
      token TEXT NOT NULL,
      recipient TEXT NOT NULL,
      amount_wei TEXT NOT NULL,
      fee_wei TEXT NOT NULL,
      deadline INTEGER NOT NULL,
      signature TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  return db;
}

function isPrivateOrLoopbackHost(hostname) {
  const raw = String(hostname || '').trim().toLowerCase();
  const h = raw.replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!h) return true;
  // rc-11 (Hunt #22 L-1): Reject ALL raw IPv6 literals ([::1], [::ffff:127.0.0.1], ULA fd00::/fc00::, fe80::)
  if (raw.startsWith('[') || h.includes(':')) return true;
  if (h === 'localhost' || h === '0.0.0.0' || h.endsWith('.localhost')) return true;
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h)) return true;
  const m172 = h.match(/^172\.(\d{1,3})\./);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
  return false;
}

function isAllowedSignerRpcUrl(url, { isMainnet = false } = {}) {
  const s = String(url || '').trim();
  if (!s) return false;
  try {
    const parsed = new URL(s);
    if (parsed.username || parsed.password) return false;
    if (!parsed.hostname) return false;
    if (parsed.protocol === 'https:') {
      if (isMainnet && isPrivateOrLoopbackHost(parsed.hostname)) return false;
      return true;
    }
    if (!isMainnet && parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')) {
      return true;
    }
    return false;
  } catch (_) {
    return false;
  }
}

/**
 * rc-10 / rc-11 (Hunt #21 M-1 / Hunt #22 L-1): Deduplicate Sirius signer RPC endpoints strictly by
 * lowercase hostname with trailing DNS root dots stripped (`rpc.example.com.` === `rpc.example.com`).
 */
function canonicalSignerRpcHostKey(rawUrl, { isMainnet = false } = {}) {
  try {
    const parsed = new URL(String(rawUrl || '').trim());
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    // On non-Mainnet loopback only, preserve port so local multi-port test harnesses remain distinct.
    // On Mainnet (where loopback is refused) and all remote hosts, dedupe strictly by hostname.
    if (!isMainnet && (host === '127.0.0.1' || host === 'localhost')) {
      return `${host}:${parsed.port || ''}`;
    }
    return host;
  } catch (_) {
    return String(rawUrl || '').trim().toLowerCase().replace(/\.+$/, '');
  }
}

/**
 * Hunt #10 M-6: Compute canonical burn payload fingerprint so >= 2 independent Sirius RPC endpoints
 * must agree bit-for-bit on hash, non-aggregate identity, type, signer, recipient, mosaics, and memo
 * before an isolated signer authorizes a BSC withdrawal!
 */
function canonicalBurnFingerprint(txJson, cleanHash) {
  const tx = txJson && txJson.transaction;
  const meta = txJson && txJson.meta;
  if (!tx || !meta) return null;
  if (meta.aggregateHash) return null;
  const returnedHash = String(meta.hash || '').trim().toUpperCase();
  if (returnedHash !== cleanHash) return null;
  const txHeight = Number(uint64PairToBigInt(meta.height));
  if (!Number.isFinite(txHeight) || txHeight <= 0) return null;
  const mosaics = Array.isArray(tx.mosaics)
    ? tx.mosaics
        .map((m) => ({
          id: uint64PairToBigInt(m?.id).toString(16).toUpperCase().padStart(16, '0'),
          amount: uint64PairToBigInt(m?.amount).toString(),
        }))
        .sort((a, b) => (a.id === b.id ? a.amount.localeCompare(b.amount) : a.id.localeCompare(b.id)))
    : [];
  return JSON.stringify({
    hash: returnedHash,
    type: Number(tx.type),
    version: Number(tx.version),
    signer: String(tx.signer || '').trim().toUpperCase(),
    recipient: String(tx.recipient || '').trim().toUpperCase(),
    mosaics,
    messageType: Number(tx.message?.type ?? 0),
    messagePayload: String(tx.message?.payload || '').trim().toUpperCase(),
  });
}

async function defaultFetchSiriusTxAndHeight(
  rpcUrlsInput,
  cleanHash,
  { minAgreement = 1, isMainnet = false, fetchFn = fetch } = {}
) {
  const rawUrls = (Array.isArray(rpcUrlsInput) ? rpcUrlsInput : String(rpcUrlsInput || '').split(','))
    .map((u) => String(u || '').trim().replace(/\/$/, ''))
    .filter(Boolean);
  // rc-10 (Hunt #21 M-1): Dedupe strictly by lowercase hostname (reject same-host case/path duplicates)
  const urls = [];
  const seenHosts = new Set();
  for (const u of rawUrls) {
    if (!isAllowedSignerRpcUrl(u, { isMainnet })) {
      throw new Error(`Insecure non-HTTPS Sirius signer RPC URL refused: ${u}`);
    }
    const hostKey = canonicalSignerRpcHostKey(u, { isMainnet });
    if (!seenHosts.has(hostKey)) {
      seenHosts.add(hostKey);
      urls.push(u);
    }
  }
  if (urls.length === 0) throw new Error('SIRIUS_SIGNER_RPC_URL(S) is not configured');

  const parsedMinAgreement = Number(minAgreement);
  if (!Number.isInteger(parsedMinAgreement) || parsedMinAgreement < 1) {
    throw new Error(`FAIL-CLOSED: Invalid Sirius signer minAgreement (${String(minAgreement)})`);
  }
  // rc-10 (Hunt #21 L-5): Never silently downgrade minAgreement below configured requirement!
  if (parsedMinAgreement > urls.length) {
    throw new Error(
      `FAIL-CLOSED: Sirius signer minAgreement (${parsedMinAgreement}) exceeds distinct configured RPC host count (${urls.length})`
    );
  }
  const requiredAgreement = parsedMinAgreement;
  const results = await Promise.all(
    urls.map(async (base) => {
      try {
        const [txRes, heightRes] = await Promise.all([
          fetchFn(`${base}/transactions/confirmed/${cleanHash}`, { signal: AbortSignal.timeout(8000) }),
          fetchFn(`${base}/chain/height`, { signal: AbortSignal.timeout(8000) }),
        ]);
        if (txRes.status === 404) {
          return { base, status: 'not_found' };
        }
        if (!txRes.ok) {
          return { base, status: 'error', error: new Error(`Sirius RPC /transactions/confirmed HTTP ${txRes.status}`) };
        }
        if (!heightRes.ok) {
          return { base, status: 'error', error: new Error(`Sirius RPC /chain/height HTTP ${heightRes.status}`) };
        }
        const txJson = await txRes.json();
        const heightJson = await heightRes.json();
        const chainHeight = Number(uint64PairToBigInt(heightJson?.height));
        const txHeight = Number(uint64PairToBigInt(txJson?.meta?.height));
        const fingerprint = canonicalBurnFingerprint(txJson, cleanHash);
        if (!fingerprint || !(txHeight > 0)) {
          return { base, status: 'error', error: new Error(`Invalid or aggregate-inner Sirius tx payload from ${base}`) };
        }
        return { base, status: 'ok', tx: txJson, chainHeight, txHeight, fingerprint };
      } catch (err) {
        return { base, status: 'error', error: err };
      }
    })
  );

  // Cross-validate distinct RPC results (Hunt #10 M-6 + Hunt #11 H-4):
  // - A strict majority (>= requiredAgreement AND > second-place count) wins even if 1 outlier RPC is corrupted/rogue
  // - Confirmations use conservative min(chainHeight) AND max(txHeight) across agreeing nodes so a lying urls[0]
  //   can never forge an older meta.height to bypass minSiriusConfirmations!
  const okByFingerprint = new Map();
  let notFoundCount = 0;
  let lastErr = null;
  for (const r of results) {
    if (r.status === 'ok') {
      if (!okByFingerprint.has(r.fingerprint)) okByFingerprint.set(r.fingerprint, []);
      okByFingerprint.get(r.fingerprint).push(r);
    } else if (r.status === 'not_found') {
      notFoundCount += 1;
    } else if (r.error) {
      lastErr = r.error;
    }
  }

  if (okByFingerprint.size > 0) {
    const groups = Array.from(okByFingerprint.values()).sort((a, b) => b.length - a.length);
    const best = groups[0];
    const secondBest = groups[1] || null;
    if (best.length >= requiredAgreement && (!secondBest || best.length > secondBest.length)) {
      if (groups.length > 1) {
        const outlierUrls = groups.slice(1).flatMap((g) => g.map((x) => x.base));
        console.warn(
          `[BscEvmSigner] ⚠️ Outlier Sirius RPC payload ignored for ${cleanHash} (majority=${best.length}/${urls.length}, outliers=${outlierUrls.join(',')})`
        );
      }
      const conservativeHeight = best.reduce((min, r) => Math.min(min, r.chainHeight), best[0].chainHeight);
      const conservativeTxHeight = best.reduce((max, r) => Math.max(max, r.txHeight), best[0].txHeight);
      const normalizedTx = {
        ...best[0].tx,
        meta: {
          ...best[0].tx.meta,
          height: conservativeTxHeight,
        },
      };
      return {
        tx: normalizedTx,
        chainHeight: conservativeHeight,
        txHeight: conservativeTxHeight,
        agreedNodes: best.length,
      };
    }
    if (groups.length > 1) {
      throw new Error(
        `SIRIUS_RPC_PAYLOAD_MISMATCH: Independent Sirius RPC nodes returned conflicting confirmed tx payloads for ${cleanHash}`
      );
    }
    throw new Error(
      `INSUFFICIENT_SIRIUS_RPC_AGREEMENT: Only ${best.length}/${requiredAgreement} Sirius RPC endpoint(s) confirmed identical burn payload for ${cleanHash}`
    );
  }

  if (notFoundCount > 0 && !lastErr) {
    return { tx: null, chainHeight: 0, agreedNodes: 0 };
  }
  throw lastErr || new Error('All Sirius signer RPC URLs failed');
}

function createBscEvmSignerServer(options = {}) {
  const nodeName = options.nodeName || process.env.BSC_SIGNER_NODE_NAME || 'bsc-signer-1';
  const cfg = options.overrideConfig || bridgeQuorum.getActiveBridgeConfig();
  if (!ethers.isAddress(cfg.vaultAddress)) {
    throw new Error(`[${nodeName}] FAIL-CLOSED: vaultAddress is not configured`);
  }

  const rawPk = options.privateKey || bridgeQuorum.readSecretEnv('BSC_SIGNER_PK');
  if (!rawPk) {
    throw new Error(`[${nodeName}] FAIL-CLOSED: BSC_SIGNER_PK_FILE / BSC_SIGNER_PK not configured`);
  }
  const normalizedPk = rawPk.startsWith('0x') ? rawPk : `0x${rawPk}`;
  const wallet = new ethers.Wallet(normalizedPk);

  const authToken = options.authToken || bridgeQuorum.readSecretEnv('BSC_SIGNER_AUTH_TOKEN');
  if (!authToken || authToken.length < 16) {
    throw new Error(`[${nodeName}] FAIL-CLOSED: BSC_SIGNER_AUTH_TOKEN_FILE / BSC_SIGNER_AUTH_TOKEN must be >= 16 chars`);
  }

  const siriusRpcUrls =
    options.siriusRpcUrls ||
    options.siriusRpcUrl ||
    process.env.SIRIUS_SIGNER_RPC_URLS ||
    process.env.SIRIUS_SIGNER_RPC_URL ||
    (cfg.isMainnet
      ? 'https://arcturus.xpxsirius.io,https://lyrasithara.xpxsirius.io,https://betelgeuse.xpxsirius.io,https://aldebaran.xpxsirius.io'
      : 'https://api-2.testnet2.xpxsirius.io');

  const parsedRpcUrls = (Array.isArray(siriusRpcUrls) ? siriusRpcUrls : String(siriusRpcUrls || '').split(','))
    .map((u) => String(u || '').trim().replace(/\/$/, ''))
    .filter(Boolean);
  // rc-10 (Hunt #21 M-1): Dedupe strictly by lowercase hostname so two paths/ports on the same host count as 1!
  const distinctRpcUrls = [];
  const seenRpcKeys = new Set();
  for (const u of parsedRpcUrls) {
    if (!options.fetchSiriusTxAndHeight && !isAllowedSignerRpcUrl(u, { isMainnet: cfg.isMainnet })) {
      throw new Error(
        `[${nodeName}] FAIL-CLOSED: Non-HTTPS or private/loopback Sirius signer RPC URL refused: ${u}`
      );
    }
    const k = canonicalSignerRpcHostKey(u, { isMainnet: cfg.isMainnet });
    if (!seenRpcKeys.has(k)) {
      seenRpcKeys.add(k);
      distinctRpcUrls.push(u);
    }
  }
  if (!options.fetchSiriusTxAndHeight) {
    // Hunt #11 L-3 + Hunt #21 M-1: Fail closed on Mainnet if fewer than 2 distinct HTTPS Sirius RPC hosts are configured
    if (cfg.isMainnet && distinctRpcUrls.length < 2) {
      throw new Error(
        `[${nodeName}] FAIL-CLOSED: Mainnet isolated signer requires >= 2 distinct HTTPS Sirius RPC URLs (distinct hostnames required; got ${distinctRpcUrls.length})`
      );
    }
  }
  // rc-9 / rc-10 (Hunt #19 L-1 / Hunt #21 L-5): Strictly validate SIRIUS_SIGNER_MIN_RPC_AGREEMENT at startup!
  // Never coerce typos ("abc", "2x"), whitespace, or "0" down to 1 via Number(...) || 1.
  let minRpcAgreement;
  if (options.minRpcAgreement !== undefined) {
    const optParsed = bridgeQuorum.parseStrictCanonicalPositiveInt(String(options.minRpcAgreement));
    if (!optParsed.ok || !optParsed.present || (cfg.isMainnet && optParsed.value < 2)) {
      throw new Error(
        `[${nodeName}] FAIL-CLOSED: Invalid options.minRpcAgreement (${JSON.stringify(options.minRpcAgreement)}; Mainnet requires integer >= 2)`
      );
    }
    minRpcAgreement = optParsed.value;
  } else {
    const rawAgreeEnv = process.env.SIRIUS_SIGNER_MIN_RPC_AGREEMENT;
    const envParsed = bridgeQuorum.parseStrictCanonicalPositiveInt(rawAgreeEnv);
    if (!envParsed.ok) {
      throw new Error(
        `[${nodeName}] FAIL-CLOSED: Invalid SIRIUS_SIGNER_MIN_RPC_AGREEMENT (${JSON.stringify(rawAgreeEnv)}; expected canonical positive integer)`
      );
    }
    if (envParsed.present) {
      if (cfg.isMainnet && envParsed.value < 2) {
        throw new Error(
          `[${nodeName}] FAIL-CLOSED: Mainnet SIRIUS_SIGNER_MIN_RPC_AGREEMENT must be >= 2 (got ${envParsed.value})`
        );
      }
      minRpcAgreement = envParsed.value;
    } else {
      minRpcAgreement = cfg.isMainnet ? 2 : 1;
    }
  }
  if (!options.fetchSiriusTxAndHeight && minRpcAgreement > distinctRpcUrls.length) {
    throw new Error(
      `[${nodeName}] FAIL-CLOSED: SIRIUS_SIGNER_MIN_RPC_AGREEMENT (${minRpcAgreement}) exceeds distinct configured RPC count (${distinctRpcUrls.length})`
    );
  }

  // rc-9 (Hunt #18 M-1 / Review M-2): Strictly validate minSiriusConfirmations at signer startup too!
  const minAllowedSiriusConf = cfg.isMainnet ? 2 : 1;
  const siriusConfEnvParsed = bridgeQuorum.parseStrictCanonicalPositiveInt(process.env.SIRIUS_BRIDGE_MIN_CONFIRMATIONS);
  if (
    !siriusConfEnvParsed.ok ||
    (siriusConfEnvParsed.present && siriusConfEnvParsed.value < minAllowedSiriusConf) ||
    cfg.siriusConfirmationsValid === false ||
    !Number.isInteger(cfg.minSiriusConfirmations) ||
    cfg.minSiriusConfirmations < minAllowedSiriusConf ||
    cfg.minSiriusConfirmations >= Number.MAX_SAFE_INTEGER
  ) {
    throw new Error(
      `[${nodeName}] FAIL-CLOSED: Invalid SIRIUS_BRIDGE_MIN_CONFIRMATIONS (${JSON.stringify(process.env.SIRIUS_BRIDGE_MIN_CONFIRMATIONS)}; resolved=${String(cfg.minSiriusConfirmations)}, min=${minAllowedSiriusConf})`
    );
  }
  const fetchSiriusTxAndHeight =
    options.fetchSiriusTxAndHeight ||
    ((cleanHash) =>
      defaultFetchSiriusTxAndHeight(distinctRpcUrls, cleanHash, {
        minAgreement: minRpcAgreement,
        isMainnet: cfg.isMainnet,
      }));

  // Forbidden burn sender addresses (prevents compromised clob-api self-transfer / hot-float / cold-issuer drain!)
  // Fail closed at startup on BOTH Mainnet AND Testnet soak unless ALL THREE public addresses
  // (Sirius bridge, hot-float, and cold issuer) are explicitly configured and valid for this network.
  const siriusPrefix = cfg.isMainnet ? 'X' : 'V';
  const normalizeSiriusAddr = (raw) => {
    const clean = String(raw || '').replace(/[- ]/g, '').trim().toUpperCase();
    return clean.startsWith(siriusPrefix) && /^[VX][A-Z2-7]{39}$/.test(clean) ? clean : '';
  };

  const requiredBridgeAddr = normalizeSiriusAddr(cfg.siriusBridgeAddress);
  const requiredHotFloatAddr = normalizeSiriusAddr(
    cfg.siriusHotFloatAddress ||
      (cfg.isMainnet ? process.env.SIRIUS_MAINNET_HOT_FLOAT_ADDRESS : process.env.SIRIUS_TESTNET_HOT_FLOAT_ADDRESS) ||
      process.env.SIRIUS_BRIDGE_HOT_FLOAT_ADDRESS ||
      process.env.SIRIUS_HOT_FLOAT_ADDRESS
  );
  const requiredColdIssuerAddr = normalizeSiriusAddr(
    cfg.siriusColdIssuerAddress ||
      (cfg.isMainnet ? process.env.SIRIUS_MAINNET_COLD_ISSUER_ADDRESS : process.env.SIRIUS_TESTNET_COLD_ISSUER_ADDRESS) ||
      process.env.SIRIUS_BRIDGE_COLD_ISSUER_ADDRESS ||
      process.env.SIRIUS_COLD_ISSUER_ADDRESS
  );

  const missingForbiddenSenders = [];
  if (!requiredBridgeAddr) missingForbiddenSenders.push('siriusBridgeAddress (SIRIUS_*_BRIDGE_ADDRESS)');
  if (!requiredHotFloatAddr) {
    missingForbiddenSenders.push(
      'siriusHotFloatAddress (SIRIUS_MAINNET_HOT_FLOAT_ADDRESS / SIRIUS_TESTNET_HOT_FLOAT_ADDRESS / SIRIUS_BRIDGE_HOT_FLOAT_ADDRESS)'
    );
  }
  if (!requiredColdIssuerAddr) {
    missingForbiddenSenders.push(
      'siriusColdIssuerAddress (SIRIUS_MAINNET_COLD_ISSUER_ADDRESS / SIRIUS_TESTNET_COLD_ISSUER_ADDRESS / SIRIUS_BRIDGE_COLD_ISSUER_ADDRESS)'
    );
  }
  if (missingForbiddenSenders.length > 0) {
    throw new Error(
      `[${nodeName}] FAIL-CLOSED: forbiddenBurnSenders is missing required ${cfg.networkEnv} (${siriusPrefix}...) address(es): ` +
        `${missingForbiddenSenders.join(', ')}. Refusing to start signer.`
    );
  }

  const forbiddenBurnSenders = new Set(
    [
      requiredBridgeAddr,
      requiredHotFloatAddr,
      requiredColdIssuerAddr,
      ...(Array.isArray(options.forbiddenBurnSenders) ? options.forbiddenBurnSenders : []),
    ]
      .map((a) => normalizeSiriusAddr(a))
      .filter(Boolean)
  );
  const forbiddenBurnSendersList = Array.from(forbiddenBurnSenders).sort();
  if (!options.quietStartup) {
    console.log(
      `🛡️  [${nodeName}] forbiddenBurnSenders (${cfg.networkEnv}, ${forbiddenBurnSendersList.length}): ` +
        `${forbiddenBurnSendersList.join(', ')} ` +
        `(bridge=${requiredBridgeAddr}, hotFloat=${requiredHotFloatAddr}, coldIssuer=${requiredColdIssuerAddr})`
    );
  }

  const dbPath = options.dbPath || process.env.BSC_SIGNER_DB_PATH || '/app/signer-data/signer.db';
  const db = initSignerDb(dbPath);

  const selectSignedStmt = db.prepare('SELECT * FROM signed_burns WHERE sirius_tx_hash = ?');
  const upsertSignedStmt = db.prepare(`
    INSERT INTO signed_burns (sirius_tx_hash, token, recipient, amount_wei, fee_wei, deadline, signature, created_at, updated_at)
    VALUES (@sirius_tx_hash, @token, @recipient, @amount_wei, @fee_wei, @deadline, @signature, @created_at, @updated_at)
    ON CONFLICT(sirius_tx_hash) DO UPDATE SET
      deadline = excluded.deadline,
      signature = excluded.signature,
      updated_at = excluded.updated_at
  `);

  function sendJson(res, statusCode, body) {
    const payload = JSON.stringify(body);
    res.writeHead(statusCode, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    });
    res.end(payload);
  }

  function readJsonBody(req) {
    return new Promise((resolve, reject) => {
      let total = 0;
      const chunks = [];
      req.on('data', (chunk) => {
        total += chunk.length;
        if (total > MAX_BODY_BYTES) {
          reject(Object.assign(new Error('Body too large'), { statusCode: 413 }));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
        } catch (_) {
          reject(Object.assign(new Error('Invalid JSON'), { statusCode: 400 }));
        }
      });
      req.on('error', reject);
    });
  }

  /**
   * Independently verifies the Sirius L1 burn transaction and signs EIP-712 Withdraw.
   * Never trusts recipient/token/amount/fee supplied by the caller.
   */
  async function verifyAndSignWithdrawal({ siriusTxHash, deadline }) {
    const cleanHash = String(siriusTxHash || '').replace(/^0x/i, '').trim().toUpperCase();
    if (!/^[0-9A-F]{64}$/.test(cleanHash)) {
      return { statusCode: 400, body: { ok: false, code: 'INVALID_SIRIUS_TX_HASH', error: 'Expected 64-hex hash' } };
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const finalDeadline = deadline !== undefined && deadline !== null ? Number(deadline) : nowSec + 3600;
    if (
      !Number.isInteger(finalDeadline) ||
      finalDeadline < nowSec + MIN_DEADLINE_LEAD_SEC ||
      finalDeadline > nowSec + MAX_DEADLINE_LEAD_SEC
    ) {
      return {
        statusCode: 400,
        body: { ok: false, code: 'INVALID_DEADLINE', error: 'deadline must be 60s..2h in the future' },
      };
    }

    // Independently fetch & verify burn on Sirius L1
    let rpcResult;
    try {
      rpcResult = await fetchSiriusTxAndHeight(cleanHash);
    } catch (err) {
      return {
        statusCode: 502,
        body: { ok: false, code: 'SIRIUS_RPC_ERROR', error: `Independent Sirius RPC check failed: ${err.message}` },
      };
    }

    const txWrap = rpcResult?.tx;
    const chainHeight = Number(rpcResult?.chainHeight || 0);
    if (!txWrap || !txWrap.transaction || !txWrap.meta) {
      return {
        statusCode: 404,
        body: { ok: false, code: 'BURN_NOT_FOUND', error: `Sirius burn ${cleanHash} does not exist on L1` },
      };
    }

    // Reject embedded inner aggregate transactions & verify returned meta.hash matches requested cleanHash
    if (txWrap.meta.aggregateHash) {
      return {
        statusCode: 422,
        body: { ok: false, code: 'AGGREGATE_INNER_REJECTED', error: 'Embedded aggregate inner transactions are not eligible for withdrawal' },
      };
    }
    const returnedHash = String(txWrap.meta.hash || '').replace(/^0x/i, '').trim().toUpperCase();
    if (!returnedHash || returnedHash !== cleanHash) {
      return {
        statusCode: 422,
        body: { ok: false, code: 'TX_HASH_MISMATCH', error: `RPC returned tx hash ${returnedHash || 'missing'} !== ${cleanHash}` },
      };
    }

    const txHeight = Number(uint64PairToBigInt(txWrap.meta.height));
    const confirmations = txHeight > 0 && chainHeight >= txHeight ? chainHeight - txHeight + 1 : 0;
    const minReqSiriusConf =
      Number.isInteger(cfg.minSiriusConfirmations) &&
      cfg.minSiriusConfirmations >= (cfg.isMainnet ? 2 : 1) &&
      cfg.minSiriusConfirmations < Number.MAX_SAFE_INTEGER
        ? cfg.minSiriusConfirmations
        : Number.MAX_SAFE_INTEGER;
    if (!(txHeight > 0) || !(confirmations >= minReqSiriusConf)) {
      return {
        statusCode: 409,
        body: {
          ok: false,
          code: 'PENDING_FINALITY',
          error: `Burn has ${confirmations}/${minReqSiriusConf} Sirius confirmations`,
          confirmations,
          requiredConfirmations: minReqSiriusConf,
        },
      };
    }

    const tx = txWrap.transaction;
    // Catapult TransferTransaction type = 16724 (0x4154)
    if (Number(tx.type) !== 16724) {
      return { statusCode: 422, body: { ok: false, code: 'INVALID_TX_TYPE', error: 'Not a Sirius TransferTransaction' } };
    }

    // Verify Sirius network byte in tx.version matches configured siriusNetworkType (184=mainnet, 168=testnet2)
    const expectedNetType = Number(cfg.siriusNetworkType || (cfg.isMainnet ? 184 : 168));
    const txNetworkByte = (Number(tx.version) >>> 24) & 0xff;
    if (!Number.isFinite(Number(tx.version)) || txNetworkByte !== expectedNetType) {
      return {
        statusCode: 422,
        body: { ok: false, code: 'WRONG_NETWORK', error: `Sirius tx network byte ${txNetworkByte} !== expected ${expectedNetType}` },
      };
    }

    // CRITICAL: Require valid tx.signer and unconditionally reject bridge self-transfers / hot-float / cold-issuer burns
    const signerPub = String(tx.signer || '').trim().toUpperCase();
    if (!/^[0-9A-F]{64}$/.test(signerPub)) {
      return {
        statusCode: 422,
        body: { ok: false, code: 'INVALID_BURN_SIGNER', error: 'Missing or invalid Sirius transaction signer public key' },
      };
    }
    let senderPlain = '';
    try {
      senderPlain = sdk.Address.createFromPublicKey(signerPub, expectedNetType).plain().toUpperCase();
    } catch (_) {
      return {
        statusCode: 422,
        body: { ok: false, code: 'INVALID_BURN_SIGNER', error: 'Unparseable Sirius transaction signer' },
      };
    }
    if (forbiddenBurnSenders.has(senderPlain)) {
      return {
        statusCode: 422,
        body: {
          ok: false,
          code: 'SELF_TRANSFER_REJECTED',
          error: `Bridge/hot-float/issuer address ${senderPlain} cannot initiate cross-chain withdrawals`,
        },
      };
    }

    let recipientPlain = '';
    try {
      const rawRecip = String(tx.recipient || '');
      recipientPlain = /^[VX][A-Z2-7]{39}$/i.test(rawRecip)
        ? rawRecip.toUpperCase()
        : sdk.Address.createFromEncoded(rawRecip).plain().toUpperCase();
    } catch (_) {
      return { statusCode: 422, body: { ok: false, code: 'INVALID_BURN_RECIPIENT', error: 'Unparseable Sirius recipient' } };
    }

    if (!cfg.siriusBridgeAddress || recipientPlain !== cfg.siriusBridgeAddress.toUpperCase()) {
      return {
        statusCode: 422,
        body: {
          ok: false,
          code: 'WRONG_BRIDGE_ADDRESS',
          error: `Transfer recipient ${recipientPlain} !== bridge address ${cfg.siriusBridgeAddress}`,
        },
      };
    }

    const mosaics = Array.isArray(tx.mosaics) ? tx.mosaics : [];
    if (mosaics.length !== 1) {
      return {
        statusCode: 422,
        body: { ok: false, code: 'UNSUPPORTED_OR_MIXED_MOSAIC', error: `Expected exactly 1 mosaic, got ${mosaics.length}` },
      };
    }

    const mosaicHex = mosaicIdPairToHex(mosaics[0].id);
    const amountAtomic = uint64PairToBigInt(mosaics[0].amount);
    const matchedToken = Object.values(cfg.tokens).find(
      (t) => String(t.siriusMosaicId || '').toUpperCase() === mosaicHex
    );
    if (!matchedToken) {
      return {
        statusCode: 422,
        body: { ok: false, code: 'UNSUPPORTED_MOSAIC', error: `Mosaic ${mosaicHex} is not an allowlisted bridge token` },
      };
    }

    // Parse BSC:0x... memo (plain message type === 0)
    const msg = tx.message || {};
    const msgText = Number(msg.type) === 0 ? decodePlainMessageHex(msg.payload) : '';
    const memoCheck = bridgeQuorum.parseBscWithdrawMemo(msgText);
    if (!memoCheck.valid) {
      return {
        statusCode: 422,
        body: { ok: false, code: 'INVALID_WITHDRAW_MEMO', error: memoCheck.error || 'Missing valid BSC:0x... memo' },
      };
    }

    if (amountAtomic <= 0n || amountAtomic < matchedToken.minWithdrawAtomic) {
      return {
        statusCode: 422,
        body: { ok: false, code: 'AMOUNT_BELOW_MINIMUM', error: 'Burn amount below minimum withdrawal' },
      };
    }
    if (amountAtomic > matchedToken.maxSingleWithdrawAtomic) {
      return {
        statusCode: 422,
        body: { ok: false, code: 'EXCEEDS_SINGLE_CAP', error: 'Burn amount exceeds single withdrawal cap' },
      };
    }

    // Deterministic fee matching SiriusBridgeVault.quoteWithdrawFee
    const pctFeeAtomic = (amountAtomic * BigInt(matchedToken.feeBps) + 9999n) / 10_000n;
    const feeAtomic = pctFeeAtomic > matchedToken.minFeeAtomic ? pctFeeAtomic : matchedToken.minFeeAtomic;
    if (feeAtomic >= amountAtomic) {
      return { statusCode: 422, body: { ok: false, code: 'INVALID_FEE', error: 'Fee >= amount' } };
    }

    const amountWei = (amountAtomic * bridgeQuorum.BSC_TO_SIRIUS_SCALE).toString();
    const feeWei = (feeAtomic * bridgeQuorum.BSC_TO_SIRIUS_SCALE).toString();
    const tokenAddr = matchedToken.bscTokenAddress;
    const recipientEvm = memoCheck.address;

    const domain = {
      name: 'SiriusBridgeVault',
      version: '1',
      chainId: cfg.bscChainId,
      verifyingContract: cfg.vaultAddress,
    };
    const siriusTxHashBytes32 = `0x${cleanHash.toLowerCase()}`;

    // Local SQLite anti-equivocation journal check
    const existing = selectSignedStmt.get(cleanHash);
    if (existing) {
      const sameParams =
        existing.token.toLowerCase() === tokenAddr.toLowerCase() &&
        existing.recipient.toLowerCase() === recipientEvm.toLowerCase() &&
        existing.amount_wei === amountWei &&
        existing.fee_wei === feeWei;
      if (!sameParams) {
        return {
          statusCode: 409,
          body: {
            ok: false,
            code: 'CONFLICTING_RESIGN',
            error: `Refused conflicting parameters for already-signed burn ${cleanHash}`,
          },
        };
      }
      if (Number(existing.deadline) === finalDeadline) {
        return {
          statusCode: 200,
          body: {
            ok: true,
            cached: true,
            nodeName,
            signerAddress: wallet.address,
            signature: existing.signature,
            domain,
            types: bridgeQuorum.WITHDRAW_EIP712_TYPES,
            value: {
              siriusTxHash: siriusTxHashBytes32,
              token: tokenAddr,
              recipient: recipientEvm,
              amountWei,
              feeWei,
              deadline: String(finalDeadline),
            },
          },
        };
      }
      // Prevent arbitrary deadline-minting spam while the previously signed deadline still has >5 min left
      if (Number(existing.deadline) > nowSec + RESIGN_REFRESH_WINDOW_SEC) {
        return {
          statusCode: 409,
          body: {
            ok: false,
            code: 'DEADLINE_STILL_ACTIVE',
            error: `Existing signature for ${cleanHash} is still active until ${existing.deadline}`,
            existingDeadline: Number(existing.deadline),
          },
        };
      }
    }

    const typedValue = {
      siriusTxHash: siriusTxHashBytes32,
      token: tokenAddr,
      recipient: recipientEvm,
      amountWei: BigInt(amountWei),
      feeWei: BigInt(feeWei),
      deadline: BigInt(finalDeadline),
    };

    const signature = await wallet.signTypedData(domain, bridgeQuorum.WITHDRAW_EIP712_TYPES, typedValue);
    const nowMs = Date.now();
    upsertSignedStmt.run({
      sirius_tx_hash: cleanHash,
      token: tokenAddr,
      recipient: recipientEvm,
      amount_wei: amountWei,
      fee_wei: feeWei,
      deadline: finalDeadline,
      signature,
      created_at: existing ? existing.created_at : nowMs,
      updated_at: nowMs,
    });

    return {
      statusCode: 200,
      body: {
        ok: true,
        cached: false,
        nodeName,
        signerAddress: wallet.address,
        signature,
        domain,
        types: bridgeQuorum.WITHDRAW_EIP712_TYPES,
        value: {
          siriusTxHash: siriusTxHashBytes32,
          token: tokenAddr,
          recipient: recipientEvm,
          amountWei,
          feeWei,
          deadline: String(finalDeadline),
        },
      },
    };
  }

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && urlObj.pathname === '/health') {
        return sendJson(res, 200, {
          ok: true,
          nodeName,
          signerAddress: wallet.address,
          networkEnv: cfg.networkEnv,
          bscChainId: cfg.bscChainId,
          vaultAddress: cfg.vaultAddress,
          minSiriusConfirmations: cfg.minSiriusConfirmations,
          requiredAgreement: minRpcAgreement,
          distinctSiriusRpcHosts: distinctRpcUrls.length,
          forbiddenBurnSenders: forbiddenBurnSendersList,
          forbiddenBurnSenderRoles: {
            bridge: requiredBridgeAddr,
            hotFloat: requiredHotFloatAddr,
            coldIssuer: requiredColdIssuerAddr,
          },
        });
      }

      if (req.method === 'POST' && urlObj.pathname === '/sign-withdrawal') {
        const provided = req.headers['x-signer-auth'] || '';
        if (!timingSafeEqualStr(provided, authToken)) {
          return sendJson(res, 401, { ok: false, code: 'UNAUTHORIZED', error: 'Invalid X-Signer-Auth token' });
        }
        const body = await readJsonBody(req);
        const result = await verifyAndSignWithdrawal({
          siriusTxHash: body.siriusTxHash,
          deadline: body.deadline,
        });
        return sendJson(res, result.statusCode, result.body);
      }

      return sendJson(res, 404, { ok: false, code: 'NOT_FOUND', error: 'Not found' });
    } catch (err) {
      return sendJson(res, err.statusCode || 500, {
        ok: false,
        code: 'SIGNER_INTERNAL_ERROR',
        error: err.message || 'Internal error',
      });
    }
  });

  return {
    server,
    db,
    walletAddress: wallet.address,
    nodeName,
    forbiddenBurnSenders: forbiddenBurnSendersList,
    forbiddenBurnSenderRoles: {
      bridge: requiredBridgeAddr,
      hotFloat: requiredHotFloatAddr,
      coldIssuer: requiredColdIssuerAddr,
    },
    verifyAndSignWithdrawal,
    close: () =>
      new Promise((resolve) => {
        server.close(() => {
          try { db.close(); } catch (_) {}
          resolve();
        });
      }),
  };
}

if (require.main === module) {
  const port = Number(process.env.BSC_SIGNER_PORT || process.argv[2] || 7001);
  const host = process.env.BSC_SIGNER_HOST || '0.0.0.0';
  const instance = createBscEvmSignerServer();
  instance.server.listen(port, host, () => {
    console.log(
      `🔐 [${instance.nodeName}] Isolated BSC EVM Signer listening on ${host}:${port} ` +
        `(signer=${instance.walletAddress}, forbiddenBurnSenders=[${instance.forbiddenBurnSenders.join(', ')}])`
    );
  });
}

module.exports = {
  createBscEvmSignerServer,
  defaultFetchSiriusTxAndHeight,
  canonicalBurnFingerprint,
};
