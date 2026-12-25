import type { ProjectRecord, SessionRecord } from '../../shared/types.js';
import { isCliSession } from '../session-utils.js';
import { normalizeTabGroups } from './tab-group-state.js';

/** Toggle between 'swarm' and 'tabs' layout modes. When entering swarm, reconcile splitPanes with current CLI sessions. */
export function toggleSwarmMode(project: ProjectRecord): void {
  if (project.layout.mode === 'swarm') {
    project.layout.mode = 'tabs';
    return;
  }
  const cliSessions = project.sessions.filter(isCliSession);
  project.layout.mode = 'swarm';
  project.layout.splitPanes = project.layout.splitPanes.filter(
    (id) => cliSessions.some((s) => s.id === id),
  );
  for (const s of cliSessions) {
    if (!project.layout.splitPanes.includes(s.id)) project.layout.splitPanes.push(s.id);
  }
}

/** Compute the next session id to activate when cycling. Returns null if there are no sessions. */
export function cycleSessionId(project: ProjectRecord, direction: 1 | -1): string | null {
  if (project.sessions.length === 0) return null;
  const idx = project.sessions.findIndex((s) => s.id === project.activeSessionId);
  const next = (idx + direction + project.sessions.length) % project.sessions.length;
  return project.sessions[next].id;
}

/** Pick the session id at a given index, or null if out of range. */
export function sessionIdAtIndex(project: ProjectRecord, index: number): string | null {
  if (index >= project.sessions.length) return null;
  return project.sessions[index]?.id ?? null;
}

type RemovalMode = 'all' | 'right' | 'left' | 'others';

/** Collect the set of session ids to remove for batch removal operations. */
export function collectRemovalIds(project: ProjectRecord, mode: RemovalMode, anchorSessionId?: string): string[] {
  if (mode === 'all') return project.sessions.map((s) => s.id);
  // The anchor can be gone by the time the menu item is clicked: "others" of a
  // missing tab would be every tab.
  const idx = project.sessions.findIndex((s) => s.id === anchorSessionId);
  if (idx === -1) return [];
  const ids = project.sessions.map((s) => s.id);
  if (mode === 'right') return ids.slice(idx + 1);
  if (mode === 'left') return ids.slice(0, idx);
  return ids.filter((_, i) => i !== idx);
}

/** Tab types pinned to the front of the strip, in this order. */
const PINNED_TAB_TYPES: ReadonlyArray<SessionRecord['type']> = ['kanban', 'team'];

/**
 * Sort project.sessions so the pinned project tools (kanban, team)
 * always lead the strip. Stable sort: the relative order of every other tab is
 * untouched.
 */
export function pinProjectTabs(project: ProjectRecord): void {
  const rank = (type: SessionRecord['type']) => {
    const i = PINNED_TAB_TYPES.indexOf(type);
    return i === -1 ? PINNED_TAB_TYPES.length : i;
  };
  project.sessions.sort((a, b) => rank(a.type) - rank(b.type));
}

/** Move a session within project.sessions and keep splitPanes order in sync. @returns true if reordered */
export function reorderSessionInProject(project: ProjectRecord, sessionId: string, toIndex: number): boolean {
  const fromIndex = project.sessions.findIndex((s) => s.id === sessionId);
  if (fromIndex === -1 || fromIndex === toIndex) return false;
  const [session] = project.sessions.splice(fromIndex, 1);
  project.sessions.splice(toIndex, 0, session);
  if (project.layout.splitPanes.length > 0) {
    project.layout.splitPanes = project.sessions
      .filter((s) => project.layout.splitPanes.includes(s.id))
      .map((s) => s.id);
  }
  // Same resync idiom for tab groups: a reorder that pulls a member out of a
  // group's middle detaches it and splits the rest (runs of 1 dissolve).
  normalizeTabGroups(project);
  // A drag/menu reorder can never land a tab ahead of the pinned tools.
  pinProjectTabs(project);
  return true;
}
