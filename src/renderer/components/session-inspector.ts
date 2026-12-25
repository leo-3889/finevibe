import { appState } from '../state.js';
import {
  onChange as onInspectorChange,
  clearSession,
} from '../session-inspector-state.js';
import { fitAllVisible } from './terminal-pane.js';
import { inspectorState } from './session-inspector-state-ui.js';
import { renderTimeline, appendTimelineEvents, disposeTimelineRenderState } from './session-inspector-timeline.js';
import { renderCosts, renderTools, renderContext } from './session-inspector-views.js';
import { canInspectSession, resetUIState } from './session-inspector-utils.js';
import { getInspectorLeadReview } from '../lead-review.js';
import { t } from '../i18n.js';

// CI-16: the full-rebuild floor's retry timer, module-scoped so
// closeInspector() can reach it. A retry armed while the panel was open used
// to survive the close and fire renderActiveTab() against the torn-down
// panel, keeping the panel, its rows and the session's event array alive for
// its remaining window. Cleared in closeInspector, like
// inspectorState.updateTimer.
let fullRenderRetry: ReturnType<typeof setTimeout> | null = null;

export function isInspectorOpen(): boolean {
  return inspectorState.inspectorPanel !== null && inspectorState.inspectedSessionId !== null;
}

export function getInspectedSessionId(): string | null {
  return inspectorState.inspectedSessionId;
}

export function openInspector(sessionId: string): void {
  const session = appState.activeProject?.sessions.find(s => s.id === sessionId);
  if (!session || !canInspectSession(session)) return;

  if (inspectorState.inspectorPanel && inspectorState.inspectedSessionId === sessionId) {
    closeInspector();
    return;
  }

  if (inspectorState.inspectedSessionId !== sessionId) resetUIState();
  inspectorState.inspectedSessionId = sessionId;

  if (!inspectorState.inspectorPanel) {
    inspectorState.inspectorPanel = createPanel();
    const container = document.getElementById('terminal-container')!;
    container.appendChild(inspectorState.inspectorPanel);
    container.classList.add('inspector-open');
    // Dynamic import to avoid circular dependency (split-layout imports from session-inspector)
    import('./split-layout.js').then(m => m.renderLayout());
  }

  renderActiveTab();
}

export function closeInspector(): void {
  if (!inspectorState.inspectorPanel) return;

  if (inspectorState.updateTimer) {
    clearTimeout(inspectorState.updateTimer);
    inspectorState.updateTimer = null;
  }
  // CI-16: a pending full-rebuild retry must not outlive the panel it renders.
  if (fullRenderRetry) {
    clearTimeout(fullRenderRetry);
    fullRenderRetry = null;
  }

  const container = document.getElementById('terminal-container')!;
  container.classList.remove('inspector-open');
  inspectorState.inspectorPanel.remove();
  inspectorState.inspectorPanel = null;
  // The timeline module caches its render state (container, list, rows, event
  // closures) for the append path; the panel is gone now, so drop it.
  disposeTimelineRenderState();
  inspectorState.inspectedSessionId = null;

  // Dynamic import to avoid circular dependency (split-layout imports from session-inspector)
  import('./split-layout.js').then(m => m.renderLayout());
}

export function toggleInspector(): void {
  const project = appState.activeProject;
  if (!project?.activeSessionId) return;
  const session = project.sessions.find(s => s.id === project.activeSessionId);
  if (!session || !canInspectSession(session)) return;

  if (isInspectorOpen()) {
    closeInspector();
  } else {
    openInspector(project.activeSessionId);
  }
}

export function initSessionInspector(): void {
  // Auto-follow active session
  appState.on('session-changed', (data) => {
    // S3-06 convention: a batch close (Close All) emits one deferred event
    // per session plus one payload-less trailing kick. Full-panel consumers
    // follow the kick only — with the inspector open on a closing tab, the
    // per-session events used to mean one full renderActiveTab per tab.
    if ((data as { deferRender?: boolean } | null | undefined)?.deferRender) return;
    const project = appState.activeProject;
    const activeSession = project?.activeSessionId
      ? project.sessions.find(s => s.id === project.activeSessionId)
      : undefined;

    if (!isInspectorOpen()) {
      if (inspectorState.reopenOnNextSession && project?.activeSessionId && activeSession && canInspectSession(activeSession)) {
        resetUIState();
        inspectorState.reopenOnNextSession = false;
        requestAnimationFrame(() => openInspector(project.activeSessionId!));
      }
      return;
    }

    if (project?.activeSessionId && project.activeSessionId !== inspectorState.inspectedSessionId) {
      if (activeSession && canInspectSession(activeSession)) {
        resetUIState();
        inspectorState.inspectedSessionId = project.activeSessionId;
        renderActiveTab();
      } else {
        inspectorState.reopenOnNextSession = true;
        closeInspector();
      }
    }
  });

  // Reset reopen flag when switching projects
  appState.on('project-changed', () => {
    inspectorState.reopenOnNextSession = false;
  });

  // Clear inspector events when /clear resets the CLI session
  appState.on('cli-session-cleared', (data) => {
    const d = data as { sessionId?: string } | undefined;
    if (!d?.sessionId) return;
    clearSession(d.sessionId);
    if (isInspectorOpen() && d.sessionId === inspectorState.inspectedSessionId) {
      renderActiveTab();
    }
  });

  // Clean up inspector state and close panel when session is removed
  appState.on('session-removed', (data) => {
    const d = data as { sessionId?: string } | undefined;
    if (!d?.sessionId) return;
    clearSession(d.sessionId);
    if (isInspectorOpen() && d.sessionId === inspectorState.inspectedSessionId) {
      inspectorState.reopenOnNextSession = true;
      closeInspector();
    }
  });

  // Re-open inspector when a new session is added after a clear/removal
  appState.on('session-added', (data) => {
    if (!inspectorState.reopenOnNextSession) return;
    const d = data as { session?: { id: string; type?: string } } | undefined;
    const newSessionId = d?.session?.id;
    const session = newSessionId ? appState.activeProject?.sessions.find(s => s.id === newSessionId) : undefined;
    if (session && newSessionId && canInspectSession(session)) {
      inspectorState.reopenOnNextSession = false;
      requestAnimationFrame(() => openInspector(newSessionId));
    }
  });

  // Update inspector on new events (debounced)
  // S4-01: a session at the 2000-event retention cap rotates the array
  // in place, so appendTimelineEvents() must bail every tick (every
  // index moved) — the fallback then rebuilds 500 rows every 200 ms while
  // the inspector is open, i.e. exactly on long-running agent sessions.
  // Append stays 200 ms; the full-rebuild fallback is floored at 2 s so
  // the storm is bounded, and the pending timer keeps the view converging.
  let lastFullRenderAt = 0;
  onInspectorChange((sessionId) => {
    if (sessionId !== inspectorState.inspectedSessionId) return;
    if (inspectorState.updateTimer) clearTimeout(inspectorState.updateTimer);
    inspectorState.updateTimer = setTimeout(() => {
      const sel = window.getSelection();
      if (sel && sel.rangeCount > 0 && !sel.isCollapsed && inspectorState.inspectorPanel?.contains(sel.anchorNode)) {
        return; // don't destroy DOM while user is selecting text
      }
      // PA-14: streaming used to wipe + rebuild up to 500 rows every 200 ms.
      // On the timeline tab, append just the delta rows; the full rebuild
      // stays the fallback (tab/session switch, /clear, cap rotation, bail).
      const content = inspectorState.inspectorPanel?.querySelector('.inspector-content') as HTMLElement | null;
      if (inspectorState.activeTab === 'timeline' && content && appendTimelineEvents(content)) {
        lastFullRenderAt = 0;
        return;
      }
      const now = Date.now();
      const remaining = 2000 - (now - lastFullRenderAt);
      if (remaining > 0) {
        // Floor respected: rebuild when it is due even if the session goes
        // quiet (no further change events) — the view stays at most 2 s
        // stale on a rotated (capped) event array.
        if (fullRenderRetry === null) {
          fullRenderRetry = setTimeout(() => {
            fullRenderRetry = null;
            lastFullRenderAt = Date.now();
            renderActiveTab();
          }, remaining);
        }
        return;
      }
      lastFullRenderAt = now;
      renderActiveTab();
    }, 200);
  });

}

function createPanel(): HTMLElement {
  const panel = document.createElement('div');
  panel.id = 'session-inspector';

  // Resize handle
  const resizeHandle = document.createElement('div');
  resizeHandle.className = 'inspector-resize-handle';
  resizeHandle.addEventListener('pointerdown', startResize);
  panel.appendChild(resizeHandle);

  // Header
  const header = document.createElement('div');
  header.className = 'inspector-header';

  const title = document.createElement('div');
  title.className = 'inspector-title';
  title.textContent = t('sessionInspector.title');
  header.appendChild(title);

  // Lead-review marker (team-lead-persona-plan M2/I2): the verdict surface for a
  // project whose sessions have no board card. Rendered in renderActiveTab.
  const leadMarker = document.createElement('div');
  leadMarker.className = 'inspector-lead-marker';
  header.appendChild(leadMarker);

  const closeBtn = document.createElement('button');
  closeBtn.className = 'inspector-close';
  closeBtn.textContent = '\u00d7';
  closeBtn.addEventListener('click', closeInspector);
  header.appendChild(closeBtn);

  panel.appendChild(header);

  // Tabs
  const tabBar = document.createElement('div');
  tabBar.className = 'inspector-tabs';
  const tabs: { id: typeof inspectorState.activeTab; label: string }[] = [
    { id: 'timeline', label: t('sessionInspector.tabTimeline') },
    { id: 'costs', label: t('sessionInspector.tabCosts') },
    { id: 'tools', label: t('sessionInspector.tabTools') },
    { id: 'context', label: t('sessionInspector.tabContext') },
  ];
  for (const tab of tabs) {
    const btn = document.createElement('button');
    btn.className = `inspector-tab${tab.id === inspectorState.activeTab ? ' active' : ''}`;
    btn.textContent = tab.label;
    btn.dataset.tab = tab.id;
    btn.addEventListener('click', () => {
      inspectorState.activeTab = tab.id;
      for (const t of tabBar.querySelectorAll('.inspector-tab')) t.classList.remove('active');
      btn.classList.add('active');
      renderActiveTab();
    });
    tabBar.appendChild(btn);
  }
  panel.appendChild(tabBar);

  const scrollToggle = document.createElement('button');
  scrollToggle.className = 'inspector-autoscroll-toggle active';
  scrollToggle.textContent = t('sessionInspector.autoScroll');
  scrollToggle.title = t('sessionInspector.autoScrollTooltip');
  scrollToggle.addEventListener('click', () => {
    inspectorState.autoScroll = !inspectorState.autoScroll;
    scrollToggle.classList.toggle('active', inspectorState.autoScroll);
    if (inspectorState.autoScroll) {
      const content = panel.querySelector('.inspector-content') as HTMLElement;
      if (content) content.scrollTop = content.scrollHeight;
    }
  });
  panel.appendChild(scrollToggle);

  // Content area
  const content = document.createElement('div');
  content.className = 'inspector-content';

  content.addEventListener('scroll', () => {
    if (inspectorState.activeTab !== 'timeline' || inspectorState.programmaticScroll) return;
    const atBottom = content.scrollHeight - content.scrollTop - content.clientHeight < 30;
    // Only disable auto-scroll when user scrolls away from bottom;
    // re-enabling should only happen via the toggle button
    if (inspectorState.autoScroll && !atBottom) {
      inspectorState.autoScroll = false;
      scrollToggle.classList.toggle('active', false);
    }
  });

  panel.appendChild(content);

  return panel;
}

function renderActiveTab(): void {
  if (!inspectorState.inspectorPanel || !inspectorState.inspectedSessionId) return;
  const content = inspectorState.inspectorPanel.querySelector('.inspector-content') as HTMLElement;
  if (!content) return;

  const toggle = inspectorState.inspectorPanel.querySelector('.inspector-autoscroll-toggle') as HTMLElement;
  if (toggle) toggle.style.display = inspectorState.activeTab === 'timeline' ? '' : 'none';

  renderLeadMarker();

  content.innerHTML = '';

  switch (inspectorState.activeTab) {
    case 'timeline': renderTimeline(content); break;
    case 'costs': renderCosts(content); break;
    case 'tools': renderTools(content); break;
    case 'context': renderContext(content); break;
  }
}

function renderLeadMarker(): void {
  const panel = inspectorState.inspectorPanel;
  if (!panel) return;
  const marker = panel.querySelector('.inspector-lead-marker') as HTMLElement | null;
  if (!marker) return;
  const sessionId = inspectorState.inspectedSessionId;
  const note = sessionId ? getInspectorLeadReview(appState.activeProject, sessionId) : undefined;
  marker.className = `inspector-lead-marker${note ? ` ${note.verdict}` : ''}`;
  marker.textContent = note
    ? t(note.verdict === 'approved' ? 'board.card.reviewApproved' : 'board.card.reviewFlagged')
    : '';
  marker.title = note
    ? t('board.card.reviewTooltip', { when: new Date(note.createdAt).toLocaleString(), summary: note.summary })
    : '';
}

// C2R-01: the same failure mode S3-01 fixed on the terminal panel. The old
// document mousemove/mouseup pair was removed only inside onMouseUp, and
// releasing the button outside the window — the normal way to overshoot a
// panel drag — never delivers mouseup to the renderer: `resizing` stayed
// true, the pair leaked for the renderer's life (every mouse move app-wide
// resized the inspector), and every later mousedown stacked another pair.
// Pointer events with capture on the handle ALWAYS deliver
// pointerup/pointercancel, wherever the button is released.
// C3R-03: arm-on-entry guard (the project-terminal idiom). A second
// pointerdown while a drag is live — a stray touch, a double press — would
// stack another pointermove/pointerup pair on the handle.
function startResize(e: PointerEvent): void {
  if (inspectorState.resizing) return;
  e.preventDefault();
  inspectorState.resizing = true;
  const handle = e.currentTarget as HTMLElement;
  const startX = e.clientX;
  const container = document.getElementById('terminal-container')!;
  const startWidth = inspectorState.inspectorPanel?.offsetWidth ?? 350;
  handle.setPointerCapture(e.pointerId);

  const onPointerMove = (ev: PointerEvent) => {
    if (!inspectorState.resizing) return;
    const diff = startX - ev.clientX;
    const newWidth = Math.min(Math.max(startWidth + diff, 250), 800);
    container.style.setProperty('--inspector-width', `${newWidth}px`);
  };

  const endDrag = (ev: PointerEvent) => {
    if (!inspectorState.resizing) return;
    inspectorState.resizing = false;
    try {
      handle.releasePointerCapture(ev.pointerId);
    } catch {
      // Capture was already gone (pointercancel after window loss).
    }
    handle.removeEventListener('pointermove', onPointerMove);
    handle.removeEventListener('pointerup', endDrag);
    handle.removeEventListener('pointercancel', endDrag);
    requestAnimationFrame(() => fitAllVisible());
  };

  handle.addEventListener('pointermove', onPointerMove);
  handle.addEventListener('pointerup', endDrag);
  handle.addEventListener('pointercancel', endDrag);
}
