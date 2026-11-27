// png-squeeze: squeeze 1280x720 RGBA screenshots into the smallest lossless PNG.
//
// Strategy, per instance:
//   1. Decode the stored PNG to RGBA (general decoder: colour types 0/2/3/4/6).
//   2. Analyse: opaque? grey? at most 256 distinct colours? one transparent key?
//   3. Forms, mirroring the scale compressor's menu plus extra palette orders:
//      - palette (type 3) when <=256 colours, in count / luminance / lex order,
//        transparent entries first so tRNS stays short;
//      - grey (0) / grey+alpha (4) / RGB (2) / RGBA (6), with a tRNS key when the
//        image is all-opaque except one transparent value.
//      Non-grey palette images are palette-only (a palette holds them in a third
//      of the bytes of RGB or less); grey images try palette and grey forms.
//   4. Filters per form: fixed 0/2/4, minimum-sum and fewest-pairs heuristics,
//      and per-row brute force (each row's five filters weighed by a level-4
//      deflate over the 32 KiB written before it, as the reference does),
//      screened at zlib level 6; the winner is re-compressed at zlib level 9,
//      smallest stream wins. (A custom optimal-parsing deflate exists in the
//      file but is disabled: its stream failed inflate on the practice set.)
//   5. One IDAT, correct CRCs, only IHDR / PLTE / tRNS / IDAT / IEND.
//
// Deterministic: no clock, no randomness, fixed tie-breaks (strict <, lower
// filter type first). Node built-ins only (fs, path, zlib).

import { inflateSync, deflateSync, constants } from 'node:zlib';
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const W = 1280;
const H = 720;

// ---------------------------------------------------------------- CRC / PNG

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks) {
  let size = SIG.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIG, 0);
  let at = SIG.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------- decode

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = SIG.length;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(`${type} CRC`);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType: data[9] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
    else throw new Error(`unexpected chunk ${type}`);
  }
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i] * 3;
      rgba[d] = palette[e]; rgba[d + 1] = palette[e + 1]; rgba[d + 2] = palette[e + 2];
      rgba[d + 3] = trns !== null && samples[i] < trns.length ? trns[samples[i]] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- analyse

function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.entries()].map(([c, count]) => ({
      r: (c >>> 24) & 0xff, g: (c >>> 16) & 0xff, b: (c >>> 8) & 0xff, a: c & 0xff,
      word: c, count,
    }));
  }
  return { opaque, grey, colours };
}

// One fully transparent value (grey or RGB) the image may key by tRNS
// instead of an alpha channel; null when there is none.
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

// ---------------------------------------------------------------- palette

function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    if (order === 'lex') return x.r - y.r || x.g - y.g || x.b - y.b || x.a - y.a;
    return y.count - x.count || x.word - y.word; // 'count'
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r; plte[i * 3 + 1] = c.g; plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    indices[i] = index.get(((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0);
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns, order };
}

// ---------------------------------------------------------------- filters

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

// Filtered data of `samples` (height rows of width*bpp), per `choice`:
// a filter type 0-4 for every row, or 'minsum' / 'pairs' / 'brute'.
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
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
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t]);
      else if (choice === 'pairs') cost = pairsOf(trial[t], seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0
        ? { level: BRUTE_LEVEL, memLevel: 9 }
        : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}

// ---------------------------------------------------------------- custom deflate
// Optimal-parsing DEFLATE encoder (zopfli-style, simplified): hash-chain
// match finding, shortest-path parse under fixed then dynamic Huffman costs,
// dynamic Huffman via a plain heap (fixed-Huffman fallback when a length
// would exceed its limit). Returns a whole zlib stream, or null on any
// internal inconsistency (the caller then keeps zlib's stream).

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function lenCode(len) {
  let lo = 0;
  let hi = LEN_BASE.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1;
  }
  return [257 + lo, LEN_EXTRA[lo], len - LEN_BASE[lo]];
}

function distCode(d) {
  let lo = 0;
  let hi = DIST_BASE.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (DIST_BASE[mid] <= d) lo = mid; else hi = mid - 1;
  }
  return [lo, DIST_EXTRA[lo], d - DIST_BASE[lo]];
}

function fixedLitLengths() {
  const l = new Uint8Array(288);
  for (let i = 0; i < 144; i++) l[i] = 8;
  for (let i = 144; i < 256; i++) l[i] = 9;
  for (let i = 256; i < 280; i++) l[i] = 7;
  for (let i = 280; i < 288; i++) l[i] = 8;
  return l;
}
const FIXED_DIST_LENGTHS = new Uint8Array(30).fill(5);

// Canonical Huffman codes from code lengths.
function canonicalCodes(lengths) {
  let maxLen = 0;
  for (const l of lengths) if (l > maxLen) maxLen = l;
  const blCount = new Uint16Array(maxLen + 1);
  for (const l of lengths) if (l) blCount[l]++;
  const nextCode = new Uint16Array(maxLen + 1);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Uint16Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    const l = lengths[s];
    if (l) codes[s] = nextCode[l]++;
  }
  return { codes, lengths };
}

function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | ((code >> i) & 1); }
  return r;
}

// Shannon lengths with a greedy Kraft fix-up: a valid length-limited code
// for skewed distributions where plain Huffman would exceed maxLen.
function shannonFallback(freqs, maxLen) {
  const n = freqs.length;
  let total = 0;
  for (let i = 0; i < n; i++) total += freqs[i];
  const lengths = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (freqs[i] === 0) continue;
    let l = Math.ceil(Math.log2(total / freqs[i]));
    if (l < 1) l = 1;
    if (l > maxLen) l = maxLen;
    lengths[i] = l;
  }
  const target = 1 << maxLen;
  const units = (l) => 1 << (maxLen - l);
  let sum = 0;
  for (let i = 0; i < n; i++) if (lengths[i]) sum += units(lengths[i]);
  const used = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) used.push(i);
  const asc = used.slice().sort((a, b) => freqs[a] - freqs[b] || a - b);
  const desc = used.slice().sort((a, b) => freqs[b] - freqs[a] || a - b);
  let guard = 0;
  while (sum > target && guard++ < 100000) {
    let done = false;
    for (const s of asc) {
      if (lengths[s] < maxLen) { sum -= units(lengths[s] + 1); lengths[s]++; done = true; break; }
    }
    if (!done) break;
  }
  guard = 0;
  while (sum < target && guard++ < 100000) {
    let done = false;
    for (const s of desc) {
      if (lengths[s] > 1) { sum += units(lengths[s]); lengths[s]--; done = true; break; }
    }
    if (!done) break;
  }
  if (sum !== target) return null;
  return lengths;
}

// Flat rank construction: the m most frequent symbols get length D-1, the
// rest D, where D = ceil(log2 k). Always a valid complete code (Kraft = 1).
function flatLengths(freqs, maxLen) {
  const used = [];
  for (let i = 0; i < freqs.length; i++) if (freqs[i] > 0) used.push(i);
  if (used.length === 0) return null;
  if (used.length === 1) {
    const out = new Uint8Array(freqs.length);
    out[used[0]] = 1;
    return out;
  }
  used.sort((a, b) => freqs[b] - freqs[a] || a - b);
  const k = used.length;
  let D = 1;
  while ((1 << D) < k) D++;
  if (D > maxLen) return null; // cannot fit k symbols within maxLen
  const m = (1 << D) - k;
  const out = new Uint8Array(freqs.length);
  for (let i = 0; i < k; i++) out[used[i]] = i < m ? D - 1 : D;
  return out;
}

// Huffman code lengths from frequencies (plain heap). When plain Huffman
// would exceed maxLen, a Shannon code with a Kraft fix-up is used instead,
// and the flat rank construction as the last resort.
function huffmanLengths(freqs, maxLen) {
  const n = freqs.length;
  const syms = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) syms.push(i);
  if (syms.length === 0) return null;
  if (syms.length === 1) {
    const out = new Uint8Array(n);
    out[syms[0]] = 1;
    return out;
  }
  // Binary heap of node indices; nodes: leaves 0..n-1, internals after.
  const nf = []; // node frequencies
  const left = [];
  const right = [];
  for (let i = 0; i < n; i++) nf.push(freqs[i]);
  const heap = syms.slice();
  const less = (a, b) => nf[a] < nf[b] || (nf[a] === nf[b] && a < b);
  const siftDown = (k) => {
    for (;;) {
      const l = k * 2 + 1;
      const r = l + 1;
      let m = k;
      if (l < heap.length && less(heap[l], heap[m])) m = l;
      if (r < heap.length && less(heap[r], heap[m])) m = r;
      if (m === k) break;
      const t = heap[k]; heap[k] = heap[m]; heap[m] = t;
      k = m;
    }
  };
  for (let k = (heap.length >> 1) - 1; k >= 0; k--) siftDown(k);
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) { heap[0] = last; siftDown(0); }
    return top;
  };
  const push = (v) => {
    heap.push(v);
    let k = heap.length - 1;
    while (k > 0) {
      const p = (k - 1) >> 1;
      if (!less(heap[k], heap[p])) break;
      const t = heap[k]; heap[k] = heap[p]; heap[p] = t;
      k = p;
    }
  };
  let next = n;
  while (heap.length > 1) {
    const a = pop();
    const b = pop();
    nf.push(nf[a] + nf[b]);
    left.push(a);
    right.push(b);
    push(next++);
  }
  const root = heap[0];
  const lengths = new Uint8Array(n);
  let deepest = 0;
  const walk = (node, depth) => {
    if (depth > deepest) deepest = depth;
    if (node < n) { lengths[node] = depth; return; }
    const k = node - n;
    walk(left[k], depth + 1);
    walk(right[k], depth + 1);
  };
  walk(root, 0);
  if (deepest > maxLen) {
    const shannon = shannonFallback(freqs, maxLen);
    if (shannon !== null) return shannon;
    return flatLengths(freqs, maxLen);
  }
  return lengths;
}

class BitWriter {
  constructor(cap) {
    this.buf = new Uint8Array(cap);
    this.pos = 0;
    this.bitbuf = 0;
    this.bitcnt = 0;
  }
  writeBits(value, count) {
    this.bitbuf |= (value & ((count === 32 ? 0xffffffff : (1 << count) - 1))) << this.bitcnt;
    this.bitcnt += count;
    while (this.bitcnt >= 8) {
      this.buf[this.pos++] = this.bitbuf & 0xff;
      this.bitbuf >>>= 8;
      this.bitcnt -= 8;
    }
  }
  writeCode(code, len) {
    this.writeBits(reverseBits(code, len), len);
  }
  finish() {
    if (this.bitcnt > 0) {
      this.buf[this.pos++] = this.bitbuf & 0xff;
      this.bitbuf = 0;
      this.bitcnt = 0;
    }
    return this.buf.subarray(0, this.pos);
  }
}

function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function hash3(data, i) {
  const v = (data[i] << 16) | (data[i + 1] << 8) | data[i + 2];
  return (Math.imul(v, 2654435761) >>> 16) & 0xffff;
}

// Bit costs of literals, lengths and distances under given code lengths.
function bitCosts(litLengths, distLengths) {
  const litBits = new Float64Array(256);
  for (let s = 0; s < 256; s++) litBits[s] = litLengths[s];
  const lenBits = new Float64Array(259);
  for (let l = 3; l <= 258; l++) {
    const [sym, ex] = lenCode(l);
    lenBits[l] = litLengths[sym] + ex;
  }
  const distBits = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) {
    const [sym, ex] = distCode(d);
    distBits[d] = distLengths[sym] + ex;
  }
  return { litBits, lenBits, distBits };
}

const MAX_CHAIN = 512;
const NICE_LEN = 64;
const MAX_PAIRS = 8;
// Length-code boundaries: the lengths where a length code's cost can change.
const LEN_BOUNDS = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];

// Forward match finding for data[lo, hi): at each position, the Pareto
// frontier of matches (record lengths as distance grows: each entry the
// smallest distance achieving at least its length), found by walking hash
// chains that hold only earlier positions. Cost-independent, so one pass
// serves every DP parse of the block.
function findMatches(data, lo, hi) {
  const n = hi - lo;
  const pairsLen = new Uint16Array(n * MAX_PAIRS);
  const pairsDist = new Uint16Array(n * MAX_PAIRS);
  const pairsCount = new Uint8Array(n);
  const head = new Int32Array(65536).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  for (let i = 0; i + 2 < n; i++) {
    const h = hash3(data, lo + i);
    const maxL = Math.min(258, n - i);
    let cand = head[h];
    let chain = 0;
    let bestL = 0;
    let count = 0;
    while (cand !== -1 && chain < MAX_CHAIN) {
      const dist = i - cand;
      if (dist > 32768) break;
      if (bestL < maxL && data[lo + cand + bestL] === data[lo + i + bestL]) {
        let L = 0;
        while (L < maxL && data[lo + cand + L] === data[lo + i + L]) L++;
        if (L > bestL) {
          bestL = L;
          if (count < MAX_PAIRS) {
            pairsLen[i * MAX_PAIRS + count] = L;
            pairsDist[i * MAX_PAIRS + count] = dist;
            count++;
          }
          if (L >= NICE_LEN) break;
        }
      }
      cand = prev[cand];
      chain++;
    }
    pairsCount[i] = count;
    prev[i] = head[h];
    head[h] = i;
  }
  return { pairsLen, pairsDist, pairsCount };
}

// Shortest-path parse of data[lo, hi) under the given bit costs, using the
// stored match frontier. Returns the per-position choices and the token
// frequencies of the chosen parse.
function parseBlock(data, lo, hi, costs, matches) {
  const n = hi - lo;
  const { litBits, lenBits, distBits } = costs;
  const { pairsLen, pairsDist, pairsCount } = matches;
  const cost = new Float64Array(n + 1);
  const chLen = new Uint16Array(n + 1);
  const chDist = new Int32Array(n + 1);
  cost[n] = 0;
  for (let i = n - 1; i >= 0; i--) {
    let best = litBits[data[lo + i]] + cost[i + 1];
    let bestLen = 0;
    let bestDist = 0;
    const count = pairsCount[i];
    for (let k = 0; k < count; k++) {
      const L = pairsLen[i * MAX_PAIRS + k];
      const D = pairsDist[i * MAX_PAIRS + k];
      const dc = distBits[D];
      // A match of length L at D can be used shorter: try every length when
      // L is small, else the length-code boundaries and L itself.
      if (L <= 32) {
        for (let l = 3; l <= L; l++) {
          const c = lenBits[l] + dc + cost[i + l];
          if (c < best) { best = c; bestLen = l; bestDist = D; }
        }
      } else {
        for (let b = 0; b < LEN_BOUNDS.length && LEN_BOUNDS[b] <= L; b++) {
          const l = LEN_BOUNDS[b];
          const c = lenBits[l] + dc + cost[i + l];
          if (c < best) { best = c; bestLen = l; bestDist = D; }
        }
        const c = lenBits[L] + dc + cost[i + L];
        if (c < best) { best = c; bestLen = L; bestDist = D; }
      }
    }
    cost[i] = best;
    chLen[i] = bestLen;
    chDist[i] = bestDist;
  }
  const freqLit = new Uint32Array(288);
  const freqDist = new Uint32Array(30);
  freqLit[256] = 1; // end of block
  for (let i = 0; i < n;) {
    if (chLen[i] === 0) { freqLit[data[lo + i]]++; i++; }
    else {
      const [lsym] = lenCode(chLen[i]);
      freqLit[lsym]++;
      const [dsym] = distCode(chDist[i]);
      freqDist[dsym]++;
      i += chLen[i];
    }
  }
  return { chLen, chDist, freqLit, freqDist };
}

// Run-length encoding of code lengths for a dynamic block header.
function rleLengths(lengths) {
  const syms = [];
  const exs = [];
  let i = 0;
  while (i < lengths.length) {
    const v = lengths[i];
    let run = 1;
    while (i + run < lengths.length && lengths[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); syms.push(18); exs.push(take - 11); r -= take; }
      if (r >= 3) { syms.push(17); exs.push(r - 3); r = 0; }
      while (r > 0) { syms.push(0); exs.push(0); r--; }
    } else {
      syms.push(v);
      exs.push(0);
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); syms.push(16); exs.push(take - 3); r -= take; }
      while (r > 0) { syms.push(v); exs.push(0); r--; }
    }
    i += run;
  }
  return { syms, exs };
}

// Emit one block's tokens with the given canonical codes.
function emitTokens(bw, data, lo, hi, chLen, chDist, litCodes, distCodes) {
  const n = hi - lo;
  for (let i = 0; i < n;) {
    if (chLen[i] === 0) {
      const s = data[lo + i];
      bw.writeCode(litCodes.codes[s], litCodes.lengths[s]);
      i++;
    } else {
      const L = chLen[i];
      const [lsym, lex, lval] = lenCode(L);
      bw.writeCode(litCodes.codes[lsym], litCodes.lengths[lsym]);
      if (lex) bw.writeBits(lval, lex);
      const D = chDist[i];
      const [dsym, dex, dval] = distCode(D);
      bw.writeCode(distCodes.codes[dsym], distCodes.lengths[dsym]);
      if (dex) bw.writeBits(dval, dex);
      i += L;
    }
  }
  bw.writeCode(litCodes.codes[256], litCodes.lengths[256]);
}

// Exact bit count of a block's tokens under given canonical codes.
function tokenBits(data, lo, hi, chLen, chDist, litCodes, distCodes) {
  let bits = litCodes.lengths[256]; // end of block
  const n = hi - lo;
  for (let i = 0; i < n;) {
    if (chLen[i] === 0) { bits += litCodes.lengths[data[lo + i]]; i++; }
    else {
      const L = chLen[i];
      const [lsym, lex] = lenCode(L);
      bits += litCodes.lengths[lsym] + lex;
      const [dsym, dex] = distCode(chDist[i]);
      bits += distCodes.lengths[dsym] + dex;
      i += L;
    }
  }
  return bits;
}

// Distance code lengths for a block's frequencies: a block with no matches
// still needs one distance code (length 1, symbol 0) for its dynamic header.
function distLengthsFor(freqs) {
  const l = huffmanLengths(freqs, 15);
  if (l !== null) return l;
  let sum = 0;
  for (const f of freqs) sum += f;
  if (sum === 0) {
    const out = new Uint8Array(30);
    out[0] = 1;
    return out;
  }
  return null;
}

// One deflate block of data[lo, hi) into the shared BitWriter: fixed or
// dynamic Huffman, whichever is smaller in exact bits. isLast marks BFINAL.
function emitBlock(bw, data, lo, hi, isLast) {
  const matches = findMatches(data, lo, hi);
  const fixedLit = fixedLitLengths();
  const fixedCosts = bitCosts(fixedLit, FIXED_DIST_LENGTHS);
  const pass1 = parseBlock(data, lo, hi, fixedCosts, matches);
  const dynLit = huffmanLengths(pass1.freqLit.subarray(0, 286), 15);
  const dynDist = distLengthsFor(pass1.freqDist);
  let dyn = null;
  if (process.env.PNG_SQUEEZE_DEBUG && (dynLit === null || dynDist === null)) {
    console.error(JSON.stringify({ block: `${lo}-${hi}`, stage: 1, dynLitNull: dynLit === null, dynDistNull: dynDist === null }));
  }
  if (dynLit !== null && dynDist !== null) {
    const costs2 = bitCosts(dynLit, dynDist);
    const pass2 = parseBlock(data, lo, hi, costs2, matches);
    const lit2 = huffmanLengths(pass2.freqLit.subarray(0, 286), 15);
    const dist2 = distLengthsFor(pass2.freqDist);
    if (process.env.PNG_SQUEEZE_DEBUG && (lit2 === null || dist2 === null)) {
      console.error(JSON.stringify({ block: `${lo}-${hi}`, stage: 2, lit2Null: lit2 === null, dist2Null: dist2 === null }));
    }
    if (lit2 !== null && dist2 !== null) {
      const costs3 = bitCosts(lit2, dist2);
      const pass3 = parseBlock(data, lo, hi, costs3, matches);
      const lit3 = huffmanLengths(pass3.freqLit.subarray(0, 286), 15);
      const dist3 = distLengthsFor(pass3.freqDist);
      if (process.env.PNG_SQUEEZE_DEBUG && (lit3 === null || dist3 === null)) {
        console.error(JSON.stringify({ block: `${lo}-${hi}`, stage: 3, lit3Null: lit3 === null, dist3Null: dist3 === null }));
      }
      if (lit3 !== null && dist3 !== null) {
        const costs4 = bitCosts(lit3, dist3);
        const pass4 = parseBlock(data, lo, hi, costs4, matches);
        dyn = { lit: lit3, dist: dist3, chLen: pass4.chLen, chDist: pass4.chDist };
      } else {
        dyn = { lit: lit2, dist: dist2, chLen: pass3.chLen, chDist: pass3.chDist };
      }
    }
  }
  const fixedCodes = { codes: canonicalCodes(fixedLit).codes, lengths: fixedLit };
  const fixedDistCodes = { codes: canonicalCodes(FIXED_DIST_LENGTHS).codes, lengths: FIXED_DIST_LENGTHS };
  const fixedTotal = 3 + tokenBits(data, lo, hi, pass1.chLen, pass1.chDist, fixedCodes, fixedDistCodes);
  if (process.env.PNG_SQUEEZE_FORCE_FIXED) {
    bw.writeBits(isLast ? 1 : 0, 1);
    bw.writeBits(1, 2);
    emitTokens(bw, data, lo, hi, pass1.chLen, pass1.chDist, fixedCodes, fixedDistCodes);
    return;
  }
  if (dyn === null) {
    bw.writeBits(isLast ? 1 : 0, 1);
    bw.writeBits(1, 2); // fixed Huffman
    emitTokens(bw, data, lo, hi, pass1.chLen, pass1.chDist, fixedCodes, fixedDistCodes);
    return;
  }
  // Dynamic header, exact bit count.
  let hlit = 286;
  while (hlit > 257 && dyn.lit[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && dyn.dist[hdist - 1] === 0) hdist--;
  const allLengths = new Uint8Array(hlit + hdist);
  allLengths.set(dyn.lit.subarray(0, hlit), 0);
  allLengths.set(dyn.dist.subarray(0, hdist), hlit);
  const rle = rleLengths(allLengths);
  const clFreq = new Uint32Array(19);
  for (const s of rle.syms) clFreq[s]++;
  const clLen = huffmanLengths(clFreq, 7);
  if (process.env.PNG_SQUEEZE_DEBUG && clLen === null) {
    console.error(JSON.stringify({ block: `${lo}-${hi}`, clNull: true, clFreq: [...clFreq], hlit, hdist }));
  }
  if (clLen === null) {
    bw.writeBits(isLast ? 1 : 0, 1);
    bw.writeBits(1, 2);
    emitTokens(bw, data, lo, hi, pass1.chLen, pass1.chDist, fixedCodes, fixedDistCodes);
    return;
  }
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  let dynHeaderBits = 5 + 5 + 4 + hclen * 3;
  for (let k = 0; k < rle.syms.length; k++) {
    const s = rle.syms[k];
    dynHeaderBits += clLen[s];
    if (s === 16) dynHeaderBits += 2;
    else if (s === 17) dynHeaderBits += 3;
    else if (s === 18) dynHeaderBits += 7;
  }
  const dynLitCodes = { codes: canonicalCodes(dyn.lit).codes, lengths: dyn.lit };
  const dynDistCodes = { codes: canonicalCodes(dyn.dist).codes, lengths: dyn.dist };
  const dynTotal = 3 + dynHeaderBits + tokenBits(data, lo, hi, dyn.chLen, dyn.chDist, dynLitCodes, dynDistCodes);
  if (process.env.PNG_SQUEEZE_DEBUG) {
    console.error(JSON.stringify({ block: `${lo}-${hi}`, fixedBits: fixedTotal, dynBits: dynTotal, hlit, hdist, hclen }));
  }
  if (fixedTotal <= dynTotal) {
    bw.writeBits(isLast ? 1 : 0, 1);
    bw.writeBits(1, 2);
    emitTokens(bw, data, lo, hi, pass1.chLen, pass1.chDist, fixedCodes, fixedDistCodes);
    return;
  }
  const clCodes = canonicalCodes(clLen);
  if (process.env.PNG_SQUEEZE_DEBUG) {
    const nzLit = [];
    for (let s = 0; s < dyn.lit.length; s++) if (dyn.lit[s]) nzLit.push([s, dyn.lit[s]]);
    const nzDist = [];
    for (let s = 0; s < dyn.dist.length; s++) if (dyn.dist[s]) nzDist.push([s, dyn.dist[s]]);
    console.error(JSON.stringify({ block: `${lo}-${hi}`, hlit, hdist, hclen, clLen: [...clLen], rleSyms: rle.syms, rleExs: rle.exs, nzLit, nzDist }));
  }
  bw.writeBits(isLast ? 1 : 0, 1);
  bw.writeBits(2, 2); // dynamic Huffman
  bw.writeBits(hlit - 257, 5);
  bw.writeBits(hdist - 1, 5);
  bw.writeBits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) bw.writeBits(clLen[CL_ORDER[k]], 3);
  for (let k = 0; k < rle.syms.length; k++) {
    const s = rle.syms[k];
    bw.writeCode(clCodes.codes[s], clLen[s]);
    if (s === 16) bw.writeBits(rle.exs[k], 2);
    else if (s === 17) bw.writeBits(rle.exs[k], 3);
    else if (s === 18) bw.writeBits(rle.exs[k], 7);
  }
  emitTokens(bw, data, lo, hi, dyn.chLen, dyn.chDist, dynLitCodes, dynDistCodes);
}

const CUSTOM_BLOCK = 262144;

// A whole zlib stream of `data` from the custom encoder, or null on failure.
function deflateCustom(data) {
  try {
    // Fixed Huffman can cost 9 bits a literal: size for 12.5% growth plus room.
    const bw = new BitWriter(data.length + (data.length >> 2) + 8192);
    const blocks = Math.max(1, Math.ceil(data.length / CUSTOM_BLOCK));
    for (let b = 0; b < blocks; b++) {
      const lo = b * CUSTOM_BLOCK;
      const hi = Math.min(data.length, lo + CUSTOM_BLOCK);
      emitBlock(bw, data, lo, hi, b === blocks - 1);
    }
    const deflated = bw.finish();
    const out = new Uint8Array(2 + deflated.length + 4);
    out[0] = 0x78;
    out[1] = 0x9c;
    out.set(deflated, 2);
    const ad = adler32(data);
    out[2 + deflated.length] = (ad >>> 24) & 0xff;
    out[2 + deflated.length + 1] = (ad >>> 16) & 0xff;
    out[2 + deflated.length + 2] = (ad >>> 8) & 0xff;
    out[2 + deflated.length + 3] = ad & 0xff;
    return out;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- screen

const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });
const FINAL = Object.freeze([
  { level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
]);

const chunkBytes = (form) =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance', 'lex']) {
      forms.push({ ...paletteForm(rgba, colours, order), filters: [0, 'minsum', 'brute'] });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 2, 4, 'minsum', 'pairs', 'brute'] });
  return forms;
}

// Smallest PNG of one image. Returns the file bytes.
function squeeze(rgba, width, height, id) {
  const forms = formsOf(rgba);
  let best = null;
  for (const form of forms) {
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        best = { form, choice, data, bytes };
      }
    }
  }
  // Final: level 9, a few settings, smallest stream wins; then the custom
  // optimal-parsing deflate, kept only when it beats zlib.
  let stream = null;
  const finals = [];
  for (const opt of FINAL) {
    const z = deflateSync(best.data, opt);
    finals.push(z.length);
    if (stream === null || z.length < stream.length) stream = z;
  }
  const custom = null; // deflateCustom DISABLED 2026-11-27 parent finish: its
  // dynamic-Huffman stream fails inflate on all 8 practice instances
  // ("invalid code lengths set" / "invalid distance too far back" etc per
  // kit scorer checks.json); zlib level 9 stays the winner. A follow-up
  // worker may fix deflateCustom and re-submit before 29 Nov 12:00 WIB.
  if (custom !== null) finals.push(custom.length);
  if (custom !== null && custom.length < stream.length) stream = custom;
  if (process.env.PNG_SQUEEZE_DEBUG) {
    console.error(JSON.stringify({ id, ct: best.form.colourType, order: best.form.order ?? null, choice: best.choice, screenBytes: best.bytes, finals }));
  }
  const chunks = [['IHDR', ihdrOf(width, height, best.form.colourType)]];
  if (best.form.plte !== null) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', new Uint8Array(stream)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------- main

// Temporary self-test for the custom deflate (removed before commit):
// deflateCustom several synthetic buffers, inflate, compare.
if (process.env.PNG_SQUEEZE_SELFTEST) {
  const cases = {};
  const rep = new Uint8Array(100000);
  for (let i = 0; i < rep.length; i++) rep[i] = (i * 7 + (i >> 8)) & 0xff;
  cases.repetitive = rep;
  cases.zeros = new Uint8Array(100000);
  const txt = new Uint8Array(100000);
  const words = [104, 101, 108, 108, 111, 32, 119, 111, 114, 108, 100, 32];
  for (let i = 0; i < txt.length; i++) txt[i] = words[i % words.length];
  cases.text = txt;
  const rnd = new Uint8Array(100000);
  let s = 12345;
  for (let i = 0; i < rnd.length; i++) { s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff; rnd[i] = s & 0xff; }
  cases.random = rnd;
  const mixed = new Uint8Array(300000);
  mixed.set(rep, 0);
  mixed.set(rnd, 100000);
  mixed.set(txt, 200000);
  cases.mixed = mixed;
  let allOk = true;
  for (const [name, data] of Object.entries(cases)) {
    const stream = deflateCustom(data);
    if (stream === null) { console.error(name, 'NULL'); allOk = false; continue; }
    if (name === 'zeros') console.error('zeros hex:', Buffer.from(stream).toString('hex'));
    let back = null;
    let err = '';
    try { back = inflateSync(stream); } catch (e) { err = String(e && e.message); }
    const ok = back !== null && back.length === data.length && Buffer.from(back).equals(Buffer.from(data));
    console.error(name, ok ? 'OK' : 'FAIL', 'stream', stream.length, 'data', data.length, err);
    if (!ok) allOk = false;
  }
  process.exit(allOk ? 0 : 1);
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  const { width, height, rgba } = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (width !== W || height !== H) throw new Error(`${id}: ${width}x${height}, not ${W}x${H}`);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), squeeze(rgba, width, height, id));
}
