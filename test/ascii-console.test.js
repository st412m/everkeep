'use strict';
// Everkeep's own console texts are ASCII: Windows PowerShell 5.1 garbles other
// characters printed by Node.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { tmpDir, CLI, isolatedEnv } = require('./helpers.js');
const H = require('../src/http.js');

const ASCII = /^[\x00-\x7f]*$/;

// Code lines without comments: a line that starts with // or *, and a trailing // comment.
function codeLines(file) {
  return fs.readFileSync(path.join(__dirname, '..', 'src', file), 'utf8').split('\n')
    .map((l, i) => ({ n: i + 1, text: l }))
    .filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l.text))
    .map(l => ({ n: l.n, text: l.text.replace(/\s\/\/\s.*$/, '') }));
}

for (const file of ['cli.js', 'retention.js'])
  test(`${file}: no character outside ASCII in code`, () => {
    const bad = codeLines(file).filter(l => !ASCII.test(l.text)).map(l => `${file}:${l.n}: ${l.text.trim()}`);
    assert.deepEqual(bad, []);
  });

test('the non-local bind note is ASCII', () => {
  assert.match(H.bindNote(false), ASCII);
});

test('check-config with an ASCII vault path prints ASCII only', () => {
  const base = tmpDir();
  const home = path.join(base, 'home');
  const vault = path.join(base, 'vault');
  fs.mkdirSync(home);
  fs.mkdirSync(vault);
  const r = spawnSync(process.execPath, [CLI, 'check-config'], { env: isolatedEnv(home, { EVERKEEP_VAULT: vault }), encoding: 'utf8', timeout: 30000 });
  assert.match(r.stdout, ASCII, r.stdout);
  assert.match(r.stderr, ASCII, r.stderr);
  assert.match(r.stdout, /^vault: .* - directory$/m);
});
