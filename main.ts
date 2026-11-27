// png-squeeze: squeeze 1280x720 screenshots into the smallest lossless PNG.
// Own implementation: colour-type / palette reduction, per-row filter search and a
// zopfli-style optimal-parsing DEFLATE (hash-chain match search, shortest-path parse
// with iterated dynamic Huffman, block splitting) written in pure Node stdlib.
// Deterministic: all work is bounded by fixed counts, never by the wall clock;
// no network, no clock or environment reads (input/output dirs come from the same
// MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR convention as the kit starter).
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------- CRC / Adler
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf, start, end) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function adler32(buf) {
  let a = 1, b = 0;
  for (let i = 0; i < buf.length; i++) {
    a = (a + buf[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------- PNG decode
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
function decodePng(bytes) {
  // Returns { width, height, rgba } or throws.
  if (bytes.length < 8 || bytes[0] !== 137 || bytes[1] !== 80 || bytes[2] !== 78 || bytes[3] !== 71) throw new Error('bad PNG signature');
  let pos = 8, width = 0, height = 0, colourType = -1, bitDepth = 0, interlace = 0;
  const idat = [];
  let plte = null, trns = null;
  while (pos + 12 <= bytes.length) {
    const len = bytes[pos] << 24 | bytes[pos + 1] << 16 | bytes[pos + 2] << 8 | bytes[pos + 3];
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const data = bytes.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data[0] << 24 | data[1] << 16 | data[2] << 8 | data[3];
      height = data[4] << 24 | data[5] << 16 | data[6] << 8 | data[7];
      bitDepth = data[8]; colourType = data[9]; interlace = data[12];
    } else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0 || !(colourType in CHANNELS)) throw new Error('unsupported PNG form');
  const total = idat.reduce((s, c) => s + c.length, 0);
  const joined = new Uint8Array(total);
  let off = 0;
  for (const c of idat) { joined.set(c, off); off += c.length; }
  const raw = inflateSync(joined);
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const rgba = new Uint8Array(width * height * 4);
  const prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart];
    const cur = raw.subarray(rowStart + 1, rowStart + 1 + stride);
    const out = new Uint8Array(stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? out[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let v = cur[i];
      if (filter === 1) v = (v + a) & 0xff;
      else if (filter === 2) v = (v + b) & 0xff;
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xff;
      } else if (filter !== 0) throw new Error('bad filter ' + filter);
      out[i] = v;
    }
    prev.set(out);
    // Expand to RGBA.
    const d0 = y * width * 4;
    if (colourType === 6) { rgba.set(out, d0); }
    else if (colourType === 2) {
      for (let x = 0; x < width; x++) { const s = x * 3, d = d0 + x * 4; rgba[d] = out[s]; rgba[d + 1] = out[s + 1]; rgba[d + 2] = out[s + 2]; rgba[d + 3] = 255; }
    } else if (colourType === 0) {
      for (let x = 0; x < width; x++) { const d = d0 + x * 4; rgba[d] = rgba[d + 1] = rgba[d + 2] = out[x]; rgba[d + 3] = 255; }
    } else if (colourType === 4) {
      for (let x = 0; x < width; x++) { const s = x * 2, d = d0 + x * 4; rgba[d] = rgba[d + 1] = rgba[d + 2] = out[s]; rgba[d + 3] = out[s + 1]; }
    } else if (colourType === 3) {
      for (let x = 0; x < width; x++) {
        const idx = out[x] * 3, d = d0 + x * 4;
        rgba[d] = plte[idx]; rgba[d + 1] = plte[idx + 1]; rgba[d + 2] = plte[idx + 2];
        rgba[d + 3] = trns && idx / 3 < trns.length ? trns[idx / 3] : 255;
      }
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- PNG encode
function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  out[0] = data.length >>> 24 & 0xff; out[1] = data.length >>> 16 & 0xff;
  out[2] = data.length >>> 8 & 0xff; out[3] = data.length & 0xff;
  out[4] = type.charCodeAt(0); out[5] = type.charCodeAt(1); out[6] = type.charCodeAt(2); out[7] = type.charCodeAt(3);
  out.set(data, 8);
  const crc = crc32(out, 4, 8 + data.length);
  out[8 + data.length] = crc >>> 24 & 0xff; out[9 + data.length] = crc >>> 16 & 0xff;
  out[10 + data.length] = crc >>> 8 & 0xff; out[11 + data.length] = crc & 0xff;
  return out;
}
function pngOf(width, height, colourType, plte, trns, idat) {
  const ihdr = new Uint8Array(13);
  ihdr[0] = width >>> 24 & 0xff; ihdr[1] = width >>> 16 & 0xff; ihdr[2] = width >>> 8 & 0xff; ihdr[3] = width & 0xff;
  ihdr[4] = height >>> 24 & 0xff; ihdr[5] = height >>> 16 & 0xff; ihdr[6] = height >>> 8 & 0xff; ihdr[7] = height & 0xff;
  ihdr[8] = 8; ihdr[9] = colourType; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const parts = [Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10), chunk('IHDR', ihdr)];
  if (plte) parts.push(chunk('PLTE', plte));
  if (trns) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', new Uint8Array(0)));
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

// ---------------------------------------------------------------- Filters
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev ? prev[i] : 0;
    const c = prev && i >= bpp ? prev[i - bpp] : 0;
    let p;
    if (type === 1) p = a;
    else if (type === 2) p = b;
    else if (type === 3) p = (a + b) >> 1;
    else {
      const q = a + b - c, pa = Math.abs(q - a), pb = Math.abs(q - b), pc = Math.abs(q - c);
      p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
    }
    out[i] = (cur[i] - p) & 0xff;
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}

// ---------------------------------------------------------------- Image analysis
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = rgba.byteOffset % 4 === 0 ? new Uint32Array(rgba.buffer, rgba.byteOffset, n) : new Uint32Array(rgba.slice().buffer);
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) { if (counts.size === 256) many = true; else counts.set(c, 1); }
      else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
    });
  }
  return { opaque, grey, colours };
}
// The one fully transparent value the image may key by tRNS: every non-opaque
// pixel is that exact value at alpha 0, and no opaque pixel shares the value.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0, tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = rgba.byteOffset % 4 === 0 ? new Uint32Array(rgba.buffer, rgba.byteOffset, n) : new Uint32Array(rgba.slice().buffer);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}
function channelForm(rgba, opaque, grey) {
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  return { colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns };
}

// ---------------------------------------------------------------- Filter search
const BRUTE_CONTEXT = 32768;
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}
// Build the filtered byte stream for one form under one filter choice:
// a fixed filter 0-4, or 'minsum' / 'pairs' / 'brute' per-row choice.
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) { const row = new Uint8Array(stride + 1); row[0] = t; trial.push(row); }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}
const SCREEN = { level: 6, memLevel: 8 };
function chunkOverhead(form) {
  return (form.plte ? 12 + form.plte.length : 0) + (form.trns ? 12 + form.trns.length : 0);
}
// Screen the candidate forms/filters by zlib level 6 and keep the smallest.
function screenBest(rgba, width, height) {
  const { opaque, grey, colours } = analyse(rgba);
  const candidates = [];
  if (colours !== null) {
    candidates.push({ form: paletteForm(rgba, colours, 'count'), choices: [0] });
    candidates.push({ form: paletteForm(rgba, colours, 'luminance'), choices: [0, 'minsum'] });
  }
  candidates.push({ form: channelForm(rgba, opaque, grey), choices: [0, 'minsum', 'brute'] });
  let best = null;
  for (const cand of candidates) {
    const size = height * (width * cand.form.bpp + 1);
    for (const choice of cand.choices) {
      const data = filtered(cand.form.samples, width, height, cand.form.bpp, choice);
      const bytes = deflateSync(data, SCREEN).length + chunkOverhead(cand.form);
      if (best === null || bytes < best.bytes) best = { form: cand.form, choice, data, bytes };
    }
  }
  return best;
}

// ---------------------------------------------------------------- DEFLATE
// Length / distance code tables (RFC 1951).
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const LEN_CODE_OF_LEN = (() => {
  const t = new Int16Array(259);
  for (let c = 0; c < 29; c++) {
    const max = c === 28 ? 258 : LEN_BASE[c] + (1 << LEN_EXTRA[c]) - 1;
    for (let l = LEN_BASE[c]; l <= max && l <= 258; l++) t[l] = c;
  }
  return t;
})();
const DIST_CODE_OF_DIST = (() => {
  const t = new Int16Array(32769);
  for (let c = 0; c < 30; c++) {
    const max = c === 29 ? 32768 : DIST_BASE[c] + (1 << DIST_EXTRA[c]) - 1;
    for (let d = DIST_BASE[c]; d <= max; d++) t[d] = c;
  }
  return t;
})();
// Largest length that is the top of its length code (the lengths a parse may end a match on).
const BOUNDARY_LENS = (() => {
  const out = [];
  for (let c = 0; c < 29; c++) out.push(c === 28 ? 258 : LEN_BASE[c] + (1 << LEN_EXTRA[c]) - 1);
  return out;
})();

// Length-limited Huffman code lengths by package-merge (Moffat-Turpin): optimal
// for the length cap, Kraft sum exactly 1 when at least two symbols are used.
function huffmanLengths(freq, maxLen) {
  const n0 = freq.length;
  const len = new Uint8Array(n0);
  const syms = [];
  for (let i = 0; i < n0; i++) if (freq[i] > 0) syms.push(i);
  const n = syms.length;
  if (n === 0) return len;
  if (n === 1) { len[syms[0]] = 1; return len; }
  const singletons = syms.map((s) => ({ w: freq[s], syms: [s] })).sort((a, b) => a.w - b.w);
  const mergeSorted = (a, b) => {
    const out = new Array(a.length + b.length);
    let i = 0, j = 0, k = 0;
    while (i < a.length && j < b.length) out[k++] = a[i].w <= b[j].w ? a[i++] : b[j++];
    while (i < a.length) out[k++] = a[i++];
    while (j < b.length) out[k++] = b[j++];
    return out;
  };
  let list = singletons;
  for (let level = 1; level < maxLen; level++) {
    const pkgs = [];
    for (let i = 0; i + 1 < list.length; i += 2) pkgs.push({ w: list[i].w + list[i + 1].w, syms: list[i].syms.concat(list[i + 1].syms) });
    list = mergeSorted(pkgs, singletons);
  }
  const take = 2 * n - 2;
  for (let i = 0; i < take && i < list.length; i++) for (const s of list[i].syms) len[s]++;
  return len;
}
// Canonical Huffman codes from lengths: { codes, lengths } with codes written MSB-first.
function canonicalCodes(lengths) {
  const maxLen = Math.max(...lengths);
  const blCount = new Array(maxLen + 1).fill(0);
  for (const l of lengths) if (l) blCount[l]++;
  const nextCode = new Array(maxLen + 1).fill(0);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Uint32Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    const l = lengths[s];
    if (l) codes[s] = nextCode[l]++;
  }
  return { codes, lengths };
}
class BitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; }
  writeBits(value, count) {
    this.acc |= value << this.nbits;
    this.nbits += count;
    while (this.nbits >= 8) { this.bytes.push(this.acc & 0xff); this.acc >>>= 8; this.nbits -= 8; }
  }
  // A Huffman code is stored MSB-first; DEFLATE packs a code starting with its
  // most-significant bit, so bit-reverse it into the LSB-first accumulator.
  writeCode(code, len) {
    let v = 0;
    for (let i = 0; i < len; i++) v |= ((code >> i) & 1) << (len - 1 - i);
    this.writeBits(v, len);
  }
  finish() {
    if (this.nbits > 0) { this.bytes.push(this.acc & 0xff); this.acc = 0; this.nbits = 0; }
    return Uint8Array.from(this.bytes);
  }
}

// --- LZ77 match search ------------------------------------------------------
let ROWLEN = 0; // filtered row length (stride + 1); 0 = row candidates off
const ROW_CAND = 25; // how many rows back to test explicitly
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
function hash3(d, i) {
  // 32-bit multiply (Math.imul): a float64 product would lose low bits above 2^53.
  return (Math.imul((d[i] << 16) | (d[i + 1] << 8) | d[i + 2], 2654435761) >>> 17) & (HASH_SIZE - 1);
}
// Walk the hash chain at position i; record (length, distance) pairs whose length
// strictly improves on everything seen so far, into recLen/recDist (count in rec[0]).
// Returns the longest match length found (0 when none of length >= 3).
function findMatches(data, i, head, prev, chainLimit, recLen, recDist) {
  const n = data.length;
  if (i + 2 >= n) return 0;
  const maxLen = Math.min(258, n - i);
  let bestLen = 2, recCount = 0;
  let cand = head[hash3(data, i)];
  let steps = 0, lastImprove = 0;
  while (cand >= 0 && steps < chainLimit) {
    steps++;
    const dist = i - cand;
    if (dist > 32768) break;
    if (bestLen < maxLen && data[cand + bestLen] === data[i + bestLen]) {
      let len = 0;
      while (len < maxLen && data[cand + len] === data[i + len]) len++;
      if (len >= 3 && len > bestLen) {
        recLen[recCount] = len; recDist[recCount] = dist; recCount++;
        bestLen = len; lastImprove = steps;
        if (len >= maxLen) break;
      }
    }
    if (steps - lastImprove > 192) break;
    cand = prev[cand];
  }
  // Explicit row-repeat candidates, checked last so they never shadow the chain's
  // nearer matches: they only add lengths beyond the chain's best.
  if (ROWLEN > 0 && bestLen < maxLen) {
    for (let k = 1; k <= ROW_CAND; k++) {
      if (k * ROWLEN > 32768) break;
      const rc = i - k * ROWLEN;
      if (rc < 0) break;
      if (data[rc + bestLen] === data[i + bestLen]) {
        let len = 0;
        while (len < maxLen && data[rc + len] === data[i + len]) len++;
        if (len >= 3 && len > bestLen) {
          recLen[recCount] = len; recDist[recCount] = k * ROWLEN; recCount++;
          bestLen = len;
          if (len >= maxLen) break;
        }
      }
    }
  }
  recLen[32768] = recCount; // stash count out of the way (rec arrays are sized 32769)
  return bestLen;
}
// Greedy lazy parse: emits symbols into lit[], lenArr[], distArr[] (parallel arrays;
// a literal is lenArr[k] = 0, lit[k] = byte; a match is lenArr[k] = length, distArr[k]).
function greedyParse(data, chainLimit) {
  const n = data.length;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n);
  const lit = [], lenArr = [], distArr = [];
  const recLen = new Int32Array(32769), recDist = new Int32Array(32769);
  const insert = (p) => {
    if (p + 2 >= n) return;
    const h = hash3(data, p);
    prev[p] = head[h]; head[h] = p;
  };
  let i = 0;
  while (i < n) {
    const best = findMatches(data, i, head, prev, chainLimit, recLen, recDist);
    const iDist = best >= 3 ? recDist[recLen[32768] - 1] : 0;
    insert(i); // once: chains for the look-ahead at i+1 may use position i (distance 1).
    if (best >= 3) {
      // Lazy: a longer match at i+1 wins over this one.
      let takeIt = true;
      if (i + 1 < n) {
        const next = findMatches(data, i + 1, head, prev, chainLimit, recLen, recDist);
        if (next > best) takeIt = false;
      }
      if (takeIt) {
        lit.push(0); lenArr.push(best); distArr.push(iDist);
        for (let k = 1; k < best; k++) insert(i + k);
        i += best;
        continue;
      }
    }
    lit.push(data[i]); lenArr.push(0); distArr.push(0);
    i++;
  }
  return { lit, lenArr, distArr };
}
function symbolFreqs(lit, lenArr, distArr) {
  const lf = new Uint32Array(288), df = new Uint32Array(30);
  for (let k = 0; k < lit.length; k++) {
    if (lenArr[k] === 0) lf[lit[k]]++;
    else {
      lf[257 + LEN_CODE_OF_LEN[lenArr[k]]]++;
      df[DIST_CODE_OF_DIST[distArr[k]]]++;
    }
  }
  lf[256]++; // end of block
  return { lf, df };
}
// Shortest-path parse under the given bit costs. Returns symbol arrays as greedyParse does.
// work holds reusable scratch arrays; predLen/predDist record, per target position,
// the move that reached it (length 1 = literal, else a match with predDist).
function dpParse(data, litCost, lenCost, distCost, chainLimit, work, allLengths, bt) {
  const n = data.length;
  const { head, prev, cost, predLen, predDist, recLen, recDist } = work;
  head.fill(-1);
  cost.fill(Infinity, 0, n + 1);
  cost[0] = 0;
  for (let i = 0; i < n; i++) {
    const c = cost[i];
    if (c !== Infinity) {
      let lc = litCost, ec = lenCost, dc = distCost;
      if (bt) {
        const blk = Math.min(bt.nb - 1, (i / bt.bytes) | 0);
        lc = bt.lit[blk]; ec = bt.len[blk]; dc = bt.dist[blk];
      }
      // Literal.
      const nc = c + lc[data[i]];
      if (nc < cost[i + 1]) { cost[i + 1] = nc; predLen[i + 1] = 1; predDist[i + 1] = 0; }
      // Matches.
      if (i + 2 < n) {
        const best = findMatches(data, i, head, prev, chainLimit, recLen, recDist);
        if (best >= 3) {
          const rc = recLen[32768];
          // True sublen semantics: for each length L, use the smallest distance among
          // records whose match is at least L long (scan records right-to-left, running min).
          let minDist = 1000000000;
          for (let r = rc - 1; r >= 0; r--) {
            const mlen = recLen[r];
            if (recDist[r] < minDist) minDist = recDist[r];
            const dcost = dc[minDist];
            const lo = r > 0 ? recLen[r - 1] : 2;
            if (allLengths && r === rc - 1) {
              // Longest record: relax every length (alignment freedom).
              for (let L = lo + 1; L <= mlen; L++) {
                const nc2 = c + ec[L] + dcost;
                if (nc2 < cost[i + L]) { cost[i + L] = nc2; predLen[i + L] = L; predDist[i + L] = minDist; }
              }
              continue;
            }
            for (const b of BOUNDARY_LENS) {
              if (b <= lo) continue;
              if (b > mlen) break;
              const nc2 = c + ec[b] + dcost;
              if (nc2 < cost[i + b]) { cost[i + b] = nc2; predLen[i + b] = b; predDist[i + b] = minDist; }
            }
            if (mlen > lo) {
              let isBoundary = false;
              for (const b of BOUNDARY_LENS) if (b === mlen) { isBoundary = true; break; }
              if (!isBoundary) {
                const nc2 = c + ec[mlen] + dcost;
                if (nc2 < cost[i + mlen]) { cost[i + mlen] = nc2; predLen[i + mlen] = mlen; predDist[i + mlen] = minDist; }
              }
            }
          }
        }
      }
    }
    // Insert this position into the chains for later positions.
    if (i + 2 < n) {
      const h = hash3(data, i);
      prev[i] = head[h]; head[h] = i;
    }
  }
  // Backtrack from the end through the recorded predecessors.
  const lit = [], lenArr = [], distArr = [];
  const revLit = [], revLen = [], revDist = [];
  let pos = n;
  while (pos > 0) {
    const l = predLen[pos];
    const start = pos - l;
    if (l === 1) { revLit.push(data[start]); revLen.push(0); revDist.push(0); }
    else { revLit.push(0); revLen.push(l); revDist.push(predDist[pos]); }
    pos = start;
  }
  for (let k = revLit.length - 1; k >= 0; k--) { lit.push(revLit[k]); lenArr.push(revLen[k]); distArr.push(revDist[k]); }
  return { lit, lenArr, distArr };
}

// --- Block emission ---------------------------------------------------------
const BLOCK_BYTES = 524288;
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
function ensureTwo(freq) {
  // A DEFLATE alphabet needs at least two codes with nonzero length.
  let used = 0, firstUnused = -1;
  for (let i = 0; i < freq.length; i++) { if (freq[i] > 0) used++; else if (firstUnused < 0) firstUnused = i; }
  if (used === 0) { freq[0] = 1; freq[1] = 1; }
  else if (used === 1 && firstUnused >= 0) freq[firstUnused] = 1;
}
function emitBlock(w, lit, lenArr, distArr, lo, hi, isLast) {
  const lf = new Uint32Array(288), df = new Uint32Array(30);
  for (let k = lo; k < hi; k++) {
    if (lenArr[k] === 0) lf[lit[k]]++;
    else { lf[257 + LEN_CODE_OF_LEN[lenArr[k]]]++; df[DIST_CODE_OF_DIST[distArr[k]]]++; }
  }
  lf[256]++;
  ensureTwo(lf); ensureTwo(df);
  const litLens = huffmanLengths(lf, 15);
  const distLens = huffmanLengths(df, 15);
  let hlit = 257, hdist = 1;
  for (let s = 286; s >= 257; s--) if (litLens[s]) { hlit = s + 1; break; }
  for (let s = 29; s >= 0; s--) if (distLens[s]) { hdist = s + 1; break; }
  // RLE-encode the concatenated code lengths.
  const seq = new Array(hlit + hdist);
  for (let s = 0; s < hlit; s++) seq[s] = litLens[s];
  for (let s = 0; s < hdist; s++) seq[hlit + s] = distLens[s];
  const rleSyms = [], rleExtra = [], rleExtraBits = [];
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); rleSyms.push(18); rleExtra.push(take - 11); rleExtraBits.push(7); r -= take; }
      if (r >= 3) { rleSyms.push(17); rleExtra.push(r - 3); rleExtraBits.push(3); r = 0; }
      while (r > 0) { rleSyms.push(0); rleExtra.push(0); rleExtraBits.push(0); r--; }
    } else {
      rleSyms.push(v); rleExtra.push(0); rleExtraBits.push(0);
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); rleSyms.push(16); rleExtra.push(take - 3); rleExtraBits.push(2); r -= take; }
      while (r > 0) { rleSyms.push(v); rleExtra.push(0); rleExtraBits.push(0); r--; }
    }
    i += run;
  }
  const cf = new Uint32Array(19);
  for (const s of rleSyms) cf[s]++;
  ensureTwo(cf);
  const clLens = huffmanLengths(cf, 7);
  let hclen = 4;
  for (let j = 18; j >= 4; j--) if (clLens[CL_ORDER[j]]) { hclen = j + 1; break; }
  const clCodes = canonicalCodes(clLens);
  const litCodes = canonicalCodes(litLens);
  const distCodes = canonicalCodes(distLens);
  w.writeBits(isLast ? 1 : 0, 1);
  w.writeBits(2, 2); // dynamic Huffman block
  w.writeBits(hlit - 257, 5);
  w.writeBits(hdist - 1, 5);
  w.writeBits(hclen - 4, 4);
  for (let j = 0; j < hclen; j++) w.writeBits(clLens[CL_ORDER[j]], 3);
  for (let k = 0; k < rleSyms.length; k++) {
    const s = rleSyms[k];
    w.writeCode(clCodes.codes[s], clLens[s]);
    if (rleExtraBits[k]) w.writeBits(rleExtra[k], rleExtraBits[k]);
  }
  for (let k = lo; k < hi; k++) {
    if (lenArr[k] === 0) {
      w.writeCode(litCodes.codes[lit[k]], litLens[lit[k]]);
    } else {
      const lc = LEN_CODE_OF_LEN[lenArr[k]];
      w.writeCode(litCodes.codes[257 + lc], litLens[257 + lc]);
      if (LEN_EXTRA[lc]) w.writeBits(lenArr[k] - LEN_BASE[lc], LEN_EXTRA[lc]);
      const dc = DIST_CODE_OF_DIST[distArr[k]];
      w.writeCode(distCodes.codes[dc], distLens[dc]);
      if (DIST_EXTRA[dc]) w.writeBits(distArr[k] - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
  w.writeCode(litCodes.codes[256], litLens[256]); // end of block
}
function emitDeflate(data, lit, lenArr, distArr) {
  // Split the symbol stream into blocks of at most BLOCK_BYTES of input.
  const w = new BitWriter();
  const n = lit.length;
  const cuts = [];
  let acc = 0;
  for (let k = 0; k < n; k++) {
    acc += lenArr[k] === 0 ? 1 : lenArr[k];
    if (acc >= BLOCK_BYTES && k + 1 < n) { cuts.push(k + 1); acc = 0; }
  }
  cuts.push(n);
  let prev = 0;
  for (let c = 0; c < cuts.length; c++) {
    emitBlock(w, lit, lenArr, distArr, prev, cuts[c], c === cuts.length - 1);
    prev = cuts[c];
  }
  return w.finish();
}
function zlibOf(data, lit, lenArr, distArr) {
  const deflated = emitDeflate(data, lit, lenArr, distArr);
  const out = new Uint8Array(2 + deflated.length + 4);
  out[0] = 0x78; out[1] = 0xda;
  out.set(deflated, 2);
  const a = adler32(data);
  out[2 + deflated.length] = a >>> 24 & 0xff; out[3 + deflated.length] = a >>> 16 & 0xff;
  out[4 + deflated.length] = a >>> 8 & 0xff; out[5 + deflated.length] = a & 0xff;
  return out;
}

// Per-block Huffman cost tables from a symbol stream (blocks of BLOCK_BYTES input),
// so the final parse is priced by the code lengths its own blocks will actually use.
function blockTables(syms) {
  const lfs = [], dfs = [];
  let acc = 0, lo = 0;
  const pushBlock = (hi) => {
    const lf = new Uint32Array(288), df = new Uint32Array(30);
    for (let k = lo; k < hi; k++) {
      if (syms.lenArr[k] === 0) lf[syms.lit[k]]++;
      else { lf[257 + LEN_CODE_OF_LEN[syms.lenArr[k]]]++; df[DIST_CODE_OF_DIST[syms.distArr[k]]]++; }
    }
    lf[256]++;
    lfs.push(lf); dfs.push(df);
  };
  for (let k = 0; k < syms.lit.length; k++) {
    acc += syms.lenArr[k] === 0 ? 1 : syms.lenArr[k];
    if (acc >= BLOCK_BYTES && k + 1 < syms.lit.length) { pushBlock(k + 1); lo = k + 1; acc = 0; }
  }
  pushBlock(syms.lit.length);
  const lit = [], len = [], dist = [];
  for (let b = 0; b < lfs.length; b++) {
    ensureTwo(lfs[b]); ensureTwo(dfs[b]);
    const ll = huffmanLengths(lfs[b], 15), dl = huffmanLengths(dfs[b], 15);
    const lc = new Float64Array(288), ec = new Float64Array(259), dc = new Float64Array(32769);
    for (let x = 0; x < 288; x++) lc[x] = ll[x] || 9;
    for (let l = 3; l <= 258; l++) { const cc = LEN_CODE_OF_LEN[l]; ec[l] = (ll[257 + cc] || 9) + LEN_EXTRA[cc]; }
    for (let d = 1; d <= 32768; d++) { const cc = DIST_CODE_OF_DIST[d]; dc[d] = (dl[cc] || 5) + DIST_EXTRA[cc]; }
    lit.push(lc); len.push(ec); dist.push(dc);
  }
  return { lit, len, dist, nb: lfs.length, bytes: BLOCK_BYTES };
}
// --- Driver: greedy parse, then two shortest-path parses with iterated Huffman.
const GREEDY_CHAIN = 512;
const DP_CHAIN = 256;
function deflateOptimal(data) {
  const n = data.length;
  ROWLEN = Math.round(n / 720);
  const work = {
    head: new Int32Array(HASH_SIZE),
    prev: new Int32Array(n),
    cost: new Float64Array(n + 1),
    predLen: new Uint16Array(n + 1),
    predDist: new Int32Array(n + 1),
    recLen: new Int32Array(32769),
    recDist: new Int32Array(32769),
  };
  const greedy = greedyParse(data, GREEDY_CHAIN);
  let { lf, df } = symbolFreqs(greedy.lit, greedy.lenArr, greedy.distArr);
  let litLens = huffmanLengths(lf, 15);
  let distLens = huffmanLengths(df, 15);
  const tables = () => {
    const litCost = new Float64Array(288);
    for (let s = 0; s < 288; s++) litCost[s] = litLens[s] || 9;
    const lenCost = new Float64Array(259);
    for (let l = 3; l <= 258; l++) {
      const c = LEN_CODE_OF_LEN[l];
      lenCost[l] = (litLens[257 + c] || 9) + LEN_EXTRA[c];
    }
    const distCost = new Float64Array(32769);
    for (let d = 1; d <= 32768; d++) {
      const c = DIST_CODE_OF_DIST[d];
      distCost[d] = (distLens[c] || 5) + DIST_EXTRA[c];
    }
    return { litCost, lenCost, distCost };
  };
  let t = tables();
  let syms = dpParse(data, t.litCost, t.lenCost, t.distCost, 48, work, false);
  ({ lf, df } = symbolFreqs(syms.lit, syms.lenArr, syms.distArr));
  litLens = huffmanLengths(lf, 15);
  distLens = huffmanLengths(df, 15);
  t = tables();
  const bt = blockTables(syms);
  syms = dpParse(data, t.litCost, t.lenCost, t.distCost, DP_CHAIN, work, true, bt);
  return zlibOf(data, syms.lit, syms.lenArr, syms.distArr);
}

// ---------------------------------------------------------------- Main
const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(INPUT_DIR).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  const best = screenBest(image.rgba, image.width, image.height);
  const stream = deflateOptimal(best.data);
  const png = pngOf(image.width, image.height, best.form.colourType, best.form.plte, best.form.trns, stream);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), png);
}
