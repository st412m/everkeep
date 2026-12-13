'use strict';
// Listing and revoking OAuth sign-ins: the store methods, a running store
// noticing changes on disk, and everkeep oauth list|revoke.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const O = require('../src/oauth-store.js');
const { createOAuth } = require('../src/oauth.js');
const { tmpDir, CLI, isolatedEnv } = require('./helpers.js');

// Generated per run: fixtures, not credentials.
const TOKEN = crypto.randomBytes(32).toString('hex');
const RES = 'https://n.example/mcp';
const CLIENT = 'https://client.example/oauth/metadata.json';
const REDIRECT = 'http://localhost:3118/callback';

const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const fingerprint = token => sha('everkeep oauth grants\n' + token);
const iso = t => new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z');

function clock(start = 1_800_000_000_000) {
  let t = start;
  return { now: () => t, move: ms => { t += ms; } };
}

function grantRecord(created, name = null) {
  return {
    client_id: CLIENT, client_name: name, redirect_uri: REDIRECT, scope: 'vault', resource: RES,
    created, refreshed: created, refresh_hash: sha(crypto.randomBytes(16).toString('hex')), refresh_expires: created + O.REFRESH_TTL_MS,
    prev_refresh_hash: null, prev_until: 0,
  };
}

// A full code exchange on a store.
function grant(store, { resource = RES, clientName = 'Test client' } = {}) {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const code = store.issueCode({ clientId: CLIENT, clientName, redirectUri: REDIRECT, codeChallenge: O.pkceChallenge(verifier), scope: 'vault', resource });
  const r = store.redeemCode({ code, clientId: CLIENT, redirectUri: REDIRECT, codeVerifier: verifier, resource });
  assert.equal(r.ok, true, JSON.stringify(r));
  return r;
}

function run(args, env) {
  const r = spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8', timeout: 30000 });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

test('listGrants and revoke by prefix, ambiguous and short prefixes refused, --all', () => {
  const dir = tmpDir();
  const c = clock();
  const a = 'abcdef01' + '0'.repeat(24);
  const b = 'abcdef02' + '1'.repeat(24);
  const z = 'fedcba98' + '2'.repeat(24);
  const grants = { [a]: grantRecord(c.now() - 3000, 'A'), [b]: grantRecord(c.now() - 1000), [z]: grantRecord(c.now() - 2000, 'Z') };
  fs.writeFileSync(path.join(dir, O.STORE_FILE), JSON.stringify({ version: 1, token: fingerprint(TOKEN), clients: {}, grants }));
  const store = O.createStore({ stateDir: dir, token: TOKEN, now: c.now, log: () => {} });

  const list = store.listGrants();
  assert.deepEqual(list.map(g => g.id), [a, z, b]);
  assert.deepEqual(list[0], { id: a, client_id: CLIENT, client_name: 'A', redirect_uri: REDIRECT, created: c.now() - 3000, refreshed: c.now() - 3000, refresh_expires: c.now() - 3000 + O.REFRESH_TTL_MS });

  assert.deepEqual(store.revoke('abcde'), { ok: false, reason: 'give at least 6 characters of a sign-in id' });
  assert.deepEqual(store.revoke(''), { ok: false, reason: 'give at least 6 characters of a sign-in id' });
  assert.deepEqual(store.revoke('abcdef'), { ok: false, reason: 'ambiguous: matches 2 sign-ins' });
  assert.deepEqual(store.revoke('abcdef03'), { ok: false, reason: 'not found' });
  assert.deepEqual(store.revoke('ABCDEF01'), { ok: false, reason: 'not found' });
  assert.equal(store.grantCount(), 3);

  assert.deepEqual(store.revoke('abcdef01'), { ok: true, revoked: [a] });
  assert.deepEqual(store.revoke('abcdef01'), { ok: false, reason: 'not found' });
  assert.deepEqual(store.listGrants().map(g => g.id), [z, b]);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(store.file, 'utf8')).grants).sort(), [b, z].sort());

  const all = store.revoke('--all');
  assert.equal(all.ok, true);
  assert.deepEqual(all.revoked.sort(), [b, z].sort());
  assert.deepEqual(store.listGrants(), []);
  assert.deepEqual(JSON.parse(fs.readFileSync(store.file, 'utf8')).grants, {});
  assert.deepEqual(store.revoke('--all'), { ok: true, revoked: [] });
});

test('a running server notices a revoke written by another store at once', () => {
  const dir = tmpDir();
  const c = clock();
  const server = O.createStore({ stateDir: dir, token: TOKEN, now: c.now, log: () => {} });
  const kept = grant(server);
  c.move(1000);
  const ended = grant(server);
  assert.equal(server.checkAccess(ended.access_token, RES), true);
  const endedId = server.listGrants()[1].id;

  const cli = O.createStore({ stateDir: dir, token: TOKEN, now: c.now, log: () => {} });
  assert.equal(cli.grantCount(), 2);
  assert.deepEqual(cli.revoke(endedId.slice(0, 12)), { ok: true, revoked: [endedId] });

  assert.equal(server.checkAccess(ended.access_token, RES), false);
  assert.deepEqual(server.refresh({ refreshToken: ended.refresh_token, clientId: CLIENT, resource: RES }),
    { ok: false, error: 'invalid_grant', description: 'the refresh token is invalid' });
  assert.equal(server.checkAccess(kept.access_token, RES), true);
  assert.equal(server.refresh({ refreshToken: kept.refresh_token, clientId: CLIENT, resource: RES }).ok, true);
  assert.equal(server.grantCount(), 1);
});

test('a running server notices the file disappearing and a broken file', () => {
  const dir = tmpDir();
  const logs = [];
  const server = O.createStore({ stateDir: dir, token: TOKEN, log: l => logs.push(l) });
  const g = grant(server);
  assert.equal(server.grantCount(), 1);
  fs.unlinkSync(server.file);
  assert.equal(server.checkAccess(g.access_token, RES), false);
  assert.equal(server.grantCount(), 0);
  assert.deepEqual(logs, []);

  const h = grant(server);
  assert.equal(server.checkAccess(h.access_token, RES), true);
  fs.writeFileSync(server.file, '{');
  assert.equal(server.checkAccess(h.access_token, RES), false);
  assert.equal(server.grantCount(), 0);
  assert.deepEqual(logs, [`everkeep: warning: ${server.file} is not a valid OAuth grant store (not JSON); starting with no OAuth sign-ins`]);
  assert.equal(server.grantCount(), 0);
  assert.equal(logs.length, 1, 'warned once per change');
});

test('CLI: oauth list and oauth revoke', () => {
  const base = tmpDir();
  const home = path.join(base, 'home');
  const stateDir = path.join(base, 'state');
  fs.mkdirSync(home);
  fs.mkdirSync(stateDir);
  const env = isolatedEnv(home, { EVERKEEP_STATE_DIR: stateDir, EVERKEEP_TOKEN: TOKEN });

  const c = clock(Date.now() - 60_000);
  const oauth = createOAuth({ publicUrl: 'http://localhost:3100/mcp', stateDir, token: TOKEN, now: c.now, log: () => {} });
  grant(oauth.store, { resource: oauth.info.resource, clientName: 'Café ✓ app' });
  c.move(1000);
  grant(oauth.store, { resource: oauth.info.resource, clientName: null });
  assert.equal(oauth.store.registerClient({ clientName: 'Desk', redirectUris: [REDIRECT] }).ok, true);
  const grants = oauth.store.listGrants();
  const names = ['Caf? ? app', '-'];
  const lineOf = (g, i) => `${g.id.slice(0, 12)}  ${CLIENT}  ${names[i]}  redirect localhost:3118  since ${iso(g.created)}  last refresh ${iso(g.refreshed)}  until ${iso(g.refresh_expires)}`;

  let r = run(['oauth', 'list'], env);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, `${lineOf(grants[0], 0)}\n${lineOf(grants[1], 1)}\nregistered apps: 1\n`);
  assert.match(r.stdout, /^[\x20-\x7e\n]*$/, 'ASCII only');

  r = run(['oauth', 'revoke', grants[0].id.slice(0, 12)], env);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, `revoked 1 sign-in(s): ${grants[0].id.slice(0, 12)}\n`);
  r = run(['oauth', 'list'], env);
  assert.equal(r.stdout, `${lineOf(grants[1], 1)}\nregistered apps: 1\n`);

  r = run(['oauth', 'revoke', 'abcdef'], env);
  assert.equal(r.code, 1);
  assert.equal(r.stderr, 'everkeep: not found\n');
  r = run(['oauth', 'revoke', 'abc'], env);
  assert.equal(r.code, 1);
  assert.equal(r.stderr, 'everkeep: give at least 6 characters of a sign-in id\n');

  r = run(['oauth', 'revoke', '--all'], env);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, `revoked 1 sign-in(s): ${grants[1].id.slice(0, 12)}\n`);
  r = run(['oauth', 'list'], env);
  assert.equal(r.code, 0);
  assert.equal(r.stdout, 'registered apps: 1\n');
  assert.equal(oauth.store.grantCount(), 0, 'the store in this process noticed');
});

test('CLI: oauth usage errors and no store', () => {
  const base = tmpDir();
  const home = path.join(base, 'home');
  const stateDir = path.join(base, 'state');
  fs.mkdirSync(home);
  fs.mkdirSync(stateDir);
  const env = isolatedEnv(home, { EVERKEEP_STATE_DIR: stateDir, EVERKEEP_TOKEN: TOKEN });
  for (const args of [['oauth'], ['oauth', 'nope'], ['oauth', 'revoke'], ['oauth', 'revoke', 'a', 'b'], ['oauth', 'list', 'x']]) {
    const r = run(args, env);
    assert.equal(r.code, 2, `${args.join(' ')}: ${r.stderr}`);
    assert.ok(r.stderr.startsWith('everkeep: '), r.stderr);
    assert.ok(r.stderr.includes('everkeep oauth list'), r.stderr);
  }
  let r = run(['oauth', 'list'], env);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, 'no OAuth sign-ins\n');

  r = run(['oauth', 'list'], isolatedEnv(home, { EVERKEEP_STATE_DIR: stateDir }));
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, 'no token yet, so no OAuth sign-ins\n');
  assert.equal(fs.readdirSync(stateDir).length, 0, 'nothing written');
});
