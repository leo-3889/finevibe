import { fileURLToPath } from 'url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    // Cap forks workers. The default pool spawns cores-1 workers, and on this
    // Windows host 7 of 173 workers timed out *at startup* (2026-10-18): those
    // files never ran, yet the run reported 166 passed. The cap is the fix;
    // raising testTimeout alone just hides the same startup timeout longer.
    // Vitest 4 removed `poolOptions`: nesting `maxWorkers` there is silently
    // ignored (it only prints a DEPRECATED warning), so the cap must be
    // top-level to have any effect.
    pool: 'forks',
    maxWorkers: 4,
    // 174 files run in parallel; the heaviest legitimate suites (jsdom
    // file-reader with 200k lines, sidebar module import) take 2-3s alone and
    // cross vitest's 5s default on a loaded Windows machine — they flip red
    // under contention without any regression. 15s keeps real hangs failing.
    testTimeout: 15_000,
    environment: 'node',
    // `.flake-tmp/` is a local snapshot scaffold (untracked, undeletable on
    // this host). Its copies of `src/**` are real `.test.ts` files: left in
    // discovery they double every path-filtered run's counts and re-report
    // stale sources as failures.
    // `src/e2e/**` launches the real Electron app and is container-only
    // (Dockerfile.e2e): the default suite stays a unit suite.
    exclude: ['**/node_modules/**', '**/.flake-tmp/**', '**/dist/**', 'src/e2e/**'],
    // P1-6: afterEach backstop restoring any leaked console spy before the
    // file tears down (see test/console-guard.ts).
    setupFiles: [fileURLToPath(new URL('./test/console-guard.ts', import.meta.url))],
    alias: {
      // Under plain Node the real `electron` module exports only the path of its
      // binary (and throws when that binary is missing), so `BrowserWindow` and
      // friends are undefined. Redirect it to a test stub for suites that transitively load a module
      // which value-imports from 'electron' (e.g. hook-status.ts).
      electron: fileURLToPath(new URL('./test/electron-stub.ts', import.meta.url)),
    },
    coverage: {
      provider: 'v8',
      reporter: ['text', 'text-summary', 'html', 'lcov'],
      reportsDirectory: 'coverage',
      include: [
        'src/main/**/*.ts',
        'src/preload/**/*.ts',
        // P2-12 widened the map to the renderer component tree (the highest-risk
        // unmeasured surface: board/pane/modal state); row 19 widened it to the
        // whole renderer (state/, lib/, index/, keybindings) so the floor covers
        // every renderer file a DOM suite can reach. The report is expected to be
        // noisy — the floor in `thresholds` is what enforces, not the map.
        'src/renderer/**/*.ts',
      ],
      exclude: [
        'src/main/mcp-ipc-handlers.ts',
        'src/main/menu.ts',
        'src/main/mcp-client.ts',
        'src/renderer/index.ts',
        // Boot wiring for the served-page early-crash handoff (row 16): one
        // array drain, exercised by early-crash.test.ts; index.ts itself is
        // excluded above for the same reason.
        'src/renderer/early-crash.ts',
        'src/renderer/keybindings.ts',
        'src/renderer/notification-sound.ts',
        'src/renderer/git-status.ts',
      ],
      // The coverage floor: a ratchet, raised as coverage grows and never lowered.
      // `test:coverage` is the one suite run of each CI leg (checks.yml), of release.yml's
      // `prepare` job (release and artifacts_only dev build) and of `npm run test:gates`,
      // so a breach is red in all three.
      thresholds: {
        // Measured 2026-12-24 over the full suite on Windows: statements 82.23 /
        // branches 74.47 / functions 78.95 / lines 84.77, at 4871 tests. The floor
        // sits about one point under that, in integers: v8 drifts ~0.02 pp run to
        // run and platform branches make the other CI legs differ a little.
        // The branch gap is spread thin across every conditional rather than
        // sitting in untested files, so covering whole modules will not close it.
        // By area (2026-12-06): main 88.8% lines, renderer 65.4% (205 files),
        // and src/preload is fully bridged under test - preload.ts 100% lines
        // (row 22's surface walk) and browser-tab-preload.ts 98.5% lines /
        // 100% functions (row 22's guest-command test; the tail is the
        // pointer-guard branches). The preload share is now at its practical
        // ceiling: the remaining branches are jsdom-unreachable canvas paths.
        statements: 81,
        branches: 73,
        functions: 78,
        lines: 84,
      }
    },
  },
});
