import { folderedProjectIds, topLevelBlocks } from '../project-order.js';
import { appState, MAX_PROJECT_NAME_LENGTH, ProjectRecord } from '../state.js';
import type { ProjectFolder } from '../../shared/types.js';
import { showModal, setModalError, closeModal, showConfirmDialog, FieldDef, registerModalCleanup } from './modal.js';
import { showPreferencesModal } from './preferences-modal.js';
import { hasUnreadInProject, onChange as onUnreadChange } from '../session-unread.js';
import { onChange as onActivityChange, STATUS_GLYPH } from '../session-activity.js';
import { getProjectStatus, projectInitial } from '../project-status.js';
import { init as initDiscussionsBadge, getNewCount as getDiscussionsNewCount, markSeen as markDiscussionsSeen, onChange as onDiscussionsChange, DISCUSSIONS_URL } from '../discussions-badge.js';
import { openExternal } from '../open-external.js';
import { basename, lastSeparatorIndex } from '../../shared/platform.js';
import { deriveProjectName } from '../../shared/project-name.js';
import { detectGitCheckoutUrl } from '../../shared/git-url.js';
import { joinChildPath } from '../path-join.js';
import { esc } from '../dom-utils.js';
import { projectProfileBadge, providerProfileOptions } from '../profile-utils.js';
import { renderFileTree, clearProjectState as clearFileTreeState, closeFileTree, FILE_MANAGER } from './file-tree.js';
import {
  renderSessionHistory,
  closeSessionHistory,
  clearProjectState as clearSessionHistoryState,
} from './session-history.js';
import { attachHoverCard } from './hover-card.js';
import { mountGitPanel, closeGitPanel } from './git-panel.js';
import { gitChangeCount, onChange as onGitStatusChange } from '../git-status.js';
import { ICON_KANBAN, ICON_TEAM, ICON_SESSIONS, ICON_FILES, ICON_GIT } from '../icons.js';
import { getLocale, onLocaleChange, t } from '../i18n.js';
import { promptProjectSettings } from './project-settings.js';
import { hideTabContextMenu, setActiveContextMenu, positionMenu } from './tab-bar/menu.js';
import { rlog } from '../log.js';
import { createProjectSearch, projectMatchesQuery, type ProjectSearchInstance } from './sidebar-search.js';

type ProjectPanel = 'history' | 'files' | 'git' | null;
const projectPanelOpen = new Map<string, ProjectPanel>();
// The project the sidebar last rendered as active; a switch must release the
// outgoing project's panel resources (file-tree dir watches, history panel).
let lastActiveProjectId: string | null = null;

// Project list search (§31). The field lives outside #project-list so render()
// never destroys it; filtering hides rows instead of re-rendering them. The
// query is module state only — never persisted.
let projectSearch: ProjectSearchInstance | null = null;
let searchHighlightId: string | null = null;

const projectListEl = document.getElementById('project-list')!;
let renamingProjectId: string | null = null;
let renamingFolderId: string | null = null;
const btnAddProject = document.getElementById('btn-add-project')!;
const btnPreferences = document.getElementById('btn-preferences')!;
const sidebarEl = document.getElementById('sidebar')!;
const resizeHandle = document.getElementById('sidebar-resize-handle')!;

const sidebarDiscussionsEl = document.getElementById('sidebar-discussions')!;
const btnToggleSidebar = document.getElementById('btn-toggle-sidebar')!;

const SIDEBAR_MIN = 150;
const SIDEBAR_MAX = 500;

const ICON_DISCUSSIONS = '<svg viewBox="0 -960 960 960" width="14" height="14" fill="currentColor"><path d="m240-240-92 92q-19 19-43.5 8.5T80-177v-623q0-33 23.5-56.5T160-880h640q33 0 56.5 23.5T880-800v480q0 33-23.5 56.5T800-240H240Zm-34-80h594v-480H160v525l46-45Zm-46 0v-480 480Zm120-80h240q17 0 28.5-11.5T560-440q0-17-11.5-28.5T520-480H280q-17 0-28.5 11.5T240-440q0 17 11.5 28.5T280-400Zm0-120h400q17 0 28.5-11.5T720-560q0-17-11.5-28.5T680-600H280q-17 0-28.5 11.5T240-560q0 17 11.5 28.5T280-520Zm0-120h400q17 0 28.5-11.5T720-680q0-17-11.5-28.5T680-720H280q-17 0-28.5 11.5T240-680q0 17 11.5 28.5T280-640Z"/></svg>';

export function toggleSidebar(): void {
  appState.toggleSidebar();
}

function applySidebarCollapsed(): void {
  const collapsed = appState.sidebarCollapsed;
  sidebarEl.classList.toggle('collapsed', collapsed);
  resizeHandle.style.display = collapsed ? 'none' : '';
  // The collapsed rail shows only the active row; a live filter could hide it.
  if (collapsed && projectSearch?.isActive()) {
    projectSearch.clear();
    applyProjectFilter();
  }
}

export function initSidebar(): void {
  btnAddProject.addEventListener('click', promptNewProject);
  btnPreferences.addEventListener('click', () => showPreferencesModal());
  btnToggleSidebar.addEventListener('click', toggleSidebar);

  projectSearch?.destroy();
  projectSearch = createProjectSearch({
    onQueryChange: () => { searchHighlightId = null; applyProjectFilter(); },
    onMove: moveSearchHighlight,
    onSubmit: () => { if (projectSearch?.isActive() && searchHighlightId) selectFromSearch(searchHighlightId); },
  });
  projectListEl.parentElement?.insertBefore(projectSearch.element, projectListEl);
  onLocaleChange(() => {
    projectSearch?.relabel();
    applyProjectFilter(); // re-translates the empty-state line
  });

  renderDiscussions();
  applyDiscussionsVisibility();
  sidebarDiscussionsEl.addEventListener('click', () => {
    markDiscussionsSeen();
    void openExternal(DISCUSSIONS_URL);
  });
  initDiscussionsBadge();
  onDiscussionsChange(renderDiscussions);
  // Bootstrap renders run before initI18n() applies the persisted locale, so
  // the card must re-translate when the locale changes, not only on badge moves.
  onLocaleChange(renderDiscussions);

  initResizeHandle();
  appState.on('state-loaded', () => {
    if (appState.sidebarWidth) {
      sidebarEl.style.width = `${appState.sidebarWidth}px`;
    }
    applySidebarCollapsed();
    // initSidebar() runs before appState.load(), so the discussions link was
    // shown from default preferences; re-apply visibility once the persisted
    // sidebarViews preference is actually available.
    applyDiscussionsVisibility();
    render();
  });
  appState.on('sidebar-toggled', applySidebarCollapsed);
  // A just-added project must be visible, so a live filter is dropped.
  appState.on('project-added', () => {
    projectSearch?.clear();
    render();
  });
  appState.on('project-removed', (id) => {
    if (typeof id === 'string') {
      projectPanelOpen.delete(id);
      clearFileTreeState(id);
      clearSessionHistoryState(id);
    }
    render();
  });
  appState.on('project-changed', render);
  // Folder-only mutations (group, move in/out, reorder, rename) repaint the
  // sidebar through this event alone - `project-changed` would repaint every
  // layout subscriber for a sidebar-only edit.
  appState.on('folders-changed', render);
  // S3-05: an add/close moves one row's count pill + status dot. The old
  // full render() rebuilt the active project's panel — wiping an open Files
  // tree and evicting every cached directory listing (renderFileTree →
  // refreshFolderCache). Structural events (project-*) keep the full render
  // above.
  appState.on('session-added', onSessionRowsChanged);
  appState.on('session-removed', onSessionRowsChanged);
  // C2R-12: layout mode reaches nothing in the project list, and this render
  // is far from free — it rebuilds the active panel, wiping the Files tree and
  // re-reading the root. split-layout owns `layout-changed`.
  // The badge tracks the project's *current* coding tool, which moves whenever
  // the active tab changes. `session-changed` deliberately does not re-render
  // the sidebar (it fires constantly), so patch the one node instead.
  appState.on('session-changed', syncProfileBadge);
  // CI-06: the same event is the batch closes' trailing render kick; flush the
  // row refreshes the deferred `session-removed` events skipped.
  appState.on('session-changed', flushDeferredRows);

  // PA-11: an unread transition only flips the project name's accent class;
  // rebuilding the list would throw away the rename input, scroll, and panel
  // state. Full render only when the rows no longer mirror the model.
  onUnreadChange(() => {
    const rows = Array.from(projectListEl.querySelectorAll<HTMLElement>('.project-item[data-project-id]'));
    if (rows.length !== appState.projects.length) { render(); return; }
    for (const row of rows) {
      const name = row.querySelector<HTMLElement>('.project-name');
      if (!name) { render(); return; }
      name.classList.toggle('unread', hasUnreadInProject(row.dataset.projectId!));
    }
  });
  // Keep the active project's Git tab badge in sync. Surgical when the button is
  // already present; a full render only when repo-ness first becomes known (the
  // button needs to appear/disappear).
  onGitStatusChange((projectId) => {
    if (projectId !== appState.activeProjectId) return;
    const gitBtn = projectListEl.querySelector('.project-row.active .project-action-btn.git-toggle');
    const count = gitChangeCount(projectId);
    const gitEnabled = appState.sidebarView('gitPanel');
    if (!gitBtn) {
      if (count !== null && gitEnabled) render();
      return;
    }
    if (count === null || !gitEnabled) { render(); return; } // repo went away / disabled
    const badge = gitBtn.querySelector('.project-action-badge');
    if (badge) {
      badge.textContent = String(count);
      badge.classList.toggle('hidden', count === 0);
    }
  });
  // Status ticks are frequent — update just the affected row's dot rather than
  // rebuilding the whole list (mirrors the tab-bar's surgical update).
  // The ACTIVE project is patched too: excluding it left the card the operator is
  // looking at on a stale glyph while every other project's card updated, and no
  // other subscriber repaints it on an activity tick (this and the
  // active-sessions-panel's own onActivityChange subscriber are the only two).
  onActivityChange((sessionId) => {
    const project = appState.projects.find((p) => p.sessions.some((s) => s.id === sessionId));
    if (!project) return;
    const dot = projectListEl.querySelector(
      `.project-item[data-project-id="${project.id}"] .project-status`,
    );
    if (dot) {
      dot.className = `project-status ${getProjectStatus(project)}`;
      dot.textContent = STATUS_GLYPH[getProjectStatus(project)];
    }
  });
  appState.on('preferences-changed', () => {
    applyDiscussionsVisibility();
    render();
  });
  // Adding/removing a profile or changing a default flips the badge's
  // visibility/label on the active card.
  appState.on('profiles-changed', render);

  // SR2-f: the document click/Escape → hideTabContextMenu pair lives in
  // initTabBar() (tab-bar/index.ts), which the renderer always runs
  // alongside this one; the duplicate pair registered here double-fired.

  render();
}

interface RenderOpts {
  fileTreeEnabled: boolean;
  historyEnabled: boolean;
  gitEnabled: boolean;
}

/**
 * OPEN-150: the rename flags are cleared only by the open input's own
 * keydown/blur handlers, and removing a focused input from the DOM fires
 * neither. True means the flagged rename input is still on screen and
 * render() must keep waiting for it; false means the flag is stale (the
 * input was detached by some other path) and the caller may proceed -
 * render() then clears the flags and repaints. Exported for the test.
 */
export function renameEditLive(projectId: string | null, folderId: string | null): boolean {
  if (projectId !== null
    && projectListEl.querySelector(`.project-item[data-project-id="${projectId}"] .project-name input`)) return true;
  if (folderId !== null
    && projectListEl.querySelector(`.project-folder-row[data-folder-id="${folderId}"] .project-folder-name input`)) return true;
  return false;
}

function render(): void {
  // OPEN-150: a detached rename input (no blur fires on node removal) would
  // otherwise freeze render() forever behind its own guard.
  if (renameEditLive(renamingProjectId, renamingFolderId)) return;
  renamingProjectId = null;
  renamingFolderId = null;
  hideTabContextMenu();

  const activeId = appState.activeProjectId;
  if (lastActiveProjectId && lastActiveProjectId !== activeId) {
    // Panel state (projectPanelOpen) is kept, so the panel reopens on return;
    // only the live resources are released. Both close fns are idempotent.
    const prevPanel = projectPanelOpen.get(lastActiveProjectId) ?? null;
    if (prevPanel === 'files') closeFileTree(lastActiveProjectId);
    if (prevPanel === 'history') closeSessionHistory(lastActiveProjectId);
  }
  lastActiveProjectId = activeId;

  projectListEl.innerHTML = '';

  const opts: RenderOpts = {
    fileTreeEnabled: appState.sidebarView('fileTree'),
    historyEnabled: appState.sidebarView('sessionHistory') && appState.preferences.sessionHistoryEnabled,
    gitEnabled: appState.sidebarView('gitPanel'),
  };

  // Favorites first, then folders (each a header row followed by its member
  // rows), then the remaining top-level projects; every container keeps its
  // user-controlled (stored) order and the active project is marked in place.
  for (const row of projectRenderPlan(appState.projects, appState.projectFolders ?? [], appState.activeProjectId)) {
    if (row.kind === 'folder') {
      const group = document.createElement('div');
      group.className = `project-folder-group${row.folder.collapsed === true ? ' collapsed' : ''}`;
      group.dataset.folderId = row.folder.id;
      group.id = `project-folder-group-${row.folder.id}`;
      group.setAttribute('role', 'group');
      group.setAttribute('aria-labelledby', `project-folder-name-${row.folder.id}`);
      group.appendChild(buildFolderRow(row.folder, row.members.length, row.members.filter((m) => m.project.favorite === true).length));
      for (const { project, isActive } of row.members) {
        group.appendChild(buildProjectRow(project, isActive, opts));
      }
      projectListEl.appendChild(group);
    } else {
      projectListEl.appendChild(buildProjectRow(row.project, row.isActive, opts));
    }
  }
  applyProjectFilter();
}

/**
 * Apply the search query to the rendered rows (§31): non-matching rows are
 * hidden, never removed, so row-count checks and `data-project-id` patches keep
 * working and the active card's open panel is not rebuilt per keystroke. A
 * project matches on its own name or its folder's name. Drag reorder of both
 * projects and folder groups is off while filtering — a drop beside a visible
 * neighbour could land across hidden rows in the stored array. Also maintains
 * the keyboard highlight and the empty-result line. Idempotent; runs after
 * every render() and input.
 */
function applyProjectFilter(): void {
  const query = projectSearch?.getQuery() ?? '';
  const filtering = projectSearch?.isActive() ?? false;
  const names = new Map(appState.projects.map((p) => [p.id, p.name]));
  const folderByProject = new Map<string, string>();
  const matchingFolderIds = new Set<string>();
  if (filtering) {
    for (const folder of appState.projectFolders) {
      if (projectMatchesQuery(folder.name, query)) matchingFolderIds.add(folder.id);
      for (const id of folder.projectIds) folderByProject.set(id, folder.id);
    }
  }
  const visible: HTMLElement[] = [];

  for (const row of projectListEl.querySelectorAll<HTMLElement>('.project-row')) {
    const item = row.querySelector<HTMLElement>('.project-item[data-project-id]');
    if (!item) continue;
    const projectId = item.dataset.projectId!;
    const name = names.get(projectId);
    const inMatchingFolder = matchingFolderIds.has(folderByProject.get(projectId) ?? '');
    const match = !filtering || inMatchingFolder || (name !== undefined && projectMatchesQuery(name, query));
    row.classList.toggle('hidden', !match);
    item.draggable = !filtering;
    if (match) visible.push(item);
  }

  // Folder headers freeze too while filtering: a drop beside a visible folder
  // can land across hidden folder groups in the stored array.
  for (const row of projectListEl.querySelectorAll<HTMLElement>('.project-folder-row')) {
    row.draggable = !filtering;
  }

  // A folder group whose member rows are ALL hidden disappears with them -
  // header included (an empty folder is never rendered at all, so `anyVisible`
  // is trivially true while filtering is off).
  for (const group of projectListEl.querySelectorAll<HTMLElement>('.project-folder-group')) {
    const folder = appState.projectFolders.find((f) => f.id === group.dataset.folderId);
    const rows = Array.from(group.querySelectorAll<HTMLElement>('.project-row'));
    const visibleCount = rows.filter((row) => !row.classList.contains('hidden')).length;
    const anyVisible = visibleCount > 0;
    group.classList.toggle('hidden', !anyVisible);
    // A live search reveals matching members of a collapsed folder; clearing
    // the query puts the group back the way the user left it. The header
    // toggle mirrors this effective state, so its chevron glyph, title and
    // aria labels never describe a group the search is temporarily overriding.
    const effectiveCollapsed = folder?.collapsed === true && !(filtering && anyVisible);
    group.classList.toggle('collapsed', effectiveCollapsed);
    group.querySelector<HTMLElement>('.project-folder-row')?.classList.toggle('collapsed', effectiveCollapsed);
    const toggle = group.querySelector<HTMLElement>('.project-folder-toggle');
    if (toggle) {
      toggle.setAttribute('aria-expanded', String(!effectiveCollapsed));
      const toggleLabel = t(effectiveCollapsed ? 'sidebar.folder.expandAria' : 'sidebar.folder.collapseAria', { name: folder?.name ?? '' });
      toggle.title = toggleLabel;
      toggle.setAttribute('aria-label', toggleLabel);
      toggle.textContent = effectiveCollapsed ? '\u25B8' : '\u25BE';
    }
    // The favorite pill mirrors the visible favorites while filtering (and
    // hides when the filter shows none); with no query it counts every
    // favorited member.
    const fav = group.querySelector<HTMLElement>('.project-folder-favorite');
    if (fav) {
      const favorites = rows.filter((row) => row.querySelector('.project-favorite.on') !== null);
      const favShown = filtering
        ? favorites.filter((row) => !row.classList.contains('hidden')).length
        : favorites.length;
      fav.textContent = `\u2605 ${favShown}`;
      const favLabel = t('sidebar.folder.favoriteCountAria', { count: favShown });
      fav.setAttribute('aria-label', favLabel);
      fav.title = favLabel;
      fav.classList.toggle('hidden', favShown === 0);
    }
    // The count pill mirrors what is visible while filtering and returns to
    // the full member count when the query is cleared. Only written when the
    // value changes: applyProjectFilter runs on every keystroke and repaint,
    // and a redundant textContent write is a needless mutation.
    const count = group.querySelector<HTMLElement>('.project-folder-count');
    if (count) {
      const shown = filtering ? visibleCount : rows.length;
      const next = String(shown);
      if (count.textContent !== next) {
        count.textContent = next;
        count.setAttribute('aria-label', t('sidebar.folder.countAria', { count: shown }));
      }
    }
  }

  if (!filtering) {
    searchHighlightId = null;
  } else if (!visible.some((item) => item.dataset.projectId === searchHighlightId)) {
    searchHighlightId = visible[0]?.dataset.projectId ?? null;
  }
  // searchHighlightId is now null or a visible row, so one pass over every row
  // also clears a highlight a now-hidden row kept from an earlier pass.
  let highlighted: HTMLElement | null = null;
  for (const item of projectListEl.querySelectorAll<HTMLElement>('.project-item[data-project-id]')) {
    const on = item.dataset.projectId === searchHighlightId;
    item.classList.toggle('search-highlight', on);
    if (on) highlighted = item;
  }
  if (projectSearch) {
    if (highlighted) projectSearch.input.setAttribute('aria-activedescendant', highlighted.id);
    else projectSearch.input.removeAttribute('aria-activedescendant');
  }

  // The empty-state line lives AFTER #project-list (a role="list"), never
  // inside it, so a screen reader never counts it as a stray list child
  // (OPEN-75).
  const staleEmpty = projectListEl.nextElementSibling;
  if (staleEmpty?.classList.contains('project-search-empty')) staleEmpty.remove();
  if (filtering && visible.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'project-search-empty';
    empty.setAttribute('role', 'status');
    empty.textContent = t('sidebar.search.noResults', { query: query.trim() });
    projectListEl.insertAdjacentElement('afterend', empty);
  }
}

function moveSearchHighlight(delta: 1 | -1): void {
  if (!projectSearch?.isActive()) return;
  const visible = Array.from(
    projectListEl.querySelectorAll<HTMLElement>('.project-row:not(.hidden) > .project-item[data-project-id]'),
  );
  if (visible.length === 0) return;
  const current = visible.findIndex((item) => item.dataset.projectId === searchHighlightId);
  const next = Math.min(visible.length - 1, Math.max(0, current + delta));
  searchHighlightId = visible[next].dataset.projectId ?? null;
  applyProjectFilter();
  visible[next].scrollIntoView?.({ block: 'nearest' });
}

/**
 * Pick a project from the filtered list: clear the query first, so the single
 * render the activation triggers already shows every project with this one
 * active, then bring the row back into view in the restored full list.
 */
function selectFromSearch(projectId: string): void {
  if (!projectSearch) return;
  projectSearch.clear();
  projectSearch.input.blur();
  searchHighlightId = null;
  if (appState.activeProjectId !== projectId) appState.setActiveProject(projectId);
  else applyProjectFilter();
  projectListEl
    .querySelector<HTMLElement>(`.project-item[data-project-id="${projectId}"]`)
    ?.scrollIntoView?.({ block: 'nearest' });
}

/**
 * Render plan for the project list: favorited projects first, then every
 * project in its stored (user-reorderable) order. The sort is stable on the
 * favorite flag alone — the favorites group and the rest each keep their
 * exact stored order, and the active project is marked **in place** (never
 * pinned to the top), so selecting a project does not reorder the list and
 * drag-and-drop indices (which address the stored array) stay valid.
 */
export function projectRenderOrder(
  projects: ProjectRecord[],
  activeProjectId: string | null,
): Array<{ project: ProjectRecord; isActive: boolean }> {
  // Stable sort on one boolean (V8's Array#sort preserves relative order).
  return [...projects]
    .sort((a, b) => Number(b.favorite === true) - Number(a.favorite === true))
    .map((project) => ({ project, isActive: project.id === activeProjectId }));
}

/**
 * Full render plan for the sidebar project list: (1) top-level favorited
 * projects in stored order, (2) folders and top-level non-favorited projects
 * interleaved by `topLevelBlocks`. A folder is a header row followed by its
 * member rows in stored `projectIds` order (drag order inside a folder is
 * explicit, so favorites do not re-sort them). Empty and dangling folders
 * are skipped (state prunes them too; this is the render-side guarantee).
 * Pure: no DOM, no mutation of the inputs.
 */
export function projectRenderPlan(
  projects: ProjectRecord[],
  folders: ProjectFolder[],
  activeProjectId: string | null,
): Array<
  | { kind: 'project'; project: ProjectRecord; isActive: boolean }
  | { kind: 'folder'; folder: ProjectFolder; members: Array<{ project: ProjectRecord; isActive: boolean }> }
> {
  const byId = new Map(projects.map((p) => [p.id, p]));
  const foldered = folderedProjectIds(folders);
  const plan: Array<
    | { kind: 'project'; project: ProjectRecord; isActive: boolean }
    | { kind: 'folder'; folder: ProjectFolder; members: Array<{ project: ProjectRecord; isActive: boolean }> }
  > = [];
  for (const project of projects) {
    if (project.favorite === true && !foldered.has(project.id)) {
      plan.push({ kind: 'project', project, isActive: project.id === activeProjectId });
    }
  }
  for (const block of topLevelBlocks(projects, folders)) {
    if (block.kind === 'project') {
      plan.push({ kind: 'project', project: block.project, isActive: block.id === activeProjectId });
      continue;
    }
    const members = block.folder.projectIds
      .map((id) => byId.get(id))
      .filter((p): p is ProjectRecord => p !== undefined);
    if (members.length === 0) continue;
    plan.push({
      kind: 'folder',
      folder: block.folder,
      members: members.map((project) => ({ project, isActive: project.id === activeProjectId })),
    });
  }
  return plan;
}

/** The folder holding a project, if any. */
function folderOfProject(projectId: string): ProjectFolder | undefined {
  return (appState.projectFolders ?? []).find((f) => f.projectIds.includes(projectId));
}

/**
 * Effective collapse state for the folder as currently rendered. A live search
 * can temporarily reveal a stored-collapsed group; the group class is the
 * source of truth for what the user sees.
 */
function folderEffectiveCollapsed(folderId: string): boolean {
  const folder = appState.projectFolders.find((f) => f.id === folderId);
  if (!folder) return false;
  const group = projectListEl.querySelector<HTMLElement>(`.project-folder-group[data-folder-id="${folderId}"]`);
  return group?.classList.contains('collapsed') ?? folder.collapsed === true;
}

/**
 * Toggle a folder from any header surface. The render-time flag is not used
 * here: during a search reveal the header shows the effective state, so the
 * action must use the same state. Collapsing a search-revealed folder clears
 * the query first; otherwise the filter would immediately reveal it again and
 * the click would silently expand the stored folder instead.
 */
function toggleFolderCollapsed(folderId: string): void {
  const folder = appState.projectFolders.find((f) => f.id === folderId);
  if (!folder) return;
  const effectiveCollapsed = folderEffectiveCollapsed(folderId);
  const nextCollapsed = !effectiveCollapsed;
  if (!effectiveCollapsed && projectSearch?.isActive()) {
    projectSearch.clear();
    applyProjectFilter();
  }
  appState.setFolderCollapsed(folderId, nextCollapsed);
}

/**
 * Drop zone on a project row (plan 2.2 A): top 25% insert above, bottom 25%
 * insert below, middle 50% group (drop onto). A zero-height rect (jsdom, or a
 * display:none row) keeps the legacy bottom-half behavior: clientY >= midY.
 */
function dropZoneAt(el: HTMLElement, clientY: number): 'top' | 'bottom' | 'group' {
  const rect = el.getBoundingClientRect();
  if (rect.height <= 0) return 'bottom';
  const frac = (clientY - rect.top) / rect.height;
  if (frac < 0.25) return 'top';
  if (frac >= 0.75) return 'bottom';
  return 'group';
}

/** Which half of a row a dragged folder is over: it only goes before or after. */
function dropsOnUpperHalf(el: HTMLElement, clientY: number): boolean {
  const rect = el.getBoundingClientRect();
  return clientY < rect.top + rect.height / 2;
}

/**
 * Fill a project card's badge node: the coding tool as a dimmed prefix, then
 * the profile that tool runs under. Built from DOM nodes rather than an HTML
 * string so neither the initial paint nor the live repaint can inject.
 * Idempotent — a `data-badge` marker skips the write when nothing changed, so a
 * repaint triggered by an unrelated `session-changed` costs nothing.
 */
function renderProfileBadgeInto(
  node: HTMLElement,
  badge: { tool: string; profile: string } | undefined,
): void {
  const marker = badge ? `${badge.tool}\u0000${badge.profile}` : '';
  if (node.dataset.badge === marker) return;
  node.dataset.badge = marker;
  node.replaceChildren();
  if (!badge) return;
  const tool = document.createElement('span');
  tool.className = 'badge-tool';
  tool.textContent = badge.tool;
  node.appendChild(tool);
  node.appendChild(document.createTextNode(badge.profile));
}

/**
 * Repaint the active project's badge in place. The active tab decides the
 * project's coding tool, and `session-changed` deliberately does not re-render
 * the sidebar, so the node is patched directly instead of rebuilding the list.
 */
function syncProfileBadge(): void {
  const node = projectListEl.querySelector(
    '.project-row.active .project-profile-badge',
  ) as HTMLElement | null;
  if (!node) return;
  renderProfileBadgeInto(
    node,
    appState.activeProject ? projectProfileBadge(appState.activeProject) : undefined,
  );
}

// CI-06: batch closes (removeAllSessions / Close All) mark every per-session
// `session-removed` `deferRender` and end with one trailing `session-changed`
// kick. The projects the batch touched are remembered here and refreshed once
// by that kick; the old path ran the full render() once per removal.
const deferredRowProjects = new Set<string>();

/**
 * S3-05: surgical session-row patch. Only two nodes change when a session
 * is added or closed in a project that already has a row: the session-count
 * pill and (for inactive rows) the aggregate status dot — the same idiom as
 * the syncProfileBadge/onActivityChange patches. Anything the patch cannot
 * express (unknown project, missing row, open Sessions panel whose archive
 * list just gained a row) falls back to the full render.
 */
function onSessionRowsChanged(data?: unknown): void {
  const payload = data as { projectId?: string; deferRender?: boolean } | undefined;
  if (payload?.deferRender) {
    if (payload.projectId) deferredRowProjects.add(payload.projectId);
    return;
  }
  const project = appState.projects.find((p) => p.id === payload?.projectId);
  const row = project
    ? projectListEl.querySelector<HTMLElement>(`.project-item[data-project-id="${project.id}"]`)
    : null;
  if (!project || !row) { render(); return; }
  if (project.id === appState.activeProjectId && projectPanelOpen.get(project.id) === 'history') {
    render();
    return;
  }
  patchSessionRow(project, row);
}

/** The batch's trailing kick repaints every project the batch touched, once. */
function flushDeferredRows(data?: unknown): void {
  if ((data as { deferRender?: boolean } | undefined)?.deferRender) return;
  if (deferredRowProjects.size === 0) return;
  const ids = [...deferredRowProjects];
  deferredRowProjects.clear();
  for (const projectId of ids) onSessionRowsChanged({ projectId });
}

function patchSessionRow(project: ProjectRecord, row: HTMLElement): void {
  const count = project.sessions.length;
  let pill = row.querySelector<HTMLElement>('.project-session-count');
  if (count > 0) {
    if (!pill) {
      pill = document.createElement('span');
      pill.className = 'project-session-count';
      row.insertBefore(pill, row.querySelector('.project-delete'));
    }
    pill.textContent = String(count);
  } else if (pill) {
    pill.remove();
  }
  // The active row leads with the avatar (no dot); inactive rows carry the
  // aggregate dot — mirroring the onActivityChange patch's write shape.
  const dot = row.querySelector<HTMLElement>('.project-status');
  if (dot) {
    const status = getProjectStatus(project);
    dot.className = `project-status ${status}`;
    dot.textContent = STATUS_GLYPH[status];
  }
}

function buildProjectRow(project: ProjectRecord, isActive: boolean, opts: RenderOpts): HTMLElement {
  const { fileTreeEnabled, historyEnabled, gitEnabled } = opts;

  const wrapper = document.createElement('div');
  // The wrapper carries `.active` so CSS can style the whole row (header + tabs
  // + panel) as one card without a `:has()` selector.
  wrapper.className = `project-row${isActive ? ' active' : ''}`;

  const el = document.createElement('div');
  el.className = `project-item${isActive ? ' active' : ''}`;
  el.setAttribute('role', 'listitem');
  el.dataset.projectId = project.id;
  // Target of the search field's aria-activedescendant (§31).
  el.id = `project-item-${project.id}`;
  el.draggable = true;
  // Leading glyph: the active project shows an avatar initial; others show a
  // status dot reflecting their aggregate session activity.
  const lead = isActive
    ? `<div class="project-avatar" aria-hidden="true">${esc(projectInitial(project.name))}</div>`
    : `<span class="project-status ${getProjectStatus(project)}" aria-hidden="true">${STATUS_GLYPH[getProjectStatus(project)]}</span>`;
  const countPill = project.sessions.length
    ? `<span class="project-session-count">${project.sessions.length}</span>`
    : '';
  // Favorite toggle, immediately left of the count. Star glyph + fill swap
  // follow the session-bookmark idiom (sessions-widget); aria-pressed carries
  // the state for assistive tech since the glyph is decorative.
  const favLabel = t(project.favorite ? 'sidebar.removeFavoriteTooltip' : 'sidebar.addFavoriteTooltip');
  const favoriteBtn =
    `<button type="button" class="project-favorite${project.favorite ? ' on' : ''}"` +
    ` aria-pressed="${project.favorite ? 'true' : 'false'}"` +
    ` title="${esc(favLabel)}" aria-label="${esc(favLabel)}">${project.favorite ? '★' : '☆'}</button>`;
  // The badge node is rendered on every row, empty ones hidden by `:empty`, so
  // activating a project without a list rebuild still leaves a node to repaint.
  // Content is filled in below from DOM nodes, never interpolated here.
  const profileBadge =
    `<span class="project-profile-badge" title="${esc(t('sidebar.profileTooltip'))}"></span>`;
  // pi-lens-ignore: xss-innerhtml, no-inner-html
  el.innerHTML = `
    ${lead}
    <div class="project-main">
      <div class="project-name${hasUnreadInProject(project.id) ? ' unread' : ''}">${esc(project.name)}</div>
      <div class="project-path">${esc(project.path)}</div>
    </div>
    ${profileBadge}
    ${favoriteBtn}
    ${countPill}
    <span class="project-delete" title="${esc(t('sidebar.removeProjectTooltip'))}">&times;</span>
  `;
  if (isActive) {
    const badgeNode = el.querySelector('.project-profile-badge') as HTMLElement | null;
    if (badgeNode) renderProfileBadgeInto(badgeNode, projectProfileBadge(project));
  }

  el.addEventListener('click', (e) => {
    const target = e.target as HTMLElement;
    if (target.classList.contains('project-delete')) return;
    // A pick from the filtered list clears the search, the active row included.
    if (projectSearch?.isActive()) { selectFromSearch(project.id); return; }
    if (isActive) return;
    appState.setActiveProject(project.id);
  });

  el.querySelector('.project-delete')!.addEventListener('click', () => {
    confirmRemoveProject(project);
  });

  // stopPropagation like the neighbouring action buttons: favoriting a row
  // must not activate it (the full re-render from project-changed repaints
  // the star and the new list order).
  el.querySelector('.project-favorite')!.addEventListener('click', (e) => {
    e.stopPropagation();
    appState.toggleProjectFavorite(project.id);
  });

  el.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    showProjectContextMenu(e.clientX, e.clientY, project);
  });

  el.tabIndex = 0;
  el.addEventListener('keydown', (e) => {
    if (e.target !== el) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (projectSearch?.isActive()) selectFromSearch(project.id);
      else if (!isActive) appState.setActiveProject(project.id);
    } else if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      showProjectContextMenu(rect.left + 8, rect.bottom, project);
    }
  });

  // Reorder stays inside one favorite group (OPEN-15): the render order pins favorited
  // projects above the rest, so a plain top-level reorder from the other group has no
  // position the stored array could be reordered into — the drop would be a no-op or a
  // mutation with no visual result. The guard covers only edge drops between two
  // top-level rows; folder moves (in, out and middle-band grouping) may cross favorite
  // groups because the render plan gives them a real position (a member leaving its
  // folder renders in its own favorite section). DataTransfer payloads are not readable
  // during dragover, so the dragged row is taken from the .dragging element dragstart
  // marks.
  const crossesFavoriteGroup = (draggedId: string | undefined): boolean => {
    if (!draggedId) return false;
    const dragged = appState.projects.find((p) => p.id === draggedId);
    return dragged !== undefined && (dragged.favorite === true) !== (project.favorite === true);
  };

  // A folder can be dropped around the rows it is interleaved with: projects
  // outside any folder and outside the pinned favorites section.
  const acceptsFolderDrop = (): boolean => project.favorite !== true && !folderOfProject(project.id);

  el.addEventListener('dragstart', (e) => {
    if (renamingProjectId === project.id) {
      e.preventDefault();
      return;
    }
    e.dataTransfer!.effectAllowed = 'move';
    e.dataTransfer!.setData('text/plain', project.id);
    el.classList.add('dragging');
  });

  el.addEventListener('dragover', (e) => {
    if (el.classList.contains('dragging')) return;
    if (projectListEl.querySelector('.project-folder-row.dragging')) {
      if (!acceptsFolderDrop()) return;
      e.preventDefault();
      e.dataTransfer!.dropEffect = 'move';
      const upper = dropsOnUpperHalf(el, e.clientY);
      el.classList.toggle('drag-over-top', upper);
      el.classList.toggle('drag-over-bottom', !upper);
      return;
    }
    const zone = dropZoneAt(el, e.clientY);
    const draggedId = projectListEl.querySelector<HTMLElement>('.project-item.dragging')?.dataset.projectId;
    // OPEN-15 guard: only a plain top-level edge reorder across favorite
    // sections is refused (the render order would hide the drop point). A
    // folder member leaving its folder may land on any top-level row; once
    // top-level it renders in its own favorite section.
    if (zone !== 'group' && draggedId && !folderOfProject(draggedId) && !folderOfProject(project.id) && crossesFavoriteGroup(draggedId)) return;
    e.preventDefault();
    e.dataTransfer!.dropEffect = 'move';
    el.classList.remove('drag-over-top', 'drag-over-bottom', 'drag-over-group');
    if (zone === 'top') {
      el.classList.add('drag-over-top');
    } else if (zone === 'bottom') {
      el.classList.add('drag-over-bottom');
    } else {
      el.classList.add('drag-over-group');
    }
  });

  el.addEventListener('dragleave', () => {
    el.classList.remove('drag-over-top', 'drag-over-bottom', 'drag-over-group');
  });

  el.addEventListener('drop', (e) => {
    e.preventDefault();
    el.classList.remove('drag-over-top', 'drag-over-bottom', 'drag-over-group');
    const draggingFolderId = projectListEl.querySelector<HTMLElement>('.project-folder-row.dragging')?.dataset.folderId;
    if (draggingFolderId) {
      if (acceptsFolderDrop()) appState.moveFolder(draggingFolderId, project.id, !dropsOnUpperHalf(el, e.clientY));
      return;
    }
    const draggedId = e.dataTransfer!.getData('text/plain');
    if (!draggedId || draggedId === project.id) return;
    const zone = dropZoneAt(el, e.clientY);

    if (zone === 'group') {
      // Middle band: group the two projects. A brand-new folder opens its
      // rename input immediately; joining an existing folder does not.
      const existingIds = new Set((appState.projectFolders ?? []).map((f) => f.id));
      const id = appState.groupProjects(draggedId, project.id, t('sidebar.folder.defaultName'));
      if (id && !existingIds.has(id)) startFolderRename(id);
      return;
    }

    const targetFolder = folderOfProject(project.id);
    const draggedFolder = folderOfProject(draggedId);
    const after = zone === 'bottom';

    if (!targetFolder) {
      // Plain top-level reorder. A folder may sit between the two rows, so
      // the drop side matters even when the stored project order is unchanged.
      if (!draggedFolder && crossesFavoriteGroup(draggedId)) return;
      // A folder member dragged onto a top-level edge leaves the folder; it
      // renders in its own favorite section once top-level, so any top-level
      // target accepts it.
      appState.moveProjectToTopLevel(draggedId, project.id, after);
      return;
    }
    // The target lives in a folder.
    if (draggedFolder && draggedFolder.id === targetFolder.id) {
      const fromIndex = targetFolder.projectIds.indexOf(draggedId);
      if (fromIndex === -1) return;
      let toIndex = targetFolder.projectIds.indexOf(project.id);
      if (after) toIndex++;
      if (fromIndex < toIndex) toIndex--;
      appState.reorderProjectInFolder(targetFolder.id, fromIndex, toIndex);
      return;
    }
    // Top-level or another folder: file under the target's folder, then slide
    // it to the computed slot (moveProjectToFolder appends at the last index).
    let insertAt = targetFolder.projectIds.indexOf(project.id);
    if (after) insertAt++;
    appState.moveProjectToFolder(draggedId, targetFolder.id);
    const fromIndex = targetFolder.projectIds.length - 1;
    if (insertAt !== fromIndex) {
      appState.reorderProjectInFolder(targetFolder.id, fromIndex, Math.min(insertAt, fromIndex));
    }
  });

  el.addEventListener('dragend', () => {
    for (const node of Array.from(projectListEl.querySelectorAll(
      '.project-item.dragging, .project-item.drag-over-top, .project-item.drag-over-bottom, .project-item.drag-over-group, .project-folder-row.drag-over-group',
    ))) {
      node.classList.remove('dragging', 'drag-over-top', 'drag-over-bottom', 'drag-over-group');
    }
  });

  wrapper.appendChild(el);

  if (isActive) {
    // A 'git' panel only stays open while the git view is enabled in prefs.
    let openPanel = projectPanelOpen.get(project.id) ?? null;
    if (openPanel === 'git' && !gitEnabled) openPanel = null;
    const actions = buildProjectActions(project, openPanel, { fileTreeEnabled, historyEnabled, gitEnabled });
    wrapper.appendChild(actions);

    if (openPanel !== null) {
      const panelContainer = document.createElement('div');
      panelContainer.className = 'project-panel';
      if (openPanel === 'files') {
        panelContainer.classList.add('project-panel-files', 'project-file-tree');
        renderFileTree(project, panelContainer);
      } else if (openPanel === 'git') {
        panelContainer.classList.add('project-panel-git');
        mountGitPanel(project, panelContainer);
      } else {
        panelContainer.classList.add('project-panel-history');
        renderSessionHistory(project, panelContainer);
      }
      wrapper.appendChild(panelContainer);
    }
  }

  return wrapper;
}

/**
 * Folder header row: collapse toggle + glyph + name + favorite-count pill (when
 * it holds favorites) + member-count pill. The row is draggable to reorder
 * folder groups (drop on another header's top / bottom band) and is a drop
 * target for any dragged project; clicking it (or its toggle button) expands /
 * collapses the group. Keyboard: Enter/Space toggles, Menu/Shift+F10 opens the
 * context menu. The name node is filled from textContent, never innerHTML.
 */
function buildFolderRow(folder: ProjectFolder, memberCount: number, favoriteCount: number): HTMLElement {
  const initialCollapsed = folder.collapsed === true;
  const row = document.createElement('div');
  row.className = `project-folder-row${initialCollapsed ? ' collapsed' : ''}`;
  row.dataset.folderId = folder.id;
  row.title = t('sidebar.folder.rowTooltip');
  row.draggable = true;
  row.tabIndex = 0;

  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'project-folder-toggle';
  toggle.setAttribute('aria-expanded', String(!initialCollapsed));
  toggle.setAttribute('aria-controls', `project-folder-group-${folder.id}`);
  const toggleLabel = t(initialCollapsed ? 'sidebar.folder.expandAria' : 'sidebar.folder.collapseAria', { name: folder.name });
  toggle.title = toggleLabel;
  toggle.setAttribute('aria-label', toggleLabel);
  toggle.textContent = initialCollapsed ? '▸' : '▾';
  toggle.addEventListener('click', (e) => {
    e.stopPropagation();
    // A live rename input takes priority: a collapse toggle would repaint
    // the row and swallow the open input (same guard as dragstart).
    if (renamingFolderId === folder.id) return;
    toggleFolderCollapsed(folder.id);
  });
  row.appendChild(toggle);

  const glyph = document.createElement('span');
  glyph.className = 'project-folder-glyph';
  glyph.setAttribute('aria-hidden', 'true');
  // pi-lens-ignore: xss-innerhtml, no-inner-html
  glyph.innerHTML = ICON_FILES; // module constant SVG, never user data
  row.appendChild(glyph);
  const name = document.createElement('span');
  name.className = 'project-folder-name';
  name.id = `project-folder-name-${folder.id}`;
  name.textContent = folder.name;
  row.appendChild(name);
  if (favoriteCount > 0) {
    const fav = document.createElement('span');
    fav.className = 'project-folder-favorite';
    fav.textContent = `★ ${favoriteCount}`;
    fav.setAttribute('role', 'img');
    const favLabel = t('sidebar.folder.favoriteCountAria', { count: favoriteCount });
    fav.setAttribute('aria-label', favLabel);
    fav.title = favLabel;
    row.appendChild(fav);
  }
  const count = document.createElement('span');
  count.className = 'project-folder-count';
  count.textContent = String(memberCount);
  // role=img so assistive tech exposes the name instead of a bare number
  // (ARIA ignores aria-label on a generic span, and would double-announce).
  count.setAttribute('role', 'img');
  count.setAttribute('aria-label', t('sidebar.folder.countAria', { count: memberCount }));
  row.appendChild(count);

  row.addEventListener('click', (e) => {
    // The rename input lives inside the row; clicking it must not toggle.
    if ((e.target as HTMLElement).tagName === 'INPUT') return;
    if (renamingFolderId === folder.id) return;
    toggleFolderCollapsed(folder.id);
  });

  row.addEventListener('keydown', (e) => {
    if (e.target !== row) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      // While the rename input is live, the toggle keys belong to the input
      // flow, not to a collapse (same guard as dragstart).
      if (renamingFolderId === folder.id) return;
      toggleFolderCollapsed(folder.id);
    } else if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
      e.preventDefault();
      const rect = row.getBoundingClientRect();
      showFolderContextMenu(rect.left + 8, rect.bottom, folder.id);
    }
  });

  row.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    showFolderContextMenu(e.clientX, e.clientY, folder.id);
  });

  row.addEventListener('dragstart', (e) => {
    // Folder-group reorder is frozen while a live filter hides folder rows.
    if (projectSearch?.isActive() || renamingFolderId === folder.id) {
      e.preventDefault();
      return;
    }
    e.dataTransfer!.effectAllowed = 'move';
    e.dataTransfer!.setData('text/plain', folder.id);
    row.classList.add('dragging');
  });

  row.addEventListener('dragover', (e) => {
    const draggingFolderId = projectListEl.querySelector<HTMLElement>('.project-folder-row.dragging')?.dataset.folderId;
    if (draggingFolderId) {
      if (draggingFolderId === folder.id) return;
      e.preventDefault();
      e.dataTransfer!.dropEffect = 'move';
      const zone = dropZoneAt(row, e.clientY);
      row.classList.remove('drag-over-top', 'drag-over-bottom', 'drag-over-group');
      row.classList.add(zone === 'top' ? 'drag-over-top' : 'drag-over-bottom');
      return;
    }
    const draggedId = projectListEl.querySelector<HTMLElement>('.project-item.dragging')?.dataset.projectId;
    // A project already in this folder has nothing to gain: no highlight.
    if (!draggedId || folderOfProject(draggedId)?.id === folder.id) return;
    e.preventDefault();
    e.dataTransfer!.dropEffect = 'move';
    row.classList.add('drag-over-group');
  });

  row.addEventListener('dragleave', () => {
    row.classList.remove('drag-over-group', 'drag-over-top', 'drag-over-bottom');
  });

  row.addEventListener('drop', (e) => {
    e.preventDefault();
    row.classList.remove('drag-over-group', 'drag-over-top', 'drag-over-bottom');
    const draggingFolderId = projectListEl.querySelector<HTMLElement>('.project-folder-row.dragging')?.dataset.folderId;
    if (draggingFolderId) {
      if (draggingFolderId === folder.id) return;
      appState.moveFolder(draggingFolderId, folder.id, dropZoneAt(row, e.clientY) !== 'top');
      return;
    }
    const draggedId = e.dataTransfer!.getData('text/plain');
    if (!draggedId) return;
    appState.moveProjectToFolder(draggedId, folder.id);
    // A drop onto a collapsed header expands it once so the moved project
    // does not vanish; live lookup because moveProjectToFolder rebuilds the
    // folder records.
    const live = appState.projectFolders.find((f) => f.id === folder.id);
    if (live?.collapsed === true) appState.setFolderCollapsed(folder.id, false);
  });

  row.addEventListener('dragend', () => {
    for (const node of Array.from(projectListEl.querySelectorAll(
      '.dragging, .drag-over-top, .drag-over-bottom, .drag-over-group',
    ))) {
      node.classList.remove('dragging', 'drag-over-top', 'drag-over-bottom', 'drag-over-group');
    }
  });

  return row;
}

function buildProjectActions(
  project: ProjectRecord,
  openPanel: ProjectPanel,
  opts: { fileTreeEnabled: boolean; historyEnabled: boolean; gitEnabled: boolean },
): HTMLElement {
  const actions = document.createElement('div');
  actions.className = 'project-actions';

  // Only the panel toggles (Files, Sessions) reflect a selected state, derived
  // from openPanel below. The tab buttons (Kanban, Team) never mark themselves
  // selected from the open tab — opening a tab leaves them inert.
  const kanbanBtn = makeActionButton(t('sidebar.kanban'), ICON_KANBAN, false);
  kanbanBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    appState.openKanbanTab(project.id);
  });
  actions.appendChild(kanbanBtn);

  if (opts.historyEnabled) {
    const historyBtn = makeActionButton(t('sidebar.sessions'), ICON_SESSIONS, openPanel === 'history');
    historyBtn.classList.add('panel-toggle');
    historyBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      setProjectPanel(project.id, openPanel === 'history' ? null : 'history');
    });
    actions.appendChild(historyBtn);
  }

  const teamBtn = makeActionButton(t('sidebar.team'), ICON_TEAM, false);
  teamBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    appState.openTeamTab(project.id);
  });
  actions.appendChild(teamBtn);

  if (opts.fileTreeEnabled) {
    const filesBtn = makeActionButton(t('sidebar.files'), ICON_FILES, openPanel === 'files');
    filesBtn.classList.add('panel-toggle');
    filesBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      setProjectPanel(project.id, openPanel === 'files' ? null : 'files');
    });
    actions.appendChild(filesBtn);
  }

  // Git changes — only for git repos. The badge surfaces the change count so the
  // tab still gives passive awareness without expanding (mirrors the old panel).
  const gitCount = gitChangeCount(project.id);
  if (opts.gitEnabled && gitCount !== null) {
    const gitBtn = makeActionButton(t('sidebar.git'), ICON_GIT, openPanel === 'git');
    gitBtn.classList.add('panel-toggle', 'git-toggle');
    const badge = document.createElement('span');
    badge.className = `project-action-badge${gitCount === 0 ? ' hidden' : ''}`;
    badge.textContent = String(gitCount);
    gitBtn.appendChild(badge);
    gitBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      setProjectPanel(project.id, openPanel === 'git' ? null : 'git');
    });
    actions.appendChild(gitBtn);
  }

  return actions;
}

function makeActionButton(label: string, iconSvg: string, active: boolean, hint?: string): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = `project-action-btn${active ? ' active' : ''}`;
  // pi-lens-ignore: xss-innerhtml, no-inner-html
  btn.innerHTML = `<span class="action-icon" aria-hidden="true">${iconSvg}</span><span class="action-label">${esc(label)}</span>`;
  attachHoverCard(btn, hint ?? label);
  return btn;
}

function setProjectPanel(projectId: string, next: ProjectPanel): void {
  const current = projectPanelOpen.get(projectId) ?? null;
  if (current === 'files' && next !== 'files') closeFileTree(projectId);
  if (current === 'history' && next !== 'history') closeSessionHistory(projectId);
  if (current === 'git' && next !== 'git') closeGitPanel();
  if (next === null) {
    projectPanelOpen.delete(projectId);
  } else {
    projectPanelOpen.set(projectId, next);
  }
  render();
}

/** Toggle the Git changes panel on the active project (Cmd/Ctrl+Shift+G). */
export function toggleGitPanel(): void {
  const project = appState.activeProject;
  if (!project) return;
  if (!(appState.preferences.sidebarViews?.gitPanel ?? true)) return;
  if (gitChangeCount(project.id) === null) return; // not a git repo
  const current = projectPanelOpen.get(project.id) ?? null;
  setProjectPanel(project.id, current === 'git' ? null : 'git');
}

export function promptNewProject(): void {
  // A new project has no sessions yet, so its coding tool is the global
  // default — scope the profile picker to that tool.
  const profileOptions = providerProfileOptions(appState.preferences.defaultProvider ?? 'claude');

  // Live-read so a General-section change while the modal is open is honored
  // on confirm; the pre-fill/sync uses the folder as it was at open.
  const currentFolder = () => appState.preferences.defaultProjectsFolder?.trim() ?? '';
  const initialFolder = currentFolder();
  let pathManuallyEdited = false;
  let cloning = false;
  // The probe gate: fs:isDirectory is a consent-gated stat in main, so no
  // probe may start unless this modal is actually on screen. Armed right
  // after showModal renders, closed by the modal-cleanup funnel below.
  let modalOpen = false;
  const fields: FieldDef[] = [
    { label: t('sidebar.newProject.nameLabel'), id: 'project-name', placeholder: t('sidebar.newProject.namePlaceholder') },
    {
      label: t('sidebar.newProject.pathLabel'), id: 'project-path',
      placeholder: t('sidebar.newProject.urlPlaceholder'),
      defaultValue: initialFolder || undefined,
      buttonLabel: t('sidebar.newProject.browseButton'),
      onButtonClick: async (input) => {
        const dir = await window.finevibe.fs.browseDirectory();
        if (!dir) return;
        input.value = dir;
        pathManuallyEdited = true;
        autoFillName(dir);
        probeDirExists(dir);
      },
    },
  ];
  if (profileOptions.length > 0) {
    fields.push({
      label: t('sidebar.newProject.defaultProfileLabel'),
      id: 'profile',
      type: 'select',
      defaultValue: '',
      options: [
        { value: '', label: t('sidebar.defaultProfileOption') },
        ...profileOptions,
      ],
    });
  }
  // Project folders: offered only once at least one exists; "No folder" is
  // the default. No "New folder" entry - the name is editable after creation.
  const folders = appState.projectFolders ?? [];
  if (folders.length > 0) {
    fields.push({
      label: t('sidebar.newProject.folderLabel'),
      id: 'folder',
      type: 'select',
      defaultValue: '',
      options: [
        { value: '', label: t('sidebar.newProject.folderNone') },
        ...folders.map((f) => ({ value: f.id, label: f.name })),
      ],
    });
  }
  showModal(t('sidebar.newProject.title'), fields, async (values) => {
    // SR2-b: the modal's Enter keydown fires the confirm handler even with
    // the button disabled, so a re-trigger can land between ANY of this
    // handler's awaits (expandPath, browseDirectory, cloneRepo). The guard
    // arms synchronously at entry — the one point before any await — and
    // disarms in the handler's finally, covering the plain path too.
    if (cloning) return;
    cloning = true;
    try {
    const name = values['project-name']?.trim();
    const rawPath = values['project-path']?.trim();
    if (!rawPath) return;

    const checkout = detectGitCheckoutUrl(rawPath);
    if (!checkout) {
      if (!name) return;
      // Create means create. Main resolves the raw path (`~`, relative),
      // applies its own consent gate and makes the directory when it is
      // missing. Gating on `fs:isDirectory` here was the bug: outside the
      // allowlisted roots that stat is a confirm-gated call (P2-38), so a
      // cancelled dialog answered "Directory does not exist" for a folder
      // that exists — and the Create verb created nothing.
      const ensured = await window.finevibe.fs.ensureDirectory(rawPath);
      if (!modalOpen) return; // cancelled meanwhile
      if (!ensured.ok) {
        setModalError('project-path', t('sidebar.newProject.directoryNotCreated') + (ensured.error ? `: ${ensured.error}` : ''));
        return;
      }
      closeModal();
      // Main's resolved/canonical spelling, never the typed string: the
      // project record must carry the path main itself answers for.
      // The folder arg is only materialized when a folder was picked, so the
      // no-folder call keeps its historical 3-arg shape (sidebar-clone.test).
      const pickedFolder = values['folder'] || undefined;
      appState.addProject(name, ensured.path!, values['profile'] || undefined, ...(pickedFolder ? [pickedFolder] : []));
      return;
    }

    // "Checkout and create": target <folder>/<repo> — the default projects
    // folder, browsed for when unset (plan item 2's friendlier fallback; a
    // cancelled browse leaves the modal open with the URL in place).
    const projectName = name || checkout.repoName;
    let parent = currentFolder();
    if (!parent) {
      const picked = await window.finevibe.fs.browseDirectory();
      if (!picked || !modalOpen) return;
      parent = picked;
    }
    const targetPath = await window.finevibe.fs.expandPath(joinChildPath(parent, checkout.repoName));
    if (!modalOpen) return;

    // Clone is the slow step: the confirm button carries the progress state
    // while it runs (the busy guard armed at entry swallows re-triggers).
    const confirmBtn = document.getElementById('modal-confirm') as HTMLButtonElement | null;
    let res: { ok: boolean; error?: string } | undefined;
    try {
      if (confirmBtn) {
        confirmBtn.textContent = t('sidebar.newProject.cloning');
        confirmBtn.disabled = true;
      }
      res = await window.finevibe.fs.cloneRepo(checkout.url, targetPath);
    } finally {
      // Closed meanwhile: the button belongs to the next dialog by now.
      if (confirmBtn && modalOpen) {
        confirmBtn.disabled = false;
        updateConfirmLabel();
      }
    }
    // Cancelled during the clone: no project, and no dialog of ours to close.
    // The checked-out folder stays; deleting it is not ours to decide.
    if (!modalOpen) return;
    if (!res?.ok) {
      setModalError('project-path', t('sidebar.newProject.cloneFailed') + (res?.error ? `: ${res.error}` : ''));
      return;
    }
      closeModal();
      const pickedFolder = values['folder'] || undefined;
      appState.addProject(projectName, targetPath, values['profile'] || undefined, ...(pickedFolder ? [pickedFolder] : []));
    } finally {
      cloning = false;
    }
  });

  modalOpen = true;

  // The confirm label is a three-state machine owned by updateConfirmLabel:
  // a git URL owns the path field → "Checkout and create"; the field points
  // at an existing directory → "Select"; else showModal's fixed label.
  const confirmBtnEl = document.getElementById('modal-confirm');
  const baseConfirmLabel = confirmBtnEl?.textContent ?? '';
  let isCheckoutLabel = false;
  let dirExists = false;
  const updateConfirmLabel = () => {
    if (!confirmBtnEl) return;
    if (isCheckoutLabel) {
      confirmBtnEl.textContent = t('sidebar.newProject.checkoutAndCreate');
    } else if (dirExists) {
      confirmBtnEl.textContent = t('sidebar.newProject.selectButton');
    } else {
      confirmBtnEl.textContent = baseConfirmLabel;
    }
  };

  // The directory probe runs at open for the prefill only, then on blur,
  // Browse, autocomplete selection and the name→path rewrite — never on the
  // keystroke path (S4-04 precedent: a probe behind a consent-style gate
  // must not fire per keystroke on an arbitrary typed path).
  // Generation counter as in the suggest burst: a stale reply must never
  // paint over the state the current value already earned.
  let dirProbeSeq = 0;
  const probeDirExists = async (value: string) => {
    if (!modalOpen) return;
    const seq = ++dirProbeSeq;
    const apply = (exists: boolean) => {
      if (seq !== dirProbeSeq) return;
      dirExists = exists;
      updateConfirmLabel();
    };
    const trimmed = value.trim();
    if (!trimmed || detectGitCheckoutUrl(trimmed)) {
      apply(false);
      return;
    }
    const probeChain = async (value: string): Promise<boolean> => {
      const expanded = await window.finevibe.fs.expandPath(value);
      return window.finevibe.fs.isDirectory(expanded);
    };
    try {
      apply(await probeChain(trimmed));
    } catch {
      apply(false);
    }
  };
  // Mirror of the suggest-debounce teardown: a probe in flight when the modal
  // closes must not paint the label of an already-closed modal, and the gate
  // closes with it — Esc/Cancel/Create all funnel through here.
  registerModalCleanup(() => {
    modalOpen = false;
    (confirmBtnEl as HTMLButtonElement | null)?.removeAttribute('disabled'); // set while cloning
    dirProbeSeq++;
  });

  // The prefill is the one value this modal can answer for without a
  // dialog: the default projects folder is an allowlisted root in main, so
  // probing it can never raise the native confirm. It is what makes the
  // label right for a folder the user never tabbed through.
  probeDirExists(initialFolder);

  const nameInput = document.getElementById('modal-project-name') as HTMLInputElement | null;
  let nameManuallyEdited = false;
  nameInput?.addEventListener('input', () => {
    nameManuallyEdited = true;
    syncPathFromName();
  });

  const autoFillName = (path: string) => {
    if (nameInput && !nameManuallyEdited && !detectGitCheckoutUrl(path)) {
      nameInput.value = deriveProjectName(path);
    }
  };

  // Name → path sync under the default folder (plan item 1): the same
  // manual-edit guard style, applied to both fields — a hand-typed path is
  // left alone, and a URL owns the field (its target is computed on confirm).
  const syncPathFromName = () => {
    const pathEl = document.getElementById('modal-project-path') as HTMLInputElement | null;
    if (!initialFolder || !pathEl || pathManuallyEdited) return;
    if (detectGitCheckoutUrl(pathEl.value)) return;
    pathEl.value = joinChildPath(initialFolder, nameInput?.value.trim() ?? '');
    // The field was rewritten programmatically, so probe the new value: it
    // is `<default projects folder>/<name>`, a child of an allowlisted
    // root, so the probe is dialog-free too. The generation guard inside
    // drops any reply a probe for the old value has in flight.
    probeDirExists(pathEl.value);
  };

  // Attach path autocomplete to the rendered input
  const pathInput = document.getElementById('modal-project-path') as HTMLInputElement | null;
  if (pathInput) {
    const fieldRow = pathInput.parentElement!;
    fieldRow.style.position = 'relative';
    fieldRow.style.flexWrap = 'wrap';

    const dropdown = document.createElement('div');
    dropdown.className = 'path-autocomplete-dropdown';
    fieldRow.appendChild(dropdown);

    let activeIndex = -1;

    const hideDropdown = () => {
      dropdown.innerHTML = '';
      dropdown.classList.remove('visible');
      activeIndex = -1;
    };

    const showSuggestions = (dirs: string[], dirPart: string) => {
      dropdown.innerHTML = '';
      activeIndex = -1;
      if (dirs.length === 0) { hideDropdown(); return; }
      for (const dir of dirs) {
        const item = document.createElement('div');
        item.className = 'path-autocomplete-item';
        item.textContent = dirPart + basename(dir);
        item.addEventListener('mousedown', (e) => {
          e.preventDefault();
          pathInput.value = item.textContent!;
          hideDropdown();
          autoFillName(pathInput.value);
          probeDirExists(pathInput.value);
        });
        dropdown.appendChild(item);
      }
      dropdown.classList.add('visible');
    };

    // SR2-c: one fs.listDirs burst per ~100ms of typing, and a generation
    // counter so a slow reply for an old prefix can never overwrite the
    // suggestions (or the dropdown) the current prefix already earned.
    let suggestSeq = 0;
    let suggestTimer: ReturnType<typeof setTimeout> | null = null;
    pathInput.addEventListener('input', () => {
      pathManuallyEdited = true;
      const value = pathInput.value;
      const checkout = detectGitCheckoutUrl(value);
      isCheckoutLabel = Boolean(checkout);
      updateConfirmLabel();
      if (checkout) {
        // The URL owns the field: name from the repo, and no path
        // autocomplete — a URL's dirPart is not a filesystem path to enumerate.
        if (nameInput && !nameManuallyEdited) nameInput.value = checkout.repoName;
        suggestSeq++;
        if (suggestTimer !== null) { clearTimeout(suggestTimer); suggestTimer = null; }
        hideDropdown();
        return;
      }
      // Keystroke rewrite: same invalidation as the programmatic one. The
      // keystroke path itself never probes — the label stays plain until the
      // next blur/Browse/autocomplete probe earns Select again.
      dirExists = false;
      dirProbeSeq++;
      updateConfirmLabel();
      autoFillName(value);
      const lastSlash = lastSeparatorIndex(value);
      if (lastSlash === -1) {
        suggestSeq++;
        if (suggestTimer !== null) { clearTimeout(suggestTimer); suggestTimer = null; }
        hideDropdown();
        return;
      }

      const dirPart = value.substring(0, lastSlash + 1);
      const namePart = value.substring(lastSlash + 1).toLowerCase();
      const seq = ++suggestSeq;
      if (suggestTimer !== null) clearTimeout(suggestTimer);
      suggestTimer = setTimeout(() => {
        suggestTimer = null;
        const listed = window.finevibe.fs.listDirs(dirPart, namePart || undefined);
        listed
          .then((dirs) => { if (seq === suggestSeq) showSuggestions(dirs, dirPart); })
          .catch(() => {});
      }, 100);
    });

    // C2R-11: the 100 ms debounce outlives the modal otherwise, and one stale
    // fs.listDirs reply paints a dropdown on a detached field.
    // registerModalCleanup runs on every close funnel (Esc, Cancel, Create).
    registerModalCleanup(() => {
      suggestSeq++;
      if (suggestTimer !== null) { clearTimeout(suggestTimer); suggestTimer = null; }
    });

    pathInput.addEventListener('keydown', (e) => {
      const items = dropdown.querySelectorAll<HTMLElement>('.path-autocomplete-item');
      if (!items.length) return;

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        items[activeIndex]?.classList.remove('active');
        activeIndex = Math.min(activeIndex + 1, items.length - 1);
        items[activeIndex].classList.add('active');
        items[activeIndex].scrollIntoView({ block: 'nearest' });
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        items[activeIndex]?.classList.remove('active');
        activeIndex = Math.max(activeIndex - 1, 0);
        items[activeIndex].classList.add('active');
        items[activeIndex].scrollIntoView({ block: 'nearest' });
      } else if ((e.key === 'Enter' || e.key === 'Tab') && activeIndex >= 0) {
        e.preventDefault();
        e.stopPropagation();
        pathInput.value = items[activeIndex].textContent!;
        hideDropdown();
        autoFillName(pathInput.value);
        probeDirExists(pathInput.value);
      } else if (e.key === 'Escape') {
        hideDropdown();
      }
    });

    // OPEN-146: the blur grace timer must not fire hideDropdown against a
    // modal that already closed (Esc/Cancel races focus loss); same close
    // funnel as the C2R-11 suggest-timer teardown above.
    let blurHideTimer: ReturnType<typeof setTimeout> | null = null;
    registerModalCleanup(() => {
      if (blurHideTimer !== null) { clearTimeout(blurHideTimer); blurHideTimer = null; }
    });

    pathInput.addEventListener('blur', (e) => {
      if (blurHideTimer !== null) clearTimeout(blurHideTimer);
      blurHideTimer = setTimeout(() => { blurHideTimer = null; hideDropdown(); }, 100);
      autoFillName(pathInput.value);
      // Probe only on a real focus move. A null relatedTarget is the overlay
      // being hidden (Esc/Cancel dismissal) or plain focus loss, and a move
      // into the modal footer is Cancel/Confirm — Cancel must never probe, and
      // the confirm handler re-checks the directory on its own.
      const to = e.relatedTarget as HTMLElement | null;
      if (!to || to.closest('#modal-actions')) return;
      probeDirExists(pathInput.value);
    });
  }
}

function initResizeHandle(): void {
  let dragging = false;

  // OPEN-147: one teardown path, shared by the outside-release stopgap and
  // the normal mouseup.
  const endResize = (): void => {
    dragging = false;
    resizeHandle.classList.remove('active');
    document.body.classList.remove('sidebar-resizing');
    document.body.style.userSelect = '';
    document.body.style.cursor = '';
    appState.setSidebarWidth(parseInt(sidebarEl.style.width, 10));
  };

  // C2R-01 cross-reference: this document mousemove/mouseup pair is the old
  // idiom the pointer-capture pattern (setPointerCapture + pointermove /
  // pointerup/pointercancel on the handle) replaced in session-inspector
  // and the terminal panel; the `!e.buttons` check below is the stopgap for
  // the outside-release case pointer capture would make impossible. Migrate
  // when this handle is next touched.
  resizeHandle.addEventListener('mousedown', (e) => {
    e.preventDefault();
    dragging = true;
    resizeHandle.classList.add('active');
    document.body.classList.add('sidebar-resizing');
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';
  });

  document.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    // If the mouse was released outside the window, mouseup never fired — detect via buttons and tear down.
    if (!e.buttons) {
      endResize();
      return;
    }
    const width = Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, e.clientX));
    sidebarEl.style.width = `${width}px`;
  });

  document.addEventListener('mouseup', () => {
    if (!dragging) return;
    endResize();
  });
}

function applyDiscussionsVisibility(): void {
  const visible = appState.sidebarView('discussions');
  sidebarDiscussionsEl.classList.toggle('hidden', !visible);
}

function confirmRemoveProject(project: ProjectRecord): void {
  const historyCount = project.sessionHistory?.length ?? 0;
  const taskCount = project.board?.tasks?.length ?? 0;

  const parts: string[] = [];
  if (historyCount > 0) {
    const noun = historyCount === 1
      ? t('sidebar.removeConfirm.sessionsHistoryNounSingular')
      : t('sidebar.removeConfirm.sessionsHistoryNounPlural');
    parts.push(t('sidebar.removeConfirm.sessionsHistory', { count: historyCount, noun }));
  }
  if (taskCount > 0) {
    const noun = taskCount === 1
      ? t('sidebar.removeConfirm.kanbanTasksNounSingular')
      : t('sidebar.removeConfirm.kanbanTasksNounPlural');
    parts.push(t('sidebar.removeConfirm.kanbanTasks', { count: taskCount, noun }));
  }

  const message = parts.length > 0
    ? t('sidebar.removeConfirm.withDataMessage', { name: project.name, parts: parts.join(' and ') })
    : t('sidebar.removeConfirm.emptyMessage', { name: project.name });
  showConfirmDialog(t('sidebar.removeConfirm.title'), message, {
    confirmLabel: t('sidebar.removeConfirm.confirmLabel'),
    onConfirm: () => appState.removeProject(project.id),
  });
}

function startProjectRename(project: ProjectRecord): void {
  const el = projectListEl.querySelector(
    `.project-item[data-project-id="${project.id}"]`,
  ) as HTMLElement | null;
  const nameEl = el?.querySelector('.project-name') as HTMLElement | null;
  if (!nameEl || nameEl.querySelector('input')) return;

  const input = document.createElement('input');
  input.maxLength = MAX_PROJECT_NAME_LENGTH;
  input.value = project.name;
  nameEl.textContent = '';
  nameEl.appendChild(input);
  input.focus();
  input.select();
  renamingProjectId = project.id;

  let committed = false;
  const finish = (newName: string | null) => {
    if (committed) return;
    committed = true;
    input.remove();
    renamingProjectId = null;
    if (newName && newName !== project.name) {
      appState.renameProject(project.id, newName);
    } else {
      render();
    }
  };

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      finish(input.value.trim());
    } else if (e.key === 'Escape') {
      e.preventDefault();
      finish(null);
    }
  });

  input.addEventListener('blur', () => finish(input.value.trim()));
  input.addEventListener('click', (e) => e.stopPropagation());
}

/**
 * Inline folder rename, mirroring startProjectRename: Enter commits the
 * trimmed name, Escape cancels, blur commits like the project input. The
 * `renamingFolderId` guard keeps render() (and every folders-changed repaint)
 * from destroying the open input.
 */
function startFolderRename(folderId: string): void {
  const folder = (appState.projectFolders ?? []).find((f) => f.id === folderId);
  const row = projectListEl.querySelector(
    `.project-folder-row[data-folder-id="${folderId}"]`,
  );
  const nameEl = row?.querySelector('.project-folder-name') as HTMLElement | null;
  if (!folder || !nameEl || nameEl.querySelector('input')) return;

  const input = document.createElement('input');
  input.className = 'project-folder-rename-input';
  input.maxLength = MAX_PROJECT_NAME_LENGTH;
  input.value = folder.name;
  input.setAttribute('aria-label', t('sidebar.folder.renameAria'));
  nameEl.textContent = '';
  nameEl.appendChild(input);
  input.focus();
  input.select();
  renamingFolderId = folderId;

  let committed = false;
  const finish = (newName: string | null) => {
    if (committed) return;
    committed = true;
    input.remove();
    renamingFolderId = null;
    if (newName && newName !== folder.name) {
      appState.renameFolder(folderId, newName);
    } else {
      render();
    }
  };

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      finish(input.value.trim());
    } else if (e.key === 'Escape') {
      e.preventDefault();
      finish(null);
    }
  });

  input.addEventListener('blur', () => finish(input.value.trim()));
  input.addEventListener('click', (e) => e.stopPropagation());
}

/** Context-menu item: focusable, so Enter/Space activates it like a click. */
function makeMenuItem(label: string, onClick: (() => void) | null): HTMLElement {
  const item = document.createElement('div');
  item.className = `tab-context-menu-item${onClick ? '' : ' disabled'}`;
  item.textContent = label;
  item.tabIndex = onClick ? 0 : -1;
  if (!onClick) item.setAttribute('aria-disabled', 'true');
  if (onClick) {
    const activate = (e: Event) => {
      e.stopPropagation();
      hideTabContextMenu();
      onClick();
    };
    item.addEventListener('click', activate);
    item.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        activate(e);
      }
    });
  }
  return item;
}

/**
 * Keyboard entry for an open context menu: focus the first enabled item so a
 * menu opened by Shift+F10/ContextMenu receives Enter/Space itself instead of
 * the underlying row's handler, and ArrowUp/ArrowDown move focus among the
 * enabled items, wrapping at either end. Disabled items are never focused.
 */
function enableMenuKeyboardNav(menu: HTMLElement): void {
  const enabledItems = (): HTMLElement[] =>
    [...menu.querySelectorAll<HTMLElement>('.tab-context-menu-item:not(.disabled)')];
  enabledItems()[0]?.focus();
  menu.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    const items = enabledItems();
    if (items.length === 0) return;
    e.preventDefault();
    const current = items.indexOf(document.activeElement as HTMLElement);
    const delta = e.key === 'ArrowDown' ? 1 : -1;
    const next = current === -1
      ? (e.key === 'ArrowDown' ? 0 : items.length - 1)
      : (current + delta + items.length) % items.length;
    items[next].focus();
  });
}

/** Ungroup asks first (unlike a project removal, the folder is only a
 * grouping), naming the member count and any favorites that move to the top. */
function confirmUngroupFolder(folderId: string): void {
  const folder = appState.projectFolders.find((f) => f.id === folderId);
  if (!folder) return;
  const liveIds = new Set(appState.projects.map((p) => p.id));
  const memberIds = folder.projectIds.filter((id) => liveIds.has(id));
  const favoriteCount = memberIds.filter((id) => appState.projects.find((p) => p.id === id)?.favorite === true).length;
  const message = favoriteCount > 0
    ? t('sidebar.folder.ungroupConfirmMessageWithFavorites', { name: folder.name, count: memberIds.length, favorites: favoriteCount })
    : t('sidebar.folder.ungroupConfirmMessage', { name: folder.name, count: memberIds.length });
  showConfirmDialog(t('sidebar.folder.ungroupConfirmTitle'), message, {
    confirmLabel: t('contextMenu.folder.ungroup'),
    onConfirm: () => appState.ungroupFolder(folderId),
  });
}

function showFolderContextMenu(x: number, y: number, folderId: string): void {
  hideTabContextMenu();
  const blocks = topLevelBlocks(appState.projects, appState.projectFolders);
  const index = blocks.findIndex((b) => b.kind === 'folder' && b.id === folderId);
  if (index === -1) return;
  const collapsed = folderEffectiveCollapsed(folderId);

  const menu = document.createElement('div');
  menu.className = 'tab-context-menu';
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;

  const collapseItem = makeMenuItem(
    t(collapsed ? 'contextMenu.folder.expand' : 'contextMenu.folder.collapse'),
    () => toggleFolderCollapsed(folderId),
  );
  const renameItem = makeMenuItem(t('contextMenu.folder.rename'), () => startFolderRename(folderId));
  const moveUpItem = makeMenuItem(
    t('contextMenu.folder.moveUp'),
    index > 0 ? () => appState.moveFolder(folderId, blocks[index - 1].id, false) : null,
  );
  const moveDownItem = makeMenuItem(
    t('contextMenu.folder.moveDown'),
    index < blocks.length - 1 ? () => appState.moveFolder(folderId, blocks[index + 1].id, true) : null,
  );
  const ungroupItem = makeMenuItem(t('contextMenu.folder.ungroup'), () => confirmUngroupFolder(folderId));

  const separator = document.createElement('div');
  separator.className = 'tab-context-menu-separator';

  // No delete item: Ungroup dissolves the folder; an emptied folder is pruned
  // by state automatically.
  menu.appendChild(collapseItem);
  menu.appendChild(renameItem);
  menu.appendChild(separator);
  menu.appendChild(moveUpItem);
  menu.appendChild(moveDownItem);
  menu.appendChild(ungroupItem);
  document.body.appendChild(menu);
  setActiveContextMenu(menu);
  positionMenu(menu);
  enableMenuKeyboardNav(menu);
}

function showProjectContextMenu(x: number, y: number, project: ProjectRecord): void {
  hideTabContextMenu();

  const menu = document.createElement('div');
  menu.className = 'tab-context-menu';
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;

  const hasSessions = project.sessions.length > 0;
  const renameItem = makeMenuItem(t('contextMenu.project.rename'), () => startProjectRename(project));
  const favoriteItem = makeMenuItem(
    t(project.favorite ? 'contextMenu.project.removeFavorite' : 'contextMenu.project.addFavorite'),
    () => appState.toggleProjectFavorite(project.id),
  );
  const closeAllItem = makeMenuItem(
    t('contextMenu.project.closeAllSessions'),
    hasSessions ? () => appState.removeAllSessions(project.id) : null,
  );
  const openInFolderItem = makeMenuItem(t('contextMenu.project.openInFileManager', { fileManager: FILE_MANAGER }), () => {
    void window.finevibe.fs.showInFolder(project.path)
      .then((result) => {
        if (!result.ok) rlog('warn', `Failed to open ${project.path} in ${FILE_MANAGER}: ${result.error ?? 'unknown error'}`);
      })
      .catch((err) => rlog('warn', `Failed to open ${project.path} in ${FILE_MANAGER}:`, err));
  });
  const copyPathItem = makeMenuItem(t('contextMenu.project.copyPath'), () => {
    navigator.clipboard.writeText(project.path).catch((err) => rlog('warn', 'clipboard write failed', err));
  });
  // Only offered for a project that currently sits in a folder: moves it back
  // to the top-level list (append) in one action.
  const removeFromFolderItem = folderOfProject(project.id)
    ? makeMenuItem(t('contextMenu.project.removeFromFolder'), () => appState.moveProjectToTopLevel(project.id, null))
    : null;

  const separator = document.createElement('div');
  separator.className = 'tab-context-menu-separator';

  // Provider defaults can be changed even when no profiles have been created.
  const settingsItem = makeMenuItem(t('contextMenu.project.settings'), () => promptProjectSettings(project));
  const removeItem = makeMenuItem(t('contextMenu.project.removeProject'), () => confirmRemoveProject(project));

  menu.appendChild(renameItem);
  menu.appendChild(favoriteItem);
  menu.appendChild(closeAllItem);
  menu.appendChild(openInFolderItem);
  menu.appendChild(copyPathItem);
  if (removeFromFolderItem) menu.appendChild(removeFromFolderItem);
  menu.appendChild(settingsItem);
  menu.appendChild(separator);
  menu.appendChild(removeItem);
  document.body.appendChild(menu);
  setActiveContextMenu(menu);
  positionMenu(menu);
  enableMenuKeyboardNav(menu);
}

let lastDiscussionsCount = -1;
let lastDiscussionsLocale = '';

function renderDiscussions(): void {
  const count = getDiscussionsNewCount();
  const locale = getLocale();
  if (count === lastDiscussionsCount && locale === lastDiscussionsLocale) return;
  lastDiscussionsCount = count;
  lastDiscussionsLocale = locale;
  // Two unread indicators: dot is shown only when sidebar is collapsed (icon visible),
  // inline badge is shown only when expanded (text visible). CSS picks one per mode.
  const dot = count > 0 ? '<span class="discussions-icon-dot"></span>' : '';
  const inlineBadge = count > 0 ? ` <span class="discussions-badge">${count}</span>` : '';
  sidebarDiscussionsEl.title = t('sidebar.discussions.tooltip');
  // pi-lens-ignore: xss-innerhtml, no-inner-html
  sidebarDiscussionsEl.innerHTML =
    `<span class="action-icon" aria-hidden="true">${ICON_DISCUSSIONS}${dot}</span>` +
    `<div class="discussions-text">` +
      `<div class="discussions-title">${esc(t('sidebar.discussions.title'))}${inlineBadge}</div>` +
      `<div class="discussions-desc">${esc(t('sidebar.discussions.description'))}</div>` +
    `</div>`;
}

