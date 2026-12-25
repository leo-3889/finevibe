import {
  initSession,
  setHookStatus,
  notifyInterrupt,
  removeSession,
  getStatus,
  noteInspectorEvents,
  noteSessionActivity,
  onChange,
  setBackgroundTasks,
  getBackgroundTasks,
  showsBackgroundWork,
  onBackgroundChange,
  _resetForTesting,
} from './session-activity';

beforeEach(() => {
  _resetForTesting();
});

describe('initSession', () => {
  it('seeds the neutral ready status, not waiting (OPEN-49)', () => {
    initSession('s1');
    expect(getStatus('s1')).toBe('ready');
  });

  it('notifies listeners', () => {
    const cb = vi.fn();
    onChange(cb);
    initSession('s1');
    expect(cb).toHaveBeenCalledWith('s1', 'ready');
  });
});

describe('setHookStatus', () => {
  it('sets working status', () => {
    initSession('s1');
    setHookStatus('s1', 'working');
    expect(getStatus('s1')).toBe('working');
  });

  it('keeps the first status of a session that has not spawned yet', () => {
    // Reversed 2026-12-06. The old contract dropped any event for an unregistered
    // id ("ignore events for sessions not managed by FineVibe"), but the only caller
    // gates on `appState.hasSession` (renderer/index.ts onHookStatus), so an
    // unregistered id means "real session, PTY not started yet" - and that is exactly
    // where the FIRST status of a restored tab or an in-flight spawn was lost. A
    // genuinely unknown id cannot reach here.
    setHookStatus('s1', 'working');
    expect(getStatus('s1')).toBe('working');
  });

  it('SessionStart is ready, and a mid-session one (/clear, compaction) keeps a completed turn', () => {
    initSession('s1');
    setHookStatus('s1', 'ready', 'SessionStart');
    expect(getStatus('s1')).toBe('ready');
    setHookStatus('s1', 'working', 'UserPromptSubmit');
    setHookStatus('s1', 'completed', 'Stop');
    setHookStatus('s1', 'ready', 'SessionStart');
    expect(getStatus('s1')).toBe('completed');
  });

  it('sets completed status', () => {
    initSession('s1');
    setHookStatus('s1', 'completed');
    expect(getStatus('s1')).toBe('completed');
  });

  it('sets input status', () => {
    initSession('s1');
    setHookStatus('s1', 'input');
    expect(getStatus('s1')).toBe('input');
  });

  it('does not overwrite completed with waiting', () => {
    initSession('s1');
    setHookStatus('s1', 'completed');
    setHookStatus('s1', 'waiting');
    expect(getStatus('s1')).toBe('completed');
  });

  it('lets polled (Transcript) waiting overwrite completed', () => {
    initSession('s1');
    setHookStatus('s1', 'completed');
    // A polled tail that moved to error arrives as waiting/'Transcript' — it
    // must NOT be masked by the hook sticky-completed guard.
    setHookStatus('s1', 'waiting', 'Transcript');
    expect(getStatus('s1')).toBe('waiting');
  });

  it('allows working to overwrite completed (new prompt)', () => {
    initSession('s1');
    setHookStatus('s1', 'completed');
    setHookStatus('s1', 'working');
    expect(getStatus('s1')).toBe('working');
  });

  it('does not notify if status unchanged', () => {
    initSession('s1');
    setHookStatus('s1', 'waiting');
    const cb = vi.fn();
    onChange(cb);
    setHookStatus('s1', 'waiting');
    expect(cb).not.toHaveBeenCalled();
  });
});

describe('notifyInterrupt', () => {
  it('transitions from working to waiting', () => {
    initSession('s1');
    setHookStatus('s1', 'working');
    notifyInterrupt('s1');
    expect(getStatus('s1')).toBe('waiting');
  });

  // Esc on a permission prompt / AskUserQuestion / ExitPlanMode ends the turn
  // with no Stop or PostToolUse, so the interrupt is the only way out of 'input'.
  it('clears a pending input prompt', () => {
    initSession('s1');
    setHookStatus('s1', 'input', 'PreToolUse');
    notifyInterrupt('s1');
    expect(getStatus('s1')).toBe('waiting');
  });

  it('does nothing when not in working or input state', () => {
    initSession('s1');
    notifyInterrupt('s1');
    expect(getStatus('s1')).toBe('ready');

    setHookStatus('s1', 'completed');
    notifyInterrupt('s1');
    expect(getStatus('s1')).toBe('completed');
  });

  it('does nothing for unknown session', () => {
    notifyInterrupt('unknown'); // should not throw
    expect(getStatus('unknown')).toBe('stopped');
  });

  it('ignores stale working hooks after interrupt', () => {
    initSession('s1');
    setHookStatus('s1', 'working');
    notifyInterrupt('s1');
    expect(getStatus('s1')).toBe('waiting');

    // A stale PostToolUse 'working' hook arrives after the interrupt
    setHookStatus('s1', 'working', 'PostToolUse');
    expect(getStatus('s1')).toBe('waiting');
  });

  it('allows UserPromptSubmit to override interrupted state', () => {
    initSession('s1');
    setHookStatus('s1', 'working');
    notifyInterrupt('s1');
    expect(getStatus('s1')).toBe('waiting');

    // User submits a new prompt — should clear interrupted and transition to working
    setHookStatus('s1', 'working', 'UserPromptSubmit');
    expect(getStatus('s1')).toBe('working');
  });

  it('lets polled (Transcript) working override interrupted state', () => {
    // pi/pi-bolt/omp have no UserPromptSubmit hook: the polled tail re-emitting
    // 'working' after an append IS the new-prompt signal and must refresh.
    initSession('s1');
    setHookStatus('s1', 'working');
    notifyInterrupt('s1');
    expect(getStatus('s1')).toBe('waiting');

    setHookStatus('s1', 'working', 'Transcript');
    expect(getStatus('s1')).toBe('working');

    // A fresh interrupt still wins; stale non-polled 'working' hooks stay swallowed.
    notifyInterrupt('s1');
    setHookStatus('s1', 'working', 'PostToolUse');
    expect(getStatus('s1')).toBe('waiting');
  });

  it('clears interrupted flag on non-working hook status', () => {
    initSession('s1');
    setHookStatus('s1', 'working');
    notifyInterrupt('s1');

    // CLI fires a definitive 'completed' — clears the interrupted flag
    setHookStatus('s1', 'completed');
    expect(getStatus('s1')).toBe('completed');

    // Now a new 'working' prompt should be accepted again
    setHookStatus('s1', 'working');
    expect(getStatus('s1')).toBe('working');
  });
});

describe('getStatus', () => {
  it('returns stopped for a session with no state entry', () => {
    // 'stopped' means "never started in this run"; a running CLI is `ready`.
    expect(getStatus('unknown')).toBe('stopped');
  });
});

describe('removeSession', () => {
  it('removes session', () => {
    initSession('s1');
    setHookStatus('s1', 'working');
    removeSession('s1');
    expect(getStatus('s1')).toBe('stopped'); // no entry left: never started
  });

  it('does nothing for unknown session', () => {
    initSession('s1');
    setHookStatus('s1', 'working');
    const cb = vi.fn();
    onChange(cb);
    removeSession('unknown'); // must not throw
    // Removal is scoped to the named id — a typo'd id must not drop the
    // tracked session, and no change event may fire.
    expect(getStatus('s1')).toBe('working');
    expect(cb).not.toHaveBeenCalled();
  });
});

describe('onChange unsubscribe', () => {
  it('stops receiving callbacks after unsubscribe', () => {
    initSession('s1');
    const cb = vi.fn();
    const unsub = onChange(cb);

    setHookStatus('s1', 'working');
    expect(cb).toHaveBeenCalledTimes(1);

    unsub();
    setHookStatus('s1', 'waiting');
    expect(cb).toHaveBeenCalledTimes(1); // no new calls after unsub
  });

  it('only removes the specific subscriber', () => {
    initSession('s1');
    const cb1 = vi.fn();
    const cb2 = vi.fn();
    const unsub1 = onChange(cb1);
    onChange(cb2);

    unsub1();
    setHookStatus('s1', 'working');

    expect(cb1).not.toHaveBeenCalled();
    expect(cb2).toHaveBeenCalledTimes(1);
  });
});

// The subagent-aware Stop hook writes `Stop:working` (not `completed`) while it
// believes subagents are in flight. If that signal is wrong the session must
// still eventually complete — these cover the renderer backstop that guarantees it.
describe('Stop-resolved-working fallback', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('completes a session left in working by a Stop, after silence', () => {
    initSession('s1');
    setHookStatus('s1', 'working', 'UserPromptSubmit');
    // A Stop that resolved to working (subagents believed in flight).
    setHookStatus('s1', 'working', 'Stop');
    expect(getStatus('s1')).toBe('working');

    vi.advanceTimersByTime(10 * 60 * 1000);
    expect(getStatus('s1')).toBe('completed');
  });

  it('does not fire the fallback when a real completion arrives first', () => {
    initSession('s1');
    setHookStatus('s1', 'working', 'Stop');
    setHookStatus('s1', 'completed', 'Stop');
    expect(getStatus('s1')).toBe('completed');

    // The completion cancelled the fallback; it must not re-fire later.
    const cb = vi.fn();
    onChange(cb);
    vi.advanceTimersByTime(10 * 60 * 1000);
    expect(cb).not.toHaveBeenCalled();
    expect(getStatus('s1')).toBe('completed');
  });

  it('is cancelled by ongoing subagent activity (a later working hook)', () => {
    initSession('s1');
    setHookStatus('s1', 'working', 'Stop');
    // A subagent tool finishes: PostToolUse working — activity, resets the timer.
    vi.advanceTimersByTime(9 * 60 * 1000);
    setHookStatus('s1', 'working', 'PostToolUse');
    // Original 10-min mark passes without a fire because it was reset.
    vi.advanceTimersByTime(2 * 60 * 1000);
    expect(getStatus('s1')).toBe('working');
  });

  it('only arms for Stop, not for a plain working hook', () => {
    initSession('s1');
    setHookStatus('s1', 'working', 'PostToolUse');
    vi.advanceTimersByTime(10 * 60 * 1000);
    expect(getStatus('s1')).toBe('working');
  });

  it('is cleared when the session is removed before firing', () => {
    initSession('s1');
    setHookStatus('s1', 'working', 'Stop');
    removeSession('s1');
    vi.advanceTimersByTime(10 * 60 * 1000);
    expect(getStatus('s1')).toBe('stopped');
  });

  // Live PTY output (a spinner redraw during one long tool call) is activity
  // too: the fallback must fire only after a FULL 10 min of silence, counted
  // from the last PTY chunk, not from the Stop.
  it('defers past the 10-min mark while the PTY is still producing output', () => {
    initSession('s1');
    setHookStatus('s1', 'working', 'UserPromptSubmit');
    setHookStatus('s1', 'working', 'Stop');
    vi.advanceTimersByTime(9 * 60 * 1000);
    noteSessionActivity('s1'); // spinner redraw at the 9-min mark
    vi.advanceTimersByTime(60 * 1000); // past the original 10-min mark
    expect(getStatus('s1')).toBe('working');
    vi.advanceTimersByTime(9 * 60 * 1000); // deferred window, still 1 min short
    expect(getStatus('s1')).toBe('working');
    vi.advanceTimersByTime(60 * 1000); // a full 10 min of silence since the last chunk
    expect(getStatus('s1')).toBe('completed');
  });

  it('completes at 10 min when no PTY output arrived inside the window', () => {
    initSession('s1');
    noteSessionActivity('s1'); // last output 11 min before the Stop
    vi.advanceTimersByTime(11 * 60 * 1000);
    setHookStatus('s1', 'working', 'Stop');
    vi.advanceTimersByTime(10 * 60 * 1000);
    expect(getStatus('s1')).toBe('completed');
  });

  it('noteSessionActivity is a no-op for an unknown session', () => {
    noteSessionActivity('ghost'); // must not throw or seed a session
    expect(getStatus('ghost')).toBe('stopped');
  });

  it('drops the timestamp when the session is removed', () => {
    initSession('s1');
    noteSessionActivity('s1');
    removeSession('s1');
    // A removed session can no longer record activity, and none is kept:
    // the entry cannot outlive the session that owns it.
    noteSessionActivity('s1');
    expect(getStatus('s1')).toBe('stopped');
  });
});

// The tick (✓) is a lie while the session is still waiting on children: the
// glyph must stay '…' until the last subagent stops, on every surface, because
// every surface reads this module's status.
describe('in-flight subagents suppress completed', () => {
  const ev = (type: string, agent_id?: string) =>
    ({ type, timestamp: 0, hookEvent: '', agent_id } as never);

  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('holds completed while a subagent runs and releases it on stop', () => {
    initSession('s1');
    setHookStatus('s1', 'working', 'UserPromptSubmit');
    noteInspectorEvents('s1', [ev('subagent_start', 'A')]);
    setHookStatus('s1', 'completed', 'Transcript');
    expect(getStatus('s1')).toBe('working');

    noteInspectorEvents('s1', [ev('subagent_stop', 'A')]);
    expect(getStatus('s1')).toBe('completed');
  });

  it('waits for every child in a parallel batch', () => {
    initSession('s1');
    setHookStatus('s1', 'working');
    noteInspectorEvents('s1', [ev('subagent_start', 'A'), ev('subagent_start', 'B')]);
    setHookStatus('s1', 'completed');
    noteInspectorEvents('s1', [ev('subagent_stop', 'A')]);
    expect(getStatus('s1')).toBe('working');
    noteInspectorEvents('s1', [ev('subagent_stop', 'B')]);
    expect(getStatus('s1')).toBe('completed');
  });

  it('a stop without an id ends one start without an id', () => {
    initSession('s1');
    setHookStatus('s1', 'working');
    noteInspectorEvents('s1', [ev('subagent_start', 'A'), ev('subagent_start'), ev('subagent_stop', 'A'), ev('subagent_start')]);
    setHookStatus('s1', 'completed');
    noteInspectorEvents('s1', [ev('subagent_stop')]);
    expect(getStatus('s1')).toBe('working');
    noteInspectorEvents('s1', [ev('subagent_stop')]);
    expect(getStatus('s1')).toBe('completed');
  });

  it('a lost SubagentStop cannot wedge the session: the backstop completes it', () => {
    initSession('s1');
    setHookStatus('s1', 'working');
    noteInspectorEvents('s1', [ev('subagent_start', 'A')]);
    setHookStatus('s1', 'completed');
    vi.advanceTimersByTime(10 * 60 * 1000);
    expect(getStatus('s1')).toBe('completed');
  });

  // The in-flight release does not clear the Stop fallback, so the defer branch
  // must re-arm only while the session is still 'working'.
  it('does not cycle the deferred timer once the session completed', () => {
    initSession('s1');
    noteInspectorEvents('s1', [ev('subagent_start', 'A')]);
    setHookStatus('s1', 'working', 'Stop'); // arms the fallback (completed held)
    setHookStatus('s1', 'completed', 'Transcript'); // in-flight: held back as working
    expect(getStatus('s1')).toBe('working');

    noteInspectorEvents('s1', [ev('subagent_stop', 'A')]); // last child stops
    expect(getStatus('s1')).toBe('completed');

    const cb = vi.fn();
    onChange(cb);
    vi.advanceTimersByTime(5 * 60 * 1000);
    noteSessionActivity('s1'); // spinner at the 5-min mark
    vi.advanceTimersByTime(10 * 60 * 1000); // past the armed checkpoint
    expect(cb).not.toHaveBeenCalled();
    // The checkpoint deferred and dropped the timer instead of cycling it.
    expect(vi.getTimerCount()).toBe(0);
    expect(getStatus('s1')).toBe('completed');
  });

  it('a parent stop event clears a stale child set', () => {
    initSession('s1');
    setHookStatus('s1', 'working');
    noteInspectorEvents('s1', [ev('subagent_start', 'A')]);
    noteInspectorEvents('s1', [ev('stop')]);
    setHookStatus('s1', 'completed');
    expect(getStatus('s1')).toBe('completed');
  });

  it('is scoped per session and cleared on init/remove', () => {
    initSession('s1');
    initSession('s2');
    setHookStatus('s1', 'working');
    setHookStatus('s2', 'working');
    noteInspectorEvents('s1', [ev('subagent_start', 'A')]);

    setHookStatus('s2', 'completed');
    expect(getStatus('s2')).toBe('completed');

    initSession('s1');
    setHookStatus('s1', 'working');
    setHookStatus('s1', 'completed');
    expect(getStatus('s1')).toBe('completed');
  });
});

describe('background tasks', () => {
  const shell = { type: 'shell', description: 'npm run dev' };

  it('marks background work only once the turn is over', () => {
    initSession('s1');
    setHookStatus('s1', 'working');
    setBackgroundTasks('s1', [shell]);
    expect(showsBackgroundWork('s1')).toBe(false);
    setHookStatus('s1', 'completed', 'Stop');
    expect(showsBackgroundWork('s1')).toBe(true);
    expect(getBackgroundTasks('s1')).toEqual([shell]);
  });

  it('hides the previous turn\'s list once a new turn asks for input or is interrupted', () => {
    initSession('s1');
    setHookStatus('s1', 'completed', 'Stop');
    setBackgroundTasks('s1', [shell]);
    setHookStatus('s1', 'working', 'UserPromptSubmit');
    setHookStatus('s1', 'input', 'PermissionRequest');
    expect(showsBackgroundWork('s1')).toBe(false);
    notifyInterrupt('s1');
    expect(showsBackgroundWork('s1')).toBe(false);
  });

  it('clears on an empty list, notifying only on change', () => {
    initSession('s1');
    setHookStatus('s1', 'completed', 'Stop');
    const cb = vi.fn();
    onBackgroundChange(cb);
    setBackgroundTasks('s1', [shell]);
    setBackgroundTasks('s1', [{ ...shell }]);
    expect(cb).toHaveBeenCalledTimes(1);
    setBackgroundTasks('s1', []);
    expect(cb).toHaveBeenCalledTimes(2);
    expect(getBackgroundTasks('s1')).toEqual([]);
  });

  it('stays quiet about changes nobody can see mid-turn', () => {
    initSession('s1');
    setHookStatus('s1', 'working');
    const cb = vi.fn();
    onBackgroundChange(cb);
    setBackgroundTasks('s1', [shell]);
    expect(cb).not.toHaveBeenCalled();
    expect(getBackgroundTasks('s1')).toEqual([shell]);
  });

  it('drops the work when the CLI exits, and ignores unknown sessions', () => {
    initSession('s1');
    setHookStatus('s1', 'completed', 'Stop');
    setBackgroundTasks('s1', [shell]);
    removeSession('s1');
    expect(getBackgroundTasks('s1')).toEqual([]);
    expect(showsBackgroundWork('s1')).toBe(false);

    setBackgroundTasks('ghost', [shell]);
    expect(getBackgroundTasks('ghost')).toEqual([]);
  });

  it('starts empty for a re-initialised session', () => {
    initSession('s1');
    setBackgroundTasks('s1', [shell]);
    initSession('s1');
    expect(getBackgroundTasks('s1')).toEqual([]);
  });
});
