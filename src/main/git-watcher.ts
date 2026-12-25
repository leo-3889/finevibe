import * as fs from 'fs';
import * as path from 'path';
import { execFile } from 'child_process';
import type { BrowserWindow } from 'electron';
import { isLinux } from './platform';
import { getGitBinary } from './git-status';

const DEBOUNCE_MS = 300;
const MAX_WATCHES = 2000;

// Watcher resilience: a watcher 'error' (inotify exhaustion, EMFILE, a dead
// FSEvents stream) silently kills the event channel — the module used to
// swallow it. The renderer's 60s git-status poll is the only backstop, and
// a panel that lags a minute per stage/commit reads as broken. On the first
// error the module falls back to a periodic rescan: notify() is the rescan
// trigger the renderer + the Quick Open cache already listen for, on the
// 2s watchdog cadence the main-side watchers use (hook-status
// WATCHER_DOWN_POLL_MS — its slow lane, 30 s, is a safety net for a WATCHED
// dir, which is not what a dead inotify handle leaves here).
const RESCAN_POLL_MS = 2000;
let rescanTimer: ReturnType<typeof setInterval> | null = null;
let watcherErrorWarned = false;

const IGNORE_SEGMENTS = new Set([
  '.git', 'node_modules', 'dist', 'build', '.next', '.cache', 'coverage', '__pycache__',
  '.venv', 'venv', 'env',
  '.tox', '.mypy_cache', '.ruff_cache', '.pytest_cache',
  'target', 'vendor', 'out',
  '.turbo', '.parcel-cache', '.svelte-kit', '.nuxt', '.output',
  '.idea', '.vscode',
  'tmp', '.tmp',
]);

const GIT_DIR_FILES = new Set(['index', 'HEAD', 'ORIG_HEAD', 'MERGE_HEAD', 'packed-refs', 'FETCH_HEAD']);

let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let dirWatchers: fs.FSWatcher[] = [];
let currentProjectPath: string | null = null;
let currentWin: BrowserWindow | null = null;
// Bumped on every start/stop so a call that is still awaiting setupWatchers
// can tell, when it resumes, that a newer call (or a stop) superseded it.
let watcherGeneration = 0;

// In-process subscribers to the debounced `git:changed` signal (PA-07: the
// Quick Open enumeration cache invalidates on the same event the renderer
// gets). Listeners fire immediately; only the renderer send stays debounced.
const gitChangedListeners = new Set<() => void>();

export function onGitChanged(listener: () => void): () => void {
  gitChangedListeners.add(listener);
  return () => { gitChangedListeners.delete(listener); };
}

function notify(): void {
  for (const listener of gitChangedListeners) {
    try { listener(); } catch (err) { console.warn('[git-watcher] git:changed listener failed:', err); }
  }
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    if (currentWin && !currentWin.isDestroyed()) {
      currentWin.webContents.send('git:changed');
    }
  }, DEBOUNCE_MS);
}

function isIgnored(name: string): boolean {
  return IGNORE_SEGMENTS.has(name);
}

/** True if any segment of a watched-root-relative path is an ignored dir. */
function hasIgnoredSegment(filename: string): boolean {
  return filename.split(path.sep).some(isIgnored);
}

/** First watcher error per project: warn once with the code, then rescan. */
function onWatcherError(where: string, err: unknown): void {
  const e = err as NodeJS.ErrnoException;
  if (!watcherErrorWarned) {
    watcherErrorWarned = true;
    if (e?.code === 'ENOSPC' && isLinux) {
      console.warn(
        `[git-watcher] inotify limit reached (fs.inotify.max_user_watches) while watching ${where}: ` +
          `native watches are dead, falling back to periodic rescans every ${RESCAN_POLL_MS}ms`
      );
    } else {
      console.warn(
        `[git-watcher] watcher error (${e?.code ?? 'unknown'}) while watching ${where}: ` +
          `falling back to periodic rescans every ${RESCAN_POLL_MS}ms`
      );
    }
  }
  if (!rescanTimer) rescanTimer = setInterval(() => notify(), RESCAN_POLL_MS);
}

/**
 * Watch the whole working tree with a single recursive watch (macOS + Windows
 * — Linux keeps the capped BFS in walkAndWatch: Node's Linux recursive watch
 * spends one inotify watch per directory with no ignore filter, exhausting
 * fs.inotify.max_user_watches on trees the BFS prunes (#139)). One FSEvents
 * stream / ReadDirectoryChangesW handle covers the entire tree, so
 * project-switch teardown closes ~1 handle instead of up to MAX_WATCHES —
 * avoiding the synchronous FSEvents re-registration storm that froze the UI
 * (#142). `.git` is in IGNORE_SEGMENTS, so git internals are filtered out
 * here and handled by the fine-grained `.git` watches in setupWatchers.
 */
async function watchRecursiveWorkingTree(root: string, sink: fs.FSWatcher[], isStale: () => boolean = () => false): Promise<void> {
  if (isStale()) return;
  try {
    const watcher = fs.watch(root, { recursive: true }, (_event, filename) => {
      // filename is relative to root (incl. subpath) or null when the OS
      // coalesces events — notify conservatively when we can't classify it.
      if (!filename || !hasIgnoredSegment(filename)) notify();
    });
    watcher.on('error', (err: unknown) => onWatcherError(root, err));
    sink.push(watcher);
  } catch {
    // Recursive watch unavailable/failed — fall back to per-dir BFS so we still
    // get some signal (the 60s git-status poll is the ultimate backstop).
    await walkAndWatch(root, sink, isStale);
  }
}

function watchOne(dirPath: string, onEvent: (filename: string | null) => void, sink: fs.FSWatcher[]): void {
  if (dirWatchers.length + sink.length >= MAX_WATCHES) return;
  try {
    const watcher = fs.watch(dirPath, (_event, filename) => {
      onEvent(filename);
    });
    watcher.on('error', (err: unknown) => onWatcherError(dirPath, err));
    sink.push(watcher);
  } catch (err) {
    // Out of watches or handles throws here, not as an 'error' event. Anything
    // else is a directory that doesn't exist or is unreadable — that's fine.
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOSPC' || code === 'EMFILE' || code === 'ENFILE') onWatcherError(dirPath, err);
  }
}

/**
 * PA-17: async BFS so a 2000-dir project switch yields the main loop between
 * directories instead of blocking it for ~0.4–1 s of readdirSync.
 * S2-04: the PA-17 await points opened a race the sync walk could not have —
 * a superseding startGitWatcher/stopGitWatcher runs while this BFS is in
 * flight, and the old code kept arming one fs.watch per directory for a
 * project the user already left (Linux: one inotify watch each; rapid tab
 * hops stacked thousands before the caller's generation check closed them,
 * tripping fs.inotify.max_user_watches app-wide). The generation check is
 * threaded in: the walk bails at the first stale observation.
 */
async function walkAndWatch(root: string, sink: fs.FSWatcher[], isStale: () => boolean = () => false): Promise<void> {
  // BFS so we watch shallower dirs first; if we hit the cap, deep dirs are skipped
  // rather than dropping the more useful top-level signals.
  const queue: string[] = [root];
  let capWarned = false;
  while (queue.length > 0) {
    if (isStale()) return;
    if (dirWatchers.length + sink.length >= MAX_WATCHES) {
      if (!capWarned) {
        console.warn(
          `[git-watcher] reached MAX_WATCHES=${MAX_WATCHES} for ${root}; remaining subdirs will not be watched (60s poll will cover them)`
        );
        capWarned = true;
      }
      break;
    }
    const dir = queue.shift()!;
    watchOne(dir, () => notify(), sink);

    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue; // EACCES, ENOENT — skip
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.isSymbolicLink && entry.isSymbolicLink()) continue;
      if (isIgnored(entry.name)) continue;
      // pi-lens-ignore: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal
      queue.push(path.join(dir, entry.name));
    }
  }
}

async function resolveGitDir(projectPath: string): Promise<string> {
  // git discovery lives in git-status.ts — never assume the GUI PATH. Awaited:
  // the first watcher starts while the probe still runs, and a miss here watches
  // the wrong folder of a linked worktree for as long as the project is open.
  const git = await getGitBinary();
  return new Promise((resolve) => {
    execFile(git, ['rev-parse', '--git-dir'], { cwd: projectPath, timeout: 3000 }, (err, stdout) => {
      if (err) {
        // pi-lens-ignore: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal
        resolve(path.join(projectPath, '.git'));
        return;
      }
      const gitDir = stdout.trim();
      // Could be absolute or relative
      resolve(path.isAbsolute(gitDir) ? gitDir : path.join(projectPath, gitDir));
    });
  });
}

function stopAll(): void {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  for (const w of dirWatchers) w.close();
  dirWatchers = [];
  if (rescanTimer) {
    clearInterval(rescanTimer);
    rescanTimer = null;
  }
  watcherErrorWarned = false;
}

async function setupWatchers(projectPath: string, isStale: () => boolean = () => false): Promise<fs.FSWatcher[]> {
  const sink: fs.FSWatcher[] = [];
  const gitDir = await resolveGitDir(projectPath);
  if (isStale()) return sink; // S2-04: the `git rev-parse` await is seconds wide
  // Working tree. macOS + Windows support a single recursive watch (one OS-level
  // handle), which keeps project-switch teardown cheap (#142). Linux keeps the
  // walk-time-filtered, non-recursive, capped BFS (#139); both walks are async
  // (PA-17) so a large tree never blocks the main loop per project switch.
  if (isLinux) {
    await walkAndWatch(projectPath, sink, isStale);
  } else {
    await watchRecursiveWorkingTree(projectPath, sink, isStale);
  }
  if (isStale()) return sink; // S2-04: bail before the .git watches too

  // Git internals: non-recursive watch on .git/ itself, only react to a small allow-list
  // of files (index/HEAD/ORIG_HEAD/MERGE_HEAD/packed-refs/FETCH_HEAD). This catches
  // stage/unstage, commit, branch switch, merge/rebase, fetch — without recursing into
  // .git/objects/ which is huge and produces no useful UI signal.
  watchOne(gitDir, (filename) => {
    if (filename && GIT_DIR_FILES.has(filename)) notify();
  }, sink);

  // Refs: non-recursive watch on each top-level refs subdirectory. Triggers on any
  // ref change within. We accept that ref churn inside a single remote is debounced
  // at the parent — that's fine for UI status.
  for (const sub of ['heads', 'tags', 'remotes']) {
    const refsSubdir = path.join(gitDir, 'refs', sub);
    watchOne(refsSubdir, () => notify(), sink);
  }

  // HEAD file directly: belt-and-suspenders for branch-switch detection on macOS
  // where FSEvents can report null filenames that the .git/ allow-list discards.
  const headPath = path.join(gitDir, 'HEAD');
  try {
    const watcher = fs.watch(headPath, () => notify());
    watcher.on('error', (err: unknown) => onWatcherError(headPath, err));
    sink.push(watcher);
  } catch {
    // HEAD doesn't exist (unlikely for a valid git repo)
  }
  return sink;
}

export async function startGitWatcher(win: BrowserWindow, projectPath: string): Promise<void> {
  if (projectPath === currentProjectPath) return;
  const generation = ++watcherGeneration;
  stopAll();
  currentWin = win;
  currentProjectPath = projectPath;
  const mine = await setupWatchers(projectPath, () => generation !== watcherGeneration);
  if (generation === watcherGeneration) {
    dirWatchers.push(...mine);
  } else {
    // A newer call (or stop) started while we were awaiting. Its stopAll() ran
    // before our watchers were installed, so close only ours — a blanket
    // stopAll() here could kill the newer call's watchers if they were
    // installed first. The latest call's state (currentProjectPath/currentWin)
    // stands.
    for (const w of mine) w.close();
  }
}

export function stopGitWatcher(): void {
  ++watcherGeneration; // invalidate any in-flight startGitWatcher
  stopAll();
  currentWin = null;
  currentProjectPath = null;
}

/** Trigger an immediate notification — call after stage/unstage/discard */
export function notifyGitChanged(): void {
  notify();
}
