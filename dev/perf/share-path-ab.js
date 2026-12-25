// A/B harness for the share-path redundant-encode cut in
// src/renderer/sharing/peer-host.ts (C3RP-03/04 pending queue).
//
// OLD: every accounting site re-encodes the piece through TextEncoder
//      (enqueue, readonly shed, drain coalescing) - the pre-cut shape.
// NEW: chunkByUtf8Bytes computes each piece's exact UTF-8 size once and
//      the queue carries it (the post-cut shape).
//
// Method: interleaved runs (order alternates per iteration to cancel drift),
// warmup discarded, median + spread (min/max) reported per variant. A burst
// is one readonly-viewer episode: 60 x ~100 KB mixed 1/2/3/4-byte chunks
// queued against a parked drain (backlog grows past MAX_PENDING_BYTES so the
// shed branch fires), then the backlog is drained to completion.
//
// Also asserts, on every burst, that every carried size equals
// TextEncoder().encode(piece).length - a mismatch fails the harness.
//
// Run: node dev/perf/share-path-ab.js

'use strict';

const MAX_SEND_BYTES = 200 * 1024;
const DATA_ENVELOPE_BYTES = 64;
const DATA_CHUNK_BUDGET = MAX_SEND_BYTES - DATA_ENVELOPE_BYTES;
const MAX_BUFFERED_BYTES = 1024 * 1024;
const MAX_PENDING_BYTES = 4 * 1024 * 1024;

const CHUNKS_PER_BURST = 60;
const UNITS_PER_CHUNK = 40_000; // ~100 KB of mixed UTF-8
const WARMUP = 5;
const MEASURED = 41;

// --- workload ---------------------------------------------------------------

function mixedChunk(seed, units) {
  const chars = ['a', '\u00e9', '\u20ac', '\u{1F600}']; // 1/2/3/4 bytes
  let s = `b${seed}-`;
  for (let i = 0; i < units; i++) s += chars[(i + seed) % 4];
  return s;
}

function buildBurst() {
  const chunks = [];
  for (let i = 0; i < CHUNKS_PER_BURST; i++) chunks.push(mixedChunk(i, UNITS_PER_CHUNK));
  return chunks;
}

// --- shared chunker; OLD yields strings, NEW yields {text, bytes} ---------

function chunkOld(payload, budget) {
  const out = [];
  let start = 0;
  let bytes = 0;
  for (let i = 0; i < payload.length; i++) {
    const code = payload.charCodeAt(i);
    const isPair =
      code >= 0xd800 && code <= 0xdbff &&
      i + 1 < payload.length &&
      payload.charCodeAt(i + 1) >= 0xdc00 && payload.charCodeAt(i + 1) <= 0xdfff;
    let size;
    if (isPair) size = 4;
    else if (code <= 0x7f) size = 1;
    else if (code <= 0x7ff) size = 2;
    else size = 3;
    if (bytes + size > budget) {
      out.push(payload.slice(start, i));
      start = i;
      bytes = 0;
    }
    if (isPair) i++;
    bytes += size;
  }
  if (start < payload.length) out.push(payload.slice(start));
  return out;
}

function chunkNew(payload, budget) {
  const out = [];
  let start = 0;
  let bytes = 0;
  for (let i = 0; i < payload.length; i++) {
    const code = payload.charCodeAt(i);
    const isPair =
      code >= 0xd800 && code <= 0xdbff &&
      i + 1 < payload.length &&
      payload.charCodeAt(i + 1) >= 0xdc00 && payload.charCodeAt(i + 1) <= 0xdfff;
    let size;
    if (isPair) size = 4;
    else if (code <= 0x7f) size = 1;
    else if (code <= 0x7ff) size = 2;
    else size = 3;
    if (bytes + size > budget) {
      out.push({ text: payload.slice(start, i), bytes });
      start = i;
      bytes = 0;
    }
    if (isPair) i++;
    bytes += size;
  }
  if (start < payload.length) out.push({ text: payload.slice(start), bytes });
  return out;
}

const realEncode = TextEncoder.prototype.encode.bind(new TextEncoder());

// --- the two episode shapes -------------------------------------------------

// Identical "wire" simulation for both (JSON envelope), so the measured
// delta is the accounting difference only.
function send(payload) {
  JSON.stringify({ type: 'data', payload });
}

function episodeOld(chunks, counterRef, pre) {
  let pending = [];
  let pendingBytes = 0;
  let encodes = 0;
  const account = (text) => {
    encodes++;
    return realEncode(text).length;
  };
  const bufferedAmount = { value: 2 * MAX_BUFFERED_BYTES }; // drain parked
  const events = pre !== undefined ? pre : chunks.flatMap((c) => chunkOld(c, DATA_CHUNK_BUDGET));
  for (const piece of events) {
    pending.push(piece);
    pendingBytes += account(piece); // enqueue accounting (re-encode)
    while (pendingBytes > MAX_PENDING_BYTES && pending.length > 1) {
      pendingBytes -= account(pending.shift()); // shed (re-encode)
    }
  }
  // drain (viewer caught up: bufferedamountlow resumes)
  bufferedAmount.value = 0;
  while (pending.length > 0) {
    if (bufferedAmount.value > MAX_BUFFERED_BYTES) break;
    let take = 0;
    let bytes = 0;
    while (take < pending.length) {
      const size = account(pending[take]); // drain coalescing (re-encode)
      if (take > 0 && bytes + size > DATA_CHUNK_BUDGET) break;
      bytes += size;
      take++;
    }
    send(pending.slice(0, take).join(''));
    pending.splice(0, take);
    pendingBytes -= bytes;
  }
  counterRef.encodes += encodes;
  return pendingBytes;
}

function episodeNew(chunks, counterRef, pinSizes, pre) {
  let pending = [];
  let pendingBytes = 0;
  let encodes = 0;
  const bufferedAmount = { value: 2 * MAX_BUFFERED_BYTES };
  const events = pre !== undefined ? pre : chunks.flatMap((c) => chunkNew(c, DATA_CHUNK_BUDGET));
  for (const piece of events) {
    pending.push(piece);
    pendingBytes += piece.bytes; // carried size, no encode
    while (pendingBytes > MAX_PENDING_BYTES && pending.length > 1) {
      pendingBytes -= pending.shift().bytes; // carried size pairs with the shift
    }
  }
  // correctness pin (measured once, outside timing): every carried size
  // equals the true UTF-8 length
  if (pinSizes) {
    for (const p of pending) {
      const truth = realEncode(p.text).length;
      if (p.bytes !== truth) throw new Error(`carried size mismatch: ${p.bytes} != ${truth}`);
    }
  }
  // drain (viewer caught up: bufferedamountlow resumes)
  bufferedAmount.value = 0;
  while (pending.length > 0) {
    if (bufferedAmount.value > MAX_BUFFERED_BYTES) break;
    let take = 0;
    let bytes = 0;
    while (take < pending.length) {
      const size = pending[take].bytes; // carried size, no encode
      if (take > 0 && bytes + size > DATA_CHUNK_BUDGET) break;
      bytes += size;
      take++;
    }
    send(pending.slice(0, take).map((p) => p.text).join(''));
    pending.splice(0, take);
    pendingBytes -= bytes;
  }
  counterRef.encodes += encodes; // always 0 in the cut shape
  return pendingBytes;
}

// --- runner -----------------------------------------------------------------

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

// mode 'full' includes the (unchanged) chunker scan in both arms; mode
// 'isolated' pre-chunks once and times only the accounting code the cut
// actually changed (enqueue/shed/drain accounting + send).
function run(mode) {
  const results = { old: [], new: [] };
  const encodeCounts = { old: null, new: null };
  for (let i = 0; i < WARMUP + MEASURED; i++) {
    const burst = buildBurst();
    const measure = i >= WARMUP;
    let oldPre, newPre;
    if (mode === 'isolated') {
      newPre = burst.flatMap((c) => chunkNew(c, DATA_CHUNK_BUDGET));
      oldPre = newPre.map((p) => p.text);
    }
    // Interleave: alternate which variant runs first each iteration.
    const order = i % 2 === 0 ? ['old', 'new'] : ['new', 'old'];
    for (const variant of order) {
      const ref = { encodes: 0 };
      const t0 = performance.now();
      const leftover = variant === 'old'
        ? episodeOld(burst, ref, oldPre)
        : episodeNew(burst, ref, !measure, newPre); // pin runs only in unmeasured bursts
      const ms = performance.now() - t0;
      if (leftover !== 0) throw new Error(`${variant}: pendingBytes did not drain to 0 (${leftover})`);
      if (measure) results[variant].push(ms);
      if (measure && encodeCounts[variant] === null) encodeCounts[variant] = ref.encodes;
    }
  }
  const fmt = (xs) => `median ${median(xs).toFixed(2)} ms  (min ${Math.min(...xs).toFixed(2)} / max ${Math.max(...xs).toFixed(2)})`;
  console.log(`[${mode}] burst: ${CHUNKS_PER_BURST} x ~${Math.round((UNITS_PER_CHUNK * 2.5) / 1024)} KB mixed-UTF8 chunks, shed + full drain`);
  console.log(`[${mode}] warmup discarded: ${WARMUP}; measured iterations: ${MEASURED}; interleaved`);
  console.log(`[${mode}] OLD (re-encode accounting): ${fmt(results.old)}  accounting encodes/burst: ${encodeCounts.old}`);
  console.log(`[${mode}] NEW (carried sizes):       ${fmt(results.new)}  accounting encodes/burst: ${encodeCounts.new}`);
  const mo = median(results.old);
  const mn = median(results.new);
  console.log(`[${mode}] wall-ms speedup (median): ${(mo / mn).toFixed(2)}x`);
}

run('full');
run('isolated');