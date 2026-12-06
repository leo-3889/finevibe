// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// CI-05: the auto-follow handler is a full-panel consumer of `session-changed`.
// A batch close (Close All) emits one deferred event per session plus one
// payload-less trailing kick; following every event re-rendered the whole
// inspector once per closing tab.
type MarkerNote = { v: 1; sessionId: string; verdict: 'approved' | 'flagged'; summary: string; createdAt: number };

const harness = vi.hoisted(() => {
  const listeners = new Map<string, Array<(data?: unknown) => void>>();
  return {
    listeners,
    project: {
      id: 'p1',
      name: 'p1',
      path: '/proj',
      activeSessionId: 's1',
      sessions: [
        { id: 's1', name: 'S1', providerId: 'claude', type: 'terminal' },
        { id: 's2', name: 'S2', providerId: 'claude', type: 'terminal' },
      ],
    } as unknown as {
      id: string;
      name: string;
      path: string;
      activeSessionId: string;
      sessions: Array<{ id: string; name: string; providerId: string; type: string }>;
      leadReviews?: MarkerNote[];
    },
    on: (event: string, cb: (data?: unknown) => void) => {
      const list = listeners.get(event) ?? [];
      list.push(cb);
      listeners.set(event, list);
    },
    emit: (event: string, data?: unknown) => {
      for (const cb of listeners.get(event) ?? []) cb(data);
    },
  };
});

vi.mock('../state.js', () => ({
  appState: {
    get activeProject() { return harness.project; },
    on: harness.on,
  },
}));
vi.mock('../session-inspector-state.js', () => ({
  onChange: vi.fn(),
  clearSession: vi.fn(),
}));
vi.mock('./terminal-pane.js', () => ({ fitAllVisible: vi.fn() }));
vi.mock('./session-inspector-views.js', () => ({
  renderCosts: vi.fn(),
  renderTools: vi.fn(),
  renderContext: vi.fn(),
}));
vi.mock('./session-inspector-utils.js', () => ({
  canInspectSession: vi.fn(() => true),
  resetUIState: vi.fn(),
}));
vi.mock('./split-layout.js', () => ({ renderLayout: vi.fn() }));
vi.mock('./session-inspector-timeline.js', () => ({
  renderTimeline: vi.fn(),
  appendTimelineEvents: vi.fn(() => true),
  disposeTimelineRenderState: vi.fn(),
}));

// Static import: this file mocks the module under test's dependencies, so the
// mocks (hoisted above these imports) must be installed first.
const { initSessionInspector, openInspector, closeInspector, toggleInspector, isInspectorOpen, getInspectedSessionId } = await import('./session-inspector.js');
const { renderTimeline } = await import('./session-inspector-timeline.js');
const { inspectorState } = await import('./session-inspector-state-ui.js');
const { canInspectSession, resetUIState } = await import('./session-inspector-utils.js');
const { onChange, clearSession } = await import('../session-inspector-state.js');
const { appendTimelineEvents } = await import('./session-inspector-timeline.js');
const { fitAllVisible } = await import('./terminal-pane.js');
const { renderCosts, renderTools, renderContext } = await import('./session-inspector-views.js');

beforeEach(() => {
  closeInspector();
  harness.listeners.clear();
  harness.project.activeSessionId = 's1';
  delete harness.project.leadReviews;
  document.body.innerHTML = '<div id="terminal-container"></div>';
  initSessionInspector();
  openInspector('s1');
  vi.mocked(renderTimeline).mockClear();
});

afterEach(() => {
  closeInspector();
});

describe('session-inspector auto-follow (CI-05)', () => {
  it('renders for the batch kick only, not for every deferred session event', () => {
    // Close All: the active session moved to s2, then the per-session events.
    harness.project.activeSessionId = 's2';
    harness.emit('session-changed', { sessionId: 's1', kind: 'remove', deferRender: true });
    expect(renderTimeline).not.toHaveBeenCalled();

    // The trailing kick (identical payload without deferRender) follows once.
    harness.emit('session-changed', { sessionId: 's1', kind: 'remove' });
    expect(renderTimeline).toHaveBeenCalledTimes(1);
  });

  it('keeps following a plain activation', () => {
    harness.project.activeSessionId = 's2';
    harness.emit('session-changed', { sessionId: 's2', kind: 'activate' });
    expect(renderTimeline).toHaveBeenCalledTimes(1);
  });

  it('follows the payload-less full path', () => {
    harness.project.activeSessionId = 's2';
    harness.emit('session-changed');
    expect(renderTimeline).toHaveBeenCalledTimes(1);
  });
});

// C3R-03: arm-on-entry. A second pointerdown while a drag is live used to
// arm another pointer-capture/click pair on the handle.
describe('session-inspector resize (C3R-03)', () => {
  const pointerEvent = (type: string, id: number, clientX = 100): PointerEvent => {
    const e = new Event(type) as PointerEvent;
    Object.assign(e, { pointerId: id, clientX });
    return e;
  };

  it('ignores a second pointerdown while a drag is live', () => {
    Element.prototype.setPointerCapture = vi.fn();
    Element.prototype.releasePointerCapture = vi.fn();
    const handle = document.querySelector('.inspector-resize-handle') as HTMLElement;

    handle.dispatchEvent(pointerEvent('pointerdown', 1));
    expect(inspectorState.resizing).toBe(true);

    handle.dispatchEvent(pointerEvent('pointerdown', 2)); // mid-drag: ignored
    expect(Element.prototype.setPointerCapture).toHaveBeenCalledTimes(1);

    handle.dispatchEvent(pointerEvent('pointerup', 1));
    expect(inspectorState.resizing).toBe(false);

    handle.dispatchEvent(pointerEvent('pointerdown', 3)); // fresh drag arms
    expect(Element.prototype.setPointerCapture).toHaveBeenCalledTimes(2);
    handle.dispatchEvent(pointerEvent('pointerup', 3));
  });
});

// P2 I2: the lead-review marker (team-lead-persona-plan M2) — the verdict surface
// for a project whose sessions have no board card.
describe('session-inspector lead marker (I2)', () => {
  const marker = () => document.querySelector('.inspector-lead-marker') as HTMLElement;

  it('stays empty for a session nobody reviewed', () => {
    openInspector('s2');
    expect(marker().textContent).toBe('');
    expect(marker().className).toBe('inspector-lead-marker');
    closeInspector();
  });

  it('marks the reviewed session, per session', () => {
    harness.project.leadReviews = [{
      v: 1,
      sessionId: 's2',
      verdict: 'flagged',
      summary: 'Migration missing.',
      createdAt: 1700000000000,
    }];

    openInspector('s2');
    expect(marker().textContent).toBe('Lead flagged');
    expect(marker().className).toBe('inspector-lead-marker flagged');
    expect(marker().title).toContain('Migration missing.');
    closeInspector();

    openInspector('s1');
    expect(marker().textContent).toBe('');
    closeInspector();
  });
});

// --- branch sweep: open/close/toggle guards ---------------------------------

describe('session-inspector open/close guards', () => {
  it('openInspector ignores an unknown session and an uninspectable one', () => {
    closeInspector();
    openInspector('nope');
    expect(isInspectorOpen()).toBe(false);

    vi.mocked(canInspectSession).mockReturnValue(false);
    try {
      openInspector('s1');
      expect(isInspectorOpen()).toBe(false);
    } finally {
      vi.mocked(canInspectSession).mockReturnValue(true);
    }
  });

  it('openInspector on the open session closes it', () => {
    expect(isInspectorOpen()).toBe(true);
    openInspector('s1');
    expect(isInspectorOpen()).toBe(false);
    expect(getInspectedSessionId()).toBeNull();
    openInspector('s1');
    expect(isInspectorOpen()).toBe(true);
  });

  it('switching sessions resets the UI state, reopening the same one does not', () => {
    vi.mocked(resetUIState).mockClear();
    openInspector('s2');
    expect(resetUIState).toHaveBeenCalledTimes(1);
    openInspector('s2');
    openInspector('s2');
    expect(resetUIState).toHaveBeenCalledTimes(2);
  });

  it('closeInspector on a closed panel is a no-op', () => {
    closeInspector();
    expect(() => closeInspector()).not.toThrow();
    expect(document.getElementById('session-inspector')).toBeNull();
  });

  it('toggleInspector needs an active project session it may inspect', () => {
    closeInspector();
    const active = harness.project.activeSessionId;
    harness.project.activeSessionId = '';
    toggleInspector();
    expect(isInspectorOpen()).toBe(false);

    harness.project.activeSessionId = 'ghost';
    toggleInspector();
    expect(isInspectorOpen()).toBe(false);

    harness.project.activeSessionId = 's1';
    vi.mocked(canInspectSession).mockReturnValue(false);
    try {
      toggleInspector();
      expect(isInspectorOpen()).toBe(false);
    } finally {
      vi.mocked(canInspectSession).mockReturnValue(true);
    }

    toggleInspector();
    expect(isInspectorOpen()).toBe(true);
    toggleInspector();
    expect(isInspectorOpen()).toBe(false);
    expect(harness.project.activeSessionId).toBe(active);
  });
});

// --- branch sweep: the event handlers initSessionInspector installs ----------

describe('session-inspector event handlers', () => {
  it('cli-session-cleared with no sessionId is ignored', () => {
    vi.mocked(clearSession).mockClear();
    harness.emit('cli-session-cleared', {});
    harness.emit('cli-session-cleared');
    expect(clearSession).not.toHaveBeenCalled();

    harness.emit('cli-session-cleared', { sessionId: 'other' });
    expect(clearSession).toHaveBeenCalledWith('other');
    expect(renderTimeline).not.toHaveBeenCalled();

    harness.emit('cli-session-cleared', { sessionId: 's1' });
    expect(renderTimeline).toHaveBeenCalledTimes(1);
  });

  it('session-removed closes the panel only for the inspected session', () => {
    vi.mocked(clearSession).mockClear();
    harness.emit('session-removed', {});
    expect(clearSession).not.toHaveBeenCalled();

    harness.emit('session-removed', { sessionId: 'other' });
    expect(isInspectorOpen()).toBe(true);
    expect(inspectorState.reopenOnNextSession).toBe(false);

    harness.emit('session-removed', { sessionId: 's1' });
    expect(isInspectorOpen()).toBe(false);
    expect(inspectorState.reopenOnNextSession).toBe(true);
  });

  it('project-changed drops the reopen flag', () => {
    inspectorState.reopenOnNextSession = true;
    harness.emit('project-changed');
    expect(inspectorState.reopenOnNextSession).toBe(false);
  });

  it('session-added reopens only with a flag and a real session', async () => {
    closeInspector();
    // No flag: nothing to do.
    harness.emit('session-added', { session: { id: 's2' } });
    expect(getInspectedSessionId()).toBeNull();

    inspectorState.reopenOnNextSession = true;
    harness.emit('session-added', {});
    expect(getInspectedSessionId()).toBeNull();
    expect(inspectorState.reopenOnNextSession).toBe(true);

    harness.emit('session-added', { session: { id: 'ghost' } });
    expect(getInspectedSessionId()).toBeNull();

    harness.emit('session-added', { session: { id: 's2' } });
    expect(inspectorState.reopenOnNextSession).toBe(false);
    await vi.waitFor(() => expect(getInspectedSessionId()).toBe('s2'));
  });

  it('session-added skips a session it may not inspect', async () => {
    closeInspector();
    inspectorState.reopenOnNextSession = true;
    vi.mocked(canInspectSession).mockReturnValue(false);
    try {
      harness.emit('session-added', { session: { id: 's2' } });
      expect(inspectorState.reopenOnNextSession).toBe(true);
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(getInspectedSessionId()).toBeNull();
    } finally {
      vi.mocked(canInspectSession).mockReturnValue(true);
    }
  });

  it('a closed inspector reopens on the next inspectable session', async () => {
    closeInspector();
    inspectorState.reopenOnNextSession = true;
    harness.project.activeSessionId = 's2';
    harness.emit('session-changed');

    await vi.waitFor(() => expect(isInspectorOpen()).toBe(true));
    expect(getInspectedSessionId()).toBe('s2');
    expect(inspectorState.reopenOnNextSession).toBe(false);
  });

  it('a closed inspector ignores the reopen flag without a session', () => {
    closeInspector();
    inspectorState.reopenOnNextSession = true;
    harness.emit('session-changed', { deferRender: true });
    expect(isInspectorOpen()).toBe(false);

    harness.project.activeSessionId = '';
    harness.emit('session-changed');
    expect(isInspectorOpen()).toBe(false);
  });

  it('switching to an uninspectable session parks the reopen flag and closes', () => {
    vi.mocked(canInspectSession).mockReturnValue(false);
    try {
      harness.project.activeSessionId = 's2';
      harness.emit('session-changed');

      expect(isInspectorOpen()).toBe(false);
      expect(inspectorState.reopenOnNextSession).toBe(true);
    } finally {
      vi.mocked(canInspectSession).mockReturnValue(true);
    }
  });

  it('an activation of the already-inspected session changes nothing', () => {
    harness.project.activeSessionId = 's1';
    vi.mocked(renderTimeline).mockClear();
    harness.emit('session-changed');
    expect(renderTimeline).not.toHaveBeenCalled();
    expect(getInspectedSessionId()).toBe('s1');
  });
});


// --- branch sweep: the debounced change handler ------------------------------

function changeCb(): (sessionId: string) => void {
  const calls = vi.mocked(onChange).mock.calls;
  return calls[calls.length - 1][0] as (sessionId: string) => void;
}

describe('session-inspector debounced rebuild', () => {
  // `lastFullRenderAt` is module state that outlives a test, so every test
  // starts from a clock well ahead of it and burns the 2 s floor first: the
  // first change then always takes the immediate-rebuild path, and the retry
  // path is only entered on the change AFTER that.
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 60_000);
    vi.advanceTimersByTime(10_000);
    vi.mocked(renderTimeline).mockClear();
    vi.mocked(appendTimelineEvents).mockReturnValue(false);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.mocked(appendTimelineEvents).mockReturnValue(true);
  });

  const renders = () => vi.mocked(renderTimeline).mock.calls.length;

  it('ignores a change for a session that is not inspected', () => {
    changeCb()('s2');
    vi.advanceTimersByTime(2500);
    expect(renders()).toBe(0);
    expect(inspectorState.updateTimer).toBeNull();
  });

  it('a second change inside the window replaces the pending timer', () => {
    const cb = changeCb();
    cb('s1');
    vi.advanceTimersByTime(100);
    cb('s1');
    expect(inspectorState.updateTimer).not.toBeNull();
    vi.advanceTimersByTime(200);
    expect(renders()).toBe(1);
  });

  it('appending on the timeline tab skips the rebuild', () => {
    vi.mocked(appendTimelineEvents).mockReturnValue(true);
    changeCb()('s1');
    vi.advanceTimersByTime(2500);
    expect(renders()).toBe(0);
  });

  it('rebuilds immediately once the floor has elapsed', () => {
    const cb = changeCb();
    cb('s1');
    vi.advanceTimersByTime(200);
    expect(renders()).toBe(1);
  });

  it('a pending retry does not outlive the close (CI-16)', () => {
    const cb = changeCb();
    cb('s1');
    vi.advanceTimersByTime(200); // immediate rebuild, floor stamped
    cb('s1');
    vi.advanceTimersByTime(200); // floor hit: a retry is armed, no render yet
    expect(renders()).toBe(1);

    closeInspector();
    vi.advanceTimersByTime(5000);
    expect(renders()).toBe(1);
  });

  it('arms the retry only once while one is pending', () => {
    const cb = changeCb();
    cb('s1');
    vi.advanceTimersByTime(200); // immediate rebuild
    cb('s1');
    vi.advanceTimersByTime(200); // arms retry #1
    cb('s1');
    vi.advanceTimersByTime(200); // retry #1 still pending: not re-armed
    vi.advanceTimersByTime(2000);
    expect(renders()).toBe(2);
  });
});

describe('session-inspector selection guard', () => {
  it('pauses the rebuild while text inside the panel is selected', () => {
    vi.useFakeTimers();
    vi.mocked(appendTimelineEvents).mockReturnValue(false);
    try {
      const panel = document.getElementById('session-inspector')!;
      const content = panel.querySelector('.inspector-content') as HTMLElement;
      content.textContent = 'selectable agent output';
      const range = document.createRange();
      range.setStart(content.firstChild!, 0);
      range.setEnd(content.firstChild!, 10);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
      vi.mocked(renderTimeline).mockClear();

      const cb = changeCb();
      cb('s1');
      vi.advanceTimersByTime(2500);
      expect(vi.mocked(renderTimeline).mock.calls.length).toBe(0);

      sel.removeAllRanges();
      cb('s1');
      vi.advanceTimersByTime(2500);
      expect(vi.mocked(renderTimeline).mock.calls.length).toBe(1);
    } finally {
      window.getSelection()?.removeAllRanges();
      vi.useRealTimers();
      vi.mocked(appendTimelineEvents).mockReturnValue(true);
    }
  });
});

// --- branch sweep: panel chrome (tabs, auto-scroll, resize) -------------------

describe('session-inspector panel chrome', () => {
  const panel = () => document.getElementById('session-inspector') as HTMLElement;
  const content = () => panel().querySelector('.inspector-content') as HTMLElement;
  const scrollToggle = () => panel().querySelector('.inspector-autoscroll-toggle') as HTMLElement;
  const tabBtn = (id: string) => panel().querySelector(`.inspector-tab[data-tab="${id}"]`) as HTMLElement;

  it('each tab renders its view and hides the auto-scroll toggle off the timeline', () => {
    tabBtn('costs').click();
    expect(renderCosts).toHaveBeenCalled();
    expect(scrollToggle().style.display).toBe('none');

    tabBtn('tools').click();
    expect(renderTools).toHaveBeenCalled();
    tabBtn('context').click();
    expect(renderContext).toHaveBeenCalled();

    tabBtn('timeline').click();
    expect(renderTimeline).toHaveBeenCalled();
    expect(scrollToggle().style.display).toBe('');
    expect(tabBtn('timeline').classList.contains('active')).toBe(true);
    expect(tabBtn('costs').classList.contains('active')).toBe(false);
  });

  it('the auto-scroll toggle flips state and scrolls to the bottom when re-enabled', () => {
    expect(inspectorState.autoScroll).toBe(true);
    scrollToggle().click();
    expect(inspectorState.autoScroll).toBe(false);
    expect(scrollToggle().classList.contains('active')).toBe(false);

    scrollToggle().click();
    expect(inspectorState.autoScroll).toBe(true);
    expect(scrollToggle().classList.contains('active')).toBe(true);
  });

  it('scrolling away from the bottom on the timeline disables auto-scroll', () => {
    Object.defineProperty(content(), 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(content(), 'clientHeight', { value: 100, configurable: true });
    inspectorState.autoScroll = true;

    content().dispatchEvent(new Event('scroll'));
    expect(inspectorState.autoScroll).toBe(false);
    expect(scrollToggle().classList.contains('active')).toBe(false);

    // Already off: the handler is a no-op.
    content().dispatchEvent(new Event('scroll'));
    expect(inspectorState.autoScroll).toBe(false);
  });

  it('the scroll handler ignores non-timeline tabs and programmatic scrolls', () => {
    Object.defineProperty(content(), 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(content(), 'clientHeight', { value: 100, configurable: true });

    tabBtn('costs').click();
    inspectorState.autoScroll = true;
    content().dispatchEvent(new Event('scroll'));
    expect(inspectorState.autoScroll).toBe(true);

    tabBtn('timeline').click();
    inspectorState.programmaticScroll = true;
    content().dispatchEvent(new Event('scroll'));
    expect(inspectorState.autoScroll).toBe(true);
    inspectorState.programmaticScroll = false;
  });

  it('a stale pointer event after the drag ended is ignored (C2R-01)', () => {
    Element.prototype.setPointerCapture = vi.fn();
    Element.prototype.releasePointerCapture = vi.fn();
    vi.mocked(fitAllVisible).mockClear();
    const handle = panel().querySelector('.inspector-resize-handle') as HTMLElement;
    const pointerEvent = (type: string, id: number, clientX = 100): PointerEvent => {
      const e = new Event(type) as PointerEvent;
      Object.assign(e, { pointerId: id, clientX });
      return e;
    };

    // jsdom reports offsetWidth 0, so the drag starts from a 0 width and the
    // 250 px floor decides the outcome: 300 px of travel lands at 300 px.
    handle.dispatchEvent(pointerEvent('pointerdown', 1, 600));
    handle.dispatchEvent(pointerEvent('pointermove', 1, 300));
    expect(panel().parentElement?.style.getPropertyValue('--inspector-width')).toBe('300px');

    handle.dispatchEvent(pointerEvent('pointerup', 1));
    expect(inspectorState.resizing).toBe(false);
    vi.mocked(fitAllVisible).mock.calls.length = 0;

    // pointercancel and a late pointermove must not re-arm anything.
    handle.dispatchEvent(pointerEvent('pointercancel', 1));
    handle.dispatchEvent(pointerEvent('pointermove', 1, 100));
    expect(panel().parentElement?.style.getPropertyValue('--inspector-width')).toBe('300px');
  });

  it('a drag whose capture was already lost still tears down', () => {
    Element.prototype.setPointerCapture = vi.fn();
    Element.prototype.releasePointerCapture = vi.fn(() => {
      throw new Error('No pointer with this id');
    });
    const handle = panel().querySelector('.inspector-resize-handle') as HTMLElement;
    const pointerEvent = (type: string, id: number): PointerEvent => {
      const e = new Event(type) as PointerEvent;
      Object.assign(e, { pointerId: id, clientX: 100 });
      return e;
    };

    handle.dispatchEvent(pointerEvent('pointerdown', 7));
    expect(() => handle.dispatchEvent(pointerEvent('pointerup', 7))).not.toThrow();
    expect(inspectorState.resizing).toBe(false);
  });
});

// --- branch sweep: the defensive guards the panel keeps ----------------------

describe('session-inspector residual branches', () => {
  it('marks an approved session with the approved copy', () => {
    harness.project.leadReviews = [{
      v: 1,
      sessionId: 's2',
      verdict: 'approved',
      summary: 'Looks good.',
      createdAt: 1700000000000,
    }];
    openInspector('s2');
    const marker = document.querySelector('.inspector-lead-marker') as HTMLElement;
    expect(marker.className).toBe('inspector-lead-marker approved');
    expect(marker.textContent).not.toBe('');
    expect(marker.textContent).not.toBe('Lead flagged');
    closeInspector();
  });

  it('the auto-scroll toggle survives a panel with no content node', () => {
    const panel = document.getElementById('session-inspector') as HTMLElement;
    (panel.querySelector('.inspector-content') as HTMLElement).remove();
    inspectorState.autoScroll = false;

    const toggle = panel.querySelector('.inspector-autoscroll-toggle') as HTMLElement;
    expect(() => toggle.click()).not.toThrow();
    expect(inspectorState.autoScroll).toBe(true);
  });

  it('pointer events after an external reset do nothing (C2R-01)', () => {
    Element.prototype.setPointerCapture = vi.fn();
    const release = vi.fn();
    Element.prototype.releasePointerCapture = release;
    vi.mocked(fitAllVisible).mockClear();
    const panel = document.getElementById('session-inspector') as HTMLElement;
    const handle = panel.querySelector('.inspector-resize-handle') as HTMLElement;
    const pointerEvent = (type: string): PointerEvent => {
      const e = new Event(type) as PointerEvent;
      Object.assign(e, { pointerId: 3, clientX: 100 });
      return e;
    };

    handle.dispatchEvent(pointerEvent('pointerdown'));
    expect(inspectorState.resizing).toBe(true);
    inspectorState.resizing = false; // torn down under the drag

    handle.dispatchEvent(pointerEvent('pointermove'));
    expect(panel.parentElement?.style.getPropertyValue('--inspector-width')).toBe('');
    handle.dispatchEvent(pointerEvent('pointerup'));
    expect(release).not.toHaveBeenCalled();
    expect(vi.mocked(fitAllVisible).mock.calls.length).toBe(0);
  });
});
