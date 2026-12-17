'use strict';
// Attachments a client passes to a tool as { download_url, file_id, mime_type?,
// file_name? }: the URL check, the download of one file into a temporary file,
// the type by content, and the file name to save it under.

const crypto = require('crypto');
const fs = require('fs');
const https = require('https');
const net = require('net');
const path = require('path');
const { VERSION } = require('./version');
const { guardedLookup, publicAddress } = require('./oauth-clients');
const { windowsNameProblem } = require('./safepath');

const URL_MAX = 8192;
const HEAD_BYTES = 64;
const NAME_MAX_BYTES = 200;
const TEMP_PREFIX = 'attachment-';
const TEMP_NAME = /^attachment-[0-9a-f]{32}$/;

const OAI_CONTENT = /^(?:[^.]+\.)*oaiusercontent\.com$/;
const OAI_BLOB = /^oaisdmntpr[a-z]+[0-9]?\.blob\.core\.windows\.net$/;

// Fake-IP DNS answers of proxies.
const FAKE_IP = new net.BlockList();
FAKE_IP.addSubnet('198.18.0.0', 15, 'ipv4');

// Null when `value` may be downloaded, else the reason. A reason holds at most the host.
// anyHost: every host name is accepted instead of the known hosts and
// `extraHosts`; the other rules stay.
function urlProblem(value, extraHosts = [], { anyHost = false } = {}) {
  const notHttps = 'the link is not an https URL';
  if (typeof value !== 'string' || value.length > URL_MAX) return notHttps;
  let u;
  try { u = new URL(value); } catch { return notHttps; }
  if (u.protocol !== 'https:') return notHttps;
  if (u.username !== '' || u.password !== '') return 'the link must not carry a user name or a password';
  if (value.includes('#')) return 'the link must not carry a fragment';
  if (u.port !== '') return 'the link must use the default https port';
  if (net.isIP(u.hostname.replace(/^\[|\]$/g, ''))) return 'the link must name a host, not an IP address';
  const host = u.hostname;
  if (anyHost) return host.endsWith('.') ? `host ${host} must not end in a dot` : null;
  const extra = extraHosts.some(h => typeof h === 'string' && h.toLowerCase() === host);
  if (!host.endsWith('.') && (OAI_CONTENT.test(host) || OAI_BLOB.test(host) || extra)) return null;
  return `host ${host} is not allowed (add it to attachment_hosts if you trust it)`;
}

// What publicAddress accepts, and 198.18.0.0/15.
function attachmentAddress(address, family) {
  return publicAddress(address, family) || FAKE_IP.check(address, family === 6 ? 'ipv6' : 'ipv4');
}

function abortReason(signal) {
  return signal.reason && signal.reason.name === 'TimeoutError' ? 'timed out' : 'cancelled';
}

function errorCode(e) {
  return (e && e.code) || 'unknown error';
}

// Downloads `url` into a new file in `dir`:
// { ok: true, file, size, sha256, head, contentType } or { ok: false, reason, status? }.
// The file is removed on any failure before the promise resolves.
// anyHost: as for urlProblem.
function download(url, { dir, maxBytes, signal, extraHosts = [], anyHost = false, request = https.request, lookup = guardedLookup({ isAllowed: attachmentAddress }) } = {}) {
  if (typeof dir !== 'string' || dir === '') throw new TypeError('download: dir is required');
  if (typeof maxBytes !== 'number' || !(maxBytes >= 0)) throw new TypeError('download: maxBytes is required');
  const problem = urlProblem(url, extraHosts, { anyHost });
  if (problem !== null) return Promise.resolve({ ok: false, reason: problem });
  if (signal && signal.aborted) return Promise.resolve({ ok: false, reason: abortReason(signal) });

  return new Promise(resolve => {
    let done = false;
    let req = null;
    let out = null;
    let file = null;
    // Set when opening failed: a file of that name, if any, was not created here.
    let notOurs = false;

    const settle = result => {
      done = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(result);
    };

    const fail = (reason, status) => {
      if (done) return;
      done = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      if (req) req.destroy();
      const result = status === undefined ? { ok: false, reason } : { ok: false, reason, status };
      if (out === null) return resolve(result);
      const remove = () => (notOurs ? resolve(result) : fs.unlink(file, () => resolve(result)));
      if (out.closed) remove();
      else {
        out.once('close', remove);
        out.destroy();
      }
    };

    function onAbort() { fail(abortReason(signal)); }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    const host = new URL(url).hostname;
    const headers = { 'user-agent': `everkeep/${VERSION}`, 'accept-encoding': 'identity' };
    // The response status, once the headers have arrived.
    let status;
    try {
      req = request(url, { method: 'GET', lookup, headers }, res => onResponse(res));
    } catch (e) {
      return fail(`could not connect (${errorCode(e)})`);
    }
    req.on('error', e => {
      if (status !== undefined) return fail(`the download broke off (${errorCode(e)})`, status);
      if (e && e.code === 'EBLOCKEDADDRESS') return fail(`host ${host} resolves to a non-public address`);
      fail(`could not connect (${errorCode(e)})`);
    });
    req.end();

    function onResponse(res) {
      if (done) return res.destroy();
      status = res.statusCode;
      if (status === 403) return fail('the link has expired or was refused (403) - attach the file again', 403);
      if (status !== 200) return fail(`status ${status}`, status);
      const encoding = String(res.headers['content-encoding'] || 'identity').trim().toLowerCase();
      if (encoding !== 'identity') return fail('the answer is compressed (content-encoding), which is not supported', status);
      const declaredHeader = res.headers['content-length'];
      const declared = declaredHeader === undefined ? null : Number(declaredHeader);
      if (declared !== null && declared > maxBytes) return fail(`larger than ${maxBytes} bytes`, status);
      const contentType = String(res.headers['content-type'] || '').split(';')[0].trim().toLowerCase() || null;

      file = path.join(dir, TEMP_PREFIX + crypto.randomBytes(16).toString('hex'));
      out = fs.createWriteStream(file, { flags: 'wx', mode: 0o600 });
      const hash = crypto.createHash('sha256');
      const headChunks = [];
      let headLength = 0;
      let total = 0;
      let ended = false;

      out.on('error', e => {
        if (e && e.syscall === 'open') notOurs = true;
        fail(`could not write the file (${errorCode(e)})`);
      });
      out.on('drain', () => { if (!done) res.resume(); });
      out.on('close', () => {
        if (done || !out.writableFinished) return;
        settle({ ok: true, file, size: total, sha256: hash.digest('hex'), head: Buffer.concat(headChunks, headLength), contentType });
      });

      res.on('data', chunk => {
        if (done) return;
        total += chunk.length;
        if (total > maxBytes) return fail(`larger than ${maxBytes} bytes`, status);
        if (declared !== null && total > declared) return fail('the file is longer than its content-length', status);
        hash.update(chunk);
        if (headLength < HEAD_BYTES) {
          const part = chunk.subarray(0, HEAD_BYTES - headLength);
          headChunks.push(part);
          headLength += part.length;
        }
        if (!out.write(chunk)) res.pause();
      });
      res.on('end', () => {
        ended = true;
        if (done) return;
        if (declared !== null && total !== declared) return fail('the file is shorter than its content-length', status);
        out.end();
      });
      res.on('error', e => fail(`the download broke off (${errorCode(e)})`, status));
      res.on('close', () => { if (!ended) fail('the download broke off (the connection closed)', status); });
    }
  });
}

const SWEEP_MIN_AGE_MS = 10 * 60 * 1000;

// Removes the plain files in `dir` that download() created and whose mtime is
// at least `minAgeMs` old; returns how many. Younger files may belong to a
// download in progress in another process that shares the directory.
async function sweep(dir, minAgeMs = SWEEP_MIN_AGE_MS) {
  let entries;
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (e) {
    if (e.code === 'ENOENT') return 0;
    throw e;
  }
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isFile() || !TEMP_NAME.test(entry.name)) continue;
    const file = path.join(dir, entry.name);
    try {
      const st = await fs.promises.lstat(file);
      if (!st.isFile() || Date.now() - st.mtimeMs < minAgeMs) continue;
      await fs.promises.unlink(file);
      removed++;
    } catch {}
  }
  return removed;
}

function startsWith(head, offset, text) {
  return head.length >= offset + text.length && head.toString('latin1', offset, offset + text.length) === text;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1']);

// The file type by its first bytes, or null.
function typeOf(head) {
  if (!Buffer.isBuffer(head)) return null;
  if (head.length >= 8 && head.subarray(0, 8).equals(PNG_SIGNATURE)) return 'png';
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'jpeg';
  if (startsWith(head, 0, 'GIF87a') || startsWith(head, 0, 'GIF89a')) return 'gif';
  if (startsWith(head, 0, 'RIFF') && startsWith(head, 8, 'WEBP')) return 'webp';
  if (startsWith(head, 4, 'ftyp') && head.length >= 12 && HEIC_BRANDS.has(head.toString('latin1', 8, 12))) return 'heic';
  if (startsWith(head, 0, '%PDF-')) return 'pdf';
  return null;
}

// Extensions per type; the first one is written.
const EXTENSIONS = {
  png: ['.png'],
  jpeg: ['.jpg', '.jpeg', '.jpe', '.jfif'],
  gif: ['.gif'],
  webp: ['.webp'],
  heic: ['.heic', '.heif'],
  pdf: ['.pdf'],
};
const KNOWN_EXTENSIONS = new Set([...Object.values(EXTENSIONS).flat(), '.bin']);

// `name` with an extension that matches `type`: a fitting one is kept, one of
// another known type or .bin is replaced, a missing one is added, any other stays.
function fixExtension(name, type) {
  if (type === null || type === undefined) return name;
  const wanted = EXTENSIONS[type];
  if (!wanted) throw new TypeError(`fixExtension: unknown type ${type}`);
  const ext = path.extname(name);
  const lower = ext.toLowerCase();
  if (wanted.includes(lower)) return name;
  if (ext === '') return name + wanted[0];
  if (KNOWN_EXTENSIONS.has(lower)) return name.slice(0, -ext.length) + wanted[0];
  return name;
}

// Unicode bidirectional controls: ALM, LRM, RLM, LRE..RLO, LRI..PDI.
const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

// `s` cut to at most `max` UTF-8 bytes on a code point boundary.
function cutBytes(s, max) {
  let out = '';
  let bytes = 0;
  for (const ch of s) {
    const n = Buffer.byteLength(ch, 'utf8');
    if (bytes + n > max) break;
    out += ch;
    bytes += n;
  }
  return out;
}

// `s` within NAME_MAX_BYTES, shortened in the stem so that the extension stays.
function fitName(s) {
  if (Buffer.byteLength(s, 'utf8') <= NAME_MAX_BYTES) return s;
  const ext = path.extname(s);
  const extBytes = Buffer.byteLength(ext, 'utf8');
  if (ext === '' || extBytes >= NAME_MAX_BYTES) return cutBytes(s, NAME_MAX_BYTES);
  return cutBytes(s.slice(0, -ext.length), NAME_MAX_BYTES - extBytes) + ext;
}

function trimName(s) {
  return s.replace(/[ .]+$/, '').replace(/^ +/, '');
}

// A safe single file name from a client's name, or `fallback`.
function cleanName(value, fallback) {
  if (typeof value !== 'string') return fallback;
  let s = value.split(/[\\/]/).pop().toWellFormed()
    .replace(UNSAFE_CHARS, '')
    .replace(/[<>:"|?*]/g, '_')
    .normalize('NFC');
  s = trimName(s);
  if (s === '' || s === '.' || s === '..') return fallback;
  s = trimName(fitName(s));
  if (windowsNameProblem(s)) s = trimName(fitName('_' + s));
  return s === '' ? fallback : s;
}

module.exports = {
  URL_MAX, HEAD_BYTES, NAME_MAX_BYTES, TEMP_PREFIX, SWEEP_MIN_AGE_MS,
  urlProblem, attachmentAddress, download, sweep, typeOf, fixExtension, cleanName,
};
