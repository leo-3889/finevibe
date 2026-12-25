import { describe, it, expect, vi } from 'vitest';

vi.mock('../session-cost.js', () => ({ restoreCost: vi.fn() }));
vi.mock('../session-context.js', () => ({ restoreContext: vi.fn() }));

import { serializeForSave, hydrateLoadedState, PREDEFINED_CACHE_PERSIST_MAX_AGE_MS, PREDEFINED_CACHE_PERSIST_MAX_SUGGESTIONS } from './persistence.js';
import type { PersistedState, Preferences, SessionRecord } from '../../shared/types.js';

function baseState(session: Partial<SessionRecord>): PersistedState {
  return {
    version: 1,
    activeProjectId: 'p1',
    preferences: {} as PersistedState['preferences'],
    projects: [
      {
        id: 'p1',
        name: 'Proj',
        path: '/p',
        activeSessionId: 's1',
        layout: { mode: 'tabs', splitPanes: [], splitDirection: 'horizontal' },
        sessions: [{ id: 's1', name: 'S', cliSessionId: null, createdAt: '0', ...session }],
      },
    ],
  };
}

describe('serializeForSave', () => {
  it('preserves the sticky profileId on sessions (resume must reuse the config dir)', () => {
    const out = serializeForSave(baseState({ profileId: 'work' }));
    expect(out.projects[0].sessions[0].profileId).toBe('work');
  });

  it('strips the transient pending prompts', () => {
    const out = serializeForSave(baseState({ profileId: 'work', pendingInitialPrompt: 'hi', pendingSystemPrompt: 'sys' }));
    const s = out.projects[0].sessions[0];
    expect(s.profileId).toBe('work');
    expect(s.pendingInitialPrompt).toBeUndefined();
    expect(s.pendingSystemPrompt).toBeUndefined();
  });

  it('strips per-session envVars — typed secrets must not reach disk (P2-101)', () => {
    const out = serializeForSave(
      baseState({ envVars: 'ANTHROPIC_API_KEY=sk-ant-secret\nFOO=bar' }), // pii-allow: synthetic key fixture
    );
    const s = out.projects[0].sessions[0];
    expect('envVars' in s).toBe(false);
  });

  it('keeps project.defaultEnv — the keep-env UX is an explicit opt-in (P2-101)', () => {
    const state = baseState({ envVars: 'ANTHROPIC_API_KEY=sk-ant-secret' }); // pii-allow: synthetic key fixture
    state.projects[0].defaultEnv = 'FOO=bar';
    const out = serializeForSave(state);
    expect(out.projects[0].defaultEnv).toBe('FOO=bar');
    expect('envVars' in out.projects[0].sessions[0]).toBe(false);
  });

  it('preserves cliSessionId through a serialize → hydrate round trip (resume depends on it)', () => {
    const out = serializeForSave(baseState({ cliSessionId: 'cli-42' }));
    hydrateLoadedState(out, {} as Preferences);
    expect(out.projects[0].sessions[0].cliSessionId).toBe('cli-42');
  });

  it('passes the top-level profiles array through unchanged', () => {
    const state = baseState({});
    state.profiles = [{ id: 'work', name: 'Work', providerId: 'claude', configDir: '/cfg/work', managed: true, createdAt: 0 }];
    const out = serializeForSave(state);
    expect(out.profiles).toEqual(state.profiles);
  });

  it('round-trips project.favorite through serialize → JSON → hydrate', () => {
    // The whole favorite contract: the field must survive the persist path
    // (serializeForSave spreads projects, sanitizePersistedState filters only
    // preferences) and the load path (hydrate normalizes, never strips).
    const state = baseState({});
    state.projects[0].favorite = true;
    const round = JSON.parse(JSON.stringify(serializeForSave(state))) as PersistedState;
    hydrateLoadedState(round, {} as Preferences);
    expect(round.projects[0].favorite).toBe(true);
  });

  it('leaves a project record without `favorite` key-free (old state.json loads unchanged)', () => {
    const round = JSON.parse(JSON.stringify(serializeForSave(baseState({})))) as PersistedState;
    hydrateLoadedState(round, {} as Preferences);
    expect('favorite' in round.projects[0]).toBe(false);
  });
});

describe('serializeForSave predefined-cache eviction (C4TM-07)', () => {
  const suggestions = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      id: `s${i}`, name: `S${i}`, role: 'r', systemPrompt: 'p', source: 'custom' as const, createdAt: 0, updatedAt: 0,
    }));
  function stateWithCache(fetchedAt: number, count: number): PersistedState {
    const state = baseState({});
    state.team = { members: [], predefinedCache: { fetchedAt, suggestions: suggestions(count) } };
    return state;
  }

  it('drops a cache older than the persist age bound', () => {
    const out = serializeForSave(stateWithCache(Date.now() - PREDEFINED_CACHE_PERSIST_MAX_AGE_MS - 1, 5));
    expect(out.team?.predefinedCache).toBeUndefined();
  });

  it('keeps a fresh cache', () => {
    const out = serializeForSave(stateWithCache(Date.now(), 5));
    expect(out.team?.predefinedCache?.suggestions).toHaveLength(5);
  });

  it('caps a fresh oversized corpus at the persist suggestion cap', () => {
    const out = serializeForSave(stateWithCache(Date.now(), 500));
    expect(out.team?.predefinedCache?.suggestions).toHaveLength(PREDEFINED_CACHE_PERSIST_MAX_SUGGESTIONS);
    expect(out.team?.predefinedCache?.suggestions[0].id).toBe('s0');
  });

  it('leaves a cache-less team untouched', () => {
    const state = baseState({});
    state.team = { members: [] };
    const out = serializeForSave(state);
    expect(out.team).toEqual({ members: [] });
    expect('predefinedCache' in (out.team ?? {})).toBe(false);
  });

  it('never mutates the in-memory state (the live cache keeps serving the picker)', () => {
    const state = stateWithCache(Date.now() - 25 * 60 * 60 * 1000, 500);
    serializeForSave(state);
    expect(state.team?.predefinedCache?.suggestions).toHaveLength(500);
  });
});

describe('hydrateLoadedState', () => {
  it('migrates the legacy global defaultProfileId to the provider global default', () => {
    const state = baseState({});
    state.profiles = [{ id: 'work', name: 'Work', providerId: 'pi', configDir: '/cfg/work', managed: true, createdAt: 0 }];
    (state.preferences as { defaultProfileId?: string }).defaultProfileId = 'work';

    hydrateLoadedState(state, {} as Preferences);

    expect(state.preferences!.defaultProfiles).toEqual({ pi: 'work' });
    expect((state.preferences as { defaultProfileId?: string }).defaultProfileId).toBeUndefined();
  });

  it('drops a dangling legacy defaultProfileId', () => {
    const state = baseState({});
    (state.preferences as { defaultProfileId?: string }).defaultProfileId = 'gone';

    hydrateLoadedState(state, {} as Preferences);

    expect(state.preferences!.defaultProfiles).toBeUndefined();
    expect((state.preferences as { defaultProfileId?: string }).defaultProfileId).toBeUndefined();
  });

  it('fills sidebarViews keys missing from an older save with defaults', () => {
    const state = baseState({});
    // Pre-discussions/activeSessions save: the object exists but lacks newer keys.
    state.preferences = {
      sidebarViews: { gitPanel: false, sessionHistory: true, discussions: false, fileTree: true },
    } as unknown as PersistedState['preferences'];

    hydrateLoadedState(state, {
      sidebarViews: { gitPanel: true, sessionHistory: true, discussions: true, fileTree: true, activeSessions: true },
    } as Preferences);

    expect(state.preferences!.sidebarViews).toEqual({
      gitPanel: false,
      sessionHistory: true,
      discussions: false,
      fileTree: true,
      activeSessions: true,
    });
  });

  it('fills activeSessionStatuses keys missing from an older save with defaults', () => {
    const state = baseState({});
    // A partial object reads a missing sub-key as false in the panel resolver,
    // which would silently switch those rows off. The four-key shape is what
    // the first status filter wrote, before `ready`/`stopped` became listable.
    state.preferences = {
      activeSessionStatuses: { working: true, waiting: false, input: true, completed: true },
    } as unknown as PersistedState['preferences'];

    hydrateLoadedState(state, {
      activeSessionStatuses: { working: false, waiting: false, input: true, completed: true, ready: false, stopped: false },
    } as Preferences);

    expect(state.preferences!.activeSessionStatuses).toEqual({
      working: true,
      waiting: false,
      input: true,
      completed: true,
      // Inherited from the defaults: the save predates the two new statuses, and
      // a missing key would otherwise read as "off" — which happens to be the
      // default here, so the restored view is unchanged.
      ready: false,
      stopped: false,
    });
  });

  it.each([
    ['waiting on: new tabs stay listed', { waiting: true, idle: false }, true],
    ['waiting off: new tabs stay hidden', { waiting: false, idle: true }, false],
    ['an explicit ready choice wins over waiting', { waiting: true, ready: false }, false],
  ])('derives `ready` from an older save and drops `idle` (%s)', (_label, saved, ready) => {
    const state = baseState({});
    state.preferences = { activeSessionStatuses: saved } as unknown as PersistedState['preferences'];
    const defaults = { working: true, waiting: false, input: true, completed: true, ready: false, stopped: false };

    hydrateLoadedState(state, { activeSessionStatuses: defaults } as Preferences);

    expect(state.preferences!.activeSessionStatuses).toEqual({ ...defaults, waiting: saved.waiting, ready });
    expect(state.preferences!.activeSessionStatuses).not.toHaveProperty('idle');
  });

  // The multi-host feature now lives on branch `extract/hosts-standalone`. What
  // still has to hold is that a state.json it wrote is a VALID file: every
  // project and session survives, and none of the retired keys are left in
  // memory or reach the next save. Keys are attached with Object.assign because
  // the types no longer describe them — that is exactly the point of the test.
  it('loads a pre-extraction state.json, keeping records and dropping host keys', () => {
    const state = baseState({});
    Object.assign(state, { hosts: [{ id: 'h1', name: 'lab', host: 'lab.example.com' }] });
    Object.assign(state.preferences!, { activeHostId: 'h1' });
    Object.assign(state.projects[0], { hostId: 'h1' });
    Object.assign(state.projects[0].sessions[0], { hostId: 'h1', sshHost: 'lab.example.com' });
    Object.assign(state.projects[0].sessions[0], { name: 'S' });
    // Profiles carried the same retired keys; this is the only pin for that branch.
    Object.assign(state, { profiles: [{ id: 'work', name: 'Work', providerId: 'claude', configDir: '/c', managed: true, createdAt: 0 }] });
    Object.assign(state.profiles![0], { hostId: 'h1' });

    hydrateLoadedState(state, {} as Preferences);

    expect(state.projects.map((p) => p.id)).toEqual(['p1']);
    expect(state.projects[0].sessions.map((s) => s.id)).toEqual(['s1']);
    expect(Object.hasOwn(state, 'hosts')).toBe(false);
    expect(Object.hasOwn(state.preferences!, 'activeHostId')).toBe(false);
    expect(Object.hasOwn(state.projects[0], 'hostId')).toBe(false);
    expect(Object.hasOwn(state.profiles![0], 'hostId')).toBe(false);
    const session = state.projects[0].sessions[0];
    expect(Object.hasOwn(session, 'hostId')).toBe(false);
    expect(Object.hasOwn(session, 'sshHost')).toBe(false);
    // And the next save stays clean — a reopened app must not resurrect them.
    const resaved = JSON.stringify(serializeForSave(state));
    expect(resaved).not.toContain('hostId');
    expect(resaved).not.toContain('activeHostId');
  });
});

describe('hydrateLoadedState active rows', () => {
  const rows = () => [
    { id: 'a1', name: 'live', providerId: 'claude' as const, cliSessionId: 'cli-1', createdAt: '0', state: 'active' as const, liveSessionId: 's1', cost: null },
    { id: 'a2', name: 'orphan', providerId: 'claude' as const, cliSessionId: 'cli-2', createdAt: '0', state: 'active' as const, liveSessionId: 'gone', cost: null },
  ];

  it('finalizes rows whose tab did not survive, keeps live ones', () => {
    const state = baseState({});
    state.projects[0].sessionHistory = rows();

    hydrateLoadedState(state, {} as Preferences);

    const [live, orphan] = state.projects[0].sessionHistory!;
    expect(live.state).toBe('active');
    expect(orphan.state).toBe('closed');
    expect(orphan.closedAt).toBeTruthy();
  });

  it('prunes closed transcript-missing rows and reports the change', () => {
    const state = baseState({});
    state.projects[0].sessionHistory = [
      { id: 'dead', name: 'gone', providerId: 'claude', cliSessionId: 'cli-1', createdAt: '0', closedAt: '0', state: 'closed', transcriptAvailable: false, cost: null },
      { id: 'ok', name: 'live', providerId: 'claude', cliSessionId: 'cli-2', createdAt: '0', closedAt: '0', state: 'closed', cost: null },
    ];

    expect(hydrateLoadedState(state, {} as Preferences)).toBe(true);
    expect(state.projects[0].sessionHistory!.map((r) => r.id)).toEqual(['ok']);
  });
});

describe('closed-row retention at the persist boundary (OPEN-27)', () => {
  const closedRow = (i: number, overrides: Record<string, unknown> = {}) => ({
    id: `c${i}`,
    name: `row ${i}`,
    providerId: 'claude' as const,
    cliSessionId: `cli-${i}`,
    createdAt: '2026-01-01T00:00:00.000Z',
    closedAt: '2026-01-01T00:00:00.000Z',
    state: 'closed' as const,
    cost: null,
    ...overrides,
  });

  it('trims a 254-row closed archive to the newest 50 at load and reports the prune', () => {
    const state = baseState({});
    state.projects[0].sessionHistory = Array.from({ length: 254 }, (_, i) => closedRow(i));

    expect(hydrateLoadedState(state, {} as Preferences)).toBe(true);
    const kept = state.projects[0].sessionHistory!;
    expect(kept).toHaveLength(50);
    // Newest-last order preserved: the 50 newest closed rows survive.
    expect(kept.map((r) => r.id)).toEqual(Array.from({ length: 50 }, (_, i) => `c${204 + i}`));
  });

  it('keeps bookmarked and live rows beyond the retention window', () => {
    const state = baseState({});
    state.projects[0].sessionHistory = [
      closedRow(0, { bookmarked: true }),
      { id: 'live', name: 'live', providerId: 'claude' as const, cliSessionId: 'cli-live', createdAt: '0', state: 'active' as const, liveSessionId: 's1', cost: null },
      ...Array.from({ length: 100 }, (_, i) => closedRow(10 + i)),
    ];

    hydrateLoadedState(state, {} as Preferences);
    const kept = state.projects[0].sessionHistory!;
    const ids = new Set(kept.map((r) => r.id));
    expect(ids.has('c0')).toBe(true); // bookmarked: exempt
    expect(ids.has('live')).toBe(true); // active with a live tab: exempt
    expect(kept.filter((r) => r.state !== 'active' && !r.bookmarked)).toHaveLength(50);
  });

  it('does not touch an archive already within the window', () => {
    const state = baseState({});
    const history = Array.from({ length: 50 }, (_, i) => closedRow(i));
    state.projects[0].sessionHistory = history;

    expect(hydrateLoadedState(state, {} as Preferences)).toBe(false);
    expect(state.projects[0].sessionHistory).toHaveLength(50);
    expect(state.projects[0].sessionHistory!.map((r) => r.id)).toEqual(history.map((r) => r.id));
  });

  it('serializeForSave bounds the on-disk history without mutating live memory', () => {
    const state = baseState({});
    state.projects[0].sessionHistory = [
      closedRow(0, { bookmarked: true }),
      ...Array.from({ length: 254 }, (_, i) => closedRow(i)),
    ];

    const out = serializeForSave(state);
    const saved = out.projects[0].sessionHistory!;
    const ids = new Set(saved.map((r) => r.id));
    expect(ids.has('c0')).toBe(true); // bookmark exempt
    expect(saved).toHaveLength(51); // 50 newest closed + 1 bookmark
    expect(ids.has('c253')).toBe(true);
    expect(ids.has('c203')).toBe(false);
    // Live memory untouched (the open history panel keeps its rows this session).
    expect(state.projects[0].sessionHistory).toHaveLength(255);
  });

  it('a round-tripped bloated archive stays bounded', () => {
    const state = baseState({});
    state.projects[0].sessionHistory = Array.from({ length: 254 }, (_, i) => closedRow(i));
    const round = JSON.parse(JSON.stringify(serializeForSave(state))) as PersistedState;
    expect(round.projects[0].sessionHistory).toHaveLength(50);
    hydrateLoadedState(round, {} as Preferences);
    expect(round.projects[0].sessionHistory).toHaveLength(50);
  });
});

describe('hydrateLoadedState remote-terminal drop (C5R-01)', () => {
  // Remote-terminal pane instances are created by share-manager only during
  // a live share (split-layout skips the type at hydration), so a
  // resurrected session is a blank dead-end tab on every restart.
  it('drops remote-terminal sessions from the hydrated tab list', () => {
    const state = baseState({});
    state.projects[0].sessions.push({
      id: 'r1', name: 'Remote', type: 'remote-terminal', cliSessionId: null, createdAt: '0',
    });

    hydrateLoadedState(state, {} as Preferences);

    expect(state.projects[0].sessions.map((s) => s.id)).toEqual(['s1']);
  });

  it('finalizes active history rows whose dropped tab was remote-terminal', () => {
    const state = baseState({});
    state.projects[0].sessions.push({
      id: 'r1', name: 'Remote', type: 'remote-terminal', cliSessionId: null, createdAt: '0',
    });
    state.projects[0].sessionHistory = [
      { id: 'h1', name: 'R', providerId: 'claude', cliSessionId: null, createdAt: '0', state: 'active', liveSessionId: 'r1', cost: null },
    ];

    hydrateLoadedState(state, {} as Preferences);

    expect(state.projects[0].sessionHistory![0].state).toBe('closed');
    expect(state.projects[0].sessionHistory![0].closedAt).toBeTruthy();
  });

  it('drops legacy project-tab sessions and repairs activeSessionId off a dropped tab', () => {
    const state = baseState({});
    state.projects[0].sessions.push({
      id: 'pt1', name: 'Legacy', type: 'project-tab' as never, cliSessionId: null, createdAt: '0',
    });
    state.projects[0].activeSessionId = 'pt1';

    hydrateLoadedState(state, {} as Preferences);

    expect(state.projects[0].sessions.map((s) => s.id)).toEqual(['s1']);
    // The active pointer followed the dropped tab, so it must be repaired to
    // the first surviving session (not left dangling).
    expect(state.projects[0].activeSessionId).toBe('s1');
  });

  it('repairs activeSessionId to null when the dropped remote-terminal was the only session', () => {
    const state = baseState({});
    state.projects[0].sessions = [{
      id: 'r1', name: 'Remote', type: 'remote-terminal', cliSessionId: null, createdAt: '0',
    }];
    state.projects[0].activeSessionId = 'r1';

    hydrateLoadedState(state, {} as Preferences);

    expect(state.projects[0].sessions).toHaveLength(0);
    expect(state.projects[0].activeSessionId).toBeNull();
  });

  it('leaves a dangling activeSessionId untouched when unrelated sessions are dropped', () => {
    const state = baseState({});
    state.projects[0].sessions.push({
      id: 'r1', name: 'Remote', type: 'remote-terminal', cliSessionId: null, createdAt: '0',
    });
    state.projects[0].activeSessionId = 'ghost-id';

    hydrateLoadedState(state, {} as Preferences);

    expect(state.projects[0].sessions.map((s) => s.id)).toEqual(['s1']);
    expect(state.projects[0].activeSessionId).toBe('ghost-id');
  });
});

// team-lead-persona-plan M2b / I4: the Done-gate is an additive board key, so its
// persistence contract is “rides the whole-state write, survives hydrate, and
// writes nothing when the board never opted in”.
describe('board leadGate round-trip (I4 Done-gate)', () => {
  const gatedState = (): PersistedState => {
    const state = baseState({});
    state.projects[0].board = {
      columns: [
        { id: 'c-inbox', title: 'Backlog', order: 0, behavior: 'inbox' },
        { id: 'c-done', title: 'Done', order: 1, behavior: 'terminal' },
      ],
      tasks: [],
      leadGate: true,
    };
    return state;
  };

  it('persists the per-board gate through save → hydrate', () => {
    const out = serializeForSave(gatedState());
    hydrateLoadedState(out, {} as Preferences);
    expect(out.projects[0].board?.leadGate).toBe(true);
  });

  it('writes no gate key for a board that never opted in (zero delta)', () => {
    const state = gatedState();
    delete state.projects[0].board!.leadGate;

    const out = serializeForSave(state);
    hydrateLoadedState(out, {} as Preferences);

    expect(out.projects[0].board).toBeDefined();
    expect('leadGate' in out.projects[0].board!).toBe(false);
  });
});
