'use strict';
// The consent page at /oauth/authorize: GET shows it, POST approves or denies;
// refusals as pages or redirects; wrong-token limits; oauth.cimd false.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const S = require('../src/server.js');
const H = require('../src/http.js');
const C = require('../src/oauth-clients.js');
const { escapeHtml } = require('../src/oauth-page.js');
const A = require('../src/oauth.js');
const { pkceChallenge } = require('../src/oauth-store.js');
const { tmpDir } = require('./helpers.js');
const CHATGPT_METADATA = require('./fixtures/oauth-client-chatgpt.json');

const V = tmpDir();
fs.writeFileSync(path.join(V, 'a.md'), 'hello\n');
S.init(V);

// Generated per run: fixtures, not credentials.
const TOKEN = crypto.randomBytes(32).toString('hex');
const PUB = 'https://notes.example.com/mcp';
const ORIGIN = 'https://notes.example.com';
const ISS = 'https://notes.example.com';
const CIMD_HOST = 'app.example.com';
const CIMD_ID = `https://${CIMD_HOST}/oauth/client.json`;
const CIMD_REDIRECT = 'https://app.example.com/cb';
const DCR_LOOPBACK = 'http://127.0.0.1/cb';
const DCR_HTTPS = 'https://dcr.example/cb?keep=1';
const LIST = { jsonrpc: '2.0', id: 2, method: 'tools/list' };
const CIMD_HINT = "If this server cannot reach the app's host (for example claude.ai or chatgpt.com), set oauth.cimd to false (env EVERKEEP_OAUTH_CIMD=false) and restart. Apps then register themselves.";
const AS_NO_CIMD = '{"issuer":"https://notes.example.com","authorization_endpoint":"https://notes.example.com/oauth/authorize","token_endpoint":"https://notes.example.com/oauth/token","registration_endpoint":"https://notes.example.com/oauth/register","response_types_supported":["code"],"grant_types_supported":["authorization_code","refresh_token"],"token_endpoint_auth_methods_supported":["none"],"code_challenge_methods_supported":["S256"],"scopes_supported":["vault"],"authorization_response_iss_parameter_supported":true}';

const csp = extra => `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'${extra ? ' ' + extra : ''}; frame-ancestors 'none'; base-uri 'none'`;

function makeClock() {
  let t = 1_800_000_000_000;
  return { now: () => t, move: ms => { t += ms; } };
}

// A plain http server on 127.0.0.1 standing in for https client metadata hosts.
async function local(answer) {
  const srv = http.createServer(answer);
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  return {
    fetchOptions: {
      request: (url, opts, cb) => {
        const u = new URL(url);
        return http.request(`http://${u.hostname}:${port}${u.pathname}`, opts, cb);
      },
      lookup: C.guardedLookup({ resolve: (h, o, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }]), isAllowed: () => true }),
    },
    close: () => {
      srv.closeAllConnections();
      return new Promise(r => srv.close(r));
    },
  };
}

function cimdServer() {
  return local((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ client_id: `https://${CIMD_HOST}${req.url}`, client_name: 'Client App', redirect_uris: [CIMD_REDIRECT] }));
  });
}

// A handler with OAuth on its own port and one registered (DCR) client.
async function start({ clock = makeClock(), clientOptions = {}, cimd = true, logRequests = false } = {}) {
  const logs = [];
  const oauth = A.createOAuth({ publicUrl: PUB, stateDir: tmpDir(), token: TOKEN, now: clock.now, log: l => logs.push(l), clientOptions, cimd });
  const srv = http.createServer(H.createHttpHandler({ token: TOKEN, host: '127.0.0.1', oauth, log: l => logs.push(l), logRequests }));
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const reg = oauth.store.registerClient({ clientName: 'Desk app', redirectUris: [DCR_LOOPBACK, DCR_HTTPS] });
  assert.equal(reg.ok, true);
  return { port: srv.address().port, oauth, logs, clock, dcr: reg.client_id, close: () => new Promise(r => srv.close(r)) };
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

function newVerifier() {
  return crypto.randomBytes(32).toString('base64url');
}

// Valid authorize parameters for a client; `extra` overrides or adds (null drops).
function authParams(clientId, redirectUri, extra = {}, verifier = newVerifier()) {
  const p = { response_type: 'code', client_id: clientId, redirect_uri: redirectUri, code_challenge: pkceChallenge(verifier), code_challenge_method: 'S256', state: 'st-1', ...extra };
  for (const k of Object.keys(p)) if (p[k] === null) delete p[k];
  return p;
}

function getAuthorize(port, params) {
  const q = typeof params === 'string' ? params : new URLSearchParams(params).toString();
  return request(port, 'GET', `/oauth/authorize?${q}`);
}

function postAuthorize(port, form, origin = ORIGIN) {
  const headers = { 'content-type': 'application/x-www-form-urlencoded' };
  if (origin !== null) headers.origin = origin;
  return request(port, 'POST', '/oauth/authorize', { headers, body: new URLSearchParams(form).toString() });
}

function requestIdOf(page) {
  const m = /<input type="hidden" name="request_id" value="([^"]+)">/.exec(page.text);
  assert.ok(m, page.text);
  return m[1];
}

function assertPageHeaders(r, extra) {
  assert.equal(r.headers['content-type'], 'text/html; charset=utf-8');
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.equal(r.headers['referrer-policy'], 'same-origin');
  assert.equal(r.headers['x-frame-options'], 'DENY');
  assert.equal(r.headers['x-content-type-options'], 'nosniff');
  assert.equal(r.headers['content-security-policy'], csp(extra));
  assert.equal(r.headers.location, undefined);
  assert.ok(!r.text.includes('<script'), r.text);
}

function assertErrorPage(r, status, message) {
  assert.equal(r.status, status, r.text);
  assertPageHeaders(r, null);
  assert.ok(r.text.includes(`<p>${escapeHtml(message)}</p>`), r.text);
}

// A 302 to the redirect URI: returns its URL.
function assertRedirect(r, redirectUri) {
  assert.equal(r.status, 302, r.text);
  assert.equal(r.text, '');
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.equal(r.headers['referrer-policy'], 'no-referrer');
  const u = new URL(r.headers.location);
  const want = new URL(redirectUri);
  assert.equal(u.origin + u.pathname, want.origin + want.pathname);
  return u;
}

// GET the consent page and POST approve with `token`.
async function signIn(s, token, { clientId = s.dcr, redirectUri = DCR_HTTPS } = {}) {
  const verifier = newVerifier();
  const page = await getAuthorize(s.port, authParams(clientId, redirectUri, {}, verifier));
  assert.equal(page.status, 200, page.text);
  const r = await postAuthorize(s.port, { request_id: requestIdOf(page), token, action: 'approve' });
  return { r, verifier };
}

function tokenPost(port, form) {
  return request(port, 'POST', '/oauth/token', { headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString() });
}

test('GET authorize: consent page for a DCR app and for a CIMD app', async () => {
  const meta = await cimdServer();
  const s = await start({ clientOptions: meta.fetchOptions });
  try {
    const d = await getAuthorize(s.port, authParams(s.dcr, 'http://127.0.0.1:3118/cb'));
    assert.equal(d.status, 200, d.text);
    assertPageHeaders(d, 'http://127.0.0.1:3118');
    assert.ok(d.text.includes('<title>Sign in to Everkeep</title>'));
    assert.ok(d.text.includes('<strong>Desk app</strong> wants to use your Everkeep vault'), d.text);
    assert.ok(d.text.includes('This app registered itself: its name is not verified.'));
    assert.ok(d.text.includes('Vault: https://notes.example.com/mcp'));
    assert.ok(d.text.includes('After you approve, your browser goes to <strong>127.0.0.1:3118</strong>.'));
    assert.ok(d.text.includes('This app receives the answer on this computer (127.0.0.1:3118).'));
    assert.match(requestIdOf(d), /^[A-Za-z0-9_-]{43}$/);
    assert.ok(d.text.includes('<form method="post">'));

    const c = await getAuthorize(s.port, authParams(CIMD_ID, CIMD_REDIRECT));
    assert.equal(c.status, 200, c.text);
    assertPageHeaders(c, 'https://app.example.com');
    assert.ok(c.text.includes('<strong>app.example.com</strong> wants to use your Everkeep vault'), c.text);
    assert.ok(c.text.includes('It calls itself Client App.'));
    assert.ok(!c.text.includes('This app registered itself'));
    assert.ok(!c.text.includes('receives the answer on this computer'));
    assert.ok(c.text.includes('Vault: https://notes.example.com/mcp'));
    assert.ok(c.text.includes('After you approve, your browser goes to <strong>app.example.com</strong>.'));
    assert.notEqual(requestIdOf(c), requestIdOf(d));
  } finally {
    await s.close();
    await meta.close();
  }
});

test('GET authorize: refusals shown as pages (no redirect)', async () => {
  const s = await start();
  try {
    const p = authParams(s.dcr, DCR_LOOPBACK);
    assertErrorPage(await getAuthorize(s.port, { ...p, client_id: '' }), 400, 'client_id is required');
    assertErrorPage(await getAuthorize(s.port, { ...p, client_id: 'ekd_' + '0'.repeat(32) }), 400, 'unknown client');
    assertErrorPage(await getAuthorize(s.port, authParams(s.dcr, null)), 400, 'redirect_uri is required');
    assertErrorPage(await getAuthorize(s.port, { ...p, redirect_uri: 'http://127.0.0.1:3118/other' }), 400, 'this redirect_uri is not registered for the app');
    assert.equal((await getAuthorize(s.port, { ...p, redirect_uri: 'http://127.0.0.1:55555/cb' })).status, 200, 'port-agnostic loopback');
    assertErrorPage(await getAuthorize(s.port, new URLSearchParams(p).toString() + '&state=again'), 400, 'parameter state appears more than once');
    assert.ok(s.logs.includes('everkeep: http GET 400 (oauth authorize: invalid_client)'), s.logs.join('\n'));
  } finally {
    await s.close();
  }
});

test('GET authorize: refusals redirected with state and iss', async () => {
  const s = await start();
  try {
    for (const [extra, error, description] of [
      [{ response_type: 'token' }, 'unsupported_response_type', undefined],
      [{ code_challenge: null }, 'invalid_request', 'code_challenge (S256) is required'],
      [{ code_challenge_method: 'plain' }, 'invalid_request', 'code_challenge_method must be S256'],
      [{ scope: 'vault admin' }, 'invalid_scope', 'the only scope is vault'],
      [{ resource: 'https://other.example/mcp' }, 'invalid_target', 'the resource does not match'],
    ]) {
      const before = s.logs.length;
      const r = await getAuthorize(s.port, authParams(s.dcr, DCR_HTTPS, extra));
      const u = assertRedirect(r, DCR_HTTPS);
      assert.equal(u.searchParams.get('error'), error, JSON.stringify(extra));
      if (description !== undefined) assert.equal(u.searchParams.get('error_description'), description);
      assert.equal(u.searchParams.get('state'), 'st-1');
      assert.equal(u.searchParams.get('iss'), ISS);
      assert.equal(u.searchParams.get('keep'), '1', 'the redirect URI keeps its own query');
      assert.equal(s.logs.length, before, 'redirects are not logged');
    }
  } finally {
    await s.close();
  }
});

test('scope vault offline_access is accepted; an empty scope too', async () => {
  const s = await start();
  try {
    for (const scope of ['vault offline_access', 'vault', ''])
      assert.equal((await getAuthorize(s.port, authParams(s.dcr, DCR_HTTPS, { scope }))).status, 200, scope);
  } finally {
    await s.close();
  }
});

test('POST approve with the right token: 302 with code, state and iss; the code exchanges at /oauth/token', async () => {
  const s = await start();
  try {
    const { r, verifier } = await signIn(s, TOKEN);
    const u = assertRedirect(r, DCR_HTTPS);
    assert.match(u.searchParams.get('code'), /^ekc_[A-Za-z0-9_-]{43}$/);
    assert.equal(u.searchParams.get('state'), 'st-1');
    assert.equal(u.searchParams.get('iss'), ISS);
    assert.equal(u.searchParams.get('keep'), '1');

    const t = await tokenPost(s.port, { grant_type: 'authorization_code', code: u.searchParams.get('code'), redirect_uri: DCR_HTTPS, client_id: s.dcr, code_verifier: verifier });
    assert.equal(t.status, 200, t.text);
    const l = await request(s.port, 'POST', '/mcp', {
      headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${t.json.access_token}` },
      body: JSON.stringify(LIST),
    });
    assert.equal(l.status, 200, l.text);
    assert.equal(l.json.result.tools.length, 20);
    assert.equal(s.oauth.store.listGrants()[0].client_name, 'Desk app');
  } finally {
    await s.close();
  }
});

test('ChatGPT signs in with its published metadata and exchanges and refreshes tokens as a public client', async () => {
  const { client_id: clientId, redirect_uris: [redirectUri] } = CHATGPT_METADATA;
  const meta = await local((req, res) => {
    assert.equal(req.url, '/oauth/client.json');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(CHATGPT_METADATA));
  });
  const s = await start({ clientOptions: meta.fetchOptions });
  try {
    const discovery = await request(s.port, 'GET', '/.well-known/oauth-authorization-server');
    assert.equal(discovery.status, 200, discovery.text);
    assert.deepEqual(discovery.json.token_endpoint_auth_methods_supported, ['none']);
    assert.equal(discovery.json.client_id_metadata_document_supported, true);

    const verifier = newVerifier();
    const page = await getAuthorize(s.port, authParams(clientId, redirectUri, { resource: PUB }, verifier));
    assert.equal(page.status, 200, page.text);
    assert.ok(page.text.includes('It calls itself ChatGPT.'), page.text);
    const approved = await postAuthorize(s.port, { request_id: requestIdOf(page), token: TOKEN, action: 'approve' });
    const callback = assertRedirect(approved, redirectUri);
    const code = callback.searchParams.get('code');
    assert.match(code, /^ekc_[A-Za-z0-9_-]{43}$/);
    assert.equal(callback.searchParams.get('state'), 'st-1');

    const exchanged = await tokenPost(s.port, {
      grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: redirectUri, code_verifier: verifier, resource: PUB,
    });
    assert.equal(exchanged.status, 200, exchanged.text);
    const listed = await request(s.port, 'POST', '/mcp', {
      headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${exchanged.json.access_token}` },
      body: JSON.stringify(LIST),
    });
    assert.equal(listed.status, 200, listed.text);
    assert.equal(listed.json.result.tools.length, 20);

    const refreshed = await tokenPost(s.port, {
      grant_type: 'refresh_token', client_id: clientId, refresh_token: exchanged.json.refresh_token, resource: PUB,
    });
    assert.equal(refreshed.status, 200, refreshed.text);
    assert.ok(refreshed.json.access_token && refreshed.json.refresh_token, refreshed.text);
    assert.notEqual(refreshed.json.refresh_token, exchanged.json.refresh_token);
    assert.equal(s.oauth.store.listGrants()[0].client_name, 'ChatGPT');
  } finally {
    await s.close();
    await meta.close();
  }
});

test('the token is accepted as the bare value, the Bearer line, the Authorization line and the connector path', async () => {
  const s = await start();
  try {
    for (const form of [` ${TOKEN} `, `Bearer ${TOKEN}`, `authorization: bearer ${TOKEN}`, `Authorization: Bearer ${TOKEN}`,
      `https://notes.example.com/private_${TOKEN}/mcp`, `/private_${TOKEN}/policies`]) {
      const { r } = await signIn(s, form);
      const u = assertRedirect(r, DCR_HTTPS);
      assert.ok(u.searchParams.get('code'), form.replace(TOKEN, '[token]'));
    }
  } finally {
    await s.close();
  }
});

test('POST deny: 302 access_denied with state and iss; the request is gone', async () => {
  const s = await start();
  try {
    const page = await getAuthorize(s.port, authParams(s.dcr, DCR_HTTPS));
    const id = requestIdOf(page);
    const u = assertRedirect(await postAuthorize(s.port, { request_id: id, action: 'deny' }), DCR_HTTPS);
    assert.equal(u.searchParams.get('error'), 'access_denied');
    assert.equal(u.searchParams.get('error_description'), 'the owner denied access');
    assert.equal(u.searchParams.get('state'), 'st-1');
    assert.equal(u.searchParams.get('iss'), ISS);
    assert.equal(u.searchParams.get('code'), null);
    assertErrorPage(await postAuthorize(s.port, { request_id: id, token: TOKEN, action: 'approve' }), 400, 'Start it again from the app.');
  } finally {
    await s.close();
  }
});

test('wrong token: 401 page with the error, then after 5 wrong tries the request ends; nothing secret in the logs', async () => {
  const s = await start({ logRequests: true });
  const typed = [];
  try {
    const page = await getAuthorize(s.port, authParams(s.dcr, DCR_HTTPS));
    const id = requestIdOf(page);
    for (let i = 1; i < A.WRONG_TOKEN_PER_REQUEST; i++) {
      const wrong = `FAKE-wrong-${i}-${crypto.randomBytes(16).toString('hex')}`;
      typed.push(wrong);
      const r = await postAuthorize(s.port, { request_id: id, token: wrong, action: 'approve' });
      assert.equal(r.status, 401, r.text);
      assertPageHeaders(r, 'https://dcr.example');
      assert.ok(r.text.includes(`<p class="err">That is not this server&#39;s token.</p>`), r.text);
      assert.equal(requestIdOf(r), id);
      assert.ok(!r.text.includes(wrong));
    }
    const last = `Bearer FAKE-wrong-last-${crypto.randomBytes(16).toString('hex')}`;
    typed.push(last);
    const r = await postAuthorize(s.port, { request_id: id, token: last, action: 'approve' });
    assertErrorPage(r, 400, 'Start the sign-in again from the app.');
    assert.ok(r.text.includes('<h1>Too many wrong tokens</h1>'));
    assertErrorPage(await postAuthorize(s.port, { request_id: id, token: TOKEN, action: 'approve' }), 400, 'Start it again from the app.');
    await new Promise(res => setTimeout(res, 50));
  } finally {
    await s.close();
  }
  assert.ok(s.logs.includes('everkeep: http POST 401 (oauth authorize: wrong token)'), s.logs.join('\n'));
  assert.ok(s.logs.includes('everkeep: http POST 400 (oauth authorize: wrong token)'), s.logs.join('\n'));
  for (const l of s.logs) for (const x of [TOKEN, ...typed, ...typed.map(x => x.replace(/^Bearer /, ''))]) assert.ok(!l.includes(x), l);
});

test('global limit: the 21st wrong token in 10 minutes gets 429 even on a fresh request; after the window it works', async () => {
  const s = await start();
  try {
    const wrong = () => `FAKE-${crypto.randomBytes(16).toString('hex')}`;
    let n = 0;
    while (n < A.WRONG_TOKEN_MAX) {
      const id = requestIdOf(await getAuthorize(s.port, authParams(s.dcr, DCR_HTTPS)));
      for (let i = 0; i < A.WRONG_TOKEN_PER_REQUEST && n < A.WRONG_TOKEN_MAX; i++, n++) {
        const r = await postAuthorize(s.port, { request_id: id, token: wrong(), action: 'approve' });
        assert.equal(r.status, i === A.WRONG_TOKEN_PER_REQUEST - 1 ? 400 : 401, r.text);
      }
      s.clock.move(1000);
    }
    const id = requestIdOf(await getAuthorize(s.port, authParams(s.dcr, DCR_HTTPS)));
    for (const token of [wrong(), TOKEN]) {
      const r = await postAuthorize(s.port, { request_id: id, token, action: 'approve' });
      assert.equal(r.status, 429, r.text);
      assertPageHeaders(r, 'https://dcr.example');
      assert.ok(r.text.includes('<p class="err">Too many wrong tokens. Wait a few minutes and try again.</p>'), r.text);
      assert.equal(requestIdOf(r), id, 'the request stays');
    }
    assert.ok(s.logs.includes('everkeep: http POST 429 (oauth authorize: too many wrong tokens)'), s.logs.join('\n'));

    s.clock.move(A.WRONG_TOKEN_WINDOW_MS);
    const { r } = await signIn(s, TOKEN);
    assert.ok(assertRedirect(r, DCR_HTTPS).searchParams.get('code'));
  } finally {
    await s.close();
  }
});

test('POST from another origin or without Origin is refused with 403; an expired request_id gives the expired page', async () => {
  const s = await start();
  try {
    const id = requestIdOf(await getAuthorize(s.port, authParams(s.dcr, DCR_HTTPS)));
    for (const origin of ['https://evil.example', null, 'http://127.0.0.1']) {
      const r = await postAuthorize(s.port, { request_id: id, token: TOKEN, action: 'approve' }, origin);
      assertErrorPage(r, 403, 'the form was not sent from this page');
      assert.ok(r.text.includes('<h1>Forbidden</h1>'));
    }
    s.clock.move(A.AUTH_REQUEST_TTL_MS + 1);
    const r = await postAuthorize(s.port, { request_id: id, token: TOKEN, action: 'approve' });
    assertErrorPage(r, 400, 'Start it again from the app.');
    assert.ok(r.text.includes('<h1>This sign-in has expired</h1>'));
    assert.ok(s.logs.includes('everkeep: http POST 403 (oauth authorize: origin)'), s.logs.join('\n'));
  } finally {
    await s.close();
  }
});

test('oauth.cimd false: no client_id_metadata_document_supported in the metadata; an https client_id gets the page saying the server does not accept client metadata documents; a DCR app signs in', async () => {
  const s = await start({ cimd: false, clientOptions: { request: () => assert.fail('no fetch with oauth.cimd false') } });
  try {
    const d = await request(s.port, 'GET', '/.well-known/oauth-authorization-server');
    assert.equal(d.status, 200);
    assert.equal(d.text, AS_NO_CIMD);

    const r = await getAuthorize(s.port, authParams(CIMD_ID, CIMD_REDIRECT));
    assertErrorPage(r, 400, 'this server does not accept client metadata documents (oauth.cimd is false); the client must register');
    assert.ok(r.text.includes('<h1>Unknown app</h1>'));
    assert.ok(!r.text.includes('class="hint"'), r.text);

    const reg = await request(s.port, 'POST', '/oauth/register', { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Claude', redirect_uris: [CIMD_REDIRECT] }) });
    assert.equal(reg.status, 201, reg.text);
    const { r: a, verifier } = await signIn(s, TOKEN, { clientId: reg.json.client_id, redirectUri: CIMD_REDIRECT });
    const u = assertRedirect(a, CIMD_REDIRECT);
    const t = await tokenPost(s.port, { grant_type: 'authorization_code', code: u.searchParams.get('code'), redirect_uri: CIMD_REDIRECT, client_id: reg.json.client_id, code_verifier: verifier });
    assert.equal(t.status, 200, t.text);
  } finally {
    await s.close();
  }
});

test('an unreachable client metadata document gives the oauth.cimd hint', async () => {
  const meta = await local((req, res) => {
    res.writeHead(302, { location: 'https://claude.com/app-unavailable-in-region' });
    res.end();
  });
  const s = await start({ clientOptions: meta.fetchOptions });
  try {
    const r = await getAuthorize(s.port, authParams(CIMD_ID, CIMD_REDIRECT));
    assertErrorPage(r, 400, 'client metadata document: redirects are not followed');
    assert.ok(r.text.includes(`<p class="hint">${escapeHtml(CIMD_HINT)}</p>`), r.text);
  } finally {
    await s.close();
    await meta.close();
  }
});
