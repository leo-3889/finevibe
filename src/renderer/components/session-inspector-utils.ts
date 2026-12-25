import { appState, type SessionRecord } from '../state.js';
import { getProviderCapabilities, getProviderDisplayName } from '../provider-availability.js';
import type { ProviderId, CliProviderCapabilities, InspectorEvent } from '../../shared/types.js';
import { getTerminalInstance } from './terminal-pane.js';
import { inspectorState } from './session-inspector-state-ui.js';
import { isCliSession } from '../session-utils.js';
import { escapeHtml } from './escape-html.js';
import { hasKey, t } from '../i18n.js';

// Re-exported for the existing importers of this module (row 24 dedupe: the
// body moved to escape-html.ts, the documented PA-34 home).
export { escapeHtml };

export function resetUIState(): void {
  inspectorState.expandedRows.clear();
  inspectorState.autoExpandedAgentGroups.clear();
  inspectorState.autoScroll = true;
}

export function canInspectSession(session: Pick<SessionRecord, 'type' | 'providerId'>): boolean {
  if (!isCliSession(session)) return false;
  return getProviderCapabilities(session.providerId || 'claude')?.hookStatus !== false;
}

export function getInspectedProviderId(): ProviderId {
  const session = appState.activeProject?.sessions.find(s => s.id === inspectorState.inspectedSessionId);
  return session?.providerId || 'claude';
}

/** Show an "unsupported" message and return true if the capability is explicitly false. */
export function renderUnsupportedGuard(
  container: HTMLElement,
  capability: keyof CliProviderCapabilities,
  label: string,
): boolean {
  const providerId = getInspectedProviderId();
  const caps = getProviderCapabilities(providerId);
  if (caps?.[capability] === false) {
    const name = getProviderDisplayName(providerId);
    // Built with DOM nodes (row 25/31 review): an empty-state message is plain
    // text, so textContent removes the HTML sink - and the escaping question -
    // completely.
    const empty = document.createElement('div');
    empty.className = 'inspector-empty';
    empty.textContent = t('sessionInspector.unsupportedFor', { label, name });
    container.replaceChildren(empty);
    return true;
  }
  return false;
}

export type InspectorEmptyKind = 'events' | 'toolCalls' | 'contextData';

export function emptyMessage(kind: InspectorEmptyKind): string {
  const fallback = kind === 'events' ? t('sessionInspector.noEventsYet')
    : kind === 'toolCalls' ? t('sessionInspector.noToolCallsYet')
    : t('sessionInspector.noContextDataYet');
  if (!inspectorState.inspectedSessionId) return fallback;
  const instance = getTerminalInstance(inspectorState.inspectedSessionId);
  if (!instance?.wasResumed) return fallback;
  const label = kind === 'toolCalls' ? t('sessionInspector.resumedTools')
    : kind === 'contextData' ? t('sessionInspector.resumedContext')
    : t('sessionInspector.resumedHistory');
  return t('sessionInspector.sessionResumedNotAvailable', { label });
}

export function createToolInputEl(toolInput: unknown): HTMLPreElement {
  const el = document.createElement('pre');
  el.className = 'inspector-tool-input';
  el.addEventListener('click', (e) => e.stopPropagation());
  const text = JSON.stringify(toolInput, null, 2);
  if (text.length > 2000) {
    // C5R-09: a slice mid astral-plane pair renders as U+FFFD; drop the
    // dangling high surrogate, the intent chunkByUtf8Bytes documents.
    const head = text.slice(0, 2000);
    const cut = /[\uD800-\uDBFF]$/.test(head) ? head.slice(0, -1) : head;
    el.textContent = `${cut}\n...`;
  } else {
    el.textContent = text;
  }
  return el;
}

interface McpToolInfo {
  rawToolName: string;
  server: string;
  tool: string;
  displayLabel: string;
}

export function parseMcpToolName(toolName?: string): McpToolInfo | null {
  if (!toolName?.startsWith('mcp__')) return null;
  const parts = toolName.split('__');
  if (parts.length < 3) return null;

  const server = parts[1]?.trim();
  const tool = parts.slice(2).join('__').trim();
  if (!server || !tool) return null;

  return {
    rawToolName: toolName,
    server,
    tool,
    displayLabel: `${server} / ${tool}`,
  };
}

export function isMcpToolEvent(ev: Pick<InspectorEvent, 'type' | 'tool_name'>): boolean {
  if (!parseMcpToolName(ev.tool_name)) return false;
  return ev.type === 'pre_tool_use'
    || ev.type === 'tool_use'
    || ev.type === 'tool_failure'
    || ev.type === 'permission_request'
    || ev.type === 'permission_denied';
}

export function createToolDetailEl(toolInput: unknown, rawToolName?: string): HTMLDivElement {
  const el = document.createElement('div');
  el.className = 'inspector-tool-detail';
  el.addEventListener('click', (e) => e.stopPropagation());

  if (rawToolName) {
    const row = document.createElement('div');
    row.className = 'inspector-tool-detail-row';

    const labelEl = document.createElement('span');
    labelEl.className = 'inspector-tool-detail-label';
    labelEl.textContent = t('sessionInspector.rawTool');

    const valueEl = document.createElement('span');
    valueEl.className = 'inspector-tool-detail-value';
    valueEl.textContent = rawToolName;

    row.appendChild(labelEl);
    row.appendChild(valueEl);
    el.appendChild(row);
  }

  el.appendChild(createToolInputEl(toolInput));
  return el;
}

export function makeExpandable(row: HTMLElement, key: string, selector: string, create: () => HTMLElement): void {
  row.classList.add('inspector-expandable');
  if (inspectorState.expandedRows.has(key)) {
    row.appendChild(create());
  }
  row.addEventListener('click', () => {
    const existing = row.querySelector(selector);
    if (existing) {
      existing.remove();
      inspectorState.expandedRows.delete(key);
      return;
    }
    inspectorState.expandedRows.add(key);
    row.appendChild(create());
  });
}

export function agentLabel(ev: InspectorEvent): string {
  return ev.agent_type || ev.agent_id || t('sessionInspector.subagent');
}

export function isAgentEvent(ev: InspectorEvent): boolean {
  return ev.type === 'subagent_start' || ev.type === 'subagent_stop' || ev.type === 'teammate_idle';
}

export function findAgentDuration(events: InspectorEvent[], stopIndex: number): number | null {
  const stopEv = events[stopIndex];
  if (stopEv.type !== 'subagent_stop' || !stopEv.agent_id) return null;
  for (let j = stopIndex - 1; j >= 0; j--) {
    if (events[j].type === 'subagent_start' && events[j].agent_id === stopEv.agent_id) {
      return stopEv.timestamp - events[j].timestamp;
    }
  }
  return null;
}

export function createAgentDetailEl(ev: InspectorEvent, duration: number | null): HTMLDivElement {
  const el = document.createElement('div');
  el.className = 'inspector-agent-detail';
  el.addEventListener('click', (e) => e.stopPropagation());

  const entries: [string, string][] = [];
  if (ev.agent_type) entries.push([t('sessionInspector.agentDetailType'), ev.agent_type]);
  if (ev.agent_id) entries.push([t('sessionInspector.agentDetailId'), ev.agent_id]);

  if (ev.type === 'subagent_stop') {
    if (duration !== null) entries.push([t('sessionInspector.agentDetailDuration'), formatDuration(duration)]);
    if (ev.agent_transcript_path) entries.push([t('sessionInspector.agentDetailTranscript'), ev.agent_transcript_path]);
    if (ev.last_assistant_message) {
      const msg = ev.last_assistant_message.length > 500
        ? ev.last_assistant_message.slice(0, 500) + '...'
        : ev.last_assistant_message;
      entries.push([t('sessionInspector.agentDetailResult'), msg]);
    }
  }

  if (entries.length === 0) {
    el.textContent = t('sessionInspector.noAdditionalDetails');
    return el;
  }

  for (const [label, value] of entries) {
    const row = document.createElement('div');
    row.className = 'inspector-agent-detail-row';
    const labelEl = document.createElement('span');
    labelEl.className = 'inspector-agent-detail-label';
    labelEl.textContent = label;
    const valueEl = document.createElement('span');
    valueEl.className = 'inspector-agent-detail-value';
    valueEl.textContent = value;
    row.appendChild(labelEl);
    row.appendChild(valueEl);
    el.appendChild(row);
  }

  return el;
}

export function formatRelativeTime(ms: number): string {
  const totalSec = Math.floor(ms / 1000);
  const hr = Math.floor(totalSec / 3600);
  const min = Math.floor((totalSec % 3600) / 60);
  const sec = totalSec % 60;
  const mm = String(min).padStart(2, '0');
  const ss = String(sec).padStart(2, '0');
  return hr > 0 ? `${hr}:${mm}:${ss}` : `${String(min).padStart(2, '0')}:${ss}`;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  return `${(ms / 60000).toFixed(1)}m`;
}

export function formatTokenCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(0)}K`;
  return String(n);
}

export function badgeClass(type: string): string {
  switch (type) {
    case 'user_prompt': return 'prompt';
    case 'tool_use': case 'pre_tool_use': return 'tool';
    case 'tool_failure': case 'stop_failure': return 'failure';
    case 'stop': return 'stop';
    case 'session_start': return 'start';
    case 'permission_request': case 'permission_denied': case 'elicitation': case 'elicitation_result': return 'input';
    case 'subagent_start': case 'subagent_stop': case 'teammate_idle': return 'agent';
    case 'session_end': case 'pre_compact': case 'post_compact': case 'instructions_loaded': return 'lifecycle';
    case 'task_created': case 'task_completed': return 'task';
    case 'cwd_changed': case 'file_changed': case 'config_change': case 'worktree_remove': case 'status_update': return 'system';
    case 'notification': return 'notify';
    default: return 'default';
  }
}

export function badgeLabel(type: string): string {
  // OPEN-152: labels live in the locale files under `badgeLabels`, keyed by the
  // exact event type. Unknown types fall through to the raw type (OPEN-123).
  const key = `sessionInspector.badgeLabels.${type}`;
  return hasKey(key) ? t(key) : type;
}
