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
    exclude: ['**/node_modules/**', '**/.flake-tmp/**', '**/dist/**'],
    // P1-6: afterEach backstop restoring any leaked console spy before the
    // file tears down (see test/console-guard.ts).
    setupFiles: [fileURLToPath(new URL('./test/console-guard.ts', import.meta.url))],
    alias: {
      // CI installs with ELECTRON_SKIP_BINARY_DOWNLOAD=1, so importing the real
      // `electron` module throws ("Electron failed to install correctly").
      // Redirect it to a test stub for suites that transitively load a module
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
      // Row 19 floor, measured 2026-10-28 over the full suite (`npm run test:coverage`).
      // A ratchet: raise these as coverage grows, never lower them. `test:coverage` is
      // the only gate that reads them; ci.yml's final `Coverage floor` step runs it on
      // every PR, so a breach is red in CI too. The flaky win32 suite (queue OPEN-4)
      // can redden that same job without the floor being the cause.
      thresholds: {
        // Measured 2026-12-06 over the full suite with the map above, rounded
        // DOWN, so this is a floor and not an aspiration: raise it as coverage
        // grows, never lower it (v8 drifts ~0.02 pp run to run, hence integers).
        // Measured now: statements 79.16 / branches 71.77 / functions 76.35 /
        // lines 81.53, at 4745 tests. Raised twice on 2026-12-06: first from
        // 71/64/69/73 by covering the seven components that sat at 0%, then to
        // 77/69/75/80, then to these by cutting 235 uncovered branch arms in
        // mcp-inspector, session-inspector and file-reader. Lines crossed the
        // owner's 80% target on the first raise. Branches at 71.77 is the
        // honest gap and is spread thin across every conditional rather than
        // sitting in untested files, so it will not close by covering whole
        // modules: 80% needs 1,373 more arms and the 14 largest-branch files
        // hold 1,396 uncovered between them.
        // By area: main 88.8% lines, renderer 65.4% (205 files),
        // and src/preload is fully bridged under test - preload.ts 100% lines
        // (row 22's surface walk) and browser-tab-preload.ts 98.5% lines /
        // 100% functions (row 22's guest-command test; the tail is the
        // pointer-guard branches). The preload share is now at its practical
        // ceiling: the remaining branches are jsdom-unreachable canvas paths.
        statements: 79,
        branches: 71,
        functions: 76,
        lines: 81,
      }
    },
  },
});
