import { appState } from '../state.js';
import { rlog } from '../log.js';
import type { ProjectRecord, ProviderId } from '../../shared/types.js';
import { isCliSession } from '../session-utils.js';
import { createTerminalPane, getTerminalInstance, spawnTerminal } from './terminal-pane.js';

/**
 * Maximum number of restored CLI tabs that may load at the same time. A load
 * holds its slot until the CLI is ready (see watchCliReady), not merely until
 * the PTY is spawned, so this bounds how many CLIs boot together.
 */
export const STARRED_TAB_PRELOAD_CONCURRENCY = 2;

/** A loading CLI counts as ready once it has printed and then stayed quiet this long. */
export const STARRED_TAB_PRELOAD_QUIET_MS = 1500;

/** Upper bound on one load's slot, for a CLI that never goes quiet or never prints. */
export const STARRED_TAB_PRELOAD_READY_TIMEOUT_MS = 30_000;

export interface StarredTabPreloadTarget {
  projectId: string;
  sessionId: string;
}

/**
 * Select restored CLI tabs for background preload. Only starred projects and
 * sessions with a cliSessionId are included: id-less tabs would start a fresh
 * CLI rather than resume a previous conversation. The active tab comes first
 * in each project, then the remaining sessions newest-first. There is no target
 * cap; the queue in runStarredTabPreload bounds concurrency instead.
 */
export function selectStarredTabPreloadTargets(projects: readonly ProjectRecord[]): StarredTabPreloadTarget[] {
  const targets: StarredTabPreloadTarget[] = [];
  for (const project of projects) {
    if (project.favorite !== true) continue;
    const sessions = project.sessions.filter((session) => isCliSession(session) && Boolean(session.cliSessionId));
    const active = sessions.find((session) => session.id === project.activeSessionId);
    const rest = sessions
      .filter((session) => session.id !== project.activeSessionId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const ordered = active ? [active, ...rest] : rest;
    for (const session of ordered) {
      targets.push({ projectId: project.id, sessionId: session.id });
    }
  }
  return targets;
}

/** Config dir for a session's pinned profile, matching split-layout.ts. */
function sessionConfigDir(session: { profileId?: string }, providerId: ProviderId): string | undefined {
  if (!session.profileId) return undefined;
  return appState.profiles.find((p) => p.id === session.profileId && p.providerId === providerId)?.configDir;
}

/**
 * Resolve when `sessionId`'s CLI looks ready: it printed and then went quiet
 * for STARRED_TAB_PRELOAD_QUIET_MS, its PTY exited, or the timeout passed.
 * Subscribe before spawning: output can arrive while `pty:create` is pending.
 * `cancel` releases the wait at once (spawn failed, nothing will come).
 */
function watchCliReady(sessionId: string): { ready: Promise<void>; cancel: () => void } {
  let finish: () => void = () => {};
  const ready = new Promise<void>((resolve) => {
    let quietTimer: ReturnType<typeof setTimeout> | null = null;
    let done = false;
    const offData = window.finevibe.pty.onData((id) => {
      if (id !== sessionId || done) return;
      if (quietTimer) clearTimeout(quietTimer);
      quietTimer = setTimeout(finish, STARRED_TAB_PRELOAD_QUIET_MS);
    });
    const offExit = window.finevibe.pty.onExit((id) => {
      if (id === sessionId) finish();
    });
    // Call through: `finish` is only assigned its real body below.
    const timeout = setTimeout(() => finish(), STARRED_TAB_PRELOAD_READY_TIMEOUT_MS);
    finish = () => {
      if (done) return;
      done = true;
      if (quietTimer) clearTimeout(quietTimer);
      clearTimeout(timeout);
      offData();
      offExit();
      resolve();
    };
  });
  return { ready, cancel: () => finish() };
}

/** Spawn and hold until the CLI is ready; a failed spawn releases at once. */
async function spawnAndWaitReady(sessionId: string): Promise<void> {
  const watch = watchCliReady(sessionId);
  try {
    await spawnTerminal(sessionId);
  } catch (err) {
    watch.cancel();
    throw err;
  }
  // spawnTerminal reports a rejected pty:create by showing an overlay and
  // leaving ptyReady false: no CLI is booting, so do not hold the slot.
  if (!getTerminalInstance(sessionId)?.ptyReady) watch.cancel();
  await watch.ready;
}

async function preloadTarget(target: StarredTabPreloadTarget): Promise<void> {
  const project = appState.projects.find((p) => p.id === target.projectId);
  if (!project || project.favorite !== true) return;
  const session = project.sessions.find((s) => s.id === target.sessionId);
  if (!session || !isCliSession(session) || !session.cliSessionId) return;

  const existing = getTerminalInstance(session.id);
  if (existing) {
    if (existing.spawned || existing.exited) return;
    await spawnAndWaitReady(session.id);
    return;
  }

  const cliProviderId = (session.providerId as ProviderId) || 'claude';
  const configDir = sessionConfigDir(session, cliProviderId);
  createTerminalPane(
    session.id,
    project.path,
    session.cliSessionId,
    true,
    session.args || '',
    cliProviderId,
    project.id,
    session.envVars || '',
    configDir,
    session.resumeSourceSessionId,
  );
  await spawnAndWaitReady(session.id);
}

/**
 * Run the preload queue. Exported for tests; startup calls it through
 * startStarredTabPreload. Two workers share one iterator, so at most
 * STARRED_TAB_PRELOAD_CONCURRENCY CLIs are booting at once: a worker takes the
 * next target only after the current CLI is ready, has exited or timed out.
 */
export async function runStarredTabPreload(): Promise<void> {
  const targets = selectStarredTabPreloadTargets(appState.projects);
  const iterator = targets[Symbol.iterator]();
  const worker = async (): Promise<void> => {
    for (const target of iterator) {
      try {
        await preloadTarget(target);
      } catch (err) {
        rlog('warn', 'Starred tab preload failed for session:', target.sessionId, err);
      }
    }
  };
  const count = Math.min(STARRED_TAB_PRELOAD_CONCURRENCY, targets.length);
  await Promise.all(Array.from({ length: count }, () => worker()));
}

let preloadScheduled = false;

/** Schedule the preload off the boot critical path. Startup runs once. */
export function startStarredTabPreload(): void {
  if (preloadScheduled) return;
  preloadScheduled = true;
  setTimeout(() => {
    void runStarredTabPreload().catch((err) => {
      rlog('warn', 'Starred tab preload failed:', err);
    });
  }, 0);
}
