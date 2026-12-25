import { appState } from './state.js';
import { isSpawnRejectedExitReason } from '../shared/constants.js';
import { initSidebar, promptNewProject } from './components/sidebar.js';
import { initTabBar } from './components/tab-bar/index.js';
import { initSplitLayout } from './components/split-layout.js';
import { startStarredTabPreload } from './components/tab-preload.js';
import { initKeybindings } from './keybindings.js';
import { handlePtyData, destroyTerminal, updateCostDisplay, updateContextDisplay, applyThemeToAllTerminals, refreshCostDisplays, rateLimitAccountKey } from './components/terminal-pane.js';
import { setHookStatus, notifyInterrupt, noteInspectorEvents, setBackgroundTasks, noteSessionActivity } from './session-activity.js';
import { parseCost, setCostData, onChange as onCostChange } from './session-cost.js';
import { applyCliSessionName } from './session-title.js';
import { setContextData, onChange as onContextChange } from './session-context.js';
import { setRateLimits, onChange as onRateLimitsChange } from './account-rate-limits.js';
import { initNotificationSound } from './notification-sound.js';
import { initNotificationDesktop } from './notification-desktop.js';
import { init as initSessionUnread } from './session-unread.js';
import { initProjectTerminal, handleShellPtyData, handleShellPtyExit, isShellSessionId, applyThemeToAllShells } from './components/project-terminal.js';
import { syncTerminalRenderers } from './components/terminal-utils.js';
import { startPolling as startGitPolling } from './git-status.js';
import { initDebugPanel, logDebugEvent } from './components/debug-panel.js';
import { rlog } from './log.js';
import { initGitPanel } from './components/git-panel.js';
import { initActiveSessions } from './components/active-sessions-panel.js';
import { initUpdateBanner } from './components/update-banner.js';
import { initDiskHealthBanner } from './components/disk-health-banner.js';
import { initSessionHistory } from './components/session-history.js';
import { captureInitialContext } from './session-insights.js';
import { initInsightAlert } from './components/insight-alert.js';
import { initToolDetector } from './tools/missing-tool-detector.js';
import { initToolAlert } from './components/tool-alert.js';
import { initLargeFileDetector } from './tools/large-file-detector.js';
import { initLargeFileAlert } from './components/large-file-alert.js';
import { initSettingsGuard } from './components/settings-guard-ui.js';
import { checkWhatsNew } from './components/whats-new-dialog.js';
import { initShareManager, forwardPtyData, endShare, cleanupAllShares } from './sharing/share-manager.js';
import { isSharing } from './sharing/peer-host.js';
import { checkStarPrompt } from './components/star-prompt-dialog.js';
import { addEvents as addInspectorEvents } from './session-inspector-state.js';
import type { InspectorEvent } from '../shared/types.js';
import { getContext } from './session-context.js';
import { initSessionInspector } from './components/session-inspector.js';
import { initLeadReviewChannel } from './lead-review.js';
import { initFilePrompt } from './components/file-prompt.js';
import { initVibeyardImport } from './components/vibeyard-import.js';
import { applyThemeToAllRemoteTerminals } from './components/remote-terminal-pane.js';
import { drainEarlyCrashes } from './early-crash.js';
import { loadProviderMetas, getProviderCapabilities } from './provider-availability.js';
import { setLocale as setI18nLocale, getLocale, t } from './i18n.js';
import { resolveSystemLocale } from './system-locale.js';
import { rerenderOpenPreferencesModal } from './components/preferences-modal.js';
import type { Locale, ProviderId } from '../shared/types.js';

function initI18n(): void {
  const saved = appState.preferences.locale;
  const initial: Locale = saved ?? resolveSystemLocale(navigator.language);
  setI18nLocale(initial);
  document.documentElement.lang = initial;
  // Always persist the resolved locale: on first launch it seeds the choice,
  // and on every launch the resulting `preferences-changed` emit re-renders
  // components that already rendered during bootstrap — before load() and
  // initI18n() ran — so they pick up the effective locale immediately.
  appState.setPreference('locale', initial);
}
import { initBoard } from './components/board/board-view.js';
import { initBoardSessionSync } from './board-session-sync.js';
import { initTeamView } from './components/team/team-view.js';
import { getZoomFactor } from './zoom.js';
import { confirmAppClose } from './session-close.js';

// Renderer crash capture (architecture audit 2026-10-28, P2; row 16 closed the
// import-time gap). Main deliberately installs no uncaughtException handler; the
// renderer had NO capture at all, so an uncaught error left a dead UI with no
// trace. `rlog` is the transport: it keeps the console line and ships the same
// text to main (`log:write`) for <logs>/finevibe.log, and the debug ring keeps
// it readable in-app (Ctrl+Shift+D). The wiring below covers runtime; import-evaluation crashes
// (this module's imports throwing, before any listener here exists) are caught
// by the nonce'd inline script app-scheme injects into the served index.html,
// and drained below into the same transport.
let rendererErrorsReported = 0;
function reportRendererError(kind: string, detail: string): void {
  // A render loop throwing every frame must not flood the log file.
  if (rendererErrorsReported++ >= 5) return;
  rlog('error', `[renderer:${kind}] ${detail}`);
  logDebugEvent('rendererError', detail);
}
for (const entry of drainEarlyCrashes()) reportRendererError('early', entry);
window.addEventListener('error', (event) => {
  reportRendererError(
    'error',
    event.message ? `${event.message} @ ${event.filename}:${event.lineno}:${event.colno}` : 'uncaught error (no detail)',
  );
});
window.addEventListener('unhandledrejection', (event) => {
  const reason = (event as PromiseRejectionEvent).reason;
  reportRendererError('rejection', String((reason as Error | undefined)?.stack ?? reason ?? 'unknown'));
});

// Theme and zoom live in persisted preferences, but `appState.load()` is an
// async IPC round-trip: waiting on it painted the default dark theme at 1.0
// zoom for the first frames before the saved values landed. Read the small
// theme/zoom slice over a synchronous channel so the very first paint already
// matches the saved preferences. `loadState()` never throws (corrupt or missing
// state falls back to defaults in main), so this cannot break bootstrap.
function applyStartupPrefs(): void {
  const prefs = window.finevibe.store.startupPrefs();
  document.documentElement.dataset.theme = prefs.theme ?? 'dark';
  if (prefs.zoomFactor && prefs.zoomFactor !== 1.0) window.finevibe.zoom.set(prefs.zoomFactor);
}
applyStartupPrefs();

let isQuitting = false;
window.finevibe.app.onQuitting(() => {
  isQuitting = true;
  cleanupAllShares();
});

window.finevibe.app.onConfirmClose(() => {
  // Both replies matter: closeConfirmed quits, closeCancelled disarms the main
  // watchdog (audit row 89) so a cancelled quit cannot force-kill the PTYs.
  confirmAppClose(
    () => window.finevibe.app.closeConfirmed(),
    () => window.finevibe.app.closeCancelled(),
  );
});

/**
 * Restored sessions whose provider mirrors its own title from a transcript poll
 * (Pi/OMP). Claude self-titles too but pushes via its statusLine hook, so it
 * needs no re-derivation and is excluded. Sent to `session:syncRestored` at
 * startup so a reopened tab whose `cliSessionId` is already known catches up to
 * a title the CLI set while FineVibe was closed. A tab whose id was never
 * persisted stays unresolved — its title is not re-derived from a guessed
 * conversation.
 */
type RestoredSyncSession = {
  sessionId: string;
  providerId: ProviderId;
  cliSessionId: string | null;
  cwd: string;
  configDir?: string;
  createdAt: string;
};

function collectRestoredSelfTitlingSessions(): RestoredSyncSession[] {
  const out: RestoredSyncSession[] = [];
  for (const project of appState.projects) {
    for (const session of project.sessions) {
      const providerId = session.providerId;
      if (!providerId || getProviderCapabilities(providerId)?.selfTitles !== true) continue;
      const configDir = session.profileId
        ? appState.profiles.find((p) => p.id === session.profileId && p.providerId === providerId)?.configDir
        : undefined;
      out.push({
        sessionId: session.id,
        providerId,
        cliSessionId: session.cliSessionId ?? null,
        cwd: project.path,
        configDir,
        createdAt: session.createdAt,
      });
    }
  }
  return out;
}

async function main(): Promise<void> {
  // Wire PTY data/exit events from main process
  // P5 (R4): the 'Interrupted' scan ran on every PTY chunk. notifyInterrupt
  // is idempotent (it only acts while the session is `working`), so a
  // leading-edge hit plus one trailing hit per 200 ms window per session
  // delivers the same signal at a fraction of the scans.
  const interruptWindows = new Map<string, { last: number; timer: ReturnType<typeof setTimeout> | null }>();
  function scanInterrupted(sessionId: string, data: string): void {
    if (!data.includes('Interrupted')) return;
    let window = interruptWindows.get(sessionId);
    if (!window) {
      window = { last: Number.NEGATIVE_INFINITY, timer: null };
      interruptWindows.set(sessionId, window);
    }
    const now = Date.now();
    if (now - window.last >= 200) {
      window.last = now;
      notifyInterrupt(sessionId);
      return;
    }
    if (window.timer === null) {
      const w = window;
      w.timer = setTimeout(() => {
        w.timer = null;
        w.last = Date.now();
        notifyInterrupt(sessionId);
      }, 200 - (now - w.last));
    }
  }
  window.finevibe.pty.onData((sessionId, data) => {
    if (isShellSessionId(sessionId)) {
      handleShellPtyData(sessionId, data);
    } else if (!isMcpSession(sessionId)) {
      handlePtyData(sessionId, data);
      parseCost(sessionId, data);
      scanInterrupted(sessionId, data);
      // Live CLI output (spinner redraws included): keeps the Stop:working
      // completion backstop from firing mid-turn (see session-activity.ts).
      noteSessionActivity(sessionId);
      // Forward to P2P share if active
      if (isSharing(sessionId)) {
        forwardPtyData(sessionId, data);
      }
    }
  });

  window.finevibe.session.onSessionName((sessionId, name, cliSessionId) => {
    if (!appState.hasSession(sessionId)) return;
    logDebugEvent('sessionName', sessionId, name);
    applyCliSessionName(sessionId, name, cliSessionId);
  });

  window.finevibe.session.onCostData((sessionId, costData) => {
    if (!appState.hasSession(sessionId)) return;
    logDebugEvent('costData', sessionId, costData);
    setCostData(sessionId, costData);
    const accountKey = rateLimitAccountKey(sessionId);
    if (accountKey !== null) setRateLimits(accountKey, costData.rate_limits);
    const contextBefore = getContext(sessionId);
    setContextData(sessionId, costData.context_window);
    captureInitialContext(sessionId, costData.context_window);

    // Bridge cost/context into inspector events so Costs & Context tabs work.
    // Only emit when context actually changed (avoids filling the event buffer with duplicates).
    const contextAfter = getContext(sessionId);
    if (contextAfter && contextAfter !== contextBefore) {
      const syntheticEvent: InspectorEvent = {
        type: 'status_update',
        timestamp: Date.now(),
        hookEvent: 'StatusLine',
        cost_snapshot: {
          total_cost_usd: costData.cost.total_cost_usd ?? 0,
          total_duration_ms: costData.cost.total_duration_ms ?? 0,
        },
        context_snapshot: {
          total_tokens: contextAfter.totalTokens,
          context_window_size: contextAfter.contextWindowSize,
          used_percentage: contextAfter.usedPercentage,
        },
      };
      addInspectorEvents(sessionId, [syntheticEvent]);
    }
  });

  // Limits are per account: one tab's report repaints every tab on that profile.
  onRateLimitsChange(refreshCostDisplays);

  onCostChange((sessionId, cost) => {
    updateCostDisplay(sessionId, cost);
    appState.updateSessionCost(sessionId, cost);
  });

  onContextChange((sessionId, info) => {
    updateContextDisplay(sessionId, info);
    appState.updateSessionContext(sessionId, info);
  });

  window.finevibe.session.onHookStatus((sessionId, status, hookName) => {
    if (!appState.hasSession(sessionId)) return;
    logDebugEvent('hookStatus', sessionId, hookName ? `${hookName}: ${status}` : status);
    setHookStatus(sessionId, status, hookName);
  });

  window.finevibe.session.onBackgroundTasks((sessionId, tasks) => {
    if (!appState.hasSession(sessionId)) return;
    logDebugEvent('backgroundTasks', sessionId, { count: tasks.length });
    setBackgroundTasks(sessionId, tasks);
  });

  window.finevibe.session.onInspectorEvents((sessionId, events) => {
    if (!appState.hasSession(sessionId)) return;
    logDebugEvent('inspectorEvents', sessionId, { count: events.length });
    // In-flight children gate the status glyph (see session-activity).
    noteInspectorEvents(sessionId, events);
    addInspectorEvents(sessionId, events);
  });

  window.finevibe.session.onCliSessionId((sessionId, cliSessionId) => {
    logDebugEvent('cliSessionId', sessionId, cliSessionId);
    // Find the project containing this session and persist the CLI session ID
    const project = appState.projects.find(p => p.sessions.some(s => s.id === sessionId));
    if (project) {
      appState.updateSessionCliId(project.id, sessionId, cliSessionId);
    }
  });

  // Lead-review verdicts produced main-side on session completion (I3):
  // routing + validation live in lead-review.ts (setLeadReview).
  initLeadReviewChannel();

  window.finevibe.pty.onExit((sessionId, exitCode, signal, exitReason, pid) => {
    logDebugEvent('ptyExit', sessionId, { exitCode, signal, exitReason, pid });
    if (isShellSessionId(sessionId)) {
      handleShellPtyExit(sessionId, exitCode);
    } else if (!isMcpSession(sessionId) && !isQuitting) {
      // A rejected launch never produced a PTY: the pane already shows the
      // actionable reason (pty:data wrote it just before this exit), so
      // tearing the terminal down in this same turn hides the message and
      // archives a crash badge + crash notification for a process that never
      // ran. Keep the pane and the tab — the operator reads why, then closes
      // it (closing archives without an exitReason, i.e. no crash badge).
      if (isSpawnRejectedExitReason(exitReason)) return;
      // End any active P2P share for this session
      if (isSharing(sessionId)) {
        endShare(sessionId);
      }
      // Auto-close the session when CLI exits (skip during app quit to preserve session state)
      const project = appState.projects.find(p => p.sessions.some(s => s.id === sessionId));
      if (project) {
        destroyTerminal(sessionId);
        appState.removeSession(project.id, sessionId, { exitReason, exitCode, exitSignal: signal, processId: pid });
        if (exitReason) notifySessionCrash(exitReason);
      }
    }
  });

  // Load provider metadata before components so capabilities are available synchronously
  await loadProviderMetas();

  // Initialize components
  initSessionUnread();
  initSidebar();
  initTabBar();
  initSplitLayout();
  initKeybindings();
  initNotificationSound();
  initNotificationDesktop();
  initProjectTerminal();
  initDebugPanel();
  initGitPanel();
  initActiveSessions();
  initSessionHistory();
  initUpdateBanner();
  initDiskHealthBanner();
  initPerfRing();
  initInsightAlert();
  initToolDetector();
  initToolAlert();
  initLargeFileDetector();
  initLargeFileAlert();
  initSettingsGuard();
  initShareManager();
  initSessionInspector();
  initBoard();
  initBoardSessionSync();
  initTeamView();
  initFilePrompt();
  // Legacy Vibeyard project import: the scan reads ~/.vibeyard/state.json, so
  // a broken legacy state must never block boot — the entry point simply
  // stays hidden.
  try {
    initVibeyardImport();
  } catch {
    /* nothing to import */
  }
  startGitPolling();

  function isMcpSession(sessionId: string): boolean {
    return appState.findSessionWithProject(sessionId)?.session.type === 'mcp-inspector';
  }

  /** Desktop notification for an abnormal CLI exit, reusing the standard notification gate. */
  function notifySessionCrash(reason: string): void {
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    if (!appState.preferences.notificationsDesktop) return;
    new Notification(t('session.crashedTitle'), {
      body: t('session.crashedBody', { reason }),
      silent: true,
    });
  }

  // Log AppState events to debug panel
  const stateEvents = [
    'project-added', 'project-removed', 'project-changed',
    'session-added', 'session-removed', 'session-changed',
    'layout-changed', 'history-changed', 'insights-changed', 'state-loaded',
  ] as const;
  for (const evt of stateEvents) {
    appState.on(evt as Parameters<typeof appState.on>[0], (data) => {
      logDebugEvent('stateEvent', evt, data);
    });
  }

  // Load persisted state
  await appState.load();
  if (appState.loadFailed) window.alert(t('common.stateLoadFailed'));

// A trailing throttled persist (state.ts) may be armed at renderer unload;
// write it out before the renderer dies. This is the guarantee for
// renderer-only unloads (reload): on the app.quit() path this listener runs
// AFTER main's before-quit flushState(), and the quit-path guarantee is
// main writing the last state payload it received — not this IPC.
// S1-03: the write must be ON DISK before this renderer dies — flushPersist
// (async store:save) loses the race with process exit. flushPersistSync
// blocks on a synchronous main-side write.
window.addEventListener('beforeunload', () => appState.flushPersistSync());

  // Re-derive titles for sessions restored from a previous run (see
  // collectRestoredSelfTitlingSessions). Main mirrors each tab's title from
  // its transcript only when the conversation id is already known; an unknown
  // id stays unresolved (ownership is not inferred from cwd + creation time).
  const restored = collectRestoredSelfTitlingSessions();
  if (restored.length) {
    await window.finevibe.session.syncRestored(restored);
  }

  // A restored tab that is closed without ever being resumed has no PTY exit to
  // tear down its transcript-sync entry; release it here. A live session's exit
  // already cleaned up in main, so this is an idempotent no-op for it.
  appState.on('session-removed', (data) => {
    const { sessionId } = data as { sessionId: string };
    window.finevibe.session.release(sessionId);
    // PA-35: the coalescing windows lived as long as the renderer, one
    // entry per session id ever seen. A close with an armed trailing
    // timer must not fire `notifyInterrupt` for a session that is gone.
    const w = interruptWindows.get(sessionId);
    if (w) {
      if (w.timer !== null) clearTimeout(w.timer);
      interruptWindows.delete(sessionId);
    }
  });

  // Apply the persisted locale (OS fallback on first launch). The always-on
  // persist inside initI18n emits `preferences-changed`, re-rendering the
  // components that already painted during bootstrap in the default locale.
  initI18n();

  // Apply theme from loaded preferences
  const initialTheme = appState.preferences.theme ?? 'dark';
  document.documentElement.dataset.theme = initialTheme;

  // Re-apply theme (and re-theme terminals) whenever preferences change.
  // Also handles locale change: re-translate the open preferences modal in
  // place; components that render on `preferences-changed` (sidebar, active
  // sessions, board) and `onLocaleChange` subscribers re-translate themselves.
  let lastLocale = getLocale();
  let lastAutoTitle = appState.preferences.autoTitleEnabled;
  appState.on('preferences-changed', () => {
    const theme = appState.preferences.theme ?? 'dark';
    document.documentElement.dataset.theme = theme;
    applyThemeToAllTerminals(theme);
    applyThemeToAllShells(theme);
    applyThemeToAllRemoteTerminals(theme);
    // One call covers session panes, project shells and remote panes — they all
    // register with the same renderer registry. Cheap when nothing changed: the
    // per-terminal sync early-returns on a renderer that already matches.
    syncTerminalRenderers();

    // Titles already on disk produce no new fs event (the hook writes only on
    // change), so re-enabling auto-naming needs an explicit replay.
    const autoTitle = appState.preferences.autoTitleEnabled;
    if (autoTitle && !lastAutoTitle) window.finevibe.session.resyncStatus();
    lastAutoTitle = autoTitle;

    // Status-bar display prefs (usage limits) live in the cost cluster. Repainting
    // it is cheap and idempotent, so no per-pref change tracking.
    refreshCostDisplays();

    const newLocale = appState.preferences.locale;
    if (newLocale && newLocale !== lastLocale) {
      lastLocale = newLocale;
      setI18nLocale(newLocale);
      document.documentElement.lang = newLocale;
      rerenderOpenPreferencesModal();
    }
  });
  // Adding/removing a profile changes whether the status-line profile label is shown.
  appState.on('profiles-changed', () => refreshCostDisplays());

  const savedZoom = getZoomFactor();
  if (savedZoom !== 1.0) window.finevibe.zoom.set(savedZoom);

  // Auto-open new project modal when no projects exist
  if (appState.projects.length === 0) {
    promptNewProject();
  }

  checkWhatsNew();
  checkStarPrompt();

  // Audit P1: main logs the boot timeline to the log file; this echoes the
  // renderer's own parse+init time (its `performance.now()` is measured from
  // the renderer's timeOrigin, i.e. script start) so a slow launch reads
  // main-side and renderer-side cost in one stream.
  window.finevibe.perf.reportBoot(Math.round(performance.now()));
  // Background preload of restored CLI tabs in starred projects; the queue
  // allows at most two loads at once and stays off the boot critical path.
  startStarredTabPreload();

  // OPEN-28 prereq: the one true paint number. `buffered: true` also catches
  // FCP when it fired before this module ran (a normal case for an instant
  // paint); it is reported once and the observer is disconnected.
  try {
    const paintObserver = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.name === 'first-contentful-paint') {
          window.finevibe.perf.reportPaint(Math.round(entry.startTime));
          paintObserver.disconnect();
          return;
        }
      }
    });
    paintObserver.observe({ type: 'paint', buffered: true });
  } catch {
    // Paint entries unsupported in this webview - the parse+init echo above
    // stays the only renderer number; never let measurement kill boot.
  }
}

/**
 * Mirror main's runtime sample (RSS/heap/live handles, `boot-timing.ts`) into
 * the debug ring so runtime growth is visible in the running app — the audit
 * found the app bounded everything by constants and measured nothing.
 */
function initPerfRing(): void {
  window.finevibe.perf.onStats((s) => {
    logDebugEvent('perfStats', '', {
      rssMiB: +(s.rss / 1048576).toFixed(1),
      heapMiB: +(s.heapUsed / 1048576).toFixed(1),
      externalMiB: +(s.external / 1048576).toFixed(1),
      resources: s.resources,
    });
  });
}

main().catch(console.error);
