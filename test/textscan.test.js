'use strict';
// TextScan reads text in chunks with the same result as reading the whole
// file: charset, lines (\r kept, BOM dropped on request), trailing newline, rev.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const CS = require('../src/charset.js');
const TS = require('../src/textscan.js');
const { tmpDir } = require('./helpers.js');

const W = CS.singleByteCodec('windows-1251');
const sha8 = b => crypto.createHash('sha256').update(b).digest('hex').slice(0, 8);

// The whole-file reading: textOf, the BOM dropped, then splitLines() of server.js.
function whole(buf, stripBom) {
  const t = CS.textOf(buf, W);
  let text = t.text;
  if (stripBom && text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (text === '') return { lines: [], eol: false, charset: t.charset, fallback: t.fallback, rev: sha8(buf) };
  const eol = text.endsWith('\n');
  const lines = text.split('\n');
  if (eol) lines.pop();
  return { lines, eol, charset: t.charset, fallback: t.fallback, rev: sha8(buf) };
}

function chunked(buf, size, stripBom) {
  const s = new TS.TextScan({ codec: W, stripBom });
  const lines = [];
  for (let i = 0; i < buf.length; i += size) lines.push(...s.push(buf.subarray(i, i + size)));
  lines.push(...s.end());
  return { lines, eol: s.eol, charset: s.charset, fallback: s.fallback, rev: s.rev };
}

const CASES = {
  empty: Buffer.alloc(0),
  newlineOnly: Buffer.from('\n'),
  noTrailingNewline: Buffer.from('a\nb'),
  crlf: Buffer.from('one\r\ntwo\r\n'),
  loneCr: Buffer.from('\r'),
  bomUtf8: Buffer.from('﻿первая\nвторая\n', 'utf8'),
  bomOnly: Buffer.from([0xef, 0xbb, 0xbf]),
  utf8Multi: Buffer.from('ёжик \u{1F600} ünï\n', 'utf8'),
  cp1251: W.encode('Привет, мир\r\nвторая строка\r\n'),
  cp1251NoEol: W.encode('Привет'),
  longUtf8: Buffer.from('x'.repeat(70000) + '\nПривет\r\n', 'utf8'),
  longCp1251: Buffer.concat([W.encode('Ж'.repeat(70000)), Buffer.from('\nend\n')]),
};

for (const [name, buf] of Object.entries(CASES))
  for (const stripBom of [false, true])
    test(`${name}, stripBom ${stripBom}: chunks of 1, 2, 3, 7 and 65536 bytes match the whole-file read`, () => {
      const want = whole(buf, stripBom);
      for (const size of [1, 2, 3, 7, 65536]) assert.deepEqual(chunked(buf, size, stripBom), want, `chunk ${size}`);
    });

test('head rule: a valid UTF-8 head with invalid bytes later is UTF-8 and textOf marks it mixed', () => {
  const buf = Buffer.concat([Buffer.from('a'.repeat(70000) + '\n'), Buffer.from([0xc0, 0x0a])]);
  const t = CS.textOf(buf, W);
  assert.equal(t.charset, 'utf-8');
  assert.equal(t.mixed, true);
  const s = chunked(buf, 4096, false);
  assert.equal(s.charset, 'utf-8');
  assert.equal(s.lines.length, 2);
});

test('textOf: valid UTF-8 and windows-1251 text are not mixed', () => {
  assert.equal(CS.textOf(Buffer.from('Привет\n', 'utf8'), W).mixed, false);
  assert.equal(CS.textOf(W.encode('Привет\n'), W).mixed, false);
});

test('scanFile and scanFileSync give the same lines and rev, and stop early on request', async () => {
  const bytes = W.encode('a\r\nб\r\nв\r\n');
  const f = path.join(tmpDir(), 'scan.txt');
  fs.writeFileSync(f, bytes);
  const opts = { codec: W, stripBom: true };
  const a = [];
  const ra = await TS.scanFile(f, opts, l => { a.push(l); });
  const b = [];
  const rb = TS.scanFileSync(f, opts, l => { b.push(l); });
  assert.deepEqual(a, ['a\r', 'б\r', 'в\r']);
  assert.deepEqual(b, a);
  assert.equal(ra.rev, sha8(bytes));
  assert.equal(rb.rev, ra.rev);
  assert.equal(ra.lines, 3);
  assert.equal(ra.complete, true);
  assert.equal(ra.charset, 'windows-1251');
  const c = [];
  const rc = await TS.scanFile(f, opts, l => { c.push(l); return c.length < 2; });
  assert.deepEqual(c, ['a\r', 'б\r']);
  assert.equal(rc.complete, false);
  assert.equal(rc.rev, null);
});
