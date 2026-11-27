// png-squeeze: squeeze 1280x720 RGBA screenshots into the smallest lossless PNG.
//
// One pure Node 22 program, no installs, no network, no clock: a fixed amount of
// work per image, so two runs write byte-identical files. For every screenshot it
// tries the colour forms that can hold it exactly (palette when it has at most 256
// colours, grey / grey+alpha when every pixel is grey, RGB when it is opaque or a
// single transparent value can be keyed by tRNS, RGBA otherwise), picks each form's
// filters by screening (fixed, minimum-sum, fewest-pairs and per-row brute force
// weighed by real deflate), then writes the winner with zlib level 9 at the best
// of a few strategies. Input: /input/<id>/image.png (MAKEFUN_INPUT_DIR), output:
// /output/<id>/image.png (MAKEFUN_OUTPUT_DIR).
import { inflateSync, deflateSync, constants } from 'node:zlib';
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

// ---------------------------------------------------------------- screening
const SCREEN = { level: 6, memLevel: 8 };
const FINAL: { level: number; memLevel: number; strategy: number }[] = [
  { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 6, memLevel: 8, strategy: constants.Z_FILTERED },
  { level: 6, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
  { level: 9, memLevel: 9, strategy: constants.Z_RLE },
];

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
        modes: order === 'first' ? [0, 'minsum'] : [0, 'minsum', 'brute'],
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
    forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, modes: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'] });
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
  let bestZlib: Uint8Array | null = null;
  for (const f of FINAL) {
    const z = deflateSync(data, { level: f.level, memLevel: f.memLevel, strategy: f.strategy });
    if (bestZlib === null || z.length < bestZlib.length) bestZlib = z;
  }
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
