'use strict';
/**
 * Links to original vault files, served under /download/ as a page, individual
 * files, and a streamed ZIP. Each link lives for 60 minutes and holds up to
 * 2000 files. The process keeps at most 50 links, indexed by the hash of the
 * ID. Transfer logs carry body bytes and outcome, with no link, name or path.
 */

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const { ZipFile } = require('yazl');
const P = require('./policy');
const SP = require('./safepath');
const { baseAddress, COMMON_HEADERS, escapeHtml, ID, keyOf, newId, MAX_LINKS } = require('./uploads');

const LIFE_MS = 60 * 60 * 1000;
const IDLE_MS = 5 * 60 * 1000;
const MAX_FILES = 2000;
const CHUNK = 64 * 1024;
const OPEN_READ = constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0);
const OMITTED = {
  symlink: 'symlinks',
  marker: 'policy markers',
  trash: 'trash entries',
  unreadable: 'unreadable entries',
  special: 'non-file entries',
};

function visible(name) {
  return String(name).replace(/[\x00-\x1f\x7f-\x9f]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function segment(name) {
  return encodeURIComponent(name.toWellFormed()).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function disposition(name) {
  const fallback = name.replace(/[^\x20-\x7e]|["\\%]/g, '_');
  return `attachment; filename="${fallback}"; filename*=UTF-8''${segment(name)}`;
}

function omittedLine(omitted) {
  return Object.entries(OMITTED).filter(([key]) => omitted[key])
    .map(([key, label]) => `${omitted[key]} ${label}`).join(', ');
}

function refusePath(p, reason) {
  throw new Error(`${visible(p)}: ${reason}`);
}

function markerOnPath(p, root) {
  return path.relative(root.path, p.path).split(path.sep).some(name => SP.sameName(name, P.POLICY_FILE));
}

// Check each path step before applying its marker, so a marker in the trash
// cannot make the trash that contains it visible.
function downloadPolicy(real, isDir, root, memo) {
  let at = root;
  let policy = P.applyMarker(P.unrestricted(), at, memo);
  const parts = path.relative(root.path, real.path).split(path.sep).filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    at = SP.child(at, parts[i]);
    if (P.inTrash(at.path, P.trashDirOf(policy))) refusePath(real.path, 'in the trash');
    if (i < parts.length - 1 || isDir) policy = P.applyMarker(policy, at, memo);
  }
  return policy;
}

async function inspect(raw, resolver, memo) {
  const p = resolver.resolveSafe(raw);
  if (markerOnPath(p, resolver.root)) refusePath(p.path, 'a policy marker');
  const st = await fs.lstat(p.path, { bigint: true });
  if (st.isSymbolicLink()) refusePath(p.path, 'a symlink');
  if (!st.isFile() && !st.isDirectory()) refusePath(p.path, 'not a file or folder');
  const real = SP.canonical(p);
  if (markerOnPath(real, resolver.root)) refusePath(p.path, 'a policy marker');
  const policy = downloadPolicy(real, st.isDirectory(), resolver.root, memo);
  return { p, real, st, policy };
}

async function readableFile(real) {
  const handle = await fs.open(real.path, OPEN_READ);
  try {
    const st = await handle.stat({ bigint: true });
    if (!st.isFile()) refusePath(real.path, 'not a file');
    return st;
  } finally {
    await handle.close();
  }
}

async function collect(paths, resolver) {
  const memo = new Map();
  const omitted = {};
  const selected = new Map();
  const roots = [];
  const skip = key => { omitted[key] = (omitted[key] || 0) + 1; };

  async function add(p, real, named) {
    if (selected.has(real.path)) return;
    let st;
    try { st = await readableFile(real); }
    catch {
      if (named) refusePath(p.path, 'cannot be read');
      skip('unreadable');
      return;
    }
    if (selected.size === MAX_FILES) throw new Error(`more than ${MAX_FILES} files`);
    const { size, mtimeNs, ctimeNs } = st;
    selected.set(real.path, { p, real, name: path.basename(p.path), size, mtimeNs, ctimeNs });
  }

  async function walk(shown, dir, policy, named) {
    let entries;
    try { entries = await fs.readdir(dir.path, { withFileTypes: true }); }
    catch {
      if (named) refusePath(shown.path, 'folder cannot be read');
      skip('unreadable');
      return;
    }
    const trash = P.trashDirOf(policy);
    for (const entry of entries) {
      const real = SP.child(dir, entry.name);
      if (SP.sameName(entry.name, P.POLICY_FILE)) { skip('marker'); continue; }
      if (entry.isSymbolicLink()) { skip('symlink'); continue; }
      if (P.isTrashAt(real.path, trash)) { skip('trash'); continue; }
      const p = SP.child(shown, entry.name);
      if (entry.isDirectory()) await walk(p, real, P.applyMarker(policy, real, memo), false);
      else if (entry.isFile()) await add(p, real, false);
      else skip('special');
    }
  }

  for (const raw of paths) {
    const { p, real, st, policy } = await inspect(raw, resolver, memo);
    roots.push({ p, isDir: st.isDirectory() });
    if (st.isDirectory()) await walk(p, real, policy, true);
    else await add(p, real, true);
  }
  const skipped = omittedLine(omitted);
  if (!selected.size) throw new Error(`No files to download.${skipped ? ` Left out: ${skipped}.` : ''}`);
  const files = [...selected.values()];
  setZipNames(files, roots, resolver.root);
  const zipName = roots.length === 1 && roots[0].isDir ? `${path.basename(roots[0].p.path) || 'files'}.zip` : 'files.zip';
  return { files, skipped, zipName };
}

function setZipNames(files, roots, root) {
  const parents = roots.map(({ p }) => p.path === root.path ? p.path : path.dirname(p.path));
  let common = parents[0];
  for (const parent of parents) {
    while (!SP.inside(parent, common)) common = path.dirname(common);
  }
  const usedFiles = new Map();
  const usedFolders = new Map();
  const collision = (file, other) => {
    throw new Error(`ZIP name collision: ${visible(other.p.path)} and ${visible(file.p.path)}`);
  };
  for (const file of files) {
    const name = path.relative(common, file.p.path).split(path.sep).join('/').replace(/\\/g, '_')
      .replace(/^([a-z]):/i, '$1_').toWellFormed();
    const taken = usedFiles.get(name) || usedFolders.get(name);
    if (taken) collision(file, taken);
    for (let dir = path.posix.dirname(name); dir !== '.'; dir = path.posix.dirname(dir)) {
      if (usedFiles.has(dir)) collision(file, usedFiles.get(dir));
      if (!usedFolders.has(dir)) usedFolders.set(dir, file);
    }
    usedFiles.set(name, file);
    file.zipPath = name;
  }
}

function fileRoute(file, index) {
  return `${index + 1}/${segment(file.name)}`;
}

function linkAnswer(link, url) {
  const { files, expires, skipped } = link;
  const until = new Date(expires).toISOString().replace(/\.\d+Z$/, '').replace('T', ' ');
  const total = files.reduce((size, file) => size + file.size, 0n);
  const lines = [`Download link for ${files.length} ${files.length === 1 ? 'file' : 'files'} (${total} bytes), valid until ${until} UTC.`];
  if (files.length === 1) lines.push(`${url}/${fileRoute(files[0], 0)}`);
  else {
    lines.push(`Download page: ${url}`, `Download all as ZIP: ${url}/all.zip`);
    for (const [i, file] of files.slice(0, 20).entries()) lines.push(`${visible(file.p.path)}: ${url}/${fileRoute(file, i)}`);
  }
  if (skipped) lines.push(`Left out: ${skipped}.`);
  lines.push('To work with a file, fetch the link with curl or Python. Do not use a browser to fetch it. To look at a picture, use read_media_file. Give the user the link.');
  return lines.join('\n');
}

class ChangedFile extends Error {
  constructor(file) {
    super(`${visible(file.name)} has changed since the link was made - ask for a new link`);
  }
}

function unchanged(st, file) {
  if (!st.isFile() || st.size !== file.size || st.mtimeNs !== file.mtimeNs || st.ctimeNs !== file.ctimeNs)
    throw new ChangedFile(file);
}

async function openFile(file, resolver, memo) {
  let handle;
  try {
    const { real, st } = await inspect(file.p.path, resolver, memo);
    if (real.path !== file.real.path) throw new ChangedFile(file);
    unchanged(st, file);
    handle = await fs.open(real.path, OPEN_READ);
    unchanged(await handle.stat({ bigint: true }), file);
    return handle;
  } catch {
    if (handle) await handle.close();
    throw new ChangedFile(file);
  }
}

// Read exactly the promised span, checking the descriptor before yielding its
// last chunk. A short read followed by EOF cannot finish the response.
async function* fileBytes(handle, file, start, end, signal) {
  for (let at = start; at < end;) {
    signal.throwIfAborted();
    const left = end - at;
    const chunk = Buffer.allocUnsafe(left < BigInt(CHUNK) ? Number(left) : CHUNK);
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, at);
    if (!bytesRead) throw new ChangedFile(file);
    at += BigInt(bytesRead);
    if (at === end) unchanged(await handle.stat({ bigint: true }), file);
    signal.throwIfAborted();
    yield chunk.subarray(0, bytesRead);
  }
  if (start === end) unchanged(await handle.stat({ bigint: true }), file);
}

// Null means ignore Range, false means a valid but unsatisfiable range.
function byteRange(value, size) {
  const m = typeof value === 'string' && /^bytes=(\d*)-(\d*)$/i.exec(value.trim());
  if (!m || (!m[1] && !m[2])) return null;
  if (!m[1]) {
    const suffix = BigInt(m[2]);
    return !suffix || !size ? false : { start: suffix >= size ? 0n : size - suffix, end: size };
  }
  const start = BigInt(m[1]);
  const end = m[2] ? BigInt(m[2]) + 1n : size;
  if (m[2] && end <= start) return null;
  return start >= size ? false : { start, end: end > size ? size : end };
}

function sendHead(res, status, headers = {}) {
  res.writeHead(status, { ...COMMON_HEADERS, ...headers });
}

async function writeBody(res, chunks, state) {
  const { signal } = state;
  const timer = setTimeout(() => res.destroy(), IDLE_MS).unref();
  try {
    for await (const chunk of chunks) {
      signal.throwIfAborted();
      if (state.bytes + BigInt(chunk.length) > state.length) throw new Error('download exceeded its declared length');
      await new Promise((resolve, reject) => {
        const closed = () => reject(signal.reason);
        signal.addEventListener('abort', closed, { once: true });
        res.write(chunk, err => {
          signal.removeEventListener('abort', closed);
          if (err) reject(err);
          else {
            state.bytes += BigInt(chunk.length);
            resolve();
          }
        });
      });
      timer.refresh();
    }
    if (state.bytes !== state.length) throw new Error('download fell short of its declared length');
    res.end();
  } finally {
    clearTimeout(timer);
  }
}

async function serveFile(req, res, link, file, state) {
  const handle = await openFile(file, link.resolver, new Map());
  try {
    state.signal.throwIfAborted();
    const etag = `"${file.size.toString(16)}-${file.mtimeNs.toString(16)}-${file.ctimeNs.toString(16)}"`;
    const ifRange = req.headers['if-range'];
    const range = req.method === 'GET' && (ifRange === undefined || ifRange === etag)
      ? byteRange(req.headers.range, file.size) : null;
    const headers = { 'Accept-Ranges': 'bytes', ETag: etag };
    if (range === false) {
      sendHead(res, 416, { ...headers, 'Content-Range': `bytes */${file.size}`, 'Content-Length': '0' });
      res.end();
      return 'range not satisfiable';
    }
    const { start, end } = range || { start: 0n, end: file.size };
    state.length = end - start;
    if (range) headers['Content-Range'] = `bytes ${start}-${end - 1n}/${file.size}`;
    sendHead(res, range ? 206 : 200, {
      ...headers, 'Content-Type': 'application/octet-stream',
      'Content-Length': String(end - start), 'Content-Disposition': disposition(file.name),
    });
    if (req.method === 'HEAD') res.end();
    else await writeBody(res, fileBytes(handle, file, start, end, state.signal), state);
  } finally {
    await handle.close();
  }
}

async function* zipFileBytes(file, resolver, memo, signal) {
  signal.throwIfAborted();
  const handle = await openFile(file, resolver, memo);
  try {
    yield* fileBytes(handle, file, 0n, file.size, signal);
  } finally {
    await handle.close();
  }
}

async function serveZip(req, res, link, state) {
  const { signal } = state;
  const memo = new Map();
  for (const file of link.files) {
    signal.throwIfAborted();
    const handle = await openFile(file, link.resolver, memo);
    await handle.close();
  }
  signal.throwIfAborted();

  const zip = new ZipFile();
  let active;
  let closed;
  let first;
  let started = false;
  const stop = () => {
    zip.outputStream.destroy();
    active?.destroy();
  };
  const fail = err => {
    zip.outputStream.destroy(err);
    active?.destroy();
  };
  zip.on('error', fail);
  // The iterator sees output errors, including errors raised before it starts.
  zip.outputStream.on('error', () => {});
  signal.addEventListener('abort', stop, { once: true });
  try {
    for (const file of link.files) {
      zip.addReadStreamLazy(file.zipPath, {
        size: Number(file.size), compress: false, mtime: new Date(Math.max(0, Number(file.mtimeNs / 1000000n))), mode: 0o100644,
      }, cb => {
        const start = () => {
          if (signal.aborted || zip.outputStream.destroyed) return;
          const source = Readable.from(zipFileBytes(file, link.resolver, memo, signal), { objectMode: false });
          active = source;
          closed = new Promise(resolve => source.once('close', resolve));
          source.on('error', fail);
          cb(null, source);
        };
        // yazl asks for the first stream while registering entries. Defer it
        // until the size is known and the request needs a body.
        if (started) start();
        else first = start;
      });
    }
    let size;
    // Keep yazl's size calculation and writer on the same end record format.
    const centralSize = link.files.reduce((sum, file) => sum + 46 + Buffer.byteLength(file.zipPath) + 9, 0);
    zip.end({ forceZip64Format: centralSize >= 0xffff }, length => { size = length; });
    if (!Number.isSafeInteger(size) || size < 0) throw new Error('ZIP size is unavailable');
    state.length = BigInt(size);
    sendHead(res, 200, {
      'Content-Type': 'application/zip',
      'Content-Length': String(size), 'Content-Disposition': disposition(link.zipName),
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    started = true;
    first();
    await writeBody(res, zip.outputStream, state);
  } finally {
    signal.removeEventListener('abort', stop);
    stop();
    await closed;
  }
}

async function transfer(req, res, send, log) {
  const controller = new AbortController();
  const state = { signal: controller.signal, bytes: 0n, length: 0n };
  const completed = new Promise(resolve => {
    res.once('finish', () => resolve(true));
    res.once('close', () => { controller.abort(); resolve(false); });
  });
  let outcome = 'broken off';
  try {
    let refusal;
    try { refusal = await send(state); }
    catch (e) {
      if (res.destroyed || res.headersSent) { res.destroy(); return; }
      const changed = e instanceof ChangedFile;
      refusal = changed ? 'file changed' : 'could not serve download';
      const body = Buffer.from(changed ? e.message : refusal);
      state.length = BigInt(body.length);
      sendHead(res, changed ? 409 : 500, {
        'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': String(body.length),
      });
      if (req.method === 'HEAD') res.end();
      else await writeBody(res, [body], state);
    }
    if (await completed && state.bytes === state.length) outcome = refusal ? `refused (${refusal})` : 'sent';
  } catch {
    res.destroy();
  } finally {
    if (req.method === 'GET') log(`everkeep: download: ${state.bytes} bytes, ${outcome}`);
  }
}

function servePage(req, res, link, base) {
  const nonce = crypto.randomBytes(16).toString('base64');
  const left = Math.max(0, link.expires - Date.now());
  const body = Buffer.from(page(link.files, base, left, nonce));
  sendHead(res, 200, {
    'Content-Type': 'text/html; charset=utf-8', 'Content-Length': String(body.length),
    'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  });
  res.end(req.method === 'HEAD' ? undefined : body);
}

function createDownloads({ publicUrl = null, oauthUrl = null, lifeMs = LIFE_MS } = {}) {
  const links = new Map();
  const prune = now => {
    for (const [key, link] of links) if (link.expires <= now) links.delete(key);
  };

  async function create(paths, resolver, request) {
    const base = baseAddress({ publicUrl, oauthUrl, request });
    const selection = await collect(paths, resolver);
    const now = Date.now();
    prune(now);
    while (links.size >= MAX_LINKS) links.delete(links.keys().next().value);
    const id = newId();
    const link = { ...selection, resolver, expires: now + lifeMs };
    const answer = linkAnswer(link, `${base}/download/${id}`);
    links.set(keyOf(id), link);
    return answer;
  }

  function handle(req, res, rest, log = m => process.stderr.write(m + '\n')) {
    const m = /^\/([^/]+)(?:\/(all\.zip|([1-9]\d*)\/[^/]+)?)?$/.exec(rest);
    prune(Date.now());
    const link = m && ID.test(m[1]) ? links.get(keyOf(m[1])) : null;
    const file = link && m[3] ? link.files[Number(m[3]) - 1] : null;
    if (!link || (m[3] && !file)) {
      sendHead(res, 404, { 'Content-Length': '0' });
      res.end();
    } else if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendHead(res, 405, { Allow: 'GET, HEAD', 'Content-Length': '0' });
      res.end();
    } else if (!m[2]) {
      servePage(req, res, link, rest.endsWith('/') ? '' : `${m[1]}/`);
    } else {
      void transfer(req, res, state => file ? serveFile(req, res, link, file, state) : serveZip(req, res, link, state), log);
    }
  }

  const prefix = publicUrl ? new URL(publicUrl).pathname.replace(/\/$/, '') : '';
  return { create, handle, prefix };
}

function sizeLabel(bytes) {
  if (bytes < 1024n) return `${bytes} bytes`;
  if (bytes < 1024n * 1024n) return `${(Number(bytes) / 1024).toFixed(1)} KB`;
  return `${(Number(bytes) / (1024 * 1024)).toFixed(1)} MB`;
}

function page(files, base, left, nonce) {
  const rows = files.map((file, i) => `<li><span class="name">${escapeHtml(file.zipPath)}</span>
  <span class="size">${sizeLabel(file.size)}</span> <a class="button" href="${base}${fileRoute(file, i)}">Download</a></li>`).join('\n');
  const zip = files.length > 1 ? `<a class="button" href="${base}all.zip">Download all as ZIP</a>` : '';
  return `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Download files</title>
<style nonce="${nonce}">
  :root { color-scheme: light dark; }
  body { font-family: -apple-system, "Segoe UI", Roboto, sans-serif; margin: 0; padding: 24px;
         background: #fafafa; color: #212121; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  .sub, .size { color: #666; font-size: 13px; }
  ul { list-style: none; padding: 0; max-width: 900px; }
  li { padding: 10px 0; border-bottom: 1px solid rgba(127,127,127,.25); font-size: 14px; }
  .name { font-family: ui-monospace, "SF Mono", Menlo, monospace; overflow-wrap: anywhere; }
  .button { display: inline-block; padding: 6px 12px; margin: 3px 0; border: 1px solid;
            border-radius: 4px; color: inherit; text-decoration: none; }
  .button:hover { background: rgba(127,127,127,.14); }
  .button:focus-visible { outline: 2px solid; outline-offset: 2px; }
  .expired .button { display: none; }
  @media (prefers-color-scheme: dark) {
    body { background: #121212; color: #e6e6e6; }
    .sub, .size { color: #a8a8a8; }
  }
</style>
</head><body>
<h1>Download files</h1>
<p class="sub" id="time">Link expires in ${Math.ceil(left / 60000)} min.</p>
${zip}
<ul>
${rows}
</ul>
<script nonce="${nonce}">
const deadline = performance.now() + ${left};
const time = document.getElementById("time");
function tick() {
  const seconds = Math.ceil((deadline - performance.now()) / 1000);
  if (seconds <= 0) {
    document.body.classList.add("expired");
    time.textContent = "This link has expired. Ask for a new link.";
    return;
  }
  time.textContent = "Link expires in " + Math.floor(seconds / 60) + " min " + seconds % 60 + " s.";
  setTimeout(tick, 1000);
}
tick();
</script>
</body></html>`;
}

module.exports = { createDownloads };
