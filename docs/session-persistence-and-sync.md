# Session persistence and sync

> **Read this when** changing state.json persistence and recovery, session history and export, Kanban sync, abnormal exit reasons, titles/tab groups, or the file/git/hook-status watchers.

**Sections**
- [Persisting state (`state.json`)](#persisting-state-statejson)
- [Session history](#session-history)
- [History export](#history-export)
- [Session activity and Kanban sync](#session-activity-and-kanban-sync)
- [Abnormal exit reasons](#abnormal-exit-reasons)
- [Naming, titles, and tab groups](#naming-titles-and-tab-groups)
- [File, git, and hook-status watchers](#file-git-and-hook-status-watchers)

Part of the [session lifecycle](session-lifecycle.md). Launch-side behavior — ConPTY encoding, mouse modes, hook ingestion, launch session dirs, Codex attribution and PTY ownership — lives in [the session lifecycle](session-lifecycle.md).

## Persisting state (`state.json`)

State is saved to `~/.finevibe/state.json` through an atomic temporary-file rename: the payload is written to
`state.json.tmp` by a loop that keeps writing until every byte is out and aborts (never renaming) if the
descriptor stalls, then `fsync`s, then renames, so a partial temp file can never replace a good `state.json`
(`src/main/store.ts writeFully`). `saveState` itself is a leading-edge throttle, not a pure debounce: the
first save of a burst writes through immediately and mutations inside the following 300 ms coalesce into one
trailing write of the LATEST state (`store.ts saveState`), so a crash loses only what arrived after the last
disk write. The quit-path guarantee is main's `before-quit` `flushState()`, which disarms that pending
trailing write and then synchronously writes the last state payload main received; an armed timer left alive
would fire after teardown and write `state.json` a second time while the app-data directory is being torn down
(Windows logout / roaming profile), surfacing the write error as an unhandled exception in the timer
(`store.ts flushState`). Renderer persist is a leading-edge throttle: the first mutation writes on the next frame,
mutations in the following 200 ms coalesce into one trailing save, and `beforeunload` flushes an armed save
(`ffcd283`) through the synchronous `store:save-sync` channel; `saveStateSync` writes at once, without the 300 ms
window, so the newest mutation reaches disk on a reload, a window close and a quit alike. Startup recovery parses both `state.json` and its `state.json.tmp` sibling and keeps
the one with the newer mtime (coarse-mtime ties keep `state.json`): the atomic write fsyncs the temp file
before the rename, so a crash with the data durable and the rename not yet durable leaves the newest snapshot
in `.tmp`, which the first plain save would otherwise truncate. A parsed version-1 `.tmp` is always deleted, even when
it loses to `state.json`, because a stale copy left behind is what a later corrupt `state.json` would
resurrect. `preferences` is normalized exactly once by the loader — `loadState()` returns `LoadedState`, where
`preferences` is guaranteed present via the single `DEFAULT_PREFERENCES` default (`store.ts
cloneDefaultPreferences`), and every writer (`saveState`, `saveStateSync`) normalizes the cache the same way
(`store.ts saveState, saveStateSync`), so main-side consumers never guard the field; keep the default in sync
with the renderer's `defaultPreferences`. Alongside that single default the loader strips the keys the retired
multi-host feature wrote — `hosts`, `preferences.activeHostId`, and `hostId`/`sshHost` on profiles, projects
and sessions (`src/main/store.ts dropLegacyHostKeys`) — from the merged state BEFORE it fills the cache, and
that ordering is what makes the strip stick: every main-side writer serializes the cached object, so a
pre-extraction `state.json` read and re-saved no longer writes the keys back. The strip deletes keys and never
a record: such a file is a valid file, and a former remote project or profile is kept and reinterpreted as
local. The renderer's loader does the same for a state that never came through this path
(`src/renderer/state/persistence.ts`). What the feature left ON disk is documented, not deleted:
`~/.finevibe/host-secrets.json` and `<userData>/hosts/<id>/id_ed25519` are read by nothing,
and private keys are the user's to remove. `loadState()` caches its parsed result in-process (the `fs:*`
guards and the synchronous startup-prefs channel call it on hot paths) and every save updates the cache;
`invalidateStateCache()` drops it, together with the gate-root memo; the two save channels call it when the set of
project folders changed.

*Numbers above (300 ms main save throttle, 200 ms renderer persist throttle):
[Appendix A](features/limits.md#appendix-a--cross-cutting-numeric-limits).*

## Session history

Session history tracks CLI sessions from creation: `commitNewSession` records an `active` row (keyed by the
live session id) as soon as a CLI tab spawns, so the history panel reflects opens immediately, including
sessions that are closed without a prompt. The discovered `cliSessionId` mirrors onto that row; closing
finalizes it in place (name, cost, `closedAt`, exit info, `transcriptAvailable`) — or removes the row when the
transcript probe found no transcript, since it cannot be resumed. A failed resume probe and load-time hydration
prune closed `transcriptAvailable: false` rows the same way. A `/clear` archive appends a
separate closed row for the cleared conversation and never touches the live row. Active rows with a live tab are exempt from
the 500-entry cap, survive Clear History (with bookmarks), and clicking one activates its tab — a live session
is never "resumed", which would duplicate it on the same CLI transcript. Resuming a conversation (from
history, or a deep-search hit for a conversation history already has) re-opens that conversation's newest
closed row of the same provider instead of adding a second one (`archiveSessionOnCreate` →
`reopenConversationRow`, OPEN-37): the row becomes `active` for the new tab, moves to the end, keeps its id,
name, bookmark and Pi resume chain, drops the previous exit info, and closing the tab folds that tab's cost
into the row's stored total. One conversation is one row; rows written by earlier builds can still repeat a
`cliSessionId`, and a restored tab without an active row renames the newest of them. Renaming a live tab
renames its own row. On state load, rows whose tab did not survive are finalized (closed at load time).

## History export

History export lives in `src/main/session-export.ts` and the history context menu. `Export session (zip)`
writes `meta.json` (the history entry plus resume coordinates), the provider-native transcript verbatim under
`transcript/` when it resolves, readable hook sidecars from `STATUS_DIR` under `sidecars/` when present, and a
README. `Export transcript (single file)` copies the transcript verbatim (falling back to `meta.json` when
absent). Transcript resolution goes through `provider.getTranscriptPath(cliSessionId, projectPath, configDir,
sessionDir)`, passing the exclusive Pi/OMP launch directory whenever the row carries a live session id;
transcript-existence checks use the same rule. Imports are not wired — exports are reference snapshots. Zip
generation rejects on a stream error from either side: `pipe()` returns the destination, so a source-side
failure (the transcript being removed mid-export, e.g. Codex compacting `.jsonl` into `.jsonl.zst` while the
user sits in the save dialog) is caught explicitly instead of surfacing as an unhandled `'error'` event that
would crash main. A half-written archive is never left behind: the destination stream is `destroy()`ed and
awaited to `finished` BEFORE the partial file is unlinked, because `pipe()` leaves the destination open when
the source errors and on Windows `unlink()` of a file with an open write handle fails with EPERM — cleanup
ordered before the handle closed left the untrusted partial archive on exactly the platform the IDE ships to.

## Session activity and Kanban sync

Session activity changes on provider hook or transcript events. A completed event moves a linked Kanban task
to Done. That auto-move is a card landing like any other and obeys the opt-in lead Done-gate
(team-lead-persona-plan M2b/I4, `BoardData.leadGate` + `project.lead.enabled`): an unreviewed or `flagged`
card stays where it is and the board says so in a notice — it is never silently dropped. A card with NO
session (never ran, so nothing was reviewable) and a card already in the terminal column are never gated; a
card whose session ran is recognised by `cliSessionId` after a restart, because load clears the card's
`sessionId`. A `completed` while the session still has children running is held as `working`:
`session-activity.ts` counts in-flight subagents from the pushed `subagent_start` / `subagent_stop` inspector
events (`noteInspectorEvents`, fed by `src/renderer/index.ts`) and releases the held completion when the last
child stops, so no surface shows the completed glyph (or auto-Dones the task) mid-flight. Providers without an
inspector event stream (Pi / Pi-Bolt / OMP transcripts) are covered on the source side instead: the transcript
poll reports `working` while the `pi-subagents` extension has a run `queued`/`running` for that transcript
(`src/main/pi-subagent-runs.ts`; an alive recorded `pid` is trusted to the run's own `deadlineAt` plus 60 s, or
24 h without one, since the extension writes `lastUpdate` only at lifecycle transitions), so `completed`
reaches the renderer only once the last child is done.
Closing or losing an unfinished session only clears its live `sessionId`; it does not complete the task. A
cancelled Pi/OMP turn (`stopReason: "aborted"`) reports `waiting`, never `completed`, mirroring Claude's
`StopFailure`, so interrupting a turn does not mark its Kanban task Done. `board-session-sync.ts` resolves the
owning project even while another project is selected. The gate rules MOVES: a verdict that arrives after the
completion transition never retroactively moves a card — the user drags it in (M2b accepted).

A `completed` surfaced by the LOCAL transcript poll is also the lead-review trigger (team-lead-persona-plan
M2/I3): `session-transcript-sync.ts syncEntry` calls `requestLeadReview` right after the `.status` write
succeeds, and `src/main/lead-review.ts` spawns ONE hidden headless review of that session on the project's
provider (no PTY, no tab — [provider contracts](provider-contracts.md) §On-complete lead review spawn) whose
verdict is pushed to the renderer on `lead:review` and lands on the board card / inspector marker. Cost
guards, all in the lead module: one review per session EVER (FIFO-capped ledger, claimed before the spawn, so
the poller re-emitting `completed` on every append is free), never for a swarm/team-member session, only for a
project with `lead.enabled` + `lead.reviewMode: 'on-complete'`, only for a provider with a system-prompt lane,
and never while `preferences.leadReviewsEnabled === false`. Hook-status providers (`claude`, `copilot`,
`gemini`, `codex`) reach `completed` through `hook-status.ts`, which has no review hook in v1 — the producer
covers the polled-status providers (Pi, Pi-Bolt, OMP) only; see [FEATURES §3](FEATURES.md) coverage note.

## Abnormal exit reasons

An abnormal CLI exit is annotated: Pi/OMP can supply a fatal or signal reason through a trailing
`session_exit` entry even when the process exits with code 0. The lookup checks the provider's transcript path
if the watcher has not resolved one yet and ignores an exit marker older than the current launch
(`src/main/ipc-handlers.ts pty:create` fallback, timestamp gate `launchStartedAt`). The read itself is
bounded: 16 KiB of tail, retried once at the 4 MiB cap when that window contains no exit reason, and the
marker is accepted only across crash-flush appends (`tool_execution_start` / `toolResult`, at most 32 of them)
— a real user/assistant entry after the marker ends the scan, because the CLI resumed that transcript and the
marker is history (`src/main/providers/pi-compatible-transcripts.ts:285-322,330-342`). A marker whose `kind`
is `normal` or whose reason is `dispose` is discarded in favour of the process result
(`src/main/ipc-handlers.ts` `describePtyExit`). Otherwise the process exit code or signal supplies the reason.
Crash history retains PID, code and signal, and offers Resume when a transcript exists. A user-initiated close
removes the session before its PTY exit arrives, so it is not reported as a crash.

*Numbers above (16 KiB tail, 4 MiB retry cap, 32 crash-flush appends):
[Appendix A](features/limits.md#appendix-a--cross-cutting-numeric-limits).*

## Naming, titles, and tab groups

Numbered default names come from `src/renderer/state/session-naming.ts`. Group names follow the same
all-locale numbered pattern (`tab.group.defaultName`); closing a session prunes its group's membership and a
group below two members dissolves (`src/renderer/state/tab-group-state.ts`). Live provider titles are adopted
by `src/renderer/session-title.ts` when automatic titles are enabled and the user has not renamed the session.
There is no main-process one-shot naming service or fifth-prompt title pass. A transcript-polled title
(Pi/Pi-Bolt/OMP) is only mirrored while a live PTY drives `session-transcript-sync`; a title generated or
changed while FineVibe was closed would otherwise be lost on re-open, so after state load the renderer sends
every restored self-titling session to `session:syncRestored`, which re-registers title-only transcript sync
(never status, to avoid reviving a stale status on a dead tab) and mirrors the title only for a session whose
`cliSessionId` is already known. A record whose folder is not in a known project, or whose `configDir` is not a
managed profile dir, is dropped: the gates a launch takes. Pi-lineage titles are `session_info` entry names (`--name` / `/name` /
`pi.setSessionName()`). The record is the mechanism, not any one writer: measured on 2026-12-06, a host with
**no naming extension installed** (`~/.pi/agent/extensions/` held only agentmemory, subagent and
telegram-local-stt) still produced a CLI-written `{"type":"session_info","name":"..."}` entry that became the
tab name, so an extension calling `pi.setSessionName()` is an accepted alternative producer of that same
record rather than a requirement. Read from the tail window first (recent renames land at the end of the
append-only file) then the head; a name buried mid-file is invisible to the bounded windows until they cover
it — the CLI's own picker reads the whole file, a mirror cannot. A session whose id was never persisted stays
unresolved — ownership is not inferred from cwd + creation time, which can assign an unrelated conversation
and persist it. A resumed session re-registers without the title-only flag and resumes full title/status
mirroring; a restored tab closed without a resume releases its title-only entry via `session:release`.

## File, git, and hook-status watchers

`src/main/file-watcher.ts` watches file-tree and reader directories lazily, including the parent directory to
survive atomic replacement. `src/main/git-watcher.ts` watches Git state separately, using recursive watching
on Windows/macOS and capped per-directory watching on Linux; when a watch dies or is refused because the
system is out of watches or handles, it falls back to a rescan every 2 s. Hook `.events` reading advances its byte offset
by bytes actually read, retains incomplete line bytes separately, and emits only complete parsed records. A
size smaller than the offset resets the reader. The hook-status push watcher (a non-recursive chokidar watch
over `STATUS_DIR`, row 18) carries an `'error'` handler that closes the watcher and schedules a restart
`WATCHER_REARM_MS` (5 s) later, so `EMFILE` or a volume unmount cannot crash the main process and take every
PTY with it; a restart that itself throws (the status dir's parent gone, `EACCES` on its `mkdir`) is logged
and re-armed again rather than escaping the timer (OPEN-53); while the watch is down the sweep runs at
`WATCHER_DOWN_POLL_MS` (2 s), and the push lane coalesces per filename over `PUSH_DEBOUNCE_MS` (150 ms) with a
30 s `SAFETY_NET_POLL_MS` sweep as the backstop ([HOOKS §Delivery
timing](../HOOKS.md#delivery-timing-contract)). POSIX status hook commands write `.status` atomically:
`statusCmd` (`src/main/hook-commands.ts`) echoes to `<sid>.status.tmp` and `mv`s it into place inside
`STATUS_DIR`, because a `>` redirect truncates the target before writing and on a coarse-mtime filesystem (1 s
tmpfs, HFS+) the truncate shares the final write's mtime tick — the hook-status poll re-reads a status file
only when its mtime CHANGES and validates the content against the 5-value allowlist
(`ready`/`working`/`waiting`/`completed`/`input`), so a reader that sampled a mid-write file records the truncate's
mtime, rejects the partial content, and never re-reads the completed value: the transition is dropped forever.
The temp name `.status.tmp` matches no `KNOWN_EXTENSIONS` entry in `src/main/hook-status.ts`, so the poll
skips it, `extractSessionId` maps it to nothing, and cleanup ignores it. The Windows branch keeps the Python
`status_writer.py` (truncate-then-write): NTFS mtime (100 ns) is far below the 150 ms push window and the 30 s
safety-net sweep, so that lost-update window is a POSIX hazard. Python helper scripts are installed into
`SCRIPT_DIR` (`~/.finevibe/run`) and are deliberately kept on exit — deleting them races CLI processes that
outlive the app, and they are reinstalled on launch; only status DATA files in `STATUS_DIR`
(`os.tmpdir()/finevibe-<uid>` on POSIX, `os.tmpdir()/finevibe` on Windows) are cleaned. See
[performance and resource limits](performance.md) for exact bounds and oversized-record handling.

`src/main/config-watcher.ts` watches the current provider's config files (`fs.watchFile`, 2 s) and
agent/skill/command dirs. A dir missing at project switch, or one whose watch errored (deleted, unmounted), is
re-checked every `CONFIG_DIR_REARM_MS` (5 s) and watched once it exists, with a `config:changed` notice
(OPEN-60); on Linux the dir watch is non-recursive, the inotify-per-subdirectory cost `git-watcher.ts` also
avoids.

A renderer-process death (`render-process-gone`, any reason but `clean-exit`) is handled by
`src/main/renderer-crash.ts` (OPEN-40): main logs reason and exit code to the app log, stops EVERY PTY (no
re-attach path exists, and a reopened tab's `pty:create` would replace a still-running CLI anyway), then
reloads the window and shows a notice that running sessions were stopped. At most `RENDERER_RELOAD_LIMIT` (3)
reloads happen per `RENDERER_RELOAD_WINDOW_MS` (60 s); past that main asks Reload or Quit instead of looping,
and Reload starts a fresh budget.

*Numbers above (2 000 folder watches):
[Appendix A](features/limits.md#appendix-a--cross-cutting-numeric-limits).*
