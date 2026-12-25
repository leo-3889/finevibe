import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockLoad = vi.fn();
const mockSave = vi.fn();
const mockTranscriptExists = vi.fn();

vi.stubGlobal('window', {
  finevibe: {
    store: { load: mockLoad, save: mockSave },
    session: { transcriptExists: mockTranscriptExists },
  },
});

let uuidCounter = 0;
vi.stubGlobal('crypto', {
  randomUUID: () => `uuid-${++uuidCounter}`,
});

vi.mock('../session-cost.js', () => ({
  getCost: vi.fn().mockReturnValue(null),
  restoreCost: vi.fn(),
}));

vi.mock('../session-context.js', () => ({
  restoreContext: vi.fn(),
}));

vi.mock('../provider-availability.js', () => ({
  getProviderCapabilities: vi.fn(() => null),
  getProviderAvailabilitySnapshot: vi.fn(() => null),
  getTeamChatProviderMetas: vi.fn(() => []),
}));

import { appState, _resetForTesting } from '../state';
import { getCost } from '../session-cost.js';
const mockGetCost = vi.mocked(getCost);

beforeEach(() => {
  vi.clearAllMocks();
  uuidCounter = 0;
  mockGetCost.mockReturnValue(null);
  mockTranscriptExists.mockResolvedValue(true);

  _resetForTesting();
});

function addProject(name = 'Test', path = '/test') {
  return appState.addProject(name, path);
}

/** Simulates a real session: the CLI session id is assigned and (by default mock) its
 * transcript exists on disk, which is what makes a session archivable. */
function activateSession(projectId: string, sessionId: string, cliId: string) {
  appState.updateSessionCliId(projectId, sessionId, cliId);
}

function addProjectWithSessions(count: number) {
  const project = addProject();
  const sessions = [];
  for (let i = 0; i < count; i++) {
    sessions.push(appState.addSession(project.id, `Session ${i + 1}`)!);
  }
  return { project, sessions };
}

function mockCostData() {
  mockGetCost.mockReturnValue({
    totalCostUsd: 0.42,
    totalInputTokens: 1000,
    totalOutputTokens: 500,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    totalDurationMs: 5000,
    totalApiDurationMs: 3000,
  });
}

describe('archiveSession via removeSession()', () => {
  it('archives CLI session on close', () => {
    const project = addProject();
    const session = appState.addSession(project.id, 'My Session')!;
    activateSession(project.id, session.id, 'cli-123');
    appState.removeSession(project.id, session.id);
    const history = appState.getSessionHistory(project.id);
    expect(history).toHaveLength(1);
    expect(history[0].name).toBe('My Session');
    expect(history[0].cliSessionId).toBe('cli-123');
    expect(history[0].createdAt).toBe(session.createdAt);
    expect(history[0].closedAt).toBeDefined();
    expect(history[0].providerId).toBe('claude');
  });

  it('archives Copilot sessions once a cliSessionId is available', () => {
    const project = addProject();
    const session = appState.addSession(project.id, 'Copilot Session', undefined, 'copilot')!;
    activateSession(project.id, session.id, 'copilot-cli-123');
    appState.removeSession(project.id, session.id);
    const history = appState.getSessionHistory(project.id);
    expect(history).toHaveLength(1);
    expect(history[0].name).toBe('Copilot Session');
    expect(history[0].providerId).toBe('copilot');
    expect(history[0].cliSessionId).toBe('copilot-cli-123');
  });

  it('captures cost data when available', () => {
    mockCostData();
    const project = addProject();
    const session = appState.addSession(project.id, 'S1')!;
    activateSession(project.id, session.id, 'cli-cost');
    appState.removeSession(project.id, session.id);
    const history = appState.getSessionHistory(project.id);
    expect(history[0].cost).not.toBeNull();
    expect(history[0].cost!.totalCostUsd).toBe(0.42);
    expect(history[0].cost!.totalInputTokens).toBe(1000);
    expect(history[0].cost!.totalOutputTokens).toBe(500);
    expect(history[0].cost!.totalDurationMs).toBe(5000);
  });

  it('archives with null cost when no cost data', () => {
    const project = addProject();
    const session = appState.addSession(project.id, 'S1')!;
    activateSession(project.id, session.id, 'cli-no-cost');
    appState.removeSession(project.id, session.id);
    const history = appState.getSessionHistory(project.id);
    expect(history[0].cost).toBeNull();
  });

  it('records a row at creation and prunes it on removeSession when there is no cliSessionId', () => {
    const project = addProject();
    const session = appState.addSession(project.id, 'Empty')!;
    expect(appState.getSessionHistory(project.id)).toHaveLength(1);
    expect(appState.getSessionHistory(project.id)[0].state).toBe('active');
    appState.removeSession(project.id, session.id);
    expect(appState.getSessionHistory(project.id)).toHaveLength(0);
  });

  it('prunes the row when no transcript exists on disk', async () => {
    // cliSessionId is assigned at spawn (SessionStart hook) before any prompt; the row
    // exists while the tab is live, but a closed row with no transcript cannot resume.
    mockTranscriptExists.mockResolvedValue(false);
    const project = addProject();
    const session = appState.addSession(project.id, 'Spawned')!;
    appState.updateSessionCliId(project.id, session.id, 'cli-spawn-only');
    // Let the async availability probe settle so its transcript-gone answer
    // is cached before the close path reads the flag.
    await mockTranscriptExists.mock.results[0]!.value;
    appState.removeSession(project.id, session.id);
    expect(appState.getSessionHistory(project.id)).toHaveLength(0);
  });

  it('does NOT consult the transcript check for a session with no cliSessionId, and prunes its row', () => {
    const project = addProject();
    const session = appState.addSession(project.id, 'NoId')!;
    appState.removeSession(project.id, session.id);
    expect(appState.getSessionHistory(project.id)).toHaveLength(0);
    expect(mockTranscriptExists).not.toHaveBeenCalled();
  });

  it('archives once a transcript exists on disk', () => {
    mockTranscriptExists.mockResolvedValue(true);
    const project = addProject();
    const session = appState.addSession(project.id, 'Used')!;
    appState.updateSessionCliId(project.id, session.id, 'cli-used');
    appState.removeSession(project.id, session.id);
    expect(appState.getSessionHistory(project.id)).toHaveLength(1);
  });

  it('archives the cleared incarnation and keeps the tab row live', async () => {
    const project = addProject();
    const session = appState.addSession(project.id, 'S1')!;
    // Only the first incarnation has a transcript on disk.
    mockTranscriptExists.mockImplementation(async (_p: string, cliId: string) => cliId === 'cli-first');
    appState.updateSessionCliId(project.id, session.id, 'cli-first');
    // /clear: a new cliSessionId arrives — the first (real) incarnation is archived closed.
    appState.updateSessionCliId(project.id, session.id, 'cli-second');
    const cleared = appState.getSessionHistory(project.id);
    expect(cleared).toHaveLength(2);
    expect(cleared.find((a) => a.cliSessionId === 'cli-first')!.state).toBe('closed');
    const live = cleared.find((a) => a.cliSessionId === 'cli-second')!;
    expect(live.state).toBe('active');
    // Let the probe for the cleared cli id settle: its transcript never
    // materializes, so the close below must record flag=false.
    await mockTranscriptExists.mock.results[1]!.value;
    // Close the cleared session whose transcript never materialized: its row is pruned.
    appState.removeSession(project.id, session.id);
    const history = appState.getSessionHistory(project.id);
    expect(history).toHaveLength(1);
    expect(history.find((a) => a.cliSessionId === 'cli-first')!.state).toBe('closed');
    expect(history.find((a) => a.cliSessionId === 'cli-second')).toBeUndefined();
  });

  it('prunes the row when only cost data exists and no transcript on disk', async () => {
    // Cost decorates a resumable row; without a transcript the row cannot resume.
    mockCostData();
    mockTranscriptExists.mockResolvedValue(false);
    const project = addProject();
    const session = appState.addSession(project.id, 'CostOnly')!;
    appState.updateSessionCliId(project.id, session.id, 'cli-cost-no-transcript');
    // Probe settles to false: no transcript, so the closed row is removed.
    await mockTranscriptExists.mock.results[0]!.value;
    appState.removeSession(project.id, session.id);
    expect(appState.getSessionHistory(project.id)).toHaveLength(0);
  });

  it('does NOT archive diff-viewer sessions', () => {
    const project = addProject();
    const session = appState.addDiffViewerSession(project.id, '/f.ts', 'staged')!;
    appState.removeSession(project.id, session.id);
    expect(appState.getSessionHistory(project.id)).toHaveLength(0);
  });

  it('does NOT archive file-reader sessions', () => {
    const project = addProject();
    const session = appState.addFileReaderSession(project.id, '/f.ts')!;
    appState.removeSession(project.id, session.id);
    expect(appState.getSessionHistory(project.id)).toHaveLength(0);
  });

  it('does NOT archive mcp-inspector sessions', () => {
    const project = addProject();
    const session = appState.addMcpInspectorSession(project.id, 'Inspector')!;
    appState.removeSession(project.id, session.id);
    expect(appState.getSessionHistory(project.id)).toHaveLength(0);
  });

  it('keeps ONE row per conversation across resume -> close -> resume -> close (OPEN-37)', () => {
    const project = addProject();
    const session = appState.addSession(project.id, 'S1')!;
    activateSession(project.id, session.id, 'cli-abc');
    appState.removeSession(project.id, session.id);
    expect(appState.getSessionHistory(project.id)).toHaveLength(1);
    const rowId = appState.getSessionHistory(project.id)[0].id;

    // Resuming re-opens the conversation's row; closing finalizes that same row.
    for (let i = 0; i < 2; i++) {
      const resumed = appState.resumeFromHistory(project.id, rowId)!;
      expect(appState.getSessionHistory(project.id)).toHaveLength(1);
      expect(appState.getSessionHistory(project.id)[0].state).toBe('active');
      appState.removeSession(project.id, resumed.id);
    }
    const history = appState.getSessionHistory(project.id);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ id: rowId, cliSessionId: 'cli-abc', state: 'closed' });
  });

  it('records cost on the resumed conversation row', () => {
    const project = addProject();
    const session = appState.addSession(project.id, 'S1')!;
    activateSession(project.id, session.id, 'cli-abc');
    appState.removeSession(project.id, session.id);
    expect(appState.getSessionHistory(project.id)[0].cost).toBeNull();

    // Resume with cost data — the cost lands on the conversation's one row.
    const resumed = appState.resumeFromHistory(project.id, appState.getSessionHistory(project.id)[0].id)!;
    mockCostData();
    appState.removeSession(project.id, resumed.id);
    const history = appState.getSessionHistory(project.id);
    expect(history).toHaveLength(1);
    expect(history[0].cost).not.toBeNull();
    expect(history[0].cost!.totalCostUsd).toBe(0.42);
  });

  it('records the renamed name on the resumed conversation row', () => {
    const project = addProject();
    const session = appState.addSession(project.id, 'Original')!;
    activateSession(project.id, session.id, 'cli-abc');
    appState.removeSession(project.id, session.id);

    const resumed = appState.resumeFromHistory(project.id, appState.getSessionHistory(project.id)[0].id)!;
    appState.renameSession(project.id, resumed.id, 'Renamed');
    appState.removeSession(project.id, resumed.id);
    const history = appState.getSessionHistory(project.id);
    expect(history).toHaveLength(1);
    expect(history[0].name).toBe('Renamed');
  });

  it('caps history at 500 entries', () => {
    const project = addProject();
    // Manually set up 500 history entries
    const p = appState.projects.find((p) => p.id === project.id)!;
    p.sessionHistory = [];
    for (let i = 0; i < 500; i++) {
      p.sessionHistory.push({
        id: `old-${i}`,
        name: `Old ${i}`,
        providerId: 'claude',
        cliSessionId: null,
        createdAt: new Date().toISOString(),
        closedAt: new Date().toISOString(),
        cost: null,
      });
    }

    const session = appState.addSession(project.id, 'New')!;
    activateSession(project.id, session.id, 'cli-new');
    appState.removeSession(project.id, session.id);
    const history = appState.getSessionHistory(project.id);
    expect(history).toHaveLength(500);
    // Oldest entry should have been dropped
    expect(history[0].id).toBe('old-1');
    expect(history[history.length - 1].name).toBe('New');
  });

  it('emits history-changed on archive', () => {
    const project = addProject();
    const session = appState.addSession(project.id, 'S1')!;
    activateSession(project.id, session.id, 'cli-emit');
    const cb = vi.fn();
    appState.on('history-changed', cb);
    appState.removeSession(project.id, session.id);
    expect(cb).toHaveBeenCalledWith(project.id);
  });

  it('bulk removeAllSessions archives each', () => {
    const { project, sessions } = addProjectWithSessions(3);
    sessions.forEach((s, i) => { activateSession(project.id, s.id, `cli-bulk-${i}`); });
    appState.removeAllSessions(project.id);
    expect(appState.getSessionHistory(project.id)).toHaveLength(3);
  });

  it('does NOT archive when sessionHistoryEnabled is false', () => {
    appState.setPreference('sessionHistoryEnabled', false);
    const project = addProject();
    const session = appState.addSession(project.id, 'S1')!;
    appState.removeSession(project.id, session.id);
    expect(appState.getSessionHistory(project.id)).toHaveLength(0);
  });

  it('preserves existing history when sessionHistoryEnabled is disabled', () => {
    const project = addProject();
    const session1 = appState.addSession(project.id, 'S1')!;
    activateSession(project.id, session1.id, 'cli-preserve');
    appState.removeSession(project.id, session1.id);
    expect(appState.getSessionHistory(project.id)).toHaveLength(1);

    appState.setPreference('sessionHistoryEnabled', false);
    const session2 = appState.addSession(project.id, 'S2')!;
    appState.removeSession(project.id, session2.id);
    // Still 1 — second session was not archived
    expect(appState.getSessionHistory(project.id)).toHaveLength(1);
    expect(appState.getSessionHistory(project.id)[0].name).toBe('S1');
  });

  it('resumes archiving when sessionHistoryEnabled is re-enabled', () => {
    appState.setPreference('sessionHistoryEnabled', false);
    const project = addProject();
    const session1 = appState.addSession(project.id, 'S1')!;
    appState.removeSession(project.id, session1.id);
    expect(appState.getSessionHistory(project.id)).toHaveLength(0);

    appState.setPreference('sessionHistoryEnabled', true);
    const session2 = appState.addSession(project.id, 'S2')!;
    activateSession(project.id, session2.id, 'cli-resume-pref');
    appState.removeSession(project.id, session2.id);
    expect(appState.getSessionHistory(project.id)).toHaveLength(1);
    expect(appState.getSessionHistory(project.id)[0].name).toBe('S2');
  });
});

describe('getSessionHistory()', () => {
  it('returns empty array for project with no history', () => {
    const project = addProject();
    expect(appState.getSessionHistory(project.id)).toEqual([]);
  });

  it('returns empty array for nonexistent project', () => {
    expect(appState.getSessionHistory('nonexistent')).toEqual([]);
  });
});

describe('removeHistoryEntry()', () => {
  it('removes a single history entry by id', () => {
    const project = addProject();
    const s1 = appState.addSession(project.id, 'S1')!;
    const s2 = appState.addSession(project.id, 'S2')!;
    activateSession(project.id, s1.id, 'cli-s1');
    activateSession(project.id, s2.id, 'cli-s2');
    appState.removeSession(project.id, s1.id);
    appState.removeSession(project.id, s2.id);
    const historyBefore = appState.getSessionHistory(project.id);
    expect(historyBefore).toHaveLength(2);

    const entryToRemove = historyBefore.find(h => h.name === 'S1')!;
    appState.removeHistoryEntry(project.id, entryToRemove.id);
    const history = appState.getSessionHistory(project.id);
    expect(history).toHaveLength(1);
    expect(history[0].name).toBe('S2');
  });

  it('no-op for nonexistent project', () => {
    const project = addProject();
    const session = appState.addSession(project.id, 'S1')!;
    activateSession(project.id, session.id, 'cli-re-noop');
    appState.removeSession(project.id, session.id);
    const cb = vi.fn();
    appState.on('history-changed', cb);
    mockSave.mockClear();
    appState.removeHistoryEntry('bad-project', 'bad-id');
    // The real project's archived row survives; the bad-id call emits and
    // persists nothing.
    expect(appState.getSessionHistory(project.id)).toHaveLength(1);
    expect(cb).not.toHaveBeenCalled();
    expect(mockSave).not.toHaveBeenCalled();
  });

  it('no-op for nonexistent entry id', () => {
    const project = addProject();
    const session = appState.addSession(project.id, 'S1')!;
    activateSession(project.id, session.id, 'cli-noop');
    appState.removeSession(project.id, session.id);
    appState.removeHistoryEntry(project.id, 'nonexistent');
    expect(appState.getSessionHistory(project.id)).toHaveLength(1);
  });

  it('emits history-changed', () => {
    const project = addProject();
    const session = appState.addSession(project.id, 'S1')!;
    activateSession(project.id, session.id, 'cli-emit-hist');
    appState.removeSession(project.id, session.id);
    const entry = appState.getSessionHistory(project.id)[0];
    const cb = vi.fn();
    appState.on('history-changed', cb);
    appState.removeHistoryEntry(project.id, entry.id);
    expect(cb).toHaveBeenCalledWith(project.id);
  });

  it('persists after removal', () => {
    const project = addProject();
    const session = appState.addSession(project.id, 'S1')!;
    activateSession(project.id, session.id, 'cli-persist');
    appState.removeSession(project.id, session.id);
    const entry = appState.getSessionHistory(project.id)[0];
    mockSave.mockClear();
    appState.removeHistoryEntry(project.id, entry.id);
    appState.flushPersist();
    expect(mockSave).toHaveBeenCalled();
  });

  it('refuses the row of a running tab and allows it once closed', () => {
    const project = addProject();
    const session = appState.addSession(project.id, 'S1')!;
    activateSession(project.id, session.id, 'cli-live-row');

    const active = appState.getSessionHistory(project.id).find((h) => h.state === 'active');
    expect(active?.liveSessionId).toBe(session.id);

    appState.removeHistoryEntry(project.id, active!.id);
    expect(appState.getSessionHistory(project.id).map((h) => h.id)).toContain(active!.id);

    // Closing finalizes the row in place; only then is it removable history.
    appState.removeSession(project.id, session.id);
    expect(appState.getSessionHistory(project.id).find((h) => h.id === active!.id)?.state).toBe('closed');

    appState.removeHistoryEntry(project.id, active!.id);
    expect(appState.getSessionHistory(project.id).map((h) => h.id)).not.toContain(active!.id);
  });
});

describe('clearSessionHistory()', () => {
  it('with a tool, clears only that tool\'s closed rows (a row without a provider is Claude Code)', () => {
    const project = addProject();
    const base = { cliSessionId: null, createdAt: '2026-12-01T00:00:00.000Z', closedAt: '2026-12-01T01:00:00.000Z', cost: null };
    project.sessionHistory = [
      { ...base, id: 'c', name: 'c', providerId: 'claude' },
      { ...base, id: 'legacy', name: 'legacy', providerId: undefined as never },
      { ...base, id: 'b', name: 'b', providerId: 'pi-bolt' },
      { ...base, id: 'bfav', name: 'bfav', providerId: 'pi-bolt', bookmarked: true },
    ];
    appState.clearSessionHistory(project.id, 'pi-bolt');
    expect(appState.getSessionHistory(project.id).map((a) => a.id)).toEqual(['c', 'legacy', 'bfav']);
    appState.clearSessionHistory(project.id, 'claude');
    expect(appState.getSessionHistory(project.id).map((a) => a.id)).toEqual(['bfav']);
  });

  it('clears all history for a project', () => {
    const { project, sessions } = addProjectWithSessions(3);
    sessions.forEach((s, i) => { activateSession(project.id, s.id, `cli-clear-${i}`); });
    appState.removeAllSessions(project.id);
    expect(appState.getSessionHistory(project.id)).toHaveLength(3);
    appState.clearSessionHistory(project.id);
    expect(appState.getSessionHistory(project.id)).toEqual([]);
  });

  it('keeps the row of a running session', () => {
    const project = addProject();
    const session = appState.addSession(project.id, 'S-live')!;
    expect(
      appState.getSessionHistory(project.id).some((a) => a.state === 'active' && a.liveSessionId === session.id),
    ).toBe(true);
    appState.clearSessionHistory(project.id);
    const history = appState.getSessionHistory(project.id);
    expect(history).toHaveLength(1);
    expect(history[0].state).toBe('active');
  });

  it('emits history-changed', () => {
    const project = addProject();
    const session = appState.addSession(project.id, 'S1')!;
    activateSession(project.id, session.id, 'cli-clear-emit');
    appState.removeSession(project.id, session.id);
    const cb = vi.fn();
    appState.on('history-changed', cb);
    appState.clearSessionHistory(project.id);
    expect(cb).toHaveBeenCalledWith(project.id);
  });

  it('persists', () => {
    const project = addProject();
    const session = appState.addSession(project.id, 'S1')!;
    activateSession(project.id, session.id, 'cli-clear-persist');
    appState.removeSession(project.id, session.id);
    mockSave.mockClear();
    appState.clearSessionHistory(project.id);
    appState.flushPersist();
    expect(mockSave).toHaveBeenCalled();
  });

  it('no-op for nonexistent project', () => {
    const project = addProject();
    const session = appState.addSession(project.id, 'S1')!;
    activateSession(project.id, session.id, 'cli-clear-noop');
    appState.removeSession(project.id, session.id);
    const cb = vi.fn();
    appState.on('history-changed', cb);
    mockSave.mockClear();
    appState.clearSessionHistory('nonexistent');
    // A missing project must not clear (or touch) the real project's rows,
    // emit an event, or schedule a save.
    expect(appState.getSessionHistory(project.id)).toHaveLength(1);
    expect(cb).not.toHaveBeenCalled();
    expect(mockSave).not.toHaveBeenCalled();
  });

  it('preserves bookmarked sessions when clearing', () => {
    const { project, sessions } = addProjectWithSessions(3);
    sessions.forEach((s, i) => { activateSession(project.id, s.id, `cli-bm-clear-${i}`); });
    appState.removeAllSessions(project.id);
    const historyBefore = appState.getSessionHistory(project.id);
    expect(historyBefore).toHaveLength(3);

    const entryToBookmark = historyBefore.find(h => h.name === sessions[1].name)!;
    appState.toggleBookmark(project.id, entryToBookmark.id);
    appState.clearSessionHistory(project.id);
    const remaining = appState.getSessionHistory(project.id);
    expect(remaining).toHaveLength(1);
    expect(remaining[0].name).toBe(sessions[1].name);
    expect(remaining[0].bookmarked).toBe(true);
  });
});

describe('toggleBookmark()', () => {
  it('toggles bookmark on a history entry', () => {
    const project = addProject();
    const session = appState.addSession(project.id, 'S1')!;
    activateSession(project.id, session.id, 'cli-bm-toggle');
    appState.removeSession(project.id, session.id);

    const entry = appState.getSessionHistory(project.id)[0];
    expect(entry.bookmarked).toBeFalsy();

    appState.toggleBookmark(project.id, entry.id);
    expect(appState.getSessionHistory(project.id)[0].bookmarked).toBe(true);

    appState.toggleBookmark(project.id, entry.id);
    expect(appState.getSessionHistory(project.id)[0].bookmarked).toBe(false);
  });

  it('emits history-changed', () => {
    const project = addProject();
    const session = appState.addSession(project.id, 'S1')!;
    activateSession(project.id, session.id, 'cli-bm-emit');
    appState.removeSession(project.id, session.id);
    const entry = appState.getSessionHistory(project.id)[0];
    const cb = vi.fn();
    appState.on('history-changed', cb);
    appState.toggleBookmark(project.id, entry.id);
    expect(cb).toHaveBeenCalledWith(project.id);
  });

  it('persists after toggling', () => {
    const project = addProject();
    const session = appState.addSession(project.id, 'S1')!;
    activateSession(project.id, session.id, 'cli-bm-persist');
    appState.removeSession(project.id, session.id);
    const entry = appState.getSessionHistory(project.id)[0];
    mockSave.mockClear();
    appState.toggleBookmark(project.id, entry.id);
    appState.flushPersist();
    expect(mockSave).toHaveBeenCalled();
  });

  it('no-op for nonexistent project', () => {
    const project = addProject();
    const session = appState.addSession(project.id, 'S1')!;
    activateSession(project.id, session.id, 'cli-bm-badproj');
    appState.removeSession(project.id, session.id);
    const cb = vi.fn();
    appState.on('history-changed', cb);
    mockSave.mockClear();
    appState.toggleBookmark('bad-project', 'bad-id');
    // The real project's entry survives untouched; nothing is emitted or
    // persisted for a lookup that matched no project.
    expect(appState.getSessionHistory(project.id)).toHaveLength(1);
    expect(appState.getSessionHistory(project.id)[0].bookmarked).toBeFalsy();
    expect(cb).not.toHaveBeenCalled();
    expect(mockSave).not.toHaveBeenCalled();
  });

  it('no-op for nonexistent entry', () => {
    const project = addProject();
    const session = appState.addSession(project.id, 'S1')!;
    activateSession(project.id, session.id, 'cli-bm-noop');
    appState.removeSession(project.id, session.id);
    expect(appState.getSessionHistory(project.id)[0].bookmarked).toBeFalsy();
    const cb = vi.fn();
    appState.on('history-changed', cb);
    mockSave.mockClear();
    appState.toggleBookmark(project.id, 'nonexistent');
    // The real entry keeps its flag and count; the failed toggle emits and
    // persists nothing.
    expect(appState.getSessionHistory(project.id)).toHaveLength(1);
    expect(appState.getSessionHistory(project.id)[0].bookmarked).toBeFalsy();
    expect(cb).not.toHaveBeenCalled();
    expect(mockSave).not.toHaveBeenCalled();
  });

  it('archived entries from same session via /clear get unique IDs', () => {
    const project = addProject();
    const session = appState.addSession(project.id, 'S1')!;
    activateSession(project.id, session.id, 'cli-first');
    // Simulate /clear: session gets a new CLI session ID, old state is archived
    activateSession(project.id, session.id, 'cli-second');
    // Close the session — archives again with the new CLI session ID
    appState.removeSession(project.id, session.id);
    const history = appState.getSessionHistory(project.id);
    expect(history).toHaveLength(2);
    // Both entries must have unique IDs
    expect(history[0].id).not.toBe(history[1].id);

    // Bookmarking each entry should only affect that entry
    appState.toggleBookmark(project.id, history[1].id);
    const afterToggle = appState.getSessionHistory(project.id);
    expect(afterToggle[1].bookmarked).toBe(true);
    expect(afterToggle[0].bookmarked).toBeFalsy();
  });
});

describe('resumeFromHistory()', () => {
  it('creates new session from archived entry', () => {
    const project = addProject();
    const session = appState.addSession(project.id, 'S1')!;
    activateSession(project.id, session.id, 'cli-resume');
    appState.removeSession(project.id, session.id);

    const archived = appState.getSessionHistory(project.id)[0];
    const resumed = appState.resumeFromHistory(project.id, archived.id)!;
    expect(resumed).toBeDefined();
    expect(resumed.cliSessionId).toBe('cli-resume');
    expect(resumed.name).toBe('S1');
    expect(resumed.providerId).toBe('claude');
    expect(resumed.id).not.toBe(session.id); // new id
    expect(resumed.createdAt).toBeDefined(); // has its own createdAt
  });

  it('sets resumed session as active', () => {
    const project = addProject();
    const session = appState.addSession(project.id, 'S1')!;
    activateSession(project.id, session.id, 'cli-123');
    appState.removeSession(project.id, session.id);

    const archived = appState.getSessionHistory(project.id)[0];
    const resumed = appState.resumeFromHistory(project.id, archived.id)!;
    expect(appState.activeProject!.activeSessionId).toBe(resumed.id);
  });

  it('emits session-added and session-changed', () => {
    const project = addProject();
    const session = appState.addSession(project.id, 'S1')!;
    activateSession(project.id, session.id, 'cli-123');
    appState.removeSession(project.id, session.id);

    const addedCb = vi.fn();
    const changedCb = vi.fn();
    appState.on('session-added', addedCb);
    appState.on('session-changed', changedCb);

    const archived = appState.getSessionHistory(project.id)[0];
    appState.resumeFromHistory(project.id, archived.id);
    expect(addedCb).toHaveBeenCalledTimes(1);
    expect(changedCb).toHaveBeenCalledTimes(1);
  });

  it('returns undefined for nonexistent project', () => {
    expect(appState.resumeFromHistory('nonexistent', 'any')).toBeUndefined();
  });

  it('returns undefined for nonexistent archived id', () => {
    const project = addProject();
    expect(appState.resumeFromHistory(project.id, 'nonexistent')).toBeUndefined();
  });

  it('returns undefined when archived session has no cliSessionId', () => {
    const project = addProject();
    // A legacy history entry with no cliSessionId (cannot be created via removeSession
    // anymore, but may exist in older persisted state).
    const p = appState.projects.find((pp) => pp.id === project.id)!;
    p.sessionHistory = [{
      id: 'legacy-1',
      name: 'Legacy',
      providerId: 'claude',
      cliSessionId: null,
      createdAt: new Date().toISOString(),
      closedAt: new Date().toISOString(),
      cost: null,
    }];
    expect(appState.resumeFromHistory(project.id, 'legacy-1')).toBeUndefined();
  });

  it('activates existing tab instead of creating duplicate when cliSessionId matches', () => {
    const project = addProject();
    const session = appState.addSession(project.id, 'S1')!;
    activateSession(project.id, session.id, 'cli-dup');
    appState.removeSession(project.id, session.id);

    // Resume once — creates a new tab
    const archived = appState.getSessionHistory(project.id)[0];
    const first = appState.resumeFromHistory(project.id, archived.id)!;
    expect(appState.activeProject!.sessions).toHaveLength(1);

    // Add another session to switch away
    appState.addSession(project.id, 'S2');
    expect(appState.activeProject!.activeSessionId).not.toBe(first.id);

    // Resume same history entry again — should activate existing tab, not create a new one
    const second = appState.resumeFromHistory(project.id, archived.id)!;
    expect(second.id).toBe(first.id);
    expect(appState.activeProject!.sessions).toHaveLength(2); // S1 resumed + S2, not 3
    expect(appState.activeProject!.activeSessionId).toBe(first.id);
  });

  it('does not emit session-added when activating existing tab', () => {
    const project = addProject();
    const session = appState.addSession(project.id, 'S1')!;
    activateSession(project.id, session.id, 'cli-dup');
    appState.removeSession(project.id, session.id);

    const archived = appState.getSessionHistory(project.id)[0];
    appState.resumeFromHistory(project.id, archived.id);

    const addedCb = vi.fn();
    appState.on('session-added', addedCb);
    appState.resumeFromHistory(project.id, archived.id);
    expect(addedCb).not.toHaveBeenCalled();
  });

  it('persists', () => {
    const project = addProject();
    const session = appState.addSession(project.id, 'S1')!;
    activateSession(project.id, session.id, 'cli-123');
    appState.removeSession(project.id, session.id);
    mockSave.mockClear();

    const archived = appState.getSessionHistory(project.id)[0];
    appState.resumeFromHistory(project.id, archived.id);
    appState.flushPersist();
    expect(mockSave).toHaveBeenCalled();
  });

  it('adds resumed session to splitPanes when in swarm mode', () => {
    const project = addProject();
    const session = appState.addSession(project.id, 'S1')!;
    activateSession(project.id, session.id, 'cli-swarm');
    appState.removeSession(project.id, session.id);

    // Switch to swarm mode
    project.layout.mode = 'swarm';
    project.layout.splitPanes = [];

    const archived = appState.getSessionHistory(project.id)[0];
    const resumed = appState.resumeFromHistory(project.id, archived.id)!;
    expect(resumed).toBeDefined();
    expect(project.layout.splitPanes).toContain(resumed.id);
  });

  it('does not add to splitPanes when in tabs mode', () => {
    const project = addProject();
    const session = appState.addSession(project.id, 'S1')!;
    activateSession(project.id, session.id, 'cli-tabs');
    appState.removeSession(project.id, session.id);

    project.layout.mode = 'tabs';
    project.layout.splitPanes = [];

    const archived = appState.getSessionHistory(project.id)[0];
    const resumed = appState.resumeFromHistory(project.id, archived.id)!;
    expect(resumed).toBeDefined();
    expect(project.layout.splitPanes).toHaveLength(0);
  });
});

describe('resumeFromHistorySafe()', () => {
  function archiveOne(cliId = 'cli-safe') {
    const project = addProject();
    const session = appState.addSession(project.id, 'S1')!;
    activateSession(project.id, session.id, cliId);
    appState.removeSession(project.id, session.id);
    return { project, archived: appState.getSessionHistory(project.id)[0] };
  }

  it('resumes when the transcript still exists', async () => {
    mockTranscriptExists.mockResolvedValue(true);
    const { project, archived } = archiveOne('cli-exists');
    const resumed = await appState.resumeFromHistorySafe(project.id, archived.id);
    expect(resumed).toBeDefined();
    expect(resumed!.cliSessionId).toBe('cli-exists');
    // The resumed tab re-opens the conversation's row (OPEN-37).
    expect(appState.getSessionHistory(project.id)).toHaveLength(1);
    expect(appState.getSessionHistory(project.id)[0]).toMatchObject({ id: archived.id, state: 'active', liveSessionId: resumed!.id });
  });

  it('removes the stale row, persists and emits transcript-missing with its name', async () => {
    // Archive while the probe still says "exists" so the row is resumable until
    // the resume probe flips it; the failed probe must prune the dead row.
    const { project, archived } = archiveOne('cli-gone');
    mockTranscriptExists.mockResolvedValue(false);
    const cb = vi.fn();
    appState.on('transcript-missing', cb);
    mockSave.mockClear();

    const resumed = await appState.resumeFromHistorySafe(project.id, archived.id);

    expect(resumed).toBeUndefined();
    expect(appState.getSessionHistory(project.id)).toHaveLength(0);
    appState.flushPersist();
    expect(mockSave).toHaveBeenCalled();
    expect(cb).toHaveBeenCalledWith({ projectId: project.id, archivedId: archived.id, name: archived.name });
  });

  it('removes a crash row when the transcript is missing too', async () => {
    const project = addProject();
    const session = appState.addSession(project.id, 'S1')!;
    activateSession(project.id, session.id, 'cli-crash');
    appState.removeSession(project.id, session.id, { exitReason: 'unhandled_rejection', exitCode: 1 });
    const archived = appState.getSessionHistory(project.id)[0];
    mockTranscriptExists.mockResolvedValue(false);
    const cb = vi.fn();
    appState.on('transcript-missing', cb);

    const resumed = await appState.resumeFromHistorySafe(project.id, archived.id);

    expect(resumed).toBeUndefined();
    expect(appState.getSessionHistory(project.id)).toHaveLength(0);
    expect(cb).toHaveBeenCalledWith({ projectId: project.id, archivedId: archived.id, name: archived.name });
  });

  it('emits transcript-missing only once when two resumes race the same dead row', async () => {
    // Double-click shape: both resumes start before either probe resolves; the
    // first to finish removes the row, the second must not toast a second time.
    const { project, archived } = archiveOne('cli-race');
    // Both resumes must have their probe in flight before any resolves (the
    // real double-click shape): collect one resolver per probe call.
    const pending: Array<(gone: boolean) => void> = [];
    mockTranscriptExists.mockImplementation(() => new Promise<boolean>((resolve) => {
      pending.push(() => resolve(false));
    }));
    const cb = vi.fn();
    appState.on('transcript-missing', cb);

    const first = appState.resumeFromHistorySafe(project.id, archived.id);
    const second = appState.resumeFromHistorySafe(project.id, archived.id);
    // Both probes resolved false; the first resume removes the row, the
    // second must find it gone and stay silent.
    for (const release of pending) release(false);
    await Promise.all([first, second]);

    expect(appState.getSessionHistory(project.id)).toHaveLength(0);
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it('returns undefined without checking the transcript when there is no cliSessionId', async () => {
    const project = addProject();
    // Legacy entry with no cliSessionId (older persisted state).
    const p = appState.projects.find((pp) => pp.id === project.id)!;
    p.sessionHistory = [{
      id: 'legacy-1',
      name: 'Legacy',
      providerId: 'claude',
      cliSessionId: null,
      createdAt: new Date().toISOString(),
      closedAt: new Date().toISOString(),
      cost: null,
    }];

    const resumed = await appState.resumeFromHistorySafe(project.id, 'legacy-1');
    expect(resumed).toBeUndefined();
    expect(mockTranscriptExists).not.toHaveBeenCalled();
    // The entry is left in place (no cliSessionId means there was nothing to verify).
    expect(appState.getSessionHistory(project.id)).toHaveLength(1);
  });

  it('returns undefined for a nonexistent project', async () => {
    expect(await appState.resumeFromHistorySafe('nope', 'any')).toBeUndefined();
  });
});

describe('renameSession() history sync', () => {
  it('updates matching history entry name on rename', () => {
    const project = addProject();
    const session = appState.addSession(project.id, 'Original')!;
    activateSession(project.id, session.id, 'cli-sync');
    appState.removeSession(project.id, session.id);

    const resumed = appState.resumeFromHistory(project.id, appState.getSessionHistory(project.id)[0].id)!;
    appState.renameSession(project.id, resumed.id, 'Updated');
    // A live tab renames its own (active) row: the conversation's one row.
    const history = appState.getSessionHistory(project.id);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ state: 'active', name: 'Updated' });
  });

  it('emits history-changed on rename', () => {
    const project = addProject();
    const session = appState.addSession(project.id, 'S1')!;
    activateSession(project.id, session.id, 'cli-sync');
    appState.removeSession(project.id, session.id);

    const resumed = appState.resumeFromHistory(project.id, appState.getSessionHistory(project.id)[0].id)!;
    const cb = vi.fn();
    appState.on('history-changed', cb);
    appState.renameSession(project.id, resumed.id, 'New Name');
    expect(cb).toHaveBeenCalledWith(project.id);
  });

  it('does not affect history when session has no cliSessionId', () => {
    const project = addProject();
    const session = appState.addSession(project.id, 'S1')!;
    const cb = vi.fn();
    appState.on('history-changed', cb);
    appState.renameSession(project.id, session.id, 'Renamed');
    expect(cb).not.toHaveBeenCalled();
  });
});

describe('openCliSession()', () => {
  it('creates a new session with the given cliSessionId', () => {
    const project = addProject();
    const session = appState.openCliSession(project.id, 'cli-abc-123', 'My Session')!;
    expect(session).toBeDefined();
    expect(session.cliSessionId).toBe('cli-abc-123');
    expect(session.name).toBe('My Session');
    expect(session.providerId).toBe('claude');
  });

  it('sets the new session as active', () => {
    const project = addProject();
    const session = appState.openCliSession(project.id, 'cli-abc-123', 'My Session')!;
    expect(appState.activeProject!.activeSessionId).toBe(session.id);
  });

  it('activates existing tab when cliSessionId already open', () => {
    const project = addProject();
    const first = appState.openCliSession(project.id, 'cli-same', 'Session A')!;
    appState.addSession(project.id, 'Other');
    expect(appState.activeProject!.activeSessionId).not.toBe(first.id);

    const second = appState.openCliSession(project.id, 'cli-same', 'Session A')!;
    expect(second.id).toBe(first.id);
    expect(appState.activeProject!.sessions).toHaveLength(2); // no duplicate created
  });

  it('emits session-added for new session', () => {
    const project = addProject();
    const addedCb = vi.fn();
    appState.on('session-added', addedCb);
    appState.openCliSession(project.id, 'cli-xyz', 'S');
    expect(addedCb).toHaveBeenCalledTimes(1);
  });

  it('does not emit session-added when activating existing tab', () => {
    const project = addProject();
    appState.openCliSession(project.id, 'cli-dup', 'S');
    const addedCb = vi.fn();
    appState.on('session-added', addedCb);
    appState.openCliSession(project.id, 'cli-dup', 'S');
    expect(addedCb).not.toHaveBeenCalled();
  });

  it('returns undefined for nonexistent project', () => {
    expect(appState.openCliSession('no-such-project', 'cli-123', 'S')).toBeUndefined();
  });

  it('persists state after opening session', () => {
    const project = addProject();
    mockSave.mockClear();
    appState.openCliSession(project.id, 'cli-persist', 'S');
    appState.flushPersist();
    expect(mockSave).toHaveBeenCalled();
  });

  it('appends to swarm splitPanes when in swarm mode', () => {
    const project = addProject();
    appState.toggleSwarm();
    const session = appState.openCliSession(project.id, 'cli-swarm', 'S')!;
    expect(appState.activeProject!.layout.splitPanes).toContain(session.id);
  });
});

