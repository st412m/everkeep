'use strict';
// OAuth clients: client_id metadata documents (CIMD) fetched with SSRF guards
// and cached, redirect URI rules, and the routing of resolveClient.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const http = require('http');
const net = require('net');
const C = require('../src/oauth-clients.js');
const O = require('../src/oauth-store.js');
const { tmpDir } = require('./helpers.js');
const CHATGPT_METADATA = require('./fixtures/oauth-client-chatgpt.json');

const HOST = 'app.example.com';
const CC_REDIRECTS = ['http://localhost/callback', 'http://127.0.0.1/callback'];
const NO_STORE = { getClient: () => null };

function clock() {
  let t = 1_800_000_000_000;
  return { now: () => t, move: ms => { t += ms; } };
}

// A plain http server on 127.0.0.1; fetchOptions send an https client_id to it
// with its host name kept, through a lookup that resolves every name to 127.0.0.1.
async function local(answer) {
  const st = { count: 0, requests: 0 };
  const srv = http.createServer((req, res) => {
    st.count++;
    answer(req, res, st);
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  st.fetchOptions = {
    request: (url, opts, cb) => {
      st.requests++;
      const u = new URL(url);
      return http.request(`http://${u.hostname}:${port}${u.pathname}`, opts, cb);
    },
    lookup: C.guardedLookup({ resolve: (h, o, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }]), isAllowed: () => true }),
  };
  st.close = () => {
    srv.closeAllConnections();
    return new Promise(r => srv.close(r));
  };
  return st;
}

function jsonAnswer(res, body, headers = {}) {
  res.writeHead(200, { 'content-type': 'application/json', ...headers });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

// A valid document for the requested path.
function validDoc(req, res) {
  jsonAnswer(res, { client_id: `https://${HOST}${req.url}`, client_name: 'Client', redirect_uris: ['https://app.example.com/cb'] });
}

test('cimdUrlProblem: accepted and refused client_id URLs', () => {
  for (const ok of ['https://claude.ai/oauth/claude-code-client-metadata', 'https://app.example.com/oauth/client.json'])
    assert.equal(C.cimdUrlProblem(ok), null, ok);
  const HTTPS = 'client_id must be an https URL';
  const PARTS = 'client_id must not carry a user name, a password, a query or a fragment';
  const IP = 'client_id must name a host, not an IP address';
  const long = 'https://app.example.com/' + 'a'.repeat(2049 - 'https://app.example.com/'.length);
  assert.equal(long.length, 2049);
  for (const [value, problem] of [
    [7, HTTPS],
    ['http://app.example.com/c.json', HTTPS],
    ['https://u@app.example.com/c.json', PARTS],
    ['https://app.example.com/c.json?x=1', PARTS],
    ['https://app.example.com/c.json#f', PARTS],
    ['https://app.example.com:8443/c.json', 'client_id must use the default https port'],
    ['https://127.0.0.1/c.json', IP],
    ['https://[::1]/c.json', IP],
    ['https://app.example.com/', 'client_id must have a path'],
    ['https://App.Example.com/c.json', 'client_id must be written as https://app.example.com/c.json'],
    [long, HTTPS],
  ]) assert.equal(C.cimdUrlProblem(value), problem, String(value).slice(0, 60));
});

test('publicAddress: blocked ranges and public addresses', () => {
  for (const a of ['127.0.0.1', '10.1.2.3', '172.31.0.1', '192.168.1.54', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', // scan-secrets:allow
    '255.255.255.255', '198.51.100.7', '::1', '::', 'fd00::1', 'fe80::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', // scan-secrets:allow
    '64:ff9b::a00:1', '2001:db8::1'])
    assert.equal(C.publicAddress(a, net.isIP(a)), false, a);
  for (const a of ['1.1.1.1', '160.79.104.10', '2606:4700:4700::1111', '::ffff:8.8.8.8'])
    assert.equal(C.publicAddress(a, net.isIP(a)), true, a);
});

test('redirectUriProblem and redirectAllowed', () => {
  const ONLY = 'only https, or http on localhost, 127.0.0.1 or [::1]';
  for (const [value, why] of [
    ['x', 'not a URL'],
    ['https://a.example/cb#f', 'it has a fragment'],
    ['https://u:p@a.example/cb', 'it carries a user name or a password'], // scan-secrets:allow
    ['http://a.example/cb', ONLY],
    ['myapp://cb', ONLY],
  ]) assert.equal(C.redirectUriProblem(value), `redirect URI ${value} is not allowed: ${why}`, value);
  for (const ok of ['https://claude.ai/api/mcp/auth_callback', 'http://localhost/callback', 'http://127.0.0.1:3118/callback'])
    assert.equal(C.redirectUriProblem(ok), null, ok);

  const WEB = ['https://claude.ai/api/mcp/auth_callback'];
  assert.equal(C.redirectAllowed(WEB, 'https://claude.ai/api/mcp/auth_callback'), true);
  assert.equal(C.redirectAllowed(CC_REDIRECTS, 'http://localhost:3118/callback'), true);
  assert.equal(C.redirectAllowed(CC_REDIRECTS, 'http://127.0.0.1:50000/callback'), true);
  assert.equal(C.redirectAllowed(['http://[::1]/cb'], 'http://[::1]:9/cb'), true);

  assert.equal(C.redirectAllowed(CC_REDIRECTS, 'http://localhost:3118/other'), false);
  assert.equal(C.redirectAllowed(CC_REDIRECTS, 'http://localhost:3118/callback?x=1'), false);
  assert.equal(C.redirectAllowed(WEB, 'https://claude.ai:444/api/mcp/auth_callback'), false);
  assert.equal(C.redirectAllowed(['http://localhost/callback'], 'http://127.0.0.1:3118/callback'), false);
});

test('the published ChatGPT document is accepted for public-client sign-in', () => {
  assert.deepEqual(C.checkMetadata(CHATGPT_METADATA, CHATGPT_METADATA.client_id), {
    ok: true,
    client: {
      client_id: 'https://chatgpt.com/oauth/client.json',
      client_name: 'ChatGPT',
      redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'],
      kind: 'cimd',
      host: 'chatgpt.com',
    },
  });
});

test('the supported token authentication methods must be strings and include none', () => {
  for (const [methods, legacyMethod] of [
    [['private_key_jwt'], 'private_key_jwt'],
    [[], 'private_key_jwt'],
    ['none', 'private_key_jwt'],
    [null, 'private_key_jwt'],
    [['none', 42], 'private_key_jwt'],
    [['private_key_jwt'], 'none'],
  ]) {
    const doc = { ...CHATGPT_METADATA, token_endpoint_auth_methods_supported: methods, token_endpoint_auth_method: legacyMethod };
    assert.deepEqual(C.checkMetadata(doc, doc.client_id), {
      ok: false,
      reason: 'token_endpoint_auth_methods_supported must be an array of strings that includes none',
    }, JSON.stringify([methods, legacyMethod]));
  }
});

test('a valid document from a local server is accepted and cached for its max-age', async () => {
  const id = `https://${HOST}/oauth/client.json`;
  const srv = await local((req, res, st) => {
    st.accept = req.headers.accept;
    st.userAgent = req.headers['user-agent'];
    jsonAnswer(res, { client_id: id, client_name: 'T\u0007est', redirect_uris: CC_REDIRECTS }, { 'cache-control': 'max-age=120' });
  });
  try {
    const c = clock();
    const clients = C.createClients({ store: NO_STORE, now: c.now, fetchOptions: srv.fetchOptions });
    const r = await clients.resolveClient(id);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(r.client, { client_id: id, client_name: 'Test', redirect_uris: CC_REDIRECTS, kind: 'cimd', host: HOST });
    assert.equal(srv.count, 1);
    assert.equal(srv.accept, 'application/json');
    assert.match(srv.userAgent, /^everkeep\/\d+\.\d+\.\d+/);

    c.move(119_000);
    assert.equal((await clients.resolveClient(id)).ok, true);
    assert.equal(srv.count, 1, 'cached within max-age');

    c.move(2_000);
    assert.equal((await clients.resolveClient(id)).ok, true);
    assert.equal(srv.count, 2, 'fetched again after max-age');
  } finally {
    await srv.close();
  }
});

test('document refusals, each cached for 30 s', async () => {
  const docFor = n => `https://${HOST}/c/${n}.json`;
  const cases = [
    [(res) => { res.writeHead(302, { location: 'https://elsewhere.example/c.json' }); res.end(); }, 'redirects are not followed'],
    [(res) => { res.writeHead(404); res.end(); }, 'status 404'],
    [(res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('{}'); }, 'content type is not application/json'],
    [(res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      for (let i = 0; i < 7; i++) res.write('x'.repeat(10_000));
      res.end();
    }, `larger than ${C.CIMD_MAX_BYTES} bytes`],
    [(res) => jsonAnswer(res, '{'), 'not JSON'],
    [(res) => jsonAnswer(res, { client_id: 'https://other.example/c.json', redirect_uris: CC_REDIRECTS }), 'client_id in the document does not match its URL'],
    [(res, id) => jsonAnswer(res, { client_id: id }), 'redirect_uris must be 1-20 strings'],
    [(res, id) => jsonAnswer(res, { client_id: id, redirect_uris: ['http://evil.example/cb'] }),
      'redirect URI http://evil.example/cb is not allowed: only https, or http on localhost, 127.0.0.1 or [::1]'],
    [(res, id) => jsonAnswer(res, { client_id: id, redirect_uris: CC_REDIRECTS, token_endpoint_auth_method: 'client_secret_basic' }),
      'only token_endpoint_auth_method none is supported'],
  ];
  const srv = await local((req, res) => {
    const n = Number(/^\/c\/(\d+)\.json$/.exec(req.url)[1]);
    cases[n][0](res, docFor(n));
  });
  try {
    const c = clock();
    const clients = C.createClients({ store: NO_STORE, now: c.now, fetchOptions: srv.fetchOptions });
    for (let n = 0; n < cases.length; n++) {
      const want = { ok: false, error: 'invalid_client', description: `client metadata document: ${cases[n][1]}` };
      assert.deepEqual(await clients.resolveClient(docFor(n)), want, cases[n][1]);
      const before = srv.requests;
      c.move(1000);
      assert.deepEqual(await clients.resolveClient(docFor(n)), want, cases[n][1]);
      assert.equal(srv.requests, before, `no request within 30 s: ${cases[n][1]}`);
    }
    c.move(C.CIMD_FAIL_TTL_MS);
    const before = srv.requests;
    assert.equal((await clients.resolveClient(docFor(1))).description, 'client metadata document: status 404');
    assert.equal(srv.requests, before + 1, 'fetched again after 30 s');
  } finally {
    await srv.close();
  }

  const silent = await local(() => {});
  try {
    const clients = C.createClients({ store: NO_STORE, fetchOptions: { ...silent.fetchOptions, timeoutMs: 200 } });
    assert.deepEqual(await clients.resolveClient(docFor(0)), { ok: false, error: 'invalid_client', description: 'client metadata document: timed out' });
  } finally {
    await silent.close();
  }
});

test('guardedLookup refuses a name resolving to any blocked address; an IP-literal client_id never reaches the network', async () => {
  const call = (lookup, options) => new Promise(resolve => lookup('host.example', options, (err, ...rest) => resolve({ err, rest })));
  const stub = addresses => (hostname, options, cb) => {
    assert.equal(hostname, 'host.example');
    assert.deepEqual(options, { all: true, verbatim: true });
    cb(null, addresses);
  };

  const mixed = C.guardedLookup({ resolve: stub([{ address: '93.184.215.14', family: 4 }, { address: '10.0.0.5', family: 4 }]) }); // scan-secrets:allow
  for (const all of [true, false]) {
    const r = await call(mixed, { all });
    assert.equal(r.err.code, 'EBLOCKEDADDRESS');
    assert.equal(r.err.message, 'host.example resolves to a non-public address');
  }

  const addresses = [{ address: '93.184.215.14', family: 4 }, { address: '2606:2800:21f:cb07:6820:80da:af6b:8b2c', family: 6 }];
  const open = C.guardedLookup({ resolve: stub(addresses) });
  let r = await call(open, { all: true });
  assert.equal(r.err, null);
  assert.deepEqual(r.rest, [addresses]);
  r = await call(open, {});
  assert.equal(r.err, null);
  assert.deepEqual(r.rest, ['93.184.215.14', 4]);

  const failing = C.guardedLookup({ resolve: (h, o, cb) => cb(Object.assign(new Error('not found'), { code: 'ENOTFOUND' })) });
  assert.equal((await call(failing, { all: true })).err.code, 'ENOTFOUND');

  const clients = C.createClients({ store: NO_STORE, fetchOptions: { request: () => assert.fail('no request for an IP-literal client_id') } });
  assert.deepEqual(await clients.resolveClient('https://10.0.0.5/x'), { ok: false, error: 'invalid_client', description: 'client_id must name a host, not an IP address' }); // scan-secrets:allow
});

test('fetch rate limit: the 31st uncached fetch in a minute is refused, a cached one still resolves', async () => {
  const srv = await local(validDoc);
  try {
    const c = clock();
    const clients = C.createClients({ store: NO_STORE, now: c.now, fetchOptions: srv.fetchOptions });
    const id = n => `https://${HOST}/r/${n}.json`;
    for (let n = 0; n < C.CIMD_FETCHES_PER_MIN; n++) {
      const r = await clients.resolveClient(id(n));
      assert.equal(r.ok, true, JSON.stringify(r));
      c.move(100);
    }
    assert.equal(srv.requests, 30);
    assert.deepEqual(await clients.resolveClient(id(30)),
      { ok: false, error: 'temporarily_unavailable', description: 'too many client metadata fetches; try again in a minute' });
    assert.equal(srv.requests, 30);
    assert.equal((await clients.resolveClient(id(0))).ok, true, 'a cached client still resolves');
    assert.equal(srv.requests, 30);

    c.move(60_000);
    assert.equal((await clients.resolveClient(id(30))).ok, true);
    assert.equal(srv.requests, 31);
  } finally {
    await srv.close();
  }
});

test('resolveClient routes by form: https → CIMD, a registered ekd_ id → DCR, anything else → unknown client; concurrent resolves share one fetch', async () => {
  let release;
  const gate = new Promise(r => (release = r));
  const srv = await local(async (req, res) => {
    await gate;
    validDoc(req, res);
  });
  try {
    const store = O.createStore({ stateDir: tmpDir(), token: crypto.randomBytes(32).toString('hex'), log: () => {} });
    const reg = store.registerClient({ clientName: 'Registered', redirectUris: ['http://localhost/cb'] });
    assert.equal(reg.ok, true);
    const clients = C.createClients({ store, fetchOptions: srv.fetchOptions });

    const id = `https://${HOST}/shared.json`;
    const waiting = [clients.resolveClient(id), clients.resolveClient(id), clients.resolveClient(id)];
    await new Promise(r => setTimeout(r, 50));
    release();
    const results = await Promise.all(waiting);
    for (const r of results) {
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(r.client.kind, 'cimd');
      assert.equal(r.client.host, HOST);
    }
    assert.equal(srv.requests, 1, 'one fetch for concurrent resolves');

    assert.deepEqual(await clients.resolveClient(reg.client_id),
      { ok: true, client: { client_id: reg.client_id, client_name: 'Registered', redirect_uris: ['http://localhost/cb'], kind: 'dcr', host: null } });
    for (const other of ['ekd_' + '0'.repeat(32), 'my-client', 'http://app.example.com/c.json'])
      assert.deepEqual(await clients.resolveClient(other), { ok: false, error: 'invalid_client', description: 'unknown client' }, other);
    assert.deepEqual(await clients.resolveClient('HTTPS://app.example.com/c.json'),
      { ok: false, error: 'invalid_client', description: 'client_id must be written as https://app.example.com/c.json' });
    for (const missing of ['', undefined, 7])
      assert.deepEqual(await clients.resolveClient(missing), { ok: false, error: 'invalid_request', description: 'client_id is required' });
    assert.equal(srv.requests, 1);
  } finally {
    await srv.close();
  }
});
