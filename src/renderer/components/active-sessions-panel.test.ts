// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  selectActiveSessions, initActiveSessions, resolveActiveStatuses,
  ACTIVE_STATUS_KEYS, DEFAULT_ACTIVE_SESSION_STATUSES,
} from './active-sessions-panel.js';
import { appState } from '../state.js';
import { _resetForTesting as resetActivity, initSession, setHookStatus } from '../session-activity.js';
import type { SessionStatus } from '../session-activity.js';
import type { ProjectRecord, ProviderId } from '../../shared/types.js';

// Minimal project/session factory — only the fields the selector reads.
const project = (
  id: string,
  name: string,
  sessions: Array<{ id: string; name?: string; type?: string; providerId?: ProviderId }>,
): ProjectRecord =>
  ({
    id,
    name,
    sessions: sessions.map((s) => ({
      id: s.id,
      name: s.name ?? s.id,
      type: s.type,
      providerId: s.providerId,
      cliSessionId: null,
      createdAt: new Date().toISOString(),
    })),
  } as unknown as ProjectRecord);

const statusMap = (m: Record<string, SessionStatus>) => (id: string): SessionStatus => m[id] ?? 'idle';

// The configured set the selector filters on; tests that do not care about the
// filter pass every status. `ACTIVE_STATUS_KEYS` covers all six members of the
// `SessionStatus` union, so all six are listable and this set is all of them.
const ALL = new Set<SessionStatus>(ACTIVE_STATUS_KEYS);

// Host-meta stub for the pure selector: Local is neutral, hosts carry colors.

describe('selectActiveSessions', () => {
  it('lists only the sessions whose live status is in the configured set', () => {
    const projects = [
      project('p1', 'Alpha', [
        { id: 's1' },
        { id: 's2' },
        { id: 's3' },
        { id: 's4' },
      ]),
      project('p2', 'Beta', [{ id: 's5' }, { id: 's6' }]),
    ];
    const statusOf = statusMap({
      s1: 'working', s2: 'waiting', s3: 'completed', s4: 'input', s5: 'idle', s6: 'stopped',
    });

    // The default set (working/input/completed) is what a fresh install gets.
    const rows = selectActiveSessions(projects, statusOf, resolveActiveStatuses({}));
    expect(rows.map((r) => r.sessionId).sort()).toEqual(['s1', 's3', 's4']);
    expect(rows.find((r) => r.sessionId === 's1')!.status).toBe('working');

    // One status at a time: the filter is per status, not a prefix rule.
    const byStatus: Record<string, string> = {
      working: 's1', waiting: 's2', input: 's4', completed: 's3', idle: 's5', stopped: 's6',
    };
    for (const key of ACTIVE_STATUS_KEYS) {
      expect(selectActiveSessions(projects, statusOf, new Set([key])).map((r) => r.sessionId))
        .toEqual([byStatus[key]]);
    }

    // An empty set empties the panel, which then hides the whole section.
    expect(selectActiveSessions(projects, statusOf, new Set())).toEqual([]);
  });

  // Rewritten 2026-12-06: this used to assert that no subset could ever list
  // `idle` (it was not a key of ACTIVE_STATUS_KEYS). All six statuses are now
  // listable, so the invariant is the inverse — every status is reachable — plus
  // the guard that still matters: the DEFAULT set is unchanged.
  it('makes every status listable, and leaves the default set untouched', () => {
    expect([...ACTIVE_STATUS_KEYS].sort()).toEqual([...ALL].sort());
    for (const status of ACTIVE_STATUS_KEYS) {
      const cfg = { working: false, waiting: false, input: false, completed: false, idle: false, stopped: false };
      const set = resolveActiveStatuses({ activeSessionStatuses: { ...cfg, [status]: true } });
      expect(set.size).toBe(1);
      expect(set.has(status)).toBe(true);
    }
    // Every status on at once lists all six sessions of the fixture above.
    const projects = [
      project('p1', 'Alpha', [{ id: 's1' }, { id: 's2' }, { id: 's3' }, { id: 's4' }]),
      project('p2', 'Beta', [{ id: 's5' }, { id: 's6' }]),
    ];
    const statusOf = statusMap({
      s1: 'working', s2: 'waiting', s3: 'completed', s4: 'input', s5: 'idle', s6: 'stopped',
    });
    const all = resolveActiveStatuses({
      activeSessionStatuses: { working: true, waiting: true, input: true, completed: true, idle: true, stopped: true },
    });
    expect(selectActiveSessions(projects, statusOf, all).map((r) => r.sessionId).sort())
      .toEqual(['s1', 's2', 's3', 's4', 's5', 's6']);
  });

  it('excludes non-CLI sessions (those with a type set)', () => {
    const projects = [
      project('p1', 'Alpha', [
        { id: 'cli' },
        { id: 'shell', type: 'shell' },
      ]),
    ];

    const rows = selectActiveSessions(projects, statusMap({ cli: 'working' }), ALL);

    expect(rows.map((r) => r.sessionId)).toEqual(['cli']);
  });

  it('aggregates across all projects with project names', () => {
    const projects = [
      project('p1', 'Alpha', [{ id: 's1' }]),
      project('p2', 'Beta', [{ id: 's2' }]),
    ];

    const rows = selectActiveSessions(
      projects,
      statusMap({ s1: 'working', s2: 'completed' }),
      ALL,
    );

    expect(rows).toHaveLength(2);
    expect(rows.map((r) => [r.projectId, r.projectName, r.sessionId].join('/')).sort()).toEqual([
      'p1/Alpha/s1',
      'p2/Beta/s2',
    ]);
  });

  it('orders by status priority (input > waiting > working > completed > idle > stopped), then project name, then session name', () => {
    const projects = [
      project('p1', 'Alpha', [
        { id: 'idle-a', name: 'zeta' },
        { id: 'input-a', name: 'alpha' },
        { id: 'working-a', name: 'mid' },
        { id: 'waiting-a', name: 'beta' },
      ]),
      project('p2', 'Beta', [
        { id: 'input-b', name: 'beta' },
        { id: 'completed-b', name: 'omega' },
        { id: 'stopped-b', name: 'aaa' },
      ]),
    ];
    const statusOf = statusMap({
      'idle-a': 'idle',
      'input-a': 'input',
      'working-a': 'working',
      'waiting-a': 'waiting',
      'input-b': 'input',
      'completed-b': 'completed',
      'stopped-b': 'stopped',
    });

    // `idle-a` and `stopped-b` are off in the default set, so they do not reach
    // the sort.
    const rows = selectActiveSessions(projects, statusOf, resolveActiveStatuses({}));

    expect(rows.map((r) => r.sessionId)).toEqual(['input-a', 'input-b', 'working-a', 'completed-b']);

    // The sort itself is unchanged: with every status in the set, urgency still
    // leads and project then session name break the tie.
    expect(selectActiveSessions(projects, statusOf, ALL).map((r) => r.sessionId)).toEqual([
      'input-a',
      'input-b',
      'waiting-a',
      'working-a',
      'completed-b',
      'idle-a',
      'stopped-b',
    ]);
  });

  it('returns empty for no projects or no sessions', () => {
    expect(selectActiveSessions([], statusMap({}), ALL)).toEqual([]);
    expect(selectActiveSessions([project('p1', 'Alpha', [])], statusMap({}), ALL)).toEqual([]);
  });

});

describe('resolveActiveStatuses', () => {
  it('falls back to the default set when the preference is absent', () => {
    // Unchanged since the feature landed: `waiting`, `idle` and `stopped` off.
    expect([...resolveActiveStatuses({})].sort()).toEqual(['completed', 'input', 'working']);
    expect(DEFAULT_ACTIVE_SESSION_STATUSES).toEqual({
      working: true, waiting: false, input: true, completed: true, idle: false, stopped: false,
    });
  });

  it('honors the flags, and reads a missing sub-key as off', () => {
    expect([...resolveActiveStatuses({ activeSessionStatuses: { working: true } as never })]).toEqual(['working']);
    // A partial object from an older save (four keys, pre-`idle`/`stopped`):
    // hydrateLoadedState fills the gaps, and a resolver that met one would treat
    // the missing flags as off rather than throw.
    expect([...resolveActiveStatuses({
      activeSessionStatuses: { working: true, waiting: false, input: true, completed: true } as never,
    })]).toEqual(['working', 'input', 'completed']);
    // Ticking the two new boxes is the only way they reach the panel.
    expect([...resolveActiveStatuses({
      activeSessionStatuses: { working: false, waiting: false, input: false, completed: false, idle: true, stopped: true },
    })].sort()).toEqual(['idle', 'stopped']);
  });
});


// P2-102: the row markup interpolates esc() inside quoted attributes
// (data-project-id, data-session-id, title) and into text nodes. The DOM text
// serializer never escaped `"`, so a quoted value closed its attribute and
// injected markup. The rows are rendered through the public path —
// initActiveSessions over real appState — with quote payloads riding the
// user-controlled fields that reach the markup (project/session names).
describe('active session row attribute safety', () => {
  const created: string[] = [];

  beforeEach(() => {
    // The panel now filters on live status, and a session that never reported one
    // reads 'stopped' — seed 'working' per test or nothing renders.
    resetActivity();
    document.body.innerHTML = '<div id="sidebar-active-sessions"></div>';
  });

  afterEach(() => {
    for (const id of created.splice(0)) appState.removeProject(id);
    resetActivity();
  });

  const seedWorking = (sessionId: string) => {
    initSession(sessionId);
    setHookStatus(sessionId, 'working');
  };

  it('renders quoted names as literals that cannot break the attributes', () => {
    const name = 'proj"x " onmouseover="alert(1)';
    const alpha = appState.addProject(name, '/alpha');
    const beta = appState.addProject('Beta', '/beta');
    created.push(alpha.id, beta.id);
    appState.addSession(alpha.id, 'name"y');
    seedWorking(appState.projects.find((p) => p.id === alpha.id)!.sessions[0].id);

    initActiveSessions();

    const container = document.getElementById('sidebar-active-sessions')!;
    expect(container.querySelectorAll('.active-session-row')).toHaveLength(1);
    const row = container.querySelector('.active-session-row')!;
    // Pre-fix the payload closed title="..." and parsed as a live attribute.
    // Local rows carry the bare project name (audit T4 #3: no `· Local`
    // churn for local-only users); the host suffix rides remote rows only.
    expect(row.getAttribute('title')).toBe(name);
    expect(row.getAttribute('onmouseover')).toBeNull();
    expect(container.querySelector('[onmouseover]')).toBeNull();
    // The delegated click handler routes on the dataset — ids round-trip.
    expect(row.dataset.projectId).toBe(alpha.id);
    expect(row.querySelector('.active-session-name')!.textContent).toBe('name"y');
  });

  it('keeps the row text readable when the escaper serializes quotes', () => {
    const alpha = appState.addProject('a "quoted" repo', '/alpha');
    const beta = appState.addProject('Beta', '/beta');
    created.push(alpha.id, beta.id);
    appState.addSession(alpha.id, 'fix "x" bug');
    seedWorking(appState.projects.find((p) => p.id === alpha.id)!.sessions[0].id);

    initActiveSessions();

    const container = document.getElementById('sidebar-active-sessions')!;
    expect(container.querySelector('.active-session-name')!.textContent).toBe('fix "x" bug');
    expect(container.querySelector('.active-session-project')!.textContent).toBe('a "quoted" repo');
  });
});
