'use strict';
/**
 * A reduced JPEG copy of a large picture, for read_media_file.
 *
 * A JPEG or PNG over LIMIT bytes is wrapped into a one-page PDF and rendered
 * with pdftoppm (poppler, as read_pdf_page uses), long side SIDE pixels, never
 * enlarged. A copy still over LIMIT is rendered once more at SIDE_SMALL. The
 * type comes from the content, not the extension. The source bytes are only
 * read.
 *
 * JPEG: the bytes up to the end of the main image (EOI) go into the PDF
 * unchanged with DCTDecode; size and components from the SOF segment (baseline,
 * extended or progressive, 8 bit, 1 or 3 components). EXIF orientation 3, 6, 8
 * becomes /Rotate; 2 and 4 are a mirrored content matrix, 5 and 7 a mirrored
 * matrix plus /Rotate.
 *
 * PNG, 8 bit, not interlaced: colour types 0, 2 and 3 go in as FlateDecode
 * with Predictor 15, after one inflate pass that checks the data has exactly
 * the size the header gives. Types 4 and 6, and any type with tRNS, are
 * inflated row by row, unfiltered, put on white and deflated again; memory
 * stays at a few rows.
 *
 * reduce() resolves to null whenever the picture is not reduced for any
 * reason (small, another format, a damaged file, no poppler, the timeout):
 * the caller then sends the file as it is.
 */

const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { once } = require('events');
const { typeOf } = require('./attachments');

const LIMIT = 1.5 * 1024 * 1024;
const SIDE = 2000;
const SIDE_SMALL = 1400;
const QUALITY = 85;
const TIMEOUT_MS = 20000;
const MAX_PIXELS = 100 * 1000 * 1000;
// Each side, PNG included: the JPEG format cannot go past it either, and it
// keeps one PNG row within reason.
const MAX_SIDE = 65535;

// ---------------------------------------------------------------------------
// JPEG
// ---------------------------------------------------------------------------

// SOF markers that DCTDecode reads: baseline, extended, progressive (Huffman).
const SOF_OK = new Set([0xc0, 0xc1, 0xc2]);
// Every other SOF: lossless, hierarchical, arithmetic.
const SOF_OTHER = new Set([0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

// The orientation tag (0x0112) of IFD0 in TIFF data, 1 when absent or unreadable.
function exifOrientation(t) {
  if (t.length < 8) return 1;
  const le = t[0] === 0x49 && t[1] === 0x49;
  if (!le && !(t[0] === 0x4d && t[1] === 0x4d)) return 1;
  const u16 = o => (le ? t.readUInt16LE(o) : t.readUInt16BE(o));
  const u32 = o => (le ? t.readUInt32LE(o) : t.readUInt32BE(o));
  if (u16(2) !== 42) return 1;
  const ifd = u32(4);
  if (ifd + 2 > t.length) return 1;
  const n = u16(ifd);
  for (let k = 0; k < n; k++) {
    const e = ifd + 2 + 12 * k;
    if (e + 12 > t.length) return 1;
    if (u16(e) !== 0x0112) continue;
    const type = u16(e + 2);
    const v = type === 3 ? u16(e + 8) : type === 4 ? u32(e + 8) : 0;
    return v >= 1 && v <= 8 ? v : 1;
  }
  return 1;
}

// Walks the segments of a JPEG: { width, height, components, sof, orientation,
// end } with end just past the EOI of the main image, or null when the file
// is not a complete JPEG. The orientation comes from the first Exif APP1;
// segments are skipped by their length, so a thumbnail or SOF-like bytes
// inside one are never read as the frame.
function jpegInfo(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let i = 2;
  let frame = null;
  let orientation = 1;
  let exifSeen = false;
  let scanned = false;
  for (;;) {
    if (i >= buf.length || buf[i] !== 0xff) return null;
    while (i < buf.length && buf[i] === 0xff) i++;
    if (i >= buf.length) return null;
    const m = buf[i++];
    if (m === 0xd9) {
      if (!frame || !scanned) return null;
      return { ...frame, orientation, end: i };
    }
    if (m === 0xd8 || m === 0x00) return null;
    if ((m >= 0xd0 && m <= 0xd7) || m === 0x01) continue;
    if (i + 2 > buf.length) return null;
    const len = buf.readUInt16BE(i);
    if (len < 2 || i + len > buf.length) return null;
    const seg = buf.subarray(i + 2, i + len);
    i += len;
    if (SOF_OK.has(m) || SOF_OTHER.has(m)) {
      if (frame) return null;
      if (seg.length < 6) return null;
      frame = { sof: m, precision: seg[0], height: seg.readUInt16BE(1), width: seg.readUInt16BE(3), components: seg[5] };
    } else if (m === 0xe1 && !exifSeen && seg.length >= 6 && seg.toString('latin1', 0, 6) === 'Exif\0\0') {
      exifSeen = true;
      orientation = exifOrientation(seg.subarray(6));
    } else if (m === 0xda) {
      if (!frame) return null;
      scanned = true;
      // Entropy-coded data: a 0xFF is followed by 0x00 (stuffing), a restart
      // marker or more fill bytes; anything else is the next marker.
      for (;;) {
        const k = buf.indexOf(0xff, i);
        if (k < 0 || k + 1 >= buf.length) return null;
        const n = buf[k + 1];
        if (n === 0x00 || (n >= 0xd0 && n <= 0xd7)) { i = k + 2; continue; }
        if (n === 0xff) { i = k + 1; continue; }
        i = k;
        break;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// PNG
// ---------------------------------------------------------------------------

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

// The chunks of a PNG: { width, height, depth, colorType, interlace, palette,
// trns, idat } or null when the chunk structure is broken or IEND is missing.
// CRCs are not checked; the data is checked when it is inflated.
function pngInfo(buf) {
  if (!Buffer.isBuffer(buf) || typeOf(buf.subarray(0, 8)) !== 'png') return null;
  let i = 8;
  let info = null;
  const idat = [];
  while (i + 12 <= buf.length) {
    const len = buf.readUInt32BE(i);
    if (len > 0x7fffffff || i + 12 + len > buf.length) return null;
    const type = buf.toString('latin1', i + 4, i + 8);
    const data = buf.subarray(i + 8, i + 8 + len);
    i += 12 + len;
    if (!info) {
      if (type !== 'IHDR' || len !== 13) return null;
      info = {
        width: data.readUInt32BE(0), height: data.readUInt32BE(4), depth: data[8], colorType: data[9],
        compression: data[10], filter: data[11], interlace: data[12], palette: null, trns: null,
      };
      continue;
    }
    if (type === 'PLTE') info.palette = data;
    else if (type === 'tRNS') info.trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') {
      if (!idat.length) return null;
      return { ...info, idat: Buffer.concat(idat) };
    }
  }
  return null;
}

// Inflates the IDAT data and hands each filtered row (filter byte first) to
// onRow, if given. Throws unless the data inflates to exactly `rows` rows of
// `rowLen` bytes with valid filter bytes; it stops at the first byte too many,
// so a small file cannot inflate past the size the header gives.
async function inflateRows(idat, rowLen, rows, onRow) {
  const inflate = zlib.createInflate();
  inflate.end(idat);
  const row = Buffer.alloc(rowLen);
  let fill = 0;
  let count = 0;
  try {
    for await (const chunk of inflate) {
      let o = 0;
      while (o < chunk.length) {
        if (count >= rows) throw new Error('png: more data than the header gives');
        const n = Math.min(rowLen - fill, chunk.length - o);
        chunk.copy(row, fill, o, o + n);
        fill += n;
        o += n;
        if (fill < rowLen) continue;
        if (row[0] > 4) throw new Error('png: unknown filter type');
        if (onRow) await onRow(row);
        fill = 0;
        count++;
      }
    }
  } finally {
    inflate.destroy();
  }
  if (count !== rows || fill !== 0) throw new Error('png: less data than the header gives');
}

// Undoes the PNG filter of `row` in place (row[0] is the filter type); prev
// is the previous unfiltered row, zeros for the first.
function unfilter(row, prev, bpp) {
  const len = row.length;
  switch (row[0]) {
    case 1:
      for (let i = 1 + bpp; i < len; i++) row[i] = (row[i] + row[i - bpp]) & 255;
      break;
    case 2:
      for (let i = 1; i < len; i++) row[i] = (row[i] + prev[i]) & 255;
      break;
    case 3:
      for (let i = 1; i < len; i++) row[i] = (row[i] + (((i > bpp ? row[i - bpp] : 0) + prev[i]) >> 1)) & 255;
      break;
    case 4:
      for (let i = 1; i < len; i++) {
        const a = i > bpp ? row[i - bpp] : 0;
        const b = prev[i];
        const c = i > bpp ? prev[i - bpp] : 0;
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        row[i] = (row[i] + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
      }
      break;
  }
}

const onWhite = (c, a) => ((c * a + 255 * (255 - a) + 127) / 255) | 0;

// The rows of a PNG with transparency, on white: { gray, data } with data
// deflated rows of 8-bit gray (gray true) or RGB, without filter bytes.
async function flattenPng(info) {
  const { width: W, height: H, colorType: t, palette, trns } = info;
  const ch = CHANNELS[t];
  const gray = t === 0 || t === 4;
  const outLen = W * (gray ? 1 : 3);
  const deflate = zlib.createDeflate({ level: 3 });
  const parts = [];
  deflate.on('data', c => parts.push(c));
  const finished = new Promise((resolve, reject) => { deflate.on('end', resolve); deflate.on('error', reject); });
  finished.catch(() => {});
  let prev = Buffer.alloc(1 + W * ch);
  // The colour keys of tRNS for types 0 and 2: a 16-bit sample, 0..255 at 8 bits.
  const key = t === 0 && trns && trns.length >= 2 ? trns.readUInt16BE(0)
    : t === 2 && trns && trns.length >= 6 ? [trns.readUInt16BE(0), trns.readUInt16BE(2), trns.readUInt16BE(4)] : null;
  try {
    await inflateRows(info.idat, 1 + W * ch, H, async row => {
      unfilter(row, prev, ch);
      const out = Buffer.allocUnsafe(outLen);
      for (let x = 0, s = 1, d = 0; x < W; x++, s += ch) {
        if (t === 6) {
          const a = row[s + 3];
          out[d++] = onWhite(row[s], a); out[d++] = onWhite(row[s + 1], a); out[d++] = onWhite(row[s + 2], a);
        } else if (t === 4) {
          out[d++] = onWhite(row[s], row[s + 1]);
        } else if (t === 3) {
          const k = row[s];
          const a = k < trns.length ? trns[k] : 255;
          const p = 3 * k;
          const [r, g, b] = p + 2 < palette.length ? [palette[p], palette[p + 1], palette[p + 2]] : [0, 0, 0];
          out[d++] = onWhite(r, a); out[d++] = onWhite(g, a); out[d++] = onWhite(b, a);
        } else if (t === 2) {
          const hit = key && row[s] === key[0] && row[s + 1] === key[1] && row[s + 2] === key[2];
          out[d++] = hit ? 255 : row[s]; out[d++] = hit ? 255 : row[s + 1]; out[d++] = hit ? 255 : row[s + 2];
        } else {
          out[d++] = key !== null && row[s] === key ? 255 : row[s];
        }
      }
      // The next row is unfiltered against this one: keep a copy.
      prev = Buffer.from(row);
      if (!deflate.write(out)) await once(deflate, 'drain');
    });
    deflate.end();
    await finished;
  } finally {
    deflate.destroy();
  }
  return { gray, data: Buffer.concat(parts) };
}

// ---------------------------------------------------------------------------
// The PDF and pdftoppm
// ---------------------------------------------------------------------------

// A one-page PDF in pixel units with the image `dict` (without /Length) and
// its stream `data`. orientation: the EXIF value.
function onePagePdf(W, H, dict, data, orientation = 1) {
  const rotate = { 3: 180, 6: 90, 8: 270, 5: 270, 7: 90 }[orientation] || 0;
  const matrix = orientation === 2 || orientation === 5 || orientation === 7 ? `${-W} 0 0 ${H} ${W} 0`
    : orientation === 4 ? `${W} 0 0 ${-H} 0 ${H}`
    : `${W} 0 0 ${H} 0 0`;
  const content = Buffer.from(`q ${matrix} cm /Im0 Do Q\n`, 'latin1');
  const objects = [
    Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'),
    Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'),
    Buffer.from(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}]${rotate ? ` /Rotate ${rotate}` : ''} /Resources << /XObject << /Im0 5 0 R >> >> /Contents 4 0 R >>`),
    Buffer.concat([Buffer.from(`<< /Length ${content.length} >>\nstream\n`), content, Buffer.from('\nendstream')]),
    Buffer.concat([Buffer.from(`<< ${dict} /Length ${data.length} >>\nstream\n`, 'latin1'), data, Buffer.from('\nendstream')]),
  ];
  const parts = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  let at = parts[0].length;
  const offsets = [];
  objects.forEach((body, k) => {
    offsets.push(at);
    const obj = Buffer.concat([Buffer.from(`${k + 1} 0 obj\n`), body, Buffer.from('\nendobj\n')]);
    parts.push(obj);
    at += obj.length;
  });
  const xref = ['xref', `0 ${objects.length + 1}`, '0000000000 65535 f ',
    ...offsets.map(o => `${String(o).padStart(10, '0')} 00000 n `),
    'trailer', `<< /Size ${objects.length + 1} /Root 1 0 R >>`, 'startxref', String(at), '%%EOF', ''].join('\n');
  parts.push(Buffer.from(xref, 'latin1'));
  return Buffer.concat(parts);
}

// The PDF for a picture: { pdf, width, height } with the size as the picture
// is seen (after the EXIF turn), or null when it is not one this module reduces.
async function pictureToPdf(buf) {
  const type = typeOf(buf.subarray(0, 64));
  if (type === 'jpeg') {
    const j = jpegInfo(buf);
    if (!j || !SOF_OK.has(j.sof) || j.precision !== 8 || (j.components !== 1 && j.components !== 3)) return null;
    if (!j.width || !j.height || j.width * j.height > MAX_PIXELS) return null;
    const cs = j.components === 1 ? '/DeviceGray' : '/DeviceRGB';
    const dict = `/Type /XObject /Subtype /Image /Width ${j.width} /Height ${j.height} /ColorSpace ${cs} /BitsPerComponent 8 /Filter /DCTDecode`;
    const turned = j.orientation >= 5;
    return {
      pdf: onePagePdf(j.width, j.height, dict, buf.subarray(0, j.end), j.orientation),
      width: turned ? j.height : j.width,
      height: turned ? j.width : j.height,
    };
  }
  if (type === 'png') {
    const p = pngInfo(buf);
    if (!p || p.depth !== 8 || p.interlace !== 0 || p.compression !== 0 || p.filter !== 0 || !(p.colorType in CHANNELS)) return null;
    const { width: W, height: H, colorType: t } = p;
    if (!W || !H || W > MAX_SIDE || H > MAX_SIDE || W * H > MAX_PIXELS) return null;
    const head = `/Type /XObject /Subtype /Image /Width ${W} /Height ${H} /BitsPerComponent 8 /Filter /FlateDecode`;
    if (t === 3 && (!p.palette || p.palette.length % 3 || !p.palette.length || p.palette.length > 768)) return null;
    if (t === 4 || t === 6 || p.trns) {
      const f = await flattenPng(p);
      return { pdf: onePagePdf(W, H, `${head} /ColorSpace ${f.gray ? '/DeviceGray' : '/DeviceRGB'}`, f.data), width: W, height: H };
    }
    await inflateRows(p.idat, 1 + W * CHANNELS[t], H, null);
    const cs = t === 0 ? '/DeviceGray' : t === 2 ? '/DeviceRGB'
      : `[/Indexed /DeviceRGB ${p.palette.length / 3 - 1} <${p.palette.toString('hex')}>]`;
    const colors = t === 2 ? 3 : 1;
    const dict = `${head} /ColorSpace ${cs} /DecodeParms << /Predictor 15 /Colors ${colors} /BitsPerComponent 8 /Columns ${W} >>`;
    return { pdf: onePagePdf(W, H, dict, p.idat), width: W, height: H };
  }
  return null;
}

// Renders the page of `pdfFile` to `dir`/out.jpg with the long side `side`.
function render(pdfFile, dir, side) {
  return new Promise((resolve, reject) => execFile('pdftoppm', [
    '-jpeg', '-jpegopt', `quality=${QUALITY}`, '-scale-to', String(side), '-singlefile',
    pdfFile, path.join(dir, 'out'),
  ], { timeout: TIMEOUT_MS, windowsHide: true }, e => {
    if (e) return reject(e);
    try { resolve(fs.readFileSync(path.join(dir, 'out.jpg'))); } catch (err) { reject(err); }
  }));
}

/**
 * The reduced copy of the picture in `buf`: { data, width, height, srcWidth,
 * srcHeight } with data a JPEG and the sizes as the picture is seen, or null
 * when it is not reduced. Never throws.
 */
async function reduce(buf) {
  if (!Buffer.isBuffer(buf) || buf.length <= LIMIT) return null;
  let dir = null;
  try {
    const pic = await pictureToPdf(buf);
    if (!pic) return null;
    dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'vmcp-'));
    const pdfFile = path.join(dir, 'in.pdf');
    await fs.promises.writeFile(pdfFile, pic.pdf);
    const long = Math.max(pic.width, pic.height);
    let data = await render(pdfFile, dir, Math.min(SIDE, long));
    if (data.length > LIMIT && long > SIDE_SMALL) data = await render(pdfFile, dir, SIDE_SMALL);
    const out = jpegInfo(data);
    if (!out) return null;
    return { data, width: out.width, height: out.height, srcWidth: pic.width, srcHeight: pic.height };
  } catch {
    return null;
  } finally {
    if (dir) await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

module.exports = { LIMIT, SIDE, SIDE_SMALL, MAX_PIXELS, reduce, jpegInfo, pngInfo, pictureToPdf, onePagePdf };
