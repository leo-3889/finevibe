# Git history and remote constraints

> **Read this when** pushing, rebasing, rewriting history, or touching remotes in this fork — it binds every
> branch and every push
>
> **Key facts**
> - The fork `leo-3889/finevibe` must always be able to rebuild/rebase onto upstream `origin`
> (`elirantutia/vibeyard`) if ever asked.
> - `origin` is fetch-only: `git push origin <anything>` from a developer machine is a constraint violation;
> local pushes name `fork`.
> - The Release workflow's `git push origin main` is legitimate — inside a GitHub Actions runner `origin` is
> the workflow's own repo, not upstream.
> - NEVER force-push or history-rewrite `feat/multi-provider-status-and-profile-scoping` or its pre-rename
> commits; it backed upstream PR #167 (closed 2026-12-25).
> - Keep `origin` fetchable: never prune the remote, its refs, or the fetched objects the fork descends from.
> - Rebuild recipe: temp branch → `rebase origin/main` → full gate → fast-forward `main` → push to `fork`;
> needing a force-push or merge commit means the constraint is already broken.

Standing operational constraint, not a one-off task. It binds every branch, every
history-touching operation, and every push in this repository. Scope: git history and
remotes only — no code, no tests.

Provenance: recorded 2026-10-21, kept in the maintainer's local-only work queue
(gitignored, so invisible to a fresh clone), and summarized in `AGENTS.md` as "Git history constraint (standing)". This file
is the public statement of the same rule; when the two disagree, the constraint itself
has not changed — the doc has, and this file wins as the published contract.

## The rule

The fork `leo-3889/finevibe` MUST always be able to rebuild/rebase onto `origin`
(`elirantutia/vibeyard` main) if ever asked.

- **NEVER** force-push or history-rewrite
  `feat/multi-provider-status-and-profile-scoping`, and never rewrite the pre-rename
  commits. That branch backed upstream PR #167 (closed 2026-12-25): its published history
  stays as the PR shows it.
- **NEVER** push `archive/*` tags. They are local backups; some hold history from before the privacy scrub or the
  squash below.
- Keep `origin` fetchable. The rebase target has to stay reachable for the constraint to
  mean anything; do not prune the remote, its refs, or the fetched objects the fork
  descends from.

### One-time exception: the per-release squash of 2026-12-25

The owner asked for one commit per release. Everything between the FineVibe rename and `v4.0.1` became one commit,
and everything between `v4.0.1` and `v4.1.0` another; `main` was force-pushed once and both tags were moved to the
new commits. The files at both tags stayed identical, the pre-rename commits were not touched, and commits after
`v4.1.0` were kept one by one. Commit hashes noted before that date for work after the rename no longer exist on
`main`. This is not a precedent: the rule above still holds, and a new squash needs the owner's word again.

## The remotes, and which one pushes

| Remote | URL | Push |
|---|---|---|
| `origin` | `https://github.com/elirantutia/vibeyard.git` | **refused** — the push URL is disabled by this constraint; `origin` is fetch-only |
| `fork` | `https://github.com/leo-3889/finevibe.git` | the published fork; every local push from a developer machine goes here |

To set up a fresh clone this way:

```bash
git clone https://github.com/leo-3889/finevibe.git && cd finevibe
git remote rename origin fork
git remote add origin https://github.com/elirantutia/vibeyard.git
git remote set-url --push origin no-push   # origin is fetch-only
git fetch origin
```

Consequences that read as surprises:

- `git push origin <anything>` from a working tree of this fork is a constraint
  violation, not a convenience. Local pushes name `fork` (see
  [the release procedure](release.md), step 6 of `/release`).
- The Release workflow's own `git push origin main` is legitimate and is **not** an
  exception to make a note of: inside a GitHub Actions runner, `origin` is the GitHub
  repository the workflow runs in, not the upstream URL above.
- Fetching, rebasing, and merging from `origin` stay allowed — the constraint is about
  what leaves the machine, plus keeping `origin`'s objects reachable.

## Rebuild recipe

Cut a temp branch, rebase it onto upstream, gate it, then fast-forward `main`:

1. Cut a temp branch off `main`.
2. `git fetch origin && git rebase origin/main` on the temp branch.
3. Run the full gate at the rebased tip — vitest, `npm run typecheck`, `npm run build`,
   `git diff --check` (the same legs as `dev/audit/gate.sh`).
4. Fast-forward `main` onto the rebased tip. No merge commit, no force.
5. Push `main` to `fork`.

Any run of this recipe that needs a force-push, a merge commit, or a rewrite to finish
means the constraint is already broken: fix the history question first, never the recipe.

## Related

- [Release procedure](release.md) — what the release push targets, and why.
- `AGENTS.md` — the one-paragraph contributor-guide summary of this file.
