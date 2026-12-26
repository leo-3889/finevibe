# FineVibe contributor guide

This file is the single source of rules for every agent. Codex, Copilot, Pi, Pi-Bolt and Oh my Pi read
`AGENTS.md` themselves; `CLAUDE.md` (Claude Code) and `GEMINI.md` (Gemini CLI) only import it. Change rules
here, never in those two, and never keep a rule only in one tool's private memory: when the owner sets a
standing rule, it is written here or in the doc this file links, in the same session.

FineVibe is an Electron desktop IDE for seven CLI backends: Claude Code, Codex CLI, GitHub Copilot, Gemini
CLI, Pi, Pi-Bolt, and Oh my Pi. Source builds use Node 24 (`.nvmrc`). The published npm launcher accepts Node
18+ and downloads a packaged app.

## Owner rules (standing)

Set by the owner, or agreed practice from working with the owner. They hold for every agent and session until the
owner changes them.

**Commit, push and publish**
- Commit, push, open a PR or release only when asked. "Commit and push" covers that change, not later ones.
- Commits: `<prefix> <lowercase description>`, one line, tests green first, files staged by name (`commit` skill).
- Push only `git push fork main`, fast-forward. Never push to `origin` (upstream, fetch-only) and never force.
- Never skip the pre-push privacy gate, and never widen `.secrets.allowlist` or `.secrets.patterns` to get a
  push through. `archive/*` tags are local backups, some with unscrubbed history: never push one.
- Never delete branches, stashes, tags or files you did not create without asking.
- GitHub settings (Issues, Discussions, security, permissions) change only with the owner's explicit yes.

**What the public repo says**
- The README presents FineVibe as its own product. **Exactly one sentence** mentions Vibeyard, in its License
  section. Check: `grep -ciE "vibeyard|fork|upstream" README.md` prints `1`.
- `LICENSE` names FineVibe only. The original project's notice stays in `THIRD-PARTY-NOTICES.md`; never drop it.
- Links for users (releases, issues, Discussions, "Report a problem") point to `leo-3889/finevibe`.
- No personal data in anything public: no real names, emails, user folders, LAN addresses or machine names, in
  text and in pictures.
- README pictures live in `docs/images/` and show the real app with a demo project, never a real profile
  ([how to take them](docs/testing.md#run-the-app-on-a-private-profile)). The `assets/*.gif` files show the old
  branding: do not use them.

**Builds and CI**
- A local Windows installer gets the next `FB_BUILD` number, and the previous one is kept in
  `out/previous-<date>/` (`windows-packaging` skill). Never install it for the owner.
- Test the app on a private profile only. Never stop, restart or write to the owner's running FineVibe.
- macOS checks run in their own workflow (`ci-macos.yml`). A macOS job **cancelled with zero steps** means GitHub
  had no free Mac, not that the code is broken; a failed step is a real failure
  ([testing.md](docs/testing.md)).

## Architecture

FineVibe is a terminal multiplexer: the main process owns every CLI process and all durable state; the
renderer only draws and asks. Nothing in the renderer touches a pipe, a file or a child process directly.

### Process trees

| Tree | Runtime | Owns |
|---|---|---|
| `src/main` | Node (Electron main) | PTY spawning, provider registry, IPC handlers, state file, watchers, hook/status ingestion, menu, updater |
| `src/preload` | sandboxed preload | the single boundary: `window.finevibe` (`pty`, `session`, `fs`, `git`, `github`, `shell`, ...). No local `require` - only electron/events/timers/url |
| `src/renderer` | browser world, no framework | DOM UI, xterm.js panes, state modules (`state.ts`, `state/`), `components/` |
| `src/shared` | both | `types.ts` (incl. `ProviderId`), pure helpers: `platform.ts`, `constants.ts`, `launch-args.ts`, `env-vars.ts` |

Entry points: `src/main/main.ts` (single-instance gate, boot phases, window, quit cleanup), `src/preload/preload.ts`
(the `FineVibeApi` surface), `src/renderer/index.ts` (wires components to channels and `appState`).

### Key components

- **Providers** - `src/main/providers/registry.ts` registers seven implementations
  (`claude-`, `codex-`, `copilot-`, `gemini-`, `pi-`, `pi-bolt-`, `omp-provider.ts`) behind one
  `CliProvider` interface (`provider.ts`): `resolveBinaryPath`, `buildEnv`, `buildArgs`, config read,
  hooks, cleanup. Optional capability declaration, never assumed
  (`CliProviderCapabilities` in `shared/types.ts`).
- **PTY layer** - `src/main/pty-manager.ts`: one PTY per session, data streamed out, flow control
  (`setFlowControl`) for backpressure, exit tears the session record down.
- **IPC** - `src/main/ipc-handlers.ts` plus domain modules (`ipc/app-`, `ipc/fs-`, `ipc/git-`,
  `ipc/leaf-`, `ipc/support-domains.ts`). `ipc/safe-on.ts` wraps every `ipcMain.on` body so one throw
  cannot kill main (and with it every PTY); `ipc-channel-parity.test.ts` statically proves preload and
  main agree on every channel.
- **State** - `src/main/store.ts` -> `~/.finevibe/state.json` (throttled writes, `.good` last-known-good
  fallback), mirrored in the renderer by `state.ts` + `state/persist-engine.ts`.
- **Status / cost / titles** - CLI hooks write `.status`/`.cost`/`.name` files into a uid-scoped temp
  dir (`getStatusDir()` in `hook-status.ts`); `BoundedEventReader` over chokidar pushes them to the
  renderer (`session-activity.ts`, `session-cost.ts`, `session-title.ts`).
- **Watchers** - `file-watcher.ts`, `git-watcher.ts`, `config-watcher.ts`, and the provider
  `*-session-watcher.ts` family; all disposed in quit cleanup.

### Data flow (one launch)

`renderer` keypress -> `window.finevibe.pty.create()` -> preload `ipcRenderer.invoke('pty:create')` ->
`ipcMain.handle` -> provider `buildEnv`/`buildArgs` -> `pty-manager` spawn -> PTY bytes ->
`pty:data` push -> `terminal-pane` xterm -> hook writes status files -> status push -> status rail,
unread badge, notifications.

### Design decisions

- **Renderer is unprivileged.** Sandbox and `nodeIntegration` off, `app://` scheme (which is also what
  makes the ESM renderer bundle loadable), webview guests pinned (`webview-guest-pin.ts`).
- **One typed boundary.** Cross-process payloads are primitives + shapes from `shared/types.ts`; nothing
  shared is mutable.
- **Failures stay local.** Per-channel wrappers, `.good` state fallback, console throttle, bounded
  watcher readers.
- **Bounded collections.** Every module-level `Map`/`Set` in `src/main` is capped or teardown-bound
  (see Current contracts).

Deeper detail lives in the routed docs, not here: [provider-contracts.md](docs/provider-contracts.md),
[session-lifecycle.md](docs/session-lifecycle.md), [security-boundaries.md](docs/security-boundaries.md),
[ui-conventions.md](docs/ui-conventions.md).

## Build and checks

```bash
npm install
npm run build
npm test
npm run test:coverage   # suite + coverage floor (raises as coverage grows)
npm run test:gates      # docs:check + typecheck + coverage; pack/dist scripts run it first
npm run test:e2e:docker # contained E2E: one reused container, isolated HOME/state
npx tsc -p tsconfig.renderer.json --noEmit
git diff --check
```

`npm start` builds before launching. There is no hot reload. The E2E suite
(`src/e2e/**`, [testing.md](docs/testing.md)) launches the real app and is
container-only: it refuses to run on the host, and the runner proves the host
was untouched before/after.

## Version scheme (standing)

FineVibe versions are **`<major>.<minor>.<build>`** (`4.1.0`): `major` for breaking or product-wide changes, `minor`
for new features, `build` for every other release. A normal release raises `build` by one; npm calls that part
`patch`. The 4th number in Windows file names (`FB_BUILD`) is a file marker, not part of the version. Full rule:
[docs/release.md](docs/release.md#version-scheme).

## Todos layout (local-only, gitignored)

`todos/` is never committed. Its shape is fixed:

- `todos/AUDIT_STATUS.md` - the ONLY audit result file: open bugs + open improvements, always consolidated.
  Never create a second live audit, agenda, or owner file - merge into it.
- `todos/features/` - ALL feature plans (plus their runbooks/checklists).
- `todos/archives/` - everything closed. The moment any part of an audit (a row, a phase, a whole audit doc)
  is done, it moves here in the same session, as a dated copy; the live file keeps only open items. A closed
  feature plan moves here too.

When work is complete, propose an audit of the work done to the user (what changed, evidence, risks) and run
it on their go-ahead. The audit's findings then follow this layout: open items stay in `AUDIT_STATUS.md`,
closed phases move to `archives/`.

## Scratch and lane hygiene

What a session creates is the session's to remove - the global rule in `~/.pi/agent/AGENTS.md`
("Disk hygiene (agent artifacts)") applies here with these project specifics:

- `.audit-tmp/` (lane briefs, reports, receipts) exists only while a wave runs. When the audit or wave
  closes, its findings move to `todos/archives/` as one dated file and the folder is deleted - never kept
  "for evidence".
- Lane worktrees and per-lane build dirs are removed at lane end; one build dir per project (no
  `target-main` beside `target`, no project clone beside itself). A lane cut off by its timeout is resumed
  and its dirs cleaned before the wave closes.
- Before declaring a task complete, `du -sh` the dirs the work touched and report the measured number in the
  final reply. A cleanup claim without a size is not a cleanup claim.

## Current contracts

Start at [docs/README.md](docs/README.md): its route-by-task table names the one or two docs a change needs,
and
every contract doc opens with **Read this when** / **Key facts** plus a linked **Sections** list. Do not load
all
docs; they total about 475 KB. The per-file size, `read_when`, section list and cited code targets live in
[docs/index.json](docs/index.json), generated by `dev/audit/docs-manifest.js` and checked by `npm run
docs:check`
- that is the routing index for an agent, not this file. The [feature reference](docs/FEATURES.md) routes a
user-facing feature to its topic file under `docs/features/`; a new feature gets the next `§N` there plus a
section-map row.

Module-level `Map`/`Set` in `src/main` MUST be capped (exported cap constant + LRU/FIFO eviction per the
`fs-utils.ts` idiom), teardown-bound, or transient - enforced by `src/main/module-map-governance.test.ts`; a
new
collection requires an allowlist entry naming its bound class.

Use `src/main/platform.ts` for OS checks and platform path helpers. Build path expectations with `path.join`
or `path.resolve` in tests, including on Windows.

After implementation, review changed code for correctness and unnecessary complexity, run the relevant tests,
and update the linked contracts. A change that invalidates a claim in `.claude/skills/*/SKILL.md` updates that
skill in the same commit - the skills are executable instructions for future sessions, and a stale one is
worse than none (e.g. `add-npm-dependency`'s build gate, `ui-dev`'s component/CSS inventory,
`import-legacy-settings`' migration premise). When you add a renderer component, CSS file, provider
capability, or packaging step, check whether a skill documents it. `/code-review` and `/simplify` have no
definitions in this repository; perform those checks directly when the commands are unavailable. Do not
commit, push or create a PR unless requested. `CHANGELOG.md` is generated by the release workflow - edit
`.claude/commands/release-notes.md` output only when preparing a local release, and never hand-edit
`CHANGELOG.md` by hand on a feature branch.

## Git history constraint (standing)

The fork `leo-3889/finevibe` MUST stay able to rebuild/rebase onto `origin` (`elirantutia/vibeyard` main).
NEVER force-push or history-rewrite `feat/multi-provider-status-and-profile-scoping` (it backed upstream
PR #167, closed 2026-12-25 - its published history stays as the PR shows it) and never rewrite pre-rename commits. Keep `origin`
fetchable: do not prune the remote, its refs, or fetched objects the fork descends from. Rebuild recipe: temp
branch off `main` -> `git fetch origin && git rebase origin/main` on it -> full gate at the rebased tip ->
fast-forward `main` (no merge commit, no force) -> push. If the recipe ever needs a force-push, merge commit,
or rewrite to finish, the constraint is already broken - fix the history first, never the recipe. One exception was made on the owner's
word: the per-release squash of `main` on 2026-12-25; it is not a precedent. (Full text:
[docs/git-history.md](docs/git-history.md).)

## Skills

`.claude/skills/` is the single source of repo-maintenance knowledge: `add-npm-dependency`,
`import-legacy-settings`, `commit`, `plan-status-audit`, `ui-dev`, `windows-packaging` (plus the
`/release-notes`, `/release` commands in `.claude/commands/`).

They are plain Markdown and bind every agent. **A tool that does not load them itself (Codex, Gemini,
Copilot) opens the file by hand before the task it covers:**

| Before you... | Read |
|---|---|
| commit | `.claude/skills/commit/SKILL.md` |
| change anything in `src/renderer/` | `.claude/skills/ui-dev/SKILL.md` |
| add or upgrade an npm package | `.claude/skills/add-npm-dependency/SKILL.md` |
| build or check a Windows installer | `.claude/skills/windows-packaging/SKILL.md` |
| touch `todos/`, or say what is open or done | `.claude/skills/plan-status-audit/SKILL.md` |
| import or restore old settings | `.claude/skills/import-legacy-settings/SKILL.md` |
| write release notes or release | `.claude/commands/release-notes.md`, `.claude/commands/release.md` |

Claude Code discovers `.claude/skills/` automatically. Pi and Pi-Bolt do not: `.pi/settings.json` maps the
same directory via `"skills": ["../.claude/skills"]`, and project settings load **only after project trust**
is granted - an untrusted project loads nothing (`pi-bolt doctor` prints `not trusted (not loaded)`). Verified
2026-10-24: without trust the project skills are absent; with `pi-bolt -a` (trust for one run) all six load.
One-off loading, no trust needed: `pi-bolt --skill .claude/skills/<name>`. Do not copy skills into
`.pi/skills/` - duplicates drift.

`todos/` (the work queue that `plan-status-audit` reads) is gitignored: on a fresh clone the skill's subject
matter does not exist.

## Agent team (standing)

Delegate by default. The base session is the **team lead**: it owns scope, the git index,
commits, and verifying every child's claim against the tree before acting on it. Where the tool can
start separate sessions, a new independent task gets its own session, whose brief repeats these rules. Use a team
whenever the work splits; a lane is worth it when it can finish on its own.

- One writer per working tree at a time; read-only lanes fan out freely.
- **The team works to completion.** Do not stop with items left and do not hand back a partial
  result unless you are blocked on a question only the owner can answer, or on an action only
  they can take - a credential, a push approval, a smoke test on a real profile. If work remains,
  keep going. If a lane died, resume it or re-shard it rather than dropping its subject. If a
  finding is unfixed, fix it or record why it cannot be fixed yet. "Waiting for review" is not a
  stopping condition when the review is yours to do, and "I can report this" is not a reason to
  leave it unreported. Ask early, ask once, and keep working on everything that is not blocked.
- Every child gets an explicit file list, at most one targeted test command, and
  "report, don't decide". Never hand a child an open-ended "audit all of X" - shard it
  into file lists. Open-ended reasoning that needs accumulated context stays with the lead.
- **No lane may lose its work.** A timeout is a kill, not a budget: when it fires the child is
  gone and everything it had not written down is lost. Two mandatory rules follow. **(a) A lane
  writes its findings to its output file as it goes**, appending each finished section and never
  saving the whole report for the end - a child cut off at minute 20 must still leave minutes 1-20
  on disk. A brief that ends with one big report is a brief that loses work. **(b) A cut-off or
  failed lane is resumed, not discarded.** `subagent({ action: "resume", id, message })`
  continues a child that finished or paused and its transcript survives, so the lead's first move
  on a dead lane is to read its partial output and resume it, not to re-run it from scratch.
- **Budget inside the fuse.** A lane gets **60 minutes** (`timeoutMs: 3600000`, or `timeout 3600` on a shell
  command); shorter caps killed lanes that were still working. Every brief states a deadline of about 50 minutes
  and tells the child to stop and report partials as it approaches. Raising the cap is the
  weakest available fix: it only lets a stuck child burn more wall clock before dying.
- **Maximum 4 concurrent lanes.** Eight on one box slowed each child enough to blow caps that a
  solo run met comfortably, which is how a whole audit wave was lost to timeouts rather than to
  findings. Parallelism is a budget, not a free multiplier.
- **Workers run on the local small model whenever possible.** Delegable lanes (reading, auditing,
  drafting proposals, cite checks) go to the local small model named in `.pi/ENVIRONMENT.md`,
  not to a frontier model; the lead verifies every lane claim against the code before applying it.
- **The lead does what one tool call answers.** Spawning a lane for a question a grep or a single
  command settles is slower and less reliable than doing it directly.
- **One builder at a time.** Only one lane may run a build or the test suite. Two concurrent
  builds race on the renderer output directory and fail; under load the suite also starts failing
  on timing, which then looks like a defect.
- Personas live in `.pi/agents/`: `code-scout` (bounded probe), `code-auditor`
  (one named area, read-only), and the writer personas (`renderer-eng`,
  `main-eng`, `qa-eng`, `code-reviewer`, `product-owner` - todos/ queue hygiene and
  plan adjudication -, `release-eng` - build/packaging/release -). A read-only lane uses a read-only
  persona - `acceptanceRole: read-only` and no `edit`/`write` tools - never a writer plus
  a promise in the prompt.
- Children never touch the index; the lead stages and commits (see each persona's
  operating rules). Full-suite, build and coverage runs are the lead's lane unless the
  child was given an explicit time budget.
- Team instructions and personas are **host-agnostic**: they may name platforms
  (Windows / Linux / macOS, `process.platform`, OS path rules) but never a specific
  machine, user directory, IP address, or machine-measured timing. Those belong in
  `.pi/ENVIRONMENT.md` (gitignored). A persona or doc naming a box is a defect of the
  same class as a stale claim: fix it, do not qualify it.
