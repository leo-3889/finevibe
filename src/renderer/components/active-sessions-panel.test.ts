// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { selectActiveSessions, initActiveSessions } from './active-sessions-panel.js';
import { appState } from '../state.js';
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

// Host-meta stub for the pure selector: Local is neutral, hosts carry colors.

describe('selectActiveSessions', () => {
  it('lists every open CLI session across all projects, regardless of status', () => {
    const projects = [
      project('p1', 'Alpha', [
        { id: 's1' },
        { id: 's2' },
        { id: 's3' },
        { id: 's4' },
      ]),
      project('p2', 'Beta', [{ id: 's5' }]),
    ];
    const statusOf = statusMap({ s1: 'working', s2: 'waiting', s3: 'completed', s4: 'input', s5: 'idle' });

    const rows = selectActiveSessions(projects, statusOf);

    // Every open session is listed — waiting and idle included.
    expect(rows.map((r) => r.sessionId).sort()).toEqual(['s1', 's2', 's3', 's4', 's5']);
    expect(rows.find((r) => r.sessionId === 's2')!.status).toBe('waiting');
    expect(rows.find((r) => r.sessionId === 's5')!.status).toBe('idle');
  });

  it('excludes non-CLI sessions (those with a type set)', () => {
    const projects = [
      project('p1', 'Alpha', [
        { id: 'cli' },
        { id: 'shell', type: 'shell' },
      ]),
    ];

    const rows = selectActiveSessions(projects, statusMap({}));

    expect(rows.map((r) => r.sessionId)).toEqual(['cli']);
  });

  it('aggregates across all projects with project names', () => {
    const projects = [
      project('p1', 'Alpha', [{ id: 's1' }]),
      project('p2', 'Beta', [{ id: 's2' }]),
    ];

    const rows = selectActiveSessions(projects, statusMap({}));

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

    const rows = selectActiveSessions(projects, statusOf);

    expect(rows.map((r) => r.sessionId)).toEqual([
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
    expect(selectActiveSessions([], statusMap({}))).toEqual([]);
    expect(selectActiveSessions([project('p1', 'Alpha', [])], statusMap({}))).toEqual([]);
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
    document.body.innerHTML = '<div id="sidebar-active-sessions"></div>';
  });

  afterEach(() => {
    for (const id of created.splice(0)) appState.removeProject(id);
  });

  it('renders quoted names as literals that cannot break the attributes', () => {
    const name = 'proj"x " onmouseover="alert(1)';
    const alpha = appState.addProject(name, '/alpha');
    const beta = appState.addProject('Beta', '/beta');
    created.push(alpha.id, beta.id);
    appState.addSession(alpha.id, 'name"y');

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

    initActiveSessions();

    const container = document.getElementById('sidebar-active-sessions')!;
    expect(container.querySelector('.active-session-name')!.textContent).toBe('fix "x" bug');
    expect(container.querySelector('.active-session-project')!.textContent).toBe('a "quoted" repo');
  });
});
