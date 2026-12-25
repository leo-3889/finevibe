import { appState } from '../../state.js';
import { getBoard, addTag, removeTag, updateTagColor, getTagCount, setLeadGate, TAG_COLORS } from '../../board-state.js';
import { createColumnElement } from './board-column.js';
import { showTaskModal } from './board-task-modal.js';
import { initBoardDnd, isDragActive, addDragEndCallback } from './board-dnd.js';
import { showConfirmModal } from '../modal.js';
import { showContextMenu } from './board-context-menu.js';
import { showBoardHelpDialog } from './board-help-dialog.js';
import { t } from '../../i18n.js';
import { instances as kanbanInstances, getKanbanProjectIdForElement } from '../kanban/instance.js';
import type { TagDefinition, BoardData } from '../../../shared/types.js';
import { getStatus } from '../../session-activity.js';
import {
  setSearchQuery, getSearchQuery, toggleTagFilter, isTagFilterActive,
  hasActiveFilters, getFilteredTasks, onFilterChange, getActiveTagFilters,
} from '../../board-filter.js';
import { onChange as onStatusChange } from '../../session-activity.js';
import { onChange as onCostChange } from '../../session-cost.js';
import { onChange as onContextChange } from '../../session-context.js';
import { patchCardMetrics, patchCardStatus } from './board-card.js';
import { rlog } from '../../log.js';

// C5G-07: one board view per visible kanban pane, keyed by the pane element.
// The singleton this replaces was re-parented by renderBoard() into the ACTIVE
// pane, so any board-changed event moved the tree out of the other visible
// pane. Each pane owns its root and its own change key, so a mutation
// refreshes every visible pane (C3R-04 fixed teardown ownership, not dual
// visibility).
interface BoardViewInstance {
  root: HTMLElement;
  projectId: string;
  // Cheap change key for this instance's last full column rebuild: task ids +
  // column + order + assignee + tags, column titles, tag row, and the active
  // filter — everything a rebuild can show. board-changed fires on any board
  // mutation, including ones that change nothing visible, so an unchanged key
  // skips the innerHTML wipe and the full card rebuild.
  lastKey: string;
}

const viewInstances = new Map<HTMLElement, BoardViewInstance>();

// Search query and tag filters stay module-global on purpose (board-filter.ts):
// filter state is shared, so one search box / tag filter set drives every
// visible pane.
let pendingRender = false;
let offDragEnd: (() => void) | null = null;
// OPEN-209: initBoard's subscriptions are teardown-bound, not one-shot. A second
// initBoard() (app re-init, or a test harness re-initializing after
// _resetForTesting cleared the listener registry) must not stack duplicate
// handlers on the same channels — unsubscribe the previous generation first.
let boardTeardowns: Array<() => void> = [];

function isKanbanActive(): boolean {
  const project = appState.activeProject;
  if (!project) return false;
  const active = project.sessions.find((s) => s.id === project.activeSessionId);
  return active?.type === 'kanban';
}

export function initBoard(): void {
  for (const off of boardTeardowns) off();
  boardTeardowns = [];
  boardTeardowns.push(appState.on('board-changed', () => {
    if (isKanbanActive()) renderBoard();
  }));
  boardTeardowns.push(appState.on('project-changed', () => {
    if (isKanbanActive()) renderBoard();
  }));
  if (offDragEnd) offDragEnd();
  offDragEnd = addDragEndCallback(() => {
    if (pendingRender) renderBoard();
  });
  boardTeardowns.push(onFilterChange(() => {
    if (isKanbanActive()) renderBoard();
  }));
  boardTeardowns.push(onStatusChange((sessionId, status) => {
    // C5G-07: a session card lives in exactly one pane's root (session ids are
    // global), so patch the first root that has it.
    for (const { root } of viewInstances.values()) {
      if (patchCardStatus(root, sessionId, status)) return;
    }
  }));
  const refreshMetrics = (sessionId: string): void => {
    for (const { root } of viewInstances.values()) {
      if (patchCardMetrics(root, sessionId)) return;
    }
  };
  boardTeardowns.push(onCostChange(refreshMetrics));
  boardTeardowns.push(onContextChange(refreshMetrics));

  let lastMetricsPref = appState.preferences.boardCardMetrics ?? true;
  boardTeardowns.push(appState.on('preferences-changed', () => {
    const cur = appState.preferences.boardCardMetrics ?? true;
    if (cur === lastMetricsPref) return;
    lastMetricsPref = cur;
    if (isKanbanActive()) renderBoard();
  }));
}

function createBoardView(): HTMLElement {
  const el = document.createElement('div');
  el.className = 'board-view';

  const header = document.createElement('div');
  header.className = 'board-header';

  const titleGroup = document.createElement('div');
  titleGroup.className = 'board-title-group';

  const title = document.createElement('span');
  title.className = 'board-title';
  title.textContent = t('board.title');

  const helpBtn = document.createElement('button');
  helpBtn.className = 'board-help-btn';
  helpBtn.title = t('board.helpTooltip');
  helpBtn.setAttribute('aria-label', t('board.helpAriaLabel'));
  helpBtn.textContent = '?';
  helpBtn.addEventListener('click', () => showBoardHelpDialog());

  titleGroup.appendChild(title);
  titleGroup.appendChild(helpBtn);

  // Board settings (I4): the board has no settings surface of its own, so the
  // one per-board switch rides a header gear next to the help `?`, opened as a
  // context menu (the board's existing menu idiom, board-context-menu.ts).
  const settingsBtn = document.createElement('button');
  settingsBtn.className = 'board-help-btn board-settings-btn';
  settingsBtn.title = t('board.settingsTooltip');
  settingsBtn.setAttribute('aria-label', t('board.settingsAriaLabel'));
  settingsBtn.textContent = '\u2699';
  settingsBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    // OPEN-208: the gear belongs to ONE pane's board. Resolve that pane's
    // project from the DOM (the root is appended directly to the pane) instead
    // of letting the menu mutate whichever project happens to be active.
    const pane = settingsBtn.closest('.board-view')?.parentElement ?? null;
    const projectId = pane ? getKanbanProjectIdForElement(pane) ?? undefined : undefined;
    showBoardSettingsMenu(e.clientX, e.clientY, projectId);
  });

  titleGroup.appendChild(settingsBtn);

  const actions = document.createElement('div');
  actions.className = 'board-header-actions';

  // Search box (rounded, with magnifier icon)
  const searchWrap = document.createElement('div');
  searchWrap.className = 'board-search';

  const searchIcon = document.createElement('span');
  searchIcon.className = 'board-search-icon';
  // Row 31 review: built with createElementNS — no innerHTML, no parser, no
  // string-to-DOM sink at all. Same geometry as the svgIcon() literal.
  {
    const NS = 'http://www.w3.org/2000/svg';
    const glyph = document.createElementNS(NS, 'svg');
    glyph.setAttribute('viewBox', '0 0 14 14');
    glyph.setAttribute('width', '14');
    glyph.setAttribute('height', '14');
    glyph.setAttribute('fill', 'none');
    glyph.setAttribute('stroke', 'currentColor');
    glyph.setAttribute('stroke-width', '1.5');
    glyph.setAttribute('stroke-linecap', 'round');
    glyph.setAttribute('stroke-linejoin', 'round');
    const circle = document.createElementNS(NS, 'circle');
    circle.setAttribute('cx', '6');
    circle.setAttribute('cy', '6');
    circle.setAttribute('r', '4.25');
    const bar = document.createElementNS(NS, 'line');
    bar.setAttribute('x1', '9.25');
    bar.setAttribute('y1', '9.25');
    bar.setAttribute('x2', '12.5');
    bar.setAttribute('y2', '12.5');
    glyph.append(circle, bar);
    searchIcon.append(glyph);
  }

  const searchInput = document.createElement('input');
  searchInput.className = 'board-search-input';
  searchInput.placeholder = t('board.searchPlaceholder');
  searchInput.value = getSearchQuery();

  let searchDebounce: ReturnType<typeof setTimeout>;
  searchInput.addEventListener('input', () => {
    clearTimeout(searchDebounce);
    searchDebounce = setTimeout(() => setSearchQuery(searchInput.value), 150);
  });

  searchWrap.appendChild(searchIcon);
  searchWrap.appendChild(searchInput);

  const addBtn = document.createElement('button');
  addBtn.className = 'btn-primary';
  // Built with createElementNS — no innerHTML sink (row 31 idiom).
  {
    const NS = 'http://www.w3.org/2000/svg';
    const glyph = document.createElementNS(NS, 'svg');
    glyph.setAttribute('viewBox', '0 0 14 14');
    glyph.setAttribute('width', '14');
    glyph.setAttribute('height', '14');
    glyph.setAttribute('fill', 'none');
    glyph.setAttribute('stroke', 'currentColor');
    glyph.setAttribute('stroke-width', '1.5');
    glyph.setAttribute('stroke-linecap', 'round');
    glyph.setAttribute('stroke-linejoin', 'round');
    const vertical = document.createElementNS(NS, 'line');
    vertical.setAttribute('x1', '7');
    vertical.setAttribute('y1', '2.5');
    vertical.setAttribute('x2', '7');
    vertical.setAttribute('y2', '11.5');
    const horizontal = document.createElementNS(NS, 'line');
    horizontal.setAttribute('x1', '2.5');
    horizontal.setAttribute('y1', '7');
    horizontal.setAttribute('x2', '11.5');
    horizontal.setAttribute('y2', '7');
    glyph.append(vertical, horizontal);
    const label = document.createElement('span');
    label.textContent = t('board.newTaskButton');
    addBtn.append(glyph, label);
  }
  addBtn.addEventListener('click', () => {
    // OPEN-208: same pane-resolution as the settings gear — this button lives
    // in ONE pane's header, so the create modal must write THAT project's board.
    const pane = addBtn.closest('.board-view')?.parentElement ?? null;
    const projectId = pane ? getKanbanProjectIdForElement(pane) ?? undefined : undefined;
    showTaskModal('create', undefined, undefined, undefined, projectId);
  });

  actions.appendChild(searchWrap);
  actions.appendChild(addBtn);

  header.appendChild(titleGroup);
  header.appendChild(actions);

  const tagRow = document.createElement('div');
  tagRow.className = 'board-tag-row';

  const columnsContainer = document.createElement('div');
  columnsContainer.className = 'board-columns';

  el.appendChild(header);
  el.appendChild(tagRow);
  el.appendChild(columnsContainer);

  return el;
}

export function renderBoard(target?: HTMLElement): void {
  if (target) {
    renderPaneBoard(target);
    return;
  }
  // Mutation path (dnd commit, inline rename, card/column/modal/context-menu
  // writes, board-changed): every pane that has a board refreshes, plus the
  // active pane so an untargeted first render still lands. The singleton used
  // to move the tree into the active pane and blank the other visible one.
  const panes = new Set<HTMLElement>(viewInstances.keys());
  const active = activeKanbanContainer();
  if (active) panes.add(active);
  for (const pane of panes) renderPaneBoard(pane);
}

function renderPaneBoard(pane: HTMLElement): void {
  // A drag in flight, or an inline column rename open in ANY pane: rebuilding
  // the trees wipes the gesture / the renamer. Flush at drag end.
  if (isDragActive() || hasInlineRename()) {
    pendingRender = true;
    return;
  }
  pendingRender = false;

  const projectId = getKanbanProjectIdForElement(pane);
  if (!projectId) {
    rlog('warn', '[kanban] renderBoard called for a pane with no kanban instance');
    return;
  }
  const board = getBoard(projectId);
  if (!board) {
    rlog('warn', `[kanban] renderBoard called with no board for project ${projectId}`);
    return;
  }

  let instance = viewInstances.get(pane);
  if (!instance) {
    const root = createBoardView();
    pane.appendChild(root);
    instance = { root, projectId, lastKey: '' };
    viewInstances.set(pane, instance);
  }
  instance.projectId = projectId;
  instance.root.style.display = '';

  const key = boardChangeKey(board);
  if (key === instance.lastKey) return;
  instance.lastKey = key;

  const columnsContainer = instance.root.querySelector('.board-columns')!;
  columnsContainer.innerHTML = '';

  const tagRow = instance.root.querySelector('.board-tag-row') as HTMLElement;
  if (tagRow) renderTagRow(tagRow, board, projectId);

  const sortedColumns = [...board.columns].sort((a, b) => a.order - b.order);
  const tasks = board.tasks;

  for (const column of sortedColumns) {
    const allColumnTasks = tasks
      .filter(t => t.columnId === column.id)
      .sort((a, b) => a.order - b.order);
    const filteredTasks = getFilteredTasks(allColumnTasks);
    const colEl = createColumnElement(column, filteredTasks, allColumnTasks.length, projectId);
    columnsContainer.appendChild(colEl);
  }

  initBoardDnd();
}

function hasInlineRename(): boolean {
  for (const { root } of viewInstances.values()) {
    if (root.querySelector('.column-title-input')) return true;
  }
  return false;
}

// FNV-1a, 32 bit. Cheap full-text digest for the change key: prompt/notes
// are unbounded (a task prompt is a whole instruction), so slicing them
// would re-introduce the staleness the key exists to prevent (S4-02).
function textHash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

// Row 7 (P2-65 residual): coarse per-task status bucket. A session going
// live WITHOUT an id change (▶ on a task already in Active) kept the
// id-based key equal, so the card never rebuilt — and the status dot's DOM
// does not exist on a never-live card, so the targeted status patch cannot
// create it. The bucket flips only on stopped↔live↔done transitions (a few per
// session life), keeping rebuilds rare; per-tick status TEXT/cost updates
// keep riding the cheap patch path inside a live card.
const STATUS_BUCKET: Record<string, string> = { ready: 'L', working: 'L', waiting: 'L', input: 'L', completed: 'D' };
function statusBucket(sessionId: string | undefined): string {
  return sessionId ? STATUS_BUCKET[getStatus(sessionId)] ?? '' : '';
}

export function boardChangeKey(board: BoardData): string {
  const cols = [...board.columns]
    .sort((a, b) => a.order - b.order)
    .map((c) => `${c.id}:${c.order}:${c.title}:${c.behavior}:${c.color ?? ''}:${c.locked ? 1 : 0}`)
    .join(',');
  const tags = board.tags
    ? [...board.tags].map((tg) => `${tg.name}:${tg.color}`).join(',')
    : '';
  const tasks = [...board.tasks]
    .sort((a, b) => a.order - b.order)
    // S4-02: title/prompt/notes render INTO the card; the key used to omit
    // them, so renaming a task (the modal writes them) kept the key equal
    // and the early return showed the stale title until an unrelated
    // change happened to move a card. sessionId/cliSessionId drive the
    // run/resume glyph and gate the live status/metrics rows — a run or
    // resume (board-session-sync writes them) is invisible until the key
    // sees them.
    .map(tk => `${tk.id}:${tk.columnId}:${tk.order}:${tk.assigneeId ?? ''}:${(tk.tags ?? []).join('+')}:${textHash(`${tk.title}\u0002${tk.prompt}\u0002${tk.notes ?? ''}`)}:${tk.sessionId ?? ''}:${tk.cliSessionId ?? ''}:${tk.providerId ?? ''}:${statusBucket(tk.sessionId)}`)
    .join(',');
  const filters = `${getSearchQuery()}\u0000${[...getActiveTagFilters()].sort().join('+')}`;
  // I4: the gate toggle is visible (the ✓ on the settings menu item), so it belongs
  // in the key — without it the menu would show a stale checkmark after a toggle.
  return `${cols}\u0001${tags}\u0001${tasks}\u0001${filters}\u0001${appState.preferences.boardCardMetrics ?? true}\u0001${board.leadGate ? 1 : 0}`;
}

export function hideBoardView(): void {
  for (const { root } of viewInstances.values()) {
    root.style.display = 'none';
  }
}

/**
 * C2R-16: drop every pane instance, so the per-tick status/cost/context
 * patches above stop scanning — and retaining — detached trees. renderBoard()
 * rebuilds on demand (exported key: C2R-15, reused by the standalone Kanban
 * pane). Full reset for tests and global teardown; pane teardown uses
 * resetBoardViewIf().
 */
export function resetBoardView(): void {
  for (const { root } of viewInstances.values()) {
    root.remove();
  }
  viewInstances.clear();
}

/**
 * C3R-04 + C5G-07: per-pane teardown. Destroying a pane drops exactly that
 * pane's instance and root; a surviving pane keeps its own live tree, so a
 * background project's teardown can neither freeze the visible board (the
 * global reset's bug) nor steal its element (the singleton's bug).
 */
export function resetBoardViewIf(paneEl: HTMLElement): void {
  const instance = viewInstances.get(paneEl);
  if (!instance) return;
  instance.root.remove();
  viewInstances.delete(paneEl);
}

/** The board's settings menu (I4). One item today: the per-board lead Done-gate.
 * A checked item is a `\u2713 ` prefix — MenuOption has no checked state, and the
 * tag-color menu already spells selection in the label. The gate is inert without
 * an enabled project lead, so the item is disabled + says what to enable first.
 * Operates on the pane's own board (`getBoard(projectId)`, OPEN-208) — the same
 * resolution the column/tag context menus use. */
export function showBoardSettingsMenu(x: number, y: number, projectId?: string): void {
  const board = getBoard(projectId);
  if (!board) return;
  const gated = board.leadGate === true;
  // The gate is only meaningful for the board it belongs to: check THAT
  // project's lead, not the active project's.
  const project = projectId ? appState.projects.find(p => p.id === projectId) : appState.activeProject;
  const leadReady = project?.lead?.enabled === true;
  const label = gated ? `\u2713 ${t('board.settings.leadGate')}` : t('board.settings.leadGate');
  showContextMenu(x, y, [
    {
      label: leadReady ? label : t('board.settings.leadGateNeedsLead'),
      action: () => setLeadGate(!gated, projectId),
      disabled: !leadReady,
    },
  ]);
}

function activeKanbanContainer(): HTMLElement | null {
  const project = appState.activeProject;
  if (!project) return null;
  const active = project.sessions.find((s) => s.id === project.activeSessionId);
  if (active?.type !== 'kanban') return null;
  const instance = kanbanInstances.get(active.id);
  return instance?.element ?? null;
}

function renderTagRow(container: HTMLElement, board: BoardData, projectId?: string): void {
  container.innerHTML = '';
  container.style.display = '';

  // Tags (only if tags exist)
  if (board.tags && board.tags.length > 0) {
    const label = document.createElement('span');
    label.className = 'board-tag-row-label';
    label.textContent = t('board.filterLabel');
    container.appendChild(label);

    const pillsContainer = document.createElement('div');
    pillsContainer.className = 'board-tag-row-pills';

    const MAX_VISIBLE = 10;
    const tags = board.tags;

    for (let i = 0; i < Math.min(tags.length, MAX_VISIBLE); i++) {
      const pill = createTagRowPill(tags[i], projectId);
      pillsContainer.appendChild(pill);
    }

    if (tags.length > MAX_VISIBLE) {
      const moreBtn = document.createElement('button');
      moreBtn.className = 'board-tag-row-more';
      moreBtn.textContent = t('board.tagsMore', { count: tags.length - MAX_VISIBLE });
      moreBtn.addEventListener('click', () => {
        const isExpanded = pillsContainer.dataset.expanded === 'true';
        if (isExpanded) {
          while (pillsContainer.children.length > MAX_VISIBLE) {
            pillsContainer.removeChild(pillsContainer.lastChild!);
          }
          pillsContainer.appendChild(moreBtn);
          moreBtn.textContent = t('board.tagsMore', { count: tags.length - MAX_VISIBLE });
          pillsContainer.dataset.expanded = 'false';
        } else {
          moreBtn.remove();
          for (let i = MAX_VISIBLE; i < tags.length; i++) {
            pillsContainer.appendChild(createTagRowPill(tags[i], projectId));
          }
          pillsContainer.appendChild(moreBtn);
          moreBtn.textContent = t('board.tagsShowLess');
          pillsContainer.dataset.expanded = 'true';
        }
      });
      pillsContainer.appendChild(moreBtn);
    }

    container.appendChild(pillsContainer);

    // "+" button to add new tag
    const addBtn = document.createElement('button');
    addBtn.className = 'board-tag-row-add';
    addBtn.textContent = t('board.addTagButtonLabel');
    addBtn.title = t('board.addTagTooltip');
    addBtn.addEventListener('click', () => showInlineTagInput(container, projectId));
    container.appendChild(addBtn);
  }

  // Filter count indicator
  if (hasActiveFilters()) {
    const total = board.tasks.length;
    const filtered = getFilteredTasks(board.tasks).length;
    const countEl = document.createElement('span');
    countEl.className = 'board-filter-count';
    countEl.textContent = t('board.filterCount', { filtered, total });
    container.appendChild(countEl);
  }
}

function createTagRowPill(tag: TagDefinition, projectId?: string): HTMLElement {
  const pill = document.createElement('span');
  pill.className = 'tag-pill tag-pill-header';
  pill.dataset.color = tag.color;
  pill.dataset.tagName = tag.name;
  pill.textContent = tag.name;

  if (hasActiveFilters() && getActiveTagFilters().size > 0 && !isTagFilterActive(tag.name)) {
    pill.classList.add('inactive');
  }

  pill.addEventListener('click', () => {
    toggleTagFilter(tag.name);
  });

  pill.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();

    const colorItems = TAG_COLORS.map(color => ({
      label: t('board.tagColorOption', { color }),
      action: () => updateTagColor(tag.name, color, projectId),
      disabled: color === tag.color,
    }));

    showContextMenu(e.clientX, e.clientY, [
      ...colorItems,
      { label: '', action: () => {}, disabled: true },
      {
        label: t('contextMenu.board.deleteTag'),
        danger: true,
        action: () => {
          const count = getTagCount(tag.name, projectId);
          const msg = count > 0
            ? t('board.deleteTagConfirmWithTasks', { name: tag.name, count })
            : t('board.deleteTagConfirmEmpty', { name: tag.name });
          showConfirmModal(t('board.deleteTagConfirmTitle'), msg, () => removeTag(tag.name, projectId));
        },
      },
    ]);
  });

  return pill;
}

function showInlineTagInput(container: HTMLElement, projectId?: string): void {
  const existing = container.querySelector('.board-tag-row-input');
  if (existing) { (existing as HTMLInputElement).focus(); return; }

  const input = document.createElement('input');
  input.className = 'board-tag-row-input';
  input.placeholder = t('board.tagInputPlaceholder');
  input.maxLength = 30;

  // Removing a focused input fires blur, and that blur is the whole UI3-10 bug:
  // Escape used to commit the half-typed tag, Enter committed twice through its
  // own follow-up blur, and a board-changed rebuild (innerHTML wipe) committed
  // whatever was typed. committed covers the two key handlers; isConnected covers
  // the rebuild, whose removal nobody flagged.
  let committed = false;

  const commit = () => {
    const name = input.value.trim();
    // addTag redraws the board, so the flag has to be up before the call.
    committed = true;
    if (name && !addTag(name, undefined, projectId)) {
      committed = false; // the palette is full: keep what was typed
      return;
    }
    input.remove();
  };

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); commit(); }
    if (e.key === 'Escape') { committed = true; input.remove(); }
  });
  input.addEventListener('blur', () => { if (!committed && input.isConnected) commit(); });

  const addBtn = container.querySelector('.board-tag-row-add');
  if (addBtn) container.insertBefore(input, addBtn);
  else container.appendChild(input);
  input.focus();
}
