'use strict';
// grep_files reads text files in chunks; its answer is the one the 1.2.0
// whole-file search gives for the same files, caps included. The reference
// below is the 1.2.0 grepBlock and clipAround, unchanged.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const CS = require('../src/charset.js');
const S = require('../src/server.js');
const { tmpDir } = require('./helpers.js');

const V = path.join(tmpDir(), 'vault');
fs.mkdirSync(V);
S.init(V, { maxScanBytes: 2000000 });

async function call(name, args) {
  const r = await S.handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  return { text: r.result.content.map(c => c.text).join('\n'), isError: r.result.isError === true };
}
const sha8 = b => crypto.createHash('sha256').update(b).digest('hex').slice(0, 8);
const W = CS.singleByteCodec('windows-1251');
const BASE = { ignoreCase: false, context: 0, maxResults: 50, maxLineLength: 200, maxBytes: 60000 };

function clipAround(line, at, len, max) {
  if (line.length <= max) return line;
  const lead = Math.floor(max / 3);
  let start = Math.max(0, at - lead);
  let end = Math.min(line.length, start + max);
  start = Math.max(0, end - max);
  return (start > 0 ? '…' : '') + line.slice(start, end) + (end < line.length ? '…' : '');
}

function referenceBlock(head, lines, re, job, acc, numberOf) {
  const hits = [];
  for (let i = 0; i < lines.length; i++) {
    const m = re.exec(lines[i]);
    if (m) hits.push({ n: i + 1, at: m.index });
  }
  if (!hits.length) return { block: null, stop: null };
  const want = new Map();
  for (const h of hits) {
    const from = Math.max(1, h.n - job.context);
    const to = Math.min(lines.length, h.n + job.context);
    for (let n = from; n <= to; n++) if (!want.has(n)) want.set(n, false);
    want.set(h.n, true);
  }
  const nums = [...want.keys()].sort((a, b) => a - b);
  const block = [head];
  acc.bytes += head.length + 2;
  let prev = null, stop = null;
  for (const n of nums) {
    if (prev !== null && n > prev + 1) { block.push('  --'); acc.bytes += 5; }
    const isHit = want.get(n);
    const raw = lines[n - 1].replace(/\r$/, '');
    const at = isHit ? (hits.find(h => h.n === n) || { at: 0 }).at : 0;
    const rendered = `  ${numberOf(n)}${isHit ? ':' : '-'} ${clipAround(raw, at, raw.length, job.maxLineLength)}`;
    block.push(rendered);
    acc.bytes += rendered.length + 1;
    prev = n;
    if (isHit) acc.matches++;
    if (isHit && acc.matches >= job.maxResults) { stop = `max_results=${job.maxResults} reached`; break; }
    if (acc.bytes > job.maxBytes) { stop = 'response byte cap (60000 B) reached'; break; }
  }
  return { block: block.join('\n'), stop };
}

// Lines as the whole-file reading gives them: textOf, BOM dropped, split at \n.
function lineArray(buf) {
  const t = CS.textOf(buf, W);
  let text = t.text;
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (text === '') return { lines: [], t };
  const lines = text.split('\n');
  if (text.endsWith('\n')) lines.pop();
  return { lines, t };
}

// The answer body of the line-array search over a folder, files in path order.
function expected(dir, job) {
  const re = new RegExp(job.pattern, job.ignoreCase ? 'i' : '');
  const files = fs.readdirSync(dir).map(n => path.join(dir, n)).sort();
  const acc = { bytes: 0, matches: 0 };
  const out = [];
  let stop = null;
  for (const f of files) {
    const buf = fs.readFileSync(f);
    const { lines, t } = lineArray(buf);
    const head = `${f} · rev ${sha8(buf)} · ${lines.length} lines${CS.charsetNote(t)}`;
    const r = referenceBlock(head, lines, re, job, acc, n => String(n));
    if (r.block) out.push(r.block);
    if (r.stop) { stop = r.stop; break; }
  }
  return { body: out.join('\n\n'), stop };
}

function bodyOf(text) {
  const i = text.indexOf('\n\n— ');
  return i < 0 ? text : text.slice(0, i);
}

function folder(name, files) {
  const dir = path.join(V, name);
  fs.mkdirSync(dir);
  for (const [n, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, n), content);
  return dir;
}

const rows = (count, hitAt, eol = '\n') =>
  Array.from({ length: count }, (_, i) => (hitAt.includes(i + 1) ? `row ${i + 1} hit` : `row ${i + 1}`)).join(eol) + eol;

test('context 0-3 over CRLF, BOM, windows-1251 and no trailing newline: same answer as the line-array search', async () => {
  const dir = folder('ctx', {
    'a.txt': rows(40, [3, 4, 10, 15, 16, 40], '\r\n'),
    'b.txt': Buffer.from('﻿' + rows(12, [1, 7, 12]).replace(/\n$/, ''), 'utf8'),
    'c.txt': W.encode('Привет hit\r\nвторая\r\nтретья hit\r\n'),
  });
  for (const context of [0, 1, 2, 3]) {
    const want = expected(dir, { ...BASE, pattern: 'hit', context });
    const r = await call('grep_files', { path: dir, pattern: 'hit', context });
    assert.equal(r.isError, false, r.text);
    assert.equal(bodyOf(r.text), want.body, `context ${context}`);
  }
});

test('max_results reached inside a file and across files: same answer and the TRUNCATED note', async () => {
  const dir = folder('cap', { 'a.txt': rows(30, [2, 5, 6, 9, 20]), 'b.txt': rows(10, [1, 2, 3]) });
  for (const max of [3, 7]) {
    const want = expected(dir, { ...BASE, pattern: 'hit', context: 1, maxResults: max });
    const r = await call('grep_files', { path: dir, pattern: 'hit', context: 1, max_results: max });
    assert.equal(bodyOf(r.text), want.body, `max_results ${max}`);
    assert.ok(want.stop);
    assert.match(r.text, new RegExp(`TRUNCATED — max_results=${max} reached`));
  }
});

test('the response byte cap: long matching lines, same answer up to the cap', async () => {
  const dir = folder('bytes', { 'long.txt': Array.from({ length: 100 }, (_, i) => `hit ${i + 1} ` + 'y'.repeat(2990)).join('\n') + '\n' });
  const job = { ...BASE, pattern: 'hit', maxResults: 1000, maxLineLength: 4000 };
  const want = expected(dir, job);
  assert.match(want.stop, /response byte cap/);
  const r = await call('grep_files', { path: dir, pattern: 'hit', max_results: 1000, max_line_length: 4000 });
  assert.equal(bodyOf(r.text), want.body);
  assert.match(r.text, /TRUNCATED — response byte cap/);
});

test('the byte cap reached inside the context before a hit: same answer, header and context printed', async () => {
  const long = c => c.repeat(2990);
  const dir = folder('ctxcap', {
    'a.txt': Array.from({ length: 19 }, (_, i) => `hit ${i + 1} ` + long('y')).join('\n') + '\n',
    'b.txt': [long('c'), long('d'), long('e'), long('f'), 'hit at the end'].join('\n') + '\n',
  });
  const job = { ...BASE, pattern: 'hit', context: 4, maxResults: 1000, maxLineLength: 4000 };
  const want = expected(dir, job);
  assert.match(want.stop, /response byte cap/);
  const r = await call('grep_files', { path: dir, pattern: 'hit', context: 4, max_results: 1000, max_line_length: 4000 });
  assert.equal(bodyOf(r.text), want.body);
  assert.match(r.text, /b\.txt · rev /);
});

test('a long file: hits near the end come with the line numbers and rev of the whole file', async () => {
  const dir = folder('long', { 'big.log': rows(150000, [3, 149999]) });
  const want = expected(dir, { ...BASE, pattern: 'hit', context: 2 });
  const r = await call('grep_files', { path: dir, pattern: 'hit', context: 2 });
  assert.equal(bodyOf(r.text), want.body);
  assert.match(r.text, /150000 lines/);
});

test('a file over max_scan_bytes is skipped as over-size; one under it is searched', async () => {
  const dir = folder('size', { 'big.txt': 'hit\n' + 'z'.repeat(2000100) + '\n', 'small.txt': 'hit\n' });
  const r = await call('grep_files', { path: dir, pattern: 'hit' });
  assert.match(r.text, /small\.txt · rev /);
  assert.doesNotMatch(r.text, /big\.txt · rev /);
  assert.match(r.text, /1 over-size skipped/);
});
