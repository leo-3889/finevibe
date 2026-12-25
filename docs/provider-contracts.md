# Provider contracts

> **Read this when** changing how provider sessions spawn, configure profiles, resolve launch arguments,
> inject system prompts, or report status across Claude/Codex/Copilot/Gemini/Pi/Pi-Bolt/OMP.
>
> **Key facts**
> - Never set `shell: true` when building the node-pty argv in `src/main/pty-manager.ts`; Windows npm shims
> are parsed and their real target spawned directly, falling back to `cmd.exe /c` only for unparseable cases.
> - Provider-owned env keys (`PROVIDER_OWNED_ENV_KEYS`, `src/shared/env-vars.ts`) are always dropped from
> user-supplied env and reported, never applied; `PATH` is deliberately not in the list so a user override
> wins; case-insensitive matching applies only on Windows.
> - Raw extra args must be tokenized with the shared `tokenizeArgs` (`src/shared/launch-args.ts`) in every
> provider's `buildArgs` — a per-provider whitespace split broke quoted values.
> - `resolveLaunchSpec` rejects unsupported storage env keys and FineVibe-owned flags (`--profile`,
> `--session`, `--resume`, etc.) before anything is spawned or installed, reporting all hits in one `LaunchSpecError`; a
> rejected spec reports via `pty:exit`, never throws into IPC.
> - Copilot and Gemini resume launches must carry the queued prompt as `-i <prompt>` — dropping it silently
> loses prompts delivered to dormant sessions; same for Gemini's `-r <id>` pairing.
> - Plan mode flags are set only after the exact startup form is verified against an installed binary
> (`planModeArg` table); `isPlanModeSupported` gates every plan-mode UI surface.
> - Project lead charters are composed, never substituted: appended after any flowing prompt on the
> system-prompt lane, and on the initial-prompt lane (Copilot/Gemini) they carry nothing when no prompt flows;
> over-cap charters refuse injection rather than truncate.
> - Any path writing a statusLine into a dir it doesn't own must pass the consent gate in
> `src/main/settings-guard.ts`; a `declined` decision freezes the foreign command and repair paths must never
> Replace.

**Sections**
- [Provider selection, registry and spawning](#provider-selection-registry-and-spawning)
- [Profiles and MCP configuration](#profiles-and-mcp-configuration)
- [Transcript resolution](#transcript-resolution)
- [Pi-Bolt and Codex transcripts](#pi-bolt-and-codex-transcripts)
- [Search discovery and indexing](#search-discovery-and-indexing)

## Provider selection, registry and spawning

Project context menu → Settings always offers a coding provider and a profile scoped to that provider.
`ProjectRecord.defaultProvider` is persisted; absent means the global default. New CLI sessions use explicit
override → project default → global default → Claude. Plans and unpinned team chats also prefer an explicit
project default over the active tab. Changing the provider resets an incompatible project profile. Running
PTYs are not restarted by saving these settings. New-session and board dialogs preselect the project provider.

The registry in `src/main/providers/registry.ts` registers Claude Code, Codex CLI, GitHub Copilot, Gemini CLI,
Pi, Pi-Bolt and Oh my Pi. Provider capabilities determine which UI and status paths are enabled; do not assume
all providers support profiles, hooks, resume, cost or self titles. `capabilities.hookScope` (default
`'user'`) declares where a `hookStatus` provider's hooks live: Copilot is `'project'`
(`<project>/.github/hooks/finevibe-copilot-hooks.json`, written at spawn, unlinked at quit), so Preferences →
Setup validates it against the active project instead of user scope — with no project open the row is neutral
and never counts as an issue (see [FEATURES.md](FEATURES.md) §8 Setup).

`src/main/pty-manager.ts` builds an argv array for node-pty. Never set `shell: true`. On Windows,
`resolveWindowsShell` parses npm `.cmd` shims (and extensionless launchers via their `.cmd` sibling) and
spawns the shim's real target — `node.exe`/native exe plus its script — directly: cmd.exe ends its command at
the first newline and word-splits quoted tokens, which truncated every multi-line startup prompt (Ask AI
embeds the selection in code fences) and ran leftover argv fragments as commands. Only for unparseable shims /
bare names does the launch fall back to `cmd.exe /c`, where `quoteArgForCmdExe` wraps each token and rejects
double quotes that cannot be conveyed safely (tests: `pty-manager.test.ts` §npm shim direct spawn).
`partitionUserEnv` (`src/shared/env-vars.ts:139-150`) splits the user's `KEY=VALUE` env into what may be
merged over the provider environment and what must not be: the provider-owned keys — `CLAUDE_CONFIG_DIR`,
`PI_CODING_AGENT_DIR`, `PI_CONFIG_DIR`, `PI_PROFILE`, `OMP_PROFILE`, `CLAUDE_IDE_SESSION_ID`,
`FINEVIBE_SESSION_ID`, `FINEVIBE_SESSION_REPORT`, `COPILOT_HOME` (`PROVIDER_OWNED_ENV_KEYS`,
`env-vars.ts:72-82`) — are dropped, named on the console with what each one controls and where to set it
instead (`providerOwnedEnvReason`, `env-vars.ts:106-108`; `src/main/pty-manager.ts resolveLaunchSpec`), never
applied. Matching is `findProviderOwnedEnvKeys` (`env-vars.ts:116-123`) and folds case **only on Windows**:
the POSIX child env is case-sensitive, so an inert lowercase variant is neither dropped nor reported (the same
S1-08 rule `findConflictingEnvKeys` applies). The New Session modal runs the same finder on the typed env text
and refuses the spawn with `tab.newSessionModal.envOwnedError`
(`src/renderer/components/tab-bar/session-menu.ts:260-277`) — main's drop is invisible in a packaged app, so a
silently ignored variable would leave the user believing it applied; use the Profile field for
profile/config-dir intent. `PATH` is deliberately NOT in the list, so a user override of it wins
(`env-vars.ts:69-70`, merge at `src/main/pty-manager.ts resolveLaunchSpec`). Raw extra args are tokenized by
the shared `tokenizeArgs` (`src/shared/launch-args.ts:35`): space, tab, CR and LF delimit; single quotes are
literal content; double quotes honour `\"` and `\\`; an unquoted backslash escapes only a quote or another
backslash, so `C:\Users\me` survives unquoted; an unclosed quote consumes the rest of the input; empty
arguments (`""`, `''`) are preserved; and tokenizing never throws (`launch-args.ts:1-22`). All seven providers
append `tokenizeArgs(opts.extraArgs)` to argv (`claude-provider.ts:124`, `codex-provider.ts buildArgs`,
`copilot-provider.ts buildArgs`, `gemini-provider.ts buildArgs`, `pi-provider.ts buildArgs`,
`pi-bolt-provider.ts buildArgs`, `omp-provider.ts buildArgs`) — a per-provider whitespace split shipped a
quoted value to the CLI as separate arguments. `resolveLaunchSpec` rejects unsupported options before any side
effect (`src/main/pty-manager.ts resolveLaunchSpec`): user env keys that move session storage to a root no
watcher scans (`UNSUPPORTED_STORAGE_ENV_KEYS` — `PI_CODING_AGENT_SESSION_DIR`, `CODEX_HOME`; a per-session
value is invisible to FineVibe's lookups, which read only the user's global environment and settings files -
the GLOBAL `PI_CODING_AGENT_SESSION_DIR` is honoured, see [session lifecycle](session-lifecycle.md);
`src/shared/launch-args.ts:162-167`, case-folded match `:177-181`), and the extra-arg flags FineVibe owns
(`--profile`, `--session`, `--session-id`, `--session-dir`, `--no-session`, `--resume`, `--continue`, `-r`,
`-c`, detected in both `--flag x` and `--flag=x` forms; `launch-args.ts:119-129`), checked on the tokenized
user args only — never on the flags FineVibe itself adds (`src/main/pty-manager.ts resolveLaunchSpec`). Every
hit is reported together in one `LaunchSpecError` (`src/main/pty-manager.ts resolveLaunchSpec`).
Launch-argument contracts live in each provider's `buildArgs` and are pinned by its test: Claude passes
`--session-id <id>` only in the first-run case (a new session whose CLI session id is already known) and
resumes with `-r <id>` (`claude-provider.ts buildArgs`, `claude-provider.test.ts`); Copilot resumes with
`--resume=<id>` and carries the queued prompt as `-i <prompt>` — the terminal pane hands the initial prompt to
every startup-arg provider, so dropping it on resume silently lost a browser-tab / team / Restart Session
prompt delivered to a dormant session (`copilot-provider.ts buildArgs`, `copilot-provider.test.ts`). Gemini
carries the same pairing — `-r <id>` then `-i <prompt>`, with the `-i` push deliberately NOT gated on
`!isResume` for the same reason (`gemini-provider.ts buildArgs`, `gemini-provider.test.ts` pins `isResume:
true`). A rejected `LaunchSpec` does not throw into the IPC caller; it reports through the `pty:exit` channel
— see [session lifecycle](session-lifecycle.md). Tests: `pty-manager.test.ts` §resolveLaunchSpec (T2). System
prompts are a spawn-side side effect: `systemPromptArg` (`src/main/launch-session-dir.ts systemPromptArg`)
passes the prompt verbatim, EXCEPT a Windows prompt containing a double quote or a line break — cmd.exe cannot
carry a literal `"` and ends its command at a newline — so the prompt is written to `<sessionDir>/system-prompt.md` (pruned with the launch dir) and passed by
path; POSIX prompts and one-line quote-free ones stay inline. **Inline values carry the audit-108 path-spelling guard**: Pi,
Pi-Bolt and OMP document `--append-system-prompt` as "Append text **or file contents**", so a single-line
value naming an existing file is silently REPLACED by that file's contents before the model sees it — a
charter that happens to spell a path on the controller (a persona pasted out of a repo,
`docs/personas/cmo.md`) ships that file instead of the prompt, with no warning. `systemPromptArg` therefore
prepends a newline when the trimmed prompt is an existing file: any value containing a newline is taken as
literal text by all three CLIs (verified live on omp/18.15.0 — `omp --append-system-prompt "/tmp/omp
spike/quote\"test.md" -p "say ok"` printed the file's directive `ZISKAPPEND9`; the same value with a leading
newline printed `ok`; `strace` shows the `openat` in the first run only; the identical pair of runs on
pi-bolt/1.4.0 printed `ZISKAPPEND9` then `ok`, and Pi documents the same "Append text or file contents" flag
text). Every other prompt is byte-identical, and the Windows file branch needs no guard (a file's CONTENTS are
appended verbatim, never re-resolved). Cost: one `statSync` per single-line prompt per launch, against the
app's cwd — a RELATIVE-path charter is matched where the app runs, not where the CLI resolves it (absolute
spellings, the ones that escape the project, are covered). On Windows a path-spelling prompt routes into the
`system-prompt.md` file branch (cmd.exe ends its command at the first newline, so the newline trick would
truncate on the `/c` fallback); the guard's newline prefix is for POSIX lanes only. Claude
(`--append-system-prompt`) and Codex (`-c developer_instructions=`) have no file form, so their charter lane
is unaffected (and does not route through `systemPromptArg`). Tests:
`launch-session-dir.systemprompt.test.ts`. Pi/Pi-Bolt/OMP launches pass `-e <session-report extension>` (an
explicit `-e` loads even under `--no-extensions`) and no `--session-dir`; fresh launches pin no id and seed no
header (the pre-2026-12-10 `seedLaunchTranscript` / `SEED_SESSION_VERSION` lane is gone with `--session-id`).
An initial prompt that starts with `-` or `@` would be read as a flag or a file, so `promptArg()`
(`src/shared/launch-args.ts`) puts a space in front of it for Claude, Codex, Gemini and the Pi family. An
argument with a line break that would go through `cmd.exe` is refused before the spawn, with the reason in the
pane.
`noSession: true` on `resolveLaunchSpec` (lead review) makes the Pi-family providers add `--no-session` (the others ignore it); the same flag in
user extra args stays rejected. See [session lifecycle](session-lifecycle.md) for the report-based ownership.

## Profiles and MCP configuration

For profile-aware configuration, follow the same profile resolution chain used by spawning.
`provider:getConfig` must receive the selected config directory; Pi reads that directory's `mcp.json`, `skills/`, `agents/` and `prompts/` (the `agents/` dir is extension-owned, not a Pi-core section; the `settings.json` `skills`/`prompts` resource arrays are resolved - string path entries against the settings file's base dir - as are `~/.agents/skills` and, for a trusted project, the ancestor `.agents/skills` dirs up to the git root (depth-capped), and npm-package skills via a bounded scan of `<agentDir>/npm/node_modules` (`MAX_NPM_SKILL_PACKAGES`, no recursion into package dependencies, no package `pi`-manifest fields)). Project-scope `.pi/mcp.json`, `.pi/skills` and `.pi/prompts` are read only when the CLI's own `trust.json` marks the project trusted. A
reader that cannot see a section reports it in `ProviderConfig.unreadSections` so the UI says "not read" instead of "none configured": Pi/Pi-Bolt report none (all four read), Oh my Pi `agents` only, Codex and Copilot `commands`, Gemini `skills`. Do not
fall back to a different account's default configuration. The Preferences
delete button is off while a live session uses the profile (`isProfileInUse`); archived rows do not block it, and
`removeProfile` clears the id on them. The MCP write path is add-only: `addMcpServer` takes the same config
directory, so a profiled project's `claude mcp add` lands in `<configDir>/.claude.json` - never
`~/.claude.json`. `addMcpServer` gates the renderer-named dir the same
way: `configDir` arrives verbatim in the `mcp:*` IPC args and the write target is derived from it, so
`addMcpServer` first runs it through `isManagedMcpConfigDir` - the canonicalized dir must equal, or sit
inside, a stored profile's `configDir` or a known project path - and a dir the store never handed out throws
`Not a writable MCP config path` naming the derived `<configDir>/.claude.json` before anything is written;
`mcp:addServer` surfaces a rejection as `{success:false,error}` (`claude-cli.ts
addMcpServer`/`isManagedMcpConfigDir`, `claude-cli.test.ts`).

## Transcript resolution

Transcript lookup in the SHARED Pi/OMP tree, and in a user `sessionDir` override folder (flat, shared by every
project; `findTranscriptPathInFlatDir(..., requireCwd = true)`), must match the requested working directory: a
matching CLI session ID in another project is insufficient there. A dir FineVibe names itself is the
deliberate exception - a legacy launch dir (named after the FineVibe session id) or the folder the session
report named - so the id in the filename is the ownership proof; requiring a cwd match on top froze a moved or
renamed project's icon and title behind the resolve backoff. Pinned both ways by
`src/main/providers/pi-bolt-provider.search.test.ts`: the exclusive dir resolves on an id match, the shared
tree still refuses a cwd mismatch. The session id a Pi/OMP transcript header declares is untrusted input:
`sessionHeaderFromWindow` (`src/main/providers/pi-compatible-transcripts.ts sessionHeaderFromWindow`, gate at
`COMPATIBLE_SESSION_ID_RE`) accepts it only inside `COMPATIBLE_SESSION_ID_RE` = `/^[A-Za-z0-9_-]{1,128}$/` —
the accepted value becomes the session's `cliSessionId`, later an argv token on the Windows `cmd.exe` spawn
path and a filename suffix built from it, so the charset excludes every character that could break out of a
token, while staying wider than a UUIDv7 so a future id format does not break resume; a header declaring any
other id yields no descriptor, so that transcript is neither adopted nor offered as resumable (see
[security boundaries](security-boundaries.md)). Pi/OMP exit reasons come from the same bounded reads:
`readSessionExitReasonSync` (`pi-compatible-transcripts.ts readSessionExitReasonSync`) pulls the last 16 KiB
(`TAIL_READ_BYTES`, `:73`) and retries once at the 4 MiB cap (`MAX_STATUS_TAIL_BYTES`, `:90`) when that window
holds no exit reason, and `sessionExitReasonFromTail` (`:298`) walks backwards across crash-flush appends
only (`tool_execution_start` / `toolResult`, bounded by `MAX_FLUSH_LINES = 32`) — any real user/assistant
entry ends the scan, so a marker the CLI resumed past is history, not this launch's exit. Claude, Codex,
Copilot and Gemini report status through hooks where supported; Pi and Oh my Pi poll transcripts. See
[session lifecycle](session-lifecycle.md) and [hook compatibility](../HOOKS.md). Resume of a FineVibe-launched
Pi-family conversation tries the CLI store first (`getTranscriptPath`). Only when the store has nothing does
`onSessionResumed(..., opts.sourceSessionDir)` (`src/main/providers/provider.ts`, implemented in
`pi-compatible-provider.ts`) use the source launch's dir, resolved by main from the renderer's
`sourceSessionId` (`SessionRecord.resumeSourceSessionId`) via `resolveLaunchSessionDir`: it finds the
transcript there with `findTranscriptPathInFlatDir`, copies it into the store (`copyLegacyTranscriptSync`,
Pi/Pi-Bolt; P4) and resumes the copy, or the legacy file itself when the copy fails or for OMP; the resolved
absolute path becomes the `--session` target. Non-Pi providers ignore the option ([session
lifecycle](session-lifecycle.md)).

## Pi-Bolt and Codex transcripts

Pi-Bolt (`pi-bolt`) is the Pi coding agent compiled ahead-of-time to native code — a Pi fork (Pi v1.4.0) with
the same on-disk contract: `~/.pi/agent` as its agent dir and Pi's transcript format, only a different binary.
Its spawn/env contract mirrors Pi's: `-e <session-report extension>`, no `--session-dir`, resumes with
`--session <path|id>`, and profiles work via `PI_CODING_AGENT_DIR` (the pinned config dir); its launch dirs
live under the `pi-bolt-sessions` base. Because it shares Pi's tree, Pi-Bolt's global-search corpus is ONLY
its pre-2026-12-10 launch dirs under `pi-bolt-sessions` not yet marked `.store-copy.json` (P4 copies them into
the store at boot) — the shared `~/.pi/agent` corpus (which now includes every Pi-Bolt tab's transcript and
the P4 copies) is enumerated by the Pi provider alone, never double-listed (`pi-bolt-provider.ts
discoverTranscripts`, `pi-bolt-provider.test.ts`).

Codex rollouts live under `~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<id>.jsonl`; recent Codex builds write
zstd-compressed `.jsonl.zst` instead. Indexing and transcript resolution accept both forms — discovery matches
`rollout-…-<id>.jsonl` and `.jsonl.zst`, and indexing decompresses a bounded prefix of the compressed file
(`32af0b4`). When hooks do not report the CLI session ID, the fallback watcher attributes new rollout files to
the tab that launched Codex: registration carries the launch cwd and a rollout is assigned only to a tab
registered for the cwd in its `session_meta` line (with that line unreadable, only to a single pending tab), so an external `codex` run (terminal, CI) no longer hands
its transcript to the oldest pending tab. Within one cwd the oldest pending tab pairs with the oldest rollout,
and a failed CLI-id write leaves the tab pending with the id unclaimed so the next scan retries; scan-cost
pruning and cache bounds are in [session lifecycle](session-lifecycle.md). `codex-provider.cleanup()` calls
`stopCodexSessionWatcher()`, so the rollout watcher (a recursive `fs.watch` plus a 2 s poll) is stopped on
provider cleanup / quit. Windows status hook commands pin the probed interpreter (`python`, else the `py -3`
launcher; see `src/main/prerequisites.ts`) in every generator including `statusCmd`; bare `python` is the App
Execution alias on many machines and silently kills every `event:status` hook there (`e866e4a`).

## Search discovery and indexing

Global search discovery accepts an optional abort signal and stops scheduling work when cancelled. Search
indexing shares a four-operation budget and in-flight reads across requests. Workers retain compact results,
not the full corpus. A versioned local derived index (`search-index-v3` under Electron user data) reuses
unchanged source text after memory-cache eviction; mtime, size and ctime invalidate a record. Deletion pruning
runs only after a complete, uncancelled discovery pass: `discoverTranscripts` returns a `TranscriptDiscovery`
`{ descriptors, complete, incompleteRoots }` (`src/main/providers/provider.ts:25-29`, contract comment
`provider.ts discoverTranscripts`), and a scan root that cannot be listed for any reason other than absence
reports incomplete — `ENOENT`/`ENOTDIR` mean missing (`isMissingRootError`,
`src/main/providers/transcript-utils.ts:124`), every other failure propagates from `readdirForDiscovery`
(`:134-136`) and records the root via `TranscriptDiscoveryScan.collect` (`:158`). For Claude, Pi and OMP a
mid-scan failure drops that root's partial descriptors too: each root's scan returns its list and the list is
appended to the corpus only on success (e.g. `claude-provider.ts discoverTranscripts`, `pi-provider.ts
discoverTranscripts`); Copilot's only scan failure is the leading root readdir, which precedes every
descriptor (`copilot-provider.ts discoverTranscripts`); Codex's tree walk and Gemini's project walk accumulate
inline, so their pre-failure descriptors stay in the partial list (`codex-provider.ts discoverTranscripts`,
`gemini-provider.ts:271`) — immaterial for deletion, because `pruneSearchIndex` is never fed an incomplete
scan: it runs only under `if (!signal?.aborted && discovery.complete)` (`src/main/session-deep-search.ts
searchOneProvider`), so derived index entries for an incomplete root's sources are never unlinked
(`src/main/session-search-index.ts:62-69`), and each incomplete root is warned once per pass
(`src/main/session-deep-search.ts searchOneProvider`). This index contains extracted user text and may be
deleted to rebuild it; bump its version when extraction semantics change. Its disk size scales with history,
while each text record is capped at 50 Ki characters including join separators and the in-memory text cache
has an aggregate budget.

See [performance and resource limits](performance.md) for the exact cache budgets, plaintext disk-index
lifecycle, cancellation boundaries, and remaining discovery costs. The four-operation indexing budget is not a
global limit for all discovery filesystem work.

StatusLine consent, plan mode, charter injection and the lead review spawn live in [provider-features.md](provider-features.md).