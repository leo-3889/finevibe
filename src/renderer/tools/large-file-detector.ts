import picomatch from 'picomatch';
import type { ToolFailureData } from '../../shared/types.js';
import { DEFAULT_SCAN_IGNORE, EXCLUDED_DIRECTORIES, EXTRA_ALERT_IGNORE, TOKEN_TRUNCATION_SENTINEL } from '../../shared/constants.js';
import { basename as pathBasename } from '../../shared/platform.js';
import { appState } from '../state.js';

export interface LargeFileAlert {
  sessionId: string;
  projectId: string;
  filePath: string;
}

type LargeFileAlertCallback = (alert: LargeFileAlert) => void;

const excludedDirSet = new Set(EXCLUDED_DIRECTORIES);
const hardcodedMatcher = picomatch([...DEFAULT_SCAN_IGNORE, ...EXTRA_ALERT_IGNORE], { basename: true });

function getRelativePath(filePath: string, projectPath: string): string | null {
  // Project paths arrive from the OS dialog as `C:\proj` on Windows; hooks
  // report file paths with native separators. Normalize both to '/' form so
  // the prefix check and the '/'-splitting matchers work on every platform
  // (raw `\` paths silently returned null on Windows).
  const norm = (p: string) => p.replace(/\\/g, '/');
  const base = norm(projectPath).replace(/\/+$/, '') + '/';
  const target = norm(filePath);
  if (!target.startsWith(base)) return null;
  return target.slice(base.length);
}

function isExcludedPath(relative: string): boolean {
  if (relative === '.claude' || relative.startsWith('.claude/')) return true;
  const segments = relative.split('/');
  for (let i = 0; i < segments.length - 1; i++) {
    if (excludedDirSet.has(segments[i])) return true;
  }
  const basename = segments[segments.length - 1];
  if (hardcodedMatcher(basename) || hardcodedMatcher(relative)) return true;
  return false;
}

type IgnoreMatchers = { basename: picomatch.Matcher; fullPath: picomatch.Matcher };
// OPEN-228: TTL-bound cache — a .finevibeignore created/edited mid-session now
// takes effect within a minute of the next failed tool call instead of never
// (no watcher exists; app restart was the only invalidation before).
const IGNORE_CACHE_TTL_MS = 60_000;
// The promise is what is cached, so two failures at once share one read.
const ignoreMatcherCache = new Map<string, { matchers: Promise<IgnoreMatchers | null>; cachedAt: number }>();

/** Read `.finevibeignore`, falling back to the legacy `.vibeyardignore` (pre-rename projects keep working). */
async function loadFineVibeignore(projectPath: string): Promise<IgnoreMatchers | null> {
  try {
    let result = await window.finevibe.fs.readFile(projectPath + '/.finevibeignore');
    if (!result.ok) {
      // legacy: the pre-rename ignore file name, kept as a documented fallback
      result = await window.finevibe.fs.readFile(projectPath + '/.vibeyardignore');
      if (!result.ok) return null;
    }
    const patterns: string[] = [];
    for (const raw of result.content.split('\n')) {
      const line = raw.trim();
      if (line && !line.startsWith('#')) patterns.push(line);
    }
    if (patterns.length === 0) return null;
    return {
      basename: picomatch(patterns, { basename: true }),
      fullPath: picomatch(patterns),
    };
  } catch {
    return null;
  }
}

async function matchesFineVibeignore(projectPath: string, relative: string): Promise<boolean> {
  const now = Date.now();
  let cached = ignoreMatcherCache.get(projectPath);
  if (!cached || now - cached.cachedAt >= IGNORE_CACHE_TTL_MS) {
    // Expired entries go here, so a removed project leaves nothing behind for long.
    for (const [key, entry] of ignoreMatcherCache) {
      if (now - entry.cachedAt >= IGNORE_CACHE_TTL_MS) ignoreMatcherCache.delete(key);
    }
    cached = { matchers: loadFineVibeignore(projectPath), cachedAt: now };
    ignoreMatcherCache.set(projectPath, cached);
  }
  const matchers = await cached.matchers;
  if (!matchers) return false;
  const base = pathBasename(relative);
  return matchers.basename(base) || matchers.fullPath(relative);
}

const alertedPerSession = new Map<string, Set<string>>();
const alertListeners: LargeFileAlertCallback[] = [];

export function onLargeFileAlert(callback: LargeFileAlertCallback): () => void {
  alertListeners.push(callback);
  return () => {
    const i = alertListeners.indexOf(callback);
    if (i >= 0) alertListeners.splice(i, 1);
  };
}

export async function handleToolFailure(sessionId: string, data: ToolFailureData): Promise<void> {
  if (!appState.preferences.insightsEnabled) return;
  if (data.tool_name !== 'Read') return;
  // Not a regex over the error text: Claude Code truncates an oversized Read and
  // returns success rather than failing it, so the old `file content (N tokens)
  // exceeds maximum allowed tokens` message no longer exists. The PostToolUse
  // hook tags the synthetic record with this sentinel instead.
  if (!data.error.startsWith(TOKEN_TRUNCATION_SENTINEL)) return;

  const filePath = typeof data.tool_input?.file_path === 'string'
    ? data.tool_input.file_path
    : '';
  if (!filePath) return;

  let alerted = alertedPerSession.get(sessionId);
  if (!alerted) {
    alerted = new Set();
    alertedPerSession.set(sessionId, alerted);
  }
  if (alerted.has(filePath)) return;

  const project = appState.projects.find(p => p.sessions.some(s => s.id === sessionId));
  if (!project) return;

  const relative = getRelativePath(filePath, project.path);
  if (!relative) return;

  if (isExcludedPath(relative)) return;

  const insightId = `large-file-read:${filePath}`;
  if (appState.isInsightDismissed(project.id, insightId)) return;

  if (await matchesFineVibeignore(project.path, relative)) return;
  // The same file can fail twice while the ignore file is being read.
  if (alerted.has(filePath)) return;

  alerted.add(filePath);

  // OPEN-227: one throwing listener must not skip the others — the dedup entry
  // is already recorded, so a skipped alert would be suppressed permanently.
  for (const cb of alertListeners) {
    try {
      cb({ sessionId, projectId: project.id, filePath });
    } catch (err) {
      console.warn('large-file alert listener failed', err);
    }
  }
}

export function initLargeFileDetector(): void {
  window.finevibe.session.onToolFailure((sessionId, data) => {
    handleToolFailure(sessionId, data).catch(() => {});
  });

  appState.on('session-removed', (data?: unknown) => {
    const d = data as { sessionId?: string } | undefined;
    if (d?.sessionId) {
      alertedPerSession.delete(d.sessionId);
    }
  });
}

/** @internal */
export function _resetForTesting(): void {
  alertedPerSession.clear();
  alertListeners.length = 0;
  ignoreMatcherCache.clear();
}
