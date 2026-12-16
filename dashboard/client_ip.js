'use strict';

const net = require('net');

/**
 * Shared Proxy-Aware Client IP Extraction & IPv6 /64 Bucket Normalization (Hunt #11 H-7 & M-5)
 *
 * Security invariants:
 *  1. Only trusts CF-Connecting-IP / X-Forwarded-For when the direct TCP socket peer is a trusted
 *     local or private proxy (loopback 127.0.0.0/8, ::1, RFC1918, Tailscale CGNAT 100.64.0.0/10,
 *     or IPv6 ULA fc00::/7 / link-local fe80::/10). Prevents spoofing if port 8088 is ever exposed directly.
 *  2. Walks X-Forwarded-For right-to-left (proxy-appended client IP, never client-prepended spoof).
 *  3. Normalizes IPv6 addresses to canonical lowercase /64 prefixes (xxxx:xxxx:xxxx:xxxx::/64) so
 *     rotating across addresses within a single /64 ISP/VPS prefix stays in one rate-limit & WS bucket.
 */

function unwrapIpv4Mapped(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (s.startsWith('::ffff:')) {
    const v4 = s.slice(7);
    if (net.isIP(v4) === 4) return v4;
  }
  if (net.isIP(s) === 6) {
    const expanded = expandIpv6(s);
    if (expanded && expanded.startsWith('0000:0000:0000:0000:0000:ffff:')) {
      const hexGroups = expanded.split(':');
      const hi = parseInt(hexGroups[6], 16);
      const lo = parseInt(hexGroups[7], 16);
      return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    }
  }
  return s;
}

function isTrustedProxyRemote(rawRemote) {
  const ip = unwrapIpv4Mapped(rawRemote);
  if (!ip) return false;
  if (ip === '::1' || ip === 'localhost') return true;
  const v = net.isIP(ip);
  if (v === 4) {
    const parts = ip.split('.').map((n) => Number(n));
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
    const [a, b] = parts;
    if (a === 127) return true;                          // 127.0.0.0/8 loopback
    if (a === 10) return true;                           // 10.0.0.0/8 RFC1918
    if (a === 172 && b >= 16 && b <= 31) return true;    // 172.16.0.0/12 Docker bridge / RFC1918
    if (a === 192 && b === 168) return true;             // 192.168.0.0/16 RFC1918
    if (a === 100 && b >= 64 && b <= 127) return true;   // 100.64.0.0/10 Tailscale CGNAT
    return false;
  }
  if (v === 6) {
    const norm = expandIpv6(ip);
    if (!norm) return false;
    const firstByte = parseInt(norm.slice(0, 2), 16);
    const firstTwoBytes = parseInt(norm.slice(0, 4), 16);
    if ((firstByte & 0xfe) === 0xfc) return true;            // fc00::/7 ULA (incl. Tailscale fd7a::)
    if ((firstTwoBytes & 0xffc0) === 0xfe80) return true;    // fe80::/10 link-local
    return false;
  }
  return false;
}

function expandIpv6(ipRaw) {
  let s = String(ipRaw || '').trim().toLowerCase();
  const zoneIdx = s.indexOf('%');
  if (zoneIdx !== -1) s = s.slice(0, zoneIdx);
  if (net.isIP(s) !== 6) return null;

  // Handle embedded IPv4 tail (e.g., 2001:db8::192.0.2.1)
  const lastColon = s.lastIndexOf(':');
  if (lastColon !== -1 && s.slice(lastColon + 1).includes('.')) {
    const v4 = s.slice(lastColon + 1);
    if (net.isIP(v4) !== 4) return null;
    const octets = v4.split('.').map((n) => Number(n));
    const h1 = ((octets[0] << 8) | octets[1]).toString(16);
    const h2 = ((octets[2] << 8) | octets[3]).toString(16);
    s = `${s.slice(0, lastColon)}:${h1}:${h2}`;
  }

  const sides = s.split('::');
  if (sides.length > 2) return null;
  const left = sides[0] ? sides[0].split(':').filter(Boolean) : [];
  const right = sides.length === 2 && sides[1] ? sides[1].split(':').filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (missing < 0 || (sides.length === 1 && missing !== 0)) return null;
  const groups = [...left, ...Array(missing).fill('0'), ...right].map((g) => g.padStart(4, '0'));
  if (groups.length !== 8) return null;
  return groups.join(':');
}

function normalizeClientIpForBucket(rawIp) {
  const clean = unwrapIpv4Mapped(rawIp);
  const v = net.isIP(clean);
  if (v === 4) return clean;
  if (v === 6) {
    const expanded = expandIpv6(clean);
    if (!expanded) return clean;
    // Unwrap hex or full-form IPv4-mapped IPv6 (e.g. ::ffff:7f00:1 or 0:0:0:0:0:ffff:198.51.100.7) -> IPv4
    if (expanded.startsWith('0000:0000:0000:0000:0000:ffff:')) {
      const hexGroups = expanded.split(':');
      const hi = parseInt(hexGroups[6], 16);
      const lo = parseInt(hexGroups[7], 16);
      return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    }
    const prefix64 = expanded.split(':').slice(0, 4).join(':');
    return `${prefix64}::/64`;
  }
  return clean || 'unknown';
}

function getClientIp(req, env = process.env) {
  const rawRemote =
    (req && req.socket && req.socket.remoteAddress) ||
    (req && req.connection && req.connection.remoteAddress) ||
    '127.0.0.1';
  const proxyTrusted = isTrustedProxyRemote(rawRemote);
  const headers = (req && req.headers) || {};

  if (proxyTrusted) {
    // 1. Cloudflare Tunnel / Edge: only trust cf-connecting-ip when explicitly enabled
    if (env.TRUST_CLOUDFLARE_PROXY === 'true') {
      const cfIp = headers['cf-connecting-ip'];
      if (typeof cfIp === 'string') {
        const trimmed = unwrapIpv4Mapped(cfIp);
        if (net.isIP(trimmed)) {
          return normalizeClientIpForBucket(trimmed);
        }
      }
    }

    // 2. Tailscale Funnel / reverse proxy: inspect ONLY the rightmost non-empty X-Forwarded-For entry
    // (never walk left past a malformed token into client-spoofed entries!)
    const trustXff = env.TRUST_PROXY !== 'false' && env.CLOB_TRUST_PROXY !== 'false';
    if (trustXff) {
      const xff = headers['x-forwarded-for'];
      if (typeof xff === 'string' && xff.trim()) {
        const parts = xff.split(',').map((s) => s.trim()).filter(Boolean);
        if (parts.length > 0) {
          const rightmost = unwrapIpv4Mapped(parts[parts.length - 1]);
          if (net.isIP(rightmost)) {
            return normalizeClientIpForBucket(rightmost);
          }
        }
      }
    }
  }

  return normalizeClientIpForBucket(rawRemote);
}

module.exports = {
  getClientIp,
  isTrustedProxyRemote,
  normalizeClientIpForBucket,
  expandIpv6,
};
