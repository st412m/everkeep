'use strict';
// save_attachments: the tool list on and off, the call against a local server
// behind injected request and lookup, the zones, the answer and the log lines,
// and the settings through the CLI.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const S = require('../src/server.js');
const SP = require('../src/safepath.js');
const C = require('../src/oauth-clients.js');
const A = require('../src/attachments.js');
const { tmpDir, writeJson, CLI, isolatedEnv, symlinkSkip, POSIX_MODES } = require('./helpers.js');

const V = tmpDir();
const STATE = tmpDir();
const INCOMING = path.join(STATE, 'incoming');
const OUTSIDE = tmpDir();
const MAX = 64 * 1024;
const J = (...a) => path.join(V, ...a);

fs.mkdirSync(INCOMING);
fs.mkdirSync(J('free'));
fs.writeFileSync(J('free', 'a.md'), 'alpha\n');
for (const [dir, marker] of [
  ['ro', '{"readonly":true}\n'],
  ['never', '{"overwrite":"never"}\n'],
  ['rev', '{"overwrite":"rev","trash":".vault-trash"}\n'],
  ['broken', '{not json\n'],
]) {
  fs.mkdirSync(J(dir));
  fs.writeFileSync(J(dir, '.vault-policy'), marker);
}
fs.mkdirSync(J('rev', '.vault-trash'));
S.init(V, { attachments: { dir: INCOMING, maxBytes: MAX, hosts: ['files.example.org'] } });

// ---- the local server -------------------------------------------------------

const HOST = 'oaisdmntprukwest.blob.core.windows.net';
// Every URL carries a path and a signature that must never reach a log line.
const url = (key, host = HOST) => `https://${host}/files/secretpath/${key}?se=2026-12-17&sig=SECRETSIG`;
const routes = new Map();
const st = { requests: 0 };

const srv = http.createServer((req, res) => {
  const key = new URL(req.url, 'http://x').pathname.replace('/files/secretpath/', '');
  const route = routes.get(key);
  if (!route) { res.writeHead(404); res.end(); return; }
  const send = () => {
    if (route.status && route.status !== 200) { res.writeHead(route.status); res.end(); return; }
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': route.body.length });
    res.end(route.body);
  };
  if (route.before) route.before();
  if (route.delay) setTimeout(send, route.delay); else send();
});
test.before(() => new Promise(r => srv.listen(0, '127.0.0.1', r)));
test.after(() => { srv.closeAllConnections(); return new Promise(r => srv.close(r)); });

// The host name is kept, so the lookup runs for it.
const request = (u, opts, cb) => {
  st.requests++;
  const p = new URL(u);
  return http.request(`http://${p.hostname}:${srv.address().port}${p.pathname}${p.search}`, opts, cb);
};
const TRANSPORT = {
  request,
  lookup: C.guardedLookup({ resolve: (h, o, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }]), isAllowed: () => true }),
};
S.setAttachmentTransport(TRANSPORT);

let n = 0;
// A file served at a fresh key: { download_url, file_id, ...extra }.
function serve(body, extra = {}, route = {}) {
  const key = `k${++n}`;
  routes.set(key, { body, ...route });
  return { download_url: url(key), file_id: `file-${key}`, ...extra };
}

const bytes = (...parts) => Buffer.concat(parts.map(p => (typeof p === 'string' ? Buffer.from(p, 'latin1') : Buffer.from(p))));
const PNG = () => bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d], 'IHDR', crypto.randomBytes(40));
const WEBP = () => bytes('RIFF', [0x30, 0, 0, 0], 'WEBPVP8 ', crypto.randomBytes(40));
const DOCX = () => bytes('PK', [3, 4, 20, 0], '[Content_Types].xml', crypto.randomBytes(40));
const sha = buf => crypto.createHash('sha256').update(buf).digest('hex');
const rev = buf => sha(buf).slice(0, 8);
const STAMP = /attachment-\d{4}-\d{2}-\d{2}T\d{6}Z/;
const WEBP_LINE = 'WebP: ChatGPT may have compressed this picture before passing it on. To keep the original, change its extension to .bin before attaching it, or attach it in a ZIP.';

const META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': {},
};

// One tools/call; the attachment log lines it wrote; incoming is empty after it.
// rawMeta: params._meta as given, undefined leaves it out.
async function call(args, { modern = false, meta = {}, name = 'save_attachments', ...opts } = {}) {
  const logs = [];
  const write = process.stderr.write;
  process.stderr.write = function (chunk, ...rest) {
    const s = String(chunk);
    if (s.startsWith('everkeep: attachment:')) { logs.push(s); return true; }
    return write.call(this, chunk, ...rest);
  };
  let r;
  try {
    const params = { name, arguments: args };
    const m = 'rawMeta' in opts ? opts.rawMeta : modern ? { ...META, ...meta } : meta;
    if (m !== undefined) params._meta = m;
    r = await S.handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params });
  } finally {
    process.stderr.write = write;
  }
  assert.deepEqual(fs.readdirSync(INCOMING), [], 'incoming is empty after the call');
  return { text: r.result.content.map(c => c.text).join('\n'), isError: r.result.isError === true, logs, result: r.result };
}

// ---- the tool list ----------------------------------------------------------

const SCHEMA = {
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
};

test('on: 21 tools, save_attachments last with its schema, hints and _meta, in both protocol forms; TOOLS stays at 20', async () => {
  assert.equal(S.TOOLS.length, 20);
  const legacy = await S.handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const modern = await S.handleMcpRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: { _meta: META } });
  for (const tools of [legacy.result.tools, modern.result.tools]) {
    assert.equal(tools.length, 21);
    assert.equal(JSON.stringify(tools.slice(0, 20)), JSON.stringify(S.TOOLS));
    const t = tools[20];
    assert.equal(t.name, 'save_attachments');
    assert.equal(t.title, 'Save attached files');
    assert.deepEqual(t.annotations, { title: 'Save attached files', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true });
    assert.deepEqual(t.inputSchema, SCHEMA);
    assert.deepEqual(t._meta, { 'openai/fileParams': ['files'] });
    assert.ok(t.description.startsWith('Save files the user attached to the chat, or files you made, into the vault, byte for byte.'));
    assert.ok(!JSON.stringify(t.inputSchema).includes('$ref'));
  }
});

// ---- saving -----------------------------------------------------------------

test('a new folder with missing parents; several files byte for byte; size and rev; both protocol forms', async () => {
  const png = PNG(), txt = Buffer.from('plain text\nsecond line\n'), docx = DOCX();
  const dir = J('free', 'proj', 'files');
  const r = await call({
    directory: dir,
    files: [
      serve(png, { file_name: 'photo.png', mime_type: 'image/png' }),
      serve(txt, { file_name: 'notes.txt' }),
      serve(docx, { file_name: 'report.docx' }),
    ],
  });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.text, [
    `Saved: ${path.join(dir, 'photo.png')} · ${png.length} bytes · rev ${rev(png)}`,
    `Saved: ${path.join(dir, 'notes.txt')} · ${txt.length} bytes · rev ${rev(txt)}`,
    `Saved: ${path.join(dir, 'report.docx')} · ${docx.length} bytes · rev ${rev(docx)}`,
  ].join('\n'));
  assert.ok(fs.readFileSync(path.join(dir, 'photo.png')).equals(png));
  assert.ok(fs.readFileSync(path.join(dir, 'notes.txt')).equals(txt));
  assert.ok(fs.readFileSync(path.join(dir, 'report.docx')).equals(docx));

  // rev is the value get_file_info gives for a text file.
  const info = await S.handleMcpRequest({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_file_info', arguments: { path: path.join(dir, 'notes.txt') } } });
  assert.equal(JSON.parse(info.result.content[0].text).rev, rev(txt));

  const m = await call({ directory: dir, files: [serve(Buffer.from('modern\n'), { file_name: 'm.txt' })] }, { modern: true });
  assert.equal(m.isError, false, m.text);
  assert.equal(m.result.resultType, 'complete');
  assert.equal(m.text, `Saved: ${path.join(dir, 'm.txt')} · 7 bytes · rev ${rev(Buffer.from('modern\n'))}`);
});

test('type by content: icon.bin holding a PNG, a .jpg holding WebP, a DOCX without mime_type, no file_name', async () => {
  const dir = J('free', 'types');
  const png = PNG(), webp = WEBP(), docx = DOCX(), anon1 = PNG(), anon2 = Buffer.from('no name\n');
  const r = await call({
    directory: dir,
    files: [
      serve(png, { file_name: 'icon.bin', mime_type: 'application/octet-stream' }),
      serve(webp, { file_name: '1000016250.jpg', mime_type: 'image/jpeg' }),
      serve(docx, { file_name: 'Contract.docx' }),
      serve(anon1),
      serve(anon2, { file_name: '' }),
    ],
  });
  assert.equal(r.isError, false, r.text);
  const lines = r.text.split('\n');
  assert.equal(lines[0], `Saved: ${path.join(dir, 'icon.png')} · ${png.length} bytes · rev ${rev(png)} · renamed from icon.bin`);
  assert.equal(lines[1], `Saved: ${path.join(dir, '1000016250.webp')} · ${webp.length} bytes · rev ${rev(webp)} · renamed from 1000016250.jpg`);
  assert.equal(lines[2], `Saved: ${path.join(dir, 'Contract.docx')} · ${docx.length} bytes · rev ${rev(docx)}`);
  // Two files without a name: the generated name with the index in files.
  const gen1 = new RegExp(`^Saved: .*[\\\\/](${STAMP.source}-4\\.png) · ${anon1.length} bytes · rev ${rev(anon1)} · renamed from ${STAMP.source}-4$`);
  const gen2 = new RegExp(`^Saved: .*[\\\\/](${STAMP.source}-5) · ${anon2.length} bytes · rev ${rev(anon2)}$`);
  assert.match(lines[3], gen1);
  assert.match(lines[4], gen2);
  assert.equal(lines[5], WEBP_LINE);
  assert.equal(lines.length, 6);
  assert.ok(fs.readFileSync(path.join(dir, 'icon.png')).equals(png));
  assert.ok(fs.readFileSync(path.join(dir, '1000016250.webp')).equals(webp));
  assert.ok(fs.readFileSync(path.join(dir, gen1.exec(lines[3])[1])).equals(anon1));

  // One file without a name: no index.
  const one = await call({ directory: dir, files: [serve(Buffer.from('solo\n'))] });
  assert.match(one.text, new RegExp(`^Saved: .*[\\\\/]${STAMP.source} · 5 bytes · rev `));
});

test('the same file twice, another content under the same name, two files of one name in one call', async () => {
  const dir = J('free', 'twice');
  const a = PNG(), b = PNG();
  let r = await call({ directory: dir, files: [serve(a, { file_name: 'pic.png' })] });
  assert.equal(r.isError, false, r.text);
  r = await call({ directory: dir, files: [serve(a, { file_name: 'pic.png' })] });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.text, `Already saved: ${path.join(dir, 'pic.png')} · rev ${rev(a)}`);
  assert.match(r.logs[0], /^everkeep: attachment: oaisdmntprukwest\.blob\.core\.windows\.net, \d+ bytes, already saved\n$/);

  r = await call({ directory: dir, files: [serve(b, { file_name: 'pic.png' })] });
  assert.equal(r.isError, true);
  assert.equal(r.text, `Not saved: pic.png - ${path.join(dir, 'pic.png')} already exists with other content - nothing was overwritten; pass names to choose another name`);
  assert.ok(fs.readFileSync(path.join(dir, 'pic.png')).equals(a));

  // A file of the same size and other bytes is compared by hash.
  const same = Buffer.from(a); same[same.length - 1] ^= 0xff;
  r = await call({ directory: dir, files: [serve(same, { file_name: 'pic.png' })] });
  assert.equal(r.isError, true);
  assert.ok(fs.readFileSync(path.join(dir, 'pic.png')).equals(a));

  const c = Buffer.from('first\n'), d = Buffer.from('second\n');
  r = await call({ directory: dir, files: [serve(c, { file_name: 'dup.txt' }), serve(d, { file_name: 'dup.txt' }), serve(c, { file_name: 'dup.txt' })] });
  assert.equal(r.isError, true);
  assert.deepEqual(r.text.split('\n'), [
    `Saved: ${path.join(dir, 'dup.txt')} · 6 bytes · rev ${rev(c)}`,
    `Not saved: dup.txt - ${path.join(dir, 'dup.txt')} already exists with other content - nothing was overwritten; pass names to choose another name`,
    `Already saved: ${path.join(dir, 'dup.txt')} · rev ${rev(c)}`,
  ]);
});

const caseSkip = SP.probeCase(V) === 'sensitive' ? 'the temporary directory is case-sensitive' : false;
test('case-insensitive file system: a name that differs in case meets the existing file', { skip: caseSkip }, async () => {
  const dir = J('free', 'case');
  const a = PNG(), b = PNG();
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'Photo.png'), a);
  let r = await call({ directory: dir, files: [serve(a, { file_name: 'photo.PNG' })] });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /^Already saved: /);
  r = await call({ directory: dir, files: [serve(b, { file_name: 'PHOTO.png' })] });
  assert.equal(r.isError, true);
  assert.match(r.text, /already exists with other content - nothing was overwritten/);
  assert.deepEqual(fs.readdirSync(dir), ['Photo.png']);
  assert.ok(fs.readFileSync(path.join(dir, 'Photo.png')).equals(a));
});

test('names: used, an empty entry keeps the original name, a slash refuses that file only', async () => {
  const dir = J('free', 'names');
  const a = Buffer.from('a\n'), b = Buffer.from('b\n'), c = Buffer.from('c\n'), d = Buffer.from('d\n');
  const r = await call({
    directory: dir,
    names: ['chosen.txt', '', 'sub/evil.txt', 'back\\slash.txt'],
    files: [serve(a, { file_name: 'orig-a.txt' }), serve(b, { file_name: 'orig-b.txt' }), serve(c, { file_name: 'orig-c.txt' }), serve(d)],
  });
  assert.equal(r.isError, true);
  assert.deepEqual(r.text.split('\n'), [
    `Saved: ${path.join(dir, 'chosen.txt')} · 2 bytes · rev ${rev(a)}`,
    `Saved: ${path.join(dir, 'orig-b.txt')} · 2 bytes · rev ${rev(b)}`,
    'Not saved: sub/evil.txt - a name in names must not hold / or \\ - the folder goes in directory',
    'Not saved: back\\slash.txt - a name in names must not hold / or \\ - the folder goes in directory',
  ]);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['chosen.txt', 'orig-b.txt']);
  assert.match(r.logs[2], /^everkeep: attachment: oaisdmntprukwest\.blob\.core\.windows\.net, 0 bytes, refused \(the name holds a slash\)\n$/);
});

test('a wrong shape of the arguments is an error for the whole call; nothing is downloaded', async () => {
  const f = serve(Buffer.from('x'), { file_name: 'x.txt' });
  const before = st.requests;
  for (const [args, message] of [
    [{ directory: J('free'), files: 'x' }, 'Error: files must be an array of 1 to 20 attached files. Nothing was downloaded.'],
    [{ directory: J('free'), files: [] }, 'Error: files must be an array of 1 to 20 attached files. Nothing was downloaded.'],
    [{ directory: J('free'), files: Array(21).fill(f) }, 'Error: files must be an array of 1 to 20 attached files. Nothing was downloaded.'],
    [{ directory: J('free') }, 'Error: files must be an array of 1 to 20 attached files. Nothing was downloaded.'],
    [{ files: [f] }, 'Error: directory must be a non-empty string: the folder in the vault. Nothing was downloaded.'],
    [{ directory: '', files: [f] }, 'Error: directory must be a non-empty string: the folder in the vault. Nothing was downloaded.'],
    [{ directory: 5, files: [f] }, 'Error: directory must be a non-empty string: the folder in the vault. Nothing was downloaded.'],
    [{ directory: J('free'), files: [f], names: 'x.txt' }, 'Error: names must be an array of strings. Nothing was downloaded.'],
    [{ directory: J('free'), files: [f], names: [1] }, 'Error: names must be an array of strings. Nothing was downloaded.'],
    [{ directory: J('free'), files: [f], names: null }, 'Error: names must be an array of strings. Nothing was downloaded.'],
    [{ directory: J('free'), files: [f], names: ['a.txt', 'b.txt'] }, 'Error: names has 2 entries for 1 file(s). Nothing was downloaded.'],
  ]) {
    const r = await call(args);
    assert.equal(r.isError, true, JSON.stringify(args).slice(0, 80));
    assert.equal(r.text, message);
    assert.deepEqual(r.logs, []);
  }
  assert.equal(st.requests, before);
  assert.ok(!fs.existsSync(J('free', 'x.txt')));
});

test('zones: the folder is checked before any download and nothing is created', async () => {
  const before = st.requests;
  fs.writeFileSync(J('rev', 'kept.txt'), 'kept\n');
  const refused = [
    [J('ro', 'files'), /^Error: Refused — .* is read-only by policy/],
    [J('broken', 'files'), /^Error: Refused — /],
    [J('rev', '.vault-trash'), /^Error: Refused - files are not saved into the trash\. Nothing was written\.$/],
    [J('rev', '.vault-trash', 'deeper'), /^Error: Refused - files are not saved into the trash/],
    [J('free', '.vault-policy'), /^Error: \.vault-policy cannot be written through MCP tools/],
    [J('free', '.vault-policy', 'sub'), /^Error: \.vault-policy cannot be written through MCP tools/],
    [path.join(OUTSIDE, 'files'), /^Error: PATH_OUTSIDE_VAULT: /],
    [J('..', path.basename(OUTSIDE)), /^Error: PATH_OUTSIDE_VAULT: /],
    [J('free', 'a.md'), new RegExp(`^Error: Refused - ${J('free', 'a.md').replace(/[\\.]/g, '\\$&')} is not a directory\\. Nothing was downloaded\\.$`)],
    [J('free', 'a.md', 'sub'), `Error: Refused - a part of the path ${J('free', 'a.md', 'sub')} is a file, so the folder cannot be created. Nothing was downloaded.`],
    [J('free', 'a.md', 'sub', 'deeper'), `Error: Refused - a part of the path ${J('free', 'a.md', 'sub', 'deeper')} is a file, so the folder cannot be created. Nothing was downloaded.`],
  ];
  if (!symlinkSkip()) {
    fs.symlinkSync(OUTSIDE, J('free', 'out'), 'dir');
    refused.push([J('free', 'out'), /^Error: PATH_OUTSIDE_VAULT: .*symlink resolves outside the vault/]);
    refused.push([J('free', 'out', 'files'), /^Error: PATH_OUTSIDE_VAULT: /]);
  }
  for (const [dir, re] of refused) {
    const r = await call({ directory: dir, files: [serve(PNG(), { file_name: 'z.png' })] });
    assert.equal(r.isError, true, dir);
    if (typeof re === 'string') assert.equal(r.text, re, dir);
    else assert.match(r.text, re, dir);
    // No raw system error, whichever of resolveSafe or the folder check refuses.
    assert.doesNotMatch(r.text, /ENOTDIR|lstat/, dir);
    assert.deepEqual(r.logs, [], dir);
  }
  assert.equal(st.requests, before, 'no request was made');
  assert.ok(!fs.existsSync(J('ro', 'files')));
  assert.ok(!fs.existsSync(J('broken', 'files')));
  assert.deepEqual(fs.readdirSync(J('rev', '.vault-trash')), []);
  assert.deepEqual(fs.readdirSync(OUTSIDE), []);

  // A marker name as the file name: the folder passes, the target does not.
  const m = await call({ directory: J('free'), names: ['.vault-policy'], files: [serve(Buffer.from('{}'))] });
  assert.equal(m.isError, true);
  assert.match(m.text, /^Not saved: \.vault-policy - \.vault-policy cannot be written through MCP tools/);
  assert.ok(!fs.existsSync(J('free', '.vault-policy')));
});

test('zones: overwrite "never" and "rev" take a new file without rev; an existing one is never overwritten', async () => {
  for (const zone of ['never', 'rev']) {
    const a = Buffer.from(`${zone} a\n`), b = Buffer.from(`${zone} b\n`);
    let r = await call({ directory: J(zone, 'files'), files: [serve(a, { file_name: 'n.txt' })] });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.text, `Saved: ${J(zone, 'files', 'n.txt')} · ${a.length} bytes · rev ${rev(a)}`);
    r = await call({ directory: J(zone, 'files'), files: [serve(a, { file_name: 'n.txt' })] });
    assert.equal(r.text, `Already saved: ${J(zone, 'files', 'n.txt')} · rev ${rev(a)}`);
    r = await call({ directory: J(zone, 'files'), files: [serve(b, { file_name: 'n.txt' })] });
    assert.equal(r.isError, true);
    assert.match(r.text, /already exists with other content - nothing was overwritten/);
    assert.ok(fs.readFileSync(J(zone, 'files', 'n.txt')).equals(a));
  }
});

test('a marker that turns the folder read-only during the download: not saved, nothing left', async () => {
  const dir = J('free', 'late');
  fs.mkdirSync(dir);
  const f = serve(PNG(), { file_name: 'late.png' }, { before: () => fs.writeFileSync(path.join(dir, '.vault-policy'), '{"readonly":true}\n') });
  const r = await call({ directory: dir, files: [f] });
  assert.equal(r.isError, true);
  assert.match(r.text, /^Not saved: late\.png - .* is read-only by policy/);
  assert.deepEqual(fs.readdirSync(dir), ['.vault-policy']);
  assert.match(r.logs[0], /^everkeep: attachment: oaisdmntprukwest\.blob\.core\.windows\.net, \d+ bytes, refused \(the vault refused the target\)\n$/);
});

test('failures per file: a string instead of an object, a foreign host, 403, over the limit; the others are saved', async () => {
  const dir = J('free', 'fail');
  const ok1 = Buffer.from('one\n'), ok2 = PNG(), extra = Buffer.from('extra host\n');
  const before = st.requests;
  const big = serve(crypto.randomBytes(MAX + 1), { file_name: 'big.bin' });
  const r = await call({
    directory: dir,
    files: [
      serve(ok1, { file_name: 'one.txt' }),
      url('k-string'),
      { download_url: url('x', 'evil.example.com'), file_id: 'file-x', file_name: 'evil.txt' },
      serve(Buffer.alloc(0), { file_name: 'gone.png' }, { status: 403 }),
      big,
      { file_id: 'file-y', file_name: 'nourl.txt' },
      { download_url: 'not a url', file_id: 'file-z', file_name: 'bad.txt' },
      { ...serve(extra, { file_name: 'extra.txt' }), download_url: url(`k${n}`, 'files.example.org') },
      serve(ok2, { file_name: 'two.png' }),
    ],
  });
  assert.equal(r.isError, true);
  const lines = r.text.split('\n');
  assert.equal(lines[0], `Saved: ${path.join(dir, 'one.txt')} · 4 bytes · rev ${rev(ok1)}`);
  assert.match(lines[1], new RegExp(`^Not saved: ${STAMP.source} - no file was passed - attach the file to the chat and try again$`));
  assert.equal(lines[2], 'Not saved: evil.txt - host evil.example.com is not allowed (add it to attachment_hosts if you trust it)');
  assert.equal(lines[3], 'Not saved: gone.png - the link has expired or was refused (403) - attach the file again');
  assert.equal(lines[4], `Not saved: big.bin - larger than ${MAX} bytes`);
  assert.equal(lines[5], 'Not saved: nourl.txt - no file was passed - attach the file to the chat and try again');
  assert.equal(lines[6], 'Not saved: bad.txt - the link is not an https URL');
  assert.equal(lines[7], `Saved: ${path.join(dir, 'extra.txt')} · ${extra.length} bytes · rev ${rev(extra)}`);
  assert.equal(lines[8], `Saved: ${path.join(dir, 'two.png')} · ${ok2.length} bytes · rev ${rev(ok2)}`);
  assert.equal(lines.length, 9);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['extra.txt', 'one.txt', 'two.png']);
  // Requests: one.txt, 403, big, extra, two.png; never the string, the foreign host or the bad URL.
  assert.equal(st.requests - before, 5);

  assert.deepEqual(r.logs.map(l => l.replace(/\n$/, '')), [
    `everkeep: attachment: ${HOST}, 4 bytes, saved`,
    'everkeep: attachment: -, 0 bytes, refused (no file was passed - attach the file to the chat and try again)',
    'everkeep: attachment: evil.example.com, 0 bytes, refused (host evil.example.com is not allowed (add it to attachment_hosts if you trust it))',
    `everkeep: attachment: ${HOST}, 0 bytes, refused (the link has expired or was refused (403) - attach the file again)`,
    `everkeep: attachment: ${HOST}, 0 bytes, refused (larger than ${MAX} bytes)`,
    'everkeep: attachment: -, 0 bytes, refused (no file was passed - attach the file to the chat and try again)',
    'everkeep: attachment: -, 0 bytes, refused (the link is not an https URL)',
    `everkeep: attachment: files.example.org, ${extra.length} bytes, saved`,
    `everkeep: attachment: ${HOST}, ${ok2.length} bytes, saved`,
  ]);
});

test('the log lines never hold the URL, the signature, a name, a vault path, file_id or _meta', async () => {
  const dir = J('free', 'secret-folder');
  const r = await call({
    directory: dir,
    names: ['secret-name.png'],
    files: [serve(PNG(), { file_name: 'secret-orig.png' }), serve(PNG(), { file_name: 'secret-orig.png' }), serve(Buffer.alloc(0), { file_name: 'secret-gone.png' }, { status: 403 })],
  }, { modern: true, meta: { 'openai/userLocation': { city: 'SECRETCITY' }, 'openai/subject': 'SECRETSUBJECT' } });
  assert.equal(r.isError, true);
  assert.equal(r.logs.length, 3);
  for (const line of r.logs) {
    assert.match(line, /^everkeep: attachment: [^ ,]+, \d+ bytes, (saved|already saved|refused \(.+\))\n$/);
    assert.match(line, /^[\x20-\x7e]*\n$/, 'ASCII');
    for (const bad of ['SECRETSIG', 'secretpath', 'files/', 'sig=', 'secret-name', 'secret-orig', 'secret-gone', 'secret-folder', 'file-k', 'SECRETCITY', 'SECRETSUBJECT', V])
      assert.ok(!line.includes(bad), `${bad} in ${line}`);
  }
});

test('a failed copy leaves a concurrent file alone and EEXIST goes back to the check', async () => {
  const dir = J('free', 'copyfail');
  const copy = fs.promises.copyFile;
  const a = PNG();
  fs.promises.copyFile = async (src, dst) => {
    fs.writeFileSync(dst, 'another writer', { flag: 'wx' });
    throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
  };
  let r;
  try { r = await call({ directory: dir, files: [serve(a, { file_name: 'p.png' })] }); }
  finally { fs.promises.copyFile = copy; }
  assert.equal(r.isError, true);
  assert.equal(r.text, 'Not saved: p.png - could not write the file (EIO)');
  assert.equal(fs.readFileSync(path.join(dir, 'p.png'), 'utf8'), 'another writer');

  // Another process saves the same bytes between the check and the copy.
  fs.promises.copyFile = async (src, dst) => {
    fs.writeFileSync(dst, a);
    throw Object.assign(new Error('EEXIST: file already exists'), { code: 'EEXIST' });
  };
  try { r = await call({ directory: dir, files: [serve(a, { file_name: 'same.png' })] }); }
  finally { fs.promises.copyFile = copy; }
  assert.equal(r.isError, false, r.text);
  assert.equal(r.text, `Already saved: ${path.join(dir, 'same.png')} · rev ${rev(a)}`);
  assert.ok(fs.readFileSync(path.join(dir, 'same.png')).equals(a));
});

test('the deadline: the file in progress and the remaining ones fail with "timed out"', async () => {
  const dir = J('free', 'slow');
  S.setAttachmentDeadline(300);
  let r;
  try {
    r = await call({ directory: dir, files: [serve(PNG(), { file_name: 'slow.png' }, { delay: 2000 }), serve(PNG(), { file_name: 'next.png' })] });
  } finally {
    S.setAttachmentDeadline(240000);
  }
  assert.equal(r.isError, true);
  assert.deepEqual(r.text.split('\n'), ['Not saved: slow.png - timed out', 'Not saved: next.png - timed out']);
  assert.ok(!fs.existsSync(dir));
});

// ---- calls from ChatGPT -------------------------------------------------------

const FOREIGN = 'cdn.foreign.test';
const CHATGPT = { 'openai/userAgent': 'ChatGPT-User/1.0 SECRETAGENT', 'openai/subject': 'v1/SECRETSUBJECT' };

// A file served as before, linked under another host name.
function foreignFile(body, name, host = FOREIGN) {
  const f = serve(body, { file_name: name });
  return { ...f, download_url: f.download_url.replace(HOST, host) };
}

function assertNoMeta(r) {
  for (const s of [r.text, ...r.logs]) {
    for (const bad of ['SECRETAGENT', 'SECRETSUBJECT', 'ChatGPT-User']) assert.ok(!s.includes(bad), `${bad} in ${s}`);
  }
}

test('ChatGPT calls: with openai/userAgent and openai/subject any public host is saved, in both protocol forms', async () => {
  const dir = J('free', 'chatgpt');
  for (const modern of [false, true]) {
    const body = Buffer.from(`foreign ${modern}\n`);
    const r = await call({ directory: dir, files: [foreignFile(body, `f-${modern}.txt`)] }, { modern, meta: CHATGPT });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.text, `Saved: ${path.join(dir, `f-${modern}.txt`)} · ${body.length} bytes · rev ${rev(body)}`);
    assert.deepEqual(r.logs, [`everkeep: attachment: ${FOREIGN}, ${body.length} bytes, saved\n`]);
    assertNoMeta(r);
  }
});

test('ChatGPT calls: without both keys as non-empty strings the host list applies; no request is made', async () => {
  const before = st.requests;
  const refused = `host ${FOREIGN} is not allowed (add it to attachment_hosts if you trust it)`;
  const cases = [
    { rawMeta: { 'openai/userAgent': CHATGPT['openai/userAgent'] } },
    { rawMeta: { 'openai/subject': CHATGPT['openai/subject'] } },
    { rawMeta: { 'openai/userAgent': '', 'openai/subject': '' } },
    { rawMeta: { 'openai/userAgent': CHATGPT['openai/userAgent'], 'openai/subject': '' } },
    { rawMeta: { 'openai/userAgent': 1, 'openai/subject': CHATGPT['openai/subject'] } },
    { rawMeta: { 'openai/userAgent': CHATGPT['openai/userAgent'], 'openai/subject': { id: 'x' } } },
    { rawMeta: [CHATGPT] },
    { rawMeta: undefined },
    { rawMeta: null },
    { modern: true, meta: { 'openai/userAgent': CHATGPT['openai/userAgent'] } },
    // The keys inside the arguments do not count.
    { rawMeta: undefined, argsExtra: { _meta: CHATGPT } },
  ];
  for (const { argsExtra = {}, ...opts } of cases) {
    const r = await call({ directory: J('free', 'chatgpt-no'), files: [foreignFile(Buffer.from('x'), 'no.txt')], ...argsExtra }, opts);
    const label = JSON.stringify({ ...opts, argsExtra });
    assert.equal(r.isError, true, label);
    assert.equal(r.text, `Not saved: no.txt - ${refused}`, label);
    assertNoMeta(r);
  }
  assert.equal(st.requests, before);
  assert.ok(!fs.existsSync(J('free', 'chatgpt-no')));

  // A known host or attachment_hosts still works without the keys.
  const body = Buffer.from('listed\n');
  const r = await call({ directory: J('free', 'chatgpt-no'), files: [foreignFile(body, 'listed.txt', 'files.example.org')] }, { rawMeta: undefined });
  assert.equal(r.isError, false, r.text);
});

test('ChatGPT calls: http, a port, an IP address, a trailing dot, a private address and a string are still refused', async () => {
  const dir = J('free', 'chatgpt-refused');
  const before = st.requests;
  const f = foreignFile(Buffer.from('x'), 'r.txt');
  const r = await call({
    directory: dir,
    files: [
      { ...f, download_url: f.download_url.replace('https://', 'http://') },
      { ...f, download_url: f.download_url.replace(FOREIGN, `${FOREIGN}:8443`) },
      { ...f, download_url: f.download_url.replace(FOREIGN, '160.79.104.10') },
      { ...f, download_url: f.download_url.replace(FOREIGN, `${FOREIGN}.`) },
      f.download_url,
    ],
  }, { meta: CHATGPT });
  assert.equal(r.isError, true);
  const lines = r.text.split('\n');
  assert.deepEqual(lines.slice(0, 4), [
    'Not saved: r.txt - the link is not an https URL',
    'Not saved: r.txt - the link must use the default https port',
    'Not saved: r.txt - the link must name a host, not an IP address',
    `Not saved: r.txt - host ${FOREIGN}. must not end in a dot`,
  ]);
  assert.equal(lines.length, 5);
  assert.match(lines[4], new RegExp(`^Not saved: ${STAMP.source} - no file was passed - attach the file to the chat and try again$`));
  assert.equal(st.requests, before, 'no request was made');
  assertNoMeta(r);

  // The address guard: a host that resolves to a private address. A name of
  // its own, so no kept-alive socket from an earlier test is reused.
  const PRIVATE = 'private.foreign.test';
  S.setAttachmentTransport({
    request,
    lookup: C.guardedLookup({ resolve: (h, o, cb) => cb(null, [{ address: '192.168.1.1', family: 4 }]), isAllowed: A.attachmentAddress }), // scan-secrets:allow
  });
  let g;
  try {
    g = await call({ directory: dir, files: [foreignFile(Buffer.from('x'), 'g.txt', PRIVATE)] }, { modern: true, meta: CHATGPT });
  } finally {
    S.setAttachmentTransport(TRANSPORT);
  }
  assert.equal(g.isError, true);
  assert.equal(g.text, `Not saved: g.txt - host ${PRIVATE} resolves to a non-public address`);
  assert.ok(!fs.existsSync(dir));
  assertNoMeta(g);
});

// ---- off, extension mode and the settings, through the CLI -------------------

function cliSetup() {
  const base = tmpDir();
  const home = path.join(base, 'home');
  const vault = path.join(base, 'vault');
  fs.mkdirSync(home);
  fs.mkdirSync(vault);
  return { base, home, vault, incoming: path.join(home, '.local', 'state', 'everkeep', 'incoming') };
}

const CALL = { name: 'save_attachments', arguments: { directory: 'x', files: [{ download_url: url('cli'), file_id: 'f' }] } };
const STDIO_REQUESTS = [
  { jsonrpc: '2.0', id: 1, method: 'tools/list' },
  { jsonrpc: '2.0', id: 2, method: 'tools/list', params: { _meta: META } },
  { jsonrpc: '2.0', id: 3, method: 'tools/call', params: CALL },
  { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { ...CALL, _meta: META } },
];

// The stdio server: the four requests above, answers by id.
function stdio(args, env) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [CLI, ...args], { env });
    let stdout = '', stderr = '';
    child.stdout.on('data', c => (stdout += c));
    child.stderr.on('data', c => (stderr += c));
    for (const r of STDIO_REQUESTS) child.stdin.write(JSON.stringify(r) + '\n');
    child.stdin.end();
    child.on('exit', code => {
      const lines = stdout.trimEnd().split('\n');
      const byId = {};
      for (const l of lines) byId[JSON.parse(l).id] = l;
      resolve({ code, stderr, byId });
    });
  });
}

test('off: tools/list is the 20 tools byte for byte and a call is an unknown tool, in both protocol forms', async () => {
  const s = cliSetup();
  const { VERSION } = require('../src/version.js');
  const r = await stdio(['--vault', s.vault], isolatedEnv(s.home));
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.byId[1], JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: S.TOOLS } }));
  assert.equal(r.byId[2], JSON.stringify({ jsonrpc: '2.0', id: 2, result: {
    resultType: 'complete', tools: S.TOOLS, ttlMs: 0, cacheScope: 'private', _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'everkeep', version: VERSION } } } }));
  for (const id of [3, 4]) {
    const res = JSON.parse(r.byId[id]).result;
    assert.deepEqual(res.content, [{ type: 'text', text: 'Error: Unknown tool: save_attachments' }]);
    assert.equal(res.isError, true);
  }
  assert.ok(!fs.existsSync(s.incoming), 'no incoming directory while off');
});

test('stdio with the setting on: 21 tools; the Claude Desktop extension stays at 20 with it on', async () => {
  let s = cliSetup();
  let r = await stdio(['--vault', s.vault], isolatedEnv(s.home, { EVERKEEP_SAVE_ATTACHMENTS: 'true' }));
  assert.equal(r.code, 0, r.stderr);
  const tools = JSON.parse(r.byId[1]).result.tools;
  assert.equal(tools.length, 21);
  assert.equal(tools[20].name, 'save_attachments');
  assert.equal(JSON.parse(r.byId[2]).result.tools.length, 21);
  assert.ok(fs.statSync(s.incoming).isDirectory());
  if (POSIX_MODES) assert.equal(fs.statSync(s.incoming).mode & 0o777, 0o700);

  s = cliSetup();
  r = await stdio(['--vault', s.vault], isolatedEnv(s.home, { EVERKEEP_SAVE_ATTACHMENTS: 'true', EVERKEEP_EXTENSION: 'claude-desktop' }));
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.byId[1], JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: S.TOOLS } }));
  assert.equal(JSON.parse(r.byId[3]).result.content[0].text, 'Error: Unknown tool: save_attachments');
  assert.ok(!fs.existsSync(s.incoming));
});

function run(args, env) {
  const r = spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8', timeout: 30000 });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

test('check-config: off, on from env, on from the file with extra hosts, a bad env value', () => {
  const s = cliSetup();
  let r = run(['check-config'], isolatedEnv(s.home, { EVERKEEP_VAULT: s.vault }));
  assert.match(r.stdout, /^save_attachments: off$/m, r.stdout);
  assert.match(r.stdout, /^oauth: off\nsave_attachments: off$/m, 'next to the oauth line');
  r = run(['check-config'], isolatedEnv(s.home, { EVERKEEP_VAULT: s.vault, EVERKEEP_SAVE_ATTACHMENTS: 'true' }));
  assert.match(r.stdout, /^save_attachments: on \(env EVERKEEP_SAVE_ATTACHMENTS\), max_attachment_bytes 104857600, extra hosts none$/m, r.stdout);
  const cfg = writeJson(path.join(s.base, 'c.json'), { vault: s.vault, save_attachments: true, attachment_hosts: ['Files.Example.org', 'cdn.example.net'], max_attachment_bytes: 5000 });
  r = run(['check-config'], isolatedEnv(s.home, { EVERKEEP_CONFIG: cfg }));
  assert.match(r.stdout, new RegExp(`^save_attachments: on \\(config ${cfg.replace(/[\\.]/g, '\\$&')}\\), max_attachment_bytes 5000, extra hosts files\\.example\\.org, cdn\\.example\\.net$`, 'm'), r.stdout);
  r = run(['check-config'], isolatedEnv(s.home, { EVERKEEP_CONFIG: cfg, EVERKEEP_SAVE_ATTACHMENTS: 'false' }));
  assert.match(r.stdout, /^save_attachments: off$/m);
  r = run(['check-config'], isolatedEnv(s.home, { EVERKEEP_VAULT: s.vault, EVERKEEP_SAVE_ATTACHMENTS: 'yes' }));
  assert.equal(r.code, 1);
  assert.equal(r.stderr, 'everkeep: env EVERKEEP_SAVE_ATTACHMENTS must be true or false\n');
});

// Starts `everkeep serve` and resolves once the start lines are out.
function startServe(args, env) {
  const child = spawn(process.execPath, [CLI, 'serve', ...args], { env });
  const s = { child, stderr: '' };
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`no start line: ${s.stderr}`)), 15000);
    child.on('exit', code => { clearTimeout(t); reject(new Error(`exited ${code}: ${s.stderr}`)); });
    child.stderr.on('data', c => {
      s.stderr += c;
      if (/ on [^ ]+:\d+, vault /.test(s.stderr) && /shown once/.test(s.stderr)) { clearTimeout(t); resolve(s); }
    });
  });
}

test('serve: the start line, incoming created, an old temporary file swept, a fresh one kept', async () => {
  const s = cliSetup();
  fs.mkdirSync(s.incoming, { recursive: true });
  const old = path.join(s.incoming, 'attachment-' + 'a'.repeat(32));
  const fresh = path.join(s.incoming, 'attachment-' + 'b'.repeat(32));
  fs.writeFileSync(old, 'x');
  fs.writeFileSync(fresh, 'x');
  const hourAgo = new Date(Date.now() - 3600 * 1000);
  fs.utimesSync(old, hourAgo, hourAgo);

  const sv = await startServe(['--port', '0', '--vault', s.vault], isolatedEnv(s.home, { EVERKEEP_SAVE_ATTACHMENTS: 'true' }));
  try {
    assert.equal(sv.stderr.split('\n')[1], 'everkeep: save_attachments: on (env EVERKEEP_SAVE_ATTACHMENTS), max_attachment_bytes 104857600, extra hosts none');
    for (let i = 0; i < 50 && fs.existsSync(old); i++) await new Promise(r => setTimeout(r, 100));
    assert.ok(!fs.existsSync(old), 'the old file is swept');
    assert.ok(fs.existsSync(fresh), 'the fresh file stays');
  } finally {
    sv.child.kill('SIGTERM');
    await new Promise(r => (sv.child.exitCode !== null ? r() : sv.child.once('exit', r)));
  }

  const off = cliSetup();
  const sv2 = await startServe(['--port', '0', '--vault', off.vault], isolatedEnv(off.home));
  try {
    assert.doesNotMatch(sv2.stderr, /save_attachments/);
    assert.ok(!fs.existsSync(off.incoming));
  } finally {
    sv2.child.kill('SIGTERM');
    await new Promise(r => (sv2.child.exitCode !== null ? r() : sv2.child.once('exit', r)));
  }
});
