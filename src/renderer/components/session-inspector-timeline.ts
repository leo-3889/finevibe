import { getEvents, getCostDeltas } from '../session-inspector-state.js';
import { t } from '../i18n.js';
import type { InspectorEvent } from '../../shared/types.js';
import { inspectorState } from './session-inspector-state-ui.js';
import {
  emptyMessage,
  formatRelativeTime,
  formatDuration,
  badgeClass,
  badgeLabel,
  agentLabel,
  isAgentEvent,
  findAgentDuration,
  makeExpandable,
  createToolDetailEl,
  createAgentDetailEl,
  parseMcpToolName,
  isMcpToolEvent,
} from './session-inspector-utils.js';

interface AgentSpan {
  agentId: string;
  startIdx: number;
  stopIdx: number;          // events.length if still running
  isRunning: boolean;
  parentAgentId: string | null;
  childEventIndices: number[]; // sorted event indices belonging to this agent
}

interface AgentModel {
  spans: Map<string, AgentSpan>;       // agentId → span
  eventOwner: Map<number, string>;     // event index → owning agentId
  stopIndices: Set<number>;            // all stop event indices (to skip in rendering)
  startToAgent: Map<number, string>;   // startIdx → agentId (for render dispatch)
}

/**
 * Build an agent model that pairs agent lifecycles by `agent_id` and assigns
 * child events based on each event's own `agent_id`.
 */
export function buildAgentModel(events: InspectorEvent[], startIdx: number): AgentModel {
  const spans = new Map<string, AgentSpan>();
  const startToAgent = new Map<number, string>();
  const openAgents = new Map<string, AgentSpan>();

  for (let i = startIdx; i < events.length; i++) {
    const ev = events[i];

    if (ev.type === 'subagent_start' && ev.agent_id) {
      const span: AgentSpan = {
        agentId: ev.agent_id,
        startIdx: i,
        stopIdx: events.length,
        isRunning: true,
        parentAgentId: null,
        childEventIndices: [],
      };
      spans.set(ev.agent_id, span);
      startToAgent.set(i, ev.agent_id);
      openAgents.set(ev.agent_id, span);
    } else if (ev.type === 'subagent_stop' && ev.agent_id) {
      const span = openAgents.get(ev.agent_id);
      if (span) {
        span.stopIdx = i;
        span.isRunning = false;
        openAgents.delete(ev.agent_id);
      }
    } else if (ev.agent_id) {
      const owner = spans.get(ev.agent_id);
      if (owner) {
        owner.childEventIndices.push(i);
      }
    }
  }

  for (const span of spans.values()) {
    span.childEventIndices.sort((a, b) => a - b);
  }

  const stopIndices = new Set<number>();
  const eventOwner = new Map<number, string>();
  for (const span of spans.values()) {
    if (!span.isRunning) stopIndices.add(span.stopIdx);
    for (const idx of span.childEventIndices) {
      eventOwner.set(idx, span.agentId);
    }
  }

  return { spans, eventOwner, stopIndices, startToAgent };
}


interface AgentGroupRender {
  group: HTMLElement;
  badge: HTMLElement;
  desc: HTMLElement;
  span: AgentSpan;
  /** Re-derives badge/running-class/description from the live span. */
  refresh: () => void;
}

type TopEntry = { kind: 'row'; idx: number; el: HTMLElement } | { kind: 'group'; agentId: string };

interface TimelineRenderState {
  container: HTMLElement;
  list: HTMLElement;
  sessionId: string;
  events: InspectorEvent[];
  /** events.length at the last render/append. */
  renderedCount: number;
  startIdx: number;
  /**
   * CI-03: the window head's object identity — detects the 2000-event cap's
   * in-place shift. A timestamp is not an identity: the cap rotates on any
   * millisecond, so a same-ms boundary event passed the old equality check
   * and the append silently reported success onto rows whose indices had all
   * moved — a frozen timeline.
   */
  firstWindowEvent: InspectorEvent | undefined;
  banner: HTMLElement | null;
  top: TopEntry[];
  groups: Map<string, AgentGroupRender>;
  tailRow: { idx: number; el: HTMLElement } | null;
}

let renderState: TimelineRenderState | null = null;

/**
 * The panel is removed from the DOM and dropped by `closeInspector()`, but this
 * module keeps the render state: the detached container, its list, up to 500
 * rows and the closures over the session's events stayed reachable forever, and
 * the auto-scroll frames scheduled by the last render still ran against that
 * detached tree. The inspector's close path calls this.
 */
export function disposeTimelineRenderState(): void {
  renderState = null;
}

interface TimelineCtx {
  events: InspectorEvent[];
  sessionStart: number;
  sessionId: string;
  deltaMap: Map<number, number>;
  model: AgentModel;
  renderedIndices: Set<number>;
  list: HTMLElement;
  st: TimelineRenderState;
}

function buildTimelineRenderers(ctx: TimelineCtx) {
  const { events, sessionStart, deltaMap, model, renderedIndices, list, st } = ctx;
  const { spans: agentSpans, stopIndices, startToAgent } = model;

  /** Render events from `from` to `to` (exclusive), appending to `parent`. */
  function renderEvents(from: number, to: number, parent: HTMLElement): void {
    for (let i = from; i < to; i++) {
      if (renderedIndices.has(i)) continue;
      const ev = events[i];
      if (ev.type === 'status_update') continue;
      if (stopIndices.has(i)) continue; // skip subagent_stop — merged into header

      const agentId = startToAgent.get(i);
      if (ev.type === 'subagent_start' && agentId) {
        const span = agentSpans.get(agentId);
        if (span) {
          renderAgentGroup(agentId, parent);
          continue;
        }
      }

      const row = renderEventRow(i, ev);
      parent.appendChild(row);
      if (parent === list) st.top.push({ kind: 'row', idx: i, el: row });
    }
  }

  /** Render a collapsible agent group: header row + nested children. */
  function renderAgentGroup(agentId: string, parent: HTMLElement): void {
    const span = agentSpans.get(agentId)!;
    const startEv = events[span.startIdx];
    const { isRunning } = span;

    // Mark all span indices as rendered
    renderedIndices.add(span.startIdx);
    if (!isRunning) renderedIndices.add(span.stopIdx);
    for (const idx of span.childEventIndices) renderedIndices.add(idx);

    const group = document.createElement('div');
    group.className = 'inspector-agent-group';
    if (isRunning) group.classList.add('inspector-agent-running');

    // Header row
    const row = document.createElement('div');
    row.className = 'inspector-timeline-row inspector-agent-header';

    const timeEl = document.createElement('span');
    timeEl.className = 'inspector-time';
    timeEl.textContent = formatRelativeTime(startEv.timestamp - sessionStart);

    const badge = document.createElement('span');
    badge.className = 'inspector-badge inspector-badge-agent';

    const toggleEl = document.createElement('span');
    toggleEl.className = 'inspector-agent-toggle';
    const groupKey = `agent-group:${agentId}`;
    const autoExpandKey = `${ctx.sessionId}:${groupKey}`;
    if (isRunning
      && !inspectorState.expandedRows.has(groupKey)
      && !inspectorState.autoExpandedAgentGroups.has(autoExpandKey)) {
      inspectorState.expandedRows.add(groupKey);
      inspectorState.autoExpandedAgentGroups.add(autoExpandKey);
    }
    toggleEl.textContent = inspectorState.expandedRows.has(groupKey) ? '\u25BC' : '\u25B6';

    const desc = document.createElement('span');
    desc.className = 'inspector-desc';

    // PA-14: one source for the header text so the append path can refresh a
    // running group's row (badge, running class, duration, child count) when
    // its span closes or gains children.
    const refresh = () => {
      const running = span.isRunning;
      badge.textContent = running ? t('sessionInspector.agentRunning') : t('sessionInspector.agent');
      if (running) group.classList.add('inspector-agent-running');
      else group.classList.remove('inspector-agent-running');
      const duration = running
        ? Date.now() - startEv.timestamp
        : events[span.stopIdx].timestamp - startEv.timestamp;
      const childCount = countChildEvents(span);
      const parts = [agentLabel(startEv), formatDuration(duration)];
      if (childCount > 0) parts.push(childCount === 1 ? t('sessionInspector.actionOne', { count: childCount }) : t('sessionInspector.actionOther', { count: childCount }));
      desc.textContent = parts.join(' \u00B7 ');
    };
    refresh();

    row.appendChild(timeEl);
    row.appendChild(badge);
    row.appendChild(toggleEl);
    row.appendChild(desc);

    group.appendChild(row);

    // Children: subagent_start as first, owned child events, subagent_stop as
    // last. Reads the LIVE span (PA-14): the toggle handler runs long after
    // build, and the append path grows `childEventIndices` in place.
    const renderChildren = () => {
      const children = document.createElement('div');
      children.className = 'inspector-agent-children';
      children.appendChild(renderEventRow(span.startIdx, events[span.startIdx]));
      for (const idx of span.childEventIndices) {
        children.appendChild(renderEventRow(idx, events[idx]));
      }
      if (!span.isRunning) children.appendChild(renderEventRow(span.stopIdx, events[span.stopIdx]));
      return children;
    };

    if (inspectorState.expandedRows.has(groupKey)) {
      group.appendChild(renderChildren());
    }

    row.addEventListener('click', () => {
      if (inspectorState.expandedRows.has(groupKey)) {
        inspectorState.expandedRows.delete(groupKey);
      } else {
        inspectorState.expandedRows.add(groupKey);
      }
      toggleEl.textContent = inspectorState.expandedRows.has(groupKey) ? '\u25BC' : '\u25B6';
      const existing = group.querySelector('.inspector-agent-children');
      if (existing) {
        existing.remove();
      } else {
        group.appendChild(renderChildren());
      }
    });

    parent.appendChild(group);
    st.groups.set(agentId, { group, badge, desc, span, refresh });
    if (parent === list) st.top.push({ kind: 'group', agentId });
  }

  function countChildEvents(span: AgentSpan): number {
    let count = 0;
    for (const idx of span.childEventIndices) {
      if (events[idx].type !== 'status_update') count++;
    }
    return count;
  }

  /** Render a single event row (non-agent-group). */
  function renderEventRow(i: number, ev: InspectorEvent): HTMLDivElement {
    const row = document.createElement('div');
    row.className = 'inspector-timeline-row';

    // Timestamp
    const timeEl = document.createElement('span');
    timeEl.className = 'inspector-time';
    timeEl.textContent = formatRelativeTime(ev.timestamp - sessionStart);

    // Type badge
    const badge = document.createElement('span');
    badge.className = `inspector-badge inspector-badge-${badgeClass(ev.type)}`;
    badge.textContent = badgeLabel(ev.type);

    const mcpTool = parseMcpToolName(ev.tool_name);
    const showMcpBadge = mcpTool && isMcpToolEvent(ev);
    const mcpBadge = showMcpBadge ? document.createElement('span') : null;
    if (mcpBadge) {
      mcpBadge.className = 'inspector-badge inspector-badge-mcp';
      mcpBadge.textContent = 'MCP';
    }

    // Description
    const desc = document.createElement('span');
    desc.className = 'inspector-desc';
    if (ev.tool_name) {
      desc.textContent = mcpTool?.displayLabel ?? ev.tool_name;
    } else if (ev.type === 'user_prompt') {
      desc.textContent = ev.prompt
        ? ev.prompt.replace(/\s+/g, ' ').slice(0, 120)
        : t('sessionInspector.promptSubmitted');
    } else if (ev.type === 'stop') {
      desc.textContent = t('sessionInspector.responseCompleted');
    } else if (ev.type === 'stop_failure') {
      desc.textContent = ev.error || ev.error_details || t('sessionInspector.responseStoppedWithError');
    } else if (ev.type === 'session_start') {
      desc.textContent = t('sessionInspector.sessionStarted');
    } else if (ev.type === 'session_end') {
      desc.textContent = ev.reason ? t('sessionInspector.sessionEndedReason', { reason: ev.reason }) : t('sessionInspector.sessionEnded');
    } else if (ev.type === 'permission_request') {
      desc.textContent = t('sessionInspector.waitingForPermission');
    } else if (ev.type === 'subagent_start') {
      // Unmatched start (agent still running) — render inline
      desc.textContent = t('sessionInspector.agentStarted', { name: agentLabel(ev) });
    } else if (ev.type === 'subagent_stop') {
      const duration = findAgentDuration(events, i);
      desc.textContent = duration
        ? t('sessionInspector.agentStoppedWithDuration', { name: agentLabel(ev), duration: formatDuration(duration) })
        : t('sessionInspector.agentStopped', { name: agentLabel(ev) });
    } else if (ev.type === 'notification') {
      desc.textContent = ev.title
        ? `${ev.title}: ${ev.message ?? ''}`.trim()
        : ev.message || ev.notification_type || t('sessionInspector.notification');
    } else if (ev.type === 'pre_compact') {
      desc.textContent = t('sessionInspector.compactionStarting');
    } else if (ev.type === 'post_compact') {
      desc.textContent = t('sessionInspector.compactionComplete');
    } else if (ev.type === 'task_created') {
      const label = ev.task_subject || ev.task_id;
      desc.textContent = label ? t('sessionInspector.taskCreated', { label }) : t('sessionInspector.taskCreatedPlain');
    } else if (ev.type === 'task_completed') {
      const label = ev.task_subject || ev.task_id;
      desc.textContent = label ? t('sessionInspector.taskCompleted', { label }) : t('sessionInspector.taskCompletedPlain');
    } else if (ev.type === 'worktree_remove') {
      desc.textContent = ev.worktree_path || t('sessionInspector.worktreeRemoved');
    } else if (ev.type === 'cwd_changed') {
      // `new_cwd`, not the common `cwd` field — that one is the directory the
      // hook ran in, i.e. the value *before* the change.
      desc.textContent = ev.new_cwd || t('sessionInspector.cwdChanged');
    } else if (ev.type === 'file_changed') {
      const p = ev.file_path;
      if (p && ev.event) desc.textContent = `${ev.event}: ${p}`;
      else desc.textContent = p || t('sessionInspector.fileChanged');
    } else if (ev.type === 'config_change') {
      desc.textContent = ev.file_path ? t('sessionInspector.configWithPath', { path: ev.file_path }) : t('sessionInspector.configChanged');
    } else if (ev.type === 'elicitation') {
      desc.textContent = ev.message || ev.mcp_server_name || t('sessionInspector.elicitationRequested');
    } else if (ev.type === 'elicitation_result') {
      desc.textContent = ev.action ? t('sessionInspector.elicitationAction', { action: ev.action }) : t('sessionInspector.elicitationAnswered');
    } else if (ev.type === 'instructions_loaded') {
      desc.textContent = ev.file_path || t('sessionInspector.instructionsLoaded');
    } else if (ev.type === 'teammate_idle') {
      // TeammateIdle carries no agent_id/agent_type, so agentLabel never resolves.
      desc.textContent = t('sessionInspector.teammateIdle', { name: ev.teammate_name || agentLabel(ev) });
    }

    // Duration. Prefer the tool's own reported execution time when the hook
    // supplied one — the delta to the next event also counts permission prompts
    // and PreToolUse hook time, which the tool didn't spend.
    const durationEl = document.createElement('span');
    durationEl.className = 'inspector-duration';
    if (typeof ev.duration_ms === 'number') {
      durationEl.textContent = formatDuration(ev.duration_ms);
    } else if (i < events.length - 1) {
      const durationMs = events[i + 1].timestamp - ev.timestamp;
      durationEl.textContent = formatDuration(durationMs);
    }

    // Cost delta
    const costEl = document.createElement('span');
    costEl.className = 'inspector-cost-delta';
    const delta = deltaMap.get(i);
    if (delta !== undefined && delta > 0) {
      costEl.textContent = `+$${delta.toFixed(4)}`;
    }

    row.appendChild(timeEl);
    row.appendChild(badge);
    if (mcpBadge) row.appendChild(mcpBadge);
    row.appendChild(desc);
    row.appendChild(durationEl);
    row.appendChild(costEl);

    // Expandable tool input. The key carries the ingestion seq (UI3-6 keeps
    // the timestamp + type in it so parallel tool calls in the same
    // millisecond stay distinct; C2R-02 replaces the array index with `seq`):
    // the 2000-event cap rotates the array in place, so an index-based key
    // silently re-points at a different event after every rotation — the
    // detail jumps rows, and the expansion is lost. `seq` survives the shift;
    // the index is only the fallback for events that never passed through
    // addEvents (the seq is stamped at ingestion).
    const rowKey = `${ev.seq ?? i}:${ev.timestamp}:${ev.type}`;
    if (ev.tool_input) {
      makeExpandable(row, `${rowKey}:${ev.tool_name || ''}`, '.inspector-tool-detail',
        () => createToolDetailEl(ev.tool_input!, mcpTool?.rawToolName));
    }

    // Expandable agent detail (for unmatched agent events only)
    if (isAgentEvent(ev)) {
      const duration = ev.type === 'subagent_stop' ? findAgentDuration(events, i) : null;
      makeExpandable(row, `${rowKey}:${ev.agent_id || ''}`, '.inspector-agent-detail',
        () => createAgentDetailEl(ev, duration));
    }

    if (ev.error) {
      const errorEl = document.createElement('div');
      errorEl.className = 'inspector-error-text';
      errorEl.textContent = ev.error.length > 200 ? `${ev.error.slice(0, 200)}...` : ev.error;
      row.appendChild(errorEl);
    }

    // PA-14: the last row of a render has no duration (no next event); the
    // append path fills it in once its successor arrives.
    st.tailRow = { idx: i, el: row };
    return row;
  }

  return { renderEvents, renderEventRow };
}

export function renderTimeline(container: HTMLElement): void {
  const events = getEvents(inspectorState.inspectedSessionId!);
  if (events.length === 0) {
    renderState = null;
    // pi-lens-ignore: no-inner-html — fully static markup, no interpolated data
    container.innerHTML = `<div class="inspector-empty">${emptyMessage('events')}</div>`;
    return;
  }

  const list = document.createElement('div');
  list.className = 'inspector-timeline';

  const sessionStart = events[0].timestamp;
  const sessionId = inspectorState.inspectedSessionId!;
  const costDeltas = getCostDeltas(inspectorState.inspectedSessionId!);
  const deltaMap = new Map(costDeltas.map(d => [d.index, d.delta]));

  // Show last 500 events
  const startIdx = Math.max(0, events.length - 500);
  let banner: HTMLElement | null = null;
  if (startIdx > 0) {
    banner = document.createElement('div');
    banner.className = 'inspector-load-more';
    banner.textContent = t('sessionInspector.earlierEventsNotShown', { count: startIdx });
    list.appendChild(banner);
  }

  const st: TimelineRenderState = {
    container,
    list,
    sessionId,
    events,
    renderedCount: events.length,
    startIdx,
    firstWindowEvent: events[startIdx],
    banner,
    top: [],
    groups: new Map(),
    tailRow: null,
  };

  const ctx: TimelineCtx = {
    events,
    sessionStart,
    sessionId,
    deltaMap,
    model: buildAgentModel(events, startIdx),
    renderedIndices: new Set<number>(),
    list,
    st,
  };
  const { renderEvents } = buildTimelineRenderers(ctx);
  renderEvents(startIdx, events.length, list);

  container.appendChild(list);
  renderState = st;

  if (inspectorState.autoScroll) {
    requestAnimationFrame(() => {
      // The panel can be closed between the schedule and the frame.
      if (!container.isConnected) return;
      inspectorState.programmaticScroll = true;
      container.scrollTop = container.scrollHeight;
      inspectorState.programmaticScroll = false;
    });
  }
}

/**
 * PA-14: streaming used to wipe the container and rebuild up to 500 rows
 * every 200 ms (~15k node creations/s on a busy session). This appends the
 * events that arrived since the last render, refreshes any agent group that
 * closed, and trims rows the 500-row window slid past. Returns false when the
 * state can't be reconciled (session/tab switch, the 2000-event cap shifted
 * the array in place, a group straddles the window edge) — the caller then
 * performs the full rebuild.
 */
export function appendTimelineEvents(container: HTMLElement): boolean {
  const st = renderState;
  const sessionId = inspectorState.inspectedSessionId;
  if (!st || !sessionId || st.container !== container || st.sessionId !== sessionId) return false;
  // renderActiveTab's innerHTML='' detached the list: this is a full-render path.
  if (st.list.parentElement !== container) return false;

  const events = getEvents(sessionId);
  if (events !== st.events) return false; // cleared/recreated (e.g. /clear)
  if (events.length < st.renderedCount) return false;
  // CI-03: the 2000-event cap shifts the array in place: every index moved,
  // no append can express it. Identity, not timestamp — same-ms boundary
  // events used to pass the timestamp check, so a rotated array "appended"
  // successfully onto rows whose indices had all moved.
  // C3R-02: the CI-15 prune loop lived here. C2R-02 made the expandable-row
  // keys seq-prefixed, so they identify their own event across the rotation —
  // deleting them on every rotation collapsed valid expansions.
  if (events[st.startIdx] !== st.firstWindowEvent) return false;

  const startIdx = Math.max(0, events.length - 500);
  if (startIdx > st.startIdx && !trimWindow(st, startIdx)) return false;
  if (events.length === st.renderedCount) return true; // nothing new

  const ctx: TimelineCtx = {
    events,
    sessionStart: events[0].timestamp,
    sessionId,
    deltaMap: new Map(getCostDeltas(sessionId).map(d => [d.index, d.delta])),
    model: buildAgentModel(events, st.startIdx),
    renderedIndices: new Set<number>(),
    list: st.list,
    st,
  };

  // Sync the live span objects the rendered groups' closures captured.
  for (const [agentId, g] of st.groups) {
    const fresh = ctx.model.spans.get(agentId);
    if (!fresh) return false; // group vanished from the model — rebuild
    Object.assign(g.span, fresh);
  }

  // Full render gives every row a duration from its successor; the old tail
  // row had none. Fill it before the append loop re-homes tailRow.
  const firstNew = st.renderedCount;
  if (st.tailRow && st.tailRow.idx === firstNew - 1) {
    const durEl = st.tailRow.el.querySelector<HTMLElement>('.inspector-duration');
    if (durEl && !durEl.textContent) {
      durEl.textContent = formatDuration(events[firstNew].timestamp - events[firstNew - 1].timestamp);
    }
  }

  const { renderEventRow } = buildTimelineRenderers(ctx);
  const { model } = ctx;
  // Stop events close their group; eventOwner omits them, so reverse-map via stopIdx.
  const stopToAgent = new Map<number, string>();
  for (const [agentId, span] of model.spans) {
    if (!span.isRunning) stopToAgent.set(span.stopIdx, agentId);
  }
  const firstNewIdx = firstNew;

  for (let i = firstNewIdx; i < events.length; i++) {
    const ev = events[i];
    if (ev.type === 'status_update') continue;

    const owner = model.eventOwner.get(i);
    const g = owner === undefined ? undefined : st.groups.get(owner);
    if (g) {
      // Owned by an already-rendered agent group: full render nests it inside.
      const children = g.group.querySelector<HTMLElement>('.inspector-agent-children');
      if (children) children.appendChild(renderEventRow(i, ev));
      // C5R-06: the header (running badge, duration, count) is rendered from
      // the span; without refresh() an expanded running group appended to
      // mid-stream kept showing stale header state.
      g.refresh();
      continue;
    }
    if (model.stopIndices.has(i)) {
      // Merged into the group header by full render; append refreshes the
      // header (badge, running class, duration, count) and nests the row.
      const stopAgent = stopToAgent.get(i);
      const stopGroup = stopAgent === undefined ? undefined : st.groups.get(stopAgent);
      if (stopGroup) {
        const children = stopGroup.group.querySelector<HTMLElement>('.inspector-agent-children');
        if (children) children.appendChild(renderEventRow(i, ev));
        stopGroup.refresh();
      }
      continue;
    }

    const agentId = model.startToAgent.get(i);
    if (ev.type === 'subagent_start' && agentId && model.spans.get(agentId)) {
      // New agent group: full render owns its header/children/expand logic.
      const parentGroup = st.top;
      const before = parentGroup.length;
      buildAgentGroupAppend(ctx, agentId);
      if (st.top.length <= before) return false;
      continue;
    }

    const row = renderEventRow(i, ev);
    st.list.appendChild(row);
    st.top.push({ kind: 'row', idx: i, el: row });
  }

  st.renderedCount = events.length;

  if (inspectorState.autoScroll) {
    requestAnimationFrame(() => {
      if (!st.container.isConnected) return;
      inspectorState.programmaticScroll = true;
      st.container.scrollTop = st.container.scrollHeight;
      inspectorState.programmaticScroll = false;
    });
  }
  return true;
}

/** Append a newly opened agent group at the end of the window. */
function buildAgentGroupAppend(ctx: TimelineCtx, agentId: string): void {
  const { renderEvents } = buildTimelineRenderers(ctx);
  // renderEvents(startIdx=the span start, span start + 1, list) dispatches
  // exactly the subagent_start → renderAgentGroup branch used by full render.
  const span = ctx.model.spans.get(agentId);
  if (!span) return;
  renderEvents(span.startIdx, span.startIdx + 1, ctx.list);
}

/**
 * Drop the top entries the 500-row window slid past. An agent group whose
 * span straddles the new window edge renders differently in a full rebuild
 * (its start event falls below the window), so that case bails to a rebuild.
 */
function trimWindow(st: TimelineRenderState, startIdx: number): boolean {
  // Introducing the banner mid-window means inserting at the head; one full
  // rebuild at the 500 boundary is cheaper than replicating DOM insertion here.
  if (startIdx > 0 && !st.banner) return false;
  while (st.top.length > 0) {
    const head = st.top[0];
    if (head.kind === 'row') {
      if (head.idx >= startIdx) break;
      head.el.remove();
      st.top.shift();
    } else {
      const g = st.groups.get(head.agentId);
      if (!g) return false;
      const span = g.span;
      const lastChild = span.childEventIndices.length > 0
        ? span.childEventIndices[span.childEventIndices.length - 1]
        : span.startIdx;
      const coveredMax = span.isRunning
        ? Math.max(st.renderedCount - 1, lastChild)
        : span.stopIdx;
      if (span.startIdx >= startIdx) break;
      if (coveredMax >= startIdx) return false;
      g.group.remove();
      st.groups.delete(head.agentId);
      st.top.shift();
    }
  }
  st.startIdx = startIdx;
  // S4-01: keep the window-head anchor in sync with the moved window — the
  // append bail check compares events[startIdx] against it, so a stale
  // render-time value made every post-trim append look like a cap shift: the
  // exact 500-row rebuild per 200 ms tick PA-14 was raised for. A degenerate
  // startIdx past the array keeps the previous object, which the identity
  // check rejects (undefined !== object) — the safe full rebuild.
  st.firstWindowEvent = st.events[startIdx] ?? st.firstWindowEvent;
  if (st.banner) st.banner.textContent = t('sessionInspector.earlierEventsNotShown', { count: startIdx });
  return true;
}
