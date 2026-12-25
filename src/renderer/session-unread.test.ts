// Test-local fake shapes: the unread code reads id/name/sessions/activeSessionId
// (and the fixture's `directory`); the full ProjectRecord/SessionRecord shapes
// (cliSessionId, createdAt, path) are irrelevant to this suite.
type FakeSession = { id: string; name: string; providerId: string };
type FakeProject = {
  id: string;
  name: string;
  directory: string;
  sessions: FakeSession[];
  activeSessionId: string | null;
};

const { statusChangeCallbacks, mockAppState, appStateListeners } = vi.hoisted(() => {
  const listeners = new Map<string, Array<(data?: unknown) => void>>();
  return {
    statusChangeCallbacks: [] as Array<(sessionId: string, status: string) => void>,
    appStateListeners: listeners,
    mockAppState: {
      activeProjectId: null as string | null,
      projects: [] as FakeProject[],
      get activeProject(): FakeProject | null {
        return this.projects.find((p: FakeProject) => p.id === this.activeProjectId) ?? null;
      },
      on: vi.fn((event: string, cb: (data?: unknown) => void) => {
        if (!listeners.has(event)) listeners.set(event, []);
        listeners.get(event)!.push(cb);
      }),
    },
  };
});

function fireAppStateEvent(event: string, data?: unknown): void {
  for (const cb of appStateListeners.get(event) ?? []) cb(data);
}

/** Clearing is deferred one microtask so a project switch can settle first. */
function flush(): Promise<void> {
  return Promise.resolve();
}

// PA-11: transition notifies are rAF-coalesced; the read path (notifyNow) is
// synchronous inside the microtask. Node has no rAF — queue callbacks and
// flush them explicitly so rebuild-per-frame is observable and countable.
const rafQueue: FrameRequestCallback[] = [];
function flushRaf(): void {
  const q = rafQueue.splice(0, rafQueue.length);
  for (const cb of q) cb(0);
}

vi.mock('./session-activity', () => ({
  onChange: (cb: (sessionId: string, status: string) => void) => { statusChangeCallbacks.push(cb); },
}));

vi.mock('./state', () => ({ appState: mockAppState }));

import {
  init,
  isUnread,
  hasUnreadInProject,
  removeSession,
  onChange,
  _resetForTesting,
} from './session-unread';

beforeEach(() => {
  _resetForTesting();
  statusChangeCallbacks.length = 0;
  mockAppState.projects = [];
  mockAppState.activeProjectId = null;
  mockAppState.on.mockReset();
  appStateListeners.clear();
  rafQueue.length = 0;
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    rafQueue.push(cb);
    return rafQueue.length;
  });
});

function setupProjects(): void {
  mockAppState.projects = [
    {
      id: 'p1',
      name: 'Project 1',
      directory: '/tmp/p1',
      sessions: [{ id: 's1', name: 'Session 1', providerId: 'claude' }],
      activeSessionId: 's1',
    },
    {
      id: 'p2',
      name: 'Project 2',
      directory: '/tmp/p2',
      sessions: [{ id: 's2', name: 'Session 2', providerId: 'claude' }],
      activeSessionId: 's2',
    },
  ];
}

function simulateStatusChange(sessionId: string, status: string): void {
  for (const cb of statusChangeCallbacks) cb(sessionId, status);
}

describe('session-unread', () => {
  it('marks session as unread when it transitions from working to waiting on a non-active project', () => {
    setupProjects();
    mockAppState.activeProjectId = 'p2'; // viewing project 2
    init();

    // Transition s1 (in project 1) from working → waiting
    simulateStatusChange('s1', 'working');
    simulateStatusChange('s1', 'waiting');

    expect(isUnread('s1')).toBe(true);
    expect(hasUnreadInProject('p1')).toBe(true);
  });

  it('does NOT mark session as unread when it goes from working back to ready', () => {
    setupProjects();
    mockAppState.activeProjectId = 'p2';
    init();

    simulateStatusChange('s1', 'working');
    simulateStatusChange('s1', 'ready');

    expect(isUnread('s1')).toBe(false);
  });

  it('does NOT mark session as unread when it is the active session of the active project', () => {
    setupProjects();
    mockAppState.activeProjectId = 'p1'; // viewing project 1, which has s1 as active
    init();

    simulateStatusChange('s1', 'working');
    simulateStatusChange('s1', 'waiting');

    expect(isUnread('s1')).toBe(false);
  });

  it('marks non-active session as unread even when its project is active', () => {
    mockAppState.projects = [
      {
        id: 'p1',
        name: 'Project 1',
        directory: '/tmp/p1',
        sessions: [
          { id: 's1', name: 'Session 1', providerId: 'claude' },
          { id: 's2', name: 'Session 2', providerId: 'claude' },
        ],
        activeSessionId: 's1', // s1 is active, not s2
      },
    ];
    mockAppState.activeProjectId = 'p1';
    init();

    simulateStatusChange('s2', 'working');
    simulateStatusChange('s2', 'waiting');

    expect(isUnread('s2')).toBe(true);
  });

  it('marks active session as unread when its project is NOT the active project', () => {
    setupProjects();
    mockAppState.activeProjectId = 'p2'; // viewing p2, not p1
    init();

    // s1 is p1's activeSessionId, but p1 is not the active project
    simulateStatusChange('s1', 'working');
    simulateStatusChange('s1', 'waiting');

    expect(isUnread('s1')).toBe(true);
    expect(hasUnreadInProject('p1')).toBe(true);
  });

  it('does not mark unread for non working→waiting transitions', () => {
    setupProjects();
    mockAppState.activeProjectId = 'p2';
    init();

    simulateStatusChange('s1', 'waiting');
    simulateStatusChange('s1', 'waiting');

    expect(isUnread('s1')).toBe(false);
  });

  it('removeSession clears unread state', () => {
    setupProjects();
    mockAppState.activeProjectId = 'p2';
    init();

    simulateStatusChange('s1', 'working');
    simulateStatusChange('s1', 'waiting');
    expect(isUnread('s1')).toBe(true);

    removeSession('s1');
    expect(isUnread('s1')).toBe(false);
  });

  it('notifies listeners on unread change', () => {
    setupProjects();
    mockAppState.activeProjectId = 'p2';
    init();

    const cb = vi.fn();
    onChange(cb);

    simulateStatusChange('s1', 'working');
    simulateStatusChange('s1', 'waiting');

    flushRaf();
    expect(cb).toHaveBeenCalled();
  });

  it('coalesces a burst of unread transitions into one listener pass per frame (PA-11)', () => {
    setupProjects();
    mockAppState.activeProjectId = 'p2';
    init();
    const cb = vi.fn();
    onChange(cb);

    // N-agent completion burst: three transitions in one synchronous wave.
    for (const id of ['s1', 's2']) {
      simulateStatusChange(id, 'working');
    }
    for (const id of ['s1', 's2']) {
      simulateStatusChange(id, 'waiting');
    }
    expect(cb).not.toHaveBeenCalled(); // queued, not per-transition

    flushRaf();
    expect(cb).toHaveBeenCalledTimes(1); // …and exactly one rebuild for the frame
  });

  it('stops receiving callbacks after unsubscribe', () => {
    setupProjects();
    mockAppState.activeProjectId = 'p2';
    init();

    const cb = vi.fn();
    const unsub = onChange(cb);

    simulateStatusChange('s1', 'working');
    simulateStatusChange('s1', 'waiting');
    flushRaf();

    unsub();
    simulateStatusChange('s1', 'working');
    simulateStatusChange('s1', 'waiting');
    expect(cb).toHaveBeenCalledTimes(1); // no new calls after unsub
  });

  it('only removes the specific subscriber', () => {
    setupProjects();
    mockAppState.activeProjectId = 'p2';
    init();

    const cb1 = vi.fn();
    const cb2 = vi.fn();
    const unsub1 = onChange(cb1);
    onChange(cb2);

    unsub1();
    simulateStatusChange('s1', 'working');
    simulateStatusChange('s1', 'waiting');
    flushRaf();

    expect(cb1).not.toHaveBeenCalled();
    expect(cb2).toHaveBeenCalled();
  });

  // Review 24db32b8 #5: the pass iterates a snapshot, so a subscriber that
  // unsubscribes during it (a panel tearing itself down off the notify) cannot
  // splice the next listener out of the live array.
  it('delivers to a later listener when an earlier one unsubscribes mid-pass', () => {
    setupProjects();
    mockAppState.activeProjectId = 'p2';
    init();
    const cb2 = vi.fn();
    const off = onChange(() => off());
    onChange(cb2);

    simulateStatusChange('s1', 'working');
    simulateStatusChange('s1', 'waiting');
    flushRaf();

    expect(cb2).toHaveBeenCalledTimes(1);
  });

  it('clears unread when the active session of the active project changes to an unread one', async () => {
    setupProjects();
    mockAppState.activeProjectId = 'p2';
    init();

    simulateStatusChange('s1', 'working');
    simulateStatusChange('s1', 'waiting');
    simulateStatusChange('s2', 'working');
    simulateStatusChange('s2', 'waiting');
    mockAppState.activeProjectId = 'p1';
    const listener = vi.fn();
    onChange(listener);
    fireAppStateEvent('session-changed');
    await flush();
    expect(isUnread('s1')).toBe(false);
    expect(listener).toHaveBeenCalled();
  });

  it('session-changed handler is a no-op when active session is not unread', async () => {
    setupProjects();
    mockAppState.activeProjectId = 'p1';
    init();
    const listener = vi.fn();
    onChange(listener);
    fireAppStateEvent('session-changed');
    await flush();
    expect(listener).not.toHaveBeenCalled();
  });

  it('clears unread when switching to a project whose active session is unread', async () => {
    setupProjects();
    mockAppState.activeProjectId = 'p2';
    init();

    simulateStatusChange('s1', 'working');
    simulateStatusChange('s1', 'waiting');
    expect(hasUnreadInProject('p1')).toBe(true);

    // Sidebar project click: setActiveProject emits only 'project-changed'.
    mockAppState.activeProjectId = 'p1';
    const listener = vi.fn();
    onChange(listener);
    fireAppStateEvent('project-changed');
    await flush();

    expect(isUnread('s1')).toBe(false);
    // The sidebar's own predicate — this is what kept the name accent-coloured.
    expect(hasUnreadInProject('p1')).toBe(false);
    expect(listener).toHaveBeenCalled();
  });

  it('does not clear the outgoing session when a project switch then selects another one', async () => {
    // Active Sessions panel / notification click: setActiveProject THEN
    // setActiveSession. At 'project-changed' time p1.activeSessionId is still s1,
    // which the user never sees — only s3 is actually brought on screen.
    setupProjects();
    mockAppState.projects[0].sessions.push({ id: 's3', name: 'Session 3', providerId: 'claude' });
    mockAppState.activeProjectId = 'p2';
    init();

    for (const id of ['s1', 's3']) {
      simulateStatusChange(id, 'working');
      simulateStatusChange(id, 'waiting');
    }

    mockAppState.activeProjectId = 'p1';
    fireAppStateEvent('project-changed');
    mockAppState.projects[0].activeSessionId = 's3';
    fireAppStateEvent('session-changed');
    await flush();

    expect(isUnread('s3')).toBe(false); // brought on screen
    expect(isUnread('s1')).toBe(true);  // never shown — must stay unread
  });

  it('does not clear a CLI session when a project switch opens a non-CLI tab', async () => {
    // openKanbanTab/openTeamTab: setActiveProject, then activate a tab that is
    // not the CLI session that was active in that project.
    setupProjects();
    mockAppState.activeProjectId = 'p2';
    init();

    simulateStatusChange('s1', 'working');
    simulateStatusChange('s1', 'waiting');

    mockAppState.activeProjectId = 'p1';
    fireAppStateEvent('project-changed');
    mockAppState.projects[0].sessions.push({ id: 'kanban-1', name: 'Board', providerId: 'claude' });
    mockAppState.projects[0].activeSessionId = 'kanban-1';
    fireAppStateEvent('session-changed');
    await flush();

    expect(isUnread('s1')).toBe(true);
  });

  it('project-changed leaves unread sessions that are not the active one', async () => {
    setupProjects();
    mockAppState.projects[0].sessions.push({ id: 's3', name: 'Session 3', providerId: 'claude' });
    mockAppState.activeProjectId = null;
    init();

    simulateStatusChange('s3', 'working');
    simulateStatusChange('s3', 'waiting');

    mockAppState.activeProjectId = 'p1';
    fireAppStateEvent('project-changed');
    await flush();

    expect(isUnread('s3')).toBe(true);
  });

  it('project-changed handler is a no-op when the active session is not unread', async () => {
    setupProjects();
    mockAppState.activeProjectId = 'p1';
    init();
    const listener = vi.fn();
    onChange(listener);
    fireAppStateEvent('project-changed');
    await flush();
    expect(listener).not.toHaveBeenCalled();
  });

  it('project-changed handler tolerates no active project / no active session', async () => {
    mockAppState.projects = [
      { id: 'p1', name: 'Project 1', directory: '/tmp/p1', sessions: [], activeSessionId: null },
    ];
    mockAppState.activeProjectId = null;
    init();
    const listener = vi.fn();
    onChange(listener);
    fireAppStateEvent('project-changed');
    await flush();
    mockAppState.activeProjectId = 'p1';
    fireAppStateEvent('project-changed');
    await flush();
    expect(listener).not.toHaveBeenCalled();
  });

  it('session-removed handler removes the matching session from unread set', () => {
    setupProjects();
    mockAppState.activeProjectId = 'p2';
    init();

    simulateStatusChange('s1', 'working');
    simulateStatusChange('s1', 'waiting');
    expect(isUnread('s1')).toBe(true);

    fireAppStateEvent('session-removed', { sessionId: 's1' });
    expect(isUnread('s1')).toBe(false);
  });

  it('session-removed handler ignores missing/malformed payloads', () => {
    setupProjects();
    mockAppState.activeProjectId = 'p2';
    init();
    simulateStatusChange('s1', 'working');
    simulateStatusChange('s1', 'waiting');
    expect(isUnread('s1')).toBe(true);
    fireAppStateEvent('session-removed');
    fireAppStateEvent('session-removed', {});
    expect(isUnread('s1')).toBe(true);
  });

  it('removeSession for a session that was never unread does not notify listeners', () => {
    setupProjects();
    mockAppState.activeProjectId = 'p2';
    init();
    const cb = vi.fn();
    onChange(cb);
    removeSession('never-unread');
    expect(cb).not.toHaveBeenCalled();
  });
});

// Todo #44: the visible unread indicator went stale. The set itself was always
// right — the store is state-derived, so coalescing cannot lose an update — the
// defect is in DELIVERY: the only scheduled source was requestAnimationFrame,
// and a page that is not painting (minimized/hidden window, occluded, a
// backgrounded Electron window) never runs rAF callbacks. Notifications land
// exactly there, so every subscriber (tab strip, sidebar, split panes) kept
// rendering from a set it was never told about.
describe('unread-change delivery contract (Todo #44)', () => {
  /**
   * Model the hidden page. `vi.useFakeTimers()` fakes rAF and fires it on
   * `advanceTimersByTime`, which is the opposite of the bug: a
   * minimized/occluded Electron window queues rAF callbacks and never runs
   * them. Re-stub rAF on top of the fake timers as a queue that only the test
   * (via flushRaf) can drain.
   */
  function freezeFrame(): void {
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
  }

  beforeEach(() => {
    vi.useFakeTimers();
    freezeFrame();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('delivers a transition to subscribers with no frame at all (hidden window)', () => {
    setupProjects();
    mockAppState.activeProjectId = 'p2';
    init();
    const cb = vi.fn();
    onChange(cb);

    // The frame never comes: the transition is queued in the frozen rAF.
    simulateStatusChange('s1', 'working');
    simulateStatusChange('s1', 'waiting');
    expect(cb).not.toHaveBeenCalled(); // coalesced, not per-transition

    vi.advanceTimersByTime(100);
    expect(cb).toHaveBeenCalledTimes(1);
    expect(isUnread('s1')).toBe(true);
  });

  it('runs the session-close notification with no frame at all (hidden window)', () => {
    setupProjects();
    mockAppState.activeProjectId = 'p2';
    init();
    const cb = vi.fn();
    onChange(cb);

    simulateStatusChange('s1', 'working');
    simulateStatusChange('s1', 'waiting');
    vi.advanceTimersByTime(100);
    cb.mockClear();

    fireAppStateEvent('session-removed', { sessionId: 's1' });
    vi.advanceTimersByTime(100);
    expect(cb).toHaveBeenCalledTimes(1);
    expect(isUnread('s1')).toBe(false);
  });

  it('keeps one listener pass per burst when the frame and the timer net both land', () => {
    setupProjects();
    mockAppState.activeProjectId = 'p2';
    init();
    const cb = vi.fn();
    onChange(cb);

    for (const id of ['s1', 's2']) {
      simulateStatusChange(id, 'working');
    }
    for (const id of ['s1', 's2']) {
      simulateStatusChange(id, 'waiting');
    }

    vi.advanceTimersByTime(100); // the net delivers
    flushRaf();                  // …then the frame the burst queued arrives too
    expect(cb).toHaveBeenCalledTimes(1); // PA-11: one rebuild per burst, not two
  });

  it('the read path still bypasses the schedule, and absorbs the pending pass', async () => {
    setupProjects();
    mockAppState.activeProjectId = 'p2';
    init();
    const cb = vi.fn();
    onChange(cb);

    simulateStatusChange('s1', 'working');
    simulateStatusChange('s1', 'waiting'); // schedules the frame

    mockAppState.activeProjectId = 'p1';    // user switches to s1
    fireAppStateEvent('session-changed');
    await Promise.resolve();                // microtask: the read
    expect(cb).toHaveBeenCalledTimes(1);
    expect(isUnread('s1')).toBe(false);

    flushRaf(); // the frame the burst queued, arriving late
    vi.advanceTimersByTime(100);
    expect(cb).toHaveBeenCalledTimes(1); // the absorbed pass does not re-notify
  });

  // Review 24db32b8: a read with NO pass pending is that delete's only
  // delivery - the sidebar renders synchronously on project-changed, so a
  // dropped notifyNow leaves the accent lit until an unrelated transition.
  it('a read with nothing pending still delivers (lone transition, late click)', async () => {
    setupProjects();
    mockAppState.activeProjectId = 'p2';
    init();
    const cb = vi.fn();
    onChange(cb);

    simulateStatusChange('s1', 'working');
    simulateStatusChange('s1', 'waiting'); // the lone transition
    flushRaf();                            // its pass runs to completion
    expect(cb).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(100);           // timer net disarmed too
    expect(cb).toHaveBeenCalledTimes(1);

    mockAppState.activeProjectId = 'p1';   // user clicks the project later
    fireAppStateEvent('project-changed');
    await Promise.resolve();               // microtask: the read - sole delivery
    expect(cb).toHaveBeenCalledTimes(2);
    expect(isUnread('s1')).toBe(false);
  });

  it('a subscriber that arrives mid-burst is told about the state it missed', () => {
    setupProjects();
    mockAppState.activeProjectId = 'p2';
    init();

    simulateStatusChange('s1', 'working');
    simulateStatusChange('s1', 'waiting');

    const cb = vi.fn();
    onChange(cb);
    vi.advanceTimersByTime(100);

    // The pending pass is state-derived: the late subscriber (a component that
    // mounted after the notification) sees the new set on the same pass.
    expect(cb).toHaveBeenCalledTimes(1);
    expect(isUnread('s1')).toBe(true);
  });
});
