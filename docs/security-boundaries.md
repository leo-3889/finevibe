# Security boundaries

> **Read this when** touching the IPC boundary, filesystem path gates, clipboard/paste handling, PTY spawning,
> session-ID validation, webview privileges, or anything a renderer-supplied string can steer into main.
>
> **Key facts**
> - Treat everything from the renderer (paths, session IDs, branch names, repo slugs, file slugs, MCP config
> dirs) as untrusted: main must validate it before any filesystem access, argv use, or network request.
> - Temp dirs main writes into must be mode `0700` on POSIX and uid-suffixed, or random like the Chrome-import snapshot (`uidScopedTempDir` in
> `src/main/ipc-handlers.ts`, `getStatusDir` in `src/main/hook-status.ts`); a fixed name lets any local user
> squat it and break pastes/screenshots for everyone.
> - Main window runs `nodeIntegration: false`, `contextIsolation: true`, `sandbox: true`; webview guests are
> pinned the same way in `will-attach-webview`, and browser-tab webviews must set no `allowpopups`
> (`src/main/main.ts`).
> - Renderer-supplied session IDs must match the bare-token regex (`TRANSCRIPT_ID_RE` in the claude/copilot
> providers, `CLI_SESSION_ID_RE` for `pty:create`): no separators, no leading `-`/`.`; transcript-declared
> Pi/OMP header ids are gated by `COMPATIBLE_SESSION_ID_RE`.
> - The gate root set is main-owned: `getKnownProjectPaths()` (`src/main/store.ts`) canonicalizes and keeps
> only existing dirs via `deriveGateRoots`; never trust the renderer's projects array verbatim.
> - Destructive app shortcuts must not fire while typing in a text entry (only view toggles pass); the xterm
> textarea is deliberately excluded so terminal keys keep working.
> - P2P sharing is opt-in with negotiated read-only/read-write modes: read-only panes must drop paste input,
> and both sides must validate inbound frames before handling; never send scrollback/output before host
> verification.
> - MCP connect is gated to http/https with loopback exempt, redirects refused via `pinnedFetch`
> (`src/main/mcp-client.ts`), and `mcp:*` write targets checked by canonical path against an allowlist (a profile dir, a known project, or a folder inside one)
> (`isManagedMcpConfigDir` / `addServer` checks in `src/main/claude-cli.ts`).

**Sections**
- [Trust model](#trust-model)
- [UID-scoped temp directories](#uid-scoped-temp-directories)
- [PTY spawn and shell quoting](#pty-spawn-and-shell-quoting)
- [Chrome-cookie import](#chrome-cookie-import)
- [Renderer-supplied names and slugs](#renderer-supplied-names-and-slugs)
- [Session-ID validation](#session-id-validation)
- [Shortcut, webview and sharing safety](#shortcut-webview-and-sharing-safety)

## Trust model

The renderer sends privileged work through preload and main-process IPC. Validate project paths, including
symlinks, before filesystem access. `statusFilePath()` validates UI session IDs before using them as filenames
in the hook-status directory — `getStatusDir()`, i.e. `os.tmpdir()/finevibe-<uid>` on POSIX (the bare
`finevibe` spelling is Windows-only, see below). A pasted clipboard image crosses the same boundary as bytes
only: main generates the filename inside `uidScopedTempDir('finevibe-paste')` — `finevibe-paste-<uid>` on
POSIX — and allowlists the image formats, so the renderer cannot aim a paste at a path. Clipboard file lists
(browser `FileNameW`, `CF_HDROP`, the Finder plist, `text/uri-list`) are read by main and injected as path
text only — never written to, and relative names are dropped — so a paste can name files but can never choose
a write target.

## UID-scoped temp directories

The temp directories main writes into are uid-suffixed and `0700`: `getStatusDir()`
(`src/main/hook-status.ts`) yields `<tmpdir>/finevibe-<uid>`, and `uidScopedTempDir()`
(`src/main/ipc-handlers.ts`) yields `<tmpdir>/finevibe-paste-<uid>` for clipboard pastes and
`<tmpdir>/finevibe-screenshots-<uid>` for embedded-browser screenshots on POSIX — the bare
`os.tmpdir()/finevibe`, `finevibe-paste` and `finevibe-screenshots` spellings are the pre-fix names — and keep
the bare names on Windows, where `%TEMP%` is already per-user. The suffix is the security property, not
cosmetics: `os.tmpdir()` is world-writable, so a fixed name under `0700` is claimed by whoever creates it
first and every other user's `mkdir` then fails `EACCES`. A fixed paste dir was a machine-wide denial of
service for one local `mkdir /tmp/finevibe-paste`: pasted images stopped materialising for every user, with
the failure visible only in main's console. The screenshot dir had the same shape (audit row 95, one local
`mkdir /tmp/finevibe-screenshots` offlining browser screenshots for every user, the foreign-owned dir also
being the write-squat target for what got written into it), so both writes go through the one helper and both
`mkdir` calls pass `mode: 0o700`.

The suffixed names are still guessable, and `mkdir` succeeds on a folder that already exists, so
`claimPrivateDir()` (`src/main/fs-utils.ts`) checks each one after creating it: a real directory (not a link)
owned by this user, whose group and other access is removed when it has any. When the check fails, an image
paste attaches nothing and a screenshot reports an error. The status directory is created when the module
loads, so nobody can take the name later, and falls back to `~/.finevibe/status` when another user already
holds it. Tests: `src/main/claim-private-dir.test.ts`.

## PTY spawn and shell quoting

PTY arguments and environment variables cross a trust boundary. Keep `shell: false`, Windows argument
quoting/rejection, and provider-owned environment filtering described in
[provider contracts](provider-contracts.md). The embedded webview and Chrome-cookie import handle third-party
content and account data; keep browser partitions and permission checks separate from terminal state. Paths a
file drop or paste types into a PTY are shell-quoted first (`quoteShellPath` in
`src/renderer/components/terminal-utils.ts`): POSIX single quotes with `'` escaped as `'\\''`, Windows double
quotes with a trailing `\` doubled so it cannot swallow the closing quote; a Windows path containing `"` is
refused there (P1-20) — `\"` is not a literal quote to cmd.exe, it closes the quoted region and leaves
everything after it live, the same reason the spawn path rejects quote-bearing arguments — and the pane alert
banner names the refused path. Paths with no shell-significant characters pass through unquoted. Unquoted, `My
File.pdf` reached the prompt as two arguments every provider reads as two missing files (`9b206f9`).

## Chrome-cookie import

Chrome-cookie import never touches the user's profile in place. Main copies `Cookies` (`Login Data` is
deliberately NOT copied — P2-46) into a fresh `os.tmpdir()/finevibe-chrome-import-<16 hex>` directory
(`src/main/chrome-import/copy.ts` (`snapshotProfile`:100)), deliberately skipping the WAL/journal sidecars
(`copy.ts:17-20`), and the snapshot is removed in a `finally` on every path, decrypt throws included
(`src/main/chrome-import/importer.ts runImport`); the snapshot is opened read-write
(`src/main/chrome-import/cookies.ts:52`), so the copy is what keeps Chrome's own store untouched. The renderer
names only a profile id: `chromeImport:run` takes `{profileId}` and main resolves it through a containment
check that throws `Invalid Chrome profile id` for any id escaping the Chrome user-data root
(`src/main/chrome-import/paths.ts chromeProfileDir`); only Google Chrome is discovered on Windows and macOS,
from one fixed path each, and Chrome or Chromium on Linux, from seven fixed paths (`chromeUserDataDir`) — no step accepts a renderer-supplied path. Decryption is per row,
and exactly one row class is dropped silently: a Windows App-Bound value (`v20` on Chrome 127+, or `v11`),
counted as `skippedV11` (`src/main/chrome-import/decrypt.ts:34-37`, `cookies.ts:78-81`). Every key-level
failure — macOS keychain denial/timeout, a Linux Secret Service lookup failure, any decrypt throw — records
its first reason (`cookies.ts:82-93`; the key lookup itself runs once per import, not once per row), is reported (`importer.ts runImport`): as an
error with `ok:false` when no cookie was imported, else as a warning beside the imported count. A denied keychain can never be reported as an empty
success. Plaintext results land in the shared `persist:finevibe-browser` partition (`importer.ts runImport`),
the same cookie store the embedded browser uses, and `chromeImport:clearCookies` clears that partition's
cookies wholesale, not just the imported rows (`importer.ts clearImportedCookies`). Progress is pushed by main
on `chromeImport:progress` to the sending webContents only (`src/main/ipc-handlers.ts:1607-1613`), and there
is no cancel channel: dismissing the modal unsubscribes the renderer while main imports to completion
(`src/renderer/components/chrome-import-modal.ts:160-170`), so a dismissed import still writes its cookies
into that partition.

## Renderer-supplied names and slugs

Renderer-supplied agent file slugs become file names, so `writeAgentFile`/`deleteAgentFile`
(`src/main/providers/agent-files.ts`) reject any slug containing path syntax — the allowlist is
`[A-Za-z0-9._-]+` — and a crafted slug cannot escape the agent directory (`2db2e70`).

Renderer-supplied branch names become `git checkout` argv entries. `requireValidBranch`
(`src/main/git-status.ts`) rejects a non-string, empty, or leading-`-` name before any exec, then runs `git
check-ref-format --branch` on the same value, and only then do `checkoutGitBranch`/`createGitBranch` (behind
the `git:checkoutBranch` / `git:createBranch` IPC) run `git checkout <name>` / `git checkout -b <name>`. The
leading `-` is the concrete risk: git parses it as a checkout flag, not a rev, so a branch spelled `-f`
force-discarded the project's uncommitted working tree. `--branch` is the variant that accepts a
single-segment name like `main`, and git's own grammar rejects the rest of the shapes that break checkout
(`..`, `~`, `^`, `:`, `@{`, control chars, trailing `.`/`/`, `.lock`); every call is `execFile` argv with no
shell, so quoting is not a concern.

## Session-ID validation

A `cliSessionId` arrives from the renderer (`session:transcriptExists`, `session:exportArchive`, the resume
path) and resolves to a path whose existence — and then content — the renderer learns. `TRANSCRIPT_ID_RE`
(`src/main/providers/claude-provider.ts`, `src/main/providers/copilot-provider.ts`) is
`^(?!\.)[A-Za-z0-9._-]{1,128}$`, and an id outside it returns `null` before any filesystem probe, because
those two providers interpolate the id into the path they `existsSync` (Claude
`<configDir>/projects/<slug>/<id>.jsonl`, Copilot `~/.copilot/session-state/<id>/events.jsonl`): a `../../x`
id was an existence oracle over the whole filesystem. The other providers do not interpolate and are not
regex-gated — `getTranscriptPath` in `src/main/providers/pi-provider.ts`, `omp-provider.ts`,
`codex-provider.ts` and `gemini-provider.ts` reads the on-disk session directories/filenames and matches the
id against those entries (`_<id>.jsonl`, `-<id>.jsonl[.zst]`, `session-…-<shortId>.json`), so a traversal id
matches nothing instead of opening a path; Pi/OMP additionally confirm the id from the transcript header
(`header.id !== cliSessionId` skips) plus the recorded cwd, and Gemini — whose filename encodes only the first
8 id characters — re-checks the full id inside a bounded head and returns no path when no
readable head contains it.

The gate above covers the id the renderer supplies. The id a Pi/OMP transcript *declares* is untrusted input
pointing the other way: it is parsed out of a transcript file, becomes that session's `cliSessionId`, and
later reaches argv (`--session` / `--resume`) and filename suffixes. `sessionHeaderFromWindow` accepts a
header id only inside `COMPATIBLE_SESSION_ID_RE` = `/^[A-Za-z0-9_-]{1,128}$/`
(`src/main/providers/pi-compatible-transcripts.ts COMPATIBLE_SESSION_ID_RE`, applied at
`sessionHeaderFromWindow`) — wider than a UUIDv7 so a future id format does not break resume, and excluding
every character that could break out of a `cmd.exe` argv token (`"`, space, `&`, `|`, `%`, path separators). A
header declaring any other id yields no descriptor: the transcript is neither adopted nor offered as
resumable. Since 2026-12-10 header ids feed search, resume lookup and the legacy copy
(`src/main/legacy-transcript-copy.ts`); a live tab's id comes from its session report instead.

Session report (Pi/Pi-Bolt/OMP). Each launch's CLI appends `{v, event, reason, file, id}` lines to `<launch
dir>/session-report.ndjson` through the FineVibe extension (`src/main/session-report-extension.ts`). The
report path is main-derived: the env var `FINEVIBE_SESSION_REPORT` is set by `buildEnv` from the sanitized
launch dir, and a session's own env vars cannot override it (`PROVIDER_OWNED_ENV_KEYS`,
`src/shared/env-vars.ts`). `readLatestSessionReport` reads a bounded tail and keeps an entry only when `id`
matches `/^[A-Za-z0-9_-]{1,128}$/` (the same argv-safe set); `file` is kept only as an absolute `.jsonl` path
and is NOT contained to the CLI store: only the tab's own CLI, running as the user, writes the report, and it
can already read anything the user can, so a report naming another `.jsonl` grants nothing new (accepted,
audit 2026-12-10). The report is deleted at registration, before the spawn, so a re-spawn never re-adopts a
previous launch's entry.

## Shortcut, webview and sharing safety

Destructive app shortcuts do not fire while the user is typing. The shortcut manager suppresses every shortcut
except pure view toggles (zoom, panels, help) when the key event targets a real text entry (input, textarea,
select, contenteditable) — Ctrl+W mid-rename used to close the session — and a visible modal overlay swallows
app shortcuts entirely except zoom and Help, leaving ESC/Enter owned by the dialog. The xterm helper textarea
is deliberately not a typing target: terminal panes forward keys to the PTY, so Ctrl+T/Ctrl+W/Ctrl+1-9 keep
working inside a terminal (`6af0c7a`).

The main window runs with `nodeIntegration: false`, `contextIsolation: true` and `sandbox: true`; the preload
reaches main only through `contextBridge` and sandbox-safe Electron modules, so it cannot import local
CommonJS helpers (the zoom bounds are duplicated in `src/preload/preload.ts` for that reason). A `<webview>`
guest's privileges are renderer-controlled, so `will-attach-webview` on the main window's host webContents
(Electron 41 has no App-level event) pins `nodeIntegration` off, `contextIsolation`/`sandbox` on, and keeps a
`preload` only when it is the shipped browser-tab-preload (source `src/preload/browser-tab-preload.ts`);
destinations stay unrestricted because loading arbitrary remote pages is the feature. Browser-tab webviews set
no `allowpopups`, so a guest `window.open()`/`target=_blank` has no attach target and a popup can never
inherit a tab's session partition or imported Cookie jar; the renderer-side `new-window` event that used to
intercept these was removed by Electron (deprecated v30, gone by v32), making the main-process guest pinning
above the only popup backstop. Guest permission request/check handlers are installed by main on the guest's
partition session (`session.fromPartition` in `src/main/main.ts`), never by the renderer. The URL bar rejects
`javascript:` and `view-source:`.

P2P sharing is opt-in. The host chooses read-only or read-write access; read-write gives the peer terminal
command execution. A generated 128-bit share key encrypts connection codes and authenticates the data channel.
Do not send scrollback, live output or resize frames before host verification. Treat both the key and codes as
sensitive and end a share when the user closes it. The shared pane's right-click menu (Copy / Select all /
Paste) follows the negotiated mode: a read-only pane wires Paste to a write function that drops everything, so
a viewer's menu can never send input to the host's PTY (`9b206f9`). Each side treats the other's frames as
untrusted: the host validates its inbound leg (`peer-host.ts`), and the guest runs every host frame through
`parseHostMessage` (`peer-guest.ts`), which drops a frame with non-integer or out-of-range `cols`/`rows`, an
unknown mode, a non-string payload or a malformed challenge before any handler sees it (OPEN-57).

Global search writes derived plaintext user text and working directories to `search-index-v3` under Electron
user data. Source-path hashes obscure filenames but are not encryption. The index is rebuildable and separate
from provider transcripts and the persisted application state. See
[performance and resource limits](performance.md) for retention, invalidation and rebuild instructions.

MCP connect and write gating, the pty launch gate and the filesystem/gate-root rules live in [security-mcp-and-paths.md](security-mcp-and-paths.md).