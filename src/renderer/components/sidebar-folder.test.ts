// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';

// Sidebar project folders (M2-M4): render plan order (favorites -> folders ->
// rest), folder header rows with member count, inline rename (Enter/Escape/
// blur), search hiding of member-less groups, drag zones (top/bottom reorder,
// middle group, folder-header drop), and the new-project folder select.

vi.mock('./modal.js', () => ({
  showModal: vi.fn(),
  setModalError: vi.fn(),
  closeModal: vi.fn(),
  showConfirmDialog: vi.fn(),
  registerModalCleanup: vi.fn(),
}));
vi.mock('../provider-availability.js', () => ({
  loadProviderMetas: vi.fn(async () => {}),
  loadProviderAvailability: vi.fn(async () => {}),
  hasMultipleAvailableProviders: vi.fn(() => false),
  getCachedProviderMetas: vi.fn(() => []),
  getAvailableProviderMetas: vi.fn(() => []),
  getTeamChatProviderMetas: vi.fn(() => []),
  getProviderCapabilities: vi.fn(() => ({ profiles: false })),
  getProviderDisplayName: vi.fn((id: string) => id),
}));
vi.mock('./preferences-modal.js', () => ({ showPreferencesModal: vi.fn() }));
vi.mock('./file-tree.js', () => ({ renderFileTree: vi.fn(), clearProjectState: vi.fn(), closeFileTree: vi.fn(), FILE_MANAGER: 'Files' }));
vi.mock('./session-history.js', () => ({ renderSessionHistory: vi.fn(), closeSessionHistory: vi.fn(), clearProjectState: vi.fn() }));
vi.mock('./hover-card.js', () => ({ attachHoverCard: vi.fn() }));
vi.mock('./git-panel.js', () => ({ mountGitPanel: vi.fn(), closeGitPanel: vi.fn() }));
vi.mock('./project-settings.js', () => ({ promptProjectSettings: vi.fn() }));
vi.mock('../session-unread.js', () => ({ hasUnreadInProject: vi.fn(() => false), onChange: vi.fn() }));
vi.mock('../session-activity.js', () => ({ onChange: vi.fn(), STATUS_GLYPH: {}, getStatus: vi.fn(() => 'stopped') }));
vi.mock('../git-status.js', () => ({ gitChangeCount: vi.fn(() => null), onChange: vi.fn() }));
vi.mock('../discussions-badge.js', () => ({
  init: vi.fn(),
  getNewCount: vi.fn(() => 0),
  markSeen: vi.fn(),
  onChange: vi.fn(),
  DISCUSSIONS_URL: 'https://example.com/discussions',
}));

const IDS = [
  'project-list', 'btn-add-project', 'btn-preferences', 'sidebar', 'sidebar-resize-handle',
  'sidebar-discussions', 'btn-toggle-sidebar', 'sidebar-active-sessions',
];

function rowFor(projectId: string): HTMLElement {
  return document.querySelector(`.project-item[data-project-id="${projectId}"]`) as HTMLElement;
}

function folderRows(): HTMLElement[] {
  return [...document.querySelectorAll('.project-folder-row')] as HTMLElement[];
}

// jsdom rects are zero unless stubbed; dropZoneAt keeps the legacy bottom-half
// behavior for a degenerate rect, so zone tests stub an explicit rect.
function rectStub(el: HTMLElement, top: number, height: number): void {
  el.getBoundingClientRect = () =>
    ({ top, height, bottom: top + height, left: 0, right: 100, width: 100, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
}

function createTransfer() {
  let payload = '';
  return {
    effectAllowed: '',
    dropEffect: '',
    setData: (_type: string, value: string) => { payload = value; },
    getData: () => payload,
  };
}

function fireDrag(el: HTMLElement, type: string, dataTransfer: ReturnType<typeof createTransfer>, clientY = 0) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
  Object.defineProperty(event, 'clientY', { value: clientY });
  el.dispatchEvent(event);
  return event;
}

function stubShell() {
  document.body.innerHTML = '';
  for (const id of IDS) {
    const el = document.createElement('div');
    el.id = id;
    document.body.appendChild(el);
  }
  (window as unknown as { finevibe: unknown }).finevibe = {
    app: { openExternal: vi.fn() },
    store: { load: vi.fn(), save: vi.fn(async () => {}) },
    fs: {},
  };
}

// Pre-warm the sidebar import graph at collection time (vitest.config comment).
stubShell();
await import('./sidebar.js');

async function setup() {
  vi.resetModules();
  stubShell();
  const { appState } = await import('../state.js');
  const { initSidebar } = await import('./sidebar.js');
  initSidebar();
  return { appState };
}

function setSearch(query: string): void {
  const input = document.querySelector('.project-search-input') as HTMLInputElement;
  input.value = query;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('sidebar project folders', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('orders the render plan: top-level favorites, folders, then the rest', async () => {
    const { appState } = await setup();
    const a = appState.addProject('A', '/a');
    const b = appState.addProject('B', '/b');
    const c = appState.addProject('C', '/c');
    const d = appState.addProject('D', '/d');
    appState.toggleProjectFavorite(a.id);
    const folderId = appState.groupProjects(b.id, c.id, 'grp')!;

    // DOM order: favorited A on top, the folder group, then D.
    const order = [...document.querySelectorAll('.project-item[data-project-id]')]
      .map((el) => (el as HTMLElement).dataset.projectId);
    expect(order).toEqual([a.id, c.id, b.id, d.id]);

    const group = document.querySelector('.project-folder-group') as HTMLElement;
    const header = group.querySelector('.project-folder-row') as HTMLElement;
    expect(header.dataset.folderId).toBe(folderId);
    const count = group.querySelector('.project-folder-count') as HTMLElement;
    expect(count.textContent).toBe('2');
    expect(count.getAttribute('role')).toBe('img');
    expect(count.getAttribute('aria-label')).toBe('2 projects');
    // The header is the group's first child, members follow inside it.
    expect(group.firstElementChild).toBe(header);
    expect([...group.querySelectorAll('.project-row')]).toHaveLength(2);
  });

  it('keeps folder members in stored projectIds order - favorites do not re-sort a folder', async () => {
    const { appState } = await setup();
    appState.addProject('A', '/a');
    const b = appState.addProject('B', '/b');
    const c = appState.addProject('C', '/c');
    appState.groupProjects(b.id, c.id, 'grp'); // folder [c, b]
    appState.toggleProjectFavorite(b.id);

    const group = document.querySelector('.project-folder-group') as HTMLElement;
    const order = [...group.querySelectorAll('.project-item[data-project-id]')]
      .map((el) => (el as HTMLElement).dataset.projectId);
    expect(order).toEqual([c.id, b.id]);
    // the star still renders on the favorited member
    expect(rowFor(b.id).querySelector('.project-favorite')?.getAttribute('aria-pressed')).toBe('true');
  });

  it('never renders an empty or dangling folder', async () => {
    const { appState } = await setup();
    appState.addProject('A', '/a');
    (appState as unknown as { state: { projectFolders?: unknown } }).state.projectFolders = [
      { id: 'ghost-empty', name: 'Empty', projectIds: [] },
      { id: 'ghost-dangling', name: 'Dangling', projectIds: ['no-such-project'] },
    ];
    // Any repaint re-runs the plan; both folders must stay invisible.
    appState.toggleProjectFavorite(appState.projects[0].id);
    expect(folderRows()).toHaveLength(0);
  });

  it('renames via the context menu: Enter commits trimmed, Escape and blur behave like project rename', async () => {
    const { appState } = await setup();
    appState.addProject('A', '/a');
    appState.addProject('B', '/b');
    const folderId = appState.groupProjects(appState.projects[0].id, appState.projects[1].id, 'grp')!;

    const openRename = (): HTMLInputElement => {
      const header = folderRows()[0];
      header.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      const item = [...document.querySelectorAll('.tab-context-menu-item')]
        .find((el) => el.textContent === 'Rename') as HTMLElement;
      expect(item).toBeDefined();
      item.click();
      return header.querySelector('.project-folder-rename-input') as HTMLInputElement;
    };

    // Enter commits the trimmed value.
    let input = openRename();
    expect(input.value).toBe('grp');
    expect(document.activeElement).toBe(input);
    input.value = '  Team  ';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(appState.projectFolders[0].name).toBe('Team');
    expect(folderRows()[0].querySelector('.project-folder-rename-input')).toBeNull();

    // Escape cancels.
    input = openRename();
    input.value = 'Nope';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(appState.projectFolders[0].name).toBe('Team');

    // Blur commits like the project rename input.
    input = openRename();
    input.value = 'Shipped';
    input.dispatchEvent(new Event('blur'));
    expect(appState.projectFolders[0].name).toBe('Shipped');
    expect(folderId).toBe(appState.projectFolders[0].id);
  });

  it('search hides a folder group only when no member matches', async () => {
    const { appState } = await setup();
    appState.addProject('Alpha', '/alpha');
    const b = appState.addProject('Beta', '/beta');
    const c = appState.addProject('Gamma', '/gamma');
    appState.groupProjects(b.id, c.id, 'grp');

    setSearch('beta');
    let group = document.querySelector('.project-folder-group') as HTMLElement;
    expect(group.classList.contains('hidden')).toBe(false);

    setSearch('zzz');
    group = document.querySelector('.project-folder-group') as HTMLElement;
    expect(group.classList.contains('hidden')).toBe(true);
    expect(document.querySelector('.project-search-empty')).not.toBeNull();

    setSearch('');
    group = document.querySelector('.project-folder-group') as HTMLElement;
    expect(group.classList.contains('hidden')).toBe(false);
  });

  it('collapses and expands a folder group from its header toggle and row click', async () => {
    const { appState } = await setup();
    const p1 = appState.addProject('P1', '/p1');
    const p2 = appState.addProject('P2', '/p2');
    appState.setActiveProject(null);
    appState.groupProjects(p1.id, p2.id, 'grp');

    let toggle = folderRows()[0].querySelector('.project-folder-toggle') as HTMLButtonElement;
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    toggle.click();
    expect(appState.projectFolders[0].collapsed).toBe(true);
    let group = document.querySelector('.project-folder-group') as HTMLElement;
    expect(group.classList.contains('collapsed')).toBe(true);
    expect(folderRows()[0].classList.contains('collapsed')).toBe(true);
    // Member rows stay rendered (count intact), hidden by CSS.
    expect(group.querySelectorAll('.project-row')).toHaveLength(2);
    expect(folderRows()[0].querySelector('.project-folder-count')?.textContent).toBe('2');
    toggle = folderRows()[0].querySelector('.project-folder-toggle') as HTMLButtonElement;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');

    // Clicking the row itself expands the group again.
    folderRows()[0].click();
    expect(appState.projectFolders[0].collapsed).toBeUndefined();
    group = document.querySelector('.project-folder-group') as HTMLElement;
    expect(group.classList.contains('collapsed')).toBe(false);
    expect(folderRows()[0].querySelector('.project-folder-toggle')?.getAttribute('aria-expanded')).toBe('true');
  });

  it('keeps a collapsed folder collapsed across an unrelated repaint', async () => {
    const { appState } = await setup();
    const p1 = appState.addProject('P1', '/p1');
    const p2 = appState.addProject('P2', '/p2');
    appState.setActiveProject(null);
    appState.groupProjects(p1.id, p2.id, 'grp');
    appState.setFolderCollapsed(appState.projectFolders[0].id, true);

    appState.toggleProjectFavorite(p1.id); // project-changed -> full render

    const group = document.querySelector('.project-folder-group') as HTMLElement;
    expect(group.classList.contains('collapsed')).toBe(true);
  });

  it('a live search reveals matching members of a collapsed folder, and clearing restores collapse', async () => {
    const { appState } = await setup();
    appState.addProject('Alpha', '/alpha');
    const b = appState.addProject('Beta', '/beta');
    const c = appState.addProject('Gamma', '/gamma');
    appState.groupProjects(b.id, c.id, 'grp');
    appState.setFolderCollapsed(appState.projectFolders[0].id, true);

    setSearch('beta');
    let group = document.querySelector('.project-folder-group') as HTMLElement;
    expect(group.classList.contains('hidden')).toBe(false);
    expect(group.classList.contains('collapsed')).toBe(false);
    // The header toggle mirrors the effective state while the search reveals
    // the group: expanded glyph/aria, not the stored collapsed flag.
    let toggle = folderRows()[0].querySelector('.project-folder-toggle') as HTMLElement;
    expect(folderRows()[0].classList.contains('collapsed')).toBe(false);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(toggle.getAttribute('aria-label')).toBe('Collapse folder grp');
    expect(toggle.textContent).toBe('\u25BE');

    setSearch('zzz');
    group = document.querySelector('.project-folder-group') as HTMLElement;
    expect(group.classList.contains('hidden')).toBe(true);

    setSearch('');
    group = document.querySelector('.project-folder-group') as HTMLElement;
    expect(group.classList.contains('hidden')).toBe(false);
    expect(group.classList.contains('collapsed')).toBe(true);
    // Clearing restores the stored collapsed state everywhere: row, group and
    // toggle (glyph points right, aria offers Expand again).
    expect(folderRows()[0].classList.contains('collapsed')).toBe(true);
    toggle = folderRows()[0].querySelector('.project-folder-toggle') as HTMLElement;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.getAttribute('aria-label')).toBe('Expand folder grp');
    expect(toggle.textContent).toBe('\u25B8');
  });

  it('collapsing a search-revealed collapsed folder clears the query on every header path', async () => {
    const { appState } = await setup();
    appState.addProject('Alpha', '/alpha');
    const b = appState.addProject('Beta', '/beta');
    const c = appState.addProject('Gamma', '/gamma');
    appState.setActiveProject(null);
    const f = appState.groupProjects(b.id, c.id, 'grp')!;
    appState.setFolderCollapsed(f, true);

    const input = (): HTMLInputElement => document.querySelector('.project-search-input') as HTMLInputElement;
    const group = (): HTMLElement => document.querySelector('.project-folder-group') as HTMLElement;
    const toggle = (): HTMLElement => folderRows()[0].querySelector('.project-folder-toggle') as HTMLElement;

    const expectCollapse = (act: () => void): void => {
      setSearch('beta');
      expect(group().classList.contains('collapsed')).toBe(false);
      expect(toggle().getAttribute('aria-label')).toBe('Collapse folder grp');
      act();
      expect(input().value).toBe('');
      expect(appState.projectFolders[0].collapsed).toBe(true);
      expect(group().classList.contains('collapsed')).toBe(true);
      expect(toggle().getAttribute('aria-expanded')).toBe('false');
    };

    expectCollapse(() => toggle().click());
    expectCollapse(() => folderRows()[0].click());
    expectCollapse(() => {
      folderRows()[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expectCollapse(() => {
      folderRows()[0].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      const item = [...document.querySelectorAll('.tab-context-menu-item')]
        .find((el) => el.textContent === 'Collapse') as HTMLElement;
      expect(item).toBeDefined();
      item.click();
    });
  });

  it('collapsing a search-revealed expanded folder clears the query and persists collapse', async () => {
    const { appState } = await setup();
    appState.addProject('Alpha', '/alpha');
    const b = appState.addProject('Beta', '/beta');
    const c = appState.addProject('Gamma', '/gamma');
    appState.setActiveProject(null);
    appState.groupProjects(b.id, c.id, 'grp');

    const input = (): HTMLInputElement => document.querySelector('.project-search-input') as HTMLInputElement;
    const group = (): HTMLElement => document.querySelector('.project-folder-group') as HTMLElement;
    const toggle = (): HTMLElement => folderRows()[0].querySelector('.project-folder-toggle') as HTMLElement;

    setSearch('beta');
    expect(group().classList.contains('collapsed')).toBe(false);
    expect(toggle().getAttribute('aria-label')).toBe('Collapse folder grp');
    toggle().click();

    expect(input().value).toBe('');
    expect(appState.projectFolders[0].collapsed).toBe(true);
    expect(group().classList.contains('collapsed')).toBe(true);
  });

  it('dragging a folder header onto another reorders the folder groups', async () => {
    const { appState } = await setup();
    const a = appState.addProject('A', '/a');
    const b = appState.addProject('B', '/b');
    const c = appState.addProject('C', '/c');
    const d = appState.addProject('D', '/d');
    appState.setActiveProject(null);
    const one = appState.groupProjects(a.id, b.id, 'One')!;
    const two = appState.groupProjects(c.id, d.id, 'Two')!;
    expect(appState.projectFolders.map((f) => f.id)).toEqual([one, two]);

    const transfer = createTransfer();
    const first = folderRows()[0];
    const second = folderRows()[1];
    fireDrag(first, 'dragstart', transfer);
    expect(first.classList.contains('dragging')).toBe(true);
    rectStub(second, 0, 30);
    const over = fireDrag(second, 'dragover', transfer, 28); // bottom band -> after Two
    expect(over.defaultPrevented).toBe(true);
    expect(second.classList.contains('drag-over-bottom')).toBe(true);
    fireDrag(second, 'drop', transfer, 28);

    expect(appState.projectFolders.map((f) => f.id)).toEqual([two, one]);
    expect(folderRows().map((r) => r.dataset.folderId)).toEqual([two, one]);

    // Top band on the now-first folder moves the dragged One back above Two.
    const transfer2 = createTransfer();
    fireDrag(folderRows()[1], 'dragstart', transfer2);
    rectStub(folderRows()[0], 0, 30);
    fireDrag(folderRows()[0], 'dragover', transfer2, 2);
    fireDrag(folderRows()[0], 'drop', transfer2, 2);
    expect(appState.projectFolders.map((f) => f.id)).toEqual([one, two]);
  });

  it('folder dragend clears the dragging and drop-zone classes', async () => {
    const { appState } = await setup();
    const a = appState.addProject('A', '/a');
    const b = appState.addProject('B', '/b');
    const c = appState.addProject('C', '/c');
    const d = appState.addProject('D', '/d');
    appState.setActiveProject(null);
    appState.groupProjects(a.id, b.id, 'One');
    appState.groupProjects(c.id, d.id, 'Two');

    const transfer = createTransfer();
    const dragged = folderRows()[0];
    fireDrag(dragged, 'dragstart', transfer);
    const target = folderRows()[1];
    rectStub(target, 0, 30);
    fireDrag(target, 'dragover', transfer, 20);
    expect(target.classList.contains('drag-over-bottom')).toBe(true);
    fireDrag(dragged, 'dragend', transfer);
    expect(dragged.classList.contains('dragging')).toBe(false);
    expect(target.classList.contains('drag-over-bottom')).toBe(false);
  });

  it('Move Up / Move Down carry a single folder past projects outside it', async () => {
    const { appState } = await setup();
    const a = appState.addProject('A', '/a');
    const b = appState.addProject('B', '/b');
    const x = appState.addProject('X', '/x');
    appState.setActiveProject(null);
    appState.groupProjects(a.id, b.id, 'grp');
    const pick = (label: string): HTMLElement => {
      folderRows()[0].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      return [...document.querySelectorAll<HTMLElement>('.tab-context-menu-item')].find((el) => el.textContent === label)!;
    };
    const xIsAbove = (): boolean => Boolean(
      rowFor(x.id).compareDocumentPosition(folderRows()[0]) & Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(xIsAbove()).toBe(false);
    pick('Move Down').click();
    expect(xIsAbove()).toBe(true);
    expect(pick('Move Down').classList.contains('disabled')).toBe(true);
    pick('Move Up').click();
    expect(xIsAbove()).toBe(false);
  });

  it('a folder header dragged onto a loose project lands on the hovered half; members and favorites refuse it', async () => {
    const { appState } = await setup();
    const a = appState.addProject('A', '/a');
    const b = appState.addProject('B', '/b');
    const x = appState.addProject('X', '/x');
    const y = appState.addProject('Y', '/y');
    const star = appState.addProject('S', '/s');
    appState.toggleProjectFavorite(star.id);
    appState.setActiveProject(null);
    appState.groupProjects(a.id, b.id, 'grp');
    const dragTo = (id: string, clientY: number): Event => {
      const transfer = createTransfer();
      fireDrag(folderRows()[0], 'dragstart', transfer, 0);
      const target = rowFor(id);
      rectStub(target, 0, 40);
      const over = fireDrag(target, 'dragover', transfer, clientY);
      fireDrag(target, 'drop', transfer, clientY);
      folderRows()[0].classList.remove('dragging');
      return over;
    };
    expect(dragTo(x.id, 30).defaultPrevented).toBe(true);
    expect(appState.projectFolders[0].afterProjectId).toBe(x.id);
    dragTo(y.id, 30);
    expect(appState.projectFolders[0].afterProjectId).toBe(y.id);
    dragTo(y.id, 5);
    expect(appState.projectFolders[0].afterProjectId).toBe(x.id);
    expect(dragTo(star.id, 5).defaultPrevented).toBe(false);
    expect(dragTo(a.id, 5).defaultPrevented).toBe(false);
    expect(appState.projectFolders[0].afterProjectId).toBe(x.id);
  });

  it('the folder context menu offers Ungroup (after confirm) and leaves members top-level', async () => {
    const { appState } = await setup();
    const { showConfirmDialog } = await import('./modal.js');
    (showConfirmDialog as Mock).mockImplementation(
      (_title: string, _message: string, opts: { onConfirm: () => void }) => { opts.onConfirm(); },
    );
    const a = appState.addProject('A', '/a');
    const b = appState.addProject('B', '/b');
    appState.setActiveProject(null);
    appState.groupProjects(a.id, b.id, 'grp');

    const header = folderRows()[0];
    header.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    const labels = [...document.querySelectorAll('.tab-context-menu-item')].map((el) => el.textContent);
    expect(labels).toEqual(['Collapse', 'Rename', 'Move Up', 'Move Down', 'Ungroup']);
    const moveUp = [...document.querySelectorAll('.tab-context-menu-item')]
      .find((el) => el.textContent === 'Move Up') as HTMLElement;
    expect(moveUp.classList.contains('disabled')).toBe(true);
    const ungroupItem = [...document.querySelectorAll('.tab-context-menu-item')]
      .find((el) => el.textContent === 'Ungroup') as HTMLElement;
    ungroupItem.click();

    expect(showConfirmDialog).toHaveBeenCalledTimes(1);
    const calls = (showConfirmDialog as Mock).mock.calls;
    const [title, message] = calls[calls.length - 1] as [string, string];
    expect(title).toBe('Ungroup folder?');
    expect(message).toBe('Ungroup "grp"? Its 2 projects return to the top-level list.');
    expect(appState.projectFolders).toEqual([]);
    expect(folderRows()).toHaveLength(0);
    const order = [...document.querySelectorAll('.project-item[data-project-id]')]
      .map((el) => (el as HTMLElement).dataset.projectId);
    expect(order).toEqual([a.id, b.id]); // stored top-level order
  });

  it('Ungroup confirm names favorited members and ungrouping moves them to the top favorites section', async () => {
    const { appState } = await setup();
    const { showConfirmDialog } = await import('./modal.js');
    (showConfirmDialog as Mock).mockImplementation(
      (_title: string, _message: string, opts: { onConfirm: () => void }) => { opts.onConfirm(); },
    );
    const a = appState.addProject('A', '/a');
    const b = appState.addProject('B', '/b');
    const c = appState.addProject('C', '/c');
    appState.setActiveProject(null);
    appState.groupProjects(a.id, b.id, 'Team'); // folder [b, a]
    appState.toggleProjectFavorite(b.id);

    folderRows()[0].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    const ungroupItem = [...document.querySelectorAll('.tab-context-menu-item')]
      .find((el) => el.textContent === 'Ungroup') as HTMLElement;
    ungroupItem.click();

    const calls = (showConfirmDialog as Mock).mock.calls;
    const [, message] = calls[calls.length - 1] as [string, string];
    expect(message).toBe('Ungroup "Team"? Its 2 projects return to the top-level list, and 1 favorited projects move to the Favorites section.');
    expect(appState.projectFolders).toEqual([]);
    // Stored order [a, b, c]; the favorited b renders in the top favorites section.
    const rendered = [...document.querySelectorAll('.project-item[data-project-id]')]
      .map((el) => (el as HTMLElement).dataset.projectId);
    expect(rendered).toEqual([b.id, a.id, c.id]);
  });

  it('keeps the active project row visible inside its collapsed folder (CSS reveals .active)', async () => {
    const { appState } = await setup();
    const a = appState.addProject('A', '/a');
    const b = appState.addProject('B', '/b');
    appState.setActiveProject(null);
    const f = appState.groupProjects(a.id, b.id, 'grp')!; // folder [b, a]
    appState.setActiveProject(a.id);
    appState.setFolderCollapsed(f, true);

    const group = document.querySelector('.project-folder-group') as HTMLElement;
    expect(group.classList.contains('collapsed')).toBe(true);
    const activeWrapper = group.querySelector('.project-row.active') as HTMLElement;
    expect(activeWrapper).not.toBeNull();
    expect(activeWrapper.querySelector(`.project-item[data-project-id="${a.id}"]`)).not.toBeNull();
    expect(activeWrapper.querySelector('.project-actions')).not.toBeNull();
    // The other member stays rendered (hidden by CSS), not removed.
    expect(group.querySelectorAll('.project-row')).toHaveLength(2);
  });

  it('a search pick inside a collapsed folder activates it and leaves its active row visible', async () => {
    const { appState } = await setup();
    const alpha = appState.addProject('Alpha', '/alpha');
    const beta = appState.addProject('Beta', '/beta');
    const gamma = appState.addProject('Gamma', '/gamma');
    appState.setActiveProject(alpha.id);
    const f = appState.groupProjects(beta.id, gamma.id, 'grp')!;
    appState.setFolderCollapsed(f, true);

    setSearch('beta');
    rowFor(beta.id).click(); // filtered click routes through selectFromSearch
    expect(appState.activeProjectId).toBe(beta.id);
    const input = document.querySelector('.project-search-input') as HTMLInputElement;
    expect(input.value).toBe('');
    const group = document.querySelector('.project-folder-group') as HTMLElement;
    expect(group.classList.contains('collapsed')).toBe(true);
    expect(group.querySelector('.project-row.active')).not.toBeNull();
  });

  it('folder header shows a favorite-count pill when it holds favorited members', async () => {
    const { appState } = await setup();
    const a = appState.addProject('A', '/a');
    const b = appState.addProject('B', '/b');
    appState.setActiveProject(null);
    appState.groupProjects(a.id, b.id, 'grp');
    expect(folderRows()[0].querySelector('.project-folder-favorite')).toBeNull();

    appState.toggleProjectFavorite(b.id);
    const fav = folderRows()[0].querySelector('.project-folder-favorite') as HTMLElement;
    expect(fav.textContent).toBe('★ 1');
    expect(fav.getAttribute('aria-label')).toBe('1 favorites');

    appState.toggleProjectFavorite(b.id);
    expect(folderRows()[0].querySelector('.project-folder-favorite')).toBeNull();
  });

  it('project context menu offers favorite toggle and remove-from-folder', async () => {
    const { appState } = await setup();
    const a = appState.addProject('A', '/a');
    const b = appState.addProject('B', '/b');
    const c = appState.addProject('C', '/c');
    appState.setActiveProject(null);
    const f = appState.groupProjects(b.id, c.id, 'grp')!; // folder [c, b]

    const open = (projectId: string): void => {
      rowFor(projectId).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    };
    const findItem = (label: string): HTMLElement | undefined =>
      [...document.querySelectorAll('.tab-context-menu-item')].find((el) => el.textContent === label) as HTMLElement | undefined;

    open(b.id);
    expect(findItem('Add to Favorites')).toBeDefined();
    expect(findItem('Remove from Folder')).toBeDefined();
    findItem('Add to Favorites')!.click();
    expect(appState.projects.find((p) => p.id === b.id)?.favorite).toBe(true);

    open(b.id);
    expect(findItem('Remove from Favorites')).toBeDefined();
    findItem('Remove from Folder')!.click();
    expect(appState.projectFolders.find((x) => x.id === f)?.projectIds).toEqual([c.id]);
    expect(appState.projects.map((p) => p.id)).toEqual([a.id, c.id, b.id]);

    open(a.id);
    expect(findItem('Remove from Folder')).toBeUndefined();
  });

  it('a favorited top-level project may drop onto a folder header and group across favorite flags', async () => {
    const { appState } = await setup();
    const fav = appState.addProject('Fav', '/fav');
    const p1 = appState.addProject('P1', '/p1');
    const p2 = appState.addProject('P2', '/p2');
    const p3 = appState.addProject('P3', '/p3');
    appState.setActiveProject(null);
    appState.toggleProjectFavorite(fav.id);
    const f = appState.groupProjects(p1.id, p2.id, 'grp')!; // folder [p2, p1]

    const transfer = createTransfer();
    fireDrag(rowFor(fav.id), 'dragstart', transfer);
    const header = folderRows()[0];
    const over = fireDrag(header, 'dragover', transfer);
    expect(over.defaultPrevented).toBe(true);
    fireDrag(header, 'drop', transfer);
    expect(appState.projectFolders.find((x) => x.id === f)?.projectIds).toEqual([p2.id, p1.id, fav.id]);
    expect(appState.projects.find((p) => p.id === fav.id)?.favorite).toBe(true);

    // Middle-band grouping a favorite with a non-favorite still creates a folder.
    const transfer2 = createTransfer();
    fireDrag(rowFor(fav.id), 'dragstart', transfer2);
    const target = rowFor(p3.id);
    rectStub(target, 100, 40);
    fireDrag(target, 'dragover', transfer2, 120);
    fireDrag(target, 'drop', transfer2, 120);
    const grouped = appState.projectFolders.find((x) => x.projectIds.includes(fav.id) && x.projectIds.includes(p3.id));
    expect(grouped).toBeDefined();
    expect(grouped!.projectIds).toEqual([p3.id, fav.id]);
  });

  it('search matches folder names and reveals the folder members', async () => {
    const { appState } = await setup();
    appState.addProject('Alpha', '/alpha');
    const b = appState.addProject('Beta', '/beta');
    const c = appState.addProject('Gamma', '/gamma');
    appState.setActiveProject(null);
    const f = appState.groupProjects(b.id, c.id, 'Team')!;
    appState.setFolderCollapsed(f, true);

    setSearch('team');
    const group = document.querySelector('.project-folder-group') as HTMLElement;
    expect(group.classList.contains('hidden')).toBe(false);
    expect(group.classList.contains('collapsed')).toBe(false);
    const memberRows = [...group.querySelectorAll('.project-row')];
    expect(memberRows.every((r) => !r.classList.contains('hidden'))).toBe(true);
    expect(group.querySelector('.project-folder-count')?.textContent).toBe('2');

    setSearch('zzz');
    expect((document.querySelector('.project-folder-group') as HTMLElement).classList.contains('hidden')).toBe(true);
  });

  it('folder count pill mirrors visible matches while filtering', async () => {
    const { appState } = await setup();
    appState.addProject('Alpha', '/alpha');
    const b = appState.addProject('Beta', '/beta');
    const c = appState.addProject('Gamma', '/gamma');
    appState.setActiveProject(null);
    appState.groupProjects(b.id, c.id, 'grp');

    setSearch('beta');
    let count = document.querySelector('.project-folder-count') as HTMLElement;
    expect(count.textContent).toBe('1');
    expect(count.getAttribute('aria-label')).toBe('1 projects');

    setSearch('');
    count = document.querySelector('.project-folder-count') as HTMLElement;
    expect(count.textContent).toBe('2');
    expect(count.getAttribute('aria-label')).toBe('2 projects');
  });

  it('folder headers are not draggable while a search filter is active', async () => {
    const { appState } = await setup();
    const a = appState.addProject('Alpha', '/alpha');
    const b = appState.addProject('Beta', '/beta');
    appState.setActiveProject(null);
    appState.groupProjects(a.id, b.id, 'grp');

    expect(folderRows()[0].draggable).toBe(true);
    setSearch('beta');
    expect(folderRows()[0].draggable).toBe(false);
    const transfer = createTransfer();
    const start = fireDrag(folderRows()[0], 'dragstart', transfer);
    expect(start.defaultPrevented).toBe(true);
    expect(folderRows()[0].classList.contains('dragging')).toBe(false);

    setSearch('');
    expect(folderRows()[0].draggable).toBe(true);
  });

  it('folder context menu Collapse/Expand and Move Up/Down work by click and keyboard', async () => {
    const { appState } = await setup();
    const a = appState.addProject('A', '/a');
    const b = appState.addProject('B', '/b');
    const c = appState.addProject('C', '/c');
    const d = appState.addProject('D', '/d');
    appState.setActiveProject(null);
    const one = appState.groupProjects(a.id, b.id, 'One')!;
    const two = appState.groupProjects(c.id, d.id, 'Two')!;

    const openMenu = (index: number): void => {
      folderRows()[index].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    };
    const item = (label: string): HTMLElement | undefined =>
      [...document.querySelectorAll('.tab-context-menu-item')].find((el) => el.textContent === label) as HTMLElement | undefined;

    // First folder: Move Up disabled, Move Down enabled -> keyboard Enter moves it after Two.
    openMenu(0);
    expect(item('Move Up')!.classList.contains('disabled')).toBe(true);
    expect(item('Move Down')!.tabIndex).toBe(0);
    item('Move Down')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(appState.projectFolders.map((f) => f.id)).toEqual([two, one]);

    // Now One is second: its Move Up is enabled and puts it back above Two.
    openMenu(1);
    expect(item('Move Up')!.classList.contains('disabled')).toBe(false);
    item('Move Up')!.click();
    expect(appState.projectFolders.map((f) => f.id)).toEqual([one, two]);

    expect(folderRows()[0].title).toBe('Project folder - click to collapse, drag to reorder, right-click to rename or ungroup');
    openMenu(0);
    expect(item('Collapse')!.textContent).toBe('Collapse');
    item('Collapse')!.click();
    expect(appState.projectFolders[0].collapsed).toBe(true);
    openMenu(0);
    expect(item('Expand')).toBeDefined();
    item('Expand')!.click();
    expect(appState.projectFolders[0].collapsed).toBeUndefined();
  });

  it('folder header row toggles from the keyboard and opens its menu on Shift+F10', async () => {
    const { appState } = await setup();
    const a = appState.addProject('A', '/a');
    const b = appState.addProject('B', '/b');
    appState.setActiveProject(null);
    appState.groupProjects(a.id, b.id, 'grp');

    let row = folderRows()[0];
    expect(row.tabIndex).toBe(0);
    row.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(appState.projectFolders[0].collapsed).toBe(true);
    row = folderRows()[0];
    row.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
    expect(appState.projectFolders[0].collapsed).toBeUndefined();
    row = folderRows()[0];
    row.dispatchEvent(new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true, cancelable: true }));
    expect(document.querySelector('.tab-context-menu')).not.toBeNull();
  });

  it('dropping a project onto a collapsed folder header expands the group', async () => {
    const { appState } = await setup();
    const p1 = appState.addProject('P1', '/p1');
    const p2 = appState.addProject('P2', '/p2');
    const p3 = appState.addProject('P3', '/p3');
    appState.setActiveProject(null);
    const f = appState.groupProjects(p1.id, p2.id, 'grp')!;
    appState.setFolderCollapsed(f, true);
    expect((document.querySelector('.project-folder-group') as HTMLElement).classList.contains('collapsed')).toBe(true);

    const transfer = createTransfer();
    fireDrag(rowFor(p3.id), 'dragstart', transfer);
    const header = folderRows()[0];
    const over = fireDrag(header, 'dragover', transfer);
    expect(over.defaultPrevented).toBe(true);
    fireDrag(header, 'drop', transfer);

    expect(appState.projectFolders[0].projectIds).toEqual([p2.id, p1.id, p3.id]);
    expect(appState.projectFolders[0].collapsed).toBeUndefined();
    expect((document.querySelector('.project-folder-group') as HTMLElement).classList.contains('collapsed')).toBe(false);
  });

  it('folder group exposes group semantics and the toggle controls it', async () => {
    const { appState } = await setup();
    const a = appState.addProject('A', '/a');
    const b = appState.addProject('B', '/b');
    appState.setActiveProject(null);
    const f = appState.groupProjects(a.id, b.id, 'grp')!;

    const group = document.querySelector('.project-folder-group') as HTMLElement;
    const header = folderRows()[0];
    const toggle = header.querySelector('.project-folder-toggle') as HTMLElement;
    expect(group.getAttribute('role')).toBe('group');
    expect(group.id).toBe(`project-folder-group-${f}`);
    expect(group.getAttribute('aria-labelledby')).toBe(`project-folder-name-${f}`);
    expect(header.querySelector('.project-folder-name')?.id).toBe(`project-folder-name-${f}`);
    expect(toggle.getAttribute('aria-controls')).toBe(group.id);
  });

  it('a mid-row drop creates a folder with both ids and opens the rename input', async () => {
    const { appState } = await setup();
    const p1 = appState.addProject('P1', '/p1');
    const p2 = appState.addProject('P2', '/p2');
    appState.setActiveProject(null);

    const transfer = createTransfer();
    fireDrag(rowFor(p1.id), 'dragstart', transfer);
    const target = rowFor(p2.id);
    rectStub(target, 100, 40);
    const over = fireDrag(target, 'dragover', transfer, 120); // middle band
    expect(over.defaultPrevented).toBe(true);
    expect(target.classList.contains('drag-over-group')).toBe(true);
    fireDrag(target, 'drop', transfer, 120);

    expect(appState.projectFolders).toHaveLength(1);
    const folder = appState.projectFolders[0];
    expect(folder.projectIds).toEqual([p2.id, p1.id]); // target first, then dragged
    const input = folderRows()[0].querySelector('.project-folder-rename-input') as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(input.value).toBe('New folder');
    expect(document.activeElement).toBe(input);
  });

  it('dropping a project on a folder header files it into that folder', async () => {
    const { appState } = await setup();
    const p1 = appState.addProject('P1', '/p1');
    const p2 = appState.addProject('P2', '/p2');
    const p3 = appState.addProject('P3', '/p3');
    appState.setActiveProject(null);
    appState.groupProjects(p1.id, p2.id, 'grp');

    const transfer = createTransfer();
    fireDrag(rowFor(p3.id), 'dragstart', transfer);
    const header = folderRows()[0];
    const over = fireDrag(header, 'dragover', transfer);
    expect(over.defaultPrevented).toBe(true);
    expect(header.classList.contains('drag-over-group')).toBe(true);
    fireDrag(header, 'drop', transfer);

    expect(appState.projectFolders[0].projectIds).toEqual([p2.id, p1.id, p3.id]);
  });

  it('dragging a folder member onto a top-level edge takes it out of the folder', async () => {
    const { appState } = await setup();
    const p1 = appState.addProject('P1', '/p1');
    const p2 = appState.addProject('P2', '/p2');
    const p3 = appState.addProject('P3', '/p3');
    appState.setActiveProject(null);
    appState.groupProjects(p1.id, p2.id, 'grp'); // folder [p2, p1]

    const transfer = createTransfer();
    fireDrag(rowFor(p1.id), 'dragstart', transfer);
    const target = rowFor(p3.id);
    rectStub(target, 0, 40);
    const over = fireDrag(target, 'dragover', transfer, 38); // bottom band
    expect(over.defaultPrevented).toBe(true);
    expect(target.classList.contains('drag-over-bottom')).toBe(true);
    fireDrag(target, 'drop', transfer, 38);

    expect(appState.projectFolders[0].projectIds).toEqual([p2.id]);
    const flat = appState.projects.map((p) => p.id);
    expect(flat.indexOf(p1.id)).toBe(flat.indexOf(p3.id) + 1); // placed after the target
  });

  it('reorders members inside one folder', async () => {
    const { appState } = await setup();
    const p1 = appState.addProject('P1', '/p1');
    const p2 = appState.addProject('P2', '/p2');
    const p3 = appState.addProject('P3', '/p3');
    appState.setActiveProject(null);
    appState.groupProjects(p1.id, p2.id, 'grp'); // [p2, p1]
    appState.moveProjectToFolder(p3.id, appState.projectFolders[0].id); // [p2, p1, p3]

    const transfer = createTransfer();
    fireDrag(rowFor(p1.id), 'dragstart', transfer);
    const target = rowFor(p3.id);
    rectStub(target, 0, 40);
    fireDrag(target, 'dragover', transfer, 38); // bottom band
    fireDrag(target, 'drop', transfer, 38);

    expect(appState.projectFolders[0].projectIds).toEqual([p2, p3, p1].map((p) => (typeof p === 'string' ? p : p.id)));
  });

  it('a within-folder edge drop across favorite flags still moves the row', async () => {
    const { appState } = await setup();
    const a = appState.addProject('A', '/a');
    const fav = appState.addProject('Fav', '/fav');
    appState.setActiveProject(null);
    appState.groupProjects(a.id, fav.id, 'grp'); // folder [fav, a]
    appState.toggleProjectFavorite(fav.id);

    const transfer = createTransfer();
    fireDrag(rowFor(a.id), 'dragstart', transfer);
    const target = rowFor(fav.id);
    rectStub(target, 0, 40);
    const over = fireDrag(target, 'dragover', transfer, 2); // top band -> before fav
    expect(over.defaultPrevented).toBe(true);
    fireDrag(target, 'drop', transfer, 2);

    expect(appState.projectFolders[0].projectIds).toEqual([a.id, fav.id]);
    const rendered = [...document.querySelector('.project-folder-group')!.querySelectorAll('.project-item[data-project-id]')]
      .map((el) => (el as HTMLElement).dataset.projectId);
    expect(rendered).toEqual([a.id, fav.id]);
  });

  it('allows a non-favorite folder member edge drop onto a top-level favorite row (favorite section)', async () => {
    const { appState } = await setup();
    const fav = appState.addProject('Fav', '/fav');
    const m = appState.addProject('M', '/m');
    const c = appState.addProject('C', '/c');
    appState.setActiveProject(null);
    appState.toggleProjectFavorite(fav.id);
    appState.groupProjects(m.id, c.id, 'grp'); // folder [c, m]; m non-favorite

    const transfer = createTransfer();
    fireDrag(rowFor(m.id), 'dragstart', transfer);
    const target = rowFor(fav.id);
    rectStub(target, 0, 40);
    const over = fireDrag(target, 'dragover', transfer, 38); // bottom band
    expect(over.defaultPrevented).toBe(true);
    expect(target.classList.contains('drag-over-bottom')).toBe(true);
    fireDrag(target, 'drop', transfer, 38);

    expect(appState.projectFolders[0].projectIds).toEqual([c.id]);
    expect(appState.projects.map((p) => p.id)).toEqual([fav.id, m.id, c.id]);
    // Top-level favorite first, then the folder's remaining member, then m.
    const rendered = [...document.querySelectorAll('.project-item[data-project-id]')]
      .map((el) => (el as HTMLElement).dataset.projectId);
    expect(rendered).toEqual([fav.id, c.id, m.id]);
  });

  it('allows a favorited folder member edge drop onto a top-level row when no top-level favorite exists', async () => {
    const { appState } = await setup();
    const a = appState.addProject('A', '/a');
    const f = appState.addProject('F', '/f');
    const c = appState.addProject('C', '/c');
    appState.setActiveProject(null);
    appState.toggleProjectFavorite(f.id);
    appState.groupProjects(f.id, a.id, 'grp'); // folder [a, f]; f favorited

    const transfer = createTransfer();
    fireDrag(rowFor(f.id), 'dragstart', transfer);
    const target = rowFor(c.id);
    rectStub(target, 0, 40);
    const over = fireDrag(target, 'dragover', transfer, 38); // bottom band
    expect(over.defaultPrevented).toBe(true);
    fireDrag(target, 'drop', transfer, 38);

    expect(appState.projectFolders[0].projectIds).toEqual([a.id]);
    expect(appState.projects.map((p) => p.id)).toEqual([a.id, c.id, f.id]);
    // f is top-level again and hoisted into the favorites section.
    const rendered = [...document.querySelectorAll('.project-item[data-project-id]')]
      .map((el) => (el as HTMLElement).dataset.projectId);
    expect(rendered).toEqual([f.id, a.id, c.id]);
  });

  it('dropping a member on its own folder header is a no-op and shows no highlight', async () => {
    const { appState } = await setup();
    const a = appState.addProject('A', '/a');
    const b = appState.addProject('B', '/b');
    appState.setActiveProject(null);
    appState.groupProjects(b.id, a.id, 'grp'); // folder [a, b]

    const transfer = createTransfer();
    fireDrag(rowFor(a.id), 'dragstart', transfer);
    const header = folderRows()[0];
    const over = fireDrag(header, 'dragover', transfer);
    expect(over.defaultPrevented).toBe(false);
    expect(header.classList.contains('drag-over-group')).toBe(false);
    fireDrag(header, 'drop', transfer);
    expect(appState.projectFolders[0].projectIds).toEqual([a.id, b.id]);
  });

  it('a degenerate zero-height rect keeps the legacy bottom zone', async () => {
    const { appState } = await setup();
    const a = appState.addProject('A', '/a');
    const b = appState.addProject('B', '/b');
    appState.setActiveProject(null);

    const transfer = createTransfer();
    fireDrag(rowFor(a.id), 'dragstart', transfer);
    const target = rowFor(b.id); // no rectStub: jsdom rect is zero
    const over = fireDrag(target, 'dragover', transfer, 0);
    expect(over.defaultPrevented).toBe(true);
    expect(target.classList.contains('drag-over-bottom')).toBe(true);
    fireDrag(target, 'drop', transfer, 0);

    expect(appState.projects.map((p) => p.id)).toEqual([b.id, a.id]);
  });

  it('dragend clears every highlight class including .drag-over-group', async () => {
    const { appState } = await setup();
    const p1 = appState.addProject('P1', '/p1');
    const p2 = appState.addProject('P2', '/p2');
    appState.setActiveProject(null);

    const transfer = createTransfer();
    const dragged = rowFor(p1.id);
    fireDrag(dragged, 'dragstart', transfer);
    const target = rowFor(p2.id);
    rectStub(target, 0, 40);
    fireDrag(target, 'dragover', transfer, 20); // middle band
    expect(target.classList.contains('drag-over-group')).toBe(true);
    fireDrag(dragged, 'dragend', transfer);
    expect(target.classList.contains('drag-over-group')).toBe(false);
    expect(dragged.classList.contains('dragging')).toBe(false);
  });

  it('the new-project modal offers folders only once they exist and passes the pick through', async () => {
    const { appState } = await setup();
    appState.addProject('A', '/a');
    appState.addProject('B', '/b');
    const { promptNewProject } = await import('./sidebar.js');
    const { showModal } = await import('./modal.js');

    // No folders yet: no folder field at all.
    promptNewProject();
    let call = (showModal as Mock).mock.calls[(showModal as Mock).mock.calls.length - 1];
    let fields = call[1] as Array<{ id: string; options?: Array<{ value: string; label: string }> }>;
    expect(fields.some((f) => f.id === 'folder')).toBe(false);

    // A folder exists: the select lists "No folder" plus every folder.
    const folderId = appState.groupProjects(appState.projects[0].id, appState.projects[1].id, 'Team')!;
    promptNewProject();
    call = (showModal as Mock).mock.calls[(showModal as Mock).mock.calls.length - 1];
    fields = call[1] as Array<{ id: string; options?: Array<{ value: string; label: string }> }>;
    const folderField = fields.find((f) => f.id === 'folder')!;    expect(folderField.options!.map((o) => o.label)).toEqual(['No folder', 'Team']);

    // Confirm with the pick files the new project into that folder.
    (window as unknown as { finevibe: { fs: Record<string, unknown> } }).finevibe.fs = {
      ensureDirectory: vi.fn(async (p: string) => ({ ok: true, path: p })),
    };
    const onConfirm = call[2] as (values: Record<string, string>) => Promise<void>;
    await onConfirm({ 'project-name': 'New', 'project-path': '/new', folder: folderId });
    const created = appState.projects[appState.projects.length - 1];
    expect(created.name).toBe('New');
    expect(appState.projectFolders.find((f) => f.id === folderId)!.projectIds).toContain(created.id);
  });

  it('project rows activate from the keyboard: Enter picks, filtering routes through selectFromSearch', async () => {
    const { appState } = await setup();
    const a = appState.addProject('Alpha', '/alpha');
    const b = appState.addProject('Beta', '/beta');
    appState.setActiveProject(a.id);

    // Enter on a non-active row activates it (no filter running).
    rowFor(b.id).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(appState.activeProjectId).toBe(b.id);

    // Space on the already-active row is a no-op (stays active, no throw).
    rowFor(b.id).dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
    expect(appState.activeProjectId).toBe(b.id);

    // Enter while filtering clears the query and activates (selectFromSearch).
    setSearch('beta');
    rowFor(b.id).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect((document.querySelector('.project-search-input') as HTMLInputElement).value).toBe('');
    expect(appState.activeProjectId).toBe(b.id);

    // A keydown originating on the inner favorite button never activates the
    // row (the row handler ignores events from its own children).
    appState.setActiveProject(a.id);
    const favBtn = rowFor(b.id).querySelector('.project-favorite') as HTMLElement;
    favBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(appState.activeProjectId).toBe(a.id);
  });

  it('Shift+F10 on a project row opens its menu with focus on the first enabled item', async () => {
    const { appState } = await setup();
    const a = appState.addProject('Alpha', '/alpha');
    appState.setActiveProject(null);

    rowFor(a.id).dispatchEvent(new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true, cancelable: true }));
    const menu = document.querySelector('.tab-context-menu');
    expect(menu).not.toBeNull();
    const first = menu!.querySelector('.tab-context-menu-item:not(.disabled)') as HTMLElement;
    expect(first.textContent).toBe('Rename');
    expect(document.activeElement).toBe(first);
  });

  it('context menu keyboard flow: focus lands on the first enabled item, arrows skip disabled, Enter acts', async () => {
    const { appState } = await setup();
    const a = appState.addProject('A', '/a');
    const b = appState.addProject('B', '/b');
    const c = appState.addProject('C', '/c');
    const d = appState.addProject('D', '/d');
    appState.setActiveProject(null);
    const one = appState.groupProjects(a.id, b.id, 'One')!;
    const two = appState.groupProjects(c.id, d.id, 'Two')!;

    const item = (label: string): HTMLElement =>
      [...document.querySelectorAll('.tab-context-menu-item')].find((el) => el.textContent === label) as HTMLElement;
    const arrow = (key: string): void => {
      (document.activeElement as HTMLElement).dispatchEvent(
        new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
      );
    };

    // Shift+F10 on the first folder row: menu opens, focus lands on the first
    // enabled item (Collapse - Move Up is disabled for the first folder).
    folderRows()[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true, cancelable: true }));
    expect(item('Collapse')).toBeDefined();
    expect(document.activeElement).toBe(item('Collapse'));

    // ArrowDown moves through enabled items only: Collapse -> Rename -> Move
    // Down (Move Up is disabled and never receives focus).
    arrow('ArrowDown');
    expect(document.activeElement).toBe(item('Rename'));
    arrow('ArrowDown');
    expect(document.activeElement).toBe(item('Move Down'));

    // ArrowUp from the first enabled item wraps to the last one (Ungroup).
    item('Collapse').focus();
    arrow('ArrowUp');
    expect(document.activeElement).toBe(item('Ungroup'));

    // Enter on the focused Move Down performs the action and closes the menu.
    item('Move Down').focus();
    arrow('Enter');
    expect(appState.projectFolders.map((f) => f.id)).toEqual([two, one]);
    expect(document.querySelector('.tab-context-menu')).toBeNull();
  });

  it('folder favorite pill mirrors visible favorites while filtering and hides at zero', async () => {
    const { appState } = await setup();
    const fav = appState.addProject('Alpha', '/alpha');
    appState.addProject('Beta', '/beta');
    appState.setActiveProject(null);
    appState.groupProjects(fav.id, appState.projects[1].id, 'grp');
    appState.toggleProjectFavorite(fav.id);

    let pill = folderRows()[0].querySelector('.project-folder-favorite') as HTMLElement;
    expect(pill.textContent).toBe('\u2605 1');
    expect(pill.classList.contains('hidden')).toBe(false);

    // Filter to the non-favorite member: the pill hides (nothing favorited
    // visible) while the count pill shows 1.
    setSearch('beta');
    pill = folderRows()[0].querySelector('.project-folder-favorite') as HTMLElement;
    expect(pill.classList.contains('hidden')).toBe(true);
    expect((folderRows()[0].querySelector('.project-folder-count') as HTMLElement).textContent).toBe('1');

    // Clearing restores both.
    setSearch('');
    pill = folderRows()[0].querySelector('.project-folder-favorite') as HTMLElement;
    expect(pill.classList.contains('hidden')).toBe(false);
    expect(pill.textContent).toBe('\u2605 1');
    expect((folderRows()[0].querySelector('.project-folder-count') as HTMLElement).textContent).toBe('2');
  });

  it('a live folder rename swallows toggle clicks, row clicks and row Enter/Space', async () => {
    const { appState } = await setup();
    const p1 = appState.addProject('P1', '/p1');
    const p2 = appState.addProject('P2', '/p2');
    appState.setActiveProject(null);
    const folderId = appState.groupProjects(p1.id, p2.id, 'grp')!;

    // Open the rename input through the context menu.
    folderRows()[0].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    const renameItem = [...document.querySelectorAll('.tab-context-menu-item')]
      .find((el) => el.textContent === 'Rename') as HTMLElement;
    renameItem.click();
    expect(document.querySelector('.project-folder-rename-input')).not.toBeNull();

    // Toggle click, row click and row Enter/Space are all inert while the
    // input is live: no collapse mutation, input stays mounted.
    (folderRows()[0].querySelector('.project-folder-toggle') as HTMLElement).click();
    expect(appState.projectFolders.find((f) => f.id === folderId)?.collapsed).toBeUndefined();
    folderRows()[0].click();
    expect(appState.projectFolders.find((f) => f.id === folderId)?.collapsed).toBeUndefined();
    const row = folderRows()[0];
    row.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    row.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
    expect(appState.projectFolders.find((f) => f.id === folderId)?.collapsed).toBeUndefined();
    expect(document.querySelector('.project-folder-rename-input')).not.toBeNull();
  });
});