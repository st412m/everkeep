'use strict';
// OAuth on the HTTP endpoint: discovery documents, 401 challenge, token
// endpoint, access tokens on /mcp; with OAuth off nothing changes.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const S = require('../src/server.js');
const H = require('../src/http.js');
const { createOAuth } = require('../src/oauth.js');
const { pkceChallenge } = require('../src/oauth-store.js');
const { tmpDir } = require('./helpers.js');

const V = tmpDir();
fs.writeFileSync(path.join(V, 'a.md'), 'hello\n');
S.init(V);

// Generated per run: fixtures, not credentials.
const TOKEN = crypto.randomBytes(32).toString('hex');
const WRONG = 'FAKE-wrong-token-0123456789abcdefghijk';
const PUB = 'https://notes.example.com/mcp';
const CLIENT = 'https://client.example/oauth/metadata.json';
const REDIRECT = 'https://client.example/callback';
const LIST = { jsonrpc: '2.0', id: 2, method: 'tools/list' };
const DAY = 24 * 3600_000;

const PRM_BODY = '{"resource":"https://notes.example.com/mcp","authorization_servers":["https://notes.example.com"],"scopes_supported":["vault"],"bearer_methods_supported":["header"],"resource_name":"Everkeep"}';
const AS_BODY = '{"issuer":"https://notes.example.com","authorization_endpoint":"https://notes.example.com/oauth/authorize","token_endpoint":"https://notes.example.com/oauth/token","registration_endpoint":"https://notes.example.com/oauth/register","response_types_supported":["code"],"grant_types_supported":["authorization_code","refresh_token"],"token_endpoint_auth_methods_supported":["none"],"code_challenge_methods_supported":["S256"],"scopes_supported":["vault"],"authorization_response_iss_parameter_supported":true,"client_id_metadata_document_supported":true}';
const MISSING = 'Bearer resource_metadata="https://notes.example.com/.well-known/oauth-protected-resource", scope="vault"';
const INVALID = 'Bearer error="invalid_token", resource_metadata="https://notes.example.com/.well-known/oauth-protected-resource", scope="vault"';

function makeClock() {
  let t = 1_800_000_000_000;
  return { now: () => t, move: ms => { t += ms; } };
}

// A handler with OAuth on its own port.
async function start({ publicUrl = PUB, privatePath = true, stateDir = tmpDir(), clock = makeClock(), logRequests = false, allowedHosts = [], policyPage = null } = {}) {
  const logs = [];
  const oauth = createOAuth({ publicUrl, privatePath, stateDir, token: TOKEN, now: clock.now, log: l => logs.push(l) });
  const srv = http.createServer(H.createHttpHandler({ token: TOKEN, host: '127.0.0.1', oauth, log: l => logs.push(l), logRequests, allowedHosts, policyPage }));
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  return { port: srv.address().port, oauth, logs, clock, stateDir, close: () => new Promise(r => srv.close(r)) };
}

// Raw request, so Host can be set; Host is 127.0.0.1:<port> unless given.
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

function mcp(port, p, headers = {}) {
  return request(port, 'POST', p, { headers: { 'content-type': 'application/json', accept: 'application/json', ...headers }, body: JSON.stringify(LIST) });
}

// POST /oauth/token with a form (an object or the encoded string).
function tokenPost(port, form, headers = {}) {
  const body = typeof form === 'string' ? form : new URLSearchParams(form).toString();
  return request(port, 'POST', '/oauth/token', { headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, body });
}

function newVerifier() {
  return crypto.randomBytes(32).toString('base64url');
}

function issue(s, verifier, { clientId = CLIENT, redirectUri = REDIRECT } = {}) {
  return s.oauth.issueCode({ clientId, clientName: 'Test client', redirectUri, codeChallenge: pkceChallenge(verifier), scope: 'vault' });
}

async function codeFlow(s, opts = {}) {
  const verifier = newVerifier();
  const code = issue(s, verifier, opts);
  const r = await tokenPost(s.port, { grant_type: 'authorization_code', code, redirect_uri: opts.redirectUri || REDIRECT, client_id: opts.clientId || CLIENT, code_verifier: verifier });
  assert.equal(r.status, 200, r.text);
  return { ...r.json, code, verifier };
}

function refreshPost(s, refreshToken, clientId = CLIENT) {
  return tokenPost(s.port, { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId });
}

function assertError(r, status, error, description) {
  assert.equal(r.status, status, r.text);
  assert.equal(r.json.error, error, r.text);
  if (description !== undefined) assert.equal(r.json.error_description, description);
}

// ---------------------------------------------------------------------------
// authorize as released in 1.2.0, for the comparison with OAuth off.
// ---------------------------------------------------------------------------

function sameSecret120(given, token) {
  const a = crypto.createHash('sha256').update(String(given)).digest();
  const b = crypto.createHash('sha256').update(token).digest();
  return crypto.timingSafeEqual(a, b);
}

const PRIVATE_PREFIX = '/private_';
const MCP_SUFFIX = '/mcp';
const PAGE_PATH = /^\/private_(.*?)\/policies(?:\/|$)/;

function authorize120(req, token) {
  let pathname;
  try {
    pathname = new URL(req.url || '/', 'http://localhost').pathname;
  } catch {
    return 'not_found';
  }
  if (pathname.startsWith('/.well-known/')) return 'not_found';
  const page = pathname.startsWith(PRIVATE_PREFIX) ? PAGE_PATH.exec(pathname) : null;
  if (page) return sameSecret120(page[1], token) ? 'page' : 'not_found';
  if (pathname.startsWith(PRIVATE_PREFIX) && pathname.endsWith(MCP_SUFFIX)) {
    const candidate = pathname.slice(PRIVATE_PREFIX.length, -MCP_SUFFIX.length);
    return sameSecret120(candidate, token) ? 'ok' : 'not_found';
  }
  if (pathname === MCP_SUFFIX) {
    const header = req.headers.authorization;
    if (header === undefined) return 'not_found';
    const m = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header);
    return m && sameSecret120(m[1], token) ? 'ok' : 'unauthorized';
  }
  return 'not_found';
}

// mulberry32: a seeded generator, so a failure can be replayed.
function seeded(seed) {
  return () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('oauth off: authorize matches 1.2.0 on 20 000 random requests', async t => {
  const SEED = 0x0a17120;
  const cases = Number(process.env.EVERKEEP_FUZZ_CASES) || 20_000;
  const rand = seeded(SEED);
  const pick = list => list[Math.floor(rand() * list.length)];
  const ascii = () => {
    let s = '';
    const n = 1 + Math.floor(rand() * 6);
    for (let i = 0; i < n; i++) s += String.fromCharCode(0x20 + Math.floor(rand() * 95));
    return rand() < 0.1 ? s + '\t' : s;
  };
  const fragments = ['/', '/mcp', '/MCP', '/mcp/', '/private_', TOKEN, WRONG, '/policies', '/policies/x', '/.well-known/', 'oauth-protected-resource', '%2F', '?q=1', '#f', '//', null];
  const auths = [undefined, `Bearer ${TOKEN}`, `bearer  ${TOKEN} `, `Bearer ${WRONG}`, 'Basic x', '', null];
  let differences = 0;
  let first = null;
  const tally = {};
  for (let i = 0; i < cases; i++) {
    let url = '';
    const n = Math.floor(rand() * 6);
    for (let k = 0; k < n; k++) {
      const f = pick(fragments);
      url += f === null ? ascii() : f;
    }
    let authorization = pick(auths);
    if (authorization === null) authorization = ascii();
    const req = { url, headers: authorization === undefined ? {} : { authorization } };
    const got = H.authorize(req, TOKEN);
    const want = authorize120(req, TOKEN);
    tally[want] = (tally[want] || 0) + 1;
    if (got !== want) {
      differences++;
      if (!first) first = { case: i, url, authorization, got, want };
    }
  }
  t.diagnostic(`seed ${SEED}, ${cases} cases, ${differences} differences; verdicts ${JSON.stringify(tally)}`);
  assert.equal(differences, 0, `first mismatch: ${JSON.stringify(first)}`);

  const srv = http.createServer(H.createHttpHandler({ token: TOKEN, host: '127.0.0.1', oauth: null, log: () => {} }));
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  try {
    const r = await request(srv.address().port, 'GET', '/.well-known/oauth-protected-resource');
    assert.equal(r.status, 404);
    assert.equal(r.text, '');
    assert.equal(r.headers['www-authenticate'], undefined);
  } finally {
    await new Promise(r => srv.close(r));
  }
});

test('discovery documents without a prefix', async () => {
  const s = await start();
  try {
    const docs = [...[...s.oauth.info.prmPaths].map(p => [p, PRM_BODY]), ...[...s.oauth.info.asPaths].map(p => [p, AS_BODY])];
    assert.equal(docs.length, 4);
    for (const [p, body] of docs) {
      const r = await request(s.port, 'GET', p);
      assert.equal(r.status, 200, p);
      assert.equal(r.text, body, p);
      assert.equal(r.headers['content-type'], 'application/json; charset=utf-8', p);
      assert.equal(r.headers['cache-control'], 'public, max-age=300', p);
      assert.equal(r.headers['access-control-allow-origin'], '*', p);
      const o = await request(s.port, 'OPTIONS', p);
      assert.equal(o.status, 204, p);
      assert.equal(o.headers['access-control-allow-origin'], '*');
      assert.equal(o.headers['access-control-allow-methods'], 'GET, OPTIONS');
      const post = await request(s.port, 'POST', p, { body: '{}' });
      assert.equal(post.status, 405, p);
      assert.equal(post.headers.allow, 'GET, OPTIONS');
      assert.equal(post.text, '');
    }
    for (const p of ['/.well-known/openid-configuration/x', '/.well-known/foo']) {
      const r = await request(s.port, 'GET', p);
      assert.equal(r.status, 404, p);
      assert.equal(r.text, '');
    }
  } finally {
    await s.close();
  }
});

test('with a prefix: documents at both forms, /pfx/mcp reaches MCP, the private path is not prefixed', async () => {
  const s = await start({ publicUrl: 'https://notes.example.com/pfx/mcp' });
  try {
    for (const p of ['/pfx/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/pfx/mcp']) {
      const r = await request(s.port, 'GET', p);
      assert.equal(r.status, 200, p);
      assert.deepEqual(r.json.authorization_servers, ['https://notes.example.com/pfx'], p);
      assert.equal(r.json.resource, 'https://notes.example.com/pfx/mcp', p);
    }
    for (const p of ['/.well-known/oauth-authorization-server/pfx', '/pfx/.well-known/openid-configuration']) {
      const r = await request(s.port, 'GET', p);
      assert.equal(r.status, 200, p);
      assert.equal(r.json.issuer, 'https://notes.example.com/pfx', p);
      assert.equal(r.json.token_endpoint, 'https://notes.example.com/pfx/oauth/token', p);
    }
    const c = await request(s.port, 'POST', '/pfx/mcp', { body: '{}' });
    assert.equal(c.status, 401);
    assert.equal(c.headers['www-authenticate'], 'Bearer resource_metadata="https://notes.example.com/pfx/.well-known/oauth-protected-resource", scope="vault"');
    for (const p of ['/pfx/mcp', '/mcp']) {
      const r = await mcp(s.port, p, { authorization: `Bearer ${TOKEN}` });
      assert.equal(r.status, 200, p);
      assert.equal(r.json.result.tools.length, 20, p);
    }
    assert.equal((await mcp(s.port, `/pfx/private_${TOKEN}/mcp`)).status, 404);
    const r = await mcp(s.port, `/private_${TOKEN}/mcp`);
    assert.equal(r.status, 200);
    assert.equal(r.json.result.tools.length, 20);
  } finally {
    await s.close();
  }
});

test('401 challenges', async () => {
  const s = await start();
  try {
    const none = await request(s.port, 'POST', '/mcp', { headers: { 'content-type': 'application/json' }, body: JSON.stringify(LIST) });
    assert.equal(none.status, 401);
    assert.equal(none.headers['www-authenticate'], MISSING);
    assert.equal(none.text, '');
    for (const h of [`Bearer ${WRONG}`, 'Basic x']) {
      const r = await mcp(s.port, '/mcp', { authorization: h });
      assert.equal(r.status, 401, h);
      assert.equal(r.headers['www-authenticate'], INVALID, h);
      assert.equal(r.headers['cache-control'], 'no-store');
      assert.equal(r.text, '');
    }
    assert.deepEqual(s.logs, ['everkeep: http POST 401 (no bearer token)', 'everkeep: http POST 401 (wrong bearer token)', 'everkeep: http POST 401 (wrong bearer token)']);
    for (const l of s.logs) assert.ok(!l.includes(TOKEN), l);
  } finally {
    await s.close();
  }
});

test('static Bearer and private path keep working; private_path false closes only /private_<t>/mcp', async () => {
  const policyPage = (req, res) => { res.writeHead(200); res.end('page'); };
  let s = await start({ policyPage });
  try {
    assert.equal((await mcp(s.port, '/mcp', { authorization: `Bearer ${TOKEN}` })).status, 200);
    assert.equal((await mcp(s.port, `/private_${TOKEN}/mcp`)).status, 200);
    assert.equal((await request(s.port, 'GET', `/private_${TOKEN}/policies`)).text, 'page');
  } finally {
    await s.close();
  }
  s = await start({ policyPage, privatePath: false });
  try {
    const closed = await mcp(s.port, `/private_${TOKEN}/mcp`);
    assert.equal(closed.status, 404);
    assert.equal(closed.text, '');
    const page = await request(s.port, 'GET', `/private_${TOKEN}/policies`);
    assert.equal(page.status, 200);
    assert.equal(page.text, 'page');
    assert.equal((await mcp(s.port, '/mcp', { authorization: `Bearer ${TOKEN}` })).status, 200);
  } finally {
    await s.close();
  }
});

test('code flow: issueCode, exchange, the access token reaches tools/list; a reused code revokes what it produced', async () => {
  const s = await start();
  try {
    const verifier = newVerifier();
    const code = issue(s, verifier);
    const form = { grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: CLIENT, code_verifier: verifier, resource: PUB };
    const r = await tokenPost(s.port, form);
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(Object.keys(r.json), ['access_token', 'token_type', 'expires_in', 'refresh_token', 'scope']);
    assert.equal(r.json.token_type, 'Bearer');
    assert.equal(r.json.expires_in, 3600);
    assert.equal(r.json.scope, 'vault');
    assert.equal(r.headers['content-type'], 'application/json; charset=utf-8');
    assert.equal(r.headers['cache-control'], 'no-store');
    assert.equal(r.headers.pragma, 'no-cache');
    assert.equal(r.headers['access-control-allow-origin'], '*');

    const l = await mcp(s.port, '/mcp', { authorization: `Bearer ${r.json.access_token}` });
    assert.equal(l.status, 200, l.text);
    assert.equal(l.json.result.tools.length, 20);

    assertError(await tokenPost(s.port, form), 400, 'invalid_grant', 'the code was already used');
    const after = await mcp(s.port, '/mcp', { authorization: `Bearer ${r.json.access_token}` });
    assert.equal(after.status, 401);
    assert.equal(after.headers['www-authenticate'], INVALID);
    assertError(await refreshPost(s, r.json.refresh_token), 400, 'invalid_grant');
  } finally {
    await s.close();
  }
});

test('token endpoint refusals', async () => {
  const s = await start();
  try {
    const exchange = (code, verifier, extra = {}) => tokenPost(s.port, { grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: CLIENT, code_verifier: verifier, ...extra });

    for (const [name, wrong] of [
      ['verifier', { code_verifier: newVerifier() }],
      ['redirect_uri', { redirect_uri: 'https://client.example/other' }],
      ['client_id', { client_id: 'https://other-client.example/metadata.json' }],
    ]) {
      const v = newVerifier();
      const code = issue(s, v);
      assertError(await exchange(code, v, wrong), 400, 'invalid_grant');
      assertError(await exchange(code, v), 400, 'invalid_grant', 'the code was already used');
      assert.equal(s.oauth.store.grantCount(), 0, name);
    }

    let v = newVerifier();
    let code = issue(s, v);
    s.clock.move(61_000);
    assertError(await exchange(code, v), 400, 'invalid_grant', 'the code is invalid or expired');

    v = newVerifier();
    code = issue(s, v);
    assertError(await exchange(code, v, { resource: 'https://other.example/mcp' }), 400, 'invalid_target');
    assertError(await tokenPost(s.port, { grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: CLIENT }), 400, 'invalid_request', 'code_verifier is required');
    assertError(await exchange(code, 'a'.repeat(42)), 400, 'invalid_request');
    assertError(await tokenPost(s.port, JSON.stringify({ grant_type: 'authorization_code', code }), { 'content-type': 'application/json' }), 400, 'invalid_request');
    assertError(await tokenPost(s.port, `grant_type=authorization_code&code=${code}&code=${code}&redirect_uri=x&client_id=y&code_verifier=${v}`), 400, 'invalid_request', 'parameter code appears more than once');
    assertError(await tokenPost(s.port, { grant_type: 'password', client_id: CLIENT }), 400, 'unsupported_grant_type');
    assertError(await tokenPost(s.port, 'grant_type=authorization_code&client_id=x&scope=vault%20extra'), 400, 'invalid_scope');
    assertError(await exchange(code, v, { client_secret: 'FAKE-x' }), 400, 'invalid_client');

    v = newVerifier();
    code = issue(s, v);
    const b = await tokenPost(s.port, { grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: CLIENT, code_verifier: v }, { authorization: 'Basic RkFLRS1jbGllbnQ6RkFLRS1zZWNyZXQ=' });
    assertError(b, 401, 'invalid_client');
    assert.equal(b.headers['www-authenticate'], 'Basic realm="everkeep"');

    const g = await request(s.port, 'GET', '/oauth/token');
    assertError(g, 405, 'invalid_request', 'use POST');
    assert.equal(g.headers.allow, 'POST, OPTIONS');

    const big = await tokenPost(s.port, 'a=' + 'x'.repeat(70_000 - 2));
    assertError(big, 413, 'invalid_request', 'request body too large');
    assert.equal(big.headers['cache-control'], 'no-store');
  } finally {
    await s.close();
  }
});

test('refresh rotation and reuse', async () => {
  const s = await start();
  try {
    const g = await codeFlow(s);
    const r1 = await refreshPost(s, g.refresh_token);
    assert.equal(r1.status, 200, r1.text);
    assert.notEqual(r1.json.refresh_token, g.refresh_token);
    assert.notEqual(r1.json.access_token, g.access_token);
    assert.equal((await mcp(s.port, '/mcp', { authorization: `Bearer ${g.access_token}` })).status, 200, 'earlier access tokens stay valid');

    assertError(await refreshPost(s, g.refresh_token), 400, 'invalid_grant', 'the refresh token was already used');
    const r2 = await refreshPost(s, r1.json.refresh_token);
    assert.equal(r2.status, 200, r2.text);

    s.clock.move(61_000);
    assertError(await refreshPost(s, r1.json.refresh_token), 400, 'invalid_grant', 'the refresh token was already used');
    assertError(await refreshPost(s, r2.json.refresh_token), 400, 'invalid_grant');
    assert.equal((await mcp(s.port, '/mcp', { authorization: `Bearer ${r2.json.access_token}` })).status, 401);
    assert.equal(s.oauth.store.grantCount(), 0);

    const h = await codeFlow(s);
    assertError(await refreshPost(s, h.refresh_token, 'https://other-client.example/metadata.json'), 400, 'invalid_grant', 'the refresh token was issued to another client');
    assert.equal((await refreshPost(s, h.refresh_token)).status, 200, 'the grant is kept');
  } finally {
    await s.close();
  }
});

test('expiry', async () => {
  const s = await start();
  try {
    const a = await codeFlow(s);
    s.clock.move(3601_000);
    assert.equal((await mcp(s.port, '/mcp', { authorization: `Bearer ${a.access_token}` })).status, 401);
    s.clock.move(30 * DAY + 1 - 3601_000);
    assertError(await refreshPost(s, a.refresh_token), 400, 'invalid_grant', 'the refresh token has expired');

    const b = await codeFlow(s);
    const c = await codeFlow(s);
    s.clock.move(29 * DAY);
    const b1 = await refreshPost(s, b.refresh_token);
    const c1 = await refreshPost(s, c.refresh_token);
    assert.equal(b1.status, 200);
    assert.equal(c1.status, 200);
    s.clock.move(30 * DAY - 1);
    assert.equal((await refreshPost(s, b1.json.refresh_token)).status, 200, 'valid until day 59');
    s.clock.move(2);
    assertError(await refreshPost(s, c1.json.refresh_token), 400, 'invalid_grant', 'the refresh token has expired');
  } finally {
    await s.close();
  }
});

test('a changed public_url ends the grants issued for the old one', async () => {
  const stateDir = tmpDir();
  const first = await start({ stateDir });
  let g;
  try {
    g = await codeFlow(first);
  } finally {
    await first.close();
  }
  const second = await start({ stateDir, publicUrl: 'https://other.example/mcp' });
  try {
    assert.equal(second.oauth.store.grantCount(), 1);
    assertError(await refreshPost(second, g.refresh_token), 400, 'invalid_grant', 'the refresh token was issued for another resource');
    assert.equal(second.oauth.store.grantCount(), 0);
  } finally {
    await second.close();
  }
});

test('localhost bind: Host checked on OAuth routes, Origin not', async () => {
  let s = await start();
  try {
    const r = await request(s.port, 'GET', '/.well-known/oauth-protected-resource', { headers: { host: 'notes.example.com' } });
    assert.equal(r.status, 403);
    assert.equal(r.text, '{"jsonrpc":"2.0","error":{"code":-32000,"message":"Invalid Host: notes.example.com"},"id":null}');
    assert.deepEqual(s.logs, ['everkeep: http GET 403 (Host not local)']);
    const t = await tokenPost(s.port, '', { origin: 'https://evil.example' });
    assertError(t, 400, 'invalid_request', 'client_id is required');
  } finally {
    await s.close();
  }
  s = await start({ allowedHosts: ['notes.example.com'] });
  try {
    const r = await request(s.port, 'GET', '/.well-known/oauth-protected-resource', { headers: { host: 'notes.example.com' } });
    assert.equal(r.status, 200);
    assert.equal(r.text, PRM_BODY);
  } finally {
    await s.close();
  }
});

test('no secret in any log line', async () => {
  const s = await start({ logRequests: true });
  const secrets = [TOKEN];
  try {
    const g = await codeFlow(s);
    secrets.push(g.code, g.verifier, g.access_token, g.refresh_token);
    const r = await refreshPost(s, g.refresh_token);
    assert.equal(r.status, 200);
    secrets.push(r.json.access_token, r.json.refresh_token);
    await refreshPost(s, g.refresh_token);
    await tokenPost(s.port, { grant_type: 'authorization_code', code: g.code, redirect_uri: REDIRECT, client_id: CLIENT, code_verifier: g.verifier });

    const v = newVerifier();
    const code = issue(s, v);
    secrets.push(v, code);
    await tokenPost(s.port, { grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: CLIENT, code_verifier: newVerifier() });
    await tokenPost(s.port, `grant_type=authorization_code&code=${code}&code=${code}`);
    await tokenPost(s.port, { grant_type: 'refresh_token', refresh_token: g.refresh_token, client_id: CLIENT, client_secret: 'FAKE-x' });
    await mcp(s.port, '/mcp', { authorization: `Bearer ${g.access_token}` });
    await mcp(s.port, '/mcp', { authorization: `Bearer ${TOKEN}` });
    await mcp(s.port, `/private_${TOKEN}/mcp`);
    await new Promise(res => setTimeout(res, 50));
  } finally {
    await s.close();
  }
  assert.ok(s.logs.some(l => l.startsWith('[req] ')), s.logs.join('\n'));
  assert.ok(s.logs.includes('everkeep: http POST 400 (oauth token: invalid_grant)'), s.logs.join('\n'));
  for (const l of s.logs) for (const x of secrets) assert.ok(!l.includes(x), l);
});
