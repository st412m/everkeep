'use strict';
// OAuth through the CLI: the start line, a served document, the 401
// challenge, and check-config.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { tmpDir, writeJson, CLI, isolatedEnv } = require('./helpers.js');

function run(args, env) {
  const r = spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8', timeout: 30000 });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

function setup() {
  const base = tmpDir();
  const home = path.join(base, 'home');
  const vault = path.join(base, 'vault');
  fs.mkdirSync(home);
  fs.mkdirSync(vault);
  fs.writeFileSync(path.join(vault, 'note.md'), 'hello\n');
  return { base, home, vault };
}

// Starts `everkeep serve` and resolves once the start lines are out.
function serve(args, env) {
  const child = spawn(process.execPath, [CLI, 'serve', ...args], { env });
  const st = { child, stdout: '', stderr: '' };
  child.stdout.on('data', c => (st.stdout += c));
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`no start line: ${st.stderr}`)), 15000);
    child.on('exit', code => { clearTimeout(t); reject(new Error(`exited ${code}: ${st.stderr}`)); });
    child.stderr.on('data', c => {
      st.stderr += c;
      const m = / on [^ ]+:(\d+), vault /.exec(st.stderr);
      if (m && /\n$/.test(st.stderr) && (!/new token generated/.test(st.stderr) || /shown once/.test(st.stderr))) {
        clearTimeout(t);
        st.port = Number(m[1]);
        resolve(st);
      }
    });
  });
}

async function stop(st) {
  st.child.kill('SIGTERM');
  await new Promise(r => (st.child.exitCode !== null ? r() : st.child.once('exit', r)));
}

function request(port, method, p, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: { host: `localhost:${port}`, ...headers } }, res => {
      let text = '';
      res.on('data', c => (text += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('serve with EVERKEEP_OAUTH_PUBLIC_URL: start line, discovery document, 401 challenge', async () => {
  const s = setup();
  const st = await serve(['--port', '0', '--vault', s.vault], isolatedEnv(s.home, { EVERKEEP_OAUTH_PUBLIC_URL: 'http://localhost:3100/mcp' }));
  try {
    assert.equal(st.stderr.split('\n')[1], 'everkeep: oauth: on, resource http://localhost:3100/mcp, issuer http://localhost:3100, sign-ins 0');
    const d = await request(st.port, 'GET', '/.well-known/oauth-protected-resource');
    assert.equal(d.status, 200, d.text);
    assert.equal(JSON.parse(d.text).resource, 'http://localhost:3100/mcp');
    const c = await request(st.port, 'POST', '/mcp', { headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(c.status, 401);
    assert.equal(c.headers['www-authenticate'], 'Bearer resource_metadata="http://localhost:3100/.well-known/oauth-protected-resource", scope="vault"');
    assert.equal(st.stdout, '');
  } finally {
    await stop(st);
  }
});

test('check-config: oauth off, on from env, private path off from the file', () => {
  const s = setup();
  let r = run(['check-config'], isolatedEnv(s.home, { EVERKEEP_VAULT: s.vault }));
  assert.match(r.stdout, /^oauth: off$/m, r.stdout);

  r = run(['check-config'], isolatedEnv(s.home, { EVERKEEP_VAULT: s.vault, EVERKEEP_OAUTH_PUBLIC_URL: 'http://localhost:3100/mcp' }));
  assert.match(r.stdout, /^oauth: on \(env EVERKEEP_OAUTH_PUBLIC_URL\), resource http:\/\/localhost:3100\/mcp, issuer http:\/\/localhost:3100, private path on$/m, r.stdout);

  const cfg = writeJson(path.join(s.base, 'c.json'), { vault: s.vault, oauth: { public_url: 'https://notes.example.com/pfx/mcp', private_path: false } });
  r = run(['check-config'], isolatedEnv(s.home, { EVERKEEP_CONFIG: cfg }));
  const line = `oauth: on (config ${cfg}), resource https://notes.example.com/pfx/mcp, issuer https://notes.example.com/pfx, private path off`;
  assert.ok(r.stdout.split('\n').includes(line), r.stdout);
});

test('check-config prints the oauth store line once the store exists', () => {
  const crypto = require('crypto');
  const { createOAuth } = require('../src/oauth.js');
  const { pkceChallenge } = require('../src/oauth-store.js');
  const s = setup();
  const stateDir = path.join(s.base, 'state');
  fs.mkdirSync(stateDir);
  // Generated per run: a fixture, not a credential.
  const token = crypto.randomBytes(32).toString('hex');
  const env = isolatedEnv(s.home, { EVERKEEP_VAULT: s.vault, EVERKEEP_STATE_DIR: stateDir, EVERKEEP_TOKEN: token });
  let r = run(['check-config'], env);
  assert.doesNotMatch(r.stdout, /^oauth store:/m, r.stdout);

  const oauth = createOAuth({ publicUrl: 'http://localhost:3100/mcp', stateDir, token, log: () => {} });
  const clientId = 'https://client.example/oauth/metadata.json';
  const redirectUri = 'http://localhost/callback';
  const verifier = crypto.randomBytes(32).toString('base64url');
  const code = oauth.issueCode({ clientId, clientName: null, redirectUri, codeChallenge: pkceChallenge(verifier), scope: 'vault' });
  const t = oauth.store.redeemCode({ code, clientId, redirectUri, codeVerifier: verifier, resource: oauth.info.resource });
  assert.equal(t.ok, true, JSON.stringify(t));

  r = run(['check-config'], env);
  const want = process.platform === 'win32'
    ? /^oauth store: this user and SYSTEM only \(inheritance off\)$/m
    : /^oauth store: this user only \(mode 600\)$/m;
  assert.match(r.stdout, want, r.stdout);
});

test('cimd off shows in the start line and in check-config', async () => {
  const s = setup();
  const env = isolatedEnv(s.home, { EVERKEEP_OAUTH_PUBLIC_URL: 'http://localhost:3100/mcp', EVERKEEP_OAUTH_CIMD: 'false' });
  const st = await serve(['--port', '0', '--vault', s.vault], env);
  try {
    assert.equal(st.stderr.split('\n')[1], 'everkeep: oauth: on, resource http://localhost:3100/mcp, issuer http://localhost:3100, sign-ins 0, cimd off');
    const d = await request(st.port, 'GET', '/.well-known/oauth-authorization-server');
    assert.equal(d.status, 200, d.text);
    assert.equal('client_id_metadata_document_supported' in JSON.parse(d.text), false);
  } finally {
    await stop(st);
  }
  const r = run(['check-config'], { ...env, EVERKEEP_VAULT: s.vault });
  assert.ok(r.stdout.split('\n').includes('oauth: on (env EVERKEEP_OAUTH_PUBLIC_URL), resource http://localhost:3100/mcp, issuer http://localhost:3100, private path on, cimd off'), r.stdout);
});
