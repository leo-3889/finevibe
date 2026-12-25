import type {
  BoardTask, CostInfo, ContextWindowInfo, ArchivedSession, ProviderId, LeadReviewNote,
} from '../../../shared/types.js';
import { appState } from '../../state.js';
import { getColumnByBehavior, updateTask, moveTask, deleteTask, getTagColor } from '../../board-state.js';
import { getStatus, STATUS_GLYPH, type SessionStatus } from '../../session-activity.js';
import { getCost, formatTokens, formatUsd } from '../../session-cost.js';
import { getContext, getContextSeverity } from '../../session-context.js';
import { hasMultipleAvailableProviders } from '../../provider-availability.js';
import { showTaskModal } from './board-task-modal.js';
import { showContextMenu } from './board-context-menu.js';
import { showConfirmModal } from '../modal.js';
import { setPendingPrompt } from '../terminal-pane.js';
import { sessionIdentityKey } from '../session-search-palette.js';
import { t } from '../../i18n.js';

export function statusLabel(status: SessionStatus): string {
  switch (status) {
    case 'working': return t('board.status.working');
    case 'waiting': return t('board.status.waiting');
    case 'ready': return t('board.status.ready');
    case 'completed': return t('board.status.done');
    case 'input': return t('board.status.input');
    case 'stopped': return t('board.status.stopped');
  }
}

export function createCardElement(task: BoardTask, projectId?: string): HTMLElement {
  const el = document.createElement('div');
  el.className = 'board-card';
  // Announces the card and its title (audit a11y pass), and claims keyboard
  // activation (audit row 15): focusable, Enter/Space open the same edit
  // modal as a body click; the focus ring lives in kanban.css.
  el.setAttribute('role', 'button');
  el.setAttribute('aria-label', task.title);
  el.setAttribute('tabindex', '0');
  el.dataset.taskId = task.id;
  el.draggable = true;

  // Top row: title + action button
  const topRow = document.createElement('div');
  topRow.className = 'board-card-top';

  if (hasMultipleAvailableProviders()) {
    const providerId = resolveTaskProviderId(task, projectId);
    const icon = document.createElement('img');
    icon.className = 'tab-provider-icon';
    icon.src = `assets/providers/${providerId}.png`;
    icon.alt = providerId;
    icon.onerror = () => { icon.style.display = 'none'; };
    topRow.appendChild(icon);
  }

  const titleEl = document.createElement('div');
  titleEl.className = 'board-card-title';
  titleEl.textContent = task.title || truncate(task.prompt, 60) || t('board.card.untitledFallback');

  const runBtn = document.createElement('button');
  runBtn.className = 'card-run-btn';
  const hasActiveSession = !!task.sessionId;
  const canResume = !hasActiveSession && !!task.cliSessionId;
  let cardActionTooltip = t('board.card.runTooltip');
  let cardActionGlyph = '\u25B6';
  if (hasActiveSession) {
    cardActionTooltip = t('board.card.focusSessionTooltip');
    cardActionGlyph = '>>>';
  } else if (canResume) {
    cardActionTooltip = t('board.card.resumeTooltip');
    cardActionGlyph = '\u21BB';
  }
  runBtn.title = cardActionTooltip;
  runBtn.textContent = cardActionGlyph;
  runBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    runTask(task, projectId);
  });

  topRow.appendChild(titleEl);
  topRow.appendChild(runBtn);
  el.appendChild(topRow);

  // Tags row (if any)
  if (task.tags && task.tags.length > 0) {
    const tagsEl = document.createElement('div');
    tagsEl.className = 'board-card-tags';
    const maxVisible = 3;
    const visibleTags = task.tags.slice(0, maxVisible);
    for (const tagName of visibleTags) {
      const pill = document.createElement('span');
      pill.className = 'tag-pill tag-pill-sm';
      pill.dataset.color = getTagColor(tagName, projectId);
      pill.textContent = tagName;
      tagsEl.appendChild(pill);
    }
    if (task.tags.length > maxVisible) {
      const more = document.createElement('span');
      more.className = 'tag-pill-overflow';
      more.textContent = `+${task.tags.length - maxVisible}`;
      tagsEl.appendChild(more);
    }
    el.appendChild(tagsEl);
  }

  // Assignee badge (task assigned to a team member); silently skipped when the
  // member no longer exists (dangling id).
  const assignee = task.assigneeId ? appState.getTeamMemberById(task.assigneeId) : undefined;
  if (assignee) {
    const assigneeEl = document.createElement('div');
    assigneeEl.className = 'board-card-assignee';
    assigneeEl.textContent = assignee.name;
    if (assignee.role) assigneeEl.title = assignee.role;
    el.appendChild(assigneeEl);
  }

  if (task.sessionId) {
    const status = getStatus(task.sessionId);
    if (status) {
      const bottomRow = document.createElement('div');
      bottomRow.className = 'board-card-bottom';

      const statusEl = document.createElement('span');
      statusEl.className = 'board-card-status-inline';
      const dot = document.createElement('span');
      dot.className = `card-status-dot ${status}`;
      dot.textContent = STATUS_GLYPH[status];
      dot.dataset.sessionId = task.sessionId;
      statusEl.appendChild(dot);
      statusEl.appendChild(document.createTextNode(statusLabel(status)));
      bottomRow.appendChild(statusEl);
      el.appendChild(bottomRow);
    }
  }

  const metricsRow = buildMetricsRow(task, projectId);
  if (metricsRow) el.appendChild(metricsRow);

  // Lead-review verdict (team-lead-persona-plan M2/I2). Compact one-liner; the
  // full summary rides the tooltip. Absent note = nothing rendered.
  if (task.leadReview) el.appendChild(buildLeadReviewRow(task.leadReview));

  // Click card body -> edit modal
  el.addEventListener('click', (e) => {
    if ((e.target as HTMLElement).closest('button')) return;
    showTaskModal('edit', task, undefined, undefined, projectId);
  });

  // Enter/Space on the focused card -> same action as a body click
  el.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    // The run button is focusable itself and handles its own keys.
    if ((e.target as HTMLElement).closest('button')) return;
    e.preventDefault(); // Space would scroll the board
    showTaskModal('edit', task, undefined, undefined, projectId);
  });

  // Right-click -> context menu
  el.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    showContextMenu(e.clientX, e.clientY, [
      { label: t('contextMenu.card.edit'), action: () => showTaskModal('edit', task, undefined, undefined, projectId) },
      { label: t('contextMenu.card.delete'), danger: true, action: () => confirmDeleteTask(task, projectId) },
    ]);
  });

  return el;
}

function confirmDeleteTask(task: BoardTask, projectId?: string): void {
  const label = task.title || task.prompt.slice(0, 40) || t('board.card.fallbackLabel');
  showConfirmModal(
    t('board.deleteTaskTitle'),
    t('board.deleteTaskMessage', { label }),
    () => deleteTask(task.id, projectId),
  );
}


export async function runTask(task: BoardTask, projectId?: string): Promise<void> {
  // OPEN-208: resolve the card's own project so a run triggered from a
  // background pane does not mutate the active project's board.
  const project = projectId ? appState.projects.find(p => p.id === projectId) : appState.activeProject;
  if (!project) return;

  // If task has active session, just focus it
  if (task.sessionId) {
    focusTaskSession(task, projectId);
    return;
  }

  let resumed = false;

  // Try to resume from cliSessionId. The bare CLI id is not unique (the same
  // id can exist under two providers/profiles), so match on the composite
  // identity the search palette uses (OPEN-86). The provider half goes
  // through resolveTaskProviderId, the SAME resolver the spawn fallback uses,
  // so a providerless card in a codex-default project keys 'codex' both when
  // it spawns and when it later resumes its own row.
  if (task.cliSessionId) {
    const identity = sessionIdentityKey(resolveTaskProviderId(task, projectId), task.profileId, task.cliSessionId);
    const sameIdentity = (p: string | undefined, prof: string | undefined, cli: string | null | undefined) =>
      !!cli && sessionIdentityKey(p, prof, cli) === identity;
    const existingSession = project.sessions.find(s => sameIdentity(s.providerId, s.profileId, s.cliSessionId));
    if (existingSession) {
      appState.setActiveSession(project.id, existingSession.id);
      updateTask(task.id, { sessionId: existingSession.id, leadReview: undefined }, projectId);
      resumed = true;
    } else {
      const archived = project.sessionHistory?.find(a => sameIdentity(a.providerId, a.profileId, a.cliSessionId));
      if (archived) {
        const session = await appState.resumeFromHistorySafe(project.id, archived.id);
        if (session) {
          updateTask(task.id, { sessionId: session.id, leadReview: undefined }, projectId);
          resumed = true;
        }
      }
    }
  }

  // Fallback: spawn a fresh session
  if (!resumed) {
    if (!task.prompt.trim()) {
      showTaskModal('edit', task, undefined, undefined, projectId);
      return;
    }
    const sessionName = task.title || task.prompt.slice(0, 40);
    // An assigned task runs as a team-chat session for that member (persona +
    // pinned profile) and keeps its assignee. Unassigned tasks run as the
    // project's default persona when one is set (plan-mode runs go through
    // addPlanSession, which applies the default persona with plan args). If no
    // team-capable provider is installed, startTeamChat returns undefined and
    // the `||` falls back to a plain session so the task still runs.
    const assignee = task.assigneeId
      ? appState.getTeamMemberById(task.assigneeId)
      : undefined;
    const defaultMember = task.assigneeId
      ? undefined
      : appState.getProjectDefaultPersonaMember(project.id);
    const session =
      (assignee && appState.startTeamChat(project.id, assignee, task.providerId)) ||
      (task.planMode
        ? appState.addPlanSession(project.id, sessionName, true, task.providerId, task.profileId)
        : ((defaultMember && appState.startTeamChat(project.id, defaultMember, task.providerId)) ||
          appState.addSession(project.id, sessionName, undefined, task.providerId, task.profileId)));
    if (session) {
      // A fresh run is a fresh verdict: drop the previous run's note (the key
      // serializes away — zero-delta holds for the unreviewed card).
      updateTask(task.id, { sessionId: session.id, leadReview: undefined }, projectId);
      const activeCol = getColumnByBehavior('active', projectId);
      if (activeCol && task.columnId !== activeCol.id) {
        moveTask(task.id, activeCol.id, 0, projectId);
      }
      // Set prompt on the terminal instance — it will be passed as a
      // CLI startup argument when spawnTerminal runs (via requestAnimationFrame)
      if (task.prompt.trim()) {
        setPendingPrompt(session.id, task.prompt);
      }
    }
  }
}

function focusTaskSession(task: BoardTask, projectId?: string): void {
  const project = projectId ? appState.projects.find(p => p.id === projectId) : appState.activeProject;
  if (!project || !task.sessionId) return;
  appState.setActiveSession(project.id, task.sessionId);
}

function truncate(str: string, len: number): string {
  if (!str) return '';
  const firstLine = str.split('\n')[0];
  return firstLine.length > len ? `${firstLine.slice(0, len)}...` : firstLine;
}

function resolveTaskProviderId(task: BoardTask, projectId?: string): ProviderId {
  const project = projectId ? appState.projects.find(p => p.id === projectId) : appState.activeProject;
  if (task.sessionId && project) {
    const session = project.sessions.find(s => s.id === task.sessionId);
    if (session?.providerId) return session.providerId;
  }
  return task.providerId ?? project?.defaultProvider ?? appState.preferences.defaultProvider ?? 'claude';
}

function getArchivedCost(task: BoardTask, projectId?: string): ArchivedSession['cost'] | null {
  if (!task.cliSessionId) return null;
  const project = projectId ? appState.projects.find(p => p.id === projectId) : appState.activeProject;
  const identity = sessionIdentityKey(resolveTaskProviderId(task, projectId), task.profileId, task.cliSessionId);
  return project?.sessionHistory?.find(
    (a) => !!a.cliSessionId && sessionIdentityKey(a.providerId, a.profileId, a.cliSessionId) === identity,
  )?.cost ?? null;
}

function buildLeadReviewRow(note: LeadReviewNote): HTMLElement {
  const row = document.createElement('div');
  row.className = `board-card-review ${note.verdict}`;
  const glyph = document.createElement('span');
  glyph.className = 'board-card-review-glyph';
  glyph.textContent = note.verdict === 'approved' ? '\u2713' : '!';
  row.appendChild(glyph);
  const label = document.createElement('span');
  label.className = 'board-card-review-label';
  label.textContent = note.verdict === 'approved'
    ? t('board.card.reviewApproved')
    : t('board.card.reviewFlagged');
  row.appendChild(label);
  if (note.summary) {
    row.title = t('board.card.reviewTooltip', {
      when: new Date(note.createdAt).toLocaleString(),
      summary: note.summary,
    });
  }
  return row;
}

function buildMetricsRow(task: BoardTask, projectId?: string): HTMLElement | null {
  if (appState.preferences.boardCardMetrics === false) return null;
  if (!task.sessionId && !task.cliSessionId) return null;

  const cost = task.sessionId ? getCost(task.sessionId) : null;
  const ctx = task.sessionId ? getContext(task.sessionId) : null;
  const archivedCost = cost ? null : getArchivedCost(task, projectId);

  const row = document.createElement('div');
  row.className = 'board-card-metrics';
  if (task.sessionId) row.dataset.sessionId = task.sessionId;
  if (task.cliSessionId) row.dataset.cliSessionId = task.cliSessionId;

  updateMetricsRow(row, cost, ctx, archivedCost);
  return row;
}

/**
 * Patch a live card's status glyph + label in place under `root`.
 * @returns true when `root` holds that session's card (callers scanning
 * several roots stop at the first hit: a session's card lives in one root).
 */
export function patchCardStatus(root: ParentNode, sessionId: string, status: SessionStatus): boolean {
  const dot = root.querySelector(`.card-status-dot[data-session-id="${sessionId}"]`) as HTMLElement | null;
  if (!dot) return false;
  dot.className = `card-status-dot ${status}`;
  dot.textContent = STATUS_GLYPH[status];
  const labelNode = dot.parentElement?.lastChild;
  if (labelNode && labelNode.nodeType === Node.TEXT_NODE) {
    labelNode.textContent = statusLabel(status);
  }
  return true;
}

/** Patch a live card's cost/context row in place under `root`; same return contract as {@link patchCardStatus}. */
export function patchCardMetrics(root: ParentNode, sessionId: string): boolean {
  const row = root.querySelector(`.board-card-metrics[data-session-id="${sessionId}"]`) as HTMLElement | null;
  if (!row) return false;
  updateMetricsRow(row, getCost(sessionId), getContext(sessionId));
  return true;
}

export function updateMetricsRow(
  row: HTMLElement,
  cost: CostInfo | null,
  ctx: ContextWindowInfo | null,
  archivedCost: ArchivedSession['cost'] | null = null,
): void {
  row.innerHTML = '';

  const usd = cost?.totalCostUsd ?? archivedCost?.totalCostUsd ?? null;
  const inputTokens = cost?.totalInputTokens ?? archivedCost?.totalInputTokens ?? 0;
  const outputTokens = cost?.totalOutputTokens ?? archivedCost?.totalOutputTokens ?? 0;
  const totalTokens = inputTokens + outputTokens;

  if (usd !== null) {
    const costEl = document.createElement('span');
    costEl.className = 'card-cost';
    costEl.textContent = formatUsd(usd);
    if (cost) {
      const dur = (cost.totalDurationMs / 1000).toFixed(1);
      const apiDur = (cost.totalApiDurationMs / 1000).toFixed(1);
      const modelPrefix = cost.model ? `${cost.model} · ` : '';
      costEl.title = `${modelPrefix}${t('board.card.costTooltip', { read: formatTokens(cost.cacheReadTokens), create: formatTokens(cost.cacheCreationTokens), dur, apiDur })}`;
    } else if (archivedCost) {
      const dur = (archivedCost.totalDurationMs / 1000).toFixed(1);
      costEl.title = t('board.card.costTooltipArchived', { dur });
    }
    row.appendChild(costEl);
  }

  if (totalTokens > 0) {
    const tokensEl = document.createElement('span');
    tokensEl.className = 'card-tokens';
    tokensEl.textContent = formatTokens(totalTokens);
    tokensEl.title = t('board.card.tokenTooltip', { input: formatTokens(inputTokens), output: formatTokens(outputTokens) });
    row.appendChild(tokensEl);
  }

  if (ctx) {
    const pct = Math.min(Math.round(ctx.usedPercentage), 100);
    const ctxEl = document.createElement('span');
    const severity = getContextSeverity(pct);
    ctxEl.className = severity ? `card-ctx ${severity}` : 'card-ctx';
    ctxEl.textContent = `${pct}%`;
    ctxEl.title = t('board.card.contextTooltip', { total: ctx.totalTokens.toLocaleString(), window: ctx.contextWindowSize.toLocaleString() });
    row.appendChild(ctxEl);
  }
}
