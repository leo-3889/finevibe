# Testing: the unit gate and the contained E2E

> **Read this when** adding or changing a check, touching `src/e2e/**` or `scripts/e2e/**`, or needing to
> know what the suite does and does not prove.
>
> **Key facts**

- `npm test` (`vitest run`) is the unit suite, jsdom/node, `pool: forks`, `maxWorkers: 4`, 15s per test. It never spawns Electron - `src/e2e/**`
  is excluded in `vitest.config.ts`.
- `npm run test:coverage` is the same suite plus the v8 floor, and the only suite
  run of each CI leg (`.github/workflows/checks.yml`) and of the `release.yml` `prepare` job; `npm run typecheck` is
  `tsconfig.renderer.json` + `tsconfig.main-tests.json` + `tsconfig.e2e.json` + `tsconfig.tests.json`; `npm run docs:check`
  keeps [index.json](index.json) honest.
- `npm run test:gates` is `docs:check`, `typecheck` and `test:coverage` in a row.
  `npm run pack`, `npm run dist` and `npm run dist:win:local` start with it, so no
  local installer is built from a red tree. The Docker E2E is not part of it.
- `npm run test:e2e:docker` is the only E2E entry point, and it is
  **container-only**: `src/e2e/*.test.ts` throws unless
  `FINEVIBE_E2E_CONTAINED=1`, which only `Dockerfile.e2e` sets.
- One named container (`finevibe-e2e-run`) is created once and reused; source is
  copied in with `docker cp` (never mounted), the image is rebuilt only on a
  missing image or `--rebuild`, and `node_modules` stays in the image from its
  build-time `npm ci`.
- The runner proves host isolation by snapshotting `git status --porcelain` and
  `~/.finevibe/state.json` (size + mtime) before and after; any diff exits 1. The
  `state.json` half is skipped, with a note, while FineVibe is running on a
  Windows host: the app writes that file itself.

## Sections

| Section | Holds |
|---|---|
| The unit gate | what `npm test` covers, and why Electron is excluded |
| The contained E2E | the harness, the container policy, the host-impact gate |
| What the E2E does not cover | the Windows-only surface left to CI/manual legs |
| Run the app on a private profile | checking a change in the real app, and taking README pictures |

## The unit gate

`vitest.config.ts` runs everything under `src/**` except `src/e2e/**`, with the
`electron` module aliased to `test/electron-stub.ts` (under plain Node the real
module only exports the path of its binary, never the Electron API) and
`test/console-guard.ts` as the afterEach spy backstop. Main-process boot guards
are VITEST-gated (`main.ts` `rendererIsBuilt`, `installLogFile`), so mocked boot
suites exercise the real module body without a real build tree.

## The contained E2E

Files: `Dockerfile.e2e` (image: `node:24-bookworm`, xvfb + xauth + Chromium
runtime libs + gyp toolchain, `npm ci`, `npm run build`, private
`HOME=/e2e/home`), `scripts/e2e/run-docker.mjs` (the runner), `src/e2e/*.test.ts`
(the assertions), `src/e2e/harness-main.cjs` (an Electron main script that boots
the real built main process, reads `$HOME/e2e-scenario.json`, evaluates the
scenario's JS in the live renderer and prints one `E2E_RESULT=` line), and
`vitest.e2e.config.ts` (one file, one worker, 120s timeouts).

Scenario protocol: the test owns the seed (`~/.finevibe/state.json`) and the
scenario JS; the harness owns only the boot and the result channel. Each spec
waits for its spawned app to EXIT before the next one seeds — the app persists
`state.json` while quitting, so overlapping runs let one app's quit-write land
on the next spec's seed.

The set (5 specs in `src/e2e/sessions-header.test.ts`): pinned tab order
(kanban, team first), seeded active tab marked active +
`aria-selected`, a resurrected `remote-terminal` tab dropped at hydrate, a CLI
rename round-trip that reaches the persisted `state.json`, and clicking the
kanban tab activates it and mounts `.kanban-pane`.

Why a harness and not Playwright: Playwright's experimental `_electron` attaches
to a minimal Electron app in this image, but against this app its window
management and `evaluate` channel go inert, so the read happens inside the app
process.

Boot detail the image must respect: when **no** CLI provider is found,
`src/main/main.ts` shows `dialog.showErrorBox('FineVibe — No CLI Provider
Found')` — a modal box that nobody can close in the container, so it blocks the main
event loop: timers, `executeJavaScript` and the `app.quit()` after it never run. The image therefore installs a stub
`/usr/local/bin/claude` so one provider is "available"; the app runs
it only for `claude --version`, never as a session (the seeded active tab is a project tool).

Container policy, enforced in the runner: one container reused, surplus
containers of this image swept, `--network none`, no docker socket, no
`--privileged`, `docker cp` instead of mounts, and per-run cleanup inside the
container (`/e2e/home/.finevibe`, the seeded project dir, `/app/dist`).

Host disk: a killed Electron process inside WSL writes a multi-GB crash dump to
`%TEMP%\wsl-crashes`, so runs must never SIGKILL Electron (the harness exits by
itself) and the host `%UserProfile%\.wslconfig` sets `[wsl2]
maxCrashDumpCount=0`.

CI layout: `checks.yml` holds the per-OS gate. `ci.yml` calls it for Ubuntu and Windows, `ci-macos.yml` for macOS. macOS is
a workflow of its own because GitHub cancels the job when no Mac is free, which used to fail the whole CI run: a
"CI macOS" run cancelled with no steps means no Mac was free, one with a failed step is a real failure.

Where it runs in the pipeline: `.github/workflows/ci.yml` has an `e2e` job
(ubuntu-only, single leg, `continue-on-error: true` - ADVISORY, it reports on
every PR but does not fail the merge yet). `.github/workflows/release.yml`'s
`prepare` job runs the shared test gates before any bump/tag or matrix build:
`npm run docs:check`, `npm run build && npm run icons && git diff --exit-code --
build/`, `npm run typecheck`, `npm rebuild better-sqlite3` (Node ABI),
`npm run test:coverage` (unit suite + v8 floor), and `npm run test:e2e:docker`
(contained E2E). The Windows and macOS build jobs run `npm test` again for their
platform branches; `build-linux` does not, because `prepare` ran it on the same OS.
The same gates run on the `artifacts_only` dev-build leg
(which skips bump/changelog/commit/tag/push and publish), so a dev build cannot
ship without them and a release cannot ship without the E2E.

## What the E2E does not cover

The container is Linux: ConPTY / `node-pty` on Win32, NSIS and portable
packaging, SmartScreen/signing and the update feed stay with
[packaging-platforms.md](packaging-platforms.md) and the Windows CI legs.

## Run the app on a private profile

For a check in the real app, or a picture for the README. The owner's own FineVibe may be running: never stop it,
and never let a test run read or write its profile.

1. Make an empty folder outside the repository with `home/.finevibe/`, `tmp/` and `udata/`. Put an empty
   `.finevibe-migrated` file in `home/.finevibe/` so nothing is copied from an older install.
2. Write `home/.finevibe/state.json` (`PersistedState` in `src/shared/types.ts`) with the projects you need.
3. Point `HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `TEMP` and `TMP` into that folder. Session status files
   then stay in it too.
4. Put a stand-in `claude` script first on `PATH`. With no CLI found, the app stops at an error box; with the real
   one, the test uses the owner's login.
5. Start the unpacked zip or `electron .` with `--user-data-dir=<folder>/udata --remote-debugging-port=<free port>`
   and drive it over the DevTools protocol (`Runtime.evaluate`, `Page.captureScreenshot`). A covered window pauses
   Git polling: send `Emulation.setFocusEmulationEnabled` first.
6. Stop only processes started from that folder, including the stand-in scripts, then delete the folder.

For README pictures as well: use a neutral short path (it shows in the sidebar), made-up project names and sample
session text, start with `--force-device-scale-factor=1.25`, store the PNG in `docs/images/`, and look at every
picture for personal data before committing. The README says that the sessions are samples.
