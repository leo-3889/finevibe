import type { InitialContextSnapshot } from '../shared/types.js';
import type { InsightResult } from './insights/types.js';
import { analyzeInitialContext } from './insights/registry.js';
import { toContextInfo, type ContextWindowReport } from './session-context.js';
import { appState } from './state.js';

type AlertCallback = (projectId: string, results: InsightResult[]) => void;

const capturedSessions = new Set<string>();
const freshSessions = new Set<string>();
const alertListeners: AlertCallback[] = [];
let cleanupListenerAttached = false;

/**
 * Drop a removed session's tracking. Attached by the first tracked session, not
 * by the first alert subscriber: the sets fill whether or not anyone listens.
 */
function ensureCleanupListener(): void {
  if (cleanupListenerAttached) return;
  cleanupListenerAttached = true;
  appState.on('session-removed', (data?: unknown) => {
    const d = data as { sessionId?: string } | undefined;
    if (d?.sessionId) {
      capturedSessions.delete(d.sessionId);
      freshSessions.delete(d.sessionId);
    }
  });
}

/** Mark a session as fresh (not resumed) — call before spawnTerminal sets isResume=true */
export function markFreshSession(sessionId: string): void {
  ensureCleanupListener();
  freshSessions.add(sessionId);
}

/** Capture initial context on first costData for fresh sessions */
export function captureInitialContext(sessionId: string, contextWindow: ContextWindowReport | undefined): void {
  if (!contextWindow) return;
  if (capturedSessions.has(sessionId)) return;
  if (!freshSessions.has(sessionId)) return;
  if (!appState.preferences.insightsEnabled) return;

  capturedSessions.add(sessionId);

  const snapshot: InitialContextSnapshot = {
    sessionId,
    timestamp: new Date().toISOString(),
    ...toContextInfo(contextWindow),
  };

  // Find project for this session
  const project = appState.projects.find(p => p.sessions.some(s => s.id === sessionId));
  if (!project) return;

  appState.addInsightSnapshot(project.id, snapshot);

  const results = analyzeInitialContext(snapshot);
  if (results.length === 0) return;

  // Filter out dismissed insights
  const undismissed = results.filter(r => !appState.isInsightDismissed(project.id, r.id));
  if (undismissed.length === 0) return;

  for (const cb of alertListeners) cb(project.id, undismissed);
}

/** Subscribe to insight alerts */
export function onAlert(callback: AlertCallback): void {
  alertListeners.push(callback);
}

/** Dismiss an insight for a project (persisted) */
export function dismissInsight(projectId: string, insightId: string): void {
  appState.dismissInsight(projectId, insightId);
}

/** @internal Test-only: how many sessions the tracking sets still hold. */
export function _trackedCountForTesting(): number {
  return new Set([...capturedSessions, ...freshSessions]).size;
}

/** @internal Test-only: reset all module state */
export function _resetForTesting(): void {
  capturedSessions.clear();
  freshSessions.clear();
  alertListeners.length = 0;
  cleanupListenerAttached = false;
}
