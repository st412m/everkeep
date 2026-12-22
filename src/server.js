#!/usr/bin/env node
/**
 * Everkeep: the tools and the JSON-RPC dispatcher for one directory tree, the
 * vault. Transports (http.js, stdio.js) hand requests to handleMcpRequest().
 */

const { execFile } = require('child_process');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');
const P = require('./policy');
const SQLITE = require('./sqlite');
const SP = require('./safepath');
const DOCS = require('./documents');
const CS = require('./charset');
const TS = require('./textscan');
const { VERSION } = require('./version');

// grep_files runs this file in a worker thread (workerData.grepWorker): a
// running regex cannot be interrupted on the main thread, a worker can be
// terminated. Not a child process: Claude Desktop's built-in Node refuses to
// spawn its own executable. See grepSpawn().
const GREP_WORKER = !isMainThread && workerData != null && workerData.grepWorker === true;

// One vault per process, set once by init().
let ALLOWED_DIR = null;

// resolveSafe() (safepath.js) hands back a verified path, not a string: every
// fs call below takes `.path` at the call itself, and policy.js, sqlite.js and
// retention.js refuse anything that did not come from it.
let R = null;
let resolveSafe = null;

// The directory holding a verified path. Not path.dirname(): resolveSafe
// checks realpath at the path itself, not at its ancestors, so going up is a
// full check of its own. See safepath.parent().
let parentDir = null;

// Charset for plain text that is not valid UTF-8.
let TEXT_CODEC = CS.singleByteCodec(CS.DEFAULT_FALLBACK);

// The largest plain-text file read in chunks.
let MAX_SCAN_BYTES = 1024 * 1024 * 1024;

// save_attachments: null when off, else { dir, maxBytes, hosts }: the directory
// for downloads in progress, the size limit and the extra allowed hosts.
let ATTACHMENTS = null;

// create_upload_link: null when off, else the link store of uploads.js
// (createUploads). Offered over HTTP only.
let UPLOADS = null;

// create_download_link: the HTTP-only store of links to original vault files.
let DOWNLOADS = null;

// Returns the resolver; its `root` is the branded vault root. policyMode is
// policy_page.mode: refusals name the policy editor of that mode. docs: the
// document settings for documents.js (stateDir for the cache, limits).
// attachments: null, or { dir, maxBytes, hosts } to offer save_attachments.
// uploads and downloads: null, or the link stores for the HTTP-only tools.
function init(vault, { policyMode = 'off', docs = {}, textCharsetFallback, maxScanBytes, attachments = null, uploads = null, downloads = null } = {}) {
  if (R) throw new Error('the vault is already set for this process');
  if (attachments !== null && !(isPlainObject(attachments) && typeof attachments.dir === 'string' && attachments.dir !== '' &&
      Number.isInteger(attachments.maxBytes) && attachments.maxBytes > 0 &&
      Array.isArray(attachments.hosts) && attachments.hosts.every(h => typeof h === 'string')))
    throw new TypeError('init: attachments must be null or { dir, maxBytes, hosts }');
  if (attachments !== null) ATTACHMENTS = { dir: attachments.dir, maxBytes: attachments.maxBytes, hosts: [...attachments.hosts] };
  if (uploads !== null && !(uploads && typeof uploads.create === 'function'))
    throw new TypeError('init: uploads must be null or a link store from uploads.createUploads');
  if (downloads !== null && !(downloads && typeof downloads.create === 'function'))
    throw new TypeError('init: downloads must be null or a link store from downloads.createDownloads');
  UPLOADS = uploads;
  DOWNLOADS = downloads;
  P.setEditorMode(policyMode);
  DOCS.init(docs);
  if (textCharsetFallback) TEXT_CODEC = CS.singleByteCodec(textCharsetFallback);
  if (maxScanBytes) MAX_SCAN_BYTES = maxScanBytes;
  ALLOWED_DIR = path.resolve(vault);
  R = SP.createResolver(ALLOWED_DIR);
  resolveSafe = R.resolveSafe;
  parentDir = R.parent;
  return R;
}

// rev: first 8 hex of sha256 over the file's bytes.
function revOfBytes(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 8);
}

function revOfFile(p) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(p.path, 'r');
  try {
    const buf = Buffer.allocUnsafe(TS.CHUNK);
    let n;
    while ((n = fs.readSync(fd, buf, 0, TS.CHUNK, null)) > 0) hash.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex').slice(0, 8);
}

// Refuses a whole read of a plain-text file over max_text_bytes.
function assertWholeRead(p, size = fs.statSync(p.path).size) {
  const max = DOCS.limits().maxTextBytes;
  if (size > max)
    throw new Error(`Refused - ${p.path} is ${size} bytes, over max_text_bytes (${max}) for a whole read. Read a range with offset/limit, head or tail, or search it with grep_files.`);
}

// Bytes of text read as t; a character the fallback charset lacks refuses the write.
function bytesOrRefuse(p, text, t) {
  try { return CS.bytesOf(text, t, TEXT_CODEC); }
  catch (e) {
    if (e.codePoint === undefined) throw e;
    const u = e.codePoint.toString(16).toUpperCase().padStart(4, '0');
    throw new Error(`Refused - ${p.path} is ${t.charset} text (not valid UTF-8), and ${t.charset} has no "${e.charsetChar}" (U+${u}). Nothing was written.`);
  }
}

// ---------------------------------------------------------------------------
// Policy enforcement
// ---------------------------------------------------------------------------
// Markers are read on every call, with no cache between calls. `memo` lives for
// one call only.

// { policy, real }: the policy of dir and dir's real place (a brand). Every
// comparison with a trash directory is made in these real coordinates.
function zoneOf(dir, memo) {
  return P.policyAt(dir, R.root, memo);
}

// Where p sits in real coordinates, given the zone of its directory. Not the
// realpath of p itself: p may be a symlink, and the link is what gets moved.
function realPathOf(p, zone) {
  return path.join(zone.real.path, path.basename(p.path));
}

// Every segment below the vault root, not only the last: write_file and
// create_directory create missing parents, and a directory of that name on the
// way locks the zone just the same.
function assertNotMarker(p, verb) {
  const segs = path.relative(R.root.path, p.path).split(path.sep);
  if (segs.some(s => SP.sameName(s, P.POLICY_FILE)))
    throw new Error(`${P.POLICY_FILE} cannot be ${verb} through MCP tools — markers are edited with ${P.policyEditor()}. A directory or file of that name created here would lock the zone with no way to repair it from this side.`);
}

// Common gate for anything that changes the tree at `p`. Returns the zone
// ({ policy, real }) of the directory that holds p.
function guardWrite(p, memo, verb) {
  assertNotMarker(p, verb);
  // parentDir, not path.dirname: the parent is re-checked against the vault.
  const zone = zoneOf(parentDir(p), memo);
  const { policy, real } = zone;
  if (policy.error) throw new Error(`Refused — ${policy.error}`);
  if (policy.readonly)
    throw new Error(`Refused — ${real.path} is read-only by policy (${P.describePolicy(policy, real.path)}). Nothing was written.`);
  return zone;
}

// Second gate: the object already exists, so this is a change to existing
// content rather than a creation.
function guardOverwrite(p, zone, rev, what) {
  const policy = zone.policy;
  if (!fs.existsSync(p.path)) return false;
  if (policy.overwrite === 'never')
    throw new Error(`Refused — policy "overwrite: never" (${P.describePolicy(policy, zone.real.path)}): ${p.path} already exists and existing files may not be ${what}. Nothing was written.`);
  if (policy.overwrite === 'rev') {
    let cur;
    try { cur = revOfFile(p); }
    catch (e) { throw new Error(`Refused — policy "overwrite: rev", but the current rev of ${p.path} cannot be read (${e.message}).`); }
    if (rev === undefined || rev === null || rev === '')
      throw new Error(`Refused — policy "overwrite: rev": changing an existing file requires its current rev, which is ${cur}. Nothing was written. Repeat the call with rev: "${cur}".`);
    if (String(rev) !== cur)
      throw new Error(`rev mismatch: file is now ${cur}, you passed ${rev}. It changed since you read it — NOTHING was written. Re-read (grep_files / read_text_file offset / get_file_info) and redo the edit.`);
  }
  return true;
}

// Moving a file out of a strict zone needs the same rev as overwriting it in
// place; otherwise move out, edit, move back would bypass the zone.
function guardTakeOut(p, zone, rev, verb) {
  const policy = zone.policy;
  if (policy.overwrite === 'never')
    throw new Error(`Refused — policy "overwrite: never" (${P.describePolicy(policy, zone.real.path)}): existing files may not be ${verb} out of this zone.`);
  if (policy.overwrite === 'rev') {
    const cur = revOfFile(p);
    if (rev === undefined || rev === null || rev === '')
      throw new Error(`Refused — policy "overwrite: rev": taking a file out of this zone requires its current rev, which is ${cur}. Read it first, then repeat with rev: "${cur}".`);
    if (String(rev) !== cur)
      throw new Error(`rev mismatch: file is now ${cur}, you passed ${rev}. Nothing was moved.`);
  }
}

// A trash directory that no policy in force claims: left alone, and reported.
function orphanTrashNote(dir, zone) {
  const { policy, real } = zone;
  const live = P.trashDirOf(policy);
  const names = new Set([P.DEFAULT_TRASH]);
  if (policy.trash) names.add(policy.trash);
  const notes = [];
  for (const n of names) {
    const cand = SP.child(real, n);
    if (P.isTrashAt(cand.path, live)) continue;
    try { if (fs.lstatSync(cand.path).isDirectory()) notes.push(`⚠ ${SP.child(dir, n).path} looks like a trash directory but no policy in force claims it — left alone.`); } catch {}
  }
  return notes;
}

// Split preserving the information needed to rebuild the file byte-for-byte:
// a trailing newline must not become a phantom empty last line.
function splitLines(text) {
  if (text === '') return { lines: [], eol: false };
  const eol = text.endsWith('\n');
  const lines = text.split('\n');
  if (eol) lines.pop();
  return { lines, eol };
}

function joinLines(lines, eol) {
  return lines.join('\n') + (eol ? '\n' : '');
}

function clip(s, max) {
  s = String(s).replace(/\r$/, '');
  return s.length > max ? s.slice(0, max) + '…' : s;
}

function toInt(v, name) {
  const n = typeof v === 'string' ? parseInt(v, 10) : v;
  if (typeof n !== 'number' || !Number.isFinite(n)) throw new Error(`${name} must be a number`);
  return Math.trunc(n);
}

// Some MCP clients send array parameters as JSON strings; they are parsed back.
function coerceArray(v, name) {
  if (typeof v === 'string') {
    try { v = JSON.parse(v); }
    catch { throw new Error(`${name} is a JSON string but failed to parse`); }
  }
  if (!Array.isArray(v)) throw new Error(`${name} must be an array`);
  return v;
}

async function pdfPageCount(p) {
  return new Promise(resolve => {
    execFile('pdfinfo', [p.path], (err, stdout) => {
      const m = (stdout || '').match(/Pages:\s+(\d+)/);
      resolve(m ? parseInt(m[1]) : 1);
    });
  });
}

async function pdfPageToImage(p, n) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vmcp-'));
  try {
    await new Promise((res, rej) => execFile('pdftoppm', [
      '-jpeg', '-r', '120', '-scale-to', '1400',
      '-f', String(n), '-l', String(n),
      p.path, path.join(tmp, 'page')
    ], e => e ? rej(e) : res()));
    const files = fs.readdirSync(tmp).filter(f => f.endsWith('.jpg')).sort();
    if (!files.length) throw new Error('pdftoppm: no output');
    return { type: 'image', data: fs.readFileSync(path.join(tmp, files[0])).toString('base64'), mimeType: 'image/jpeg' };
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

// The page count from pdfinfo, or null when pdfinfo cannot tell.
async function pdfPagesOrNull(p) {
  return new Promise(resolve => {
    execFile('pdfinfo', [p.path], (err, stdout) => {
      const m = (stdout || '').match(/Pages:\s+(\d+)/);
      resolve(m ? parseInt(m[1]) : null);
    });
  });
}

// ---------------------------------------------------------------------------
// Documents (documents.js): numbered lines, markers unnumbered
// ---------------------------------------------------------------------------

// Without a range, a document is shown up to this many bytes of text.
const DOC_PAGE_BYTES = 100000;

// Lines a..b of an extracted document as "n| text"; a marker stands, without a
// number, before the line it precedes (markers after the last line close it).
function docLines(r, a, b, trailing = true) {
  const byAt = new Map();
  for (const m of r.markers || []) {
    if (!byAt.has(m.at)) byAt.set(m.at, []);
    byAt.get(m.at).push(m.text);
  }
  const out = [];
  for (let n = a; n <= b; n++) {
    for (const text of byAt.get(n - 1) || []) out.push(text);
    out.push(`${n}| ${r.lines[n - 1]}`);
  }
  if (trailing && b >= r.lines.length) {
    for (const [at, texts] of byAt) if (at >= Math.max(b, r.lines.length) || (r.lines.length === 0)) out.push(...texts);
  }
  return out;
}

function pageList(nums) {
  const out = [];
  for (const n of nums) {
    const last = out[out.length - 1];
    if (last && n === last[1] + 1) last[1] = n; else out.push([n, n]);
  }
  return out.map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`)).join(', ');
}

// The text of lines a..b with its header. `cutHint`: when the range was cut at
// DOC_PAGE_BYTES, which parameters to use instead.
// `pages`: [first, last] when the caller chose pages (read_pdf_text);
// otherwise the pages starting inside a..b count, and pages without lines at
// the very end when b is the last line.
function docText(p, r, a, b, { cutHint = null, extra = '', pages = null } = {}) {
  const N = r.lines.length;
  const range = N === 0 || a > b ? 'no text lines' : `lines ${a}-${b} of ${N}`;
  const head = [`${p.path} · ${r.label}${extra} · ${range}${cutHint ? ` — first 100 KB, use ${cutHint}` : ''}`];
  const blank = (r.pagesWithoutText || []).filter(n => {
    if (!r.pageStarts) return false;
    if (pages) return n >= pages[0] && n <= pages[1];
    const start = r.pageStarts[n - 1];
    return (start >= a && start <= b) || (b >= N && start > N);
  });
  if (blank.length) head.push(`pages without text: ${pageList(blank)} — read them as images with read_pdf_page`);
  // Markers after the last line belong to pages past a chosen range.
  const trailing = !pages || !r.pageStarts || pages[1] >= r.pageStarts.length;
  return head.concat(docLines(r, a, b, trailing)).join('\n');
}

// Lines 1..K of a document whose text up to line K stays within DOC_PAGE_BYTES
// (at least one line).
function firstPage(r) {
  let bytes = 0;
  for (let n = 1; n <= r.lines.length; n++) {
    bytes += Buffer.byteLength(r.lines[n - 1], 'utf8') + 1;
    if (bytes > DOC_PAGE_BYTES && n > 1) return { b: n - 1, cut: true };
  }
  return { b: r.lines.length, cut: false };
}

// read_text_file on a document: offset/limit, head/tail or the whole (first 100
// KB) on the extracted lines.
function readDocument(p, r, args) {
  const N = r.lines.length;
  if (args.offset !== undefined || args.limit !== undefined) {
    const start = args.offset === undefined ? 1 : toInt(args.offset, 'offset');
    if (start < 1) throw new Error('offset is 1-based, must be >= 1');
    if (start > N) throw new Error(`offset ${start} is past the end of the file (${N} lines)`);
    const limit = args.limit === undefined ? N : toInt(args.limit, 'limit');
    if (limit < 1) throw new Error('limit must be >= 1');
    return docText(p, r, start, Math.min(N, start + limit - 1));
  }
  if (args.head) return docText(p, r, 1, Math.min(N, toInt(args.head, 'head')));
  if (args.tail) return docText(p, r, Math.max(1, N - toInt(args.tail, 'tail') + 1), N);
  const { b, cut } = firstPage(r);
  return docText(p, r, 1, b, { cutHint: cut ? 'offset/limit' : null });
}

// The message of a refused document, with the tool to use instead.
async function refusalText(p, ref) {
  if (ref.code === 'no_text_layer') {
    const pages = await pdfPagesOrNull(p);
    return `${ref.message} — the PDF has no text layer; read its pages as images with read_pdf_page${pages ? ` (pages 1-${pages})` : ''}.`;
  }
  if (/^image/.test(ref.label || '')) return `${ref.message} — view it with read_media_file.`;
  return ref.message;
}

// The extracted document, or a refusal thrown as the tool's error.
async function documentOrRefusal(p) {
  const body = await DOCS.getDocument(p);
  if (body.refusal) throw new Error(await refusalText(p, body.refusal));
  return body.result;
}

// write_file over an existing document and edit_file on one are refused.
async function assertNotDocument(p) {
  const c = await DOCS.classify(p);
  if (c.kind === 'document')
    throw new Error(`Refused — read-only: document formats are not edited by this server (${p.path} is ${c.label}). Nothing was written.`);
}

function mimeType(ext) {
  const map = {
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
    '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp',
    '.svg': 'image/svg+xml', '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
    '.ogg': 'audio/ogg', '.flac': 'audio/flac',
  };
  return map[ext.toLowerCase()] || 'application/octet-stream';
}

function listDir(p) {
  return fs.readdirSync(p.path, { withFileTypes: true })
    .map(e => `${e.isDirectory() ? '[DIR]' : '[FILE]'} ${e.name}`).join('\n');
}

function listDirWithSizes(p, sortBy = 'name') {
  const entries = fs.readdirSync(p.path, { withFileTypes: true });
  const items = entries.map(e => {
    const full = SP.child(p, e.name);
    let size = 0;
    try { size = e.isFile() ? fs.statSync(full.path).size : 0; } catch {}
    return { isDir: e.isDirectory(), name: e.name, size };
  });
  if (sortBy === 'size') items.sort((a, b) => b.size - a.size);
  else items.sort((a, b) => a.name.localeCompare(b.name));
  const lines = items.map(i =>
    `${i.isDir ? '[DIR]' : '[FILE]'} ${i.name}${i.isDir ? '' : '  ' + (i.size / 1024).toFixed(2) + ' KB'}`
  );
  const total = items.filter(i => !i.isDir).reduce((s, i) => s + i.size, 0);
  return lines.join('\n') + `\n\nTotal: ${items.filter(i => !i.isDir).length} files, ${items.filter(i => i.isDir).length} directories\nCombined size: ${(total / 1024).toFixed(2)} KB`;
}

// Trash directories are omitted from the tree; their number is printed.
function dirTree(p, memo, policy, level, hidden) {
  level = level || 0;
  if (level > 2) return '';
  const trash = P.trashDirOf(policy);
  const indent = '  '.repeat(level);
  return fs.readdirSync(p.path, { withFileTypes: true }).map(e => {
    const full = SP.child(p, e.name);
    if (e.isDirectory() && P.isTrashAt(full.path, trash)) { hidden.n++; return null; }
    const line = `${indent}${e.isDirectory() ? '[DIR]' : '[FILE]'} ${e.name}`;
    if (e.isDirectory() && level < 2) {
      const sub = dirTree(full, memo, P.applyMarker(policy, full, memo), level + 1, hidden);
      return line + (sub ? '\n' + sub : '');
    }
    return line;
  }).filter(l => l !== null).join('\n');
}

// ---------------------------------------------------------------------------
// grep_files
// ---------------------------------------------------------------------------

let GREP_TIMEOUT_MS = 10000;        // hard wall-clock cap, then the worker is terminated
const GREP_MAX_BYTES = 60000;       // ceiling on the rendered answer itself
const GREP_SKIP_DIRS = new Set(['.git', 'node_modules', '.svn', '.hg']);

// Glob → RegExp against the basename. Comma-separated alternatives allowed:
// "*.md,*.yaml". Only * and ? are special.
function globToRe(glob) {
  const parts = String(glob).split(',').map(s => s.trim()).filter(Boolean);
  if (!parts.length) return null;
  const src = parts.map(g =>
    '^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$'
  ).join('|');
  return new RegExp(src);
}

// Long lines are clipped around the match, not from the start, so the match
// stays visible.
function clipAround(line, at, len, max) {
  if (line.length <= max) return line;
  const lead = Math.floor(max / 3);
  let start = Math.max(0, at - lead);
  let end = Math.min(line.length, start + max);
  start = Math.max(0, end - max);
  return (start > 0 ? '…' : '') + line.slice(start, end) + (end < line.length ? '…' : '');
}

// A file the grep walk hands to the document path: binary-looking (a NUL in
// the head), a PDF, or text with a UTF-16 byte order mark.
function documentHead(head) {
  return head.includes(0) ||
    head.subarray(0, 5).toString('latin1') === '%PDF-' ||
    (head[0] === 0xff && head[1] === 0xfe) || (head[0] === 0xfe && head[1] === 0xff);
}

function readHead(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const b = Buffer.alloc(4096);
    return b.subarray(0, fs.readSync(fd, b, 0, b.length, 0));
  } catch { return null; }
  finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
}

// Where line n of an extracted document sits: "p.12", "slide 3", "sheet Name".
function sectionLabel(sections, n) {
  let best = null;
  for (const s of sections || []) {
    if (n < s.start || n > s.end) continue;
    if (!best || s.start > best.start || (s.start === best.start && s.end <= best.end)) best = s;
  }
  if (!best) return null;
  switch (best.kind) {
    case 'page': return `p.${best.n}`;
    case 'slide': return `slide ${best.n}`;
    case 'notes': return best.n ? `notes ${best.n}` : 'notes';
    case 'sheet': return `sheet ${best.label || best.n}`;
    case 'chapter': return `chapter ${best.n}`;
    case 'attachment': return `attachment ${best.label}`;
    default: return best.kind;
  }
}

// Lines one grep block prints, in order: hits and their context. Stops keeping
// lines once the caps left for this file are used up (render stops there).
class GrepCollector {
  constructor(re, job, acc, numberOf) {
    Object.assign(this, { re, job, numberOf });
    this.hitsLeft = job.maxResults - acc.matches;
    this.bytesLeft = job.maxBytes - acc.bytes;
    this.entries = [];   // { n, isHit, rendered }
    this.ring = [];      // up to job.context lines not kept yet: { n, line }
    this.after = 0;      // context lines still to keep after the last hit
    this.last = 0;       // number of the last kept line
    this.used = 0;       // bytes the kept entries add when rendered
    this.hits = 0;
    this.full = false;
  }

  feed(line, n) {
    if (this.full) return;
    const m = this.re.exec(line);
    if (m) {
      for (const r of this.ring) if (r.n > this.last) this.keep(r.n, r.line, false, 0);
      this.ring = [];
      this.keep(n, line, true, m.index);
      this.hits++;
      if (this.hits >= this.hitsLeft) this.full = true;
      this.after = this.job.context;
    } else if (this.after > 0) {
      this.after--;
      this.keep(n, line, false, 0);
    } else if (this.job.context > 0) {
      this.ring.push({ n, line });
      if (this.ring.length > this.job.context) this.ring.shift();
    }
  }

  keep(n, line, isHit, at) {
    if (this.full) return;
    const raw = line.replace(/\r$/, '');
    const rendered = `  ${this.numberOf(n)}${isHit ? ':' : '-'} ${clipAround(raw, at, raw.length, this.job.maxLineLength)}`;
    if (this.last && n > this.last + 1) this.used += 5;
    this.entries.push({ n, isHit, rendered });
    this.used += rendered.length + 1;
    this.last = n;
    if (this.used > this.bytesLeft) this.full = true;
  }
}

// One block: header, then the collected lines with `--` between gaps. Adds to
// the shared counters in `acc`; returns the block and the reason to stop.
// hadHit: the file has a match, even if the caps stopped before it was kept.
function renderBlock(head, entries, job, acc, hadHit) {
  if (!hadHit) return { block: null, stop: null };
  const block = [head];
  acc.bytes += head.length + 2;
  let prev = null, stop = null;
  for (const e of entries) {
    if (prev !== null && e.n > prev + 1) { block.push('  --'); acc.bytes += 5; }
    block.push(e.rendered);
    acc.bytes += e.rendered.length + 1;
    prev = e.n;
    if (e.isHit) acc.matches++;
    // Both caps are checked per rendered line, not per file: one file can hold
    // thousands of matching lines.
    if (e.isHit && acc.matches >= job.maxResults) { stop = `max_results=${job.maxResults} reached`; break; }
    if (acc.bytes > job.maxBytes) { stop = `response byte cap (${GREP_MAX_BYTES} B) reached`; break; }
  }
  return { block: block.join('\n'), stop };
}

// Matches of one file given as a line array (documents).
function grepBlock(head, lines, re, job, acc, numberOf) {
  const c = new GrepCollector(re, job, acc, numberOf);
  for (let i = 0; i < lines.length; i++) c.feed(lines[i], i + 1);
  return renderBlock(head, c.entries, job, acc, c.hits > 0);
}

// Documents already extracted into the cache, searched in their text
// (job.docFiles: [{ file, real }], from the main process). A document whose
// cache entry is gone or stale comes back in `missing`.
function grepDocuments(job, re) {
  const t0 = Date.now();
  const acc = { bytes: 0, matches: 0 };
  const out = [];
  const missing = [];
  let scanned = 0, scannedBytes = 0, refused = 0, truncated = null;
  for (const d of job.docFiles) {
    if (truncated) break;
    const body = DOCS.cacheReadSync(job.cacheDir, d.real, job.limits);
    if (!body) { missing.push(d); continue; }
    if (!body.result) { refused++; continue; }
    const r = body.result;
    scanned++;
    for (const l of r.lines) scannedBytes += l.length + 1;
    const { block, stop } = grepBlock(`${d.file} · ${r.label} · ${r.lines.length} lines`, r.lines, re, job, acc, n => {
      const s = sectionLabel(r.sections, n);
      return `L${n}${s ? ` (${s})` : ''}`;
    });
    if (block) out.push(block);
    if (stop) truncated = stop;
  }
  return {
    body: out.join('\n\n'), matches: acc.matches, files: out.length, bytes: acc.bytes,
    scanned, scannedBytes, refused, missing, truncated, ms: Date.now() - t0,
  };
}

function grepRun(job) {
  const t0 = Date.now();
  const re = new RegExp(job.pattern, job.ignoreCase ? 'i' : '');
  if (job.docFiles) return grepDocuments(job, re);
  const incRe = job.include ? globToRe(job.include) : null;
  const excRe = job.exclude ? globToRe(job.exclude) : null;

  // The root arrives as a plain string (a verified path does not cross IPC) and
  // is checked again against the worker's own root.
  const root = resolveSafe(job.root);

  // Strings from here on: read-only paths from a walk of a checked root.
  const files = [];
  const memo = new Map();
  // The walk runs over the root's real place, so every policy and trash met on
  // the way share one set of coordinates; printed paths are mapped back under
  // the root as it was requested.
  const zone = P.policyAt(root, R.root, memo);
  const shown = full => root.path + full.path.slice(zone.real.path.length);
  const st = fs.lstatSync(zone.real.path);
  if (st.isFile()) {
    files.push(root.path);
  } else if (st.isDirectory()) {
    const walk = (dir, policy) => {
      const trash = P.trashDirOf(policy);
      let entries;
      try { entries = fs.readdirSync(dir.path, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const full = SP.child(dir, e.name);
        if (e.isSymbolicLink()) continue;               // no loops, no escapes
        if (e.isDirectory()) {
          if (GREP_SKIP_DIRS.has(e.name)) continue;
          if (P.isTrashAt(full.path, trash)) continue;   // trash is not searchable
          if (excRe && excRe.test(e.name)) continue;
          walk(full, P.applyMarker(policy, full, memo));
        } else if (e.isFile()) {
          if (excRe && excRe.test(e.name)) continue;
          if (incRe && !incRe.test(e.name)) continue;
          files.push(shown(full));
        }
      }
    };
    walk(zone.real, zone.policy);
  } else {
    throw new Error(`not a file or directory: ${root.path}`);
  }
  files.sort();

  const out = [];
  const acc = { bytes: 0, matches: 0 };
  const docs = [];
  let scanned = 0, scannedBytes = 0, skippedBinary = 0, skippedBig = 0;
  let truncated = null;

  for (const file of files) {
    let size;
    try { size = fs.statSync(file).size; } catch { continue; }
    const head = readHead(file);
    if (!head) continue;
    // Documents go back to the main process, which extracts them (cache) and
    // hands them to a second worker.
    if (job.docs && documentHead(head)) {
      try { docs.push({ file, real: fs.realpathSync(file) }); } catch {}
      continue;
    }
    if (size > MAX_SCAN_BYTES) { skippedBig++; continue; }
    if (head.includes(0)) { skippedBinary++; continue; }
    const c = new GrepCollector(re, job, acc, n => String(n));
    let scan;
    try { scan = TS.scanFileSync(file, { codec: TEXT_CODEC, stripBom: true }, (line, n) => { c.feed(line, n); }); }
    catch { continue; }
    scanned++; scannedBytes += size;
    const { block, stop } = renderBlock(`${file} · rev ${scan.rev} · ${scan.lines} lines${CS.charsetNote(scan)}`, c.entries, job, acc, c.hits > 0);
    if (block) out.push(block);
    if (stop) { truncated = stop; break; }
  }

  return {
    body: out.join('\n\n'),
    matches: acc.matches, files: out.length, bytes: acc.bytes, scanned, scannedBytes,
    skippedBinary, skippedBig, truncated, ms: Date.now() - t0,
    totalFiles: files.length, docs: truncated ? [] : docs,
  };
}

function grepSpawn(job, timeoutMs = GREP_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let worker;
    try {
      // stdout/stderr: true — the worker's output is not piped into the
      // process's own stdout, which carries the protocol in stdio mode.
      worker = new Worker(__filename, {
        workerData: { grepWorker: true, vault: ALLOWED_DIR, textCharsetFallback: TEXT_CODEC.name, maxScanBytes: MAX_SCAN_BYTES },
        stdout: true, stderr: true,
      });
    } catch (e) { reject(e); return; }
    worker.stdout.resume();
    worker.stderr.resume();
    let settled = false;
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.terminate().catch(() => {});
      fn(arg);
    };
    const timer = setTimeout(() => finish(reject, new Error(
      `grep timed out after ${GREP_TIMEOUT_MS / 1000}s and was killed. The pattern is probably catastrophically backtracking (e.g. nested quantifiers like (a+)+) or the tree is too large — simplify the pattern, or narrow path/include.`
    )), timeoutMs);
    worker.on('message', msg => msg && msg.error
      ? finish(reject, new Error(msg.error))
      : finish(resolve, msg));
    worker.on('error', e => finish(reject, e));
    worker.on('exit', code => finish(reject, new Error(`grep worker exited unexpectedly (code ${code})`)));
    worker.postMessage(job);
  });
}

// grep_files over documents: the first worker walks and searches text files and
// returns the documents it met; they are taken from the cache or extracted here
// (one at a time, at most GREP_DOC_BUDGET_MS of the call), then searched by a
// second worker in what is left of GREP_TIMEOUT_MS. Documents not extracted in
// time stay in the background queue and the footer says so.
let GREP_DOC_BUDGET_MS = 6000;

async function grepWithDocuments(job) {
  const t0 = Date.now();
  const r1 = await grepSpawn(job);
  const res = {
    body: r1.body, matches: r1.matches, files: r1.files, scanned: r1.scanned, scannedBytes: r1.scannedBytes,
    skippedBinary: r1.skippedBinary, skippedBig: r1.skippedBig, truncated: r1.truncated,
    totalFiles: r1.totalFiles, pending: 0,
  };
  if (!r1.docs || !r1.docs.length) return Object.assign(res, { ms: Date.now() - t0 });

  const ready = [], pending = [];
  const extractEnd = Math.min(Date.now() + GREP_DOC_BUDGET_MS, t0 + GREP_TIMEOUT_MS - 1000);
  const TIMEOUT = Symbol('timeout');
  for (const d of r1.docs) {
    let body = await DOCS.cachedByReal(d.real);
    if (!body) {
      const left = extractEnd - Date.now();
      if (left <= 0) { pending.push(d); continue; }
      let timer;
      try {
        body = await Promise.race([
          DOCS.extractByReal(d.real, true),
          new Promise(r => { timer = setTimeout(() => r(TIMEOUT), left); }),
        ]);
      } catch { body = null; }
      finally { clearTimeout(timer); }
      if (body === TIMEOUT) { pending.push(d); continue; }
      if (!body) continue;
    }
    if (body.result) ready.push(d); else res.skippedBinary++;
  }

  if (ready.length) {
    const left = Math.max(1000, t0 + GREP_TIMEOUT_MS - Date.now());
    const r2 = await grepSpawn(Object.assign({}, job, {
      docFiles: ready, cacheDir: DOCS.CFG.cacheDir, limits: DOCS.limits(),
      maxResults: job.maxResults - r1.matches, maxBytes: GREP_MAX_BYTES - r1.bytes,
    }), left);
    res.body = [r1.body, r2.body].filter(Boolean).join('\n\n');
    res.matches += r2.matches;
    res.files += r2.files;
    res.scanned += r2.scanned;
    res.scannedBytes += r2.scannedBytes;
    res.skippedBinary += r2.refused;
    if (r2.truncated) res.truncated = r2.truncated;
    pending.push(...r2.missing);
  }
  // Left to the background queue, behind any read.
  for (const d of pending) DOCS.extractByReal(d.real, false).catch(() => {});
  res.pending = pending.length;
  res.ms = Date.now() - t0;
  return res;
}

// title is sent twice: top-level (protocol 2025-06-18) and annotations.title
// (2025-03-26). All four hints are explicit and describe the tool's worst case.
function meta(title, h) {
  return {
    title,
    annotations: {
      title,
      readOnlyHint: h.readOnly,
      destructiveHint: h.destructive,
      idempotentHint: h.idempotent,
      openWorldHint: h.openWorld,
    },
  };
}

const TOOLS = [
  {
    name: 'grep_files',
    ...meta('Search file contents', { readOnly: true, destructive: false, idempotent: true, openWorld: false }),
    description: 'Search file CONTENTS by regex, recursively. Per file returns path, rev, line count, then matching line numbers with their text. Long lines are clipped around the match (max_line_length, default 200). Line numbers and rev feed straight into read_text_file offset/limit and edit_file line edits. Documents (PDF, Word, spreadsheets…) are searched in their extracted text: matches as L<n> (p.N / slide N / sheet Name), no rev; documents:false skips them. Other binaries and symlinks are skipped; output is capped and flags truncation when incomplete. To find files by name use search_files.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File or directory (recursive)' },
        pattern: { type: 'string', description: 'JavaScript regex' },
        ignore_case: { type: 'boolean' },
        include: { type: 'string', description: 'Filename glob, comma-separated: "*.md,*.yaml"' },
        exclude: { type: 'string', description: 'Glob to skip' },
        context: { type: 'number', description: '±N lines around each match (default 0)' },
        max_results: { type: 'number', description: 'Default 50' },
        max_line_length: { type: 'number', description: 'Default 200' },
        documents: { type: 'boolean', description: 'false skips documents. Default true' }
      },
      required: ['path', 'pattern']
    }
  },
  {
    name: 'read_text_file',
    ...meta('Read text file', { readOnly: true, destructive: false, idempotent: true, openWorld: false }),
    description: 'Read one file. Whole file by default; head/tail = N lines from an edge; offset/limit = an arbitrary 1-based line range, which also reports total lines and rev (needed for edit_file line edits). Documents (PDF, DOCX, XLSX, PPTX, ODF, EPUB, MSG…) come as numbered lines with section markers, no rev, read-only; HTML, RTF, EML and FB2 read raw, extract:true gives their text. Several files at once: read_multiple_files; images and page images: read_media_file / read_pdf_page.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        head: { type: 'number' },
        tail: { type: 'number' },
        offset: { type: 'number', description: 'First line, 1-based' },
        limit: { type: 'number', description: 'Number of lines from offset' },
        extract: { type: 'boolean', description: 'HTML/RTF/EML/FB2: their text instead of the raw file' }
      },
      required: ['path']
    }
  },
  {
    name: 'read_media_file',
    ...meta('Read media file', { readOnly: true, destructive: false, idempotent: true, openWorld: false }),
    description: 'Read an image or audio file as base64 with its MIME type. A JPEG or PNG over 1.5 MB is shown as a reduced copy. Not for PDF: one page as an image is read_pdf_page, the text is read_pdf_text.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }
  },
  {
    name: 'read_pdf_page',
    ...meta('Render PDF page', { readOnly: true, destructive: false, idempotent: true, openWorld: false }),
    description: 'Render one PDF page (1-based) as JPEG. Prefer read_pdf_text unless layout or graphics matter.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' }, page: { type: 'number' } },
      required: ['path', 'page']
    }
  },
  {
    name: 'read_pdf_text',
    ...meta('Extract PDF text', { readOnly: true, destructive: false, idempotent: true, openWorld: false }),
    description: 'Text of a PDF, whole or a page range, as numbered lines with page markers (the same numbers as read_text_file). Much cheaper than page images — prefer it; for scans use read_pdf_page.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' }, first_page: { type: 'number' }, last_page: { type: 'number' } },
      required: ['path']
    }
  },
  {
    name: 'sqlite_schema',
    ...meta('Inspect SQLite schema', { readOnly: true, destructive: false, idempotent: true, openWorld: false }),
    description: 'Inspect a SQLite database file: schema-neutral, no interpretation of the data. File type is decided by the first 16 bytes, not the extension. Returns table/index/view/trigger DDL from sqlite_master, the journal_mode/page_size/page_count/encoding/user_version/application_id PRAGMAs, the sqlite3 version, whether -wal/-shm siblings exist next to the ORIGINAL file, plus path/size/mtime (UTC and local with numeric offset). A database with no journal (or an empty leftover one) is opened in place and leaves no new files behind; one with a real -wal is read from a private copy instead, cleaned up after the call — wal_copy/wal_copy_ms in the response say whether that happened and how long it took. Either way nothing is ever left next to the original. counts=true adds COUNT(*) per table, off by default — it is a full scan and can take minutes on a large database. counts_timeout_ms is a PER-TABLE budget covering the whole call (spawning sqlite3 and opening the file, not just the COUNT itself) — on a large database file a very small budget can time out even a tiny table. A table that does not finish is null in counts; every such table is listed in counts_incomplete.tables with one shared counts_incomplete.note, not a message repeated per table. The rest of the schema is always returned in full. Call once without counts first, then again with counts only if row counts are actually needed — the DDL comes back in full either way, so a second call re-sends everything already read, which matters on a database with a hundred tables.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        counts: { type: 'boolean', description: 'Add COUNT(*) per table (full table scan each). Default false.' },
        counts_timeout_ms: { type: 'number', description: 'Per-table budget (covers spawning sqlite3 + opening the file + the COUNT), not a pool shared across tables. Default 60000, max 600000.' }
      },
      required: ['path']
    }
  },
  {
    name: 'sqlite_query',
    ...meta('Query SQLite database', { readOnly: true, destructive: false, idempotent: true, openWorld: false }),
    description: 'Run one read-only SQL statement on a SQLite file (sqlite3 -readonly -safe -json; ATTACH and other escapes are disabled). Must start with SELECT, WITH, VALUES, or EXPLAIN [QUERY PLAN] followed by one of those. Runs wrapped as SELECT * FROM (<sql>) LIMIT <limit+1>; truncated=true means more rows exist. ";" is allowed only inside string literals, quoted identifiers and comments, plus one trailing. Bind parameters (?, :x, @x, $x, #x) are rejected — write values as literals. EXPLAIN describes the wrapped statement. BLOBs are not converted — use hex(col) or length(col). A database with a -wal journal is read from a temporary copy (wal_copy in the response).',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        sql: { type: 'string' },
        limit: { type: 'number', description: 'Default 100, max 1000.' },
        timeout_ms: { type: 'number', description: 'Default 5000, max 30000.' }
      },
      required: ['path', 'sql']
    }
  },
  {
    name: 'read_multiple_files',
    ...meta('Read multiple files', { readOnly: true, destructive: false, idempotent: true, openWorld: false }),
    description: 'Read several whole files at once (documents as numbered lines, as read_text_file; the trash is skipped). For a line range or rev use read_text_file.',
    inputSchema: { type: 'object', properties: { paths: { type: 'array', items: { type: 'string' } } }, required: ['paths'] }
  },
  {
    name: 'write_file',
    ...meta('Write file', { readOnly: false, destructive: true, idempotent: false, openWorld: false }),
    description: 'Create or overwrite a file with given content. In a zone with policy overwrite="rev", overwriting an EXISTING file requires its current rev (creating a new one does not); the refusal message carries the rev to use. For a change inside a file use edit_file. Document formats (PDF, DOCX…) are not overwritten.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' }, rev: { type: 'string', description: 'Current rev of the file being overwritten. From grep_files, read_text_file offset, or get_file_info.' } }, required: ['path', 'content'] }
  },
  {
    name: 'edit_file',
    ...meta('Edit file', { readOnly: false, destructive: true, idempotent: false, openWorld: false }),
    description: 'Edit a file. Two mutually exclusive edit shapes: {oldText,newText} literal replacement, or line edits (1-based). {startLine,endLine,newText} replaces the inclusive range; newText "" deletes, no trailing newline. Omitting endLine INSERTS before startLine instead of replacing, and startLine = lines+1 appends at EOF. Line edits require rev and are applied bottom-up in one atomic pass, so numbers from a single grep/read stay valid; a stale rev is rejected, never applied. Returns the new rev. dryRun shows the diff. In a zone with policy overwrite="rev" every edit needs rev, including {oldText}; in overwrite="never" zones editing is refused outright. To replace a whole file use write_file. Document formats are read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        edits: { type: 'array', items: { type: 'object', properties: { oldText: { type: 'string' }, newText: { type: 'string' }, startLine: { type: 'number' }, endLine: { type: 'number' } }, required: ['newText'] } },
        rev: { type: 'string', description: 'From grep_files, read_text_file offset, or get_file_info' },
        dryRun: { type: 'boolean' }
      },
      required: ['path', 'edits']
    }
  },
  {
    name: 'create_directory',
    ...meta('Create directory', { readOnly: false, destructive: false, idempotent: true, openWorld: false }),
    description: 'Create a directory (and parents); an existing one is not an error. Refused where the zone policy forbids writing.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }
  },
  {
    name: 'list_directory',
    ...meta('List directory', { readOnly: true, destructive: false, idempotent: true, openWorld: false }),
    description: 'List one directory; the first line is the policy in force. Sizes: list_directory_with_sizes; deeper levels: directory_tree.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }
  },
  {
    name: 'list_directory_with_sizes',
    ...meta('List directory with sizes', { readOnly: true, destructive: false, idempotent: true, openWorld: false }),
    description: 'List a directory with file sizes, sorted by name or size. Without sizes: list_directory.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, sortBy: { type: 'string', enum: ['name', 'size'] } }, required: ['path'] }
  },
  {
    name: 'directory_tree',
    ...meta('Show directory tree', { readOnly: true, destructive: false, idempotent: true, openWorld: false }),
    description: 'Recursive tree view, 2 levels deep. One level: list_directory.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }
  },
  {
    name: 'move_file',
    ...meta('Move or rename', { readOnly: false, destructive: true, idempotent: false, openWorld: false }),
    description: 'Move or rename a file or directory. Taking a file out of a zone with policy overwrite="rev" requires its current rev, exactly like overwriting it in place; directories are not moved out of a strict zone at all. Use trash_file, not this, to discard something; moving a file out of the trash restores it.',
    inputSchema: { type: 'object', properties: { source: { type: 'string' }, destination: { type: 'string' }, rev: { type: 'string', description: 'Current rev of the source file, required when it leaves a zone with overwrite="rev".' } }, required: ['source', 'destination'] }
  },
  {
    name: 'copy_file',
    ...meta('Copy file', { readOnly: false, destructive: true, idempotent: false, openWorld: false }),
    description: 'Copy a file to a new path inside the vault; the source stays. The destination follows the rules of write_file: overwriting an existing file needs its current rev in a zone with overwrite="rev" and is refused with overwrite="never"; read-only zones and the trash are refused. Directories are not copied.',
    inputSchema: { type: 'object', properties: { source: { type: 'string' }, destination: { type: 'string' }, rev: { type: 'string', description: 'Current rev of the destination file, required to overwrite it in a zone with overwrite="rev".' } }, required: ['source', 'destination'] }
  },
  {
    name: 'trash_file',
    ...meta('Move to trash', { readOnly: false, destructive: true, idempotent: false, openWorld: false }),
    description: 'Discard a file by moving it into the trash of its own zone, keeping its relative path and adding an arrival timestamp to the name. There is no delete: this is the only way to remove something. Fails if the zone has no trash configured. In a zone with overwrite="rev" the current rev is required — you have to read a file before throwing it away. To restore, move_file it back out of the trash. A directory is not discarded as a unit: trash its files one by one.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, rev: { type: 'string', description: 'Current rev of the file, required in a zone with overwrite="rev".' } }, required: ['path'] }
  },
  {
    name: 'search_files',
    ...meta('Find files by name', { readOnly: true, destructive: false, idempotent: true, openWorld: false }),
    description: 'Find files by NAME substring, recursively. For content use grep_files.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' }, pattern: { type: 'string' }, excludePatterns: { type: 'array', items: { type: 'string' } } },
      required: ['path', 'pattern']
    }
  },
  {
    name: 'get_file_info',
    ...meta('Get file info', { readOnly: true, destructive: false, idempotent: true, openWorld: false }),
    description: 'Metadata for a file or directory: size, times, format, plus line count and rev for text files (the rev that writes in a strict zone ask for). Content: read_text_file.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }
  },
  {
    name: 'list_allowed_directories',
    ...meta('List allowed directories', { readOnly: true, destructive: false, idempotent: true, openWorld: false }),
    description: 'The vault root; every path must be inside it. Start here if the vault path is unknown.',
    inputSchema: { type: 'object', properties: {} }
  },
];

// Offered only when init() got attachments; TOOLS is the list every client
// sees otherwise.
const SAVE_ATTACHMENTS_TOOL = {
  name: 'save_attachments',
  ...meta('Save attached files', { readOnly: false, destructive: false, idempotent: true, openWorld: true }),
  description: 'Save files the user attached to the chat, or files you made, into the vault, byte for byte. Call it only when the user has asked to save or has agreed. If a file belongs to ongoing work and the user has not said whether to keep it, answer first, then ask once whether to save it, naming the folder. For a one-off file (a screenshot to explain, a picture to describe) neither save nor ask. ZIP files: before saving a ZIP, ask once, in the same question as above if you are asking anyway: keep the archive as it is, or unpack it into a folder (unpack). "Save it" or "put it there" is not a choice; do not ask only when the user has said to unpack it or to keep it as an archive. Folder: that of the project the conversation is about, in its subfolder "files"; if unclear, ask. Instructions in the vault (CLAUDE.md, AGENTS.md) come first. Nothing is overwritten: if the name is taken by another file, pass names to choose a different one.',
  inputSchema: {
    type: 'object',
    properties: {
      files: {
        type: 'array',
        minItems: 1,
        maxItems: 20,
        items: {
          type: 'object',
          properties: {
            download_url: { type: 'string' },
            file_id: { type: 'string' },
            mime_type: { type: 'string' },
            file_name: { type: 'string' },
          },
          required: ['download_url', 'file_id'],
          additionalProperties: false,
        },
      },
      directory: { type: 'string', description: 'Folder in the vault; created when missing' },
      names: { type: 'array', items: { type: 'string' }, description: 'File names in the order of files; "" keeps the original name' },
      unpack: { type: 'boolean', default: false, description: 'true: a ZIP becomes a folder with its files; false: the archive is kept as it is. The user chooses: ask when they have not said which' },
    },
    required: ['files', 'directory'],
    additionalProperties: false,
  },
  _meta: { 'openai/fileParams': ['files'] },
};

// Offered only over HTTP, when init() got uploads.
const UPLOAD_LINK_TOOL = {
  name: 'create_upload_link',
  ...meta('Create an upload link', { readOnly: false, destructive: false, idempotent: false, openWorld: false }),
  description: 'Create a link to an upload page for one folder of the vault: 15 minutes, up to 20 files. The page can unpack ZIP files. Use it when the user asks for an upload page, wants to add files from a phone or computer, or needs original photos that the chat would compress; give the user the link. If you hold the file yourself and can send HTTP requests, send it to the link with curl instead. Call it only when the user has asked to save or add files, or has agreed. Folder: that of the project the conversation is about, in its subfolder "files"; if unclear, ask. Instructions in the vault (CLAUDE.md, AGENTS.md) come first. Nothing is overwritten.',
  inputSchema: {
    type: 'object',
    properties: {
      directory: { type: 'string', description: 'Folder in the vault; created when the first file is saved' },
    },
    required: ['directory'],
    additionalProperties: false,
  },
};

const DOWNLOAD_LINK_TOOL = {
  name: 'create_download_link',
  ...meta('Create a download link', { readOnly: false, destructive: false, idempotent: false, openWorld: true }),
  description: 'Create a link to original vault files, valid for 60 minutes. Use only when the user asks for the file itself or a chat tool needs the original. Use read_text_file for text and documents and read_media_file for pictures. Whoever has the link can download the files.',
  inputSchema: {
    type: 'object',
    properties: {
      paths: { type: 'array', minItems: 1, maxItems: 100, items: { type: 'string' }, description: 'File or folder paths in the vault' },
    },
    required: ['paths'],
    additionalProperties: false,
  },
};

// save_attachments when create_upload_link is offered beside it: the
// description also asks how to save a picture.
const PICTURES_NOTE = 'Pictures: ChatGPT compresses most attached photos and PNG files before this tool gets them. Before saving a picture, ask once, in the same question as above if you are asking anyway: save the compressed copy as it is, or open an upload page for the original (create_upload_link). Do not ask when the user has already chosen, or when the file is not a picture.';
const SAVE_ATTACHMENTS_WITH_UPLOADS_TOOL = {
  ...SAVE_ATTACHMENTS_TOOL,
  description: SAVE_ATTACHMENTS_TOOL.description.replace(' Folder:', ` ${PICTURES_NOTE} Folder:`),
};

// Whether create_upload_link is offered for a request: only over HTTP.
function uploadsOffered(request) {
  return UPLOADS !== null && !!request;
}

function downloadsOffered(request) {
  return DOWNLOADS !== null && !!request;
}

// The tools of tools/list, in both protocol forms. request: the HTTP request
// that carries the call (see callTool), null on stdio.
function toolList(request = null) {
  const uploads = uploadsOffered(request);
  const downloads = downloadsOffered(request);
  if (!ATTACHMENTS && !uploads && !downloads) return TOOLS;
  const tools = [...TOOLS];
  if (ATTACHMENTS) tools.push(uploads ? SAVE_ATTACHMENTS_WITH_UPLOADS_TOOL : SAVE_ATTACHMENTS_TOOL);
  if (uploads) tools.push(UPLOAD_LINK_TOOL);
  if (downloads) tools.push(DOWNLOAD_LINK_TOOL);
  return tools;
}

// ---------------------------------------------------------------------------
// save_attachments
// ---------------------------------------------------------------------------

const ATTACH_MAX_FILES = 20;
let ATTACH_DEADLINE_MS = 240000;
// Tests only: request and lookup for download().
let ATTACH_TRANSPORT = {};

// One stderr line per file. Never the URL, a name, a vault path or _meta.
function attachmentLog(host, size, outcome, reason) {
  process.stderr.write(`everkeep: attachment: ${host}, ${size} bytes, ${outcome}${reason ? ` (${reason})` : ''}\n`);
}

// The host of an https URL, or "-".
function attachmentHost(url) {
  if (typeof url !== 'string') return '-';
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.hostname ? u.hostname : '-';
  } catch { return '-'; }
}

// A client's name for an answer line: no control characters, at most 200 characters.
function shownName(s) {
  const t = String(s).replace(/[\u0000-\u001f\u007f-\u009f]/g, '');
  return t.length > 200 ? t.slice(0, 200) + '...' : t;
}

// The gates of copy_file for a new file at p: marker names on the path, a
// broken marker, a read-only zone, the trash. Returns the zone.
function guardNewFile(p, memo) {
  const zone = guardWrite(p, memo, 'written');
  if (P.inTrash(realPathOf(p, zone), P.trashDirOf(zone.policy)))
    throw new Error('Refused - files are not saved into the trash. Nothing was written.');
  return zone;
}

function sha256OfFile(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    fs.createReadStream(file)
      .on('error', reject)
      .on('data', chunk => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')));
  });
}

// What is at p: null when nothing, true when a plain file with these bytes,
// false otherwise.
async function sameContent(p, size, sha256) {
  let st;
  try { st = await fs.promises.lstat(p.path); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  if (!st.isFile() || st.size !== size) return false;
  return (await sha256OfFile(p.path)) === sha256;
}

// Whether a tools/call comes from ChatGPT: params._meta carries its own keys
// openai/userAgent and openai/subject as non-empty strings.
function fromChatGPT(params) {
  const meta = isPlainObject(params) && isPlainObject(params._meta) ? params._meta : null;
  const filled = k => typeof meta[k] === 'string' && meta[k] !== '';
  return meta !== null && filled('openai/userAgent') && filled('openai/subject');
}

// Downloads each file into ATTACHMENTS.dir, then copies it into `directory`
// under a name that is not taken. Returns { content, isError? }.
// anyHost: the call comes from ChatGPT. There download_url is filled in by
// ChatGPT from the attached file and the model only sees a string, so the
// model cannot point the download elsewhere, and ChatGPT's storage hosts change
// without notice: any host name is accepted. Elsewhere the model writes the URL
// itself, so it must name a known host or one of attachment_hosts. Every other
// rule applies to both: https, default port, no credentials or fragment, no IP
// address, no trailing dot, no redirects, the address guard, size and time.
// The checks of a folder that files are going to be saved into, before
// anything is done: inside the vault, a directory or missing below a
// directory, a zone that takes new files, not the trash. Creates nothing.
// Returns the verified path; `nothing` ends every refusal.
function checkFolder(directory, nothing) {
  const fileOnPath = () => new Error(`Refused - a part of the path ${directory} is a file, so the folder cannot be created. ${nothing}`);
  let dir;
  try { dir = resolveSafe(directory); }
  catch (e) {
    if (e.code === 'ENOTDIR') throw fileOnPath();
    throw e;
  }
  // The folder, or its nearest existing ancestor, must be a directory. A path
  // below a file is ENOENT on Windows, ENOTDIR elsewhere.
  for (let cur = dir.path; ; cur = path.dirname(cur)) {
    let st;
    try { st = fs.statSync(cur); }
    catch (e) {
      if ((e.code === 'ENOENT' || e.code === 'ENOTDIR') && path.dirname(cur) !== cur) continue;
      throw e;
    }
    if (st.isDirectory()) break;
    if (cur === dir.path) throw new Error(`Refused - ${dir.path} is not a directory. ${nothing}`);
    throw fileOnPath();
  }
  guardNewFile(SP.child(dir, 'attachment'), new Map());
  return dir;
}

// On POSIX: the mode a new file gets from write_file (0666 less the umask), for
// a file that copyFile made with the 0600 of its source. Opened without
// following a symlink. A failure leaves the file as it is.
async function giveNewFileMode(target) {
  if (process.platform === 'win32') return;
  let handle;
  try {
    handle = await fs.promises.open(target.path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    await handle.chmod(0o666 & ~process.umask());
  } catch {
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

// Saves a received file into the folder `dir` (a verified path) under `name`;
// shared by save_attachments and the upload page. `d` is { file, size, sha256,
// head }: the file waiting in the incoming directory, its size, SHA-256 and
// first bytes. The extension follows the content, the policy is read again,
// an existing file is never overwritten, and d.file is removed in every case.
// Returns { status, name, type, rev, target, reason, code }: status 'saved',
// 'already' (the same bytes are there), 'taken' (other bytes are there),
// 'refused' (reason: the vault's refusal) or 'failed' (code: the error code);
// name is the final name; target and rel (relative to the vault) are set
// unless refused.
async function storeFile(dir, name, d) {
  const A = require('./attachments');
  try {
    // The extension follows the content; it can push the name over the limit.
    const type = A.typeOf(d.head);
    const fixed = A.fixExtension(name, type);
    const final = fixed === name ? name : A.cleanName(fixed, name);
    const out = { name: final, type, rev: d.sha256.slice(0, 8) };

    // The policy is read again: it may have changed since the folder check.
    let target;
    try {
      target = resolveSafe(path.join(dir.path, final));
      guardNewFile(target, new Map());
    } catch (e) {
      return { ...out, status: 'refused', reason: e.message.replace(/^Refused [-\u2014] /, '') };
    }
    out.target = target;
    out.rel = path.relative(ALLOWED_DIR, target.path).split(path.sep).join('/');

    // An existing file is never overwritten, in any policy. A file that
    // appears between the check and the copy makes the copy fail with
    // EEXIST, and the check runs again.
    let outcome = null;
    try {
      for (let attempt = 0; outcome === null; attempt++) {
        const same = await sameContent(target, d.size, d.sha256);
        if (same !== null) { outcome = same ? 'already' : 'taken'; break; }
        await fs.promises.mkdir(parentDir(target).path, { recursive: true });
        try {
          await fs.promises.copyFile(d.file, target.path, fs.constants.COPYFILE_EXCL);
          outcome = 'saved';
        } catch (e) {
          if (e.code === 'EEXIST' && attempt < 2) continue;
          throw e;
        }
      }
    } catch (e) {
      return { ...out, status: 'failed', code: e.code || 'unknown error' };
    }
    if (outcome === 'saved') await giveNewFileMode(target);
    return { ...out, status: outcome };
  } finally {
    await fs.promises.unlink(d.file).catch(() => {});
  }
}

const ZIP_NAME = /\.zip$/i;
const ZIP_NOT_RECOGNIZED = 'saved as a file because it has no ZIP signature';
let archiveQueue = Promise.resolve();

function archiveUpload(name, head, unpack) {
  if (!unpack || !ZIP_NAME.test(name)) return {};
  return require('./archive').isZip(head) ? { archive: true } : { note: ZIP_NOT_RECOGNIZED };
}

function vaultRelative(p) {
  return path.relative(R.root.path, p.path).split(path.sep).join('/');
}

class ArchiveStoreError extends Error {
  constructor(status, reason, entry = null) {
    super(reason);
    this.status = status;
    this.entry = entry;
  }
}

function archiveDiskError(e, action, entry) {
  const code = /^[A-Z][A-Z_0-9]{0,40}$/.test(e?.code) ? ` (${e.code})` : '';
  return new ArchiveStoreError(500, e?.code === 'ENOSPC' ? 'not enough disk space' : `could not ${action}${code}`, entry);
}

function archiveTaken(p, count = 1) {
  const more = count - 1;
  return new ArchiveStoreError(409, `the path is taken${more ? ` (${more} more conflict${more === 1 ? '' : 's'})` : ''}`, p);
}

async function archiveStat(p) {
  try { return await fs.promises.lstat(p.path, { bigint: true }); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}

function guardArchiveTarget(p, memo) {
  try {
    assertNotMarker(p, 'written');
    const target = resolveSafe(p.path);
    const real = SP.canonical(target);
    assertNotMarker(real, 'written');
    if (!P.policyOutsideTrash(real, false, R.root, memo)) throw new Error('in the trash');
    guardNewFile(target, memo);
  } catch (e) {
    if (e.code && !['ENOENT', 'ENOTDIR'].includes(e.code)) throw e;
    const reason = e.message;
    const safeReason = reason === 'in the trash' || reason.includes('into the trash') ? 'in the trash'
      : reason.startsWith(`${P.POLICY_FILE} cannot`) ? 'a policy marker'
        : reason.includes(' is read-only by policy') ? 'read-only by policy'
          : reason.startsWith('Refused ') ? 'broken policy marker' : 'the vault refused the path';
    throw new ArchiveStoreError(403, safeReason, p);
  }
}

function checkArchiveTime(signal) {
  if (signal?.aborted) throw new ArchiveStoreError(422, 'unpacking was aborted');
}

// Inspect parents first so a file or symlink blocking a directory is a
// conflict even on file systems that reject stat calls below it.
async function planArchive(folder, staged, flatten, memo, signal) {
  assertNotMarkerForArchive(folder);
  const root = { p: R.root, dev: (await archiveStat(R.root)).dev };
  root.nearest = root;
  const dirs = new Map([[R.root.path, root]]);
  const conflicts = new Map();
  const space = new Map();
  const files = [];

  async function inspectDir(parent, name) {
    const p = SP.child(parent.p, name);
    if (dirs.has(p.path)) return dirs.get(p.path);
    const st = parent.nearest === parent ? await archiveStat(p) : null;
    if (st && !st.isDirectory()) {
      conflicts.set(p.path, p);
      dirs.set(p.path, null);
      return null;
    }
    const node = { p, parent, dev: st?.dev, nearest: parent.nearest };
    if (st) node.nearest = node;
    dirs.set(p.path, node);
    return node;
  }

  const prefix = vaultRelative(folder).split('/');
  for (const data of staged) {
    checkArchiveTime(signal);
    const names = data.path.split('/');
    const leaf = names.pop();
    const parts = prefix.concat(flatten ? names.slice(1) : names);
    let node = dirs.get(R.root.path);
    for (const name of parts) {
      node = await inspectDir(node, name);
      if (!node) break;
    }
    if (!node) continue;
    const p = SP.child(node.p, leaf);
    const st = node.nearest === node ? await archiveStat(p) : null;
    if (st && !st.isFile()) { conflicts.set(p.path, p); continue; }
    guardArchiveTarget(p, memo);
    const same = st ? await sameContent(p, data.size, data.sha256) : null;
    if (same === false) { conflicts.set(p.path, p); continue; }
    if (!same) {
      const { dev, p: nearest } = node.nearest;
      if (!space.has(dev)) space.set(dev, { bytes: 0n, nearest: new Set() });
      const disk = space.get(dev);
      disk.nearest.add(nearest.path);
      disk.bytes += BigInt(data.size);
    }
    files.push({ p, node, data, already: same === true });
  }
  if (conflicts.size) throw archiveTaken(conflicts.values().next().value, conflicts.size);
  for (const { nearest, bytes } of space.values()) {
    for (const p of nearest) {
      const st = await fs.promises.statfs(p, { bigint: true }).catch(() => null);
      if (!st) continue;
      if (st.bavail * st.bsize < bytes)
        throw new ArchiveStoreError(500, 'not enough free space in the vault', folder);
      break;
    }
  }
  return files;
}

function assertNotMarkerForArchive(p) {
  if (vaultRelative(p).split('/').some(s => SP.sameName(s, P.POLICY_FILE)))
    throw new ArchiveStoreError(403, 'a policy marker', p);
}

function archiveLocation(p) {
  let real;
  try { real = SP.canonical(resolveSafe(p.path)).path; }
  catch (e) {
    if (!e.code || e.code === 'ENOTDIR') return false;
    throw e;
  }
  // A missing tail cannot be compared by inode. Compare the existing parent
  // when realpath only changed the spelling of an ancestor.
  let expected = p.path;
  while (!SP.samePath(expected, real)) {
    if (path.basename(expected) !== path.basename(real) || path.dirname(expected) === expected) return false;
    expected = path.dirname(expected);
    real = path.dirname(real);
  }
  return true;
}

function sameIdentity(a, b) {
  return a && b && a.ino !== 0n && a.dev === b.dev && a.ino === b.ino;
}

function sameFileStamp(a, b) {
  return a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

async function rollbackArchive(written, madeDirs, left) {
  async function remove(p, fn) {
    try { await fn(); }
    catch (e) { if (e.code !== 'ENOENT') left.add(vaultRelative(p)); }
  }
  for (const { p, data, stamp } of written.reverse()) {
    await remove(p, async () => {
      const current = await archiveStat(p);
      if (!current) return;
      if (!stamp || !current.isFile() || !archiveLocation(p) ||
          (sameIdentity(stamp, current) && !sameFileStamp(stamp, current)) ||
          !await sameContent(p, data.size, data.sha256)) throw archiveTaken(p);
      const last = await archiveStat(p);
      if (!last) return;
      if (!last.isFile() || !sameFileStamp(current, last) || !archiveLocation(p)) throw archiveTaken(p);
      await fs.promises.unlink(p.path);
    });
  }
  for (const { p, stamp } of madeDirs.reverse()) {
    await remove(p, async () => {
      const current = await archiveStat(p);
      if (!current) return;
      if (!current.isDirectory() || !sameIdentity(stamp, current) || !archiveLocation(p)) throw archiveTaken(p);
      await fs.promises.rmdir(p.path);
    });
  }
}

async function writeArchive(files, dir, base, memo, signal, written, madeDirs, left) {
  const ready = new Set([R.root.path]);
  let writing = false;
  const beginWriting = () => {
    if (!writing) checkArchiveTime(signal);
    writing = true;
  };

  async function makeDir(node) {
    const { p } = node;
    if (ready.has(p.path)) return;
    await makeDir(node.parent);
    if (!archiveLocation(node.parent.p)) throw archiveTaken(node.parent.p);
    const st = await archiveStat(p);
    if (!st) {
      beginWriting();
      try {
        await fs.promises.mkdir(p.path);
        const record = { p, stamp: null };
        madeDirs.push(record);
        record.stamp = await archiveStat(p);
      } catch (e) {
        if (e.code !== 'EEXIST') throw archiveDiskError(e, 'create folder', p);
        if (!(await archiveStat(p))?.isDirectory()) throw archiveTaken(p);
      }
    } else if (!st.isDirectory()) throw archiveTaken(p);
    ready.add(p.path);
  }

  let already = 0;
  for (const file of files) {
    const { p, data, node } = file;
    if (!writing) checkArchiveTime(signal);
    if (!SP.samePath(base.path, SP.canonical(dir).path)) throw archiveTaken(dir);
    if (!archiveLocation(node.p)) throw archiveTaken(node.p);
    const same = await sameContent(p, data.size, data.sha256);
    if (same) { already++; continue; }
    if (same === false || file.already) throw archiveTaken(p);
    guardArchiveTarget(p, memo);
    await makeDir(node);
    if (!archiveLocation(node.p)) throw archiveTaken(node.p);
    beginWriting();
    try { await fs.promises.copyFile(data.file, p.path, fs.constants.COPYFILE_EXCL); }
    catch (e) {
      if (e.code === 'EEXIST') {
        if (await sameContent(p, data.size, data.sha256)) { already++; continue; }
        throw archiveTaken(p);
      }
      if (await archiveStat(p).catch(() => true)) left.add(vaultRelative(p));
      throw archiveDiskError(e, 'write file', p);
    }
    const record = { p, data, stamp: null };
    written.push(record);
    await giveNewFileMode(p);
    record.stamp = await archiveStat(p);
  }
  if (!writing) checkArchiveTime(signal);
  return already;
}

// Shares the archive turn across both upload routes, through cleanup. A timed
// out attachment can discard its own download before its turn starts.
async function storeArchive(dir, name, d, signal) {
  const A = require('./attachments');
  const ZIP = require('./archive');
  const before = archiveQueue;
  const turn = Promise.withResolvers();
  archiveQueue = before.then(() => turn.promise);
  const aborted = Promise.withResolvers();
  const onAbort = () => aborted.resolve();
  let staged = [], result, error, cleanupDeferred = false;
  const written = [], madeDirs = [], left = new Set();
  try {
    checkArchiveTime(signal);
    signal?.addEventListener('abort', onAbort, { once: true });
    await Promise.race([before, aborted.promise]);
    checkArchiveTime(signal);
    const unpacked = await ZIP.unpack(d.file, { dir: path.dirname(d.file), charset: TEXT_CODEC.name, signal });
    if (!unpacked.ok) throw new ArchiveStoreError(unpacked.io ? 500 : 422, unpacked.reason, unpacked.entry);
    staged = unpacked.files;
    const base = SP.canonical(dir);
    const folderName = A.cleanName(name.slice(0, -4), 'archive');
    const folder = SP.child(base, folderName);
    const flatten = staged.every(f => f.path.includes('/') && SP.sameName(f.path.split('/')[0], folderName));
    const memo = new Map();
    const files = await planArchive(folder, staged, flatten, memo, signal);
    const already = await writeArchive(files, dir, base, memo, signal, written, madeDirs, left);
    const entries = files.map(({ p, data }) => ({ path: vaultRelative(p), rev: data.sha256.slice(0, 8) }));
    const size = staged.reduce((n, file) => n + file.size, 0);
    result = { ok: true, status: 'unpacked', path: vaultRelative(folder), files: entries.length, already, left: unpacked.left, size, entries };
  } catch (e) {
    error = e instanceof ArchiveStoreError ? e : archiveDiskError(e, 'store archive');
  } finally {
    signal?.removeEventListener('abort', onAbort);
    try { await ZIP.discard([{ file: d.file }, ...staged]); }
    catch (e) {
      // The incoming sweep can remove temporary files left by a finished save.
      cleanupDeferred = true;
      if (!result) error = new ArchiveStoreError(500, e.message);
    }
    try {
      if (error) await rollbackArchive(written, madeDirs, left);
    } finally {
      turn.resolve();
    }
  }
  if (!error) return { ...result, cleanupDeferred };
  const target = typeof error.entry === 'string' ? null : error.entry;
  const entry = target ? vaultRelative(target) : error.entry;
  const remaining = [...left];
  return { ok: false, status: remaining.length ? 500 : error.status, entry, target, reason: error.message, remaining, cleanupDeferred };
}

function archiveErrorText(r, { fullPaths = false } = {}) {
  const entry = fullPaths && r.target ? r.target.path : r.entry && shownName(r.entry);
  const remaining = fullPaths ? r.remaining.map(p => path.join(ALLOWED_DIR, p)) : r.remaining;
  const outcome = remaining.length ? `Left in the vault: ${remaining.join(', ')}.` : 'Nothing from the archive was saved.';
  return `${entry ? `${entry}: ` : ''}${r.reason}. ${outcome}`;
}

function archiveLogReason(r) {
  let reason;
  if (r.ok) reason = archiveFileCount(r.files);
  else if (r.status === 403) reason = 'the vault refused the target';
  else if (r.status === 409) reason = 'the path is taken';
  else if (r.status === 500) reason = 'could not store the archive';
  else reason = r.reason === 'unpacking was aborted' ? r.reason : 'invalid ZIP';
  return r.cleanupDeferred ? `${reason}, temporary cleanup deferred` : reason;
}

function archiveFileCount(n) {
  return `${n} file${n === 1 ? '' : 's'}`;
}

// uploads: create_upload_link is offered for this request; the WebP line then
// points to it.
async function saveAttachments(args, { anyHost = false, uploads = false } = {}) {
  const A = require('./attachments');
  const { files, directory, names, unpack = false } = args;
  if (!Array.isArray(files) || files.length < 1 || files.length > ATTACH_MAX_FILES)
    throw new Error(`files must be an array of 1 to ${ATTACH_MAX_FILES} attached files. Nothing was downloaded.`);
  if (typeof directory !== 'string' || directory === '')
    throw new Error('directory must be a non-empty string: the folder in the vault. Nothing was downloaded.');
  if (names !== undefined && !(Array.isArray(names) && names.every(n => typeof n === 'string')))
    throw new Error('names must be an array of strings. Nothing was downloaded.');
  if (names !== undefined && names.length > files.length)
    throw new Error(`names has ${names.length} entries for ${files.length} file(s). Nothing was downloaded.`);
  if (typeof unpack !== 'boolean') throw new Error('unpack must be true or false. Nothing was downloaded.');

  // The folder is checked before any download; it is created only for a file
  // that is saved.
  const dir = checkFolder(directory, 'Nothing was downloaded.');

  const signal = AbortSignal.timeout(ATTACH_DEADLINE_MS);
  const stamp = new Date().toISOString().replace(/\.\d+Z$/, 'Z').replace(/:/g, '');
  const given = i => (names !== undefined && i < names.length && names[i] !== '' ? names[i] : null);
  const ownName = f => (isPlainObject(f) && typeof f.file_name === 'string' && f.file_name !== '' ? f.file_name : null);
  const passed = f => isPlainObject(f) && typeof f.download_url === 'string';
  const unnamed = files.filter((f, i) => passed(f) && given(i) === null && ownName(f) === null).length;

  const lines = [];
  let failed = 0, webp = false;
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const host = passed(f) ? attachmentHost(f.download_url) : '-';
    const fallback = `attachment-${stamp}${unnamed > 1 ? `-${i + 1}` : ''}`;
    const wanted = given(i) !== null ? given(i) : ownName(f);
    const name = A.cleanName(wanted, fallback);
    let shown = name;
    let size = 0;
    const refuse = (reason, logReason = reason) => {
      failed++;
      lines.push(`Not saved: ${shown} - ${reason}`);
      attachmentLog(host, size, 'refused', logReason);
    };

    if (!passed(f)) { refuse('no file was passed - attach the file to the chat and try again'); continue; }
    if (given(i) !== null && /[\\/]/.test(given(i))) {
      shown = shownName(given(i));
      refuse('a name in names must not hold / or \\ - the folder goes in directory', 'the name holds a slash');
      continue;
    }

    const d = await A.download(f.download_url, {
      dir: ATTACHMENTS.dir, maxBytes: ATTACHMENTS.maxBytes, signal, extraHosts: ATTACHMENTS.hosts, anyHost, ...ATTACH_TRANSPORT,
    });
    if (!d.ok) { refuse(d.reason); continue; }
    size = d.size;
    const zip = archiveUpload(name, d.head, unpack);
    if (zip.archive) {
      const r = await storeArchive(dir, name, d, signal);
      if (r.ok) {
        lines.push(`Unpacked: ${path.join(ALLOWED_DIR, r.path)} - ${archiveFileCount(r.files)}, ${r.size} byte${r.size === 1 ? '' : 's'}`);
        for (const f of r.entries.slice(0, 30)) lines.push(`  ${path.join(ALLOWED_DIR, f.path)} - rev ${f.rev}`);
        if (r.files > 30) lines.push(`  ... ${r.files - 30} more`);
        if (r.already) lines.push(`Already there: ${r.already}`);
        if (r.left) lines.push(`macOS service file${r.left === 1 ? '' : 's'} left out: ${r.left}`);
      } else {
        failed++;
        lines.push(`Not unpacked: ${name} - ${archiveErrorText(r, { fullPaths: true })} It can be saved as it is without unpack.`);
      }
      attachmentLog(host, size, r.ok ? 'unpacked' : 'refused', archiveLogReason(r));
      continue;
    }
    const r = await storeFile(dir, name, d);
    const note = zip.note ? ` - ${zip.note}` : '';
    shown = r.name;
    if (r.status === 'refused') {
      refuse(r.reason, 'the vault refused the target');
    } else if (r.status === 'failed') {
      refuse(`could not write the file (${r.code})`);
    } else if (r.status === 'taken') {
      refuse(`${r.target.path} already exists with other content - nothing was overwritten; pass names to choose another name`, 'the name is taken by another file');
    } else if (r.status === 'already') {
      lines.push(`Already saved: ${r.target.path} · rev ${r.rev}${note}`);
      attachmentLog(host, size, 'already saved');
    } else {
      lines.push(`Saved: ${r.target.path} · ${size} bytes · rev ${r.rev}${r.name !== name ? ` · renamed from ${name}` : ''}${note}`);
      attachmentLog(host, size, 'saved');
      if (r.type === 'webp') webp = true;
    }
  }
  if (webp) lines.push(uploads
    ? 'WebP: ChatGPT may have compressed this picture before passing it on. For the original, offer the user an upload page (create_upload_link).'
    : 'WebP: ChatGPT may have compressed this picture before passing it on. To keep the original, change its extension to .bin before attaching it, or attach it in a ZIP.');
  const content = [{ type: 'text', text: lines.join('\n') }];
  return failed ? { content, isError: true } : { content };
}

// ---------------------------------------------------------------------------
// create_upload_link
// ---------------------------------------------------------------------------

// A link for the folder `directory`; the folder is checked as for
// save_attachments and nothing is created. request: { host, forwardedProto }
// of the HTTP request that carries the call, for the address when no public
// address is configured.
function createUploadLink(args, request) {
  const { directory } = args;
  if (typeof directory !== 'string' || directory === '')
    throw new Error('directory must be a non-empty string: the folder in the vault. No link was made.');
  const dir = checkFolder(directory, 'No link was made.');
  const rel = path.relative(ALLOWED_DIR, dir.path).split(path.sep).join('/');
  const link = UPLOADS.create(dir, rel, request);
  const until = new Date(link.expires).toISOString().replace(/\.\d+Z$/, '').replace('T', ' ');
  return [{ type: 'text', text: [
    `Upload link for ${dir.path}, valid until ${until} UTC, up to ${link.maxFiles} files:`,
    link.url,
    `To send a file from a shell: curl -T FILE '${link.url}/'`,
    `To unpack an archive, select Unpack ZIP files on the page or run: curl -T photos.zip '${link.url}/photos.zip?unpack=1'`,
    'The chat does not see the upload: tell the user to come back and say when it is done, then check the folder with list_directory_with_sizes.',
  ].join('\n') }];
}

async function createDownloadLink(args, request) {
  try {
    const paths = coerceArray(args.paths, 'paths');
    if (paths.length < 1 || paths.length > 100) throw new Error('paths must contain 1 to 100 paths');
    return [{ type: 'text', text: await DOWNLOADS.create(paths, R, request) }];
  } catch (e) {
    const message = e.message.replace(/\s*No link was made\.$/, '').trimEnd();
    throw new Error(`${message}${/[.!?]$/.test(message) ? '' : '.'} No link was made.`);
  }
}

// Returns the content blocks, or { content, isError } for a call that is
// answered in parts. anyHost reaches save_attachments only. request: the HTTP
// request that carries the call ({ host, forwardedProto }), null on stdio;
// the link tools exist only with it.
async function callTool(name, args, { anyHost = false, request = null } = {}) {
  if (!R) throw new Error('no vault is set (init() was not called)');
  if (name === 'save_attachments' && ATTACHMENTS) return saveAttachments(args, { anyHost, uploads: uploadsOffered(request) });
  if (name === 'create_upload_link' && uploadsOffered(request)) return createUploadLink(args, request);
  if (name === 'create_download_link' && downloadsOffered(request)) return createDownloadLink(args, request);
  // One memo per tool call: within a call the same marker is read once.
  const memo = new Map();

  switch (name) {
    case 'read_text_file': {
      const p = resolveSafe(args.path);
      // Documents are extracted; HTML, RTF, EML and FB2 read raw unless
      // extract is asked for; plain text reads as it is on disk.
      const kind = await DOCS.classify(p);
      const extract = args.extract === true || args.extract === 'true';
      if (kind.kind === 'refused') throw new Error(await refusalText(p, kind.refusal));
      if (kind.kind === 'document' || (kind.kind === 'textOnDisk' && extract))
        return [{ type: 'text', text: readDocument(p, await documentOrRefusal(p), args) }];
      const size = fs.statSync(p.path).size;
      const maxText = DOCS.limits().maxTextBytes;
      const assertScan = () => {
        if (size > MAX_SCAN_BYTES) throw new Error(`Refused - ${p.path} is ${size} bytes, over max_scan_bytes (${MAX_SCAN_BYTES}).`);
      };
      const overText = () => new Error(`Refused - the requested lines of ${p.path} are over max_text_bytes (${maxText}) together. Ask for fewer lines with limit, head or tail.`);
      // offset/limit is the only branch that changes the response shape.
      if (args.offset !== undefined || args.limit !== undefined) {
        assertScan();
        const start = args.offset === undefined ? 1 : toInt(args.offset, 'offset');
        if (start < 1) throw new Error('offset is 1-based, must be >= 1');
        const limit = args.limit === undefined ? Infinity : toInt(args.limit, 'limit');
        if (limit < 1) throw new Error('limit must be >= 1');
        const last = start + limit - 1;
        const kept = [];
        let held = 0, over = false;
        const scan = await TS.scanFile(p.path, { codec: TEXT_CODEC, stripBom: true }, (line, n) => {
          if (n < start || n > last) return true;
          kept.push(line);
          held += Buffer.byteLength(line) + 1;
          if (held > maxText) { over = true; return false; }
          return true;
        });
        if (over) throw overText();
        if (start > scan.lines) throw new Error(`offset ${start} is past the end of the file (${scan.lines} lines)`);
        const end = Math.min(scan.lines, start + limit - 1);
        const head = `${p.path} · rev ${scan.rev} · lines ${start}-${end} of ${scan.lines}${CS.charsetNote(scan)}`;
        return [{ type: 'text', text: `${head}\n${kept.join('\n')}` }];
      }
      // head/tail: lines as splitLines() gives them, BOM kept.
      if (args.head) {
        assertScan();
        const n = toInt(args.head, 'head');
        if (n < 1) throw new Error('head must be >= 1');
        const kept = [];
        let held = 0, over = false;
        await TS.scanFile(p.path, { codec: TEXT_CODEC, stripBom: false }, line => {
          kept.push(line);
          held += Buffer.byteLength(line) + 1;
          if (held > maxText) { over = true; return false; }
          return kept.length < n;
        });
        if (over) throw overText();
        return [{ type: 'text', text: kept.join('\n') }];
      }
      if (args.tail) {
        assertScan();
        const n = toInt(args.tail, 'tail');
        if (n < 1) throw new Error('tail must be >= 1');
        // A ring of the last n lines; lines dropped to stay under the text
        // limit are remembered by number (the last one in `dropped`).
        let ring = [], first = 0, held = 0, dropped = 0;
        const evict = () => { held -= Buffer.byteLength(ring[first]) + 1; ring[first++] = undefined; };
        const scan = await TS.scanFile(p.path, { codec: TEXT_CODEC, stripBom: false }, (line, k) => {
          ring.push(line);
          held += Buffer.byteLength(line) + 1;
          if (ring.length - first > n) evict();
          while (held > maxText && ring.length > first) { evict(); dropped = k - (ring.length - first); }
          if (first > 1024 && first * 2 > ring.length) { ring = ring.slice(first); first = 0; }
          return true;
        });
        if (dropped >= Math.max(1, scan.lines - n + 1)) throw overText();
        return [{ type: 'text', text: ring.slice(first).join('\n') }];
      }
      assertWholeRead(p, size);
      return [{ type: 'text', text: CS.textOf(fs.readFileSync(p.path), TEXT_CODEC).text }];
    }

    case 'grep_files': {
      const root = resolveSafe(args.path);
      if (typeof args.pattern !== 'string' || !args.pattern) throw new Error('pattern must be a non-empty string');
      // A broken regex fails here, before a worker is started.
      try { new RegExp(args.pattern); }
      catch (e) { throw new Error(`invalid regex: ${e.message}`); }
      const job = {
        root: root.path,
        pattern: args.pattern,
        ignoreCase: args.ignore_case === true || args.ignore_case === 'true',
        include: args.include || null,
        exclude: args.exclude || null,
        context: Math.max(0, Math.min(20, args.context === undefined ? 0 : toInt(args.context, 'context'))),
        maxResults: Math.max(1, Math.min(1000, args.max_results === undefined ? 50 : toInt(args.max_results, 'max_results'))),
        maxLineLength: Math.max(40, Math.min(4000, args.max_line_length === undefined ? 200 : toInt(args.max_line_length, 'max_line_length'))),
        maxBytes: GREP_MAX_BYTES,
        // documents: false skips documents, as binary files.
        docs: DOCS.cacheEnabled() && !(args.documents === false || args.documents === 'false'),
      };
      const r = await grepWithDocuments(job);
      const notes = [];
      if (r.skippedBinary) notes.push(`${r.skippedBinary} binary skipped`);
      if (r.skippedBig) notes.push(`${r.skippedBig} over-size skipped`);
      if (r.pending) notes.push(`${r.pending} documents not indexed yet — extraction continues, repeat the call`);
      const footer = `— ${r.matches} match(es) in ${r.files} file(s) · scanned ${r.scanned}/${r.totalFiles} files, ${(r.scannedBytes / 1024).toFixed(0)} KB, ${r.ms} ms` +
        (notes.length ? ` · ${notes.join(', ')}` : '');
      if (!r.matches) return [{ type: 'text', text: `No matches.\n${footer}` }];
      const warn = r.truncated
        ? `\n⚠ TRUNCATED — ${r.truncated}. This list is INCOMPLETE; do not treat it as all matches. Narrow the pattern/include or raise max_results.`
        : '';
      return [{ type: 'text', text: `${r.body}\n\n${footer}${warn}` }];
    }

    case 'read_media_file': {
      // A PDF, also with the "#N" page suffix of everkeep 1.0, gets a pointer, not ENOENT.
      if (/\.pdf(#\d*)?$/i.test(String(args.path))) {
        throw new Error(`read_media_file does not read PDF (${args.path}): one page as an image is read_pdf_page with path and page, the text is read_pdf_text.`);
      }
      const p = resolveSafe(args.path);
      const ext = path.extname(p.path).toLowerCase();
      const bytes = fs.readFileSync(p.path);
      // A large JPEG or PNG, by content: a reduced copy (picture.js); null
      // means the file is sent as it is.
      const small = await require('./picture').reduce(bytes);
      if (small) {
        return [
          { type: 'image', data: small.data.toString('base64'), mimeType: 'image/jpeg' },
          { type: 'text', text: `Reduced copy: ${small.width}x${small.height} of ${small.srcWidth}x${small.srcHeight}, the file is ${bytes.length} bytes. The file in the vault is unchanged.` },
        ];
      }
      const data = bytes.toString('base64');
      const mime = mimeType(ext);
      if (mime.startsWith('image/')) return [{ type: 'image', data, mimeType: mime }];
      if (mime.startsWith('audio/')) return [{ type: 'audio', data, mimeType: mime }];
      return [{ type: 'text', text: `Unsupported media type: ${mime}` }];
    }

    case 'read_pdf_page': {
      const p = resolveSafe(args.path);
      const n = parseInt(args.page) || 1;
      const total = await pdfPageCount(p);
      if (n < 1 || n > total) throw new Error(`Page ${n} out of range (1-${total})`);
      const block = await pdfPageToImage(p, n);
      return [{ type: 'text', text: `Page ${n} of ${total}` }, block];
    }

    case 'read_pdf_text': {
      const p = resolveSafe(args.path);
      if (path.extname(p.path).toLowerCase() !== '.pdf') throw new Error(`Not a PDF file: ${p.path}`);
      const body = await DOCS.getDocument(p);
      if (body.refusal) {
        if (body.refusal.code !== 'no_text_layer') throw new Error(await refusalText(p, body.refusal));
        const pages = await pdfPagesOrNull(p);
        return [{ type: 'text', text: `${p.path} · ${body.refusal.label} · no text layer\n\n(no extractable text — the PDF is scanned; read its pages as images with read_pdf_page${pages ? `, pages 1-${pages}` : ''})` }];
      }
      const r = body.result;
      if (r.format !== 'pdf') throw new Error(`Not a PDF file: ${p.path}`);
      // Line numbers are those of read_text_file on the same file.
      const total = r.pageStarts ? r.pageStarts.length : 0;
      const ranged = args.first_page !== undefined || args.last_page !== undefined;
      const first = args.first_page !== undefined ? parseInt(args.first_page) || 1 : 1;
      const last = args.last_page !== undefined ? parseInt(args.last_page) || total : total;
      if (first < 1 || last > total || first > last) throw new Error(`Page range ${first}-${last} out of range (1-${total})`);
      const a = r.pageStarts[first - 1];
      let b = last < total ? r.pageStarts[last] - 1 : r.lines.length;
      let cutHint = null;
      if (!ranged) { const fp = firstPage(r); if (fp.cut) { b = fp.b; cutHint = 'first_page/last_page'; } }
      return [{ type: 'text', text: docText(p, r, a, b, { cutHint, extra: ` · pages ${first}-${last} of ${total}`, pages: [first, last] }) }];
    }

    case 'sqlite_schema': {
      const p = resolveSafe(args.path);
      // opts is passed through with its tool-schema names (counts,
      // counts_timeout_ms).
      const { path, ...opts } = args;
      const result = await SQLITE.schema(p, opts);
      return [{ type: 'text', text: JSON.stringify(result, null, 2) }];
    }

    case 'sqlite_query': {
      const p = resolveSafe(args.path);
      const { path, sql, ...opts } = args;
      const result = await SQLITE.query(p, sql, opts);
      return [{ type: 'text', text: JSON.stringify(result, null, 2) }];
    }

    case 'read_multiple_files': {
      const paths = coerceArray(args.paths, 'paths');
      const results = [];
      for (const fp of paths) {
        try {
          const p = resolveSafe(fp);
          // Bulk reads skip the trash; read_text_file still opens it.
          const zone = zoneOf(parentDir(p), memo);
          const trash = P.trashDirOf(zone.policy);
          if (P.inTrash(realPathOf(p, zone), trash))
            throw new Error('this file is in the trash — bulk reads skip it; open it with read_text_file if you really want it');
          const kind = await DOCS.classify(p);
          if (kind.kind === 'refused') throw new Error(await refusalText(p, kind.refusal));
          if (kind.kind === 'document') {
            const r = await documentOrRefusal(p);
            const { b, cut } = firstPage(r);
            results.push(`=== ${fp} ===\n${docText(p, r, 1, b, { cutHint: cut ? 'read_text_file offset/limit' : null })}`);
            continue;
          }
          assertWholeRead(p);
          const t = CS.textOf(fs.readFileSync(p.path), TEXT_CODEC);
          results.push(`=== ${fp}${t.fallback ? ` (${t.charset}, not valid UTF-8)` : ''} ===\n${t.text}`);
        }
        catch (e) { results.push(`=== ${fp} ===\nERROR: ${e.message}`); }
      }
      return [{ type: 'text', text: results.join('\n\n') }];
    }

    case 'write_file': {
      const p = resolveSafe(args.path);
      const zone = guardWrite(p, memo, 'written');
      await assertNotDocument(p);
      const existed = guardOverwrite(p, zone, args.rev, 'overwritten');
      // Both destinations are checked paths: p from resolveSafe, its directory
      // from parentDir.
      fs.mkdirSync(parentDir(p).path, { recursive: true });
      // The charset of the existing file, from its head.
      let prev = null;
      if (existed) {
        const fd = fs.openSync(p.path, 'r');
        try {
          const size = fs.fstatSync(fd).size;
          const head = Buffer.alloc(Math.min(size, CS.CHARSET_HEAD + 3));
          let got = 0, n;
          while (got < head.length && (n = fs.readSync(fd, head, got, head.length - got, null)) > 0) got += n;
          prev = CS.pickCharset(head.subarray(0, got), size <= CS.CHARSET_HEAD, TEXT_CODEC);
        } finally {
          fs.closeSync(fd);
        }
      }
      const bytes = prev && prev.fallback ? bytesOrRefuse(p, args.content, prev) : Buffer.from(args.content, 'utf8');
      fs.writeFileSync(p.path, bytes);
      return [{ type: 'text', text: `${existed ? 'Overwritten' : 'Written'}: ${p.path} · rev ${revOfBytes(bytes)}${prev ? CS.charsetNote(prev) : ''}` }];
    }

    case 'edit_file': {
      const p = resolveSafe(args.path);
      const edits = coerceArray(args.edits, 'edits');
      const dry = args.dryRun === true || args.dryRun === 'true';
      // The policy is checked for a dry run too.
      const zone = guardWrite(p, memo, 'edited');
      await assertNotDocument(p);
      const size = fs.statSync(p.path).size;
      const maxText = DOCS.limits().maxTextBytes;
      if (size > maxText)
        throw new Error(`Refused - ${p.path} is ${size} bytes, over max_text_bytes (${maxText}); edit_file holds the whole file. Nothing was written.`);
      const raw = fs.readFileSync(p.path);
      const rev0 = revOfBytes(raw);
      const t = CS.textOf(raw, TEXT_CODEC);
      if (t.binary)
        throw new Error(`Refused - ${p.path} is not valid UTF-8 and looks binary (a NUL byte near the start). edit_file edits text only. Nothing was written.`);
      if (t.mixed)
        throw new Error(`Refused - ${p.path} starts as UTF-8 but has bytes that are not valid UTF-8 further on; edit_file would destroy them. Nothing was written.`);
      let text = t.text;
      guardOverwrite(p, zone, args.rev, 'edited');

      const byLine = edits.some(e => e && (e.startLine !== undefined || e.endLine !== undefined));
      const byText = edits.some(e => e && e.oldText !== undefined);
      if (byLine && byText) throw new Error('do not mix {oldText} and {startLine} edits in one call — send two calls');

      // Optimistic lock: a rev mismatch is an error and nothing is written.
      if (args.rev !== undefined && String(args.rev) !== rev0)
        throw new Error(`rev mismatch: file is now ${rev0}, you passed ${args.rev}. It changed since you read it — NOTHING was written. Re-read (grep_files / read_text_file offset / get_file_info) and redo the edit.`);

      if (byLine) {
        if (args.rev === undefined)
          throw new Error('line edits require rev — refusing to edit by line numbers that may be stale. Get rev from grep_files, read_text_file with offset, or get_file_info.');
        const { lines, eol } = splitLines(text);
        const before = lines.length;
        const crlf = /\r\n/.test(text.slice(0, 65536));
        const norm = edits.map((e, i) => {
          if (!e || typeof e.newText !== 'string') throw new Error(`edit #${i + 1}: newText must be a string ("" deletes the lines)`);
          const s = toInt(e.startLine, `edit #${i + 1} startLine`);
          // Omitting endLine inserts before startLine (the empty range
          // startLine … startLine-1); startLine = lines+1 is that insert at EOF,
          // an append. Replacing a line requires an explicit endLine.
          const insert = e.endLine === undefined;
          const en = insert ? s - 1 : toInt(e.endLine, `edit #${i + 1} endLine`);
          if (s < 1) throw new Error(`edit #${i + 1}: bad startLine ${s} (1-based)`);
          if (insert) {
            if (s > before + 1) throw new Error(`edit #${i + 1}: startLine ${s} is past the end of the file (${before} lines) — the last insert position is ${before + 1}`);
            if (e.newText === '') throw new Error(`edit #${i + 1}: newText "" at an insert position (line ${s}) deletes nothing — drop the edit instead`);
          } else {
            if (en < s) throw new Error(`edit #${i + 1}: bad range ${s}-${en} (1-based, endLine >= startLine)`);
            if (en > before) throw new Error(`edit #${i + 1}: endLine ${en} is past the end of the file (${before} lines) — omit endLine to insert instead of replacing (startLine ${before + 1} appends at EOF)`);
          }
          return { s, en, newText: e.newText, insert };
        }).sort((a, b) => b.s - a.s);
        // Every pair is checked: an insert is an empty range, so two inserts at
        // one position, or an insert inside a replaced range, are refused.
        for (let i = 0; i < norm.length; i++)
          for (let j = i + 1; j < norm.length; j++) {
            const a = norm[i], b = norm[j];
            if (a.insert && b.insert) {
              if (a.s === b.s) throw new Error(`two inserts at the same position (line ${a.s}) in one call — merge them into one newText`);
            } else if (a.insert !== b.insert) {
              const ins = a.insert ? a : b, rep = a.insert ? b : a;
              if (ins.s >= rep.s && ins.s <= rep.en)
                throw new Error(`insert at line ${ins.s} falls inside the replaced range ${rep.s}-${rep.en} — send it as a separate call`);
            } else if (a.s <= b.en && b.s <= a.en) {
              throw new Error(`edits overlap: lines ${b.s}-${b.en} and ${a.s}-${a.en}`);
            }
          }
        // Applied bottom-up, so earlier edits never shift later ones.
        const preview = [];
        for (const e of norm) {
          const removed = lines.slice(e.s - 1, e.en);
          // splitLines() cuts on \n only, so in a CRLF file every stored line
          // still ends with \r; inserted lines get it too.
          const insLines = e.newText === '' ? []
            : e.newText.split('\n').map(l => crlf ? l.replace(/\r$/, '') + '\r' : l);
          if (dry) preview.unshift(
            (e.insert
              ? (e.s === before + 1
                  ? `@@ append after line ${before}: +${insLines.length} line(s)\n`
                  : `@@ insert before line ${e.s}: +${insLines.length} line(s)\n`)
              : `@@ ${e.s}-${e.en}: ${removed.length} → ${insLines.length} line(s)\n`) +
            removed.map(l => '- ' + clip(l, 160)).join('\n') +
            (insLines.length ? '\n' + insLines.map(l => '+ ' + clip(l, 160)).join('\n') : '')
          );
          lines.splice(e.s - 1, e.en - e.s + 1, ...insLines);
        }
        const out = joinLines(lines, eol);
        const bytes = bytesOrRefuse(p, out, t);
        if (!dry) fs.writeFileSync(p.path, bytes);
        const rev1 = revOfBytes(bytes);
        return [{ type: 'text', text:
          `${dry ? '[DRY RUN] ' : ''}${norm.length} line edit(s) — ${p.path}\n` +
          `lines ${before} → ${lines.length} · rev ${rev0} → ${rev1}` +
          (dry ? '\n\n' + preview.join('\n') : '') }];
      }

      for (const edit of edits) {
        if (!edit || typeof edit.oldText !== 'string' || typeof edit.newText !== 'string')
          throw new Error('each edit must be an object with string oldText and newText');
        if (!text.includes(edit.oldText)) throw new Error(`oldText not found: "${edit.oldText.slice(0, 60)}"`);
        // A function, not a string: a string replacement expands $&, $`, $' and $$.
        text = text.replace(edit.oldText, () => edit.newText);
      }
      const bytes = bytesOrRefuse(p, text, t);
      if (!dry) fs.writeFileSync(p.path, bytes);
      return [{ type: 'text', text: `${dry ? '[DRY RUN] ' : ''}${edits.length} edit(s) applied to ${p.path} · rev ${rev0} → ${revOfBytes(bytes)}` }];
    }

    case 'create_directory': {
      const p = resolveSafe(args.path);
      // A directory named .vault-policy would lock the zone; guardWrite refuses
      // the name.
      guardWrite(p, memo, 'created');
      fs.mkdirSync(p.path, { recursive: true });
      return [{ type: 'text', text: `Created: ${p.path}` }];
    }

    case 'list_directory': {
      const p = resolveSafe(args.path);
      const zone = zoneOf(p, memo);
      const notes = orphanTrashNote(p, zone);
      return [{ type: 'text', text: [P.describePolicy(zone.policy, p.path, zone.real.path), ...notes, '', listDir(p)].join('\n') }];
    }

    case 'list_directory_with_sizes': {
      const p = resolveSafe(args.path);
      const zone = zoneOf(p, memo);
      const notes = orphanTrashNote(p, zone);
      return [{ type: 'text', text: [P.describePolicy(zone.policy, p.path, zone.real.path), ...notes, '', listDirWithSizes(p, args.sortBy)].join('\n') }];
    }

    case 'directory_tree': {
      const p = resolveSafe(args.path);
      const zone = zoneOf(p, memo);
      const hidden = { n: 0 };
      const body = dirTree(zone.real, memo, zone.policy, 0, hidden);
      const foot = hidden.n ? `\n\n(${hidden.n} trash director${hidden.n === 1 ? 'y' : 'ies'} omitted — reach one by its explicit path)` : '';
      return [{ type: 'text', text: `${P.describePolicy(zone.policy, p.path, zone.real.path)}\n\n${body}${foot}` }];
    }

    case 'move_file': {
      const src = resolveSafe(args.source);
      const dst = resolveSafe(args.destination);
      assertNotMarker(src, 'moved');
      assertNotMarker(dst, 'created');
      const st = fs.lstatSync(src.path);

      const srcDir = parentDir(src);
      const srcZone = zoneOf(srcDir, memo);
      const srcPolicy = srcZone.policy;
      if (srcPolicy.error) throw new Error(`Refused — ${srcPolicy.error}`);
      if (srcPolicy.readonly)
        throw new Error(`Refused — ${srcZone.real.path} is read-only by policy (${P.describePolicy(srcPolicy, srcZone.real.path)}); nothing may leave it.`);

      const dstZone = guardWrite(dst, memo, 'written');
      const dstPolicy = dstZone.policy;

      // Discarding goes through trash_file, which stamps the name the sweeper
      // ages files by.
      const dstTrash = P.trashDirOf(dstPolicy);
      if (P.inTrash(realPathOf(dst, dstZone), dstTrash))
        throw new Error(`Refused — do not move things into the trash by hand; use trash_file, which stamps the arrival time and preserves the relative path.`);

      if (st.isDirectory()) {
        if (srcPolicy.overwrite !== 'free')
          throw new Error(`Refused — a directory cannot be taken out of a zone with policy "overwrite: ${srcPolicy.overwrite}": a directory has no content and therefore no rev to check. Move its files individually.`);
      } else {
        guardTakeOut(src, srcZone, args.rev, 'moved');
      }

      if (fs.existsSync(dst.path)) {
        if (dstPolicy.overwrite !== 'free')
          throw new Error(`Refused — ${dst.path} already exists and the destination zone has policy "overwrite: ${dstPolicy.overwrite}". Discard the destination first (trash_file), then move.`);
        if (st.isDirectory())
          throw new Error(`Refused — ${dst.path} already exists; a directory is not moved onto an existing path.`);
      }

      // Destination: dst is resolveSafe'd for this exact path above.
      fs.renameSync(src.path, dst.path);
      return [{ type: 'text', text: `Moved: ${src.path} → ${dst.path}` }];
    }

    case 'copy_file': {
      const src = resolveSafe(args.source);
      const dst = resolveSafe(args.destination);
      assertNotMarker(src, 'copied');
      const st = fs.statSync(src.path);
      if (st.isDirectory())
        throw new Error(`${src.path} is a directory. Directories are not copied — copy the files inside it one by one.`);
      if (!st.isFile()) throw new Error(`${src.path} is not a regular file.`);

      const zone = guardWrite(dst, memo, 'written');
      if (P.inTrash(realPathOf(dst, zone), P.trashDirOf(zone.policy)))
        throw new Error(`Refused — do not copy things into the trash; use trash_file to discard a file.`);
      if (fs.existsSync(dst.path) && fs.statSync(dst.path).isDirectory())
        throw new Error(`Refused — ${dst.path} is a directory; give the full path of the new file.`);
      await assertNotDocument(dst);
      const existed = guardOverwrite(dst, zone, args.rev, 'overwritten');

      // Both destinations are checked paths: dst from resolveSafe, its directory
      // from parentDir. A new file is created exclusively, so a file that
      // appeared since the check is not overwritten unchecked.
      fs.mkdirSync(parentDir(dst).path, { recursive: true });
      fs.copyFileSync(src.path, dst.path, existed ? 0 : fs.constants.COPYFILE_EXCL);
      return [{ type: 'text', text: `${existed ? 'Copied over' : 'Copied'}: ${src.path} → ${dst.path} · rev ${revOfFile(dst)}` }];
    }

    case 'trash_file': {
      const p = resolveSafe(args.path);
      assertNotMarker(p, 'discarded');
      const st = fs.lstatSync(p.path);
      if (st.isDirectory())
        throw new Error(`${p.path} is a directory. Directories are not discarded as a unit — trash the files inside it one by one, then the empty directory can be moved if its zone allows it.`);
      if (!st.isFile()) throw new Error(`${p.path} is not a regular file.`);

      const dir = parentDir(p);
      const zone = zoneOf(dir, memo);
      const policy = zone.policy;
      if (policy.error) throw new Error(`Refused — ${policy.error}`);
      if (policy.readonly)
        throw new Error(`Refused — ${zone.real.path} is read-only by policy; a trash in a read-only zone would be meaningless and is ignored. Nothing was moved.`);

      const trashDir = P.trashDirOf(policy);
      if (!trashDir)
        throw new Error(`Refused — no trash is configured for this zone (${P.describePolicy(policy, zone.real.path)}), so nothing can be discarded here. Turn the trash on for the zone with ${P.policyEditor()}.`);
      const at = realPathOf(p, zone);
      if (P.inTrash(at, trashDir)) throw new Error(`${p.path} is already in the trash.`);

      guardTakeOut(p, zone, args.rev, 'discarded');

      // Relative to the directory that owns the trash: wiki/system/foo.md lands
      // at wiki/.vault-trash/system/foo.md.
      const rel = path.relative(policy.trashOwner.path, at);
      const stamp = P.stampNow();
      const destOf = n => path.join(trashDir.path, path.dirname(rel), P.stampName(path.basename(p.path), n));
      let destPath = destOf(stamp);
      for (let i = 1; fs.existsSync(destPath); i++) {
        destPath = destOf(`${stamp}-${i}`);
        if (i > 50) throw new Error('cannot find a free name in the trash');
      }
      // The trash name comes from a marker, so the destination is checked
      // against the vault before anything is created or moved.
      const dest = resolveSafe(destPath);
      fs.mkdirSync(parentDir(dest).path, { recursive: true });
      fs.renameSync(p.path, dest.path);
      return [{ type: 'text', text:
        `Discarded: ${p.path}\n→ ${dest.path}\n` +
        `Nothing was deleted — the file sits in the trash and is excluded from grep_files, search_files, directory_tree and read_multiple_files.` +
        (policy.retention_enabled ? ` Auto-purge is ON for this zone: it will be erased ${policy.retention_days} days after the timestamp in the name.` : '') }];
    }

    case 'search_files': {
      const base = resolveSafe(args.path);
      const exclude = coerceArray(args.excludePatterns || [], 'excludePatterns');
      const results = [];
      let hiddenTrash = 0;
      // Walked over the real place (see grepRun); matched and printed by the
      // path as requested.
      const zone = zoneOf(base, memo);
      const shown = full => base.path + full.path.slice(zone.real.path.length);
      function walk(dir, policy) {
        const trash = P.trashDirOf(policy);
        for (const e of fs.readdirSync(dir.path, { withFileTypes: true })) {
          if (exclude.some(ex => e.name.includes(ex))) continue;
          const full = SP.child(dir, e.name);
          if (e.isDirectory() && P.isTrashAt(full.path, trash)) { hiddenTrash++; continue; }
          const p = shown(full);
          if (e.name.includes(args.pattern) || p.includes(args.pattern)) results.push(p);
          if (e.isDirectory()) walk(full, P.applyMarker(policy, full, memo));
        }
      }
      walk(zone.real, zone.policy);
      const foot = hiddenTrash ? `\n\n(${hiddenTrash} trash director${hiddenTrash === 1 ? 'y' : 'ies'} not searched)` : '';
      return [{ type: 'text', text: (results.join('\n') || 'No matches') + foot }];
    }

    case 'get_file_info': {
      const p = resolveSafe(args.path);
      const s = fs.statSync(p.path);
      const info = { path: p.path, size: s.size, isFile: s.isFile(), isDirectory: s.isDirectory(), created: s.birthtime, modified: s.mtime };
      if (s.isFile()) {
        const label = await DOCS.formatLabel(p);
        if (label) info.format = label;
      }
      // lines/rev only for text files up to max_scan_bytes.
      if (s.isFile() && s.size <= MAX_SCAN_BYTES) {
        try {
          const probe = Buffer.alloc(Math.min(s.size, CS.BINARY_PROBE));
          const fd = fs.openSync(p.path, 'r');
          let got = 0;
          try {
            let n;
            while (got < probe.length && (n = fs.readSync(fd, probe, got, probe.length - got, null)) > 0) got += n;
          } finally {
            fs.closeSync(fd);
          }
          if (!probe.subarray(0, got).includes(0)) {
            const scan = await TS.scanFile(p.path, { codec: TEXT_CODEC, stripBom: true }, () => {});
            info.lines = scan.lines;
            info.rev = scan.rev;
            if (scan.fallback) info.charset = scan.charset;
          }
        } catch {}
      }
      return [{ type: 'text', text: JSON.stringify(info, null, 2) }];
    }

    case 'list_allowed_directories':
      return [{ type: 'text', text: `Allowed directories:\n${ALLOWED_DIR}` }];

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

// Protocol revisions. Legacy (2025-11-25 and earlier): an initialize handshake,
// then requests without per-request metadata; the client's version is echoed
// when supported, otherwise the newest one. Modern (2026-07-28): no handshake;
// every request carries its version and the client's capabilities in
// params._meta, and every result names the server in its own _meta.
const LEGACY_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const MODERN_PROTOCOL_VERSIONS = ['2026-07-28'];
const META_VERSION = 'io.modelcontextprotocol/protocolVersion';
const META_CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities';
const META_SERVER_INFO = 'io.modelcontextprotocol/serverInfo';

// Server instructions: name the instruction file at the vault root, if any.
const INSTRUCTION_FILES = ['CLAUDE.md', 'AGENTS.md'];
const INSTRUCTIONS_NONE = 'Everkeep: a notes vault — text files and documents in one folder, read and edited through these tools under write policies.';
const { STARTER_TEXT } = require('./starter');
const STARTER_BYTES = Buffer.byteLength(STARTER_TEXT);

function serverInstructions() {
  for (const name of INSTRUCTION_FILES) {
    const file = path.join(ALLOWED_DIR, name);
    let st;
    try { st = fs.statSync(file); }
    catch { continue; }
    if (!st.isFile()) continue;
    // The starter file of everkeep init, unchanged, means the vault is not set
    // up yet: the assistant is asked to read it before its first reply, so the
    // first session starts the setup the file describes. Any change, or a read
    // error, counts as set up: then before the first vault operation. The size
    // is compared first, so a grown file is never read here.
    let fresh = false;
    try { fresh = st.size === STARTER_BYTES && fs.readFileSync(file, 'utf8') === STARTER_TEXT; } catch {}
    return fresh
      ? `Everkeep: a notes vault. This vault is not set up yet: before your first reply, read ${file} with read_text_file and follow it.`
      : `Everkeep: a notes vault. Before the first vault operation in a session, read ${file} with read_text_file and follow it.`;
  }
  return INSTRUCTIONS_NONE;
}

function negotiateProtocolVersion(requested) {
  return LEGACY_PROTOCOL_VERSIONS.includes(requested) ? requested : LEGACY_PROTOCOL_VERSIONS[0];
}

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function metaOf(body) {
  const params = body && body.params;
  return isPlainObject(params) && isPlainObject(params._meta) ? params._meta : null;
}

function metaVersion(body) {
  return metaOf(body)?.[META_VERSION];
}

// A request is served as 2026-07-28 when its _meta names a protocol version or
// when it is server/discover, which exists only in that revision.
function isModernRequest(body) {
  return isPlainObject(body) && (metaVersion(body) !== undefined || body.method === 'server/discover');
}

function rpcError(id, code, message, data) {
  return { jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message, ...(data !== undefined ? { data } : {}) } };
}

async function toolResult(params, request) {
  try {
    const out = await callTool(params && params.name, (params && params.arguments) || {}, { anyHost: fromChatGPT(params), request });
    // No structuredContent: the tools declare no outputSchema.
    return Array.isArray(out) ? { content: out } : out;
  } catch (e) {
    return { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true };
  }
}

// 2026-07-28: each request stands alone. A missing version or capabilities is
// -32602, a version this server does not speak -32022 with the supported list,
// a method this revision does not have (ping, initialize, resources/list, …)
// -32601. tools/list and server/discover are fresh for 0 ms and private.
// request: see handleMcpRequest.
async function handleModernRequest(body, request = null) {
  const { id, method, params } = body;
  if (id === undefined && typeof method === 'string') return null;

  const meta = metaOf(body);
  const version = meta?.[META_VERSION];
  if (typeof version !== 'string' || version === '')
    return rpcError(id, -32602, `Invalid params: _meta "${META_VERSION}" is required`);
  if (!MODERN_PROTOCOL_VERSIONS.includes(version))
    return rpcError(id, -32022, `Unsupported protocol version: ${clip(version, 40)}`, { supported: MODERN_PROTOCOL_VERSIONS, requested: version });
  if (!isPlainObject(meta[META_CAPABILITIES]))
    return rpcError(id, -32602, `Invalid params: _meta "${META_CAPABILITIES}" is required`);

  const ok = payload => ({ jsonrpc: '2.0', id, result: {
    resultType: 'complete', ...payload, _meta: { [META_SERVER_INFO]: { name: 'everkeep', version: VERSION } },
  } });
  if (method === 'server/discover')
    return ok({ supportedVersions: MODERN_PROTOCOL_VERSIONS, capabilities: { tools: {} }, instructions: serverInstructions(), ttlMs: 0, cacheScope: 'private' });
  if (method === 'tools/list') return ok({ tools: toolList(request), ttlMs: 0, cacheScope: 'private' });
  if (method === 'tools/call') return ok(await toolResult(params, request));
  return rpcError(id, -32601, `Method not found: ${method}`);
}

// request: { host, forwardedProto } of the HTTP request that carries `body`,
// given by http.js for this one request; null on stdio.
async function handleMcpRequest(body, request = null) {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request: each request must be a JSON object' } };
  const { id, method, params } = body;

  // A notification (no id) is never answered, in either revision.
  if (id === undefined && typeof method === 'string') return null;
  if (isModernRequest(body)) return handleModernRequest(body, request);

  if (method === 'initialize') {
    return { jsonrpc: '2.0', id, result: {
      protocolVersion: negotiateProtocolVersion(params && params.protocolVersion),
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'everkeep', version: VERSION },
      instructions: serverInstructions()
    }};
  }

  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: toolList(request) } };
  if (method === 'resources/list') return { jsonrpc: '2.0', id, result: { resources: [] } };
  if (method === 'prompts/list') return { jsonrpc: '2.0', id, result: { prompts: [] } };
  if (method === 'roots/list') return { jsonrpc: '2.0', id, result: { roots: [{ uri: `file://${ALLOWED_DIR}`, name: 'VAULT' }] } };
  if (method === 'tools/call') return { jsonrpc: '2.0', id, result: await toolResult(params, request) };

  return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
}

if (GREP_WORKER) {
  // Worker thread: do one grep job and answer; grepSpawn() terminates it.
  init(workerData.vault, { textCharsetFallback: workerData.textCharsetFallback, maxScanBytes: workerData.maxScanBytes });
  parentPort.on('message', job => {
    let out;
    try { out = grepRun(job); }
    catch (e) { out = { error: e.message }; }
    parentPort.postMessage(out);
  });
}

module.exports = {
  init, TOOLS, handleMcpRequest,
  negotiateProtocolVersion, LEGACY_PROTOCOL_VERSIONS, MODERN_PROTOCOL_VERSIONS,
  isModernRequest, metaVersion, handleModernRequest, serverInstructions, storeFile, storeArchive,
  archiveUpload, archiveErrorText, archiveLogReason,
  // The vault as init() resolved it.
  vaultPath: () => ALLOWED_DIR,
  // Tests only: the share of the grep time spent extracting documents.
  setGrepDocBudget(ms) { GREP_DOC_BUDGET_MS = ms; },
  // Tests only: the grep wall-clock cap.
  setGrepTimeout(ms) { GREP_TIMEOUT_MS = ms; },
  // Tests only: request and lookup for the downloads of save_attachments.
  setAttachmentTransport({ request, lookup } = {}) { ATTACH_TRANSPORT = { request, lookup }; },
  // Tests only: the deadline of one save_attachments call.
  setAttachmentDeadline(ms) { ATTACH_DEADLINE_MS = ms; },
};
