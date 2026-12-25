// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Project list search (§31): name-only partial match, rows hidden (never
// re-rendered) while filtering, and a pick from the filtered list clears the
// query and leaves the picked project active in the full list.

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

// Pre-warm the sidebar import graph (see sidebar-favorite.test.ts).
stubShell();
await import('./sidebar.js');

async function setup() {
  vi.resetModules();
  stubShell();
  const { appState } = await import('../state.js');
  const { initSidebar } = await import('./sidebar.js');
  const i18n = await import('../i18n.js');
  initSidebar();
  return { appState, i18n };
}

function input(): HTMLInputElement {
  return document.querySelector('.project-search-input') as HTMLInputElement;
}

function rowFor(projectId: string): HTMLElement {
  return document.querySelector(`.project-item[data-project-id="${projectId}"]`) as HTMLElement;
}

function visibleIds(): string[] {
  return [...document.querySelectorAll<HTMLElement>('.project-row:not(.hidden) > .project-item[data-project-id]')]
    .map((el) => el.dataset.projectId!);
}

function type(value: string) {
  const el = input();
  el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

function key(k: string, init: KeyboardEventInit = {}) {
  const ev = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init });
  input().dispatchEvent(ev);
  return ev;
}

function highlightedId(): string | undefined {
  return (document.querySelector('.project-item.search-highlight') as HTMLElement | null)?.dataset.projectId;
}

async function seed() {
  const ctx = await setup();
  const { appState } = ctx;
  const alpha = appState.addProject('Alpha', '/work/shared/alpha');
  const beta = appState.addProject('Beta Tools', '/work/shared/beta');
  const gamma = appState.addProject('gamma-alpha', '/work/shared/gamma');
  appState.setActiveProject(beta.id);
  return { ...ctx, alpha, beta, gamma };
}

describe('projectMatchesQuery', () => {
  it('matches partially and case-insensitively on the trimmed query', async () => {
    const { projectMatchesQuery } = await import('./sidebar-search.js');
    expect(projectMatchesQuery('FineVibe', 'vib')).toBe(true);
    expect(projectMatchesQuery('finevibe', 'FINE')).toBe(true);
    expect(projectMatchesQuery('finevibe', '  evi  ')).toBe(true);
    expect(projectMatchesQuery('finevibe', 'xyz')).toBe(false);
  });

  it('matches everything for an empty or whitespace-only query', async () => {
    const { projectMatchesQuery } = await import('./sidebar-search.js');
    expect(projectMatchesQuery('anything', '')).toBe(true);
    expect(projectMatchesQuery('anything', '   ')).toBe(true);
  });

  it('matches CJK names as substrings', async () => {
    const { projectMatchesQuery } = await import('./sidebar-search.js');
    expect(projectMatchesQuery('我的项目', '项目')).toBe(true);
    expect(projectMatchesQuery('我的项目', '其他')).toBe(false);
  });
});

describe('sidebar project search', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('renders the field above the list, labelled, and shows it with zero projects', async () => {
    await setup();
    const field = input();
    expect(field).not.toBeNull();
    expect(field.placeholder).toBe('Search projects');
    expect(field.getAttribute('aria-label')).toBe('Filter projects by name');
    const search = document.getElementById('project-search')!;
    const list = document.getElementById('project-list')!;
    expect(search.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(search.classList.contains('hidden')).toBe(false);
  });

  it('shows the empty-state line when there are no projects to match', async () => {
    await setup();
    type('x');
    const empty = document.querySelector('.project-search-empty');
    expect(empty?.textContent).toBe('No projects match "x"');
    // OPEN-75: the line sits after the list, never inside the role="list".
    const list = document.getElementById('project-list')!;
    expect(list.contains(empty)).toBe(false);
    expect(list.nextElementSibling).toBe(empty);
  });

  it('filters on the name and never on the path', async () => {
    const { alpha, gamma } = await seed();
    type('ALPHA');
    expect(visibleIds()).toEqual([alpha.id, gamma.id]);
    // Every path contains "shared"; no name does.
    type('shared');
    expect(visibleIds()).toEqual([]);
  });

  it('keeps favorites first among the matches', async () => {
    const { appState, alpha, gamma } = await seed();
    appState.toggleProjectFavorite(gamma.id);
    type('alpha');
    expect(visibleIds()).toEqual([gamma.id, alpha.id]);
  });

  it('shows an escaped empty state and removes it when the query clears', async () => {
    await seed();
    type('<img src=x>');
    const empty = document.querySelector('.project-search-empty') as HTMLElement;
    expect(empty).not.toBeNull();
    expect(empty.getAttribute('role')).toBe('status');
    expect(empty.textContent).toBe('No projects match "<img src=x>"');
    expect(empty.querySelector('img')).toBeNull();
    type('');
    // Removal clears the after-list slot too (OPEN-75 placement).
    expect(document.getElementById('project-list')!.nextElementSibling?.classList.contains('project-search-empty')).toBe(false);
    expect(document.querySelector('.project-search-empty')).toBeNull();
    expect(visibleIds()).toHaveLength(3);
  });

  it('Escape clears a non-empty query, then blurs on the next press', async () => {
    await seed();
    input().focus();
    type('alpha');
    const ev = key('Escape');
    expect(ev.defaultPrevented).toBe(true);
    expect(input().value).toBe('');
    expect(visibleIds()).toHaveLength(3);
    expect(document.activeElement).toBe(input());
    key('Escape');
    expect(document.activeElement).not.toBe(input());
  });

  it('Enter activates the first match, clears the query and restores the full list', async () => {
    const { appState, alpha } = await seed();
    input().focus();
    type('alpha');
    key('Enter');
    expect(appState.activeProjectId).toBe(alpha.id);
    expect(input().value).toBe('');
    expect(visibleIds()).toHaveLength(3);
    expect(rowFor(alpha.id).classList.contains('active')).toBe(true);
    expect(document.activeElement).not.toBe(input());
  });

  it('Enter does nothing with no matches or during IME composition', async () => {
    const { appState, alpha, beta } = await seed();
    type('zzz');
    key('Enter');
    expect(appState.activeProjectId).toBe(beta.id);
    expect(input().value).toBe('zzz');

    type('alpha');
    key('Enter', { isComposing: true });
    expect(appState.activeProjectId).toBe(beta.id);
    expect(input().value).toBe('alpha');
    expect(alpha.id).toBeDefined();
  });

  it('arrow keys move the highlight, clamped at both ends, and Enter picks it', async () => {
    const { appState, alpha, gamma } = await seed();
    type('alpha');
    expect(highlightedId()).toBe(alpha.id);
    expect(input().getAttribute('aria-activedescendant')).toBe(`project-item-${alpha.id}`);
    key('ArrowUp');
    expect(highlightedId()).toBe(alpha.id);
    key('ArrowDown');
    expect(highlightedId()).toBe(gamma.id);
    key('ArrowDown');
    expect(highlightedId()).toBe(gamma.id);
    key('Enter');
    expect(appState.activeProjectId).toBe(gamma.id);
    expect(highlightedId()).toBeUndefined();
    expect(input().hasAttribute('aria-activedescendant')).toBe(false);
  });

  it('clicking a filtered row clears the query and activates it', async () => {
    const { appState, gamma } = await seed();
    type('gamma');
    rowFor(gamma.id).click();
    expect(appState.activeProjectId).toBe(gamma.id);
    expect(input().value).toBe('');
    expect(visibleIds()).toHaveLength(3);
    expect(rowFor(gamma.id).classList.contains('active')).toBe(true);
  });

  it('clicking the already-active row while filtering still clears the query', async () => {
    const { appState, beta } = await seed();
    type('beta');
    rowFor(beta.id).click();
    expect(appState.activeProjectId).toBe(beta.id);
    expect(input().value).toBe('');
    expect(visibleIds()).toHaveLength(3);
  });

  it('turns drag-reorder off while filtering and back on after clearing', async () => {
    const { alpha } = await seed();
    type('alpha');
    expect(rowFor(alpha.id).draggable).toBe(false);
    type('');
    expect(rowFor(alpha.id).draggable).toBe(true);
  });

  it('keeps the filter and the field across a re-render and an external project switch', async () => {
    const { appState, alpha, gamma } = await seed();
    const field = input();
    field.focus();
    type('alpha');
    appState.setActiveProject(alpha.id); // external switch: query kept (owner decision)
    expect(input()).toBe(field);
    expect(document.activeElement).toBe(field);
    expect(field.value).toBe('alpha');
    expect(visibleIds()).toEqual([alpha.id, gamma.id]);
  });

  it('collapsing the sidebar clears the query', async () => {
    const { appState } = await seed();
    type('alpha');
    appState.toggleSidebar();
    expect(input().value).toBe('');
    expect(visibleIds()).toHaveLength(3);
  });

  it('adding a project clears the query so the new project is visible', async () => {
    const { appState } = await seed();
    type('alpha');
    const added = appState.addProject('Delta', '/work/shared/delta');
    expect(input().value).toBe('');
    expect(visibleIds()).toContain(added.id);
  });

  it('relabels the field when the locale changes', async () => {
    const { i18n } = await seed();
    i18n.setLocale('zh-CN');
    try {
      expect(input().placeholder).toBe('搜索项目');
      expect(input().getAttribute('aria-label')).toBe('按名称筛选项目');
    } finally {
      i18n.setLocale('en');
    }
  });

  it('the clear button empties the query and keeps focus in the field', async () => {
    await seed();
    input().focus();
    type('alpha');
    const btn = document.querySelector('.project-search-clear') as HTMLButtonElement;
    expect(btn.classList.contains('hidden')).toBe(false);
    btn.click();
    expect(input().value).toBe('');
    expect(btn.classList.contains('hidden')).toBe(true);
    expect(visibleIds()).toHaveLength(3);
    expect(document.activeElement).toBe(input());
  });
});
