#!/usr/bin/env node
/**
 * Sirius DEX Standalone SDK — Runnable Make / Take / Replace / Cancel Example
 *
 * SAFE BY DEFAULT (DRY-RUN):
 *   Without `--broadcast`, this script queries live market data, requests an unsigned L1
 *   transaction plan, runs full local client-side security verification, signs locally with
 *   `tsjs-xpx-chain-sdk`, and prints the signed transaction hash WITHOUT broadcasting!
 *
 * Usage:
 *   # 1. Inspect orderbook + dry-run local signing (zero funds touched, ephemeral key):
 *   node sdk/example_make_take.js --action=make --pair=xpx_usdt --side=buy --amount=100 --price=0.00025
 *
 *   # 2. Live Make (POST_ONLY resting order) with your own private key from env:
 *   SIRIUS_TRADER_PRIVATE_KEY=<64-hex> \
 *   SIRIUS_DEX_API_BASE=https://sirius-server.tail4843ae.ts.net \
 *   node sdk/example_make_take.js --action=make --pair=xpx_usdt --side=buy --amount=100 --price=0.00025 --broadcast --wait
 *
 *   # 3. Live Atomic 1-Block Replace (RemoveExchangeOffer + AddExchangeOffer):
 *   SIRIUS_TRADER_PRIVATE_KEY=<64-hex> \
 *   node sdk/example_make_take.js --action=replace --pair=xpx_usdt --side=buy --amount=150 --price=0.00026 --broadcast
 *
 *   # 4. Live Take 1-Hop (MARKET or LIMIT sweep) or 2-Hop Atomic Swap (bnb_usdt):
 *   SIRIUS_TRADER_PRIVATE_KEY=<64-hex> \
 *   node sdk/example_make_take.js --action=take --pair=xpx_usdt --side=buy --amount=50 --broadcast
 *   SIRIUS_TRADER_PRIVATE_KEY=<64-hex> \
 *   node sdk/example_make_take.js --action=take-2hop --pair=bnb_usdt --side=buy --amount=0.01 --broadcast
 *
 *   # 5. Live Cancel resting offer:
 *   SIRIUS_TRADER_PRIVATE_KEY=<64-hex> \
 *   node sdk/example_make_take.js --action=cancel --pair=xpx_usdt --side=buy --broadcast
 *
 *   # 6. Optional: Broadcast directly to any Sirius L1 node (bypassing DEX relay):
 *   node sdk/example_make_take.js --action=make ... --broadcast --direct-node=https://api-2.testnet2.xpxsirius.io
 */

'use strict';

const crypto = require('crypto');
const { SiriusDexClient, toAtomicFloor } = require('./sirius_dex_sdk');

function parseArgs(argv) {
  const opts = {
    action: 'inspect',
    pair: 'xpx_usdt',
    side: 'buy',
    amount: 100,
    price: null,
    duration: 57600,
    slippage: 2,
    broadcast: false,
    wait: false,
    directNode: null,
    confirmFatFinger: false,
    help: false,
  };
  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--broadcast') opts.broadcast = true;
    else if (arg === '--wait') opts.wait = true;
    else if (arg === '--confirm-fat-finger') opts.confirmFatFinger = true;
    else if (arg.startsWith('--action=')) opts.action = arg.slice('--action='.length).trim().toLowerCase();
    else if (arg.startsWith('--pair=')) opts.pair = arg.slice('--pair='.length).trim().toLowerCase();
    else if (arg.startsWith('--side=')) opts.side = arg.slice('--side='.length).trim().toLowerCase();
    else if (arg.startsWith('--amount=')) opts.amount = Number(arg.slice('--amount='.length));
    else if (arg.startsWith('--price=')) opts.price = Number(arg.slice('--price='.length));
    else if (arg.startsWith('--duration=')) opts.duration = Number(arg.slice('--duration='.length));
    else if (arg.startsWith('--slippage=')) opts.slippage = Number(arg.slice('--slippage='.length));
    else if (arg.startsWith('--direct-node=')) opts.directNode = arg.slice('--direct-node='.length).trim();
  }
  return opts;
}

function printUsage() {
  console.log(`Sirius DEX SDK Example (100% Non-Custodial Native L1 CLOB)

Environment Variables:
  SIRIUS_DEX_API_BASE        DEX API base URL (default: https://sirius-server.tail4843ae.ts.net)
  SIRIUS_NETWORK             'testnet2' (default) or 'mainnet'
  SIRIUS_TRADER_PRIVATE_KEY  64-hex Sirius private key (REQUIRED only with --broadcast)
  SIRIUS_USDT_MOSAIC_ID      16-hex Mainnet USDT mosaic ID (required on mainnet for xpx_usdt/bnb_usdt)
  SIRIUS_BNB_MOSAIC_ID       16-hex Mainnet BNB mosaic ID (required on mainnet for xpx_bnb/bnb_usdt)

Flags:
  --action=<inspect|make|take|take-2hop|replace|cancel>   Action to run (default: inspect)
  --pair=<xpx_usdt|xpx_bnb|bnb_usdt>                      Trading pair (default: xpx_usdt)
  --side=<buy|sell>                                       Order side (default: buy)
  --amount=<number>                                       Base quantity (XPX or BNB for bnb_usdt)
  --price=<number>                                        Limit price (quote per 1 base)
  --duration=<blocks>                                     Offer duration in blocks (1..57600, default: 57600)
  --slippage=<pct>                                        Max slippage % for market takes (default: 2)
  --broadcast                                             Actually broadcast signed tx (default: safe dry-run)
  --wait                                                  Poll /tx-status until Sirius L1 block confirmation
  --direct-node=<url>                                     Announce directly to a Sirius L1 node (PUT /transactions)
  --confirm-fat-finger                                    Override BFT oracle fat-finger block if intentional
`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printUsage();
    return;
  }

  const apiBase = process.env.SIRIUS_DEX_API_BASE || 'https://sirius-server.tail4843ae.ts.net';
  const network = process.env.SIRIUS_NETWORK || 'testnet2';
  const client = new SiriusDexClient({
    apiBase,
    network,
    usdtMosaicId: process.env.SIRIUS_USDT_MOSAIC_ID || undefined,
    bnbMosaicId: process.env.SIRIUS_BNB_MOSAIC_ID || undefined,
    feeCollectorAddresses: process.env.SIRIUS_FEE_COLLECTOR_ADDRESS
      ? [process.env.SIRIUS_FEE_COLLECTOR_ADDRESS]
      : undefined,
  });

  // Load trader key from env, or synthesize a throwaway key for safe dry-run demonstrations
  const envPrivKey = String(process.env.SIRIUS_TRADER_PRIVATE_KEY || '').trim();
  if (opts.broadcast && !envPrivKey) {
    throw new Error('Refusing to --broadcast without SIRIUS_TRADER_PRIVATE_KEY set in environment.');
  }
  const privKeyHex = envPrivKey || crypto.randomBytes(32).toString('hex');
  const isEphemeralKey = !envPrivKey;
  const signer = SiriusDexClient.accountFromPrivateKey(privKeyHex, network);

  console.log('=== Sirius DEX SDK Session ===');
  console.log(`API Base     : ${apiBase}`);
  console.log(`Network      : ${network} (type=${client.netCfg.networkType})`);
  console.log(`Signer Addr  : ${signer.address.plain()}${isEphemeralKey ? ' (ephemeral dry-run key)' : ''}`);
  console.log(`Action       : ${opts.action} | Pair: ${opts.pair} | Mode: ${opts.broadcast ? 'LIVE BROADCAST' : 'SAFE DRY-RUN'}`);
  console.log('');

  // 1. Always inspect live market state first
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
      client.getOnchainBalance(signer.publicKey),
      client.getOffers(signer.publicKey, opts.pair === 'bnb_usdt' ? null : opts.pair),
    ]);
    console.log(`  Account XPX Bal    : ${bal.balances?.xpx ?? 'n/a'} | Active L1 Offers: ${(offers.offers || []).length}`);
  }

  if (opts.action === 'inspect') {
    console.log('\n[Done] Market inspection complete. Pass --action=make|take|take-2hop|replace|cancel to build & sign a tx.');
    return;
  }

  // Pick a sensible default limit price for dry-runs when --price is omitted
  const defaultRefPrice =
    opts.side === 'buy'
      ? Number(depth.best_bid_float || depth.best_ask_float || 0.00025) * 0.99
      : Number(depth.best_ask_float || depth.best_bid_float || 0.0003) * 1.01;
  const effectivePrice = opts.price && opts.price > 0 ? opts.price : Number(defaultRefPrice.toPrecision(6));

  // 2. Dry-Run Path: Build Plan -> Verify Bounds -> Sign Locally (NO broadcast)
  if (!opts.broadcast) {
    console.log('\n[Dry-Run] Requesting unsigned txPlan, running client-side verification, and signing locally...');
    if (opts.action === 'cancel') {
      const planRes = await client.buildCancelPlan({ account: signer.publicKey, pair: opts.pair, side: opts.side });
      const signed = client.signPlan(signer, planRes.txPlan, {
        intent: 'CANCEL',
        pair: opts.pair,
        side: opts.side.toUpperCase(),
      });
      console.log(`  [OK] Signed CANCEL locally! Hash=${signed.hash} | PayloadBytes=${signed.payload.length / 2}`);
      console.log('  Re-run with --broadcast and SIRIUS_TRADER_PRIVATE_KEY to announce on Sirius L1.');
      return;
    }

    if (opts.action === 'replace') {
      const planRes = await client.buildReplacePlan({
        account: signer.publicKey,
        pair: opts.pair,
        side: opts.side,
        baseAmount: opts.amount,
        limitPrice: effectivePrice,
        durationBlocks: opts.duration,
        orderType: 'POST_ONLY',
        confirmFatFinger: opts.confirmFatFinger,
      });
      const signed = client.signPlan(signer, planRes.txPlan, {
        intent: 'TRADE',
        pair: opts.pair,
        side: opts.side.toUpperCase(),
        orderType: 'POST_ONLY',
        limitPrice: effectivePrice,
        requestedBaseAtomic: toAtomicFloor(opts.amount, 6),
        allowReplace: true,
        expectedDurationBlocks: opts.duration,
      });
      console.log(`  [OK] Signed ATOMIC REPLACE locally! Hash=${signed.hash} | Bundle=${planRes.txPlan.bundleType}`);
      console.log('  Re-run with --broadcast and SIRIUS_TRADER_PRIVATE_KEY to announce on Sirius L1.');
      return;
    }

    const pair = opts.action === 'take-2hop' ? 'bnb_usdt' : opts.pair;
    const orderType = opts.action === 'make' ? 'POST_ONLY' : opts.price ? 'LIMIT' : 'MARKET';
    const quote = await client.quoteOrder({
      pair,
      side: opts.side,
      orderType,
      baseAmount: opts.amount,
      limitPrice: orderType === 'MARKET' ? undefined : effectivePrice,
      takerPublicKey: signer.publicKey,
      maxSlippagePct: opts.slippage,
      durationBlocks: orderType === 'MARKET' ? undefined : opts.duration,
      confirmFatFinger: opts.confirmFatFinger,
    });
    const boundPrice =
      orderType === 'MARKET'
        ? Number(quote.summary?.worstFillPrice || quote.summary?.averageFillPrice) *
          (opts.side === 'buy' ? 1 + opts.slippage / 100 : Math.max(0.0001, 1 - opts.slippage / 100))
        : effectivePrice;
    const signed = client.signPlan(signer, quote.txPlan, {
      intent: 'TRADE',
      pair,
      side: opts.side.toUpperCase(),
      orderType,
      limitPrice: boundPrice,
      requestedBaseAtomic: toAtomicFloor(opts.amount, 6),
      expectedDurationBlocks: orderType === 'MARKET' || pair === 'bnb_usdt' ? null : opts.duration,
    });
    console.log(`  [OK] Quote verified & signed locally!`);
    console.log(`  Bundle Type    : ${quote.txPlan.bundleType} (${quote.txPlan.transactions.length} inner tx descriptor(s))`);
    console.log(`  Est. Max Fee   : ${quote.summary?.estimatedMaxFeeXpx ?? 'n/a'} XPX`);
    console.log(`  Signed Tx Hash : ${signed.hash}`);
    console.log(`  Payload Bytes  : ${signed.payload.length / 2} bytes (NOT broadcast — dry-run only)`);
    console.log('  Re-run with --broadcast and SIRIUS_TRADER_PRIVATE_KEY to submit on-chain.');
    return;
  }

  // 3. Live Broadcast Path (uses the high-level one-call SDK methods)
  let result;
  if (opts.action === 'make') {
    result = await client.makeOrder(signer, {
      pair: opts.pair,
      side: opts.side,
      baseAmount: opts.amount,
      limitPrice: effectivePrice,
      durationBlocks: opts.duration,
      replaceExisting: true,
      confirmFatFinger: opts.confirmFatFinger,
      waitForConfirm: opts.wait,
      directSiriusNodeUrl: opts.directNode,
    });
  } else if (opts.action === 'replace') {
    result = await client.replaceOrder(signer, {
      pair: opts.pair,
      side: opts.side,
      baseAmount: opts.amount,
      limitPrice: effectivePrice,
      durationBlocks: opts.duration,
      orderType: 'POST_ONLY',
      confirmFatFinger: opts.confirmFatFinger,
      waitForConfirm: opts.wait,
      directSiriusNodeUrl: opts.directNode,
    });
  } else if (opts.action === 'take' || opts.action === 'take-2hop') {
    result = await client.takeOrder(signer, {
      pair: opts.action === 'take-2hop' ? 'bnb_usdt' : opts.pair,
      side: opts.side,
      baseAmount: opts.amount,
      orderType: opts.price ? 'LIMIT' : 'MARKET',
      limitPrice: opts.price || undefined,
      maxSlippagePct: opts.slippage,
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

  console.log('\n=== Broadcast Result ===');
  console.log(`  Tx Hash      : ${result.hash}`);
  console.log(`  Broadcast    : ${JSON.stringify(result.broadcast)}`);
  if (result.confirmation) {
    console.log(`  Confirmed    : height=${result.confirmation.height} status=${result.confirmation.status}`);
  }
}

main().catch((err) => {
  console.error(`\n[ERROR] ${err.message}`);
  if (err.code) console.error(`  code: ${err.code}`);
  process.exit(1);
});
