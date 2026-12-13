'use strict';
// rev is a hash of the file's bytes: a change in non-UTF-8 bytes changes the
// rev, and edit_file never rewrites a file that is not valid UTF-8.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const S = require('../src/server.js');
const { tmpDir } = require('./helpers.js');

const V = path.join(tmpDir(), 'vault');
fs.mkdirSync(V);
fs.writeFileSync(path.join(V, '.vault-policy'), '{"overwrite":"rev"}\n');
S.init(V);

async function call(name, args) {
  const r = await S.handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  return { text: r.result.content.map(c => c.text).join('\n'), isError: r.result.isError === true };
}
const sha8 = b => crypto.createHash('sha256').update(b).digest('hex').slice(0, 8);
const oldRev = text => crypto.createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 8);
const revIn = t => (t.match(/\brev\b"?:?\s*"?([0-9a-f]{8})/) || [])[1];
const TAIL = Buffer.from(' 1\ntwo\n');
const CP_A = Buffer.concat([Buffer.from([0xc0]), TAIL]); // cp1251 "А 1\ntwo\n"
const CP_B = Buffer.concat([Buffer.from([0xc1]), TAIL]); // cp1251 "Б 1\ntwo\n"

async function readRev(f) {
  const r = await call('read_text_file', { path: f, offset: 1, limit: 5 });
  assert.equal(r.isError, false, r.text);
  return revIn(r.text);
}

test('valid UTF-8, with and without BOM: rev is the same as in 1.2.0', async () => {
  for (const [name, content] of [['plain.md', 'plain\nтекст\n'], ['bom.md', '﻿with bom\nтекст\n']]) {
    const f = path.join(V, name);
    fs.writeFileSync(f, content, 'utf8');
    const rev = await readRev(f);
    assert.equal(rev, oldRev(content));
    assert.equal(rev, sha8(fs.readFileSync(f)));
    assert.equal(revIn((await call('get_file_info', { path: f })).text), rev);
  }
});

test('non-UTF-8: a change in non-UTF-8 bytes changes the rev', async () => {
  const f = path.join(V, 'change.txt');
  fs.writeFileSync(f, CP_A);
  const r1 = await readRev(f);
  fs.writeFileSync(f, CP_B);
  const r2 = await readRev(f);
  assert.notEqual(r1, r2);
  assert.equal(r1, sha8(CP_A));
  assert.equal(r2, sha8(CP_B));
});

test('binary that is not valid UTF-8: edit_file is refused, dry run too, and the bytes stay', async () => {
  const f = path.join(V, 'noedit.txt');
  const BIN = Buffer.concat([Buffer.from([0x00, 0xc0]), TAIL]);
  fs.writeFileSync(f, BIN);
  const rev = sha8(BIN);
  for (const dryRun of [false, true]) {
    const r = await call('edit_file', { path: f, rev, dryRun, edits: [{ oldText: 'two', newText: '2' }] });
    assert.equal(r.isError, true, r.text);
    assert.match(r.text, /not valid UTF-8/);
    assert.deepEqual(fs.readFileSync(f), BIN);
  }
});

test('1.2.0 regression: stale rev after an outside change in non-UTF-8 bytes writes nothing', async () => {
  const f = path.join(V, 'stale.txt');
  fs.writeFileSync(f, CP_A);
  const rev = await readRev(f);
  fs.writeFileSync(f, CP_B);
  const r = await call('edit_file', { path: f, rev, edits: [{ oldText: 'two', newText: '2' }] });
  assert.equal(r.isError, true, r.text);
  assert.deepEqual(fs.readFileSync(f), CP_B);
});

test('non-UTF-8: read_text_file, grep_files and get_file_info agree on the rev', async () => {
  const f = path.join(V, 'agree.txt');
  fs.writeFileSync(f, CP_B);
  const rev = await readRev(f);
  const g = await call('grep_files', { path: f, pattern: 'two' });
  assert.equal(g.isError, false, g.text);
  assert.equal(revIn(g.text), rev);
  assert.equal(revIn((await call('get_file_info', { path: f })).text), rev);
});

test('non-UTF-8: write_file with the current rev replaces the file', async () => {
  const f = path.join(V, 'replace.txt');
  fs.writeFileSync(f, CP_A);
  const rev = await readRev(f);
  const r = await call('write_file', { path: f, rev, content: 'new\n' });
  assert.equal(r.isError, false, r.text);
  assert.equal(fs.readFileSync(f, 'utf8'), 'new\n');
});

test('non-UTF-8: move_file out of a rev zone needs the byte rev', async () => {
  const zone = path.join(V, 'strict');
  const out = path.join(V, 'outside');
  fs.mkdirSync(zone); fs.mkdirSync(out);
  fs.writeFileSync(path.join(out, '.vault-policy'), '{"overwrite":"free"}\n');
  const f = path.join(zone, 'm.txt');
  fs.writeFileSync(f, CP_A);
  const stale = await readRev(f);
  fs.writeFileSync(f, CP_B);
  const r = await call('move_file', { source: f, destination: path.join(out, 'm.txt'), rev: stale });
  assert.equal(r.isError, true, r.text);
  assert.deepEqual(fs.readFileSync(f), CP_B);
});
