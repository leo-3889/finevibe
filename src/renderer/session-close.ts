import { appState, type SessionRecord } from './state.js';
import { getStatus, showsBackgroundWork } from './session-activity.js';
import { showConfirmDialog } from './components/modal.js';
import { t } from './i18n.js';

function projectSessions(projectId: string): SessionRecord[] {
  return appState.projects.find((p) => p.id === projectId)?.sessions ?? [];
}

/** Mid-turn: the turn is running, or the CLI is waiting on the user. */
function isMidTurn(sessionId: string): boolean {
  const status = getStatus(sessionId);
  return status === 'working' || status === 'input';
}

/**
 * Background work (a run_in_background shell, a monitor...) dies with the PTY,
 * so a tab showing the background ring counts as active too. Same predicate as
 * the ring, so the warning appears exactly when the user can see the marker.
 */
function isActive(sessionId: string): boolean {
  return isMidTurn(sessionId) || showsBackgroundWork(sessionId);
}

type ConfirmKind = 'close' | 'quit';

/** `sessionClose.close*` / `sessionClose.quit*` — the two dialogs share one wording. */
function dialogKey(kind: ConfirmKind) {
  const prefix = kind === 'quit' ? 'quit' : 'close';
  return (name: string, params?: Record<string, string | number>) =>
    t(`sessionClose.${prefix}${name}`, params);
}

/** Dialog body, worded by how many of the active sessions are mid-turn vs. only running background work. */
function activeMessage(active: SessionRecord[], kind: ConfirmKind): string {
  const key = dialogKey(kind);
  const midTurn = active.filter((s) => isMidTurn(s.id)).length;
  if (active.length > 1) {
    const count = active.length;
    if (midTurn === count) return key('MessageOther', { count });
    if (midTurn === 0) return key('MessageOtherBg', { count });
    return key('MessageOtherMixed', { count });
  }
  if (!midTurn) return key('MessageOneBg', { name: active[0].name });
  return key('MessageOne', { name: active[0].name });
}

/**
 * The one confirmation gate for closing and quitting: proceed directly when the
 * preference is off or nothing collected is active, else ask first. `onCancel`
 * exists for the quit path, whose caller (main's close watchdog) must tell an
 * explicit Cancel from a hung renderer.
 */
function confirmActive(
  collect: () => SessionRecord[],
  kind: ConfirmKind,
  proceed: () => void,
  onCancel?: () => void,
): void {
  const active = appState.preferences.confirmCloseWorkingSession ? collect() : [];
  if (active.length === 0) {
    proceed();
    return;
  }
  const isSingle = active.length === 1;
  const key = dialogKey(kind);
  showConfirmDialog(
    kind === 'quit' ? t('sessionClose.quitTitle') : key(isSingle ? 'TitleOne' : 'TitleOther'),
    activeMessage(active, kind),
    {
      confirmLabel: kind === 'quit'
        ? t('sessionClose.quitConfirm')
        : key(isSingle ? 'ConfirmOne' : 'ConfirmOther'),
      onConfirm: proceed,
      onCancel,
    },
  );
}

/** True when closing this session would show the "still active" dialog. */
export function needsCloseConfirmation(sessionId: string): boolean {
  return appState.preferences.confirmCloseWorkingSession && isActive(sessionId);
}

function confirmAndClose(
  sessions: SessionRecord[],
  targetIds: string[],
  remove: () => void,
): void {
  const targets = new Set(targetIds);
  confirmActive(() => sessions.filter((s) => targets.has(s.id) && isActive(s.id)), 'close', remove);
}

export function closeSessionWithConfirm(projectId: string, sessionId: string): void {
  confirmAndClose(
    projectSessions(projectId),
    [sessionId],
    () => appState.removeSession(projectId, sessionId),
  );
}

export function closeSessionById(sessionId: string): void {
  const project = appState.projects.find((p) =>
    p.sessions.some((s) => s.id === sessionId),
  );
  if (project) appState.removeSession(project.id, sessionId);
}

export async function closeSessionIfFileMissing(sessionId: string, fullPath: string, hostId?: string): Promise<boolean> {
  if (await window.finevibe.fs.exists(fullPath, hostId)) return false;
  closeSessionById(sessionId);
  return true;
}

export function closeAllSessionsWithConfirm(projectId: string): void {
  const sessions = projectSessions(projectId);
  confirmAndClose(
    sessions,
    sessions.map((s) => s.id),
    () => appState.removeAllSessions(projectId),
  );
}

export function closeOtherSessionsWithConfirm(projectId: string, sessionId: string): void {
  const sessions = projectSessions(projectId);
  confirmAndClose(
    sessions,
    sessions.filter((s) => s.id !== sessionId).map((s) => s.id),
    () => appState.removeOtherSessions(projectId, sessionId),
  );
}

export function closeSessionsFromRightWithConfirm(projectId: string, sessionId: string): void {
  const sessions = projectSessions(projectId);
  const idx = sessions.findIndex((s) => s.id === sessionId);
  if (idx === -1) return;
  confirmAndClose(
    sessions,
    sessions.slice(idx + 1).map((s) => s.id),
    () => appState.removeSessionsFromRight(projectId, sessionId),
  );
}

export function closeSessionsFromLeftWithConfirm(projectId: string, sessionId: string): void {
  const sessions = projectSessions(projectId);
  const idx = sessions.findIndex((s) => s.id === sessionId);
  if (idx === -1) return;
  confirmAndClose(
    sessions,
    sessions.slice(0, idx).map((s) => s.id),
    () => appState.removeSessionsFromLeft(projectId, sessionId),
  );
}

export function confirmAppClose(onConfirm: () => void, onCancel?: () => void): void {
  confirmActive(
    () => appState.projects.flatMap((p) => p.sessions.filter((s) => isActive(s.id))),
    'quit',
    onConfirm,
    onCancel,
  );
}
