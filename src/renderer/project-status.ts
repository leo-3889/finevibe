import { getStatus, SessionStatus } from './session-activity.js';

// Aggregate the activity of a project's sessions into a single status for the
// sidebar row's status dot, the tab strip and the active-sessions list. One list
// drives all three.
// Urgency order, owner-set 2026-12-06: "blocked on you" beats "waiting for you",
// which beats a turn still running. `ready` (running, nothing asked yet) ranks
// below every turn, so a fresh tab never hides real activity, and above `stopped`
// (never started).
export const STATUS_PRIORITY: SessionStatus[] = ['input', 'waiting', 'working', 'completed', 'ready', 'stopped'];

export function getProjectStatus(project: { sessions: { id: string }[] }): SessionStatus {
  const statuses = new Set(project.sessions.map((s) => getStatus(s.id)));
  for (const status of STATUS_PRIORITY) {
    if (statuses.has(status)) return status;
  }
  return 'stopped'; // no sessions at all
}

// First visible character of a project name, for the active-project avatar.
export function projectInitial(name: string): string {
  return [...name.trim()][0]?.toUpperCase() ?? '?';
}
