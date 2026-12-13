'use strict';
// Dynamic client registration (RFC 7591) at POST /oauth/register.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const H = require('../src/http.js');
const { createOAuth } = require('../src/oauth.js');
const O = require('../src/oauth-store.js');
const { tmpDir } = require('./helpers.js');

// Generated per run: fixtures, not credentials.
const TOKEN = crypto.randomBytes(32).toString('hex');
const PUB = 'https://notes.example.com/mcp';
const RES = PUB;
const REDIRECTS = ['https://app.example/cb', 'http://localhost/cb'];

const AS_BODY = '{"issuer":"https://notes.example.com","authorization_endpoint":"https://notes.example.com/oauth/authorize","token_endpoint":"https://notes.example.com/oauth/token","registration_endpoint":"https://notes.example.com/oauth/register","response_types_supported":["code"],"grant_types_supported":["authorization_code","refresh_token"],"token_endpoint_auth_methods_supported":["none"],"code_challenge_methods_supported":["S256"],"scopes_supported":["vault"],"authorization_response_iss_parameter_supported":true,"client_id_metadata_document_supported":true}';

const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const fingerprint = token => sha('everkeep oauth grants\n' + token);

function makeClock() {
  let t = 1_800_000_000_000;
  return { now: () => t, move: ms => { t += ms; }, get t() { return t; } };
}

// A handler with OAuth on its own port.
async function start({ stateDir = tmpDir(), clock = makeClock(), token = TOKEN } = {}) {
  const logs = [];
  const oauth = createOAuth({ publicUrl: PUB, stateDir, token, now: clock.now, log: l => logs.push(l) });
  const srv = http.createServer(H.createHttpHandler({ token, host: '127.0.0.1', oauth, log: l => logs.push(l) }));
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  return { port: srv.address().port, oauth, logs, clock, stateDir, close: () => new Promise(r => srv.close(r)) };
}

function request(port, method, p, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: { host: `127.0.0.1:${port}`, ...headers } }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

// POST /oauth/register with a JSON body (an object or the raw text).
function register(port, body, contentType = 'application/json') {
  return request(port, 'POST', '/oauth/register', { headers: { 'content-type': contentType }, body: typeof body === 'string' ? body : JSON.stringify(body) });
}

function assertError(r, status, error, description) {
  assert.equal(r.status, status, r.text);
  assert.equal(r.json.error, error, r.text);
  if (description !== undefined) assert.equal(r.json.error_description, description);
}

function grantFor(clientId, t) {
  return {
    client_id: clientId, client_name: null, redirect_uri: 'http://localhost/cb', scope: 'vault', resource: RES,
    created: t, refreshed: t, refresh_hash: sha(crypto.randomBytes(16).toString('hex')), refresh_expires: t + O.REFRESH_TTL_MS,
    prev_refresh_hash: null, prev_until: 0,
  };
}

const clientIdFor = i => 'ekd_' + i.toString(16).padStart(32, '0');

// A store file with MAX_CLIENTS clients, client i created i seconds after the first.
function writeFullStore(stateDir, t, withGrant) {
  const clients = {};
  const grants = {};
  for (let i = 0; i < O.MAX_CLIENTS; i++) {
    const id = clientIdFor(i);
    clients[id] = { client_name: `Client ${i}`, redirect_uris: ['http://localhost/cb'], created: t - (O.MAX_CLIENTS - i) * 1000 };
    if (withGrant(i)) grants[`g${i}`] = grantFor(id, t);
  }
  fs.writeFileSync(path.join(stateDir, O.STORE_FILE), JSON.stringify({ version: 1, token: fingerprint(TOKEN), clients, grants }));
}

test('register: 201 with the client and no-store; the client is kept across a restart', async () => {
  const s = await start();
  let id;
  try {
    const r = await register(s.port, { client_name: ' My\u0000 client ', redirect_uris: REDIRECTS, grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' });
    assert.equal(r.status, 201, r.text);
    assert.deepEqual(Object.keys(r.json), ['client_id', 'client_id_issued_at', 'client_name', 'redirect_uris', 'grant_types', 'response_types', 'token_endpoint_auth_method']);
    assert.match(r.json.client_id, /^ekd_[0-9a-f]{32}$/);
    assert.equal(r.json.client_id_issued_at, Math.floor(s.clock.t / 1000));
    assert.equal(r.json.client_name, 'My client');
    assert.deepEqual(r.json.redirect_uris, REDIRECTS);
    assert.deepEqual(r.json.grant_types, ['authorization_code', 'refresh_token']);
    assert.deepEqual(r.json.response_types, ['code']);
    assert.equal(r.json.token_endpoint_auth_method, 'none');
    assert.equal(r.headers['content-type'], 'application/json; charset=utf-8');
    assert.equal(r.headers['cache-control'], 'no-store');
    assert.equal(r.headers['access-control-allow-origin'], '*');
    id = r.json.client_id;

    const unnamed = await register(s.port, { redirect_uris: ['http://127.0.0.1/cb'] });
    assert.equal(unnamed.status, 201, unnamed.text);
    assert.deepEqual(Object.keys(unnamed.json), ['client_id', 'client_id_issued_at', 'redirect_uris', 'grant_types', 'response_types', 'token_endpoint_auth_method']);
    assert.equal(s.oauth.store.clientCount(), 2);
  } finally {
    await s.close();
  }

  const again = createOAuth({ publicUrl: PUB, stateDir: s.stateDir, token: TOKEN, log: () => {} });
  assert.deepEqual(await again.clients.resolveClient(id),
    { ok: true, client: { client_id: id, client_name: 'My client', redirect_uris: REDIRECTS, kind: 'dcr', host: null } });
});

test('register refusals', async () => {
  const s = await start();
  try {
    const o = await request(s.port, 'OPTIONS', '/oauth/register');
    assert.equal(o.status, 204);
    assert.equal(o.headers['access-control-allow-methods'], 'POST, OPTIONS');
    assert.equal(o.headers['access-control-allow-headers'], 'Content-Type');
    assert.equal(o.headers['access-control-allow-origin'], '*');

    const g = await request(s.port, 'GET', '/oauth/register');
    assertError(g, 405, 'invalid_request', 'use POST');
    assert.equal(g.headers.allow, 'POST, OPTIONS');

    assertError(await register(s.port, { redirect_uris: REDIRECTS }, 'text/plain'), 400, 'invalid_client_metadata', 'the body must be application/json');
    assertError(await register(s.port, '{'), 400, 'invalid_client_metadata', 'the body must be a JSON object');
    assertError(await register(s.port, '[]'), 400, 'invalid_client_metadata', 'the body must be a JSON object');

    const many = Array.from({ length: 21 }, (_, i) => `http://localhost/cb${i}`);
    for (const body of [{}, { redirect_uris: [] }, { redirect_uris: many }])
      assertError(await register(s.port, body), 400, 'invalid_redirect_uri', 'redirect_uris must be 1-20 strings');
    assertError(await register(s.port, { redirect_uris: ['http://evil.example/cb'] }), 400, 'invalid_redirect_uri',
      'redirect URI http://evil.example/cb is not allowed: only https, or http on localhost, 127.0.0.1 or [::1]');
    assertError(await register(s.port, { redirect_uris: REDIRECTS, token_endpoint_auth_method: 'client_secret_post' }), 400, 'invalid_client_metadata',
      'only token_endpoint_auth_method none is supported');
    assertError(await register(s.port, { redirect_uris: REDIRECTS, grant_types: ['client_credentials'] }), 400, 'invalid_client_metadata',
      'grant_types must include authorization_code');

    const big = await register(s.port, JSON.stringify({ redirect_uris: REDIRECTS, pad: 'x'.repeat(20_000) }));
    assertError(big, 413, 'invalid_client_metadata', 'request body too large');
    assert.equal(big.headers['cache-control'], 'no-store');

    assert.equal(s.oauth.store.clientCount(), 0);
    assert.ok(s.logs.includes('everkeep: http POST 400 (oauth register: invalid_redirect_uri)'), s.logs.join('\n'));
    assert.ok(s.logs.includes('everkeep: http POST 413 (oauth register: invalid_client_metadata)'), s.logs.join('\n'));
  } finally {
    await s.close();
  }
});

test('register cap: the oldest client without a grant is pruned; refused when every client has a grant', async () => {
  const clock = makeClock();
  const stateDir = tmpDir();
  // Clients 0-2 are the oldest and have grants; client 3 is the oldest without one.
  writeFullStore(stateDir, clock.t, i => i < 3 || i % 10 === 5);
  const s = await start({ stateDir, clock });
  try {
    assert.equal(s.oauth.store.clientCount(), O.MAX_CLIENTS);
    const r = await register(s.port, { redirect_uris: REDIRECTS });
    assert.equal(r.status, 201, r.text);
    assert.equal(s.oauth.store.clientCount(), O.MAX_CLIENTS);
    assert.deepEqual(await s.oauth.clients.resolveClient(clientIdFor(3)), { ok: false, error: 'invalid_client', description: 'unknown client' });
    for (const kept of [0, 1, 2, 4, 99])
      assert.equal((await s.oauth.clients.resolveClient(clientIdFor(kept))).ok, true, `client ${kept}`);
    assert.equal((await s.oauth.clients.resolveClient(r.json.client_id)).ok, true);
    const onDisk = JSON.parse(fs.readFileSync(s.oauth.store.file, 'utf8')).clients;
    assert.equal(Object.keys(onDisk).length, O.MAX_CLIENTS);
    assert.equal(clientIdFor(3) in onDisk, false);
  } finally {
    await s.close();
  }

  const fullDir = tmpDir();
  writeFullStore(fullDir, clock.t, () => true);
  const f = await start({ stateDir: fullDir, clock });
  try {
    assertError(await register(f.port, { redirect_uris: REDIRECTS }), 400, 'invalid_client_metadata', 'too many registered clients');
    assert.equal(f.oauth.store.clientCount(), O.MAX_CLIENTS);
  } finally {
    await f.close();
  }
});

test('register rate limit: the 11th registration in a minute gets 429; after 60 s it works', async () => {
  const s = await start();
  try {
    for (let i = 0; i < O.REGISTRATIONS_PER_MIN; i++) {
      const r = await register(s.port, { redirect_uris: REDIRECTS });
      assert.equal(r.status, 201, r.text);
      s.clock.move(1000);
    }
    assertError(await register(s.port, { redirect_uris: REDIRECTS }), 429, 'temporarily_unavailable', 'too many registrations; try again in a minute');
    assert.equal(s.oauth.store.clientCount(), O.REGISTRATIONS_PER_MIN);
    s.clock.move(60_000);
    assert.equal((await register(s.port, { redirect_uris: REDIRECTS })).status, 201);
  } finally {
    await s.close();
  }
});

test('metadata names registration_endpoint and client_id_metadata_document_supported', async () => {
  const s = await start();
  try {
    const r = await request(s.port, 'GET', '/.well-known/oauth-authorization-server');
    assert.equal(r.status, 200);
    assert.equal(r.text, AS_BODY);
  } finally {
    await s.close();
  }
});

test('a token change forgets registered clients', async () => {
  const s = await start();
  let id;
  try {
    const r = await register(s.port, { redirect_uris: REDIRECTS });
    assert.equal(r.status, 201, r.text);
    id = r.json.client_id;
  } finally {
    await s.close();
  }
  const logs = [];
  const other = createOAuth({ publicUrl: PUB, stateDir: s.stateDir, token: crypto.randomBytes(32).toString('hex'), log: l => logs.push(l) });
  assert.deepEqual(await other.clients.resolveClient(id), { ok: false, error: 'invalid_client', description: 'unknown client' });
  assert.equal(other.store.clientCount(), 0);
  assert.deepEqual(logs, ['everkeep: the token changed: every OAuth sign-in is revoked']);
});
