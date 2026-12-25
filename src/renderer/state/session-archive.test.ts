import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../session-cost.js', () => ({
  getCost: vi.fn().mockReturnValue(null),
}));

let uuidCounter = 0;
vi.stubGlobal('crypto', {
  randomUUID: () => `uuid-${++uuidCounter}`,
});
import { archiveSession, archiveSessionOnCreate, buildResumedSession, buildResumedSessionFromCliId, CLOSED_HISTORY_RETENTION, findCreateEntry, pruneClosedHistoryRows, pruneUnresumableHistory, syncCreateEntryCliId } from './session-archive';
import type { ArchivedSession, ProjectRecord, SessionRecord } from '../../shared/types';

beforeEach(() => {
  uuidCounter = 0;
});

function makeProject(): ProjectRecord {
  return {
    id: 'p1',
    name: 'P',
    path: '/tmp/p',
    sessions: [],
    activeSessionId: null,
    layout: { mode: 'tabs', splitPanes: [], splitDirection: 'horizontal' },
  };
}

function makeSession(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: 's1',
    name: 'Session 1',
    providerId: 'claude',
    cliSessionId: 'cli-1',
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

describe('buildResumedSessionFromCliId()', () => {
  it('creates a SessionRecord with the given cliSessionId', () => {
    const session = buildResumedSessionFromCliId('cli-abc-123', 'My Session');
    expect(session.cliSessionId).toBe('cli-abc-123');
    expect(session.name).toBe('My Session');
  });

  it('defaults providerId to claude', () => {
    const session = buildResumedSessionFromCliId('cli-xyz', 'Test');
    expect(session.providerId).toBe('claude');
  });

  it('accepts an explicit providerId', () => {
    const session = buildResumedSessionFromCliId('cli-xyz', 'Test', 'codex');
    expect(session.providerId).toBe('codex');
  });

  it('generates a unique id each call', () => {
    const a = buildResumedSessionFromCliId('cli-1', 'A');
    const b = buildResumedSessionFromCliId('cli-2', 'B');
    expect(a.id).not.toBe(b.id);
  });

  it('sets createdAt to a valid ISO timestamp', () => {
    const before = new Date().toISOString();
    const session = buildResumedSessionFromCliId('cli-t', 'T');
    const after = new Date().toISOString();
    expect(session.createdAt >= before).toBe(true);
    expect(session.createdAt <= after).toBe(true);
  });

  it('does not set type field (plain CLI session)', () => {
    const session = buildResumedSessionFromCliId('cli-t', 'T');
    expect((session as unknown as Record<string, unknown>).type).toBeUndefined();
  });
});

describe('teamMemberId propagation', () => {
  it('archiveSession copies teamMemberId from session into the archive entry', () => {
    const project = makeProject();
    archiveSession(project, makeSession({ teamMemberId: 'member-42' }));
    expect(project.sessionHistory).toHaveLength(1);
    expect(project.sessionHistory![0].teamMemberId).toBe('member-42');
  });

  it('archiveSession leaves teamMemberId undefined when the session has none', () => {
    const project = makeProject();
    archiveSession(project, makeSession());
    expect(project.sessionHistory![0].teamMemberId).toBeUndefined();
  });

  it('archiveSession backfills teamMemberId on existing entry sharing cliSessionId', () => {
    const project = makeProject();
    archiveSession(project, makeSession({ cliSessionId: 'cli-share' }));
    expect(project.sessionHistory![0].teamMemberId).toBeUndefined();
    archiveSession(project, makeSession({ cliSessionId: 'cli-share', teamMemberId: 'member-7' }));
    expect(project.sessionHistory).toHaveLength(1);
    expect(project.sessionHistory![0].teamMemberId).toBe('member-7');
  });

  it('buildResumedSession carries teamMemberId forward', () => {
    const session = buildResumedSession({
      id: 'a1',
      name: 'Old',
      providerId: 'claude',
      cliSessionId: 'cli-9',
      createdAt: new Date().toISOString(),
      closedAt: new Date().toISOString(),
      teamMemberId: 'member-99',
      cost: null,
    });
    expect(session.teamMemberId).toBe('member-99');
  });
});

describe('buildResumedSession resume source', () => {
  // A FineVibe launch writes its transcript only into its own exclusive dir,
  // so resuming a row must name the row's OWN UI session id; without it the
  // CLI opens a NEW conversation (main resolves the transcript from that dir).
  it('carries the liveSessionId of the source row as resumeSourceSessionId', () => {
    const session = buildResumedSession({
      id: 'a2',
      name: 'Old',
      providerId: 'pi',
      cliSessionId: 'cli-9',
      createdAt: new Date().toISOString(),
      closedAt: new Date().toISOString(),
      liveSessionId: 'ui-77',
      cost: null,
    });
    expect(session.resumeSourceSessionId).toBe('ui-77');
  });

  it('leaves resumeSourceSessionId undefined for rows without a liveSessionId', () => {
    const session = buildResumedSession({
      id: 'a3',
      name: 'Legacy',
      providerId: 'claude',
      cliSessionId: 'cli-8',
      createdAt: new Date().toISOString(),
      cost: null,
    });
    expect(session.resumeSourceSessionId).toBeUndefined();
  });
});

describe('exitReason', () => {
  it('keeps process details for a crashed session', () => {
    const project = makeProject();
    archiveSession(project, makeSession(), { exitReason: 'unhandled_rejection', exitCode: 1, exitSignal: 9, processId: 2028 });
    expect(project.sessionHistory?.[0]).toMatchObject({ exitReason: 'unhandled_rejection', exitCode: 1, exitSignal: 9, processId: 2028 });
  });
  it('removes a crash entry when its transcript is unavailable', () => {
    const project = makeProject();
    archiveSession(project, makeSession({ cliSessionId: null }), { exitReason: 'unhandled_rejection', exitCode: 1, processId: 2028, transcriptAvailable: false });
    expect(project.sessionHistory ?? []).toHaveLength(0);
  });

  it('removes the creation row (finalize by liveSessionId) when the transcript is unavailable', () => {
    const project = makeProject();
    const session = makeSession({ cliSessionId: null });
    // The row archiveSessionOnCreate wrote at spawn, mirrored by liveSessionId.
    archiveSessionOnCreate(project, session);
    expect(project.sessionHistory).toHaveLength(1);
    archiveSession(project, session, { transcriptAvailable: false, finalize: true });
    expect(project.sessionHistory).toHaveLength(0);
  });

  it('removes the closed row sharing the cliSessionId when the transcript is unavailable', () => {
    const project = makeProject();
    archiveSession(project, makeSession({ cliSessionId: 'cli-gone' }));
    expect(project.sessionHistory).toHaveLength(1);
    archiveSession(project, makeSession({ cliSessionId: 'cli-gone' }), { transcriptAvailable: false });
    expect(project.sessionHistory).toHaveLength(0);
  });

  it('pruneUnresumableHistory drops closed transcript-missing rows and keeps the rest', () => {
    const project = makeProject();
    archiveSession(project, makeSession({ cliSessionId: 'cli-keep' }));
    project.sessionHistory!.push({
      id: 'dead-1',
      name: 'Dead',
      providerId: 'claude',
      cliSessionId: 'cli-dead',
      createdAt: '2026-01-01T00:00:00.000Z',
      closedAt: '2026-01-01T01:00:00.000Z',
      state: 'closed',
      transcriptAvailable: false,
      cost: null,
    });
    expect(pruneUnresumableHistory(project)).toBe(true);
    expect(project.sessionHistory!.map((a) => a.cliSessionId)).toEqual(['cli-keep']);
    // Idempotent: a second call has nothing left to drop.
    expect(pruneUnresumableHistory(project)).toBe(false);
  });
  it('archiveSession sets exitReason on the new entry when provided', () => {
    const project = makeProject();
    archiveSession(project, makeSession(), { exitReason: 'unhandled_rejection' });
    expect(project.sessionHistory).toHaveLength(1);
    expect(project.sessionHistory![0].exitReason).toBe('unhandled_rejection');
  });

  it('archiveSession leaves exitReason undefined when opts are absent', () => {
    const project = makeProject();
    archiveSession(project, makeSession());
    expect(project.sessionHistory![0].exitReason).toBeUndefined();
  });

  it('re-archiving with a reason updates the existing entry in place', () => {
    const project = makeProject();
    archiveSession(project, makeSession({ cliSessionId: 'cli-crash' }));
    expect(project.sessionHistory![0].exitReason).toBeUndefined();
    archiveSession(project, makeSession({ cliSessionId: 'cli-crash' }), { exitReason: 'unhandled_rejection' });
    expect(project.sessionHistory).toHaveLength(1);
    expect(project.sessionHistory![0].exitReason).toBe('unhandled_rejection');
  });

  it('re-archiving without a reason does not clear an existing exitReason', () => {
    const project = makeProject();
    archiveSession(project, makeSession({ cliSessionId: 'cli-crash' }), { exitReason: 'unhandled_rejection' });
    archiveSession(project, makeSession({ cliSessionId: 'cli-crash' }));
    expect(project.sessionHistory).toHaveLength(1);
    expect(project.sessionHistory![0].exitReason).toBe('unhandled_rejection');
  });
});

describe('history-on-create', () => {
  it('records one active row per spawn', () => {
    const project = makeProject();
    const session = makeSession({ cliSessionId: null });
    archiveSessionOnCreate(project, session);
    expect(project.sessionHistory).toHaveLength(1);
    expect(project.sessionHistory![0]).toMatchObject({ liveSessionId: 's1', state: 'active', cliSessionId: null });
    expect(project.sessionHistory![0].closedAt).toBeUndefined();
    archiveSessionOnCreate(project, session);
    expect(project.sessionHistory).toHaveLength(1);
    expect(findCreateEntry(project, 's1')?.id).toBe(project.sessionHistory![0].id);
  });

  it('mirrors the discovered cliSessionId onto the active row', () => {
    const project = makeProject();
    archiveSessionOnCreate(project, makeSession({ cliSessionId: null }));
    expect(syncCreateEntryCliId(project, 's1', 'cli-9')).toBe(true);
    expect(project.sessionHistory![0].cliSessionId).toBe('cli-9');
    expect(syncCreateEntryCliId(project, 'ghost', 'x')).toBe(false);
  });

  it('finalizes the create row in place at close', () => {
    const project = makeProject();
    archiveSessionOnCreate(project, makeSession({ cliSessionId: null }));
    syncCreateEntryCliId(project, 's1', 'cli-9');
    archiveSession(project, makeSession({ cliSessionId: 'cli-9' }), { finalize: true });
    expect(project.sessionHistory).toHaveLength(1);
    expect(project.sessionHistory![0]).toMatchObject({ state: 'closed', cliSessionId: 'cli-9' });
    expect(project.sessionHistory![0].closedAt).toBeTruthy();
    expect(findCreateEntry(project, 's1')).toBeUndefined();
  });

  it('a /clear segment archive never touches the live row', () => {
    const project = makeProject();
    archiveSessionOnCreate(project, makeSession({ cliSessionId: null }));
    syncCreateEntryCliId(project, 's1', 'cli-old');
    // updateSessionCliId archives the OLD conversation on the same tab (no finalize).
    archiveSession(project, makeSession({ cliSessionId: 'cli-old' }));
    expect(project.sessionHistory).toHaveLength(2);
    expect(project.sessionHistory![0].state).toBe('active');
    expect(project.sessionHistory![0].cliSessionId).toBe('cli-old');
    expect(project.sessionHistory![1].cliSessionId).toBe('cli-old');
  });

  it('the cap never prunes a running row', () => {
    const project = makeProject();
    // PA-06: the exemption now follows the live tab — an 'active' row is
    // exempt only while a session with its liveSessionId exists.
    project.sessions = [makeSession({ id: 'other-tab' })];
    const history: ArchivedSession[] = Array.from({ length: 499 }, (_, i) => ({
      id: `c${i}`,
      name: 'closed',
      providerId: 'claude' as const,
      cliSessionId: `c${i}`,
      createdAt: '2026-01-01T00:00:00.000Z',
      closedAt: '2026-01-01T00:00:00.000Z',
      cost: null,
    }));
    history.push({
      id: 'act',
      name: 'live',
      providerId: 'claude' as const,
      cliSessionId: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      closedAt: '2026-01-01T00:00:00.000Z',
      cost: null,
      state: 'active' as const,
      // A different tab's row — finalize must not consume it.
      liveSessionId: 'other-tab',
    });
    project.sessionHistory = history;
    archiveSession(project, makeSession({ cliSessionId: 'cli-1' }), { finalize: true });
    expect(project.sessionHistory!.length).toBeLessThanOrEqual(500);
    expect(project.sessionHistory!.some((a) => a.state === 'active')).toBe(true);
  });
});

describe('history cap exemptions (PA-06)', () => {
  const makeClosedRow = (id: string, overrides: Partial<ArchivedSession> = {}): ArchivedSession => ({
    id,
    name: 'row',
    providerId: 'claude',
    cliSessionId: id,
    createdAt: '2026-01-01T00:00:00.000Z',
    closedAt: '2026-01-01T00:00:00.000Z',
    cost: null,
    ...overrides,
  });
  const makeActiveRow = (id: string, liveSessionId: string): ArchivedSession => ({
    id,
    name: 'live',
    providerId: 'claude',
    cliSessionId: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    state: 'active',
    liveSessionId,
    cost: null,
  });

  it('bounds a history of only bookmarked rows (previously unbounded)', () => {
    const project = makeProject();
    project.sessionHistory = Array.from({ length: 501 }, (_, i) =>
      makeClosedRow(`b${i}`, { bookmarked: true }),
    );
    archiveSession(project, makeSession({ cliSessionId: 'cli-new' }));
    // 502 rows, cap 500 → 2 dropped. Only the newest 50 bookmarks are exempt,
    // so the old "bookmarked survives forever" immunity is gone.
    expect(project.sessionHistory!.length).toBe(500);
  });

  it('keeps the newest 50 bookmarks; the 51st-newest is prunable', () => {
    const project = makeProject();
    const plain = Array.from({ length: 500 }, (_, i) => makeClosedRow(`c${i}`));
    const marks = Array.from({ length: 51 }, (_, i) => makeClosedRow(`b${i}`, { bookmarked: true }));
    // Newest-last: b50 is the newest bookmark, b0 the 51st-newest.
    project.sessionHistory = [...plain, ...marks];
    archiveSession(project, makeSession({ cliSessionId: 'cli-new' }));
    const ids = new Set(project.sessionHistory!.map((a) => a.id));
    expect(project.sessionHistory!.length).toBe(500);
    for (let i = 1; i <= 50; i++) expect(ids.has(`b${i}`)).toBe(true);
    expect(ids.has('b0')).toBe(false);
  });

  it('prunes a crash-orphanned active row and never prunes a live-tab row', () => {
    const project = makeProject();
    project.sessions = [makeSession({ id: 'live-tab' })];
    project.sessionHistory = [
      // Oldest row is an orphan: its liveSessionId has no entry in sessions.
      makeActiveRow('act-ghost', 'ghost-tab'),
      makeActiveRow('act-live', 'live-tab'),
      ...Array.from({ length: 498 }, (_, i) => makeClosedRow(`c${i}`)),
    ];
    archiveSession(project, makeSession({ cliSessionId: 'cli-new' }));
    // 501 rows → 1 dropped: the orphan lost its exemption, so it is the oldest
    // non-exempt row; the row with a live tab is exempt.
    const ids = new Set(project.sessionHistory!.map((a) => a.id));
    expect(project.sessionHistory!.length).toBe(500);
    expect(ids.has('act-ghost')).toBe(false);
    expect(ids.has('act-live')).toBe(true);
  });
});

describe('closed-row retention (OPEN-27)', () => {
  const closed = (id: string, overrides: Partial<ArchivedSession> = {}): ArchivedSession => ({
    id,
    name: 'closed',
    providerId: 'claude',
    cliSessionId: id,
    createdAt: '2026-01-01T00:00:00.000Z',
    closedAt: '2026-01-01T00:00:00.000Z',
    cost: null,
    ...overrides,
  });

  it('keeps the newest 50 closed rows of a 254-row archive, oldest first', () => {
    const history = Array.from({ length: 254 }, (_, i) => closed(`c${i}`));
    const kept = pruneClosedHistoryRows(history)!;
    expect(kept).toHaveLength(CLOSED_HISTORY_RETENTION);
    // Newest-last order is preserved: c204..c253 survive, c0..c203 go.
    expect(kept.map((a) => a.id)).toEqual(Array.from({ length: 50 }, (_, i) => `c${204 + i}`));
  });

  it('keeps bookmarked closed rows beyond the retention window', () => {
    const plain = Array.from({ length: 100 }, (_, i) => closed(`c${i}`));
    const marks = [closed('b0', { bookmarked: true }), closed('b1', { bookmarked: true })];
    const kept = pruneClosedHistoryRows([...plain, ...marks])!;
    const ids = new Set(kept.map((a) => a.id));
    expect(ids.has('b0')).toBe(true);
    expect(ids.has('b1')).toBe(true);
    expect(kept.filter((a) => !a.bookmarked)).toHaveLength(CLOSED_HISTORY_RETENTION);
  });

  it('never prunes active rows', () => {
    const history = [
      { id: 'live', name: 'live', providerId: 'claude' as const, cliSessionId: null, createdAt: '0', state: 'active' as const, liveSessionId: 's1', cost: null },
      ...Array.from({ length: 60 }, (_, i) => closed(`c${i}`)),
    ];
    const kept = pruneClosedHistoryRows(history)!;
    expect(kept.some((a) => a.state === 'active')).toBe(true);
    expect(kept.filter((a) => a.state !== 'active')).toHaveLength(CLOSED_HISTORY_RETENTION);
  });

  it('returns null (no copy) when nothing exceeds the window', () => {
    expect(pruneClosedHistoryRows(Array.from({ length: CLOSED_HISTORY_RETENTION }, (_, i) => closed(`c${i}`)))).toBeNull();
    expect(pruneClosedHistoryRows([])).toBeNull();
    expect(pruneClosedHistoryRows(undefined)).toBeNull();
  });
});

describe('resumeSourceSessionId chaining', () => {
  // A resumed generation appends in place to the SOURCE transcript and gets a
  // fresh empty --session-dir, so a row's own liveSessionId can point at
  // nothing. The chain has to survive archiving for a second resume to work.
  it('archiveSession copies the field onto a pushed row', () => {
    const project = makeProject();
    archiveSession(project, makeSession({ id: 's9', resumeSourceSessionId: 'ui-src' }));
    expect(project.sessionHistory?.[0].resumeSourceSessionId).toBe('ui-src');
  });

  it('archiveSession leaves the field absent for a session that has none', () => {
    const project = makeProject();
    archiveSession(project, makeSession());
    expect(project.sessionHistory?.[0].resumeSourceSessionId).toBeUndefined();
  });

  it('the finalize path keeps the chain of the entry created at spawn', () => {
    const project = makeProject();
    const session = makeSession({ id: 's10', resumeSourceSessionId: 'ui-src' });
    archiveSessionOnCreate(project, session);
    archiveSession(project, session, { finalize: true });
    const rows = project.sessionHistory!;
    expect(rows).toHaveLength(1);
    expect(rows[0].state).toBe('closed');
    expect(rows[0].resumeSourceSessionId).toBe('ui-src');
  });

  it('the finalize path never erases a chain the row already carries', () => {
    const project = makeProject();
    project.sessionHistory = [{
      id: 'h1',
      name: 'Gen 2',
      providerId: 'pi',
      cliSessionId: 'cli-2',
      createdAt: new Date().toISOString(),
      cost: null,
      state: 'closed',
      liveSessionId: 'ui-gen2',
      resumeSourceSessionId: 'ui-original',
    }];
    // A /clear-style segment archive (no finalize) attaches by cliSessionId and
    // carries no chain of its own; the row must keep pointing at the original.
    archiveSession(project, makeSession({ id: 'ui-gen2', cliSessionId: 'cli-2' }));
    expect(project.sessionHistory![0].resumeSourceSessionId).toBe('ui-original');
  });

  it('buildResumedSession keeps the ORIGINAL source for a row that was itself resumed', () => {
    const session = buildResumedSession({
      id: 'a4',
      name: 'Gen 2',
      providerId: 'pi',
      cliSessionId: 'cli-9',
      createdAt: new Date().toISOString(),
      closedAt: new Date().toISOString(),
      liveSessionId: 'ui-gen2',
      resumeSourceSessionId: 'ui-original',
      cost: null,
    });
    expect(session.resumeSourceSessionId).toBe('ui-original');
  });

  it('buildResumedSession falls back to the row own liveSessionId when there is no chain', () => {
    const session = buildResumedSession({
      id: 'a5',
      name: 'Gen 1',
      providerId: 'pi',
      cliSessionId: 'cli-9',
      createdAt: new Date().toISOString(),
      closedAt: new Date().toISOString(),
      liveSessionId: 'ui-gen1',
      cost: null,
    });
    expect(session.resumeSourceSessionId).toBe('ui-gen1');
  });
});

describe('resume re-uses the conversation row (OPEN-37)', () => {
  const cost = (usd: number) => ({ totalCostUsd: usd, totalInputTokens: 10, totalOutputTokens: 1, totalDurationMs: 100 });

  /** Spawn tab `tabId` on `cli`, then close it having spent `usd`. */
  async function runTab(project: ProjectRecord, session: SessionRecord, usd: number): Promise<void> {
    const { getCost } = await import('../session-cost.js');
    archiveSessionOnCreate(project, session);
    vi.mocked(getCost).mockReturnValueOnce(cost(usd) as ReturnType<typeof getCost>);
    archiveSession(project, session, { finalize: true });
  }

  it('spawn, close, resume, close, resume, close leaves ONE row', async () => {
    const project = makeProject();
    await runTab(project, makeSession({ id: 'tab-1', cliSessionId: 'cli-A' }), 1);
    const rowId = project.sessionHistory![0].id;
    await runTab(project, buildResumedSession(project.sessionHistory![0]), 2);
    await runTab(project, buildResumedSession(project.sessionHistory![0]), 3);
    const rows = project.sessionHistory!;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: rowId, state: 'closed', cliSessionId: 'cli-A' });
    // Each generation's spend is folded in, not replaced.
    expect(rows[0].cost?.totalCostUsd).toBe(6);
    expect(rows[0].cost?.totalInputTokens).toBe(30);
  });

  it('the re-opened row is active for the new tab, moved to newest, keeps name and bookmark', () => {
    const project = makeProject();
    project.sessionHistory = [
      { id: 'r1', name: 'Mine', providerId: 'claude', cliSessionId: 'cli-A', createdAt: 't', closedAt: 'c', state: 'closed', liveSessionId: 'tab-1', bookmarked: true, exitReason: 'crash', exitCode: 1, cost: cost(1) },
      { id: 'r2', name: 'Other', providerId: 'claude', cliSessionId: 'cli-B', createdAt: 't', closedAt: 'c', state: 'closed', liveSessionId: 'tab-2', cost: null },
    ];
    archiveSessionOnCreate(project, makeSession({ id: 'tab-3', cliSessionId: 'cli-A', name: 'Mine' }));
    const rows = project.sessionHistory!;
    expect(rows.map((r) => r.id)).toEqual(['r2', 'r1']);
    expect(rows[1]).toMatchObject({ state: 'active', liveSessionId: 'tab-3', bookmarked: true, name: 'Mine' });
    expect(rows[1].closedAt).toBeUndefined();
    expect(rows[1].exitReason).toBeUndefined();
    expect(rows[1].exitCode).toBeUndefined();
    expect(findCreateEntry(project, 'tab-3')?.id).toBe('r1');
  });

  it('keeps the Pi transcript chain pointing at the launch that wrote it', () => {
    const project = makeProject();
    project.sessionHistory = [
      { id: 'r1', name: 'Pi', providerId: 'pi', cliSessionId: 'cli-P', createdAt: 't', closedAt: 'c', state: 'closed', liveSessionId: 'ui-original', cost: null },
    ];
    const gen2 = buildResumedSession(project.sessionHistory[0]);
    archiveSessionOnCreate(project, gen2);
    archiveSession(project, gen2, { finalize: true });
    const gen3 = buildResumedSession(project.sessionHistory![0]);
    expect(gen3.resumeSourceSessionId).toBe('ui-original');
    // A deep-search open carries no chain; the row still keeps the original.
    archiveSessionOnCreate(project, buildResumedSessionFromCliId('cli-P', 'Pi', 'pi'));
    expect(project.sessionHistory).toHaveLength(1);
    expect(project.sessionHistory![0].resumeSourceSessionId).toBe('ui-original');
  });

  it('does not re-use a row of another provider, or a row that is still active', () => {
    const project = makeProject();
    project.sessionHistory = [
      { id: 'codex', name: 'C', providerId: 'codex', cliSessionId: 'cli-A', createdAt: 't', closedAt: 'c', state: 'closed', liveSessionId: 'tab-1', cost: null },
      { id: 'live', name: 'L', providerId: 'claude', cliSessionId: 'cli-A', createdAt: 't', state: 'active', liveSessionId: 'tab-2', cost: null },
    ];
    archiveSessionOnCreate(project, makeSession({ id: 'tab-3', cliSessionId: 'cli-A' }));
    expect(project.sessionHistory).toHaveLength(3);
    expect(project.sessionHistory![2]).toMatchObject({ liveSessionId: 'tab-3', state: 'active' });
  });

  it('re-opens the NEWEST closed row when older duplicates exist', () => {
    const project = makeProject();
    project.sessionHistory = [
      { id: 'old', name: 'Old', providerId: 'claude', cliSessionId: 'cli-A', createdAt: 't', closedAt: 'c', state: 'closed', liveSessionId: 'tab-1', cost: null },
      { id: 'new', name: 'New', providerId: 'claude', cliSessionId: 'cli-A', createdAt: 't', closedAt: 'c', state: 'closed', liveSessionId: 'tab-2', cost: null },
    ];
    archiveSessionOnCreate(project, makeSession({ id: 'tab-3', cliSessionId: 'cli-A' }));
    expect(findCreateEntry(project, 'tab-3')?.id).toBe('new');
    expect(project.sessionHistory).toHaveLength(2);
  });

  it('a double finalize replaces the cost instead of adding it twice', async () => {
    const project = makeProject();
    const s = makeSession({ id: 'tab-1', cliSessionId: 'cli-A' });
    await runTab(project, s, 2);
    const { getCost } = await import('../session-cost.js');
    vi.mocked(getCost).mockReturnValueOnce(cost(2) as ReturnType<typeof getCost>);
    archiveSession(project, s, { finalize: true });
    expect(project.sessionHistory![0].cost?.totalCostUsd).toBe(2);
  });
});
