// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../state.js', () => ({
  appState: {
    projects: [] as unknown[],
    profiles: [] as unknown[],
  },
}));
vi.mock('../log.js', () => ({ rlog: vi.fn() }));
vi.mock('./terminal-pane.js', () => ({
  createTerminalPane: vi.fn(),
  getTerminalInstance: vi.fn(),
  spawnTerminal: vi.fn(),
}));

const dataListeners = new Set<(id: string, data: string) => void>();
const exitListeners = new Set<(id: string) => void>();

/** Push PTY output / exit for one session, as preload's `pty` surface does. */
function emitData(id: string): void {
  for (const listener of [...dataListeners]) listener(id, 'output');
}
function emitExit(id: string): void {
  for (const listener of [...exitListeners]) listener(id);
}

async function setup() {
  vi.resetModules();
  dataListeners.clear();
  exitListeners.clear();
  (window as any).finevibe = {
    pty: {
      onData: (cb: (id: string, data: string) => void) => {
        dataListeners.add(cb);
        return () => dataListeners.delete(cb);
      },
      onExit: (cb: (id: string) => void) => {
        exitListeners.add(cb);
        return () => exitListeners.delete(cb);
      },
    },
  };
  const state = (await import('../state.js')) as any;
  const terminal = (await import('./terminal-pane.js')) as any;
  const preload = (await import('./tab-preload.js')) as any;
  vi.clearAllMocks();
  state.appState.projects = [];
  state.appState.profiles = [];
  const log = (await import('../log.js')) as any;
  return { appState: state.appState, terminal, preload, rlog: log.rlog };
}

/**
 * Three starred tabs (queue order s3, s2, s1) whose spawns resolve at once with
 * a live PTY, so only the readiness wait can hold the third one back.
 */
async function setupBootingTabs() {
  vi.useFakeTimers();
  const ctx = await setup();
  ctx.appState.projects = [project('p1', true, [
    session('s1', 'cli-1', '2024-01-01'),
    session('s2', 'cli-2', '2024-02-01'),
    session('s3', 'cli-3', '2024-03-01'),
  ])];
  const instances: Record<string, any> = {};
  ctx.terminal.getTerminalInstance.mockImplementation((id: string) => instances[id]);
  ctx.terminal.createTerminalPane.mockImplementation((id: string) => {
    instances[id] = { spawned: false, exited: false, ptyReady: false };
  });
  ctx.terminal.spawnTerminal.mockImplementation(async (id: string) => {
    Object.assign(instances[id], { spawned: true, ptyReady: true });
  });
  const spawned = () => ctx.terminal.spawnTerminal.mock.calls.map((call: unknown[]) => call[0]);
  return { ...ctx, instances, spawned };
}

function session(id: string, cliSessionId: string | null, createdAt: string, extra: Record<string, unknown> = {}) {
  return { id, name: id, cliSessionId, createdAt, ...extra } as any;
}

function project(id: string, favorite: boolean, sessions: any[], activeSessionId: string | null = null) {
  return {
    id,
    name: id,
    path: `/${id}`,
    favorite,
    sessions,
    activeSessionId,
    layout: { mode: 'tabs', splitPanes: [], splitDirection: 'horizontal' },
  } as any;
}

afterEach(() => {
  vi.useRealTimers();
  delete (window as any).finevibe;
});

describe('starred tab preload', () => {
  it('selects only starred CLI sessions with cliSessionId, active first then newest', async () => {
    const { appState, preload } = await setup();
    const p1 = project('p1', true, [
      session('s1', 'cli-1', '2024-01-01'),
      session('s2', 'cli-2', '2024-03-01'),
      session('s3', 'cli-3', '2024-02-01'),
      session('s4', null, '2024-04-01'),
      session('s5', 'cli-5', '2024-05-01', { type: 'kanban' }),
    ], 's2');
    const p2 = project('p2', false, [session('s6', 'cli-6', '2024-01-01')]);
    const p3 = project('p3', true, [session('s7', 'cli-7', '2024-01-01')]);
    appState.projects = [p1, p2, p3];

    expect(preload.selectStarredTabPreloadTargets(appState.projects)).toEqual([
      { projectId: 'p1', sessionId: 's2' },
      { projectId: 'p1', sessionId: 's3' },
      { projectId: 'p1', sessionId: 's1' },
      { projectId: 'p3', sessionId: 's7' },
    ]);
  });

  it('does not truncate targets; concurrency is bounded by the queue', async () => {
    const { appState, preload } = await setup();
    const sessions = Array.from({ length: 20 }, (_, i) =>
      session(`s${i}`, `cli-${i}`, `2024-01-${String(i + 1).padStart(2, '0')}`),
    );
    appState.projects = [project('p1', true, sessions)];
    expect(preload.selectStarredTabPreloadTargets(appState.projects)).toHaveLength(20);
  });

  it('creates panes with renderLayout arguments and spawns only selected sessions', async () => {
    const { appState, terminal, preload } = await setup();
    appState.profiles = [{ id: 'profile-1', providerId: 'claude', configDir: '/config/one' }];
    const p1 = project('p1', true, [
      session('s1', 'cli-1', '2024-01-01', {
        providerId: 'claude',
        profileId: 'profile-1',
        args: '--foo',
        envVars: 'A=1',
        resumeSourceSessionId: 'source-1',
      }),
      session('s2', null, '2024-02-01'),
      session('s3', 'cli-3', '2024-03-01', { type: 'kanban' }),
    ]);
    const p2 = project('p2', false, [session('s4', 'cli-4', '2024-01-01')]);
    appState.projects = [p1, p2];
    terminal.getTerminalInstance.mockReturnValue(undefined);
    terminal.spawnTerminal.mockResolvedValue(undefined);
    terminal.createTerminalPane.mockReturnValue({});

    await preload.runStarredTabPreload();

    expect(terminal.createTerminalPane).toHaveBeenCalledTimes(1);
    expect(terminal.createTerminalPane).toHaveBeenCalledWith(
      's1', '/p1', 'cli-1', true, '--foo', 'claude', 'p1', 'A=1', '/config/one', 'source-1',
    );
    expect(terminal.spawnTerminal).toHaveBeenCalledTimes(1);
    expect(terminal.spawnTerminal).toHaveBeenCalledWith('s1');
  });

  it('skips spawned/exited instances and reuses an unspawned instance', async () => {
    const { appState, terminal, preload } = await setup();
    appState.projects = [project('p1', true, [
      session('s1', 'cli-1', '2024-01-01'),
      session('s2', 'cli-2', '2024-02-01'),
      session('s3', 'cli-3', '2024-03-01'),
    ])];
    const instances: Record<string, any> = {
      s1: { spawned: true, exited: false },
      s2: { spawned: false, exited: true },
      s3: { spawned: false, exited: false },
    };
    terminal.getTerminalInstance.mockImplementation((id: string) => instances[id]);
    terminal.spawnTerminal.mockResolvedValue(undefined);

    await preload.runStarredTabPreload();

    expect(terminal.spawnTerminal).toHaveBeenCalledTimes(1);
    expect(terminal.spawnTerminal).toHaveBeenCalledWith('s3');
    expect(terminal.createTerminalPane).not.toHaveBeenCalled();
  });

  it('limits concurrency to two and re-checks favorite before each queued target', async () => {
    const { appState, terminal, preload } = await setup();
    const sessions = Array.from({ length: 5 }, (_, i) => session(`s${i}`, `cli-${i}`, `2024-01-0${i + 1}`));
    appState.projects = [project('p1', true, sessions)];
    terminal.getTerminalInstance.mockReturnValue(undefined);
    terminal.createTerminalPane.mockReturnValue({});

    const pending: Array<() => void> = [];
    terminal.spawnTerminal.mockImplementation(() => new Promise<void>((resolve) => {
      pending.push(resolve);
    }));

    const run = preload.runStarredTabPreload();
    expect(terminal.spawnTerminal).toHaveBeenCalledTimes(2);

    // Unstar before the remaining targets reach their queue turn.
    appState.projects[0].favorite = false;
    for (const resolve of pending.splice(0)) resolve();
    await run;

    expect(terminal.spawnTerminal).toHaveBeenCalledTimes(2);
  });

  it('holds a slot after the spawn until the CLI printed and went quiet', async () => {
    const { preload, spawned, rlog } = await setupBootingTabs();
    const quiet = preload.STARRED_TAB_PRELOAD_QUIET_MS;
    const run = preload.runStarredTabPreload();
    await vi.advanceTimersByTimeAsync(quiet * 2);
    // Both PTYs are up but silent: spawned is not ready.
    expect(spawned()).toEqual(['s3', 's2']);

    // Each chunk restarts the quiet window; another session's output is ignored.
    emitData('s3');
    await vi.advanceTimersByTimeAsync(quiet - 1);
    emitData('s3');
    emitData('unrelated');
    await vi.advanceTimersByTimeAsync(quiet - 1);
    expect(spawned()).toEqual(['s3', 's2']);
    await vi.advanceTimersByTimeAsync(1);
    expect(spawned()).toEqual(['s3', 's2', 's1']);

    emitExit('s2');
    emitExit('s1');
    await run;
    expect(rlog).not.toHaveBeenCalled();
    expect(dataListeners.size + exitListeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('releases a slot at once when the CLI exits', async () => {
    const { preload, spawned } = await setupBootingTabs();
    const run = preload.runStarredTabPreload();
    await vi.advanceTimersByTimeAsync(0);
    emitExit('unrelated');
    await vi.advanceTimersByTimeAsync(0);
    expect(spawned()).toEqual(['s3', 's2']);
    emitExit('s2');
    await vi.advanceTimersByTimeAsync(0);
    expect(spawned()).toEqual(['s3', 's2', 's1']);
    emitExit('s3');
    emitExit('s1');
    await run;
  });

  it('releases a silent or never-quiet CLI at the ready timeout', async () => {
    const { preload, spawned } = await setupBootingTabs();
    const timeout = preload.STARRED_TAB_PRELOAD_READY_TIMEOUT_MS;
    const run = preload.runStarredTabPreload();
    // s3 prints forever, s2 never prints.
    const chatter = setInterval(() => emitData('s3'), 1000);
    await vi.advanceTimersByTimeAsync(timeout - 1);
    expect(spawned()).toEqual(['s3', 's2']);
    await vi.advanceTimersByTimeAsync(1);
    expect(spawned()).toEqual(['s3', 's2', 's1']);
    clearInterval(chatter);
    emitExit('s1');
    await run;
  });

  it('does not hold a slot for a spawn that failed or threw', async () => {
    const { terminal, preload, spawned, rlog } = await setupBootingTabs();
    // spawnTerminal swallows a rejected pty:create and leaves ptyReady false.
    terminal.spawnTerminal.mockImplementation(async (id: string) => {
      if (id === 's2') throw new Error('boom');
    });
    await preload.runStarredTabPreload();
    expect(spawned()).toEqual(['s3', 's2', 's1']);
    expect(rlog).toHaveBeenCalledTimes(1);
    expect(dataListeners.size + exitListeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('startStarredTabPreload schedules once off the boot path', async () => {
    vi.useFakeTimers();
    const { appState, terminal, preload } = await setup();
    appState.projects = [project('p1', true, [session('s1', 'cli-1', '2024-01-01')])];
    terminal.getTerminalInstance.mockReturnValue(undefined);
    terminal.spawnTerminal.mockResolvedValue(undefined);
    terminal.createTerminalPane.mockReturnValue({});

    preload.startStarredTabPreload();
    preload.startStarredTabPreload();
    expect(terminal.spawnTerminal).not.toHaveBeenCalled();

    await vi.runAllTimersAsync();
    expect(terminal.spawnTerminal).toHaveBeenCalledTimes(1);
  });
});
