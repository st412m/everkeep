'use strict';
// Plain text read in chunks, with the result of reading the whole file: the
// charset from the head (charset.js), lines split at \n with \r kept, no line
// for a trailing \n, no lines for an empty text, rev over every byte.
const crypto = require('crypto');
const fs = require('fs');
const CS = require('./charset');

const CHUNK = 1024 * 1024;
const HEAD_BYTES = CS.CHARSET_HEAD + 3;

class TextScan {
  constructor({ codec, stripBom = false }) {
    this.codec = codec;
    this.stripBom = stripBom;
    this.hash = crypto.createHash('sha256');
    this.bytes = 0;
    this.rev = null;
    this.lines = 0;
    this.eol = false;
    this.charset = null;
    this.fallback = false;
    this.binary = false;
    this.decoder = null;
    this.head = [];
    this.headBytes = 0;
    this.started = false; // a non-empty text was seen
    this.partial = '';    // the text after the last \n
  }

  // Complete lines decoded so far.
  push(buf) {
    this.hash.update(buf);
    this.bytes += buf.length;
    if (this.decoder) return this.feed(this.decoder.decode(buf, { stream: true }));
    this.head.push(Buffer.from(buf));
    this.headBytes += buf.length;
    return this.headBytes >= HEAD_BYTES ? this.open(false) : [];
  }

  // The remaining lines.
  end() {
    const out = this.decoder ? [] : this.open(true);
    out.push(...this.feed(this.decoder.decode()));
    if (this.partial !== '') {
      out.push(this.partial);
      this.lines++;
    }
    this.partial = '';
    this.rev = this.hash.digest('hex').slice(0, 8);
    return out;
  }

  // Picks the charset from the buffered head and decodes it.
  open(ended) {
    const head = Buffer.concat(this.head);
    this.head = null;
    const c = CS.pickCharset(head, ended && head.length <= CS.CHARSET_HEAD, this.codec);
    Object.assign(this, c);
    this.decoder = c.fallback ? new TextDecoder(this.codec.name) : new TextDecoder('utf-8', { ignoreBOM: true });
    return this.feed(this.decoder.decode(head, { stream: true }));
  }

  feed(text) {
    if (text === '') return [];
    if (!this.started) {
      this.started = true;
      if (this.stripBom && text.charCodeAt(0) === 0xfeff) text = text.slice(1);
      if (text === '') return [];
    }
    this.eol = text.endsWith('\n');
    const parts = text.split('\n');
    if (parts.length === 1) {
      this.partial += parts[0];
      return [];
    }
    parts[0] = this.partial + parts[0];
    this.partial = parts.pop();
    this.lines += parts.length;
    return parts;
  }
}

function result(s, complete, lines) {
  return {
    bytes: s.bytes, rev: complete ? s.rev : null, lines, eol: s.eol,
    charset: s.charset, fallback: s.fallback, binary: s.binary, complete,
  };
}

// Calls onLine(line, n) for each line of the file; onLine returning false
// stops the read (complete false, rev null).
async function scanFile(file, { codec, stripBom = false } = {}, onLine) {
  const s = new TextScan({ codec, stripBom });
  const fh = await fs.promises.open(file, 'r');
  let n = 0;
  const deliver = lines => {
    for (const line of lines) if (onLine(line, ++n) === false) return false;
    return true;
  };
  try {
    const buf = Buffer.allocUnsafe(CHUNK);
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, CHUNK, null);
      if (bytesRead === 0) break;
      if (!deliver(s.push(buf.subarray(0, bytesRead)))) return result(s, false, n);
    }
    if (!deliver(s.end())) return result(s, false, n);
    return result(s, true, n);
  } finally {
    await fh.close();
  }
}

// scanFile with synchronous reads.
function scanFileSync(file, { codec, stripBom = false } = {}, onLine) {
  const s = new TextScan({ codec, stripBom });
  const fd = fs.openSync(file, 'r');
  let n = 0;
  const deliver = lines => {
    for (const line of lines) if (onLine(line, ++n) === false) return false;
    return true;
  };
  try {
    const buf = Buffer.allocUnsafe(CHUNK);
    for (;;) {
      const bytesRead = fs.readSync(fd, buf, 0, CHUNK, null);
      if (bytesRead === 0) break;
      if (!deliver(s.push(buf.subarray(0, bytesRead)))) return result(s, false, n);
    }
    if (!deliver(s.end())) return result(s, false, n);
    return result(s, true, n);
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = { TextScan, scanFile, scanFileSync, CHUNK };
