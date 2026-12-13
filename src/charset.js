'use strict';
// Plain text that is not valid UTF-8 is read and written in a single-byte
// fallback charset.
const { isUtf8 } = require('buffer');

const DEFAULT_FALLBACK = 'windows-1251';

// { name, decode(buf), encode(text) } for a single-byte charset with all 256
// bytes defined; throws with a reason otherwise.
function singleByteCodec(name) {
  if (typeof name !== 'string' || name.trim() === '')
    throw new Error('must be a charset name, e.g. "windows-1251"');
  let decoder;
  try { decoder = new TextDecoder(name.trim()); }
  catch { throw new Error(`"${name}" is not a charset this Node.js knows`); }
  const toByte = new Map();
  for (let b = 0; b < 256; b++) {
    const ch = decoder.decode(Uint8Array.of(b));
    if (ch.length !== 1 || ch === '�' || toByte.has(ch))
      throw new Error(`"${name}" is not a single-byte charset with all 256 bytes defined (byte 0x${b.toString(16).toUpperCase().padStart(2, '0')})`);
    toByte.set(ch, b);
  }
  const canonical = decoder.encoding;
  return {
    name: canonical,
    decode: buf => decoder.decode(buf),
    encode(text) {
      const out = Buffer.alloc(text.length);
      for (let i = 0; i < text.length; i++) {
        const b = toByte.get(text[i]);
        if (b === undefined) {
          const codePoint = text.codePointAt(i);
          const charsetChar = String.fromCodePoint(codePoint);
          const u = codePoint.toString(16).toUpperCase().padStart(4, '0');
          const e = new Error(`no "${charsetChar}" (U+${u}) in ${canonical}`);
          e.codePoint = codePoint;
          e.charsetChar = charsetChar;
          throw e;
        }
        out[i] = b;
      }
      return out;
    },
  };
}

const CHARSET_HEAD = 64 * 1024;
const BINARY_PROBE = 4096;

// Charset of a text from its head: a UTF-8 BOM or valid UTF-8 in the first
// CHARSET_HEAD bytes is UTF-8; else a NUL in the first BINARY_PROBE bytes is
// binary; else the fallback codec. `whole`: head is the whole text.
function pickCharset(head, whole, codec) {
  if (head.length >= 3 && head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf)
    return { charset: 'utf-8', fallback: false, binary: false };
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(head.subarray(0, CHARSET_HEAD), { stream: !whole });
    return { charset: 'utf-8', fallback: false, binary: false };
  } catch {}
  if (head.subarray(0, BINARY_PROBE).includes(0)) return { charset: 'utf-8', fallback: false, binary: true };
  return { charset: codec.name, fallback: true, binary: false };
}

// Text of buf; `mixed`: read as UTF-8 but not valid UTF-8 past the head.
function textOf(buf, codec) {
  const c = pickCharset(buf, buf.length <= CHARSET_HEAD, codec);
  const text = c.fallback ? codec.decode(buf) : buf.toString('utf8');
  const mixed = !c.fallback && !c.binary && !isUtf8(buf);
  return { text, ...c, mixed };
}

// Bytes to write for text that was read as t.
function bytesOf(text, t, codec) {
  return t.fallback ? codec.encode(text) : Buffer.from(text, 'utf8');
}

// Header suffix naming the fallback charset.
function charsetNote(t) {
  return t.fallback ? ` · charset ${t.charset} (not valid UTF-8)` : '';
}

module.exports = { DEFAULT_FALLBACK, CHARSET_HEAD, BINARY_PROBE, singleByteCodec, pickCharset, textOf, bytesOf, charsetNote };
