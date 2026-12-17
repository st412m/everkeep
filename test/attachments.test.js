'use strict';
// Attachments: the URL check, the address guard, download() against a local
// server, sweep(), typeOf(), fixExtension() and cleanName().
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');
const A = require('../src/attachments.js');
const C = require('../src/oauth-clients.js');
const { windowsNameProblem } = require('../src/safepath.js');
const { tmpDir, symlinkSkip, POSIX_MODES } = require('./helpers.js');

const HOST = 'oaisdmntprukwest.blob.core.windows.net';
const URL_OK = `https://${HOST}/files/secretpath/photo.png?se=2026-12-17&sig=SECRETSIG`;
const TEMP_NAME = /^attachment-[0-9a-f]{32}$/;

// A plain http server on 127.0.0.1; options() send an https URL to it with its
// host name kept, through a lookup that resolves every name to 127.0.0.1.
async function local(answer) {
  const st = { count: 0, requests: 0 };
  const srv = http.createServer((req, res) => {
    st.count++;
    st.headers = req.headers;
    st.url = req.url;
    answer(req, res, st);
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  st.request = (url, opts, cb) => {
    st.requests++;
    const u = new URL(url);
    return http.request(`http://${u.hostname}:${port}${u.pathname}${u.search}`, opts, cb);
  };
  st.options = (dir, extra = {}) => ({
    dir,
    maxBytes: 10 * 1024 * 1024,
    request: st.request,
    lookup: C.guardedLookup({ resolve: (h, o, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }]), isAllowed: () => true }),
    ...extra,
  });
  st.close = () => {
    srv.closeAllConnections();
    return new Promise(r => srv.close(r));
  };
  return st;
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// A failed download: the reason, no part of the URL beyond the host, an empty dir.
function assertFailed(r, dir, reason, status) {
  assert.equal(r.ok, false, JSON.stringify(r));
  if (reason instanceof RegExp) assert.match(r.reason, reason);
  else assert.equal(r.reason, reason);
  assert.equal(r.status, status);
  assert.doesNotMatch(r.reason, /secret|SECRETSIG|files\//i);
  assert.deepEqual(fs.readdirSync(dir), []);
}

test('urlProblem: allowed host forms', () => {
  for (const ok of [
    'https://oaiusercontent.com/x',
    'https://files.oaiusercontent.com/file-abc?se=2026&sig=xyz',
    'https://a.b.oaiusercontent.com/f',
    'https://Files.OaiUserContent.com/x',
    'https://oaiusercontent.com:443/x',
    URL_OK,
    'https://oaisdmntprdenmarkeast.blob.core.windows.net/x',
    'https://OAISDMNTPRNORTHEU.blob.core.windows.net/x',
    'https://oaisdmntpreastus3.blob.core.windows.net/x',
    'https://oaisdmntprwestus2.blob.core.windows.net/x',
    'https://oaisdmntprukwest1.blob.core.windows.net/x',
    'https://OAISDMNTPREASTUS3.BLOB.CORE.WINDOWS.NET/x',
    'https://oaiusercontent.com/' + 'a'.repeat(A.URL_MAX - 'https://oaiusercontent.com/'.length),
  ]) assert.equal(A.urlProblem(ok), null, ok.slice(0, 80));
  assert.equal(A.urlProblem('https://files.example.org/x?sig=1', ['Files.Example.org']), null);
  assert.equal(A.urlProblem('https://FILES.example.org/x', ['other.example', 'files.example.org']), null);
});

test('urlProblem with anyHost: any host name; every other rule stays', () => {
  const any = { anyHost: true };
  for (const ok of ['https://files.example.org/x?sig=1', 'https://cdn.somewhere.test/a/b', URL_OK, 'https://files.example.org:443/x'])
    assert.equal(A.urlProblem(ok, [], any), null, ok);
  assert.equal(A.urlProblem('https://files.example.org/x'), 'host files.example.org is not allowed (add it to attachment_hosts if you trust it)', 'off by default');
  for (const [value, problem] of [
    ['http://files.example.org/secretpath', 'the link is not an https URL'],
    ['https://files.example.org:8443/secretpath', 'the link must use the default https port'],
    ['https://u:p@files.example.org/secretpath', 'the link must not carry a user name or a password'], // scan-secrets:allow
    ['https://files.example.org/secretpath#f', 'the link must not carry a fragment'],
    ['https://160.79.104.10/secretpath', 'the link must name a host, not an IP address'],
    ['https://[::1]/secretpath', 'the link must name a host, not an IP address'],
    ['https://files.example.org./secretpath', 'host files.example.org. must not end in a dot'],
    [{ toString: () => 'https://files.example.org/x' }, 'the link is not an https URL'],
  ]) assert.equal(A.urlProblem(value, [], any), problem, String(value));
});

test('urlProblem: look-alikes and refused forms; a reason holds neither path nor query', () => {
  const notAllowed = host => `host ${host} is not allowed (add it to attachment_hosts if you trust it)`;
  for (const host of [
    'evil-oaiusercontent.com',
    'oaiusercontent.com.evil.test',
    'x.oaisdmntprukwest.blob.core.windows.net',
    'oaisdmntpr.blob.core.windows.net',
    'oaisdmntpr3.blob.core.windows.net',
    'oaisdmntpreastus33.blob.core.windows.net',
    'oaisdmntpreast3us.blob.core.windows.net',
    'x.oaisdmntpreastus3.blob.core.windows.net',
    'oaisdmntprukwest.blob.core.windows.net.',
    'files.oaiusercontent.com.',
    'oaisdmntprukwest.blob.core.windows.net.evil.test',
    'files.example.org',
  ]) {
    const reason = A.urlProblem(`https://${host}/secretpath?sig=SECRETSIG`);
    assert.equal(reason, notAllowed(host), host);
  }
  assert.equal(A.urlProblem('https://a.files.example.org/x', ['files.example.org']), notAllowed('a.files.example.org'));
  assert.equal(A.urlProblem('https://files.example.org./x', ['files.example.org']), notAllowed('files.example.org.'));

  const HTTPS = 'the link is not an https URL';
  const USER = 'the link must not carry a user name or a password';
  const FRAGMENT = 'the link must not carry a fragment';
  const IP = 'the link must name a host, not an IP address';
  for (const [value, problem] of [
    [7, HTTPS],
    [null, HTTPS],
    [undefined, HTTPS],
    [{ toString: () => URL_OK }, HTTPS],
    ['', HTTPS],
    ['not a url', HTTPS],
    ['http://oaiusercontent.com/secretpath?sig=SECRETSIG', HTTPS],
    ['ftp://oaiusercontent.com/x', HTTPS],
    ['https://oaiusercontent.com/' + 'a'.repeat(A.URL_MAX + 1 - 'https://oaiusercontent.com/'.length), HTTPS],
    ['https://oaiusercontent.com:8443/secretpath?sig=SECRETSIG', 'the link must use the default https port'],
    ['https://u@oaiusercontent.com/secretpath', USER], // scan-secrets:allow
    ['https://u:p@oaiusercontent.com/secretpath', USER], // scan-secrets:allow
    ['https://:p@oaiusercontent.com/secretpath', USER], // scan-secrets:allow
    ['https://oaiusercontent.com/secretpath?sig=SECRETSIG#f', FRAGMENT],
    ['https://oaiusercontent.com/x#', FRAGMENT],
    ['https://160.79.104.10/secretpath', IP],
    ['https://127.0.0.1/x', IP],
    ['https://0x7f000001/x', IP],
    ['https://[::1]/x', IP],
    ['https://[2606:4700:4700::1111]/x', IP],
  ]) {
    const reason = A.urlProblem(value);
    assert.equal(reason, problem, String(value).slice(0, 80));
    assert.doesNotMatch(reason, /secret/i);
  }
});

test('attachmentAddress: publicAddress plus 198.18.0.0/15; guardedLookup refuses a mix of public and private', async () => {
  for (const a of ['1.1.1.1', '160.79.104.10', '2606:4700:4700::1111', '198.18.0.1', '198.19.255.255'])
    assert.equal(A.attachmentAddress(a, net.isIP(a)), true, a);
  for (const a of ['192.168.1.1', '127.0.0.1', '169.254.169.254', '10.0.0.5', '::1', 'fd00::1', '198.51.100.7']) // scan-secrets:allow
    assert.equal(A.attachmentAddress(a, net.isIP(a)), false, a);
  for (const a of ['198.20.0.1', '198.17.255.255', '192.168.1.1', '8.8.8.8']) // scan-secrets:allow
    assert.equal(A.attachmentAddress(a, 4), C.publicAddress(a, 4), a);
  assert.equal(C.publicAddress('198.18.0.1', 4), false, 'oauth-clients keeps refusing 198.18.0.0/15');

  const call = (lookup, options) => new Promise(resolve => lookup('host.example', options, (err, ...rest) => resolve({ err, rest })));
  const guarded = addresses => C.guardedLookup({ resolve: (h, o, cb) => cb(null, addresses), isAllowed: A.attachmentAddress });

  const fakeIp = await call(guarded([{ address: '198.18.0.7', family: 4 }]), {});
  assert.equal(fakeIp.err, null);
  assert.deepEqual(fakeIp.rest, ['198.18.0.7', 4]);
  const mixed = await call(guarded([{ address: '160.79.104.10', family: 4 }, { address: '192.168.1.1', family: 4 }]), { all: true }); // scan-secrets:allow
  assert.equal(mixed.err.code, 'EBLOCKEDADDRESS');
});

test('download: a few MB arrive whole, with size, hash, head and content type; the request carries no cookies or credentials', async () => {
  const body = crypto.randomBytes(3 * 1024 * 1024 + 17);
  const srv = await local((req, res) => {
    res.writeHead(200, { 'content-type': 'image/png; charset=binary', 'content-length': body.length });
    for (let i = 0; i < body.length; i += 100_000) res.write(body.subarray(i, i + 100_000));
    res.end();
  });
  try {
    const dir = tmpDir();
    const r = await A.download(URL_OK, srv.options(dir));
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.size, body.length);
    assert.equal(r.sha256, sha256(body));
    assert.deepEqual(r.head, body.subarray(0, 64));
    assert.equal(r.contentType, 'image/png');
    assert.equal(path.dirname(r.file), dir);
    assert.match(path.basename(r.file), TEMP_NAME);
    assert.ok(fs.readFileSync(r.file).equals(body));
    if (POSIX_MODES) assert.equal(fs.statSync(r.file).mode & 0o777, 0o600);

    assert.equal(srv.url, '/files/secretpath/photo.png?se=2026-12-17&sig=SECRETSIG');
    assert.equal(srv.headers.host.split(':')[0], HOST);
    assert.match(srv.headers['user-agent'], /^everkeep\/\d+\.\d+\.\d+/);
    assert.equal(srv.headers['accept-encoding'], 'identity');
    for (const h of ['cookie', 'authorization', 'proxy-authorization']) assert.equal(srv.headers[h], undefined, h);

    const second = await A.download(URL_OK, srv.options(dir));
    assert.notEqual(second.file, r.file, 'each download gets its own file');
    assert.equal(fs.readdirSync(dir).length, 2);
  } finally {
    await srv.close();
  }
});

test('download: an empty file, a body without content-length, and exactly maxBytes', async () => {
  const body = crypto.randomBytes(1000);
  const srv = await local((req, res) => {
    if (req.url.startsWith('/empty')) {
      res.writeHead(200, { 'content-length': 0 });
      return res.end();
    }
    if (req.url.startsWith('/chunked')) {
      res.writeHead(200);
      res.write(body.subarray(0, 10));
      return res.end(body.subarray(10));
    }
    res.writeHead(200, { 'content-length': body.length });
    res.end(body);
  });
  try {
    const dir = tmpDir();
    const empty = await A.download(`https://${HOST}/empty`, srv.options(dir));
    assert.equal(empty.ok, true, JSON.stringify(empty));
    assert.equal(empty.size, 0);
    assert.equal(empty.sha256, sha256(Buffer.alloc(0)));
    assert.deepEqual(empty.head, Buffer.alloc(0));
    assert.equal(empty.contentType, null);
    assert.equal(fs.statSync(empty.file).size, 0);

    for (const where of ['/chunked', '/sized']) {
      const r = await A.download(`https://${HOST}${where}`, srv.options(dir, { maxBytes: body.length }));
      assert.equal(r.ok, true, `${where}: ${JSON.stringify(r)}`);
      assert.equal(r.size, body.length);
      assert.equal(r.sha256, sha256(body));
      assert.deepEqual(r.head, body.subarray(0, 64));
      assert.ok(fs.readFileSync(r.file).equals(body), where);
    }
  } finally {
    await srv.close();
  }
});

test('download: one byte over maxBytes is refused, with and without content-length', async () => {
  const body = crypto.randomBytes(1001);
  const srv = await local((req, res) => {
    if (req.url.startsWith('/chunked')) {
      res.writeHead(200);
      res.write(body.subarray(0, 600));
      return res.end(body.subarray(600));
    }
    res.writeHead(200, { 'content-length': body.length });
    res.end(body);
  });
  try {
    const dir = tmpDir();
    for (const where of ['/chunked', '/sized']) {
      const r = await A.download(`https://${HOST}${where}?sig=SECRETSIG`, srv.options(dir, { maxBytes: 1000 }));
      assertFailed(r, dir, 'larger than 1000 bytes', 200);
    }
  } finally {
    await srv.close();
  }
});

test('download: statuses, content-encoding, and a refused URL makes no request', async () => {
  const srv = await local((req, res) => {
    const code = Number(req.url.split('/')[1]);
    if (code === 302) res.writeHead(302, { location: 'https://elsewhere.example/x' });
    else if (code === 200) res.writeHead(200, { 'content-encoding': 'gzip', 'content-length': 3 });
    else res.writeHead(code);
    res.end(code === 200 ? 'abc' : '');
  });
  try {
    const dir = tmpDir();
    const at = code => `https://${HOST}/${code}/secretpath?sig=SECRETSIG`;
    assertFailed(await A.download(at(302), srv.options(dir)), dir, 'status 302', 302);
    assertFailed(await A.download(at(403), srv.options(dir)), dir, 'the link has expired or was refused (403) - attach the file again', 403);
    assertFailed(await A.download(at(404), srv.options(dir)), dir, 'status 404', 404);
    assertFailed(await A.download(at(500), srv.options(dir)), dir, 'status 500', 500);
    assertFailed(await A.download(at(200), srv.options(dir)), dir, 'the answer is compressed (content-encoding), which is not supported', 200);
    assert.equal(srv.count, 5, 'the 302 was not followed');

    const before = srv.requests;
    assertFailed(await A.download('https://evil.example/secretpath?sig=SECRETSIG', srv.options(dir)), dir,
      'host evil.example is not allowed (add it to attachment_hosts if you trust it)', undefined);
    assertFailed(await A.download('http://oaiusercontent.com/x', srv.options(dir)), dir, 'the link is not an https URL', undefined);
    assert.equal(srv.requests, before, 'no request for a refused URL');

    const extra = await A.download('https://files.example.org/404/x',srv.options(dir, { extraHosts: ['files.example.org'] }));
    assert.equal(extra.ok, false);
    assert.equal(extra.reason, 'status 404');
    assert.equal(srv.requests, before + 1, 'an extra host is requested');
  } finally {
    await srv.close();
  }
});

test('download: a truncated body, a longer body, a connection reset, a refused connection and a blocked address', async () => {
  const srv = await local((req, res) => {
    if (req.url.startsWith('/truncated')) {
      res.writeHead(200, { 'content-length': 100_000 });
      res.write(Buffer.alloc(50_000, 1));
      setTimeout(() => res.socket.destroy(), 50);
    } else if (req.url.startsWith('/reset')) {
      res.writeHead(200);
      res.write(Buffer.alloc(50_000, 1));
      setTimeout(() => res.socket.resetAndDestroy(), 50);
    }
  });
  const dir = tmpDir();
  try {
    const at = where => `https://${HOST}/${where}/secretpath?sig=SECRETSIG`;
    assertFailed(await A.download(at('truncated'), srv.options(dir)), dir, /^the download broke off \(.+\)$/, 200);
    assertFailed(await A.download(at('reset'), srv.options(dir)), dir, /^the download broke off \(.+\)$/, 200);

    const blocked = C.guardedLookup({
      resolve: (h, o, cb) => cb(null, [{ address: '160.79.104.10', family: 4 }, { address: '127.0.0.1', family: 4 }]),
      isAllowed: A.attachmentAddress,
    });
    assertFailed(await A.download(at('x'), srv.options(dir, { lookup: blocked })), dir, `host ${HOST} resolves to a non-public address`, undefined);
  } finally {
    await srv.close();
  }

  // Bytes past content-length: the http parser fails on them after the body.
  const raw = net.createServer(socket => {
    socket.once('data', () => socket.end('HTTP/1.1 200 OK\r\ncontent-length: 10\r\nconnection: close\r\n\r\n0123456789EXTRA-BYTES'));
  });
  await new Promise(r => raw.listen(0, '127.0.0.1', r));
  try {
    const port = raw.address().port;
    const request = (url, opts, cb) => http.request(`http://127.0.0.1:${port}/`, opts, cb);
    const r = await A.download(URL_OK, { dir, maxBytes: 1000, request });
    assertFailed(r, dir, /^the download broke off \(.+\)$/, 200);
  } finally {
    await new Promise(r => raw.close(r));
  }

  const closed = net.createServer();
  await new Promise(r => closed.listen(0, '127.0.0.1', r));
  const port = closed.address().port;
  await new Promise(r => closed.close(r));
  const request = (url, opts, cb) => http.request(`http://127.0.0.1:${port}/`, opts, cb);
  assertFailed(await A.download(URL_OK, { dir, maxBytes: 1000, request }), dir, 'could not connect (ECONNREFUSED)', undefined);
});

test('download: abort before the request, while waiting for the answer, and in the middle of the body', async () => {
  let wrote;
  const srv = await local((req, res) => {
    if (req.url.startsWith('/body')) {
      res.writeHead(200, { 'content-length': 1_000_000 });
      res.write(Buffer.alloc(100_000, 2), () => wrote());
    }
  });
  try {
    const dir = tmpDir();
    const before = srv.requests;
    assertFailed(await A.download(URL_OK, srv.options(dir, { signal: AbortSignal.abort() })), dir, 'cancelled', undefined);
    assert.equal(srv.requests, before, 'no request with an aborted signal');

    const waiting = new AbortController();
    setTimeout(() => waiting.abort(), 100);
    assertFailed(await A.download(`https://${HOST}/silent`, srv.options(dir, { signal: waiting.signal })), dir, 'cancelled', undefined);
    assertFailed(await A.download(`https://${HOST}/silent`, srv.options(dir, { signal: AbortSignal.timeout(100) })), dir, 'timed out', undefined);

    for (const [make, reason] of [[() => new AbortController(), 'cancelled'], [null, 'timed out']]) {
      const started = new Promise(r => (wrote = r));
      const ctl = make && make();
      const signal = ctl ? ctl.signal : AbortSignal.timeout(1000);
      const pending = A.download(`https://${HOST}/body?sig=SECRETSIG`, srv.options(dir, { signal }));
      await started;
      await new Promise(r => setTimeout(r, 100));
      assert.equal(fs.readdirSync(dir).length, 1, 'the temporary file exists mid-body');
      if (ctl) ctl.abort();
      assertFailed(await pending, dir, reason, undefined);
    }
  } finally {
    await srv.close();
  }
});

test('download: dir and maxBytes are required', () => {
  assert.throws(() => A.download(URL_OK, { maxBytes: 1 }), TypeError);
  assert.throws(() => A.download(URL_OK, { dir: tmpDir() }), TypeError);
});

test('sweep removes only its own plain files; a missing directory is not an error', async () => {
  const dir = tmpDir();
  const own = ['attachment-' + 'a'.repeat(32), 'attachment-' + crypto.randomBytes(16).toString('hex')];
  const foreign = ['attachment-abc', 'attachment-' + 'g'.repeat(32), 'attachment-' + 'a'.repeat(31),'attachment-' + 'a'.repeat(32) + '.png', 'notes.md'];
  // Every file is an hour old: past the default age of 10 minutes.
  const old = new Date(Date.now() - 3600 * 1000);
  for (const name of [...own, ...foreign]) {
    fs.writeFileSync(path.join(dir, name), 'x');
    fs.utimesSync(path.join(dir, name), old, old);
  }
  const subdir = 'attachment-' + 'b'.repeat(32);
  fs.mkdirSync(path.join(dir, subdir));
  fs.writeFileSync(path.join(dir, subdir, 'inner'), 'x');
  const kept = [...foreign, subdir];
  if (!symlinkSkip()) {
    const link = 'attachment-' + 'c'.repeat(32);
    fs.symlinkSync(path.join(dir, 'notes.md'), path.join(dir, link), 'file');
    kept.push(link);
  }

  assert.equal(await A.sweep(dir), own.length);
  assert.deepEqual(fs.readdirSync(dir).sort(), kept.sort());
  assert.equal(fs.readFileSync(path.join(dir, subdir, 'inner'), 'utf8'), 'x');
  assert.equal(await A.sweep(path.join(dir, 'missing')), 0);
});

test('sweep: a fresh file stays, an old one goes; the age is a parameter', async () => {
  const dir = tmpDir();
  assert.equal(A.SWEEP_MIN_AGE_MS, 10 * 60 * 1000);
  const fresh = path.join(dir, 'attachment-' + 'd'.repeat(32));
  const nine = path.join(dir, 'attachment-' + 'e'.repeat(32));
  const eleven = path.join(dir, 'attachment-' + 'f'.repeat(32));
  for (const f of [fresh, nine, eleven]) fs.writeFileSync(f, 'x');
  const ago = min => new Date(Date.now() - min * 60 * 1000);
  fs.utimesSync(nine, ago(9), ago(9));
  fs.utimesSync(eleven, ago(11), ago(11));

  assert.equal(await A.sweep(dir), 1);
  assert.deepEqual(fs.readdirSync(dir).sort(), [path.basename(fresh), path.basename(nine)].sort());
  assert.equal(await A.sweep(dir, 5 * 60 * 1000), 1);
  assert.deepEqual(fs.readdirSync(dir), [path.basename(fresh)]);
  fs.utimesSync(fresh, ago(1), ago(1));
  assert.equal(await A.sweep(dir, 30 * 1000), 1);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('typeOf by the first bytes', () => {
  const b = (...parts) => Buffer.concat(parts.map(p => (typeof p === 'string' ? Buffer.from(p, 'latin1') : Buffer.from(p))));
  const box = brand => b([0, 0, 0, 0x18], 'ftyp', brand, [0, 0, 0, 0], 'mif1heic');
  for (const [head, type] of [
    [b([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d], 'IHDR'), 'png'],
    [b([0xff, 0xd8, 0xff, 0xe0, 0, 0x10], 'JFIF'), 'jpeg'],
    [b([0xff, 0xd8, 0xff]), 'jpeg'],
    [b('GIF89a', [1, 0, 1, 0]), 'gif'],
    [b('GIF87a'), 'gif'],
    [b('RIFF', [0x24, 0, 0, 0], 'WEBPVP8 '), 'webp'],
    [box('heic'), 'heic'],
    [box('heix'), 'heic'],
    [box('hevc'), 'heic'],
    [box('hevx'), 'heic'],
    [box('heim'), 'heic'],
    [box('heis'), 'heic'],
    [box('mif1'), 'heic'],
    [box('msf1'), 'heic'],
    [b('%PDF-1.7\n'), 'pdf'],
    [b('%PDF-'), 'pdf'],
    [b([]), null],
    [b([0x89, 0x50, 0x4e, 0x47]), null],
    [b([0xff, 0xd8]), null],
    [b('GIF8'), null],
    [b('RIFF', [0x24, 0, 0, 0], 'WAVEfmt '), null],
    [b('RIFF', [0x24, 0, 0, 0], 'WEB'), null],
    [box('isom'), null],
    [box('mp42'), null],
    [b([0, 0, 0, 0x18], 'ftyphei'), null],
    [b('%PDF'), null],
    [b('PK', [3, 4]), null],
  ]) assert.equal(A.typeOf(head), type, head.toString('latin1'));
  assert.equal(A.typeOf('%PDF-1.7'), null);
  assert.equal(A.typeOf(null), null);
});

test('fixExtension: kept, replaced, added, left alone', () => {
  for (const [name, type, want] of [
    ['photo.bin', 'jpeg', 'photo.jpg'],
    ['photo.BIN', 'png', 'photo.png'],
    ['1000016250.jpg', 'webp', '1000016250.webp'],
    ['IMG.JPEG', 'jpeg', 'IMG.JPEG'],
    ['img.Jpe', 'jpeg', 'img.Jpe'],
    ['img.jfif', 'jpeg', 'img.jfif'],
    ['shot.HEIF', 'heic', 'shot.HEIF'],
    ['shot.heic', 'heic', 'shot.heic'],
    ['doc.png', 'pdf', 'doc.pdf'],
    ['scan.webp', 'gif', 'scan.gif'],
    ['photo.heic', 'jpeg', 'photo.jpg'],
    ['scan', 'pdf', 'scan.pdf'],
    ['my scan (1)', 'png', 'my scan (1).png'],
    ['archive.tar', 'pdf', 'archive.tar'],
    ['scan.dat', 'pdf', 'scan.dat'],
    ['Детальная статистика(1).pdf', 'pdf', 'Детальная статистика(1).pdf'],
    ['photo.bin', null, 'photo.bin'],
    ['scan', null, 'scan'],
  ]) assert.equal(A.fixExtension(name, type), want, `${name} as ${type}`);
});

test('cleanName: segments, removed and replaced characters, trimming, length, device names, NFC', () => {
  const F = 'attachment-1';
  for (const [value, want] of [
    ['Детальная статистика(1).pdf', 'Детальная статистика(1).pdf'],
    ['photo.bin', 'photo.bin'],
    ['../../etc/passwd', 'passwd'],
    ['C:\\x\\y.pdf', 'y.pdf'],
    ['dir/sub\\file.txt', 'file.txt'],
    ['a\u0000b\u001fc\u007fd\u0085e\u009f.txt', 'abcde.txt'],
    ['invoice\u202Efdp.exe', 'invoicefdp.exe'],
    ['\u200Eleft\u200F\u061C\u2066x\u2069\u202A\u202C.md', 'leftx.md'],
    ['a<b>c:d"e|f?g*h.txt', 'a_b_c_d_e_f_g_h.txt'],
    ['  my file (2).txt', 'my file (2).txt'],
    ['name.txt. . ', 'name.txt'],
    ['  .hidden', '.hidden'],
    ['CON', '_CON'],
    ['nul.txt', '_nul.txt'],
    ['COM1.pdf', '_COM1.pdf'],
    ['lpt9', '_lpt9'],
    ['CONSOLE.txt', 'CONSOLE.txt'],
    ['e\u0301te\u0301.txt', '\u00e9t\u00e9.txt'],
    ['a\uD800b.txt', 'a\uFFFDb.txt'],
  ]) assert.equal(A.cleanName(value, F), want, JSON.stringify(value));

  for (const value of ['', '.', '..', '...', '   ', ' . ', 'dir/', 'a/..', '\u202E', '\u0000', 7, null, undefined, {}])
    assert.equal(A.cleanName(value, F), F, JSON.stringify(value));

  const bytes = s => Buffer.byteLength(s, 'utf8');
  const cyr = A.cleanName('Ж'.repeat(300) + '.pdf', F);
  assert.equal(cyr, 'Ж'.repeat(98) + '.pdf');
  assert.equal(bytes(cyr), 200);

  const odd = A.cleanName('a' + 'Ж'.repeat(300) + '.pdf', F);
  assert.equal(odd, 'a' + 'Ж'.repeat(97) + '.pdf');
  assert.equal(bytes(odd), 199, 'never cut inside a character');

  const emoji = A.cleanName('\u{1F600}'.repeat(100) + '.png', F);
  assert.equal(emoji, '\u{1F600}'.repeat(49) + '.png');
  assert.ok(emoji.isWellFormed());

  assert.equal(A.cleanName('x'.repeat(300), F), 'x'.repeat(200));
  assert.equal(A.cleanName('x'.repeat(199) + ' y', F), 'x'.repeat(199), 'a cut that leaves a trailing space is trimmed');
  const device = A.cleanName('CON.' + 'x'.repeat(300), F);
  assert.ok(device.startsWith('_'), device.slice(0, 10));
  assert.ok(bytes(device) <= 200);
  assert.equal(windowsNameProblem(device), null);
});
