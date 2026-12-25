# Hooks & Session State Map

> **Read this when** installing, changing, or debugging Claude Code hook integrations, session status mapping,
> Stop resolution, or the inspector event timeline.
>
> **Key facts**
> - Treat this file as the payload contract: field names come from the Claude hooks reference, and an invented
> field name renders a blank timeline row forever; recheck against CLI docs on every hook change.
> - Hook installation is version-gated (`claude-hook-versions.ts`): events older than the installed binary are
> dropped, and an undetectable version installs nothing.
> - `PostToolUse` fires only on success; failed tools fire `PostToolUseFailure`, and calls rejected before
> execution fire neither.
> - A `Stop` is not always a completion: `stop_status_writer.py` holds `working` for in-flight
> `subagent`/`teammate`/`workflow` background tasks, and an empty `background_tasks` array is not proof of
> idle; the renderer's 10-min `STOP_FALLBACK_MS` backstop is the only guarantee of eventual completion.
> - Smart transitions in `session-activity.ts`: completed is sticky, stale `working` hooks are ignored while
> the `interrupted` latch is set, and any non-`working` hook clears it.
> - Generated hook commands carry the `# finevibe-hook` marker so reinstallation is idempotent and never
> touches user hooks; every Python hook reads stdin as UTF-8 (`-X utf8`, `sys.stdin.reconfigure` guard).
> - Delivery timing constants live in `src/main/hook-status.ts`: 150 ms push debounce, 30 s safety-net sweep,
> 2 s dead-watcher poll; the status path pins no tighter ceiling.
> - Never install `WorktreeCreate` or `UserPromptExpansion` — they replace CLI behavior (path replacement /
> prompt rewriting) rather than observing it.
> - `INSPECTOR_FIELDS` in `claude-cli.ts` is compile-error-checked against `InspectorEvent` so the copied
> field list can't drift; strings are truncated at 2000 chars.
> - StatusLine consent is recorded per config dir and holds only for the exact foreign command it was given for; `recordDirConsent` is the only write
> site for `statusLineConsentByDir`, and consent is main-owned state the renderer persist load must graft
> rather than erase.

**Sections**
- [Scope](#scope)
- [25 Hook Events (9 core + 16 inspector-only)](#25-hook-events-9-core--16-inspector-only)
- [Session State Machine](#session-state-machine)
- [Stop resolution](#stop-resolution)
- [Smart Transition Rules (`session-activity.ts`)](#smart-transition-rules-session-activityts)
- [How It Works End-to-End](#how-it-works-end-to-end)
- [Files Written into STATUS_DIR](#files-written-into-statusdir)
- [Inspector-Only Hook Events (16 additional)](#inspector-only-hook-events-16-additional)
- [Inspector Payload Fields](#inspector-payload-fields)
- [Validation (`settings-guard.ts`)](#validation-settings-guardts)
- [StatusLine consent (`settings-guard.ts`)](#statusline-consent-settings-guardts)

The Claude payload and installation details below were verified against Claude Code **2.1.238**. Recheck them
for newer CLI versions. The cross-provider lifecycle contract lives in
[session lifecycle](docs/session-lifecycle.md). The per-event payload schemas below come
from the [hooks reference](https://code.claude.com/docs/en/hooks); every field name
FineVibe reads is in that reference. An invented field name costs nothing at write
time and renders a blank timeline row forever, so treat this file as the contract
and re-check it against the docs whenever a hook changes.

## Scope

This document covers the **Claude Code** hook integration. Claude Code has the
richest push-based hook system (the full event set below); Codex CLI, GitHub
Copilot and Gemini CLI ship a push-based hook subset, and the remaining
backends reach the same session
state by different means:

| Provider | Status source |
|---|---|
| Claude Code | Hooks + statusLine (this document) |
| Codex CLI, GitHub Copilot, Gemini CLI | Hooks (subset of the events above) |
| Pi, Pi-Bolt, Oh my Pi | Polled transcript sync - `src/main/session-transcript-sync.ts` (Pi-Bolt via the shared pi-compatible watcher, `src/main/pi-bolt-session-watcher.ts`) |

The polled path deliberately mirrors the status convention described here, so a
finished turn looks the same in the UI regardless of which mechanism produced it.

## 25 Hook Events (9 core + 16 inspector-only)

Installation is **version-gated**: `claude-hook-versions.ts` maps each event to the
CLI version that introduced it, and `getSupportedHookEvents()` drops anything the
installed binary is too old for. Installation first awaits `warmSupportedHookEvents()`, which probes the version
without blocking the main process. An undetectable version installs nothing, so an
unrecognized key can never land in a user's `settings.json`.

### Core Hook Events → Session Status

| Hook Event | Session Status | Description |
|---|---|---|
| `SessionStart` | `ready` | CLI session initialized, nothing asked yet |
| `UserPromptSubmit` | `working` | User submitted a prompt, CLI is processing |
| `PostToolUse` | `working` | Tool finished **successfully**, CLI still processing |
| `PostToolUseFailure` | `working` | Tool failed, CLI still processing (also captures failure details) |
| `Stop` | `completed` *or* `working` | See [Stop resolution](#stop-resolution) — a Stop is not always a completion |
| `StopFailure` | `waiting` | The turn stopped early with an API error; it needs you to continue |
| `PermissionRequest` | `input` | CLI is waiting for user input (permission, plan acceptance, etc.) |
| `Elicitation` | `input` | An MCP server opened a form or URL prompt; the turn waits on the user |
| `ElicitationResult` | `working` | The user answered the elicitation; the tool call resumes |
| `PreToolUse` (matcher `AskUserQuestion\|ExitPlanMode`) | `input` | See [Tools that always wait on the user](#tools-that-always-wait-on-the-user) |

`PostToolUse` fires **only on success**; a tool that ran and failed fires
`PostToolUseFailure` instead. Tool calls rejected before execution — unknown tool,
schema/tool-specific validation failure, permission denial — fire neither.

`PostToolUseFailure`'s status writer is `statusCmd` (a plain `sh -c echo` on POSIX,
`status_writer.py` on Windows), which does not read stdin, so it writes `working` even for an `is_interrupt` (user-abort)
failure. The renderer's `interrupted` latch (`session-activity.ts`) swallows that.

### Tools that always wait on the user

`AskUserQuestion` and `ExitPlanMode` stop for the user in every permission mode,
but the docs do not promise a `PermissionRequest` for them, and in
`bypassPermissions`/`auto` mode nothing else would flip the session to `input`.
A second `PreToolUse` entry, scoped by `USER_INTERACTION_TOOLS_MATCHER`
(`claude-cli.ts`), writes `PreToolUse:input` with the stdin-free `statusCmd`;
the unmatched `PreToolUse` entry stays inspector-only so ordinary tool calls pay
no status write. When `PermissionRequest` fires too, both write `input`. The
answer arrives as that tool's `PostToolUse`, which flips back to `working`.

Known gap: no hook fires when the user *approves* a permission prompt, so a long
approved tool (a 5-minute Bash) stays `input` until its `PostToolUse`.

## Session State Machine

```
stopped (no session record: the tab was never opened in this run)
  │
  ▼  spawn (initSession) / SessionStart
ready
  │
  ▼  UserPromptSubmit
working ◄──── PostToolUse / PostToolUseFailure / ElicitationResult
  │  ▲
  │  └── input ◄── PermissionRequest / Elicitation / PreToolUse(AskUserQuestion|ExitPlanMode)
  │
  ├──► waiting    StopFailure, or an interrupt (Esc)
  │
  └──► completed  Stop (with nothing in flight)

waiting / completed ──► working  on the next UserPromptSubmit
```

`ready` never asks for attention: it raises no notification, sound or unread mark. That matters for the
`SessionStart` Claude Code fires when it compacts in the middle of a turn.
PTY exit removes the non-shell live session; it does not transition it to another status.

Not every backend can produce every status. `input` comes only from Claude Code hooks today; a permission
prompt in another CLI keeps showing `working`.

## Stop resolution

The main agent fires a top-level `Stop` **every time it pauses to wait on parallel
subagents**, so a naive `Stop → completed` produces false completion notifications
mid-orchestration. `stop_status_writer.py` decides which kind of Stop this is.

**Primary signal — `background_tasks` on the Stop payload.** Each entry is
`{id, type, status, description, ...}` with `type` one of `shell`, `subagent`,
`monitor`, `workflow`, `teammate`, `cloud session`, `MCP task`. The session is held
in `working` only for the types that mean *the model itself will produce more
output in this turn*:

| `type` | Holds `working`? | Why |
|---|---|---|
| `subagent`, `teammate`, `workflow` | yes | The turn is blocked on it |
| `shell`, `monitor`, `MCP task`, `cloud session` | no | May wake a *future* turn; the user is free to type now |
| unknown | no | Fail toward `completed` — a missed notification beats a stuck session |

An entry in a terminal `status` (`completed`, `failed`, `cancelled`, …) is not in
flight.

**Background work is shown, not held.** Running entries of the types that die
with the tab, `shell` (a `run_in_background` script), `monitor` and `MCP task`, are
written to `<sid>.background` as `{"tasks": [{type, description}]}` (`description`
falls back to `command`, capped at 120 chars). Every other type is ignored,
mirroring Claude Code's own internal-task filter (verified in the 2.1.330 binary:
`cloud session`, `dream`, `auto-mode scan`, `memory save`), and so is a type added
later: a ring that never clears also blocks close and quit. Claude Code's ambient
artifact watcher ("live updates for artifact …", re-armed on every resume) is
reported as a `monitor` too; it is told apart by shape, since a user's monitor
always carries a `command` (a shell monitor) or a `server` (an MCP monitor) and the
ambient one carries neither. The tab keeps its `completed` status and draws a spinning ring
around the dot, with the list in its tooltip. The file is rewritten only when the
list changes, only from a main-agent Stop that carries `background_tasks`, never
created for an empty list, written atomically (temp file + `os.replace`), and
reset by a `SessionStart` with `source` `clear` (a fresh process finds no file,
since PTY exit deletes it; a resume or fork may keep the process's tasks). The renderer shows it only while
the tab is
`completed` (a new turn makes the list stale until its own Stop) and drops it when
the PTY exits. Since that work dies with the PTY, closing such a tab (or quitting) asks for confirmation like
a working one. It only refreshes on a `Stop`: it clears when the turn that a
finished script wakes up ends, and a task that ends without waking a turn (killed
from `/tasks`) leaves the ring up until the next Stop. `session_crons` is deliberately **never** consulted: a
`/loop` session
always has a pending cron and would otherwise never report completed.

**Only a non-empty array is authoritative.** An empty `background_tasks` is *not*
proof of an idle session: the CLI filters the list on an `isBackgrounded` flag
that Task-spawned subagents acquire only after an optional auto-background timer,
so a spurious Stop fired the instant the main agent pauses on freshly-dispatched
foreground subagents can report `[]` with several still running — the exact false
completion this writer exists to prevent. So an empty (or absent) array falls
through to the registry below, and the two signals are OR'd. Erring this way costs
at most a late notification, bounded by the renderer backstop; erring the other
way fires a completion mid-orchestration.

**Fallback — `<sid>.subagents`.** When `background_tasks` is empty or absent, the
writer falls back to a per-session **registry of in-flight agent ids**,
`{"ids": {agent_id: last_seen_ms}}`, that `captureEventCmd` maintains:
`SubagentStart` adds its `agent_id`, `SubagentStop` removes it (only if present),
`PostToolUse` with a registered `agent_id` refreshes its time, and `SessionStart`
clears it unless `source == "compact"` (`startup`/`resume`/`clear`/`fork` all
reset). Each entry ages out on its own after `STOP_STALE_MS` (60 min, hook-side;
deliberately longer than the renderer's 10-min `STOP_FALLBACK_MS` backstop, because an
entry refreshes only on the child's own `PostToolUse` and one long tool call must not
age it out).
After a lost `SubagentStop` the stale entry keeps every subsequent genuine Stop
resolving to `working` until it ages out (up to 60 min); each of those releases is
handled by the renderer's 10-min backstop, so the session shows a repeated ~10-min
completion delay rather than a permanent wedge. The window rides in the script body
(`stop_status_writer.py`, rewritten on every launch), never on the hook command line:
that channel cannot diverge from the command shape and survives a skipped or failed
`~/.claude/settings.json` rewrite (probe-failure early return before
`installHookScripts`, EACCES). Boot-time `installHooksOnly` refreshes both the command
and the script.

It is a set, not a counter, because the two events stopped pairing up:

- `SubagentStart` also fires when a subagent is **resumed** and **each time an
  in-process teammate handles a new message** — a counter over-counts, delaying
  completion until the stale timeout.
- `SubagentStop` also fires for Claude Code's **own internal agents** (prompt
  suggestions, `/btw`), with an empty `agent_type` and no matching start — a
  counter under-counts, firing a completion mid-orchestration.

Keyed by id, a repeated start is idempotent and an unknown stop is a no-op. A
pre-registry `{n, t}` file is still honoured by the Stop writer so an upgrade
mid-orchestration cannot fire a false completion. The read-modify-write is
unlocked and can race, which is why it is a fallback.

`force_working` keys on **`agent_id`** (or a `SubagentStop` event), never `agent_type`: `agent_type` is
also set on the *main thread* of a session started with `--agent` (reachable
through a session's extra args), so keying on it would wedge such a session in
`working` until the backstop fired.

**Backstop — `STOP_FALLBACK_MS`** (`session-activity.ts`, 10 min). Whenever a Stop
resolves to `working`, the renderer arms a timer that forces `completed` only if the
session then goes silent for a full 10 min on BOTH activity sources: hook events (any
later hook event cancels the pending fallback outright) and PTY output
(`noteSessionActivity`, wired from `pty.onData` in `renderer/index.ts` — a long single
tool call emits no hook event for its whole run while the CLI keeps redrawing its
spinner, so live PTY output defers the firing and the timer re-arms a FULL window,
firing at the first 10-min checkpoint at least 10 min after the last chunk, and only
while the session is still `working`). Both hook branches can be wrong — a hung
`subagent` entry that never leaves the registry has no timestamp to age it out — so
this remains the only guarantee of eventual completion. A session whose PTY never goes
silent for 10 min is never backstopped by design (output = alive): a printing-but-hung
CLI keeps `working` until its PTY goes quiet.

## Smart Transition Rules (`session-activity.ts`)

1. **Completed is sticky** — `waiting` (StopFailure) and `ready` (SessionStart) won't overwrite `completed`
2. **Interrupt guard** — stale `working` hooks (PostToolUse after Escape) are ignored when the `interrupted`
   flag is set
3. **Interrupt clear** — any non-`working` hook clears the `interrupted` flag

## How It Works End-to-End

1. **Hook installation** (`claude-cli.ts`) — each event gets a status writer, and
   `SessionStart`/`UserPromptSubmit` also get a session-id capture,
   `PostToolUseFailure` a failure capture, and every event an inspector event
   capture. Commands carry the `# finevibe-hook` marker so reinstallation is
   idempotent and never touches a user's own hooks.
2. **File watching** (`hook-status.ts`) — the main process watches `STATUS_DIR`
   (`getStatusDir()`: `<tmpdir>/finevibe-<uid>` on POSIX — the uid suffix gives
   each user a private directory on the shared `/tmp`, mode `0700`; bare
   `<tmpdir>\finevibe` on Windows, where `%TEMP%` is already per-user) with a
   **push-first lane**: a non-recursive chokidar watch over the directory
   forwards every change through the per-file processor, coalesced per filename
   over `PUSH_DEBOUNCE_MS` (150 ms). A slow `SAFETY_NET_POLL_MS` (30 s) sweep is
   the backstop for events the OS never delivered, and the sweep drops to
   `WATCHER_DOWN_POLL_MS` (2 s) while the watch is dead. See
   [Delivery timing](#delivery-timing-contract).
   Every generated Python script reads stdin as UTF-8: the body carries a
   `sys.stdin.reconfigure(encoding="utf-8")` guard and every Windows
   invocation passes `-X utf8` — Python <3.15 decodes stdin with the ANSI
   code page, so a non-ASCII payload would otherwise raise
   `UnicodeDecodeError` and silently drop the capture. An absolute interpreter
   path is quoted on POSIX (`pythonCommand`, `src/shared/python.ts`), so a
   Python under a folder with a space still runs.
3. **IPC broadcast** — main sends `session:hookStatus`, `session:costData`,
   `session:sessionName`, `session:toolFailure`, `session:inspectorEvents`, …
4. **State update** (`session-activity.ts`) — the renderer applies the rules above.

## Files Written into STATUS_DIR

| File Extension | Source | Data |
|---|---|---|
| `.status` | Status-writer hooks | `"<HookEvent>:<status>"` |
| `.sessionid` | `SessionStart` + `UserPromptSubmit` hooks, and the statusLine | CLI session ID, for resume |
| `.cost` | `statusline.py` (via the `statusLine` setting) | Cost, tokens, context window, model, and `rate_limits` when Claude sends them |
| `.name` | `statusline.py` | `session_name` for tab auto-titling |
| `.toolfailure` | `PostToolUseFailure`, plus a token-capped `Read` (see below) | `tool_name`, `tool_input`, `error` |
| `.events` | Every event's capture script | Append-only JSONL inspector timeline — no on-disk cap (the 64 KiB bound is the reader's per-turn budget; retention is enforced renderer-side); see [event retention](docs/performance.md#inspector-event-retention) |
| `.subagents` | `SubagentStart`/`SubagentStop`/`PostToolUse`/`SessionStart` | `{ids: {agent_id: ms}}` in-flight registry (Stop fallback only; never forwarded to the renderer) |
| `.background` | `Stop`/`SessionStart` | `{tasks: [{type, description}]}` work outliving the turn → `session:backgroundTasks` → tab ring |

### Delivery timing (contract)

Numbers owned by `src/main/hook-status.ts` (exported constants) and pinned by
`src/main/hook-status-push.test.ts`:

| Path | Number | Meaning |
|---|---|---|
| Push lane | `PUSH_DEBOUNCE_MS` = 150 ms | Normal case: fs-notification latency (ms) + one coalescing window per filename. One logical write is several raw events (the atomic `.status.tmp` + `mv`, the statusLine's truncate-then-write), and the window turns them into ONE delivery of the final content. |
| Safety-net sweep | `SAFETY_NET_POLL_MS` = 30 s | Worst case ONLY on the paths a push lane structurally cannot see: dropped inotify handles (`EMFILE`), the up-to-5 s gap while a dead watcher is rebuilt, a `STATUS_DIR` on a network mount whose notifications stop reporting, and a write whose mtime shares the previous write's tick on a coarse-mtime filesystem (1 s tmpfs, HFS+) — the case the sweep's `mtimeMs !==` gate documents. |
| Watcher dead | `WATCHER_DOWN_POLL_MS` = 2 s | With no push lane at all the sweep runs at the old fast cadence until the watch restarts (5 s after the error). |

The arithmetic the rest of the status contract may rely on: a hook write
reaches the renderer in ~150 ms normally and in **≤30 s** in the documented
worst case. Nothing on the status path pins a tighter number; the only latency
ceiling downstream is the renderer's 10 min `STOP_FALLBACK_MS` completion
backstop, keyed on renderer silence (no hook events and no PTY output), twenty times
the 30 s sweep. The sweep is a no-op while no session is registered (PA-09), so an
idle app touches `STATUS_DIR` zero times.

### The token-capped `Read` case

An oversized `Read` is no longer an error. Claude Code truncates it and returns a
**successful** `PostToolUse` whose `tool_response.file.truncatedByTokenCap` is
`true`, so the old `file content (N tokens) exceeds maximum allowed tokens` text no
longer exists. The `PostToolUse` script detects that one structured flag — scoped
to `tool_name == "Read"`, so it does no IO for any other tool — and writes a small
synthetic `.toolfailure` tagged with `TOKEN_TRUNCATION_SENTINEL`
(`shared/constants.ts`), which `large-file-detector.ts` keys on — shared by the
Python emitter and the TS detector so the two cannot drift.

`TOKEN_TRUNCATION_KEY` (the payload key, owned by Claude Code) is a *separate*
constant from `TOKEN_TRUNCATION_SENTINEL` (our message prefix, owned by us). One
constant doing both jobs meant rewording the message silently broke the payload
lookup, with every test still green because both sides moved together.

## Inspector-Only Hook Events (16 additional)

These write only to the `.events` log — they do NOT change session status.

One entry is the exception: `PreToolUse` also carries a matcher-scoped `input` status writer for the
user-interaction tools (`src/main/claude-cli.ts` core install, `inspectorOnlyEvents` map). So the file
installs 26 entries over 25 distinct events: 9 status events, 16 inspector entries (one of them
`PreToolUse`, which adds no new event name) and that extra `PreToolUse` matcher row.

| Hook Event | Inspector Event Type | Description |
|---|---|---|
| `PreToolUse` | `pre_tool_use` | Before a tool executes (plus the matcher-scoped `input` writer above) |
| `PermissionDenied` | `permission_denied` | Tool call denied by Claude auto permissions |
| `SubagentStart` | `subagent_start` | Subagent spawned |
| `SubagentStop` | `subagent_stop` | Subagent finished |
| `Notification` | `notification` | Claude sent a notification |
| `PreCompact` | `pre_compact` | Context compaction starting |
| `PostCompact` | `post_compact` | Context compaction finished |
| `SessionEnd` | `session_end` | Session terminated |
| `TaskCreated` | `task_created` | Background task created |
| `TaskCompleted` | `task_completed` | Background task finished |
| `WorktreeRemove` | `worktree_remove` | Git worktree removed |
| `CwdChanged` | `cwd_changed` | Working directory changed |
| `FileChanged` | `file_changed` | Watched file modified on disk |
| `ConfigChange` | `config_change` | Configuration changed |
| `InstructionsLoaded` | `instructions_loaded` | CLAUDE.md / rules loaded |
| `TeammateIdle` | `teammate_idle` | Teammate agent became idle |

`SessionEnd` carries an explicit `timeout: 5`. SessionEnd hooks share a 1.5s budget
by default — tight enough for a cold Python start to miss — and Claude Code raises
the budget to the highest configured per-hook timeout. It is a ceiling, not a wait.

### Events deliberately NOT installed

| Event | Why not |
|---|---|
| `WorktreeCreate` | A *path-replacement* hook: configuring it replaces Claude Code's own `git worktree` behavior, and the hook must create the worktree and print its path. An observer hook breaks worktree creation (#110). |
| `UserPromptExpansion` | Same class — its stdout can rewrite the user's prompt. |
| `MessageDisplay` | Fires once per assistant message with a 10s timeout. Each hook spawns a Python interpreter, so this roughly doubles hook overhead for data already on `Stop`'s `last_assistant_message`. |
| `Setup` | Runs at CLI setup, outside a session, so `CLAUDE_IDE_SESSION_ID` is unset and every script exits immediately. |
| `PostToolBatch` | Duplicates the per-tool events and would double-count in `getToolStats`. |
| `DirectoryAdded` | Cheap but near-zero value today; revisit if `/add-dir` becomes user-visible. |

## Inspector Payload Fields

`INSPECTOR_FIELDS` in `claude-cli.ts` is the single list of hook-payload fields
copied into an inspector event. A one-line assertion
(`readonly (keyof InspectorEvent)[] = INSPECTOR_FIELDS`) makes a field that isn't
on `InspectorEvent` a **compile error**, so the two can't drift silently the way
`config_key`/`question`/`answer` did. Strings are truncated at 2000 chars so a
long `last_assistant_message` doesn't bloat `.events` on every Stop.

The list is deliberately limited to fields something actually **reads**. There is
no generic payload viewer, so an unread field is written to disk, parsed, sent
over IPC and typed for nothing.

`reason` is intentionally shared across events (SessionEnd and PermissionDenied),
which is safe because the consuming timeline branch is selected by `ev.type`.

Deliberately not copied: `cwd` (a common field on every event, constant per
session — for `CwdChanged` only `new_cwd` is copied), `requested_schema` /
`properties`, `compact_summary` / `custom_instructions`, and `background_tasks` /
`session_crons` (consumed by `stop_status_writer.py`).

**Watch for nested keys when reading the docs.** The Elicitation example contains
`requested_schema.properties.username.type`, which scans like top-level `type` and
`username` fields. Neither exists — an earlier pass added both and they were dead
on arrival. Elicitation's real discriminator is `mode` (`'form' | 'url'`).

## Validation (`settings-guard.ts`)

On each PTY creation the app validates that the core hooks are installed and the
statusLine is configured, returning `'missing'`, `'partial'`, or `'complete'` and
showing a warning banner if incomplete. Inspector-only hooks are not validated.

## StatusLine consent (`settings-guard.ts`)

Hooks are additive and install without asking. The **statusLine** is not: overwriting a
foreign (non-FineVibe) statusLine command requires the user's consent, recorded per config
dir. Every code path that writes a statusLine into a dir it does not own must go through
this gate — new providers included.

- **Record**: `Preferences.statusLineConsent` (`'granted' | 'declined' | null`) +
  `statusLineConsentCommand`, the foreign command the decision was about. The default
  Claude dir uses these global fields; every profile dir gets its own record in
  `statusLineConsentByDir[consentDirKey(dir)]` (P1-14) — a Keep/Replace decided for one
  dir never governs another, in either direction.
- **Key**: `consentDirKey` = canonical path, `/`-joined, case-folded only on
  case-insensitive filesystems. A dir reached through a symlink resolves to a new key, so
  its old record is not found and the dir is asked about once more — consent re-prompt is
  the safe direction.
- **Consent binds to the command, not the dir**: `granted` installs only while the current
  foreign command equals the recorded one; any other (or unknown) foreign command is a new
  conflict and re-prompts. `declined` with no recorded command (legacy) freezes the
  current foreign as the kept command. A `declined` decision makes the Setup badge and the
  Fix Settings CTA leave that provider alone (SA-P2-1) — repair paths must honor Keep.
- **Writes**: `recordDirConsent` is the map's only write site; it prunes records whose dir
  no longer exists and caps the map FIFO at 200 (C3M-05).
- **Persistence**: consent is main-owned state. The renderer's root-change persist
  load-then-grafts it (SA-P1-1, `4c9e429f`), so a B2 root change can never erase granted
  or declined decisions.
