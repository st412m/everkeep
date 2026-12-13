'use strict';
// A file whose first 64 KiB are valid UTF-8 but which has invalid bytes
// later reads as UTF-8 and is not edited.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const S = require('../src/server.js');
const { tmpDir } = require('./helpers.js');

const V = path.join(tmpDir(), 'vault');
fs.mkdirSync(V);
fs.writeFileSync(path.join(V, '.vault-policy'), '{"overwrite":"free"}\n');
S.init(V);

async function call(name, args) {
  const r = await S.handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  return { text: r.result.content.map(c => c.text).join('\n'), isError: r.result.isError === true };
}
const MIXED = Buffer.concat([Buffer.from('a'.repeat(70000) + '\nlast line\n'), Buffer.from([0xc0, 0x0a])]);

test('mixed: edit_file is refused, dry run too, and the bytes stay', async () => {
  const f = path.join(V, 'mixed.txt');
  fs.writeFileSync(f, MIXED);
  for (const dryRun of [false, true]) {
    const r = await call('edit_file', { path: f, dryRun, edits: [{ oldText: 'last line', newText: 'changed' }] });
    assert.equal(r.isError, true, r.text);
    assert.match(r.text, /starts as UTF-8 but has bytes that are not valid UTF-8 further on/);
    assert.deepEqual(fs.readFileSync(f), MIXED);
  }
});

test('mixed: a range read works and is UTF-8', async () => {
  const f = path.join(V, 'mixed-read.txt');
  fs.writeFileSync(f, MIXED);
  const r = await call('read_text_file', { path: f, offset: 2, limit: 1 });
  assert.equal(r.isError, false, r.text);
  assert.doesNotMatch(r.text, /charset/);
  assert.match(r.text, /\nlast line$/);
});
