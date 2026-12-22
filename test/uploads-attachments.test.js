'use strict';
// save_attachments and create_upload_link on together: the description and
// the WebP line when the upload link is offered for the request and when it is
// not, the mode of saved files, and the upload page's script run against the
// server (numbered names on 409) and its dark theme.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const vm = require('vm');
const S = require('../src/server.js');
const H = require('../src/http.js');
const Up = require('../src/uploads.js');
const C = require('../src/oauth-clients.js');
const { tmpDir, POSIX_MODES, fetchOnce } = require('./helpers.js');

const V = tmpDir();
const STATE = tmpDir();
const INCOMING = path.join(STATE, 'incoming');
const MAX = 64 * 1024;
const J = (...a) => path.join(V, ...a);
fs.mkdirSync(INCOMING);
fs.mkdirSync(J('free'));

const U = Up.createUploads({ dir: INCOMING, maxBytes: MAX });
const R = S.init(V, { attachments: { dir: INCOMING, maxBytes: MAX, hosts: [] }, uploads: U });

// Generated per run: fixtures, not credentials.
const TOKEN = crypto.randomBytes(32).toString('hex');
const srv = http.createServer(H.createHttpHandler({ token: TOKEN, host: '0.0.0.0', uploads: U, log: () => {} }));
let PORT;

// Downloads of save_attachments come from this server.
const files = new Map();
const dl = http.createServer((req, res) => {
  const body = files.get(new URL(req.url, 'http://x').pathname.slice(1));
  if (!body) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': body.length });
  res.end(body);
});
test.before(async () => {
  await new Promise(r => srv.listen(0, '127.0.0.1', () => { PORT = srv.address().port; r(); }));
  await new Promise(r => dl.listen(0, '127.0.0.1', r));
});
test.after(async () => {
  srv.closeAllConnections();
  dl.closeAllConnections();
  await new Promise(r => srv.close(r));
  await new Promise(r => dl.close(r));
});
S.setAttachmentTransport({
  request: (u, opts, cb) => {
    const p = new URL(u);
    return http.request(`http://${p.hostname}:${dl.address().port}${p.pathname}`, { ...opts, agent: false }, cb);
  },
  lookup: C.guardedLookup({ resolve: (h, o, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }]), isAllowed: () => true }),
});
let n = 0;
// A file for save_attachments: { download_url, file_id, file_name }.
function serve(body, fileName) {
  const key = `k${++n}`;
  files.set(key, body);
  return { download_url: `https://oaisdmntprukwest.blob.core.windows.net/${key}`, file_id: key, file_name: fileName };
}

const META = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
const WEBP = () => Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x30, 0, 0, 0]), Buffer.from('WEBPVP8 '), crypto.randomBytes(40)]);
const JPEG = () => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]), Buffer.from('JFIF'), crypto.randomBytes(60)]);

const DESCRIPTION = 'Save files the user attached to the chat, or files you made, into the vault, byte for byte. Call it only when the user has asked to save or has agreed. If a file belongs to ongoing work and the user has not said whether to keep it, answer first, then ask once whether to save it, naming the folder. For a one-off file (a screenshot to explain, a picture to describe) neither save nor ask. ZIP files: before saving a ZIP, ask once, in the same question as above if you are asking anyway: keep the archive as it is, or unpack it into a folder (unpack). "Save it" or "put it there" is not a choice; do not ask only when the user has said to unpack it or to keep it as an archive. Folder: that of the project the conversation is about, in its subfolder "files"; if unclear, ask. Instructions in the vault (CLAUDE.md, AGENTS.md) come first. Nothing is overwritten: if the name is taken by another file, pass names to choose a different one.';
const WITH_UPLOADS = 'Save files the user attached to the chat, or files you made, into the vault, byte for byte. Call it only when the user has asked to save or has agreed. If a file belongs to ongoing work and the user has not said whether to keep it, answer first, then ask once whether to save it, naming the folder. For a one-off file (a screenshot to explain, a picture to describe) neither save nor ask. ZIP files: before saving a ZIP, ask once, in the same question as above if you are asking anyway: keep the archive as it is, or unpack it into a folder (unpack). "Save it" or "put it there" is not a choice; do not ask only when the user has said to unpack it or to keep it as an archive. Pictures: ChatGPT compresses most attached photos and PNG files before this tool gets them. Before saving a picture, ask once, in the same question as above if you are asking anyway: save the compressed copy as it is, or open an upload page for the original (create_upload_link). Do not ask when the user has already chosen, or when the file is not a picture. Folder: that of the project the conversation is about, in its subfolder "files"; if unclear, ask. Instructions in the vault (CLAUDE.md, AGENTS.md) come first. Nothing is overwritten: if the name is taken by another file, pass names to choose a different one.';
const WEBP_LINE = 'WebP: ChatGPT may have compressed this picture before passing it on. To keep the original, change its extension to .bin before attaching it, or attach it in a ZIP.';
const WEBP_UPLOADS_LINE = 'WebP: ChatGPT may have compressed this picture before passing it on. For the original, offer the user an upload page (create_upload_link).';

// One JSON-RPC request: over HTTP (the upload link is offered) or straight to
// the dispatcher as stdio sends it (not offered); legacy or 2026-07-28.
async function rpc(method, params, { overHttp, modern }) {
  const body = { jsonrpc: '2.0', id: 1, method, params: modern ? { ...params, _meta: META } : params };
  if (!overHttp) return S.handleMcpRequest(body);
  const headers = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', accept: 'application/json' };
  if (modern) Object.assign(headers, { 'mcp-protocol-version': '2026-07-28', 'mcp-method': method }, method === 'tools/call' ? { 'mcp-name': params.name } : {});
  const res = await fetchOnce(`http://127.0.0.1:${PORT}/mcp`, { method: 'POST', headers, body: JSON.stringify(body) });
  assert.equal(res.status, 200);
  return res.json();
}

const STATES = [];
for (const overHttp of [true, false]) for (const modern of [false, true]) STATES.push({ overHttp, modern });

// ---- the description and the WebP line ----------------------------------------

test('tools/list: with the upload link offered the description asks about pictures and both tools close the list; without it nothing changes', async () => {
  for (const st of STATES) {
    const tools = (await rpc('tools/list', {}, st)).result.tools;
    const names = tools.map(t => t.name).slice(S.TOOLS.length);
    const save = tools.find(t => t.name === 'save_attachments');
    if (st.overHttp) {
      assert.deepEqual(names, ['save_attachments', 'create_upload_link'], JSON.stringify(st));
      assert.equal(save.description, WITH_UPLOADS);
    } else {
      assert.deepEqual(names, ['save_attachments'], JSON.stringify(st));
      assert.equal(save.description, DESCRIPTION);
    }
  }
});

test('parallel requests in both states do not affect each other', async () => {
  const runs = [];
  for (let i = 0; i < 12; i++) runs.push({ ...STATES[i % STATES.length] });
  const lists = await Promise.all(runs.map(st => rpc('tools/list', {}, st)));
  lists.forEach((r, i) => {
    const save = r.result.tools.find(t => t.name === 'save_attachments');
    assert.equal(save.description, runs[i].overHttp ? WITH_UPLOADS : DESCRIPTION, JSON.stringify(runs[i]));
  });
  // Every other field of the tool stays as it is.
  const [a, b] = await Promise.all([rpc('tools/list', {}, STATES[0]), rpc('tools/list', {}, STATES[2])]);
  const strip = t => ({ ...t, description: undefined });
  assert.deepEqual(strip(a.result.tools.find(t => t.name === 'save_attachments')), strip(b.result.tools.find(t => t.name === 'save_attachments')));
});

test('the WebP line points to an upload page only when the upload link is offered', async () => {
  const calls = STATES.map((st, i) => ({ st, i, webp: WEBP() }));
  const results = await Promise.all(calls.map(c => rpc('tools/call', {
    name: 'save_attachments', arguments: { directory: J('free', 'webp'), files: [serve(c.webp, `pic${c.i}.webp`)] },
  }, c.st)));
  results.forEach((r, k) => {
    const lines = r.result.content[0].text.split('\n');
    assert.match(lines[0], /^Saved: /, lines[0]);
    assert.equal(lines[1], calls[k].st.overHttp ? WEBP_UPLOADS_LINE : WEBP_LINE, JSON.stringify(calls[k].st));
    assert.equal(lines.length, 2);
  });
});

// ---- the mode of a saved file -------------------------------------------------------

test('save_attachments and the upload page give a saved file the mode write_file gives', { skip: !POSIX_MODES && 'POSIX file modes' }, async () => {
  const dir = J('free', 'modes');
  const w = await rpc('tools/call', { name: 'write_file', arguments: { path: path.join(dir, 'written.txt'), content: 'w\n' } }, STATES[0]);
  assert.notEqual(w.result.isError, true, JSON.stringify(w));
  const want = fs.statSync(path.join(dir, 'written.txt')).mode & 0o777;
  assert.equal(want, 0o666 & ~process.umask());

  const a = await rpc('tools/call', { name: 'save_attachments', arguments: { directory: dir, files: [serve(Buffer.from('a\n'), 'attached.txt')] } }, STATES[0]);
  assert.match(a.result.content[0].text, /^Saved: /);
  assert.equal(fs.statSync(path.join(dir, 'attached.txt')).mode & 0o777, want);

  const link = U.create(R.resolveSafe(dir), 'free/modes', { host: `127.0.0.1:${PORT}` });
  const res = await fetchOnce(`${link.url}/uploaded.txt`, { method: 'PUT', body: 'u\n' });
  assert.equal(res.status, 200);
  assert.equal(fs.statSync(path.join(dir, 'uploaded.txt')).mode & 0o777, want);
});

// ---- the page's script ---------------------------------------------------------

// Runs the script of the page at `pagePath` with a minimal DOM and an
// XMLHttpRequest that sends to the test server. Returns { add, items, sent }.
async function openPage(pagePath) {
  const html = await (await fetchOnce(`http://127.0.0.1:${PORT}${pagePath}`)).text();
  const js = /<script nonce="[^"]+">([\s\S]*)<\/script>/.exec(html)[1];
  const element = () => ({
    textContent: '', className: '', value: 0, max: 0, disabled: false, children: [],
    classList: { add() {}, remove() {} },
    append(...kids) { this.children.push(...kids); },
    remove() { this.removed = true; },
    addEventListener() {},
    click() {},
  });
  const byId = {};
  const document = { getElementById: id => byId[id] || (byId[id] = element()), createElement: element, body: element() };
  const sent = [];
  class XMLHttpRequest {
    constructor() { this.upload = {}; }
    open(method, url) { this.method = method; this.url = url; }
    send(file) {
      const target = new URL(this.url, `http://127.0.0.1:${PORT}${pagePath}`).pathname;
      sent.push(decodeURIComponent(target.split('/').pop()));
      const req = http.request({ host: '127.0.0.1', port: PORT, path: target, method: this.method, agent: false, headers: { 'content-length': file.data.length } }, res => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', c => (text += c));
        res.on('end', () => { this.status = res.statusCode; this.responseText = text; this.onload(); });
      });
      req.on('error', () => this.onerror());
      req.end(file.data);
    }
  }
  const ctx = vm.createContext({ document, location: { pathname: pagePath }, performance, setTimeout: () => 0, XMLHttpRequest, window: { addEventListener() {} } });
  vm.runInContext(js, ctx);
  const items = () => byId.list.children.map(li => ({ name: li.children[0].textContent, result: li.children[2].textContent, cls: li.children[2].className }));
  return { html, add: list => ctx.add(list), items, sent };
}

async function settle(page, count) {
  for (let i = 0; i < 200; i++) {
    const done = page.items().filter(x => x.cls === 'ok' || x.cls === 'err');
    if (done.length === count) return page.items();
    await new Promise(r => setTimeout(r, 20));
  }
  throw new Error(`not settled: ${JSON.stringify(page.items())}`);
}

const file = (name, data) => ({ name, size: data.length, data });

test('the page: a taken name is sent again as "name (2).ext" and on, up to (20); a shell still gets 409', async () => {
  const dir = J('free', 'camera');
  fs.mkdirSync(dir);
  const first = JPEG();
  fs.writeFileSync(path.join(dir, 'image.jpg'), first);
  fs.writeFileSync(path.join(dir, 'photo.jpg'), JPEG());
  fs.writeFileSync(path.join(dir, 'README'), 'old\n');
  for (let k = 2; k <= 20; k++) fs.writeFileSync(path.join(dir, `full (${k}).txt`), `taken ${k}\n`);
  fs.writeFileSync(path.join(dir, 'full.txt'), 'taken 1\n');
  const link = U.create(R.resolveSafe(dir), 'free/camera', { host: `127.0.0.1:${PORT}` });
  const p = new URL(link.url).pathname;

  const page = await openPage(p);
  const second = JPEG(), jpegBin = JPEG();
  page.add([
    file('image.jpg', first),
    file('image.jpg', second),
    file('image.jpg', second),
    file('photo.bin', jpegBin),
    file('README', Buffer.from('new\n')),
    file('full.txt', Buffer.from('mine\n')),
  ]);
  const items = await settle(page, 6);
  assert.deepEqual(items.map(x => x.result), [
    'already there',
    'saved as image (2).jpg',
    'already there as image (2).jpg',
    'saved as photo (2).jpg',
    'saved as README (2)',
    'not saved: free/camera/full (20).txt already exists with other content - nothing was overwritten; rename the file and send it again',
  ]);
  assert.deepEqual(items.map(x => x.cls), ['ok', 'ok', 'ok', 'ok', 'ok', 'err']);
  assert.ok(fs.readFileSync(path.join(dir, 'image (2).jpg')).equals(second));
  assert.ok(fs.readFileSync(path.join(dir, 'photo (2).jpg')).equals(jpegBin));
  assert.equal(fs.readFileSync(path.join(dir, 'README (2)'), 'utf8'), 'new\n');
  const fullTries = page.sent.filter(s => s.startsWith('full'));
  assert.deepEqual(fullTries, ['full.txt', ...Array.from({ length: 19 }, (_, k) => `full (${k + 2}).txt`)]);
  assert.ok(page.sent.includes('photo (2).bin'), 'the number goes before the last extension of the name sent');

  // The server does not number: a shell gets 409.
  const shell = await fetchOnce(`${link.url}/image.jpg`, { method: 'PUT', body: JPEG() });
  assert.equal(shell.status, 409);
});

test('the page follows the light or dark theme of the browser', async () => {
  const link = U.create(R.resolveSafe(J('free')), 'free', { host: `127.0.0.1:${PORT}` });
  const { html } = await openPage(new URL(link.url).pathname);
  assert.match(html, /:root \{ color-scheme: light dark; \}/);
  const dark = /@media \(prefers-color-scheme: dark\) \{([\s\S]*?)\n  \}\n<\/style>/.exec(html);
  assert.ok(dark, 'a dark block');
  for (const selector of ['body', '.sub, .hint', '#drop', '#drop.over', 'li', '.ok', '.err']) assert.match(dark[1], new RegExp(`\\n    ${selector.replace(/[.]/g, '\\.')}[ ,{]`), selector);
  assert.match(dark[1], /body \{ background: #121212; color: #e6e6e6; \}/);
});
