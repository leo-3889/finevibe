# Session lifecycle

> **Read this when** changing session/PTY lifecycle code (spawning, killing, resuming, title adoption,
> transcript watchers, state persistence, Kanban sync) or debugging session behavior on Windows/ConPTY
>
> **Key facts**
> - Mode 9001 is monotonic per PTY: once any win32-input key record is written to a ConPTY PTY, bare ESC bytes
> are silently discarded forever; `win32-terminal-keys.ts` latches encoding at creation — never resume
> bare-ESC writes, or Escape dies ("arrows work, Escape dead").
> - Pi/Pi-Bolt/OMP transcripts live in the CLI's own default store (per launch-cwd folder, or the user's
> `sessionDir` override), so `pi -r` / `omp -r` list FineVibe sessions; ownership is REPORTED per tab by the
> session-report extension (`-e`, `src/main/session-report-extension.ts`) into the tab's launch dir, never
> inferred from the shared folder. Rows launched before 2026-12-10 had their transcript in a launch dir:
> Pi/Pi-Bolt ones are copied into the CLI store (P4, `src/main/legacy-transcript-copy.ts`; the original
> stays), OMP ones stay in place; a resume of such a row still carries `resumeSourceSessionId` (resolved via
> `resolveLaunchSessionDir`).
> - Starred projects preload restored CLI tabs with a `cliSessionId` in the background after boot (`src/renderer/components/tab-preload.ts`), at most 2 CLIs booting at once: a slot is held until the CLI has printed and gone quiet, exited or timed out; hidden tabs keep the existing auto-close-on-exit behavior.
> - `state.json` is written atomically (temp + fsync + rename, `src/main/store.ts writeFully`); a partial temp
> file must never replace a good file, and startup recovery must parse both `state.json` and its `.tmp`
> sibling, keeping the newer mtime.
> - `saveState` is a leading-edge throttle; the quit path must run `flushState()` to disarm the pending
> trailing write, or a timer fires after teardown during app-data cleanup.
> - A `killPty` arriving while `spawnPty` is pending must record a pending kill consumed right after
> registration, and every spawn path that returns without spawning clears the marker
> (`src/main/pty-manager.ts`).
> - A rejected launch (`LaunchSpecError`) never throws into IPC: paint the message via `onData` and report via
> `pty:exit` with the `SPAWN_REJECTED_EXIT_REASON` sentinel, keeping the pane open.
> - Kanban: a `completed` event while subagents are still running is held as `working`; a cancelled Pi/OMP
> turn (`stopReason: "aborted"`) reports `waiting`, never `completed`; closing an unfinished session only
> clears its live `sessionId`, it does not complete the task (`src/renderer/board-state.ts`,
> `src/main/providers/pi-compatible-transcripts.ts`).
> - POSIX hook-status writers must write `.status` atomically (tmp + mv, `src/main/hook-commands.ts`), because
> the poll re-reads only on mtime change — a `>` redirect can lose a status transition forever.

**Sections**
- [Windows keyboard encoding: ConPTY mode 9001](#windows-keyboard-encoding-conpty-mode-9001)
- [Mouse modes and the alt-screen wheel](#mouse-modes-and-the-alt-screen-wheel)
- [Hook inspector event ingestion](#hook-inspector-event-ingestion)
- [Pi / OMP launch session directories](#pi--omp-launch-session-directories)
- [Codex rollout attribution](#codex-rollout-attribution)
- [Session records, PTY ownership, and rejected launches](#session-records-pty-ownership-and-rejected-launches)

PTY exit, title adoption, Kanban sync, persistence and watchers. Every numeric constant
named here is a code constant; the cross-cutting caps are collected in
[FEATURES.md Appendix A](features/limits.md#appendix-a--cross-cutting-numeric-limits), which is
the canonical index — this doc states the behaviour, the appendix states the number.

## Windows keyboard encoding: ConPTY mode 9001

Terminal keyboard input tracks the CLI's DEC private mode 9001 requests. Once ANY win32-input key record has
been written to a ConPTY-backed PTY, ConPTY's input parser is armed for the lifetime of that PTY and silently
discards every later bare ESC byte — plain CSI and further records keep flowing, so the visible symptom is
"arrows work, Escape dead" (Escape-to-close in TUI menus like `/model` stops reaching the app). Mode 9001 is
therefore monotonic per PTY: `?9001l` is informational only, never a licence to resume bare-ESC writes. ConPTY
advertises `?9001h` as the very first output bytes of every fresh PTY, so local Windows panes (session
terminals, the project shell) latch at creation (`latched`); read-write remote panes latch only on a real
`?9001h` sighting relayed from the host through `writeRemoteData`, keyed by session id (`latchKey`), since the
host OS is unknown. The latch lives in module-level state keyed per PTY, so a handler attached to an
already-armed PTY (pane re-render, app reload, re-attach) starts encoded and cursor/navigation keys and Escape
keep going out as Windows key records, preserving modifiers — avoiding ConPTY turning OMP arrow sequences into
literal prompt characters and swallowing bare ESC. When mode 9001 was never sighted, xterm handles the keys
normally. `win32-terminal-keys.ts` owns this adapter. Select-only settings dialogs take keyboard focus from
the terminal when opened.

### The winpty fallback

The creation-time pre-arm assumes node-pty's ConPTY backend, its default on Windows. The winpty fallback
(reachable only through `CONPTY_DISABLE`) has no win32-input parser, so a record written there reaches the
child verbatim — it never delivered a bare ESC either, so Escape was already dead on that backend.

## Mouse modes and the alt-screen wheel

Mouse modes do not survive ConPTY in the other direction: ConPTY parses an app's `?1000h`/`?1002h`/`?1006h`
into console mouse mode and re-emits only what a legacy console app asked for, so a VT-native CLI's mouse
modes never reach xterm (verified on a pi-bolt PTY stream — `?1049h`, `?1004h`, `?2026h` pass, the mouse modes
do not). With no wheel reporting bound, xterm's alt-screen fallback sends an Up/Down arrow per notch, which
the CLI reads as prompt-history browsing: the input line cycles and the transcript stays put.
`terminal-wheel-scroll.ts` writes the SGR wheel report the terminal would have sent, only while the pane is in
the alternate buffer with `modes.mouseTrackingMode === 'none'`; panes where the modes do arrive (Linux/macOS
local, SSH) and Ctrl/Cmd/Shift+wheel stay with xterm, so Shift+wheel remains native scrollback.

## Hook inspector event ingestion

Hook inspector event ingestion is incremental: each turn reads at most 64 KiB, preserves partial JSONL records
and UTF-8 bytes, and schedules further backlog reads. Individual records over 64 KiB are skipped. Renderer
retention is bounded by both 2,000 events and 2 Mi characters per session. Closing a session cancels pending
ingestion continuations and releases its reader state.

*Numbers above (64 KiB read, 2 000 events, 2 Mi chars):
[Appendix A](features/limits.md#appendix-a--cross-cutting-numeric-limits).*

## Pi / OMP launch session directories

Pi/Pi-Bolt/OMP launches write their transcripts into the CLI's own default store:
`<agentDir>/sessions/<encoded launch cwd>/` (Pi: `--<cwd with / \ : as ->--`; OMP has its own
home/temp/absolute spellings), or a FLAT folder when the user sets `PI_CODING_AGENT_SESSION_DIR` (all three)
or a settings `sessionDir` (Pi/Pi-Bolt: project `.pi/settings.json`, then the agent dir's `settings.json`) -
FineVibe no longer passes `--session-dir` and no longer strips that env var (`sessionDirOverride`,
`src/main/providers/pi-compatible-transcripts.ts`). So a FineVibe session is resumable from the terminal with
`pi -r` / `omp -r` in its folder, and the reverse. Several tabs may share one store folder, and `/new` /
`/clear` starts a transcript with a new random id and no link to the old one, so ownership is not inferred
from files: every launch passes `-e <userData>/cli-extensions/finevibe-session-report.ts`
(`ensureSessionReportExtension`) and `FINEVIBE_SESSION_REPORT=<launch dir>/session-report.ndjson`
(`buildEnv`). The extension appends `{event, reason, file, id}` on every `session_start` (Pi:
startup/new/resume/fork) and `session_switch` (OMP: new/resume/fork), from the CLI's own `sessionManager`. The
watcher (`src/main/pi-compatible-session-watcher.ts`) adopts exactly the newest valid entry of its tab's
report (`readLatestSessionReport`: id must match `[A-Za-z0-9_-]{1,128}`, file must be an absolute `.jsonl`),
hands the transcript's folder to the transcript sync, and follows later entries (`/clear`). The report is
deleted at registration (before the spawn), so a re-spawn never re-adopts the previous launch. A CLI that
never reports (too old, extension failed to load) adopts nothing and logs once after 30 s - status stays
unavailable rather than guessed. Fresh launches pin no id and seed no header; a resume passes `--session
<path|id>` (OMP `--resume`) with the resolved path when the file exists. Verified 2026-12-09 on pi 1.7.0,
pi-bolt 1.7.0 and omp 18.12.6 in `--print` / `--mode rpc`, in a trusted and an untrusted project, and
2026-12-10 in each CLI's interactive TUI (startup and `/new`). Lead reviews launch with `noSession`
(`--no-session`), so hidden runs never enter the CLI's resume picker. The launch dir
`%APPDATA%\FineVibe\<pi|omp|pi-bolt>-sessions\<uiSessionId>` (`src/main/launch-session-dir.ts`) now holds only
FineVibe's own files - sidecar, report, Windows prompt file - plus the transcripts of tabs launched before
2026-12-10. A resume of such a row names its source: the resumed `SessionRecord` carries
`resumeSourceSessionId` (the UI session id of the launch whose dir holds the transcript; a row that was itself
resumed keeps the ORIGINAL id, `buildResumedSession`), the renderer passes it as `pty:create`'s
`sourceSessionId`, and main resolves it through `resolveLaunchSessionDir` into `sourceSessionDir` for
`onSessionResumed` and the transcript sync. `onSessionResumed` tries the CLI store first; a transcript found
only in the source dir is copied into the store (`copyLegacyTranscriptSync`, Pi/Pi-Bolt) and the copy is
resumed, so the CLI appends to the store copy; the legacy file is resumed in place only when the copy fails
(and always for OMP). Legacy copy (P4): at boot, off the boot path, `copyLegacyTranscripts` copies every
Pi/Pi-Bolt launch dir's transcripts to the folder the CLI uses for the header cwd (pi's `--<cwd>--` rule,
`piSessionFolderName`, or the user's override folder), keeping the source mtime, skipping an id already there,
writing under a `.partial` name and renaming; a dir whose transcripts are all in the store gets a
complete `.store-copy.json` marker, and a partial pass records the files it did copy (`complete: false`) and is
retried at the next boot. A dir without a sidecar
(unknown profile) is not copied. Transcript lookup (`getTranscriptPath`) tries the given dir first when it is
a CLI store folder (the adopted transcript's folder), then the CLI store (header cwd must match), then the
user's override folder (cwd must match), and a legacy launch dir LAST: once its transcript is copied (P4) the
store copy is the live one. A tab restored at startup keeps its UI id, so its own launch dir can be a legacy
dir; `onSessionResumed` treats it like `sourceSessionDir` (copy, then resume the copy). Provider search scans
the CLI store, the override folder, and the legacy launch dirs not completely copied, minus the files their marker
lists as copied (a copied transcript is listed once, from the store - under Pi, which owns the shared store). One native
`fs.watch` per launch dir is shared by every session registered for it; every watcher carries an `'error'`
handler that logs once, closes the watcher and releases its slot, leaving the 2 s poll (`POLL_INTERVAL_MS`) as
the correctness path, so `EMFILE` or a detached volume cannot throw out of the watcher and take main down. A
scan reads a report only when its size changed. A launch dir holding any `*.jsonl` transcript is NEVER
deleted, by the window sweep or by the quota: it was the conversation's only copy before P4, and the dirs are
kept until the owner deletes the legacy bases (P0, 2026-12-09). Only transcript-less launch dirs are
collected: `pruneLaunchSessionDirs` deletes one only when EVERY timestamp it exposes (sidecar `createdAt`, the
dir's own mtime) is past `LAUNCH_SESSION_RETENTION_MS = 30 days` (`src/main/launch-session-dir.ts
LAUNCH_SESSION_RETENTION_MS`, age rule `pruneLaunchSessionDirs`), never treating an unknown age as expired;
entries are `lstat`'ed so a symlinked dir is skipped, every removal path is `base` + one readdir name, at most
`PRUNE_SCAN_LIMIT = 200` entries are examined per pass — on an over-limit base the names are ordered by dir
mtime ascending first (`oldestDirsFirst`), so the prune examines the oldest dirs before the cap (dirs
behind 200 older ones that hold a transcript are not reached) — and the sweep runs at boot and every
24 h (`startSessionRetentionSweeps`), plus at most once per base per process from `ensureLaunchSessionDir`.

*Numbers above (2 s poll, 30 days retention, 200-entry prune scan):
[Appendix A](features/limits.md#appendix-a--cross-cutting-numeric-limits).*

## Codex rollout attribution

Codex CLI has no hook that reliably reports its session ID. The fallback watcher attributes new rollout files
(`~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<id>.jsonl[.zst]`) to the tabs that launched Codex, keyed by cwd:
`registerPendingCodexSession` records the launch cwd, and a rollout is assigned only to a tab registered for
the cwd carried in the rollout's `session_meta` line. Attribution used to be a global FIFO over the shared
`~/.codex/history.jsonl`, so any external `codex` run (terminal, CI) hijacked the oldest pending tab with a
foreign transcript and a wrong resume target. Within a cwd, pairing is oldest pending tab ↔ oldest rollout:
day directories are read oldest-file-first and pending tabs are matched in registration order, because
descending file order paired the oldest tab with the newest rollout — two Codex tabs in one repo launched
within one scan window swapped transcripts, titles and resume targets. A rollout whose meta line has not
landed falls back to the session id in the filename and is adopted only when exactly one tab is pending; with
several, the watcher stays hands-off. A failed `writeCliSessionId` (EMFILE/ENOSPC/EACCES — the write runs
inside the 2 s poll and the 500 ms watch debounce, and `src/main` has no `uncaughtException` handler) leaves
the tab pending and the id unclaimed, so the next scan retries: no lost claim. Each scan walks the zero-padded
`YYYY/MM/DD` tree newest-first and prunes day/month/year directories whose NAME predates the oldest
registration (minus a 60 s clock margin, `MTIME_SKEW_MS`), keeping cost O(recent days) no matter how much Codex history exists. Parsed `session_meta` is
cached per path keyed by `(mtimeMs, size)` with FIFO eviction at `MAX_META_CACHE_ENTRIES = 256`, and a
`.jsonl.zst` rollout larger than `MAX_COMPRESSED_META_FILE_BYTES = 8 MiB` is skipped for meta — without these,
every scan re-read and fully decompressed (≈10× the compressed size) every rollout in today's directory for
the life of a pending tab. `stopCodexSessionWatcher()` closes the recursive watch, the poll, and the debounce
timer and clears all watcher state; `codex-provider.cleanup()` calls it, so a scan armed inside the debounce
window cannot fire after quit and recreate `STATUS_DIR` (`os.tmpdir()/finevibe-<uid>` on POSIX, `finevibe` on
Windows; Pi/OMP watchers do the same in their `cleanup()`).

*Numbers above (500 ms debounce, 2 s poll, 256-entry meta cache, 8 MiB `.zst` cap):
[Appendix A](features/limits.md#appendix-a--cross-cutting-numeric-limits).*

## Session records, PTY ownership, and rejected launches

The renderer owns session records in `src/renderer/state.ts`; the main process owns PTYs. A non-shell CLI PTY
exit destroys and removes its live session. `src/main/ipc-handlers.ts` owns replacement cleanup. A `killPty`
that arrives while `spawnPty` is still awaiting records a pending kill that the spawn consumes immediately
after registering the PTY, so the CLI tears itself down instead of orphaning; every spawn path that returns
without spawning clears the marker so a stale kill cannot hit a later re-spawn of the same id. A rejected
launch (a `LaunchSpecError` from `resolveLaunchSpec`, e.g. unsupported extra-arg flags, or Claude keychain
isolation on an unsupported platform) never throws into the IPC caller: the renderer fires `pty:create`
without awaiting, so a rejection would be a swallowed promise leaving a blank pane. The message is painted
into the pane through the existing `onData` callback and the failure is reported on the existing `pty:exit`
channel as `onExit(1)` carrying the `SPAWN_REJECTED_EXIT_REASON` sentinel (`src/shared/constants.ts`): the
renderer learns no PTY ever existed, keeps the pane open so the actionable "remove these options" message
stays readable, and skips the transcript exit-reason read a real exit performs; any pending kill recorded for
the id is cleared (`src/main/pty-manager.ts spawnPty`). The UI distinguishes active sessions, archived
resumable sessions and history entries.

Persistence, history/export, Kanban sync, exit reasons, titles and watchers live in [session-persistence-and-sync.md](session-persistence-and-sync.md).