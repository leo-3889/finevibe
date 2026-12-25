'use strict';
// OPEN-25 + OPEN-26 A/B harness (docs/performance-protocol.md gate: interleaved,
// warmup discarded, median+spread, difference must exceed spread).
//
// Leg A (OPEN-25, session-transcript-sync): N=25 restored (titleOnly) tabs whose
// transcript NEVER resolves; fake getTranscriptPath does a real readdirSync tree
// scan (~ms, matched to the audit's 5.6-7.4 ms/miss). Metric: scans executed +
// their wall ms inside a fixed 4.5 s window (2+ poll ticks) after registration.
//   baseline  = _setJitterSourceForTesting(() => 0)  -> exact old math
//               (all deadlines aligned: every tick re-runs all N scans)
//   candidate = module default Math.random jitter + 30 s restored stagger
//
// Leg B (OPEN-26, session-deep-search): one provider walking a real 30x10-file
// tree per discovery; K=8 simulated keystroke searches of the SAME query.
//   baseline  = Date.now offset advanced +60 s before each search -> the memo
//               always expired -> old unmemoised re-walk per keystroke
//               (textCache deliberately stays warm in BOTH legs: only the
//               discovery memo differs, as in the old code)
//   candidate = real clock -> walk #1 cached, searches 2-8 hit the TTL memo
// Metric: discoverTranscripts call count + wall ms summed over the K searches.
//
// Run: node dev/perf/o25-o26-ab.js [--runs=N]
const fs = require('fs');
const os = require('os');
const path = require('path');
const esbuild = require('esbuild');

const APP_ROOT = path.resolve(__dirname, '..', '..');
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'finevibe-bench-'));
const cleanup = () => { try { fs.rmSync(SCRATCH, { recursive: true, force: true }); } catch { /* best effort */ } };
process.on('exit', cleanup);
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { cleanup(); process.exit(1); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const spread = (xs) => [Math.min(...xs), Math.max(...xs)];

// ---- stubs (registry/hook-status/lead-review/search-index/store) ----
globalThis.__bench = { provider: null, providers: [] };
const STUBS = {
  './providers/registry': `
export const getProvider = (id) => globalThis.__bench.provider(id);
export const getAllProviders = () => globalThis.__bench.providers;`,
  './hook-status': `
export const STATUS_DIR = ${JSON.stringify(path.join(SCRATCH, 'status'))};
export const writeCliSessionName = () => {};
export const writeStatus = () => {};`,
  './lead-review': `export const requestLeadReview = () => {};`,
  './session-search-index': `
export const readSearchIndex = async () => null;
export const writeSearchIndex = async () => {};
export const pruneSearchIndex = async () => {};`,
  '../store': `export const loadState = () => ({ profiles: [] });`,
};

async function bundle() {
  const entry = path.join(SCRATCH, 'entry.mjs');
  fs.writeFileSync(entry, `
export * from '${path.join(APP_ROOT, 'src/main/session-transcript-sync.ts').replaceAll('\\', '/')}';
export * from '${path.join(APP_ROOT, 'src/main/session-deep-search.ts').replaceAll('\\', '/')}';`);
  const out = path.join(SCRATCH, 'bundle.cjs');
  await esbuild.build({
    entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs',
    outfile: out, logLevel: 'silent',
    plugins: [{
      name: 'bench-stubs',
      setup(build) {
        build.onResolve({ filter: /.*/ }, (args) =>
          STUBS[args.path] ? { path: args.path, namespace: 'bench-stub' } : null);
        build.onLoad({ filter: /.*/, namespace: 'bench-stub' }, (args) => ({ contents: STUBS[args.path], loader: 'js' }));
      },
    }],
  });
  return require(out);
}

// ---- leg A: resolve-scan window ----
function buildScanTree(dirCount) {
  const root = path.join(SCRATCH, 'scan-tree');
  fs.rmSync(root, { recursive: true, force: true });
  for (let i = 0; i < dirCount; i++) {
    const d = path.join(root, 'proj-' + i);
    fs.mkdirSync(d, { recursive: true });
    for (let j = 0; j < 3; j++) fs.writeFileSync(path.join(d, 's' + j + '.jsonl'), 'x');
  }
  return root;
}

async function legA(mod, { mode, scanRoot, nSessions }) {
  const stats = { calls: 0, ms: 0 };
  globalThis.__bench.provider = () => ({
    meta: { capabilities: { selfTitles: true, polledStatus: true } },
    getTranscriptPath: () => {
      stats.calls++;
      const t0 = process.hrtime.bigint();
      for (const d of fs.readdirSync(scanRoot)) fs.readdirSync(path.join(scanRoot, d));
      stats.ms += Number(process.hrtime.bigint() - t0) / 1e6;
      return null; // never resolves
    },
    readSessionTitle: () => 't',
    readSessionStatus: () => 'working',
  });
  mod._resetTranscriptSyncForTesting(); // also restores Math.random
  if (mode === 'baseline') mod._setJitterSourceForTesting(() => 0);
  for (let i = 0; i < nSessions; i++) {
    mod.registerTranscriptSync('ui-' + i, 'omp', 'cli-' + i, '/proj', undefined, { titleOnly: true });
  }
  await sleep(4500); // >= 2 poll ticks
  mod._resetTranscriptSyncForTesting();
  return stats;
}

// ---- leg B: discovery memo ----
function buildSearchTree(projectCount, filesPerProject) {
  const root = path.join(SCRATCH, 'search-tree');
  fs.rmSync(root, { recursive: true, force: true });
  const files = [];
  for (let i = 0; i < projectCount; i++) {
    const d = path.join(root, 'proj-' + i, 'sessions');
    fs.mkdirSync(d, { recursive: true });
    for (let j = 0; j < filesPerProject; j++) {
      const f = path.join(d, 'sess-' + j + '.jsonl');
      fs.writeFileSync(f, 'nothing here matches\n');
      files.push(f);
    }
  }
  return { root, files };
}

async function legB(mod, { mode, searchTree, kSearches }) {
  const stats = { calls: 0, ms: 0 };
  const provider = {
    meta: { id: 'claude', displayName: 'Claude', binaryName: 'claude', capabilities: {}, defaultContextWindowSize: 0 },
    discoverTranscripts: async () => {
      const t0 = process.hrtime.bigint();
      const descriptors = [];
      // Real walk: recursive readdir over the tree, as a provider discovery does.
      const stack = [searchTree.root];
      while (stack.length) {
        const dir = stack.pop();
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          const p = path.join(dir, ent.name);
          if (ent.isDirectory()) stack.push(p);
          else if (ent.name.endsWith('.jsonl')) {
            descriptors.push({ cliSessionId: ent.name.replace(/\.jsonl$/, ''), transcriptPath: p, projectCwd: path.dirname(path.dirname(path.dirname(p))) });
          }
        }
      }
      stats.calls++;
      stats.ms += Number(process.hrtime.bigint() - t0) / 1e6;
      return { descriptors, complete: true, incompleteRoots: [] };
    },
    indexTranscript: async (p) => ({ text: 'nothing here matches', cwd: path.dirname(path.dirname(path.dirname(p))) }),
  };
  globalThis.__bench.providers = [provider];
  mod._resetForTesting();
  const realNow = Date.now.bind(Date);
  let clockOffset = 0;
  Date.now = () => (mode === 'baseline' ? realNow() + (clockOffset += 60_000) : realNow());
  try {
    for (let i = 0; i < kSearches; i++) await mod.searchSessions('zzzqq-no-match');
  } finally {
    Date.now = realNow;
  }
  return stats;
}

async function main() {
  // Protocol: warmup discarded (>= first three runs thrown away) -> discard the
  // global first 6 (3 per mode, interleaved), then record 5 per mode.
  const WARMUP_RUNS = 6;
  const RECORD_PER_MODE = 5;
  const mod = await bundle();

  const scanRoot = buildScanTree(150);
  const searchTree = buildSearchTree(30, 10);

  const a = { baseline: [], candidate: [] };
  const b = { baseline: [], candidate: [] };
  const total = WARMUP_RUNS + 2 * RECORD_PER_MODE;
  for (let i = 0; i < total; i++) {
    const mode = i % 2 === 0 ? 'baseline' : 'candidate'; // interleaved, never sequenced
    const wa = await legA(mod, { mode, scanRoot, nSessions: 25 });
    const wb = await legB(mod, { mode, searchTree, kSearches: 8 });
    if (i >= WARMUP_RUNS) {
      a[mode].push({ scans: wa.calls, scanMs: Math.round(wa.ms * 10) / 10 });
      b[mode].push({ walks: wb.calls, walkMs: Math.round(wb.ms * 10) / 10 });
    }
  }

  const results = { legA: a, legB: b, runs: { recordedPerMode: RECORD_PER_MODE, warmupDiscarded: WARMUP_RUNS } };
  const outJson = path.join(SCRATCH, 'results.json');
  fs.writeFileSync(outJson, JSON.stringify(results, null, 2));

  for (const leg of ['a', 'b']) {
    for (const mode of ['baseline', 'candidate']) {
      const key = leg === 'a' ? 'scans' : 'walks';
      const msKey = leg === 'a' ? 'scanMs' : 'walkMs';
      const rows = results[leg === 'a' ? 'legA' : 'legB'][mode];
      console.log(`RUNS open25_26_${leg}_${mode}=${rows.length}`);
      rows.forEach((r, i) => console.log(`RUN ${leg}/${mode}/${i} ${key}=${r[key]} ${msKey}=${r[msKey]}`));
      const [lo, hi] = spread(rows.map((r) => r[key]));
      const [mlo, mhi] = spread(rows.map((r) => r[msKey]));
      console.log(`METRIC o25o26_${leg}_${mode}_${key}_median=${median(rows.map((r) => r[key]))}`);
      console.log(`METRIC o25o26_${leg}_${mode}_${key}_spread=${lo}-${hi}`);
      console.log(`METRIC o25o26_${leg}_${mode}_${msKey}_median=${median(rows.map((r) => r[msKey]))}`);
      console.log(`METRIC o25o26_${leg}_${mode}_${msKey}_spread=${mlo}-${mhi}`);
    }
  }
  console.log(`RESULTS_JSON=${outJson}`);
}

main().catch((err) => { console.error(err); process.exit(1); });