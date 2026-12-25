/**
 * Row 26 slice 5: the project-root gate the fs and git IPC domains share.
 *
 * Verbatim move out of ipc-handlers.ts. They live here because the fs domain
 * (ipc/fs-domains.ts) and the git/pty gates that stay in ipc-handlers.ts both
 * need them, and a domain module must never import back into ipc-handlers.ts
 * (the slice-1 seam contract): a shared gate needs a shared home.
 *
 *  - `isWithinKnownProject`: canonical membership in the store's project root
 *    set (P1-12 `deriveGateRoots` output).
 *  - `isProjectWorktreeRoot` / `isWithinProjectWorktree`: the linked worktrees
 *    main itself found for an open project (OPEN-260).
 */
import { canonicalGateRoot, getKnownProjectPaths } from './store';
import { canonicalPath, canonicalRoot, isWithin } from './fs-utils';
import { boundedSet } from './bounded-map';

/**
 * Check if a resolved path is within one of the known project directories.
 */
export function isWithinKnownProject(resolvedPath: string): boolean {
  const target = canonicalPath(resolvedPath);
  const paths = getKnownProjectPaths();
  return paths.some(p => isWithin(canonicalRoot(p), target));
}

/**
 * OPEN-58f: true when `resolvedPath` IS a known project root (not merely
 * inside one). Deleting the root through the project gate would trash the
 * whole project, which no file-tree action asks for.
 */
export function isKnownProjectRoot(resolvedPath: string): boolean {
  const target = canonicalPath(resolvedPath);
  return getKnownProjectPaths().some(p => canonicalRoot(p) === target);
}

/**
 * OPEN-260: worktrees outside the project folder, by canonical project root.
 * Filled only from main's own `git worktree list` of a known project, never
 * from a path the renderer names. Each listing replaces the project's entry, so
 * a removed worktree drops out, and an entry counts only while its project is open.
 */
const worktreesByProject = new Map<string, readonly string[]>();
export const MAX_WORKTREE_PROJECTS = 200;
export const MAX_WORKTREES_PER_PROJECT = 200;

/**
 * Record what `git worktree list` returned for `projectPath`. Ignored unless that
 * path is a project root itself: a worktree or a repository nested in a project must
 * not admit further folders. An empty list means git failed (a repository always
 * lists itself), so it changes nothing. P1-17: every folder passes the same check
 * as a project path, so a CLI config folder or the home folder never gets in,
 * whatever `.git/worktrees` says.
 */
export function rememberProjectWorktrees(projectPath: string, worktreePaths: readonly string[]): void {
  if (worktreePaths.length === 0 || !isKnownProjectRoot(projectPath)) return;
  const outside: string[] = [];
  for (const worktreePath of worktreePaths) {
    if (outside.length >= MAX_WORKTREES_PER_PROJECT) break;
    const root = canonicalGateRoot(worktreePath);
    if (root !== null && !isWithinKnownProject(root)) outside.push(root);
  }
  boundedSet(worktreesByProject, canonicalPath(projectPath), outside, MAX_WORKTREE_PROJECTS);
}

function someProjectWorktree(matches: (root: string) => boolean): boolean {
  for (const [project, roots] of worktreesByProject) {
    if (roots.some(matches) && isKnownProjectRoot(project)) return true;
  }
  return false;
}

/** True when `resolvedPath` IS a recorded worktree root, not merely inside one. */
export function isProjectWorktreeRoot(resolvedPath: string): boolean {
  const target = canonicalPath(resolvedPath);
  return someProjectWorktree(root => root === target);
}

/** True when `resolvedPath` is a recorded worktree root or sits under it. */
export function isWithinProjectWorktree(resolvedPath: string): boolean {
  const target = canonicalPath(resolvedPath);
  return someProjectWorktree(root => isWithin(root, target));
}
