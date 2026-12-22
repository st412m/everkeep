'use strict';
// OAuth clients: a client_id that is an https URL names a Client ID Metadata
// Document, fetched with guards against reaching private addresses and cached;
// any other client_id is one issued by dynamic client registration and kept in
// the grant store.

const dns = require('dns');
const https = require('https');
const net = require('net');
const { VERSION } = require('./version');

const CIMD_TIMEOUT_MS = 5000;
const CIMD_MAX_BYTES = 64 * 1024;
const CIMD_DEFAULT_TTL_S = 300;
const CIMD_MAX_TTL_S = 86400;
const CIMD_FAIL_TTL_MS = 30_000;
const CIMD_CACHE_MAX = 100;
const CIMD_FETCHES_PER_MIN = 30;
const MAX_REDIRECT_URIS = 20;
const CLIENT_NAME_MAX = 100;

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

// Addresses a client metadata fetch must never reach.
const BLOCKED = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], // scan-secrets:allow
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], // scan-secrets:allow
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) BLOCKED.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [
  ['::', 128], ['::1', 128], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 23], ['2001:db8::', 32],
  ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
]) BLOCKED.addSubnet(address, prefix, 'ipv6');

// Null when `value` can be fetched as a client metadata document, else the problem.
function cimdUrlProblem(value) {
  const notHttps = 'client_id must be an https URL';
  if (typeof value !== 'string' || value.length > 2048) return notHttps;
  let u;
  try { u = new URL(value); } catch { return notHttps; }
  if (u.protocol !== 'https:') return notHttps;
  if (u.username !== '' || u.password !== '' || u.search !== '' || u.hash !== '')
    return 'client_id must not carry a user name, a password, a query or a fragment';
  if (u.port !== '') return 'client_id must use the default https port';
  if (net.isIP(u.hostname.replace(/^\[|\]$/g, ''))) return 'client_id must name a host, not an IP address';
  if (u.pathname === '/') return 'client_id must have a path';
  if (u.href !== value) return `client_id must be written as ${u.href}`;
  return null;
}

// False for loopback, private, link-local, reserved and multicast addresses.
function publicAddress(address, family) {
  return !BLOCKED.check(address, family === 6 ? 'ipv6' : 'ipv4');
}

// A lookup for https.request that fails when the name resolves to any non-public address.
function guardedLookup({ resolve = dns.lookup, isAllowed = publicAddress } = {}) {
  return function lookup(hostname, options, callback) {
    resolve(hostname, { all: true, verbatim: true }, (err, addresses) => {
      if (err) return callback(err);
      if (addresses.some(a => !isAllowed(a.address, a.family))) {
        const e = new Error(`${hostname} resolves to a non-public address`);
        e.code = 'EBLOCKEDADDRESS';
        return callback(e);
      }
      if (options && options.all) callback(null, addresses);
      else callback(null, addresses[0].address, addresses[0].family);
    });
  };
}

// GETs a JSON document: { ok: true, json, cacheControl } or { ok: false, reason }.
function fetchDocument(url, { request = https.request, lookup = guardedLookup(), timeoutMs = CIMD_TIMEOUT_MS, maxBytes = CIMD_MAX_BYTES } = {}) {
  return new Promise(resolve => {
    let req = null;
    let done = false;
    const finish = (result, destroy) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (destroy && req) req.destroy();
      resolve(result);
    };
    const refuse = reason => finish({ ok: false, reason }, true);
    const tooLarge = () => refuse(`larger than ${maxBytes} bytes`);
    const timer = setTimeout(() => refuse('timed out'), timeoutMs);

    req = request(url, { method: 'GET', lookup, headers: { accept: 'application/json', 'user-agent': `everkeep/${VERSION}` } }, res => {
      res.on('error', e => refuse(`could not connect (${e.code || e.message})`));
      const status = res.statusCode;
      if (status >= 300 && status <= 399) return refuse('redirects are not followed');
      if (status !== 200) return refuse(`status ${status}`);
      const media = String(res.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (media !== 'application/json') return refuse('content type is not application/json');
      const declared = res.headers['content-length'];
      if (declared !== undefined && Number(declared) > maxBytes) return tooLarge();
      const chunks = [];
      let total = 0;
      res.on('data', chunk => {
        total += chunk.length;
        if (total > maxBytes) return tooLarge();
        chunks.push(chunk);
      });
      res.on('end', () => {
        if (done) return;
        let json;
        try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return refuse('not JSON'); }
        finish({ ok: true, json, cacheControl: String(res.headers['cache-control'] || '') }, false);
      });
    });
    req.on('error', e => refuse(`could not connect (${e.code || e.message})`));
    req.end();
  });
}

// Null when `value` may be registered as a redirect URI, else the problem.
function redirectUriProblem(value) {
  const refuse = why => `redirect URI ${String(value).slice(0, 100)} is not allowed: ${why}`;
  if (typeof value !== 'string') return refuse('not a URL');
  let u;
  try { u = new URL(value); } catch { return refuse('not a URL'); }
  if (value.includes('#')) return refuse('it has a fragment');
  if (u.username !== '' || u.password !== '') return refuse('it carries a user name or a password');
  if (u.protocol === 'https:' || (u.protocol === 'http:' && LOOPBACK_HOSTS.has(u.hostname))) return null;
  return refuse('only https, or http on localhost, 127.0.0.1 or [::1]');
}

// Exact match, or an http loopback redirect that matches a registered one but for its port.
function redirectAllowed(registered, requested) {
  if (registered.includes(requested)) return true;
  let r;
  try { r = new URL(requested); } catch { return false; }
  if (r.protocol !== 'http:' || !LOOPBACK_HOSTS.has(r.hostname)) return false;
  return registered.some(value => {
    let u;
    try { u = new URL(value); } catch { return false; }
    return u.protocol === r.protocol && u.hostname === r.hostname && u.pathname === r.pathname && u.search === r.search;
  });
}

// A client name fit to show: no control characters, trimmed, at most CLIENT_NAME_MAX characters.
function cleanName(value) {
  if (typeof value !== 'string') return null;
  const s = [...value.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim()].slice(0, CLIENT_NAME_MAX).join('');
  return s === '' ? null : s;
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// Checks a fetched client metadata document against its URL.
function checkMetadata(doc, clientId) {
  const refuse = reason => ({ ok: false, reason });
  if (!isPlainObject(doc)) return refuse('not a JSON object');
  if (doc.client_id !== clientId) return refuse('client_id in the document does not match its URL');
  const uris = doc.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > MAX_REDIRECT_URIS || !uris.every(u => typeof u === 'string'))
    return refuse('redirect_uris must be 1-20 strings');
  for (const u of uris) {
    const problem = redirectUriProblem(u);
    if (problem !== null) return refuse(problem);
  }
  const methods = doc.token_endpoint_auth_methods_supported;
  if (methods !== undefined) {
    if (!Array.isArray(methods) || !methods.every(method => typeof method === 'string') || !methods.includes('none'))
      return refuse('token_endpoint_auth_methods_supported must be an array of strings that includes none');
  } else if (doc.token_endpoint_auth_method !== undefined && doc.token_endpoint_auth_method !== 'none') {
    return refuse('only token_endpoint_auth_method none is supported');
  }
  if (doc.grant_types !== undefined && !(Array.isArray(doc.grant_types) && doc.grant_types.includes('authorization_code')))
    return refuse('grant_types must include authorization_code');
  if (doc.response_types !== undefined && !(Array.isArray(doc.response_types) && doc.response_types.includes('code')))
    return refuse('response_types must include code');
  return {
    ok: true,
    client: { client_id: clientId, client_name: cleanName(doc.client_name), redirect_uris: [...uris], kind: 'cimd', host: new URL(clientId).host },
  };
}

// Seconds to keep a fetched document, from its Cache-Control header.
function cacheSeconds(cacheControl) {
  let maxAge = null;
  for (const part of String(cacheControl || '').split(',')) {
    const eq = part.indexOf('=');
    const name = (eq < 0 ? part : part.slice(0, eq)).trim().toLowerCase();
    if (name === 'no-store' || name === 'no-cache') return 0;
    if (name === 'max-age' && maxAge === null) {
      const value = part.slice(eq + 1).trim().replace(/^"(.*)"$/, '$1');
      if (/^\d+$/.test(value)) maxAge = Number(value);
    }
  }
  return maxAge === null ? CIMD_DEFAULT_TTL_S : Math.min(maxAge, CIMD_MAX_TTL_S);
}

function createClients({ store, now = Date.now, fetchOptions = {}, cimd = true }) {
  // client_id -> { client, description, until }; client null for a refusal.
  const cache = new Map();
  const pending = new Map();
  const fetchTimes = [];

  const refuse = (error, description) => ({ ok: false, error, description });
  const found = client => ({ ok: true, client: { ...client, redirect_uris: [...client.redirect_uris] } });

  function remember(clientId, entry) {
    cache.delete(clientId);
    if (cache.size >= CIMD_CACHE_MAX) cache.delete(cache.keys().next().value);
    cache.set(clientId, entry);
  }

  async function fetchClient(clientId) {
    const r = await fetchDocument(clientId, fetchOptions);
    const checked = r.ok ? checkMetadata(r.json, clientId) : r;
    if (!checked.ok) {
      const description = `client metadata document: ${checked.reason}`;
      remember(clientId, { client: null, description, until: now() + CIMD_FAIL_TTL_MS });
      return refuse('invalid_client', description);
    }
    const ttl = cacheSeconds(r.cacheControl);
    if (ttl > 0) remember(clientId, { client: checked.client, description: null, until: now() + ttl * 1000 });
    return found(checked.client);
  }

  function resolveMetadataClient(clientId) {
    const problem = cimdUrlProblem(clientId);
    if (problem !== null) return refuse('invalid_client', problem);
    const hit = cache.get(clientId);
    if (hit && hit.until > now()) return hit.client ? found(hit.client) : refuse('invalid_client', hit.description);
    if (pending.has(clientId)) return pending.get(clientId);
    const t = now();
    while (fetchTimes.length > 0 && fetchTimes[0] <= t - 60_000) fetchTimes.shift();
    if (fetchTimes.length >= CIMD_FETCHES_PER_MIN)
      return refuse('temporarily_unavailable', 'too many client metadata fetches; try again in a minute');
    fetchTimes.push(t);
    const p = fetchClient(clientId).finally(() => pending.delete(clientId));
    pending.set(clientId, p);
    return p;
  }

  // { ok: true, client } or { ok: false, error, description }.
  async function resolveClient(clientId) {
    if (typeof clientId !== 'string' || clientId === '') return refuse('invalid_request', 'client_id is required');
    if (/^https:/i.test(clientId)) {
      if (!cimd) return refuse('invalid_client', 'this server does not accept client metadata documents (oauth.cimd is false); the client must register');
      return resolveMetadataClient(clientId);
    }
    const c = store.getClient(clientId);
    if (!c || !Array.isArray(c.redirect_uris) || !c.redirect_uris.every(u => typeof u === 'string'))
      return refuse('invalid_client', 'unknown client');
    return { ok: true, client: { client_id: c.client_id, client_name: c.client_name, redirect_uris: c.redirect_uris, kind: 'dcr', host: null } };
  }

  return { resolveClient };
}

module.exports = {
  CIMD_TIMEOUT_MS, CIMD_MAX_BYTES, CIMD_DEFAULT_TTL_S, CIMD_MAX_TTL_S, CIMD_FAIL_TTL_MS, CIMD_CACHE_MAX,
  CIMD_FETCHES_PER_MIN, MAX_REDIRECT_URIS, CLIENT_NAME_MAX,
  cimdUrlProblem, publicAddress, guardedLookup, fetchDocument, redirectUriProblem, redirectAllowed,
  cleanName, checkMetadata, cacheSeconds, createClients,
};
