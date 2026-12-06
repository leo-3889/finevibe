import { getStatus, SessionStatus } from './session-activity.js';

// Aggregate the activity of a project's sessions into a single status for the
// sidebar row's status dot. Priority mirrors the urgency order surfaced
// elsewhere: input needed > working > waiting > completed > idle.
// Urgency order, owner-set 2026-12-06: "blocked on you" beats "waiting for you",
// which beats a turn still running. `idle` (PTY exited) ranks above `stopped`
// (never started) - a session that ran is more relevant than one that did not.
export const STATUS_PRIORITY: SessionStatus[] = ['input', 'waiting', 'working', 'completed', 'idle', 'stopped'];

export function getProjectStatus(project: { sessions: { id: string }[] }): SessionStatus {
  if (!project.sessions.length) return 'idle';
  const statuses = new Set(project.sessions.map((s) => getStatus(s.id)));
  for (const status of STATUS_PRIORITY) {
    if (statuses.has(status)) return status;
  }
  return 'idle';
}

// First visible character of a project name, for the active-project avatar.
export function projectInitial(name: string): string {
  return [...name.trim()][0]?.toUpperCase() ?? '?';
}
