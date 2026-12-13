'use strict';
// Plain text over max_text_bytes is read in ranges, head and tail, never
// whole; files over max_scan_bytes are refused.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const S = require('../src/server.js');
const { tmpDir } = require('./helpers.js');

const V = path.join(tmpDir(), 'vault');
fs.mkdirSync(V);
fs.writeFileSync(path.join(V, '.vault-policy'), '{"overwrite":"free"}\n');
S.init(V, { docs: { maxTextBytes: 1000 }, maxScanBytes: 100000 });

async function call(name, args) {
  const r = await S.handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  return { text: r.result.content.map(c => c.text).join('\n'), isError: r.result.isError === true };
}
const sha8 = b => crypto.createHash('sha256').update(b).digest('hex').slice(0, 8);
const BIG = Buffer.from(Array.from({ length: 200 }, (_, i) => `line ${i + 1}`).join('\n') + '\n');
const HUGE = ('z'.repeat(99) + '\n').repeat(1100); // 110000 bytes, over max_scan_bytes 100000

function put(name, content) {
  const f = path.join(V, name);
  fs.writeFileSync(f, content);
  return f;
}

test('a whole read over max_text_bytes is refused and names the ways to read it', async () => {
  const f = put('big.txt', BIG);
  const r = await call('read_text_file', { path: f });
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, /over max_text_bytes \(1000\) for a whole read/);
  assert.match(r.text, /offset\/limit/);
});

test('a small file reads whole as before', async () => {
  const f = put('small.txt', 'one\ntwo\n');
  const r = await call('read_text_file', { path: f });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.text, 'one\ntwo\n');
});

test('offset/limit on a file over max_text_bytes: header, lines and rev', async () => {
  const f = put('range.txt', BIG);
  const r = await call('read_text_file', { path: f, offset: 150, limit: 3 });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.text, `${f} · rev ${sha8(BIG)} · lines 150-152 of 200\nline 150\nline 151\nline 152`);
});

test('head and tail on a file over max_text_bytes', async () => {
  const f = put('edges.txt', BIG);
  assert.equal((await call('read_text_file', { path: f, head: 2 })).text, 'line 1\nline 2');
  assert.equal((await call('read_text_file', { path: f, tail: 2 })).text, 'line 199\nline 200');
});

test('a range whose text is over max_text_bytes is refused', async () => {
  const f = put('wide.txt', BIG);
  const r = await call('read_text_file', { path: f, offset: 1 });
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, /over max_text_bytes \(1000\) together/);
});

test('offset past the end: the same error as before', async () => {
  const f = put('short.txt', 'a\nb\n');
  const r = await call('read_text_file', { path: f, offset: 5, limit: 1 });
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, /offset 5 is past the end of the file \(2 lines\)/);
});

test('a file over max_scan_bytes: ranges refused, get_file_info without lines and rev', async () => {
  const f = put('huge.txt', HUGE);
  const r = await call('read_text_file', { path: f, offset: 1, limit: 1 });
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, /over max_scan_bytes \(100000\)/);
  const info = JSON.parse((await call('get_file_info', { path: f })).text);
  assert.equal(info.lines, undefined);
  assert.equal(info.rev, undefined);
});

test('get_file_info counts lines and gives the byte rev of a file read in chunks', async () => {
  const f = put('info.txt', BIG);
  const info = JSON.parse((await call('get_file_info', { path: f })).text);
  assert.equal(info.lines, 200);
  assert.equal(info.rev, sha8(BIG));
});

test('read_multiple_files: a file over max_text_bytes is an error line, the others are read', async () => {
  const a = put('multi-big.txt', BIG);
  const b = put('multi-small.txt', 'small\n');
  const r = await call('read_multiple_files', { paths: [a, b] });
  assert.match(r.text, /ERROR: Refused - .* over max_text_bytes \(1000\) for a whole read/);
  assert.match(r.text, /small/);
});

test('edit_file on a file over max_text_bytes is refused and the file stays', async () => {
  const f = put('noedit.txt', BIG);
  const r = await call('edit_file', { path: f, edits: [{ oldText: 'line 1\n', newText: 'first\n' }] });
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, /over max_text_bytes \(1000\); edit_file holds the whole file/);
  assert.deepEqual(fs.readFileSync(f), BIG);
});

test('the text cap counts UTF-8 bytes, not characters', async () => {
  // 30 lines of 20 Cyrillic letters: 41 bytes but 21 characters per line.
  const f = put('cyr.txt', Array.from({ length: 30 }, () => 'ж'.repeat(20)).join('\n') + '\n');
  const r = await call('read_text_file', { path: f, offset: 1, limit: 30 });
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, /over max_text_bytes \(1000\) together/);
  const ok = await call('read_text_file', { path: f, offset: 1, limit: 20 });
  assert.equal(ok.isError, false, ok.text);
});
