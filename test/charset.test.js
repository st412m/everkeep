'use strict';
// Text that is not valid UTF-8 is read through the single-byte fallback
// charset and written back in it, byte for byte.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const CS = require('../src/charset.js');
const C = require('../src/config.js');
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
const revIn = t => (t.match(/\brev\b"?:?\s*"?([0-9a-f]{8})/) || [])[1];
const W = CS.singleByteCodec('windows-1251');
const PRIVET = 'Привет, мир\r\nвторая строка\r\n';

function put(name, buf) {
  const f = path.join(V, name);
  fs.writeFileSync(f, buf);
  return f;
}

test('codec: windows-1251 round trip is byte-exact for all 256 bytes; cp1251 is its label', () => {
  const all = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
  assert.deepEqual(W.encode(W.decode(all)), all);
  assert.equal(W.name, 'windows-1251');
  assert.equal(CS.singleByteCodec('cp1251').name, 'windows-1251');
  assert.equal(CS.singleByteCodec('koi8-r').name, 'koi8-r');
});

test('codec: a character the charset lacks is refused with its code point', () => {
  assert.throws(() => W.encode('ok \u{1F600}'), e => e.codePoint === 0x1f600);
});

test('codec: unknown and multi-byte charsets are refused', () => {
  for (const bad of ['', 'no-such-charset', 'utf-8', 'utf-16le', 'shift_jis'])
    assert.throws(() => CS.singleByteCodec(bad), undefined, bad);
});

test('config: text_charset_fallback defaults to windows-1251 and is validated', () => {
  assert.equal(C.DEFAULTS.text_charset_fallback, 'windows-1251');
  assert.doesNotThrow(() => C.parseConfig({ text_charset_fallback: 'koi8-r' }, 'c.json'));
  assert.throws(() => C.parseConfig({ text_charset_fallback: 'utf-8' }, 'c.json'), /text_charset_fallback/);
  assert.throws(() => C.parseConfig({ text_charset_fallback: 7 }, 'c.json'), /text_charset_fallback/);
});

test('read_text_file: windows-1251 text is decoded; the header names the charset; rev is over bytes', async () => {
  const bytes = W.encode(PRIVET);
  const f = put('privet.txt', bytes);
  const r = await call('read_text_file', { path: f, offset: 1, limit: 5 });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /· charset windows-1251 \(not valid UTF-8\)/);
  assert.match(r.text, /Привет, мир/);
  assert.equal(revIn(r.text), sha8(bytes));
  const whole = await call('read_text_file', { path: f });
  assert.match(whole.text, /вторая строка/);
});

test('valid UTF-8: no charset note anywhere', async () => {
  const f = put('utf8.txt', Buffer.from('Привет\n', 'utf8'));
  assert.doesNotMatch((await call('read_text_file', { path: f, offset: 1 })).text, /charset/);
  assert.doesNotMatch((await call('grep_files', { path: f, pattern: 'Привет' })).text, /charset/);
  assert.equal(JSON.parse((await call('get_file_info', { path: f })).text).charset, undefined);
});

test('grep_files, read_multiple_files and get_file_info read windows-1251 text', async () => {
  const f = put('multi.txt', W.encode(PRIVET));
  const g = await call('grep_files', { path: f, pattern: 'вторая' });
  assert.equal(g.isError, false, g.text);
  assert.match(g.text, /вторая строка/);
  assert.match(g.text, /charset windows-1251/);
  const m = await call('read_multiple_files', { paths: [f] });
  assert.match(m.text, /\(windows-1251, not valid UTF-8\)/);
  assert.match(m.text, /Привет, мир/);
  assert.equal(JSON.parse((await call('get_file_info', { path: f })).text).charset, 'windows-1251');
});

test('edit_file oldText on windows-1251 text writes windows-1251 back', async () => {
  const before = W.encode(PRIVET);
  const f = put('edit.txt', before);
  const r = await call('edit_file', { path: f, rev: sha8(before), edits: [{ oldText: 'вторая', newText: 'третья' }] });
  assert.equal(r.isError, false, r.text);
  const after = W.encode('Привет, мир\r\nтретья строка\r\n');
  assert.deepEqual(fs.readFileSync(f), after);
  assert.match(r.text, new RegExp(`→ ${sha8(after)}`));
});

test('edit_file by lines on windows-1251 CRLF text keeps CRLF and the charset', async () => {
  const before = W.encode(PRIVET);
  const f = put('lines.txt', before);
  const r = await call('edit_file', { path: f, rev: sha8(before), edits: [{ startLine: 2, endLine: 2, newText: 'новая' }] });
  assert.equal(r.isError, false, r.text);
  assert.deepEqual(fs.readFileSync(f), W.encode('Привет, мир\r\nновая\r\n'));
});

test('edit_file: a character windows-1251 lacks refuses the whole edit, dry run too', async () => {
  const before = W.encode(PRIVET);
  const f = put('emoji.txt', before);
  for (const dryRun of [false, true]) {
    const r = await call('edit_file', { path: f, rev: sha8(before), dryRun, edits: [{ oldText: 'мир', newText: 'мир \u{1F600}' }] });
    assert.equal(r.isError, true, r.text);
    assert.match(r.text, /U\+1F600/);
    assert.deepEqual(fs.readFileSync(f), before);
  }
});

test('write_file over windows-1251 text writes windows-1251; a new file is UTF-8', async () => {
  const before = W.encode(PRIVET);
  const f = put('over.txt', before);
  const r = await call('write_file', { path: f, rev: sha8(before), content: 'Новый текст\n' });
  assert.equal(r.isError, false, r.text);
  assert.deepEqual(fs.readFileSync(f), W.encode('Новый текст\n'));
  assert.match(r.text, /charset windows-1251/);
  const n = path.join(V, 'brand-new.txt');
  const w = await call('write_file', { path: n, content: 'Новый\n' });
  assert.equal(w.isError, false, w.text);
  assert.deepEqual(fs.readFileSync(n), Buffer.from('Новый\n', 'utf8'));
});

test('write_file over windows-1251 text with a character it lacks is refused', async () => {
  const before = W.encode(PRIVET);
  const f = put('over-emoji.txt', before);
  const r = await call('write_file', { path: f, rev: sha8(before), content: '\u{1F600}\n' });
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, /U\+1F600/);
  assert.deepEqual(fs.readFileSync(f), before);
});
