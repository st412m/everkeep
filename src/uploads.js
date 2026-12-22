'use strict';
/**
 * Upload links of create_upload_link and the answers under /upload/.
 *
 * A link is 32 random bytes as hex; the store keeps it in memory only, under
 * its SHA-256, with the folder (a verified vault path), the times and the
 * files taken. A link lives 15 minutes and takes at most 20 saved files; a
 * file in progress when it expires is finished. At most 50 links live at once:
 * making another drops the oldest. Expired links are dropped.
 *
 * Routes (the path after /upload; http.js strips any prefix):
 *   GET, HEAD /<id> and /<id>/   the upload page; opening it uses nothing up
 *   PUT /<id>/<name>             the raw bytes of one file; the name is
 *                                percent-encoded UTF-8, one segment;
 *                                ?unpack=1 opts in to unpacking a ZIP
 * A wrong or expired id is not handled here (http.js answers a bare 404);
 * another method on a live link is 405 with Allow.
 *
 * A PUT body is streamed into the incoming directory with its SHA-256, then
 * saved or unpacked by the same store as save_attachments. One log line per
 * upload, never the link, a file name or a vault path.
 */

const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const path = require('path');
const A = require('./attachments');
const B = require('./body');

const LIFE_MS = 15 * 60 * 1000;
const MAX_FILES = 20;
const MAX_LINKS = 50;
const ID = /^[0-9a-f]{64}$/;

// Answered on every upload route.
const COMMON_HEADERS = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};

// Host names that get http when the request names no scheme: besides these
// suffixes, localhost, an IP address and a name without a dot.
const LOCAL_SUFFIXES = ['.local', '.lan', '.home.arpa', '.internal'];
const LABEL = '[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?';
const HOST_HEADER = new RegExp(`^(?:${LABEL}(?:\\.${LABEL})*|\\[[0-9A-Fa-f:.]+\\])(?::(\\d{1,5}))?$`);

const NO_HOST = 'Refused - the request carries no usable Host header to build the link from; set upload_public_url. No link was made.';

function keyOf(id) {
  return crypto.createHash('sha256').update(id).digest('hex');
}

function newId() {
  return crypto.randomBytes(32).toString('hex');
}

function isLocalName(hostname) {
  const bare = hostname.replace(/^\[|\]$/g, '');
  return hostname === 'localhost' || net.isIP(bare) !== 0 || !hostname.includes('.') ||
    LOCAL_SUFFIXES.some(s => hostname.endsWith(s));
}

// The address links start with, without a trailing slash: publicUrl, else
// oauthUrl without /mcp, else the Host header of the request with the scheme
// of its X-Forwarded-Proto (first value) when that is http or https, else
// http for a local name and https for any other.
function baseAddress({ publicUrl = null, oauthUrl = null, request = null }) {
  if (publicUrl) return publicUrl;
  if (oauthUrl) return oauthUrl.replace(/\/mcp$/, '');
  const host = request && typeof request.host === 'string' ? request.host : '';
  const m = host.length <= 260 ? HOST_HEADER.exec(host) : null;
  if (!m || (m[1] !== undefined && Number(m[1]) > 65535)) throw new Error(NO_HOST);
  let hostname;
  try { hostname = new URL(`http://${host}`).hostname; } catch { throw new Error(NO_HOST); }
  const first = String((request && request.forwardedProto) || '').split(',')[0].trim().toLowerCase();
  const scheme = first === 'http' || first === 'https' ? first : isLocalName(hostname) ? 'http' : 'https';
  return `${scheme}://${host.toLowerCase()}`;
}

// The file name of a PUT path segment: { name } or { error }.
function fileName(raw) {
  let s;
  try { s = decodeURIComponent(raw); }
  catch {
    return { error: "the file name is not percent-encoded UTF-8 - put a plain name at the end of the link: curl -T FILE '<link>/name.ext'" };
  }
  if (/[\\/]/.test(s)) return { error: 'the file name must not hold / or \\' };
  const name = A.cleanName(s, null);
  return name === null ? { error: 'no usable file name' } : { name };
}

// Streams the body of req into a new file in `dir`. Resolves to
// { ok: true, file, size, sha256, head } or { ok: false, why } with why
// 'large' (past maxBytes), 'write' (the file could not be written) or 'cut'
// (the body ended early or the connection broke). On failure the file is
// removed before the promise resolves and req is paused, its listeners off.
function receive(req, { dir, maxBytes }) {
  return new Promise(resolve => {
    const file = path.join(dir, A.TEMP_PREFIX + crypto.randomBytes(16).toString('hex'));
    const out = fs.createWriteStream(file, { flags: 'wx', mode: 0o600 });
    const hash = crypto.createHash('sha256');
    const headChunks = [];
    let headLength = 0;
    let total = 0;
    let done = false;
    let ended = false;
    // Set when opening failed: a file of that name, if any, was not created here.
    let notOurs = false;

    const detach = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onBroken);
      req.off('close', onClose);
    };

    const fail = why => {
      if (done) return;
      done = true;
      detach();
      req.pause();
      const remove = () => (notOurs ? resolve({ ok: false, why }) : fs.unlink(file, () => resolve({ ok: false, why })));
      if (out.closed) remove();
      else {
        out.once('close', remove);
        out.destroy();
      }
    };

    function onData(chunk) {
      if (done) return;
      total += chunk.length;
      if (total > maxBytes) return fail('large');
      hash.update(chunk);
      if (headLength < A.HEAD_BYTES) {
        const part = chunk.subarray(0, A.HEAD_BYTES - headLength);
        headChunks.push(part);
        headLength += part.length;
      }
      if (!out.write(chunk)) req.pause();
    }
    function onEnd() {
      ended = true;
      if (done) return;
      detach();
      out.end();
    }
    function onBroken() { fail('cut'); }
    function onClose() { if (!ended) fail('cut'); }

    out.on('error', e => {
      if (e && e.syscall === 'open') notOurs = true;
      fail('write');
    });
    out.on('drain', () => { if (!done) req.resume(); });
    out.on('close', () => {
      if (done || !out.writableFinished) return;
      done = true;
      resolve({ ok: true, file, size: total, sha256: hash.digest('hex'), head: Buffer.concat(headChunks, headLength) });
    });

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onBroken);
    req.on('close', onClose);
  });
}

/**
 * The link store. dir: the incoming directory; maxBytes: the largest file;
 * publicUrl: upload_public_url (no trailing slash) or null; oauthUrl:
 * oauth.public_url or null. lifeMs and maxFiles are for tests.
 */
function createUploads({ dir, maxBytes, publicUrl = null, oauthUrl = null, lifeMs = LIFE_MS, maxFiles = MAX_FILES }) {
  if (typeof dir !== 'string' || dir === '') throw new TypeError('createUploads: dir is required');
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) throw new TypeError('createUploads: maxBytes is required');
  const links = new Map();
  const S = () => require('./server');

  const prune = now => {
    for (const [key, link] of links) if (link.expires <= now) links.delete(key);
  };

  const lookup = id => {
    if (!ID.test(id)) return null;
    prune(Date.now());
    return links.get(keyOf(id)) || null;
  };

  // A new link for the verified folder `folder`; rel is its path relative to
  // the vault, shown on the page. request: see baseAddress. Returns
  // { url, expires, maxFiles }.
  function create(folder, rel, request = null) {
    const base = baseAddress({ publicUrl, oauthUrl, request });
    const now = Date.now();
    prune(now);
    while (links.size >= MAX_LINKS) links.delete(links.keys().next().value);
    const id = newId();
    links.set(keyOf(id), { folder, rel, created: now, expires: now + lifeMs, saved: 0, pending: 0 });
    return { url: `${base}/upload/${id}`, expires: now + lifeMs, maxFiles };
  }

  // The text of a refusal from the vault, with the vault's own path taken out.
  const relText = text => {
    const root = S().vaultPath();
    return text.split(root + path.sep).join('').split(root).join('.');
  };

  const send = (res, status, obj, extra = {}) => {
    const body = Buffer.from(JSON.stringify(obj), 'utf8');
    res.writeHead(status, { ...COMMON_HEADERS, ...extra, 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length });
    res.end(body);
  };

  // A refusal before the body is read: the body is drained as body.js does,
  // so the client still receives the answer.
  const refuseUnread = (req, res, status, error) => {
    B.readBody(req, { limit: 0 }).then(r => {
      if (r.aborted) return;
      B.sendTooLarge(req, res, status, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' }, JSON.stringify({ ok: false, error }), r.destroy);
    });
  };

  async function put(req, res, link, raw, log) {
    const line = (size, outcome, reason) => log(`everkeep: upload: ${size} bytes, ${outcome}${reason ? ` (${reason})` : ''}`);
    const refuse = (status, error, reason) => {
      line(0, 'refused', reason);
      refuseUnread(req, res, status, error);
    };
    const encoding = String(req.headers['content-encoding'] || 'identity').trim().toLowerCase();
    if (encoding !== 'identity') return refuse(415, 'the body is compressed (Content-Encoding), which is not supported', 'compressed body');
    const declared = req.headers['content-length'];
    if (declared !== undefined && Number(declared) > maxBytes) return refuse(413, `the file is larger than ${maxBytes} bytes`, 'larger than the limit');
    const n = fileName(raw);
    if (n.error) return refuse(400, n.error, 'no usable name');
    if (link.saved + link.pending >= maxFiles) return refuse(403, `this link has taken its ${maxFiles} files - ask for a new link`, 'the link has taken its files');

    link.pending++;
    try {
      const d = await receive(req, { dir, maxBytes });
      if (!d.ok) {
        if (d.why === 'cut') { line(0, 'refused', 'the body was cut short'); return; }
        const large = d.why === 'large';
        line(0, 'refused', large ? 'larger than the limit' : 'could not write the file');
        const status = large ? 413 : 500;
        const error = large ? `the file is larger than ${maxBytes} bytes` : 'could not write the file';
        // A body that has fully arrived may already have emitted 'end': there
        // is nothing left to drain.
        if (req.complete) {
          return B.sendTooLarge(req, res, status, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' }, JSON.stringify({ ok: false, error }), false);
        }
        req.resume();
        return refuseUnread(req, res, status, error);
      }
      const server = S();
      const query = req.url.indexOf('?');
      const unpack = query !== -1 && new URLSearchParams(req.url.slice(query + 1)).get('unpack') === '1';
      const zip = server.archiveUpload(n.name, d.head, unpack);
      if (zip.archive) {
        const r = await server.storeArchive(link.folder, n.name, d);
        if (!r.ok) {
          line(d.size, 'refused', server.archiveLogReason(r));
          return send(res, r.status, { ok: false, error: server.archiveErrorText(r), entry: r.entry, reason: r.reason });
        }
        link.saved++;
        const { ok, status, path, files, already, left, size } = r;
        line(d.size, 'unpacked', server.archiveLogReason(r));
        return send(res, 200, { ok, status, path, files, already, left, size });
      }
      const r = await server.storeFile(link.folder, n.name, d);
      if (r.status === 'refused') {
        line(d.size, 'refused', 'the vault refused the target');
        return send(res, 403, { ok: false, error: relText(r.reason) });
      }
      if (r.status === 'failed') {
        line(d.size, 'refused', 'could not write the file');
        return send(res, 500, { ok: false, error: 'could not write the file' });
      }
      if (r.status === 'taken') {
        line(d.size, 'refused', 'the name is taken by another file');
        return send(res, 409, { ok: false, error: `${r.rel} already exists with other content - nothing was overwritten; rename the file and send it again` });
      }
      if (r.status === 'already') {
        line(d.size, 'already saved');
        const answer = { ok: true, status: 'already saved', path: r.rel, size: d.size, rev: r.rev };
        if (zip.note) answer.note = zip.note;
        return send(res, 200, answer);
      }
      link.saved++;
      line(d.size, 'saved');
      const answer = { ok: true, status: 'saved', path: r.rel, size: d.size, rev: r.rev };
      if (r.name !== n.name) answer.note = `renamed from ${n.name}`;
      if (zip.note) answer.note = answer.note ? `${answer.note}; ${zip.note}` : zip.note;
      return send(res, 200, answer);
    } finally {
      link.pending--;
    }
  }

  function servePage(req, res, link) {
    const nonce = crypto.randomBytes(16).toString('base64');
    const body = Buffer.from(page({
      folder: link.rel === '' ? '/' : link.rel,
      leftMs: Math.max(0, link.expires - Date.now()),
      filesLeft: Math.max(0, maxFiles - link.saved),
      maxBytes,
    }, nonce), 'utf8');
    res.writeHead(200, {
      ...COMMON_HEADERS,
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': body.length,
      'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  }

  // rest: the request path after /upload, still percent-encoded. Returns false
  // when it names no live link (the caller answers 404).
  function handle(req, res, rest, log = m => process.stderr.write(m + '\n')) {
    const m = /^\/([^/]+)(?:\/([^/]*))?$/.exec(rest);
    if (!m) return false;
    const link = lookup(m[1]);
    if (!link) return false;
    const file = m[2] !== undefined && m[2] !== '';
    if (!file && (req.method === 'GET' || req.method === 'HEAD')) { servePage(req, res, link); return true; }
    if (m[2] !== undefined && req.method === 'PUT') {
      put(req, res, link, m[2], log).catch(e => {
        log(`everkeep: upload: failed (${(e && e.name) || 'Error'})`);
        if (!res.headersSent) send(res, 500, { ok: false, error: 'internal error' });
        else res.end();
      });
      return true;
    }
    res.writeHead(405, { ...COMMON_HEADERS, 'Allow': file ? 'PUT' : 'GET, HEAD', 'Content-Length': '0' });
    res.end();
    return true;
  }

  const prefix = publicUrl ? new URL(publicUrl).pathname.replace(/\/$/, '') : '';
  return { create, handle, prefix, size: () => links.size };
}

// ---------------------------------------------------------------------------
// The page
// ---------------------------------------------------------------------------

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

// JSON that cannot end the script element it sits in.
function scriptJson(value) {
  return JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function page(cfg, nonce) {
  const folder = escapeHtml(cfg.folder);
  return `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Upload to ${folder}</title>
<style nonce="${nonce}">
  :root { color-scheme: light dark; }
  body { font-family: -apple-system, "Segoe UI", Roboto, sans-serif; margin: 0; padding: 24px;
         background: #fafafa; color: #212121; }
  h1 { font-size: 20px; margin: 0 0 4px; overflow-wrap: anywhere; }
  .sub { color: #888; font-size: 13px; margin-bottom: 20px; }
  #drop { max-width: 900px; box-sizing: border-box; border: 2px dashed rgba(127,127,127,.45); border-radius: 8px;
          padding: 28px 16px; text-align: center; }
  #drop.over { border-color: #1976d2; background: rgba(25,118,210,.07); }
  #files { display: none; }
  button { font: inherit; padding: 8px 16px; cursor: pointer; }
  #unpack-option { display: block; margin-top: 10px; }
  .hint { color: #888; font-size: 12px; margin-top: 10px; }
  .hint.done { color: inherit; }
  ul { list-style: none; padding: 0; margin: 20px 0 0; max-width: 900px; }
  li { padding: 10px 0; border-bottom: 1px solid rgba(127,127,127,.25); font-size: 14px; }
  .name { font-family: ui-monospace, "SF Mono", Menlo, monospace; overflow-wrap: anywhere; }
  progress { display: block; width: 100%; margin: 6px 0 2px; }
  .ok { color: #2e7d32; font-size: 13px; }
  .err { color: #c62828; font-size: 13px; }
  .expired #drop { opacity: .45; }
  .expired #sub { color: #c62828; }
  @media (prefers-color-scheme: dark) {
    body { background: #121212; color: #e6e6e6; }
    .sub, .hint { color: #a8a8a8; }
    #drop { border-color: rgba(255,255,255,.32); }
    #drop.over { border-color: #64b5f6; background: rgba(100,181,246,.12); }
    li { border-bottom-color: rgba(255,255,255,.16); }
    .ok { color: #81c784; }
    .err, .expired #sub { color: #ef9a9a; }
  }
</style>
</head><body>
<h1>Upload to ${folder}</h1>
<div class="sub" id="sub">&nbsp;</div>
<div id="drop">
  <button type="button" id="pick">Choose files</button>
  <input type="file" id="files" multiple>
  <div class="hint" id="limits"></div>
  <label id="unpack-option"><input type="checkbox" id="unpack"> Unpack ZIP files</label>
</div>
<ul id="list"></ul>
<div class="hint done" id="done" hidden>Done? Go back to the chat and say so.</div>
<script nonce="${nonce}">
const CFG = ${scriptJson(cfg)};
const deadline = performance.now() + CFG.leftMs;
const queue = [];
let left = CFG.filesLeft, busy = false, expired = false, stored = 0;
// Relative to the page, whether its address ends in a slash or not.
const base = location.pathname.endsWith("/") ? "" : location.pathname.slice(location.pathname.lastIndexOf("/") + 1) + "/";
const $ = id => document.getElementById(id);
const MAX_NUMBER = 20;

function size(n) {
  if (n < 1024) return n + (n === 1 ? " byte" : " bytes");
  if (n < 1048576) return (n / 1024).toFixed(1) + " KB";
  return (n / 1048576).toFixed(1) + " MB";
}

function fileCount(n) {
  return n + (n === 1 ? " file" : " files");
}
$("limits").textContent = "or drop them here - up to " + fileCount(CFG.filesLeft) + ", " + size(CFG.maxBytes) + " each";

function tick() {
  const ms = deadline - performance.now();
  if (ms <= 0) return expire();
  const s = Math.ceil(ms / 1000);
  $("sub").textContent = "Time left " + Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0") + " - files left " + left;
  setTimeout(tick, 500);
}

function expire() {
  if (expired) return;
  expired = true;
  document.body.classList.add("expired");
  $("sub").textContent = "This link has expired. Ask for a new one.";
  $("pick").disabled = true;
  for (const item of queue.splice(0)) result(item, false, "not sent: the link has expired");
}

// The line sending the user back to the chat: shown once a file is saved or
// already there and nothing is waiting or sending.
function showDone() {
  $("done").hidden = !(stored > 0 && !busy && queue.length === 0);
}

function result(item, ok, text) {
  item.bar.remove();
  item.st.className = ok ? "ok" : "err";
  item.st.textContent = text;
}

function add(files) {
  if (expired) return;
  const unpack = $("unpack")?.checked === true;
  for (const f of files) {
    const li = document.createElement("li");
    const name = document.createElement("div");
    name.className = "name";
    name.textContent = f.name;
    const bar = document.createElement("progress");
    bar.max = 1;
    bar.value = 0;
    const st = document.createElement("div");
    st.className = "hint";
    st.textContent = size(f.size) + " - waiting";
    li.append(name, bar, st);
    $("list").append(li);
    queue.push({ f, bar, st, unpack });
  }
  next();
  showDone();
}

// "name (n).ext": the number goes before the last extension.
function numbered(name, n, unpack) {
  const dot = name.lastIndexOf(".");
  return dot > 0 || (unpack && name.toLowerCase() === ".zip")
    ? name.slice(0, dot) + " (" + n + ")" + name.slice(dot) : name + " (" + n + ")";
}

function next() {
  if (busy) return;
  const item = queue.shift();
  if (!item) return;
  if (expired) { result(item, false, "not sent: the link has expired"); return next(); }
  if (left <= 0) { result(item, false, "not sent: this link has taken its files - ask for a new link"); return next(); }
  if (item.f.size > CFG.maxBytes) { result(item, false, "not sent: larger than " + size(CFG.maxBytes)); return next(); }
  busy = true;
  send(item, 1);
}

// Sends the file under its own name (n = 1) or as "name (n).ext"; a name
// taken by another file (409) is tried again with the next number, up to 20.
function send(item, n) {
  item.st.textContent = size(item.f.size) + " - sending";
  item.bar.value = 0;
  const x = new XMLHttpRequest();
  const name = n === 1 ? item.f.name : numbered(item.f.name, n, item.unpack);
  x.open("PUT", base + encodeURIComponent(name) + (item.unpack ? "?unpack=1" : ""));
  x.upload.onprogress = e => { if (e.lengthComputable && e.total > 0) item.bar.value = e.loaded / e.total; };
  x.upload.onload = () => { if (item.unpack && name.toLowerCase().endsWith(".zip")) item.st.textContent = "unpacking"; };
  x.onload = () => {
    let j = null;
    try { j = JSON.parse(x.responseText); } catch {}
    if (x.status === 409 && n < MAX_NUMBER) return send(item, n + 1);
    busy = false;
    if (x.status === 404) { result(item, false, "not saved: the link has expired"); expire(); showDone(); return; }
    const saved = j && j.ok && typeof j.path === "string" ? j.path.split("/").pop() : null;
    const note = item.unpack && name.toLowerCase().endsWith(".zip") && j?.note ? " - " + j.note : "";
    if (saved !== null && j.status === "unpacked") {
      left--;
      stored++;
      result(item, true, "unpacked " + fileCount(j.files) + " into " + saved + (j.already ? " (" + j.already + " already there)" : ""));
    } else if (saved !== null && j.status === "saved") {
      left--;
      stored++;
      result(item, true, "saved as " + saved + note);
    } else if (saved !== null) {
      stored++;
      result(item, true, (n === 1 ? "already there" : "already there as " + saved) + note);
    } else {
      result(item, false, "not saved: " + (j && j.error ? j.error : "status " + x.status));
    }
    next();
    showDone();
  };
  x.onerror = () => { busy = false; result(item, false, "not saved: the upload broke off"); next(); showDone(); };
  x.send(item.f);
}

$("pick").addEventListener("click", () => $("files").click());
$("files").addEventListener("change", () => { add($("files").files); $("files").value = ""; });
const drop = $("drop");
window.addEventListener("dragover", e => e.preventDefault());
window.addEventListener("drop", e => e.preventDefault());
drop.addEventListener("dragover", e => { e.preventDefault(); drop.classList.add("over"); });
drop.addEventListener("dragleave", () => drop.classList.remove("over"));
drop.addEventListener("drop", e => { e.preventDefault(); drop.classList.remove("over"); add(e.dataTransfer.files); });
tick();
</script>
</body></html>`;
}

module.exports = { LIFE_MS, MAX_FILES, MAX_LINKS, ID, COMMON_HEADERS, createUploads, baseAddress, fileName, keyOf, newId, escapeHtml };
