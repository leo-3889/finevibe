import { onAlert, dismissInsight } from '../session-insights.js';
import { appState } from '../state.js';
import type { InsightResult } from '../insights/types.js';
import { showAlertBanner, removeAlertBanner } from './alert-banner.js';
import { setPendingPrompt } from './terminal-pane.js';

export function initInsightAlert(): void {
  onAlert((projectId, results) => {
    const result = results[0];
    if (!result) return;
    requestAnimationFrame(() => {
      // OPEN-68: the banner renders over the ACTIVE session's pane, so an
      // alert for a project the user has switched away from would sit on an
      // unrelated session. Show it only while its own project is in front.
      if (appState.activeProject?.id !== projectId) return;
      showInsightBanner(projectId, result);
    });
  });
}

function handleInsightAction(projectId: string, result: InsightResult): void {
  if (!result.action) return;

  // OPEN-68: act on the project that raised the alert, never on whichever
  // project happens to be active when the button is clicked.
  const project = appState.projects.find((p) => p.id === projectId);
  if (!project) return;

  const session = appState.addPlanSession(project.id, 'Fix Pre-Context');
  if (!session) return;

  removeAlertBanner();

  setPendingPrompt(session.id, result.action.prompt);
}

function showInsightBanner(projectId: string, result: InsightResult): void {
  showAlertBanner({
    icon: '\u26A0',
    message: result.description,
    cta: result.action ? {
      label: result.action.label,
      onClick: () => handleInsightAction(projectId, result),
    } : undefined,
    onDismiss: () => dismissInsight(projectId, result.id),
  });
}
