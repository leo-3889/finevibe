# Security boundaries: MCP, launch and filesystem gates

> **Read this when** changing MCP connect/write paths, the pty launch gate, filesystem enumerate/confirm gates, managed-config reads, or the gate-root set.

**Sections**
- [MCP, launch and filesystem gates](#mcp-launch-and-filesystem-gates)
- [App scheme, CSP and crash capture](#app-scheme-csp-and-crash-capture)
- [Structural gates and remaining input checks](#structural-gates-and-remaining-input-checks)

Part of the [security boundaries](security-boundaries.md). The renderer/main trust model, temp dirs, PTY quoting, cookie import, slug and session-id validation and app-scheme rules live in [the security boundaries contract](security-boundaries.md).

## MCP, launch and filesystem gates

MCP connect URLs are gated in main: `mcpUrlPolicy` (`src/main/mcp-ipc-handlers.ts`) accepts only http/https —
every other scheme is rejected — passes exact loopback hosts (`localhost`, `::1`, and the `127.0.0.0/8`
literals the URL parser normalizes to), and requires an explicit user confirmation dialog (Cancel default)
before any other http(s) connect; an empty URL (stdio-style config) is not gated. The exemption is never a
name suffix: the gate performs no DNS, so `*.localhost`, a trailing dot, and IPv4-mapped IPv6 all fall through
to confirm — a suffix rule would hand the loopback decision to the resolver/hosts file. Rejections and
cancellations surface through the `McpResult.error` channel so the renderer never sits on "Connecting...".

That policy only ever sees the URL the user typed, so `connect` (`src/main/mcp-client.ts`) also pins the
connection: `pinnedFetch(new URL(url).host)` is passed as the `fetch` option of both transports (the SSE
client when the URL ends in `/sse`, the StreamableHTTP client otherwise). It sets `redirect: 'manual'`, throws
on any 3xx response naming the `Location` origin, and re-checks the final response origin against the approved
host. The SDK builds its requests with plain `fetch` and the spec default `redirect: 'follow'`, so without
this a loopback-exempt endpoint — the no-confirm path — answering `302 -> https://attacker.tld/` would ship
the whole MCP handshake and every JSON-RPC payload built from user content to a host no dialog ever named.
Refusing the hop beats re-running the confirm dialog for it: an MCP endpoint is one fixed URL, so a real
server never needs to change host.

The `mcp:*` write path takes renderer-chosen paths. `addMcpServer` (`src/main/claude-cli.ts`)
derives `<configDir>/.claude.json` from a `configDir` that arrives verbatim in the `mcp:addServer` args, so a
non-empty `configDir` is gated by `isManagedMcpConfigDir`: canonical containment (`canonicalPath` in
`src/main/fs-utils.ts`, i.e. `path.resolve` + `realpathSync`) under a stored profile's `configDir` or a known
project path from `getKnownProjectPaths()`. Canonical comparison is the point: the renderer spells the
same directory with other casing, separators or a junction and `path.resolve` normalizes none of those, so a
string compare would miss a legitimate target while an unvalidated write target is an
arbitrary-file-write sink whose payload gets executed - the next CLI launched with that `CLAUDE_CONFIG_DIR`
reads the file back as the MCP servers to start. A rejected path throws `Not a writable MCP config path:
"<path>"` and the `mcp:addServer` handler maps the throw to `{success:false,error}`.

`pty:create` is the one process-launch channel: the provider CLI runs with renderer-supplied flags in a
renderer-supplied cwd, so the handler gates the launch before anything is installed or spawned (P1-15). The cwd must
canonically sit inside a known project (`isWithinKnownProject` — worktree launch cwds are project dirs too). A
non-empty `configDir` must pass `isManagedMcpConfigDir`, the same canonical allowlist `addMcpServer` enforces
on its write target. An empty `configDir` means none on every channel: passed on as it is, it would make the
provider read and write config relative to the app's own folder. A blank path is refused for the same reason
(`givenPath` in `src/main/ipc/fs-domains.ts`). `pty:createShell` takes the same cwd gate — its production callers (project terminals)
pass the project's own path. A refusal matches pty-manager's pre-spawn rejections, not a throw: the reason is
written into the pane via `pty:data` and the exit carries `SPAWN_REJECTED_EXIT_REASON`
(`src/main/ipc-handlers.ts`, `pty:create`/`pty:createShell` rejection paths), so the pane stays up and no
crash is archived for a session that never spawned. The per-launch sessionDir (Pi/OMP) is main-derived
(`src/main/launch-session-dir.ts`), never renderer-chosen.

The fs channels that stat/enumerate renderer-named directories take the read gate widened with the home tree
(`isAllowedEnumeratePath` = `isAllowedReadPath` + `isWithinHomeTree` + `isWithinDefaultProjectsFolder`,
`src/main/ipc/fs-domains.ts:78-169`): known projects + CLI config allowlist + the home tree + the default
projects folder, because the pre-project add (`fs:isDirectory`) and new-project picker (`fs:listDirs`) flows
run in home before any project exists. `fs:listDirs` on a directory outside home + known roots asks the
confirm dialog first — Cancel is the default and the deny answer, the same shape as the MCP remote-host
connect — and returns `[]` on deny (P1-19); the answer is memoized per canonical dir for the session and
concurrent callers share one in-flight confirm dialog (`outsideHomeConsent`/`outsideHomeConsentInFlight` +
`confirmHomeOutsideListingOnce`, `src/main/ipc/fs-domains.ts:234-247`), so a keystroke burst on the
Add-Project path input pops at most one native dialog per dir (S4-04, C2M-10); `fs:isDirectory` outside home +
known roots asks the same confirm and answers `false` on Cancel (P2-38: it is `fs:exists`' existence oracle
with a second spelling — the original silent `false` without statting reported existing non-home directories,
the Windows norm of projects on `E:\` drives, to project-add as "Directory does not exist"). The renderer
probes it in the New Project modal on blur, Browse, autocomplete selection, the programmatic name→path rewrite
and once for the open prefill — the prefill and the rewrite are the default projects folder and its child,
both enumerate roots, so neither can raise the confirm; it never probes per keystroke on a hand-typed path,
and never on modal dismissal. `fs:unwatchDir` mirrors `fs:watchDir`'s `isAllowedProbePath` gate (P2-30):
unwatch is destructive — the watcher refcounts by path alone, so any frame naming a watched dir silently drops
the other frames' refs — and a path the watch side refuses must not be unwatchable.

The enumerate root set above also includes the preferences' default projects folder
(`isWithinDefaultProjectsFolder`, `src/main/ipc/fs-domains.ts:132-137`): the New Project modal composes
`<defaultProjectsFolder>/<name>` and probes it BEFORE the project exists, and on Windows that folder is
routinely a second drive (`E:\dev`) — under the old root set the probe opened a confirm whose Cancel
`fs:isDirectory` answered as "Directory does not exist" for a directory that exists. It is an ENUMERATE root
ONLY: `isAllowedReadPath` (`fs:listDir`, `fs:readFile`, the file-tree channels) never consults it, so naming a
folder for new projects authorizes stat/enumerate of what the modal composes there, not reading arbitrary
files inside it; and a blank/absent value matches NOTHING, because `path.resolve('')` is the cwd and an unset
preference would silently admit every cwd subtree.

`fs:ensureDirectory` is that modal's Create verb, and the one pre-project channel that WRITES. The renderer
names a path and never creates one: the handler resolves it through `resolveUserPath` (`src/main/fs-utils.ts`)
— expand `~`/`%NAME%`, then `path.resolve` — the resolve step shared by the `fs:` channels that take a typed path
(stat, expand, create, clone), and what turns the renderer's `/`-joined spelling (`E:\AI/Acme`, from its own string
joins) into `E:\AI\Acme` before it reaches the gate, the disk, or the persisted project path. The gate is the
enumerate shape above (the `fs:cloneRepo` destination gate) plus `fs:isDirectory`'s parent-consent cascade: a
target inside home, a known root, the default projects folder, or a target whose parent an earlier confirm or
a native picker's selection already authorized, is created with zero dialogs; anything else only after that
explicit confirm. The answer is typed, never a boolean: `{ok:true, path}` carries main's canonical spelling
(the renderer persists THAT, not its own string), a denied consent is `{ok:false, error:'Location is outside
your home directory and was not confirmed'}` — an ERROR, never a report of non-existence, which is the
conflation that made an existing non-home folder unaddable — an existing file at the target is `Not a
directory: <target>`, and any other errno surfaces as `<code>: <message>` instead of silently doing nothing.

`isManagedMcpConfigDir` is exported from `src/main/claude-cli.ts` and gates the transcript READ paths too
(P2-113): `claude-provider.getTranscriptPath` refuses a renderer-supplied `configDir` outside the managed
roots before any `existsSync`. The pi/omp lookup (`findTranscriptPathSync`) trusts its caller: the IPC handlers
(`src/main/ipc-handlers.ts`) refuse an unmanaged `configDir` before they call it.
Ungated, `session:transcriptExists`, `session:exportArchive` and resume answered "does this path exist / what
does it contain" for any directory the renderer named; a refused dir now returns the provider's not-found
shape (null → `false`), the honest absence. `provisionProfileDir` (`src/main/profiles.ts:98-113`) requires a
renderer-supplied `customPath` to canonical-contain inside the home tree — every CLI config dir a user picks
and the managed `PROFILES_ROOT` live under the user's tree — and rejects before the `mkdir` (P2-39).
`chromeProfileDir` (`src/main/chrome-import/paths.ts chromeProfileDir`) is a canonical containment, not a
string prefix: a profile dir symlinked inside the Chrome user-data dir no longer smuggles its link target's
cookie DB into the import (P2-3); the `'.'` root identity stays allowed.

The root set every gate above compares against is main-owned (P1-12). `getKnownProjectPaths()`
(`src/main/store.ts`) is never a verbatim copy of the renderer's `projects` array: every writer — `saveState`,
`saveStateSync` (the quit path) and the boot seed inside `getKnownProjectPaths` — funnels the payload through
`deriveGateRoots`, which canonicalizes each project path, keeps only existing directories and logs every drop.
A `store:save` carrying an invented root (`{ path: 'C:\\' }`) persists nothing the gate will trust, and a
peer-written `state.json` is met with the same validated subset at load. What the check does not prove
is intent: a project path that names an existing folder is accepted from `store:save` whichever part of the
renderer wrote it.

The git chain closed the two links that made `~/.claude` a recursive-delete target (P1-17): `git:watchProject`
admitted watched roots through the READ allowlist, `requireGitRoot` trusts `gitWatchedRoots`, and an untracked
discard with an empty `filePath` resolved to the watched directory itself. `git:watchProject` now registers at
the PROJECT tier (`isWithinKnownProject`) — the CLI config trees stay readable for the config panels and never
join the watched set; legit watches pass the active project's path. A worktree outside the project folder is
not a project dir and is never admitted by a watch. It has its own route (OPEN-260): when `git:getWorktrees` runs on a
project root, main records the folders its own `git worktree list` returned (`rememberProjectWorktrees`,
`src/main/project-gates.ts`), and `requireGitRoot` accepts exactly those folders - not a parent, not a subfolder. Listing from a
worktree, or from a repository nested in the project, records nothing. Each folder must pass the project-path check
(`canonicalGateRoot`, `src/main/store.ts`), so a CLI config folder, the home folder or a filesystem root stays refused even if
`.git/worktrees` names it. The next listing drops a removed worktree, and closing the project drops them all. The diff tab
needs two more answers there: `fs:exists` and `fs:watchDir`/`fs:unwatchDir` also accept paths inside such a worktree
(`isAllowedProbePath`, `src/main/ipc/fs-domains.ts`); every other `fs:` channel still refuses them. `requireGitFilePath` refuses spellings that resolve to the root (`''`, `.`, `x/..`) before
any handler runs — every git file channel is a single-file op. And `gitDiscardFile` (`src/main/git-status.ts
gitDiscardFile`) proves its own bounds on every call: the cwd must sit inside a real working tree (`rev-parse
--show-toplevel`), the target must be strictly inside the tree root, and an untracked discard requires git's
own `ls-files --others` to report content at the pathspec while `ls-files` reports no tracked file and
`ls-files --others --ignored` no ignored file under it (OPEN-52: an untracked folder holding an ignored `.env`
would otherwise be deleted unseen) — every removal is git-vouched, and the tree root is never a target.

The gates above are covered by unit and integration tests on Windows in this tree; none of them is verified in
a running or packaged app.

## App scheme, CSP and crash capture

The app document is served over a privileged custom scheme, which is itself a privilege boundary.
`src/main/app-scheme.ts` registers `app://` as `standard + secure + supportFetchAPI + stream + corsEnabled` —
at `main.ts` module scope, because Electron refuses privileged registration after `ready` — and serves exactly
the built renderer directory. `resolveAppPath` decodes the pathname, maps `/` to `index.html`, resolves it
against `path.dirname(RENDERER_INDEX_PATH)`, and yields nothing for a path that lands outside that root; the
containment compare is case-insensitive because Windows paths are, so `/../../package.json` and its `%2e%2e`
spellings are 404s rather than reads. Response types come from an explicit extension map, not a guess, because
Chromium enforces strict MIME checking on module scripts. The handler rewrites the app document on its way out
(early crash capture, below): a fresh nonce and the inline script's SHA-256 are substituted into the served
HTML and mirrored into a `Content-Security-Policy` response header, so the served document is governed by TWO
policies (the file's `<meta>` and the header), each carrying that load's nonce. `webSecurity` stays on and the
`webPreferences` are unchanged (`nodeIntegration: false`, `contextIsolation: true`, `sandbox: true`). The
scheme exists because ES-module chunk splitting is not executable on `file://` (see "Renderer bundle" in
[performance and resource limits](performance.md)); `secure: true` keeps the secure-context APIs the renderer
already uses (`crypto.randomUUID` in board/grid/terminal ids) working as they did on `file://`, which Chromium
treats as potentially trustworthy. The navigation guard accepts exactly `app://finevibe/index.html`
(`isAppDocumentUrl`, unit-tested in `src/main/app-scheme.test.ts`) — any other host, path or scheme is
prevented — so a stray anchor in rendered content still cannot navigate the window off the app document.

The renderer's own network surface is CSP-bounded, and the bound was set from measurement (2026-10-28):
`src/renderer/index.html` ships `connect-src 'self' https:`, which is exactly what the renderer does — three
`fetch()` sites (GitHub contents API + file downloads over https, `./CHANGELOG.md` on `'self'`), no cleartext,
no WebSocket, no XHR, no service worker. `http:` was removed from the policy with that census; a future
cleartext fetch fails at the policy, not silently. The discussions feed is fetched by main
(`src/main/discussions-feed.ts`): github.com sends no CORS header, and the URL is fixed in main, so the
renderer cannot steer it.
`frame-src *` stays
because the in-app browser tab's guests load arbitrary sites (guests are isolated by the preload pin, not by
this directive), and `style-src 'unsafe-inline'` is required by components that set inline style attributes
through `innerHTML`. `script-src 'self'` means no inline script authored in the renderer; the single exception
is serve-time-injected (audit row 16, next paragraph), which each policy admits via `'nonce-…'` + `'sha256-…'`
— with the app on `app://finevibe`, `'self'` is that origin, so the entry and every split chunk are
same-origin module scripts and a chunk from anywhere else is refused. WebRTC session sharing is not governed
by `connect-src`, so it needed no change.

Renderer crash capture covers the import-time gap (audit row 16). The bundle installs its
`error`/`unhandledrejection` wiring at module top level, so a crash during module (import) evaluation happened
before any listener existed. The fix is the serve-time injection in `src/main/app-scheme.ts`:
`src/renderer/index.html` is nonce-free at rest and carries three `__FV_CRASH_*` placeholder tokens (meta CSP
script-src, and a comment anchor before the module script); the scheme handler replaces them per response with
a 128-bit random nonce (`newCrashNonce`), the SHA-256 of `EARLY_CRASH_SCRIPT_SRC`, and a `<script nonce="…">`
running that exact one-line handler, and serves the same CSP as a response header. A tampered inline script
fails both authorizations at once (the header and the meta each check the nonce and the hash — a meta-only
hash source is inert, so the meta carries the nonce too), and `injectEarlyCrashCapture` throws rather than
serve an un-substituted token (an un-replaced template would silently disable capture). The inline handler
only appends `error:`/`rejection:` strings to `window.__fvEarlyCrash` (cap 5, mirroring the bundle's flood
cap); `drainEarlyCrashes` (`src/renderer/early-crash.ts`) hands the entries to the bundle's existing
`reportRendererError`, so early crashes land in the same `finevibe.log` + debug-ring transport and the array
is cleared so nothing re-reports. The injected script is covered by static tests in `app-scheme.test.ts`: the
shipped file's token layout, byte-exact hash of the injected bytes against the served CSP, nonce
uniqueness/alphabet, and the drain's clear-on-take semantics (`early-crash.test.ts`).

## Structural gates and remaining input checks

Two structural gates keep the IPC boundary honest rather than merely documented.
`src/main/ipc-channel-parity.test.ts` scans the sources and fails the suite when preload invokes a channel
main never registers, when main pushes a channel no preload listener receives, or when a registered handler is
dead — the drift mode of a surface of more than a hundred channel names (the gate asserts scanner FLOORS, not exact counts,
so the census lives in [FEATURES §29](FEATURES.md) and no test fails when it drifts) is a silent runtime gap,
and those floors are what guard the scan itself. Argument validation stays per-channel at the gate that owns
the risk (project-path allowlists, git-root binding, size and prefix caps, the `fs:expandPath` type guard)
rather than a blanket schema layer: a schema validates shape, and the threat this boundary defends against is
a renderer that supplies well-shaped strings pointing at the wrong files — which is what the path gates are
for. The renderer crash capture added in the same pass writes only the Error's own text (message, file, line,
stack) into the user-local `finevibe.log` and the debug ring; it adds no session content, environment
or credentials of its own, but an error text that quotes some is written as it is. The serve-time inline handler captures the same text for crashes the bundle-side listeners
cannot see (see the row-16 paragraph above).

The publish boundary has its own control: `.githooks/pre-push` (wired by the `prepare` script, so `npm
install` enables it) scans everything a push would make public against `.secrets.patterns` - credential-shaped
tokens (provider PATs, AWS/Slack/Stripe live keys, Google keys, JWTs, private key blocks), `user@host` emails
on the four consumer mail domains, and the fixture identities this repo's history was scrubbed of. A new ref
scans its whole tip tree; an update scans only the lines each rev in the range ADDS, so a range that publishes
deletions (a scrub commit) does not fire on the content it removes - while a secret added anywhere in the
range still fires even if a later rev deletes the file. The exemptions in force are the `.secrets.allowlist`
the REMOTE already carries, so a push cannot widen its own exemptions; the base's own signature
self-exclusions ride the bootstrap push that ships the allowlist. Line-level carves: a `pii-allow` marker
(used by synthetic test fixtures), the synthetic SHA alternates, and the synthetic `/home/<fixture-user>/`
spellings (`ALLOW_USERS` in the hook names the set). Files that carry the rule literals verbatim
(`.secrets.patterns`, `.secrets.allowlist`, the hook itself) are exempt by path. It blocks pushes from this
clone, not the remote: the remote-side gate is out of scope, and `--no-verify` is the documented escape hatch
of a local control.

Renderer-supplied values that reach a process, the shell or the user's environment are shape-checked in main
(OPEN-58): `pty:create` refuses a `cliSessionId` outside `CLI_SESSION_ID_RE` (a bare token, no separator, no
leading `-` or `.`), because it lands in argv and Pi's `--session` also accepts a path; `app:openExternal`
opens the parsed `URL.href`, not the raw string; `mcp:addServer` with project scope requires a known project;
existing absolute directory that is not a filesystem root and not the home dir or an ancestor of it
(`isUsableDefaultProjectsFolder`); `git:openInEditor` refuses on Windows a file `shell.openPath` would execute
(`WIN_EXECUTABLE_EXT_RE`, `.bat`/`.exe`/`.ps1`/`.js`/`.lnk`/...) and returns the reason to the git panel;
`fs:trashItem` refuses a project root itself (`isKnownProjectRoot`); and `%NAME%` in a typed path expands only
for the path variables in `PATH_ENV_NAMES`, so `fs:expandPath` cannot read an API key out of main's
environment.
