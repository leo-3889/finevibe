import type { ArchivedSession, ProjectRecord, ProviderId, SessionRecord } from '../../shared/types.js';
import { getCost } from '../session-cost.js';

const HISTORY_CAP = 500;
// PA-06 (docs/performance.md growth table): bookmarks and active rows were
// exempt from the cap forever, so history grew without bound. Only the
// newest BOOKMARK_EXEMPT bookmarks stay exempt.
const BOOKMARK_EXEMPT = 50;
/**
 * Record a CLI session in history the moment it is created, so the history
 * panel reflects spawns immediately (not only at close). The entry is
 * finalized by `archiveSession` (with `finalize: true`) when the session
 * closes; until then it is `state: 'active'`, exempt from the history cap
 * only while its tab is live (PA-06) — a crash orphan falls back under the cap.
 */
export function archiveSessionOnCreate(project: ProjectRecord, session: SessionRecord): void {
  if (!project.sessionHistory) project.sessionHistory = [];
  if (project.sessionHistory.some((a) => a.liveSessionId === session.id)) return;
  if (reopenConversationRow(project, session)) return;
  project.sessionHistory.push({
    id: crypto.randomUUID(),
    liveSessionId: session.id,
    state: 'active',
    name: session.name,
    providerId: (session.providerId || 'claude') as ProviderId,
    cliSessionId: session.cliSessionId ?? null,
    createdAt: session.createdAt,
    teamMemberId: session.teamMemberId,
    profileId: session.profileId,
    cost: null,
  });
}

/**
 * OPEN-37: a session that resumes a known conversation (resume from history,
 * deep-search open) re-opens that conversation's closed row instead of adding a
 * second one. The newest closed row of the same provider and `cliSessionId` is
 * made `active` for the new tab, moved to the end (newest, as a fresh spawn
 * would be) and keeps its id, name, bookmark and cost; `archiveSession` then
 * finalizes it by the new `liveSessionId` and folds the new tab's cost in.
 * Returns false when there is no such row.
 */
function reopenConversationRow(project: ProjectRecord, session: SessionRecord): boolean {
  const history = project.sessionHistory;
  if (!history || !session.cliSessionId) return false;
  const providerId = session.providerId || 'claude';
  let index = -1;
  for (let i = history.length - 1; i >= 0; i--) {
    const a = history[i];
    if (a.state !== 'active' && a.cliSessionId === session.cliSessionId && (a.providerId || 'claude') === providerId) {
      index = i;
      break;
    }
  }
  if (index === -1) return false;
  const [row] = history.splice(index, 1);
  // Pi family: the transcript lives in the dir of the launch that wrote it, so
  // the chain must keep pointing there once `liveSessionId` names the new tab.
  const source = session.resumeSourceSessionId ?? row.resumeSourceSessionId ?? row.liveSessionId;
  if (source) row.resumeSourceSessionId = source;
  row.liveSessionId = session.id;
  row.state = 'active';
  if (session.profileId !== undefined) row.profileId = session.profileId;
  if (session.teamMemberId) row.teamMemberId = session.teamMemberId;
  delete row.closedAt;
  delete row.exitReason;
  delete row.exitCode;
  delete row.exitSignal;
  delete row.processId;
  history.push(row);
  return true;
}

/**
 * OPEN-27: state.json archived-history bloat. HISTORY_CAP (500) is a crash
 * bound, not a retention policy - a real library of ~250 closed rows never
 * reaches it and the file grows forever. Retention keeps only the newest
 * CLOSED_HISTORY_RETENTION closed rows; bookmarked rows (PA-06 quota is the
 * write-time cap's business) and active rows are exempt. Applied at the
 * persist boundary (persistence.ts hydrate/serialize), never inside
 * archiveSession, so in-session history and the 500-cap semantics are
 * untouched.
 */
export const CLOSED_HISTORY_RETENTION = 50;

/**
 * Non-mutating retention prune: returns a new history keeping the newest
 * CLOSED_HISTORY_RETENTION closed, non-bookmarked rows plus every active and
 * bookmarked row, in insertion order (oldest first, newest last - the layout
 * every consumer already assumes). Returns null when nothing would be
 * dropped, so callers can keep the original array by reference.
 */
export function pruneClosedHistoryRows(history: ArchivedSession[] | undefined): ArchivedSession[] | null {
  if (!history || history.length === 0) return null;
  const prunable = (a: ArchivedSession): boolean => a.state !== 'active' && !a.bookmarked;
  let prunableCount = 0;
  for (const a of history) if (prunable(a)) prunableCount++;
  if (prunableCount <= CLOSED_HISTORY_RETENTION) return null;
  const keepIds = new Set<string>();
  let budget = CLOSED_HISTORY_RETENTION;
  for (let i = history.length - 1; i >= 0 && budget > 0; i--) {
    if (prunable(history[i])) { keepIds.add(history[i].id); budget--; }
  }
  return history.filter((a) => !prunable(a) || keepIds.has(a.id));
}

/** Active entry mirroring a live session, if one was recorded at creation. */
export function findCreateEntry(
  project: ProjectRecord,
  liveSessionId: string,
): ArchivedSession | undefined {
  return project.sessionHistory?.find((a) => a.liveSessionId === liveSessionId && a.state === 'active');
}

/** Mirror a live session's id (discovered after spawn) onto its active entry. */
export function syncCreateEntryCliId(
  project: ProjectRecord,
  liveSessionId: string,
  cliSessionId: string,
): boolean {
  const entry = findCreateEntry(project, liveSessionId);
  if (!entry || entry.cliSessionId === cliSessionId) return false;
  entry.cliSessionId = cliSessionId;
  return true;
}

/**
 * PA-06: enforce HISTORY_CAP with bounded exemptions. Walk newest-last
 * (highest index = newest) and exempt only: `active` rows while a live tab
 * with that `liveSessionId` exists (crash-orphans are cap-eligible; hydrate
 * already finalizes them — see persistence.ts), and the newest
 * BOOKMARK_EXEMPT bookmarked rows. Then drop the oldest non-exempt rows
 * (insertion order) until the cap is met. Survivors ≤ HISTORY_CAP plus, in
 * the pathological case, the exemption set — every row class is bounded
 * (bookmarks ≤ BOOKMARK_EXEMPT, active ≤ live tab count), so sessionHistory
 * can no longer grow without limit. Rows are keyed by their unique id
 * (hydrate dedupes ids at load, persistence.ts), so an id set is safe.
 */
function enforceHistoryCap(project: ProjectRecord): void {
  const history = project.sessionHistory;
  if (!history || history.length <= HISTORY_CAP) return;
  const liveIds = new Set(project.sessions.map((s) => s.id));
  const exempt = new Set<string>();
  let bookmarksSeen = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    const a = history[i];
    if (a.state === 'active' && a.liveSessionId && liveIds.has(a.liveSessionId)) exempt.add(a.id);
    if (a.bookmarked && bookmarksSeen < BOOKMARK_EXEMPT) { bookmarksSeen++; exempt.add(a.id); }
  }
  let toRemove = history.length - HISTORY_CAP;
  // Bookmarks beyond BOOKMARK_EXEMPT lose immunity and are pruned FIRST
  // (oldest of them), before plain rows: once the quota is exhausted,
  // "bookmarked" must not mean "the oldest rows survive while newer plain
  // rows die".
  const dropIds = new Set<string>();
  for (const a of history) {
    if (toRemove <= 0) break;
    if (a.bookmarked && !exempt.has(a.id)) { dropIds.add(a.id); toRemove--; }
  }
  project.sessionHistory = history.filter((a) => {
    if (dropIds.has(a.id)) return false;
    if (exempt.has(a.id)) return true;
    if (toRemove > 0) { toRemove--; return false; }
    return true;
  });
}

/**
 * One resumability rule for every surface: a row is listed/resumable when its
 * tab is live (`active`) or its transcript probe did not come back empty.
 * Closed `transcriptAvailable: false` rows are pruned by the state layer
 * (close archive, failed resume probe, load hydrate); the display filters and
 * the team modal use this predicate as defense-in-depth against rows that
 * slipped through (e.g. a state.json written by an older build).
 */
export function isResumableHistoryRow(archived: ArchivedSession): boolean {
  return archived.state === 'active' || archived.transcriptAvailable !== false;
}

/**
 * Drop closed history rows whose transcript probe found nothing: they cannot
 * be resumed, so they are removed instead of kept as disabled rows. Active
 * rows stay (their live tab is still switchable). Returns true when a row was
 * dropped.
 */
export function pruneUnresumableHistory(project: ProjectRecord): boolean {
  const history = project.sessionHistory;
  if (!history || history.length === 0) return false;
  const kept = history.filter(isResumableHistoryRow);
  if (kept.length === history.length) return false;
  project.sessionHistory = kept;
  return true;
}

/** Remove rows belonging to a session whose transcript is gone (cannot resume). */
function removeUnresumableSessionRows(project: ProjectRecord, session: SessionRecord, finalize: boolean): void {
  const history = project.sessionHistory;
  if (!history) return;
  project.sessionHistory = history.filter((a) => {
    if (finalize && a.liveSessionId === session.id) return false;
    if (session.cliSessionId && a.cliSessionId === session.cliSessionId && a.state !== 'active') return false;
    return true;
  });
}

/**
 * Archive a session into project.sessionHistory. If a prior history entry
 * shares the same cliSessionId, update it in place; otherwise push a new one.
 * Caps history at 500 entries; `enforceHistoryCap` keeps only a bounded set
 * of exemptions live: the newest 50 bookmarks and rows with a live tab (PA-06).
 */
export function archiveSession(
  project: ProjectRecord,
  session: SessionRecord,
  opts?: {
    exitReason?: string;
    exitCode?: number;
    exitSignal?: number;
    processId?: number;
    transcriptAvailable?: boolean;
    /** Close path: finalize the entry created at spawn (matched by liveSessionId). */
    finalize?: boolean;
  },
): void {
  // A session with no transcript cannot be resumed: remove its row instead of
  // keeping a disabled "transcript no longer on disk" entry.
  if (opts?.transcriptAvailable === false) {
    removeUnresumableSessionRows(project, session, opts.finalize === true);
    pruneUnresumableHistory(project);
    return;
  }
  const costInfo = getCost(session.id);
  const archived: ArchivedSession = {
    id: crypto.randomUUID(),
    state: 'closed',
    name: session.name,
    providerId: (session.providerId || 'claude') as ProviderId,
    cliSessionId: session.cliSessionId,
    createdAt: session.createdAt,
    closedAt: new Date().toISOString(),
    teamMemberId: session.teamMemberId,
    profileId: session.profileId,
    resumeSourceSessionId: session.resumeSourceSessionId,
    cost: costInfo ? {
      totalCostUsd: costInfo.totalCostUsd,
      totalInputTokens: costInfo.totalInputTokens,
      totalOutputTokens: costInfo.totalOutputTokens,
      totalDurationMs: costInfo.totalDurationMs,
    } : null,
    ...(opts?.exitReason ? { exitReason: opts.exitReason } : {}),
    ...(opts?.exitReason && opts.exitCode !== undefined ? { exitCode: opts.exitCode } : {}),
    ...(opts?.exitReason && opts.exitSignal !== undefined ? { exitSignal: opts.exitSignal } : {}),
    ...(opts?.exitReason && opts.processId !== undefined ? { processId: opts.processId } : {}),
  };
  if (opts?.transcriptAvailable !== undefined) archived.transcriptAvailable = opts.transcriptAvailable;

  if (!project.sessionHistory) project.sessionHistory = [];
  // Close path: update in place the entry written at creation, keyed by the
  // live session id. A `/clear` archive (no `finalize`) must not touch it —
  // the tab stays live with a new conversation id.
  let existingIndex = opts?.finalize
    ? project.sessionHistory.findIndex((a) => a.liveSessionId === session.id)
    : -1;
  // Segment archives (e.g. `/clear`) attach to a CLOSED entry with the
  // same id; the tab's active entry keeps living with the new id.
  if (existingIndex === -1 && archived.cliSessionId) {
    existingIndex = project.sessionHistory.findIndex((a) => a.cliSessionId === archived.cliSessionId && a.state !== 'active');
  }
  if (existingIndex === -1) {
    project.sessionHistory.push(archived);
  } else {
    const row = project.sessionHistory[existingIndex];
    // Closing the tab of an active row: the row's stored cost is what earlier
    // generations of the conversation spent (null on a fresh row), so add this
    // tab's spend to it. A finalize of an already-closed row (double close)
    // and a `/clear` segment keep the replace semantics.
    const foldCost = opts?.finalize && row.state === 'active' && row.liveSessionId === session.id;
    row.closedAt = archived.closedAt;
    row.state = 'closed';
    if (archived.cliSessionId) row.cliSessionId = archived.cliSessionId;
    if (archived.cost) row.cost = foldCost ? addCost(row.cost, archived.cost) : archived.cost;
    if (archived.name !== row.name) {
      row.name = archived.name;
    }
    if (archived.teamMemberId) {
      row.teamMemberId = archived.teamMemberId;
    }
    // Always sync (not just when truthy) so clearing a session's profile is reflected.
    row.profileId = archived.profileId;
    // Forward-only: a row that already carries a resume chain keeps it when the
    // archiving session has none (a `/clear` segment attaches to the closed row).
    if (archived.resumeSourceSessionId) {
      row.resumeSourceSessionId = archived.resumeSourceSessionId;
    }
    if (opts?.exitReason) {
      row.exitReason = opts.exitReason;
      row.exitCode = opts.exitCode;
      row.exitSignal = opts.exitSignal;
      row.processId = opts.processId;
    }
    if (opts?.transcriptAvailable !== undefined) {
      row.transcriptAvailable = opts.transcriptAvailable;
    }
  }

  pruneUnresumableHistory(project);
  enforceHistoryCap(project);
}

function addCost(base: ArchivedSession['cost'], add: NonNullable<ArchivedSession['cost']>): NonNullable<ArchivedSession['cost']> {
  if (!base) return add;
  return {
    totalCostUsd: base.totalCostUsd + add.totalCostUsd,
    totalInputTokens: base.totalInputTokens + add.totalInputTokens,
    totalOutputTokens: base.totalOutputTokens + add.totalOutputTokens,
    totalDurationMs: base.totalDurationMs + add.totalDurationMs,
  };
}

/** Build a fresh SessionRecord that resumes a previously archived CLI session. */
export function buildResumedSession(archived: ArchivedSession): SessionRecord {
  // The chained source row's UI session id names the launch dir its transcript
  // was written to; main resolves the resumed conversation there (Pi family).
  // A row that was itself resumed keeps its ORIGINAL source: its own
  // liveSessionId is the fresh empty dir the CLI wrote nothing to.
  const resumeSource = archived.resumeSourceSessionId ?? archived.liveSessionId;
  return {
    id: crypto.randomUUID(),
    name: archived.name,
    providerId: archived.providerId,
    cliSessionId: archived.cliSessionId,
    createdAt: new Date().toISOString(),
    teamMemberId: archived.teamMemberId,
    profileId: archived.profileId,
    ...(resumeSource ? { resumeSourceSessionId: resumeSource } : {}),
  };
}

/** Build a fresh SessionRecord from a bare cliSessionId (no FineVibe history entry required). */
export function buildResumedSessionFromCliId(cliSessionId: string, name: string, providerId: ProviderId = 'claude', profileId?: string): SessionRecord {
  return {
    id: crypto.randomUUID(),
    name,
    providerId,
    cliSessionId,
    createdAt: new Date().toISOString(),
    ...(profileId ? { profileId } : {}),
  };
}
