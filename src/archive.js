'use strict';
/**
 * Validate a ZIP before staging its files under random names in the incoming
 * directory. Entries are streamed and verified in order. A refusal discards
 * the staged files, and the archive stays with its caller.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');
const { crc32 } = require('node:zlib');
const yauzl = require('yauzl');
const { HEAD_BYTES, TEMP_PREFIX } = require('./attachments');
const { POLICY_FILE } = require('./policy');
const { foldCase, sameName, windowsNameProblem } = require('./safepath');

const DEFAULT_LIMITS = { maxFiles: 2000, maxBytes: 1024 ** 3, maxEntries: 20000 };
const MAX_NAME_BYTES = 4 * 1024 ** 2;
const MAX_SEGMENTS = 100;
const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;
const END = 0x06054b50;
const ZIP64_END = 0x06064b50;
const ZIP64_LOCATOR = 0x07064b50;
const MAX_U32 = 0xffffffff;
const MAX_U16 = 0xffff;
const ENCRYPTION = 0x41;
const SPECIAL_UNIX_TYPES = new Set([0o120000, 0o010000, 0o020000, 0o060000, 0o140000]);
const CYRILLIC = new Set(['windows-1251', 'koi8-r', 'koi8-u', 'iso-8859-5', 'ibm866', 'x-mac-cyrillic']);
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const CP866 = new TextDecoder('ibm866');
const openFd = promisify(fs.open);
const closeFd = promisify(fs.close);
const statFd = promisify(fs.fstat);
const readFd = promisify(fs.read);

class Refusal extends Error {
  constructor(reason, entry = null, io = false) {
    super(reason);
    this.entry = entry;
    this.io = io;
  }

  result() {
    return { ok: false, entry: this.entry, reason: this.message, ...(this.io && { io: true }) };
  }
}

function isZip(head) {
  return Buffer.isBuffer(head) && head.length >= 4 &&
    (head.readUInt32LE(0) === LOCAL || head.readUInt32LE(0) === END);
}

function abortIfNeeded(signal) {
  if (signal?.aborted) throw new Refusal('unpacking was aborted');
}

function diskReason(err, action, entry = null) {
  const code = /^[A-Z][A-Z_0-9]{0,40}$/.test(err?.code) ? ` (${err.code})` : '';
  return new Refusal(err?.code === 'ENOSPC' ? 'not enough disk space' : `could not ${action}${code}`, entry, true);
}

function zipReason(err, entry = null) {
  if (err instanceof Refusal) return err.entry === null && entry !== null ? new Refusal(err.message, entry, err.io) : err;
  if (err?.code === 'ABORT_ERR') return new Refusal('unpacking was aborted');
  if (err?.syscall || err?.path) return diskReason(err, 'read ZIP', entry);
  const detail = String(err?.message || '').replace(/[^\x20-\x7e]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 130);
  return new Refusal(detail ? `invalid ZIP: ${detail}` : 'invalid ZIP', entry);
}

async function readAt(fd, length, at) {
  const buffer = Buffer.allocUnsafe(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await readFd(fd, buffer, filled, length - filled, at + filled);
    if (!bytesRead) throw new Refusal('truncated ZIP');
    filled += bytesRead;
  }
  return buffer;
}

function safe64(buffer, at) {
  if (at + 8 > buffer.length) throw new Refusal('truncated ZIP64 field');
  const value = Number(buffer.readBigUInt64LE(at));
  if (!Number.isSafeInteger(value)) throw new Refusal('ZIP64 field is too large');
  return value;
}

function singleDisk(ok, entry = null) {
  if (!ok) throw new Refusal('multi-disk ZIP is not supported', entry);
}

// Inspect the same end record as yauzl, including the disk fields it skips.
async function endRecord(fd, size) {
  const tailLength = Math.min(size, MAX_U16 + 22 + 20);
  const tailStart = size - tailLength;
  const tail = await readAt(fd, tailLength, tailStart);
  for (let at = tail.length - 22; at >= 0; at--) {
    if (tail.readUInt32LE(at) !== END) continue;
    if (at + 22 + tail.readUInt16LE(at + 20) !== tail.length) throw new Refusal('invalid ZIP end record');
    const disk = tail.readUInt16LE(at + 4);
    const centralDisk = tail.readUInt16LE(at + 6);
    const onDisk = tail.readUInt16LE(at + 8);
    const count = tail.readUInt16LE(at + 10);
    let record = {
      count, length: tail.readUInt32LE(at + 12), start: tail.readUInt32LE(at + 16), end: at + tailStart,
    };
    const locator = at - 20;
    if (locator >= 0 && tail.readUInt32LE(locator) === ZIP64_LOCATOR) {
      singleDisk((disk === 0 || disk === MAX_U16) && (centralDisk === 0 || centralDisk === MAX_U16) &&
        (onDisk === count || onDisk === MAX_U16 || count === MAX_U16) &&
        tail.readUInt32LE(locator + 4) === 0 && tail.readUInt32LE(locator + 16) === 1);
      const start = safe64(tail, locator + 8);
      if (start > tailStart + locator - 56) throw new Refusal('invalid ZIP64 end record location');
      const extended = await readAt(fd, 56, start);
      if (extended.readUInt32LE(0) !== ZIP64_END) throw new Refusal('invalid ZIP64 end record');
      const length = safe64(extended, 4);
      if (length < 44 || length !== tailStart + locator - start - 12) throw new Refusal('invalid ZIP64 end record size');
      const entries = safe64(extended, 32);
      singleDisk(extended.readUInt32LE(16) === 0 && extended.readUInt32LE(20) === 0 && safe64(extended, 24) === entries);
      record = { count: entries, length: safe64(extended, 40), start: safe64(extended, 48), end: start };
    } else {
      singleDisk(disk === 0 && centralDisk === 0 && onDisk === count);
    }
    if (record.start > record.end || record.length > record.end - record.start) throw new Refusal('invalid ZIP central directory bounds');
    return record;
  }
  throw new Refusal('ZIP end record is missing');
}

function asUtf8(bytes) {
  try { return UTF8.decode(bytes); } catch { return null; }
}

function decodeName(raw, fields, charset) {
  const checksum = crc32(raw);
  for (const { id, data } of fields) {
    if (id !== 0x7075 || data.length < 6 || data[0] !== 1 || data.readUInt32LE(1) !== checksum) continue;
    const unicode = asUtf8(data.subarray(5));
    if (unicode !== null) return { text: unicode, extraBytes: data.length - 5 };
  }
  const utf8 = asUtf8(raw);
  if (utf8 !== null) return { text: utf8, extraBytes: 0 };
  const text = CYRILLIC.has(charset) ? CP866.decode(raw) : yauzl.getFileNameLowLevel(0, raw, [], true);
  return { text, extraBytes: 0 };
}

function entryLabel(name) {
  return name.replace(/[\x00-\x1f\x7f-\x9f]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function normalizeName(text, entry) {
  const name = text.replace(/\\/g, '/').normalize('NFC');
  const pieces = name.split('/').filter(piece => piece && piece !== '.');
  if (name.startsWith('/') || /^[a-z]:/i.test(pieces[0] || '')) throw new Refusal('absolute path or drive letter', entry);
  if (pieces.length > MAX_SEGMENTS) throw new Refusal(`more than ${MAX_SEGMENTS} path segments`, entry);
  for (const piece of pieces) {
    if (piece === '..') throw new Refusal('parent path segment', entry);
    if (/[\x00-\x1f\x7f-\x9f]/.test(piece)) throw new Refusal('control character in name', entry);
    if (Buffer.byteLength(piece) > 255) throw new Refusal('path segment is longer than 255 bytes', entry);
    if (sameName(piece, POLICY_FILE)) throw new Refusal('policy marker in path', entry);
    if (process.platform === 'win32') {
      const problem = windowsNameProblem(piece);
      if (problem) throw new Refusal(problem, entry);
      if (/[<>"|?*]/.test(piece)) throw new Refusal('character is not allowed in a Windows name', entry);
    }
  }
  return { pieces, trailingSlash: name.endsWith('/') };
}

function claimName(tree, pieces, folder, entry) {
  let node = tree;
  for (const piece of pieces) {
    if (node.kind === 'file') throw new Refusal('file and folder names conflict', entry);
    node.children ??= new Map();
    const key = foldCase(piece);
    if (!node.children.has(key)) node.children.set(key, {});
    node = node.children.get(key);
  }
  const kind = folder ? 'folder' : 'file';
  if ((node.kind && node.kind !== kind) || (!folder && node.children)) throw new Refusal('file and folder names conflict', entry);
  if (node.kind && !folder) throw new Refusal('duplicate name', entry);
  node.kind = kind;
}

async function centralFields(fd, at, fixed) {
  const nameLength = fixed.readUInt16LE(28);
  const fieldsLength = fixed.readUInt16LE(30);
  const bytes = await readAt(fd, nameLength + fieldsLength, at + 46);
  return { raw: bytes.subarray(0, nameLength), extra: bytes.subarray(nameLength) };
}

async function recoverName(fd, at, fixed, charset) {
  try {
    const { raw, extra } = await centralFields(fd, at, fixed);
    let fields;
    try { fields = yauzl.parseExtraFields(extra); } catch { fields = []; }
    return entryLabel(decodeName(raw, fields, charset).text);
  } catch {
    return null;
  }
}

// yauzl converts ZIP64 numbers in its callbacks. Check the range beforehand.
async function checkCentral64(fd, at, fixed, charset) {
  const disk = fixed.readUInt16LE(34);
  const sentinel = [24, 20, 42].filter(offset => fixed.readUInt32LE(offset) === MAX_U32);
  if (disk === 0 && !sentinel.length) return;
  let label = null;
  try {
    const { raw, extra } = await centralFields(fd, at, fixed);
    const fields = yauzl.parseExtraFields(extra);
    label = entryLabel(decodeName(raw, fields, charset).text);
    if (disk !== 0 && disk !== MAX_U16) singleDisk(false, label);
    const zip64 = fields.find(f => f.id === 1)?.data;
    if (!zip64) throw new Refusal('missing ZIP64 entry fields', label);
    for (let i = 0; i < sentinel.length; i++) safe64(zip64, i * 8);
    if (disk === MAX_U16) {
      const offset = sentinel.length * 8;
      if (zip64.length < offset + 4) throw new Refusal('truncated ZIP64 disk field', label);
      singleDisk(zip64.readUInt32LE(offset) === 0, label);
    }
  } catch (e) {
    throw zipReason(e, label ?? await recoverName(fd, at, fixed, charset));
  }
}

async function localSpan(zip, header, centralStart, entry) {
  const start = header.relativeOffsetOfLocalHeader;
  if (start > centralStart - 30) throw new Refusal('local header is outside the file data area', entry);
  let local;
  try { local = await zip.readLocalFileHeaderPromise(header); } catch (e) { throw zipReason(e, entry); }
  if (!local.fileName.equals(header.fileNameRaw) ||
      (local.generalPurposeBitFlag & ENCRYPTION) !== (header.generalPurposeBitFlag & ENCRYPTION) ||
      local.compressionMethod !== header.compressionMethod) throw new Refusal('local header disagrees with central directory', entry);
  if (local.fileDataStart > centralStart || header.compressedSize > centralStart - local.fileDataStart)
    throw new Refusal('file data extends into or past the central directory', entry);
  return { start, dataStart: local.fileDataStart, end: local.fileDataStart + header.compressedSize, entry };
}

async function preflight(fd, zip, end, charset, signal, limits) {
  const plan = [];
  const spans = [];
  const tree = {};
  let left = 0;
  let declared = 0;
  let names = 0;
  const iterator = zip.eachEntry();
  try {
    for (let i = 0; i < end.count; i++) {
      abortIfNeeded(signal);
      const at = zip.readEntryCursor;
      if (at > end.start + end.length - 46) throw new Refusal('truncated ZIP central directory');
      const fixed = await readAt(fd, 46, at);
      if (fixed.readUInt32LE(0) !== CENTRAL) throw new Refusal('invalid ZIP central directory header');
      if (i === limits.maxEntries)
        throw new Refusal(`more than ${limits.maxEntries} entries`, await recoverName(fd, at, fixed, charset));
      const rawLength = fixed.readUInt16LE(28);
      names += rawLength;
      if (names > MAX_NAME_BYTES) throw new Refusal('more than 4 MiB of ZIP names', await recoverName(fd, at, fixed, charset));
      await checkCentral64(fd, at, fixed, charset);
      let header;
      try { ({ value: header } = await iterator.next()); }
      catch (e) { throw zipReason(e, await recoverName(fd, at, fixed, charset)); }
      abortIfNeeded(signal);
      const { text, extraBytes } = decodeName(header.fileNameRaw, header.extraFields, charset);
      const entry = entryLabel(text);
      names += extraBytes;
      if (names > MAX_NAME_BYTES) throw new Refusal('more than 4 MiB of ZIP names', entry);
      if (zip.readEntryCursor > end.start + end.length) throw new Refusal('ZIP entry extends past the central directory', entry);
      const { pieces, trailingSlash } = normalizeName(text, entry);
      const host = header.versionMadeBy >>> 8;
      const type = host === 3 || host === 19 ? (header.externalFileAttributes >>> 16) & 0o170000 : 0;
      if (SPECIAL_UNIX_TYPES.has(type)) throw new Refusal('unsupported file type', entry);
      const folder = trailingSlash || type === 0o040000 || Boolean(header.externalFileAttributes & 0x10);
      if (!pieces.length && (!folder || !text)) throw new Refusal('empty name', entry);
      if (folder && header.uncompressedSize !== 0) throw new Refusal('folder has file data', entry);
      if (header.generalPurposeBitFlag & ENCRYPTION) throw new Refusal('encrypted ZIP entry', entry);
      if (header.compressionMethod !== 0 && header.compressionMethod !== 8)
        throw new Refusal(`unsupported compression method ${header.compressionMethod}`, entry);
      if (pieces.length) claimName(tree, pieces, folder, entry);
      const span = await localSpan(zip, header, end.start, entry);
      spans.push(span);
      if (folder) continue;
      if (pieces[0] === '__MACOSX' || pieces.at(-1) === '.DS_Store') {
        left++;
        continue;
      }
      if (plan.length === limits.maxFiles) throw new Refusal(`more than ${limits.maxFiles} files`, entry);
      if (header.uncompressedSize > limits.maxBytes - declared)
        throw new Refusal(`declared size exceeds ${limits.maxBytes} bytes`, entry);
      declared += header.uncompressedSize;
      plan.push({
        path: pieces.join('/'), entry, start: span.dataStart, compressedSize: header.compressedSize,
        size: header.uncompressedSize, crc: header.crc32, deflated: header.compressionMethod === 8,
      });
    }
  } finally {
    await iterator.return();
  }
  abortIfNeeded(signal);
  if (await readAt(fd, 4, zip.readEntryCursor).then(b => b.readUInt32LE(0)) === CENTRAL)
    throw new Refusal('extra entries after the declared ZIP entry count');
  spans.sort((a, b) => a.start - b.start);
  for (let i = 1; i < spans.length; i++) {
    if (spans[i].start < spans[i - 1].end) throw new Refusal('ZIP entries overlap', spans[i].entry);
  }
  if (!plan.length) throw new Refusal('no files to unpack');
  return { plan, left, declared };
}

async function checkSpace(dir, declared) {
  let stat;
  try { stat = await fs.promises.statfs(dir, { bigint: true }); } catch { return; }
  if (stat.bavail * stat.bsize < BigInt(declared)) throw new Refusal('not enough free space for the declared size', null, true);
}

async function writeChunk(handle, chunk, entry) {
  try {
    let offset = 0;
    while (offset < chunk.length) {
      const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset);
      if (!bytesWritten) throw new Error('short write');
      offset += bytesWritten;
    }
  } catch (e) {
    throw diskReason(e, 'write temporary file', entry);
  }
}

async function stage(zip, item, dir, signal, limits, state, staged) {
  abortIfNeeded(signal);
  const file = path.join(dir, TEMP_PREFIX + crypto.randomBytes(16).toString('hex'));
  let handle;
  try { handle = await fs.promises.open(file, 'wx', 0o600); }
  catch (e) { throw diskReason(e, 'create temporary file', item.entry); }
  const result = { path: item.path, file, size: 0, sha256: null, head: null };
  staged.push(result);
  const hash = crypto.createHash('sha256');
  const head = Buffer.allocUnsafe(HEAD_BYTES);
  let headLength = 0;
  let crc = 0;
  try {
    const source = await new Promise((resolve, reject) => {
      zip.openReadStreamLowLevel(item.start, item.compressedSize, 0, item.compressedSize, item.deflated, item.size,
        (e, stream) => e ? reject(e) : resolve(stream));
    });
    await pipeline(source, async chunks => {
      for await (const chunk of chunks) {
        abortIfNeeded(signal);
        if (chunk.length > limits.maxBytes - state.bytes)
          throw new Refusal(`unpacked size exceeds ${limits.maxBytes} bytes`, item.entry);
        if (chunk.length > item.size - result.size) throw new Refusal('unpacked entry size does not match', item.entry);
        crc = crc32(chunk, crc);
        hash.update(chunk);
        if (headLength < HEAD_BYTES) headLength += chunk.copy(head, headLength, 0, Math.min(chunk.length, HEAD_BYTES - headLength));
        await writeChunk(handle, chunk, item.entry);
        result.size += chunk.length;
        state.bytes += chunk.length;
      }
    }, { signal });
    if (result.size !== item.size) throw new Refusal('unpacked entry size does not match', item.entry);
    if (crc !== item.crc) throw new Refusal('CRC-32 does not match', item.entry);
    result.sha256 = hash.digest('hex');
    result.head = head.subarray(0, headLength);
  } catch (e) {
    abortIfNeeded(signal);
    if (/^(not enough bytes|too many bytes) in the stream/.test(e?.message))
      throw new Refusal('unpacked entry size does not match', item.entry);
    throw zipReason(e, item.entry);
  } finally {
    try { await handle.close(); } catch (e) { throw diskReason(e, 'close temporary file', item.entry); }
  }
}

async function discard(files) {
  let problem;
  for (const { file } of files) {
    for (let attempt = 0; ; attempt++) {
      try { await fs.promises.unlink(file); break; }
      catch (e) {
        if (e.code === 'ENOENT') break;
        if (attempt < 2 && (e.code === 'EBUSY' || e.code === 'EPERM')) { await delay(20); continue; }
        problem ??= diskReason(e, 'remove temporary file');
        break;
      }
    }
  }
  if (problem) throw problem;
}

function closeZip(zip) {
  return new Promise((resolve, reject) => {
    zip.once('close', resolve);
    zip.reader.once('error', reject);
    zip.close();
  });
}

async function unpack(file, { dir, charset, signal, limits: givenLimits } = {}) {
  const limits = { ...DEFAULT_LIMITS, ...givenLimits };
  const staged = [];
  let fd;
  let zip;
  let result;
  try {
    abortIfNeeded(signal);
    fd = await openFd(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
    const stat = await statFd(fd);
    if (!stat.isFile() || stat.size < 4 || !isZip(await readAt(fd, 4, 0))) throw new Refusal('not a ZIP');
    const { size } = stat;
    const end = await endRecord(fd, size);
    abortIfNeeded(signal);
    zip = await yauzl.fromFdPromise(fd, { decodeStrings: false, autoClose: false });
    zip.on('error', () => {});
    if (zip.readEntryCursor !== end.start || zip.entryCount !== end.count)
      throw new Refusal('ZIP central directory does not match the end record');
    const { plan, left, declared } = await preflight(fd, zip, end, charset, signal, limits);
    await checkSpace(dir, declared);
    const state = { bytes: 0 };
    for (const item of plan) await stage(zip, item, dir, signal, limits, state, staged);
    abortIfNeeded(signal);
    result = { ok: true, files: staged, left };
  } catch (e) {
    result = zipReason(e).result();
  } finally {
    try {
      if (zip) await closeZip(zip);
      else if (fd !== undefined) await closeFd(fd);
    } catch (e) {
      result = diskReason(e, 'close ZIP').result();
    }
    if (!result.ok) {
      try { await discard(staged); }
      catch (e) { result = zipReason(e, result.entry).result(); }
    }
  }
  return result;
}

module.exports = { unpack, discard, isZip };
