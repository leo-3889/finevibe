// @vitest-environment jsdom
// board-task-modal.ts is the Kanban create/edit dialog. It is mostly DOM
// injection on top of modal.ts: three FieldDef rows plus a tag editor, a
// provider select, a provider-scoped profile select, an assignee select and a
// plan-mode checkbox, all of which interact (assigning a member hides two of
// them; changing the provider rebuilds the third). The tests drive the real
// modal.ts + custom-select so what is asserted is what the user sees and what
// lands in board-state, not the injection order.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoardColumn, BoardData, BoardTask, Profile, TeamMember } from '../../../shared/types.js';

// modal.ts captures the shared overlay at module load; mirror index.html.
document.body.innerHTML = `
  <div id="modal-overlay" class="hidden">
    <div class="modal">
      <div id="modal-title"></div>
      <div id="modal-body"></div>
      <div id="modal-actions">
        <button id="modal-cancel" class="btn-secondary">Cancel</button>
        <button id="modal-confirm" class="btn-primary">Create</button>
      </div>
    </div>
  </div>`;

vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { cb(0); return 1; });
Element.prototype.scrollIntoView = vi.fn();

const h = vi.hoisted(() => ({
  board: null as BoardData | null,
  providerMetas: [] as { id: string; displayName: string }[],
  loadAvailability: vi.fn(),
  planSupported: true,
  planPreference: true,
  profiles: [] as Profile[],
  teamMembers: [] as TeamMember[],
  pinnedProfile: null as Profile | null,
  activeProject: null as { defaultProvider?: string; defaultProfileId?: string } | null,
  preferences: {} as Record<string, unknown>,
  addTask: vi.fn(),
  updateTask: vi.fn(),
  addTag: vi.fn((name: string): { name: string; color: string } | undefined => ({ name, color: 'blue' })),
  runTask: vi.fn(),
}));

vi.mock('../../board-state.js', () => ({
  getBoard: () => h.board,
  addTask: h.addTask,
  updateTask: h.updateTask,
  addTag: h.addTag,
  getTagColor: (name: string) => `color-${name}`,
}));

vi.mock('../../provider-availability.js', () => ({
  getAvailableProviderMetas: () => h.providerMetas,
  loadProviderAvailability: h.loadAvailability,
}));

vi.mock('../../state/specialized-sessions.js', () => ({
  isPlanModeSupported: () => h.planSupported,
  resolvePlanModePreference: () => h.planPreference,
}));

vi.mock('../../state/team-state.js', () => ({
  resolvePinnedTeamProfile: () => h.pinnedProfile,
}));

vi.mock('./board-card.js', () => ({ runTask: h.runTask }));

vi.mock('../../log.js', () => ({ rlog: vi.fn() }));

vi.mock('../../state.js', () => ({
  appState: {
    get activeProject() { return h.activeProject; },
    get preferences() { return h.preferences; },
    get profiles() { return h.profiles; },
    getTeamMembers: () => h.teamMembers,
    getTeamMemberById: (id: string) => h.teamMembers.find((m) => m.id === id) ?? null,
  },
}));

const { showTaskModal } = await import('./board-task-modal.js');
const { closeModal } = await import('../modal.js');

const COLUMNS: BoardColumn[] = [
  { id: 'c-backlog', title: 'Backlog', order: 2, behavior: 'none' },
  { id: 'c-inbox', title: 'Inbox', order: 0, behavior: 'inbox' },
  { id: 'c-active', title: 'Active', order: 1, behavior: 'active' },
];

function board(over: Partial<BoardData> = {}): BoardData {
  return { columns: COLUMNS, tasks: [], tags: [], ...over };
}

function task(over: Partial<BoardTask> = {}): BoardTask {
  return {
    id: 't1', title: 'Ship it', prompt: 'do the thing', columnId: 'c-inbox',
    order: 0, createdAt: 0, updatedAt: 0, ...over,
  };
}

function profile(id: string, providerId: string, name = id): Profile {
  return { id, name, providerId: providerId as Profile['providerId'], configDir: `/p/${id}`, managed: true, createdAt: 0 };
}

function member(id: string, name = id): TeamMember {
  return {
    id, name, role: 'dev', systemPrompt: '', source: 'custom',
    createdAt: 0, updatedAt: 0,
  };
}

const overlay = (): HTMLElement => document.getElementById('modal-overlay')!;
const body = (): HTMLElement => document.getElementById('modal-body')!;
const isOpen = (): boolean => !overlay().classList.contains('hidden');

/** The `.modal-field` row wrapping a modal control. `elementId` is the DOM id
 *  (`modal-taskTitle` for a FieldDef row, `taskProvider` for an injected select). */
function field(elementId: string): HTMLElement | null {
  return (document.getElementById(elementId)?.closest('.modal-field') as HTMLElement | null) ?? null;
}

function labelOf(elementId: string): string {
  return field(elementId)?.querySelector('label')?.textContent ?? '';
}

/** The injected `.modal-field` rows carry no id, so they are found by their
 *  visible label (the provider / profile / assignee / tags rows). */
function fieldByLabel(text: string): HTMLElement {
  for (const label of body().querySelectorAll<HTMLElement>('.modal-field > label')) {
    if (label.textContent === text) return label.parentElement as HTMLElement;
  }
  throw new Error(`no modal field labelled "${text}"`);
}

/** The hidden input a custom-select writes its value into. */
function selectValue(id: string): string {
  return (document.getElementById(id) as HTMLInputElement | null)?.value ?? '';
}

function selectOptions(id: string): { value: string; label: string }[] {
  const dropdown = document.getElementById(id)!.parentElement!.querySelector('.custom-select-dropdown')!;
  const out: { value: string; label: string }[] = [];
  for (const item of dropdown.querySelectorAll<HTMLElement>('.custom-select-item')) {
    out.push({ value: item.dataset.value ?? '', label: item.textContent ?? '' });
  }
  return out;
}

function pick(id: string, value: string): void {
  const dropdown = document.getElementById(id)!.parentElement!.querySelector('.custom-select-dropdown')!;
  for (const item of dropdown.querySelectorAll<HTMLElement>('.custom-select-item')) {
    if (item.dataset.value === value) { item.click(); return; }
  }
  throw new Error(`no option ${value} in ${id}`);
}

function planCheckbox(): HTMLInputElement {
  return body().querySelector('.modal-field-checkbox input[type="checkbox"]') as HTMLInputElement;
}

function tagInput(): HTMLInputElement {
  return body().querySelector('.board-modal-tag-input') as HTMLInputElement;
}

function tagPills(): HTMLElement[] {
  return [...body().querySelectorAll<HTMLElement>('.modal-tag-pill')];
}

function autocomplete(): HTMLElement {
  return body().querySelector('.tag-autocomplete') as HTMLElement;
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

/** Click Create/Update and let the (async) confirm handler settle. */
async function submit(): Promise<void> {
  document.getElementById('modal-confirm')!.click();
  await flush();
}

function lastAddTask(): Record<string, unknown> {
  return h.addTask.mock.calls.at(-1)?.[0] as Record<string, unknown>;
}

function lastUpdate(): [string, Record<string, unknown>] {
  return h.updateTask.mock.calls.at(-1) as [string, Record<string, unknown>];
}

beforeEach(() => {
  vi.clearAllMocks();
  closeModal();
  h.board = board();
  h.providerMetas = [{ id: 'claude', displayName: 'Claude Code' }, { id: 'codex', displayName: 'Codex CLI' }];
  h.loadAvailability.mockReset().mockResolvedValue(undefined);
  h.planSupported = true;
  h.planPreference = true;
  h.profiles = [];
  h.teamMembers = [];
  h.pinnedProfile = null;
  h.activeProject = null;
  h.preferences = {};
});

afterEach(() => {
  vi.useRealTimers();
});

describe('showTaskModal - gating and scaffolding', () => {
  it('does nothing when there is no board', () => {
    h.board = null;
    showTaskModal('create');
    expect(isOpen()).toBe(false);
    expect(body().innerHTML).toBe('');
  });

  it('opens the create dialog with prefilled-empty fields and the Create label', () => {
    showTaskModal('create');
    expect(isOpen()).toBe(true);
    expect(document.getElementById('modal-title')!.textContent).toBe('New Task');
    expect(document.getElementById('modal-confirm')!.textContent).toBe('Create');
    expect((document.getElementById('modal-taskTitle') as HTMLInputElement).value).toBe('');
    expect((document.getElementById('modal-prompt') as HTMLTextAreaElement).value).toBe('');
    expect(labelOf('modal-taskTitle')).toBe('Title');
    // Create mode has no column picker.
    expect(field('modal-columnId')).toBeNull();
  });

  it('seeds the fields from the prefill in create mode', () => {
    showTaskModal('create', undefined, undefined, {
      title: 'From prefill', prompt: 'prompt text', notes: 'note text', tags: ['bug'],
    });
    expect((document.getElementById('modal-taskTitle') as HTMLInputElement).value).toBe('From prefill');
    expect((document.getElementById('modal-prompt') as HTMLTextAreaElement).value).toBe('prompt text');
    expect((document.getElementById('modal-notes') as HTMLTextAreaElement).value).toBe('note text');
    expect(tagPills().map((el) => el.textContent)).toEqual(['bug×']);
  });

  it('opens the edit dialog titled Edit Task with an Update button', () => {
    showTaskModal('edit', task());
    expect(document.getElementById('modal-title')!.textContent).toBe('Edit Task');
    expect(document.getElementById('modal-confirm')!.textContent).toBe('Update');
    expect((document.getElementById('modal-taskTitle') as HTMLInputElement).value).toBe('Ship it');
  });
});

describe('showTaskModal - create submit', () => {
  it('blocks an empty title and keeps the dialog open', async () => {
    showTaskModal('create');
    (document.getElementById('modal-taskTitle') as HTMLInputElement).value = '   ';
    await submit();
    expect(body().querySelector('#modal-error-taskTitle')?.textContent).toBe('Title is required');
    expect(h.addTask).not.toHaveBeenCalled();
    expect(isOpen()).toBe(true);
  });

  it('trims the text fields and drops empty notes/tags', async () => {
    showTaskModal('create');
    (document.getElementById('modal-taskTitle') as HTMLInputElement).value = '  Fix the bug  ';
    (document.getElementById('modal-prompt') as HTMLTextAreaElement).value = '  steps  ';
    (document.getElementById('modal-notes') as HTMLTextAreaElement).value = '   ';
    await submit();
    expect(lastAddTask()).toMatchObject({
      title: 'Fix the bug', prompt: 'steps', notes: undefined, tags: undefined,
    });
    expect(isOpen()).toBe(false);
  });

  it('lands the task in the inbox column by default', async () => {
    showTaskModal('create');
    (document.getElementById('modal-taskTitle') as HTMLInputElement).value = 'T';
    await submit();
    expect(lastAddTask().columnId).toBe('c-inbox');
  });

  it('prefers an explicit default column over the inbox column', async () => {
    showTaskModal('create', undefined, 'c-active');
    (document.getElementById('modal-taskTitle') as HTMLInputElement).value = 'T';
    await submit();
    expect(lastAddTask().columnId).toBe('c-active');
  });

  it('falls back to the first column when the board has no inbox', async () => {
    h.board = board({ columns: [{ id: 'c-only', title: 'Only', order: 0, behavior: 'none' }] });
    showTaskModal('create');
    (document.getElementById('modal-taskTitle') as HTMLInputElement).value = 'T';
    await submit();
    expect(lastAddTask().columnId).toBe('c-only');
  });

  it('carries the resolved provider and a chosen profile onto the new task', async () => {
    h.activeProject = { defaultProvider: 'codex' };
    h.profiles = [profile('p-codex', 'codex', 'Work')];
    showTaskModal('create');
    pick('taskProfile', 'p-codex');
    (document.getElementById('modal-taskTitle') as HTMLInputElement).value = 'T';
    planCheckbox().checked = false;
    await submit();
    expect(lastAddTask()).toMatchObject({
      providerId: 'codex', profileId: 'p-codex', assigneeId: undefined, planMode: false,
    });
  });
});

describe('showTaskModal - provider resolution', () => {
  it('falls back to claude when nothing else names a provider', () => {
    showTaskModal('create');
    expect(selectValue('taskProvider')).toBe('claude');
  });

  it('prefers the task provider over project and global defaults', () => {
    h.activeProject = { defaultProvider: 'codex' };
    h.preferences = { defaultProvider: 'gemini' };
    showTaskModal('edit', task({ providerId: 'claude' }));
    expect(selectValue('taskProvider')).toBe('claude');
  });

  it('uses the project default when the task pins none', () => {
    h.activeProject = { defaultProvider: 'codex' };
    h.preferences = { defaultProvider: 'gemini' };
    showTaskModal('edit', task());
    expect(selectValue('taskProvider')).toBe('codex');
  });

  it('uses the global default when the project pins none', () => {
    h.providerMetas = [{ id: 'claude', displayName: 'Claude Code' }, { id: 'gemini', displayName: 'Gemini CLI' }];
    h.preferences = { defaultProvider: 'gemini' };
    showTaskModal('edit', task());
    expect(selectValue('taskProvider')).toBe('gemini');
  });

  it('shows a loading option and rebuilds the list once availability resolves', async () => {
    h.providerMetas = [];
    const gate = { resolve: null as null | (() => void) };
    h.loadAvailability.mockImplementation(() => new Promise<void>((resolve) => { gate.resolve = resolve; }));

    showTaskModal('create');
    expect(selectOptions('taskProvider')).toEqual([{ value: 'claude', label: 'Loading…' }]);

    h.providerMetas = [{ id: 'claude', displayName: 'Claude Code' }, { id: 'pi', displayName: 'Pi' }];
    gate.resolve?.();
    await flush();
    await flush();
    expect(selectOptions('taskProvider')).toEqual([
      { value: 'claude', label: 'Claude Code' },
      { value: 'pi', label: 'Pi' },
    ]);
  });

  it('leaves the loading option in place when availability comes back empty', async () => {
    h.providerMetas = [];
    showTaskModal('create');
    await flush();
    expect(selectOptions('taskProvider')).toEqual([{ value: 'claude', label: 'Loading…' }]);
  });
});

describe('showTaskModal - plan mode', () => {
  it('seeds a new task from the per-provider preference', () => {
    h.planPreference = false;
    showTaskModal('create');
    expect(planCheckbox().checked).toBe(false);
  });

  it('keeps an existing task\'s stored plan mode over the preference', () => {
    h.planPreference = false;
    showTaskModal('edit', task({ planMode: true }));
    expect(planCheckbox().checked).toBe(true);
  });

  it('disables and clears the checkbox for a provider without plan mode', () => {
    h.planSupported = false;
    showTaskModal('create');
    expect(planCheckbox().disabled).toBe(true);
    expect(planCheckbox().checked).toBe(false);
    expect(planCheckbox().closest('label')!.title).toBe('Provider does not support plan mode');
  });

  it('re-evaluates availability when the provider changes', () => {
    h.providerMetas = [
      { id: 'claude', displayName: 'Claude Code' },
      { id: 'codex', displayName: 'Codex CLI' },
    ];
    h.planSupported = true;
    showTaskModal('create');
    expect(planCheckbox().disabled).toBe(false);

    h.planSupported = false;
    pick('taskProvider', 'codex');
    expect(planCheckbox().disabled).toBe(true);
    expect(planCheckbox().checked).toBe(false);

    h.planSupported = true;
    pick('taskProvider', 'claude');
    expect(planCheckbox().disabled).toBe(false);
    expect(planCheckbox().closest('label')!.title).toBe('');
  });

  it('saves the checkbox state', async () => {
    showTaskModal('create');
    (document.getElementById('modal-taskTitle') as HTMLInputElement).value = 'T';
    planCheckbox().checked = false;
    await submit();
    expect(lastAddTask().planMode).toBe(false);
  });
});

describe('showTaskModal - tag editor', () => {
  it('registers and renders a tag typed with Enter', async () => {
    h.board = board({ tags: [{ name: 'bug', color: 'red' }] });
    showTaskModal('create');
    const input = tagInput();
    input.value = ' urgent ';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await flush();
    expect(h.addTag).toHaveBeenCalledWith('urgent', undefined, undefined);
    expect(tagPills()).toHaveLength(1);
    expect(tagPills()[0].dataset.color).toBe('color-urgent');
    expect(input.value).toBe('');
    expect(autocomplete().style.display).toBe('none');
  });

  it('keeps the typed text and saves no tag when the palette is full', async () => {
    h.board = board({ tags: [] });
    showTaskModal('create', undefined, undefined, { tags: ['old'] });
    h.addTag.mockReturnValue(undefined);
    try {
      const input = tagInput();
      input.value = 'extra';
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      expect(input.value).toBe('extra');
      expect(tagPills()).toHaveLength(1);
      (document.getElementById('modal-taskTitle') as HTMLInputElement).value = 'T';
      await submit();
      expect(lastAddTask().tags).toBeUndefined();
    } finally {
      h.addTag.mockImplementation((name: string) => ({ name, color: 'blue' }));
    }
  });

  it('does not add a duplicate tag', () => {
    h.board = board({ tags: [] });
    showTaskModal('create', undefined, undefined, { tags: ['bug'] });
    const input = tagInput();
    input.value = 'bug';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(tagPills()).toHaveLength(1);
    expect(h.addTag).not.toHaveBeenCalled();
  });

  it('ignores Enter on an empty input', () => {
    showTaskModal('create');
    tagInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(h.addTag).not.toHaveBeenCalled();
    expect(tagPills()).toHaveLength(0);
  });

  it('suggests matching board tags, excluding ones already chosen', () => {
    h.board = board({
      tags: [
        { name: 'bug', color: 'red' }, { name: 'bugfix', color: 'red' },
        { name: 'docs', color: 'blue' },
      ],
    });
    showTaskModal('create', undefined, undefined, { tags: ['bug'] });
    const input = tagInput();
    input.value = 'bug';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const items = [...autocomplete().querySelectorAll('.tag-autocomplete-item')];
    expect(items.map((el) => el.textContent)).toEqual(['bugfix']);
    expect(autocomplete().style.display).toBe('block');
  });

  it('caps the suggestion list at five', () => {
    const tags = [];
    for (let i = 0; i < 8; i++) tags.push({ name: `tag${i}`, color: 'red' });
    h.board = board({ tags });
    showTaskModal('create');
    const input = tagInput();
    input.value = 'tag';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect(autocomplete().querySelectorAll('.tag-autocomplete-item')).toHaveLength(5);
  });

  it('hides the list for an empty query and for no matches', () => {
    h.board = board({ tags: [{ name: 'bug', color: 'red' }] });
    showTaskModal('create');
    const input = tagInput();

    input.value = '';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect(autocomplete().style.display).toBe('none');

    input.value = 'zzz';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect(autocomplete().style.display).toBe('none');
  });

  it('adds the suggested tag on mousedown without blurring the input', () => {
    h.board = board({ tags: [{ name: 'bugfix', color: 'red' }] });
    showTaskModal('create');
    const input = tagInput();
    input.value = 'bug';
    input.dispatchEvent(new Event('input', { bubbles: true }));

    const item = autocomplete().querySelector('.tag-autocomplete-item') as HTMLElement;
    const ev = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    item.dispatchEvent(ev);

    expect(ev.defaultPrevented).toBe(true);
    expect(tagPills()).toHaveLength(1);
    expect(input.value).toBe('');
    expect(autocomplete().style.display).toBe('none');
  });

  it('shows suggestions again when the input is focused', () => {
    h.board = board({ tags: [{ name: 'bug', color: 'red' }] });
    showTaskModal('create');
    const input = tagInput();
    input.value = 'b';
    input.dispatchEvent(new Event('blur', { bubbles: true }));
    input.dispatchEvent(new Event('focus', { bubbles: true }));
    expect(autocomplete().querySelectorAll('.tag-autocomplete-item')).toHaveLength(1);
  });

  it('hides the suggestion list shortly after the input loses focus', () => {
    vi.useFakeTimers();
    h.board = board({ tags: [{ name: 'bug', color: 'red' }] });
    showTaskModal('create');
    const input = tagInput();
    input.value = 'b';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect(autocomplete().style.display).toBe('block');

    input.dispatchEvent(new Event('blur', { bubbles: true }));
    vi.advanceTimersByTime(149);
    expect(autocomplete().style.display).toBe('block');
    vi.advanceTimersByTime(2);
    expect(autocomplete().style.display).toBe('none');
  });

  it('removes a tag pill and re-renders the rest', () => {
    showTaskModal('create', undefined, undefined, { tags: ['alpha', 'beta'] });
    expect(tagPills()).toHaveLength(2);
    (tagPills()[0].querySelector('.modal-tag-remove') as HTMLElement).click();
    expect(tagPills()).toHaveLength(1);
    expect(tagPills()[0].textContent).toBe('beta×');
  });

  it('persists the tag set on save', async () => {
    showTaskModal('create', undefined, undefined, { tags: ['alpha'] });
    const input = tagInput();
    input.value = 'beta';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    (document.getElementById('modal-taskTitle') as HTMLInputElement).value = 'T';
    await submit();
    expect(lastAddTask().tags).toEqual(['alpha', 'beta']);
  });

  it('registers every tag with the palette before saving', async () => {
    showTaskModal('edit', task({ tags: ['alpha', 'beta'] }));
    await submit();
    const added = h.addTag.mock.calls.map((call) => call[0]);
    expect(added).toContain('alpha');
    expect(added).toContain('beta');
  });
});

describe('showTaskModal - edit submit', () => {
  it('writes the changed fields back to the task', async () => {
    showTaskModal('edit', task());
    (document.getElementById('modal-taskTitle') as HTMLInputElement).value = 'Renamed';
    await submit();
    const [id, updates] = lastUpdate();
    expect(id).toBe('t1');
    expect(updates).toMatchObject({ title: 'Renamed', prompt: 'do the thing', columnId: 'c-inbox' });
    expect(isOpen()).toBe(false);
  });

  it('follows the column picker when the user moves the card', async () => {
    showTaskModal('edit', task());
    expect(selectOptions('modal-columnId')).toEqual([
      { value: 'c-inbox', label: 'Inbox' },
      { value: 'c-active', label: 'Active' },
      { value: 'c-backlog', label: 'Backlog' },
    ]);
    pick('modal-columnId', 'c-backlog');
    await submit();
    expect(lastUpdate()[1].columnId).toBe('c-backlog');
  });

  it('omits columnId when no column field exists', async () => {
    showTaskModal('edit', task());
    // Remove the column row the way a board without columns would look.
    field('modal-columnId')!.remove();
    await submit();
    expect('columnId' in lastUpdate()[1]).toBe(false);
  });

  it('cancels without writing', () => {
    showTaskModal('edit', task());
    (document.getElementById('modal-taskTitle') as HTMLInputElement).value = 'nope';
    document.getElementById('modal-cancel')!.click();
    expect(isOpen()).toBe(false);
    expect(h.updateTask).not.toHaveBeenCalled();
  });

  it('closes on Escape', () => {
    showTaskModal('edit', task());
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(isOpen()).toBe(false);
  });

  it('reopens cleanly after a cancel', () => {
    showTaskModal('edit', task());
    document.getElementById('modal-cancel')!.click();
    showTaskModal('create');
    expect(isOpen()).toBe(true);
    expect(document.getElementById('modal-title')!.textContent).toBe('New Task');
    expect(body().querySelectorAll('.modal-tag-pill')).toHaveLength(0);
  });
});

describe('showTaskModal - run button (edit mode only)', () => {
  it('is absent in create mode', () => {
    showTaskModal('create');
    expect(body().querySelector('.board-modal-run-btn')).toBeNull();
    expect(document.getElementById('modal-actions')!.querySelector('.board-modal-run-btn')).toBeNull();
  });

  it('reads Run for a card that never ran', () => {
    showTaskModal('edit', task());
    const btn = document.getElementById('modal-actions')!.querySelector('.board-modal-run-btn')!;
    expect(btn.textContent).toBe('Run');
  });

  it('reads Resume when a CLI session exists but no live one', () => {
    showTaskModal('edit', task({ cliSessionId: 'cli-1' }));
    const btn = document.getElementById('modal-actions')!.querySelector('.board-modal-run-btn')!;
    expect(btn.textContent).toBe('Resume');
  });

  it('reads Focus Session while a session is live', () => {
    showTaskModal('edit', task({ sessionId: 's-1' }));
    const btn = document.getElementById('modal-actions')!.querySelector('.board-modal-run-btn')!;
    expect(btn.textContent).toBe('Focus Session');
  });

  it('saves the edits, closes and runs the task', async () => {
    const t = task({ prompt: 'original' });
    showTaskModal('edit', t);
    // OPEN-220: Run now honors the title rule; keep the stored title here and
    // exercise the prompt fallback.
    (document.getElementById('modal-taskTitle') as HTMLInputElement).value = 'Ship it';
    (document.getElementById('modal-prompt') as HTMLTextAreaElement).value = '  edited  ';
    document.getElementById('modal-actions')!.querySelector<HTMLElement>('.board-modal-run-btn')!.click();
    await flush();

    const [id, updates] = lastUpdate();
    expect(id).toBe('t1');
    // A cleared prompt falls back to the stored value; a cleared prompt is
    // not overwritten by whitespace.
    expect(updates).toMatchObject({ title: 'Ship it', prompt: 'edited' });
    expect(isOpen()).toBe(false);
    // OPEN-208: the modal was opened without a projectId (active-project
    // path), so Run rides along with undefined.
    expect(h.runTask).toHaveBeenCalledWith(t, undefined);
  });

  it('OPEN-220: Run with a cleared title errors, keeps the modal open, and saves/runs nothing', async () => {
    const t = task();
    showTaskModal('edit', t);
    (document.getElementById('modal-taskTitle') as HTMLInputElement).value = '   ';
    document.getElementById('modal-actions')!.querySelector<HTMLElement>('.board-modal-run-btn')!.click();
    await flush();

    expect(body().querySelector('#modal-error-taskTitle')?.textContent).toBe('Title is required');
    expect(isOpen()).toBe(true);
    expect(h.updateTask).not.toHaveBeenCalled();
    expect(h.runTask).not.toHaveBeenCalled();
  });

  it('is removed when the dialog closes', () => {
    showTaskModal('edit', task());
    expect(document.getElementById('modal-actions')!.querySelector('.board-modal-run-btn')).not.toBeNull();
    closeModal();
    expect(document.getElementById('modal-actions')!.querySelector('.board-modal-run-btn')).toBeNull();
  });

  it('drops a stale run button when a second dialog opens', () => {
    showTaskModal('edit', task());
    const first = document.getElementById('modal-actions')!.querySelector('.board-modal-run-btn')!;
    showTaskModal('edit', task({ id: 't2' }));
    expect(document.getElementById('modal-actions')!.querySelectorAll('.board-modal-run-btn')).toHaveLength(1);
    expect(document.getElementById('modal-actions')!.contains(first)).toBe(false);
  });
});

describe('showTaskModal - profile field', () => {
  it('hides itself when the provider has no profiles', () => {
    h.profiles = [profile('p-claude', 'claude')];
    h.providerMetas = [{ id: 'claude', displayName: 'Claude' }, { id: 'codex', displayName: 'Codex' }];
    showTaskModal('create');
    expect(fieldByLabel('Profile').style.display).toBe('');

    pick('taskProvider', 'codex');
    expect(fieldByLabel('Profile').style.display).toBe('none');
  });

  it('labels the default option with the profile it resolves to', () => {
    h.profiles = [profile('p1', 'claude', 'Default one'), profile('p2', 'claude', 'Sandbox')];
    h.activeProject = { defaultProfileId: 'p1' };
    showTaskModal('create');
    expect(selectOptions('taskProfile')).toEqual([
      { value: '', label: 'Default (Default one)' },
      { value: 'p2', label: 'Sandbox' },
    ]);
  });

  it('folds an explicit pin of the default profile into "follow default"', () => {
    h.profiles = [profile('p1', 'claude', 'Default one'), profile('p2', 'claude', 'Sandbox')];
    h.preferences = { defaultProfiles: { claude: 'p2' } };
    showTaskModal('edit', task({ profileId: 'p2' }));
    expect(selectValue('taskProfile')).toBe('');
  });

  it('keeps a pin that is not the default', () => {
    h.profiles = [profile('p1', 'claude', 'Default one'), profile('p2', 'claude', 'Sandbox')];
    h.preferences = { defaultProfiles: { claude: 'p1' } };
    showTaskModal('edit', task({ profileId: 'p2' }));
    expect(selectValue('taskProfile')).toBe('p2');
  });

  it('drops a pin that belongs to a different provider', async () => {
    h.profiles = [profile('p-claude', 'claude'), profile('p-codex', 'codex')];
    h.providerMetas = [{ id: 'claude', displayName: 'Claude' }, { id: 'codex', displayName: 'Codex' }];
    showTaskModal('create');
    (document.getElementById('modal-taskTitle') as HTMLInputElement).value = 'T';
    await submit();
    expect(lastAddTask().profileId).toBeUndefined();

    // Re-open pinned to the codex profile, then switch back to claude.
    showTaskModal('edit', task({ providerId: 'codex', profileId: 'p-codex' }));
    expect(selectValue('taskProfile')).toBe('p-codex');
    pick('taskProvider', 'claude');
    expect(selectValue('taskProfile')).toBe('');
  });

  it('does not pre-fill the resolved default onto a new task', async () => {
    h.profiles = [profile('p1', 'claude', 'Default one')];
    h.activeProject = { defaultProfileId: 'p1' };
    showTaskModal('create');
    (document.getElementById('modal-taskTitle') as HTMLInputElement).value = 'T';
    await submit();
    // Saving "Default" must stay empty so it keeps following the default.
    expect(lastAddTask().profileId).toBeUndefined();
  });

  it('saves a chosen profile', async () => {
    h.profiles = [profile('p1', 'claude', 'Default one'), profile('p2', 'claude', 'Sandbox')];
    showTaskModal('create');
    pick('taskProfile', 'p2');
    (document.getElementById('modal-taskTitle') as HTMLInputElement).value = 'T';
    await submit();
    expect(lastAddTask().profileId).toBe('p2');
  });
});

describe('showTaskModal - assignee field', () => {
  it('offers Unassigned plus every team member', () => {
    h.teamMembers = [member('m1', 'Scout'), member('m2', 'Builder')];
    showTaskModal('create');
    expect(selectOptions('taskAssignee')).toEqual([
      { value: '', label: 'Unassigned' },
      { value: 'm1', label: 'Scout' },
      { value: 'm2', label: 'Builder' },
    ]);
  });

  it('hides plan mode, the profile field and the provider pick for a pinned member', () => {
    h.teamMembers = [member('m1', 'Scout')];
    h.profiles = [profile('p1', 'claude')];
    h.pinnedProfile = profile('p1', 'claude');
    showTaskModal('create');

    pick('taskAssignee', 'm1');
    const planField = planCheckbox().closest('.modal-field') as HTMLElement;
    expect(planField.style.display).toBe('none');
    expect(fieldByLabel('Profile').style.display).toBe('none');
    // The provider pick is inert once the member pins one.
    expect(fieldByLabel('Provider').style.display).toBe('none');
  });

  it('keeps the provider pick visible for an unpinned member', () => {
    h.teamMembers = [member('m1', 'Scout')];
    h.profiles = [profile('p1', 'claude')];
    h.pinnedProfile = null;
    showTaskModal('create');
    pick('taskAssignee', 'm1');
    expect(fieldByLabel('Provider').style.display).toBe('');
  });

  it('clears the task profile while assigned and restores the fields on unassign', async () => {
    h.teamMembers = [member('m1', 'Scout')];
    h.profiles = [profile('p1', 'claude', 'Default one'), profile('p2', 'claude', 'Sandbox')];
    showTaskModal('create');
    pick('taskProfile', 'p2');
    pick('taskAssignee', 'm1');
    pick('taskAssignee', '');
    (document.getElementById('modal-taskTitle') as HTMLInputElement).value = 'T';
    await submit();
    expect(lastAddTask().profileId).toBeUndefined();
    expect(planCheckbox().closest('.modal-field')!.getAttribute('style') ?? '').not.toContain('display: none');
  });

  it('saves the assignee', async () => {
    h.teamMembers = [member('m1', 'Scout')];
    showTaskModal('create');
    pick('taskAssignee', 'm1');
    pick('taskAssignee', '');
    (document.getElementById('modal-taskTitle') as HTMLInputElement).value = 'T';
    await submit();
    expect(lastAddTask().assigneeId).toBeUndefined();

    showTaskModal('create');
    pick('taskAssignee', 'm1');
    (document.getElementById('modal-taskTitle') as HTMLInputElement).value = 'T';
    await submit();
    expect(h.addTask.mock.calls.at(-1)?.[0]).toMatchObject({ assigneeId: 'm1' });
  });

  it('renders a dangling assignee as Unassigned', () => {
    h.teamMembers = [];
    showTaskModal('edit', task({ assigneeId: 'gone' }));
    expect(selectValue('taskAssignee')).toBe('');
  });
});