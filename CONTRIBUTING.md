# Contributing to FineVibe

Thanks for your interest in contributing! Here's how to get started.

## Development Setup

1. **Node v24** is required — see `.nvmrc`. Use `nvm use` to switch.
   The published npm launcher accepts Node 18+, but source development uses Node 24.
2. Install dependencies:
   ```bash
   npm install
   ```
3. Build and run:
   ```bash
   npm start
   ```

   `npm start` compiles all three targets (main, preload, renderer) before
   launching. The standalone build and check commands live under [Testing](#testing).

There is **no hot reload** — changes require a full rebuild and app restart.

## Testing

All five checks below must pass before a change is complete:

```bash
npm run build               # Compile all three targets (main, preload, renderer)
npm test                    # Run all tests once
npm run typecheck           # All four TypeScript projects (app and tests)
npm run docs:check          # Code references in docs/ still resolve
git diff --check            # No whitespace errors in the diff
```

`npm run test:gates` runs docs check, typecheck and the suite with its coverage floor in one go.

Vitest conveniences:

```bash
npm run test:watch    # Watch mode (re-runs on file changes)
npm run test:coverage # Coverage report (terminal + HTML at coverage/index.html)
```

Tests use [Vitest](https://vitest.dev/) and are co-located with source files as `*.test.ts`.

## Code Style

No lint tooling is configured yet (planned). For now:

- Use 2-space indentation
- Follow existing patterns in the codebase

## Commit Messages

Commits use a structured prefix so release notes can be generated automatically.
Format: `<prefix> <concise lowercase description>` — one line, no trailing period.

| Release notes section | Prefixes |
|---|---|
| Features | `add`, `feat`, `implement`, `introduce`, `support` |
| Fixes | `fix`, `resolve`, `patch`, `correct` |
| Changes | `improve`, `update`, `remove`, `refactor`, `bump` — plus anything unmatched |

Examples:

```
add dark mode support
fix session resume on restart
refactor PTY lifecycle management
```

Keep the prefix as the first word on its own — don't follow it with a `:` or a
scope. The generator strips only the leading keyword, so a message like
`feat : thing - description` would appear in the changelog with the `:` and scope
still attached.

## Documentation

The contract docs (providers, session lifecycle, security boundaries, performance,
UI conventions, packaging, feature reference) are indexed in
[docs/README.md](docs/README.md). A change that invalidates a claim in one of them updates
that doc in the same commit.

## Releases and Packaging

Versions are `<major>.<minor>.<build>`; a normal release raises `build`. See the
[version scheme](docs/release.md#version-scheme).

Releases are cut by the `Release` workflow (`workflow_dispatch` on
`.github/workflows/release.yml`); it bumps the version, generates
`CHANGELOG.md`, tags, and publishes installers for Linux (deb +
AppImage) and Windows, plus macOS when the `apple` input is on. See [docs/packaging.md](docs/packaging.md) for the
artifact matrix, deb build requirements (Linux-only), and how to build an
ad-hoc Ubuntu package without releasing.

## Pull Request Workflow

**Before you start:** for anything beyond a small bugfix, typo, or doc change, please open a draft PR that
describes the idea first, to confirm the change is wanted and agree on the approach. This saves you from
building something we can't merge.

1. Fork the repository
2. Create a feature branch from `main`
3. Make your changes and add tests where appropriate
4. Run all five checks from [Testing](#testing) to verify nothing is broken
5. Open a PR against `main`

## Reporting Issues

- **A problem in FineVibe** — use this repository's
  [issue forms](https://github.com/leo-3889/finevibe/issues/new/choose), also reachable from the app under
  Preferences → About → **Report a problem**.
- **A question or an idea to talk over** — start a
  [discussion](https://github.com/leo-3889/finevibe/discussions).
- **The problem also happens in upstream Vibeyard** — report it with
  [upstream's issue templates](https://github.com/elirantutia/vibeyard/issues/new/choose) too, so it can be
  fixed for everyone.
- **A security problem** — follow [SECURITY.md](SECURITY.md), never a public issue or PR.
