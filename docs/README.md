# Documentation index

The contracts this project keeps current. Each file names the code that owns the
behaviour it describes; when a change invalidates a claim here, that doc is
updated in the same commit.

**For agents (and anyone short on time):** the docs total about 475 KB (`docs/index.json` holds the exact per-file numbers),
far more than one context should hold. Route by task: find your change in the first table,
read the one or two files it names, and stop. Every contract doc opens with a
**Read this when** line and its **Key facts**, and every doc over 15 KB carries a
linked **Sections** list, so the first screen tells you whether to keep reading.

## Route by task

| If you are changing … | Read | Then, if needed |
|---|---|---|
| A CLI provider, profiles, spawn arguments, env vars | [provider-contracts.md](provider-contracts.md) | [features/providers-status.md](features/providers-status.md) |
| Session status, hooks, the status rail | [../HOOKS.md](../HOOKS.md) | [features/providers-status.md](features/providers-status.md), [session-lifecycle.md](session-lifecycle.md) |
| Spawn, exit, resume, history, titles, watchers | [session-lifecycle.md](session-lifecycle.md) | [features/sessions.md](features/sessions.md) |
| An IPC channel, path handling, temp dirs, sharing, browser data | [security-boundaries.md](security-boundaries.md) | [features/platform-ipc-security.md](features/platform-ipc-security.md) |
| MCP connect/write gates, the pty launch gate, fs gates, gate roots | [security-mcp-and-paths.md](security-mcp-and-paths.md) | [features/platform-ipc-security.md](features/platform-ipc-security.md) |
| Caches, caps, polling, scans, anything with a size or time limit | [performance.md](performance.md) | [features/limits.md](features/limits.md) |
| A measured perf baseline, a probe, the measurement protocol, the A/B gate | [performance-measurements.md](performance-measurements.md) | [performance-protocol.md](performance-protocol.md) |
| A renderer component, CSS, i18n strings | [ui-conventions.md](ui-conventions.md) | the matching [feature file](FEATURES.md) |
| Packaging, installers, artifacts | [packaging.md](packaging.md) | [release.md](release.md) |
| The update feed, the .deb, per-platform launch posture, build verification | [packaging-platforms.md](packaging-platforms.md) | [release.md](release.md) |
| StatusLine consent, plan mode, charter injection, lead review spawn | [provider-features.md](provider-features.md) | [../HOOKS.md](../HOOKS.md) |
| `state.json`, history/export, Kanban sync, exit reasons, titles, watchers | [session-persistence-and-sync.md](session-persistence-and-sync.md) | [features/sessions.md](features/sessions.md) |
| Cutting a release | [release.md](release.md) | [packaging.md](packaging.md) |
| Git history, rebasing on upstream, pushing | [git-history.md](git-history.md) | — |
| A user-facing feature and its tests | [FEATURES.md](FEATURES.md) (router) | one file under [features/](features/) |
| A check, the test suite, the contained Docker E2E, `src/e2e/**` | [testing.md](testing.md) | [performance-measurements.md](performance-measurements.md) |

## All documents

| Document | What it pins down |
|---|---|
| [FEATURES.md](FEATURES.md) | Router for the feature reference: which [features/](features/) file holds each section (`§N`), plus the audit-id glossary |
| [features/](features/) | Eleven topic files: every feature with behavior, owning module(s), numeric limits and covering tests |
| [provider-contracts.md](provider-contracts.md) | The provider registry, profile resolution, spawn argv/env, transcript lookup and search indexing |
| [provider-features.md](provider-features.md) | StatusLine consent, plan mode, charters, the on-complete lead review spawn |
| [session-lifecycle.md](session-lifecycle.md) | Launch side: ConPTY encoding, mouse modes, hook ingestion, launch dirs, Codex attribution, PTY ownership |
| [session-persistence-and-sync.md](session-persistence-and-sync.md) | `state.json` persistence, history/export, Kanban sync, exit reasons, titles, watchers |
| [security-boundaries.md](security-boundaries.md) | Renderer/main trust model, temp dirs, PTY quoting, cookies, slugs, session IDs, app scheme |
| [security-mcp-and-paths.md](security-mcp-and-paths.md) | MCP connect/write gates, the pty launch gate, fs gates, the gate-root set |
| [performance.md](performance.md) | Search/preview/cache limits, event retention, the bundle budget, cache governance |
| [performance-measurements.md](performance-measurements.md) | Dated baselines and probes taken against the limits |
| [performance-protocol.md](performance-protocol.md) | How to run a live measurement, the A/B validation gate, and the remaining-evidence list |
| [features/status-rail.md](features/status-rail.md) | §12 cost/context indicators on the status rail |
| [ui-conventions.md](ui-conventions.md) | Renderer components, CSS theme variables, i18n and project layout conventions |
| [packaging.md](packaging.md) | Icons, the artifact matrix, build output directories, the local pipeline, disk hygiene |
| [packaging-platforms.md](packaging-platforms.md) | Update policy, the .deb, AppImage/Wayland/GPU posture, Windows and deb verification |
| [release.md](release.md) | The release sequence: `workflow_dispatch` inputs, job order, which remote pushes, post-publish verification |
| [git-history.md](git-history.md) | The standing fork-rebuild constraint: the rebase recipe, the never-force-push branch, which remote pushes |
| [testing.md](testing.md) | The unit gate, the contained Docker E2E, its Electron harness and the host-impact gate |
| [index.json](index.json) | Generated by `dev/audit/docs-manifest.js`: every doc's exact size, line count, `read_when` text, section list and code targets. `npm run docs:check` fails when it is stale |

Related files at the repository root:

- [../README.md](../README.md) — what FineVibe does, install, updates, known limits
- [../THIRD-PARTY-NOTICES.md](../THIRD-PARTY-NOTICES.md) — the license notice of the project FineVibe began from
- [../CONTRIBUTING.md](../CONTRIBUTING.md) — setup, the required checks, commit and PR rules
- [../HOOKS.md](../HOOKS.md) — Claude hook compatibility: version-specific event payloads and status mapping
  (27 KB)
- [../SECURITY.md](../SECURITY.md) — how to report a vulnerability, scope, known limitations
- [../CHANGELOG.md](../CHANGELOG.md) — generated by the release workflow; do not hand-edit
- [../AGENTS.md](../AGENTS.md) — rules and contributor guide for every AI agent; `CLAUDE.md` and `GEMINI.md` only import it

## Keeping docs readable for agents

- A new contract doc opens with the same **Read this when** / **Key facts** header and gets a row in both
  tables above.
- Wrap prose near 110 columns; do not put a whole paragraph on one line. Line-based tools (`read`
  offsets, grep) cannot navigate a 3 KB line, which is why every paragraph here is wrapped.
- Every doc over 15 KB carries a linked **Sections** list under its header block, built from its own `##`
  headings; add the heading first, then regenerate the list.
- After any doc edit, run `node dev/audit/docs-manifest.js` to refresh `index.json` — `npm run docs:check`
  fails when the committed copy is stale.
- A feature goes into the matching [features/](features/) file under the next free `§N`; add the row to the
  section map in [FEATURES.md](FEATURES.md). Split a topic file that grows past ~30 KB rather than letting it
  absorb neighbours.
- Cite code as `path.ts:line` next to the symbol it points at; `npm run docs:check` fails on a cite past EOF
  or a named constant that is not on the cited line.

One note for readers of a fresh clone: several docs cite `todos/…` paths. That
directory is the maintainer's **local-only work queue** (gitignored), so those
citations resolve only in the maintainer's tree — the contracts above are the
public record.
