// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Hoisted so the mock factory hands out the SAME fn across module resets —
// board-dnd is (re)imported per test below to get fresh module state.
const mockMoveTask = vi.hoisted(() => vi.fn());
// OPEN-208: board-dnd resolves the dragged card's pane project through the
// kanban instance registry; mocked so the background-pane test can pin an id.
const mockGetKanbanProjectId = vi.hoisted(() => vi.fn(() => null as string | null));

vi.mock('../kanban/instance.js', () => ({
  getKanbanProjectIdForElement: mockGetKanbanProjectId,
}));

// The board's data: by default the cards on screen, in order.
const boardTasks = vi.hoisted(() => ({ value: null as null | { id: string; columnId: string; order: number }[] }));
vi.mock('../../board-state.js', () => ({
  moveTask: mockMoveTask,
  getBoard: () => ({
    tasks: boardTasks.value ?? [...document.querySelectorAll<HTMLElement>('.board-column .board-card')].map((card, order) => ({
      id: card.dataset.taskId!, columnId: (card.parentElement as HTMLElement).dataset.columnId!, order,
    })),
  }),
}));

// P2-126: the old suite stubbed `document` to a bare listener registry and
// asserted `expect(cb).not.toHaveBeenCalled()` after registering/unsubscribing
// — no pointer event was ever dispatched, so every assertion passed
// vacuously (the promised "b fires alongside a" assertion did not exist).
// This suite runs on jsdom: real elements, the module's real capture-phase
// listeners, real event dispatch.

beforeEach(() => {
  vi.resetModules();
  mockGetKanbanProjectId.mockReturnValue(null);
  boardTasks.value = null;
  document.body.innerHTML = `
    <div id="board">
      <div class="board-column">
        <div class="board-column-cards" data-column-id="col-a">
          <div class="board-card" data-task-id="t1"><span>One</span></div>
          <div class="board-card" data-task-id="t2"><span>Two</span></div>
        </div>
      </div>
      <div class="board-column">
        <div class="board-column-cards" data-column-id="col-b">
          <div class="board-card" data-task-id="t3"><span>Three</span></div>
        </div>
      </div>
    </div>`;
});

afterEach(() => {
  document.body.innerHTML = '';
  vi.clearAllMocks();
});

function fire(type: string, target: Element, x: number, y: number, extra: Record<string, unknown> = {}): void {
  const ev = new window.MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y });
  // jsdom has no PointerEvent constructor; the module only reads pointerId,
  // so the expando is the whole contract.
  Object.assign(ev, extra);
  target.dispatchEvent(ev);
}

/** Card → past the 5 px threshold → release. Returns after the drop commit. */
function dragCard(taskId: string): void {
  const card = document.querySelector(`.board-card[data-task-id="${taskId}"]`)!;
  fire('pointerdown', card, 10, 10);
  fire('pointermove', card, 100, 100);
  fire('pointerup', card, 50, 10);
}

describe('board-dnd: addDragEndCallback', () => {
  it('notifies every live subscriber on drag end; unsubscribe detaches only its own callback', async () => {
    const { addDragEndCallback, initBoardDnd } = await import('./board-dnd.js');
    initBoardDnd();
    const a = vi.fn();
    const b = vi.fn();

    const offA = addDragEndCallback(a);
    addDragEndCallback(b);
    expect(typeof offA).toBe('function');

    offA();

    // A real drag: only b is subscribed — b must fire for real, and the
    // unsubscribed a must stay silent.
    dragCard('t1');
    expect(a).not.toHaveBeenCalled();
    expect(b).toHaveBeenCalledTimes(1);

    // Re-register a: the next real drag fires b alongside it.
    addDragEndCallback(a);
    dragCard('t2');
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(2);

    // The drag really happened: drop committed through moveTask for t1
    // (all jsdom rects are 0×0 at origin; x=50 sits inside the ±60 px band
    // of the first injected target -- col-a order 0). No `.board-view` pane in
    // this DOM, so the project rides along as undefined (active project).
    expect(mockMoveTask).toHaveBeenCalledWith('t1', 'col-a', 0, undefined);
    expect(mockMoveTask).toHaveBeenCalledWith('t2', 'col-a', 0, undefined);
  });

  it('drag lifecycle is real: ghost + active flag mid-drag, cleaned up on release', async () => {
    const { initBoardDnd, isDragActive } = await import('./board-dnd.js');
    initBoardDnd();
    const card = document.querySelector('.board-card[data-task-id="t1"]')!;
    fire('pointerdown', card, 10, 10);
    fire('pointermove', card, 100, 100);

    expect(isDragActive()).toBe(true);
    expect(document.querySelector('.board-card-ghost')).not.toBeNull();
    expect(card.classList.contains('dragging')).toBe(true);

    fire('pointerup', card, 50, 10);
    expect(isDragActive()).toBe(false);
    expect(document.querySelector('.board-card-ghost')).toBeNull();
    expect(document.querySelectorAll('.board-drop-target')).toHaveLength(0);
  });

  it('pointercancel aborts the drag: no ghost, and the drag-end flush still lands', async () => {
    const { initBoardDnd, isDragActive, addDragEndCallback } = await import('./board-dnd.js');
    initBoardDnd();
    const ended = vi.fn();
    addDragEndCallback(ended);
    const card = document.querySelector('.board-card[data-task-id="t1"]')!;
    fire('pointerdown', card, 10, 10);
    fire('pointermove', card, 100, 100);
    expect(document.querySelector('.board-card-ghost')).not.toBeNull();
    expect(isDragActive()).toBe(true);

    // The browser takes the gesture over (touch scroll / zoom / window blur):
    // no pointerup ever reaches us.
    fire('pointercancel', card, 100, 100);

    expect(document.querySelector('.board-card-ghost')).toBeNull();
    expect(isDragActive()).toBe(false);
    expect(document.querySelectorAll('.board-drop-target')).toHaveLength(0);
    // CI-04: the cancelled gesture is not a drop, but the renders the drag
    // deferred ride on the drag-end callbacks — skipping the flush left the
    // board showing its pre-drag columns indefinitely.
    expect(ended).toHaveBeenCalledTimes(1);

    // UI3-7: the trailing pointerup used to commit a moveTask for t1 against
    // the stale activeDropTarget; it must not re-flush either.
    fire('pointerup', document.body, 50, 10);
    expect(mockMoveTask).not.toHaveBeenCalled();
    expect(ended).toHaveBeenCalledTimes(1);
  });

  it('a cancel from a pointer other than the drag owner leaves the drag alone', async () => {
    const { initBoardDnd, isDragActive, addDragEndCallback } = await import('./board-dnd.js');
    initBoardDnd();
    const ended = vi.fn();
    addDragEndCallback(ended);
    const card = document.querySelector('.board-card[data-task-id="t1"]')!;
    fire('pointerdown', card, 10, 10, { pointerId: 1 });
    fire('pointermove', card, 100, 100, { pointerId: 1 });

    // A second finger lifting/cancelling must not end the first one's gesture.
    fire('pointercancel', card, 100, 100, { pointerId: 99 });
    expect(isDragActive()).toBe(true);
    expect(ended).not.toHaveBeenCalled();

    fire('pointercancel', card, 100, 100, { pointerId: 1 });
    expect(isDragActive()).toBe(false);
    expect(ended).toHaveBeenCalledTimes(1);
  });

  it('a move from a pointer other than the drag owner does not drive the drag', async () => {
    const { initBoardDnd, isDragActive } = await import('./board-dnd.js');
    initBoardDnd();
    const card = document.querySelector('.board-card[data-task-id="t1"]')!;
    fire('pointerdown', card, 10, 10, { pointerId: 1 });

    // C5G-04: a second finger moving past the threshold must not start the drag.
    fire('pointermove', card, 100, 100, { pointerId: 99 });
    expect(isDragActive()).toBe(false);
    expect(document.querySelector('.board-card-ghost')).toBeNull();

    // The owner moving does start it.
    fire('pointermove', card, 100, 100, { pointerId: 1 });
    expect(isDragActive()).toBe(true);
    expect(document.querySelector('.board-card-ghost')).not.toBeNull();
  });

  it('a pointerup from a pointer other than the drag owner does not complete the drag', async () => {
    const { initBoardDnd, isDragActive } = await import('./board-dnd.js');
    initBoardDnd();
    const card = document.querySelector('.board-card[data-task-id="t1"]')!;
    fire('pointerdown', card, 10, 10, { pointerId: 1 });
    fire('pointermove', card, 100, 100, { pointerId: 1 });

    // C5G-04: a second finger lifting over the board must not complete the
    // first one's gesture (the CI-04 cancel filter, applied to the drop path).
    fire('pointerup', card, 50, 10, { pointerId: 99 });
    expect(isDragActive()).toBe(true);
    expect(mockMoveTask).not.toHaveBeenCalled();

    fire('pointerup', card, 50, 10, { pointerId: 1 });
    expect(isDragActive()).toBe(false);
  });

  it('counts the cards a filter hides when it places a drop', async () => {
    // Column a holds h1, t1, h2, t2; only t1 and t2 are on screen.
    boardTasks.value = [
      { id: 't2', columnId: 'col-a', order: 3 }, { id: 'h1', columnId: 'col-a', order: 0 },
      { id: 't1', columnId: 'col-a', order: 1 }, { id: 'h2', columnId: 'col-a', order: 2 },
      { id: 't3', columnId: 'col-b', order: 0 },
    ];
    const { initBoardDnd } = await import('./board-dnd.js');
    initBoardDnd();
    // As a set: listeners of the module copies earlier tests loaded add their own targets.
    const orders = (): string[] => [...new Set([...document.querySelectorAll<HTMLElement>('[data-column-id="col-a"] .board-drop-target')]
      .map((el) => el.dataset.order!))].sort();

    const other = document.querySelector('.board-card[data-task-id="t3"]')!;
    fire('pointerdown', other, 10, 10);
    fire('pointermove', other, 100, 100);
    expect(orders()).toEqual(['1', '2', '4']); // before t1, after t1, after t2
    fire('pointercancel', other, 100, 100);

    const own = document.querySelector('.board-card[data-task-id="t1"]')!;
    fire('pointerdown', own, 10, 10);
    fire('pointermove', own, 100, 100);
    expect(orders()).toEqual(['2', '3']); // without t1: h1, h2, t2
  });

  it('a drop inside a background pane carries that pane\'s project id (OPEN-208)', async () => {
    // A second kanban pane renders its own board; dragging its card must move
    // the task within THAT pane's project, not the active one.
    document.body.innerHTML = `
      <div class="kanban-pane" data-session-id="s-bg">
        <div class="board-view">
          <div class="board-column">
            <div class="board-column-cards" data-column-id="col-a">
              <div class="board-card" data-task-id="t1"><span>One</span></div>
            </div>
          </div>
        </div>
      </div>`;
    mockGetKanbanProjectId.mockReturnValue('proj-bg');

    const { initBoardDnd } = await import('./board-dnd.js');
    initBoardDnd();

    dragCard('t1');
    expect(mockGetKanbanProjectId).toHaveBeenCalled();
    expect(mockMoveTask).toHaveBeenCalledWith('t1', 'col-a', 0, 'proj-bg');
  });

  it('unsubscribe removes only that callback and double-unsubscribe is a no-op', async () => {
    const { addDragEndCallback, initBoardDnd } = await import('./board-dnd.js');
    initBoardDnd();
    const gone = vi.fn();
    const kept = vi.fn();

    const off = addDragEndCallback(gone);
    addDragEndCallback(kept);
    expect(() => off()).not.toThrow();
    expect(() => off()).not.toThrow();

    dragCard('t3');
    expect(gone).not.toHaveBeenCalled();
    expect(kept).toHaveBeenCalledTimes(1);
  });
});

describe('board-dnd: initBoardDnd idempotency', () => {
  it('attaches document pointer listeners exactly once across repeated calls', async () => {
    const { initBoardDnd } = await import('./board-dnd.js');
    const spy = vi.spyOn(document, 'addEventListener');
    initBoardDnd();
    initBoardDnd();
    initBoardDnd();

    for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel']) {
      const calls = spy.mock.calls.filter((c) => c[0] === type);
      expect(calls).toHaveLength(1);
      expect(calls[0][2]).toBe(true); // capture phase
    }
    spy.mockRestore();
  });
});
