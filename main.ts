// PNG squeezer for make.fun png-squeeze-01: re-encodes each 1280x720 RGBA screenshot losslessly
// in as few bytes as it can. For every image it builds the lossless forms the contest decoder reads
// (palette by count / by luminance, grey, grey+alpha, RGB, RGBA, tRNS-keyed grey/RGB), filters each
// form's rows several ways (fixed filters, minimum-sum, fewest-pairs, and a per-row brute force that
// trial-deflates every filter after the bytes written before it), screens the combinations with zlib,
// then writes the winner with the smallest of several level-9 deflate settings. Deterministic: every
// choice is by byte count with fixed tie-breaks; nothing reads the clock or the environment.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

const IN_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------- PNG writing ----------

const CRC_TABLE = (() => {
const t = new Int32Array(256);
for (let n = 0; n < 256; n++) {
let c = n;
for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
t[n] = c;
}
return t;
})();

function crc32(bytes, start, end) {
let c = -1;
for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
return (c ^ -1) >>> 0;
}

const PNG_SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

function assemblePng(chunks) {
let size = PNG_SIG.length;
for (const [, data] of chunks) size += 12 + data.length;
const out = new Uint8Array(size);
const view = new DataView(out.buffer);
out.set(PNG_SIG, 0);
let at = PNG_SIG.length;
for (const [type, data] of chunks) {
view.setUint32(at, data.length);
for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
out.set(data, at + 8);
view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
at += 12 + data.length;
}
return out;
}

function ihdrData(width, height, colourType) {
const d = new Uint8Array(13);
const v = new DataView(d.buffer);
v.setUint32(0, width);
v.setUint32(4, height);
d[8] = 8;
d[9] = colourType;
return d;
}

function pngFromForm(width, height, form, idat) {
const chunks = [['IHDR', ihdrData(width, height, form.ct)]];
if (form.plte !== null) chunks.push(['PLTE', form.plte]);
if (form.trns !== null) chunks.push(['tRNS', form.trns]);
chunks.push(['IDAT', idat]);
chunks.push(['IEND', new Uint8Array(0)]);
return assemblePng(chunks);
}

function chunkOverhead(form) {
return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

// ---------- PNG reading (the subset the contest accepts, expanded to RGBA) ----------

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paethPredictor(a, b, c) {
const p = a + b - c;
const pa = Math.abs(p - a);
const pb = Math.abs(p - b);
const pc = Math.abs(p - c);
if (pa <= pb && pa <= pc) return a;
return pb <= pc ? b : c;
}

function decodeToRgba(bytes) {
if (bytes.length < 8 || PNG_SIG.some((b, i) => bytes[i] !== b)) throw new Error('not a PNG');
const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
let at = 8;
let width = 0;
let height = 0;
let ct = -1;
let palette = null;
let trns = null;
const idatParts = [];
while (at + 12 <= bytes.length) {
const len = view.getUint32(at);
const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
const data = bytes.subarray(at + 8, at + 8 + len);
at += 12 + len;
if (type === 'IHDR') {
const dv = new DataView(data.buffer, data.byteOffset, 13);
width = dv.getUint32(0);
height = dv.getUint32(4);
ct = data[9];
if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported IHDR');
} else if (type === 'PLTE') palette = data;
else if (type === 'tRNS') trns = data;
else if (type === 'IDAT') idatParts.push(data);
else if (type === 'IEND') break;
}
const bpp = CHANNELS[ct];
const stride = width * bpp;
const raw = inflateSync(idatParts.length === 1 ? idatParts[0] : Buffer.concat(idatParts));
if (raw.length !== height * (stride + 1)) throw new Error('inflated size mismatch');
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
} else if (ft === 4) {
for (let i = 0; i < stride; i++) {
const a = i >= bpp ? samples[o + i - bpp] : 0;
const b = y > 0 ? samples[p + i] : 0;
const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
samples[o + i] = raw[src + i] + paethPredictor(a, b, c);
}
} else throw new Error('bad filter type');
}
const n = width * height;
const rgba = new Uint8Array(n * 4);
if (ct === 6) rgba.set(samples);
else if (ct === 2) {
const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
rgba[d] = samples[s];
rgba[d + 1] = samples[s + 1];
rgba[d + 2] = samples[s + 2];
rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
}
} else if (ct === 0) {
const key = trns === null ? -1 : trns[1];
for (let i = 0, d = 0; i < n; i++, d += 4) {
const g = samples[i];
rgba[d] = g;
rgba[d + 1] = g;
rgba[d + 2] = g;
rgba[d + 3] = g === key ? 0 : 255;
}
} else if (ct === 4) {
for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
rgba[d] = samples[s];
rgba[d + 1] = samples[s];
rgba[d + 2] = samples[s];
rgba[d + 3] = samples[s + 1];
}
} else if (ct === 3) {
const entries = palette.length / 3;
for (let i = 0, d = 0; i < n; i++, d += 4) {
const e = samples[i];
rgba[d] = palette[e * 3];
rgba[d + 1] = palette[e * 3 + 1];
rgba[d + 2] = palette[e * 3 + 2];
rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
}
} else throw new Error('unsupported colour type');
return { width, height, rgba };
}

// ---------- image analysis ----------

function pixelWords(rgba) {
const aligned = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
return new Uint32Array(aligned.buffer, aligned.byteOffset, aligned.length >>> 2);
}

function analyseImage(rgba) {
const n = rgba.length >>> 2;
const words = pixelWords(rgba);
let opaque = true;
let grey = true;
const counts = new Map();
let tooMany = false;
for (let i = 0, d = 0; i < n; i++, d += 4) {
if (rgba[d + 3] !== 255) opaque = false;
if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
if (!tooMany) {
const w = words[i];
const c = counts.get(w);
if (c === undefined) {
if (counts.size === 256) tooMany = true;
else counts.set(w, 1);
} else counts.set(w, c + 1);
}
}
let colours = null;
if (!tooMany) {
colours = [...counts.entries()].map(([w, count]) => {
const b = new Uint8Array(Uint32Array.of(w).buffer);
return { word: w, count, r: b[0], g: b[1], b: b[2], a: b[3] };
});
}
return { opaque, grey, colours };
}

// The single fully-transparent value usable as a tRNS key, or -1: every pixel opaque or exactly that
// value at alpha 0, and no opaque pixel carries the same value.
function findTransparentKey(rgba, grey) {
let key = -1;
for (let d = 0; d < rgba.length; d += 4) {
const a = rgba[d + 3];
if (a === 255) continue;
if (a !== 0) return -1;
const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
if (key === -1) key = v;
else if (key !== v) return -1;
}
if (key === -1) return -1;
for (let d = 0; d < rgba.length; d += 4) {
if (rgba[d + 3] !== 255) continue;
const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
if (v === key) return -1;
}
return key;
}

function channelSamples(rgba, ct) {
if (ct === 6) return rgba;
const n = rgba.length >>> 2;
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

function paletteForm(rgba, colours, order) {
const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
const entries = [...colours].sort((x, y) => {
const tx = x.a === 255 ? 1 : 0;
const ty = y.a === 255 ? 1 : 0;
if (tx !== ty) return tx - ty;
if (tx === 0 && x.a !== y.a) return x.a - y.a;
if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
return y.count - x.count || x.word - y.word;
});
const index = new Map(entries.map((c, i) => [c.word, i]));
const plte = new Uint8Array(entries.length * 3);
let transparentCount = 0;
entries.forEach((c, i) => {
plte[i * 3] = c.r;
plte[i * 3 + 1] = c.g;
plte[i * 3 + 2] = c.b;
if (c.a !== 255) transparentCount = i + 1;
});
const trns = transparentCount === 0 ? null : Uint8Array.from(entries.slice(0, transparentCount), (c) => c.a);
const words = pixelWords(rgba);
const indices = new Uint8Array(words.length);
for (let i = 0; i < words.length; i++) indices[i] = index.get(words[i]);
return { ct: 3, bpp: 1, samples: indices, plte, trns };
}

function buildForms(rgba) {
const { opaque, grey, colours } = analyseImage(rgba);
const forms = [];
if (colours !== null) {
forms.push({ ...paletteForm(rgba, colours, 'count'), cheap: [0, 'minsum'], bruteOk: true });
forms.push({ ...paletteForm(rgba, colours, 'luminance'), cheap: [0, 'minsum', 'pairs'], bruteOk: true });
if (!grey) return forms;
}
const key = opaque ? -1 : findTransparentKey(rgba, grey);
let ct;
let trns = null;
if (grey) {
ct = opaque || key !== -1 ? 0 : 4;
if (key !== -1) trns = Uint8Array.of(0, key);
} else {
ct = opaque || key !== -1 ? 2 : 6;
if (key !== -1) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
}
const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
forms.push({ ct, bpp, samples: channelSamples(rgba, ct), plte: null, trns, cheap: [0, 1, 2, 4, 'minsum', 'pairs'], bruteOk: true });
return forms;
}

// ---------- filtering ----------

function filterOneRow(type, cur, prev, bpp, out) {
const n = cur.length;
if (type === 0) {
out.set(cur);
} else if (type === 1) {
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
out[i] = cur[i] - paethPredictor(a, b, c);
}
}
}

function signedByteSum(row) {
let s = 0;
for (let i = 0; i < row.length; i++) {
const v = row[i];
s += v < 128 ? v : 256 - v;
}
return s;
}

const PAIR_SEEN = new Uint32Array(65536);
let pairStamp = 0;
function distinctPairs(row) {
pairStamp++;
let n = 0;
for (let i = 1; i < row.length; i++) {
const pair = (row[i - 1] << 8) | row[i];
if (PAIR_SEEN[pair] !== pairStamp) {
PAIR_SEEN[pair] = pairStamp;
n++;
}
}
return n;
}

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

function filteredData(samples, width, height, bpp, choice) {
const stride = width * bpp;
const raw = new Uint8Array(height * (stride + 1));
const trials = Array.from({ length: 5 }, (_, t) => {
const row = new Uint8Array(stride + 1);
row[0] = t;
return row;
});
for (let y = 0; y < height; y++) {
const cur = samples.subarray(y * stride, (y + 1) * stride);
const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
const at = y * (stride + 1);
if (typeof choice === 'number') {
raw[at] = choice;
filterOneRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
continue;
}
const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
let type = 0;
let best = Infinity;
for (let t = 0; t < 5; t++) {
filterOneRow(t, cur, prev, bpp, trials[t].subarray(1));
let cost;
if (choice === 'minsum') cost = signedByteSum(trials[t].subarray(1));
else if (choice === 'pairs') cost = distinctPairs(trials[t].subarray(1));
else cost = deflateSync(trials[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
if (cost < best) {
best = cost;
type = t;
}
}
raw.set(trials[type], at);
}
return raw;
}

// ---------- optimal-parse deflate (own implementation) ----------

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function tableIndex(base, value) {
let lo = 0;
let hi = base.length - 1;
while (lo < hi) {
const mid = (lo + hi + 1) >> 1;
if (base[mid] <= value) lo = mid;
else hi = mid - 1;
}
return lo;
}

const LEN_SYM = new Uint16Array(259);
const LEN_XBITS = new Uint8Array(259);
for (let len = 3; len <= 258; len++) {
const idx = tableIndex(LEN_BASE, len);
LEN_SYM[len] = 257 + idx;
LEN_XBITS[len] = LEN_EXTRA[idx];
}
// Largest length in each length-symbol bucket; the parse DP only needs these
// landing lengths (symbol cost is constant inside a bucket) plus the match end.
const LEN_STEPS = LEN_BASE.map((b, k) => b + (1 << LEN_EXTRA[k]) - 1);
LEN_STEPS[27] = 257; // 258 is its own symbol (285), bucket 27 ends at 257
const DIST_SYM = new Uint8Array(32769);
const DIST_XBITS = new Uint8Array(32769);
for (let d = 1; d <= 32768; d++) {
const idx = tableIndex(DIST_BASE, d);
DIST_SYM[d] = idx;
DIST_XBITS[d] = DIST_EXTRA[idx];
}

function adler32Of(bytes) {
let a = 1;
let b = 0;
for (let i = 0; i < bytes.length;) {
const end = Math.min(bytes.length, i + 5552);
for (; i < end; i++) {
a += bytes[i];
b += a;
}
a %= 65521;
b %= 65521;
}
return ((b << 16) | a) >>> 0;
}

// Length-limited Huffman code lengths by the package-merge algorithm.
function limitedLengths(freqs, maxLen) {
const n = freqs.length;
const lengths = new Uint8Array(n);
const syms = [];
for (let i = 0; i < n; i++) if (freqs[i] > 0) syms.push(i);
if (syms.length === 0) return lengths;
if (syms.length === 1) {
lengths[syms[0]] = 1;
return lengths;
}
syms.sort((x, y) => freqs[x] - freqs[y] || x - y);
const base = syms.map((s) => ({ w: freqs[s], items: [s] }));
let list = base;
for (let level = 1; level < maxLen; level++) {
const packaged = [];
for (let i = 0; i + 1 < list.length; i += 2) {
packaged.push({ w: list[i].w + list[i + 1].w, items: list[i].items.concat(list[i + 1].items) });
}
const merged = [];
let a = 0;
let b = 0;
while (a < packaged.length || b < base.length) {
if (b >= base.length || (a < packaged.length && packaged[a].w <= base[b].w)) merged.push(packaged[a++]);
else merged.push(base[b++]);
}
list = merged;
}
const take = 2 * syms.length - 2;
for (let i = 0; i < take && i < list.length; i++) {
for (const s of list[i].items) lengths[s]++;
}
return lengths;
}

function canonicalCodes(lengths) {
const blCount = new Uint32Array(16);
for (const l of lengths) if (l > 0) blCount[l]++;
const nextCode = new Uint32Array(16);
let code = 0;
for (let bits = 1; bits <= 15; bits++) {
code = (code + blCount[bits - 1]) << 1;
nextCode[bits] = code;
}
const codes = new Uint32Array(lengths.length);
for (let i = 0; i < lengths.length; i++) {
if (lengths[i] > 0) codes[i] = nextCode[lengths[i]]++;
}
return codes;
}

class BitWriter {
constructor() {
this.bytes = [];
this.acc = 0;
this.nbits = 0;
}
bits(value, count) {
this.acc |= value << this.nbits;
this.nbits += count;
while (this.nbits >= 8) {
this.bytes.push(this.acc & 0xff);
this.acc >>>= 8;
this.nbits -= 8;
}
}
code(codeValue, length) {
let rev = 0;
for (let i = 0; i < length; i++) rev = (rev << 1) | ((codeValue >>> i) & 1);
this.bits(rev, length);
}
finish() {
if (this.nbits > 0) {
this.bytes.push(this.acc & 0xff);
this.acc = 0;
this.nbits = 0;
}
return Uint8Array.from(this.bytes);
}
}

// Longest LZ77 match (length, distance) at every position, by hash chains over 3-byte sequences.
function findMatches(data) {
const n = data.length;
const matchLen = new Uint16Array(n);
const matchDist = new Uint16Array(n);
const HEAD_SIZE = 1 << 15;
const head = new Int32Array(HEAD_SIZE).fill(-1);
const prev = new Int32Array(n).fill(-1);
const MAX_CHAIN = 64;
for (let i = 0; i + 2 < n; i++) {
const h = ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & (HEAD_SIZE - 1);
let cand = head[h];
let bestLen = 0;
let bestDist = 0;
let chain = 0;
const maxLen = Math.min(258, n - i);
while (cand >= 0 && chain < MAX_CHAIN) {
const dist = i - cand;
if (dist > 32768) break;
if (bestLen === 0 || data[cand + bestLen] === data[i + bestLen]) {
let len = 0;
while (len < maxLen && data[cand + len] === data[i + len]) len++;
if (len > bestLen && len >= 3) {
bestLen = len;
bestDist = dist;
if (len >= maxLen) break;
}
}
cand = prev[cand];
chain++;
}
if (bestLen >= 3) {
matchLen[i] = bestLen;
matchDist[i] = bestDist;
}
prev[i] = head[h];
head[h] = i;
}
return { matchLen, matchDist };
}

// Shortest-path parse of data[start, end) under the given per-symbol bit costs.
function parseTokens(data, start, end, matchLen, matchDist, litCost, distCost) {
const n = end - start;
const cost = new Float64Array(n + 1).fill(Infinity);
const fromPos = new Int32Array(n + 1).fill(-1);
const tokLen = new Uint16Array(n + 1);
const tokDist = new Uint16Array(n + 1);
const lenCost = new Float64Array(259);
for (let L = 3; L <= 258; L++) lenCost[L] = litCost[LEN_SYM[L]] + LEN_XBITS[L];
cost[0] = 0;
for (let j = 0; j < n; j++) {
const cj = cost[j];
if (cj === Infinity) continue;
const i = start + j;
const lc = cj + litCost[data[i]];
if (lc < cost[j + 1]) {
cost[j + 1] = lc;
fromPos[j + 1] = j;
tokLen[j + 1] = 0;
}
const m = matchLen[i];
if (m >= 3 && n - j >= 3) {
const maxL = Math.min(m, n - j);
const dc = distCost[DIST_SYM[matchDist[i]]] + DIST_XBITS[matchDist[i]];
let lastL = 0;
for (let s = 0; s < LEN_STEPS.length; s++) {
const L = LEN_STEPS[s];
if (L > maxL) break;
lastL = L;
const c = cj + lenCost[L] + dc;
if (c < cost[j + L]) {
cost[j + L] = c;
fromPos[j + L] = j;
tokLen[j + L] = L;
tokDist[j + L] = matchDist[i];
}
}
if (lastL < maxL) {
const c = cj + lenCost[maxL] + dc;
if (c < cost[j + maxL]) {
cost[j + maxL] = c;
fromPos[j + maxL] = j;
tokLen[j + maxL] = maxL;
tokDist[j + maxL] = matchDist[i];
}
}
}
}
const tokens = [];
let j = n;
while (j > 0) {
const from = fromPos[j];
if (tokLen[j] === 0) tokens.push({ lit: data[start + from] });
else tokens.push({ len: tokLen[j], dist: tokDist[j] });
j = from;
}
tokens.reverse();
return tokens;
}

function tokenFreqs(tokens) {
const litFreq = new Uint32Array(288);
const distFreq = new Uint32Array(30);
for (const t of tokens) {
if (t.lit !== undefined) litFreq[t.lit]++;
else {
litFreq[LEN_SYM[t.len]]++;
distFreq[DIST_SYM[t.dist]]++;
}
}
litFreq[256]++;
return { litFreq, distFreq };
}

function rleLengths(seq) {
const out = [];
let i = 0;
while (i < seq.length) {
const v = seq[i];
let run = 1;
while (i + run < seq.length && seq[i + run] === v) run++;
if (v === 0) {
let left = run;
while (left >= 11) {
const take = Math.min(left, 138);
out.push({ sym: 18, extra: take - 11, xbits: 7 });
left -= take;
}
if (left >= 3) {
out.push({ sym: 17, extra: left - 3, xbits: 3 });
left = 0;
}
while (left > 0) {
out.push({ sym: 0, extra: 0, xbits: 0 });
left--;
}
} else {
out.push({ sym: v, extra: 0, xbits: 0 });
let left = run - 1;
while (left >= 3) {
const take = Math.min(left, 6);
out.push({ sym: 16, extra: take - 3, xbits: 2 });
left -= take;
}
while (left > 0) {
out.push({ sym: v, extra: 0, xbits: 0 });
left--;
}
}
i += run;
}
return out;
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function emitBlock(writer, tokens, litLengths, distLengths, isFinal) {
const litCodes = canonicalCodes(litLengths);
const distCodes = canonicalCodes(distLengths);
writer.bits(isFinal ? 1 : 0, 1);
writer.bits(2, 2);
let hlit = 288;
while (hlit > 257 && litLengths[hlit - 1] === 0) hlit--;
let hdist = 30;
while (hdist > 1 && distLengths[hdist - 1] === 0) hdist--;
writer.bits(hlit - 257, 5);
writer.bits(hdist - 1, 5);
const seq = [];
for (let i = 0; i < hlit; i++) seq.push(litLengths[i]);
for (let i = 0; i < hdist; i++) seq.push(distLengths[i]);
const rle = rleLengths(seq);
const clFreq = new Uint32Array(19);
for (const r of rle) clFreq[r.sym]++;
let distinct = 0;
for (const f of clFreq) if (f > 0) distinct++;
if (distinct < 2) clFreq[clFreq[18] > 0 ? 17 : 18]++;
const clLengths = limitedLengths(clFreq, 7);
let hclen = 19;
while (hclen > 4 && clLengths[CL_ORDER[hclen - 1]] === 0) hclen--;
writer.bits(hclen - 4, 4);
for (let i = 0; i < hclen; i++) writer.bits(clLengths[CL_ORDER[i]], 3);
const clCodes = canonicalCodes(clLengths);
for (const r of rle) {
writer.code(clCodes[r.sym], clLengths[r.sym]);
if (r.xbits > 0) writer.bits(r.extra, r.xbits);
}
for (const t of tokens) {
if (t.lit !== undefined) {
writer.code(litCodes[t.lit], litLengths[t.lit]);
} else {
const ls = LEN_SYM[t.len];
writer.code(litCodes[ls], litLengths[ls]);
if (LEN_XBITS[t.len] > 0) writer.bits(t.len - LEN_BASE[ls - 257], LEN_XBITS[t.len]);
const ds = DIST_SYM[t.dist];
writer.code(distCodes[ds], distLengths[ds]);
if (DIST_XBITS[t.dist] > 0) writer.bits(t.dist - DIST_BASE[ds], DIST_XBITS[t.dist]);
}
}
writer.code(litCodes[256], litLengths[256]);
}

// A zlib stream of `data` by optimal parsing: fixed-size blocks, each parsed by shortest path under
// iterated Huffman costs (seeded from the fixed tables), then written with dynamic Huffman headers.
function deflateOptimal(data) {
if (data.length === 0) {
// one empty final stored block + adler of empty input
return new Uint8Array([0x78, 0x9c, 0x01, 0x00, 0x00, 0xff, 0xff, 0x00, 0x00, 0x00, 0x01]);
}
const { matchLen, matchDist } = findMatches(data);
const writer = new BitWriter();
writer.bytes.push(0x78, 0x9c);
const BLOCK = 200000;
const iterations = 2;
for (let start = 0; start < data.length; start += BLOCK) {
const end = Math.min(data.length, start + BLOCK);
const isFinal = end === data.length;
let litCost = new Float64Array(288);
for (let s = 0; s < 288; s++) litCost[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
let distCost = new Float64Array(30).fill(5);
let tokens = null;
let litLengths = null;
let distLengths = null;
for (let iter = 0; iter < iterations; iter++) {
tokens = parseTokens(data, start, end, matchLen, matchDist, litCost, distCost);
const { litFreq, distFreq } = tokenFreqs(tokens);
litLengths = limitedLengths(litFreq, 15);
distLengths = limitedLengths(distFreq, 15);
let anyDist = false;
for (const f of distFreq) if (f > 0) anyDist = true;
if (!anyDist) {
distLengths = new Uint8Array(30);
distLengths[0] = 1;
}
litCost = new Float64Array(288);
for (let s = 0; s < 288; s++) litCost[s] = litLengths[s] === 0 ? 32 : litLengths[s];
distCost = new Float64Array(30);
for (let s = 0; s < 30; s++) distCost[s] = distLengths[s] === 0 ? 32 : distLengths[s];
}
emitBlock(writer, tokens, litLengths, distLengths, isFinal);
}
const body = writer.finish();
const out = new Uint8Array(body.length + 4);
out.set(body, 0);
new DataView(out.buffer).setUint32(body.length, adler32Of(data));
return out;
}

// ---------- compression pipeline ----------

const SCREEN_OPTS = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
const FINAL_TRIALS = [
{ level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
{ level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
{ level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY },
];

function squeezeImage(rgba, width, height) {
const forms = buildForms(rgba);
const scored = [];
for (const form of forms) {
const overhead = chunkOverhead(form);
for (const choice of form.cheap) {
const data = filteredData(form.samples, width, height, form.bpp, choice);
const bytes = deflateSync(data, SCREEN_OPTS).length + overhead;
scored.push({ form, choice, data, bytes });
}
}
scored.sort((a, b) => a.bytes - b.bytes);
// Brute-force filters on the winning form, and on the runner-up form when it is close.
const bruteForms = [scored[0].form];
for (const s of scored) {
if (s.form !== bruteForms[0] && s.bytes <= scored[0].bytes * 1.05) {
bruteForms.push(s.form);
break;
}
}
for (const form of bruteForms) {
const data = filteredData(form.samples, width, height, form.bpp, 'brute');
const bytes = deflateSync(data, SCREEN_OPTS).length + chunkOverhead(form);
scored.push({ form, choice: 'brute', data, bytes });
}
scored.sort((a, b) => a.bytes - b.bytes);
// Final deflate: several level-9 settings on the two best filtered streams.
let best = null;
for (const cand of scored.slice(0, 2)) {
for (const opts of FINAL_TRIALS) {
const z = deflateSync(cand.data, opts);
const total = z.length + chunkOverhead(cand.form) + 45;
if (best === null || total < best.total) best = { form: cand.form, idat: new Uint8Array(z.buffer, z.byteOffset, z.length), total };
}
}
// Optimal-parse deflate on the best filtered stream; kept only when it inflates back exactly and wins.
try {
const opt = deflateOptimal(scored[0].data);
const optTotal = opt.length + chunkOverhead(scored[0].form) + 45;
if (optTotal < best.total) {
const back = inflateSync(opt);
if (back.length === scored[0].data.length && samePixels(back, scored[0].data)) {
best = { form: scored[0].form, idat: opt, total: optTotal };
}
}
} catch {
// keep the zlib winner
}
return pngFromForm(width, height, best.form, best.idat);
}

function samePixels(a, b) {
if (a.length !== b.length) return false;
for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
return true;
}

function answerOne(inputBytes) {
const { width, height, rgba } = decodeToRgba(inputBytes);
const out = squeezeImage(rgba, width, height);
const back = decodeToRgba(out);
if (back.width !== width || back.height !== height || !samePixels(back.rgba, rgba)) {
throw new Error('round-trip mismatch');
}
return out;
}

for (const id of readdirSync(IN_DIR).sort()) {
const inputBytes = new Uint8Array(readFileSync(join(IN_DIR, id, 'image.png')));
let out;
try {
out = answerOne(inputBytes);
} catch {
out = inputBytes;
}
mkdirSync(join(OUT_DIR, id), { recursive: true });
writeFileSync(join(OUT_DIR, id, 'image.png'), out);
}
