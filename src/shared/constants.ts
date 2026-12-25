/**
 * The Reload Main Window chord, shared by the two planes that must agree on it
 * (audit row 99): `menu.ts` prints it on the menu item (display-only —
 * `registerAccelerator: false`, so the native bar claims no key) and
 * `shortcuts.ts` binds it for real as the `reload-main-window` shortcut.
 * `CmdOrCtrl` renders ⌘ on macOS / Ctrl elsewhere on BOTH sides, and
 * Cmd+Shift+R is deliberately NOT used: that chord already belongs to the
 * browser-tab hard reload (`browser-hard-reload`).
 */
export const RELOAD_MAIN_WINDOW_ACCELERATOR = 'CmdOrCtrl+Shift+F5';

/** Glob patterns for files to exclude from large-file scanning. */
export const DEFAULT_SCAN_IGNORE = [
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'Gemfile.lock',
  'Cargo.lock',
  'composer.lock',
  'poetry.lock',
  'go.sum',
  'Pipfile.lock',
  'uv.lock',
  '*.min.js',
  '*.min.css',
  '*.bundle.js',
  '*.generated.*',
];

/** Directories to exclude from large-file alerts (never worth splitting). */
export const EXCLUDED_DIRECTORIES = [
  'node_modules',
  'dist',
  'build',
  'out',
  '.next',
  'coverage',
];

/** Extra glob patterns to exclude from large-file alerts (beyond DEFAULT_SCAN_IGNORE). */
export const EXTRA_ALERT_IGNORE = [
  '*.map',
  '*.wasm',
  '*.pb',
  '*.bundle.*',
];

/**
 * The key Claude Code sets on `tool_response.file` when a `Read` came back
 * truncated at the token cap. As of 2.1.238 such a read *succeeds* rather than
 * failing, so this flag is the only signal — the old
 * `exceeds maximum allowed tokens` error text no longer exists.
 *
 * This name is owned by Claude Code. Do not rename it to something friendlier;
 * it must match the payload exactly.
 */
export const TOKEN_TRUNCATION_KEY = 'truncatedByTokenCap';

/**
 * Prefix FineVibe writes on the synthetic `.toolfailure` record it derives from
 * that flag, and which `large-file-detector.ts` matches on. Owned by us, so it
 * is safe to reword — kept separate from TOKEN_TRUNCATION_KEY precisely so a
 * reword cannot silently break the payload lookup.
 */
export const TOKEN_TRUNCATION_SENTINEL = 'read-truncated-by-token-cap';

/**
 * How long an in-flight-work signal is trusted before a session is completed
 * anyway, in ms.
 *
 * Feeds the renderer backstop: when a Stop resolves to 'working' the
 * renderer arms STOP_FALLBACK_MS (= this value) to complete the session if no
 * further signal arrives, covering a lost SubagentStop. It is ALSO the
 * dead-pid fallback window in src/main/pi-subagent-runs.ts (a pi-subagents run
 * whose pid is gone is aged out on this 10-min window). The hook-side Stop
 * writer uses neither: STOP_STALE_MS (src/main/hook-commands.ts, 60 min) is a
 * separate window for aging out `<sid>.subagents` entries.
 */
export const STOP_INFLIGHT_TRUST_MS = 600000;

/**
 * `pty:exit` exitReason sentinel for a session whose launch was REJECTED
 * before a PTY ever existed (unsupported launch flags/env, Claude profile
 * keychain isolation unavailable). `spawnPty` writes the actionable reason
 * into the pane with `pty:data` and then fires its exit callback, so the
 * renderer receives a message and an exit in the same turn: destroying the
 * terminal there makes the "remove these options" text unreadable, and
 * archiving the row renders a crash badge plus a desktop crash notification
 * for a process that never ran.
 *
 * Producer: `spawnPty` (src/main/pty-manager.ts), forwarded verbatim by the
 * `pty:create` exit callback. Consumer: the renderer's `pty:exit` handler,
 * which keeps the pane (no destroy, no crash archive, no crash notification)
 * when `isSpawnRejectedExitReason()` is true.
 */
export const SPAWN_REJECTED_EXIT_REASON = 'spawn-rejected';

/** True when a `pty:exit` reason marks a pre-spawn rejection, not a process exit. */
export function isSpawnRejectedExitReason(exitReason?: string): boolean {
  return exitReason === SPAWN_REJECTED_EXIT_REASON;
}

/** The fork's GitHub Discussions: the sidebar card opens this page, main polls its `.atom` feed. */
export const DISCUSSIONS_BASE_URL = 'https://github.com/leo-3889/finevibe/discussions';
export const DISCUSSIONS_SORT_QUERY = '?discussions_q=sort:date_created';
