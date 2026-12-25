import type { BoardColumn, BoardData, PersistedState, Preferences, ProjectFolder, ProjectRecord, SessionRecord } from '../../shared/types.js';
import { restoreCost } from '../session-cost.js';
import { restoreContext } from '../session-context.js';
import { buildKanbanSession } from './session-factory.js';
import { isResumableHistoryRow, pruneClosedHistoryRows } from './session-archive.js';
import { normalizeTabGroups } from './tab-group-state.js';
import { pinProjectTabs } from './layout-state.js';
import { normalizeLeadReview } from '../../shared/lead-review.js';
import type { LeadReviewNote } from '../../shared/types.js';

export function createDefaultBoard(): BoardData {
  const columns: BoardColumn[] = [
    { id: crypto.randomUUID(), title: 'Backlog', order: 0, behavior: 'inbox' },
    { id: crypto.randomUUID(), title: 'Ready',   order: 1, behavior: 'none' },
    { id: crypto.randomUUID(), title: 'Running', order: 2, behavior: 'active' },
    { id: crypto.randomUUID(), title: 'Done',    order: 3, behavior: 'terminal' },
  ];
  return { columns, tasks: [] };
}

/** View a persisted record as the string-keyed object it was parsed from.
 * SAFETY: these records come off JSON.parse into plain objects, so string keys
 * are exactly what they can contain; the keys reached through here are only ever
 * deleted, never read or written, and deleting an absent key is a no-op. The
 * double cast is the one place it is needed — the record types declare no index
 * signature, so a direct assertion is not comparable. */
const legacyView = <T,>(record: T): Record<string, unknown> =>
  record as unknown as Record<string, unknown>;

/** Delete the keys the multi-host feature wrote (preserved on branch
 * `extract/hosts-standalone`). The types no longer declare them, and main's
 * store passes records through untouched, so this load path is where a
 * pre-extraction state.json is cleaned. Tolerant by design: such a file is a
 * valid file. */
function dropLegacyHostKeys(state: PersistedState): void {
  const strip = (record: Record<string, unknown>): void => {
    delete record.hostId;
    delete record.sshHost;
  };
  delete legacyView(state).hosts;
  delete legacyView(state.preferences).activeHostId;
  for (const profile of state.profiles ?? []) strip(legacyView(profile));
  for (const project of state.projects) {
    strip(legacyView(project));
    for (const session of project.sessions) strip(legacyView(session));
  }
}

/** Project-folder normalization, shared by load and runtime prune: a
 * hand-edited or downgraded file (or a runtime folder left behind) may carry
 * malformed entries, ids naming no project, a project in two folders (first
 * folder wins) or a folder left with zero members. Drop all of those and
 * return what is kept; an empty result means the caller deletes the key so no
 * `projectFolders: []` is ever saved. */
export function normalizeProjectFolders(raw: unknown, liveProjectIds: Iterable<string>): ProjectFolder[] {
  if (!Array.isArray(raw)) return [];
  const live = new Set(liveProjectIds);
  const seenFolders = new Set<string>();
  const seenProjects = new Set<string>();
  const kept: ProjectFolder[] = [];
  for (const folder of raw) {
    if (!folder || typeof folder.id !== 'string' || typeof folder.name !== 'string') continue;
    if (seenFolders.has(folder.id)) continue;
    seenFolders.add(folder.id);
    const projectIds: string[] = [];
    for (const id of Array.isArray(folder.projectIds) ? folder.projectIds : []) {
      if (typeof id !== 'string' || !live.has(id) || seenProjects.has(id)) continue;
      seenProjects.add(id);
      projectIds.push(id);
    }
    if (projectIds.length === 0) continue;
    const entry: ProjectFolder = { id: folder.id, name: folder.name, projectIds };
    // Only a literal `true` survives; expanded (absent) is the default shape.
    if ((folder as { collapsed?: unknown }).collapsed === true) entry.collapsed = true;
    const after = (folder as { afterProjectId?: unknown }).afterProjectId;
    if (typeof after === 'string' && live.has(after)) entry.afterProjectId = after;
    kept.push(entry);
  }
  return kept;
}

/** Sub-keys absent from a saved object inherit the default (see hydrateLoadedState). */
function mergePrefKeys<D extends object>(defaults: D | undefined, saved: Partial<D> | undefined): D | undefined {
  if (!defaults) return undefined;
  const merged = { ...defaults };
  for (const key of Object.keys(merged) as (keyof D)[]) {
    if (saved?.[key] !== undefined) merged[key] = saved[key] as D[keyof D];
  }
  return merged;
}

/**
 * Normalize one project's loaded sessionHistory in place: dedupe ids,
 * default/finalize row states, prune unresumable rows, then apply the OPEN-27
 * closed-row retention window (newest 50 closed rows; bookmarks and live
 * rows exempt) so a bloated archive is trimmed at load and the next save
 * writes a bounded history. Returns true when any row was dropped.
 */
function normalizeLoadedHistory(project: ProjectRecord): boolean {
  let pruned = false;
  const history = project.sessionHistory;
  if (!history) return false;
  const seenIds = new Set<string>();
  const liveIds = new Set(project.sessions.map((s) => s.id));
  for (const entry of history) {
    if (seenIds.has(entry.id)) entry.id = crypto.randomUUID();
    seenIds.add(entry.id);
    // Pre-history-on-create entries are closed archives.
    if (!entry.state) entry.state = 'closed';
    // An 'active' entry whose live session did not survive the last quit
    // (crash / hard kill skipped removeSession): finalize it on load.
    // PA-06: finalizing crash-orphans also makes them cap-eligible —
    // enforceHistoryCap no longer exempts active rows without a live tab.
    if (entry.state === 'active' && !liveIds.has(entry.liveSessionId ?? '')) {
      entry.state = 'closed';
      entry.closedAt = entry.closedAt ?? new Date().toISOString();
    }
  }
  // Transcript-missing rows cannot be resumed: prune them at load so old
  // state files do not keep showing dead history entries (shared predicate).
  const before = history.length;
  project.sessionHistory = history.filter(isResumableHistoryRow);
  if (project.sessionHistory.length !== before) pruned = true;
  // OPEN-27 retention runs after the finalize loop so crash-orphans count
  // as closed rows.
  const retained = pruneClosedHistoryRows(project.sessionHistory);
  if (retained) {
    project.sessionHistory = retained;
    pruned = true;
  }
  return pruned;
}

/**
 * Apply forward-compat migrations and runtime priming to a freshly-loaded state.
 * Mutates `state` in place.
 */
export function hydrateLoadedState(state: PersistedState, defaultPreferences: Preferences): boolean {
  let historyPruned = false;
  state.preferences = { ...defaultPreferences, ...state.preferences };
  // The multi-host SSH feature is out of the app (preserved on branch
  // `extract/hosts-standalone`), but a user's existing state.json still carries
  // what it wrote. Drop those keys once at load instead of type-tolerating them
  // forever: `hosts`, `preferences.activeHostId`, and every `hostId`/`sshHost`
  // on profiles, projects and sessions. Nothing here can fail — an unknown key
  // in a loaded file is a leftover, not an error, and the projects array is
  // validated independently below, so a pre-extraction state.json keeps all of
  // its projects and sessions.
  dropLegacyHostKeys(state);
  const keptFolders = normalizeProjectFolders(state.projectFolders, state.projects.map((p) => p.id));
  if (keptFolders.length === 0) delete state.projectFolders;
  else state.projectFolders = keptFolders;
  // Per-key merge: a save written before a new sidebar section existed must
  // inherit its default instead of leaving the key undefined (the shallow
  // spread above replaces the whole object). Same for a partial
  // `activeSessionStatuses`, whose missing sub-key would otherwise read false
  // and silently switch that status row off.
  state.preferences.sidebarViews = mergePrefKeys(defaultPreferences.sidebarViews, state.preferences.sidebarViews);
  // `ready` split from `waiting` (OPEN-49): new and restored tabs used to be listed
  // by the `waiting` box, so an older save keeps showing them. The retired `idle`
  // key is dropped by the merge, which copies known keys only.
  const savedStatuses = state.preferences.activeSessionStatuses;
  if (savedStatuses && savedStatuses.ready === undefined && savedStatuses.waiting !== undefined) {
    savedStatuses.ready = savedStatuses.waiting;
  }
  state.preferences.activeSessionStatuses = mergePrefKeys(
    defaultPreferences.activeSessionStatuses, state.preferences.activeSessionStatuses,
  );
  // Legacy: a single global default profile → per-provider map, keyed on the
  // profile's own provider. A dangling id is dropped (it would never resolve).
  const legacyDefault = (state.preferences as { defaultProfileId?: string }).defaultProfileId;
  if (legacyDefault) {
    const profile = (state.profiles ?? []).find((p) => p.id === legacyDefault);
    if (profile) {
      state.preferences.defaultProfiles = { ...state.preferences.defaultProfiles, [profile.providerId]: profile.id };
    }
    delete (state.preferences as { defaultProfileId?: string }).defaultProfileId;
  }
  for (const project of state.projects) {
    // C5R-01: remote-terminal tabs exist only inside a live share — the pane
    // instance is created by share-manager and split-layout skips creating
    // one for this type at hydration, so a resurrected session renders a
    // blank dead-end tab on every restart. Drop it at load; rejoining a
    // share goes through a fresh connection code.
    // Legacy `project-tab` sessions are the same story: the type no longer
    // exists in SessionType, and split-layout has no pane builder for it.
    const isDroppedType = (s: SessionRecord): boolean =>
      s.type === 'remote-terminal' || (s.type as string | undefined) === 'project-tab';
    const activeWasDropped = project.sessions.some((s) => s.id === project.activeSessionId && isDroppedType(s));
    project.sessions = project.sessions.filter((s) => !isDroppedType(s));
    // If the active tab was one of the dropped sessions, repair the pointer:
    // fall back to the first remaining session, or null when none survive.
    if (activeWasDropped) project.activeSessionId = project.sessions[0]?.id ?? null;
    for (const session of project.sessions) {
      if (session.cost) restoreCost(session.id, session.cost);
      if (session.contextWindow) restoreContext(session.id, session.contextWindow);
    }
    if (normalizeLoadedHistory(project)) historyPruned = true;
  }
  return historyPruned;
}

/**
 * Ensure every project has a board, clear stale runtime sessionIds on board tasks,
 * and migrate the legacy `layout.mode === 'board'` to a kanban tab session.
 */
export function ensureProjectDefaults(state: PersistedState): void {
  for (const project of state.projects) {
    if (!project.board) project.board = createDefaultBoard();
    for (const task of project.board.tasks) task.sessionId = undefined;

    // Lead-review notes are state.json content — validate at load exactly
    // where hosts are (review I2-1): a hand-edited/restored note the shape
    // gate rejects is dropped, never rendered (the cap and the verdict
    // domain are write-time guarantees the read path cannot assume).
    if (project.leadReviews) {
      project.leadReviews = project.leadReviews
        .map(normalizeLeadReview)
        .filter((n): n is LeadReviewNote => n !== null);
    }
    for (const task of project.board.tasks) {
      if (task.leadReview !== undefined) {
        task.leadReview = normalizeLeadReview(task.leadReview) ?? undefined;
      }
    }

    // Hydrate sanitising for tab groups: dead ids, cross-group duplicates and
    // broken contiguity from a hand-edited state.json never reach the strip.
    normalizeTabGroups(project);

    const legacyMode = (project.layout as { mode: string }).mode;
    if (legacyMode === 'board') {
      project.layout.mode = 'tabs';
      const existingKanban = project.sessions.find((s) => s.type === 'kanban');
      const kanbanSession = existingKanban ?? buildKanbanSession({ projectName: project.name });
      if (!existingKanban) project.sessions.push(kanbanSession);
      project.activeSessionId = kanbanSession.id;
    }

    // Hand-edited/older state.json may carry the pinned tools (overview,
    // kanban, team) out of order; the strip always shows them first.
    pinProjectTabs(project);
  }
}

/**
 * C4TM-07: the predefined-suggestion corpus (full prompt bodies, hundreds
 * of KiB) is a picker convenience, not user data. It must not live in
 * state.json forever: the persist path drops it once stale and caps the
 * array. The live in-memory cache keeps its session-lifetime picker use.
 */
export const PREDEFINED_CACHE_PERSIST_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const PREDEFINED_CACHE_PERSIST_MAX_SUGGESTIONS = 200;

/**
 * Strip fields that must never reach disk:
 * - transient in-flight prompts;
 * - per-session `envVars` (P2-101): the New-session box takes raw
 *   `KEY=VALUE` lines such as `ANTHROPIC_API_KEY=...`, and a verbatim
 *   copy in state.json is readable by any local user (the atomic writer
 *   is now 0600, but backups/syncs still fan the file out), by any peer
 *   on a read-write share, and by the git history of any dotfile repo
 *   the user symlinks it into.
 * `project.defaultEnv` is deliberately NOT stripped: the opt-in
 * "keep env" UX persists the value there on purpose so every later
 * session of that project inherits it (session-menu.ts, state.ts
 * addSession). Secrets at rest therefore shrink to the explicit,
 * project-scoped choice the user made.
 * A restarted session resumes without its typed env vars; that is the
 * accepted cost — the live in-memory record keeps them for the session's
 * lifetime (spawn, split-layout resume wiring reads the live object).
 */
export function serializeForSave(state: PersistedState): PersistedState {
  const out: PersistedState = {
    ...state,
    projects: state.projects.map((p: ProjectRecord) => {
      // OPEN-27: the disk invariant. A long session may close more rows than
      // the retention window allows; the save keeps only the newest window
      // (bookmarks and active rows exempt) without mutating live memory.
      const history = pruneClosedHistoryRows(p.sessionHistory);
      return {
        ...p,
        ...(history ? { sessionHistory: history } : {}),
        sessions: p.sessions.map(({ pendingInitialPrompt: _pip, pendingSystemPrompt: _psp, envVars: _env, ...rest }: SessionRecord) => rest as SessionRecord),
      };
    }),
  };
  const cache = state.team?.predefinedCache;
  if (cache) {
    const team = { ...state.team! };
    // The picker treats a cache older than its 1 h fresh window as dead, so
    // a persisted one only ever serves the session that fetched it; 24 h is
    // the generous outer bound. An oversized corpus is truncated to the cap.
    if (Date.now() - cache.fetchedAt > PREDEFINED_CACHE_PERSIST_MAX_AGE_MS) {
      delete team.predefinedCache;
    } else if (cache.suggestions.length > PREDEFINED_CACHE_PERSIST_MAX_SUGGESTIONS) {
      team.predefinedCache = {
        ...cache,
        suggestions: cache.suggestions.slice(0, PREDEFINED_CACHE_PERSIST_MAX_SUGGESTIONS),
      };
    }
    out.team = team;
  }
  return out;
}
