'use strict';
// OAuth grants, registered clients, authorization codes and access tokens.
// Codes and access tokens live in memory only; grants (with their refresh
// tokens) and registered clients are kept in <state_dir>/oauth-grants.json,
// readable by this user only. Every secret is kept as its SHA-256 hash.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const FA = require('./file-access');

const STORE_FILE = 'oauth-grants.json';
const CODE_TTL_MS = 60_000;
const ACCESS_TTL_S = 3600;
const REFRESH_TTL_MS = 30 * 24 * 3600_000;
const REFRESH_GRACE_MS = 60_000;
const MAX_GRANTS = 200;
const MAX_CLIENTS = 100;
const REGISTRATIONS_PER_MIN = 10;

const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;

function sha256(s) {
  return crypto.createHash('sha256').update(String(s)).digest('hex');
}

function secret(kind) {
  return `${kind}_${crypto.randomBytes(32).toString('base64url')}`;
}

// PKCE S256 (RFC 7636).
function pkceChallenge(verifier) {
  return crypto.createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

function fail(error, description) {
  return { ok: false, error, description };
}

function createStore({ stateDir, token, now = Date.now, log = line => process.stderr.write(line + '\n') }) {
  const file = path.join(stateDir, STORE_FILE);
  const fingerprint = sha256('everkeep oauth grants\n' + token);
  const codes = new Map();
  const access = new Map();
  const grants = Object.create(null);
  const clients = Object.create(null);
  const registrations = [];

  function persist() {
    const { access: a } = FA.writeSecretFile(file, JSON.stringify({ version: 1, token: fingerprint, clients, grants }, null, 1) + '\n');
    if (!a.ok) log(`everkeep: ${file} is stored, but its access could not be limited to this user: ${a.error} (see everkeep check-config)`);
  }

  function load() {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
      if (e.code === 'ENOENT') return;
      return warn(e.code || e.message);
    }
    let j;
    try { j = JSON.parse(text); } catch { return warn('not JSON'); }
    const v = j && typeof j === 'object' && !Array.isArray(j) ? j.version : undefined;
    if (v !== 1) return warn(`version ${v}`);
    if (!j.grants || typeof j.grants !== 'object' || Array.isArray(j.grants)) return warn('no grants object');
    if (j.clients !== undefined && (!j.clients || typeof j.clients !== 'object' || Array.isArray(j.clients))) return warn('no clients object');
    if (j.token !== fingerprint) {
      log('everkeep: the token changed: every OAuth sign-in is revoked');
      persist();
      return;
    }
    if (j.clients !== undefined) Object.assign(clients, j.clients);
    let dropped = false;
    for (const [id, g] of Object.entries(j.grants)) {
      if (g && g.refresh_expires > now()) grants[id] = g;
      else dropped = true;
    }
    if (dropped) persist();
  }

  function warn(reason) {
    log(`everkeep: warning: ${file} is not a valid OAuth grant store (${reason}); starting with no OAuth sign-ins`);
  }

  function dropExpiredCodes() {
    const t = now();
    for (const [h, c] of codes) if (c.expires <= t) codes.delete(h);
  }

  function removeGrant(id) {
    delete grants[id];
    for (const [h, a] of access) if (a.grantId === id) access.delete(h);
  }

  function issueAccess(grantId, resource) {
    const at = now();
    for (const [h, a] of access) if (a.expires <= at) access.delete(h);
    const t = secret('eka');
    access.set(sha256(t), { grantId, resource, expires: at + ACCESS_TTL_S * 1000 });
    return t;
  }

  function tokens(access_token, refresh_token) {
    return { ok: true, access_token, refresh_token, expires_in: ACCESS_TTL_S, scope: 'vault' };
  }

  function issueCode({ clientId, clientName, redirectUri, codeChallenge, scope, resource }) {
    for (const [name, v] of Object.entries({ clientId, redirectUri, codeChallenge, scope, resource }))
      if (typeof v !== 'string' || v === '') throw new TypeError(`${name} must be a non-empty string`);
    if (!CHALLENGE.test(codeChallenge)) throw new TypeError('codeChallenge must be 43 characters of A-Z a-z 0-9 _ -');
    if (scope !== 'vault') throw new TypeError('scope must be vault');
    dropExpiredCodes();
    const code = secret('ekc');
    codes.set(sha256(code), {
      clientId, clientName, redirectUri, codeChallenge, scope, resource,
      expires: now() + CODE_TTL_MS, used: false, grantId: null,
    });
    return code;
  }

  function redeemCode({ code, clientId, redirectUri, codeVerifier, resource }) {
    dropExpiredCodes();
    const c = codes.get(sha256(code));
    if (!c) return fail('invalid_grant', 'the code is invalid or expired');
    if (c.used) {
      if (c.grantId !== null && Object.hasOwn(grants, c.grantId)) {
        removeGrant(c.grantId);
        persist();
      }
      return fail('invalid_grant', 'the code was already used');
    }
    c.used = true;
    if (clientId !== c.clientId || redirectUri !== c.redirectUri)
      return fail('invalid_grant', 'the code was issued to another client or redirect URI');
    if (resource !== c.resource) return fail('invalid_target', 'the resource does not match');
    if (pkceChallenge(codeVerifier) !== c.codeChallenge) return fail('invalid_grant', 'code_verifier does not match');

    while (Object.keys(grants).length >= MAX_GRANTS) {
      let oldest = null;
      for (const [id, g] of Object.entries(grants)) if (oldest === null || g.refreshed < grants[oldest].refreshed) oldest = id;
      removeGrant(oldest);
    }
    const id = crypto.randomBytes(16).toString('hex');
    const refreshToken = secret('ekr');
    const t = now();
    grants[id] = {
      client_id: c.clientId, client_name: c.clientName === undefined ? null : c.clientName, redirect_uri: c.redirectUri,
      scope: c.scope, resource: c.resource, created: t, refreshed: t,
      refresh_hash: sha256(refreshToken), refresh_expires: t + REFRESH_TTL_MS, prev_refresh_hash: null, prev_until: 0,
    };
    c.grantId = id;
    const accessToken = issueAccess(id, c.resource);
    persist();
    return tokens(accessToken, refreshToken);
  }

  function refresh({ refreshToken, clientId, resource }) {
    const h = sha256(refreshToken);
    for (const [id, g] of Object.entries(grants)) {
      if (g.refresh_hash !== h) continue;
      if (g.client_id !== clientId) return fail('invalid_grant', 'the refresh token was issued to another client');
      if (g.refresh_expires <= now() || g.resource !== resource) {
        const why = g.refresh_expires <= now() ? 'the refresh token has expired' : 'the refresh token was issued for another resource';
        removeGrant(id);
        persist();
        return fail('invalid_grant', why);
      }
      const next = secret('ekr');
      const t = now();
      g.prev_refresh_hash = h;
      g.prev_until = t + REFRESH_GRACE_MS;
      g.refresh_hash = sha256(next);
      g.refresh_expires = t + REFRESH_TTL_MS;
      g.refreshed = t;
      const accessToken = issueAccess(id, g.resource);
      persist();
      return tokens(accessToken, next);
    }
    for (const [id, g] of Object.entries(grants)) {
      if (g.prev_refresh_hash !== h) continue;
      if (now() > g.prev_until) {
        removeGrant(id);
        persist();
      }
      return fail('invalid_grant', 'the refresh token was already used');
    }
    return fail('invalid_grant', 'the refresh token is invalid');
  }

  function checkAccess(accessToken, resource) {
    if (typeof accessToken !== 'string') return false;
    const h = sha256(accessToken);
    const a = access.get(h);
    if (!a) return false;
    if (now() >= a.expires) {
      access.delete(h);
      return false;
    }
    return a.resource === resource && Object.hasOwn(grants, a.grantId);
  }

  // Dynamic client registration: { ok: true, client_id, created } or { ok: false, status, error, description }.
  function registerClient({ clientName, redirectUris }) {
    const t = now();
    while (registrations.length > 0 && registrations[0] <= t - 60_000) registrations.shift();
    if (registrations.length >= REGISTRATIONS_PER_MIN)
      return { ok: false, status: 429, error: 'temporarily_unavailable', description: 'too many registrations; try again in a minute' };
    while (Object.keys(clients).length >= MAX_CLIENTS) {
      const granted = new Set(Object.values(grants).map(g => g.client_id));
      let oldest = null;
      for (const [id, c] of Object.entries(clients))
        if (!granted.has(id) && (oldest === null || c.created < clients[oldest].created)) oldest = id;
      if (oldest === null) return { ok: false, status: 400, error: 'invalid_client_metadata', description: 'too many registered clients' };
      delete clients[oldest];
    }
    const id = 'ekd_' + crypto.randomBytes(16).toString('hex');
    clients[id] = { client_name: clientName ?? null, redirect_uris: [...redirectUris], created: t };
    registrations.push(t);
    persist();
    return { ok: true, client_id: id, created: t };
  }

  function getClient(id) {
    const c = typeof id === 'string' && Object.hasOwn(clients, id) ? clients[id] : null;
    if (!c) return null;
    return { client_id: id, client_name: c.client_name, redirect_uris: [...c.redirect_uris] };
  }

  load();

  return {
    file,
    issueCode,
    redeemCode,
    refresh,
    checkAccess,
    registerClient,
    getClient,
    grantCount: () => Object.keys(grants).length,
    clientCount: () => Object.keys(clients).length,
    accessCount: () => access.size,
  };
}

module.exports = {
  STORE_FILE, CODE_TTL_MS, ACCESS_TTL_S, REFRESH_TTL_MS, REFRESH_GRACE_MS, MAX_GRANTS, MAX_CLIENTS, REGISTRATIONS_PER_MIN,
  pkceChallenge, createStore,
};
