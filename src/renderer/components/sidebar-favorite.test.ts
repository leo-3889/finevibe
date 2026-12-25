// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';

// Project favorite toggle: the star renders immediately left of the session
// count, toggles favorite without activating the row, sorts favorites to the
// top of the list, and persists through the store path (serializeForSave →
// store.save), which allowlists `preferences` keys only.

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

// jsdom has no DragEvent, and the handlers only need the two DataTransfer methods
// they call plus clientY. Rects are all-zero in jsdom, so clientY 0 lands on the
// bottom half of a row: the indicator under test is always drag-over-bottom.
function createTransfer() {
  let payload = '';
  return {
    effectAllowed: '',
    dropEffect: '',
    setData: (_type: string, value: string) => { payload = value; },
    getData: () => payload,
  };
}

function fireDrag(el: HTMLElement, type: string, dataTransfer: ReturnType<typeof createTransfer>) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
  Object.defineProperty(event, 'clientY', { value: 0 });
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

// Pre-warm the sidebar import graph at collection time: its cold transform
// crosses the 15s per-test timeout on a loaded machine (vitest.config comment),
// and the per-test resetModules re-import below rides the process-wide
// transform cache.
stubShell();
await import('./sidebar.js');

async function setup() {
  vi.resetModules();
  stubShell();
  const save: Mock<(...args: unknown[]) => Promise<void>> = vi.fn(async () => {});
  (window as unknown as { finevibe: { store: Record<string, unknown> } }).finevibe.store = {
    load: vi.fn(),
    save,
  };
  const { appState } = await import('../state.js');
  const { initSidebar } = await import('./sidebar.js');
  initSidebar();
  return { appState, save };
}

describe('project favorite toggle', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('renders the control before the session count, with an accessible name and pressed state', async () => {
    const { appState } = await setup();
    const p = appState.addProject('P', '/p');
    appState.setActiveProject(null);
    appState.addSession(p.id, 'S1');

    const row = rowFor(p.id);
    const fav = row.querySelector('.project-favorite') as HTMLButtonElement;
    const pill = row.querySelector('.project-session-count') as HTMLElement;
    expect(fav).not.toBeNull();
    expect(pill).not.toBeNull();
    // Immediately left of the count: favorite precedes the pill in row order.
    expect(fav.compareDocumentPosition(pill) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(fav.getAttribute('aria-pressed')).toBe('false');
    expect(fav.getAttribute('aria-label')).toBe('Mark project as favorite');
    expect(fav.textContent).toBe('☆');
  });

  it('toggles the flag without activating the row, and re-renders the pressed state', async () => {
    const { appState } = await setup();
    const p1 = appState.addProject('P1', '/p1');
    const p2 = appState.addProject('P2', '/p2');
    appState.setActiveProject(p1.id);

    (rowFor(p2.id).querySelector('.project-favorite') as HTMLButtonElement).click();

    expect(appState.projects.find((p) => p.id === p2.id)!.favorite).toBe(true);
    // The click must not reach the row-activation handler.
    expect(appState.activeProjectId).toBe(p1.id);
    const fav = rowFor(p2.id).querySelector('.project-favorite') as HTMLButtonElement;
    expect(fav.getAttribute('aria-pressed')).toBe('true');
    expect(fav.getAttribute('aria-label')).toBe('Remove project from favorites');
    expect(fav.textContent).toBe('★');

    // Toggling off deletes the key (pre-feature record shape).
    fav.click();
    expect('favorite' in appState.projects.find((p) => p.id === p2.id)!).toBe(false);
  });

  it('re-renders the list with the favorited project above the others', async () => {
    const { appState } = await setup();
    const a = appState.addProject('A', '/a');
    const b = appState.addProject('B', '/b');
    appState.setActiveProject(null);

    (rowFor(b.id).querySelector('.project-favorite') as HTMLButtonElement).click();

    const order = [...document.querySelectorAll('.project-item[data-project-id]')]
      .map((el) => (el as HTMLElement).dataset.projectId);
    expect(order).toEqual([b.id, a.id]);
  });

  it('persists the flag through the store path (serializeForSave → store.save)', async () => {
    const { appState, save } = await setup();
    await appState.load(); // nothing is written before the saved state was read
    const p = appState.addProject('P', '/p');
    appState.setActiveProject(null);

    (rowFor(p.id).querySelector('.project-favorite') as HTMLButtonElement).click();
    appState.flushPersist();

    const payload = save.mock.calls[save.mock.calls.length - 1][0] as {
      projects: Array<{ id: string; favorite?: boolean }>;
    };
    expect(payload.projects.find((proj) => proj.id === p.id)!.favorite).toBe(true);
  });

  it('offers no drop target on a row from the other favorite group', async () => {
    const { appState } = await setup();
    const a = appState.addProject('A', '/a');
    const b = appState.addProject('B', '/b');
    appState.setActiveProject(null);
    (rowFor(b.id).querySelector('.project-favorite') as HTMLButtonElement).click();
    // Stored [A, B] renders [B, A]: dragging A above B has nowhere to land.
    const stored = () => appState.projects.map((p) => p.id);
    expect(stored()).toEqual([a.id, b.id]);

    const transfer = createTransfer();
    fireDrag(rowFor(a.id), 'dragstart', transfer);
    const target = rowFor(b.id);
    const over = fireDrag(target, 'dragover', transfer);

    expect(over.defaultPrevented).toBe(false);
    expect(target.classList.contains('drag-over-bottom')).toBe(false);
    expect(target.classList.contains('drag-over-top')).toBe(false);
    fireDrag(target, 'drop', transfer);
    expect(stored()).toEqual([a.id, b.id]);
  });

  it('still reorders inside the same favorite group', async () => {
    const { appState } = await setup();
    const a = appState.addProject('A', '/a');
    const b = appState.addProject('B', '/b');
    const c = appState.addProject('C', '/c');
    appState.setActiveProject(null);

    const transfer = createTransfer();
    fireDrag(rowFor(a.id), 'dragstart', transfer);
    const target = rowFor(c.id);
    const over = fireDrag(target, 'dragover', transfer);

    expect(over.defaultPrevented).toBe(true);
    expect(target.classList.contains('drag-over-bottom')).toBe(true);
    fireDrag(target, 'drop', transfer);
    expect(appState.projects.map((p) => p.id)).toEqual([b.id, c.id, a.id]);
  });
});
