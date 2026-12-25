// Renderer A/B harness: loads two built renderer dirs in turn in a hidden window with a
// STUBBED `window.finevibe`, so no CLI, no user state and no hook file is ever touched.
// Run: npx electron dev/perf/renderer-ab.js <rendererDirA> <rendererDirB> [runs=12] [scenario.js]
// Each run is a fresh in-memory session (no HTTP/code cache carry-over); A and B alternate,
// and which goes first alternates too. The first pair is discarded as warmup.
// BENCH_CODECACHE / BENCH_READFILE / BENCH_REQUESTS / BENCH_VERBOSE: see below.
// METRIC lines: fcp / init (reportBoot) / any number the scenario script resolves with.
'use strict';
const { app, BrowserWindow, protocol, net, session } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'finevibe-bench-'));
const cleanup = () => { try { fs.rmSync(SCRATCH, { recursive: true, force: true }); } catch { /* best effort */ } };
process.on('exit', cleanup);
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { cleanup(); process.exit(1); });
app.setPath('userData', path.join(SCRATCH, 'ud'));

const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const dirs = { A: path.resolve(args[0]), B: path.resolve(args[1]) };
const RUNS = Number(args[2] || 12);
const scenario = args[3] ? fs.readFileSync(args[3], 'utf8') : null;
const PRELOAD = path.join(__dirname, 'renderer-ab-preload.js');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.md': 'text/plain' };

// BENCH_CODECACHE=B (or A, or AB) serves that side over a scheme with V8 code caching on. Sessions are
// then persistent per side, and three warmup pairs run: Chromium writes the cache on a repeat load.
const CACHED = process.env.BENCH_CODECACHE || '';
const WARMUP = CACHED ? 3 : 1;
const privileges = { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true };
protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges }, { scheme: 'appc', privileges: { ...privileges, codeCache: true } }]);
// BENCH_READFILE=B answers that side with fs.readFile instead of net.fetch(file://).
const READFILE = process.env.BENCH_READFILE || '';

let n = 0;
async function run(label) {
  const scheme = CACHED.includes(label) ? 'appc' : 'app';
  const ses = session.fromPartition(CACHED ? `persist:bench-${label}` : `bench-${++n}`);
  const t0 = Date.now();
  if (ses.protocol.isProtocolHandled(scheme)) ses.protocol.unhandle(scheme);
  ses.protocol.handle(scheme, async (req) => {
    if (process.env.BENCH_REQUESTS) console.log(`REQ ${label} +${Date.now() - t0} ${new URL(req.url).pathname}`);
    const file = path.join(dirs[label], new URL(req.url).pathname);
    if (!fs.existsSync(file)) return new Response('', { status: 404 });
    // The serve-time crash-capture tokens are stripped: they need main's nonce code.
    if (file.endsWith('.html')) {
      const html = fs.readFileSync(file, 'utf8').replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, '').replace(/__FV_CRASH_SCRIPT__/g, '');
      return new Response(html, { headers: { 'content-type': 'text/html' } });
    }
    if (READFILE.includes(label)) return new Response(await fs.promises.readFile(file), { headers: { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' } });
    const f = await net.fetch(pathToFileURL(file).toString());
    return new Response(f.body, { headers: { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' } });
  });
  // Offline: the renderer polls GitHub feeds; a benchmark must not.
  ses.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_d, cb) => cb({ cancel: true }));
  const win = new BrowserWindow({
    width: 1400, height: 900, show: true, x: -3000, y: 0, focusable: false, skipTaskbar: true,
    webPreferences: { session: ses, preload: PRELOAD, contextIsolation: false, sandbox: false, backgroundThrottling: false },
  });
  // BENCH_PROFILE=<file.cpuprofile>: CPU profile of side B's last run: of the scenario when
  // there is one, else of the page load (that run reports a timeout; the profile is fine).
  const profile = process.env.BENCH_PROFILE && label === 'B';
  const startProfile = async () => {
    win.webContents.debugger.attach('1.3');
    await win.webContents.debugger.sendCommand('Profiler.enable');
    await win.webContents.debugger.sendCommand('Profiler.start');
  };
  if (profile && !scenario) {
    await win.loadURL('about:blank'); // the profiler needs a live renderer to attach to
    await startProfile();
  }
  const errors = [];
  win.webContents.on('console-message', (e) => { if (e.level === 'error' || process.env.BENCH_VERBOSE) errors.push(e.message.slice(0, 400)); });
  const out = await Promise.race([
    win.loadURL(scheme + '://finevibe/index.html').then(() => win.webContents.executeJavaScript('window.__bench.done')),
    new Promise((r) => setTimeout(() => r({ timeout: true }), 15000)),
  ]);
  if (profile && scenario) await startProfile();
  if (scenario && !out.timeout) Object.assign(out, await win.webContents.executeJavaScript(`(async()=>{${scenario}\n})()`));
  if (profile) fs.writeFileSync(process.env.BENCH_PROFILE, JSON.stringify((await win.webContents.debugger.sendCommand('Profiler.stop')).profile));
  win.destroy();
  return { out, errors };
}

const med = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2; };
const q = (xs, p) => [...xs].sort((a, b) => a - b)[Math.round((xs.length - 1) * p)];

function report() {
  for (const k of Object.keys(got.A)) {
    for (const l of ['A', 'B']) {
      const xs = (got[l][k] || []).filter((v) => v !== undefined);
      if (xs.length) console.log(`METRIC ${k}_${l}=${med(xs).toFixed(2)} iqr=${q(xs, 0.25).toFixed(2)}-${q(xs, 0.75).toFixed(2)} range=${Math.min(...xs).toFixed(2)}-${Math.max(...xs).toFixed(2)} n=${xs.length}`);
    }
    // Paired: A and B of one pair ran back to back, so load on the box cancels out.
    // `wins` is a sign test: 12 of 16 is p<0.05 one-sided, 10 of 16 is noise.
    const d = (got.A[k] || []).map((a, i) => a - (got.B[k] || [])[i]).filter(Number.isFinite);
    if (d.length) console.log(`METRIC ${k}_saved=${med(d).toFixed(2)} iqr=${q(d, 0.25).toFixed(2)}-${q(d, 0.75).toFixed(2)} wins=${d.filter((x) => x > 0).length}/${d.length}`);
  }
}

// Hard stop: a wedged window must not leave an Electron process behind.
const deadline = Number(process.env.BENCH_DEADLINE_S || 150) * 1000;
setTimeout(() => { console.error(`bench: deadline (${deadline / 1000}s) reached`); report(); cleanup(); process.kill(process.pid); }, deadline);

const got = { A: {}, B: {} };
app.on('window-all-closed', () => { /* windows are recreated per run */ });
app.whenReady().then(async () => {
  for (let i = 0; i < RUNS + WARMUP; i++) {
    for (const label of i % 2 ? ['A', 'B'] : ['B', 'A']) {
      const { out, errors } = await run(label);
      if (out.timeout) { console.error(`bench: ${label} run ${i} timed out`); continue; }
      if (i < WARMUP) { if (i === 0) console.log(label, JSON.stringify(out), errors.slice(0, 6).join('\n   ')); continue; }
      for (const [k, v] of Object.entries(out)) if (typeof v === 'number') (got[label][k] ??= [])[i - WARMUP] = v;
    }
  }
  report();
  app.exit(0);
}).catch((e) => { console.error(e); app.exit(1); });
