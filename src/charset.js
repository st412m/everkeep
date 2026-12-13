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

// Text of buf: UTF-8 when valid or binary, else the fallback charset.
function textOf(buf, codec) {
  if (isUtf8(buf)) return { text: buf.toString('utf8'), charset: 'utf-8', fallback: false, binary: false };
  if (buf.subarray(0, 4096).includes(0)) return { text: buf.toString('utf8'), charset: 'utf-8', fallback: false, binary: true };
  return { text: codec.decode(buf), charset: codec.name, fallback: true, binary: false };
}

// Bytes to write for text that was read as t.
function bytesOf(text, t, codec) {
  return t.fallback ? codec.encode(text) : Buffer.from(text, 'utf8');
}

// Header suffix naming the fallback charset.
function charsetNote(t) {
  return t.fallback ? ` · charset ${t.charset} (not valid UTF-8)` : '';
}

module.exports = { DEFAULT_FALLBACK, singleByteCodec, textOf, bytesOf, charsetNote };
