# FineVibe feature reference

Every feature of the app with its observable behavior, owning module(s), and the test files that cover it,
split by topic into [`features/`](features/). This page is the router: pick the ONE topic file your task
touches instead of reading them all.

- `UNTESTED` = no test file directly exercises the module; indirect coverage is noted where it exists.
- Limits are code constants, not Preferences.
  [Appendix A](features/limits.md#appendix-a--cross-cutting-numeric-limits) is the **canonical index** of the
  limits the docs repeat: a value is maintained there once, and the contract docs cite it instead of restating
  it. `npm run docs:check` fails when a cite that names a constant points at a line that does not hold it,
  or when a cite that names a function/helper points into the file that declares it without landing on a
  line that holds the name (a name declared in another file is a cross-reference, not drift).
- Internal audit ids (`row 61`, `P2-14`, `S3-02`, …) are provenance, not public references — see
  [Glossary: audit ids](#glossary-audit-ids).
- Contract docs stay authoritative for invariants: [provider contracts](provider-contracts.md),
  [session lifecycle](session-lifecycle.md), [security boundaries](security-boundaries.md),
  [performance](performance.md), [UI conventions](ui-conventions.md), [hook compatibility](../HOOKS.md).
- `§N` in code comments and docs means section N of this reference; the table below says which file holds it.
  Section numbers are stable: a new feature gets the next free number, never a renumbering.

## Topic files — read the one your task touches

| File | Read it when you are … | Sections | Size |
|---|---|---|---|
| [terminal.md](features/terminal.md) | changing terminal panes or tabs, xterm rendering, keyboard input, shortcuts, drag & drop of files into a terminal, or clipboard paste | §1, §13, §15, §24 | 27 KB, ~7k tokens |
| [projects-files-git.md](features/projects-files-git.md) | changing the sidebar, project add/remove/grouping, the file tree or file manager, the git panel, file watching, directory browsing or project search, or the sidebar's project list search | §2, §21, §22, §31 | 24 KB, ~6k tokens |
| [kanban-board.md](features/kanban-board.md) | changing the Kanban board, task persistence, or on-complete lead review | §3 | 10 KB, ~2k tokens |
| [sessions.md](features/sessions.md) | changing how sessions spawn, exit, resume, close or are archived in history, or the session export zip | §4, §18, §25, §32 | 19 KB, ~5k tokens |
| [persistence.md](features/persistence.md) | changing state.json, the renderer store, save throttling, hydrate/migration of persisted state | §5, §20 | 12 KB, ~3k tokens |
| [providers-status.md](features/providers-status.md) | changing a CLI provider, profiles, spawn arguments, hooks, session status, or transcript/session watchers | §17, §19 | 28 KB, ~7k tokens |
| [status-rail.md](features/status-rail.md) | changing the cost/context indicators on the status rail | §12 | 2 KB |
| [browser-sharing.md](features/browser-sharing.md) | changing the browser tab, Chrome cookie import, browser data, or P2P session sharing (host or guest) | §6, §7, §26 | 14 KB, ~4k tokens |
| [preferences-ui.md](features/preferences-ui.md) | changing preferences sections, theme/zoom/locale, profiles UI, translations, notifications, the large-file/tool detectors, or a small surface not covered elsewhere | §8, §9, §10, §14, §16 | 19 KB, ~5k tokens |
| [platform-ipc-security.md](features/platform-ipc-security.md) | changing MCP servers, keychain/prerequisites, the npm launcher or auto-updater, any IPC channel, or a security gate | §23, §27, §28, §29, §30 | 23 KB, ~6k tokens |
| [limits.md](features/limits.md) | looking up a cap, timeout, TTL or size limit (Appendix A is the canonical index), or which modules lack direct tests | Appendix A, Appendix B | 11 KB, ~3k tokens |

## Section map

| § | Section | File |
|---|---|---|
| 1 | Terminal panes & tabs | [terminal.md](features/terminal.md) |
| 2 | Sidebar, projects, file tree, file manager | [projects-files-git.md](features/projects-files-git.md) |
| 3 | Kanban board & task persistence | [kanban-board.md](features/kanban-board.md) |
| 4 | Session history / archive / close / export | [sessions.md](features/sessions.md) |
| 5 | State store & persistence | [persistence.md](features/persistence.md) |
| 6 | Browser tab (embedded webview session) | [browser-sharing.md](features/browser-sharing.md) |
| 7 | Sharing / team UI (P2P) | [browser-sharing.md](features/browser-sharing.md) |
| 8 | Preferences (theme / zoom / locale / profiles) | [preferences-ui.md](features/preferences-ui.md) |
| 9 | i18n | [preferences-ui.md](features/preferences-ui.md) |
| 10 | Notifications | [preferences-ui.md](features/preferences-ui.md) |
| 12 | Cost / context indicators (status rail) | [status-rail.md](features/status-rail.md) |
| 13 | Drag & drop files | [terminal.md](features/terminal.md) |
| 14 | Large-file detector (+ tool detector) | [preferences-ui.md](features/preferences-ui.md) |
| 15 | Keyboard shortcuts | [terminal.md](features/terminal.md) |
| 16 | Misc surfaces (completeness) | [preferences-ui.md](features/preferences-ui.md) |
| 17 | Providers: registry, profiles, spawn args | [providers-status.md](features/providers-status.md) |
| 18 | PTY / session lifecycle | [sessions.md](features/sessions.md) |
| 19 | Hooks, status, and session watchers | [providers-status.md](features/providers-status.md) |
| 20 | Persistence | [persistence.md](features/persistence.md) |
| 21 | Git | [projects-files-git.md](features/projects-files-git.md) |
| 22 | File watching, browsing, search | [projects-files-git.md](features/projects-files-git.md) |
| 23 | MCP | [platform-ipc-security.md](features/platform-ipc-security.md) |
| 24 | Clipboard / paste | [terminal.md](features/terminal.md) |
| 25 | Session export | [sessions.md](features/sessions.md) |
| 26 | Sharing (host side) and browser data | [browser-sharing.md](features/browser-sharing.md) |
| 27 | Keychain, prerequisites, platform | [platform-ipc-security.md](features/platform-ipc-security.md) |
| 28 | Launcher and updater | [platform-ipc-security.md](features/platform-ipc-security.md) |
| 29 | IPC surface (complete channel list) | [platform-ipc-security.md](features/platform-ipc-security.md) |
| 30 | Security gates | [platform-ipc-security.md](features/platform-ipc-security.md) |
| 31 | Project list search | [projects-files-git.md](features/projects-files-git.md) |
| 32 | Starred tab preload | [sessions.md](features/sessions.md) |
| — | Appendix A — Cross-cutting numeric limits | [limits.md](features/limits.md) |
| — | Appendix B — Coverage gaps (modules without direct tests) | [limits.md](features/limits.md) |

Sections 1 through 16, 31 and 32 are renderer (user-facing) features, Sections 17 through 30 are main-process features.

# Glossary: audit ids

Docs in this repository (`FEATURES.md`, `session-lifecycle.md`,
`packaging.md`, `performance.md`, `security-boundaries.md`, `ui-conventions.md`) carry
short internal identifiers: `row 61`, `rows 92/70`, `P1-8`, `P2-14`, `P3`, `S3-02`,
`UR-3`, `T2 #2`, `§11`. They are **provenance breadcrumbs, not public
references**:

- They resolve in the maintainer's **local-only work queue** — `todos/AUDIT_STATUS.md`
  (open findings, one row per line, hence "row 61"), `todos/features/*-plan.md` (the
  `P*-*` / `S*-*` / phase / § numbering), and `todos/archives/` (closed phases).
- `todos/` is **gitignored** (see `CLAUDE.md`, "Todos layout"). On a fresh clone the
  queue does not exist, so an id has no target to resolve to. That is by design: the queue
  is a private scratchpad, the docs under `docs/` are the published record.
- The rule that keeps them honest: **the sentence carrying an id states the behavior
  itself.** An id never carries the definition — a reader who cannot open the queue must
  lose nothing. If a sentence only makes sense with the queue, it is a doc bug: fix the
  sentence.
- Public-facing prose (`README.md`, `docs/README.md`) cites **docs and code**, never bare
  ids — a README reader has neither the queue nor the audit that minted the number.
