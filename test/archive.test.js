'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { buffer } = require('node:stream/consumers');
const { crc32 } = require('node:zlib');
const { ZipFile } = require('yazl');
const { unpack, discard, isZip } = require('../src/archive');
const { HEAD_BYTES } = require('../src/attachments');
const { tmpDir } = require('./helpers');

const WIN = process.platform === 'win32';
const END = 0x06054b50;
const CENTRAL = 0x02014b50;
const hash = data => crypto.createHash('sha256').update(data).digest('hex');
const settleZip = async (zip, options = {}) => {
  const contents = buffer(zip.outputStream);
  zip.end(options);
  return contents;
};

async function archive(rows, options) {
  const zip = new ZipFile();
  for (const { name, contents = '', compress = false, mode } of rows) {
    if (name.endsWith('/') && mode === undefined && !contents.length) zip.addEmptyDirectory(name);
    else zip.addBuffer(Buffer.from(contents), name, { compress, mode });
  }
  return settleZip(zip, options);
}

function layout(bytes) {
  const end = bytes.length - 22;
  assert.equal(bytes.readUInt32LE(end), END);
  const count = bytes.readUInt16LE(end + 10);
  const start = bytes.readUInt32LE(end + 16);
  let at = start;
  const records = [];
  for (let i = 0; i < count; i++) {
    assert.equal(bytes.readUInt32LE(at), CENTRAL);
    const local = bytes.readUInt32LE(at + 42);
    const nameLength = bytes.readUInt16LE(at + 28);
    const extraLength = bytes.readUInt16LE(at + 30);
    const commentLength = bytes.readUInt16LE(at + 32);
    const data = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
    records.push({ at, local, data, nameLength, extraLength });
    at += 46 + nameLength + extraLength + commentLength;
  }
  return { end, start, records };
}

async function rawNames(rows) {
  const encoded = rows.map(r => Buffer.from(r.raw));
  const zip = await archive(rows.map((r, i) => ({ ...r, name: String.fromCharCode(97 + i % 26).repeat(encoded[i].length) })));
  const { records } = layout(zip);
  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    encoded[i].copy(zip, r.at + 46);
    encoded[i].copy(zip, r.local + 30);
    if (!rows[i].utf8) {
      zip.writeUInt16LE(zip.readUInt16LE(r.at + 8) & ~0x800, r.at + 8);
      zip.writeUInt16LE(zip.readUInt16LE(r.local + 6) & ~0x800, r.local + 6);
    }
  }
  return zip;
}

function withUnicodeName(zip, row, name, wrongChecksum = false) {
  const { end, records } = layout(zip);
  const { at, nameLength, extraLength } = records[row];
  const raw = zip.subarray(at + 46, at + 46 + nameLength);
  const nameBytes = Buffer.from(name);
  const extra = Buffer.alloc(9 + nameBytes.length);
  extra.writeUInt16LE(0x7075, 0);
  extra.writeUInt16LE(extra.length - 4, 2);
  extra[4] = 1;
  extra.writeUInt32LE(wrongChecksum ? (crc32(raw) + 1) >>> 0 : crc32(raw), 5);
  nameBytes.copy(extra, 9);
  const offset = at + 46 + nameLength + extraLength;
  const result = Buffer.concat([zip.subarray(0, offset), extra, zip.subarray(offset)]);
  result.writeUInt16LE(extraLength + extra.length, at + 30);
  result.writeUInt32LE(zip.readUInt32LE(end + 12) + extra.length, end + extra.length + 12);
  return result;
}

function fixture(bytes) {
  const dir = tmpDir('everkeep-archive-test-');
  const file = path.join(dir, 'input.zip');
  fs.writeFileSync(file, bytes);
  return { dir, file };
}

function checkClean({ dir }) {
  assert.deepEqual(fs.readdirSync(dir), ['input.zip']);
  if (process.platform === 'linux') {
    for (const fd of fs.readdirSync('/proc/self/fd')) {
      let target;
      try { target = fs.readlinkSync(`/proc/self/fd/${fd}`); } catch { continue; }
      assert.ok(!target.startsWith(dir + path.sep), target);
    }
  }
}

async function refused(bytes, reason, entry, options = {}) {
  const input = fixture(bytes);
  const result = await unpack(input.file, { dir: input.dir, ...options });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.match(result.reason, reason);
  assert.equal(result.entry, entry);
  assert.match(result.reason, /^[ -~]+$/);
  assert.ok(!result.reason.includes(input.dir));
  checkClean(input);
}

async function extracted(bytes, expected, options = {}) {
  const input = fixture(bytes);
  const result = await unpack(input.file, { dir: input.dir, ...options });
  assert.equal(result.ok, true, JSON.stringify(result));
  try {
    assert.deepEqual(result.files.map(file => file.path), Object.keys(expected));
    for (const file of result.files) {
      const contents = Buffer.from(expected[file.path]);
      assert.equal(path.dirname(file.file), input.dir);
      assert.match(path.basename(file.file), /^attachment-[a-f0-9]{32}$/);
      const st = fs.lstatSync(file.file);
      assert.ok(st.isFile());
      if (!WIN) assert.equal(st.mode & 0o777, 0o600);
      assert.equal(st.size, contents.length);
      assert.equal(file.size, contents.length);
      assert.deepEqual(await fsp.readFile(file.file), contents);
      assert.equal(file.sha256, hash(contents));
      assert.deepEqual(file.head, contents.subarray(0, HEAD_BYTES));
    }
    return result.left;
  } finally {
    await discard(result.files);
    await discard(result.files);
    checkClean(input);
  }
}

test('ZIP signatures, stored and deflated files, directory, empty file, and ZIP64', async () => {
  const rows = [
    { name: 'folder/' },
    { name: 'folder/stored.bin', contents: Buffer.from([1, 0, 3]) },
    { name: 'folder/sub/deflated.txt', contents: 'some text\n'.repeat(40), compress: true },
    { name: 'empty.txt', compress: true },
  ];
  const expected = Object.fromEntries(rows.slice(1).map(r => [r.name, r.contents ?? '']));
  for (const options of [{}, { forceZip64Format: true }]) {
    const bytes = await archive(rows, options);
    assert.equal(isZip(bytes.subarray(0, 64)), true);
    await extracted(bytes, expected);
  }
  assert.equal(isZip(await archive([])), true);
  assert.equal(isZip(Buffer.from('PK')), false);
  assert.equal(isZip(Buffer.from('PK\u0007\u0008')), false);
});

test('unpacks the ZIP returned by create_download_link', async t => {
  const D = require('../src/downloads');
  const S = require('../src/server');
  const H = require('../src/http');
  const vault = tmpDir('everkeep-archive-download-');
  const nested = path.join(vault, 'files', 'sub');
  fs.mkdirSync(nested, { recursive: true });
  fs.writeFileSync(path.join(nested, 'пример.txt'), 'original');
  const downloads = D.createDownloads();
  const token = crypto.randomBytes(32).toString('hex');
  S.init(vault, { downloads });
  const { server } = await H.startHttp({ port: 0, token, downloads, log() {} });
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const mcp = await fetch(origin + '/mcp', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'create_download_link', arguments: { paths: [path.join(vault, 'files')] } } }),
  });
  assert.equal(mcp.status, 200);
  const { result } = await mcp.json();
  assert.equal(result.isError, undefined, result.content[0].text);
  const download = /http:\/\/[^\s]+\/download\/[a-f0-9]{64}/.exec(result.content[0].text)[0];
  const response = await fetch(download + '/all.zip');
  assert.equal(response.status, 200);
  const contents = Buffer.from(await response.arrayBuffer());
  assert.equal(contents.length, Number(response.headers.get('content-length')));
  await extracted(contents, { 'files/sub/пример.txt': 'original' });
});

test('DOS, unflagged and flagged UTF-8, Info-ZIP names, separators and NFC', async () => {
  const cp866 = Buffer.from([0xaf, 0xe0, 0xa8, 0xac, 0xa5, 0xe0, 46, 116, 120, 116]);
  await extracted(await rawNames([{ raw: cp866, contents: 'example' }]), { 'пример.txt': 'example' }, { charset: 'windows-1251' });
  const cp437 = Buffer.from([0x82, 46, 116, 120, 116]);
  await extracted(await rawNames([{ raw: cp437, contents: 'accent' }]), { 'é.txt': 'accent' }, { charset: 'windows-1252' });
  const mixed = await rawNames([
    { raw: 'флаг.txt', utf8: true, contents: 'flagged' },
    { raw: 'флаг выключен.txt', contents: 'unflagged' },
    { raw: './folder\\//и\u0306.txt', contents: 'normalized' },
    { raw: 'raw-one.txt', contents: 'unicode extra' },
    { raw: 'raw-two.txt', contents: 'field ignored' },
  ]);
  const withNames = withUnicodeName(withUnicodeName(mixed, 3, 'Unicode/имя.txt'), 4, 'wrong.txt', true);
  await extracted(withNames, {
    'флаг.txt': 'flagged', 'флаг выключен.txt': 'unflagged', 'folder/й.txt': 'normalized',
    'Unicode/имя.txt': 'unicode extra', 'raw-two.txt': 'field ignored',
  });
});

test('rejects invalid names on every platform and enforces the Windows-only names there', async () => {
  for (const [raw, reason] of [
    ['../other.txt', /parent path segment/],
    ['up\\..\\child.txt', /parent path segment/],
    ['folder/../', /parent path segment/],
    ['/rooted.txt', /absolute path or drive letter/],
    ['./C:note.txt', /absolute path or drive letter/],
    ['\\\\folder\\item.txt', /absolute path or drive letter/],
    ['.', /empty name/],
    ['/', /absolute path or drive letter/],
    ['bad\nname', /control character in name/],
    ['я'.repeat(128), /longer than 255 bytes/],
    ['folder/.VAULT-POLICY/file.txt', /policy marker in path/],
  ]) {
    await refused(await rawNames([{ raw }]), reason, raw.replace(/\n/g, '\\u000a'));
  }
  await refused(withUnicodeName(await archive([{ name: 'ordinary.txt' }]), 0, 'folder/../outside.txt'),
    /parent path segment/, 'folder/../outside.txt');
  for (const [raw, reason] of [
    ['folder/file:tag.txt', /a colon names an alternate data stream/],
    ['folder/trailing.', /Windows drops a trailing space or period/],
    ['folder/NUL.txt', /a reserved device name/],
    ['folder/who?.txt', /character is not allowed in a Windows name/],
  ]) {
    const bytes = await rawNames([{ raw, contents: 'original' }]);
    if (WIN) await refused(bytes, reason, raw);
    else await extracted(bytes, { [raw]: 'original' });
  }
});

test('rejects special file types, folder data, encryption and unsupported compression', async () => {
  await refused(await archive([{ name: 'symlink', contents: 'target', mode: 0o120777 }]), /unsupported file type/, 'symlink');
  await refused(await archive([{ name: 'pipe', mode: 0o010600 }]), /unsupported file type/, 'pipe');
  await refused(await rawNames([{ raw: 'folder/', contents: 'not empty' }]), /folder has file data/, 'folder/');
  for (const flag of [1, 0x40]) {
    const bytes = await archive([{ name: 'encrypted.txt', contents: 'test', compress: true }]);
    const [r] = layout(bytes).records;
    bytes.writeUInt16LE(bytes.readUInt16LE(r.at + 8) | flag, r.at + 8);
    bytes.writeUInt16LE(bytes.readUInt16LE(r.local + 6) | flag, r.local + 6);
    await refused(bytes, /encrypt/, 'encrypted.txt');
  }
  const bytes = await archive([{ name: 'method.txt', contents: 'test' }]);
  const [r] = layout(bytes).records;
  bytes.writeUInt16LE(12, r.at + 10);
  bytes.writeUInt16LE(12, r.local + 8);
  await refused(bytes, /unsupported compression method 12/, 'method.txt');
});

test('only known special Unix and macOS modes affect file eligibility', async () => {
  const garbage = await archive([{ name: 'd/' }, { name: 'd/a.txt', contents: 'file' }]);
  const [directory] = layout(garbage).records;
  garbage[directory.at + 5] = 3;
  garbage.writeUInt16LE(0o177777, directory.at + 40);
  await extracted(garbage, { 'd/a.txt': 'file' });

  const bytes = await archive([{ name: 'link.txt', contents: 'plain data', mode: 0o120777 }]);
  const [file] = layout(bytes).records;
  bytes[file.at + 5] = 0;
  await extracted(bytes, { 'link.txt': 'plain data' });
  for (const host of [3, 19]) {
    bytes[file.at + 5] = host;
    await refused(bytes, /unsupported file type/, 'link.txt');
  }
});

test('case-insensitive, NFC and file-versus-folder collisions', async () => {
  for (const [names, reason] of [
    [['a.txt', 'A.txt'], /duplicate name/],
    [['й.txt', 'и\u0306.txt'], /duplicate name/],
    [['./same//item.txt', 'same/item.txt'], /duplicate name/],
    [['folder.txt', 'FOLDER.txt/nested'], /file and folder names conflict/],
    [['one/two', 'ONE'], /file and folder names conflict/],
    [['dir/', 'DIR'], /file and folder names conflict/],
  ]) {
    await refused(await rawNames(names.map(raw => ({ raw }))), reason, names[1]);
  }
});

test('repeated folder entries are accepted with the same or different casing', async () => {
  const bytes = await archive([{ name: 'd/' }, { name: 'd/' }, { name: 'D/' }, { name: 'd/a.txt', contents: 'file' }]);
  assert.equal(await extracted(bytes, { 'd/a.txt': 'file' }), 0);
});

test('a root folder entry is ignored and still counts against the entry limit', async () => {
  const bytes = await rawNames([{ raw: './' }, { raw: './a.txt', contents: 'file' }]);
  assert.equal(await extracted(bytes, { 'a.txt': 'file' }, { limits: { maxEntries: 2 } }), 0);
  await refused(bytes, /more than 1 entries/, './a.txt', { limits: { maxEntries: 1 } });
});

test('counts skipped metadata, leaves its data unread, and checks its headers', async () => {
  const bytes = await archive([
    { name: '__MACOSX/' },
    { name: '__MACOSX/metadata', contents: 'skipped'.repeat(100) },
    { name: 'folder/.DS_Store', contents: 'bad contents' },
    { name: 'folder/keep', contents: 'kept' },
  ]);
  const { records } = layout(bytes);
  bytes[records[2].data] ^= 0x20;
  assert.equal(await extracted(bytes, { 'folder/keep': 'kept' },
    { limits: { maxFiles: 1, maxBytes: 4, maxEntries: 4 } }), 2);
  await refused(bytes, /more than 3 entries/, 'folder/keep', { limits: { maxEntries: 3 } });
  await refused(await archive([{ name: '__MACOSX/ignored' }, { name: '.DS_Store' }]), /no files to unpack/, null);
  await refused(await archive([{ name: 'empty/' }]), /no files to unpack/, null);
  await refused(await rawNames([{ raw: '__MACOSX/../hidden' }, { raw: 'keep' }]), /parent path segment/, '__MACOSX/../hidden');
  bytes[records[2].local] ^= 0x01;
  await refused(bytes, /invalid local file header signature/, 'folder/.DS_Store');
});

test('exact file, entry and byte limits, and bounded size checks on deflated data', async () => {
  const bytes = await archive([
    { name: 'folder/' }, { name: 'folder/a', contents: 'abc' }, { name: 'b', contents: 'de' },
  ]);
  await extracted(bytes, { 'folder/a': 'abc', b: 'de' }, { limits: { maxFiles: 2, maxEntries: 3, maxBytes: 5 } });
  await refused(bytes, /more than 1 files/, 'b', { limits: { maxFiles: 1 } });
  await refused(bytes, /more than 2 entries/, 'b', { limits: { maxEntries: 2 } });
  await refused(bytes, /declared size exceeds 4 bytes/, 'b', { limits: { maxBytes: 4 } });
  const compressed = await archive([{ name: 'bounded.txt', contents: 'a'.repeat(4096), compress: true }]);
  await refused(compressed, /declared size exceeds 64 bytes/, 'bounded.txt', { limits: { maxBytes: 64 } });
  const [r] = layout(compressed).records;
  compressed.writeUInt32LE(32, r.at + 24);
  await refused(compressed, /unpacked entry size does not match/, 'bounded.txt', { limits: { maxBytes: 64 } });
});

test('path segment and raw name budgets at and over their limits', async () => {
  const maxDepth = Array(99).fill('a').concat('leaf').join('/');
  await extracted(await archive([{ name: maxDepth }]), { [maxDepth]: '' });
  const deep = 'a/' + maxDepth;
  await refused(await archive([{ name: deep }]), /more than 100 path segments/, deep);
  function longNames(size) {
    const n = 170;
    return Array.from({ length: n }, (_, i) => {
      const length = Math.floor(size / n) + (i < size % n ? 1 : 0);
      const parts = [String(i).padStart(3, '0')];
      let left = length - parts[0].length;
      while (left > 256) { parts.push('a'.repeat(255)); left -= 256; }
      parts.push('b'.repeat(left - 1));
      return { name: parts.join('/') };
    });
  }
  const atLimit = longNames(4 * 1024 ** 2);
  await extracted(await archive(atLimit), Object.fromEntries(atLimit.map(r => [r.name, ''])));
  const over = longNames(4 * 1024 ** 2 + 1);
  await refused(await archive(over), /more than 4 MiB of ZIP names/, over.at(-1).name);
});

test('preflight carries the offending entry and opens no temporary file for a bad last header', async t => {
  const zip = await archive([{ name: 'first.txt', contents: 'first' }, { name: 'last.txt', contents: 'last' }]);
  const make = f => {
    const bytes = Buffer.from(zip);
    f(bytes, layout(bytes).records);
    return bytes;
  };
  const open = fsp.open;
  let created = 0;
  t.mock.method(fsp, 'open', (p, flags, ...rest) => {
    if (flags === 'wx') created++;
    return open(p, flags, ...rest);
  });
  await refused(make((b, [, r]) => { b[r.local] ^= 0x01; }), /invalid local file header signature/, 'last.txt');
  await refused(make((b, [, r]) => { b[r.local + 30] ^= 0x01; }), /local header disagrees/, 'last.txt');
  await refused(make((b, [, r]) => { b.writeUInt16LE(8, r.local + 8); }), /local header disagrees/, 'last.txt');
  await refused(make((b, [, r]) => { b.writeUInt16LE(b.readUInt16LE(r.local + 6) | 1, r.local + 6); }),
    /local header disagrees/, 'last.txt');
  await refused(make((b, [, r]) => {
    b.writeUInt32LE(50, r.at + 20);
    b.writeUInt32LE(50, r.at + 24);
  }), /file data extends into or past the central directory/, 'last.txt');
  await refused(make((b, [, r]) => b.writeUInt32LE(layout(b).start, r.at + 42)),
    /local header is outside the file data area/, 'last.txt');
  await refused(make((b, [a, r]) => {
    const size = r.local - a.data + 1;
    b.writeUInt32LE(size, a.at + 20);
    b.writeUInt32LE(size, a.at + 24);
  }), /ZIP entries overlap/, 'last.txt');
  await refused(make((b, [, r]) => { b.writeUInt32LE(17, r.at + 24); }),
    /compressed\/uncompressed size mismatch/, 'last.txt');
  assert.equal(created, 0);

  const localFields = make((b, [, r]) => {
    b.writeUInt32LE(0, r.local + 14);
    b.writeUInt32LE(0, r.local + 18);
    b.writeUInt32LE(123, r.local + 22);
  });
  await extracted(localFields, { 'first.txt': 'first', 'last.txt': 'last' });
});

test('rejects bad CRC, truncated records, extra central entries and multi-disk headers', async () => {
  const zip = await archive([{ name: 'a.txt', contents: 'alpha' }, { name: 'b.txt', contents: 'bravo' }]);
  const { end, start, records: [a, b] } = layout(zip);
  const crc = Buffer.from(zip);
  crc[b.data] ^= 1;
  await refused(crc, /CRC-32 does not match/, 'b.txt');
  const central = Buffer.from(zip);
  central[b.at] ^= 1;
  await refused(central, /invalid ZIP central directory header/, null);
  for (const cut of [zip.length - 1, end, start, a.data]) {
    await refused(zip.subarray(0, cut), /ZIP end record is missing|invalid ZIP end record/, null);
  }
  await refused(Buffer.from('ordinary file'), /^not a ZIP$/, null);
  const hidden = Buffer.from(zip);
  hidden.writeUInt16LE(1, end + 8);
  hidden.writeUInt16LE(1, end + 10);
  await refused(hidden, /extra entries after the declared ZIP entry count/, null);
  for (const offset of [end + 4, end + 6, b.at + 34]) {
    const split = Buffer.from(zip);
    split.writeUInt16LE(1, offset);
    await refused(split, /multi-disk ZIP is not supported/, offset === b.at + 34 ? 'b.txt' : null);
  }
  const zip64 = await archive([{ name: 'a.txt', contents: 'alpha' }], { forceZip64Format: true });
  const locator = zip64.length - 42;
  assert.equal(zip64.readUInt32LE(locator), 0x07064b50);
  const split64 = Buffer.from(zip64);
  split64.writeUInt32LE(2, locator + 16);
  await refused(split64, /multi-disk ZIP is not supported/, null);
  const invalid64 = Buffer.from(zip64);
  invalid64.writeBigUInt64LE(0xffffffffffffffffn, locator + 8);
  await refused(invalid64, /ZIP64 field is too large/, null);
});

test('free-space check, ENOSPC after an earlier file, and statfs unavailable', async t => {
  const bytes = await archive([{ name: 'one.txt', contents: 'one' }, { name: 'two.txt', contents: 'two' }]);
  const check = t.mock.method(fsp, 'statfs', async () => ({ avail: 0n, bavail: 0n, bsize: 4096n }));
  await refused(bytes, /not enough free space for the declared size/, null);
  check.mock.mockImplementation(async () => { throw Object.assign(new Error('unavailable'), { code: 'ENOSYS' }); });
  await extracted(bytes, { 'one.txt': 'one', 'two.txt': 'two' });
  const open = fsp.open;
  let writes = 0;
  t.mock.method(fsp, 'open', async (...args) => {
    const handle = await open(...args);
    if (args[1] === 'wx' && ++writes === 2) {
      handle.write = async () => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); };
    }
    return handle;
  });
  await refused(bytes, /^not enough disk space$/, 'two.txt');
  assert.equal(writes, 2);
});

test('abort before opening the ZIP and while an entry is being written', async t => {
  const bytes = await archive([{ name: 'one.txt', contents: 'one' },
    { name: 'two.txt', contents: Buffer.alloc(512 * 1024, 33), compress: true }]);
  const before = new AbortController();
  before.abort();
  await refused(bytes, /^unpacking was aborted$/, null, { signal: before.signal });
  const during = new AbortController();
  const open = fsp.open;
  let writes = 0;
  t.mock.method(fsp, 'open', async (...args) => {
    const handle = await open(...args);
    if (args[1] === 'wx' && ++writes === 2) {
      const original = handle.write.bind(handle);
      handle.write = async (...params) => {
        const answer = await original(...params);
        during.abort();
        return answer;
      };
    }
    return handle;
  });
  await refused(bytes, /^unpacking was aborted$/, null, { signal: during.signal });
  assert.equal(writes, 2);
});

test('seeded ZIP byte mutations always return a result and release their files', { timeout: 30000 }, async t => {
  const original = await archive([
    { name: 'folder/' },
    { name: 'folder/one.txt', contents: 'one' },
    { name: 'folder/two.txt', contents: 'two\n'.repeat(30), compress: true },
  ]);
  const seed = 0x8e24b701;
  t.diagnostic(`ZIP mutation seed: 0x${seed.toString(16)}`);
  let state = seed;
  function random() {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  }
  const input = fixture(original);
  for (let i = 0; i < 250; i++) {
    const changed = Buffer.from(original);
    const count = 1 + random() % 3;
    for (let j = 0; j < count; j++) changed[random() % changed.length] ^= 1 + random() % 255;
    fs.writeFileSync(input.file, changed);
    const result = await unpack(input.file, { dir: input.dir });
    if (result.ok) await discard(result.files);
    else {
      assert.equal(result.ok, false, `mutation ${i}`);
      assert.match(result.reason, /^[ -~]+$/, `mutation ${i}`);
      assert.ok(!result.reason.includes(input.dir));
    }
    checkClean(input);
  }
});

test('large entry is written and verified in bounded chunks', async () => {
  const dir = tmpDir('everkeep-archive-stream-');
  const source = path.join(dir, 'source.bin');
  const file = path.join(dir, 'input.zip');
  const incoming = path.join(dir, 'incoming');
  fs.mkdirSync(incoming);
  const chunk = crypto.randomBytes(1024 * 1024);
  const sourceFd = fs.openSync(source, 'wx');
  const digest = crypto.createHash('sha256');
  try {
    for (let n = 0; n < 16; n++) {
      fs.writeSync(sourceFd, chunk);
      digest.update(chunk);
    }
  } finally { fs.closeSync(sourceFd); }
  const zip = new ZipFile();
  const written = require('node:stream/promises').pipeline(zip.outputStream, fs.createWriteStream(file));
  zip.addFile(source, 'data.bin', { compress: false });
  zip.end();
  await written;
  const result = await unpack(file, { dir: incoming });
  assert.equal(result.ok, true, JSON.stringify(result));
  try {
    assert.equal(result.files[0].size, 16 * 1024 * 1024);
    assert.deepEqual(result.files[0].head, chunk.subarray(0, HEAD_BYTES));
    assert.equal(result.files[0].sha256, digest.digest('hex'));
  } finally { await discard(result.files); }
  assert.deepEqual(fs.readdirSync(incoming), []);
});
