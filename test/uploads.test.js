'use strict';
// create_upload_link and the upload page: the tool list on and off, the public
// address, the folder checks, the page, PUT, the log, OAuth prefixes, the
// localhost bind, and the settings and the process through the CLI.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');
const S = require('../src/server.js');
const H = require('../src/http.js');
const Up = require('../src/uploads.js');
const C = require('../src/config.js');
const { createOAuth } = require('../src/oauth.js');
const { tmpDir, writeJson, CLI, isolatedEnv, symlinkSkip, POSIX_MODES, fetchOnce } = require('./helpers.js');

const V = tmpDir();
const STATE = tmpDir();
const INCOMING = path.join(STATE, 'incoming');
const OUTSIDE = tmpDir();
const MAX = 64 * 1024;
const J = (...a) => path.join(V, ...a);

fs.mkdirSync(INCOMING);
fs.mkdirSync(J('free'));
fs.writeFileSync(J('free', 'a.md'), 'alpha\n');
for (const [dir, marker] of [
  ['ro', '{"readonly":true}\n'],
  ['never', '{"overwrite":"never"}\n'],
  ['rev', '{"overwrite":"rev","trash":".vault-trash"}\n'],
  ['broken', '{not json\n'],
]) {
  fs.mkdirSync(J(dir));
  fs.writeFileSync(J(dir, '.vault-policy'), marker);
}
fs.mkdirSync(J('rev', '.vault-trash'));

const U = Up.createUploads({ dir: INCOMING, maxBytes: MAX });
const R = S.init(V, { uploads: U });

// Generated per run: fixtures, not credentials.
const TOKEN = crypto.randomBytes(32).toString('hex');
const logs = [];
// A non-local bind: no Host/Origin checks, the Host of a request goes into links.
const srv = http.createServer(H.createHttpHandler({ token: TOKEN, host: '0.0.0.0', uploads: U, logRequests: true, log: m => logs.push(m) }));
let PORT;
test.before(() => new Promise(r => srv.listen(0, '127.0.0.1', () => { PORT = srv.address().port; r(); })));
test.after(() => { srv.closeAllConnections(); return new Promise(r => srv.close(r)); });

const META = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
const sha = buf => crypto.createHash('sha256').update(buf).digest('hex');
const rev = buf => sha(buf).slice(0, 8);
const JPEG = () => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]), Buffer.from('JFIF'), crypto.randomBytes(60)]);
const LINK = /^(https?:\/\/[^/]+(?:\/[^/]+)*)\/upload\/([0-9a-f]{64})$/;

// One raw request to `port`. body: a Buffer sent with Content-Length, or with
// chunked: true without it; cut: send this many bytes of body, then break the
// connection.
function request(method, p, { port = PORT, headers = {}, body, chunked = false, cut } = {}) {
  return new Promise((resolve, reject) => {
    const h = { host: `127.0.0.1:${port}`, ...headers };
    if (body !== undefined && !chunked && h['content-length'] === undefined) h['content-length'] = String(body.length);
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: h, agent: false }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    if (cut !== undefined) {
      req.on('error', () => resolve({ status: null }));
      req.write(body.subarray(0, cut));
      setTimeout(() => req.destroy(), 100);
      return;
    }
    req.on('error', reject);
    if (body === undefined) return req.end();
    if (chunked) {
      // Two writes, so the body goes out in chunks.
      req.write(body.subarray(0, Math.floor(body.length / 2)));
      req.end(body.subarray(Math.floor(body.length / 2)));
    } else req.end(body);
  });
}

// One JSON-RPC request to /mcp over HTTP.
async function rpc(body, { port = PORT, headers = {} } = {}) {
  const r = await request('POST', '/mcp', { port, body: Buffer.from(JSON.stringify(body)), headers: {
    authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', accept: 'application/json', ...headers } });
  assert.equal(r.status, 200, r.text);
  return r.json;
}

// create_upload_link over HTTP: { text, isError, url, path, id }.
async function makeLink(directory, opts = {}) {
  const j = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'create_upload_link', arguments: { directory } } }, opts);
  const text = j.result.content.map(c => c.text).join('\n');
  const line = text.split('\n')[1] || '';
  const m = LINK.exec(line);
  return { text, isError: j.result.isError === true, url: m ? line : null, path: m ? new URL(line).pathname : null, id: m ? m[2] : null };
}

// incoming is empty once the server has finished with a request.
async function incomingEmpty() {
  for (let i = 0; i < 100 && fs.readdirSync(INCOMING).length; i++) await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(fs.readdirSync(INCOMING), [], 'incoming is empty');
}

async function put(link, name, body, opts = {}) {
  const r = await request('PUT', `${link.path}/${opts.raw ? name : encodeURIComponent(name)}`, { body, ...opts });
  await incomingEmpty();
  return r;
}

function sameHeaders(h) {
  assert.equal(h['cache-control'], 'no-store');
  assert.equal(h['referrer-policy'], 'no-referrer');
  assert.equal(h['x-content-type-options'], 'nosniff');
}

// ---- the tool list -----------------------------------------------------------

const UPLOAD_SCHEMA = {
  type: 'object',
  properties: { directory: { type: 'string', description: 'Folder in the vault; created when the first file is saved' } },
  required: ['directory'],
  additionalProperties: false,
};

test('over HTTP the tool is last with its title, hints, schema and description; without an HTTP request (stdio) it is not there', async () => {
  const MODERN = { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/list' };
  for (const [body, headers] of [[{ jsonrpc: '2.0', id: 1, method: 'tools/list' }, {}], [{ jsonrpc: '2.0', id: 2, method: 'tools/list', params: { _meta: META } }, MODERN]]) {
    const tools = (await rpc(body, { headers })).result.tools;
    assert.equal(tools.length, S.TOOLS.length + 1);
    assert.equal(JSON.stringify(tools.slice(0, -1)), JSON.stringify(S.TOOLS));
    const t = tools.at(-1);
    assert.equal(t.name, 'create_upload_link');
    assert.equal(t.title, 'Create an upload link');
    assert.deepEqual(t.annotations, { title: 'Create an upload link', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    assert.deepEqual(t.inputSchema, UPLOAD_SCHEMA);
    assert.equal(t.description, 'Create a link to an upload page for one folder of the vault: 15 minutes, up to 20 files. The page can unpack ZIP files. Use it when the user asks for an upload page, wants to add files from a phone or computer, or needs original photos that the chat would compress; give the user the link. If you hold the file yourself and can send HTTP requests, send it to the link with curl instead. Call it only when the user has asked to save or add files, or has agreed. Folder: that of the project the conversation is about, in its subfolder "files"; if unclear, ask. Instructions in the vault (CLAUDE.md, AGENTS.md) come first. Nothing is overwritten.');
  }

  // The dispatcher without an HTTP request, as stdio calls it.
  const legacy = await S.handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(JSON.stringify(legacy.result.tools), JSON.stringify(S.TOOLS));
  const modern = await S.handleMcpRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: { _meta: META } });
  assert.equal(JSON.stringify(modern.result.tools), JSON.stringify(S.TOOLS));
  const before = U.size();
  for (const params of [{}, { _meta: META }]) {
    const r = await S.handleMcpRequest({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'create_upload_link', arguments: { directory: J('free') }, ...params } });
    assert.deepEqual(r.result.content, [{ type: 'text', text: 'Error: Unknown tool: create_upload_link' }]);
    assert.equal(r.result.isError, true);
  }
  assert.equal(U.size(), before);
});

test('the answer: folder, time in UTC, link, curl line, the line on coming back; the folder is not created; each call makes a new link', async () => {
  const dir = J('free', 'answer', 'files');
  const t0 = Date.now();
  const a = await makeLink(dir);
  assert.equal(a.isError, false, a.text);
  const m = /^Upload link for (.+), valid until (\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) UTC, up to 20 files:\n(.+)\nTo send a file from a shell: curl -T FILE '(.+)\/'\nTo unpack an archive, select Unpack ZIP files on the page or run: curl -T photos\.zip '(.+)\/photos\.zip\?unpack=1'\nThe chat does not see the upload: tell the user to come back and say when it is done, then check the folder with list_directory_with_sizes\.$/.exec(a.text);
  assert.ok(m, a.text);
  assert.equal(m[1], dir);
  const until = Date.parse(m[2].replace(' ', 'T') + 'Z');
  assert.ok(Math.abs(until - (t0 + 15 * 60 * 1000)) < 5000, m[2]);
  assert.equal(m[3], `http://127.0.0.1:${PORT}/upload/${a.id}`);
  assert.equal(m[4], m[3]);
  assert.equal(m[5], m[3]);
  assert.ok(!fs.existsSync(J('free', 'answer')), 'nothing is created');
  const b = await makeLink(dir);
  assert.notEqual(a.id, b.id);
  // Modern protocol form.
  const j = await rpc({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'create_upload_link', arguments: { directory: dir }, _meta: META } },
    { headers: { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': 'create_upload_link' } });
  assert.equal(j.result.resultType, 'complete');
  assert.match(j.result.content[0].text, /^Upload link for /);
});

// ---- the public address -------------------------------------------------------

test('the public address: upload_public_url, then oauth.public_url without /mcp, then the Host of the request', () => {
  const request = { host: 'host.example.com', forwardedProto: 'http' };
  assert.equal(Up.baseAddress({ publicUrl: 'https://pub.example.com/notes', oauthUrl: 'https://o.example.com/x/mcp', request }), 'https://pub.example.com/notes');
  assert.equal(Up.baseAddress({ oauthUrl: 'https://o.example.com/x/mcp', request }), 'https://o.example.com/x');
  assert.equal(Up.baseAddress({ oauthUrl: 'https://o.example.com/mcp', request }), 'https://o.example.com');
  assert.equal(Up.baseAddress({ request }), 'http://host.example.com');

  // Through a store: the link starts with the address.
  const dir = R.resolveSafe(J('free'));
  const id = /\/upload\/[0-9a-f]{64}$/;
  const pub = Up.createUploads({ dir: INCOMING, maxBytes: MAX, publicUrl: 'https://pub.example.com/notes', oauthUrl: 'https://o.example.com/mcp' }).create(dir, 'free', request);
  assert.match(pub.url, /^https:\/\/pub\.example\.com\/notes\/upload\/[0-9a-f]{64}$/);
  const oa = Up.createUploads({ dir: INCOMING, maxBytes: MAX, oauthUrl: 'https://o.example.com/x/mcp' }).create(dir, 'free', request);
  assert.match(oa.url, /^https:\/\/o\.example\.com\/x\/upload\/[0-9a-f]{64}$/);
  assert.match(oa.url, id);
});

test('the scheme from the Host: X-Forwarded-Proto first, else http for local names, else https; a bad Host makes no link', () => {
  const base = (host, forwardedProto) => Up.baseAddress({ request: { host, forwardedProto } });
  assert.equal(base('notes.example.com', 'http'), 'http://notes.example.com');
  assert.equal(base('localhost:3100', 'https'), 'https://localhost:3100');
  assert.equal(base('notes.example.com', 'http, https'), 'http://notes.example.com');
  assert.equal(base('localhost', ' HTTPS ,http'), 'https://localhost');
  assert.equal(base('notes.example.com', 'ftp'), 'https://notes.example.com');
  assert.equal(base('Notes.Example.COM:8443'), 'https://notes.example.com:8443');
  for (const h of ['localhost', 'localhost:3100', '127.0.0.1:3100', '198.51.100.7', '[::1]:3100', '[fe80::1]', 'nas', 'nas:3100',
    'nas.local', 'box.lan:8080', 'pi.home.arpa', 'svc.internal']) {
    assert.match(base(h), /^http:\/\//, h);
  }
  for (const h of ['notes.example.com', 'my.local.example.com', 'lan.example.org', 'internal.example']) assert.match(base(h), /^https:\/\//, h);
  const NO_HOST = 'Refused - the request carries no usable Host header to build the link from; set upload_public_url. No link was made.';
  for (const h of [undefined, '', 'a b', 'x/y', 'x:99999', 'x:', 'user@x', 'x:abc', 'x?y', 'x#y', '-x.example', 'x..y', '[zz]', 'é.example', 'a'.repeat(300)]) {
    assert.throws(() => base(h), { message: NO_HOST }, String(h));
  }
});

test('the Host of each request goes into its own link: two parallel calls, a bad Host, X-Forwarded-Proto', async () => {
  const dir = J('free', 'parallel');
  const [a, b] = await Promise.all([
    makeLink(dir, { headers: { host: 'a.example.com' } }),
    makeLink(dir, { headers: { host: 'b.example.org:8443' } }),
  ]);
  assert.match(a.url, /^https:\/\/a\.example\.com\/upload\//);
  assert.match(b.url, /^https:\/\/b\.example\.org:8443\/upload\//);
  const c = await makeLink(dir, { headers: { host: 'c.example.com', 'x-forwarded-proto': 'http' } });
  assert.match(c.url, /^http:\/\/c\.example\.com\/upload\//);
  const before = U.size();
  const bad = await makeLink(dir, { headers: { host: 'bad_host.example' } });
  assert.equal(bad.isError, true);
  assert.equal(bad.text, 'Error: Refused - the request carries no usable Host header to build the link from; set upload_public_url. No link was made.');
  assert.equal(U.size(), before);
});

// ---- the folder ----------------------------------------------------------------

test('the folder checks of save_attachments; no link is made and nothing is created', async () => {
  const before = U.size();
  const refused = [
    ['', 'Error: directory must be a non-empty string: the folder in the vault. No link was made.'],
    [J('ro', 'files'), /^Error: Refused — .* is read-only by policy/],
    [J('broken', 'files'), /^Error: Refused — /],
    [J('rev', '.vault-trash'), /^Error: Refused - files are not saved into the trash\. Nothing was written\.$/],
    [J('free', '.vault-policy'), /^Error: \.vault-policy cannot be written through MCP tools/],
    [path.join(OUTSIDE, 'files'), /^Error: PATH_OUTSIDE_VAULT: /],
    [J('..', path.basename(OUTSIDE)), /^Error: PATH_OUTSIDE_VAULT: /],
    [J('free', 'a.md'), `Error: Refused - ${J('free', 'a.md')} is not a directory. No link was made.`],
    [J('free', 'a.md', 'sub'), `Error: Refused - a part of the path ${J('free', 'a.md', 'sub')} is a file, so the folder cannot be created. No link was made.`],
  ];
  if (!symlinkSkip()) {
    fs.symlinkSync(OUTSIDE, J('free', 'out'), 'dir');
    refused.push([J('free', 'out'), /^Error: PATH_OUTSIDE_VAULT: .*symlink resolves outside the vault/]);
  }
  for (const [dir, want] of refused) {
    const r = await makeLink(dir);
    assert.equal(r.isError, true, dir);
    if (typeof want === 'string') assert.equal(r.text, want, dir);
    else assert.match(r.text, want, dir);
    assert.doesNotMatch(r.text, /ENOTDIR|lstat/, dir);
  }
  const missing = await makeLink(42);
  assert.equal(missing.text, 'Error: directory must be a non-empty string: the folder in the vault. No link was made.');
  assert.equal(U.size(), before, 'no link was made');
  assert.ok(!fs.existsSync(J('ro', 'files')));
  assert.deepEqual(fs.readdirSync(J('rev', '.vault-trash')), []);
  assert.deepEqual(fs.readdirSync(OUTSIDE), []);
});

// ---- the page -------------------------------------------------------------------

function cspNonce(h) {
  const m = /^default-src 'none'; script-src 'nonce-([A-Za-z0-9+/=]+)'; style-src 'nonce-\1'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'$/.exec(h['content-security-policy']);
  assert.ok(m, h['content-security-policy']);
  return m[1];
}

test('the page: headers, a new nonce per answer, HEAD, with and without a trailing slash; opening it uses nothing up', async () => {
  const link = await makeLink(J('free', 'page'));
  const a = await request('GET', link.path);
  assert.equal(a.status, 200);
  sameHeaders(a.headers);
  assert.equal(a.headers['content-type'], 'text/html; charset=utf-8');
  const n1 = cspNonce(a.headers);
  assert.ok(a.text.includes(`<script nonce="${n1}">`));
  assert.ok(a.text.includes(`<style nonce="${n1}">`));
  assert.ok(a.text.includes('<title>Upload to free/page</title>'));
  assert.equal((a.text.match(/<script/g) || []).length, 1);
  assert.doesNotMatch(a.text, /(?:src|href)=["']?(?:https?:)?\/\//, 'no outside resources');
  assert.doesNotMatch(a.text, new RegExp(link.id), 'the page does not repeat the link');
  const b = await request('GET', link.path + '/');
  assert.equal(b.status, 200);
  assert.notEqual(cspNonce(b.headers), n1);
  const h = await request('HEAD', link.path);
  assert.equal(h.status, 200);
  assert.equal(h.text, '');
  assert.equal(h.headers['content-length'], String(Buffer.byteLength(a.text)));
  sameHeaders(h.headers);
  cspNonce(h.headers);
  // Twenty more openings and the link still takes a file.
  for (let i = 0; i < 20; i++) assert.equal((await request('GET', link.path)).status, 200);
  assert.equal((await put(link, 'one.txt', Buffer.from('one\n'))).status, 200);
});

test('the page: the folder name is escaped as text', async t => {
  for (const name of ['<script>alert(1)</script>', `a&b"c'`]) {
    try { fs.mkdirSync(J('free', name)); }
    catch { t.diagnostic(`the file system refuses the folder name ${name}`); continue; }
    const link = await makeLink(J('free', name));
    assert.equal(link.isError, false, link.text);
    const r = await request('GET', link.path);
    const escaped = name.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    assert.ok(r.text.includes(`<title>Upload to free/${escaped}</title>`), r.text.slice(0, 400));
    assert.ok(r.text.includes(`<h1>Upload to free/${escaped}</h1>`));
    assert.ok(!r.text.includes(name), 'the raw name is not in the page');
    assert.equal((r.text.match(/<script/g) || []).length, 1);
  }
  // On every system: the same escaping of a folder created where the name is allowed.
  const amp = J('free', 'x&y');
  fs.mkdirSync(amp);
  const r = await request('GET', (await makeLink(amp)).path);
  assert.ok(r.text.includes('<title>Upload to free/x&amp;y</title>'));
});

// The page script in a vm with a stand-in DOM: the elements it looks up by id,
// the files picked, and the requests it opens (answered by the test).
function runPage(html) {
  const vm = require('vm');
  const script = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html)[1];
  const element = () => {
    const listeners = {};
    return {
      textContent: '', className: '', hidden: false, disabled: false, value: '', files: [],
      classList: { add() {}, remove() {} },
      addEventListener(type, fn) { listeners[type] = fn; },
      fire(type, e = {}) { listeners[type](e); },
      append() {}, remove() {}, click() {},
    };
  };
  const ids = {};
  for (const id of ['sub', 'drop', 'pick', 'files', 'limits', 'list', 'done']) ids[id] = element();
  ids.done.hidden = /<div[^>]* id="done" hidden>/.test(html);
  const sent = [];
  class XMLHttpRequest {
    constructor() { this.upload = {}; sent.push(this); }
    open(method, url) { this.url = url; }
    send() {}
    answer(status, obj) { this.status = status; this.responseText = JSON.stringify(obj); this.onload(); }
  }
  vm.runInNewContext(script, {
    document: { getElementById: id => ids[id], createElement: element, body: element() },
    window: { addEventListener() {} },
    location: { pathname: '/upload/x' },
    performance: { now: () => 0 },
    setTimeout() {},
    XMLHttpRequest,
  });
  const pick = (...names) => { ids.files.files = names.map(name => ({ name, size: 5 })); ids.files.fire('change'); };
  return { done: ids.done, sent, pick };
}

test('the page: "Done?" shows once a file is saved or already there and nothing waits or sends', async () => {
  const link = await makeLink(J('free', 'done'));
  const html = (await request('GET', link.path)).text;
  assert.ok(html.includes('<div class="hint done" id="done" hidden>Done? Go back to the chat and say so.</div>'));
  assert.match(html, /\.hint\.done \{ color: inherit; \}/);

  const p = runPage(html);
  assert.equal(p.done.hidden, true, 'hidden at first');
  p.pick('a.txt', 'b.txt');
  assert.equal(p.done.hidden, true, 'hidden while sending');
  p.sent[0].answer(200, { ok: true, status: 'saved', path: 'free/done/a.txt' });
  assert.equal(p.done.hidden, true, 'hidden while b.txt is sent');
  p.sent[1].answer(200, { ok: true, status: 'already saved', path: 'free/done/b.txt' });
  assert.equal(p.done.hidden, false, 'shown once nothing waits');
  p.pick('c.txt');
  assert.equal(p.done.hidden, true, 'hidden again while new files are sent');
  p.sent[2].answer(500, { ok: false, error: 'could not write the file' });
  assert.equal(p.done.hidden, false, 'shown again: earlier files were saved');

  const q = runPage(html);
  q.pick('x.txt');
  q.sent[0].answer(403, { ok: false, error: 'refused' });
  assert.equal(q.done.hidden, true, 'not shown when no file was saved');
});

// ---- PUT ----------------------------------------------------------------------

test('PUT: saved byte for byte; a Cyrillic name with spaces; the same file twice; another file under the same name; an empty file', async () => {
  const dir = J('free', 'put');
  const link = await makeLink(dir);
  const pdf = Buffer.concat([Buffer.from('%PDF-1.7\n'), crypto.randomBytes(5000)]);
  let r = await put(link, 'Отчёт за май 2026.pdf', pdf);
  assert.equal(r.status, 200, r.text);
  sameHeaders(r.headers);
  assert.equal(r.headers['content-type'], 'application/json; charset=utf-8');
  assert.deepEqual(r.json, { ok: true, status: 'saved', path: 'free/put/Отчёт за май 2026.pdf', size: pdf.length, rev: rev(pdf) });
  assert.ok(fs.readFileSync(path.join(dir, 'Отчёт за май 2026.pdf')).equals(pdf));

  r = await put(link, 'Отчёт за май 2026.pdf', pdf);
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { ok: true, status: 'already saved', path: 'free/put/Отчёт за май 2026.pdf', size: pdf.length, rev: rev(pdf) });

  const other = Buffer.concat([Buffer.from('%PDF-1.7\n'), crypto.randomBytes(5000)]);
  r = await put(link, 'Отчёт за май 2026.pdf', other);
  assert.equal(r.status, 409);
  assert.deepEqual(r.json, { ok: false, error: 'free/put/Отчёт за май 2026.pdf already exists with other content - nothing was overwritten; rename the file and send it again' });
  assert.ok(fs.readFileSync(path.join(dir, 'Отчёт за май 2026.pdf')).equals(pdf));

  r = await put(link, 'empty.txt', Buffer.alloc(0));
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json, { ok: true, status: 'saved', path: 'free/put/empty.txt', size: 0, rev: rev(Buffer.alloc(0)) });
  assert.equal(fs.statSync(path.join(dir, 'empty.txt')).size, 0);
});

test('PUT: a JPEG named .bin is saved as .jpg with a note; zones "never" and "rev" take a new file', async () => {
  const link = await makeLink(J('free', 'types'));
  const jpg = JPEG();
  const r = await put(link, 'photo.bin', jpg);
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json, { ok: true, status: 'saved', path: 'free/types/photo.jpg', size: jpg.length, rev: rev(jpg), note: 'renamed from photo.bin' });
  assert.ok(fs.readFileSync(J('free', 'types', 'photo.jpg')).equals(jpg));
  assert.ok(!fs.existsSync(J('free', 'types', 'photo.bin')));
  for (const zone of ['never', 'rev']) {
    const l = await makeLink(J(zone, 'files'));
    const body = Buffer.from(`${zone}\n`);
    assert.equal((await put(l, 'n.txt', body)).json.status, 'saved');
    assert.equal((await put(l, 'n.txt', Buffer.from('other\n'))).status, 409);
    assert.ok(fs.readFileSync(J(zone, 'files', 'n.txt')).equals(body));
  }
});

test('PUT: names with %2F, ..%2F, .., a backslash, invalid UTF-8, nothing, and .vault-policy', async () => {
  const dir = J('free', 'names');
  const link = await makeLink(dir);
  const body = Buffer.from('x\n');
  for (const [raw, error] of [
    ['a%2Fb.txt', 'the file name must not hold / or \\'],
    ['..%2Fescape.txt', 'the file name must not hold / or \\'],
    ['%2E%2E%2F%2E%2E%2Fescape.txt', 'the file name must not hold / or \\'],
    ['a%5Cb.txt', 'the file name must not hold / or \\'],
    ['%2E%2E%2E', 'no usable file name'],
    ['%20%20', 'no usable file name'],
    ['%d2%e5%f1%f2.txt', "the file name is not percent-encoded UTF-8 - put a plain name at the end of the link: curl -T FILE '<link>/name.ext'"],
    ['', 'no usable file name'],
  ]) {
    const r = await put(link, raw, body, { raw: true });
    assert.equal(r.status, 400, raw);
    assert.deepEqual(r.json, { ok: false, error }, raw);
    sameHeaders(r.headers);
  }
  // An encoded dot segment is resolved by the URL parser: no route.
  assert.equal((await request('PUT', `${link.path}/%2E%2E`, { body })).status, 404);
  const r = await put(link, '.vault-policy', Buffer.from('{"readonly":true}'));
  assert.equal(r.status, 403);
  assert.match(r.json.error, /^\.vault-policy cannot be written through MCP tools/);
  assert.ok(!fs.existsSync(dir), 'nothing was created');
  assert.ok(!fs.existsSync(J('escape.txt')) && !fs.existsSync(J('free', 'escape.txt')) && !fs.existsSync(path.join(path.dirname(V), 'escape.txt')));
  // Windows-reserved characters are replaced as for save_attachments.
  const q = await put(link, 'what?.txt', body);
  assert.equal(q.json.path, 'free/names/what_.txt');
});

test('PUT: the size limit exactly and one byte more, with and without Content-Length', async () => {
  const dir = J('free', 'limit');
  const link = await makeLink(dir);
  const exact = crypto.randomBytes(MAX), over = crypto.randomBytes(MAX + 1);
  let r = await put(link, 'exact.bin', exact);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.size, MAX);
  r = await put(link, 'exact-chunked.bin', exact, { chunked: true });
  assert.equal(r.status, 200, r.text);
  assert.ok(fs.readFileSync(path.join(dir, 'exact-chunked.bin')).equals(exact));
  for (const chunked of [false, true]) {
    r = await put(link, 'over.bin', over, { chunked });
    assert.equal(r.status, 413, `chunked ${chunked}`);
    assert.deepEqual(r.json, { ok: false, error: `the file is larger than ${MAX} bytes` });
    assert.equal(r.headers.connection, 'close');
    sameHeaders(r.headers);
  }
  // Far over the limit without Content-Length: the rest is drained within the
  // budget of body.js, then answered; past the budget the answer is sent and
  // the connection closed.
  r = await put(link, 'far.bin', crypto.randomBytes(MAX + 512 * 1024), { chunked: true });
  assert.equal(r.status, 413);
  const huge = await request('PUT', `${link.path}/huge.bin`, { body: Buffer.alloc(MAX + 6 * 1024 * 1024), chunked: true }).catch(e => ({ status: e.code }));
  assert.ok(huge.status === 413 || huge.status === 'ECONNRESET' || huge.status === 'EPIPE', String(huge.status));
  // Over the limit by Content-Length, past the drain budget.
  const big = await request('PUT', `${link.path}/big.bin`, { body: Buffer.alloc(MAX + 6 * 1024 * 1024) }).catch(e => ({ status: e.code }));
  assert.ok(big.status === 413 || big.status === 'ECONNRESET' || big.status === 'EPIPE', String(big.status));
  await incomingEmpty();
  assert.deepEqual(fs.readdirSync(dir).sort(), ['exact-chunked.bin', 'exact.bin']);
  // A compressed body.
  r = await put(link, 'z.txt', Buffer.from('zz'), { headers: { 'content-encoding': 'gzip' } });
  assert.equal(r.status, 415);
  assert.deepEqual(r.json, { ok: false, error: 'the body is compressed (Content-Encoding), which is not supported' });
});

test('PUT: a body cut short leaves nothing behind, with and without Content-Length', async () => {
  const dir = J('free', 'cut');
  const link = await makeLink(dir);
  logs.length = 0;
  const body = crypto.randomBytes(20000);
  await request('PUT', `${link.path}/cut.bin`, { body, cut: 5000 });
  await request('PUT', `${link.path}/cut2.bin`, { body, cut: 5000, chunked: true });
  for (let i = 0; i < 100 && logs.filter(l => l.startsWith('everkeep: upload:')).length < 2; i++) await new Promise(r => setTimeout(r, 20));
  await incomingEmpty();
  assert.ok(!fs.existsSync(dir));
  assert.deepEqual(logs.filter(l => l.startsWith('everkeep: upload:')), [
    'everkeep: upload: 0 bytes, refused (the body was cut short)',
    'everkeep: upload: 0 bytes, refused (the body was cut short)',
  ]);
  // The link still takes files.
  assert.equal((await put(link, 'cut.bin', body)).status, 200);
});

test('PUT: a folder that became read-only after the link was made', async () => {
  const dir = J('free', 'late');
  const link = await makeLink(dir);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, '.vault-policy'), '{"readonly":true}\n');
  logs.length = 0;
  const r = await put(link, 'late.txt', Buffer.from('late\n'));
  assert.equal(r.status, 403);
  assert.match(r.json.error, /is read-only by policy/);
  assert.ok(!r.json.error.includes(V), 'the vault path is not in the answer');
  assert.deepEqual(fs.readdirSync(dir), ['.vault-policy']);
  assert.ok(logs.includes('everkeep: upload: 5 bytes, refused (the vault refused the target)'), logs.join('\n'));
});

test('PUT: 20 files, then the 21st is refused; "already saved" does not count', async () => {
  const dir = J('free', 'twenty');
  const link = await makeLink(dir);
  for (let i = 1; i <= 20; i++) {
    const r = await put(link, `f${i}.txt`, Buffer.from(`file ${i}\n`));
    assert.equal(r.status, 200, `${i}: ${r.text}`);
    if (i === 1) assert.equal((await put(link, 'f1.txt', Buffer.from('file 1\n'))).json.status, 'already saved');
  }
  const r = await put(link, 'f21.txt', Buffer.from('file 21\n'));
  assert.equal(r.status, 403);
  assert.deepEqual(r.json, { ok: false, error: 'this link has taken its 20 files - ask for a new link' });
  assert.equal(fs.readdirSync(dir).length, 20);
  // The page still opens.
  assert.equal((await request('GET', link.path)).status, 200);
});

test('a wrong id, a wrong path and another method', async () => {
  const link = await makeLink(J('free', 'methods'));
  const bareNotFound = r => {
    assert.equal(r.status, 404);
    assert.equal(r.text, '');
    assert.equal(r.headers['content-length'], '0');
    assert.equal(r.headers['x-content-type-options'], undefined, 'like any wrong path');
  };
  const wrong = crypto.randomBytes(32).toString('hex');
  for (const p of [`/upload/${wrong}`, `/upload/${wrong}/`, `/upload/${link.id.toUpperCase()}`, `/upload/${link.id.slice(1)}`, '/upload/', '/upload',
    `/upload/${link.id}/a/b.txt`, `/upload/${link.id}x`]) {
    bareNotFound(await request('GET', p));
  }
  bareNotFound(await request('PUT', `/upload/${wrong}/x.txt`, { body: Buffer.from('x') }));
  for (const [method, p, allow] of [['POST', link.path, 'GET, HEAD'], ['DELETE', link.path + '/', 'GET, HEAD'], ['PUT', link.path, 'GET, HEAD'],
    ['GET', `${link.path}/x.txt`, 'PUT'], ['POST', `${link.path}/x.txt`, 'PUT']]) {
    const r = await request(method, p, method === 'GET' ? {} : { body: Buffer.from('x') });
    assert.equal(r.status, 405, `${method} ${p}`);
    assert.equal(r.headers.allow, allow);
    sameHeaders(r.headers);
  }
  await incomingEmpty();
  assert.ok(!fs.existsSync(J('free', 'methods')));
});

test('an expired link is a bare 404; a file in progress at expiry is finished; at most 50 links', async () => {
  const short = Up.createUploads({ dir: INCOMING, maxBytes: MAX, lifeMs: 400 });
  const h = http.createServer(H.createHttpHandler({ token: TOKEN, host: '0.0.0.0', uploads: short, log: () => {} }));
  await new Promise(r => h.listen(0, '127.0.0.1', r));
  const port = h.address().port;
  try {
    const dir = J('free', 'expiry');
    const a = short.create(R.resolveSafe(dir), 'free/expiry', { host: 'x.example' });
    const b = short.create(R.resolveSafe(dir), 'free/expiry', { host: 'x.example' });
    const pa = new URL(a.url).pathname, pb = new URL(b.url).pathname;
    assert.equal((await request('GET', pa, { port })).status, 200);

    // b: the first half before expiry, the rest after it.
    const body = crypto.randomBytes(30000);
    const done = new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: `${pb}/slow.bin`, method: 'PUT', agent: false, headers: { 'content-length': String(body.length) } }, res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString()) }));
      });
      req.on('error', reject);
      req.write(body.subarray(0, 15000));
      setTimeout(() => req.end(body.subarray(15000)), 700);
    });
    await new Promise(r => setTimeout(r, 500));
    const gone = await request('GET', pa, { port });
    assert.equal(gone.status, 404);
    assert.equal(gone.text, '');
    assert.equal((await request('PUT', `${pa}/x.txt`, { port, body: Buffer.from('x') })).status, 404);
    const slow = await done;
    assert.equal(slow.status, 200);
    assert.equal(slow.json.status, 'saved');
    assert.ok(fs.readFileSync(path.join(dir, 'slow.bin')).equals(body));
    assert.equal(short.size(), 0, 'expired links are dropped');
    await incomingEmpty();

    // 51 links: the first one is dropped.
    const many = Up.createUploads({ dir: INCOMING, maxBytes: MAX });
    const first = many.create(R.resolveSafe(dir), 'free/expiry', { host: 'x.example' });
    for (let i = 0; i < 50; i++) many.create(R.resolveSafe(dir), 'free/expiry', { host: 'x.example' });
    assert.equal(many.size(), 50);
    const fake = { method: 'GET', headers: {} };
    assert.equal(many.handle(fake, null, '/' + /[0-9a-f]{64}$/.exec(first.url)[0]), false);
  } finally {
    h.closeAllConnections();
    await new Promise(r => h.close(r));
  }
});

// ---- the log --------------------------------------------------------------------

test('the log with log_requests on: neither the id, the name nor the folder', async () => {
  const dir = J('free', 'SECRETFOLDER');
  const link = await makeLink(dir);
  logs.length = 0;
  await request('GET', link.path);
  await request('HEAD', link.path + '/');
  assert.equal((await put(link, 'SECRETNAME.txt', Buffer.from('hello'))).status, 200);
  assert.equal((await put(link, 'SECRETNAME.txt', Buffer.from('hello'))).status, 200);
  assert.equal((await put(link, 'SECRETNAME.txt', Buffer.from('other'))).status, 409);
  await put(link, 'SECRETNAME-%2F.txt', Buffer.from('x'), { raw: true });
  await request('POST', link.path, { body: Buffer.from('x') });
  await request('GET', `/upload/${crypto.randomBytes(32).toString('hex')}/SECRETNAME.txt`);
  await new Promise(r => setTimeout(r, 50));
  const all = logs.join('\n');
  for (const secret of [link.id, link.id.slice(0, 16), 'SECRETNAME', 'SECRETFOLDER', V]) assert.ok(!all.includes(secret), `${secret} in\n${all}`);
  assert.deepEqual(logs.filter(l => l.startsWith('everkeep: upload:')), [
    'everkeep: upload: 5 bytes, saved',
    'everkeep: upload: 5 bytes, already saved',
    'everkeep: upload: 5 bytes, refused (the name is taken by another file)',
    'everkeep: upload: 0 bytes, refused (no usable name)',
  ]);
  const reqLines = logs.filter(l => l.startsWith('[req]'));
  assert.equal(reqLines.length, 8);
  for (const l of reqLines) assert.match(l, / \/upload\/\*\*\* -> \d+ /);
  assert.equal(H.maskPath(`/notes/upload/${link.id}/a.txt?x=1`), '/notes/upload/***');
});

// ---- OAuth, prefixes and the localhost bind --------------------------------------

test('OAuth on, with and without a prefix; the path of upload_public_url; no token needed', async () => {
  const dir = R.resolveSafe(J('free', 'oauth'));
  for (const [publicUrl, prefix] of [['https://notes.example.com/mcp', ''], ['https://example.com/vault/mcp', '/vault']]) {
    const oauth = createOAuth({ publicUrl, privatePath: true, stateDir: tmpDir(), token: TOKEN, log: () => {} });
    const store = Up.createUploads({ dir: INCOMING, maxBytes: MAX, oauthUrl: publicUrl });
    const h = http.createServer(H.createHttpHandler({ token: TOKEN, host: '0.0.0.0', oauth, uploads: store, log: () => {} }));
    await new Promise(r => h.listen(0, '127.0.0.1', r));
    const port = h.address().port;
    try {
      const link = store.create(dir, 'free/oauth', null);
      const u = new URL(link.url);
      assert.equal(u.origin + u.pathname.replace(/\/upload\/.*/, ''), publicUrl.replace(/\/mcp$/, ''));
      const id = u.pathname.split('/').pop();
      assert.equal((await request('GET', u.pathname, { port })).status, 200, u.pathname);
      assert.equal((await request('GET', `/upload/${id}`, { port })).status, 200);
      const r = await request('PUT', `${u.pathname}/o${prefix.length}.txt`, { port, body: Buffer.from('o\n') });
      assert.equal(r.status, 200, r.text);
      // /mcp still asks for a token.
      assert.equal((await request('POST', `${prefix}/mcp`, { port, body: Buffer.from('{}') })).status, 401);
      assert.equal((await request('GET', `${prefix}/upload/${crypto.randomBytes(32).toString('hex')}`, { port })).status, 404);
      // Another prefix is not stripped.
      assert.equal((await request('GET', `/other/upload/${id}`, { port })).status, 404);
    } finally {
      await new Promise(r => h.close(r));
    }
  }

  const store = Up.createUploads({ dir: INCOMING, maxBytes: MAX, publicUrl: 'https://example.com/notes' });
  const h = http.createServer(H.createHttpHandler({ token: TOKEN, host: '0.0.0.0', uploads: store, log: () => {} }));
  await new Promise(r => h.listen(0, '127.0.0.1', r));
  try {
    const link = store.create(dir, 'free/oauth', { host: 'ignored.example' });
    assert.match(link.url, /^https:\/\/example\.com\/notes\/upload\/[0-9a-f]{64}$/);
    assert.equal((await request('GET', new URL(link.url).pathname, { port: h.address().port })).status, 200);
  } finally {
    await new Promise(r => h.close(r));
  }
  await incomingEmpty();
});

test('a localhost bind: a foreign Host or Origin is refused, allowed_hosts lets a name in', async () => {
  const h = http.createServer(H.createHttpHandler({ token: TOKEN, host: '127.0.0.1', allowedHosts: ['notes.example.com'], uploads: U, log: () => {} }));
  await new Promise(r => h.listen(0, '127.0.0.1', r));
  const port = h.address().port;
  try {
    const link = await makeLink(J('free', 'local'));
    assert.equal((await request('GET', link.path, { port })).status, 200);
    assert.equal((await request('GET', link.path, { port, headers: { host: 'evil.example' } })).status, 403);
    assert.equal((await request('GET', link.path, { port, headers: { origin: 'https://evil.example' } })).status, 403);
    assert.equal((await request('PUT', `${link.path}/x.txt`, { port, body: Buffer.from('x'), headers: { origin: 'https://evil.example' } })).status, 403);
    assert.equal((await request('GET', link.path, { port, headers: { host: 'notes.example.com', origin: 'https://notes.example.com' } })).status, 200);
    assert.equal((await request('GET', `/upload/${crypto.randomBytes(32).toString('hex')}`, { port, headers: { host: 'evil.example' } })).status, 403);
    await incomingEmpty();
    assert.ok(!fs.existsSync(J('free', 'local')));
  } finally {
    await new Promise(r => h.close(r));
  }
});

test('requestTimeout is 30 minutes with uploads, Node default without', async () => {
  for (const [uploads, want] of [[U, 30 * 60 * 1000], [null, 300000]]) {
    const { server } = await H.startHttp({ port: 0, token: TOKEN, uploads, log: () => {} });
    try { assert.equal(server.requestTimeout, want); }
    finally { await new Promise(r => server.close(r)); }
  }
});

// ---- the settings ------------------------------------------------------------------

test('config: upload_links and upload_public_url', () => {
  const ok = C.parseConfig({ upload_links: true, upload_public_url: 'https://example.com/notes/' }, 'f');
  assert.equal(ok.upload_public_url, 'https://example.com/notes');
  for (const v of ['https://notes.example.com', 'https://notes.example.com/', 'https://example.com/a/b', 'http://localhost:3100', 'http://127.0.0.1:3100/x'])
    assert.doesNotThrow(() => C.parseConfig({ upload_public_url: v }, 'f'), v);
  for (const [v, why] of [
    ['notes.example.com', 'must be a URL like https://notes.example.com'],
    ['http://notes.example.com', 'must start with https:// (http:// only for localhost)'],
    ['https://u:p@notes.example.com', 'must not carry a user name, a password, a query or a fragment'],
    ['https://notes.example.com/?a=1', 'must not carry a user name, a password, a query or a fragment'],
    ['https://notes.example.com/#x', 'must not carry a user name, a password, a query or a fragment'],
    ['https://notes.example.com/a%20b', 'must be the public address of the server, optionally followed by plain path segments (A-Z a-z 0-9 . _ ~ -)'],
    ['https://notes.example.com//a', 'must be the public address of the server, optionally followed by plain path segments (A-Z a-z 0-9 . _ ~ -)'],
    ['https://notes.example.com/mcp', 'must be the public address without /mcp'],
    ['https://Notes.Example.com', 'must be written as https://notes.example.com'],
    [42, 'must be a URL like https://notes.example.com'],
  ]) {
    assert.throws(() => C.parseConfig({ upload_public_url: v }, 'f'), { message: `f: invalid config\n  "upload_public_url" ${why}` }, String(v));
  }
  assert.throws(() => C.parseConfig({ upload_links: 'yes' }, 'f'), { message: 'f: invalid config\n  "upload_links" must be true or false' });
});

function cliSetup() {
  const base = tmpDir();
  const home = path.join(base, 'home');
  const vault = path.join(base, 'vault');
  fs.mkdirSync(home);
  fs.mkdirSync(vault);
  return { base, home, vault, incoming: path.join(home, '.local', 'state', 'everkeep', 'incoming') };
}

function run(args, env) {
  const r = spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8', timeout: 30000 });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

test('check-config: off, on from env, on from the file with each address source, a bad env value', () => {
  const s = cliSetup();
  let r = run(['check-config'], isolatedEnv(s.home, { EVERKEEP_VAULT: s.vault }));
  assert.match(r.stdout, /^save_attachments: off\nupload_links: off$/m, r.stdout);
  r = run(['check-config'], isolatedEnv(s.home, { EVERKEEP_VAULT: s.vault, EVERKEEP_UPLOAD_LINKS: 'true' }));
  assert.match(r.stdout, /^upload_links: on \(env EVERKEEP_UPLOAD_LINKS\), public address from the request$/m, r.stdout);
  r = run(['check-config'], isolatedEnv(s.home, { EVERKEEP_VAULT: s.vault, EVERKEEP_UPLOAD_LINKS: 'true', EVERKEEP_OAUTH_PUBLIC_URL: 'https://o.example.com/x/mcp' }));
  assert.match(r.stdout, /^upload_links: on \(env EVERKEEP_UPLOAD_LINKS\), public address https:\/\/o\.example\.com\/x$/m, r.stdout);
  const cfg = writeJson(path.join(s.base, 'c.json'), { vault: s.vault, upload_links: true, upload_public_url: 'https://notes.example.com/' });
  r = run(['check-config'], isolatedEnv(s.home, { EVERKEEP_CONFIG: cfg, EVERKEEP_OAUTH_PUBLIC_URL: 'https://o.example.com/mcp' }));
  assert.match(r.stdout, new RegExp(`^upload_links: on \\(config ${cfg.replace(/[\\.]/g, '\\$&')}\\), public address https://notes\\.example\\.com$`, 'm'), r.stdout);
  r = run(['check-config'], isolatedEnv(s.home, { EVERKEEP_CONFIG: cfg, EVERKEEP_UPLOAD_LINKS: 'false' }));
  assert.match(r.stdout, /^upload_links: off$/m);
  r = run(['check-config'], isolatedEnv(s.home, { EVERKEEP_VAULT: s.vault, EVERKEEP_UPLOAD_LINKS: '1' }));
  assert.equal(r.code, 1);
  assert.equal(r.stderr, 'everkeep: env EVERKEEP_UPLOAD_LINKS must be true or false\n');
});

const LIST = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
const CALL = { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'create_upload_link', arguments: { directory: 'x' } } };

test('stdio and the Claude Desktop extension with upload_links on: no tool, a call is an unknown tool', () => {
  const input = [LIST, { ...LIST, id: 2, params: { _meta: META } }, CALL].map(r => JSON.stringify(r)).join('\n') + '\n';
  for (const extra of [{}, { EVERKEEP_EXTENSION: 'claude-desktop' }]) {
    const s = cliSetup();
    const r = spawnSync(process.execPath, [CLI, '--vault', s.vault], { env: isolatedEnv(s.home, { EVERKEEP_UPLOAD_LINKS: 'true', ...extra }), input, encoding: 'utf8', timeout: 30000 });
    assert.equal(r.status, 0, r.stderr);
    const byId = {};
    for (const l of r.stdout.trimEnd().split('\n')) byId[JSON.parse(l).id] = JSON.parse(l);
    assert.equal(JSON.stringify(byId[1].result.tools), JSON.stringify(S.TOOLS));
    assert.equal(JSON.stringify(byId[2].result.tools), JSON.stringify(S.TOOLS));
    assert.deepEqual(byId[3].result.content, [{ type: 'text', text: 'Error: Unknown tool: create_upload_link' }]);
  }
});

// `everkeep serve` on a free port; resolves once the start lines are out with
// { child, stderr, port, bearer }.
function startServe(s, env) {
  const child = spawn(process.execPath, [CLI, 'serve', '--port', '0', '--vault', s.vault], { env });
  const st = { child, stderr: '' };
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`no start line: ${st.stderr}`)), 15000);
    child.on('exit', code => { clearTimeout(t); reject(new Error(`exited ${code}: ${st.stderr}`)); });
    child.stderr.on('data', c => {
      st.stderr += c;
      const port = / on [^ ]+:(\d+), vault /.exec(st.stderr);
      const tokenFile = path.join(s.home, '.local', 'state', 'everkeep', 'token');
      if (port && (/shown once/.test(st.stderr) || fs.existsSync(tokenFile) && /\n$/.test(st.stderr))) {
        clearTimeout(t);
        child.removeAllListeners('exit');
        st.port = Number(port[1]);
        st.bearer = fs.readFileSync(tokenFile, 'utf8').trim();
        resolve(st);
      }
    });
  });
}

async function stopServe(sv) {
  sv.child.kill('SIGTERM');
  await new Promise(r => (sv.child.exitCode !== null ? r() : sv.child.once('exit', r)));
}

async function httpRpc(sv, body) {
  const res = await fetchOnce(`http://127.0.0.1:${sv.port}/mcp`, {
    method: 'POST', body: JSON.stringify(body),
    headers: { authorization: `Bearer ${sv.bearer}`, 'content-type': 'application/json', accept: 'application/json' },
  });
  return res.json();
}

test('serve, off: tools/list over HTTP is the tools byte for byte, /upload/<id> is a bare 404, no incoming', async () => {
  const s = cliSetup();
  const sv = await startServe(s, isolatedEnv(s.home));
  try {
    assert.doesNotMatch(sv.stderr, /upload_links/);
    const list = await httpRpc(sv, LIST);
    assert.equal(JSON.stringify(list), JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: S.TOOLS } }));
    const call = await httpRpc(sv, CALL);
    assert.deepEqual(call.result.content, [{ type: 'text', text: 'Error: Unknown tool: create_upload_link' }]);
    const r = await fetchOnce(`http://127.0.0.1:${sv.port}/upload/${'a'.repeat(64)}`);
    assert.equal(r.status, 404);
    assert.equal(await r.text(), '');
    assert.equal(r.headers.get('content-length'), '0');
    assert.ok(!fs.existsSync(s.incoming));
  } finally {
    await stopServe(sv);
  }
});

test('serve, on: the start line, both tools in order, a link; a new process answers 404 for it', async () => {
  const s = cliSetup();
  const env = isolatedEnv(s.home, { EVERKEEP_UPLOAD_LINKS: 'true', EVERKEEP_SAVE_ATTACHMENTS: 'true' });
  let sv = await startServe(s, env);
  let link;
  try {
    const lines = sv.stderr.split('\n');
    assert.equal(lines[1], 'everkeep: save_attachments: on (env EVERKEEP_SAVE_ATTACHMENTS), max_attachment_bytes 104857600, extra hosts none');
    assert.equal(lines[2], 'everkeep: upload_links: on (env EVERKEEP_UPLOAD_LINKS), public address from the request');
    assert.ok(fs.statSync(s.incoming).isDirectory());
    if (POSIX_MODES) assert.equal(fs.statSync(s.incoming).mode & 0o777, 0o700);
    const tools = (await httpRpc(sv, LIST)).result.tools;
    assert.deepEqual(tools.slice(-2).map(t => t.name), ['save_attachments', 'create_upload_link']);
    const call = await httpRpc(sv, { ...CALL, params: { name: 'create_upload_link', arguments: { directory: path.join(s.vault, 'files') } } });
    link = call.result.content[0].text.split('\n')[1];
    assert.match(link, new RegExp(`^http://127\\.0\\.0\\.1:${sv.port}/upload/[0-9a-f]{64}$`));
    const page = await fetchOnce(link);
    assert.equal(page.status, 200);
    const saved = await fetchOnce(link + '/hello.txt', { method: 'PUT', body: 'hello\n' });
    assert.deepEqual(await saved.json(), { ok: true, status: 'saved', path: 'files/hello.txt', size: 6, rev: rev(Buffer.from('hello\n')) });
  } finally {
    await stopServe(sv);
  }
  sv = await startServe(s, env);
  try {
    const again = new URL(link);
    again.port = String(sv.port);
    const r = await fetchOnce(again);
    assert.equal(r.status, 404);
    assert.equal(await r.text(), '');
  } finally {
    await stopServe(sv);
  }
});
