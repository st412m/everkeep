'use strict';
// The OAuth grant store: codes, access tokens, grants on disk.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const O = require('../src/oauth-store.js');
const { describe } = require('../src/oauth.js');
const FA = require('../src/file-access.js');
const { tmpDir, POSIX_MODES } = require('./helpers.js');

// Generated per run: fixtures, not credentials.
const TOKEN = crypto.randomBytes(32).toString('hex');
const RES = 'https://n.example/mcp';
const CLIENT = 'https://client.example/oauth/metadata.json';
const REDIRECT = 'https://client.example/callback';

const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const fingerprint = token => sha('everkeep oauth grants\n' + token);

function clock() {
  let t = 1_800_000_000_000;
  return { now: () => t, move: ms => { t += ms; }, get t() { return t; } };
}

function newStore(stateDir, { token = TOKEN, now = clock().now, logs = [] } = {}) {
  return O.createStore({ stateDir, token, now, log: l => logs.push(l) });
}

// A full code exchange; returns the tokens with the code and verifier.
function grant(store, { clientId = CLIENT, redirectUri = REDIRECT, resource = RES } = {}) {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const code = store.issueCode({ clientId, clientName: 'Test client', redirectUri, codeChallenge: O.pkceChallenge(verifier), scope: 'vault', resource });
  const r = store.redeemCode({ code, clientId, redirectUri, codeVerifier: verifier, resource });
  assert.equal(r.ok, true, JSON.stringify(r));
  return { ...r, code, verifier };
}

test('pkceChallenge: RFC 7636 appendix B', () => {
  // The published example values of RFC 7636, not secrets.
  assert.equal(O.pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'), 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'); // scan-secrets:allow
});

test('describe: issuer, metadata URL and paths without and with a prefix', () => {
  const a = describe('https://n.example/mcp');
  assert.equal(a.resource, 'https://n.example/mcp');
  assert.equal(a.origin, 'https://n.example');
  assert.equal(a.prefix, '');
  assert.equal(a.issuer, 'https://n.example');
  assert.equal(a.metadataUrl, 'https://n.example/.well-known/oauth-protected-resource');
  assert.deepEqual([...a.prmPaths], ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']);
  assert.deepEqual([...a.asPaths], ['/.well-known/oauth-authorization-server', '/.well-known/openid-configuration']);

  const b = describe('https://n.example/pfx/mcp');
  assert.equal(b.resource, 'https://n.example/pfx/mcp');
  assert.equal(b.origin, 'https://n.example');
  assert.equal(b.prefix, '/pfx');
  assert.equal(b.issuer, 'https://n.example/pfx');
  assert.equal(b.metadataUrl, 'https://n.example/pfx/.well-known/oauth-protected-resource');
  assert.deepEqual([...b.prmPaths], ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource/pfx/mcp']);
  assert.deepEqual([...b.asPaths], ['/.well-known/oauth-authorization-server/pfx', '/.well-known/openid-configuration/pfx', '/.well-known/openid-configuration']);
});

test('grants survive a restart; access tokens do not', () => {
  const dir = tmpDir();
  const c = clock();
  const first = newStore(dir, { now: c.now });
  const g = grant(first);
  assert.equal(first.checkAccess(g.access_token, RES), true);
  assert.equal(first.grantCount(), 1);

  const second = newStore(dir, { now: c.now });
  assert.equal(second.grantCount(), 1);
  assert.equal(second.checkAccess(g.access_token, RES), false);
  const r = second.refresh({ refreshToken: g.refresh_token, clientId: CLIENT, resource: RES });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(second.checkAccess(r.access_token, RES), true);
});

test('a different token revokes every grant', () => {
  const dir = tmpDir();
  const first = newStore(dir);
  grant(first);
  grant(first);
  assert.equal(first.grantCount(), 2);

  const other = crypto.randomBytes(32).toString('hex');
  const logs = [];
  const second = newStore(dir, { token: other, logs });
  assert.equal(second.grantCount(), 0);
  assert.deepEqual(logs, ['everkeep: the token changed: every OAuth sign-in is revoked']);
  const j = JSON.parse(fs.readFileSync(second.file, 'utf8'));
  assert.deepEqual(j, { version: 1, token: fingerprint(other), clients: {}, grants: {} });
});

test('a broken store starts empty with a warning', () => {
  for (const [text, reason] of [
    ['{ not json', 'not JSON'],
    [JSON.stringify({ version: 2, token: fingerprint(TOKEN), grants: {} }), 'version 2'],
    [JSON.stringify({ version: 1, token: fingerprint(TOKEN), grants: [] }), 'no grants object'],
  ]) {
    const dir = tmpDir();
    const file = path.join(dir, O.STORE_FILE);
    fs.writeFileSync(file, text);
    const logs = [];
    const store = newStore(dir, { logs });
    assert.equal(store.grantCount(), 0, reason);
    assert.deepEqual(logs, [`everkeep: warning: ${file} is not a valid OAuth grant store (${reason}); starting with no OAuth sign-ins`]);
    assert.equal(fs.readFileSync(file, 'utf8'), text, 'nothing written until the next change');
    const g = grant(store);
    assert.equal(store.grantCount(), 1);
    assert.equal(store.checkAccess(g.access_token, RES), true);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).version, 1);
  }
});

test('at MAX_GRANTS the grant refreshed longest ago is dropped', () => {
  const dir = tmpDir();
  const c = clock();
  const grants = {};
  const refresh = [];
  for (let i = 0; i < O.MAX_GRANTS; i++) {
    const rt = `ekr_${crypto.randomBytes(32).toString('base64url')}`;
    refresh.push(rt);
    // Grant 57 was refreshed longest ago.
    const refreshed = i === 57 ? c.t - 20 * 24 * 3600_000 : c.t - i * 1000;
    grants[`g${i}`] = {
      client_id: CLIENT, client_name: null, redirect_uri: REDIRECT, scope: 'vault', resource: RES,
      created: refreshed, refreshed, refresh_hash: sha(rt), refresh_expires: refreshed + O.REFRESH_TTL_MS,
      prev_refresh_hash: null, prev_until: 0,
    };
  }
  fs.writeFileSync(path.join(dir, O.STORE_FILE), JSON.stringify({ version: 1, token: fingerprint(TOKEN), grants }));
  const store = newStore(dir, { now: c.now });
  assert.equal(store.grantCount(), O.MAX_GRANTS);
  grant(store);
  assert.equal(store.grantCount(), O.MAX_GRANTS);
  const onDisk = JSON.parse(fs.readFileSync(store.file, 'utf8')).grants;
  assert.equal('g57' in onDisk, false);
  assert.equal(Object.keys(onDisk).length, O.MAX_GRANTS);
  assert.deepEqual(store.refresh({ refreshToken: refresh[57], clientId: CLIENT, resource: RES }),
    { ok: false, error: 'invalid_grant', description: 'the refresh token is invalid' });
  assert.equal(store.refresh({ refreshToken: refresh[58], clientId: CLIENT, resource: RES }).ok, true);
});

test('the store file is this user only', () => {
  const dir = tmpDir();
  const store = newStore(dir);
  grant(store);
  if (POSIX_MODES) assert.equal(fs.statSync(store.file).mode & 0o777, 0o600);
  else assert.equal(FA.fileAccess(store.file).ok, true, FA.fileAccess(store.file).text);
});

test('no secret reaches the file', () => {
  const dir = tmpDir();
  const store = newStore(dir);
  const g = grant(store);
  const r = store.refresh({ refreshToken: g.refresh_token, clientId: CLIENT, resource: RES });
  assert.equal(r.ok, true);
  const text = fs.readFileSync(store.file, 'utf8');
  for (const [name, s] of [['token', TOKEN], ['code', g.code], ['verifier', g.verifier], ['access 1', g.access_token], ['access 2', r.access_token], ['refresh 1', g.refresh_token], ['refresh 2', r.refresh_token]])
    assert.ok(!text.includes(s), name);
  assert.match(g.code, /^ekc_[A-Za-z0-9_-]{43}$/);
  assert.match(g.access_token, /^eka_[A-Za-z0-9_-]{43}$/);
  assert.match(g.refresh_token, /^ekr_[A-Za-z0-9_-]{43}$/);
});

test('access tokens replaced by refreshes do not pile up', () => {
  const dir = tmpDir();
  const c = clock();
  const store = newStore(dir, { now: c.now });
  let g = grant(store);
  for (let i = 0; i < 50; i++) {
    c.move(3600_000);
    const r = store.refresh({ refreshToken: g.refresh_token, clientId: CLIENT, resource: RES });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.ok(store.accessCount() <= 2, `refresh ${i + 1}: ${store.accessCount()} access tokens`);
    assert.equal(store.checkAccess(r.access_token, RES), true);
    g = r;
  }
});
