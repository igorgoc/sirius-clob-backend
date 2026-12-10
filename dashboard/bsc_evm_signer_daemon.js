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

async function defaultFetchSiriusTxAndHeight(rpcUrl, cleanHash) {
  const base = String(rpcUrl || '').replace(/\/$/, '');
  if (!base) throw new Error('SIRIUS_SIGNER_RPC_URL is not configured');

  const [txRes, heightRes] = await Promise.all([
    fetch(`${base}/transactions/confirmed/${cleanHash}`, { signal: AbortSignal.timeout(8000) }),
    fetch(`${base}/chain/height`, { signal: AbortSignal.timeout(8000) }),
  ]);

  if (txRes.status === 404) {
    return { tx: null, chainHeight: 0 };
  }
  if (!txRes.ok) {
    throw new Error(`Sirius RPC /transaction HTTP ${txRes.status}`);
  }
  if (!heightRes.ok) {
    throw new Error(`Sirius RPC /chain/height HTTP ${heightRes.status}`);
  }
  const txJson = await txRes.json();
  const heightJson = await heightRes.json();
  const chainHeight = Number(uint64PairToBigInt(heightJson?.height));
  return { tx: txJson, chainHeight };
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

  const siriusRpcUrl =
    options.siriusRpcUrl ||
    process.env.SIRIUS_SIGNER_RPC_URL ||
    (cfg.isMainnet ? 'https://arcturus.xpxsirius.io' : 'https://api-2.testnet2.xpxsirius.io');

  const fetchSiriusTxAndHeight =
    options.fetchSiriusTxAndHeight || ((cleanHash) => defaultFetchSiriusTxAndHeight(siriusRpcUrl, cleanHash));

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

    const txHeight = Number(uint64PairToBigInt(txWrap.meta.height));
    const confirmations = txHeight > 0 && chainHeight >= txHeight ? chainHeight - txHeight + 1 : 0;
    if (txHeight <= 0 || confirmations < cfg.minSiriusConfirmations) {
      return {
        statusCode: 409,
        body: {
          ok: false,
          code: 'PENDING_FINALITY',
          error: `Burn has ${confirmations}/${cfg.minSiriusConfirmations} Sirius confirmations`,
          confirmations,
          requiredConfirmations: cfg.minSiriusConfirmations,
        },
      };
    }

    const tx = txWrap.transaction;
    // Catapult TransferTransaction type = 16724 (0x4154)
    if (Number(tx.type) !== 16724) {
      return { statusCode: 422, body: { ok: false, code: 'INVALID_TX_TYPE', error: 'Not a Sirius TransferTransaction' } };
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
      `🔐 [${instance.nodeName}] Isolated BSC EVM Signer listening on ${host}:${port} (signer=${instance.walletAddress})`
    );
  });
}

module.exports = {
  createBscEvmSignerServer,
};
