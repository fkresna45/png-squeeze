// png-squeeze v4: squeeze 1280x720 RGBA screenshots into the smallest lossless PNG.
//
// One pure Node 22 program, no installs, no network, no clock: a fixed amount of
// work per image, so two runs write byte-identical files. For every screenshot it
// tries the colour forms that can hold it exactly (palette when it has at most 256
// colours, grey / grey+alpha when every pixel is grey, RGB when it is opaque or a
// single transparent value can be keyed by tRNS, RGBA otherwise), picks each form's
// filters by screening (fixed, minimum-sum and fewest-pairs weighed by real
// deflate), then writes the winner with an optimal-parsing
// (zopfli-style) deflate implemented here from RFC 1951, falling back to zlib
// level 9 per instance when that is smaller. Input: /input/<id>/image.png
// (MAKEFUN_INPUT_DIR), output: /output/<id>/image.png (MAKEFUN_OUTPUT_DIR).
import { inflateSync, deflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const W = 1280;
const H = 720;

// ---------------------------------------------------------------- PNG codec
const SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CRC_TABLE: Int32Array = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function pngOf(chunks: [string, Uint8Array][]): Uint8Array {
  let size = SIG.length;
  for (const [, d] of chunks) size += 12 + d.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIG, 0);
  let at = SIG.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  new DataView(d.buffer).setUint32(0, width);
  new DataView(d.buffer).setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

interface Decoded {
  width: number;
  height: number;
  rgba: Uint8Array;
}

/** Decode a bit-depth-8, non-interlaced PNG of colour type 0/2/3/4/6 to RGBA. */
function decodePng(buf: Uint8Array): Decoded {
  for (let i = 0; i < 8; i++) if (buf[i] !== SIG[i]) throw new Error('not a PNG');
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = 0;
  let bitDepth = 0;
  let interlace = 0;
  let plte: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let idatLen = 0;
  while (at + 8 <= buf.length) {
    const len = new DataView(buf.buffer, buf.byteOffset + at, 4).getUint32(0);
    const type = String.fromCharCode(buf[at + 4], buf[at + 5], buf[at + 6], buf[at + 7]);
    const data = buf.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      const v = new DataView(data.buffer, data.byteOffset, data.length);
      width = v.getUint32(0);
      height = v.getUint32(4);
      bitDepth = data[8];
      colourType = data[9];
      interlace = data[12];
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
      idatLen += len;
    } else if (type === 'IEND') {
      break;
    }
    at += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0 || !(colourType in CHANNELS)) throw new Error('unsupported PNG');
  const joined = new Uint8Array(idatLen);
  let off = 0;
  for (const d of idat) {
    joined.set(d, off);
    off += d.length;
  }
  const raw = inflateSync(joined);
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const rgba = new Uint8Array(width * height * 4);
  const prev = new Uint8Array(stride);
  const cur = new Uint8Array(stride);
  let rp = 0;
  for (let y = 0; y < height; y++) {
    const f = raw[rp++];
    const row = raw.subarray(rp, rp + stride);
    rp += stride;
    for (let i = 0; i < stride; i++) {
      const l = i >= bpp ? cur[i - bpp] : 0;
      const u = prev[i];
      const ul = i >= bpp ? prev[i - bpp] : 0;
      let v: number;
      if (f === 0) v = row[i];
      else if (f === 1) v = row[i] + l;
      else if (f === 2) v = row[i] + u;
      else if (f === 3) v = row[i] + ((l + u) >> 1);
      else {
        const p = l + u - ul;
        const pa = Math.abs(p - l);
        const pb = Math.abs(p - u);
        const pc = Math.abs(p - ul);
        v = row[i] + (pa <= pb && pa <= pc ? l : pb <= pc ? u : ul);
      }
      cur[i] = v & 255;
    }
    // Expand this row's samples to RGBA.
    for (let x = 0; x < width; x++) {
      const s = x * bpp;
      const d = (y * width + x) * 4;
      if (colourType === 6) {
        rgba[d] = cur[s];
        rgba[d + 1] = cur[s + 1];
        rgba[d + 2] = cur[s + 2];
        rgba[d + 3] = cur[s + 3];
      } else if (colourType === 2) {
        rgba[d] = cur[s];
        rgba[d + 1] = cur[s + 1];
        rgba[d + 2] = cur[s + 2];
        rgba[d + 3] = 255;
      } else if (colourType === 4) {
        rgba[d] = cur[s];
        rgba[d + 1] = cur[s];
        rgba[d + 2] = cur[s];
        rgba[d + 3] = cur[s + 1];
      } else if (colourType === 0) {
        rgba[d] = cur[s];
        rgba[d + 1] = cur[s];
        rgba[d + 2] = cur[s];
        rgba[d + 3] = 255;
      } else {
        const idx = cur[s];
        rgba[d] = plte![idx * 3];
        rgba[d + 1] = plte![idx * 3 + 1];
        rgba[d + 2] = plte![idx * 3 + 2];
        rgba[d + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    }
    prev.set(cur);
  }
  return { width, height, rgba };
}

// ------------------------------------------------------------------ analysis
interface Colour {
  word: number;
  r: number;
  g: number;
  b: number;
  a: number;
  count: number;
  first: number;
}

interface Analysis {
  opaque: boolean;
  grey: boolean;
  colours: Colour[] | null; // null when more than 256 distinct colours
}

function analyse(rgba: Uint8Array): Analysis {
  const n = rgba.length >>> 2;
  const counts = new Map<number, { count: number; first: number }>();
  let opaque = true;
  let grey = true;
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const word = (r << 24) | (g << 16) | (b << 8) | a;
      const hit = counts.get(word);
      if (hit === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(word, { count: 1, first: i });
      } else {
        hit.count++;
      }
    }
  }
  if (many) return { opaque, grey, colours: null };
  const colours: Colour[] = [];
  for (const [word, v] of counts) {
    colours.push({
      word,
      r: (word >>> 24) & 255,
      g: (word >>> 16) & 255,
      b: (word >>> 8) & 255,
      a: word & 255,
      count: v.count,
      first: v.first,
    });
  }
  return { opaque, grey, colours };
}

/** The one fully transparent value a tRNS key can stand for, or null. */
function transparentKey(rgba: Uint8Array, grey: boolean): number | null {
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

const lumOf = (c: Colour): number => 299 * c.r + 587 * c.g + 114 * c.b;

/** Palette entries ordered by `order`; transparent entries come first so tRNS stays short. */
function paletteForm(rgba: Uint8Array, colours: Colour[], order: string): { plte: Uint8Array; trns: Uint8Array | null; indices: Uint8Array } {
  const sorted = [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lumOf(x) - lumOf(y) || x.word - y.word;
    if (order === 'first') return x.first - y.first;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map<number, number>();
  sorted.forEach((c, i) => index.set(c.word, i));
  const plte = new Uint8Array(sorted.length * 3);
  let transparent = 0;
  sorted.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(sorted.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const word = (rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3];
    indices[i] = index.get(word)!;
  }
  return { plte, trns, indices };
}

/** The image's samples in colour type `ct` (0, 2, 4 or 6). */
function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// ------------------------------------------------------------------ filters
function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
    return;
  }
  if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = (cur[i] - (i >= bpp ? cur[i - bpp] : 0)) & 255;
    return;
  }
  if (type === 2) {
    if (prev === null) {
      out.set(cur);
      return;
    }
    for (let i = 0; i < n; i++) out[i] = (cur[i] - prev[i]) & 255;
    return;
  }
  if (type === 3) {
    for (let i = 0; i < n; i++) {
      const l = i >= bpp ? cur[i - bpp] : 0;
      const u = prev ? prev[i] : 0;
      out[i] = (cur[i] - ((l + u) >> 1)) & 255;
    }
    return;
  }
  for (let i = 0; i < n; i++) {
    const l = i >= bpp ? cur[i - bpp] : 0;
    const u = prev ? prev[i] : 0;
    const ul = prev && i >= bpp ? prev[i - bpp] : 0;
    const p = l + u - ul;
    const pa = Math.abs(p - l);
    const pb = Math.abs(p - u);
    const pc = Math.abs(p - ul);
    out[i] = (cur[i] - (pa <= pb && pa <= pc ? l : pb <= pc ? u : ul)) & 255;
  }
}

/** Sum of the absolute values of the signed bytes: the PNG spec's filter heuristic. */
function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

interface FilterCtx {
  trials: Uint8Array[]; // 5 rows, each stride+1 with filter byte at [0]
  seen: Uint32Array;
  stamp: number;
}

function makeFilterCtx(stride: number): FilterCtx {
  return {
    trials: Array.from({ length: 5 }, () => new Uint8Array(stride + 1)),
    seen: new Uint32Array(65536),
    stamp: 0,
  };
}

/**
 * Filter `samples` row by row by `choice`: a fixed filter 0-4, or 'minsum'
 * (smallest signed sum), 'pairs' (fewest distinct neighbouring byte pairs) or
 * 'brute' (smallest real deflate of the row after the 32 KiB written before it).
 */
function filtered(samples: Uint8Array, width: number, height: number, bpp: number, choice: number | string, ctx: FilterCtx): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0;
    let best = Infinity;
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    for (let t = 0; t < 5; t++) {
      const trial = ctx.trials[t];
      trial[0] = t;
      filterRow(t, cur, prev, bpp, trial.subarray(1));
      let cost: number;
      if (choice === 'minsum') {
        cost = signedSum(trial.subarray(1));
      } else if (choice === 'pairs') {
        ctx.stamp++;
        let n = 0;
        const seen = ctx.seen;
        const stamp = ctx.stamp;
        const body = trial.subarray(1);
        for (let i = 1; i < body.length; i++) {
          const pair = (body[i - 1] << 8) | body[i];
          if (seen[pair] !== stamp) {
            seen[pair] = stamp;
            n++;
          }
        }
        cost = n;
      } else {
        cost = deflateSync(trial, before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(ctx.trials[type], at);
  }
  return raw;
}

// ------------------------------------------------------- optimal deflate (zopfli-style)
// Own implementation from RFC 1951 (optimal parse + optimal Huffman lengths,
// hash-chain longest-match finder). Pure TypeScript, deterministic.

export interface OptOptions {
  blockSize?: number; // input bytes per deflate block (default 262144)
  iterations?: number; // Huffman refinement rounds (default 3)
  maxChain?: number; // hash-chain walk limit (default 64)
  runSkip?: number; // skip chain walk when the dist-1 run is >= this (default 16)
  extraLengths?: boolean; // also try the longest match shortened to the previous length-code boundary
}

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const LEN_COUNT = [1, 1, 1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 8, 8, 8, 8, 16, 16, 16, 16, 32, 32, 32, 32, 1];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

const LEN_SYM: Uint8Array = (() => {
  const t = new Uint8Array(259);
  let s = 0;
  for (let len = 3; len <= 258; len++) {
    while (s < 28 && LEN_BASE[s + 1] <= len) s++;
    t[len] = s;
  }
  return t;
})();

const DIST_SYM: Uint8Array = (() => {
  const t = new Uint8Array(32769);
  let s = 0;
  for (let d = 1; d <= 32768; d++) {
    while (s < 29 && DIST_BASE[s + 1] <= d) s++;
    t[d] = s;
  }
  return t;
})();

const FIXED_LIT_LEN: Uint8Array = (() => {
  const t = new Uint8Array(288);
  for (let i = 0; i < 288; i++) t[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
  return t;
})();
const FIXED_DIST_LEN: Uint8Array = new Uint8Array(30).fill(5);

// ---------------------------------------------------------------- Huffman
/** Unconstrained Huffman code lengths from symbol frequencies (two-queue tree). */
function huffmanTreeLengths(freqs: Float64Array | Uint32Array): Uint8Array {
  const n = freqs.length;
  const lens = new Uint8Array(n);
  let count = 0;
  for (let i = 0; i < n; i++) if (freqs[i] > 0) count++;
  if (count === 0) return lens;
  if (count === 1) {
    for (let i = 0; i < n; i++) if (freqs[i] > 0) lens[i] = 1;
    return lens;
  }
  const sorted: number[] = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) sorted.push(i);
  sorted.sort((a, b) => freqs[a] - freqs[b] || a - b);
  const maxNodes = 2 * count;
  const nodeFreq = new Float64Array(maxNodes);
  const nodeParent = new Int32Array(maxNodes).fill(-1);
  for (let i = 0; i < count; i++) nodeFreq[i] = freqs[sorted[i]];
  let q1 = 0;
  const q2: number[] = [];
  let nodes = count;
  const takeSmallest = (): number => {
    const a = q1 < count ? q1 : -1;
    const b = q2.length > 0 ? q2[0] : -1;
    if (b === -1 || (a !== -1 && nodeFreq[a] <= nodeFreq[b])) {
      q1++;
      return a;
    }
    return q2.shift()!;
  };
  while (nodes < maxNodes - 1) {
    const x = takeSmallest();
    const y = takeSmallest();
    if (y === -1) break;
    nodeFreq[nodes] = nodeFreq[x] + nodeFreq[y];
    nodeParent[x] = nodes;
    nodeParent[y] = nodes;
    q2.push(nodes);
    nodes++;
  }
  for (let i = 0; i < count; i++) {
    let d = 0;
    let p = i;
    while (nodeParent[p] !== -1) {
      d++;
      p = nodeParent[p];
    }
    lens[sorted[i]] = d;
  }
  return lens;
}

/**
 * Length-limited Huffman code lengths (max `maxLen` bits) from symbol frequencies.
 * Builds the unconstrained tree; if any code is too long, doubles the frequencies
 * of the symbols carrying the long codes and rebuilds. The dominant symbols keep
 * their short codes, so the result stays near-optimal while respecting the limit.
 */
function huffmanLengths(freqs: Uint32Array, maxLen: number): Uint8Array {
  const f = new Float64Array(freqs.length);
  for (let i = 0; i < freqs.length; i++) f[i] = freqs[i];
  for (let attempt = 0; attempt < 200; attempt++) {
    const lens = huffmanTreeLengths(f);
    let worst = 0;
    for (const l of lens) if (l > worst) worst = l;
    if (worst <= maxLen) return lens;
    let boosted = false;
    for (let i = 0; i < f.length; i++) {
      if (lens[i] > maxLen && f[i] > 0) {
        f[i] *= 2;
        boosted = true;
      }
    }
    if (!boosted) return lens;
  }
  const lens = huffmanTreeLengths(f);
  for (let i = 0; i < lens.length; i++) if (lens[i] > maxLen) lens[i] = maxLen;
  return lens;
}

/** Canonical Huffman codewords for a set of code lengths. */
function canonicalCodes(lens: Uint8Array): Uint32Array {
  let maxLen = 0;
  for (const l of lens) if (l > maxLen) maxLen = l;
  const blCount = new Uint32Array(maxLen + 1);
  for (const l of lens) if (l > 0) blCount[l]++;
  const nextCode = new Uint32Array(maxLen + 1);
  let code = 0;
  for (let l = 1; l <= maxLen; l++) {
    code = (code + blCount[l - 1]) << 1;
    nextCode[l] = code;
  }
  const codes = new Uint32Array(lens.length);
  for (let i = 0; i < lens.length; i++) {
    const l = lens[i];
    if (l > 0) codes[i] = nextCode[l]++;
  }
  return codes;
}

/** Ensure at least two symbols have a nonzero length (a one-symbol code is not complete). */
function ensureTwoSymbols(lens: Uint8Array, firstChoice: number): void {
  let nz = 0;
  for (const l of lens) if (l > 0) nz++;
  if (nz >= 2) return;
  for (let i = 0; i < lens.length; i++) {
    const s = (firstChoice + i) % lens.length;
    if (lens[s] === 0) {
      lens[s] = 1;
      return;
    }
  }
}

// ---------------------------------------------------------------- bit writer
class BitWriter {
  buf: Uint8Array;
  pos = 0;
  bitBuf = 0;
  bitCnt = 0;
  constructor(capacity: number) {
    this.buf = new Uint8Array(capacity);
  }
  // Append `len` bits of value, least-significant bit first (DEFLATE header
  // fields and extra bits are packed LSB-first).
  writeLSB(value: number, len: number): void {
    this.bitBuf |= (value & ((1 << len) - 1)) << this.bitCnt;
    this.bitCnt += len;
    while (this.bitCnt >= 8) {
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  // Append a Huffman codeword, most-significant bit first (DEFLATE packs
  // Huffman codes MSB-first, then packs the resulting bits LSB-first).
  writeCode(code: number, len: number): void {
    let rev = 0;
    for (let i = 0; i < len; i++) rev = (rev << 1) | ((code >> i) & 1);
    this.writeLSB(rev, len);
  }
  align(): void {
    if (this.bitCnt > 0) {
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf = 0;
      this.bitCnt = 0;
    }
  }
}

// ---------------------------------------------------------------- match finder
interface Matches {
  mlen: Uint16Array;
  mdist: Uint16Array;
}

function findMatches(data: Uint8Array, maxChain: number, runSkip: number): Matches {
  const n = data.length;
  const mlen = new Uint16Array(n);
  const mdist = new Uint16Array(n);
  if (n < 4) return { mlen, mdist };
  // runLen[i]: length of the run of equal bytes starting at i, capped at 258.
  const runLen = new Uint16Array(n + 1);
  for (let i = n - 1; i >= 0; i--) {
    runLen[i] = data[i] === data[i + 1] ? (runLen[i + 1] >= 258 ? 258 : runLen[i + 1] + 1) : 1;
  }
  const HASH_BITS = 15;
  const head = new Int32Array(1 << HASH_BITS).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const hashAt = (i: number): number =>
    (Math.imul(((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]), 2654435761) >>> 17) & 0x7fff;
  const limit = n - 2; // a match needs 3 bytes
  for (let i = 0; i < limit; i++) {
    const h = hashAt(i);
    const maxLen = n - i < 258 ? n - i : 258;
    let bestLen = 0;
    let bestDist = 0;
    if (i > 0 && data[i] === data[i - 1]) {
      bestLen = runLen[i];
      bestDist = 1;
    }
    if (bestLen < runSkip && bestLen < maxLen) {
      let cur = head[h];
      let chain = 0;
      while (cur >= 0 && chain < maxChain) {
        const dist = i - cur;
        if (dist > 32768) break;
        // The 15-bit hash can collide, so verify the first 3 bytes
        // explicitly before trusting the candidate: the extension below
        // starts at len 3 and never re-checks them.
        // Quick reject: the byte just past the current best length must match.
        if (data[cur] === data[i] && data[cur + 1] === data[i + 1] && data[cur + 2] === data[i + 2] && data[cur + bestLen] === data[i + bestLen]) {
          let len = 3;
          while (len < maxLen && data[cur + len] === data[i + len]) len++;
          if (len > bestLen) {
            bestLen = len;
            bestDist = dist;
            if (bestLen >= 128 || bestLen === maxLen) break;
          }
        }
        cur = prev[cur];
        chain++;
      }
    }
    if (bestLen >= 3) {
      mlen[i] = bestLen;
      mdist[i] = bestDist;
    }
    prev[i] = head[h];
    head[h] = i;
  }
  return { mlen, mdist };
}

// ---------------------------------------------------------------- optimal parse
interface Parse {
  choiceLen: Uint16Array; // per end position: 0 = literal, else match length
  choiceDist: Uint16Array;
  cost: number; // data bits, including the end-of-block symbol
  litFreq: Uint32Array;
  distFreq: Uint32Array;
}

function optimalParse(
  data: Uint8Array,
  mlen: Uint16Array,
  mdist: Uint16Array,
  litLen: Uint8Array,
  distLen: Uint8Array,
  extraLengths: boolean,
): Parse {
  const n = data.length;
  const cost = new Float64Array(n + 1).fill(Infinity);
  const choiceLen = new Uint16Array(n + 1);
  const choiceDist = new Uint16Array(n + 1);
  cost[0] = 0;
  for (let i = 0; i < n; i++) {
    const c = cost[i];
    if (c === Infinity) continue;
    const ncLit = c + litLen[data[i]];
    if (ncLit < cost[i + 1]) {
      cost[i + 1] = ncLit;
      choiceLen[i + 1] = 0;
    }
    const L = mlen[i];
    if (L >= 3) {
      const D = mdist[i];
      const ds = DIST_SYM[D];
      const dc = distLen[ds] + DIST_EXTRA[ds];
      // Zopfli-style: try every distinct length cost, not just the longest
      // match. Within one length-code range the bit cost is identical, so
      // the longest length of each range dominates; also try the longest
      // match itself. This lets the parse end a match early to land on a
      // better next match instead of overshooting it.
      // Collect candidate lengths: range ends up to L, plus L.
      let prevEnd = 2;
      for (let sym = 0; sym < 29; sym++) {
        const rangeStart = LEN_BASE[sym];
        if (rangeStart > L) break;
        const rangeEnd = Math.min(L, rangeStart + LEN_COUNT[sym] - 1);
        if (rangeEnd <= prevEnd) continue;
        prevEnd = rangeEnd;
        const ls = LEN_SYM[rangeEnd];
        const mc = litLen[257 + ls] + LEN_EXTRA[ls] + dc;
        const j = i + rangeEnd;
        const nc = c + mc;
        if (nc < cost[j]) {
          cost[j] = nc;
          choiceLen[j] = rangeEnd;
          choiceDist[j] = D;
        }
      }
      // Also try the range starts (a shorter match can land exactly on a
      // good boundary the range end overshoots).
      if (extraLengths) {
        for (let sym = 0; sym < 29; sym++) {
          const rangeStart = LEN_BASE[sym];
          if (rangeStart >= L || rangeStart < 3) continue;
          const ls = LEN_SYM[rangeStart];
          const mc = litLen[257 + ls] + LEN_EXTRA[ls] + dc;
          const j = i + rangeStart;
          const nc = c + mc;
          if (nc < cost[j]) {
            cost[j] = nc;
            choiceLen[j] = rangeStart;
            choiceDist[j] = D;
          }
        }
      }
    }
  }
  // Backtrack, counting symbol frequencies.
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  let p = n;
  while (p > 0) {
    const L = choiceLen[p];
    if (L === 0) {
      litFreq[data[p - 1]]++;
      p--;
    } else {
      const D = choiceDist[p];
      litFreq[257 + LEN_SYM[L]]++;
      distFreq[DIST_SYM[D]]++;
      p -= L;
    }
  }
  litFreq[256]++;
  return { choiceLen, choiceDist, cost: cost[n] + litLen[256], litFreq, distFreq };
}

// ------------------------------------------------------- dynamic block header
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** RLE-encode the lit+dist code lengths; returns the symbol stream and extras. */
function rleCodeLengths(litLens: Uint8Array, distLens: Uint8Array): { syms: number[]; extras: number[]; litCount: number; distCount: number } {
  let litCount = 257;
  for (let i = 287; i >= 257; i--) if (litLens[i] !== 0) { litCount = i + 1; break; }
  let distCount = 1;
  for (let i = 29; i >= 0; i--) if (distLens[i] !== 0) { distCount = i + 1; break; }
  const all = new Uint8Array(litCount + distCount);
  all.set(litLens.subarray(0, litCount), 0);
  all.set(distLens.subarray(0, distCount), litCount);
  const syms: number[] = [];
  const extras: number[] = [];
  let i = 0;
  while (i < all.length) {
    const v = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) {
        const take = r > 138 ? 138 : r;
        syms.push(18);
        extras.push(take - 11);
        r -= take;
      }
      if (r >= 3) {
        syms.push(17);
        extras.push(r - 3);
        r = 0;
      }
      while (r > 0) {
        syms.push(0);
        extras.push(0);
        r--;
      }
    } else {
      syms.push(v);
      extras.push(0);
      let r = run - 1;
      while (r >= 3) {
        const take = r > 6 ? 6 : r;
        syms.push(16);
        extras.push(take - 3);
        r -= take;
      }
      while (r > 0) {
        syms.push(v);
        extras.push(0);
        r--;
      }
    }
    i += run;
  }
  return { syms, extras, litCount, distCount };
}

function clExtraBits(sym: number): number {
  return sym === 16 ? 2 : sym === 17 ? 3 : sym === 18 ? 7 : 0;
}

/** Exact bit count of the dynamic header (excluding the 3-bit BFINAL/BTYPE). */
function dynamicHeaderBits(litLens: Uint8Array, distLens: Uint8Array): number {
  const { syms } = rleCodeLengths(litLens, distLens);
  const clFreq = new Uint32Array(19);
  for (const s of syms) clFreq[s]++;
  const clLens = huffmanLengths(clFreq, 7);
  ensureTwoSymbols(clLens, 0);
  let hclen = 4;
  for (let i = 18; i >= 4; i--) if (clLens[CL_ORDER[i]] !== 0) { hclen = i + 1; break; }
  let bits = 5 + 5 + 4 + hclen * 3;
  for (const s of syms) bits += clLens[s] + clExtraBits(s);
  return bits;
}

// ------------------------------------------------------------------- emission
function emitBlock(
  bw: BitWriter,
  parse: Parse,
  litLens: Uint8Array,
  distLens: Uint8Array,
  data: Uint8Array,
  isFinal: boolean,
  useFixed: boolean,
): void {
  const litCodes = canonicalCodes(useFixed ? FIXED_LIT_LEN : litLens);
  const distCodes = canonicalCodes(useFixed ? FIXED_DIST_LEN : distLens);
  const litL = useFixed ? FIXED_LIT_LEN : litLens;
  const distL = useFixed ? FIXED_DIST_LEN : distLens;
  bw.writeLSB(isFinal ? 1 : 0, 1);
  if (useFixed) {
    bw.writeLSB(1, 2); // BTYPE 01
  } else {
    bw.writeLSB(2, 2); // BTYPE 10
    const { syms, extras, litCount, distCount } = rleCodeLengths(litLens, distLens);
    const clFreq = new Uint32Array(19);
    for (const s of syms) clFreq[s]++;
    const clLens = huffmanLengths(clFreq, 7);
    ensureTwoSymbols(clLens, 0);
    const clCodes = canonicalCodes(clLens);
    let hclen = 4;
    for (let i = 18; i >= 4; i--) if (clLens[CL_ORDER[i]] !== 0) { hclen = i + 1; break; }
    bw.writeLSB(litCount - 257, 5);
    bw.writeLSB(distCount - 1, 5);
    bw.writeLSB(hclen - 4, 4);
    for (let i = 0; i < hclen; i++) bw.writeLSB(clLens[CL_ORDER[i]], 3);
    for (let k = 0; k < syms.length; k++) {
      const s = syms[k];
      bw.writeCode(clCodes[s], clLens[s]);
      if (s === 16) bw.writeLSB(extras[k], 2);
      else if (s === 17) bw.writeLSB(extras[k], 3);
      else if (s === 18) bw.writeLSB(extras[k], 7);
    }
  }
  // Walk the parse forward: collect ops by backtracking, then reverse.
  const n = data.length;
  const ops: number[] = []; // >= 0: literal byte; < 0: -match length
  const opDist: number[] = [];
  let p = n;
  while (p > 0) {
    const L = parse.choiceLen[p];
    if (L === 0) {
      ops.push(data[p - 1]);
      opDist.push(0);
      p--;
    } else {
      ops.push(-L);
      opDist.push(parse.choiceDist[p]);
      p -= L;
    }
  }
  for (let k = ops.length - 1; k >= 0; k--) {
    const op = ops[k];
    if (op >= 0) {
      bw.writeCode(litCodes[op], litL[op]);
    } else {
      const L = -op;
      const D = opDist[k];
      const ls = LEN_SYM[L];
      bw.writeCode(litCodes[257 + ls], litL[257 + ls]);
      if (LEN_EXTRA[ls] > 0) bw.writeLSB(L - LEN_BASE[ls], LEN_EXTRA[ls]);
      const ds = DIST_SYM[D];
      bw.writeCode(distCodes[ds], distL[ds]);
      if (DIST_EXTRA[ds] > 0) bw.writeLSB(D - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  bw.writeCode(litCodes[256], litL[256]);
}

// ------------------------------------------------------------------ adler32
function adler32(data: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length; i++) {
    a += data[i];
    b += a;
    if ((i & 4095) === 4095) {
      a %= 65521;
      b %= 65521;
    }
  }
  a %= 65521;
  b %= 65521;
  return ((b << 16) | a) >>> 0;
}

// -------------------------------------------------------------------- driver
function compressBlock(
  bw: BitWriter,
  data: Uint8Array,
  isFinal: boolean,
  iterations: number,
  maxChain: number,
  runSkip: number,
  extraLengths: boolean,
): void {
  const { mlen, mdist } = findMatches(data, maxChain, runSkip);
  let litLen: Uint8Array = FIXED_LIT_LEN;
  let distLen: Uint8Array = FIXED_DIST_LEN;
  let best: { parse: Parse; litLen: Uint8Array; distLen: Uint8Array; useFixed: boolean; est: number } | null = null;
  for (let it = 0; it < iterations; it++) {
    const parse = optimalParse(data, mlen, mdist, litLen, distLen, extraLengths);
    // The emitted Huffman lengths must be derived from THIS parse's own
    // frequencies: a later parse can use symbols the previous parse never used,
    // which would get length 0 and vanish from the stream.
    const ownLit = huffmanLengths(parse.litFreq, 15);
    ensureTwoSymbols(ownLit, 0);
    const ownDist = huffmanLengths(parse.distFreq, 15);
    ensureTwoSymbols(ownDist, 0);
    // True bit cost of this parse under given code lengths, INCLUDING the
    // length/distance extra bits (omitting them underestimates by tens of
    // kilobits and corrupts the best-parse selection).
    const trueCost = (litL: Uint8Array, distL: Uint8Array): number => {
      let c = litL[256]; // end-of-block symbol
      let q = data.length;
      while (q > 0) {
        const L = parse.choiceLen[q];
        if (L === 0) { c += litL[data[q - 1]]; q--; }
        else {
          const D = parse.choiceDist[q];
          const ls = LEN_SYM[L];
          const ds = DIST_SYM[D];
          c += litL[257 + ls] + LEN_EXTRA[ls] + distL[ds] + DIST_EXTRA[ds];
          q -= L;
        }
      }
      return c;
    };
    const fixedCost = 3 + trueCost(FIXED_LIT_LEN, FIXED_DIST_LEN);
    const dynEst = 3 + dynamicHeaderBits(ownLit, ownDist) + trueCost(ownLit, ownDist);
    const useFixed = fixedCost <= dynEst;
    const est = useFixed ? fixedCost : dynEst;
    if (best === null || est < best.est) best = { parse, litLen: ownLit, distLen: ownDist, useFixed, est };
    litLen = ownLit;
    distLen = ownDist;
  }
  emitBlock(bw, best!.parse, best!.litLen, best!.distLen, data, isFinal, best!.useFixed);
}

/** Optimal-parsing deflate of `data`, returned as a complete zlib stream. */
export function optDeflate(data: Uint8Array, opts?: OptOptions): Uint8Array {
  const blockSize = opts?.blockSize ?? 262144;
  const iterations = opts?.iterations ?? 3;
  const maxChain = opts?.maxChain ?? 64;
  const runSkip = opts?.runSkip ?? 16;
  const extraLengths = opts?.extraLengths ?? false;
  const bw = new BitWriter(data.length + 65536);
  bw.buf[0] = 0x78;
  bw.buf[1] = 0x9c;
  bw.pos = 2;
  for (let off = 0; off < data.length; off += blockSize) {
    const block = data.subarray(off, Math.min(data.length, off + blockSize));
    compressBlock(bw, block, off + blockSize >= data.length, iterations, maxChain, runSkip, extraLengths);
  }
  bw.align();
  const ad = adler32(data);
  const out = bw.buf.subarray(0, bw.pos);
  const res = new Uint8Array(out.length + 4);
  res.set(out, 0);
  res[out.length] = (ad >>> 24) & 0xff;
  res[out.length + 1] = (ad >>> 16) & 0xff;
  res[out.length + 2] = (ad >>> 8) & 0xff;
  res[out.length + 3] = ad & 0xff;
  return res;
}

// ---------------------------------------------------------------- screening
const SCREEN = { level: 6, memLevel: 8 };
interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  modes: (number | string)[];
}

function chunkBytes(form: Form): number {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

/** The smallest PNG of one RGBA image: screen every form and filter, then write the winner at level 9. */
function compressImage(rgba: Uint8Array): Uint8Array {
  const a = analyse(rgba);
  const forms: Form[] = [];
  if (a.colours !== null) {
    for (const order of ['count', 'luminance', 'first']) {
      const p = paletteForm(rgba, a.colours, order);
      forms.push({
        colourType: 3,
        bpp: 1,
        samples: p.indices,
        plte: p.plte,
        trns: p.trns,
        modes: order === 'first' ? [0, 'minsum'] : [0, 'minsum'],
      });
    }
  }
  if (a.colours === null || a.grey) {
    const key = a.opaque ? null : transparentKey(rgba, a.grey);
    let ct: number;
    let trns: Uint8Array | null = null;
    if (a.grey) {
      ct = a.opaque || key !== null ? 0 : 4;
      if (key !== null) trns = Uint8Array.of(0, key);
    } else {
      ct = a.opaque || key !== null ? 2 : 6;
      if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
    }
    const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct]!;
    forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, modes: [0, 1, 2, 4, 'minsum', 'pairs'] });
  }

  let bestForm: Form | null = null;
  let bestData: Uint8Array | null = null;
  let bestBytes = Infinity;
  for (const form of forms) {
    const ctx = makeFilterCtx(W * form.bpp);
    const overhead = chunkBytes(form);
    for (const mode of form.modes) {
      const data = filtered(form.samples, W, H, form.bpp, mode, ctx);
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + overhead;
      if (bytes < bestBytes) {
        bestBytes = bytes;
        bestForm = form;
        bestData = data;
      }
    }
  }
  const form = bestForm!;
  const data = bestData!;
  // Optimal-parsing deflate (524288-byte blocks, 3 Huffman rounds, hash chain
  // 256); fall back to zlib level 9 when it is smaller on this instance.
  const opt = optDeflate(data, { blockSize: 524288, iterations: 3, maxChain: 192 });
  const z9 = deflateSync(data, { level: 9, memLevel: 9 });
  const bestZlib = opt.length <= z9.length ? opt : z9;
  const chunks: [string, Uint8Array][] = [['IHDR', ihdrOf(W, H, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', bestZlib!]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// --------------------------------------------------------------------- main
for (const id of readdirSync(INPUT).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT, id, 'image.png'))));
  if (image.width !== W || image.height !== H) throw new Error(`${id}: not ${W}x${H}`);
  mkdirSync(join(OUTPUT, id), { recursive: true });
  writeFileSync(join(OUTPUT, id, 'image.png'), compressImage(image.rgba));
}
