'use strict';
// read_media_file and large pictures (picture.js): a JPEG or PNG over the
// limit comes as a reduced JPEG copy rendered by pdftoppm; anything it cannot
// reduce comes as it is. The pictures are made here: JPEGs of flat 8x8 blocks
// by a small encoder below, PNGs with zlib. Rendering tests are skipped where
// pdftoppm is missing.
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { tmpDir } = require('./helpers.js');

const S = require('../src/server.js');
const PIC = require('../src/picture.js');

const V = tmpDir();
const WORK = tmpDir();
const EMPTY = tmpDir();
// picture.js makes its temporary folders in os.tmpdir(): a folder of this
// test's own, so that it can be checked empty after every call.
const TMP = tmpDir();
for (const k of ['TMPDIR', 'TMP', 'TEMP']) process.env[k] = TMP;
const J = (...a) => path.join(V, ...a);
S.init(V);

const POPPLER = (() => { const r = spawnSync('pdftoppm', ['-v']); return !r.error && r.status === 0; })();
const NO_POPPLER = POPPLER ? false : 'pdftoppm is not installed';
const LIMIT = 1.5 * 1024 * 1024;

const RED = [255, 0, 0], GREEN = [0, 255, 0], BLUE = [0, 0, 255], YELLOW = [255, 255, 0], WHITE = [255, 255, 255];
// Quadrant colours: top left, top right, bottom left, bottom right.
const QUADS = [RED, GREEN, BLUE, YELLOW];
const quad = (x, y, W, H) => (y < H / 2 ? 0 : 2) + (x < W / 2 ? 0 : 1);

// ---- JPEG ------------------------------------------------------------------------

const seg = (marker, body) => {
  const h = Buffer.alloc(4);
  h[0] = 0xff; h[1] = marker; h.writeUInt16BE(body.length + 2, 2);
  return Buffer.concat([h, body]);
};

// A baseline JPEG of flat 8x8 blocks: colourAt(x, y) gives the samples of the
// block at that pixel (1 grey, 3 RGB stored as YCbCr, 4 CMYK). One quantiser of
// ones, a DC table of categories 0-11 (4-bit codes) and an AC table with EOB only.
function blockJpeg(W, H, comps, colourAt, { after = [] } = {}) {
  const sof = Buffer.alloc(6 + 3 * comps);
  sof[0] = 8; sof.writeUInt16BE(H, 1); sof.writeUInt16BE(W, 3); sof[5] = comps;
  for (let c = 0; c < comps; c++) sof.set([c + 1, 0x11, 0], 6 + 3 * c);
  const dqt = Buffer.concat([Buffer.from([0]), Buffer.alloc(64, 1)]);
  const counts = n => { const b = Buffer.alloc(16); b[3] = n; return b; };
  const dhtDc = Buffer.concat([Buffer.from([0x00]), counts(12), Buffer.from([...Array(12).keys()])]);
  const acCounts = Buffer.alloc(16); acCounts[0] = 1;
  const dhtAc = Buffer.concat([Buffer.from([0x10]), acCounts, Buffer.from([0])]);
  const sos = Buffer.alloc(4 + 2 * comps);
  sos[0] = comps;
  for (let c = 0; c < comps; c++) sos.set([c + 1, 0x00], 1 + 2 * c);
  sos.set([0, 63, 0], 1 + 2 * comps);

  const bytes = [];
  let acc = 0, n = 0;
  const put = (v, bits) => {
    for (let b = bits - 1; b >= 0; b--) {
      acc = (acc << 1) | ((v >> b) & 1);
      if (++n === 8) { bytes.push(acc); if (acc === 0xff) bytes.push(0); acc = 0; n = 0; }
    }
  };
  const pred = new Array(comps).fill(0);
  for (let by = 0; by < Math.ceil(H / 8); by++) {
    for (let bx = 0; bx < Math.ceil(W / 8); bx++) {
      let v = colourAt(Math.min(W - 1, bx * 8 + 4), Math.min(H - 1, by * 8 + 4));
      if (comps === 3) {
        const [r, g, b] = v;
        v = [0.299 * r + 0.587 * g + 0.114 * b, 128 - 0.168736 * r - 0.331264 * g + 0.5 * b, 128 + 0.5 * r - 0.418688 * g - 0.081312 * b];
      }
      for (let c = 0; c < comps; c++) {
        const dc = Math.round((Math.max(0, Math.min(255, v[c])) - 128) * 8);
        const diff = dc - pred[c];
        pred[c] = dc;
        const cat = diff === 0 ? 0 : Math.floor(Math.log2(Math.abs(diff))) + 1;
        put(cat, 4);
        if (cat) put(diff > 0 ? diff : diff + (1 << cat) - 1, cat);
        put(0, 1);
      }
    }
  }
  if (n) put(0xff, 8 - n);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]), ...after,
    seg(0xdb, dqt), seg(0xc0, sof), seg(0xc4, dhtDc), seg(0xc4, dhtAc), seg(0xda, sos),
    Buffer.from(bytes), Buffer.from([0xff, 0xd9]),
  ]);
}

// COM segments of `size` bytes in all: metadata that makes a file large.
function padding(size) {
  const out = [];
  for (let left = size; left > 0; left -= 65533) out.push(seg(0xfe, Buffer.alloc(Math.min(65533, left), 0x41)));
  return out;
}

// An Exif APP1 with the orientation in IFD0 and, if given, a thumbnail JPEG
// in IFD1 (JPEGInterchangeFormat), byte order little or big endian.
function exif(orientation, { le = false, thumbnail = null } = {}) {
  const t = Buffer.alloc(8 + 18 + (thumbnail ? 30 : 0));
  const u16 = (v, o) => (le ? t.writeUInt16LE(v, o) : t.writeUInt16BE(v, o));
  const u32 = (v, o) => (le ? t.writeUInt32LE(v, o) : t.writeUInt32BE(v, o));
  t.write(le ? 'II' : 'MM', 0, 'latin1');
  u16(42, 2); u32(8, 4);
  u16(1, 8); u16(0x0112, 10); u16(3, 12); u32(1, 14); u16(orientation, 18);
  u32(thumbnail ? 26 : 0, 22);
  if (thumbnail) {
    u16(2, 26);
    u16(0x0201, 28); u16(4, 30); u32(1, 32); u32(t.length, 36);
    u16(0x0202, 40); u16(4, 42); u32(1, 44); u32(thumbnail.length, 48);
    u32(0, 52);
  }
  return seg(0xe1, Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), t, thumbnail || Buffer.alloc(0)]));
}

const quadJpeg = (W, H, after = []) => blockJpeg(W, H, 3, (x, y) => QUADS[quad(x, y, W, H)], { after });

// ---- PNG -------------------------------------------------------------------------

function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(Buffer.concat([head.subarray(4), data])));
  return Buffer.concat([head, data, crc]);
}

// A PNG of 8-bit samples from pixel(x, y) (an array of the colour type's
// channels), each row with filter type y % 5. depth and interlace only go into
// IHDR; data overrides the IDAT content.
function png(W, H, colorType, pixel, { palette = null, trns = null, extra = [], depth = 8, interlace = 0, data = null } = {}) {
  const ch = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  const L = 1 + W * ch;
  const raw = Buffer.alloc(H * L);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) raw.set(pixel(x, y), y * L + 1 + x * ch);
  const enc = Buffer.alloc(raw.length);
  for (let y = 0; y < H; y++) {
    const f = y % 5;
    enc[y * L] = f;
    for (let i = 1; i < L; i++) {
      const a = i > ch ? raw[y * L + i - ch] : 0;
      const b = y ? raw[(y - 1) * L + i] : 0;
      const c = y && i > ch ? raw[(y - 1) * L + i - ch] : 0;
      let p = 0;
      if (f === 1) p = a;
      else if (f === 2) p = b;
      else if (f === 3) p = (a + b) >> 1;
      else if (f === 4) {
        const q = a + b - c, pa = Math.abs(q - a), pb = Math.abs(q - b), pc = Math.abs(q - c);
        p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      enc[y * L + i] = (raw[y * L + i] - p) & 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4);
  ihdr[8] = depth; ihdr[9] = colorType; ihdr[12] = interlace;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr),
    ...(palette ? [chunk('PLTE', Buffer.from(palette.flat()))] : []),
    ...(trns ? [chunk('tRNS', Buffer.from(trns))] : []),
    ...extra,
    chunk('IDAT', data || zlib.deflateSync(enc, { level: 1 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// An ancillary chunk that makes a PNG large.
const pngPadding = size => chunk('zpAd', Buffer.alloc(size));

// ---- reading and checking --------------------------------------------------------

async function read(file) {
  const r = await S.handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_media_file', arguments: { path: file } } });
  return { content: r.result.content, isError: r.result.isError === true };
}

// Writes `bytes` as `name` in the vault and reads it with read_media_file. The
// file must be unchanged afterwards and no temporary folder left behind.
async function readNew(name, bytes) {
  const file = J(name);
  fs.writeFileSync(file, bytes);
  const before = fs.statSync(file);
  const r = await read(file);
  assert.equal(r.isError, false, JSON.stringify(r.content).slice(0, 300));
  assert.ok(fs.readFileSync(file).equals(bytes), 'the file is unchanged');
  assert.equal(fs.statSync(file).mtimeMs, before.mtimeMs, 'the file is not touched');
  assert.deepEqual(fs.readdirSync(TMP), [], 'no temporary files left');
  return r;
}

// The answer for a picture sent as it is: one block with the file's bytes.
function asIs(r, bytes, mimeType) {
  assert.equal(r.content.length, 1, JSON.stringify(r.content).slice(0, 300));
  assert.equal(r.content[0].type, 'image');
  assert.equal(r.content[0].mimeType, mimeType);
  assert.ok(Buffer.from(r.content[0].data, 'base64').equals(bytes), 'the bytes of the file');
}

// The answer for a reduced picture: a JPEG, then the text. Returns the JPEG
// and its size.
function reduced(r, [w, h], [W, H], bytes) {
  assert.equal(r.content.length, 2, JSON.stringify(r.content).slice(0, 300));
  assert.equal(r.content[0].type, 'image');
  assert.equal(r.content[0].mimeType, 'image/jpeg');
  const jpeg = Buffer.from(r.content[0].data, 'base64');
  const info = PIC.jpegInfo(jpeg);
  assert.ok(info, 'a JPEG');
  assert.ok(jpeg.length <= LIMIT, `${jpeg.length} bytes`);
  // pdftoppm rounds the short side.
  assert.equal(Math.max(info.width, info.height), Math.max(w, h));
  assert.ok(Math.abs(Math.min(info.width, info.height) - Math.min(w, h)) <= 1, `${info.width}x${info.height}`);
  assert.equal(info.width > info.height, w > h);
  assert.deepEqual(r.content[1], { type: 'text', text: `Reduced copy: ${info.width}x${info.height} of ${W}x${H}, the file is ${bytes.length} bytes. The file in the vault is unchanged.` });
  return jpeg;
}

// The colours near the four corners of a JPEG (top left, top right, bottom
// left, bottom right), rendered to PPM by pdftoppm.
function corners(jpeg) {
  const j = PIC.jpegInfo(jpeg);
  const dict = `/Type /XObject /Subtype /Image /Width ${j.width} /Height ${j.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode`;
  fs.writeFileSync(path.join(WORK, 'c.pdf'), PIC.onePagePdf(j.width, j.height, dict, jpeg.subarray(0, j.end)));
  execFileSync('pdftoppm', ['-scale-to', '40', '-singlefile', path.join(WORK, 'c.pdf'), path.join(WORK, 'c')]);
  const ppm = fs.readFileSync(path.join(WORK, 'c.ppm'));
  const m = /^P6\s+(\d+)\s+(\d+)\s+255\s/.exec(ppm.toString('latin1', 0, 40));
  const w = Number(m[1]), h = Number(m[2]), off = m[0].length;
  const px = (x, y) => [...ppm.subarray(off + (y * w + x) * 3, off + (y * w + x) * 3 + 3)];
  return [px(2, 2), px(w - 3, 2), px(2, h - 3), px(w - 3, h - 3)];
}

function sameColours(got, want) {
  got.forEach((c, k) => assert.ok(c.every((v, i) => Math.abs(v - want[k][i]) <= 40), `corner ${k}: ${c} for ${want[k]}`));
}

// Where the stored quadrants are seen for each EXIF orientation: for the
// corners of the view, the stored corner (0 TL, 1 TR, 2 BL, 3 BR).
const SEEN = { 1: [0, 1, 2, 3], 2: [1, 0, 3, 2], 3: [3, 2, 1, 0], 4: [2, 3, 0, 1], 5: [0, 2, 1, 3], 6: [2, 0, 3, 1], 7: [3, 1, 2, 0], 8: [1, 3, 0, 2] };

// ---- parsing (everywhere) --------------------------------------------------------

test('jpegInfo: size and components from the SOF, the end at EOI; EXIF orientation in both byte orders', () => {
  const j = quadJpeg(64, 48);
  const info = PIC.jpegInfo(j);
  assert.deepEqual({ ...info }, { sof: 0xc0, precision: 8, height: 48, width: 64, components: 3, orientation: 1, end: j.length });
  for (const le of [false, true]) {
    for (let o = 1; o <= 8; o++) assert.equal(PIC.jpegInfo(quadJpeg(64, 48, [exif(o, { le })])).orientation, o);
  }
  // Data after EOI (a motion photo, a second picture) is not part of the image.
  const tail = Buffer.concat([j, Buffer.from('trailing video')]);
  assert.equal(PIC.jpegInfo(tail).end, j.length);
});

test('jpegInfo: an EXIF thumbnail and SOF-like bytes in metadata are not the frame', () => {
  const thumb = quadJpeg(16, 8);
  const fake = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x07, 0x00, 0x05, 0x04, 0xff, 0xc2, 0, 0]);
  const j = quadJpeg(64, 48, [exif(6, { thumbnail: thumb }), seg(0xfe, fake), seg(0xe2, Buffer.concat([fake, thumb]))]);
  const info = PIC.jpegInfo(j);
  assert.equal(info.width, 64);
  assert.equal(info.height, 48);
  assert.equal(info.components, 3);
  assert.equal(info.orientation, 6);
});

test('jpegInfo: truncated, cut inside a segment or without EOI is null', () => {
  const j = quadJpeg(64, 48, [exif(3)]);
  for (const cut of [3, 10, 40, j.length - 40, j.length - 2, j.length - 1]) assert.equal(PIC.jpegInfo(j.subarray(0, cut)), null, String(cut));
});

test('pngInfo: the chunks; truncated or without IEND is null', () => {
  const p = png(10, 6, 2, () => RED);
  const info = PIC.pngInfo(p);
  assert.equal(info.width, 10);
  assert.equal(info.height, 6);
  assert.equal(info.colorType, 2);
  for (const cut of [20, 40, p.length - 12, p.length - 1]) assert.equal(PIC.pngInfo(p.subarray(0, cut)), null, String(cut));
});

// ---- sent as they are (everywhere) -----------------------------------------------

test('under the limit: one image block with the bytes of the file, as before', async () => {
  const j = quadJpeg(2400, 1600, padding(LIMIT - quadJpeg(2400, 1600).length - 200));
  assert.ok(j.length <= LIMIT && j.length > LIMIT - 1000, String(j.length));
  asIs(await readNew('small.jpg', j), j, 'image/jpeg');
  const p = png(300, 200, 2, (x, y) => QUADS[quad(x, y, 300, 200)]);
  asIs(await readNew('small.png', p), p, 'image/png');
});

test('over the limit but not reduced: CMYK, PNG 16 bit and interlaced, a truncated file, other formats', async () => {
  const cases = [
    ['cmyk.jpg', blockJpeg(2400, 1600, 4, () => [0, 255, 255, 0], { after: padding(LIMIT) }), 'image/jpeg'],
    ['deep.png', png(400, 300, 2, () => RED, { depth: 16, extra: [pngPadding(LIMIT)] }), 'image/png'],
    ['interlaced.png', png(400, 300, 2, () => RED, { interlace: 1, extra: [pngPadding(LIMIT)] }), 'image/png'],
    ['cut.jpg', quadJpeg(2400, 1600, padding(LIMIT)).subarray(0, LIMIT + 1000), 'image/jpeg'],
    ['cut.png', png(400, 300, 2, () => RED, { extra: [pngPadding(LIMIT)] }).subarray(0, LIMIT + 100), 'image/png'],
    ['big.gif', Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(LIMIT)]), 'image/gif'],
    ['big.bmp', Buffer.concat([Buffer.from('BM'), Buffer.alloc(LIMIT)]), 'image/bmp'],
  ];
  for (const [name, bytes, mime] of cases) {
    assert.ok(bytes.length > LIMIT, name);
    asIs(await readNew(name, bytes), bytes, mime);
  }
  // Audio stays audio.
  const ogg = Buffer.concat([Buffer.from('OggS'), Buffer.alloc(LIMIT)]);
  const r = await readNew('big.ogg', ogg);
  assert.deepEqual(r.content.map(c => [c.type, c.mimeType]), [['audio', 'audio/ogg']]);
});

test('a PNG that claims a huge size, or more or less data than it claims: sent as it is', async () => {
  // 20000 x 20000 is past 100 million pixels.
  const huge = png(4, 4, 2, () => RED, { extra: [pngPadding(LIMIT)] });
  huge.writeUInt32BE(20000, 16); huge.writeUInt32BE(20000, 20);
  asIs(await readNew('huge.png', huge), huge, 'image/png');
  // 10000 x 10000 RGBA claimed, a few rows of data.
  const short = png(4, 4, 6, () => [1, 2, 3, 255], { extra: [pngPadding(LIMIT)] });
  short.writeUInt32BE(10000, 16); short.writeUInt32BE(10000, 20);
  asIs(await readNew('short.png', short), short, 'image/png');
  // 100 x 100 RGB claimed, the data inflates to 200 MB: stopped at the first byte too many.
  const bomb = png(100, 100, 2, () => RED, { data: zlib.deflateSync(Buffer.alloc(200 * 1024 * 1024), { level: 9 }), extra: [pngPadding(LIMIT)] });
  const t = Date.now();
  asIs(await readNew('bomb.png', bomb), bomb, 'image/png');
  assert.ok(Date.now() - t < 5000, `${Date.now() - t} ms`);
});

test('no pdftoppm on PATH: sent as it is', async () => {
  const j = quadJpeg(2400, 1600, padding(LIMIT));
  const saved = process.env.PATH;
  process.env.PATH = EMPTY;
  try {
    asIs(await readNew('no-poppler.jpg', j), j, 'image/jpeg');
  } finally {
    process.env.PATH = saved;
  }
});

test('the description says a large picture is shown reduced', async () => {
  const r = await S.handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  const t = r.result.tools.find(x => x.name === 'read_media_file');
  assert.ok(t.description.includes('A JPEG or PNG over 1.5 MB is shown as a reduced copy.'), t.description);
});

// ---- reduced (with pdftoppm) -----------------------------------------------------

test('a landscape and a portrait JPEG: long side 2000, the corners in place', { skip: NO_POPPLER }, async () => {
  for (const [W, H, w, h] of [[2400, 1600, 2000, 1333], [1600, 2400, 1333, 2000]]) {
    const j = quadJpeg(W, H, padding(LIMIT));
    const jpeg = reduced(await readNew(`plain-${W}.jpg`, j), [w, h], [W, H], j);
    sameColours(corners(jpeg), QUADS);
  }
});

test('each EXIF orientation: the size and the corners as the picture is seen', { skip: NO_POPPLER }, async () => {
  const W = 2400, H = 1600;
  for (let o = 1; o <= 8; o++) {
    const j = quadJpeg(W, H, [exif(o, { le: o % 2 === 0, thumbnail: quadJpeg(160, 120) }), ...padding(LIMIT)]);
    const turned = o >= 5;
    const jpeg = reduced(await readNew(`exif-${o}.jpg`, j), turned ? [1333, 2000] : [2000, 1333], turned ? [H, W] : [W, H], j);
    sameColours(corners(jpeg), SEEN[o].map(k => QUADS[k]));
  }
});

test('a progressive JPEG and a grey one', { skip: NO_POPPLER }, async () => {
  // pdftoppm writes the progressive one from a baseline picture.
  const base = quadJpeg(2400, 1600);
  const dict = '/Type /XObject /Subtype /Image /Width 2400 /Height 1600 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode';
  fs.writeFileSync(path.join(WORK, 'p.pdf'), PIC.onePagePdf(2400, 1600, dict, base));
  execFileSync('pdftoppm', ['-jpeg', '-jpegopt', 'progressive=y,quality=95', '-r', '72', '-singlefile', path.join(WORK, 'p.pdf'), path.join(WORK, 'p')]);
  const prog = fs.readFileSync(path.join(WORK, 'p.jpg'));
  assert.equal(PIC.jpegInfo(prog).sof, 0xc2);
  const j = Buffer.concat([prog.subarray(0, 2), ...padding(LIMIT), prog.subarray(2)]);
  sameColours(corners(reduced(await readNew('progressive.jpg', j), [2000, 1333], [2400, 1600], j)), QUADS);

  const greys = [0, 85, 170, 255];
  const g = blockJpeg(2400, 1600, 1, (x, y) => [greys[quad(x, y, 2400, 1600)]], { after: padding(LIMIT) });
  assert.equal(PIC.jpegInfo(g).components, 1);
  sameColours(corners(reduced(await readNew('grey.jpg', g), [2000, 1333], [2400, 1600], g)), greys.map(v => [v, v, v]));
});

test('PNG of each colour type, with and without transparency: on white', { skip: NO_POPPLER }, async () => {
  const W = 2400, H = 1600;
  const q = (x, y) => quad(x, y, W, H);
  const greys = [0, 85, 170, 255];
  const palette = [RED, GREEN, BLUE, YELLOW];
  const cases = [
    ['grey', png(W, H, 0, (x, y) => [greys[q(x, y)]]), greys.map(v => [v, v, v])],
    ['grey-key', png(W, H, 0, (x, y) => [greys[q(x, y)]], { trns: [0, 170] }), [[0, 0, 0], [85, 85, 85], WHITE, [255, 255, 255]]],
    ['rgb', png(W, H, 2, (x, y) => QUADS[q(x, y)]), QUADS],
    ['rgb-key', png(W, H, 2, (x, y) => QUADS[q(x, y)], { trns: [0, 255, 0, 255, 0, 0] }), [RED, GREEN, BLUE, WHITE]],
    ['palette', png(W, H, 3, (x, y) => [q(x, y)], { palette }), QUADS],
    ['palette-alpha', png(W, H, 3, (x, y) => [q(x, y)], { palette, trns: [255, 128, 255, 0] }), [RED, [127, 255, 127], BLUE, WHITE]],
    ['grey-alpha', png(W, H, 4, (x, y) => [greys[q(x, y)], [255, 255, 128, 0][q(x, y)]]), [[0, 0, 0], [85, 85, 85], [212, 212, 212], WHITE]],
    ['rgba', png(W, H, 6, (x, y) => [...QUADS[q(x, y)], [255, 128, 255, 0][q(x, y)]]), [RED, [127, 255, 127], BLUE, WHITE]],
  ];
  for (const [name, p0, want] of cases) {
    const p = p0.length > LIMIT ? p0 : Buffer.concat([p0.subarray(0, 33), pngPadding(LIMIT), p0.subarray(33)]);
    const jpeg = reduced(await readNew(`${name}.png`, p), [2000, 1333], [W, H], p);
    sameColours(corners(jpeg), want);
  }
});

test('the type is taken from the content: a JPEG named .png, a PNG named .jpg', { skip: NO_POPPLER }, async () => {
  const j = quadJpeg(2400, 1600, padding(LIMIT));
  sameColours(corners(reduced(await readNew('really-jpeg.png', j), [2000, 1333], [2400, 1600], j)), QUADS);
  const p0 = png(1600, 2400, 2, (x, y) => QUADS[quad(x, y, 1600, 2400)]);
  const p = Buffer.concat([p0.subarray(0, 33), pngPadding(LIMIT), p0.subarray(33)]);
  sameColours(corners(reduced(await readNew('really-png.jpg', p), [1333, 2000], [1600, 2400], p)), QUADS);
});

test('a picture smaller than 2000 px is not enlarged; a copy still over the limit is made at 1400 px', { skip: NO_POPPLER }, async () => {
  const j = quadJpeg(1200, 900, padding(LIMIT));
  reduced(await readNew('small-side.jpg', j), [1200, 900], [1200, 900], j);
  // Noise: at 2000 px the JPEG stays over the limit.
  const rnd = crypto.randomBytes(2100 * 1500 * 3);
  const noise = png(2100, 1500, 2, (x, y) => rnd.subarray((y * 2100 + x) * 3, (y * 2100 + x) * 3 + 3));
  assert.ok(noise.length > LIMIT);
  reduced(await readNew('noise.png', noise), [1400, 1000], [2100, 1500], noise);
});

test('a broken JPEG with an intact frame: reduced or sent as it is, never an error', { skip: NO_POPPLER }, async () => {
  const j = quadJpeg(2400, 1600, padding(LIMIT));
  // Entropy data overwritten with junk that holds no marker.
  const at = j.indexOf(Buffer.from([0xff, 0xda])) + 14;
  const broken = Buffer.from(j);
  broken.fill(0x5a, at, j.length - 2);
  const r = await readNew('broken.jpg', broken);
  assert.equal(r.content[0].type, 'image');
  assert.ok(r.content.length === 1 || /^Reduced copy: /.test(r.content[1].text));
});
