// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  selectActiveSessions, initActiveSessions, resolveActiveStatuses,
  ACTIVE_STATUS_KEYS, DEFAULT_ACTIVE_SESSION_STATUSES,
} from './active-sessions-panel.js';
import { appState } from '../state.js';
import { t } from '../i18n.js';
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

const statusMap = (m: Record<string, SessionStatus>) => (id: string): SessionStatus => m[id] ?? 'ready';

// The configured set the selector filters on; tests that do not care about the
// filter pass every status. `ACTIVE_STATUS_KEYS` covers all six members of the
// `SessionStatus` union, so all six are listable and this set is all of them.
const ALL = new Set<SessionStatus>(ACTIVE_STATUS_KEYS);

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
      s1: 'working', s2: 'waiting', s3: 'completed', s4: 'input', s5: 'ready', s6: 'stopped',
    });

    // The default set (working/input/completed) is what a fresh install gets.
    const rows = selectActiveSessions(projects, statusOf, resolveActiveStatuses({}));
    expect(rows.map((r) => r.sessionId).sort()).toEqual(['s1', 's3', 's4']);
    expect(rows.find((r) => r.sessionId === 's1')!.status).toBe('working');

    // One status at a time: the filter is per status, not a prefix rule.
    const byStatus: Record<string, string> = {
      working: 's1', waiting: 's2', input: 's4', completed: 's3', ready: 's5', stopped: 's6',
    };
    for (const key of ACTIVE_STATUS_KEYS) {
      expect(selectActiveSessions(projects, statusOf, new Set([key])).map((r) => r.sessionId))
        .toEqual([byStatus[key]]);
    }

    // An empty set empties the panel, which then hides the whole section.
    expect(selectActiveSessions(projects, statusOf, new Set())).toEqual([]);
  });

  // Rewritten 2026-12-06: this used to assert that no subset could ever list
  // `ready` (it was not a key of ACTIVE_STATUS_KEYS). All six statuses are now
  // listable, so the invariant is the inverse — every status is reachable — plus
  // the guard that still matters: the DEFAULT set is unchanged.
  it('makes every status listable, and leaves the default set untouched', () => {
    expect([...ACTIVE_STATUS_KEYS].sort()).toEqual([...ALL].sort());
    for (const status of ACTIVE_STATUS_KEYS) {
      const cfg = { working: false, waiting: false, input: false, completed: false, ready: false, stopped: false };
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
      s1: 'working', s2: 'waiting', s3: 'completed', s4: 'input', s5: 'ready', s6: 'stopped',
    });
    const all = resolveActiveStatuses({
      activeSessionStatuses: { working: true, waiting: true, input: true, completed: true, ready: true, stopped: true },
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

  it('orders by status priority (input > waiting > working > completed > ready > stopped), then project name, then session name', () => {
    const projects = [
      project('p1', 'Alpha', [
        { id: 'ready-a', name: 'zeta' },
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
      'ready-a': 'ready',
      'input-a': 'input',
      'working-a': 'working',
      'waiting-a': 'waiting',
      'input-b': 'input',
      'completed-b': 'completed',
      'stopped-b': 'stopped',
    });

    // `ready-a` and `stopped-b` are off in the default set, so they do not reach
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
      'ready-a',
      'stopped-b',
    ]);
  });

  it('returns empty for no projects or no sessions', () => {
    expect(selectActiveSessions([], statusMap({}), ALL)).toEqual([]);
    expect(selectActiveSessions([project('p1', 'Alpha', [])], statusMap({}), ALL)).toEqual([]);
  });

  const star = (p: ProjectRecord): ProjectRecord => ({ ...p, favorite: true });

  it('sorts starred projects first, keeping the existing order inside each group', () => {
    const projects = [
      project('pB', 'Beta', [{ id: 'b-input' }]),
      star(project('pA', 'Alpha', [{ id: 'a-completed' }, { id: 'a-working' }])),
      project('pD', 'Delta', [{ id: 'd-working' }]),
      star(project('pC', 'Charlie', [{ id: 'c-completed' }])),
    ];
    const statusOf = statusMap({
      'a-completed': 'completed', 'a-working': 'working', 'b-input': 'input',
      'c-completed': 'completed', 'd-working': 'working',
    });

    // Starred group (status, then project name) ahead of the rest, even though
    // Beta's `input` is the most urgent row in the list.
    expect(selectActiveSessions(projects, statusOf, ALL).map((r) => r.sessionId)).toEqual([
      'a-working', 'a-completed', 'c-completed', 'b-input', 'd-working',
    ]);
  });

  it('marks favorite true only for records with favorite === true', () => {
    const rows = selectActiveSessions(
      [
        project('p1', 'NoKey', [{ id: 's1' }]),
        { ...project('p2', 'False', [{ id: 's2' }]), favorite: false },
        star(project('p3', 'Starred', [{ id: 's3' }])),
      ],
      statusMap({ s1: 'working', s2: 'working', s3: 'working' }),
      ALL,
    );
    const byProject = new Map(rows.map((r) => [r.projectId, r.favorite]));
    expect(byProject).toEqual(new Map([['p3', true], ['p1', false], ['p2', false]]));
  });

  it('never lists a starred session the status filter hides', () => {
    const projects = [
      star(project('p1', 'Starred', [{ id: 's1' }])),
      project('p2', 'Plain', [{ id: 's2' }]),
    ];
    const rows = selectActiveSessions(projects, statusMap({ s1: 'stopped', s2: 'working' }), resolveActiveStatuses({}));
    expect(rows.map((r) => r.sessionId)).toEqual(['s2']);
  });

});

describe('resolveActiveStatuses', () => {
  it('falls back to the default set when the preference is absent', () => {
    // Unchanged since the feature landed: `waiting`, `ready` and `stopped` off.
    expect([...resolveActiveStatuses({})].sort()).toEqual(['completed', 'input', 'working']);
    expect(DEFAULT_ACTIVE_SESSION_STATUSES).toEqual({
      working: true, waiting: false, input: true, completed: true, ready: false, stopped: false,
    });
  });

  it('honors the flags, and reads a missing sub-key as off', () => {
    expect([...resolveActiveStatuses({ activeSessionStatuses: { working: true } as never })]).toEqual(['working']);
    // A partial object from an older save (four keys, pre-`ready`/`stopped`):
    // hydrateLoadedState fills the gaps, and a resolver that met one would treat
    // the missing flags as off rather than throw.
    expect([...resolveActiveStatuses({
      activeSessionStatuses: { working: true, waiting: false, input: true, completed: true } as never,
    })]).toEqual(['working', 'input', 'completed']);
    // Ticking the two new boxes is the only way they reach the panel.
    expect([...resolveActiveStatuses({
      activeSessionStatuses: { working: false, waiting: false, input: false, completed: false, ready: true, stopped: true },
    })].sort()).toEqual(['ready', 'stopped']);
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
    const row = container.querySelector<HTMLElement>('.active-session-row')!;
    // Pre-fix the payload closed title="..." and parsed as a live attribute.
    // The title is the bare project name: rowHtml has no host or remote branch.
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
    expect(container.querySelector('.active-session-project-name')!.textContent).toBe('a "quoted" repo');
  });

  const addWorkingSession = (projectId: string, name: string) => {
    appState.addSession(projectId, name);
    seedWorking(appState.projects.find((p) => p.id === projectId)!.sessions[0].id);
  };

  it('puts a labelled star before the project name on starred rows only', () => {
    const starred = appState.addProject('Starred', '/starred');
    const plain = appState.addProject('Plain', '/plain');
    created.push(starred.id, plain.id);
    addWorkingSession(starred.id, 'fix');
    addWorkingSession(plain.id, 'chore');
    appState.toggleProjectFavorite(starred.id);

    initActiveSessions();

    const container = document.getElementById('sidebar-active-sessions')!;
    const starRow = container.querySelector(`.active-session-row[data-project-id="${starred.id}"]`)!;
    const plainRow = container.querySelector(`.active-session-row[data-project-id="${plain.id}"]`)!;
    const label = t('sidebar.activeSessions.starredProject');
    expect(label).not.toBe('sidebar.activeSessions.starredProject');

    const cell = starRow.querySelector('.active-session-project')!;
    const star = cell.querySelector('.active-session-favorite')!;
    expect(star.textContent).toBe('★');
    expect(star.getAttribute('role')).toBe('img');
    expect(star.getAttribute('aria-label')).toBe(label);
    expect(star.getAttribute('title')).toBe(label);
    expect(cell.children[0]).toBe(star);
    expect(cell.children[1].className).toBe('active-session-project-name');
    expect(cell.children[1].textContent).toBe('Starred');

    expect(plainRow.querySelector('.active-session-favorite')).toBeNull();
    expect(plainRow.querySelector('.active-session-project-name')!.textContent).toBe('Plain');
  });

  it('re-ranks and re-stars live when a project is starred or unstarred', async () => {
    // Earlier tests' state changes leave a real frame pending (the panel's
    // render-scheduled flag stays set until it fires); let it run first.
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    // The panel coalesces re-renders behind requestAnimationFrame; run it inline.
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { cb(0); return 0; });
    try {
      const first = appState.addProject('First', '/first');
      const second = appState.addProject('Second', '/second');
      created.push(first.id, second.id);
      addWorkingSession(first.id, 'a');
      addWorkingSession(second.id, 'b');

      initActiveSessions();

      const container = document.getElementById('sidebar-active-sessions')!;
      const order = () => Array.from(
        container.querySelectorAll<HTMLElement>('.active-session-row'),
        (r) => r.dataset.projectId,
      );
      expect(order()).toEqual([first.id, second.id]);

      // No new wiring: the existing project-changed listener drives this.
      appState.toggleProjectFavorite(second.id);
      expect(order()).toEqual([second.id, first.id]);
      expect(container.querySelector(`[data-project-id="${second.id}"] .active-session-favorite`)).not.toBeNull();

      appState.toggleProjectFavorite(second.id);
      expect(order()).toEqual([first.id, second.id]);
      expect(container.querySelector('.active-session-favorite')).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('opens the session when the star itself is clicked', () => {
    const starred = appState.addProject('Starred', '/starred');
    const other = appState.addProject('Other', '/other');
    created.push(starred.id, other.id);
    addWorkingSession(starred.id, 'fix');
    appState.toggleProjectFavorite(starred.id);
    appState.setActiveProject(other.id);

    initActiveSessions();

    const container = document.getElementById('sidebar-active-sessions')!;
    (container.querySelector('.active-session-favorite') as HTMLElement).click();
    expect(appState.activeProjectId).toBe(starred.id);
  });
});
