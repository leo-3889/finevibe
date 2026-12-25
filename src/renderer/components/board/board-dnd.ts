import { getBoard, moveTask } from '../../board-state.js';
import { getKanbanProjectIdForElement } from '../kanban/instance.js';

let isDragging = false;
let dragTaskId: string | null = null;
// OPEN-208: the project whose board the dragged card lives in. Resolved once
// at pointerdown (a background pane's cards must move within THAT pane's
// project, not the active one); undefined = active project (legacy boards).
let dragProjectId: string | null = null;
let ghostEl: HTMLElement | null = null;
let startX = 0;
let startY = 0;
const DRAG_THRESHOLD = 5;
let pointerStarted = false;
// The pointer that owns the gesture; a cancel from any other pointer (a second
// touch) must not end it (CI-04).
let dragPointerId: number | null = null;
const dragEndCallbacks = new Set<() => void>();
let activeDropTarget: HTMLElement | null = null;
let cachedTargets: { el: HTMLElement; left: number; right: number; centerY: number }[] = [];
let currentScope: HTMLElement | null = null;
let initialized = false;

export function initBoardDnd(): void {
  if (initialized) return;
  document.addEventListener('pointerdown', onPointerDown, true);
  document.addEventListener('pointermove', onPointerMove, true);
  document.addEventListener('pointerup', onPointerUp, true);
  // A cancelled gesture (touch-scroll takeover, gesture zoom, window blur) never
  // fires pointerup: without this the ghost stays on body and the NEXT pointerup
  // anywhere commits a phantom moveTask against the stale target.
  document.addEventListener('pointercancel', onPointerCancel, true);
  initialized = true;
}

/**
 * End the gesture and flush the drag-end callbacks. CI-04: a cancelled gesture
 * (touch-scroll takeover, gesture zoom, window blur) is not a drop, but the
 * renders the drag deferred MUST still land — `pointercancel` used to skip the
 * flush, leaving the board showing its pre-drag columns indefinitely.
 */
function finish(): void {
  cancelDrag();
  for (const cb of dragEndCallbacks) cb();
}

function onPointerCancel(e: PointerEvent): void {
  // Nothing was in flight: keep the silent teardown of the non-drag branch.
  if (!isDragging && !pointerStarted) {
    cancelDrag();
    return;
  }
  if (dragPointerId !== null && e.pointerId !== dragPointerId) return;
  finish();
}

export function isDragActive(): boolean {
  return isDragging;
}

export function addDragEndCallback(cb: () => void): () => void {
  dragEndCallbacks.add(cb);
  return () => dragEndCallbacks.delete(cb);
}

function onPointerDown(e: PointerEvent): void {
  if (isDragging) return;
  const card = (e.target as HTMLElement).closest('.board-card') as HTMLElement | null;
  if (!card || !card.dataset.taskId) return;
  if ((e.target as HTMLElement).closest('button, input, textarea')) return;

  const scope = card.closest('.board-column')?.parentElement as HTMLElement | null;
  if (!scope) return;

  currentScope = scope;
  dragTaskId = card.dataset.taskId;
  // Same pane-resolution idiom as board-view.ts: the card sits in a
  // `.board-view` inside a pane element that carries the session id.
  const pane = card.closest('.board-view')?.parentElement ?? null;
  dragProjectId = pane ? getKanbanProjectIdForElement(pane) : null;
  startX = e.clientX;
  startY = e.clientY;
  pointerStarted = true;
  dragPointerId = e.pointerId;

  // Prevent the browser from stealing the gesture (text selection, etc.)
  e.preventDefault();
}

function onPointerMove(e: PointerEvent): void {
  if (!pointerStarted || !dragTaskId) return;
  // CI-04 follow-up (C5G-04): only the pointer that owns the gesture may
  // drive it; a move from a second pointer must not start or move the drag.
  if (dragPointerId !== null && e.pointerId !== dragPointerId) return;

  if (!isDragging) {
    const dx = Math.abs(e.clientX - startX);
    const dy = Math.abs(e.clientY - startY);
    if (dx + dy < DRAG_THRESHOLD) return;

    isDragging = true;
    const card = currentScope?.querySelector(`.board-card[data-task-id="${dragTaskId}"]`) as HTMLElement | null;
    if (!card) { cancelDrag(); return; }

    card.classList.add('dragging');

    ghostEl = card.cloneNode(true) as HTMLElement;
    ghostEl.classList.remove('dragging');
    ghostEl.classList.add('board-card-ghost');
    ghostEl.style.width = card.offsetWidth + 'px';
    document.body.appendChild(ghostEl);

    injectDropTargets(dragTaskId);

    // Prevent text selection during drag
    e.preventDefault();
  }

  if (ghostEl) {
    ghostEl.style.left = e.clientX - 20 + 'px';
    ghostEl.style.top = e.clientY - 10 + 'px';
  }

  highlightNearestTarget(e.clientX, e.clientY);
}

function onPointerUp(e: PointerEvent): void {
  // C5G-04 (OPEN-219): ownership check FIRST — a stray pointerup from a second
  // pointer (e.g. another touch tapping the board) must not cancel a gesture
  // that is still pending below the drag threshold, nor complete someone
  // else's drag.
  if (dragPointerId !== null && e.pointerId !== dragPointerId) return;
  if (!isDragging || !dragTaskId) {
    cancelDrag();
    return;
  }

  // Final position update before reading the active target
  highlightNearestTarget(e.clientX, e.clientY);

  if (activeDropTarget) {
    const columnId = activeDropTarget.dataset.columnId!;
    const order = parseInt(activeDropTarget.dataset.order!, 10);
    moveTask(dragTaskId, columnId, order, dragProjectId ?? undefined);
  }

  finish();
}

function cancelDrag(): void {
  if (ghostEl) {
    ghostEl.remove();
    ghostEl = null;
  }

  removeDropTargets();
  cachedTargets = [];
  currentScope?.querySelectorAll('.board-card.dragging').forEach(el => el.classList.remove('dragging'));

  isDragging = false;
  dragTaskId = null;
  dragProjectId = null;
  pointerStarted = false;
  activeDropTarget = null;
  currentScope = null;
  dragPointerId = null;
}

/**
 * Inject narrow drop-target strips between cards in every column.
 * Each target stores the columnId and the order index the dragged card
 * would receive if dropped there. The index counts every card of the column,
 * not only the ones on screen: a filter can hide some in between.
 */
function injectDropTargets(excludeTaskId: string): void {
  if (!currentScope) return;
  const tasks = getBoard(dragProjectId ?? undefined)?.tasks ?? [];

  for (const area of currentScope.querySelectorAll('.board-column-cards')) {
    const columnId = (area as HTMLElement).dataset.columnId;
    if (!columnId) continue;

    const cards = (Array.from(area.querySelectorAll('.board-card')) as HTMLElement[])
      .filter((card) => card.dataset.taskId !== excludeTaskId);
    const allIds = tasks
      .filter((task) => task.columnId === columnId && task.id !== excludeTaskId)
      .sort((a, b) => a.order - b.order)
      .map((task) => task.id);
    const position = (card: HTMLElement): number => allIds.indexOf(card.dataset.taskId!);

    // Drop target before the first non-dragged card
    const firstTarget = createDropTarget(columnId, cards.length > 0 ? Math.max(0, position(cards[0])) : 0);
    area.insertBefore(firstTarget, area.firstChild);

    for (const card of cards) {
      const target = createDropTarget(columnId, position(card) + 1);
      // Insert after this card (before its next sibling)
      card.insertAdjacentElement('afterend', target);
    }

  }

  // Cache target positions so highlightNearestTarget avoids querySelectorAll + getBoundingClientRect per pointermove
  cachedTargets = [];
  for (const el of currentScope.querySelectorAll('.board-drop-target')) {
    const rect = el.getBoundingClientRect();
    cachedTargets.push({ el: el as HTMLElement, left: rect.left, right: rect.right, centerY: rect.top + rect.height / 2 });
  }
}

function createDropTarget(columnId: string, order: number): HTMLElement {
  const el = document.createElement('div');
  el.className = 'board-drop-target';
  el.dataset.columnId = columnId;
  el.dataset.order = String(order);
  return el;
}

function removeDropTargets(): void {
  currentScope?.querySelectorAll('.board-drop-target').forEach(el => el.remove());
}

function highlightNearestTarget(x: number, y: number): void {
  const prev = activeDropTarget;
  let best: HTMLElement | null = null;
  let bestDist = Infinity;

  for (const t of cachedTargets) {
    if (x < t.left - 60 || x > t.right + 60) continue;
    const dist = Math.abs(y - t.centerY);
    if (dist < bestDist) {
      bestDist = dist;
      best = t.el;
    }
  }

  if (best !== prev) {
    if (prev) prev.classList.remove('active');
    if (best) best.classList.add('active');
    activeDropTarget = best;
  }
}
