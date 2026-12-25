// @vitest-environment jsdom
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import type { DeepSearchResult, DeepSearchScope } from '../../shared/types.js';

// R-02 regression: the palette maps sessions by composite identity
// (provider + profile + cliSessionId), so copied histories in two profiles
// and cross-provider id collisions each resolve to their own tab/archive.
const history: Record<string, any[]> = {};
const appState = {
  projects: [
    {
      id: 'project',
      path: '/repo',
      activeSessionId: null,
      sessions: [
        { id: 'tab-one', cliSessionId: 'same-id', providerId: 'claude', profileId: 'one', name: 'One' },
        { id: 'tab-two', cliSessionId: 'same-id', providerId: 'claude', profileId: 'two', name: 'Two' },
        { id: 'tab-shared', cliSessionId: 'cross-id', providerId: 'claude', name: 'Shared' },
        { id: 'tab-shared-2', cliSessionId: 'cross-id', providerId: 'codex', name: 'Shared Codex' },
      ],
    },
  ],
  getSessionHistory: (projectId: string) => history[projectId] ?? [],
  preferences: {} as { defaultProvider?: string },
  activeProjectId: 'project' as string | null,
  get activeProject() {
    return appState.projects.find((p: { id: string }) => p.id === appState.activeProjectId);
  },
  state: { projects: [], archivedSessions: [] },
  setActiveProject: vi.fn(),
  setActiveSession: vi.fn(),
  resumeFromHistorySafe: vi.fn(async () => undefined),
  addProject: vi.fn(() => ({ id: 'new-project' })),
  openCliSession: vi.fn(),
};
vi.mock('../state.js', () => ({ appState }));
vi.mock('../provider-availability.js', () => ({ getProviderDisplayName: (id: string) => id }));
vi.mock('./dom-search-backend.js', () => ({ escapeHtml: (s: string) => s, escapeRegExp: (s: string) => s }));
vi.mock('../../shared/project-name.js', () => ({ deriveProjectName: (p: string) => p }));

const { _buildSessionMapForTesting, sessionIdentityKey, showSessionSearchPalette } = await import('./session-search-palette.js');

describe('session identity map', () => {
  it('maps two tabs sharing a cliSessionId to their own profiles', () => {
    const map = _buildSessionMapForTesting();
    const one = map.get(sessionIdentityKey('claude', 'one', 'same-id'));
    const two = map.get(sessionIdentityKey('claude', 'two', 'same-id'));
    expect(one?.activeSessionId).toBe('tab-one');
    expect(two?.activeSessionId).toBe('tab-two');
    expect(map.size).toBe(4);
  });

  it('keeps cross-provider id collisions separate', () => {
    const map = _buildSessionMapForTesting();
    const claude = map.get(sessionIdentityKey('claude', undefined, 'cross-id'));
    const codex = map.get(sessionIdentityKey('codex', undefined, 'cross-id'));
    expect(claude?.activeSessionId).toBe('tab-shared');
    expect(codex?.activeSessionId).toBe('tab-shared-2');
  });

  it('dedupes an open legacy tab (no providerId) against its own claude history row (OPEN-55)', () => {
    const project = appState.projects[0];
    const legacy = { id: 'tab-legacy', cliSessionId: 'legacy-id', name: 'Legacy' };
    project.sessions.push(legacy as never);
    history['project'] = [
      { id: 'arch-legacy', cliSessionId: 'legacy-id', providerId: 'claude', name: 'Legacy (history)' },
    ];
    try {
      const map = _buildSessionMapForTesting();
      const entries = [...map.values()].filter((e) => e.activeSessionId === 'tab-legacy' || e.archivedId === 'arch-legacy');
      // One entry, and it is the open tab: opening it switches, never re-resumes.
      expect(entries).toHaveLength(1);
      expect(entries[0].activeSessionId).toBe('tab-legacy');
      expect(map.get(sessionIdentityKey(undefined, undefined, 'legacy-id'))?.activeSessionId).toBe('tab-legacy');
    } finally {
      project.sessions.pop();
      history['project'] = [];
    }
  });

  it('maps archived sessions by composite identity without shadowing active tabs', () => {
    history['project'] = [
      { id: 'arch-one', cliSessionId: 'same-id', providerId: 'claude', profileId: 'one', name: 'Arch One' },
      { id: 'arch-two', cliSessionId: 'same-id', providerId: 'claude', profileId: 'two', name: 'Arch Two' },
    ];
    const map = _buildSessionMapForTesting();
    expect(map.get(sessionIdentityKey('claude', 'one', 'same-id'))?.activeSessionId).toBe('tab-one');
    expect(map.get(sessionIdentityKey('claude', 'two', 'same-id'))?.activeSessionId).toBe('tab-two');

    history['project'] = [
      { id: 'arch-three', cliSessionId: 'arch-id', providerId: 'claude', profileId: 'one', name: 'A' },
      { id: 'arch-four', cliSessionId: 'arch-id', providerId: 'claude', profileId: 'two', name: 'B' },
    ];
    const map2 = _buildSessionMapForTesting();
    expect(map2.get(sessionIdentityKey('claude', 'one', 'arch-id'))?.archivedId).toBe('arch-three');
    expect(map2.get(sessionIdentityKey('claude', 'two', 'arch-id'))?.archivedId).toBe('arch-four');
  });
});

// OPEN-6-A: the scope chain (scopedProject / setScope / updateScopeUi / the Tab
// handler / the deepSearch(query, currentScope()) call site) had no test. The
// only visible output of currentScope() is the payload sent over IPC, so these
// tests drive the palette the way a user does and read that payload back.
type DeepSearchCall = [string, DeepSearchScope | undefined];

const deepSearch = vi.fn();
const cancelDeepSearch = vi.fn();
const input = () => document.querySelector<HTMLInputElement>('.session-palette-input')!;
const scopeButtons = () => Array.from(document.querySelectorAll<HTMLButtonElement>('.session-palette-scope-btn'));
const key = (init: KeyboardEventInit & { key: string }) => {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  input().dispatchEvent(event);
  return event;
};
const typedScopes = () => deepSearch.mock.calls.map((call) => call as DeepSearchCall);
const lastScope = () => typedScopes()[typedScopes().length - 1][1];
// A scope switch searches immediately (setScope -> void searchSessions()), so a
// Tab is followed by one un-typed call. Flush those microtasks before reading.
async function flush() {
  await vi.advanceTimersByTimeAsync(0);
}

function open() {
  showSessionSearchPalette();
  return { buttons: scopeButtons() };
}

async function typeAndSearch(value: string) {
  input().value = value;
  input().dispatchEvent(new Event('input', { bubbles: true }));
  await vi.advanceTimersByTimeAsync(400); // the 400 ms debounce in onInput()
}

beforeEach(() => {
  vi.useFakeTimers();
  deepSearch.mockReset();
  deepSearch.mockResolvedValue([]);
  cancelDeepSearch.mockReset();
  (window as unknown as { finevibe: unknown }).finevibe = {
    session: { deepSearch, cancelDeepSearch },
  };
  appState.activeProjectId = 'project';
  appState.projects.length = 1;
  for (const value of Object.keys(history)) delete history[value];
});

afterEach(() => {
  vi.runOnlyPendingTimers();
  vi.useRealTimers();
  // The palette module keeps its overlay between calls and reuses it (createOverlay
  // returns early while one exists), so the node must stay in the document.
});

describe('session search scope chain', () => {
  it('sends undefined in all scope and the project scope object in project scope', async () => {
    const { buttons } = open();
    expect(appState.activeProject).toBeTruthy();
    expect(input().placeholder).toBe('Search claude sessions in undefined…'); // fixture project has no name

    // Opened on a project, so the initial scope is project — no Tab needed.
    await typeAndSearch('needle');
    const projectScope = lastScope();
    expect(projectScope?.projectPath).toBe('/repo');

    key({ key: 'Tab' }); // project -> all
    await flush();
    expect(lastScope()).toBeUndefined(); // the switch searched on its own
    await typeAndSearch('needle');
    expect(lastScope()).toBeUndefined();
    expect(deepSearch).toHaveBeenCalledTimes(3); // 1 typed + 1 per scope switch

    key({ key: 'Tab' }); // all -> project
    await flush();
    await typeAndSearch('needle');
    expect(lastScope()).toEqual(projectScope);

    // Tab is the only thing that moved the scope between the calls.
    expect(buttons[0].getAttribute('aria-checked')).toBe('true');
  });

  it('lists exactly this project\'s session ids in the scope payload', async () => {
    history['project'] = [
      { id: 'arch-1', cliSessionId: 'archived-id', providerId: 'pi', profileId: 'p2', name: 'Archived' },
      { id: 'arch-2', cliSessionId: 'archived-id', providerId: 'pi', profileId: undefined, name: 'Archived' },
    ];
    appState.projects.push({
      id: 'other',
      path: '/other',
      activeSessionId: null,
      sessions: [{ id: 'other-tab', cliSessionId: 'other-id', providerId: 'claude', profileId: 'one', name: 'Other' }],
    });

    open();
    await typeAndSearch('needle');
    const scope = lastScope()!;

    expect(scope.projectPath).toBe('/repo');
    // Live tabs, archived rows and the profile-less variants of this project, of the
    // project's coding tool only (Claude Code by default); the other project and the
    // Codex/Pi sessions contribute nothing.
    expect([...(scope.cliSessionIds ?? [])].sort()).toEqual([
      'cross-id', 'same-id', 'same-id',
    ].sort());
  });

  it("follows the project's coding tool in project scope, for the ids and the hits", async () => {
    history['project'] = [
      { id: 'arch-1', cliSessionId: 'archived-id', providerId: 'pi', profileId: 'p2', name: 'Archived' },
    ];
    (appState.projects[0] as { defaultProvider?: string }).defaultProvider = 'pi';
    const hit = (providerId: string, cliSessionId: string): DeepSearchResult => ({
      providerId, profileId: undefined, cliSessionId, projectCwd: '/repo', projectSlug: 'repo',
      derivedName: cliSessionId, score: 1, snippet: 'needle',
    } as DeepSearchResult);
    deepSearch.mockResolvedValue([hit('pi', 'archived-id'), hit('claude', 'cross-id')]);
    try {
      open();
      await typeAndSearch('needle');
      expect(lastScope()!.cliSessionIds).toEqual(['archived-id']);
      expect(document.querySelectorAll('.session-palette-item')).toHaveLength(1);
      expect((document.querySelector('.session-palette-input') as HTMLInputElement | null)?.placeholder ?? '')
        .toContain('pi sessions');
    } finally {
      delete (appState.projects[0] as { defaultProvider?: string }).defaultProvider;
    }
  });

  it('yields an empty id list for a project with no sessions instead of dropping the scope', async () => {
    appState.projects[0] = { id: 'project', path: '/repo', activeSessionId: null, sessions: [] };
    open();
    await typeAndSearch('needle');

    expect(lastScope()).toEqual({ projectPath: '/repo', cliSessionIds: [] });
  });

  it('refuses project scope when no project is active, so the scope stays global', async () => {
    appState.activeProjectId = null;
    const { buttons } = open();

    expect(appState.activeProject).toBeFalsy();
    expect(input().placeholder).toBe('Search all sessions…');
    expect(buttons[0].disabled).toBe(true);
    expect(buttons[1].getAttribute('aria-checked')).toBe('true');

    await typeAndSearch('needle');
    expect(lastScope()).toBeUndefined();

    // Tab would ask for project scope; setScope() rejects it, so the only new
    // call is the typed one and it is still unscoped.
    const before = deepSearch.mock.calls.length;
    expect(key({ key: 'Tab' }).defaultPrevented).toBe(true); // still consumed
    await flush();
    await typeAndSearch('needle');
    expect(deepSearch.mock.calls.length).toBe(before + 1);
    expect(lastScope()).toBeUndefined();
  });

  it('does not treat Tab with a modifier as a scope switch', async () => {
    open();
    await typeAndSearch('needle');
    const firstScope = lastScope();
    expect(firstScope).toBeDefined();

    expect(key({ key: 'Tab', shiftKey: true }).defaultPrevented).toBe(false);
    expect(key({ key: 'Tab', ctrlKey: true }).defaultPrevented).toBe(false);
    await flush();
    await typeAndSearch('needle');

    expect(lastScope()).toEqual(firstScope); // still project scope
    expect(deepSearch).toHaveBeenCalledTimes(2);
  });

  it('opens a project-scope hit that matches no known session inside the scoped project', async () => {
    const foreign: DeepSearchResult = {
      providerId: 'claude',
      profileId: 'one',
      cliSessionId: 'foreign-id',
      projectCwd: '/repo/nested',
      projectSlug: 'nested',
      derivedName: 'foreign',
      score: 1,
      snippet: 'hello',
    };
    deepSearch.mockResolvedValue([foreign]);

    open();
    await typeAndSearch('needle');
    expect(document.querySelectorAll('.session-palette-item')).toHaveLength(1);
    key({ key: 'Enter' });

    // scopedProject() wins over path matching: the subfolder hit opens in /repo.
    expect(appState.openCliSession).toHaveBeenCalledWith('project', 'foreign-id', 'foreign', 'claude', 'one');
    expect(appState.addProject).not.toHaveBeenCalled();
    expect(document.querySelector('.session-palette-overlay')!.getAttribute('style')).toContain('none');
  });
});
