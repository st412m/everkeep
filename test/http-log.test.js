'use strict';
// Every /mcp answer with status >= 400 is one log line: method, status, reason,
// JSON-RPC method when known, MCP-Protocol-Version when sent. Never the token
// or the path; the auth-front 404 is not logged.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const http = require('http');
const S = require('../src/server.js');
const H = require('../src/http.js');
const { tmpDir } = require('./helpers.js');

S.init(tmpDir());
const TOKEN = crypto.randomBytes(32).toString('hex');
const logs = [];
let base;
const server = http.createServer(H.createHttpHandler({ token: TOKEN, host: '127.0.0.1', log: m => logs.push(m) }));
test.before(() => new Promise(r => server.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; r(); })));
test.after(() => new Promise(r => server.close(r)));
const SECRET = () => `/private_${TOKEN}/mcp`;
const META = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
const LIST = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });

async function send(p, { method = 'POST', body = '{}', headers = {} } = {}) {
  logs.length = 0;
  const res = await fetch(base + p, {
    method,
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: method === 'POST' ? body : undefined,
  });
  await res.text();
  await new Promise(r => setTimeout(r, 20));
  return res.status;
}

test('GET: 405 is logged', async () => {
  assert.equal(await send(SECRET(), { method: 'GET' }), 405);
  assert.deepEqual(logs, ['everkeep: http GET 405 (method not allowed)']);
});

test('no acceptable media type: 406 is logged', async () => {
  assert.equal(await send(SECRET(), { headers: { accept: 'text/plain' } }), 406);
  assert.deepEqual(logs, ['everkeep: http POST 406 (not acceptable)']);
});

test('invalid JSON: 400 is logged', async () => {
  assert.equal(await send(SECRET(), { body: '{not json' }), 400);
  assert.deepEqual(logs, ['everkeep: http POST 400 (invalid JSON)']);
});

test('a refused protocol request: 400 with the rpc method and the header value', async () => {
  assert.equal(await send(SECRET(), { body: LIST, headers: { 'mcp-protocol-version': '1999-01-01' } }), 400);
  assert.equal(logs.length, 1, logs.join('\n'));
  assert.match(logs[0], /^everkeep: http POST 400 \(.+\) rpc tools\/list MCP-Protocol-Version 1999-01-01$/);
});

test('2026-07-28 unknown method: 404 is logged with the rpc method', async () => {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'no/such', params: { _meta: META } });
  assert.equal(await send(SECRET(), { body, headers: { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'no/such' } }), 404);
  assert.equal(logs.length, 1, logs.join('\n'));
  assert.match(logs[0], /^everkeep: http POST 404 \(.+\) rpc no\/such MCP-Protocol-Version 2026-07-28$/);
});

test('success and the auth-front 404 are not logged; a wrong bearer is, as before', async () => {
  assert.equal(await send(SECRET(), { body: LIST }), 200);
  assert.deepEqual(logs, []);
  assert.equal(await send('/private_wrong/mcp'), 404);
  assert.deepEqual(logs, []);
  assert.equal(await send('/mcp', { headers: { authorization: 'Bearer ' + 'x'.repeat(64) } }), 401);
  assert.deepEqual(logs, ['everkeep: http POST 401 (wrong bearer token)']);
});

test('control characters in the header value are not written to the log', async () => {
  assert.equal(await send(SECRET(), { body: LIST, headers: { 'mcp-protocol-version': 'a\tb' } }), 400);
  assert.equal(logs.length, 1, logs.join('\n'));
  assert.match(logs[0], / MCP-Protocol-Version a b$/);
  assert.ok(logs.every(l => !l.includes(TOKEN)));
});
