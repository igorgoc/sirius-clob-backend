'use strict';
/**
 * Hermetic Offline Test Guard (`NODE_OPTIONS="--require ./scripts/offline_test_guard.js"`)
 *
 * Refuses any outbound network request (DNS lookup, HTTP/HTTPS, fetch, raw TCP/TLS socket)
 * to non-loopback hosts during `npm test`, ensuring unit tests remain 100% offline-hermetic
 * and never silently depend on live Sirius or BSC RPC endpoints.
 *
 * Loopback addresses (`127.0.0.1`, `localhost`, `::1`, Unix domain sockets) remain permitted
 * so local in-process HTTP/signer test servers continue working normally.
 */
const http = require('http');
const https = require('https');
const net = require('net');
const tls = require('tls');
const dns = require('dns');

function isLoopbackHost(rawHost) {
  if (!rawHost) return true;
  const host = String(rawHost).trim().toLowerCase().replace(/^\[|\]$/g, '');
  return (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '0.0.0.0' ||
    host.startsWith('127.')
  );
}

function extractHost(target) {
  if (!target) return '';
  if (typeof target === 'string') {
    try {
      return new URL(target).hostname;
    } catch (_) {
      return target;
    }
  }
  if (target instanceof URL) return target.hostname;
  if (typeof target === 'object') {
    if (target.path && !target.host && !target.hostname && !target.port) return ''; // Unix socket
    return target.hostname || target.host || (target.url ? extractHost(target.url) : '');
  }
  return '';
}

function blockIfExternal(kind, target) {
  const host = extractHost(target);
  if (host && !isLoopbackHost(host)) {
    throw new Error(`[OFFLINE_TEST_GUARD] Blocked non-loopback ${kind} to "${host}" during hermetic offline tests`);
  }
}

const origHttpRequest = http.request;
http.request = function guardedHttpRequest(urlOrOpts, ...rest) {
  blockIfExternal('http.request', urlOrOpts);
  return origHttpRequest.call(this, urlOrOpts, ...rest);
};
http.get = function guardedHttpGet(urlOrOpts, ...rest) {
  const req = http.request(urlOrOpts, ...rest);
  req.end();
  return req;
};

const origHttpsRequest = https.request;
https.request = function guardedHttpsRequest(urlOrOpts, ...rest) {
  blockIfExternal('https.request', urlOrOpts);
  return origHttpsRequest.call(this, urlOrOpts, ...rest);
};
https.get = function guardedHttpsGet(urlOrOpts, ...rest) {
  const req = https.request(urlOrOpts, ...rest);
  req.end();
  return req;
};

const origNetConnect = net.connect;
net.connect = function guardedNetConnect(...args) {
  const first = args[0];
  if (typeof first === 'object' && first !== null) {
    blockIfExternal('net.connect', first.host || first.hostname);
  } else if (typeof args[1] === 'string') {
    blockIfExternal('net.connect', args[1]);
  }
  return origNetConnect.apply(this, args);
};
net.createConnection = net.connect;

const origTlsConnect = tls.connect;
tls.connect = function guardedTlsConnect(...args) {
  const first = args[0];
  if (typeof first === 'object' && first !== null) {
    blockIfExternal('tls.connect', first.host || first.hostname || first.servername);
  } else if (typeof args[1] === 'string') {
    blockIfExternal('tls.connect', args[1]);
  }
  return origTlsConnect.apply(this, args);
};

const origDnsLookup = dns.lookup;
dns.lookup = function guardedDnsLookup(hostname, ...rest) {
  blockIfExternal('dns.lookup', hostname);
  return origDnsLookup.call(this, hostname, ...rest);
};

if (typeof globalThis.fetch === 'function') {
  const origFetch = globalThis.fetch;
  globalThis.fetch = function guardedFetch(input, init) {
    blockIfExternal('fetch', input);
    return origFetch.call(this, input, init);
  };
}
