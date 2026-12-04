/**
 * SiriusCLOB Real-Time WebSocket Streaming Hub (/ws/clob)
 *
 * Pushes low-latency (<50ms) orderbook depth, market trade fills, and private user events
 * with monotonic sequence numbers, ping/pong heartbeats, connection caps, and zero-waste diffing.
 */

const fs = require('fs');
const path = require('path');
const { WebSocketServer, WebSocket } = require('ws');
const testnet2Config = require('./testnet2_config');

const VALID_MARKETS = new Set(['xpx_usdt', 'xpx_bnb', 'bnb_usdt']);
const MAX_WS_CLIENTS = Math.max(20, Number(process.env.CLOB_MAX_WS_CLIENTS || 250));
const MAX_WS_CLIENTS_PER_IP = Math.max(2, Number(process.env.CLOB_MAX_WS_CLIENTS_PER_IP || 15));
const HEARTBEAT_INTERVAL_MS = 25000;
const WATCH_INTERVAL_MS = 1000;
const DRIVE_KEY_HEX = 'bd1d100a98c34f62e170a8395b4498dc1e730286f5a12c489b37d01562f0cb23';

const MAX_WS_BUFFERED_BYTES = 256 * 1024; // 256 KB per-socket backpressure cap (prevents slow-client RAM DoS)

function getClientIp(req) {
  const trustProxy =
    process.env.CLOB_TRUST_PROXY === 'true' ||
    (process.env.CLOB_TRUST_PROXY !== 'false' && Boolean(process.env.RENDER));
  const xff = trustProxy && req && req.headers && req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    // Use right-most proxy-appended IP (never the client-spoofable left-most entry)
    const parts = xff.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (parts.length > 0) return parts[parts.length - 1];
  }
  return String((req && req.socket && req.socket.remoteAddress) || 'unknown').toLowerCase();
}

function isWsOriginAllowed(req) {
  const allowListRaw = String(process.env.CLOB_WS_ALLOWED_ORIGINS || '').trim();
  if (!allowListRaw) return true;
  const origin = String((req && req.headers && req.headers.origin) || '').trim().toLowerCase();
  if (!origin) return process.env.CLOB_WS_ALLOW_EMPTY_ORIGIN === 'true';
  const allowed = allowListRaw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  return allowed.includes(origin);
}

function normalizeMarket(raw) {
  const s = String(raw || 'xpx_usdt').trim().toLowerCase().replace('/', '_');
  if (s === 'usdt_bnb') return 'bnb_usdt';
  return VALID_MARKETS.has(s) ? s : 'xpx_usdt';
}

function normalizePubKey(raw) {
  const s = String(raw || '').trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(s) ? s : null;
}

function attachClobWebSocketHub(httpServer, { clusterDir, clobApi, nativeL1Exchange = null, enrichTradeWithTimestamp }) {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 16 * 1024, // 16 KB client message cap
  });

  let seq = 0;
  let pendingUpgrades = 0;
  const clientsByIp = new Map();
  const pendingByIp = new Map();
  const lastDepthPayload = { xpx_usdt: '', xpx_bnb: '' };
  const lastTradesMeta = { xpx_usdt: '', xpx_bnb: '' };
  const lastTradesPayload = { xpx_usdt: [], xpx_bnb: [] };
  const lastL1DepthPayload = { xpx_usdt: '', xpx_bnb: '', bnb_usdt: '' };
  const lastL1TradesPayload = { xpx_usdt: '', xpx_bnb: '', bnb_usdt: '' };

  function nextSeq() {
    seq += 1;
    return seq;
  }

  function safeSend(ws, obj) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > MAX_WS_BUFFERED_BYTES) return;
    try {
      ws.send(JSON.stringify(obj));
    } catch (_) {}
  }

  function readDepthForMarket(market) {
    try {
      const parsed = clobApi.getMarketDepthSnapshot(market);
      if (parsed && Array.isArray(parsed.bids) && Array.isArray(parsed.asks)) {
        return parsed;
      }
    } catch (_) {}
    const baseHex = testnet2Config.XPX_MOSAIC_ID ? `0x${testnet2Config.XPX_MOSAIC_ID}` : '0x0DC67FBE1CAD29E3';
    const quoteRaw = market === 'xpx_bnb' ? testnet2Config.BNB_MOSAIC_ID : testnet2Config.USDT_MOSAIC_ID;
    const quoteHex = quoteRaw ? `0x${quoteRaw}` : '';
    return {
      base_mosaic_hex: baseHex,
      quote_mosaic_hex: quoteHex,
      best_bid: null,
      best_ask: null,
      bids: [],
      asks: [],
    };
  }

  function readTradesForMarket(market, limit = 100) {
    const tradesPath = path.join(clusterDir, 'node1', 'data', 'drives', DRIVE_KEY_HEX, 'drive', 'markets', market, 'trades.json');
    try {
      const st = fs.statSync(tradesPath);
      if (st.size > 2 * 1024 * 1024) {
        return { changed: false, trades: lastTradesPayload[market] || [] };
      }
      const metaKey = `${st.mtimeMs}:${st.size}`;
      if (lastTradesMeta[market] === metaKey && Array.isArray(lastTradesPayload[market])) {
        return { changed: false, trades: lastTradesPayload[market] };
      }
      const rawTrades = JSON.parse(fs.readFileSync(tradesPath, 'utf8'));
      if (Array.isArray(rawTrades)) {
        const totalLen = rawTrades.length;
        const enriched = rawTrades.map((t, idx) => {
          const { timestamp, time } = typeof enrichTradeWithTimestamp === 'function'
            ? enrichTradeWithTimestamp(t, idx, totalLen, market)
            : { timestamp: Number(t.timestamp) || Date.now(), time: '' };
          return { ...t, timestamp, time };
        });
        const recent = enriched.slice(-limit).reverse();
        lastTradesMeta[market] = metaKey;
        lastTradesPayload[market] = recent;
        return { changed: true, trades: recent };
      }
    } catch (_) {}
    return { changed: false, trades: lastTradesPayload[market] || [] };
  }

  function sendSnapshot(ws, market) {
    if (ws.subscribedMode === 'l1' && nativeL1Exchange) {
      Promise.all([
        nativeL1Exchange.getL1MarketDepth(market),
        nativeL1Exchange.getL1RecentTrades(market, { limit: 100 }),
      ])
        .then(([depth, trades]) => {
          if (!lastL1DepthPayload[market] && depth) {
            lastL1DepthPayload[market] = JSON.stringify(depth);
          }
          if (!lastL1TradesPayload[market] && Array.isArray(trades)) {
            lastL1TradesPayload[market] = JSON.stringify(trades);
          }
          safeSend(ws, {
            type: 'l1_snapshot',
            mode: 'l1',
            seq: nextSeq(),
            market,
            timestamp: Date.now(),
            depth,
            trades,
          });
        })
        .catch(() => {});
      return;
    }
    const depth = readDepthForMarket(market);
    const { trades } = readTradesForMarket(market, 100);
    safeSend(ws, {
      type: 'snapshot',
      mode: 'clob',
      seq: nextSeq(),
      market,
      timestamp: Date.now(),
      depth,
      trades,
    });
  }

  function broadcastL1MarketUpdate(rawMarket, preloadedDepth = null, preloadedTrades = null) {
    if (wss.clients.size === 0 || !nativeL1Exchange) return;
    const market = normalizeMarket(rawMarket);
    let hasL1Client = false;
    for (const c of wss.clients) {
      if (c.readyState === WebSocket.OPEN && c.subscribedMode === 'l1' && c.subscribedMarket === market) {
        hasL1Client = true;
        break;
      }
    }
    if (!hasL1Client) return;

    Promise.all([
      preloadedDepth ? Promise.resolve(preloadedDepth) : nativeL1Exchange.getL1MarketDepth(market),
      preloadedTrades ? Promise.resolve(preloadedTrades) : nativeL1Exchange.getL1RecentTrades(market, { limit: 100 }),
    ])
      .then(([depth, trades]) => {
        const depthJson = JSON.stringify(depth);
        const tradesJson = JSON.stringify(trades);
        const depthChanged = depthJson !== lastL1DepthPayload[market];
        const tradesChanged = tradesJson !== lastL1TradesPayload[market];
        if (!depthChanged && !tradesChanged) return;
        if (depthChanged) lastL1DepthPayload[market] = depthJson;
        if (tradesChanged) lastL1TradesPayload[market] = tradesJson;

        const now = Date.now();
        const depthFrame = depthChanged
          ? JSON.stringify({ type: 'l1_depth', mode: 'l1', seq: nextSeq(), market, timestamp: now, data: depth })
          : null;
        const tradesFrame = tradesChanged
          ? JSON.stringify({ type: 'l1_trades', mode: 'l1', seq: nextSeq(), market, timestamp: now, data: trades })
          : null;

        for (const client of wss.clients) {
          if (client.readyState !== WebSocket.OPEN) continue;
          if (client.subscribedMode !== 'l1' || client.subscribedMarket !== market) continue;
          if (client.bufferedAmount > MAX_WS_BUFFERED_BYTES) continue;
          try {
            if (depthFrame) client.send(depthFrame);
            if (tradesFrame) client.send(tradesFrame);
          } catch (_) {}
        }
      })
      .catch(() => {});
  }

  function broadcastMarketUpdate(rawMarket, { force = false } = {}) {
    if (wss.clients.size === 0) return;
    const market = normalizeMarket(rawMarket);

    const depth = readDepthForMarket(market);
    const depthJson = JSON.stringify(depth);
    const depthChanged = force || depthJson !== lastDepthPayload[market];
    if (depthChanged) {
      lastDepthPayload[market] = depthJson;
    }

    const { changed: tradesChanged, trades } = readTradesForMarket(market, 100);
    if (!depthChanged && !tradesChanged) return;

    const now = Date.now();
    const depthFrame = depthChanged ? JSON.stringify({ type: 'depth', seq: nextSeq(), market, timestamp: now, data: depth }) : null;
    const tradesFrame = tradesChanged ? JSON.stringify({ type: 'trades', seq: nextSeq(), market, timestamp: now, data: trades }) : null;

    for (const client of wss.clients) {
      if (client.readyState !== WebSocket.OPEN) continue;
      if (client.subscribedMode === 'l1') continue;
      if (client.subscribedMarket !== market) continue;
      if (client.bufferedAmount > MAX_WS_BUFFERED_BYTES) continue;
      try {
        if (depthFrame) client.send(depthFrame);
        if (tradesFrame) client.send(tradesFrame);
      } catch (_) {}
    }
  }

  function notifyUserEvent(publicKey, eventName, payload = {}) {
    const targetPk = normalizePubKey(publicKey);
    if (!targetPk || wss.clients.size === 0) return;
    const safePayload = payload && typeof payload === 'object' ? payload : {};
    const frame = JSON.stringify({
      type: 'user_event',
      seq: nextSeq(),
      event: String(eventName || 'update').slice(0, 48),
      timestamp: Date.now(),
      data: safePayload,
    });
    if (frame.length > 16384) return;
    for (const client of wss.clients) {
      if (client.readyState !== WebSocket.OPEN) continue;
      if (client.bufferedAmount > MAX_WS_BUFFERED_BYTES) continue;
      if (client.subscribedPublicKey === targetPk) {
        try {
          client.send(frame);
        } catch (_) {}
      }
    }
  }

  httpServer.on('upgrade', (req, socket, head) => {
    let pathname = '';
    try {
      const u = new URL(req.url || '/', 'http://localhost');
      pathname = u.pathname;
    } catch (_) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }

    if (pathname !== '/ws/clob') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }

    if (!isWsOriginAllowed(req)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    if (wss.clients.size + pendingUpgrades >= MAX_WS_CLIENTS) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
      socket.destroy();
      return;
    }

    const clientIp = getClientIp(req);
    if ((clientsByIp.get(clientIp) || 0) + (pendingByIp.get(clientIp) || 0) >= MAX_WS_CLIENTS_PER_IP) {
      socket.write('HTTP/1.1 429 Too Many Requests\r\n\r\n');
      socket.destroy();
      return;
    }

    // Reserve capacity slot atomically before async handleUpgrade to prevent burst races
    pendingUpgrades += 1;
    pendingByIp.set(clientIp, (pendingByIp.get(clientIp) || 0) + 1);
    let pendingReleased = false;
    const releasePending = () => {
      if (pendingReleased) return;
      pendingReleased = true;
      pendingUpgrades = Math.max(0, pendingUpgrades - 1);
      const nextPending = (pendingByIp.get(clientIp) || 1) - 1;
      if (nextPending <= 0) pendingByIp.delete(clientIp);
      else pendingByIp.set(clientIp, nextPending);
    };
    const releaseTimer = setTimeout(releasePending, 10000);
    if (releaseTimer.unref) releaseTimer.unref();
    const releasePendingAll = () => {
      clearTimeout(releaseTimer);
      releasePending();
    };
    socket.once('close', releasePendingAll);
    socket.once('error', releasePendingAll);

    try {
      wss.handleUpgrade(req, socket, head, (ws) => {
        releasePendingAll();
        ws._clientIp = clientIp;
        wss.emit('connection', ws, req);
      });
    } catch (_) {
      releasePendingAll();
      try { socket.destroy(); } catch (__) {}
    }
  });

  wss.on('connection', (ws, req) => {
    const clientIp = ws._clientIp || getClientIp(req);
    const curIpCount = clientsByIp.get(clientIp) || 0;
    if (wss.clients.size > MAX_WS_CLIENTS || curIpCount >= MAX_WS_CLIENTS_PER_IP) {
      try { ws.close(1013, 'Server capacity reached'); } catch (_) {}
      return;
    }
    clientsByIp.set(clientIp, curIpCount + 1);
    let ipReleased = false;
    const releaseClientIp = () => {
      if (ipReleased) return;
      ipReleased = true;
      const next = (clientsByIp.get(clientIp) || 1) - 1;
      if (next <= 0) clientsByIp.delete(clientIp);
      else clientsByIp.set(clientIp, next);
    };
    ws.on('close', releaseClientIp);
    ws.on('error', () => {
      releaseClientIp();
      try { ws.terminate(); } catch (_) {}
    });
    ws.isAlive = true;
    ws.subscribedMode = 'clob';
    ws.subscribedMarket = 'xpx_usdt';
    ws.subscribedPublicKey = null;
    ws.msgWindowStart = Date.now();
    ws.msgWindowCount = 0;

    try {
      const u = new URL(req.url || '/', 'http://localhost');
      const rawMode = String(u.searchParams.get('mode') || 'clob').trim().toLowerCase();
      ws.subscribedMode = rawMode === 'l1' ? 'l1' : 'clob';
      ws.subscribedMarket = normalizeMarket(u.searchParams.get('pair') || u.searchParams.get('market'));
      ws.subscribedPublicKey = normalizePubKey(u.searchParams.get('publicKey'));
    } catch (_) {}

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    ws.on('message', (raw) => {
      ws.isAlive = true;
      const now = Date.now();
      if (now - ws.msgWindowStart >= 1000) {
        ws.msgWindowStart = now;
        ws.msgWindowCount = 0;
      }
      ws.msgWindowCount += 1;
      if (ws.msgWindowCount > 10) return; // Per-socket DoS rate limit (max 10 msg/s)
      try {
        const msg = JSON.parse(raw.toString('utf8'));
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'ping') {
          safeSend(ws, { type: 'pong', timestamp: Date.now() });
          return;
        }
        if (msg.type === 'subscribe') {
          if (msg.mode !== undefined) {
            ws.subscribedMode = String(msg.mode || '').trim().toLowerCase() === 'l1' ? 'l1' : 'clob';
          }
          ws.subscribedMarket = normalizeMarket(msg.pair || msg.market || ws.subscribedMarket);
          if (msg.publicKey !== undefined) {
            ws.subscribedPublicKey = normalizePubKey(msg.publicKey);
          }
          sendSnapshot(ws, ws.subscribedMarket);
        }
      } catch (_) {}
    });

    sendSnapshot(ws, ws.subscribedMarket);
  });

  // Heartbeat loop: sever zombie sockets cleanly
  const heartbeatTimer = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        try { ws.terminate(); } catch (_) {}
        continue;
      }
      ws.isAlive = false;
      try { ws.ping(); } catch (_) {}
    }
  }, HEARTBEAT_INTERVAL_MS);
  if (heartbeatTimer.unref) heartbeatTimer.unref();

  // Legacy 1s change-detector: ONLY runs if a legacy mode='clob' client is connected
  // (zero disk I/O in Native L1 Exchange mode!)
  const watchTimer = setInterval(() => {
    if (wss.clients.size === 0) return;
    let hasLegacyClobClient = false;
    for (const ws of wss.clients) {
      if (ws.readyState === WebSocket.OPEN && ws.subscribedMode !== 'l1') {
        hasLegacyClobClient = true;
        break;
      }
    }
    if (!hasLegacyClobClient) return;
    broadcastMarketUpdate('xpx_usdt');
    broadcastMarketUpdate('xpx_bnb');
  }, WATCH_INTERVAL_MS);
  if (watchTimer.unref) watchTimer.unref();

  wss.on('close', () => {
    clearInterval(heartbeatTimer);
    clearInterval(watchTimer);
  });

  return {
    wss,
    broadcastMarketUpdate,
    broadcastL1MarketUpdate,
    notifyUserEvent,
    getClientCount: () => wss.clients.size,
  };
}

module.exports = {
  attachClobWebSocketHub,
};
