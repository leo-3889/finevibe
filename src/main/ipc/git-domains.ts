/**
 * Row 26 slice 6: the git IPC domain — 13 registrations plus the root/file
 * gates only they use.
 *
 * Seam contract (leaf-domains.ts / fs-domains.ts): channels stay STRING
 * LITERALS so ipc-channel-parity.test.ts keeps pinning both ends, bodies are a
 * verbatim move, and nothing imports back into `ipc-handlers.ts`.
 *
 * Design note (audit row 26): like slice 5, none of this was state a caller
 * owns. The git handlers closed over four gates declared beside them
 * (`requireGitRoot` / `requireGitFilePath` /
 * `requireGitFilePath`) and the watched-roots set `requireGitRoot` admits from
 * — all git-private except `requireGitRoot` itself, which is exported for its
 * own unit tests. The shared project gates stay in project-gates.ts.
 *
 * The ONE injected dep is `notifyGitChanged`: the emitter lives in
 * git-watcher.ts and the `onGitChanged(invalidateEnumerations)` subscription
 * (PA-07) stays wired in ipc-handlers.ts, where the fs cache import lives.
 * Injecting the notifier keeps that wiring in one place and lets a mutation
 * test assert the signal fires without loading the watcher.
 */
import { ipcMain, shell } from 'electron';
import * as path from 'path';
import {
  getGitStatus,
  getGitFiles,
  getGitDiff,
  getGitWorktrees,
  getGitRemoteUrl,
  listGitBranches,
  gitStageFile,
  gitUnstageFile,
  gitDiscardFile,
  checkoutGitBranch,
  createGitBranch,
  type GitFileEntry,
} from '../git-status';
import { startGitWatcher } from '../git-watcher';
import { getMainWindow } from '../main-window';
import { canonicalPath, canonicalRoot, isWithin } from '../fs-utils';
import { isProjectWorktreeRoot, isWithinKnownProject, rememberProjectWorktrees } from '../project-gates';
import { safeOn } from './safe-on';
import { isWin } from '../platform';

/** Windows extensions `shell.openPath` would execute rather than open (OPEN-58e). */
export const WIN_EXECUTABLE_EXT_RE = /\.(?:exe|com|bat|cmd|ps1|psm1|vbs|vbe|js|jse|wsf|wsh|msi|msp|scr|pif|lnk|hta|cpl|reg|url|appref-ms)$/i;

export interface GitDomainsDeps {
  /** Debounced git:changed emitter (git-watcher.ts); see the header note. */
  notifyGitChanged: () => void;
}

/**
 * git:* handlers run real git (and `rm -r` on untracked discard) in an
 * IPC-supplied cwd. Bound every git root to a known project directory, a
 * root the git panel actively watches, or a worktree main itself found in
 * `git worktree list` of an open project (OPEN-260: worktrees usually live
 * outside the project dir) — so a compromised renderer cannot aim git (or the
 * recursive-delete sink) at arbitrary cwds. P1-17: watched roots enter the
 * set only through git:watchProject's PROJECT-tier gate — the read
 * allowlist's CLI config dirs never join it — and the destructive sink
 * verifies its own bounds: gitDiscardFile refuses any cwd that is not a
 * real working tree (`rev-parse --show-toplevel`), the tree root as a
 * target, and any untracked path git does not vouch for.
 */
const gitWatchedRoots = new Set<string>();
const MAX_GIT_WATCHED_ROOTS = 200;

export function requireGitRoot(channel: string, projectPath: string): string {
  if (typeof projectPath !== 'string') throw new Error('Invalid project path');
  const resolved = path.resolve(projectPath);
  // Register and compare in canonical form. The renderer spells the same
  // directory differently (drive-letter case, separators, `..`, junctions) and
  // isWithinKnownProject canonicalizes on its side, so a raw-string set let one
  // spelling bypass a gate the other spelling passed - and counted as a second
  // root, evicting a real watched worktree.
  const canonical = canonicalRoot(resolved);
  if (!isWithinKnownProject(canonical) && !gitWatchedRoots.has(canonical) && !isProjectWorktreeRoot(canonical)) {
    console.warn(`${channel} blocked: ${resolved} is not a known project or one of its worktrees`);
    throw new Error('Path is not within a known project');
  }
  return resolved;
}

/** filePath arrives from the renderer; keep the joined target inside the root. */
function requireGitFilePath(channel: string, root: string, filePath: string): string {
  if (typeof filePath !== 'string') throw new Error('Invalid file path');
  const joined = path.resolve(root, filePath);
  // P1-17: `''`, `.` and `x/..` all resolve to the ROOT itself. Every git
  // file channel acts on a file — an untracked "discard" of the root is a
  // whole-tree `rm -r`, never a single-file operation — so a path that
  // lands on the root is refused here, before any handler sees it.
  if (path.relative(path.resolve(root), joined) === '') {
    console.warn(`${channel} blocked: ${JSON.stringify(filePath)} resolves to the root ${root}`);
    throw new Error('File path must be inside the project, not the project root');
  }
  if (!isWithin(canonicalRoot(root), canonicalPath(joined))) {
    console.warn(`${channel} blocked: ${filePath} escapes ${root}`);
    throw new Error('File path escapes the project');
  }
  return filePath;
}


export function registerGitDomains(deps: GitDomainsDeps): void {
  ipcMain.handle('git:getStatus', (_event, projectPath: string) => getGitStatus(requireGitRoot('git:getStatus', projectPath)));

  ipcMain.handle('git:getRemoteUrl', (_event, projectPath: string) => getGitRemoteUrl(requireGitRoot('git:getRemoteUrl', projectPath)));

  ipcMain.handle('git:getFiles', (_event, projectPath: string) => getGitFiles(requireGitRoot('git:getFiles', projectPath)));

  ipcMain.handle('git:getDiff', (_event, projectPath: string, filePath: string, area: string) => {
    const root = requireGitRoot('git:getDiff', projectPath);
    const rel = requireGitFilePath('git:getDiff', root, filePath);
    return getGitDiff(root, rel, area);
  });

  ipcMain.handle('git:getWorktrees', (_event, projectPath: string) => {
    const root = requireGitRoot('git:getWorktrees', projectPath);
    return getGitWorktrees(root).then((worktrees) => {
      // Before the answer leaves main: the renderer may use a listed path at once.
      rememberProjectWorktrees(root, worktrees.filter((w) => !w.isBare).map((w) => w.path));
      return worktrees;
    });
  });

  ipcMain.handle('git:stageFile', async (_event, projectPath: string, filePath: string) => {
    const root = requireGitRoot('git:stageFile', projectPath);
    await gitStageFile(root, requireGitFilePath('git:stageFile', root, filePath));
    deps.notifyGitChanged();
  });

  ipcMain.handle('git:unstageFile', async (_event, projectPath: string, filePath: string) => {
    const root = requireGitRoot('git:unstageFile', projectPath);
    await gitUnstageFile(root, requireGitFilePath('git:unstageFile', root, filePath));
    deps.notifyGitChanged();
  });

  ipcMain.handle('git:discardFile', async (_event, projectPath: string, filePath: string, area: string) => {
    const root = requireGitRoot('git:discardFile', projectPath);
    await gitDiscardFile(root, requireGitFilePath('git:discardFile', root, filePath), area as GitFileEntry['area']);
    deps.notifyGitChanged();
  });

  ipcMain.on('git:watchProject', safeOn('git:watchProject', (_event, projectPath: string) => {
    const win = getMainWindow();
    if (!win) return;
    const resolved = path.resolve(projectPath);
    // P1-17: watched roots become git-capable roots (requireGitRoot admits
    // them) and the git panel's untracked discard ends in a recursive rm —
    // so watch takes the PROJECT tier, not the read allowlist. The CLI
    // config trees (~/.claude, ~/.codex, ~/.gemini, ~/.copilot, the
    // ClaudeCode dirs) stay read-allowed for the config panels and never
    // join the set of roots a renderer can aim git: channels at. Legit
    // watch callers pass the active project's path (git-status.ts); a
    // worktree outside it is admitted by git:getWorktrees, never here.
    if (!isWithinKnownProject(resolved)) {
      console.warn(`git:watchProject blocked: ${resolved}`);
      return;
    }
    // Canonical form is the set key, and re-registering a watched root must
    // not evict the oldest entry.
    const canonical = canonicalRoot(resolved);
    if (!gitWatchedRoots.has(canonical)) {
      if (gitWatchedRoots.size >= MAX_GIT_WATCHED_ROOTS) {
        const oldest = gitWatchedRoots.values().next().value;
        if (oldest !== undefined) gitWatchedRoots.delete(oldest);
      }
      gitWatchedRoots.add(canonical);
    }
    startGitWatcher(win, resolved);
  }));

  ipcMain.handle('git:listBranches', (_event, projectPath: string) => listGitBranches(requireGitRoot('git:listBranches', projectPath)));

  ipcMain.handle('git:checkoutBranch', async (_event, projectPath: string, branch: string) => {
    await checkoutGitBranch(requireGitRoot('git:checkoutBranch', projectPath), branch);
    deps.notifyGitChanged();
  });

  ipcMain.handle('git:createBranch', async (_event, projectPath: string, branch: string) => {
    await createGitBranch(requireGitRoot('git:createBranch', projectPath), branch);
    deps.notifyGitChanged();
  });

  ipcMain.handle('git:openInEditor', (_event, projectPath: string, filePath: string) => {
    const root = requireGitRoot('git:openInEditor', projectPath);
    const fullPath = path.join(root, requireGitFilePath('git:openInEditor', root, filePath));
    // OPEN-58e: openPath hands the file to its OS association, and on Windows
    // that RUNS a script or program. "Open in editor" never means execute.
    if (isWin && WIN_EXECUTABLE_EXT_RE.test(fullPath)) {
      return `Refusing to open ${path.basename(fullPath)}: it would run instead of opening in an editor`;
    }
    return shell.openPath(fullPath);
  });
}
