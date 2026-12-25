// How long the main process is blocked by two launch steps.
// blocked_ms_*: the Claude hook gate
//   sync  = the pre-2026-12-24 path (`where claude` per call + `claude --version`, all execFileSync)
//   warm  = warmSupportedHookEvents() first, then the same two synchronous reads
// Read-only: resolves and version-probes the binary, installs nothing.
// Run (after npm run build): npx electron dev/perf/boot-probe-block.js [runs=8]
'use strict';
const { app } = require('electron');
const path = require('path');
const { monitorEventLoopDelay } = require('perf_hooks');
const dist = path.join(__dirname, '..', '..', 'dist', 'main', 'main');
const med = (xs) => [...xs].sort((a, b) => a - b)[xs.length >> 1];
app.whenReady().then(async () => {
  const cli = require(path.join(dist, 'claude-cli.js'));
  const ver = require(path.join(dist, 'providers', 'claude-version.js'));
  const rb = require(path.join(dist, 'providers', 'resolve-binary.js'));
  const pty = require(path.join(dist, 'pty-manager.js'));
  await pty.getFullPathAsync(); // boot has already warmed the PATH by this point
  const block = async (fn) => {
    ver.resetClaudeVersionCache();
    const h = monitorEventLoopDelay({ resolution: 1 });
    h.enable();
    await new Promise((r) => setTimeout(r, 30));
    await fn();
    await new Promise((r) => setTimeout(r, 30));
    h.disable();
    return h.max / 1e6;
  };
  const got = { sync: [], warm: [] };
  for (let i = 0; i <= Number(process.argv[2] || 8); i++) {
    for (const k of i % 2 ? ['sync', 'warm'] : ['warm', 'sync']) {
      const ms = await block(k === 'sync'
        ? () => { for (let n = 0; n < 2; n++) ver.getClaudeVersion(rb.resolveBinary('claude', { path: null })); }
        : async () => { await cli.warmSupportedHookEvents(); cli.getSupportedHookEvents(); cli.getSupportedHookEvents(); });
      if (i > 0) got[k].push(ms);
    }
  }
  // gitprobe_ms_*: the first git call with a cold PATH cache. sync = getFullPath(), what the
  // probe called before 2026-12-24; async = today's ensureGitProbe().
  const git = require(path.join(dist, 'git-status.js'));
  got.git_sync = []; got.git_async = [];
  for (let i = 0; i < 5; i++) {
    pty.resetPathCache();
    got.git_sync.push(await block(() => { pty.getFullPath(); }));
  }
  pty.resetPathCache();
  got.git_async.push(await block(() => git.getGitBinary())); // once per process: the probe is memoized
  for (const k of ['git_sync', 'git_async']) console.log(`METRIC ${k}=${med(got[k]).toFixed(1)} range=${Math.min(...got[k]).toFixed(1)}-${Math.max(...got[k]).toFixed(1)} n=${got[k].length}`);
  for (const k of ['sync', 'warm']) console.log(`METRIC blocked_ms_${k}=${med(got[k]).toFixed(1)} range=${Math.min(...got[k]).toFixed(1)}-${Math.max(...got[k]).toFixed(1)} n=${got[k].length}`);
  app.exit(0);
});
