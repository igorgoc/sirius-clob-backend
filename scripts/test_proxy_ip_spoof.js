#!/usr/bin/env node
/**
 * Proxy IP Spoofing & Rate-Limiter Verification Test (Item 4)
 *
 * 1. Offline unit checks (always run — safe for CI):
 *    - Verifies dashboard/server.js getClientIp() logic under:
 *      (a) Reverse proxy (Tailscale Funnel / Caddy): rightmost X-Forwarded-For IP wins
 *          over client-prepended spoofed X-Forwarded-For ("1.2.3.4, <real_ip>").
 *      (b) Cloudflare Tunnel (TRUST_CLOUDFLARE_PROXY=true): CF-Connecting-IP wins
 *          even if the attacker injects arbitrary X-Forwarded-For chains.
 *      (c) Rate limiter buckets requests by the resolved IP, NOT the spoofed header.
 *
 * 2. Live public URL probe (optional: pass --url https://...):
 *    - Sends requests carrying spoofed `X-Forwarded-For: 1.2.3.4` and `CF-Connecting-IP: 5.6.7.8`
 *      through the live public endpoint (Tailscale Funnel or Cloudflare Tunnel).
 *    - Verifies security gates remain enforced (403 on /api/clob/circuit-breaker & /api/admin/overview,
 *      401 on POST /api/bridge/circuit-breaker, 400 on unknown pair & bad balance key, 410 on legacy order).
 *    - Reports whether Cloudflare edge headers (cf-ray) are active and reminds operator to verify
 *      TRUST_CLOUDFLARE_PROXY=true after switching to Cloudflare Tunnel.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const net = require('net');
const path = require('path');

const { getClientIp: resolveClientIp } = require('../dashboard/client_ip');

function runUnitChecks() {
  // Confirm BOTH dashboard/server.js AND dashboard/ws_hub.js use shared dashboard/client_ip.js (Hunt #11 H-7 & M-5)
  const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'dashboard', 'server.js'), 'utf8');
  const wsSrc = fs.readFileSync(path.join(__dirname, '..', 'dashboard', 'ws_hub.js'), 'utf8');
  const ipSrc = fs.readFileSync(path.join(__dirname, '..', 'dashboard', 'client_ip.js'), 'utf8');
  assert.ok(serverSrc.includes("require('./client_ip')"), 'server.js must import shared getClientIp from ./client_ip');
  assert.ok(wsSrc.includes("require('./client_ip')"), 'ws_hub.js must import shared getClientIp from ./client_ip');
  assert.ok(ipSrc.includes("env.TRUST_CLOUDFLARE_PROXY === 'true'"), 'client_ip.js must gate cf-connecting-ip behind TRUST_CLOUDFLARE_PROXY');
  assert.ok(ipSrc.includes("headers['x-forwarded-for']"), 'client_ip.js must parse x-forwarded-for');
  assert.ok(ipSrc.includes('isTrustedProxyRemote'), 'client_ip.js must verify trusted proxy socket before trusting headers');
  assert.ok(ipSrc.includes('parts[parts.length - 1]'), 'client_ip.js must inspect only the rightmost XFF token');

  // 1. Reverse proxy (Tailscale Funnel): client spoofs 1.2.3.4, proxy appends real 198.51.100.42
  const reqFunnel = {
    headers: { 'x-forwarded-for': '1.2.3.4, 198.51.100.42', 'cf-connecting-ip': '5.6.7.8' },
    socket: { remoteAddress: '127.0.0.1' },
  };
  assert.strictEqual(
    resolveClientIp(reqFunnel, { TRUST_CLOUDFLARE_PROXY: 'false' }),
    '198.51.100.42',
    'Behind Tailscale Funnel, spoofed leftmost XFF (1.2.3.4) and forged CF-Connecting-IP (5.6.7.8) must be ignored'
  );

  // 2. Cloudflare Tunnel (TRUST_CLOUDFLARE_PROXY=true): CF-Connecting-IP overrides any spoofed XFF
  const reqCf = {
    headers: { 'x-forwarded-for': '1.2.3.4, 9.9.9.9', 'cf-connecting-ip': '203.0.113.77' },
    socket: { remoteAddress: '127.0.0.1' },
  };
  assert.strictEqual(
    resolveClientIp(reqCf, { TRUST_CLOUDFLARE_PROXY: 'true' }),
    '203.0.113.77',
    'Behind Cloudflare Tunnel with TRUST_CLOUDFLARE_PROXY=true, CF-Connecting-IP must win over XFF'
  );

  // 3. Direct non-proxied mode (TRUST_PROXY=false): ignores both XFF and CF headers
  assert.strictEqual(
    resolveClientIp(reqFunnel, { TRUST_PROXY: 'false', TRUST_CLOUDFLARE_PROXY: 'false' }),
    '127.0.0.1',
    'With TRUST_PROXY=false, socket remoteAddress must be used'
  );

  // 4. Rate-limiter bucket simulation: attacker rotating fake leftmost XFF still hits SAME rate bucket
  const buckets = new Map();
  const limit = 3;
  const hit = (fakeLeftIp) => {
    const ip = resolveClientIp(
      { headers: { 'x-forwarded-for': `${fakeLeftIp}, 198.51.100.42` }, socket: { remoteAddress: '127.0.0.1' } },
      {}
    );
    const n = (buckets.get(ip) || 0) + 1;
    buckets.set(ip, n);
    return { ip, allowed: n <= limit, count: n };
  };
  assert.strictEqual(hit('1.1.1.1').allowed, true);
  assert.strictEqual(hit('2.2.2.2').allowed, true);
  assert.strictEqual(hit('3.3.3.3').allowed, true);
  const fourth = hit('4.4.4.4');
  assert.strictEqual(fourth.ip, '198.51.100.42');
  assert.strictEqual(fourth.allowed, false, 'Rotating spoofed X-Forwarded-For must NOT bypass rate limiter');

  // 5. Malformed rightmost XFF must NOT walk backwards into client-spoofed leftmost IP
  assert.strictEqual(
    resolveClientIp(
      { headers: { 'x-forwarded-for': '1.2.3.4, unknown' }, socket: { remoteAddress: '127.0.0.1' } },
      { TRUST_CLOUDFLARE_PROXY: 'false' }
    ),
    '127.0.0.1',
    'Malformed trailing XFF must fall back to socket remoteAddress instead of trusting spoofed left IP'
  );

  // 6. Hex IPv4-mapped IPv6 (::ffff:7f00:1) unwraps to IPv4 and untrusted public remote ignores XFF
  assert.strictEqual(
    resolveClientIp(
      { headers: { 'x-forwarded-for': '198.51.100.99' }, socket: { remoteAddress: '::ffff:7f00:1' } },
      { TRUST_CLOUDFLARE_PROXY: 'false' }
    ),
    '198.51.100.99',
    'Hex IPv4-mapped loopback ::ffff:7f00:1 must unwrap to 127.0.0.1 trusted proxy'
  );
  assert.strictEqual(
    resolveClientIp(
      { headers: { 'x-forwarded-for': '1.2.3.4' }, socket: { remoteAddress: '2001:db8:abcd:1234::9999' } },
      { TRUST_CLOUDFLARE_PROXY: 'false' }
    ),
    '2001:0db8:abcd:1234::/64',
    'Public IPv6 client must NOT be trusted as proxy and must normalize to /64 prefix'
  );

  console.log('  ✅ Proxy IP spoofing & rate-limiter unit checks passed (6/6)');
}

async function runLiveProbe(baseUrl) {
  const cleanUrl = baseUrl.replace(/\/+$/, '');
  const spoofHeaders = {
    'X-Forwarded-For': '1.2.3.4',
    'CF-Connecting-IP': '5.6.7.8',
    'Content-Type': 'application/json',
  };

  console.log(`\n🔎 Running live spoofed X-Forwarded-For probe against: ${cleanUrl}`);
  console.log('   Injecting fake headers: X-Forwarded-For: 1.2.3.4, CF-Connecting-IP: 5.6.7.8\n');

  const healthRes = await fetch(`${cleanUrl}/api/clob/health`, { headers: spoofHeaders });
  const cfRay = healthRes.headers.get('cf-ray');
  const healthJson = await healthRes.json();
  assert.strictEqual(healthRes.status, 200, 'Health endpoint must return 200');
  assert.strictEqual(healthJson.ok, true, 'Health endpoint must return ok:true');
  console.log(`  ✅ GET /api/clob/health -> HTTP ${healthRes.status} (${JSON.stringify(healthJson)})`);
  console.log(`     Proxy detected: ${cfRay ? `Cloudflare Edge (cf-ray=${cfRay}) — ensure TRUST_CLOUDFLARE_PROXY=true` : 'Non-Cloudflare proxy (e.g. Tailscale Funnel) — rightmost X-Forwarded-For IP is used'}`);

  const checks = [
    { name: 'GET /api/clob/circuit-breaker (expect 403)', method: 'GET', path: '/api/clob/circuit-breaker', expectStatus: 403 },
    { name: 'GET /api/admin/overview (expect 403)', method: 'GET', path: '/api/admin/overview', expectStatus: 403 },
    { name: 'POST /api/bridge/circuit-breaker (expect 401)', method: 'POST', path: '/api/bridge/circuit-breaker', body: '{"tripped":false}', expectStatus: 401 },
    { name: 'POST /api/clob/order legacy (expect 410)', method: 'POST', path: '/api/clob/order', body: '{}', expectStatus: 410 },
    { name: 'GET /api/clob/balance bad 40-char key (expect 400)', method: 'GET', path: '/api/clob/balance?publicKey=' + 'z'.repeat(40), expectStatus: 400 },
    { name: 'POST /api/l1-exchange/quote unknown pair (expect 400)', method: 'POST', path: '/api/l1-exchange/quote', body: '{"pair":"doge_moon","side":"BUY","orderType":"LIMIT","amount":100,"limitPrice":0.01}', expectStatus: 400 },
  ];

  for (const c of checks) {
    const r = await fetch(`${cleanUrl}${c.path}`, {
      method: c.method,
      headers: spoofHeaders,
      body: c.body,
    });
    assert.strictEqual(r.status, c.expectStatus, `${c.name} returned HTTP ${r.status}`);
    console.log(`  ✅ ${c.name} -> HTTP ${r.status} (spoofed XFF could NOT bypass gate)`);
  }

  console.log('\n🎉 Live spoofed X-Forwarded-For & security gate probe PASSED (7/7).');
}

(async () => {
  runUnitChecks();
  const urlIdx = process.argv.indexOf('--url');
  if (urlIdx !== -1 && process.argv[urlIdx + 1]) {
    await runLiveProbe(process.argv[urlIdx + 1]);
  }
})().catch((err) => {
  console.error('❌ test_proxy_ip_spoof failed:', err.message);
  process.exit(1);
});
