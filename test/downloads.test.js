'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { crc32 } = require('node:zlib');
const yauzl = require('yauzl');
const { ZipFile } = require('yazl');
const S = require('../src/server');
const H = require('../src/http');
const D = require('../src/downloads');
const C = require('../src/config');
const { createUploads } = require('../src/uploads');
const { createOAuth } = require('../src/oauth');
const { tmpDir, writeJson, CLI, isolatedEnv, symlinkSkip } = require('./helpers');

const V = tmpDir();
const J = (...parts) => path.join(V, ...parts);
const TOKEN = crypto.randomBytes(32).toString('hex');
const META = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
const DOWNLOADS = D.createDownloads();
const resolver = S.init(V, { downloads: DOWNLOADS });
const LIST = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
const URL_RE = /https?:\/\/[^\s]+\/download\/[a-f0-9]{64}(?:\/[^\s]+)?/g;
const sha = body => crypto.createHash('sha256').update(body).digest('hex');
const posix = process.platform !== 'win32';
const noSymlinks = symlinkSkip();
let port;
let server;

function put(parts, body) {
  const file = J(...parts);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  return file;
}

const file = put(['photos', "файл '().txt"], 'original bytes\n');
const nested = put(['photos', 'sub', 'empty.txt'], '');
const html = put(['photos', 'sub', 'one; two.html'], '<script>not a page</script>');
const special = put(['photos', 'hash# percent%.txt'], 'hash and percent');
const medium = put(['photos', 'size-kb.bin'], Buffer.alloc(1536));
const large = put(['photos', 'size-mb.bin'], Buffer.alloc(1024 * 1024));

async function listen(options = {}) {
  return H.startHttp({ port: 0, token: TOKEN, host: '127.0.0.1', downloads: DOWNLOADS, log() {}, ...options });
}

async function close(s) {
  s.closeAllConnections();
  await new Promise(resolve => s.close(resolve));
}

test.before(async () => {
  ({ server } = await listen());
  port = server.address().port;
});
test.after(() => close(server));

const isTransferLine = line => line.startsWith('everkeep: download:');
const isDownloadRequest = line => line.startsWith('[req] ') && line.endsWith('(download)');

async function listenWithLogs(t, logRequests = false) {
  const lines = [];
  const { promise: logged, resolve } = Promise.withResolvers();
  const { server: local } = await listen({ logRequests, log: line => {
    lines.push(line);
    if (lines.some(isTransferLine) && (!logRequests || lines.some(isDownloadRequest))) resolve();
  } });
  t.after(() => close(local));
  return { at: local.address().port, lines, logged };
}

function request(method, p, { at = port, headers, body, firstChunk } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: at, method, path: p, headers, agent: false }, res => {
      const chunks = [];
      const result = () => ({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), complete: res.complete });
      res.on('data', chunk => {
        chunks.push(chunk);
        if (chunks.length === 1 && firstChunk) {
          try { firstChunk(res); } catch (e) { req.destroy(); reject(e); }
        }
      });
      res.once('end', () => resolve(result()));
      res.once('close', () => resolve(result()));
      res.once('error', () => resolve(result()));
    });
    req.once('error', reject);
    req.end(body);
  });
}

async function rpc(value, { at = port, prefix = '', headers } = {}) {
  const body = JSON.stringify(value);
  const r = await request('POST', prefix + '/mcp', {
    at, body, headers: {
      authorization: `Bearer ${TOKEN}`, accept: 'application/json', 'content-type': 'application/json', ...headers,
    },
  });
  assert.equal(r.status, 200, r.body.toString());
  return JSON.parse(r.body);
}

const call = paths => ({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'create_download_link', arguments: { paths } } });

function readAnswer(text) {
  const urls = [...text.matchAll(URL_RE)].map(m => new URL(m[0]));
  const first = urls[0]?.pathname;
  const base = first?.match(/^(.*\/download\/[a-f0-9]{64})/)?.[1];
  return { text, urls, base, direct: base && (first === base ? urls[2]?.pathname : first) };
}

async function make(paths, options) {
  const r = await rpc(call(paths), options);
  assert.equal(r.result.content.length, 1);
  return { ...readAnswer(r.result.content[0].text), isError: r.result.isError === true };
}

async function makeWith(store, paths) {
  return readAnswer(await store.create(paths, resolver, { host: `localhost:${port}` }));
}

async function refused(paths, message) {
  const r = await make(paths);
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, message);
  assert.match(r.text, /[.!?] No link was made\.$/);
  assert.equal(r.urls.length, 0);
}

function common(headers) {
  assert.equal(headers['cache-control'], 'no-store');
  assert.equal(headers['referrer-policy'], 'no-referrer');
  assert.equal(headers['x-content-type-options'], 'nosniff');
}

async function entries(body) {
  const archive = await yauzl.fromBufferPromise(body, { lazyEntries: true });
  const result = new Map();
  for await (const entry of archive.eachEntry()) {
    const chunks = [];
    for await (const chunk of await archive.openReadStreamPromise(entry)) chunks.push(chunk);
    const contents = Buffer.concat(chunks);
    assert.equal(entry.crc32, crc32(contents), entry.fileName);
    assert.equal(entry.compressionMethod, 0);
    assert.equal(entry.externalFileAttributes >>> 16, 0o100644);
    result.set(entry.fileName, { contents, mtime: entry.getLastModDate() });
  }
  return result;
}

async function getZip(base) {
  const r = await request('GET', base + '/all.zip');
  assert.equal(r.status, 200, r.body.toString());
  assert.equal(r.complete, true, 'the HTTP response completed');
  assert.equal(r.headers['content-type'], 'application/zip');
  assert.equal(Number(r.headers['content-length']), r.body.length);
  return { ...r, files: await entries(r.body) };
}

test('one file is served repeatedly with the original bytes and ctimeNs after reading', async () => {
  const before = fs.statSync(file, { bigint: true });
  const r = await make(JSON.stringify([file]));
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /1 file \(15 bytes\).* UTC/);
  assert.match(r.text, /curl or Python/);
  assert.match(r.text, /Do not use a browser/);
  assert.match(r.direct, /%20%27%28%29\.txt$/);
  assert.equal(r.urls.length, 1);
  const expected = fs.readFileSync(file);
  for (const suffix of ['', '?utm_source=chatgpt.com', '']) {
    const got = await request('GET', r.direct + suffix);
    assert.equal(got.status, 200);
    assert.deepEqual(got.body, expected);
    assert.equal(sha(got.body), sha(expected));
    assert.equal(got.headers.etag, `"${before.size.toString(16)}-${before.mtimeNs.toString(16)}-${before.ctimeNs.toString(16)}"`);
    common(got.headers);
    assert.equal(fs.statSync(file, { bigint: true }).ctimeNs, before.ctimeNs);
  }
  const zip = await getZip(r.base);
  assert.deepEqual(zip.files.get(path.basename(file)).contents, expected);
});

test('folder, overlaps, nested folders and root select original paths and bytes', async () => {
  const link = await make([J('photos'), nested, file]);
  assert.match(link.text, /6 files/);
  assert.match(link.text, /Download page: http/);
  assert.match(link.text, /Download all as ZIP: http/);
  assert.equal(link.urls.length, 8);
  const zip = await getZip(link.base);
  assert.match(zip.headers['content-disposition'], /filename="files\.zip"/);
  assert.equal(zip.files.size, 6);
  for (const source of [file, nested, html, special, medium, large]) {
    const relative = path.relative(V, source).split(path.sep).join('/');
    assert.deepEqual(zip.files.get(relative).contents, fs.readFileSync(source), relative);
    assert.equal(sha(zip.files.get(relative).contents), sha(fs.readFileSync(source)));
  }

  const folder = await make([J('photos')]);
  assert.match((await request('HEAD', folder.base + '/all.zip')).headers['content-disposition'], /filename="photos\.zip"/);
  assert.deepEqual([...((await getZip(folder.base)).files.keys())].sort(), [...zip.files.keys()].sort());

  put(['.git', 'keep'], 'git folder is included');
  put(['node_modules', 'keep'], 'node_modules is included');
  const root = await make([V]);
  const rootZip = await getZip(root.base);
  assert.ok(rootZip.files.has('.git/keep'));
  assert.ok(rootZip.files.has('node_modules/keep'));
  assert.ok(rootZip.files.has('photos/sub/empty.txt'));
});

test('HEAD, empty file, name-independent routes and HTML attachment', async () => {
  const link = await make([nested, html]);
  const head = await request('HEAD', link.base + '/1/ignored', { headers: { range: 'bytes=0-1' } });
  assert.equal(head.status, 200);
  assert.equal(head.body.length, 0);
  assert.equal(head.headers['content-length'], '0');
  assert.equal((await request('GET', link.base + '/1/another')).body.length, 0);
  const got = await request('GET', link.base + '/2/another');
  assert.equal(got.body.toString(), fs.readFileSync(html, 'utf8'));
  assert.equal(got.headers['content-type'], 'application/octet-stream');
  assert.match(got.headers['content-disposition'], /^attachment; filename="one; two\.html"; filename\*=UTF-8''one%3B%20two\.html$/);
  const zipHead = await request('HEAD', link.base + '/all.zip');
  const zip = await getZip(link.base);
  assert.equal(zipHead.body.length, 0);
  assert.equal(Number(zipHead.headers['content-length']), zip.body.length);
  assert.equal((await request('HEAD', link.base)).body.length, 0);
});

test('relative page links, CSP, size labels and escaped names', async () => {
  const escaped = put(['page', "look & 'here'.txt"], 'x');
  assert.match((await make([escaped])).text, /^Download link for 1 file \(1 byte\),/);
  const link = await make([escaped, medium, large]);
  for (const suffix of ['', '/']) {
    const pageUrl = new URL(link.base + suffix + '?utm_source=chatgpt.com', link.urls[0]);
    const r = await request('GET', pageUrl.pathname + pageUrl.search);
    const page = r.body.toString();
    assert.equal(r.status, 200);
    common(r.headers);
    assert.equal(r.headers['content-type'], 'text/html; charset=utf-8');
    assert.equal(Number(r.headers['content-length']), r.body.length);
    const csp = r.headers['content-security-policy'];
    const nonce = /script-src 'nonce-([^']+)'/.exec(csp)[1];
    assert.ok(csp.includes(`style-src 'nonce-${nonce}'`));
    assert.match(csp, /default-src 'none'.*base-uri 'none'.*frame-ancestors 'none'/);
    assert.doesNotMatch(csp, /connect-src/);
    assert.match(page, /look &amp; &#39;here&#39;\.txt/);
    assert.match(page, /<span class="size">1 byte<\/span>/);
    assert.match(page, /1\.5 KB/);
    assert.match(page, /1\.0 MB/);
    assert.match(page, /This link has expired/);
    assert.match(page, new RegExp(`<script nonce="${nonce.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}">`));
    const links = [...page.matchAll(/href="([^"]+)"/g)].map(m => new URL(m[1], pageUrl).pathname);
    assert.equal(links.length, 4);
    for (const href of links) assert.equal((await request('HEAD', href)).status, 200);
    assert.equal(links[0], link.base + '/all.zip');
    assert.match(links[1], /\/1\/look%20%26%20%27here%27\.txt$/);
  }
});

test('range forms, malformed and multiple ranges, If-Range, and SHA-256 after resuming', async () => {
  const data = Buffer.from('0123456789');
  const source = put(['range.txt'], data);
  const { direct } = await make([source]);
  const original = await request('GET', direct);
  const get = headers => request('GET', direct, { headers });
  const etag = original.headers.etag;
  assert.equal(original.headers['accept-ranges'], 'bytes');
  for (const [range, text, span] of [
    ['bytes=2-4', '234', '2-4'], ['bytes=5-', '56789', '5-9'], ['bytes=-3', '789', '7-9'],
    ['bytes=8-99', '89', '8-9'], ['bytes=-30', '0123456789', '0-9'],
  ]) {
    const part = await get({ range, 'if-range': etag });
    assert.equal(part.status, 206, range);
    assert.equal(part.body.toString(), text);
    assert.equal(part.headers['content-range'], `bytes ${span}/10`);
    assert.equal(part.headers['content-length'], String(text.length));
  }
  for (const range of ['bytes=10-', 'bytes=-0']) {
    const r = await get({ range });
    assert.equal(r.status, 416);
    assert.equal(r.headers['content-range'], 'bytes */10');
    assert.equal(r.body.length, 0);
  }
  for (const headers of [{ range: 'bytes=0-2,4-' }, { range: 'bytes=broken' }, { range: 'bytes=0-2', 'if-range': `W/${etag}` }]) {
    const r = await get(headers);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, data);
  }
  const entire = Buffer.alloc(12 * 1024 * 1024, 37);
  const big = await make([put(['resume.bin'], entire)]);
  const partial = await request('GET', big.direct, { firstChunk: res => res.destroy() });
  assert.equal(partial.complete, false);
  assert.ok(partial.body.length > 0 && partial.body.length < entire.length);
  const rest = await request('GET', big.direct, { headers: { range: `bytes=${partial.body.length}-`, 'if-range': partial.headers.etag } });
  assert.equal(rest.status, 206);
  assert.equal(sha(Buffer.concat([partial.body, rest.body])), sha(entire));
});

test('folder exclusions and named refusals include policy markers, trash, unreadable entries and outside paths', async t => {
  const good = put(['exclude', 'good.txt'], 'kept');
  const denied = put(['exclude', 'denied.txt'], 'ignored');
  const marker = put(['exclude', '.VAULT-POLICY'], '{}');
  put(['exclude', 'zone', '.vault-policy'], '{"trash":".vault-trash"}');
  const trashFile = put(['exclude', 'zone', '.vault-trash', 'nested', 'old.txt'], 'trashed');
  put(['exclude', 'zone', '.vault-trash', '.vault-policy'], '{"trash":null}');
  const originalOpen = fsp.open;
  t.mock.method(fsp, 'open', (p, ...args) => p === denied
    ? Promise.reject(Object.assign(new Error('unreadable'), { code: 'EACCES' }))
    : originalOpen(p, ...args));
  const r = await make([J('exclude')]);
  assert.match(r.text, /2 policy markers, 1 trash entry, 1 unreadable entry\b/);
  assert.deepEqual([...((await getZip(r.base)).files.keys())], ['exclude/good.txt']);
  await refused([marker], /policy marker/);
  await refused([trashFile], /in the trash/);
  await refused([J('exclude', 'zone', '.vault-trash')], /in the trash/);
  await refused([denied], /cannot be read/);
  await refused([path.join(tmpDir(), 'outside')], /PATH_OUTSIDE_VAULT/);
  await refused([good, J('absent')], /ENOENT/);
  put(['nothing', '.vault-policy'], '{}');
  await refused([J('nothing')], /No files to download\. Left out: 1 policy marker\b/);
  await refused([], /1 to 100/);
  await refused(Array(101).fill(good), /1 to 100/);
  assert.match((await make(Array(100).fill(good))).text, /1 file/);
});

test('symlinked folders are excluded and a link through an in-vault parent keeps its target', { skip: posix && noSymlinks }, async () => {
  const original = put(['symlinks', 'a', 'leaf.txt'], 'one');
  const alternate = put(['symlinks', 'b', 'leaf.txt'], 'two');
  const alias = J('symlinks', 'alias');
  fs.symlinkSync(path.dirname(original), alias, posix ? 'dir' : 'junction');
  const account = await make([J('symlinks')]);
  assert.match(account.text, /1 symlink\b/);
  assert.equal((await getZip(account.base)).files.size, 2);
  await refused([alias], /symlink/);
  const through = await make([path.join(alias, 'leaf.txt'), original]);
  assert.match(through.text, /1 file/);
  assert.equal((await request('GET', through.direct)).body.toString(), 'one');
  fs.unlinkSync(alias);
  fs.symlinkSync(path.dirname(alternate), alias, posix ? 'dir' : 'junction');
  assert.equal((await request('GET', through.direct)).status, 409);
});

test('a symlink file is excluded, refused by name, and a symlink replacement invalidates the link', { skip: noSymlinks }, async () => {
  const original = put(['file-links', 'original.txt'], 'one');
  const alternate = put(['file-links', 'alternate.txt'], 'two');
  const aliasFile = J('file-links', 'file-link');
  fs.symlinkSync(original, aliasFile, 'file');
  assert.match((await make([J('file-links')])).text, /1 symlink\b/);
  await refused([aliasFile], /symlink/);
  const replace = await make([original]);
  fs.unlinkSync(original);
  fs.symlinkSync(alternate, original, 'file');
  for (const href of [replace.direct, replace.base + '/all.zip']) assert.equal((await request('GET', href)).status, 409);
});

test('non-file entries and ZIP name collisions, header quoting, and question marks', { skip: !posix }, async () => {
  const fifo = J('fifo', 'pipe');
  put(['fifo', 'ok.txt'], 'ok');
  assert.equal(spawnSync('mkfifo', [fifo]).status, 0);
  assert.match((await make([J('fifo')])).text, /1 non-file entry\b/);
  await refused([fifo], /not a file or folder/);
  const odd = put(['posix', 'a"b\n?;c.txt'], 'punctuation');
  const r = await make([odd]);
  assert.match(r.direct, /%22b%0A%3F%3Bc/);
  const got = await request('GET', r.direct);
  assert.equal(got.status, 200);
  assert.equal(got.headers['content-disposition'], 'attachment; filename="a_b_?;c.txt"; filename*=UTF-8\'\'a%22b%0A%3F%3Bc.txt');
  const safe = put(['slashes', 'a\\b.txt'], 'one');
  const same = put(['slashes', 'a_b.txt'], 'two');
  await refused([safe, same], /ZIP name collision: .*a\\b\.txt.*a_b\.txt/);
  const folderFile = put(['slashes', 'dir_name', 's.txt'], 'three');
  const normalized = put(['slashes', 'dir\\name'], 'four');
  await refused([folderFile, normalized], /ZIP name collision: .*dir_name.*dir\\name/);
  const drive = put(['slashes', 'C:note'], 'five');
  assert.ok((await getZip((await make([drive])).base)).files.has('C_note'));
});

test('stale size, restored mtime with changed ctime, missing files and new trash policy refuse GET and ZIP', async () => {
  for (const change of ['size', 'ctime', 'missing', 'trash']) {
    const dir = ['stale', change, 'data'];
    const source = put([...dir, 'note.txt'], 'old');
    const at = new Date('2020-01-02T03:04:05Z');
    fs.utimesSync(source, at, at);
    const r = await make([source]);
    if (change === 'size') fs.appendFileSync(source, ' extra');
    if (change === 'ctime') {
      const before = fs.statSync(source, { bigint: true });
      await delay(50);
      fs.writeFileSync(source, 'new');
      fs.utimesSync(source, at, at);
      const after = fs.statSync(source, { bigint: true });
      assert.equal(after.mtimeNs, before.mtimeNs);
      assert.equal(after.size, before.size);
      assert.notEqual(after.ctimeNs, before.ctimeNs);
    }
    if (change === 'missing') fs.unlinkSync(source);
    if (change === 'trash') put(['stale', change, '.vault-policy'], '{"trash":"data"}');
    for (const href of [r.direct, r.base + '/all.zip']) {
      const got = await request('GET', href);
      assert.equal(got.status, 409);
      assert.equal(got.body.toString(), 'note.txt has changed since the link was made - ask for a new link');
      common(got.headers);
    }
  }
});

test('changed or disconnected mid-transfer closes its file for both direct and ZIP downloads', async t => {
  for (const zip of [false, true]) {
    for (const change of [false, true]) {
      await t.test(`${zip ? 'ZIP' : 'file'} ${change ? 'changes' : 'disconnects'}`, { timeout: 30000 }, async t => {
        const { at, lines, logged } = await listenWithLogs(t);
        const source = put(['stream', `${zip}-${change}.bin`], Buffer.alloc(24 * 1024 * 1024, 79));
        const link = await make([source], { at });
        const originalOpen = fsp.open;
        const open = new Set();
        t.mock.method(fsp, 'open', async (...args) => {
          const handle = await originalOpen(...args);
          if (args[0] !== source) return handle;
          open.add(handle.fd);
          const fd = handle.fd;
          const originalClose = handle.close.bind(handle);
          handle.close = async () => {
            try { return await originalClose(); } finally { open.delete(fd); }
          };
          return handle;
        });
        const transfer = await request('GET', zip ? link.base + '/all.zip' : link.direct, {
          at,
          firstChunk: response => {
            if (change) fs.appendFileSync(source, 'changed mid-stream');
            else response.destroy();
          },
        });
        assert.equal(transfer.status, 200);
        assert.equal(transfer.complete, false);
        assert.ok(transfer.body.length < Number(transfer.headers['content-length']));
        await logged;
        assert.equal(open.size, 0, 'all source handles closed');
        if (process.platform === 'linux') {
          for (const fd of fs.readdirSync('/proc/self/fd')) {
            let target;
            try { target = fs.readlinkSync(`/proc/self/fd/${fd}`); } catch { continue; }
            assert.notEqual(target, source);
          }
        }
        const messages = lines.filter(isTransferLine);
        assert.equal(messages.length, 1);
        assert.match(messages[0], /^everkeep: download: \d+ bytes, broken off$/);
        const live = await make([file], { at });
        assert.equal((await request('GET', live.direct, { at })).status, 200);
      });
    }
  }
});

test('ZIP content length below and at the ZIP64 threshold, and the 2000-file limit', async t => {
  for (const target of [65534, 65535, 65536]) {
    await t.test(`central directory: ${target}`, async () => {
      const folder = String(target);
      const n = 900;
      const base = 46 + Buffer.byteLength(folder) + 1 + 8 + 9;
      const extra = target - n * base;
      for (let i = 0; i < n; i++) {
        const name = `${String(i).padStart(4, '0')}.txt` + 'x'.repeat(Math.floor(extra / n) + (i < extra % n ? 1 : 0));
        put([folder, name], 'x');
      }
      const link = await make([J(folder)]);
      const r = await getZip(link.base);
      assert.equal(r.files.size, n);
      const marker = Buffer.from([0x50, 0x4b, 0x06, 0x06]);
      assert.equal(r.body.includes(marker), target >= 65535);
      const head = await request('HEAD', link.base + '/all.zip');
      assert.equal(Number(head.headers['content-length']), r.body.length);
    });
  }
  for (let i = 0; i < 2000; i++) put(['limit', `${i}.txt`], 'x');
  const max = await make([J('limit')]);
  assert.match(max.text, /2000 files/);
  assert.equal(max.urls.length, 22);
  assert.equal((await getZip(max.base)).files.size, 2000);
  put(['limit', 'one-more.txt'], 'x');
  await refused([J('limit')], /more than 2000 files/);
});

test('pre-epoch mtime is clamped only in the ZIP', async t => {
  const source = put(['epoch.txt'], 'pre-epoch');
  const readStat = fsp.lstat;
  const open = fsp.open;
  t.mock.method(fsp, 'lstat', async (...args) => {
    const st = await readStat(...args);
    if (args[0] === source) st.mtimeNs = -1000000000n;
    return st;
  });
  t.mock.method(fsp, 'open', async (...args) => {
    const handle = await open(...args);
    if (args[0] === source) {
      const stat = handle.stat.bind(handle);
      handle.stat = async options => {
        const st = await stat(options);
        st.mtimeNs = -1000000000n;
        return st;
      };
    }
    return handle;
  });
  const link = await make([source]);
  assert.match((await request('GET', link.direct)).headers.etag, /^"9--3b9aca00-/);
  assert.equal((await getZip(link.base)).files.get('epoch.txt').mtime.toISOString(), '1970-01-01T00:00:00.000Z');
});

test('a transfer already in progress finishes after its link expires', { timeout: 30000 }, async t => {
  const contents = Buffer.alloc(8 * 1024 * 1024, 97);
  const source = put(['expires-during-get.bin'], contents);
  const lifeMs = 60_000;
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const store = D.createDownloads({ lifeMs });
  const { server: other } = await listen({ downloads: store });
  const at = other.address().port;
  try {
    const link = await makeWith(store, [source]);
    const { promise: paused, resolve } = Promise.withResolvers();
    const transfer = request('GET', link.direct, { at, firstChunk: res => {
      res.pause();
      resolve(res);
    } });
    const response = await Promise.race([paused, transfer.then(r => assert.fail(`GET ended before it could pause: HTTP ${r.status}`))]);
    try {
      assert.equal(response.statusCode, 200);
      now += lifeMs;
      assert.equal((await request('HEAD', link.direct, { at })).status, 404);
    } finally { response.resume(); }
    const result = await transfer;
    assert.equal(result.complete, true);
    assert.equal(sha(result.body), sha(contents));
    assert.equal((await request('GET', link.direct, { at })).status, 404);
  } finally { await close(other); }
});

test('a ZIP shorter than its advertised length is logged as broken off', { timeout: 30000 }, async t => {
  const { at, lines, logged } = await listenWithLogs(t);
  const end = ZipFile.prototype.end;
  t.mock.method(ZipFile.prototype, 'end', function (options, size) {
    return end.call(this, options, length => size(length + 76));
  });
  const link = await make([file], { at });
  const r = await request('GET', link.base + '/all.zip', { at });
  assert.equal(r.status, 200);
  assert.equal(r.complete, false);
  await logged;
  const messages = lines.filter(isTransferLine);
  assert.deepEqual(messages, [`everkeep: download: ${r.body.length} bytes, broken off`]);
});

test('expiry, oldest eviction, wrong routes, query and methods', async () => {
  const store = D.createDownloads();
  const { server: other } = await listen({ downloads: store });
  const at = other.address().port;
  try {
    const first = await makeWith(store, [file]);
    let latest;
    for (let i = 0; i < 50; i++) latest = await makeWith(store, [file]);
    for (const p of [first.base, latest.base + '/2/a', latest.base + '/1', latest.base + '/1/a/b', latest.base + '/nope', `/download/${'x'.repeat(64)}`]) {
      const r = await request('GET', p, { at });
      assert.equal(r.status, 404, p);
      assert.equal(r.body.length, 0);
      common(r.headers);
    }
    for (const p of [latest.base, latest.direct, latest.base + '/all.zip']) {
      const r = await request('POST', p, { at });
      assert.equal(r.status, 405);
      assert.equal(r.headers.allow, 'GET, HEAD');
    }
    assert.equal((await request('GET', latest.direct + '?utm_source=chatgpt.com', { at })).status, 200);
  } finally { await close(other); }

  const expired = D.createDownloads({ lifeMs: 1 });
  const { server: ephemeral } = await listen({ downloads: expired });
  try {
    const link = await makeWith(expired, [file]);
    await delay(10);
    assert.equal((await request('GET', link.direct, { at: ephemeral.address().port })).status, 404);
  } finally { await close(ephemeral); }
});

test('the public address, prefixes, OAuth and localhost guards', async () => {
  const publicUrl = 'https://files.example.test/prefix';
  const oauthUrl = 'https://oauth.example.test/oauth-prefix/mcp';
  const req = { host: '127.0.0.1:7777' };
  for (const [urls, expected] of [
    [{ publicUrl, oauthUrl }, publicUrl],
    [{ oauthUrl }, 'https://oauth.example.test/oauth-prefix'],
    [{}, 'http://127.0.0.1:7777'],
  ]) {
    const text = await D.createDownloads(urls).create([file], resolver, req);
    assert.ok(text.includes(expected + '/download/'));
  }
  const oauth = createOAuth({ publicUrl: oauthUrl, privatePath: true, stateDir: tmpDir(), token: TOKEN });
  const store = D.createDownloads({ publicUrl, oauthUrl });
  const { server: other } = await listen({ oauth, downloads: store });
  const at = other.address().port;
  try {
    const link = await makeWith(store, [file]);
    assert.equal((await request('GET', link.direct, { at })).status, 200);
    assert.equal((await request('GET', link.direct.replace('/prefix/', '/oauth-prefix/'), { at })).status, 200);
    for (const headers of [{ host: 'foreign.example.test' }, { origin: 'https://foreign.example.test' }]) {
      const r = await request('GET', link.direct, { at, headers });
      assert.equal(r.status, 403);
      common(r.headers);
    }
  } finally { await close(other); }
});

test('a configured prefix can begin with a link route name', async () => {
  for (const prefix of ['/upload', '/download']) {
    const publicUrl = 'https://files.example.test' + prefix;
    const store = D.createDownloads({ publicUrl });
    const uploads = createUploads({ dir: tmpDir(), maxBytes: 1024 * 1024, publicUrl: 'https://files.example.test' });
    const { server: other } = await listen({ uploads, downloads: store });
    const at = other.address().port;
    try {
      const link = await makeWith(store, [file]);
      assert.equal((await request('GET', link.direct, { at })).status, 200);
      const upload = uploads.create(resolver.root, '', null);
      assert.equal((await request('GET', new URL(upload.url).pathname, { at })).status, 200);
    } finally { await close(other); }
  }
});

test('download log contains bytes and outcome but no link, file name or vault path', { timeout: 30000 }, async t => {
  const { at, lines, logged } = await listenWithLogs(t, true);
  const link = await make([file], { at });
  const r = await request('GET', link.direct + '?utm_source=chatgpt.com', { at, headers: { range: 'bytes=0-0' } });
  assert.equal(r.status, 206);
  assert.equal(r.body.length, 1);
  await logged;
  assert.deepEqual(lines.filter(isTransferLine), ['everkeep: download: 1 byte, sent']);
  assert.ok(lines.some(l => isDownloadRequest(l) && l.includes('/download/***')));
  const log = lines.join('\n');
  assert.ok(!log.includes(link.base));
  assert.ok(!log.includes(path.basename(file)) && !log.includes(path.basename(link.direct)) && !log.includes(V));
});

function cliSetup() {
  const base = tmpDir();
  const home = path.join(base, 'home');
  const vault = path.join(base, 'vault');
  fs.mkdirSync(home);
  fs.mkdirSync(vault);
  return { base, home, vault };
}

function run(args, env, input) {
  return spawnSync(process.execPath, [CLI, ...args], { env, input, encoding: 'utf8', timeout: 30000 });
}

test('download_links settings and check-config', () => {
  const { base, home, vault } = cliSetup();
  const env = isolatedEnv(home, { EVERKEEP_VAULT: vault });
  assert.equal(C.loadConfig({ env }).settings.download_links, false);
  assert.equal(C.loadConfig({ env: { ...env, EVERKEEP_DOWNLOAD_LINKS: 'true' } }).settings.download_links, true);
  for (const value of ['1', 'True', 'no']) {
    assert.throws(() => C.loadConfig({ env: { ...env, EVERKEEP_DOWNLOAD_LINKS: value } }), /env EVERKEEP_DOWNLOAD_LINKS must be true or false/);
  }
  assert.throws(() => C.parseConfig({ download_links: 'true' }, 'f'), /"download_links" must be true or false/);
  assert.match(run(['check-config'], env).stdout, /^download_links: off$/m);
  const config = writeJson(path.join(base, 'cfg.json'), { download_links: true, upload_public_url: 'https://files.example.test/x' });
  assert.match(run(['check-config'], { ...env, EVERKEEP_CONFIG: config }).stdout, /^download_links: on \(config .*\), public address https:\/\/files\.example\.test\/x$/m);
  assert.match(run(['check-config'], { ...env, EVERKEEP_DOWNLOAD_LINKS: 'true' }).stdout, /^download_links: on \(env EVERKEEP_DOWNLOAD_LINKS\), public address from the request$/m);
  assert.match(run(['check-config'], { ...env, EVERKEEP_CONFIG: config, EVERKEEP_DOWNLOAD_LINKS: 'false' }).stdout, /^download_links: off$/m);
});

test('stdio and Claude Desktop never offer the tool', () => {
  const input = [LIST, { ...LIST, id: 3, params: { _meta: META } }, call([file])].map(r => JSON.stringify(r)).join('\n') + '\n';
  for (const extra of [{}, { EVERKEEP_EXTENSION: 'claude-desktop' }]) {
    const { home, vault } = cliSetup();
    const env = isolatedEnv(home, { EVERKEEP_DOWNLOAD_LINKS: 'true', EVERKEEP_UPLOAD_LINKS: 'true', ...extra });
    const r = run(['--vault', vault], env, input);
    assert.equal(r.status, 0, r.stderr);
    const all = new Map(r.stdout.trim().split('\n').map(l => { const j = JSON.parse(l); return [j.id, j.result]; }));
    assert.deepEqual(all.get(1).tools, S.TOOLS);
    assert.deepEqual(all.get(3).tools, S.TOOLS);
    assert.match(all.get(2).content[0].text, /Unknown tool: create_download_link/);
  }
});

async function startCli(t, s, env) {
  const child = spawn(process.execPath, [CLI, 'serve', '--port', '0', '--vault', s.vault], { env, windowsHide: true });
  t.after(() => new Promise(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once('exit', resolve);
    child.kill();
  }));
  return new Promise((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => reject(new Error(`no start line: ${stderr}`)), 15000);
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`exited ${code}: ${stderr}`)); });
    child.stderr.on('data', chunk => {
      stderr += chunk;
      const m = / on [^ ]+:(\d+), vault /.exec(stderr);
      if (m && /\n$/.test(stderr)) {
        clearTimeout(timer);
        resolve({ at: Number(m[1]), stderr });
      }
    });
  });
}

test('serve lists and routes with all four independent setting combinations', async t => {
  for (const uploads of [false, true]) for (const downloads of [false, true]) {
    await t.test(`uploads ${uploads}, downloads ${downloads}`, async t => {
      const s = cliSetup();
      const source = path.join(s.vault, 'file.txt');
      fs.writeFileSync(source, 'sample');
      const sv = await startCli(t, s, isolatedEnv(s.home, {
        EVERKEEP_TOKEN: TOKEN, EVERKEEP_UPLOAD_LINKS: String(uploads), EVERKEEP_DOWNLOAD_LINKS: String(downloads),
      }));
      const result = (await rpc(LIST, sv)).result.tools;
      const names = [uploads && 'create_upload_link', downloads && 'create_download_link'].filter(Boolean);
      assert.equal(JSON.stringify(result.slice(0, S.TOOLS.length)), JSON.stringify(S.TOOLS));
      assert.deepEqual(result.slice(S.TOOLS.length).map(x => x.name), names);
      const r = await make([source], sv);
      if (downloads) {
        assert.match(sv.stderr, /everkeep: download_links: on \(env EVERKEEP_DOWNLOAD_LINKS\)/);
        const tool = result.at(-1);
        assert.equal(tool.title, 'Create a download link');
        assert.deepEqual(tool.annotations, { title: tool.title, readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true });
        assert.deepEqual(tool.inputSchema.required, ['paths']);
        assert.equal((await request('GET', r.direct, sv)).body.toString(), 'sample');
      } else {
        assert.doesNotMatch(sv.stderr, /download_links/);
        assert.match(r.text, /Unknown tool: create_download_link/);
        const notFound = await request('GET', `/download/${'a'.repeat(64)}`, sv);
        assert.equal(notFound.status, 404);
        assert.equal(notFound.body.length, 0);
      }
    });
  }
});
