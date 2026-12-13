'use strict';
// The oauth setting: config file, env EVERKEEP_OAUTH_PUBLIC_URL, validation.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const C = require('../src/config.js');
const { tmpDir, writeJson } = require('./helpers.js');

function setup() {
  const base = tmpDir();
  const home = path.join(base, 'home');
  const cwd = path.join(base, 'cwd');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  return { base, home, cwd };
}

function errorOf(fn) {
  try { fn(); } catch (e) { return e; }
  assert.fail('expected an error');
}

const OK = 'https://notes.example.com/mcp';

test('oauth absent: no oauth key in settings or sources', () => {
  const s = setup();
  const r = C.loadConfig({ env: {}, cwd: s.cwd, homedir: s.home });
  assert.equal('oauth' in r.settings, false);
  assert.equal('oauth' in r.sources, false);
  const cfg = writeJson(path.join(s.base, 'c.json'), { port: 1234 });
  const f = C.loadConfig({ env: { EVERKEEP_CONFIG: cfg }, cwd: s.cwd, homedir: s.home });
  assert.equal('oauth' in f.settings, false);
  assert.equal('oauth' in f.sources, false);
});

test('oauth.public_url accepted forms; private_path defaults to true', () => {
  const s = setup();
  for (const url of [OK, 'https://notes.example.com/pfx/a.b/mcp', 'http://127.0.0.1:3100/mcp', 'http://localhost:3100/mcp', 'http://[::1]:3100/mcp']) {
    assert.equal(C.oauthUrlProblem(url), null, url);
    const cfg = writeJson(path.join(s.base, 'c.json'), { oauth: { public_url: url } });
    const r = C.loadConfig({ env: { EVERKEEP_CONFIG: cfg }, cwd: s.cwd, homedir: s.home });
    assert.deepEqual(r.settings.oauth, { public_url: url, private_path: true }, url);
    assert.equal(r.sources.oauth, `config ${cfg}`);
  }
  const cfg = writeJson(path.join(s.base, 'c2.json'), { oauth: { public_url: OK, private_path: false } });
  const r = C.loadConfig({ env: { EVERKEEP_CONFIG: cfg }, cwd: s.cwd, homedir: s.home });
  assert.deepEqual(r.settings.oauth, { public_url: OK, private_path: false });
  assert.equal(r.sources.oauth, `config ${cfg}`);
});

test('oauth.public_url refused forms, exact messages', () => {
  const R1 = 'must be a URL like https://notes.example.com/mcp';
  const R2 = 'must not carry a user name, a password, a query or a fragment';
  const R3 = 'must start with https:// (http:// only for localhost)';
  const R4 = 'must end in /mcp, after an optional prefix of plain path segments (A-Z a-z 0-9 . _ ~ -)';
  const R5 = 'must be written as https://notes.example.com/mcp';
  const cases = [
    [{ public_url: 7 }, `"oauth.public_url" ${R1}`],
    [{ public_url: 'notes.example.com/mcp' }, `"oauth.public_url" ${R1}`],
    [{ public_url: 'https://u:p@notes.example.com/mcp' }, `"oauth.public_url" ${R2}`],
    [{ public_url: 'https://notes.example.com/mcp?x=1' }, `"oauth.public_url" ${R2}`],
    [{ public_url: 'https://notes.example.com/mcp#f' }, `"oauth.public_url" ${R2}`],
    [{ public_url: 'http://notes.example.com/mcp' }, `"oauth.public_url" ${R3}`],
    [{ public_url: 'https://notes.example.com/mcp/' }, `"oauth.public_url" ${R4}`],
    [{ public_url: 'https://notes.example.com/' }, `"oauth.public_url" ${R4}`],
    [{ public_url: 'https://notes.example.com/a%20b/mcp' }, `"oauth.public_url" ${R4}`],
    [{ public_url: 'https://Notes.Example.com/mcp' }, `"oauth.public_url" ${R5}`],
    [{ public_url: 'https://notes.example.com:443/mcp' }, `"oauth.public_url" ${R5}`],
    [{}, '"oauth.public_url" is required'],
    [[], '"oauth" must be an object'],
    [{ public_url: OK, login: 1 }, 'unknown key "oauth.login"'],
    [{ public_url: OK, private_path: 'no' }, '"oauth.private_path" must be true or false'],
  ];
  for (const [oauth, line] of cases) {
    const e = errorOf(() => C.parseConfig({ oauth }, 'f.json'));
    assert.equal(e.name, 'ConfigError');
    assert.equal(e.message, `f.json: invalid config\n  ${line}`, JSON.stringify(oauth));
  }
});

test('env EVERKEEP_OAUTH_PUBLIC_URL wins over the file, keeps the file\'s private_path, works alone, and is validated', () => {
  const s = setup();
  const envUrl = 'https://env.example.com/mcp';
  const cfg = writeJson(path.join(s.base, 'c.json'), { oauth: { public_url: OK, private_path: false } });
  let r = C.loadConfig({ env: { EVERKEEP_CONFIG: cfg, EVERKEEP_OAUTH_PUBLIC_URL: envUrl }, cwd: s.cwd, homedir: s.home });
  assert.deepEqual(r.settings.oauth, { public_url: envUrl, private_path: false });
  assert.equal(r.sources.oauth, 'env EVERKEEP_OAUTH_PUBLIC_URL');

  r = C.loadConfig({ env: { EVERKEEP_OAUTH_PUBLIC_URL: envUrl }, cwd: s.cwd, homedir: s.home });
  assert.deepEqual(r.settings.oauth, { public_url: envUrl, private_path: true });
  assert.equal(r.sources.oauth, 'env EVERKEEP_OAUTH_PUBLIC_URL');

  r = C.loadConfig({ env: { EVERKEEP_OAUTH_PUBLIC_URL: '' }, cwd: s.cwd, homedir: s.home });
  assert.equal('oauth' in r.settings, false, 'an empty env variable counts as unset');

  const e = errorOf(() => C.loadConfig({ env: { EVERKEEP_OAUTH_PUBLIC_URL: 'http://notes.example.com/mcp' }, cwd: s.cwd, homedir: s.home }));
  assert.equal(e.name, 'ConfigError');
  assert.equal(e.message, 'env EVERKEEP_OAUTH_PUBLIC_URL: "oauth.public_url" must start with https:// (http:// only for localhost)');
});
