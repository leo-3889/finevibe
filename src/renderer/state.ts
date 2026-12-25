import { topLevelBlocks } from './project-order.js';
import type { FinevibeApi } from './types.js';
import type { SessionRecord, ProjectRecord, ProjectFolder, ProjectLead, Preferences, PersistedState, ArchivedSession, ProviderId, CostInfo, ContextWindowInfo, InitialContextSnapshot, TeamMember, TeamData, Profile, SidebarViews } from '../shared/types.js';
import type { ShareMode } from '../shared/sharing-types.js';
import { getProviderCapabilities, getProviderAvailabilitySnapshot } from './provider-availability.js';
import { basename } from '../shared/platform.js';
import { DEFAULT_PREFERENCES as defaultPreferences } from '../shared/default-preferences.js';
import { keyMatchesProvider } from '../shared/profile-keys.js';
import { isCliSession } from './session-utils.js';
import {
  archiveSession as archiveSessionPure,
  archiveSessionOnCreate,
  findCreateEntry,
  syncCreateEntryCliId,
} from './state/session-archive.js';
import {
  buildResumedSession,
  buildResumedSessionFromCliId,
  clearSessionHistory as clearSessionHistoryPure,
  findCliSessionTab,
  getSessionHistory as getSessionHistoryPure,
  removeHistoryEntry as removeHistoryEntryPure,
  resolveResumeSource,
  toggleBookmark as toggleBookmarkPure,
} from './state/session-history.js';
import {
  attachSessionToProject,
  buildBrowserTabSession,
  buildCliSession,
  buildDiffViewerSession,
  buildFileReaderSession,
  buildKanbanSession,
  buildMcpInspectorSession,
  buildRemoteSession,
  buildTeamSession,
} from './state/session-factory.js';
import { NavHistory } from './state/nav-history.js';
import { defaultSessionName } from './state/session-naming.js';
import { createDefaultBoard, ensureProjectDefaults, hydrateLoadedState, normalizeProjectFolders } from './state/persistence.js';
import { PersistEngine } from './state/persist-engine.js';
import {
  applyMemberPatch,
  buildNewMember,
  buildTeamChatSession,
  isSystemPromptOversize,
  type TeamChatOpts,
  fireAndForgetRemoveAgent,
  memberMatchesProjectTool,
  reconcileAgent as reconcileAgentPure,
  removeMember,
  resolveTeamChatBackend,
  syncAgentInstall as syncAgentInstallPure,
  uniqueMemberId,
} from './state/team-state.js';
import {
  browserTabNameFromUrl,
  buildPlanSessionArgs,
  findExistingBrowserTab,
  findExistingDiffViewer,
  findExistingFileReader,
  findExistingTabByType,
  resolveCliProvider,
  resolvePlanProvider,
  resolveProfile,
  resolveProjectFilePath,
} from './state/specialized-sessions.js';
import {
  addInsightSnapshot as addInsightSnapshotPure,
  dismissInsight as dismissInsightPure,
  isInsightDismissed as isInsightDismissedPure,
} from './state/insights-state.js';
import {
  collectRemovalIds,
  cycleSessionId,
  reorderSessionInProject,
  sessionIdAtIndex,
  toggleSwarmMode,
} from './state/layout-state.js';
import {
  groupTabsInProject,
  pruneSessionFromTabGroups,
  renameTabGroupInProject,
  ungroupInProject,
} from './state/tab-group-state.js';

export type { SessionRecord, ProjectRecord, ProjectFolder, Preferences, PersistedState, ArchivedSession } from '../shared/types.js';

export const MAX_SESSION_NAME_LENGTH = 60;
export const MAX_PROJECT_NAME_LENGTH = 80;

declare global {
  interface Window {
    finevibe: FinevibeApi;
  }
}

type EventType =
  | 'project-added'
  | 'project-removed'
  | 'project-changed'
  | 'folders-changed'
  | 'session-added'
  | 'session-removed'
  | 'session-changed'
  | 'layout-changed'
  | 'preferences-changed'
  | 'terminal-panel-changed'
  | 'history-changed'
  | 'transcript-missing'
  | 'insights-changed'
  | 'sidebar-toggled'
  | 'cli-session-cleared'
  | 'board-changed'
  | 'team-changed'
  | 'profiles-changed'
  | 'state-loaded';

type EventCallback = (data?: unknown) => void;

/**
 * Providers whose transcripts live only in the per-launch session dir, so a
 * resumed generation's own dir can be empty while the conversation continues in
 * the source dir (see `resumeFromHistorySafe`). Mirrors main's
 * `resolveLaunchSessionDir` gate; other providers ignore the dir entirely.
 */
const CHAINED_RESUME_PROVIDERS = new Set<ProviderId>(['pi', 'omp', 'pi-bolt']);

/** What a `session-changed` fan-out was caused by; see {@link SessionChangedPayload}. */
type SessionChangeKind = 'activate' | 'add' | 'remove' | 'reorder' | 'metadata';

/**
 * `session-changed` payload. The event used to be emitted payload-less, so
 * every subscriber (tab strip, split layout, sidebar badge, git status, board
 * sync) had to assume the whole session set had changed and rebuild
 * everything. The payload names the mutation class and, when one session owns
 * it, which session — a tab click no longer has to look like a tab-set
 * rewrite. Subscribers MUST keep working when the argument is absent
 * (defensive full path): the payload is an optimization, not a requirement.
 * Cli-id and title adoption are `metadata`.
 * `deferRender: true` marks an event inside a batch close: full-strip/layout
 * consumers MUST skip their render — the batch's trailing payload-less-kick
 * `session-changed` (no deferRender) renders once for the whole batch.
 */
export interface SessionChangedPayload {
  sessionId?: string;
  kind: SessionChangeKind;
  deferRender?: boolean;
}

/**
 * `transcript-missing` payload: a history row's resume probe found no
 * transcript in any candidate dir. The row is removed (it cannot be resumed)
 * and the UI is told why via this event; `name` lets the toast name the row
 * after removal. Rows with a live tab never reach the probe.
 */
export interface TranscriptMissingPayload {
  projectId: string;
  archivedId: string;
  name?: string;
}

// SA-P2-6: the defaults come from the shared reconciled object (import above);
// the old local copy drifted from main's DEFAULT_PREFERENCES (SA-P2-3 removed
// the dead `locale: 'en'` from both).

class AppState {
  private state: PersistedState = { version: 1, projects: [], activeProjectId: null, preferences: { ...defaultPreferences } };
  private listeners = new Map<EventType, Set<EventCallback>>();
  private nav = new NavHistory();
  /** sessionId → owning project + session record, kept in sync by the add/remove paths (O(1) lookups). */
  private sessionIndex = new Map<string, { project: ProjectRecord; session: SessionRecord }>();
  /** False until load() completes; see the `loaded` getter. */
  private loadedFlag = false;
  /**
   * The write path (frame-coalesced, throttled, quit-flush) lives in
   * `state/persist-engine.ts` (2026-10-28 architecture audit extraction).
   * Payload and load gate are read lazily, so the engine sees every mutation.
   */
  private persistEngine = new PersistEngine(() => this.state, () => this.loadedFlag);
  /**
   * PA-25: transcript availability prefetched asynchronously, keyed
   * sessionId → `providerId|cliSessionId` → exists. The archive gate used to
   * call `session:transcriptExistsSync` — a synchronous IPC that blocked the
   * whole renderer for a main-side stat/decompress on EVERY archivable close.
   * The flag is filled when a cli id is bound; a missing entry (restored tab,
   * probe still in flight) means "present", i.e. the gate degrades to
   * best-effort archiving. That false positive is cheap and self-healing:
   * `resumeFromHistorySafe` re-checks asynchronously and, when the transcript
   * is really gone, removes the unresumable row. One entry per session: a new
   * cli id replaces the map, so a tab that `/clear`s often cannot grow it.
   */
  private transcriptFlags = new Map<string, Map<string, boolean>>();

  private pushNav(sessionId: string | null | undefined): void {
    this.nav.push(sessionId);
  }

  private pruneNav(sessionId: string): void {
    this.nav.prune(sessionId);
  }

  /** Resolve a session id to both the session and its owning project (O(1) via sessionIndex). */
  findSessionWithProject(
    sessionId: string,
  ): { project: ProjectRecord; session: SessionRecord } | undefined {
    return this.sessionIndex.get(sessionId);
  }

  /** Rebuild the O(1) session index from the whole state (used after a full state load). */
  private rebuildSessionIndex(): void {
    this.sessionIndex.clear();
    for (const project of this.state.projects) {
      for (const session of project.sessions) {
        this.sessionIndex.set(session.id, { project, session });
      }
    }
  }

  private findProjectBySession(sessionId: string): ProjectRecord | undefined {
    return this.findSessionWithProject(sessionId)?.project;
  }

  navigateBack(): void {
    this.stepNav(-1);
  }

  navigateForward(): void {
    this.stepNav(1);
  }

  private stepNav(direction: 1 | -1): void {
    const id = this.nav.findNextValid(direction, (sid) => !!this.findProjectBySession(sid));
    if (!id) return;
    const project = this.findProjectBySession(id)!;
    this.nav.withSuppression(() => {
      const projectChanged = this.state.activeProjectId !== project.id;
      this.state.activeProjectId = project.id;
      project.activeSessionId = id;
      this.persist();
      if (projectChanged) this.emit('project-changed');
      this.emitSessionChanged({ sessionId: id, kind: 'activate' });
    });
  }

  on(event: EventType, cb: EventCallback): () => void {
    if (!this.listeners.has(event)) {
      this.listeners.set(event, new Set());
    }
    this.listeners.get(event)!.add(cb);
    return () => this.listeners.get(event)?.delete(cb);
  }

  private emit(event: EventType, data?: unknown): void {
    for (const cb of this.listeners.get(event) ?? []) cb(data);
  }

  /** Every `session-changed` fan-out goes through here — see {@link SessionChangedPayload}. */
  private emitSessionChanged(payload: SessionChangedPayload): void {
    this.emit('session-changed', payload);
  }

  /** The saved state could not be read; this session runs on defaults and saves nothing. */
  loadFailed = false;

  async load(): Promise<void> {
    let loaded: PersistedState | null = null;
    try {
      loaded = (await window.finevibe.store.load()) as PersistedState | null;
    } catch (err) {
      // The saved state may be fine, only unread: `loadedFlag` stays false, so
      // no write can put these defaults over it. `loadFailed` lets the caller
      // say that nothing will be saved until a restart.
      console.error('[state] store.load() failed; nothing will be saved this session', err);
      this.loadedFlag = false;
      this.loadFailed = true;
      ensureProjectDefaults(this.state);
      this.rebuildSessionIndex();
      this.emit('state-loaded');
      return;
    }
    let historyPruned = false;
    if (loaded && loaded.version === 1) {
      this.state = loaded;
      historyPruned = hydrateLoadedState(this.state, defaultPreferences);
    }
    ensureProjectDefaults(this.state);
    // Everything below reads disk-backed state, so the state is loaded from
    // here on — including the launch-count persist just below.
    this.loadedFlag = true;

    if (!this.state.starPromptDismissed) {
      this.state.appLaunchCount = (this.state.appLaunchCount ?? 0) + 1;
      this.persist();
    }
    if (historyPruned) this.persist();
    this.rebuildSessionIndex();
    this.emit('state-loaded');
    // PA-25: seed the archive gate's transcript flags for the tabs restored
    // from disk. Deliberately sequential and off the load path: the flag is
    // only read when a tab closes, so a parallel fan-out of main-side
    // stat/decompress probes during startup would buy nothing on the boot
    // critical path (see PA-01).
    void this.prefetchRestoredTranscriptFlags();
  }

  private persist(): void {
    this.persistEngine.persist();
  }

  /**
   * Drop the pending frame and the armed trailing save, write immediately
   * (quit paths, tests). Semantics: state/persist-engine.ts.
   */
  flushPersist(): void {
    this.persistEngine.flush();
  }

  /**
   * S1-03: the beforeunload flush — blocks until main has written state.json
   * synchronously. Semantics: state/persist-engine.ts.
   */
  flushPersistSync(): void {
    this.persistEngine.flushSync();
  }

  /** Coalesce high-frequency cost/context ticks into one persist ~1s later. */
  private scheduleCostFlush(): void {
    this.persistEngine.scheduleCostFlush();
  }

  get projects(): ProjectRecord[] {
    return this.state.projects;
  }

  get activeProjectId(): string | null {
    return this.state.activeProjectId;
  }

  /** Sidebar project folders in render order. Read-only: the mutations below
   * own the array; an absent key reads as the empty list. */
  get projectFolders(): ProjectFolder[] {
    return this.state.projectFolders ?? [];
  }

  get activeProject(): ProjectRecord | undefined {
    return this.state.projects.find((p) => p.id === this.state.activeProjectId);
  }

  get activeSession(): SessionRecord | undefined {
    const project = this.activeProject;
    if (!project) return undefined;
    return project.sessions.find((s) => s.id === project.activeSessionId);
  }

  get sidebarWidth(): number | undefined {
    return this.state.sidebarWidth;
  }

  setSidebarWidth(width: number): void {
    this.state.sidebarWidth = width;
    this.persist();
  }

  get sidebarCollapsed(): boolean {
    return this.state.sidebarCollapsed ?? false;
  }

  toggleSidebar(): void {
    this.state.sidebarCollapsed = !this.sidebarCollapsed;
    this.persist();
    this.emit('sidebar-toggled');
  }

  get discussionsLastSeen(): string | undefined {
    return this.state.discussionsLastSeen;
  }

  setDiscussionsLastSeen(timestamp: string): void {
    this.state.discussionsLastSeen = timestamp;
    this.persist();
  }

  setTerminalPanelOpen(open: boolean): void {
    const project = this.activeProject;
    if (!project) return;
    project.terminalPanelOpen = open;
    this.persist();
    this.emit('terminal-panel-changed');
  }

  setTerminalPanelHeight(height: number): void {
    const project = this.activeProject;
    if (!project) return;
    project.terminalPanelHeight = height;
    this.persist();
  }

  get lastSeenVersion(): string | undefined {
    return this.state.lastSeenVersion;
  }

  setLastSeenVersion(version: string): void {
    this.state.lastSeenVersion = version;
    this.persist();
  }

  get appLaunchCount(): number {
    return this.state.appLaunchCount ?? 0;
  }

  get starPromptDismissed(): boolean {
    return this.state.starPromptDismissed ?? false;
  }

  dismissStarPrompt(): void {
    this.state.starPromptDismissed = true;
    this.persist();
  }

  /** True once load() has populated persisted state. */
  get loaded(): boolean {
    return this.loadedFlag;
  }

  get preferences(): Preferences {
    // Single accessor (P2-84): a persisted state file may omit
    // `preferences`; `load()` normalizes via `hydrateLoadedState`, and this
    // lazy fill covers reads before `load()` (pre-hydration defaults).
    // Callers that render from this re-apply on
    // `state-loaded`/`preferences-changed`.
    const prefs = this.state.preferences;
    if (prefs) return prefs;
    this.state.preferences = { ...defaultPreferences };
    return this.state.preferences;
  }

  /** Sidebar-section lookup with the default-on fallback baked in. */
  sidebarView(key: keyof SidebarViews): boolean {
    return this.preferences.sidebarViews?.[key] ?? true;
  }

  setPreference<K extends keyof Preferences>(key: K, value: Preferences[K]): void {
    this.preferences[key] = value;
    this.persist();
    this.emit('preferences-changed');
  }

  /**
   * Apply many preference keys with ONE persist + ONE 'preferences-changed'
   * emit. The emit re-themes every live terminal (index.ts), so a settings
   * save that touches N keys must not fire it N times.
   */
  setPreferences(entries: Partial<Preferences>): void {
    const keys = Object.keys(entries) as (keyof Preferences)[];
    if (keys.length === 0) return;
    // Union-key per-entry assignment is untypeable; Object.assign applies
    // exactly the Partial<Preferences> pairs entries carries.
    Object.assign(this.preferences, entries);
    this.persist();
    this.emit('preferences-changed');
  }

  /** Convenience wrapper: persist + emit. Use this for UI locale switching. */
  setLocale(locale: Preferences['locale']): void {
    if (locale === undefined) return;
    this.setPreference('locale', locale);
  }

  setActiveProject(id: string | null): void {
    this.state.activeProjectId = id;
    const project = this.state.projects.find((p) => p.id === id);
    if (project?.activeSessionId) this.pushNav(project.activeSessionId);
    this.persist();
    this.emit('project-changed');
  }

  addProject(name: string, path: string, defaultProfileId?: string, folderId?: string): ProjectRecord {
    const project: ProjectRecord = {
      id: crypto.randomUUID(),
      name,
      path,
      sessions: [],
      activeSessionId: null,
      layout: { mode: 'tabs', splitPanes: [], splitDirection: 'horizontal' },
      board: createDefaultBoard(),
      defaultProfileId,
    };
    this.state.projects.push(project);
    // A folder id that resolves files the new project under it right away; a
    // stale id leaves it top-level rather than inventing a folder.
    if (folderId) {
      this.state.projectFolders?.find((f) => f.id === folderId)?.projectIds.push(project.id);
    }
    this.state.activeProjectId = project.id;
    this.persist();
    this.emit('project-added', project);
    this.emit('project-changed');
    return project;
  }

  removeProject(id: string): void {
    const project = this.state.projects.find((p) => p.id === id);
    const sessions = project?.sessions ?? [];

    this.releaseFolderAnchor(id);
    this.state.projects = this.state.projects.filter((p) => p.id !== id);
    for (const s of sessions) {
      this.sessionIndex.delete(s.id);
      this.transcriptFlags.delete(s.id);
    }
    if (this.state.activeProjectId === id) {
      this.state.activeProjectId = this.state.projects[0]?.id ?? null;
    }
    // Removing a project can empty its folder; that folder goes with it.
    this.pruneEmptyFolders();
    this.persist();
    for (const session of sessions) {
      // `deferRender`: consumers that tear down a pane per session (split-layout)
      // skip their per-event layout render — the `project-changed` emit below
      // renders once for the whole batch, so removing N sessions costs 1 render, not N+1.
      this.emit('session-removed', { projectId: id, sessionId: session.id, deferRender: true });
    }
    this.emit('project-removed', id);
    this.emit('project-changed');
  }

  renameProject(id: string, name: string): void {
    const project = this.state.projects.find((p) => p.id === id);
    if (!project) return;
    const trimmed = name.trim();
    if (!trimmed || trimmed === project.name) return;
    project.name = trimmed.slice(0, MAX_PROJECT_NAME_LENGTH);
    this.persist();
    this.emit('project-changed');
  }

  /**
   * Flip the project's sidebar favorite flag. Clearing deletes the key so an
   * unfavorited project keeps the exact pre-feature record shape. Persistence
   * rides the whole-state `store:save` path, which allowlists `preferences`
   * keys only — an additive project field flows through with no main-side
   * change (the setProjectLead contract).
   */
  toggleProjectFavorite(projectId: string): void {
    const project = this.state.projects.find((p) => p.id === projectId);
    if (!project) return;
    this.releaseFolderAnchor(projectId);
    if (project.favorite) delete project.favorite;
    else project.favorite = true;
    this.persist();
    this.emit('project-changed');
  }

  /** Drop folders whose member ids no longer name a live project, and drop the
   * key entirely once no folder is left. The one choke point behind "a folder
   * with no project in it is deleted"; shares the load-time normalizer so both
   * paths prune identically. */
  private pruneEmptyFolders(): void {
    if (!this.state.projectFolders) return;
    const kept = normalizeProjectFolders(this.state.projectFolders, this.state.projects.map((p) => p.id));
    if (kept.length === 0) delete this.state.projectFolders;
    else this.state.projectFolders = kept;
  }

  /** Remove a project from whichever folder holds it (valid folders only hold
   * a project once). Returns true when a folder lost the project. */
  private detachProjectFromFolders(projectId: string): boolean {
    const folders = this.state.projectFolders;
    if (!folders) return false;
    let moved = false;
    for (const folder of folders) {
      const at = folder.projectIds.indexOf(projectId);
      if (at === -1) continue;
      folder.projectIds.splice(at, 1);
      moved = true;
    }
    return moved;
  }

  /** Drag one project onto another: both join a new folder (named `defaultName`,
   * supplied by the caller so state stays i18n-free), or the dragged project
   * joins the target's folder when the target already has one. Returns the
   * folder id the dragged project now belongs to, or null for a no-op. */
  groupProjects(draggedId: string, targetId: string, defaultName: string): string | null {
    if (!draggedId || !targetId || draggedId === targetId) return null;
    if (!this.state.projects.some((p) => p.id === draggedId)) return null;
    if (!this.state.projects.some((p) => p.id === targetId)) return null;
    const targetFolder = this.state.projectFolders?.find((f) => f.projectIds.includes(targetId));
    if (targetFolder) {
      // Already a member of that folder: no membership change, so no folder id.
      return this.moveProjectToFolder(draggedId, targetFolder.id) ? targetFolder.id : null;
    }
    this.releaseFolderAnchor(draggedId);
    this.releaseFolderAnchor(targetId);
    this.detachProjectFromFolders(draggedId);
    const folder: ProjectFolder = {
      id: crypto.randomUUID(),
      name: defaultName,
      projectIds: [targetId, draggedId],
    };
    if (!this.state.projectFolders) this.state.projectFolders = [];
    this.state.projectFolders.push(folder);
    this.pruneEmptyFolders();
    this.persist();
    this.emit('folders-changed');
    return folder.id;
  }

  /** File a project under an existing folder, leaving any folder it was in.
   * Returns true when membership changed (false for unknown ids or a no-op). */
  moveProjectToFolder(projectId: string, folderId: string): boolean {
    const target = this.state.projectFolders?.find((f) => f.id === folderId);
    if (!target || !this.state.projects.some((p) => p.id === projectId)) return false;
    if (target.projectIds.includes(projectId)) return false;
    this.releaseFolderAnchor(projectId);
    this.detachProjectFromFolders(projectId);
    target.projectIds.push(projectId);
    this.pruneEmptyFolders();
    this.persist();
    this.emit('folders-changed');
    return true;
  }

  /** Move a project out of its folder to the top level, before/after
   * `targetProjectId` (or to the end when it is null). A project that was
   * already top-level is a plain reorder relative to the target. */
  moveProjectToTopLevel(projectId: string, targetProjectId: string | null, after = false): void {
    const from = this.state.projects.findIndex((p) => p.id === projectId);
    if (from === -1) return;
    // An unknown target (e.g. its row removed mid-drag) is a no-op, never a
    // silent relocation to the end of the list.
    if (targetProjectId && targetProjectId !== projectId && !this.state.projects.some((p) => p.id === targetProjectId)) {
      return;
    }
    let foldersMoved = this.releaseFolderAnchor(projectId);
    const detached = this.detachProjectFromFolders(projectId);
    // Dropped on the lower edge of a row that has folders right below it: the
    // project lands between the two, so those folders now follow the project.
    if (after && targetProjectId && targetProjectId !== projectId && !this.state.projects[from].favorite) {
      for (const folder of this.projectFolders) {
        if (folder.afterProjectId !== targetProjectId) continue;
        folder.afterProjectId = projectId;
        foldersMoved = true;
      }
    }
    const [project] = this.state.projects.splice(from, 1);
    let to = this.state.projects.length;
    if (targetProjectId && targetProjectId !== projectId) {
      const targetAt = this.state.projects.findIndex((p) => p.id === targetProjectId);
      to = after ? targetAt + 1 : targetAt;
    }
    if (!detached && !foldersMoved && to === from) {
      this.state.projects.splice(from, 0, project);
      return;
    }
    this.state.projects.splice(to, 0, project);
    if (detached) this.pruneEmptyFolders();
    this.persist();
    // Leaving a folder changes folder membership AND top-level order, so both
    // audiences hear it: folders-changed for the sidebar's folder rows and
    // project-changed for the layout subscribers (sidebar repaints twice for
    // this one drag - accepted, it is a user gesture).
    if (detached) this.emit('folders-changed');
    this.emit('project-changed');
  }

  /** Reorder members inside one folder (indices address `folder.projectIds`). */
  reorderProjectInFolder(folderId: string, fromIndex: number, toIndex: number): void {
    const folder = this.state.projectFolders?.find((f) => f.id === folderId);
    if (!folder || fromIndex === toIndex) return;
    if (fromIndex < 0 || fromIndex >= folder.projectIds.length) return;
    if (toIndex < 0 || toIndex >= folder.projectIds.length) return;
    const [id] = folder.projectIds.splice(fromIndex, 1);
    folder.projectIds.splice(toIndex, 0, id);
    this.persist();
    this.emit('folders-changed');
  }

  /** Collapse or expand a folder group in the sidebar. Clearing deletes the
   * key so an expanded folder keeps the pre-collapse record shape. */
  setFolderCollapsed(folderId: string, collapsed: boolean): void {
    const folder = this.state.projectFolders?.find((f) => f.id === folderId);
    if (!folder || (folder.collapsed === true) === collapsed) return;
    if (collapsed) folder.collapsed = true;
    else delete folder.collapsed;
    this.persist();
    this.emit('folders-changed');
  }

  /** Move a folder group directly before/after another top-level entry of the
   * sidebar list: a folder, or a project that is neither filed nor favorited.
   * No-op for unknown ids or when the folder is already there. */
  moveFolder(folderId: string, targetId: string, after: boolean): void {
    if (folderId === targetId) return;
    const before = topLevelBlocks(this.state.projects, this.projectFolders);
    const moved = before.find((b) => b.kind === 'folder' && b.id === folderId);
    const order = before.filter((b) => b !== moved);
    const targetAt = order.findIndex((b) => b.id === targetId);
    if (!moved || targetAt === -1) return;
    order.splice(after ? targetAt + 1 : targetAt, 0, moved);
    if (order.every((b, i) => b === before[i])) return;

    let above: string | undefined;
    const folders: ProjectFolder[] = [];
    for (const block of order) {
      if (block.kind === 'project') {
        above = block.id;
        continue;
      }
      if (above === undefined) delete block.folder.afterProjectId;
      else block.folder.afterProjectId = above;
      folders.push(block.folder);
    }
    this.state.projectFolders = folders;
    this.persist();
    this.emit('folders-changed');
  }

  /** Call BEFORE a project stops being a plain top-level row or moves: folders
   * shown right below it take the row above it instead, so they stay put. */
  private releaseFolderAnchor(projectId: string): boolean {
    const anchored = this.projectFolders.filter((f) => f.afterProjectId === projectId);
    if (anchored.length === 0) return false;
    let above: string | undefined;
    for (const block of topLevelBlocks(this.state.projects, this.projectFolders)) {
      if (block.id === projectId) break;
      if (block.kind === 'project') above = block.id;
    }
    for (const folder of anchored) {
      if (above === undefined) delete folder.afterProjectId;
      else folder.afterProjectId = above;
    }
    return true;
  }

  /** Dissolve a folder: its member projects stay top-level in their stored
   * order and the folder is removed; an emptied key is deleted so an empty
   * list is never saved. */
  ungroupFolder(folderId: string): void {
    const folders = this.state.projectFolders;
    if (!folders) return;
    const at = folders.findIndex((f) => f.id === folderId);
    if (at === -1) return;
    folders.splice(at, 1);
    if (folders.length === 0) delete this.state.projectFolders;
    this.persist();
    this.emit('folders-changed');
  }

  /** Rename a folder: trimmed, capped like a project name, no-op when blank or
   * unchanged. */
  renameFolder(folderId: string, name: string): void {
    const folder = this.state.projectFolders?.find((f) => f.id === folderId);
    if (!folder) return;
    const trimmed = name.trim();
    if (!trimmed || trimmed === folder.name) return;
    folder.name = trimmed.slice(0, MAX_PROJECT_NAME_LENGTH);
    this.persist();
    this.emit('folders-changed');
  }

  addPlanSession(
    projectId: string,
    name: string,
    planMode: boolean = true,
    providerIdOverride?: ProviderId,
    profileId?: string,
    opts?: { activate?: boolean },
  ): SessionRecord | undefined {
    const project = this.state.projects.find((p) => p.id === projectId);
    if (!project) return undefined;
    const providerId = resolvePlanProvider(project, this.preferences, providerIdOverride);
    const args = buildPlanSessionArgs(project, getProviderCapabilities(providerId), planMode);
    // Project default persona: an unassigned plan session runs as team chat for
    // the default persona when its backend supports the plan-mode flag; a
    // pinned/incapable backend falls through to the plain plan session.
    const defaultMember = this.getProjectDefaultPersonaMember(projectId);
    if (defaultMember) {
      const activeSession = project.sessions.find((s) => s.id === project.activeSessionId);
      const backend = resolveTeamChatBackend(defaultMember, project, this.preferences, activeSession, this.profiles, providerId);
      if (backend && (!planMode || getProviderCapabilities(backend.providerId)?.planModeArg)) {
        const teamArgs = buildPlanSessionArgs(project, getProviderCapabilities(backend.providerId), planMode);
        const teamSession = this.startTeamChat(projectId, defaultMember, providerId, { name, args: teamArgs, activate: opts?.activate, profileId });
        if (teamSession) return teamSession;
      }
    }
    return this.addSession(projectId, name, args, providerId, profileId, undefined, opts);
  }

  addSession(projectId: string, name: string, args?: string, providerId?: ProviderId, profileId?: string, envVars?: string, opts?: { activate?: boolean }): SessionRecord | undefined {
    const project = this.state.projects.find((p) => p.id === projectId);
    if (!project) return undefined;

    const cliProviderId = resolveCliProvider(this.preferences, providerId, project);
    // Pin the effective profile (explicit > project default > global default,
    // provider-matched) onto the session at creation so it stays sticky — resume
    // must reuse the same config dir even if a default changes later.
    const pinnedProfileId = resolveProfile({ profileId }, project, this.preferences, cliProviderId, this.profiles)?.id;
    const session = buildCliSession({
      name,
      providerId: cliProviderId,
      args: args ?? project.defaultArgs,
      profileId: pinnedProfileId,
      envVars: envVars ?? project.defaultEnv,
    });
    attachSessionToProject(project, session, { addToSwarm: true, activate: opts?.activate ?? true });
    this.commitNewSession(projectId, session, opts);
    return session;
  }

  private activateExistingSession(project: ProjectRecord, existing: SessionRecord): SessionRecord {
    if (project.activeSessionId !== existing.id) {
      project.activeSessionId = existing.id;
      this.pushNav(existing.id);
      this.persist();
      this.emitSessionChanged({ sessionId: existing.id, kind: 'activate' });
    }
    return existing;
  }

  private commitNewSession(projectId: string, session: SessionRecord, opts?: { activate?: boolean }): void {
    const project = this.state.projects.find((p) => p.id === projectId);
    if (project) this.sessionIndex.set(session.id, { project, session });
    // History tracks CLI sessions from creation: a spawn shows in the history
    // panel immediately, and a close finalizes the entry in place.
    if (project && isCliSession(session) && this.preferences.sessionHistoryEnabled) {
      archiveSessionOnCreate(project, session);
      this.emit('history-changed', project.id);
    }
    // A background session (`activate: false`) must stay out of the nav ring —
    // Cmd+[ must not land on a tab the user never opened.
    if (opts?.activate !== false) this.pushNav(session.id);
    this.persist();
    this.emit('session-added', { projectId, session });
    this.emitSessionChanged({ sessionId: session.id, kind: 'add' });
  }

  addDiffViewerSession(projectId: string, filePath: string, area: string, worktreePath?: string): SessionRecord | undefined {
    const project = this.state.projects.find((p) => p.id === projectId);
    if (!project) return undefined;

    const existing = findExistingDiffViewer(project, filePath, area, worktreePath);
    if (existing) return this.activateExistingSession(project, existing);

    const session = buildDiffViewerSession({ name: basename(filePath), filePath, area, worktreePath });
    attachSessionToProject(project, session);
    this.commitNewSession(projectId, session);
    return session;
  }

  addRemoteSession(projectId: string, sessionId: string, hostSessionName: string, shareMode: ShareMode): SessionRecord | undefined {
    const project = this.state.projects.find((p) => p.id === projectId);
    if (!project) return undefined;

    const session = buildRemoteSession({ id: sessionId, name: `Remote: ${hostSessionName}`, remoteHostName: hostSessionName, shareMode });
    attachSessionToProject(project, session);
    this.commitNewSession(projectId, session);
    return session;
  }

  addBrowserTabSession(projectId: string, url?: string): SessionRecord | undefined {
    const project = this.state.projects.find((p) => p.id === projectId);
    if (!project) return undefined;

    if (url) {
      const existing = findExistingBrowserTab(project, url);
      if (existing) return this.activateExistingSession(project, existing);
    }

    const session = buildBrowserTabSession({ name: browserTabNameFromUrl(url), url });
    attachSessionToProject(project, session);
    this.commitNewSession(projectId, session);
    return session;
  }

  openKanbanTab(projectId: string): SessionRecord | undefined {
    const project = this.state.projects.find((p) => p.id === projectId);
    if (!project) return undefined;

    if (!project.board) project.board = createDefaultBoard();

    if (this.state.activeProjectId !== projectId) this.setActiveProject(projectId);

    const existing = findExistingTabByType(project, 'kanban');
    if (existing) return this.activateExistingSession(project, existing);

    const session = buildKanbanSession({ projectName: project.name });
    attachSessionToProject(project, session);
    this.commitNewSession(projectId, session);
    return session;
  }

  openTeamTab(projectId: string): SessionRecord | undefined {
    const project = this.state.projects.find((p) => p.id === projectId);
    if (!project) return undefined;

    if (this.state.activeProjectId !== projectId) this.setActiveProject(projectId);

    const existing = findExistingTabByType(project, 'team');
    if (existing) return this.activateExistingSession(project, existing);

    const session = buildTeamSession({ projectName: project.name });
    attachSessionToProject(project, session);
    this.commitNewSession(projectId, session);
    return session;
  }

  get team(): TeamData {
    if (!this.state.team) this.state.team = { members: [] };
    return this.state.team;
  }

  getTeamMembers(): TeamMember[] {
    return this.team.members;
  }

  getTeamMemberById(id: string): TeamMember | undefined {
    return this.team.members.find((m) => m.id === id);
  }

  addTeamMember(input: Omit<TeamMember, 'id' | 'createdAt' | 'updatedAt'> & { id?: string }): TeamMember | undefined {
    // C4TM-06: an oversize prompt dies in the CLI spawn (E2BIG class) — reject at the door.
    if (isSystemPromptOversize(input.systemPrompt)) return undefined;
    const member = buildNewMember(input);
    // C4TM-03: predefined ids arrive from upstream frontmatter (attacker-influenced);
    // a duplicate id makes one card's delete remove both members — suffix it.
    member.id = uniqueMemberId(this.team.members, member.id);
    this.team.members.push(member);
    this.persist();
    this.emit('team-changed');
    if (member.installAsAgent) {
      // P2-116: target the pinned profile's config dir (the tree the profiled
      // CLI actually reads), mirroring the MCP channel's configDir threading.
      const configDir = member.profileId
        ? this.profiles.find((p) => p.id === member.profileId)?.configDir
        : undefined;
      void syncAgentInstallPure(window.finevibe.provider, this.team, member, () => this.persist(), configDir);
    }
    return member;
  }

  updateTeamMember(id: string, patch: Partial<Omit<TeamMember, 'id' | 'createdAt'>>): TeamMember | undefined {
    // C4TM-06: same spawn E2BIG cap as addTeamMember.
    if (isSystemPromptOversize(patch.systemPrompt)) return undefined;
    const result = applyMemberPatch(this.team, id, patch);
    if (!result) return undefined;
    this.persist();
    this.emit('team-changed');
    // A rename/role edit changes the assignee badge on any board task assigned
    // to this member; board views key off board-changed, so announce it here.
    if (this.boardReferencesMember(id)) this.notifyBoardChanged();
    const configDir = result.after.profileId
      ? this.profiles.find((p) => p.id === result.after.profileId)?.configDir
      : undefined;
    void reconcileAgentPure(window.finevibe.provider, this.team, result.before, result.after, () => this.persist(), configDir);
    return result.after;
  }

  /** True when any project's board has a task assigned to the given member. */
  private boardReferencesMember(memberId: string): boolean {
    return this.state.projects.some((p) =>
      (p.board?.tasks ?? []).some((t) => t.assigneeId === memberId),
    );
  }

  removeTeamMember(id: string): void {
    const removed = removeMember(this.team, id);
    if (!removed) return;
    // Don't orphan board tasks assigned to the deleted member, and drop any
    // project default-persona pin pointing at them.
    let boardChanged = false;
    for (const project of this.state.projects) {
      for (const task of project.board?.tasks ?? []) {
        if (task.assigneeId === id) {
          task.assigneeId = undefined;
          boardChanged = true;
        }
      }
      if (project.defaultPersonaId === id) delete project.defaultPersonaId;
    }
    this.persist();
    this.emit('team-changed');
    if (boardChanged) this.notifyBoardChanged();
    if (removed.installAsAgent && removed.agentSlug) {
      fireAndForgetRemoveAgent(window.finevibe.provider, removed.agentSlug);
    }
  }

  setTeamPredefinedCache(suggestions: TeamMember[]): void {
    this.team.predefinedCache = { fetchedAt: Date.now(), suggestions };
    this.persist();
  }

  // --- CLI provider profiles ---

  get profiles(): Profile[] {
    if (!this.state.profiles) this.state.profiles = [];
    return this.state.profiles;
  }

  getProfile(id: string): Profile | undefined {
    return this.profiles.find((p) => p.id === id);
  }

  /**
   * Create a profile. Provisions its config dir in the main process first,
   * then records the resolved absolute path. Async because provisioning is IPC.
   */
  async addProfile(input: { name: string; providerId: ProviderId; customPath?: string }): Promise<Profile> {
    const id = crypto.randomUUID();
    const { configDir, managed } = await window.finevibe.profiles.provision(id, input.customPath, input.providerId);
    const profile: Profile = {
      id,
      name: input.name.trim(),
      providerId: input.providerId,
      configDir,
      managed,
      createdAt: Date.now(),
    };
    this.profiles.push(profile);
    this.persist();
    this.emit('profiles-changed');
    return profile;
  }

  updateProfile(id: string, patch: Partial<Pick<Profile, 'name'>>): Profile | undefined {
    const profile = this.profiles.find((p) => p.id === id);
    if (!profile) return undefined;
    if (patch.name !== undefined) profile.name = patch.name.trim();
    this.persist();
    this.emit('profiles-changed');
    return profile;
  }

  /**
   * True while a live session references the profile. This gates the UI's
   * delete button (preferences/profiles-section.ts): a conversation must
   * never silently resume under a different account, so a profile with live
   * sessions is undeletable. Archived history rows deliberately do NOT count
   * (P3-4): counting them made a history-referenced profile permanently
   * undeletable while removeProfile's own cleanup loops could never run.
   * History entries have no conversation to resume — they drop the id.
   */
  isProfileInUse(id: string): boolean {
    return this.state.projects.some((project) =>
      project.sessions.some((session) => session.profileId === id)
    );
  }

  removeProfile(id: string): void {
    const idx = this.profiles.findIndex((p) => p.id === id);
    if (idx === -1) return;
    const removedProviderId = this.profiles[idx].providerId;
    this.profiles.splice(idx, 1);
    // Don't orphan references: any session/project/preference pointing at the
    // deleted profile falls back to the provider default config dir and
    // archived history rows drop the id (P3-4: the old isProfileInUse
    // early-return made the session/history loops below dead code).
    for (const project of this.state.projects) {
      if (project.defaultProfileId === id) project.defaultProfileId = undefined;
      for (const session of project.sessions) {
        if (session.profileId === id) session.profileId = undefined;
      }
      for (const archived of project.sessionHistory ?? []) {
        if (archived.profileId === id) archived.profileId = undefined;
      }
      for (const task of project.board?.tasks ?? []) {
        if (task.profileId === id) task.profileId = undefined;
      }
    }
    const defaultProfiles = this.preferences.defaultProfiles;
    if (defaultProfiles) {
      for (const key of Object.keys(defaultProfiles)) {
        if (keyMatchesProvider(key, removedProviderId) && defaultProfiles[key] === id) delete defaultProfiles[key];
      }
    }
    for (const member of this.team.members) {
      if (member.profileId === id) {
        member.profileId = undefined;
        member.updatedAt = Date.now();
      }
    }
    this.persist();
    this.emit('profiles-changed');
  }

  setProjectDefaultProfile(projectId: string, profileId: string | undefined): void {
    const project = this.state.projects.find((p) => p.id === projectId);
    if (!project) return;
    project.defaultProfileId = profileId || undefined;
    this.persist();
    this.emit('project-changed');
  }

  setProjectCodingDefaults(projectId: string, providerId: ProviderId | undefined, profileId?: string): void {
    const project = this.state.projects.find(p => p.id === projectId);
    if (!project) return;
    const effectiveProvider = providerId ?? this.preferences.defaultProvider ?? 'claude';
    project.defaultProvider = providerId;
    project.defaultProfileId = this.profiles.find(p => p.id === profileId && p.providerId === effectiveProvider)?.id;
    this.persist();
    this.emit('project-changed');
  }

  /**
   * Write (or clear) the project's team-lead persona (team-lead-persona-plan
   * M1). `undefined` removes the key entirely, which is the absent feature:
   * nothing in the app reads a project without `lead`. Persistence rides the
   * whole-state `store:save` path, which allowlists `preferences` keys only —
   * an additive project field flows through with no main-side change.
   */
  setProjectLead(projectId: string, lead: ProjectLead | undefined): void {
    const project = this.state.projects.find(p => p.id === projectId);
    if (!project) return;
    if (lead) project.lead = lead;
    else delete project.lead;
    this.persist();
    this.emit('project-changed');
  }

  /**
   * Set (or clear) the project's default team persona for new sessions. `undefined`
   * deletes the key (absent = off). Additive project field: persistence rides the
   * whole-state `store:save` path, no main-side change.
   */
  setProjectDefaultPersona(projectId: string, personaId: string | undefined): void {
    const project = this.state.projects.find(p => p.id === projectId);
    if (!project) return;
    if (personaId) project.defaultPersonaId = personaId;
    else delete project.defaultPersonaId;
    this.persist();
    this.emit('project-changed');
  }

  /**
   * The project's default persona member, only while the id resolves to a live
   * team member matching the project's coding tool; dangling/incompatible ids
   * resolve to undefined so callers fall back to plain sessions.
   */
  getProjectDefaultPersonaMember(projectId: string): TeamMember | undefined {
    const project = this.state.projects.find(p => p.id === projectId);
    if (!project?.defaultPersonaId) return undefined;
    const member = this.getTeamMemberById(project.defaultPersonaId);
    if (!member) return undefined;
    const tool = resolveCliProvider(this.preferences, undefined, project);
    return memberMatchesProjectTool(member, tool, this.profiles) ? member : undefined;
  }

  /** Set (or clear) the default profile for one provider. */
  setProviderDefaultProfile(providerId: ProviderId, profileId: string | undefined): void {
    const map = { ...this.preferences.defaultProfiles };
    if (profileId) map[providerId] = profileId;
    else delete map[providerId];
    this.setPreference('defaultProfiles', map);
  }

  startTeamChat(
    projectId: string,
    member: TeamMember,
    overrideProviderId?: ProviderId,
    opts?: TeamChatOpts,
  ): SessionRecord | undefined {
    const project = this.state.projects.find((p) => p.id === projectId);
    if (!project) return undefined;

    const activeSession = project.sessions.find((s) => s.id === project.activeSessionId);
    const backend = resolveTeamChatBackend(
      member,
      project,
      this.preferences,
      activeSession,
      this.profiles,
      overrideProviderId,
    );
    if (!backend) return undefined;

    // An explicit profileId wins only when it names a profile matching the
    // resolved backend provider; absent/dangling/mismatched falls back to the
    // backend-resolved profile (pinned member profile or provider chain).
    const explicitProfile = opts?.profileId ? this.getProfile(opts.profileId) : undefined;
    const profileId = explicitProfile?.providerId === backend.providerId ? explicitProfile.id : backend.profileId;

    // C4T-01: derive the ordinal from the member's names across the live tabs
    // and the state-wide session index — a live count reused closed tabs'
    // numbers and produced a name colliding with a surviving tab.
    const memberSessionNames = new Set<string>();
    for (const entry of this.sessionIndex.values()) {
      if (entry.session.teamMemberId === member.id) memberSessionNames.add(entry.session.name);
    }
    for (const s of project.sessions) {
      if (s.teamMemberId === member.id) memberSessionNames.add(s.name);
    }
    const session = buildTeamChatSession(project, member, backend.providerId, MAX_SESSION_NAME_LENGTH, profileId, opts, memberSessionNames);
    attachSessionToProject(project, session, { addToSwarm: true, activate: opts?.activate ?? true });
    this.commitNewSession(projectId, session, opts);
    return session;
  }

  consumePendingSystemPrompt(projectId: string, sessionId: string): string | undefined {
    const project = this.state.projects.find((p) => p.id === projectId);
    const session = project?.sessions.find((s) => s.id === sessionId);
    if (!session?.pendingSystemPrompt) return undefined;
    const prompt = session.pendingSystemPrompt;
    delete session.pendingSystemPrompt;
    return prompt;
  }

  addFileReaderSession(projectId: string, filePath: string, lineNumber?: number): SessionRecord | undefined {
    const project = this.state.projects.find((p) => p.id === projectId);
    if (!project) return undefined;

    const normalizedPath = resolveProjectFilePath(project, filePath);

    const existing = findExistingFileReader(project, normalizedPath);
    if (existing) {
      const lineChanged = existing.fileReaderLine !== lineNumber;
      const activating = project.activeSessionId !== existing.id;
      existing.fileReaderLine = lineNumber;
      if (activating) {
        project.activeSessionId = existing.id;
        this.pushNav(existing.id);
      }
      // Emit even when the tab is already active so renderLayout re-runs
      // setFileReaderLine and scrolls to the new position.
      if (activating || lineChanged) {
        this.persist();
        this.emitSessionChanged({ sessionId: existing.id, kind: 'activate' });
      }
      return existing;
    }

    const session = buildFileReaderSession({ name: basename(normalizedPath), filePath: normalizedPath, lineNumber });
    attachSessionToProject(project, session);
    this.commitNewSession(projectId, session);
    return session;
  }

  addMcpInspectorSession(projectId: string, name: string): SessionRecord | undefined {
    const project = this.state.projects.find((p) => p.id === projectId);
    if (!project) return undefined;

    const session = buildMcpInspectorSession({ name });
    attachSessionToProject(project, session);
    this.commitNewSession(projectId, session);
    return session;
  }

  removeSession(projectId: string, sessionId: string, opts?: { exitReason?: string; exitCode?: number; exitSignal?: number; processId?: number; deferRender?: boolean }): void {
    const project = this.state.projects.find((p) => p.id === projectId);
    if (!project) return;

    // Archive CLI sessions before removing (cost data must be captured before session-removed triggers destroyTerminal)
    const session = project.sessions.find((s) => s.id === sessionId);
    if (session && isCliSession(session)) {
      const transcriptAvailable = this.isArchivable(session);
      // A creation entry exists for every live CLI session (history-on-create);
      // finalize it on close. With no transcript the archive path removes the
      // row instead of keeping an unresumable entry.
      const hadCreateEntry = !!findCreateEntry(project, sessionId);
      if (this.preferences.sessionHistoryEnabled) {
        if (opts?.exitReason || transcriptAvailable || hadCreateEntry) {
          this.archiveSession(project, session, { ...opts, transcriptAvailable, finalize: hadCreateEntry });
        }
      } else if (hadCreateEntry) {
        // The row was created while the pref was on; closing with the pref
        // off must still finalize it, or the row stays "Running" forever.
        this.archiveSession(project, session, {
          ...opts,
          transcriptAvailable,
          finalize: true,
        });
      }
    }

    const closingIndex = project.sessions.findIndex((s) => s.id === sessionId);
    project.sessions = project.sessions.filter((s) => s.id !== sessionId);
    this.sessionIndex.delete(sessionId);
    // PA-25: the prefetched transcript flag dies with the tab.
    this.transcriptFlags.delete(sessionId);
    this.pruneNav(sessionId);
    if (project.activeSessionId === sessionId) {
      const newIndex = closingIndex > 0 ? closingIndex - 1 : 0;
      project.activeSessionId = project.sessions[newIndex]?.id ?? null;
      if (project.activeSessionId) this.pushNav(project.activeSessionId);
    }
    // Also remove from split/swarm panes
    project.layout.splitPanes = project.layout.splitPanes.filter((id) => id !== sessionId);
    // Group membership is persisted state, so it is pruned inline beside the
    // splitPanes filter — removeSession is the single funnel for every close
    // path (batch closes loop through it); a group below 2 members dissolves.
    pruneSessionFromTabGroups(project, sessionId);
    this.persist();
    // S3-06: batch closes (removeAllSessions et al., mirroring removeProject's
    // contract above) pass `deferRender` — consumers skip the per-event
    // rebuild and the batch emits exactly one trailing render kick.
    this.emit('session-removed', opts?.deferRender ? { projectId, sessionId, deferRender: true } : { projectId, sessionId });
    this.emitSessionChanged(opts?.deferRender ? { sessionId, kind: 'remove', deferRender: true } : { sessionId, kind: 'remove' });
  }

  /** Resolve the config dir backing a provider profile (for transcript lookup). */
  private profileConfigDir(providerId: ProviderId, profileId?: string): string | undefined {
    if (!profileId) return undefined;
    return this.profiles.find((p) => p.id === profileId && p.providerId === providerId)?.configDir;
  }

  /**
   * Whether a CLI session is worth keeping in history: only if its conversation
   * transcript actually exists on disk. A cliSessionId alone is NOT enough — it is
   * assigned at PTY spawn (SessionStart hook) before any user interaction, so a session
   * that was never prompted has an id but no transcript and would fail to resume.
   * PA-25: the answer is the flag prefetched at cli-id bind (see
   * {@link transcriptFlags}). This runs on the close path, where the old
   * `session:transcriptExistsSync` call blocked the whole renderer for a
   * main-side stat/decompress per archived close. An unknown flag means
   * PRESENT: archiving best-effort is the cheap direction — a Resume of a
   * transcript that is really gone is caught by `resumeFromHistorySafe`,
   * which re-checks asynchronously and removes the unresumable row.
   */
  private isArchivable(session: SessionRecord): boolean {
    if (!session.cliSessionId) return false;
    const providerId = session.providerId ?? 'claude';
    return this.transcriptFlags.get(session.id)?.get(`${providerId}|${session.cliSessionId}`) ?? true;
  }

  /**
   * PA-25: ask main — asynchronously — whether this session's transcript
   * exists, and cache the answer under the cli id it was measured for
   * ({@link transcriptFlags}). Idempotent per (session, cli id). Called when a
   * cli id is bound and for the tabs restored at load.
   */
  private prefetchTranscriptFlag(session: SessionRecord, project: ProjectRecord): Promise<void> {
    const cliSessionId = session.cliSessionId;
    if (!cliSessionId || !isCliSession(session)) return Promise.resolve();
    const providerId = session.providerId ?? 'claude';
    const key = `${providerId}|${cliSessionId}`;
    if (this.transcriptFlags.get(session.id)?.has(key)) return Promise.resolve();
    // One entry per session: the gate reads the CURRENT cli id only, so the id
    // a `/clear` replaced is dropped together with its flag.
    const flags = new Map<string, boolean>([[key, true]]);
    this.transcriptFlags.set(session.id, flags);
    const probe = window.finevibe.session.transcriptExists;
    if (typeof probe !== 'function') return Promise.resolve();
    return probe
      .call(
        window.finevibe.session,
        providerId,
        cliSessionId,
        project.path,
        this.profileConfigDir(providerId, session.profileId),
        // A pre-move Pi/OMP transcript lives only in its tab's launch dir.
        session.id,
      )
      .then((exists) => { flags.set(key, exists === true); })
      // A failed probe keeps the optimistic default; resume re-checks.
      .catch(() => {});
  }

  /**
   * PA-25: seed the flags for the CLI tabs restored from disk, one probe at a
   * time (see the call in load()).
   */
  private async prefetchRestoredTranscriptFlags(): Promise<void> {
    for (const project of this.state.projects) {
      for (const session of project.sessions) {
        if (!session.cliSessionId) continue;
        await this.prefetchTranscriptFlag(session, project);
      }
    }
  }

  private archiveSession(
    project: ProjectRecord,
    session: SessionRecord,
    opts?: {
      exitReason?: string;
      exitCode?: number;
      exitSignal?: number;
      processId?: number;
      transcriptAvailable?: boolean;
      finalize?: boolean;
    },
  ): void {
    archiveSessionPure(project, session, opts);
    this.emit('history-changed', project.id);
  }

  getSessionHistory(projectId: string): ArchivedSession[] {
    return getSessionHistoryPure(this.state.projects.find((p) => p.id === projectId));
  }

  removeHistoryEntry(projectId: string, archivedSessionId: string): void {
    const project = this.state.projects.find((p) => p.id === projectId);
    if (!project) return;
    if (!removeHistoryEntryPure(project, archivedSessionId)) return;
    this.persist();
    this.emit('history-changed', projectId);
  }

  toggleBookmark(projectId: string, archivedSessionId: string): void {
    const project = this.state.projects.find((p) => p.id === projectId);
    if (!project) return;
    if (!toggleBookmarkPure(project, archivedSessionId)) return;
    this.persist();
    this.emit('history-changed', projectId);
  }

  clearSessionHistory(projectId: string, tool?: ProviderId): void {
    const project = this.state.projects.find((p) => p.id === projectId);
    if (!project) return;
    clearSessionHistoryPure(project, tool);
    this.persist();
    this.emit('history-changed', projectId);
  }

  resumeFromHistory(projectId: string, archivedSessionId: string): SessionRecord | undefined {
    const project = this.state.projects.find((p) => p.id === projectId);
    if (!project) return undefined;

    const archived = project.sessionHistory?.find((a) => a.id === archivedSessionId);
    if (!archived || !archived.cliSessionId) return undefined;
    // Defense only: unresumable rows are pruned upstream (close archive, failed
    // resume probe, load hydrate), so a false flag here means a straggler.
    if (archived.transcriptAvailable === false) return undefined;

    const existing = findCliSessionTab(project, archived.cliSessionId);
    if (existing) return this.activateExistingSession(project, existing);

    const session = buildResumedSession(archived);
    attachSessionToProject(project, session, { addToSwarm: true });
    this.commitNewSession(projectId, session);
    return session;
  }

  /**
   * Probe whether a history row's transcript is still on disk. A Pi/OMP row
   * launched before the move to the CLI default store has its transcript only
   * in a launch dir, and a RESUMED generation appends in place to the SOURCE
   * transcript: the row's liveSessionId dir can be empty even though the
   * conversation is alive. (Newer rows resolve in the CLI store from any dir.) Probe the chained source dir first, then
   * the row's own dir; the first hit wins. Non-Pi providers get one probe (main
   * ignores the dir for them, so a second would be pointless).
   */
  private async probeResumeTranscript(project: ProjectRecord, archived: ArchivedSession): Promise<boolean> {
    const probe = (dir?: string) => window.finevibe.session.transcriptExists(
      archived.providerId,
      archived.cliSessionId,
      project.path,
      this.profileConfigDir(archived.providerId, archived.profileId),
      dir,
    );
    const sourceDir = archived.resumeSourceSessionId;
    if (await probe(sourceDir ?? archived.liveSessionId)) return true;
    if (sourceDir && CHAINED_RESUME_PROVIDERS.has(archived.providerId)) return await probe(archived.liveSessionId);
    return false;
  }

  /**
   * Resume from history, but first verify the transcript still exists on disk.
   * If it is gone (a stale entry, or the user deleted the transcript) the row
   * cannot be resumed, so it is removed, persisted, and announced via the
   * `transcript-missing` event (the toast names the removed row). Rows with a
   * live tab switch to that tab before probing and stay. Preferred entry point
   * for all UI resume actions.
   */
  async resumeFromHistorySafe(projectId: string, archivedSessionId: string): Promise<SessionRecord | undefined> {
    const project = this.state.projects.find((p) => p.id === projectId);
    if (!project) return undefined;

    const archived = project.sessionHistory?.find((a) => a.id === archivedSessionId);
    if (!archived || !archived.cliSessionId) return undefined;
    // Defense only: unresumable rows are pruned upstream (see resumeFromHistory).
    if (archived.transcriptAvailable === false) return undefined;

    // A row whose tab is still running activates that tab; resuming a live
    // session would spawn a duplicate on the same CLI transcript.
    if (archived.state === 'active' && archived.liveSessionId) {
      const live = project.sessions.find((s) => s.id === archived.liveSessionId);
      if (live) {
        this.setActiveSession(projectId, live.id);
        return live;
      }
    }

    // Pi/OMP rows may need two probes: the chained source dir first, then the
    // row's own (see {@link probeResumeTranscript}).
    const exists = await this.probeResumeTranscript(project, archived);
    if (!exists) {
      // Concurrent resumes on one row (double click): the second probe can
      // resolve after the first removed the row. Re-check before removing and
      // emitting so one dead row never toasts twice.
      const stillThere = project.sessionHistory?.some((a) => a.id === archived.id);
      if (!stillThere) return undefined;
      // No transcript means no conversation to resume: remove the row and
      // toast why, naming it from the payload since it is already gone from
      // sessionHistory by the time the toast handler runs.
      const name = archived.name;
      project.sessionHistory = project.sessionHistory?.filter((a) => a.id !== archived.id);
      this.persist();
      this.emit('transcript-missing', { projectId, archivedId: archivedSessionId, name });
      this.emit('history-changed', projectId);
      return undefined;
    }

    return this.resumeFromHistory(projectId, archivedSessionId);
  }

  /** Open a CLI session by cliSessionId, bypassing FineVibe history. Used for cross-project deep search results. */
  openCliSession(projectId: string, cliSessionId: string, name: string, providerId: ProviderId = 'claude', profileId?: string): SessionRecord | undefined {
    const project = this.state.projects.find((p) => p.id === projectId);
    if (!project) return undefined;

    const existing = findCliSessionTab(project, cliSessionId);
    if (existing) return this.activateExistingSession(project, existing);

    // Pin the profile the transcript was found under (provider-matched) so resume
    // reopens against the right config dir; ignore a stale/cross-provider id.
    const validProfileId = profileId && this.profiles.some((p) => p.id === profileId && p.providerId === providerId) ? profileId : undefined;
    const session = buildResumedSessionFromCliId(cliSessionId, name, providerId, validProfileId);
    attachSessionToProject(project, session, { addToSwarm: true });
    this.commitNewSession(projectId, session);
    return session;
  }

  async resumeWithProvider(
    projectId: string,
    source: { archivedSessionId?: string; sessionId?: string },
    targetProviderId: ProviderId,
  ): Promise<SessionRecord | undefined> {
    const project = this.state.projects.find((p) => p.id === projectId);
    if (!project) return undefined;

    // Defense-in-depth: UI gates this by availability, but bail if the target
    // provider isn't actually installed so we don't create a broken session.
    const snapshot = getProviderAvailabilitySnapshot();
    if (snapshot && snapshot.availability.get(targetProviderId) === false) {
      return undefined;
    }

    const resolved = resolveResumeSource(project, source);
    if (!resolved) return undefined;

    // The source transcript lives under its profile's config dir (if any), so
    // pass it through to locate the right .jsonl when building the handoff.
    const sourceProfile = resolved.profileId ? this.profiles.find((p) => p.id === resolved.profileId && p.providerId === resolved.providerId) : undefined;
    const initialPrompt = await window.finevibe.session.buildResumeWithPrompt(
      resolved.providerId,
      resolved.cliSessionId ?? null,
      project.path,
      resolved.name,
      sourceProfile?.configDir,
      // A pre-move Pi/OMP transcript lives only in its tab's launch dir.
      resolved.liveSessionId,
    );

    const session: SessionRecord = {
      ...buildCliSession({ name: `${resolved.name} (↪ ${targetProviderId})`, providerId: targetProviderId }),
      pendingInitialPrompt: initialPrompt,
    };
    attachSessionToProject(project, session, { addToSwarm: true });
    // commitNewSession persist()s before emitting session-added; persist strips
    // the transient pendingInitialPrompt, but split-layout.onSessionAdded reads
    // it from in-memory state synchronously inside the emit.
    this.commitNewSession(projectId, session);
    return session;
  }

  consumePendingInitialPrompt(projectId: string, sessionId: string): string | undefined {
    const project = this.state.projects.find((p) => p.id === projectId);
    const session = project?.sessions.find((s) => s.id === sessionId);
    if (!session?.pendingInitialPrompt) return undefined;
    const prompt = session.pendingInitialPrompt;
    delete session.pendingInitialPrompt;
    return prompt;
  }

  setActiveSession(projectId: string, sessionId: string): void {
    const project = this.state.projects.find((p) => p.id === projectId);
    if (!project) return;
    project.activeSessionId = sessionId;
    this.pushNav(sessionId);
    this.persist();
    this.emitSessionChanged({ sessionId, kind: 'activate' });
  }

  updateSessionCliId(projectId: string, sessionId: string, cliSessionId: string): void {
    const project = this.state.projects.find((p) => p.id === projectId);
    if (!project) return;
    const session = project.sessions.find((s) => s.id === sessionId);
    if (!session) return;
    // Both the statusLine and the SessionStart/UserPromptSubmit hooks re-report the
    // same id; each repeat costs a persist plus a `session-changed` fan-out.
    if (session.cliSessionId === cliSessionId) return;

    // If session already had a different cliSessionId (e.g., /clear was used),
    // archive the previous session (only if its transcript exists) and reset the tab name.
    // isArchivable is checked while session.cliSessionId still holds the OLD id.
    // P2-87: the archive must honor the "Record session history" preference like
    // every other archive site (:687 close, :1078 create) - with the pref OFF the
    // sidebar hides the rows, so an unasked archive is undeletable and its
    // profileId keeps the profile's Delete button disabled.
    if (session.cliSessionId) {
      if (this.preferences.sessionHistoryEnabled && this.isArchivable(session)) {
        this.archiveSession(project, session);
      }
      session.name = defaultSessionName(project);
      session.userRenamed = false;
      this.emit('cli-session-cleared', { sessionId });
    }

    session.cliSessionId = cliSessionId;
    // PA-25: the archive gate for this tab must not pay a sync IPC at close,
    // so availability is probed now, when the id is bound.
    void this.prefetchTranscriptFlag(session, project);
    // Mirror the discovered id onto the active history entry (spawned before
    // the id existed) so the history row is resumable/live-linked immediately.
    if (this.preferences.sessionHistoryEnabled && syncCreateEntryCliId(project, sessionId, cliSessionId)) {
      this.emit('history-changed', project.id);
    }
    this.persist();
    this.emitSessionChanged({ sessionId, kind: 'metadata' });
  }

  hasSession(sessionId: string): boolean {
    return this.findSessionById(sessionId) !== undefined;
  }

  private findSessionById(sessionId: string): SessionRecord | undefined {
    return this.findSessionWithProject(sessionId)?.session;
  }

  updateSessionCost(sessionId: string, cost: CostInfo): void {
    const session = this.findSessionById(sessionId);
    if (!session) return;
    session.cost = { ...cost };
    this.scheduleCostFlush();
  }

  updateSessionContext(sessionId: string, context: ContextWindowInfo): void {
    const session = this.findSessionById(sessionId);
    if (!session) return;
    session.contextWindow = { ...context };
    this.scheduleCostFlush();
  }

  updateSessionBrowserTabUrl(sessionId: string, url: string): void {
    const session = this.findSessionById(sessionId);
    if (!session || session.browserTabUrl === url) return;
    session.browserTabUrl = url;
    this.persist();
  }

  setSessionBrowserIsolated(sessionId: string, isolated: boolean): void {
    const session = this.findSessionById(sessionId);
    if (!session) return;
    if ((session.browserIsolated ?? false) === isolated) return;
    session.browserIsolated = isolated || undefined;
    this.persist();
  }

  renameSession(projectId: string, sessionId: string, name: string, userRenamed?: boolean): void {
    const project = this.state.projects.find((p) => p.id === projectId);
    if (!project) return;
    const session = project.sessions.find((s) => s.id === sessionId);
    if (!session) return;
    if (session.type === 'kanban') return;
    session.name = name.slice(0, MAX_SESSION_NAME_LENGTH);
    if (userRenamed) session.userRenamed = true;
    // Keep history in sync. A live tab updates its own row (created at
    // spawn); rows closed earlier with the same cliSessionId are immutable
    // history. Restored tabs (no active row) keep the legacy shared-row sync,
    // on the NEWEST closed row of that conversation (OPEN-37: rows written
    // before resume re-used its row can still repeat one cliSessionId).
    if (session.cliSessionId && project.sessionHistory) {
      const historyEntry = findCreateEntry(project, session.id)
        ?? [...project.sessionHistory].reverse().find((a) => a.cliSessionId === session.cliSessionId && a.state !== 'active');
      if (historyEntry) {
        historyEntry.name = session.name;
        this.emit('history-changed', project.id);
      }
    }
    this.persist();
    this.emitSessionChanged({ sessionId, kind: 'metadata' });
  }

  notifyBoardChanged(): void {
    this.persist();
    this.emit('board-changed');
  }

  toggleSplit(): void {
    this.toggleSwarm();
  }

  toggleSwarm(): void {
    const project = this.activeProject;
    if (!project) return;
    toggleSwarmMode(project);
    this.persist();
    this.emit('layout-changed');
  }

  cycleSession(direction: 1 | -1): void {
    const project = this.activeProject;
    if (!project) return;
    const next = cycleSessionId(project, direction);
    if (!next) return;
    project.activeSessionId = next;
    this.pushNav(next);
    this.persist();
    this.emitSessionChanged({ sessionId: next, kind: 'activate' });
  }

  gotoSession(index: number): void {
    const project = this.activeProject;
    if (!project) return;
    const next = sessionIdAtIndex(project, index);
    if (!next) return;
    project.activeSessionId = next;
    this.pushNav(next);
    this.persist();
    this.emitSessionChanged({ sessionId: next, kind: 'activate' });
  }

  removeAllSessions(projectId: string): void {
    this.batchRemoveSessions(projectId, 'all');
  }

  removeSessionsFromRight(projectId: string, sessionId: string): void {
    this.batchRemoveSessions(projectId, 'right', sessionId);
  }

  removeSessionsFromLeft(projectId: string, sessionId: string): void {
    this.batchRemoveSessions(projectId, 'left', sessionId);
  }

  removeOtherSessions(projectId: string, sessionId: string): void {
    this.batchRemoveSessions(projectId, 'others', sessionId);
  }

  private batchRemoveSessions(projectId: string, mode: 'all' | 'right' | 'left' | 'others', anchorSessionId?: string): void {
    const project = this.state.projects.find((p) => p.id === projectId);
    if (!project) return;
    const ids = collectRemovalIds(project, mode, anchorSessionId);
    if (ids.length === 0) return;
    // S3-06: every per-session close defers its consumer renders (same
    // contract removeProject uses); the single trailing `session-changed`
    // kick below is the batch's one render — closing N tabs costs N cheap
    // per-session teardowns + 1 render, not N rebuilds.
    for (const id of ids) this.removeSession(projectId, id, { deferRender: true });
    this.emitSessionChanged({ sessionId: ids[ids.length - 1], kind: 'remove' });
  }

  addInsightSnapshot(projectId: string, snapshot: InitialContextSnapshot): void {
    const project = this.state.projects.find((p) => p.id === projectId);
    if (!project) return;
    addInsightSnapshotPure(project, snapshot);
    this.persist();
    this.emit('insights-changed', projectId);
  }

  dismissInsight(projectId: string, insightId: string): void {
    const project = this.state.projects.find((p) => p.id === projectId);
    if (!project) return;
    dismissInsightPure(project, insightId);
    this.persist();
    this.emit('insights-changed', projectId);
  }

  isInsightDismissed(projectId: string, insightId: string): boolean {
    return isInsightDismissedPure(this.state.projects.find((p) => p.id === projectId), insightId);
  }

  reorderProject(fromIndex: number, toIndex: number): void {
    if (fromIndex === toIndex) return;
    if (fromIndex < 0 || fromIndex >= this.state.projects.length) return;
    if (toIndex < 0 || toIndex >= this.state.projects.length) return;
    this.releaseFolderAnchor(this.state.projects[fromIndex].id);
    const [project] = this.state.projects.splice(fromIndex, 1);
    this.state.projects.splice(toIndex, 0, project);
    this.persist();
    this.emit('project-changed');
  }

  reorderSession(projectId: string, sessionId: string, toIndex: number): void {
    const project = this.state.projects.find((p) => p.id === projectId);
    if (!project) return;
    if (!reorderSessionInProject(project, sessionId, toIndex)) return;
    this.persist();
    this.emitSessionChanged({ sessionId, kind: 'reorder' });
  }

  /** Center-zone tab drop: group the dragged tab (or its whole group) with the target. */
  groupSessions(projectId: string, draggedSessionId: string, targetSessionId: string): void {
    const project = this.state.projects.find((p) => p.id === projectId);
    if (!project) return;
    if (!groupTabsInProject(project, draggedSessionId, targetSessionId)) return;
    this.persist();
    this.emitSessionChanged({ sessionId: draggedSessionId, kind: 'reorder' });
  }

  renameTabGroup(projectId: string, groupId: string, name: string): void {
    const project = this.state.projects.find((p) => p.id === projectId);
    if (!project) return;
    if (!renameTabGroupInProject(project, groupId, name.slice(0, MAX_SESSION_NAME_LENGTH))) return;
    this.persist();
    this.emitSessionChanged({ kind: 'metadata' });
  }

  ungroupTabGroup(projectId: string, groupId: string): void {
    const project = this.state.projects.find((p) => p.id === projectId);
    if (!project) return;
    if (!ungroupInProject(project, groupId)) return;
    this.persist();
    this.emitSessionChanged({ kind: 'metadata' });
  }
}

export { createDefaultBoard };

/** @internal Test-only: reset all module state */
export function _resetForTesting(): void {
  (appState as any)['state'] = { version: 1, projects: [], activeProjectId: null, preferences: { ...defaultPreferences } };
  // Tests simulate post-load mutators: the premature-persist guard in
  // persist() would drop every write these tests assert on. The guard's own
  // behavior is covered explicitly (state.test.ts 'premature-persist guard').
  (appState as any)['loadedFlag'] = true;
  appState.loadFailed = false;
  (appState as any)['warnedPrematurePersist'] = false;
  (appState as any)['listeners'] = new Map();
  (appState as any)['nav'] = new NavHistory();
  if ((appState as any)['costFlushTimer'] !== null) {
    clearTimeout((appState as any)['costFlushTimer']);
    (appState as any)['costFlushTimer'] = null;
  }
  if ((appState as any)['persistTimer'] !== null) {
    clearTimeout((appState as any)['persistTimer']);
    (appState as any)['persistTimer'] = null;
  }
  // The engine owns the write path: drop its armed timers and latches so a
  // frame scheduled in a previous case cannot write into this one.
  (appState as any)['persistEngine'].resetForTesting();
  (appState as any)['transcriptFlags'] = new Map();
  // startTeamChat's ordinal scan (C4T-01) reads the whole index: a previous
  // case's entries must not leak into this one.
  (appState as any)['sessionIndex'] = new Map();
}

export const appState = new AppState();
