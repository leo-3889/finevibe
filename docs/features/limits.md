# Numeric limits and coverage gaps

> **Read this when** you need the value of a cap, timeout, TTL or size limit (Appendix A is the canonical index of limits), or which modules lack direct tests.
> Part of the [feature reference](../FEATURES.md) (Appendix A, Appendix B). Each row: behavior, owning module(s), tests, notes. `UNTESTED` = no test file exercises the module directly.

## Appendix A — Cross-cutting numeric limits

**This appendix is the canonical index of the numeric limits the docs repeat.** The
number lives here once; the doc that needs it points at this appendix instead of
restating it, because a constant stated in three files is a constant that drifts. When a
limit changes: fix the code, fix its row here, and leave the other docs' pointers alone.

Cite it as `[FEATURES.md Appendix A](#appendix-a--cross-cutting-numeric-limits)`
from the other contract docs (that anchor is stable: the heading text is part of the
contract, do not rename it). Limits are code constants, not Preferences. **Owner** is the
module that owns the constant; **Also stated in** names the docs that repeat the value
today — those are the ones to trim on the next touch of the row.

| Limit | Value | Owner | Also stated in |
|---|---|---|---|
| Session name / project name | ≤ 60 / ≤ 80 chars | `state.ts:90-91` | §1, §2 |
| Tab group dwell / members / palette / name | 450 ms (`TAB_GROUP_DWELL_MS`) / ≤ 12 / 6 colors / ≤ 60 chars | `state/tab-group-state.ts`, `MAX_SESSION_NAME_LENGTH` | §1, [session lifecycle](../session-lifecycle.md) |
| Tab-strip arrow reserve / step | 52 px (`ARROW_RESERVE_PX`) / max(120 px, 60 % of strip) | `components/tab-bar/tab-scroll.ts:54` | §1 |
| Paste text bound | 8 Mi chars (`PASTE_TEXT_MAX_CHARS`) | `src/main/ipc-handlers.ts:909` | §1, [performance](../performance.md) |
| Selection-copy budget | 256 Ki chars (`SELECTION_COPY_BUDGET_CHARS`) | `components/terminal-utils.ts:538` | §1, [performance](../performance.md) |
| Sidebar width | 150–500 px | `components/sidebar.ts:50-51` | §2 |
| File preview page | 2 000 lines / 128 Ki chars (JS string length) | `file-preview.ts:1-2` | §2, [performance](../performance.md) |
| Zoom steps | 0.75–2.0, fixed set | `zoom.ts:5` | §8 |
| Session history cap / panel rows shown | 500 / 50 | `state/session-archive.ts:4`, `components/session-history.ts:8` | §4, [session lifecycle](../session-lifecycle.md) |
| Inspector / hook-event retention | 2 000 events · 64 Ki chars per event · 2 Mi chars per session (JS string lengths) | `session-inspector-state.ts:6-8` | §1, §19, [performance](../performance.md), [session lifecycle](../session-lifecycle.md) |
| Nav history ring | 50 | `state/nav-history.ts:1` | §16 |
| Insight snapshots / readiness history / dismissed ids | 50 / 30 / 200 | `state/insights-state.ts:3-4,7` | §11 |
| Star prompt threshold | 10 sessions | `components/star-prompt-dialog.ts:7` | §16 |
| Big-initial-context threshold | 15 % | `insights/big-initial-context.ts:4` | §11 |
| Default context window | 200 000 tokens | `session-context.ts:10` | §12 |
| Board DnD drag threshold | 5 px | `components/board/board-dnd.ts:8` | §3 |
| Board caps | 50 columns / 2 000 tasks / 100 tags per board (add paths refuse beyond) | `board-state.ts:8-10` | §3, [performance](../performance.md) |
| Board default columns / tag colors | 4 (Backlog/Ready/Running/Done) / 8 fixed | `state/persistence.ts:13-19`, `board-state.ts:286` | §3 |
| Git panel files | max 100 | `components/git-panel.ts:8` | §21 |
| Debug events | max 500 | `components/debug-panel.ts:13` | §16 |
| GitHub member cache TTL / fetch timeout | 1 h / `AbortSignal.timeout(15 000)` on every contents + download fetch | `components/team/github-fetcher.ts:11,15` | §7 |
| Discussions poll / concurrent fetches | 1 h / one feed fetch in flight | `discussions-badge.ts:10,19` | §7 |
| GitHub widgets poll / backoff / visibility refresh | `max(60 s, refreshSeconds)` / gh-failure ×2, cap 30 min / ≥ 30 s apart | `widgets/github-widgets.ts:17,22` | §11 |
| Share crypto | PBKDF2 100 000 iters, 16-B salt, 12-B IV | `sharing/share-crypto.ts:11-13` | §7, [security boundaries](../security-boundaries.md) |
| Locales | en + zh-CN, 28 namespaces each, key-for-key parity (zh-CN falls back to English on any future gap); the parity gate is `src/renderer/i18n.test.ts` (`locale parity (locales/*.json)`) — the gate IS the claim, no key count is maintained | `src/renderer/i18n.test.ts` | §9 |
| Folder watches | 2 000 per main process, least-recently-watched evicted | `src/main/file-watcher.ts:15` | [performance](../performance.md), [session lifecycle](../session-lifecycle.md) |
| Local watcher / poll cadence | 2 s (`POLL_INTERVAL_MS`); hook-status push window 150 ms, 30 s safety net, 2 s with a dead watcher | `src/main/file-watcher.ts:25`, `src/main/pi-compatible-session-watcher.ts:84`, `src/main/hook-status.ts` (`PUSH_DEBOUNCE_MS`, `SAFETY_NET_POLL_MS`, `WATCHER_DOWN_POLL_MS`) | [performance](../performance.md), [session lifecycle](../session-lifecycle.md), [HOOKS §Delivery timing](../../HOOKS.md#delivery-timing-contract) |
| Pi/OMP listing cache | reused while dir mtime is clean; refetched past 30 s | `src/main/pi-compatible-session-watcher.ts` | [performance](../performance.md), [session lifecycle](../session-lifecycle.md) |
| Launch-dir retention / prune scan cap | 30 days (`LAUNCH_SESSION_RETENTION_MS`, transcript-less dirs only; a dir holding a `*.jsonl` is never pruned) / 200 entries per pass (`PRUNE_SCAN_LIMIT`), oldest-dirs-first past the cap | `src/main/launch-session-dir.ts:166,173` | [performance](../performance.md), [session lifecycle](../session-lifecycle.md) |
| Codex meta cache / `.zst` meta cap | 256 entries FIFO (`MAX_META_CACHE_ENTRIES`) / 8 MiB (`MAX_COMPRESSED_META_FILE_BYTES`) | `src/main/codex-session-watcher.ts:61,70` | [performance](../performance.md), [session lifecycle](../session-lifecycle.md) |
| Codex scan cadence | 500 ms watch debounce, 2 s poll | `src/main/codex-session-watcher.ts` | [performance](../performance.md), [session lifecycle](../session-lifecycle.md) |
| Exit-marker read | 16 KiB tail, retried once at the 4 MiB cap, ≤ 32 crash-flush appends scanned | `src/main/providers/pi-compatible-transcripts.ts` | [session lifecycle](../session-lifecycle.md) |
| State save throttle | 300 ms leading-edge (main `saveState`) / 200 ms leading-edge (renderer persist) | `src/main/store.ts:21`, `src/renderer/state/persist-engine.ts:6` | [session lifecycle](../session-lifecycle.md) |
| Lead review note / charter | summary 400 chars (`LEAD_REVIEW_SUMMARY_MAX_CHARS`), boardless verdict history 50 (`LEAD_REVIEW_HISTORY_MAX`), charter 4 KiB UTF-8 (`LEAD_CHARTER_MAX_BYTES`) | `src/shared/types.ts` | §3, §2 (Project CRUD), [session lifecycle](../session-lifecycle.md)
| Lead review run (I3) | digest 16 KiB UTF-8 (`LEAD_REVIEW_DIGEST_MAX_BYTES`), review run timeout 120 s then SIGKILL (`LEAD_REVIEW_TIMEOUT_MS`), output 256 KiB (`LEAD_REVIEW_OUTPUT_MAX_BYTES`), reviewed-session ledger 500 (`LEAD_REVIEWED_SESSIONS_MAX`) | `src/main/lead-review.ts` | §3, [session lifecycle](../session-lifecycle.md), [provider contracts](../provider-contracts.md) |
| Title/transcript read windows | head 8 KiB (`HEADER_READ_BYTES`), tail 16 KiB (`TAIL_READ_BYTES`) | `src/main/providers/pi-compatible-transcripts.ts:32,73` | [performance](../performance.md), [session lifecycle](../session-lifecycle.md) |
| Disk-health preflight | 200 MiB low-water, 60 s interval, transition-only push | `src/main/disk-health.ts` | §27 |
| App log file | 5 MiB active + one 5 MiB `.1` backup, sink disabled on any write error; exact-repeat console throttle | `src/main/log-file.ts`, `src/main/log-throttle.ts` | [performance](../performance.md) |
| Auto-updater cadence | first check 10 s after start, then every 4 h | `src/main/auto-updater.ts` | §28, [packaging](../packaging.md) |
| Singletons | one terminal instance per session id; one shell terminal per project; one preferences modal; one alert banner; one context menu at a time | — | §1, §8, §10, §16 |

The per-feature tables in Parts I/II still state the limit a feature enforces where the
behavior is described (a reader of §1 needs the paste bound at §1). This appendix is the
index they all resolve to, and the only place a value is *maintained*.

## Appendix B — Coverage gaps (modules without direct tests)

Consolidated UNTESTED list (main-side modules with no direct test file)

What the coverage command measures: `npm run test:coverage` instruments `src/main/**`, `src/preload/**` **and `src/renderer/**`** (`vitest.config.ts:41-50`; the renderer was added by P2-12 and widened to the whole renderer tree by row 19), with `src/main/mcp-ipc-handlers.ts`, `src/main/menu.ts`, `src/main/mcp-client.ts`, `src/renderer/index.ts`, `src/renderer/early-crash.ts`, `src/renderer/keybindings.ts`, `src/renderer/notification-sound.ts` and `src/renderer/git-status.ts` excluded explicitly (`:51-63`) — boot wiring no DOM suite can reach. The map is deliberately wider than what enforces: the `thresholds` block (`:69-84`) is the gate, the map only decides what is measured, so a renderer regression CAN fail the floor. Discovery for `npx vitest run` is every `*.test.ts` outside `node_modules`, `.flake-tmp` and `dist` (`:26`), on 4 forks workers (`:14-15`), 15 s per test (`:20`), with `test/console-guard.ts` loaded per file (`:29`) restoring any console spy still mocked after a test — the structural fix for a fully green run exiting 1.

`src/main/close-state.ts`, `src/main/provider-config-utils.ts`, `src/main/frontmatter.ts` (renderer copy tested), `src/main/providers/provider.ts` (types), `src/main/providers/transcript-utils.ts` (indirect via search tests), `src/main/providers/pi-transcripts.ts`, `src/main/providers/omp-transcripts.ts` (indirect via provider tests), `src/main/chrome-import/decrypt.ts` (`main.ts`'s single-instance gate is tested by `main-single-instance.test.ts`; the `chromeImport:*` handlers are auto-stubbed in `ipc-handlers.test.ts`). P2-121 trims (verified 2026-11-03): `src/main/menu.ts` (`src/main/menu.test.ts`), `src/main/platform.ts` (`src/main/platform.test.ts`), `providers/claude-version.ts` (`claude-version.test.ts`, per Appendix B), `readiness/checkers/instruction-file-checks.ts` (`instruction-file-checks.test.ts`), `chrome-import/decrypt-win.ts` (`decrypt-win.test.ts`) all have direct tests; `prerequisites.ts` and `mcp-ipc-handlers.ts` have tests and are coverage-excluded, so they no longer appear here.

Renderer modules marked `UNTESTED` appear in the Part I tables; the largest clusters (re-measured 2026-10-28): flow-picker, inspect mode/send menu, `zoom.ts`, the sessions/favorite-sessions/top-files/readiness/team widget files, the general/appearance/browser/shortcuts/help preference sections, `components/disk-health-banner.ts`, team-view/member-card/member-modal, and the state-ui/inspector view bodies. Join dialog, flow recording, notification sound, debug panel, update banner, quick-open, file-viewer, member-sessions modal, kanban/provider-tools/usage-stats widgets, `components/kanban/pane.ts`, `components/project-tab/pane.ts`, `components/team/pane.ts`, `components/browser-tab/pane.ts` and `modal-shell.ts` gained direct tests since the 2026-10-20 sweep. (tab-list's context menu and tab groups gained direct DOM tests in `components/tab-bar/tab-list.test.ts`.)
