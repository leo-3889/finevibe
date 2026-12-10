import * as fs from 'fs';
import * as path from 'path';
import { writeCliSessionId } from './hook-status';
import { getMainWindow } from './main-window';
import { readLatestSessionReport, sessionReportPath } from './session-report-extension';
import type { SessionReportEntry } from './session-report-extension';

/**
 * Shared transcript-ownership watcher for Pi-compatible providers (Pi,
 * OMP and Pi-Bolt).
 *
 * Ownership is REPORTED, not inferred. The CLIs write their transcripts into
 * their own default store (a per-launch-cwd folder, or the user's
 * `sessionDir` override), which several tabs may share. Every FineVibe launch
 * loads the session-report extension (session-report-extension.ts), which
 * appends the CLI's live transcript path and id to a per-tab report file in
 * the tab's launch dir on every session start and switch. The watcher adopts
 * exactly the newest reported entry: no cwd matching, no timestamp
 * freshness window, no cross-tab ambiguity - two tabs in one project write
 * to the same folder but to different report files.
 *
 * A `/new` / `/clear` (a fresh transcript under a new random id, with no link
 * to the previous file) is reported by the extension like a start, so the
 * adopted id follows it. A launch whose CLI never reports (an old CLI, the
 * extension failed to load) adopts nothing and is logged once: status stays
 * unavailable rather than guessed.
 *
 * The report file is removed at registration, which runs before the spawn,
 * so a re-spawn of the same UI session never re-adopts the previous launch's
 * report.
 */

interface CompatibleSessionWatcherOptions {
  /** Called after a session id is adopted, for follow-up wiring (title sync). */
  onAdopted?: (
    uiSessionId: string,
    cliSessionId: string,
    projectPath: string,
    configDir: string | undefined,
    /** The folder holding the adopted transcript (its flat-dir lookup root). */
    sessionDir: string | undefined
  ) => void;
}

export interface RegisterPendingOptions {
  /** The tab's launch dir: holds its report file (and sidecar). */
  sessionDir?: string;
  /** Known CLI session id (resumes). */
  knownCliId?: string;
  /** Existing transcript path to seed as already adopted (resumes). */
  adoptedFile?: string;
}

export interface CompatibleSessionWatcher {
  start(): void;
  registerPending(sessionId: string, projectPath: string, configDir: string | undefined, opts?: RegisterPendingOptions): void;
  unregister(sessionId: string): void;
  stop(): void;
}

interface WatchedSession {
  projectPath: string;
  configDir?: string;
  /** The tab's launch dir (watched; holds the report). */
  sessionDir: string;
  reportFile: string;
  registeredAt: number;
  /** Report size at the last read; an unchanged size skips the read. */
  reportSize: number;
  adoptedFile?: string;
  adoptedCliId?: string;
  /** Logged once when no report arrives within NO_REPORT_WARN_MS. */
  warnedNoReport?: boolean;
}

/**
 * Event-driven scan pacing. SCAN_DEBOUNCE_MS coalesces a burst of watch
 * events into one scan (the timer is never re-armed while pending, so a
 * stream cannot starve discovery); SCAN_MIN_SPACING_MS floors the rate. The
 * POLL_INTERVAL_MS fallback stays the correctness guarantee.
 */
const SCAN_DEBOUNCE_MS = 250;
const SCAN_MIN_SPACING_MS = 1_000;
const POLL_INTERVAL_MS = 2_000;
/** A CLI reports within a second or two of startup; past this, say so once. */
const NO_REPORT_WARN_MS = 30_000;

export function createCompatibleSessionWatcher(
  options: CompatibleSessionWatcherOptions = {}
): CompatibleSessionWatcher {
  const watchedSessions = new Map<string, WatchedSession>();
  // One native watcher per launch dir (a re-spawn reuses the dir).
  const dirWatchers = new Map<string, fs.FSWatcher>();
  const dirtyDirectories = new Set<string>();

  let pollInterval: ReturnType<typeof setInterval> | null = null;
  let scanTimer: ReturnType<typeof setTimeout> | null = null;
  let lastScanAt = 0;

  /**
   * Commit an adoption: publish the id, record it, fire the follow-up wiring.
   * A failed id write keeps the prior state so the next scan retries.
   */
  function adopt(uiId: string, p: WatchedSession, entry: SessionReportEntry): boolean {
    try {
      writeCliSessionId(uiId, entry.id);
    } catch {
      return false;
    }
    p.adoptedFile = entry.file ?? undefined;
    p.adoptedCliId = entry.id;
    try {
      options.onAdopted?.(uiId, entry.id, p.projectPath, p.configDir, entry.file ? path.dirname(entry.file) : undefined);
    } catch { /* best-effort */ }
    return true;
  }

  function reportSize(file: string): number {
    try { return fs.statSync(file).size; } catch { return 0; }
  }

  function scanSession(uiId: string, p: WatchedSession): void {
    const size = reportSize(p.reportFile);
    if (size === 0) {
      if (!p.adoptedCliId && !p.warnedNoReport && Date.now() - p.registeredAt > NO_REPORT_WARN_MS) {
        p.warnedNoReport = true;
        console.warn(`[pi-compatible-watcher] no session report for ${uiId} after ${NO_REPORT_WARN_MS / 1000}s; status unavailable (did the CLI load the FineVibe extension?)`);
      }
      return;
    }
    if (size === p.reportSize) return;
    const entry = readLatestSessionReport(p.reportFile);
    if (!entry) return;
    if (entry.id === p.adoptedCliId && (entry.file ?? undefined) === p.adoptedFile) {
      p.reportSize = size;
      return;
    }
    if (adopt(uiId, p, entry)) p.reportSize = size;
  }

  /**
   * One discovery pass. `dirs`, when given, restricts the sweep to the launch
   * dirs the watchers reported dirty; the 2 s poll is the full sweep.
   */
  function scanForNewSessions(dirs?: ReadonlySet<string>): void {
    for (const [uiId, p] of watchedSessions) {
      if (dirs && !dirs.has(p.sessionDir)) continue;
      scanSession(uiId, p);
    }
  }

  function registerPending(sessionId: string, projectPath: string, configDir: string | undefined, opts: RegisterPendingOptions = {}): void {
    const { sessionDir, knownCliId, adoptedFile } = opts;
    if (!sessionDir) return;
    const reportFile = sessionReportPath(sessionDir);
    // Registration runs before the spawn: a previous launch's report must not
    // be re-adopted by this one.
    try { fs.rmSync(reportFile, { force: true }); } catch { /* best-effort */ }
    watchedSessions.set(sessionId, {
      projectPath,
      configDir,
      sessionDir,
      reportFile,
      registeredAt: Date.now(),
      reportSize: 0,
      ...(knownCliId ? { adoptedCliId: knownCliId, adoptedFile } : {}),
    });
    watchDir(sessionDir);
  }

  function unregister(sessionId: string): void {
    const p = watchedSessions.get(sessionId);
    watchedSessions.delete(sessionId);
    if (!p) return;
    const stillUsed = [...watchedSessions.values()].some((s) => s.sessionDir === p.sessionDir);
    if (!stillUsed) {
      const w = dirWatchers.get(p.sessionDir);
      if (w) {
        try { w.close(); } catch { /* already closed */ }
        dirWatchers.delete(p.sessionDir);
      }
      dirtyDirectories.delete(p.sessionDir);
    }
  }

  function runScan(dirs?: ReadonlySet<string>): void {
    lastScanAt = Date.now();
    if (watchedSessions.size > 0) scanForNewSessions(dirs);
  }

  function scheduleScan(): void {
    if (scanTimer) return;
    const delay = Math.max(SCAN_DEBOUNCE_MS, SCAN_MIN_SPACING_MS - (Date.now() - lastScanAt));
    scanTimer = setTimeout(() => {
      scanTimer = null;
      const dirty = dirtyDirectories.size > 0 ? new Set(dirtyDirectories) : undefined;
      dirtyDirectories.clear();
      runScan(dirty);
    }, delay);
  }

  function start(): void {
    if (pollInterval) return;
    // Look the window up per tick - a window destroyed and recreated (macOS
    // dock re-activate) must not kill the polling fallback for good.
    pollInterval = setInterval(() => {
      if (watchedSessions.size === 0) return;
      const win = getMainWindow();
      if (win && !win.isDestroyed()) runScan();
    }, POLL_INTERVAL_MS);
  }

  function watchDir(dir: string): void {
    if (dirWatchers.get(dir)) return;
    try {
      const w = fs.watch(dir, () => {
        dirtyDirectories.add(dir);
        scheduleScan();
      });
      // An FSWatcher 'error' with no listener is an uncaught exception in
      // main. Log once, release the slot, keep the poll.
      let errorLogged = false;
      w.on('error', () => {
        if (!errorLogged) {
          errorLogged = true;
          console.warn(`[pi-compatible-watcher] watch failed for ${dir}; relying on polling`);
        }
        try { w.close(); } catch { /* already closed */ }
        if (dirWatchers.get(dir) === w) dirWatchers.delete(dir);
      });
      dirWatchers.set(dir, w);
    } catch {
      // Directory might not exist yet; the polling fallback covers it.
      dirWatchers.delete(dir);
    }
  }

  function stop(): void {
    for (const w of dirWatchers.values()) {
      try { w.close(); } catch { /* already closed */ }
    }
    dirWatchers.clear();
    if (scanTimer) {
      clearTimeout(scanTimer);
      scanTimer = null;
    }
    lastScanAt = 0;
    if (pollInterval) {
      clearInterval(pollInterval);
      pollInterval = null;
    }
    watchedSessions.clear();
    dirtyDirectories.clear();
  }

  return { start, registerPending, unregister, stop };
}
