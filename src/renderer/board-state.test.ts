import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.stubGlobal('window', {
  finevibe: {
    store: { load: vi.fn(), save: vi.fn() },
  },
});

let uuidCounter = 0;
vi.stubGlobal('crypto', {
  randomUUID: () => `uuid-${++uuidCounter}`,
});

vi.mock('./session-cost.js', () => ({
  getCost: vi.fn().mockReturnValue(null),
  restoreCost: vi.fn(),
}));

vi.mock('./session-context.js', () => ({
  restoreContext: vi.fn(),
}));

vi.mock('./provider-availability.js', () => ({
  getProviderCapabilities: vi.fn(),
}));

// I4: the gate refuses OUT LOUD; the toast is DOM-only, so it is spied, not run
// (this suite is node-env, there is no document).
vi.mock('./board-notice.js', () => ({ showBoardNotice: vi.fn() }));

import { appState, _resetForTesting } from './state';
import { showBoardNotice } from './board-notice';
import { t } from './i18n';
import type { BoardTask, LeadReviewNote, ProjectRecord } from '../shared/types';
import {
  getBoard, getColumnByBehavior, getTasksForColumn,
  getTaskBySessionId, getTaskByCliSessionId,
  addTask, updateTask, deleteTask, moveTask, isLeadGateBlocked, setLeadGate,
  addColumn, renameColumn, deleteColumn, reorderColumns,
  addTag, removeTag, updateTagColor,
  addTagToTask, removeTagFromTask, getTagColor, getTagCount,
  MAX_BOARD_COLUMNS, MAX_BOARD_TASKS, MAX_BOARD_TAGS,
} from './board-state';

beforeEach(() => {
  vi.clearAllMocks();
  uuidCounter = 0;
  _resetForTesting();
  // Replace the auto-initialized board with one that has predictable column IDs.
  const project = appState.addProject('Test', '/test');
  project.board = {
    columns: [
      { id: 'col-backlog', title: 'Backlog', order: 0, behavior: 'inbox' as const },
      { id: 'col-ready', title: 'Ready', order: 1, behavior: 'none' as const },
      { id: 'col-running', title: 'Running', order: 2, behavior: 'active' as const },
      { id: 'col-done', title: 'Done', order: 3, behavior: 'terminal' as const },
    ],
    tasks: [],
  };
});

describe('board-state', () => {
  describe('getBoard', () => {
    it('returns board for active project', () => {
      const board = getBoard();
      expect(board).toBeDefined();
      expect(board!.columns).toHaveLength(4);
    });
  });

  describe('getColumnByBehavior', () => {
    it('finds inbox column', () => {
      const col = getColumnByBehavior('inbox');
      expect(col?.title).toBe('Backlog');
    });

    it('finds active column', () => {
      const col = getColumnByBehavior('active');
      expect(col?.title).toBe('Running');
    });

    it('finds terminal column', () => {
      const col = getColumnByBehavior('terminal');
      expect(col?.title).toBe('Done');
    });
  });

  describe('addTask', () => {
    it('creates task in inbox column by default', () => {
      const task = addTask({ title: 'Test', prompt: 'Do something' });
      expect(task).toBeDefined();
      expect(task!.columnId).toBe('col-backlog');
      expect(task!.title).toBe('Test');
      expect(task!.prompt).toBe('Do something');
    });

    it('auto-assigns order as max+1 in target column', () => {
      addTask({ title: 'First', prompt: 'a' });
      const second = addTask({ title: 'Second', prompt: 'b' });
      expect(second!.order).toBe(1);
    });

    it('generates unique id and timestamps', () => {
      const task = addTask({ title: 'T', prompt: 'p' });
      expect(task!.id).toBeTruthy();
      expect(task!.createdAt).toBeGreaterThan(0);
      expect(task!.updatedAt).toBeGreaterThan(0);
    });

    it('accepts partial with custom columnId', () => {
      const task = addTask({ title: 'T', prompt: 'p', columnId: 'col-ready' });
      expect(task!.columnId).toBe('col-ready');
    });

    it('persists profileId when provided', () => {
      const task = addTask({ title: 'T', prompt: 'p', profileId: 'prof-1' });
      expect(task!.profileId).toBe('prof-1');
    });

    it('omits profileId when absent', () => {
      const task = addTask({ title: 'T', prompt: 'p' });
      expect('profileId' in task!).toBe(false);
    });

    it('persists assigneeId when provided', () => {
      const member = appState.addTeamMember({ name: 'CMO', role: 'Marketing', systemPrompt: 'x', source: 'custom' })!;
      const task = addTask({ title: 'T', prompt: 'p', assigneeId: member.id });
      expect(task!.assigneeId).toBe(member.id);
    });

    it('omits assigneeId when absent', () => {
      const task = addTask({ title: 'T', prompt: 'p' });
      expect('assigneeId' in task!).toBe(false);
    });

    it('strips a dangling assigneeId', () => {
      const task = addTask({ title: 'T', prompt: 'p', assigneeId: 'ghost-member' });
      expect(task!.assigneeId).toBeUndefined();
    });
  });

  describe('updateTask', () => {
    it('merges updates into existing task', () => {
      const task = addTask({ title: 'Old', prompt: 'p' })!;
      updateTask(task.id, { title: 'New' });
      const board = getBoard()!;
      const updated = board.tasks.find(t => t.id === task.id);
      expect(updated!.title).toBe('New');
      expect(updated!.prompt).toBe('p');
    });

    it('advances updatedAt when a real update lands', () => {
      // The clock is pinned and stepped, so strict `>` proves updateTask
      // stamps updatedAt. The old `>=` against a non-decreasing in-process
      // clock could never fail, and the "Small delay to ensure timestamp
      // differs" comment described a delay that does not exist in the test.
      vi.useFakeTimers();
      try {
        vi.setSystemTime(1_900_000_000_000);
        const task = addTask({ title: 'T', prompt: 'p' })!;
        expect(task.updatedAt).toBe(1_900_000_000_000);
        vi.setSystemTime(1_900_000_005_000);
        updateTask(task.id, { title: 'Changed' });
        const updated = getBoard()!.tasks.find(t => t.id === task.id)!;
        expect(updated.updatedAt).toBeGreaterThan(task.createdAt);
        expect(updated.updatedAt).toBe(1_900_000_005_000);
      } finally {
        vi.useRealTimers();
      }
    });

    it('no-ops for unknown taskId', () => {
      const task = addTask({ title: 'T', prompt: 'p' })!;
      const originalUpdatedAt = task.updatedAt;
      deleteTask(task.id);
      expect(getBoard()!.tasks).toHaveLength(0);
      // A write naming an unknown task must not create, resurrect, reorder,
      // mutate, or timestamp-restamp any task.
      updateTask('nonexistent', { title: 'X' });
      expect(getBoard()!.tasks).toHaveLength(0);
      expect(task.updatedAt).toBe(originalUpdatedAt);
    });

    it('updates profileId', () => {
      const task = addTask({ title: 'T', prompt: 'p' })!;
      updateTask(task.id, { profileId: 'prof-2' });
      expect(task.profileId).toBe('prof-2');
    });

    it('sets and clears assigneeId', () => {
      const member = appState.addTeamMember({ name: 'CMO', role: 'Marketing', systemPrompt: 'x', source: 'custom' })!;
      const task = addTask({ title: 'T', prompt: 'p' })!;
      updateTask(task.id, { assigneeId: member.id });
      expect(task.assigneeId).toBe(member.id);
      updateTask(task.id, { assigneeId: undefined });
      expect(task.assigneeId).toBeUndefined();
    });

    it('strips a dangling assigneeId', () => {
      const task = addTask({ title: 'T', prompt: 'p' })!;
      updateTask(task.id, { assigneeId: 'ghost-member' });
      expect(task.assigneeId).toBeUndefined();
    });

    it('strips invalid columnId from updates', () => {
      const task = addTask({ title: 'Test', prompt: 'p' })!;
      updateTask(task.id, { columnId: 'non-existent' });
      expect(task.columnId).toBe('col-backlog'); // unchanged
    });

    it('does not mutate caller updates object when invalid columnId is passed', () => {
      const task = addTask({ title: 'Old Title', prompt: 'p' })!;
      const updates = { columnId: 'non-existent', title: 'New Title' };
      updateTask(task.id, updates);
      // Verify caller's updates object was not mutated
      expect(updates.columnId).toBe('non-existent');
      // Verify task was still updated with valid changes
      const board = getBoard()!;
      const updated = board.tasks.find(t => t.id === task.id);
      expect(updated!.title).toBe('New Title');
      expect(updated!.columnId).toBe('col-backlog'); // unchanged
    });
  });

  describe('deleteTask', () => {
    it('removes task from board', () => {
      const task = addTask({ title: 'T', prompt: 'p' })!;
      expect(getBoard()!.tasks).toHaveLength(1);
      deleteTask(task.id);
      expect(getBoard()!.tasks).toHaveLength(0);
    });

    it('reindexes remaining tasks in same column', () => {
      const t1 = addTask({ title: 'T1', prompt: 'p' })!;
      const t2 = addTask({ title: 'T2', prompt: 'p' })!;
      const t3 = addTask({ title: 'T3', prompt: 'p' })!;
      deleteTask(t2.id);
      const tasks = getTasksForColumn('col-backlog');
      expect(tasks).toHaveLength(2);
      expect(tasks[0].id).toBe(t1.id);
      expect(tasks[0].order).toBe(0);
      expect(tasks[1].id).toBe(t3.id);
      expect(tasks[1].order).toBe(1);
    });
  });

  describe('moveTask', () => {
    it('moves task between columns', () => {
      const task = addTask({ title: 'T', prompt: 'p' })!;
      expect(task.columnId).toBe('col-backlog');
      moveTask(task.id, 'col-running', 0);
      const board = getBoard()!;
      const moved = board.tasks.find(t => t.id === task.id);
      expect(moved!.columnId).toBe('col-running');
      expect(moved!.order).toBe(0);
    });

    it('moves task within same column (reorder)', () => {
      addTask({ title: 'T1', prompt: 'p' });
      addTask({ title: 'T2', prompt: 'p' });
      const t3 = addTask({ title: 'T3', prompt: 'p' })!;
      // Move t3 to position 0
      moveTask(t3.id, 'col-backlog', 0);
      const tasks = getTasksForColumn('col-backlog');
      expect(tasks[0].id).toBe(t3.id);
      expect(tasks[0].order).toBe(0);
    });

    it('reindexes source column after move', () => {
      addTask({ title: 'T1', prompt: 'p' });
      const t2 = addTask({ title: 'T2', prompt: 'p' })!;
      addTask({ title: 'T3', prompt: 'p' });
      moveTask(t2.id, 'col-running', 0);
      const backlogTasks = getTasksForColumn('col-backlog');
      expect(backlogTasks).toHaveLength(2);
      expect(backlogTasks[0].order).toBe(0);
      expect(backlogTasks[1].order).toBe(1);
    });

    it('handles move to empty column', () => {
      const task = addTask({ title: 'T', prompt: 'p' })!;
      moveTask(task.id, 'col-done', 0);
      const doneTasks = getTasksForColumn('col-done');
      expect(doneTasks).toHaveLength(1);
      expect(doneTasks[0].order).toBe(0);
    });

    it('handles move to position 0 (prepend)', () => {
      addTask({ title: 'Existing', prompt: 'p', columnId: 'col-running' });
      const task = addTask({ title: 'New', prompt: 'p' })!;
      moveTask(task.id, 'col-running', 0);
      const tasks = getTasksForColumn('col-running');
      expect(tasks[0].id).toBe(task.id);
    });

    it('rejects move to non-existent column', () => {
      const task = addTask({ title: 'Test', prompt: 'p' })!;
      moveTask(task.id, 'non-existent-column', 0);
      expect(task.columnId).toBe('col-backlog'); // unchanged
    });

    it('reports a committed move as true (I4: callers can tell commit from refusal)', () => {
      const task = addTask({ title: 'T', prompt: 'p' })!;
      expect(moveTask(task.id, 'col-running', 0)).toBe(true);
      expect(moveTask(task.id, 'nope', 0)).toBe(false);
    });
  });

  // team-lead-persona-plan M2b / increment I4. The gate is one predicate in front of
  // the single card-landing choke point (moveTask) plus the modal's column write
  // (updateTask), so the suite pins the predicate's whole decision table once, and
  // the refusal's user-notice (a refusal is never silent).
  describe('lead Done-gate (I4)', () => {
    const note = (verdict: LeadReviewNote['verdict'], sessionId = 'sess-1'): LeadReviewNote => ({
      v: 1, sessionId, verdict, summary: 'done fine', createdAt: 1,
    });

    /** Opt the board in and give the project an enabled lead. */
    function gateOn(leadEnabled = true): ProjectRecord {
      const project = appState.activeProject!;
      project.board!.leadGate = true;
      project.lead = { name: 'Lead', charter: 'c', enabled: leadEnabled };
      return project;
    }

    // addTask builds the card from a fixed field list (it never carries a session
    // verdict), so a card that has RUNNED is written through updateTask — the same
    // route board-session-sync/lead-review use.
    function runCard(extra: Partial<BoardTask>): BoardTask {
      const task = addTask({ title: 'T', prompt: 'p', columnId: extra.columnId })!;
      updateTask(task.id, extra);
      return task;
    }

    const noticeText = (): string => String(vi.mocked(showBoardNotice).mock.calls[0]?.[0] ?? '');

    it('refuses an unreviewed card into the terminal column and says why', () => {
      gateOn();
      const task = runCard({ sessionId: 'sess-1' });
      expect(moveTask(task.id, 'col-done', 0)).toBe(false);
      expect(task.columnId).toBe('col-backlog');
      expect(showBoardNotice).toHaveBeenCalledTimes(1);
      expect(noticeText()).toBe(t('board.leadGate.refusalUnreviewed'));
    });

    it('refuses a flagged card and names the flag, not the missing review', () => {
      gateOn();
      const task = runCard({ sessionId: 'sess-1', leadReview: note('flagged') });
      expect(moveTask(task.id, 'col-done', 0)).toBe(false);
      expect(task.columnId).toBe('col-backlog');
      expect(noticeText()).toBe(t('board.leadGate.refusalFlagged'));
    });

    it('lets a lead-approved card into Done', () => {
      gateOn();
      const task = runCard({ sessionId: 'sess-1', leadReview: note('approved') });
      expect(moveTask(task.id, 'col-done', 0)).toBe(true);
      expect(task.columnId).toBe('col-done');
      expect(showBoardNotice).not.toHaveBeenCalled();
    });

    it('moves a manual card (no session ever ran) freely — nothing to review', () => {
      gateOn();
      const task = addTask({ title: 'T', prompt: 'p' })!;
      expect(moveTask(task.id, 'col-done', 0)).toBe(true);
      expect(task.columnId).toBe('col-done');
    });

    it('gates a post-restart card by cliSessionId (load clears sessionId)', () => {
      gateOn();
      const task = runCard({ cliSessionId: 'cli-1' });
      expect(isLeadGateBlocked(task, 'col-done')).toBe(true);
      expect(moveTask(task.id, 'col-done', 0)).toBe(false);
    });

    it('is inert with leadGate off, and with the gate on but no enabled lead (zero delta)', () => {
      const project = appState.activeProject!;
      project.lead = { name: 'Lead', charter: 'c', enabled: true };
      const ungated = runCard({ sessionId: 'sess-1' });
      expect(moveTask(ungated.id, 'col-done', 0)).toBe(true);

      // Gate on, lead absent entirely.
      delete project.lead;
      project.board!.leadGate = true;
      const leadless = runCard({ sessionId: 'sess-2' });
      expect(moveTask(leadless.id, 'col-done', 0)).toBe(true);

      // Gate on, lead present but disabled.
      project.lead = { name: 'Lead', charter: 'c', enabled: false };
      const disabled = runCard({ sessionId: 'sess-3' });
      expect(moveTask(disabled.id, 'col-done', 0)).toBe(true);
      expect(showBoardNotice).not.toHaveBeenCalled();
    });

    it('gates only terminal landings: Active/none columns and Done-internal reorders stay free', () => {
      gateOn();
      const task = runCard({ sessionId: 'sess-1' });
      expect(moveTask(task.id, 'col-running', 0)).toBe(true);
      expect(moveTask(task.id, 'col-backlog', 0)).toBe(true);
      // Land it on an approval, then flag it: a reorder inside Done is not a landing.
      task.leadReview = note('approved');
      expect(moveTask(task.id, 'col-done', 0)).toBe(true);
      task.leadReview = note('flagged');
      expect(moveTask(task.id, 'col-done', 0)).toBe(true);
      expect(showBoardNotice).not.toHaveBeenCalled();
    });

    it('gates the project named by projectId, not whichever project is focused', () => {
      const gatedProject = gateOn();
      const task = runCard({ sessionId: 'sess-9', columnId: 'col-running' });

      // An ungated project takes focus; the gated card is still refused by its own id.
      const other = appState.addProject('Other', '/other');
      other.board = {
        columns: [
          { id: 'o-backlog', title: 'Backlog', order: 0, behavior: 'inbox' },
          { id: 'o-done', title: 'Done', order: 1, behavior: 'terminal' },
        ],
        tasks: [],
      };
      appState.setActiveProject(other.id);
      expect(moveTask(task.id, 'col-done', 0, gatedProject.id)).toBe(false);
      expect(task.columnId).toBe('col-running');

      // A card that ran on the ungated focused project moves freely (no gate, no lead).
      const free = addTask({ title: 'O', prompt: 'p', columnId: 'o-backlog' })!;
      updateTask(free.id, { sessionId: 'sess-x' });
      expect(moveTask(free.id, 'o-done', 0)).toBe(true);
      expect(free.columnId).toBe('o-done');
    });

    it('drops a gated column write from updateTask (the modal picker) and keeps the rest of the save', () => {
      gateOn();
      const task = runCard({ sessionId: 'sess-1' });
      updateTask(task.id, { title: 'Renamed', columnId: 'col-done' });
      expect(task.title).toBe('Renamed');
      expect(task.columnId).toBe('col-backlog');
      expect(noticeText()).toBe(t('board.leadGate.refusalUnreviewed'));
    });

    it('leaves every non-column updateTask write untouched (zero delta for verdict/session sync)', () => {
      gateOn();
      const task = runCard({ sessionId: 'sess-1' });
      updateTask(task.id, { leadReview: note('approved') });
      expect(task.leadReview?.verdict).toBe('approved');
      updateTask(task.id, { cliSessionId: 'cli-1' });
      expect(task.cliSessionId).toBe('cli-1');
      expect(showBoardNotice).not.toHaveBeenCalled();
    });

    it('setLeadGate writes the key on and deletes it off (an ungated board serializes as before I4)', () => {
      const board = getBoard()!;
      setLeadGate(true);
      expect(board.leadGate).toBe(true);
      setLeadGate(false);
      expect('leadGate' in board).toBe(false);
    });

    it('isLeadGateBlocked is inert without a board', () => {
      const project = appState.activeProject!;
      const task = runCard({ sessionId: 'sess-1' });
      delete project.board;
      expect(isLeadGateBlocked(task, 'col-done')).toBe(false);
    });
  });

  describe('column operations', () => {
    it('addColumn inserts with correct order', () => {
      const col = addColumn('Custom');
      expect(col).toBeDefined();
      expect(col!.order).toBe(4);
      expect(col!.behavior).toBe('none');
    });

    it('renameColumn updates title', () => {
      renameColumn('col-ready', 'In Progress');
      const board = getBoard()!;
      const col = board.columns.find(c => c.id === 'col-ready');
      expect(col!.title).toBe('In Progress');
    });

    it('deleteColumn moves orphaned tasks to inbox', () => {
      const custom = addColumn('Custom')!;
      addTask({ title: 'T', prompt: 'p', columnId: custom.id });
      deleteColumn(custom.id);
      const board = getBoard()!;
      expect(board.columns.find(c => c.id === custom.id)).toBeUndefined();
      const backlogTasks = getTasksForColumn('col-backlog');
      expect(backlogTasks).toHaveLength(1);
    });

    it('a background project keeps its tasks: its own inbox, not the active one', () => {
      const other = appState.projects[0];
      const custom = addColumn('Custom')!;
      addTask({ title: 'T', prompt: 'p', columnId: custom.id });
      const active = appState.addProject('Active', '/active');
      active.board = { columns: [{ id: 'active-inbox', title: 'Backlog', order: 0, behavior: 'inbox' }], tasks: [] };
      deleteColumn(custom.id, other.id);
      expect(other.board!.tasks.map((t) => t.columnId)).toEqual(['col-backlog']);
      expect(addTask({ title: 'U', prompt: 'p' }, other.id)!.columnId).toBe('col-backlog');
    });

    it('deleteColumn prevents deleting behavior columns', () => {
      deleteColumn('col-backlog'); // inbox behavior
      const board = getBoard()!;
      expect(board.columns.find(c => c.id === 'col-backlog')).toBeDefined();
    });

    it('reorderColumns updates order fields', () => {
      reorderColumns(['col-done', 'col-running', 'col-ready', 'col-backlog']);
      const board = getBoard()!;
      const done = board.columns.find(c => c.id === 'col-done');
      const backlog = board.columns.find(c => c.id === 'col-backlog');
      expect(done!.order).toBe(0);
      expect(backlog!.order).toBe(3);
    });
  });

  describe('lookups', () => {
    it('getTaskBySessionId finds linked task', () => {
      const task = addTask({ title: 'T', prompt: 'p' })!;
      updateTask(task.id, { sessionId: 'sess-1' });
      const found = getTaskBySessionId('sess-1');
      expect(found).toBeDefined();
      expect(found!.id).toBe(task.id);
    });

    it('getTaskByCliSessionId finds by persistent id', () => {
      const task = addTask({ title: 'T', prompt: 'p' })!;
      updateTask(task.id, { cliSessionId: 'cli-sess-1' });
      const found = getTaskByCliSessionId('cli-sess-1');
      expect(found).toBeDefined();
      expect(found!.id).toBe(task.id);
    });

    it('getTasksForColumn returns sorted tasks', () => {
      addTask({ title: 'T1', prompt: 'p' });
      addTask({ title: 'T2', prompt: 'p' });
      addTask({ title: 'T3', prompt: 'p' });
      const tasks = getTasksForColumn('col-backlog');
      expect(tasks).toHaveLength(3);
      expect(tasks[0].order).toBeLessThan(tasks[1].order);
      expect(tasks[1].order).toBeLessThan(tasks[2].order);
    });
  });

  describe('tag operations (v2 stubs)', () => {
    it('addTag creates a tag with auto-assigned color', () => {
      const tag = addTag('feature');
      expect(tag).toBeDefined();
      expect(tag!.name).toBe('feature');
      expect(tag!.color).toBe('blue');
    });

    it('addTag normalizes name to lowercase', () => {
      const tag = addTag('  BUG  ');
      expect(tag!.name).toBe('bug');
    });

    it('removeTag strips from all tasks', () => {
      addTag('bug');
      const task = addTask({ title: 'T', prompt: 'p' })!;
      updateTask(task.id, { tags: ['bug'] });
      removeTag('bug');
      const board = getBoard()!;
      expect(board.tags).toHaveLength(0);
      const updated = board.tasks.find(t => t.id === task.id);
      expect(updated!.tags).toEqual([]);
    });

    it('updateTagColor changes color', () => {
      addTag('feature', 'blue');
      updateTagColor('feature', 'red');
      const board = getBoard()!;
      expect(board.tags![0].color).toBe('red');
    });
  });

  describe('tag-to-task operations', () => {
    it('adds a tag to a task and auto-creates in palette', () => {
      const task = addTask({ title: 'Test', prompt: 'p' })!;
      addTagToTask(task.id, 'frontend');
      const updated = getBoard()!.tasks.find(t => t.id === task.id);
      expect(updated!.tags).toEqual(['frontend']);
      expect(getBoard()!.tags).toContainEqual({ name: 'frontend', color: expect.any(String) });
    });

    it('does not duplicate tags on a task', () => {
      const task = addTask({ title: 'Test', prompt: 'p' })!;
      addTagToTask(task.id, 'bug');
      addTagToTask(task.id, 'bug');
      expect(task.tags).toEqual(['bug']);
    });

    it('removes a tag from a task', () => {
      const task = addTask({ title: 'Test', prompt: 'p' })!;
      addTagToTask(task.id, 'bug');
      addTagToTask(task.id, 'feature');
      removeTagFromTask(task.id, 'bug');
      expect(task.tags).toEqual(['feature']);
    });

    it('getTagColor returns the assigned color', () => {
      addTag('urgent', 'red');
      expect(getTagColor('urgent')).toBe('red');
    });

    it('getTagColor returns gray for unknown tags', () => {
      expect(getTagColor('nonexistent')).toBe('gray');
    });

    it('getTagCount counts tasks with that tag', () => {
      const t1 = addTask({ title: 'T1', prompt: 'p' })!;
      const t2 = addTask({ title: 'T2', prompt: 'p' })!;
      addTagToTask(t1.id, 'shared');
      addTagToTask(t2.id, 'shared');
      expect(getTagCount('shared')).toBe(2);
    });
  });


  describe('growth caps (C5G-08)', () => {
    it('refuses tasks past MAX_BOARD_TASKS', () => {
      const board = getBoard()!;
      board.tasks.push(...Array.from({ length: MAX_BOARD_TASKS }, (_, i) => ({
        id: `t-${i}`, title: 't', prompt: '', columnId: 'col-backlog', order: i,
        createdAt: 1, updatedAt: 1,
      })));
      expect(addTask({ title: 'One too many', prompt: 'p' })).toBeUndefined();
      expect(board.tasks).toHaveLength(MAX_BOARD_TASKS);
    });

    it('refuses columns past MAX_BOARD_COLUMNS', () => {
      const board = getBoard()!;
      board.columns.push(...Array.from({ length: MAX_BOARD_COLUMNS - board.columns.length }, (_, i) => ({
        id: `c-extra-${i}`, title: 'c', order: 100 + i, behavior: 'none' as const,
      })));
      expect(addColumn('One too many')).toBeUndefined();
      expect(board.columns).toHaveLength(MAX_BOARD_COLUMNS);
      // An existing column id is untouched; ordering shift never ran.
      expect(board.columns.every(c => c.order < 100 + MAX_BOARD_COLUMNS)).toBe(true);
    });

    it('refuses new tags past MAX_BOARD_TAGS but keeps duplicates resolving', () => {
      const board = getBoard()!;
      board.tags = Array.from({ length: MAX_BOARD_TAGS }, (_, i) => ({ name: `tag-${i}`, color: 'blue' }));
      vi.mocked(showBoardNotice).mockClear();
      expect(addTag('One too many')).toBeUndefined();
      expect(showBoardNotice).toHaveBeenCalledWith(expect.stringContaining(String(MAX_BOARD_TAGS)));
      expect(board.tags).toHaveLength(MAX_BOARD_TAGS);
      expect(addTag('tag-0')).toEqual({ name: 'tag-0', color: 'blue' });
    });
  });
});

describe('OPEN-208 project-scoped board mutators', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    uuidCounter = 0;
    _resetForTesting();
    const active = appState.addProject('Active', '/active');
    active.board = {
      columns: [{ id: 'a-col', title: 'A', order: 0, behavior: 'inbox' as const }],
      tasks: [],
    };
    const other = appState.addProject('Other', '/other');
    other.board = {
      columns: [
        { id: 'b-col', title: 'B', order: 0, behavior: 'inbox' as const },
        { id: 'b-run', title: 'Run', order: 1, behavior: 'active' as const },
      ],
      tasks: [],
    };
    appState.setActiveProject(active.id);
  });

  it('mutators with projectId write that project, never the active one', () => {
    const active = appState.projects.find(p => p.name === 'Active')!;
    const other = appState.projects.find(p => p.name === 'Other')!;
    const created = addTask({ title: 'T', prompt: 'p', columnId: 'b-col' }, other.id);
    expect(created).toBeDefined();
    expect(getBoard(other.id)!.tasks).toHaveLength(1);
    expect(getBoard(active.id)!.tasks).toHaveLength(0);
    addColumn('New', undefined, other.id);
    expect(getBoard(other.id)!.columns.some(c => c.title === 'New')).toBe(true);
    expect(getBoard(active.id)!.columns.some(c => c.title === 'New')).toBe(false);
    addTagToTask(created!.id, 'tag', other.id);
    expect(getBoard(other.id)!.tasks[0].tags).toEqual(['tag']);
    deleteTask(created!.id, other.id);
    expect(getBoard(other.id)!.tasks).toHaveLength(0);
    expect(getBoard(active.id)!.tasks).toHaveLength(0);
  });
});
