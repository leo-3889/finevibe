# MCP, platform, launcher, IPC and security gates

> **Read this when** changing MCP servers, keychain/prerequisites, the npm launcher or auto-updater,
> any IPC channel, or a security gate.
> Part of the [feature reference](../FEATURES.md) (§23, §27, §28, §29, §30). Each row: behavior, owning
> module(s), tests, notes. `UNTESTED` = no test file exercises the module directly.

**Sections**
- [23. MCP](#23-mcp)
- [27. Keychain, prerequisites, platform](#27-keychain-prerequisites-platform)
- [28. Launcher and updater](#28-launcher-and-updater)
- [29. IPC surface (complete channel list)](#29-ipc-surface-complete-channel-list)
- [30. Security gates](#30-security-gates)

## 23. MCP

| Feature | Behavior (observable) | Module(s) | Test(s) | Limits / bounds |
|---|---|---|---|---|
| Claude MCP config write | `mcp:addServer` edits `mcpServers` in `~/.claude.json` (or profile dir) — the Claude CLI's own config. The add-side write target is gated: a renderer-supplied `configDir` must canonically be (or sit inside) a stored profile's config dir or a known project (`isManagedMcpConfigDir`) — an unvalidated dir is an arbitrary-file-write sink whose `.claude.json` the next CLI launched with that config dir executes; off-list dirs throw `Not a writable MCP config path: …`. Canonical comparison tolerates casing/separator/junction spellings. `isManagedMcpConfigDir` is exported and doubles as the gate for the transcript READ path (P2-113). On Windows a project-scope server is filed (and read) under the key Claude Code writes, `C:/work/app` with forward slashes, matching letter case loosely (`claudeProjectKey`). | `src/main/claude-cli.ts` (`isManagedMcpConfigDir`:669-680, gate at :696; `addMcpServer`:685), `src/main/ipc-handlers.ts` (channel `mcp:addServer`) | `src/main/claude-cli.test.ts` (incl. 'addMcpServer refuses a config dir the store never handed out' and the casing-tolerant accepts) | — |
| MCP client runtime | Connects to external MCP servers over SSE or Streamable HTTP using the official SDK `Client`; per-id connection registry (a connect result is discarded when its entry has been replaced); teardown bounded at 2 s. The transport fetch is pinned (`pinnedFetch`): requests go out `redirect: 'manual'`, any 3xx is refused naming its target, and the final response origin must equal the confirmed host — so a redirect off the endpoint (a loopback-exempt URL answering `302 → attacker.tld`) never carries the handshake and user-derived payloads to an unnamed host. | `src/main/mcp-client.ts` (`pinnedFetch`: 83-118, wired into both transports at :124-130) | `src/main/mcp-client.test.ts` (13 tests, incl. the `pinnedFetch (redirect pinning)` describe) | CLOSE_TIMEOUT_MS 2000. |
| MCP IPC surface | `mcp:connect/disconnect/listTools/listResources/listPrompts/callTool/readResource/getPrompt` → `mcp-client` one-liners. `mcp:disconnect` marks the session id in a disconnect tombstone while it runs; a late `mcp:connect` completing against a live tombstone closes the transport it just created, so a slow connect finishing after its pane was destroyed never registers an orphaned server (`:54-64`). | `src/main/mcp-ipc-handlers.ts:54-113` | `mcp-ipc-handlers.test.ts` (channel wiring); client covered by `mcp-client.test.ts` | — |

## 27. Keychain, prerequisites, platform

| Feature | Behavior (observable) | Module(s) | Test(s) | Limits / bounds |
|---|---|---|---|---|
| Claude keychain isolation | Detects whether the installed Claude Code version namespaces macOS keychain credentials per config dir (`LAST_UNNAMESPACED_VERSION = '2.1.19'` and older share one entry → profiles would share logins); `getKeychainIsolationStatus()` returns supported/unsupported/unknown (3 s `security` probe, macOS only); `pty:create` blocks a profile-bound Claude session with an in-pane error when status is `unsupported`; `profiles:keychainStatus` exposes it to the renderer. | `src/main/claude-keychain.ts` (`LAST_UNNAMESPACED_VERSION`:48, `getKeychainIsolationStatus`:202), `src/main/pty-manager.ts:883-905`, `src/main/ipc/support-domains.ts:24` | `src/main/claude-keychain.test.ts` | 3000 ms probe; 'unknown' never blocks. |
| Python detection | Windows: at startup probes `python --version` then `py -3 --version` (execFile, 3 s each); on success pins the working binary via `setPythonBin` (all hook commands use it); on failure returns the "Python not found… winget install" warning shown to the user. POSIX (audit row 78): RESOLVES `POSIX_PYTHON_CANDIDATES` with `sh -c 'command -v <candidate>'` — never executes an interpreter, because `/usr/bin/python3` without the Command Line Tools is Apple's shim and running it pops the "Install Command Line Developer Tools" dialog during boot — and pins the resolved absolute path, else returns the apt/dnf/brew warning. Row 78 follow-up: resolving the shim is not having Python, so BOTH darwin probes gate an exact `/usr/bin/python3` hit (`APPLE_CLT_SHIM_PATH`) behind `sh -c 'xcode-select -p >/dev/null 2>&1'` (still zero python executed); a refused shim keeps the candidate walk going, so the boot warning stays reachable instead of silently deferring the modal to the first hook. The same candidate list resolves `pythonBin` at `src/main/platform.ts` module load (also zero-exec). | `src/main/prerequisites.ts`, `src/main/platform.ts:33-105` | `src/main/prerequisites.test.ts` (zero-exec: only `sh` locator + `xcode-select` spawns; shim refused with/without CLT, fall-through to a real interpreter), `src/main/platform.test.ts` (same gate at module load, and never off macOS) | 3000 ms per probe. |
| Platform helpers | `isWin/isMac/isLinux`, `pathSep` (`;` vs `:`), `whichCmd` (`where`/`which`), `utf8LocaleEnv`, `POSIX_PYTHON_CANDIDATES` (the one interpreter candidate list, shared with `prerequisites.ts`), `APPLE_CLT_SHIM_PATH` (the path both darwin probes gate behind `xcode-select -p`), `setPythonBin` override. Env levers (diagnostics, not preferences): `FINEVIBE_DISABLE_GPU=1` drops GL app-wide (linux only, decided by `shouldDisableHardwareAcceleration`, applied in `main.ts` before `ready`); `FINEVIBE_DOM_RENDERER=1` (or `__FINEVIBE_DOM_RENDERER__` in devtools) drops only the per-pane WebGL terminal renderer. Rationale and the deb `.desktop` recipe: [packaging](../packaging.md) "GPU escape hatch (Mesa/gfx12 desktop stalls)". | `src/main/platform.ts` (`shouldDisableHardwareAcceleration`), `src/main/main.ts` (pre-`ready` call), `src/renderer/components/terminal-utils.ts` (`domRendererForced`) | `src/main/platform.test.ts`, `src/shared/platform.test.ts` (the shared twin) | `build.mac.minimumSystemVersion` (row 76 mac floor, Electron 41 = macOS 12) is pinned by `src/main/platform.test.ts` (`build.mac.minimumSystemVersion (row 76 mac floor)`) against the declared Electron major. |
| fs utilities | `expandUserPath` (`~`), `canonicalPath` (realpath + case normalization, used by every path gate), `readFileSafe/readJsonSafe/readDirSafe`, `fileExists/dirExists`, binary sniff via first 8000 bytes (`BINARY_SNIFF_BYTES`), `isMacPackagePath` (.app bundle guard). | `src/main/fs-utils.ts` (`expandUserPath`, `canonicalPath`, `readFileSafe`, `readJsonSafe`, `readDirSafe`, `fileExists`, `dirExists`, `isMacPackagePath`) | `src/main/fs-utils.test.ts` | 8000-byte sniff window. |
| Disk-health preflight | Free-space check on the userData volume every 60 s (`statfs`), classifying `ok`/`low`/`unknown` against a 200 MiB low-water mark sized to cover the `state.json` atomic write (tmp + fsync + rename) plus a session export, well before ENOSPC. `onStatus` fires on the FIRST check and on state TRANSITIONS only, so a filling disk yields one warning, not a per-write flood (the 2026-10-23 incident is the contract). The latest status is cached and served on `disk-health:get` so a renderer mounting mid-outage paints its banner at once; pushes go out on `disk-health:status`. Renderer half: the banner row in section 10. | `src/main/disk-health.ts` (`startDiskHealthPreflight`, `getLastDiskHealth`), wiring at `src/main/main.ts` (`startDiskHealthPreflight` + `onStatus` push), `src/main/ipc/leaf-domains.ts` (`disk-health:get`:38), `src/renderer/components/disk-health-banner.ts` | `src/main/disk-health.test.ts` | `DEFAULT_LOW_WATER_BYTES` 200 MiB; `DEFAULT_CHECK_INTERVAL_MS` 60 s; transition-only emission. |

## 28. Launcher and updater

| Feature | Behavior (observable) | Module(s) | Test(s) | Limits / bounds |
|---|---|---|---|---|
| npm launcher | `bin/finevibe.js` resolves the published asset for the platform — Windows `FineVibe-<v>-win-x64.zip` (arm64 is refused with the reason: release.yml builds `--win --x64` only, row 67), macOS `FineVibe-<v>-arm64-mac.zip` / `FineVibe-<v>-mac.zip`, Linux `FineVibe-<v>-linux-x86_64.AppImage` (the `${arch}` macro is extension-aware — `amd64` is the DEB spelling, requesting it for an AppImage 404s every fresh linux install; the deb is never a launcher artifact). Downloads from GitHub releases (repo from the required `FINEVIBE_RELEASE_REPO`), refuses non-HTTPS URLs, follows ≤10 redirects, verifies sha256 against the release digest, installs into `~/.finevibe/app` (`FineVibe.exe` / `FineVibe.app` / `FineVibe.AppImage`), records `version.json`, spawns the app (macOS execs `FineVibe.app/Contents/MacOS/FineVibe` directly — `open --args` activated the already-running instance and dropped both the args and the caller's environment; the app's single-instance lock handles the second launch by focusing, and win/linux semantics are matched); `--update` forces re-download; `--help` prints usage. Windows extraction runs PowerShell through `-EncodedCommand` (UTF-16LE → base64) with the paths riding env vars (`FV_ZIP`/`FV_DIR`), so no path text is ever re-tokenized as PowerShell syntax (`$HOME`, quotes, `[ ]` in a profile path), under a 10 min extraction ceiling. Linux post-install desktop integration rewrites the AppImage's embedded `.desktop`: the `Exec` program becomes the installed AppImage path with the `env APPIMAGE_EXTRACT_AND_RUN=1 …` prefix ALWAYS (row 53: the mount path is the `FINEVIBE_APPIMAGE_MOUNT=1` launch-time opt-in only, and desktop install always writes the prefix — a one-off opt-in must not strand a mount-mode `.desktop`) while the embedded ARGUMENTS carry over — `--no-sandbox` ships in the entry and must survive — except `--appimage-extract-and-run`, which the env prefix replaces; `Icon=finevibe`, `StartupWMClass=FineVibe`, hicolor icons copied to `$XDG_DATA_HOME`. Icon identity resolves on a stock desktop because `the `build.linux.icon` key in `package.json` points at the 9-size `build/icons/` set (16→1024 px, rendered by `scripts/build-icons.mjs` from the repo's own SDF art): a single 1024 px png installed into hicolor is looked up at 256/512 by Ubuntu's `index.theme` and finds nothing, so the launcher/dock icon is blank. A download gets a per-process name, and is verified. On Windows and macOS it is unpacked into a `.new-<pid>` folder; only then does it replace the installed app, which is put back if any file cannot be replaced. On Linux the AppImage replaces the old file in one rename. Leftovers older than a day are removed on the next download. | `bin/finevibe.js` (`buildDesktopEntry`, `installDesktopIntegration`) | `src/main/npm-launcher.test.ts` (loads and executes the script source in a `vm`; the expected linux asset name is derived from `build.linux.artifactName` so launcher and workflow cannot drift together) | 10 redirects max; HTTPS-only; x64-only on linux AND Windows (both refuse arm64 before any request). |
| Auto-updater | Packaged-only; feed defaults to the `resources/app-update.yml` electron-builder baked from `build.publish` (no user env needed — `setFeedURL` is only called for an override), `FINEVIBE_RELEASE_REPO` overrides it, and a baked feed that is unreadable or names a repo other than the fork constant disables auto-update (fail closed). Skipped entirely for portable builds (`PORTABLE_EXECUTABLE_DIR`) and deb installs (`resources/package-type` = `deb` — the linux feed ships the AppImage only because `build.deb.publish` is null, so a deb install has no feed entry: it updates through apt, [packaging](../packaging.md) "Update policy"). The module loads and initialises 5 s after the window opens, or earlier on a manual check (`auto-updater-lazy.ts`); first check 10 s after that, then every 4 h; `update:available/download-progress/downloaded/error` events forwarded to renderer; `update:checkNow`/`update:install` IPC; install path pre-confirms close so NSIS teardown runs the normal flushState/killAllPtys path. **The manual path honors the same gates**: `initAutoUpdater` records why it declined (`disabledReason`), `checkForUpdates()` returns `{ disabled: <reason> }` without touching `autoUpdater` when set, and the About section prints that reason — a click on a deb, a portable `.exe`, or a foreign/unreadable feed used to produce one `update:error` per click (and, on portable, a download that would clobber the portable layout). Per target: NSIS Setup + dmg/zip self-update from the feed; **AppImage is the one self-updating linux artifact** (the linux channel file describes it — `build.deb.publish: null` is what keeps the deb leg from overwriting it); deb → apt; portable `.exe` → the launcher. See [packaging](../packaging.md) "Update policy". An install that cannot start (reported through the updater's `error` event) withdraws the close confirmation, so the next close asks again. | `src/main/auto-updater.ts:8-9,82-170`, `src/main/auto-updater-lazy.ts`, `src/main/ipc-handlers.ts` (channels `update:checkNow`, `update:install`) | `src/main/auto-updater.test.ts` (baked feed read from a real temp resources dir), `src/main/auto-updater-lazy.test.ts` | 4 h interval; 10 s startup delay. |

## 29. IPC surface (complete channel list)

All registrations live in `src/main/ipc-handlers.ts` unless noted — the extracted domain modules are
`src/main/ipc/leaf-domains.ts`, `src/main/ipc/app-domains.ts`, `src/main/ipc/support-domains.ts` and
`src/main/ipc/fs-domains.ts` (the whole `fs` domain, row 26 slice 5). The parity test below asserts the
size: at least 94 `ipcMain` registrations and 15 literal main→renderer pushes. Channel parity between the two ends is a build-time gate:
`src/main/ipc-channel-parity.test.ts` scans the sources and fails if a preload `invoke`/`send` has no
`ipcMain` registration, if a literal main push has no preload listener (the `update:*`, `menu:*` and lead-review pushes go
through a helper and are not scanned), or if a registered handler is dead (scanner
floors guard a silent regex miss; the one dynamically registered channel - `settings:conflictDialogResponse` -
is allowlisted with its site). String arguments are validated by the gate each channel needs (path allowlists,
git-root binding, size/prefix caps); `fs:expandPath` is the only string-taking fs channel with no try/catch,
so it type-guards its argument and answers `''`. Tests: `src/main/ipc-handlers.test.ts` exercises the gated
paths (pty:create/createShell, fs:isDirectory/listDirs/listDir/readFile/unwatchDir, git
status/diff/files/worktrees/watchProject/discardFile,
deepSearch/cancelDeepSearch/syncRestored/release/transcriptExists,
settings:reinstall/validate/declineStatusLine, store:save, config:watchProject, clipboard:write (text, Linux
selection→PRIMARY, explicit-never-PRIMARY), clipboard:readForPaste); channels outside
that set carry per-module tests above or are marked UNTESTED at the IPC layer in the §21-§27 rows.

`profiles:keychainStatus` is a one-line pass-through (`support-domains.ts:24`); it is verified by the
channel-parity scan, not by an `ipc-handlers.test.ts` case (the handler is auto-stubbed there).

- **pty**: `pty:create`, `pty:createShell`, `pty:write`, `pty:flow`, `pty:resize`, `pty:kill`, `pty:getCwd`
- **fs**: `src/main/ipc/fs-domains.ts` — `fs:isDirectory`, `fs:expandPath`, `fs:listDirs`, `fs:listDir`,
  `fs:browseDirectory`, `fs:listFiles`, `fs:exists`, `fs:stat`, `fs:readFile`,
  `fs:readImage`, `fs:ensureDirectory`, `fs:trashItem`, `fs:showInFolder`, `fs:cloneRepo`, `fs:watchDir`, `fs:unwatchDir`
- **store**: `store:load`, `store:save`, `store:save-sync`, `store:startup-prefs`
- **profiles**: `profiles:provision`, `profiles:keychainStatus`
- **menu**: `menu:rebuild` + the pushed `menu:*` commands (`src/main/menu.ts`)
- **log**: `log:write` (renderer lines for `finevibe.log`)
- **clipboard**: `clipboard:write`, `clipboard:readForPaste`, `clipboard:saveImage`
- **provider/config**: `provider:getConfig`, `provider:listProviders`, `provider:checkBinary`,
  `provider:installAgent`, `provider:removeAgent`, `config:watchProject` + pushed `config:changed`
  (`src/main/config-watcher.ts`)
- **session**: `session:buildResumeWithPrompt`, `session:transcriptExists`, `session:exportArchive`,
  `session:cancelDeepSearch`, `session:deepSearch`, `session:resyncStatus`, `session:syncRestored`,
  `session:release`
- **app**: `app:getVersion`, `app:getBrowserPreloadPath`, `app:getDiscussionTimestamps`,
  `app:openExternal` (`src/main/ipc/app-domains.ts`),
  `app:focus` and `browser:saveScreenshot` (`src/main/ipc-handlers.ts`), `app:closeConfirmed` +
  `app:closeCancelled` and `browser:clearIsolatedStorage` (`src/main/main.ts` — the two close lanes sit beside
  the `close`/`before-quit` handlers whose quit-vs-window-close split they answer) + pushed `app:quitting`
  (graceful-quit heads-up to the renderer)
- **chrome import**: `chromeImport:listProfiles`, `chromeImport:run`, `chromeImport:summary`,
  `chromeImport:clearCookies`
- **git**: `git:getStatus`, `git:getRemoteUrl`, `git:getFiles`, `git:getDiff`, `git:getWorktrees`,
  `git:stageFile`, `git:unstageFile`, `git:discardFile`, `git:watchProject`, `git:listBranches`,
  `git:checkoutBranch`, `git:createBranch`, `git:openInEditor`
- **updates**: `update:checkNow`, `update:install`
- **legacy import**: `vibeyard:listImportableProjects` (`src/main/ipc/leaf-domains.ts`, registered beside the
  `app`/`menu`/`update` leaves)
- **storage**: `storage:scan`, `storage:clear`, `storage:retirement`
- **settings**: `settings:reinstall`, `settings:validate`, `settings:declineStatusLine` + the main-driven
  statusLine conflict round trip: pushed `settings:showConflictDialog`, answered by
  `settings:conflictDialogResponse` (send/on, not invoke - `src/main/settings-guard.ts:384-401`)
- **disk-health**: `disk-health:get` (latest classification, for a pane mounting mid-outage) + pushed
  `disk-health:status` (transitions only)
- **browser-bridge** (guest <-> host; registered in `src/preload/browser-tab-preload.ts`, consumed by
  `src/renderer/components/browser-tab/pane.ts`, NOT in `ipc-handlers.ts`): `enter-draw-mode`,
  `exit-draw-mode`, `draw-clear`, `draw-export-strokes`, `draw-load-strokes`, `enter-inspect-mode`,
  `exit-inspect-mode`, `enter-flow-mode`, `exit-flow-mode`, `flow-do-click`; guest to host: `element-selected`, `flow-element-picked`,
  `draw-stroke-end`, `draw-strokes`
- **perf**: `perf:reportBoot` (renderer send: ms from renderer script start to init complete, logged as
  `[boot] renderer init=..ms`), `perf:reportPaint` (first paint, `src/main/main.ts`) + pushed `perf:stats` (main -> renderer, 60 s runtime sample) -
  `src/main/boot-timing.ts`
- **mcp**: `mcp:addServer` — and from `src/main/mcp-ipc-handlers.ts`: `mcp:connect`,
  `mcp:disconnect`, `mcp:listTools`, `mcp:listResources`, `mcp:listPrompts`, `mcp:callTool`,
  `mcp:readResource`, `mcp:getPrompt`

Main→renderer push channels (for reference): `pty:data`, `pty:exit`, `settings:warning`, `app:confirmClose`,
`update:available|download-progress|downloaded|error`, `chromeImport:progress` (`src/main/ipc-handlers.ts`,
per-run sender, payload `ChromeImportProgress`), `git:changed`, `fs:changed` (local watcher),
`disk-health:status`, `app:quitting`, `config:changed`, plus the other git/file change events; from
`src/main/hook-status.ts`: `session:hookStatus`, `session:cliSessionId`, `session:costData`,
`session:sessionName`, `session:toolFailure`, `session:inspectorEvents`, `session:backgroundTasks`; from
`src/main/lead-review.ts`: `lead:review` (the on-complete lead verdict: `LeadReviewNote` + projectId); from
`src/main/boot-timing.ts`: `perf:stats` (`reportRendererBoot` is the inbound `perf:reportBoot`).

## 30. Security gates

| Gate | Behavior | Module(s) | Test(s) |
|---|---|---|---|
| Known-project path allowlist | Every mutating `fs:*` and `git:*` call (except `fs:ensureDirectory` and `fs:cloneRepo`, which take the wider home-tree + explicit-confirm gate) resolves the path (canonical form) and refuses anything outside a known project dir from state.json (`withProjectPath`, `isWithinKnownProject`). | `src/main/project-gates.ts` (`isWithinKnownProject`), `src/main/ipc/fs-domains.ts` (`withProjectPath`:53) | `src/main/ipc-handlers.test.ts` |
| Read allowlist (wider) | Read paths additionally allow CLI config locations: `~/.claude.json`, `~/.mcp.json`, `~/.claude`, `~/.codex`, `~/.gemini`, `~/.copilot`, plus OS-specific ClaudeCode dir (`/Library/Application Support/ClaudeCode`, `C:\Program Files\ClaudeCode`, or `/etc/claude-code`). `fs:exists` and `fs:watchDir`/`fs:unwatchDir` also accept a worktree of an open project (`isAllowedProbePath`), for the diff tab. | `src/main/ipc/fs-domains.ts` (`isAllowedReadPath`, `isAllowedProbePath`) | `src/main/ipc-handlers.test.ts` |
| Git root binding | `requireGitRoot` admits only known projects, registered watched roots (canonicalized; cap `MAX_GIT_WATCHED_ROOTS = 200`) or a worktree main itself found in `git worktree list` of an open project (OPEN-260; `rememberProjectWorktrees`, caps `MAX_WORKTREE_PROJECTS = 200` and `MAX_WORKTREES_PER_PROJECT = 200`; never a CLI config folder) - bounds the `rm -r` discard sink; `requireGitFilePath` prevents `..` escapes inside the root. Gates 12 handlers: the 12 `git:*` channels that take a root-bound path (all except `git:watchProject`, which registers roots under its own validation). | `src/main/ipc/git-domains.ts` (`requireGitRoot`, `requireGitFilePath`), `src/main/project-gates.ts` (`isProjectWorktreeRoot`) | `src/main/ipc/git-domains.test.ts` (gates); `src/main/ipc/git-worktree-roots.real.test.ts` (real repository with a worktree beside it); channel wiring incl. `git:watchProject` gating in `src/main/ipc-handlers.test.ts` |
| Session-id filename guard | UI session ids must match `^[A-Za-z0-9_-]{1,128}$` before becoming STATUS_DIR filenames. | `src/main/hook-status.ts` (`UI_SESSION_ID_RE`) | `src/main/hook-status.test.ts` |
| Profile id slug guard | `^[A-Za-z0-9._-]+$` and not `.`/`..` before any profile dir write. | `src/main/profiles.ts:12-20` | `src/main/profiles.test.ts` |
| cmd.exe arg quoting | Quoting rule + hard rejection of embedded `"` prevents command injection through spawn argv on Windows. | `src/main/pty-manager.ts` (`quoteArgForCmdExe`, `resolveWindowsShell`) | `src/main/pty-manager.test.ts` |
| Web permission allowlists | Host and guest permission sets (see §2): host allowlist + handlers in main; guest allowlist resolved from the webview partition at attach time. | `src/main/main.ts` (`HOST_PERMISSIONS`, `isHostPermission`, `createWindow`), `src/main/webview-guest-pin.ts` (`GUEST_PERMISSIONS`, `pinGuestPermissions`) | `src/main/webview-guest-pin.test.ts` |
| Browser guest preload lock | Only the shipped browser-tab-preload (source `src/preload/browser-tab-preload.ts`) may be a webview preload (pinned in `will-attach-webview`; Node integration off, isolation/sandbox forced on). | `src/main/webview-guest-pin.ts` (`pinWebviewGuest`, `isBrowserGuestPreload`), `src/main/main.ts` (`BROWSER_GUEST_PRELOAD`) | `src/main/webview-guest-pin.test.ts` |
| Paste dir confinement | Pasted files always written to main-generated names inside `<tmp>/finevibe-paste` (`finevibe-paste-<uid>` on POSIX); 25 MiB cap. | `src/main/ipc-handlers.ts` (paste materialization: `PASTE_DIR`/`PASTE_MAX_BYTES`) | `src/main/ipc-handlers.test.ts` |
| Renderer CSP | `default-src 'self'`; `script-src 'self' 'nonce-__FV_CRASH_NONCE__' '__FV_CRASH_HASH__'` (the early-crash listener is an inline script injected at serve time under the nonce, not bundle code); `style-src 'self' 'unsafe-inline'` (components set inline style attributes through innerHTML); `img-src 'self' data: blob: https:`; `connect-src 'self' https:` - tightened 2026-10-28 after measuring every renderer network site (4 `fetch()` calls: GitHub API/feeds over https + `./CHANGELOG.md` on `'self'`; no `http:`, no `ws:`, no XHR, no service worker; WebRTC sharing is not governed by `connect-src`); `frame-src *` is required by the in-app browser tab, whose guests load arbitrary sites. | `src/renderer/index.html` (CSP meta + comment) | runtime-unverified here (no packaged run); the policy is static, the fetch census is documented in the meta comment |
| HTTPS-only launcher download | `followRedirects` rejects any non-HTTPS URL. | `bin/finevibe.js:89-120` (`followRedirects`; HTTPS refusal at :95)` | `src/main/npm-launcher.test.ts` |
