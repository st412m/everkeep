'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const vm = require('node:vm');
const { once } = require('node:events');
const { ZipFile } = require('yazl');
const S = require('../src/server');
const H = require('../src/http');
const ZIP = require('../src/archive');
const A = require('../src/attachments');
const { createUploads } = require('../src/uploads');
const { tmpDir, symlinkSkip, fetchOnce } = require('./helpers');

const vault = tmpDir();
const incoming = tmpDir();
const maxBytes = 1024 * 1024;
const r = S.init(vault, { attachments: { dir: incoming, maxBytes, hosts: [] } });
const at = (...parts) => path.join(vault, ...parts);
const HOST = 'oaisdmntprukwest.blob.core.windows.net';
const TOKEN = randomBytes(32).toString('hex');
const badZip = Buffer.from('504b0304626164', 'hex');

function zip(entries) {
  const file = new ZipFile();
  for (const [name, data] of Object.entries(entries)) file.addBuffer(Buffer.from(data), name);
  const done = (async () => {
    const chunks = [];
    for await (const chunk of file.outputStream) chunks.push(chunk);
    return Buffer.concat(chunks);
  })();
  file.end();
  return done;
}

function putFile(root, name, data) {
  const p = path.join(root, name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, data);
}

function tree(root) {
  const out = {};
  function read(dir, prefix) {
    for (const name of fs.readdirSync(dir).sort()) {
      const p = path.join(dir, name);
      const key = prefix + name;
      const stat = fs.lstatSync(p);
      if (stat.isSymbolicLink()) out[key] = fs.readlinkSync(p);
      else if (stat.isDirectory()) { out[key + '/'] = null; read(p, key + '/'); }
      else out[key] = fs.readFileSync(p).toString('hex');
    }
  }
  read(root, '');
  return out;
}

async function listen(t, handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return { server, host: `127.0.0.1:${server.address().port}`, port: server.address().port };
}

async function attachments(t, dir) {
  const files = [];
  const server = await listen(t, (req, res) => {
    const data = files[Number(req.url.split('/')[2])];
    res.writeHead(200, { 'Content-Length': data.length });
    res.end(data);
  });
  S.setAttachmentTransport({ request: (u, opts, cb) => {
    const { pathname, search } = new URL(u);
    return http.request(`http://${server.host}${pathname}${search}`, { ...opts, lookup: undefined, agent: false }, cb);
  } });
  t.after(() => S.setAttachmentTransport());
  return {
    file(name, data) {
      const id = files.push(data) - 1;
      return { file_name: name, file_id: String(id), download_url: `https://${HOST}/private/${id}/secret?sig=secret-sig` };
    },
    async call(files, args = {}) {
      const m = await S.handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
        name: 'save_attachments', arguments: { directory: dir, files, ...args },
      } });
      return { text: m.result.content[0].text, error: m.result.isError === true };
    },
  };
}

async function uploads(t, dir, options = {}) {
  const logs = [];
  const linkStore = createUploads({ dir: incoming, maxBytes, ...options });
  const endpoint = await listen(t, H.createHttpHandler({ token: TOKEN, host: '0.0.0.0', uploads: linkStore,
    logRequests: true, log: m => { logs.push(m); endpoint.onLog?.(m); } }));
  const rel = path.relative(vault, dir).split(path.sep).join('/');
  const { url } = linkStore.create(r.resolveSafe(dir), rel, { host: endpoint.host });
  return {
    ...endpoint, logs, url,
    onLog(fn) { endpoint.onLog = fn; },
    async put(name, data, query = '?unpack=1') {
      const res = await fetchOnce(`${url}/${encodeURIComponent(name)}${query}`, { method: 'PUT', body: data });
      return { code: res.status, body: await res.json() };
    },
  };
}

test.afterEach(() => assert.deepEqual(fs.readdirSync(incoming), [], 'incoming directory is empty'));

test('save_attachments uses the final name and signature only when unpack is true', async t => {
  const dir = at('attachments');
  const a = await attachments(t, dir);
  const bytes = await zip({ 'trip/one.txt': 'one', 'trip/two.bin': [0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46] });
  const pdf = Buffer.from('%PDF-1.6\nbody');
  const logs = [];
  const stderr = process.stderr.write;
  t.mock.method(process.stderr, 'write', function (chunk, ...args) {
    if (String(chunk).startsWith('everkeep: attachment:')) { logs.push(String(chunk).trim()); return true; }
    return stderr.call(this, chunk, ...args);
  });
  const plain = await a.call([a.file('archive.zip', bytes)]);
  assert.match(plain.text, /^Saved: .*archive\.zip · \d+ bytes · rev [a-f0-9]{8}$/);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'archive.zip')), bytes);
  assert.deepEqual(logs, [`everkeep: attachment: ${HOST}, ${bytes.length} bytes, saved`]);

  const mixed = await a.call([a.file('original.ZIP', bytes), a.file('guide.pdf', pdf)], { unpack: true, names: ['trip.ZIP'] });
  assert.equal(mixed.error, false, mixed.text);
  const [unpacked, one, two, saved] = mixed.text.split('\n');
  assert.equal(unpacked, `Unpacked: ${path.join(dir, 'trip')} - 2 files, 13 bytes`);
  assert.equal(one, `  ${path.join(dir, 'trip', 'one.txt')} - rev 7692c3ad`);
  assert.equal(two.slice(0, -8), `  ${path.join(dir, 'trip', 'two.bin')} - rev `);
  assert.match(two, /[a-f0-9]{8}$/);
  assert.ok(saved.startsWith(`Saved: ${path.join(dir, 'guide.pdf')}`));
  const info = await S.handleMcpRequest({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: {
    name: 'get_file_info', arguments: { path: one.trimStart().split(' - rev ')[0] },
  } });
  assert.notEqual(info.result.isError, true, info.result.content[0].text);
  assert.equal(logs[1], `everkeep: attachment: ${HOST}, ${bytes.length} bytes, unpacked (2 files)`);
  assert.equal(fs.readFileSync(path.join(dir, 'trip/one.txt'), 'utf8'), 'one');
  assert.equal(fs.readFileSync(path.join(dir, 'trip/two.bin'))[0], 0xff);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'guide.pdf')), pdf);

  const doc = await zip({ '[Content_Types].xml': 'types', 'word/document.xml': '<w:document/>' });
  const docResult = await a.call([a.file('draft.docx', doc)], { unpack: true });
  assert.match(docResult.text, /^Saved: .*draft\.docx/);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'draft.docx')), doc);
  const docAsZip = await a.call([a.file('draft.docx', doc)], { unpack: true, names: ['draft.zip'] });
  assert.ok(docAsZip.text.startsWith(`Unpacked: ${path.join(dir, 'draft')} - 2 files`));
  const fake = await a.call([a.file('pretend.zip', Buffer.from('plain'))], { unpack: true });
  assert.match(fake.text, /^Saved: .*pretend\.zip .*no ZIP signature$/);
  assert.equal(fs.readFileSync(path.join(dir, 'pretend.zip'), 'utf8'), 'plain');
  assert.match((await a.call([a.file('archive.zip', bytes)], { unpack: 'true' })).text, /unpack must be true or false/);
});

test('folder names, common prefixes, and the 30-entry limit with already and omitted counts', async t => {
  const dir = at('folders');
  const a = await attachments(t, dir);
  const files = Object.fromEntries(Array.from({ length: 31 }, (_, i) => [`ALBUM/${i}.txt`, String(i)]));
  const bytes = await zip({ ...files, 'ALBUM/.DS_Store': 'metadata', '__MACOSX/._0.txt': 'fork' });
  putFile(dir, 'album/0.txt', '0');
  const target = a.file('album.zip', bytes);
  const partial = await a.call([target], { unpack: true });
  assert.equal(partial.text.split('\n')[0], `Unpacked: ${path.join(dir, 'album')} - 31 files, 52 bytes`);
  assert.equal(partial.text.split('\n').filter(line => line.includes(' - rev ')).length, 30);
  assert.match(partial.text, /\.\.\. 1 more\nAlready there: 1\nmacOS service files left out: 2$/);
  const unchanged = tree(dir);
  const again = await a.call([target], { unpack: true });
  assert.match(again.text, /Already there: 31/);
  assert.deepEqual(tree(dir), unchanged);
  assert.equal(fs.readdirSync(path.join(dir, 'album')).length, 31);

  const varying = await zip({ 'varying/a.txt': 'a', 'other/b.txt': 'b' });
  assert.equal((await a.call([a.file('varying.zip', varying)], { unpack: true })).error, false);
  assert.equal(fs.readFileSync(path.join(dir, 'varying/varying/a.txt'), 'utf8'), 'a');
  const single = await zip({ 'one.txt': '1', '.DS_Store': 'metadata' });
  for (const [name, folder] of [['.zip', 'archive'], ['a?b .zip', 'a_b']]) {
    const result = await a.call([a.file(name, single)], { unpack: true });
    assert.equal(result.text.split('\n')[0], `Unpacked: ${path.join(dir, folder)} - 1 file, 1 byte`);
    assert.match(result.text, /macOS service file left out: 1$/);
    assert.equal(fs.readFileSync(path.join(dir, folder, 'one.txt'), 'utf8'), '1');
  }
});

test('policy and conflict refusals leave the entire vault tree alone', async t => {
  const dir = at('refusals');
  const u = await uploads(t, dir);
  putFile(dir, 'ro/sub/.vault-policy', JSON.stringify({ readonly: true }));
  putFile(dir, 'broken/sub/.vault-policy', '{bad');
  putFile(dir, 'trash/.vault-policy', JSON.stringify({ trash: 'bin' }));
  putFile(dir, 'trash/bin/.vault-policy', JSON.stringify({ trash: null }));
  putFile(dir, 'same-root', 'file instead of folder');
  putFile(dir, 'same-parent/sub', 'file instead of folder');
  putFile(dir, 'same-file/a.txt', 'old');
  putFile(dir, 'same-file/sub/b.txt', 'old');
  fs.mkdirSync(path.join(dir, 'same-dir/a.txt'), { recursive: true });
  const body = await zip({ 'a.txt': 'new', 'sub/b.txt': 'new' });
  const trash = await zip({ 'a.txt': 'new', 'bin/nested.txt': 'new' });
  const before = tree(vault);
  for (const [name, bytes, status, reason] of [
    ['ro', body, 403, /read-only/], ['broken', body, 403, /broken policy marker/], ['trash', trash, 403, /in the trash/],
    ['.vault-policy', body, 403, /policy marker/], ['same-root', body, 409, /same-root: the path is taken/],
    ['same-parent', body, 409, /same-parent\/sub: the path is taken/], ['same-file', body, 409, /1 more conflict\b/],
    ['same-dir', body, 409, /same-dir\/a\.txt: the path is taken/],
  ]) {
    const actual = await u.put(`${name}.zip`, bytes);
    assert.equal(actual.code, status, JSON.stringify(actual));
    assert.match(actual.body.error, reason);
    assert.match(actual.body.error, /Nothing from the archive was saved\./);
    assert.ok(!actual.body.error.includes(vault));
    assert.deepEqual(tree(vault), before);
  }
  const a = await attachments(t, dir);
  const text = await a.call([a.file('same-file.zip', body), a.file('keep.pdf', Buffer.from('%PDF-1.5'))], { unpack: true });
  assert.equal(text.error, true);
  const [refusal, saved] = text.text.split('\n');
  assert.ok(refusal.startsWith(`Not unpacked: same-file.zip - ${path.join(dir, 'same-file', 'a.txt')}: the path is taken`));
  assert.match(refusal, /saved as it is without unpack\.$/);
  assert.ok(saved.startsWith(`Saved: ${path.join(dir, 'keep.pdf')}`));
});

test('directory junctions and symlinks in an archive folder are conflicts; a caller-selected alias is allowed', async t => {
  const dir = at('aliases');
  const dest = path.join(dir, 'actual');
  fs.mkdirSync(dest, { recursive: true });
  fs.mkdirSync(path.join(dir, 'nested'), { recursive: true });
  fs.symlinkSync(dest, path.join(dir, 'nested/inside'), process.platform === 'win32' ? 'junction' : 'dir');
  fs.symlinkSync(dest, path.join(dir, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
  const u = await uploads(t, dir);
  const before = tree(dir);
  for (const name of ['inside', 'inside/a.txt']) {
    const ret = await u.put('nested.zip', await zip({ [name]: 'unsafe' }));
    assert.equal(ret.code, 409, JSON.stringify(ret));
    assert.equal(ret.body.entry, 'aliases/nested/inside');
    assert.deepEqual(tree(dir), before);
  }
  const alias = await uploads(t, path.join(dir, 'alias'));
  const ret = await alias.put('data.zip', await zip({ 'a.txt': 'a' }));
  assert.equal(ret.code, 200, JSON.stringify(ret));
  assert.equal(fs.readFileSync(path.join(dest, 'data/a.txt'), 'utf8'), 'a');
});

test('a symlink in place of a leaf is a conflict', { skip: symlinkSkip() }, async t => {
  const dir = at('leaf-link');
  putFile(dir, 'original', 'same');
  fs.mkdirSync(path.join(dir, 'archive'));
  fs.symlinkSync(path.join(dir, 'original'), path.join(dir, 'archive/a.txt'), 'file');
  const u = await uploads(t, dir);
  const before = tree(dir);
  assert.equal((await u.put('archive.zip', await zip({ 'a.txt': 'same' }))).code, 409);
  assert.deepEqual(tree(dir), before);
});

for (const mode of ['clean', 'changed', 'unstable inode', 'left by failed copy', 'concurrent name']) {
  test(`third copy failure rolls back only owned paths: ${mode}`, async t => {
    const dir = at('rollback', mode);
    fs.mkdirSync(path.join(dir, 'photos/keep'), { recursive: true });
    const before = tree(dir);
    const u = await uploads(t, dir);
    const body = await zip({ 'new/deep/first.txt': 'first', 'keep/second.txt': 'second', 'keep/third.txt': 'third' });
    const first = path.join(dir, 'photos/new/deep/first.txt');
    const last = path.join(dir, 'photos/keep/third.txt');
    const copy = fs.promises.copyFile;
    const stat = fs.promises.lstat;
    let attempts = 0;
    t.mock.method(fs.promises, 'copyFile', async (src, dst, flags) => {
      assert.equal(flags, fs.constants.COPYFILE_EXCL);
      if (++attempts < 3) return copy(src, dst, flags);
      if (mode === 'changed') fs.writeFileSync(first, 'modified');
      if (mode === 'left by failed copy') fs.writeFileSync(dst, 'external');
      if (mode === 'concurrent name') {
        fs.writeFileSync(dst, 'external', { flag: 'wx' });
        return copy(src, dst, flags);
      }
      throw Object.assign(new Error(`disk error at ${dst}`), { code: 'ENOSPC' });
    });
    if (mode === 'unstable inode') {
      t.mock.method(fs.promises, 'lstat', async (p, ...args) => {
        const st = await stat(p, ...args);
        if (p === first && st.isFile() && typeof st.ino === 'bigint' && attempts === 3) st.ino++;
        return st;
      });
    }
    const ret = await u.put('photos.zip', body);
    assert.equal(ret.code, mode === 'concurrent name' ? 409 : 500, JSON.stringify(ret));
    assert.equal(attempts, 3);
    assert.ok(!JSON.stringify(ret.body).includes(vault));
    assert.match(ret.body.reason, mode === 'concurrent name' ? /path is taken/ : /not enough disk space/);
    if (mode === 'changed') {
      assert.match(ret.body.error, /Left in the vault: .*photos\/new\/deep\/first\.txt/);
      assert.equal(fs.readFileSync(first, 'utf8'), 'modified');
      assert.ok(!fs.existsSync(path.join(dir, 'photos/keep/second.txt')));
    } else if (mode === 'left by failed copy' || mode === 'concurrent name') {
      assert.equal(fs.readFileSync(last, 'utf8'), 'external');
      assert.deepEqual(tree(dir), { ...before, 'photos/keep/third.txt': Buffer.from('external').toString('hex') });
      if (mode === 'left by failed copy') assert.match(ret.body.error, /Left in the vault: .*photos\/keep\/third\.txt/);
    } else {
      assert.match(ret.body.error, /Nothing from the archive was saved\./);
      assert.deepEqual(tree(dir), before);
    }
  });
}

test('save_attachments gives full paths for the failed write and files left in the vault', async t => {
  const dir = at('left-paths');
  fs.mkdirSync(path.join(dir, 'photos'), { recursive: true });
  const a = await attachments(t, dir);
  const body = await zip({ 'first.txt': 'first', 'second.txt': 'second' });
  const first = path.join(dir, 'photos', 'first.txt');
  const second = path.join(dir, 'photos', 'second.txt');
  const copy = fs.promises.copyFile;
  t.mock.method(fs.promises, 'copyFile', async (src, dst, flags) => {
    if (dst !== second) return copy(src, dst, flags);
    fs.writeFileSync(first, 'changed');
    fs.writeFileSync(second, 'external', { flag: 'wx' });
    throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  });
  const result = await a.call([a.file('photos.zip', body)], { unpack: true });
  assert.equal(result.error, true);
  assert.equal(result.text, `Not unpacked: photos.zip - ${second}: not enough disk space. Left in the vault: ${second}, ${first}. It can be saved as it is without unpack.`);
  assert.equal(fs.readFileSync(first, 'utf8'), 'changed');
  assert.equal(fs.readFileSync(second, 'utf8'), 'external');
});

test('busy incoming files defer cleanup after success on both routes', async t => {
  const dir = at('busy-incoming');
  const a = await attachments(t, dir);
  const u = await uploads(t, dir);
  const body = await zip({ 'a.txt': 'alpha', 'b.txt': 'beta' });
  const attachmentLogs = [];
  const stderr = process.stderr.write;
  t.mock.method(process.stderr, 'write', function (chunk, ...args) {
    if (String(chunk).startsWith('everkeep: attachment:')) { attachmentLogs.push(String(chunk).trim()); return true; }
    return stderr.call(this, chunk, ...args);
  });
  const unlink = fs.promises.unlink;
  const busy = t.mock.method(fs.promises, 'unlink', async file => {
    if (path.dirname(file) === incoming) throw Object.assign(new Error(`busy: ${file}`), { code: 'EBUSY' });
    return unlink(file);
  });
  try {
    const saved = await a.call([a.file('attached.zip', body)], { unpack: true });
    assert.equal(saved.error, false, saved.text);
    assert.ok(saved.text.startsWith(`Unpacked: ${path.join(dir, 'attached')} - 2 files, 9 bytes`));
    assert.equal(fs.readdirSync(incoming).length, 3, 'two staged files and the attachment are still busy');
    assert.deepEqual(attachmentLogs, [`everkeep: attachment: ${HOST}, ${body.length} bytes, unpacked (2 files, temporary cleanup deferred)`]);

    const uploaded = await u.put('uploaded.zip', body);
    assert.deepEqual(uploaded, { code: 200, body: { ok: true, status: 'unpacked', path: 'busy-incoming/uploaded', files: 2, already: 0, left: 0, size: 9 } });
    assert.equal(fs.readdirSync(incoming).length, 6, 'two staged files and the upload are also still busy');
    assert.deepEqual(u.logs.filter(line => line.startsWith('everkeep: upload:')), [
      `everkeep: upload: ${body.length} bytes, unpacked (2 files, temporary cleanup deferred)`,
    ]);
    for (const name of ['attached', 'uploaded']) {
      assert.equal(fs.readFileSync(path.join(dir, name, 'a.txt'), 'utf8'), 'alpha');
      assert.equal(fs.readFileSync(path.join(dir, name, 'b.txt'), 'utf8'), 'beta');
    }
  } finally {
    busy.mock.restore();
    const files = fs.readdirSync(incoming);
    for (const file of files) fs.utimesSync(path.join(incoming, file), new Date(0), new Date(0));
    assert.equal(await A.sweep(incoming), files.length);
  }
});

test('vault and incoming space failures return 500 with a reason; a malformed ZIP returns 422', async t => {
  const dir = at('space');
  fs.mkdirSync(dir);
  const u = await uploads(t, dir);
  const a = await attachments(t, dir);
  const body = await zip({ 'big.txt': 'contents' });
  const statfs = fs.promises.statfs;
  let noSpace = dir;
  t.mock.method(fs.promises, 'statfs', (p, opts) => p === noSpace ? Promise.resolve({ bavail: 0n, bsize: 1n }) : statfs(p, opts));
  let ret = await u.put('photos.zip', body);
  assert.equal(ret.code, 500);
  assert.equal(ret.body.reason, 'not enough free space in the vault');
  noSpace = incoming;
  ret = await u.put('photos.zip', body);
  assert.equal(ret.code, 500);
  assert.match(ret.body.reason, /not enough free space for the declared size/);
  const result = await a.call([a.file('photos.zip', body)], { unpack: true });
  assert.equal(result.error, true);
  assert.match(result.text, /Not unpacked: photos\.zip - not enough free space for the declared size/);
  ret = await u.put('broken.zip', badZip);
  assert.equal(ret.code, 422);
  assert.match(ret.body.reason, /ZIP end record is missing/);
  assert.deepEqual(tree(dir), {});
});

for (const firstFails of [false, true]) {
  test(`process-wide archive queue holds the upload until the attachment has finished (${firstFails ? 'failure' : 'success'})`, async t => {
    const dir = at(firstFails ? 'queue-fail' : 'queue-ok');
    const u = await uploads(t, dir);
    const a = await attachments(t, dir);
    const second = await zip({ 'b.txt': 'b' });
    const first = firstFails ? badZip : await zip({ 'a.txt': 'a' });
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const queued = Promise.withResolvers();
    t.after(release.resolve);
    const store = S.storeArchive;
    t.mock.method(S, 'storeArchive', (...args) => { queued.resolve(); return store(...args); });
    const unpack = ZIP.unpack;
    const seen = [];
    t.mock.method(ZIP, 'unpack', async (...args) => {
      seen.push(args[0]);
      if (seen.length === 1) { entered.resolve(); await release.promise; }
      else {
        assert.ok(!fs.existsSync(seen[0]), 'the first download was discarded');
        assert.equal(fs.existsSync(path.join(dir, 'first/a.txt')), !firstFails, 'the first store has finished');
      }
      return unpack(...args);
    });
    const attachment = a.call([a.file('first.zip', first)], { unpack: true });
    await entered.promise;
    const upload = u.put('second.zip', second);
    await queued.promise;
    assert.equal(seen.length, 1);
    release.resolve();
    assert.equal((await attachment).error, firstFails);
    assert.equal((await upload).code, 200);
    assert.equal(seen.length, 2);
  });
}

test('only unpack=1 opts in and each archive, even already present, takes one of 20 slots', async t => {
  const u = await uploads(t, at('slots'));
  const body = await zip({ 'a.txt': 'abc', 'b.txt': 'bc' });
  const ops = [['original.zip', '', 'saved'], ['zero.zip', '?unpack=0', 'saved'], ['true.zip', '?unpack=true', 'saved']];
  for (const [name, query, status] of ops) {
    const ret = await u.put(name, body, query);
    assert.equal(ret.code, 200);
    assert.equal(ret.body.status, status);
    assert.equal(ret.body.note, undefined);
    assert.deepEqual(fs.readFileSync(at('slots', name)), body);
  }
  const other = await u.put('photo.jpg', Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
  assert.equal(other.code, 200);
  assert.equal(other.body.note, undefined);
  const fake = await u.put('plain.zip', Buffer.from('text'));
  assert.match(fake.body.note, /no ZIP signature/);
  for (let i = 0; i < 15; i++) {
    const ret = await u.put('photos.zip', body);
    assert.deepEqual(ret, { code: 200, body: { ok: true, status: 'unpacked', path: 'slots/photos', files: 2, already: i === 0 ? 0 : 2, left: 0, size: 5 } });
  }
  assert.equal((await u.put('extra.zip', body)).code, 403);
  assert.ok(!fs.existsSync(at('slots', 'extra')));
});

test('an archive in progress is saved after link expiry and after the client disconnects', async t => {
  const dir = at('expired-cut');
  const realNow = Date.now();
  let now = realNow;
  t.mock.method(Date, 'now', () => now);
  const u = await uploads(t, dir, { lifeMs: 10000 });
  const released = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const disconnected = Promise.withResolvers();
  const logged = Promise.withResolvers();
  t.after(released.resolve);
  const body = await zip({ 'sensitive.txt': 'done' });
  const unpack = ZIP.unpack;
  t.mock.method(ZIP, 'unpack', async (...args) => { entered.resolve(); await released.promise; return unpack(...args); });
  u.onLog(m => { if (m.includes('unpacked (1 file)')) logged.resolve(); });
  const req = http.request(`${u.url}/private.zip?unpack=1`, { method: 'PUT', headers: { 'Content-Length': body.length }, agent: false });
  req.on('error', () => {});
  req.on('close', disconnected.resolve);
  req.end(body);
  await entered.promise;
  now += 10001;
  assert.equal((await fetchOnce(u.url)).status, 404);
  req.destroy();
  await disconnected.promise;
  released.resolve();
  await logged.promise;
  assert.equal(fs.readFileSync(path.join(dir, 'private/sensitive.txt'), 'utf8'), 'done');
  assert.ok(u.logs.includes(`everkeep: upload: ${body.length} bytes, unpacked (1 file)`));
  const secret = new URL(u.url).pathname.split('/').pop();
  for (const line of u.logs) assert.doesNotMatch(line, new RegExp(`${secret}|private|sensitive|unpack=1|expired-cut`));
});

test('the page captures the checkbox when queuing and numbers an archive name on 409', async t => {
  const u = await uploads(t, at('page'));
  const html = await (await fetchOnce(u.url)).text();
  assert.match(html, /<input type="checkbox" id="unpack"> Unpack ZIP files/);
  const script = /<script nonce="[^"]+">([\s\S]*)<\/script>/.exec(html)[1];
  const elements = new Map();
  const element = () => ({ checked: false, children: [], append(...args) { this.children.push(...args); },
    remove() {}, addEventListener() {}, classList: { add() {}, remove() {} } });
  const document = { body: element(), createElement: element, getElementById(id) {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  } };
  const requests = [];
  class XMLHttpRequest {
    constructor() { this.upload = {}; requests.push(this); }
    open(method, url) { this.method = method; this.url = url; }
    send() {}
    respond(code, body) { this.status = code; this.responseText = JSON.stringify(body); this.onload(); }
  }
  const ctx = vm.createContext({ document, location: { pathname: new URL(u.url).pathname }, performance, setTimeout() {},
    window: { addEventListener() {} }, XMLHttpRequest });
  vm.runInContext(script, ctx);
  const target = req => req.url.split('/').pop();
  const list = document.getElementById('list');
  const status = i => list.children[i].children[2].textContent;
  ctx.add([{ name: 'ordinary.zip', size: 1 }]);
  assert.equal(status(0), '1 byte - sending');
  const checkbox = document.getElementById('unpack');
  checkbox.checked = true;
  ctx.add([{ name: '.zip', size: 2 }, { name: 'next.zip', size: 2 }]);
  checkbox.checked = false;
  assert.equal(target(requests[0]), 'ordinary.zip');
  requests[0].respond(200, { ok: true, status: 'saved', path: 'ordinary.zip' });
  assert.equal(target(requests[1]), '.zip?unpack=1');
  requests[1].upload.onload();
  assert.equal(status(1), 'unpacking');
  requests[1].respond(409, { ok: false, error: 'the path is taken' });
  assert.equal(decodeURIComponent(target(requests[2])), ' (2).zip?unpack=1');
  requests[2].respond(200, { ok: true, status: 'unpacked', path: 'files/(2)', files: 12, already: 2 });
  assert.equal(status(1), 'unpacked 12 files into (2) (2 already there)');
  assert.equal(target(requests[3]), 'next.zip?unpack=1');
  requests[3].respond(500, { ok: false, error: 'Left in the vault: files/next/first.txt.' });
  assert.match(status(2), /Left in the vault/);
  assert.equal(requests.length, 4, 'incomplete rollback does not try a different name');

  checkbox.checked = true;
  ctx.add([{ name: 'photo.jpg', size: 4 }, { name: 'fake.zip', size: 4 }, { name: 'single.zip', size: 100 }]);
  assert.equal(target(requests[4]), 'photo.jpg?unpack=1');
  requests[4].respond(200, { ok: true, status: 'saved', path: 'files/photo.jpg' });
  assert.equal(status(3), 'saved as photo.jpg');
  assert.equal(target(requests[5]), 'fake.zip?unpack=1');
  requests[5].respond(200, { ok: true, status: 'saved', path: 'files/fake.zip', note: 'saved as a file because it has no ZIP signature' });
  assert.equal(status(4), 'saved as fake.zip - saved as a file because it has no ZIP signature');
  assert.equal(target(requests[6]), 'single.zip?unpack=1');
  requests[6].respond(200, { ok: true, status: 'unpacked', path: 'files/single', files: 1, already: 0 });
  assert.equal(status(5), 'unpacked 1 file into single');
});

test('an attachment deadline cancels a queued archive and a write already underway finishes', async t => {
  const dir = at('deadline');
  const u = await uploads(t, dir);
  const body = await zip({ 'a.txt': 'a', 'b.txt': 'b' });
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(release.resolve);
  const unpack = ZIP.unpack;
  let unpacked = 0;
  t.mock.method(ZIP, 'unpack', async (...args) => {
    if (++unpacked === 1) { entered.resolve(); await release.promise; }
    return unpack(...args);
  });
  const active = u.put('active.zip', body);
  await entered.promise;
  const signal = new AbortController();
  const make = name => {
    const file = path.join(incoming, name);
    fs.writeFileSync(file, body);
    return { file };
  };
  const source = make('waiting');
  const waiting = S.storeArchive(r.resolveSafe(dir), 'waiting.zip', source, signal.signal);
  signal.abort();
  assert.equal((await waiting).reason, 'unpacking was aborted');
  assert.ok(!fs.existsSync(source.file));
  assert.equal(unpacked, 1);
  release.resolve();
  assert.equal((await active).code, 200);

  const afterCopy = new AbortController();
  const copy = fs.promises.copyFile;
  t.mock.method(fs.promises, 'copyFile', async (...args) => {
    await copy(...args);
    afterCopy.abort();
  });
  const completed = await S.storeArchive(r.resolveSafe(dir), 'complete.zip', make('writing'), afterCopy.signal);
  assert.equal(completed.ok, true, JSON.stringify(completed));
  assert.equal(completed.files, 2);
});
