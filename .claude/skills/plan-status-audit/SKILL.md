---
name: plan-status-audit
description: This skill MUST be used whenever the task involves the repo's work queue - `todos/AUDIT_STATUS.md`, the open-item registry, "what is done / remaining / open", "check todos and plans", status snapshots, commit-splitting for large sweeps, or committing while other agents share the working tree. Use when the user asks what is finished, what is left, whether a plan landed, what to commit next, or to reconcile the plan with git history.
---

# Status auditing, commit discipline and the documentation gate

Rewritten 2026-12-06 after a claim-by-claim audit of the previous version. That audit
found 14 of roughly 20 checkable claims false or unverifiable, almost all of them
pointing at files that no longer exist on this tree. The rules that survived are kept;
the censuses, the dated archive paths and the branch claims are gone rather than
quietly corrected, because a number nobody can re-measure is worse than no number.

## Preflight: `todos/` is local-only

`todos/` is **gitignored** (`.gitignore:47`, verified with `git check-ignore -v`). On a
fresh clone `ls todos/` is empty and there is nothing to audit - say so, and audit git
history and `docs/` instead.

Measured 2026-12-09 on the owner's tree, which is the only tree that has one:

```
todos/AUDIT_STATUS.md          the only live file
todos/archives/
  audit-closed-<date>.md       one dated closure copy per audit day
                               (2026-12-05 through 2026-12-09 so far)
```

There is no `todos/features/`, no `archives/README.md` index and no archive subfolders.
`CLAUDE.md`'s "Todos layout" section describes the intended shape (feature plans in
`features/`, everything closed in `archives/`, grouped by topic) - that shape is a
convention to follow when the work exists, not a description of the current folder. Do
not cite a `todos/` path you have not just listed.

## Rule 0: never trust a plan header

`Status: planned, not implemented` and `Status: todo - Owner: TBD` headers are written
once and never updated; implementation lands right after them. Reconcile against git,
then report. The same applies to this file's own measurements: they carry a date because
they were true on that date.

```bash
grep -c '^## Open bugs' todos/AUDIT_STATUS.md        # 1 = the single audit file exists
grep -A2 '^## Open bugs' todos/AUDIT_STATUS.md       # open bug rows ("None." when zero)
grep -n '^\*\*OPEN-' todos/AUDIT_STATUS.md           # every open item, with its line
```

The previous version of this skill quoted a 172-row P-id registry, per-row `fixed (<sha>)`
cells and dated archive folders. None of those files exist here. Closed work is recorded
in `todos/archives/audit-closed-*.md` and in commit subjects - cite those, and quote a
census only with the command that produced it.

## Recipe: truthful status snapshot

1. Enumerate the queue: `ls todos/` plus the open items in `todos/AUDIT_STATUS.md`.
2. For each plan, extract its code anchors (`file.ts:NN` or symbol names) and grep the
   tree for them. An anchor that no longer resolves is evidence the plan landed, moved or
   was never real - check which before reporting.
3. Map plan to commits by subject: `git log --oneline -25`.
4. Report in three buckets: **landed** (commit plus test), **open code work** (anchored),
   **open verification** (`npm start` smoke, packaged-app evidence). Never merge the last
   two into "done".

Anchors go stale after refactors. Re-derive every line number from the tree; do not re-cite
a dead one. A citation to a line past EOF is a defect, and `npm run docs:check` now fails
the build on one.

## SHA citation rule

Every SHA printed in `docs/` must be an ancestor of the branch you are on. Verify with
`git merge-base --is-ancestor <sha> <branch>` and `git log -1 --format=%s <sha>` before
quoting a subject.

Measured 2026-12-06: the 2026-10-19/20 program's commits were re-hashed away in the
current lineage - `f61453b` no longer resolves at all (`git cat-file -t` fails). The
`audit-2026-10-19` and `feat/rename` branch tips (`77fa65f5`) are objects but not
ancestors of the current base. Cite such SHAs as branch tips, never as ancestry.

Docs must be **self-contained**: never link to a sibling agent workspace. `docs/` was
scrubbed of `finevibe-llm` references; the only remaining hits are inside this file's own
history notes. Check with `git grep -n finevibe-llm HEAD -- ':!.claude/skills/plan-status-audit'`.

## The documentation gate (owner requirement, 2026-12-06)

For each build, the repository documentation must be clean, refactored, and reachable from
a clear entry point. This is a gate, not an aspiration.

- **Entry point**: `docs/README.md`. It is the index, and its own header states the rule -
  when a change invalidates a claim there, that doc is updated in the same commit.
- **Check**: `npm run docs:check` (wraps `dev/audit/pointer-check.js docs`). It resolves
  every code pointer in `docs/`, fails on an unresolvable pointer or one past EOF, and
  fails when a `docs/*.md` file is not named by the index - an orphan doc is a doc that
  rots. Measured 2026-12-06: 1283 refs, 165 code-range checks, 0 unresolvable, 0 past EOF,
  0 orphans, 1 pre-existing AMBIGUOUS (the bare basename `lead-review.test.ts` resolves to
  both a main and a renderer file) which does not fail the run.
- **Wired into the build**: `build-linux` and `build-windows` run it before
  electron-builder. Those are the two jobs that always run; the mac leg is gated on
  `inputs.apple` and is skipped by default, so wiring it there would gate nothing.
- **The rule that matters**: a committed doc, skill or persona file that describes removed
  behaviour is a defect, fixed in the same commit as the removal. A stale skill is
  executable instruction for a future session and is worse than none.

## Commit discipline

**One commit per feature.** For a large sweep (product rename, toolchain add):

1. `git status --porcelain` and classify: pure renames, config, toolchain, docs.
2. Check for **build-breaking pairs** first. A `git mv a.ts b.ts` commit fails `tsc` on
   its own when importers are updated later - so a rename pair and its importers must
   share one commit. Decide the split by what compiles, not by tidiness.
3. `git add <paths>` per group; commit. Verify rename recording with `git show --stat -M HEAD`.

**Other agents share this working tree and the index.** Observed consequences:

- Always run `git diff --cached --name-only` before committing and `git show --stat HEAD`
  after. A plain `git add <file> && git commit <file>` commits **every** pre-staged change:
  git ignores pathspecs when the index is involved.
- If a concurrent session has staged someone else's work, give them their own commit and
  strip it from yours (`git reset <path>` after the first commit, then re-commit).
- `.git/index.lock` contention appears mid-command: bounded retry loop, never a blind retry.
- Files that change *while you work* go in with your commit, not be reverted.
- **Never trust a green gate you chained with `&&` after a failing step.** A
  `cmd || { ok=0; }` branch returns 0, so the chain continues and red work gets committed.
  Capture each exit code separately (`cmd; b=$?`) and test the numbers.

## Verification before reporting

Gate legs: `npm run build` then `npm run typecheck` then `npm run test:coverage` then
`npm run docs:check` then `git diff --check`. `dev/audit/gate.sh` runs them N times and
also runs the pointer leg. There is **no eslint, biome or lint script in this repo** - do
not report a lint pass that did not happen.

6 chrome-import tests fail on a Windows dev box with a `NODE_MODULE_VERSION 145 / 137`
mismatch: host ABI, not code (see the `windows-packaging` skill). Expect `npm start` and
packaged-app smoke to be blocked there; report those rows as **unverified**, never as
passing, and say which leg produced each number.

A test that fails once under a full parallel run and passes standalone is the load-flake
class OPEN-4 records. Verify by stashing your changes and re-running before calling it a
regression - that takes one command and has twice saved a false alarm here.

## Standing facts (re-measure before quoting)

- Remotes: `fork` = `https://github.com/leo-3889/finevibe.git` (push here), `origin` =
  `https://github.com/elirantutia/vibeyard.git` (fetch; push refused by config).
- The integration branch is `main` (2026-12-09: `new-base` was folded into it and deleted;
  local `main` is a fast-forward of `fork/main`). Local branches are kept to three: `main`,
  `feat/multi-provider-status-and-profile-scoping` (PR #167) and `extract/hosts-standalone`
  (multi-host, named in the README). Stale lines are `archive/*` tags, not branches.
- Upstream PR #167 breaks if the `feature/*` branches under it are rebuilt. The constraint
  lives in `CLAUDE.md`'s "Git history constraint" section; there is no separate archive
  file for it on this tree.
- Never force-push or rewrite `feat/multi-provider-status-and-profile-scoping`: its
  published history backs that open PR and is not ours to change.

## Subagent lanes (measured 2026-12-06)

Open-ended "audit all of X" tasks die with nothing saved. Sharded one-question lanes with
an explicit file list deliver. Rules for this repo:

- Children get (a) an explicit file list, (b) at most one targeted command, (c) "report,
  don't decide". Open-ended reasoning stays with the parent or is sharded.
- **The per-lane timeout is not yours to set.** A workflow item's `options.timeoutMs` is
  ignored; the global config's 600 000 ms wins. Measured four times (r1, p3, p4, p6 all
  died at exactly 600000 ms while asking for 540000). Shard so a lane finishes inside ten
  minutes, and tell the lane its budget is minutes.
- **A lane that runs a build must not run while the lead gates.** Two concurrent
  `npm run build` calls race on `dist/renderer` and fail with `ENOTEMPTY` from `rmSync` on
  Windows. Measure that, once, and say so in the report.
- Briefs must be **self-contained**. A brief that says "see report R1" when R1 failed sends
  the child hunting: one lane ran `find /` across the whole filesystem looking for an
  artifact that did not exist. Inline the findings.
