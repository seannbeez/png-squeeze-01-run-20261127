// Candidate B-opt — png-squeeze-01: optimal-parse DEFLATE + palette adjacency.
// Optimized from Candidate B for the 60 s grader wall limit (B timed out at ~41 s CPU).
// Single file, Node built-ins only (node:fs, node:path, node:zlib for screening + input inflate).
// Pure JS in a .ts file (no TS-only syntax) so `node main.ts` runs directly.
// Deterministic: every budget is a fixed work count, never the clock; no Date/Math.random/
// env reads anywhere (only MAKEFUN_INPUT_DIR/MAKEFUN_OUTPUT_DIR locate files, as in the
// kit baseline). Two runs on the same input are byte-identical.
// Tuned constants (measured on the practice set, each change verified by full runs):
//   optimal-parse hash-chain cap 96; lazy-seed chain 64; 512 KiB row-aligned blocks;
//   row-repeat probes: 1 row back, skipped once the chain already found a >=240 match;
//   screen: zlib-6 for all candidates, zlib-9 only for the top 2 per form (+1% band);
//   filter heuristics minsum+pairs in one pass (the entropy-cost DP filter never won
//   on the practice set and is dropped); buffered bit writer; precomputed match-length
//   candidates per longest-match length.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------- CRC32 / Adler32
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
function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    // unrolled x4 (identical arithmetic, exact in doubles: a < 2^21, b < 2^33)
    let j = i;
    for (; j + 3 < end; j += 4) {
      a += bytes[j]; b += a;
      a += bytes[j + 1]; b += a;
      a += bytes[j + 2]; b += a;
      a += bytes[j + 3]; b += a;
    }
    for (; j < end; j++) { a += bytes[j]; b += a; }
    i = end;
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------- DEFLATE tables
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
// length -> (code, extraBits) for lengths 3..258
const LEN_CODE = new Int16Array(259);
const LEN_EBITS = new Int16Array(259);
for (let c = 0; c < 29; c++) {
  const span = c === 28 ? 1 : LEN_BASE[c + 1] - LEN_BASE[c];
  for (let k = 0; k < span; k++) { LEN_CODE[LEN_BASE[c] + k] = c; LEN_EBITS[LEN_BASE[c] + k] = LEN_EXTRA[c]; }
}
// CAND_LENS[m] = priced match lengths for a longest match of length m: the longest
// length of each length code (<= m), plus m itself. Precomputed once (fixed table).
const CAND_LENS = (() => {
  const out = new Array(259);
  for (let m = 3; m <= 258; m++) {
    const arr = [];
    for (let c = 0; c < 29; c++) {
      const last = c === 28 ? 258 : LEN_BASE[c + 1] - 1;
      if (last >= 3 && last <= m) arr.push(last);
    }
    if (arr[arr.length - 1] !== m) arr.push(m);
    out[m] = Int16Array.from(arr);
  }
  return out;
})();

// distance -> (code, extraBits) for distances 1..32768
const DIST_CODE = new Int16Array(32769);
const DIST_EBITS = new Int16Array(32769);
for (let c = 0; c < 30; c++) {
  const span = c === 29 ? 32768 - 24577 + 1 : DIST_BASE[c + 1] - DIST_BASE[c];
  for (let k = 0; k < span; k++) { DIST_CODE[DIST_BASE[c] + k] = c; DIST_EBITS[DIST_BASE[c] + k] = DIST_EXTRA[c]; }
}
const FIXED_LIT_LEN = new Uint8Array(288);
for (let i = 0; i < 288; i++) FIXED_LIT_LEN[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);

// ---------------------------------------------------------------- Bit writer (LSB-first)
class BitWriter {
  constructor(capacity) { this.buf = new Uint8Array(capacity); this.pos = 0; this.bitbuf = 0; this.bitcnt = 0; }
  write(val, n) {
    // bitbuf stays < 2^23 (val < 2^15, bitcnt < 8 on entry), exactly representable.
    this.bitbuf += val * (1 << this.bitcnt);
    this.bitcnt += n;
    while (this.bitcnt >= 8) { this.buf[this.pos++] = this.bitbuf & 0xff; this.bitbuf = Math.floor(this.bitbuf / 256); this.bitcnt -= 8; }
  }
  writeCode(code, len) { this.write(code, len); }
  alignByte() { if (this.bitcnt !== 0) { this.buf[this.pos++] = this.bitbuf & 0xff; this.bitbuf = 0; this.bitcnt = 0; } }
  bytes() { if (this.bitcnt !== 0) this.buf[this.pos] = this.bitbuf & 0xff; return this.buf.subarray(0, this.pos + (this.bitcnt ? 1 : 0)); }
  bitLength() { return this.pos * 8 + this.bitcnt; }
}

// ---------------------------------------------------------------- Huffman lengths from frequencies
// Heap-built tree + length limiting by frequency halving: if any depth exceeds maxLen,
// halve all frequencies (min 1) and rebuild. Terminates because all-ones frequencies
// give depth <= ceil(log2(nSyms)) <= 15, and the result is always a valid prefix code
// (Kraft sum exactly 1 for a full Huffman tree). Slightly suboptimal vs package-merge
// but simple and provably valid.
function huffmanLengths(freq, nSyms, maxLen) {
  const len = new Uint8Array(nSyms);
  let n = 0;
  for (let i = 0; i < nSyms; i++) if (freq[i] > 0) n++;
  if (n === 0) return len;
  if (n === 1) {
    for (let i = 0; i < nSyms; i++) if (freq[i] > 0) { len[i] = 1; break; }
    return len;
  }
  const work = new Uint32Array(nSyms);
  for (let i = 0; i < nSyms; i++) work[i] = freq[i];
  for (let attempt = 0; attempt < 40; attempt++) {
    const depths = huffmanDepths(work, nSyms);
    let maxD = 0;
    for (let i = 0; i < nSyms; i++) if (work[i] > 0 && depths[i] > maxD) maxD = depths[i];
    if (maxD <= maxLen) {
      for (let i = 0; i < nSyms; i++) len[i] = depths[i];
      return len;
    }
    for (let i = 0; i < nSyms; i++) if (work[i] > 0) work[i] = Math.max(1, work[i] >> 1);
  }
  // Fallback (unreachable in practice): flat lengths.
  for (let i = 0; i < nSyms; i++) if (freq[i] > 0) len[i] = Math.ceil(Math.log2(n));
  return len;
}

// Huffman tree depths from frequencies via a binary heap. Deterministic tie-breaks.
function huffmanDepths(freq, nSyms) {
  const maxNodes = 2 * nSyms;
  const f = new Int32Array(maxNodes);
  const parent = new Int32Array(maxNodes).fill(-1);
  for (let i = 0; i < nSyms; i++) f[i] = freq[i];
  const heap = new Int32Array(maxNodes + 2);
  let hsize = 0;
  const less = (a, b) => f[a] < f[b] || (f[a] === f[b] && a < b);
  const heapPush = (id) => {
    heap[++hsize] = id;
    let c = hsize;
    while (c > 1) {
      const p = c >> 1;
      if (less(heap[p], heap[c])) break;
      const t = heap[p]; heap[p] = heap[c]; heap[c] = t; c = p;
    }
  };
  const heapPop = () => {
    const top = heap[1]; heap[1] = heap[hsize--];
    let p = 1;
    for (;;) {
      let c = p * 2;
      if (c > hsize) break;
      if (c + 1 <= hsize && less(heap[c + 1], heap[c])) c++;
      if (less(heap[p], heap[c])) break;
      const t = heap[p]; heap[p] = heap[c]; heap[c] = t; p = c;
    }
    return top;
  };
  for (let i = 0; i < nSyms; i++) if (freq[i] > 0) heapPush(i);
  let next = nSyms;
  while (hsize > 1) {
    const a = heapPop(), b = heapPop();
    f[next] = f[a] + f[b];
    parent[a] = next; parent[b] = next;
    heapPush(next);
    next++;
  }
  const root = heap[1];
  const depth = new Uint8Array(nSyms);
  for (let i = 0; i < nSyms; i++) {
    if (freq[i] === 0) continue;
    let d = 0, x = i;
    while (x !== root) { x = parent[x]; d++; }
    depth[i] = d;
  }
  return depth;
}

// Canonical codes from lengths. Returns {codes: Uint32Array, lens: Uint8Array}.
function canonicalCodes(len) {
  const maxL = Math.max(0, ...len);
  const blCount = new Int32Array(maxL + 1);
  for (let i = 0; i < len.length; i++) blCount[len[i]]++;
  const nextCode = new Int32Array(maxL + 1);
  let code = 0;
  for (let b = 1; b <= maxL; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Uint32Array(len.length);
  for (let i = 0; i < len.length; i++) {
    if (len[i] !== 0) codes[i] = nextCode[len[i]]++;
  }
  return { codes, lens: len };
}
// Reverse bits (DEFLATE Huffman codes are emitted MSB-first within the code).
function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | ((code >>> i) & 1); }
  return r;
}

// ---------------------------------------------------------------- Token stream
// Per block: sym[i] = literal byte (0..255) or 257+lenCode for a match; dist[i] = dist symbol (-1 for literal);
// le[i]/leb[i] = length extra value/bits; de[i]/deb[i] = distance extra value/bits.
class Tokens {
  constructor(cap) {
    this.sym = new Int32Array(cap);
    this.dist = new Int32Array(cap);
    this.le = new Int32Array(cap);
    this.leb = new Int8Array(cap);
    this.de = new Int32Array(cap);
    this.deb = new Int8Array(cap);
    this.n = 0;
  }
  lit(b) { const i = this.n++; this.sym[i] = b; this.dist[i] = -1; }
  match(len, dist) {
    const i = this.n++;
    const lc = LEN_CODE[len];
    this.sym[i] = 257 + lc;
    this.le[i] = len - LEN_BASE[lc];
    this.leb[i] = LEN_EBITS[len];
    const dc = DIST_CODE[dist];
    this.dist[i] = dc;
    this.de[i] = dist - DIST_BASE[dc];
    this.deb[i] = DIST_EBITS[dist];
  }
  freqs() {
    const lf = new Uint32Array(288);
    const df = new Uint32Array(30);
    for (let i = 0; i < this.n; i++) {
      lf[this.sym[i]]++;
      if (this.dist[i] >= 0) df[this.dist[i]]++;
    }
    lf[256] = 1; // end of block
    let anyDist = false;
    for (let i = 0; i < 30; i++) if (df[i] > 0) { anyDist = true; break; }
    if (!anyDist) df[0] = 1; // dynamic header needs at least one distance code
    return { lf, df };
  }
}

// ---------------------------------------------------------------- LZ77 match finder (hash chains, fixed caps)
function hash3(d, i) {
  return (((d[i] << 10) ^ (d[i + 1] << 5) ^ d[i + 2]) & 0x7fff);
}
// Longest match at position i in block data d (length L), chains via head/prev (positions < i only).
// Returns [bestLen, bestDist, nearLen, nearDist]: the longest match, and the nearest
// (smallest-distance) match of length >= 3 — a shorter near match is often cheaper than
// a longer far one, so the DP prices both. chainCap fixed.
// rowLen (0 = unknown): PNG rows repeat vertically, so the same-column positions one
// and two rows back are also probed directly — in flat data the hash chain's most
// recent entries all sit inside the current run and the long row-repeat match sits
// hundreds of chain entries away, past any affordable chain cap. Row probes run only
// when the chain best is short (< 64): in solid regions the chain already finds 258.
const LM_RES = new Int32Array(4);
function longestMatch(d, i, L, head, prev, chainCap, rowLen) {
  if (i + 2 >= L) { LM_RES[0] = 0; LM_RES[1] = 0; LM_RES[2] = 0; LM_RES[3] = 0; return LM_RES; }
  const maxLen = Math.min(258, L - i);
  const h = hash3(d, i);
  let p = head[h];
  let bestLen = 0, bestDist = 0, nearLen = 0, nearDist = 0, count = 0;
  while (p >= 0 && count++ < chainCap) {
    const dist = i - p;
    if (dist > 32768) break;
    // only worth a full scan if it can beat the current best (the byte at bestLen
    // matches exactly when the true length exceeds bestLen, so this never skips a winner)
    if (bestLen === 0 || d[p + bestLen] === d[i + bestLen]) {
      let len = 0;
      while (len < maxLen && d[p + len] === d[i + len]) len++;
      if (len >= 3 && nearLen === 0) { nearLen = len; nearDist = dist; }
      if (len > bestLen) {
        bestLen = len; bestDist = dist;
        if (len >= maxLen) break;
      }
    }
    p = prev[p];
  }
  // Row-repeat probes: 1 row back only (the 2nd row back was measured worthless:
  // -229 score for +2.6 s on the practice set), skipped once the chain already
  // found a >=240 match (a row match can add at most a few bits then).
  if (rowLen > 0 && bestLen < 240) {
    for (let k = 1; k <= 1; k++) {
      const q = i - k * rowLen;
      if (q < 0) break;
      if (d[q] === d[i] && d[q + 1] === d[i + 1] && d[q + 2] === d[i + 2] && d[q + bestLen] === d[i + bestLen]) {
        let len = 0;
        while (len < maxLen && d[q + len] === d[i + len]) len++;
        if (len >= 3 && nearLen === 0) { nearLen = len; nearDist = i - q; }
        if (len > bestLen) { bestLen = len; bestDist = i - q; }
      }
      if (bestLen >= maxLen) break;
    }
  }
  LM_RES[0] = bestLen; LM_RES[1] = bestDist; LM_RES[2] = nearLen; LM_RES[3] = nearDist;
  return LM_RES;
}

// ---------------------------------------------------------------- Optimal-parse DP for one block
// litLen/distLen: current Huffman lengths (bits). Returns Tokens + total data bits estimate.
function optimalParse(d, litLen, distLen, rowLen) {
  const L = d.length;
  // matchCost[len] = Huffman bits for the length symbol + extra bits (per block).
  const matchCost = new Float64Array(259);
  for (let len = 3; len <= 258; len++) matchCost[len] = litLen[257 + LEN_CODE[len]] + LEN_EBITS[len];
  const cost = new Float64Array(L + 1).fill(Infinity);
  const choiceLen = new Int16Array(L + 1); // 0 = literal, else match length
  const choiceDist = new Int32Array(L + 1);
  cost[0] = 0;
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(L);
  const CHAIN = 96;
  for (let i = 0; i < L; i++) {
    const ci = cost[i];
    if (ci !== Infinity) {
      // literal
      const nc = ci + litLen[d[i]];
      if (nc < cost[i + 1]) { cost[i + 1] = nc; choiceLen[i + 1] = 0; }
      // matches: price both the longest match and the nearest match (if different)
      if (i + 2 < L) {
        const lm = longestMatch(d, i, L, head, prev, CHAIN, rowLen);
        // two priced options, no allocation: longest, then nearest (if different)
        for (let o = 0; o < 2; o++) {
          const mLen = o === 0 ? lm[0] : lm[2];
          const mDist = o === 0 ? lm[1] : lm[3];
          if (o === 1 && (mLen < 3 || mDist === lm[1])) break;
          if (mLen < 3) continue;
          const dc = DIST_CODE[mDist];
          const matchBase = distLen[dc] + DIST_EBITS[mDist];
          // Price only the longest length of each length code (precomputed
          // CAND_LENS[mLen], plus mLen itself): within one code the bit cost is
          // identical, so a shorter length in the same code reaches a strictly
          // earlier position for the same bits while the DP already prices
          // literals from every position. No length cap — long runs price fully.
          const cands = CAND_LENS[mLen];
          for (let ci2 = 0; ci2 < cands.length; ci2++) {
            const last = cands[ci2];
            const nc2 = ci + matchCost[last] + matchBase;
            const t = i + last;
            if (nc2 < cost[t]) { cost[t] = nc2; choiceLen[t] = last; choiceDist[t] = mDist; }
          }
        }
      }
    }
    // insert position i into the chains for later positions
    if (i + 2 < L) {
      const h = hash3(d, i);
      prev[i] = head[h];
      head[h] = i;
    }
  }
  // backtrack
  const tok = new Tokens(L + 1);
  const stack = [];
  let pos = L;
  while (pos > 0) {
    const len = choiceLen[pos];
    if (len === 0) { stack.push(pos - 1); pos--; }
    else { stack.push(-pos); pos -= len; }
  }
  // stack holds literals (index) and matches (encoded -endPos); replay forward
  for (let s = stack.length - 1; s >= 0; s--) {
    const v = stack[s];
    if (v >= 0) tok.lit(d[v]);
    else {
      const end = -v;
      tok.match(choiceLen[end], choiceDist[end]);
    }
  }
  return { tok, bits: cost[L] };
}

// ---------------------------------------------------------------- Lazy-match tokenize for one block (large forms)
// Classic lazy evaluation: a match found at i-1 is held as `prev`; at i, if the new
// match is no better, emit the held match (it starts at i-1); otherwise emit a literal
// at i-1 and hold the new match. Positions < i are always emitted except a held match.
function lazyTokenize(d, rowLen) {
  const L = d.length;
  const tok = new Tokens(L + 1);
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(L);
  const CHAIN = 64;
  const insert = (j) => {
    if (j + 2 < L) { const h = hash3(d, j); prev[j] = head[h]; head[h] = j; }
  };
  let prevLen = 0, prevDist = 0;
  let i = 0;
  while (i < L) {
    const [curLen, curDist] = longestMatch(d, i, L, head, prev, CHAIN, rowLen);
    insert(i);
    if (prevLen >= 3 && curLen <= prevLen) {
      // emit held match (starts at i-1); skip to its end. Position i was already
      // inserted above; insert only the remaining skipped positions (re-inserting i
      // would self-loop the chain: prev[i] = i).
      tok.match(prevLen, prevDist);
      for (let j = i + 1; j < i + prevLen - 1; j++) insert(j);
      i += prevLen - 1;
      prevLen = 0;
    } else {
      if (prevLen >= 3) tok.lit(d[i - 1]); // held match loses: literal at i-1
      if (curLen >= 3) { prevLen = curLen; prevDist = curDist; }
      else { prevLen = 0; tok.lit(d[i]); }
      i++;
    }
  }
  if (prevLen >= 3) tok.match(prevLen, prevDist); // safety flush (unreachable in practice)
  return tok;
}

// ---------------------------------------------------------------- Block emission
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
// RLE-encode code lengths into (symbol, extraVal, extraBits) triples.
function rleLengths2(len, nSyms) {
  const out = [];
  let i = 0;
  while (i < nSyms) {
    const v = len[i];
    if (v === 0) {
      let run = 0;
      while (i + run < nSyms && len[i + run] === 0) run++;
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); out.push([18, take - 11, 7]); r -= take; }
      if (r >= 3) { out.push([17, r - 3, 3]); r = 0; }
      while (r > 0) { out.push([0, 0, 0]); r--; }
      i += run;
    } else {
      out.push([v, 0, 0]);
      let run = 1;
      while (i + run < nSyms && len[i + run] === v) run++;
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); out.push([16, take - 3, 2]); r -= take; }
      while (r > 0) { out.push([v, 0, 0]); r--; }
      i += run;
    }
  }
  return out;
}

function dynamicHeaderBits(litLen, distLen) {
  // HLIT = #lit codes - 257; highest used lit index H needs H+1 codes, so HLIT = H-256.
  let hlit = 29;
  while (hlit > 0 && litLen[256 + hlit] === 0) hlit--;
  let hdist = 29;
  while (hdist > 0 && distLen[hdist] === 0) hdist--;
  const nLit = 257 + hlit, nDist = hdist + 1;
  const combined = new Uint8Array(nLit + nDist);
  combined.set(litLen.subarray(0, nLit), 0);
  combined.set(distLen.subarray(0, nDist), nLit);
  const rle = rleLengths2(combined, combined.length);
  const clFreq = new Uint32Array(19);
  for (const [s] of rle) clFreq[s]++;
  const clLen = huffmanLengths(clFreq, 19, 7);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  let bits = 5 + 5 + 4 + hclen * 3;
  for (const [s, , eb] of rle) bits += clLen[s] + eb;
  return { bits, hlit, hdist, hclen, clLen, rle, nLit, nDist };
}

function emitBlock(bw, isFinal, tok, useFixed) {
  let litLen, distLen;
  if (useFixed) {
    litLen = FIXED_LIT_LEN; distLen = FIXED_DIST_LEN;
  } else {
    const { lf, df } = tok.freqs();
    litLen = huffmanLengths(lf, 288, 15);
    distLen = huffmanLengths(df, 30, 15);
  }
  const litCode = canonicalCodes(litLen);
  const distCode = canonicalCodes(distLen);
  if (useFixed) {
    bw.write(isFinal ? 1 : 0, 1);
    bw.write(1, 2); // BTYPE=01 fixed
  } else {
    const hdr = dynamicHeaderBits(litLen, distLen);
    bw.write(isFinal ? 1 : 0, 1);
    bw.write(2, 2); // BTYPE=10 dynamic
    bw.write(hdr.hlit, 5);
    bw.write(hdr.hdist, 5);
    bw.write(hdr.hclen - 4, 4);
    const clCode = canonicalCodes(hdr.clLen);
    for (let k = 0; k < hdr.hclen; k++) bw.write(hdr.clLen[CL_ORDER[k]], 3);
    for (const [s, ev, eb] of hdr.rle) {
      bw.writeCode(reverseBits(clCode.codes[s], hdr.clLen[s]), hdr.clLen[s]);
      if (eb) bw.write(ev, eb);
    }
    // (the RLE stream above already encodes the lit/dist lengths)
  }
  for (let i = 0; i < tok.n; i++) {
    const s = tok.sym[i];
    bw.writeCode(reverseBits(litCode.codes[s], litCode.lens[s]), litCode.lens[s]);
    if (s >= 257) {
      if (tok.leb[i]) bw.write(tok.le[i], tok.leb[i]);
      const dc = tok.dist[i];
      bw.writeCode(reverseBits(distCode.codes[dc], distCode.lens[dc]), distCode.lens[dc]);
      if (tok.deb[i]) bw.write(tok.de[i], tok.deb[i]);
    }
  }
  bw.writeCode(reverseBits(litCode.codes[256], litCode.lens[256]), litCode.lens[256]);
  return { litLen, distLen };
}

// Bit cost of a token stream under given lengths (data bits only, excl. header).
function dataBits(tok, litLen, distLen) {
  let bits = 0;
  for (let i = 0; i < tok.n; i++) {
    const s = tok.sym[i];
    bits += litLen[s];
    if (s >= 257) bits += tok.leb[i] + distLen[tok.dist[i]] + tok.deb[i];
  }
  bits += litLen[256];
  return bits;
}

// ---------------------------------------------------------------- Custom DEFLATE driver
// Splits filtered data into row-aligned blocks (~128 KiB). Optimal-parse for small data,
// lazy-match for large data. Compares split vs single-block Huffman schemes and fixed vs
// dynamic per block; returns a full zlib stream (header + deflate + adler32), or null if
// it would not beat the supplied zlib-9 stream length (caller keeps zlib-9 then).
const BLOCK_TARGET = 524288; // row-aligned blocks, 512 KiB
function blockBounds(data, rowLen) {
  const rowsPerBlock = Math.max(1, Math.floor(BLOCK_TARGET / rowLen));
  const bounds = [];
  const nRows = data.length / rowLen;
  for (let r = 0; r < nRows; r += rowsPerBlock) {
    bounds.push([r * rowLen, Math.min(data.length, (r + rowsPerBlock) * rowLen)]);
  }
  return bounds;
}

function customDeflate(data, rowLen, zlib9Len) {
  const bounds = blockBounds(data, rowLen);
  // tokenize each block: seeded optimal parse — a fast lazy pass seeds the Huffman
  // lengths, one optimal parse runs under them, lengths are rebuilt from its tokens.
  // (A second refinement parse gains <0.5% and costs 2x time; lazy-only tokenizing
  // is 8-15% worse than zlib-9 on RGB/RGBA, so it is used only as the seeder.)
  const blocks = [];
  for (const [from, to] of bounds) {
    const chunk = data.subarray(from, to);
    let tok;
    // Seeded optimal parse: a fast lazy pass seeds the Huffman lengths, one
    // optimal parse runs under them, lengths are rebuilt from its tokens.
    // (A second refinement parse was measured: +~6 pts on small forms at chain 32
    // but less than the deeper chain 96 already buys, and it costs a full extra
    // parse per block — rejected on time.)
    const seed = lazyTokenize(chunk, rowLen);
    const sf = seed.freqs();
    const sl = huffmanLengths(sf.lf, 288, 15), sd = huffmanLengths(sf.df, 30, 15);
    const res = optimalParse(chunk, sl, sd, rowLen);
    tok = res.tok;
    const { lf, df } = tok.freqs();
    blocks.push({ tok, litLen: huffmanLengths(lf, 288, 15), distLen: huffmanLengths(df, 30, 15) });
  }
  // split vs single-block scheme: compare estimated total bits
  let splitBits = 0;
  for (const b of blocks) {
    const dynBits = dataBits(b.tok, b.litLen, b.distLen) + dynamicHeaderBits(b.litLen, b.distLen).bits;
    const fixBits = dataBits(b.tok, FIXED_LIT_LEN, FIXED_DIST_LEN);
    splitBits += 3 + Math.min(dynBits, fixBits);
  }
  // single-block estimate: global frequencies over all tokens
  const glf = new Uint32Array(288), gdf = new Uint32Array(30);
  for (const b of blocks) {
    const { lf, df } = b.tok.freqs();
    for (let i = 0; i < 288; i++) glf[i] += lf[i];
    for (let i = 0; i < 30; i++) gdf[i] += df[i];
  }
  const glitLen = huffmanLengths(glf, 288, 15);
  const gdistLen = huffmanLengths(gdf, 30, 15);
  let singleBits = 3;
  for (const b of blocks) singleBits += dataBits(b.tok, glitLen, gdistLen);
  singleBits += dynamicHeaderBits(glitLen, gdistLen).bits;
  let singleFixBits = 3;
  for (const b of blocks) singleFixBits += dataBits(b.tok, FIXED_LIT_LEN, FIXED_DIST_LEN);
  singleBits = Math.min(singleBits, singleFixBits);
  const useSingle = singleBits < splitBits;

  // emit
  const bw = new BitWriter(data.length * 2 + 65536); // worst case ~9 bits/literal + headers
  if (useSingle) {
    const useFixed = singleFixBits <= singleBits;
    // merge all block tokens into one token list
    const all = new Tokens(data.length + 1);
    for (const b of blocks) {
      for (let i = 0; i < b.tok.n; i++) {
        const j = all.n++;
        all.sym[j] = b.tok.sym[i]; all.dist[j] = b.tok.dist[i];
        all.le[j] = b.tok.le[i]; all.leb[j] = b.tok.leb[i];
        all.de[j] = b.tok.de[i]; all.deb[j] = b.tok.deb[i];
      }
    }
    if (useFixed) emitBlock(bw, true, all, true);
    else {
      // emit with global lengths: temporarily build a Tokens-compatible path via emitBlock
      // by passing a token object whose freqs() give the global lengths — emitBlock recomputes
      // lengths from frequencies, which for the merged stream are exactly the global ones.
      emitBlock(bw, true, all, false);
    }
  } else {
    for (let bi = 0; bi < blocks.length; bi++) {
      const b = blocks[bi];
      const dynBits = dataBits(b.tok, b.litLen, b.distLen) + dynamicHeaderBits(b.litLen, b.distLen).bits;
      const fixBits = dataBits(b.tok, FIXED_LIT_LEN, FIXED_DIST_LEN);
      emitBlock(bw, bi === blocks.length - 1, b.tok, fixBits <= dynBits);
    }
  }
  bw.alignByte();
  const deflated = bw.bytes();
  const out = new Uint8Array(2 + deflated.length + 4);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(deflated, 2);
  new DataView(out.buffer).setUint32(2 + deflated.length, adler32(data));
  if (out.length >= zlib9Len) return null;
  return out;
}

// ---------------------------------------------------------------- PNG decode (own minimal reader)
const PNG_SIG = [137, 80, 78, 71, 13, 10, 26, 10];
const CHAN = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
function decodePng(bytes) {
  for (let i = 0; i < 8; i++) if (bytes[i] !== PNG_SIG[i]) throw new Error('bad PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8, width = 0, height = 0, colourType = 6, palette = null, trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(type + ' CRC');
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0); height = dv.getUint32(4);
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported IHDR');
      colourType = data[9];
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
    else throw new Error('unsupported chunk ' + type);
  }
  if (!ended || idat.length === 0) throw new Error('truncated PNG');
  const bpp = CHAN[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  if (raw.length !== height * (stride + 1)) throw new Error('bad inflated size');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride, p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    else if (ft === 2) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    else if (ft === 3) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    else if (ft === 4) for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? samples[o + i - bpp] : 0;
      const b = y > 0 ? samples[p + i] : 0;
      const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
      samples[o + i] = raw[src + i] + paeth(a, b, c);
    } else throw new Error('bad filter ' + ft);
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
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3]; lut[e * 4 + 1] = palette[e * 3 + 1]; lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = lut[e * 4]; rgba[d + 1] = lut[e * 4 + 1]; rgba[d + 2] = lut[e * 4 + 2]; rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { rgba, width, height };
}

// ---------------------------------------------------------------- Analysis
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const key = (rgba[d] | (rgba[d + 1] << 8) | (rgba[d + 2] << 16) | (rgba[d + 3] << 24)) >>> 0;
      const k = counts.get(key);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(key, 1);
      } else counts.set(key, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.entries()].map(([word, count]) => ({
      word,
      r: word & 0xff, g: (word >>> 8) & 0xff, b: (word >>> 16) & 0xff, a: (word >>> 24) & 0xff,
      count,
    }));
  }
  return { opaque, grey, colours };
}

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

// ---------------------------------------------------------------- Palette forms
// idxImage: per-pixel index into colours[] (order-independent). Built once per image.
function buildIdxImage(rgba, colours) {
  const map = new Map(colours.map((c, i) => [c.word, i]));
  const n = rgba.length >>> 2;
  const idx = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    idx[i] = map.get((rgba[d] | (rgba[d + 1] << 8) | (rgba[d + 2] << 16) | (rgba[d + 3] << 24)) >>> 0);
  }
  return idx;
}

// Order palette entries. Transparent entries first (alpha asc, count desc) so tRNS stays
// short; opaque entries by `order`: 'count' | 'luminance' | 'adjacency'.
function paletteOrder(colours, order, idxImage, width, height) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  const transparent = colours.filter((c) => c.a !== 255).sort((x, y) => x.a - y.a || y.count - x.count || x.word - y.word);
  const opaque = colours.filter((c) => c.a === 255);
  let opaqueOrdered;
  if (order === 'luminance') {
    opaqueOrdered = [...opaque].sort((x, y) => lum(x) - lum(y) || x.word - y.word);
  } else if (order === 'count') {
    opaqueOrdered = [...opaque].sort((x, y) => y.count - x.count || x.word - y.word);
  } else {
    // adjacency: greedy — seed most frequent; repeatedly append the unplaced colour with
    // the highest horizontal co-occurrence with placed colours, tie-break by RGB distance
    // to the last placed colour, then by word.
    const n = colours.length;
    const idxOf = new Map(colours.map((c, i) => [c.word, i]));
    const co = new Int32Array(n * n);
    for (let y = 0; y < height; y++) {
      const row = y * width;
      for (let x = 1; x < width; x++) {
        const a = idxImage[row + x - 1], b = idxImage[row + x];
        if (a !== b) { co[a * n + b]++; co[b * n + a]++; }
      }
    }
    const placed = new Uint8Array(n);
    const score = new Int32Array(n);
    const isOpaque = new Uint8Array(n);
    for (const c of opaque) isOpaque[idxOf.get(c.word)] = 1;
    opaqueOrdered = [];
    // seed: most frequent opaque colour
    let seed = null;
    for (const c of opaque) if (seed === null || c.count > seed.count || (c.count === seed.count && c.word < seed.word)) seed = c;
    if (seed !== null) {
      const si = idxOf.get(seed.word);
      placed[si] = 1;
      opaqueOrdered.push(seed);
      for (let j = 0; j < n; j++) if (isOpaque[j]) score[j] += co[si * n + j];
      let last = seed;
      while (opaqueOrdered.length < opaque.length) {
        let best = null, bestScore = -1, bestDist = Infinity;
        for (const c of opaque) {
          const j = idxOf.get(c.word);
          if (placed[j]) continue;
          const s = score[j];
          const dist = Math.abs(c.r - last.r) + Math.abs(c.g - last.g) + Math.abs(c.b - last.b);
          if (s > bestScore || (s === bestScore && (dist < bestDist || (dist === bestDist && c.word < best.word)))) {
            best = c; bestScore = s; bestDist = dist;
          }
        }
        const bi = idxOf.get(best.word);
        placed[bi] = 1;
        opaqueOrdered.push(best);
        for (let j = 0; j < n; j++) if (isOpaque[j] && !placed[j]) score[j] += co[bi * n + j];
        last = best;
      }
    }
  }
  return [...transparent, ...opaqueOrdered];
}

function paletteForm(colours, order, idxImage, width, height) {
  const entries = paletteOrder(colours, order, idxImage, width, height);
  const posOf = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r; plte[i * 3 + 1] = c.g; plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = idxImage.length;
  const indices = new Uint8Array(n);
  const remap = new Uint8Array(colours.length);
  for (let i = 0; i < colours.length; i++) remap[i] = posOf.get(colours[i].word);
  for (let i = 0; i < n; i++) indices[i] = remap[idxImage[i]];
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

// ---------------------------------------------------------------- Filters
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  else if (type === 2) for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  else if (type === 3) for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  else for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev === null ? 0 : prev[i];
    const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    out[i] = cur[i] - paeth(a, b, c);
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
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

// Filter a form's samples under one choice. choice: number 0..4, 'minsum', or 'pairs'.
// ('dp' — the old entropy-cost filter — is dropped; treated as minsum if ever passed.)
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
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      let cost;
      if (choice === 'minsum' || choice === 'dp') cost = signedSum(trial[t]);
      else cost = pairsOf(trial[t], seen, ++stamp);
      if (cost < best) { best = cost; type = t; }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}

// Filter heuristics: minsum + pairs, computed together in a single pass over the 5
// filters. The entropy-cost DP filter never won on the practice set (ablation
// no-dp: byte-identical outputs, same 724,719 score), so the DP branch — a seed
// pass plus two full iterations with a per-byte Float64 cost-table lookup — is
// dropped to save screen time.
function filterHeuristics(samples, width, height, bpp) {
  const stride = width * bpp;
  const ms2 = new Uint8Array(height * (stride + 1));
  const pairs = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    let msType = 0, msBest = Infinity, prType = 0, prBest = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      const sv = signedSum(trial[t]);
      if (sv < msBest) { msBest = sv; msType = t; }
      const p = pairsOf(trial[t], seen, ++stamp);
      if (p < prBest) { prBest = p; prType = t; }
    }
    ms2[at] = msType; ms2.set(trial[msType], at + 1);
    pairs[at] = prType; pairs.set(trial[prType], at + 1);
  }
  return { minsum: ms2, pairs };
}
// ---------------------------------------------------------------- Forms + screening
function formsOf(rgba, width, height, info) {
  const { opaque, grey, colours } = info;
  const forms = [];
  if (colours !== null) {
    const idxImage = buildIdxImage(rgba, colours);
    const orders = ['count', 'luminance', 'adjacency'];
    for (const order of orders) {
      forms.push({ ...paletteForm(colours, order, idxImage, width, height), order });
    }
    if (!grey) return forms;
  }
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
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, order: 'channels' });
  return forms;
}

const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
// PNG overhead: 8 signature + 25 IHDR + 12 IDAT header + 12 IEND = 57
function totalFileBytes(zlibLen, form) { return 57 + chunkBytes(form) + zlibLen; }

// Screen one image: all forms x filters with zlib-9, keep smallest total file bytes.
// Returns { form, data (filtered), zlib9 (Buffer), bytes }.
function screenImage(rgba, width, height, info) {
  const forms = formsOf(rgba, width, height, info);
  let best = null;
  for (const form of forms) {
    const chunks = chunkBytes(form);
    // Stage 1: screen every candidate with zlib level 6 (~5x faster than level 9,
    // ~1-8% larger). Stage 2: re-compress the best few at level 9 and pick the winner.
    // Level-6 vs level-9 size deltas vary by filter (~1%), so confirm the top 2 plus
    // anything within 1% of the best level-6 size.
    const cands = [];
    const fixedChoices = form.colourType === 3 ? [0, 1, 4] : [0, 1, 2, 4];
    for (const choice of fixedChoices) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const z6 = deflateSync(data, { level: 6, memLevel: 9 });
      cands.push({ data, choice, l6: z6.length });
    }
    const { minsum, pairs } = filterHeuristics(form.samples, width, height, form.bpp);
    for (const [data, choice] of [[minsum, 'minsum'], [pairs, 'pairs']]) {
      const z6 = deflateSync(data, { level: 6, memLevel: 9 });
      cands.push({ data, choice, l6: z6.length });
    }
    cands.sort((a, b) => a.l6 - b.l6);
    const cut = Math.max(cands[1].l6, Math.floor(cands[0].l6 * 1.01));
    for (const c of cands) {
      if (c.l6 > cut) continue;
      const z = deflateSync(c.data, { level: 9, memLevel: 9 });
      const bytes = 57 + chunks + z.length;
      if (best === null || bytes < best.bytes) best = { form, data: c.data, zlib9: z, bytes, choice: c.choice };
    }
  }
  return best;
}

// ---------------------------------------------------------------- PNG writer (own)
function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(PNG_SIG, 0);
  let at = 8;
  const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));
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
  new DataView(d.buffer).setUint32(0, width);
  new DataView(d.buffer).setUint32(4, height);
  d[8] = 8; d[9] = colourType;
  return d;
}
function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------- Main
const IN_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

function processImage(id, bytes) {
  const { rgba, width, height } = decodePng(new Uint8Array(bytes));
  const info = analyse(rgba);
  const best = screenImage(rgba, width, height, info);
  let idat = best.zlib9;
  let used = 'zlib-9';
  {
    const custom = customDeflate(best.data, width * best.form.bpp + 1, best.zlib9.length);
    if (custom !== null) {
      // sanity: the custom stream must inflate back to exactly the filtered data
      const back = inflateSync(custom);
      if (back.length === best.data.length && back.every((v, i) => v === best.data[i])) {
        idat = custom;
        used = 'custom';
      }
    }
  }
  const png = pngOfForm(width, height, best.form, idat);
  return { png, bytes: png.length, form: best.form, choice: best.choice, used, zlib9Bytes: totalFileBytes(best.zlib9.length, best.form) };
}

const ids = readdirSync(IN_DIR).sort();
for (const id of ids) {
  const bytes = readFileSync(join(IN_DIR, id, 'image.png'));
  const r = processImage(id, bytes);
  mkdirSync(join(OUT_DIR, id), { recursive: true });
  writeFileSync(join(OUT_DIR, id, 'image.png'), r.png);
  console.error(`${id} ct=${r.form.colourType} order=${r.form.order || '-'} filter=${r.choice} encoder=${r.used} bytes=${r.bytes} (zlib9 ${r.zlib9Bytes})`);
}
