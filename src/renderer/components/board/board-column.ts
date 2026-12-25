import type { BoardColumn, BoardTask } from '../../../shared/types.js';
import { renameColumn, deleteColumn, addColumn, getBoard, reorderColumns, getColumnByBehavior } from '../../board-state.js';
import { createCardElement } from './board-card.js';
import { showTaskModal } from './board-task-modal.js';
import { showContextMenu } from './board-context-menu.js';
import { showConfirmModal } from '../modal.js';
import { renderBoard } from './board-view.js';
import { t } from '../../i18n.js';

// OPEN-208: `projectId` identifies the project whose board this column belongs
// to (the pane's own project, resolved by board-view via
// getKanbanProjectIdForElement). Every mutation triggered from this element's
// DOM threads it to the board-state mutators, so a background pane's column
// menu can never act on the active project's board. Omitted = active project
// (standalone Kanban pane/board callers keep working).
export function createColumnElement(
  column: BoardColumn,
  tasks: BoardTask[],
  totalCount?: number,
  projectId?: string,
): HTMLElement {
  const el = document.createElement('div');
  el.className = 'board-column';
  el.dataset.columnId = column.id;
  el.dataset.behavior = column.behavior;

  // Header
  const header = document.createElement('div');
  header.className = 'board-column-header';

  const dotSpan = document.createElement('span');
  dotSpan.className = 'board-column-dot';

  const titleSpan = document.createElement('span');
  titleSpan.className = 'column-title';
  titleSpan.textContent = column.title;
  titleSpan.addEventListener('dblclick', () => startInlineRename(titleSpan, column, projectId));

  const countSpan = document.createElement('span');
  countSpan.className = 'column-count';
  countSpan.textContent = totalCount !== undefined && totalCount !== tasks.length
    ? `${tasks.length}/${totalCount}`
    : String(tasks.length);

  header.appendChild(dotSpan);
  header.appendChild(titleSpan);
  header.appendChild(countSpan);

  // Right-click on header → column context menu
  header.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    showColumnContextMenu(e.clientX, e.clientY, column, projectId);
  });

  // Cards area (drop zone)
  const cardsArea = document.createElement('div');
  cardsArea.className = 'board-column-cards';
  cardsArea.dataset.columnId = column.id;

  if (tasks.length === 0) {
    const hint = document.createElement('div');
    hint.className = 'board-column-empty-hint';
    const hintMap: Record<string, string> = {
      inbox: t('board.columnHint.inbox'),
      active: t('board.columnHint.active'),
      terminal: t('board.columnHint.terminal'),
      none: t('board.columnHint.none'),
    };
    hint.textContent = hintMap[column.behavior] || t('board.columnHint.fallback');
    cardsArea.appendChild(hint);
  }

  for (const task of tasks) {
    cardsArea.appendChild(createCardElement(task, projectId));
  }

  // Add task button at bottom
  const addBtn = document.createElement('button');
  addBtn.className = 'board-column-add';
  addBtn.textContent = t('board.addTaskButton');
  addBtn.addEventListener('click', () => {
    showTaskModal('create', undefined, column.id, undefined, projectId);
  });

  el.appendChild(header);
  el.appendChild(cardsArea);
  el.appendChild(addBtn);

  return el;
}

function showColumnContextMenu(x: number, y: number, column: BoardColumn, projectId?: string): void {
  const board = getBoard(projectId);
  if (!board) return;

  const sorted = [...board.columns].sort((a, b) => a.order - b.order);
  const idx = sorted.findIndex(c => c.id === column.id);
  const isFirst = idx === 0;
  const isLast = idx === sorted.length - 1;
  const canDelete = column.behavior === 'none' && board.columns.length > 1;

  showContextMenu(x, y, [
    { label: t('contextMenu.column.rename'), action: () => {
      // Trigger inline rename on the column title
      const colEl = document.querySelector(`.board-column[data-column-id="${column.id}"]`);
      const titleSpan = colEl?.querySelector('.column-title') as HTMLElement | null;
      if (titleSpan) startInlineRename(titleSpan, column, projectId);
    }},
    { label: t('contextMenu.column.addAfter'), action: () => addColumn(t('board.newColumnDefaultTitle'), column.id, projectId) },
    { label: t('contextMenu.column.moveLeft'), action: () => moveColumn(column.id, -1, projectId), disabled: isFirst },
    { label: t('contextMenu.column.moveRight'), action: () => moveColumn(column.id, 1, projectId), disabled: isLast },
    { label: t('contextMenu.column.delete'), danger: true, action: () => confirmDeleteColumn(column, projectId), disabled: !canDelete },
  ]);
}

function moveColumn(columnId: string, direction: -1 | 1, projectId?: string): void {
  const board = getBoard(projectId);
  if (!board) return;

  const sorted = [...board.columns].sort((a, b) => a.order - b.order);
  const ids = sorted.map(c => c.id);
  const idx = ids.indexOf(columnId);
  const swapIdx = idx + direction;
  if (swapIdx < 0 || swapIdx >= ids.length) return;

  // Swap
  [ids[idx], ids[swapIdx]] = [ids[swapIdx], ids[idx]];
  reorderColumns(ids, projectId);
}

function confirmDeleteColumn(column: BoardColumn, projectId?: string): void {
  const board = getBoard(projectId);
  const taskCount = board?.tasks.filter(t => t.columnId === column.id).length ?? 0;
  const inboxTitle = getColumnByBehavior('inbox', projectId)?.title ?? t('board.columnHint.backlogFallback');
  const message = taskCount > 0
    ? t('board.deleteColumnConfirmWithTasks', { title: column.title, taskCount, inboxTitle })
    : t('board.deleteColumnConfirmEmpty', { title: column.title });
  showConfirmModal(t('board.deleteColumnConfirmTitle'), message, () => deleteColumn(column.id, projectId));
}

function startInlineRename(titleSpan: HTMLElement, column: BoardColumn, projectId?: string): void {
  if (titleSpan.querySelector('input')) return;

  const input = document.createElement('input');
  input.className = 'column-title-input';
  input.value = column.title;
  input.maxLength = 40;

  titleSpan.textContent = '';
  titleSpan.appendChild(input);
  input.select();

  // OPEN-221: mirror showInlineTagInput's committed/isConnected guards
  // (board-view.ts): Escape restores without committing, and a board-changed
  // rebuild that removes the input must not commit the typed value via the
  // resulting blur.
  let committed = false;

  const commit = (value: string | null) => {
    if (committed || !input.isConnected) return;
    committed = true;
    input.remove();
    titleSpan.textContent = column.title;
    const trimmed = (value ?? column.title).trim();
    if (trimmed && trimmed !== column.title) {
      renameColumn(column.id, trimmed, projectId);
    } else {
      renderBoard();
    }
  };

  input.addEventListener('blur', () => commit(input.value));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); commit(input.value); }
    if (e.key === 'Escape') { commit(null); }
  });
}
