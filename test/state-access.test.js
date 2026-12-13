'use strict';
// The token and the default state_dir are readable by this user only, and
// check-config says who can open them.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { tmpDir, CLI, isolatedEnv } = require('./helpers.js');

function run(args, env) {
  const r = spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8', timeout: 30000 });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

test('token --new, then check-config: the token file and the default state dir are this user only', () => {
  const base = tmpDir();
  const home = path.join(base, 'home');
  const vault = path.join(base, 'vault');
  fs.mkdirSync(home);
  fs.mkdirSync(vault);
  const env = isolatedEnv(home, { EVERKEEP_VAULT: vault });
  const t = run(['token', '--new'], env);
  assert.equal(t.code, 0, t.stderr);
  assert.doesNotMatch(t.stderr, /warning:/);
  const r = run(['check-config'], env);
  if (process.platform === 'win32') {
    assert.match(r.stdout, /^token file: this user and SYSTEM only \(inheritance off\)$/m, r.stdout);
    assert.match(r.stdout, /^state dir access: this user and SYSTEM only \(inheritance off\)$/m, r.stdout);
  } else {
    assert.match(r.stdout, /^token file: this user only \(mode 600\)$/m, r.stdout);
    assert.match(r.stdout, /^state dir access: this user only \(mode 700\)$/m, r.stdout);
  }
});

test('Windows: a token written plainly (as by 1.2.0) is restricted when the server starts on stdio', { skip: process.platform !== 'win32' && 'access lists are Windows only' }, () => {
  const base = tmpDir();
  const home = path.join(base, 'home');
  const vault = path.join(base, 'vault');
  const state = path.join(home, '.local', 'state', 'everkeep');
  fs.mkdirSync(state, { recursive: true });
  fs.mkdirSync(vault);
  fs.writeFileSync(path.join(state, 'token'), 'a'.repeat(64) + '\n');
  const env = isolatedEnv(home, { EVERKEEP_VAULT: vault });
  // stdio ends when stdin closes; the start is enough.
  const r = spawnSync(process.execPath, [CLI], { env, input: '', encoding: 'utf8', timeout: 30000 });
  assert.doesNotMatch(r.stderr, /warning:/, r.stderr);
  const c = run(['check-config'], env);
  assert.match(c.stdout, /^token file: this user and SYSTEM only \(inheritance off\)$/m, c.stdout);
});
