#!/usr/bin/env node
/**
 * Sirius DEX Standalone SDK — Runnable Make / Take / Replace / Cancel Example
 *
 * SECURITY NOTES:
 * - Quote inspection (`--action=inspect`) is strictly separated from signing/authorization.
 * - Every trade action (`make`, `take`, `take-2hop`, `replace`) REQUIRES explicit
 *   caller-approved `--amount=<decimal>` and `--price=<worst-case-limit-price>` flags
 *   (RC16-SDK-H-01: this CLI NEVER auto-derives a price from server depth or quotes!).
 * - Without `--broadcast`, this script still contacts the DEX API to fetch an unsigned
 *   quote ("dry-run" = no on-chain broadcast, NOT offline).
 * - For production integrations, load funded keys from an HSM / encrypted keystore /
 *   protected secret store — NEVER place funded private keys in source files, shell
 *   history, logs, or shared environment variables.
 *
 * Usage:
 *   # 1. Inspect orderbook (read-only, zero signing):
 *   node sdk/example_make_take.js --action=inspect --pair=xpx_usdt
 *
 *   # 2. Dry-run Make (POST_ONLY) with explicit caller-approved --amount & --price (NO broadcast):
 *   node sdk/example_make_take.js --action=make --pair=xpx_usdt --side=buy --amount=100 --price=0.00015
 *
 *   # 3. Live Make with explicit --broadcast and independent Sirius node confirmation:
 *   SIRIUS_TRADER_PRIVATE_KEY=<64-hex> \
 *   SIRIUS_DEX_API_BASE=https://sirius-server.tail4843ae.ts.net \
 *   node sdk/example_make_take.js --action=make --pair=xpx_usdt --side=buy --amount=100 --price=0.00015 \
 *     --broadcast --wait --sirius-nodes=https://api-2.testnet2.xpxsirius.io
 *
 *   # 4. Live Take 1-Hop (explicit worst-case --price ceiling for BUY / floor for SELL!):
 *   SIRIUS_TRADER_PRIVATE_KEY=<64-hex> \
 *   node sdk/example_make_take.js --action=take --pair=xpx_usdt --side=buy --amount=50 --price=0.0012 --broadcast
 *
 *   # 5. Live Take 2-Hop Atomic Swap (bnb_usdt) with explicit worst-case --price:
 *   SIRIUS_TRADER_PRIVATE_KEY=<64-hex> \
 *   node sdk/example_make_take.js --action=take-2hop --pair=bnb_usdt --side=buy --amount=0.001 --price=8000 --broadcast
 *
 *   # 6. Live Cancel (directly via Sirius L1 node PUT /transactions):
 *   SIRIUS_TRADER_PRIVATE_KEY=<64-hex> \
 *   node sdk/example_make_take.js --action=cancel --pair=xpx_usdt --side=buy \
 *     --broadcast --direct-node=https://api-2.testnet2.xpxsirius.io
 */

'use strict';

const crypto = require('crypto');
const { SiriusDexClient, toAtomicFloor, parsePositiveDecimalToRational } = require('./sirius_dex_sdk');

function parseArgs(argv) {
  const opts = {
    action: 'inspect',
    pair: 'xpx_usdt',
    side: 'buy',
    orderType: null,
    amount: null,
    price: null,
    duration: '57600',
    slippage: 2,
    maxUiFeeAtomic: '0',
    allowOneAtomicRounding: false,
    broadcast: false,
    wait: false,
    siriusNodes: [],
    directNode: null,
    confirmFatFinger: false,
    allowInsecureLocalhost: false,
    help: false,
  };
  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--broadcast') opts.broadcast = true;
    else if (arg === '--wait') opts.wait = true;
    else if (arg === '--confirm-fat-finger') opts.confirmFatFinger = true;
    else if (arg === '--allow-one-atomic-rounding') opts.allowOneAtomicRounding = true;
    else if (arg === '--allow-insecure-localhost') opts.allowInsecureLocalhost = true;
    else if (arg.startsWith('--action=')) opts.action = arg.slice('--action='.length).trim().toLowerCase();
    else if (arg.startsWith('--pair=')) opts.pair = arg.slice('--pair='.length).trim().toLowerCase();
    else if (arg.startsWith('--side=')) opts.side = arg.slice('--side='.length).trim().toLowerCase();
    else if (arg.startsWith('--order-type=')) opts.orderType = arg.slice('--order-type='.length).trim().toUpperCase();
    else if (arg.startsWith('--amount=')) opts.amount = arg.slice('--amount='.length).trim();
    else if (arg.startsWith('--price=')) opts.price = arg.slice('--price='.length).trim();
    else if (arg.startsWith('--duration=')) opts.duration = arg.slice('--duration='.length).trim();
    else if (arg.startsWith('--slippage=')) opts.slippage = Number(arg.slice('--slippage='.length));
    else if (arg.startsWith('--max-ui-fee-atomic=')) opts.maxUiFeeAtomic = arg.slice('--max-ui-fee-atomic='.length).trim();
    else if (arg.startsWith('--direct-node=')) opts.directNode = arg.slice('--direct-node='.length).trim();
    else if (arg.startsWith('--sirius-nodes=')) {
      opts.siriusNodes = arg
        .slice('--sirius-nodes='.length)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    }
  }
  return opts;
}

function printUsage() {
  console.log(`Sirius DEX SDK Example (100% Non-Custodial Native L1 CLOB)

Environment Variables:
  SIRIUS_DEX_API_BASE        DEX API base URL (HTTPS required on mainnet)
  SIRIUS_NETWORK             'testnet2' (default) or 'mainnet'
  SIRIUS_TRADER_PRIVATE_KEY  64-hex Sirius private key (REQUIRED only with --broadcast;
                             for production use an HSM/keystore instead of shell env)
  SIRIUS_USDT_MOSAIC_ID      16-hex Mainnet USDT mosaic ID (required on mainnet)
  SIRIUS_BNB_MOSAIC_ID       16-hex Mainnet BNB mosaic ID (required on mainnet)
  SIRIUS_NODE_URLS           Comma-separated trusted Sirius L1 nodes for independent confirmation

Flags:
  --action=<inspect|make|take|take-2hop|replace|cancel>   Action to run (default: inspect)
  --pair=<xpx_usdt|xpx_bnb|bnb_usdt>                      Trading pair (default: xpx_usdt)
  --side=<buy|sell>                                       Order side (default: buy)
  --order-type=<MARKET|LIMIT|IOC|POST_ONLY>               Override order type for take actions
  --amount=<decimal>                                      REQUIRED for make/take/take-2hop/replace
  --price=<decimal>                                       REQUIRED worst-case limit price for all trade actions
  --duration=<blocks>                                     Offer duration in blocks (1..57600, default: 57600)
  --slippage=<pct>                                        Max slippage % hint for router (default: 2)
  --max-ui-fee-atomic=<uint>                              Explicit caller max UI fee in atomic XPX (default: 0)
  --allow-one-atomic-rounding                             Opt-in: allow <= 1 atomic unit quantization slack
  --broadcast                                             Broadcast signed tx (default: dry-run, no broadcast)
  --wait                                                  Wait for confirmation (use --sirius-nodes on mainnet!)
  --sirius-nodes=<url1,url2>                              Trusted distinct Sirius L1 nodes for verification
  --direct-node=<url>                                     Announce directly to a Sirius L1 node (PUT /transactions)
  --confirm-fat-finger                                    Override BFT oracle fat-finger block if intentional
`);
}

function requireExplicitTradeAuthorization(opts) {
  if (!opts.amount) {
    throw new Error(
      `Refusing to execute --action=${opts.action} without explicit --amount=<decimal>. Run --action=inspect first to view the book.`
    );
  }
  if (!opts.price) {
    throw new Error(
      `Refusing to execute --action=${opts.action} without explicit caller-approved --price=<worst-case-limit-price>. ` +
        `Run --action=inspect first; this CLI never auto-derives prices from server depth.`
    );
  }
  // Validate exact decimal format BEFORE touching any network endpoint or signer
  toAtomicFloor(opts.amount, 6);
  parsePositiveDecimalToRational(opts.price, '--price');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printUsage();
    return;
  }

  const apiBase = process.env.SIRIUS_DEX_API_BASE || 'https://sirius-server.tail4843ae.ts.net';
  const network = process.env.SIRIUS_NETWORK || 'testnet2';
  const envNodes = String(process.env.SIRIUS_NODE_URLS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const siriusNodeUrls = opts.siriusNodes.length > 0 ? opts.siriusNodes : envNodes;

  const client = new SiriusDexClient({
    apiBase,
    network,
    usdtMosaicId: process.env.SIRIUS_USDT_MOSAIC_ID || undefined,
    bnbMosaicId: process.env.SIRIUS_BNB_MOSAIC_ID || undefined,
    feeCollectorAddresses: process.env.SIRIUS_FEE_COLLECTOR_ADDRESS
      ? [process.env.SIRIUS_FEE_COLLECTOR_ADDRESS]
      : undefined,
    siriusNodeUrls,
    allowInsecureLocalhost: opts.allowInsecureLocalhost,
  });

  if (['make', 'take', 'take-2hop', 'replace'].includes(opts.action)) {
    requireExplicitTradeAuthorization(opts);
  }

  const envPrivKey = String(process.env.SIRIUS_TRADER_PRIVATE_KEY || '').trim();
  if (opts.broadcast && !envPrivKey) {
    throw new Error('Refusing to --broadcast without SIRIUS_TRADER_PRIVATE_KEY set in environment.');
  }
  const privKeyHex = envPrivKey || crypto.randomBytes(32).toString('hex');
  const isEphemeralKey = !envPrivKey;
  const signer = SiriusDexClient.accountFromPrivateKey(privKeyHex, network);

  console.log('=== Sirius DEX SDK Session ===');
  console.log(`API Base     : ${client.apiBase}`);
  console.log(`Network      : ${network} (type=${client.netCfg.networkType})`);
  console.log(`Signer Addr  : ${signer.address.plain()}${isEphemeralKey ? ' (ephemeral dry-run key)' : ''}`);
  console.log(
    `Action       : ${opts.action} | Pair: ${opts.pair} | Mode: ${
      opts.broadcast ? 'LIVE BROADCAST' : 'DRY-RUN (queries API, NO broadcast)'
    }`
  );
  console.log('');

  // 1. Inspect market state
  const [info, depth, ticker] = await Promise.all([
    client.getInfo(),
    client.getDepth(opts.pair),
    client.getTicker(opts.pair),
  ]);
  console.log(`[Market] ${depth.symbol || opts.pair.toUpperCase()} @ block ${depth.block_height}`);
  console.log(`  Active Sirius Node : ${info.activeNodeUrl} (WS: ${info.wsConnected})`);
  console.log(`  Best Bid / Ask     : ${depth.best_bid_float ?? 'none'} / ${depth.best_ask_float ?? 'none'}`);
  console.log(`  24h Last / Volume  : ${ticker.lastPrice ?? 'none'} / ${ticker.volumeBase24h ?? 0}`);

  if (!isEphemeralKey) {
    const [bal, offers] = await Promise.all([
      client.getOnchainBalance(signer.address.plain()),
      client.getOffers(signer.publicKey, opts.pair === 'bnb_usdt' ? null : opts.pair),
    ]);
    console.log(`  Account XPX Bal    : ${bal.balances?.xpx ?? 'n/a'} | Active L1 Offers: ${(offers.offers || []).length}`);
  }

  if (opts.action === 'inspect') {
    console.log(
      '\n[Done] Inspection complete. To dry-run or submit a trade, pass explicit --amount=<decimal> and --price=<limitPrice>.'
    );
    return;
  }

  // 2. Dry-Run Path: Build Plan -> Verify Explicit Caller Bounds -> Sign Locally (NO broadcast)
  if (!opts.broadcast) {
    console.log('\n[Dry-Run] Requesting unsigned txPlan, verifying explicit caller bounds, and signing locally...');
    if (opts.action === 'cancel') {
      const planRes = await client.buildCancelPlan({ account: signer.publicKey, pair: opts.pair, side: opts.side });
      const signed = client.signPlan(signer, planRes.txPlan, {
        intent: 'CANCEL',
        pair: opts.pair,
        side: opts.side.toUpperCase(),
      });
      console.log(`  [OK] Signed CANCEL locally! Hash=${signed.hash} | PayloadBytes=${signed.payload.length / 2}`);
      console.log('  Re-run with --broadcast and SIRIUS_TRADER_PRIVATE_KEY to submit on-chain.');
      return;
    }

    if (opts.action === 'replace') {
      const planRes = await client.buildReplacePlan({
        account: signer.publicKey,
        pair: opts.pair,
        side: opts.side,
        baseAmount: opts.amount,
        limitPrice: opts.price,
        durationBlocks: Number(opts.duration),
        orderType: 'POST_ONLY',
        confirmFatFinger: opts.confirmFatFinger,
      });
      const signed = client.signPlan(signer, planRes.txPlan, {
        intent: 'TRADE',
        pair: opts.pair,
        side: opts.side.toUpperCase(),
        orderType: 'POST_ONLY',
        limitPrice: opts.price,
        requestedBaseAtomic: toAtomicFloor(opts.amount, 6),
        allowReplace: true,
        expectedDurationBlocks: opts.duration,
        maxUiFeeAtomic: 0n,
        allowOneAtomicUnitRounding: opts.allowOneAtomicRounding,
      });
      console.log(`  [OK] Signed ATOMIC REPLACE locally! Hash=${signed.hash} | Bundle=${planRes.txPlan.bundleType}`);
      console.log('  Re-run with --broadcast and SIRIUS_TRADER_PRIVATE_KEY to submit on-chain.');
      return;
    }

    const pair = opts.action === 'take-2hop' ? 'bnb_usdt' : opts.pair;
    const orderType = opts.action === 'make' ? 'POST_ONLY' : opts.orderType || 'MARKET';
    const quote = await client.quoteOrder({
      pair,
      side: opts.side,
      orderType,
      baseAmount: opts.amount,
      limitPrice: orderType === 'MARKET' && pair !== 'bnb_usdt' ? undefined : opts.price,
      takerPublicKey: signer.publicKey,
      maxSlippagePct: opts.slippage,
      durationBlocks: orderType === 'MARKET' || orderType === 'IOC' ? undefined : Number(opts.duration),
      confirmFatFinger: opts.confirmFatFinger,
    });
    const signed = client.signPlan(signer, quote.txPlan, {
      intent: 'TRADE',
      pair,
      side: opts.side.toUpperCase(),
      orderType,
      limitPrice: opts.price,
      requestedBaseAtomic: toAtomicFloor(opts.amount, 6),
      expectedDurationBlocks: orderType === 'MARKET' || orderType === 'IOC' || pair === 'bnb_usdt' ? null : opts.duration,
      maxUiFeeAtomic: opts.maxUiFeeAtomic,
      allowOneAtomicUnitRounding: opts.allowOneAtomicRounding,
    });
    console.log(`  [OK] Quote verified against explicit limitPrice=${opts.price} & signed locally!`);
    console.log(`  Bundle Type    : ${quote.txPlan.bundleType} (${quote.txPlan.transactions.length} inner tx descriptor(s))`);
    console.log(`  Est. Max Fee   : ${quote.summary?.estimatedMaxFeeXpx ?? 'n/a'} XPX`);
    console.log(`  Signed Tx Hash : ${signed.hash}`);
    console.log(`  Payload Bytes  : ${signed.payload.length / 2} bytes (NOT broadcast — dry-run only)`);
    console.log('  Re-run with --broadcast and SIRIUS_TRADER_PRIVATE_KEY to submit on-chain.');
    return;
  }

  // 3. Live Broadcast Path (uses high-level SDK methods with explicit caller bounds)
  let result;
  if (opts.action === 'make') {
    result = await client.makeOrder(signer, {
      pair: opts.pair,
      side: opts.side,
      baseAmount: opts.amount,
      limitPrice: opts.price,
      durationBlocks: opts.duration,
      replaceExisting: true,
      allowOneAtomicUnitRounding: opts.allowOneAtomicRounding,
      confirmFatFinger: opts.confirmFatFinger,
      waitForConfirm: opts.wait,
      directSiriusNodeUrl: opts.directNode,
    });
  } else if (opts.action === 'replace') {
    result = await client.replaceOrder(signer, {
      pair: opts.pair,
      side: opts.side,
      baseAmount: opts.amount,
      limitPrice: opts.price,
      durationBlocks: opts.duration,
      orderType: 'POST_ONLY',
      allowOneAtomicUnitRounding: opts.allowOneAtomicRounding,
      confirmFatFinger: opts.confirmFatFinger,
      waitForConfirm: opts.wait,
      directSiriusNodeUrl: opts.directNode,
    });
  } else if (opts.action === 'take' || opts.action === 'take-2hop') {
    result = await client.takeOrder(signer, {
      pair: opts.action === 'take-2hop' ? 'bnb_usdt' : opts.pair,
      side: opts.side,
      baseAmount: opts.amount,
      orderType: opts.orderType || 'MARKET',
      limitPrice: opts.price,
      maxSlippagePct: opts.slippage,
      maxUiFeeAtomic: opts.maxUiFeeAtomic,
      allowOneAtomicUnitRounding: opts.allowOneAtomicRounding,
      confirmFatFinger: opts.confirmFatFinger,
      waitForConfirm: opts.wait,
      directSiriusNodeUrl: opts.directNode,
    });
  } else if (opts.action === 'cancel') {
    result = await client.cancelOrder(signer, {
      pair: opts.pair,
      side: opts.side,
      waitForConfirm: opts.wait,
      directSiriusNodeUrl: opts.directNode,
    });
  } else {
    throw new Error(`Unknown --action=${opts.action} (expected inspect|make|take|take-2hop|replace|cancel)`);
  }

  console.log('\n=== Broadcast Acceptance (finalized=false until verified on-chain) ===');
  console.log(`  Tx Hash      : ${result.hash}`);
  console.log(`  Broadcast    : ${JSON.stringify(result.broadcast)}`);
  if (result.confirmation) {
    console.log(
      `  Confirmation : status=${result.confirmation.status} trustModel=${result.confirmation.trustModel} ` +
        `verifiedOnChain=${result.confirmation.verifiedOnChain} height=${result.confirmation.height ?? 'n/a'}`
    );
  }
}

main().catch((err) => {
  console.error(`\n[ERROR] ${err.message}`);
  if (err.code) console.error(`  code: ${err.code}`);
  if (err.name === 'SiriusSubmissionError') {
    console.error(`  phase           : ${err.phase}`);
    console.error(`  submissionState : ${err.submissionState}`);
    console.error(`  recoveryHash    : ${err.hash}`);
    console.error('  NOTE: Do NOT re-sign a new order while submissionState is UNKNOWN or ACCEPTED_UNCONFIRMED; verify recoveryHash on-chain first.');
  }
  process.exit(1);
});
