import type { ArchivedSession, ProviderId } from '../../../shared/types.js';
import { appState } from '../../state.js';
import { resolveCliProvider } from '../../state/specialized-sessions.js';
import { getProviderDisplayName } from '../../provider-availability.js';

/**
 * The project's coding tool: the one provider new sessions in this project run
 * on (`resolveCliProvider`: project default → global default → claude), and the
 * tool the project's default persona must match.
 */
export function getProjectTool(projectId: string): ProviderId {
  const project = appState.projects.find((p) => p.id === projectId);
  return resolveCliProvider(appState.preferences, undefined, project);
}

export function getProjectToolName(projectId: string): string {
  return getProviderDisplayName(getProjectTool(projectId));
}

/** History rows of the project's tool only (legacy rows without a provider are Claude's). */
export function isToolRow(archived: ArchivedSession, tool: ProviderId): boolean {
  return (archived.providerId || 'claude') === tool;
}
