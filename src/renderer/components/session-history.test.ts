import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ArchivedSession } from '../../shared/types.js';

// Test-local row shape for the mocked history. OPEN-203: tied to the real
// ArchivedSession so a field rename fails compilation here; providerId stays
// loose because legacy rows have no provider and the filter suite passes
// arbitrary strings.
type HistoryRowMock = Omit<ArchivedSession, 'providerId'> & { providerId: string | undefined };

const mockAppState = vi.hoisted(() => {
  const listeners = new Map<string, Set<() => void>>();
  const state = {
    preferences: { sessionHistoryEnabled: true, sidebarViews: { sessionHistory: true } } as {
      sessionHistoryEnabled: boolean; sidebarViews: { sessionHistory: boolean }; defaultProvider?: string;
    },
    projects: [] as Array<{ id: string; sessionHistory: unknown[]; defaultProvider?: string }>,
    activeProject: {
      id: 'p1',
      defaultProvider: 'codex' as string | undefined,
      sessionHistory: ([
        {
          id: 'h1',
          name: 'Codex session',
          providerId: 'codex',
          cliSessionId: 'cli-1',
          createdAt: '2026-03-31T08:00:00.000Z',
          closedAt: '2026-03-31T09:00:00.000Z',
          cost: { totalCostUsd: 0.42, totalInputTokens: 1000, totalOutputTokens: 500, totalDurationMs: 5000 },
        },
      ]) as HistoryRowMock[],
    },
    on: vi.fn((event: string, cb: () => void) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(cb);
      return () => listeners.get(event)?.delete(cb);
    }),
    getSessionHistory: vi.fn(() => state.activeProject.sessionHistory),
    clearSessionHistory: vi.fn(),
    toggleBookmark: vi.fn(),
    removeHistoryEntry: vi.fn(),
    resumeFromHistory: vi.fn(),
    resumeFromHistorySafe: vi.fn(() => Promise.resolve()),
    emit(event: string, data?: unknown) {
      listeners.get(event)?.forEach(cb => (cb as (d?: unknown) => void)(data));
    },
    reset() {
      listeners.clear();
      state.preferences.sessionHistoryEnabled = true;
      state.preferences.sidebarViews.sessionHistory = true;
      delete state.preferences.defaultProvider;
      state.activeProject = {
        id: 'p1',
        defaultProvider: 'codex',
        sessionHistory: [
          {
            id: 'h1',
            name: 'Codex session',
            providerId: 'codex',
            cliSessionId: 'cli-1',
            createdAt: '2026-03-31T08:00:00.000Z',
            closedAt: '2026-03-31T09:00:00.000Z',
            cost: { totalCostUsd: 0.42, totalInputTokens: 1000, totalOutputTokens: 500, totalDurationMs: 5000 },
          },
        ],
      };
      state.projects = [state.activeProject];
      state.getSessionHistory.mockImplementation(() => state.activeProject.sessionHistory);
      state.clearSessionHistory.mockClear();
      state.toggleBookmark.mockClear();
      state.removeHistoryEntry.mockClear();
      state.resumeFromHistory.mockClear();
      state.resumeFromHistorySafe.mockClear();
      state.on.mockClear();
    },
  };
  state.projects = [state.activeProject];
  return state;
});

vi.mock('../state.js', () => ({
  appState: mockAppState,
}));

vi.mock('../provider-availability.js', () => ({
  loadProviderAvailability: vi.fn(() => Promise.resolve()),
  getProviderDisplayName: (id: string) => ({ claude: 'Claude Code', codex: 'Codex CLI', 'pi-bolt': 'Pi-Bolt' } as Record<string, string>)[id] ?? id,
}));

vi.mock('./resume-with-provider-menu.js', () => ({
  buildResumeWithProviderItems: vi.fn(() => []),
}));

class FakeClassList {
  constructor(private owner: FakeElement) {}

  add(...tokens: string[]): void {
    const set = new Set(this.owner.className.split(/\s+/).filter(Boolean));
    for (const token of tokens) set.add(token);
    this.owner.className = Array.from(set).join(' ');
  }

  remove(...tokens: string[]): void {
    const removeSet = new Set(tokens);
    this.owner.className = this.owner.className
      .split(/\s+/)
      .filter(token => token && !removeSet.has(token))
      .join(' ');
  }

  toggle(token: string, force?: boolean): boolean {
    const has = this.contains(token);
    const shouldHave = force ?? !has;
    if (shouldHave) this.add(token);
    else this.remove(token);
    return shouldHave;
  }

  contains(token: string): boolean {
    return this.owner.className.split(/\s+/).includes(token);
  }
}

class FakeElement {
  children: FakeElement[] = [];
  style: Record<string, string> = {};
  className = '';
  textContent = '';
  title = '';
  value = '';
  type = '';
  placeholder = '';
  src = '';
  alt = '';
  onerror: (() => unknown) | null = null;
  parentNode: FakeElement | null = null;
  listeners = new Map<string, Array<() => void>>();
  classList = new FakeClassList(this);

  constructor(public tagName: string, public ownerDocument: FakeDocument) {}

  set innerHTML(value: string) {
    this.textContent = value;
    if (value === '') this.children = [];
  }

  get innerHTML(): string {
    return this.textContent;
  }

  appendChild(child: FakeElement): FakeElement {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  get firstChild(): FakeElement | null {
    return this.children[0] ?? null;
  }

  insertBefore(child: FakeElement, before: FakeElement | null): FakeElement {
    child.parentNode = this;
    const index = before ? this.children.indexOf(before) : -1;
    if (index === -1) this.children.push(child);
    else this.children.splice(index, 0, child);
    return child;
  }

  remove(): void {
    const parent = this.parentNode;
    if (!parent) return;
    parent.children = parent.children.filter(c => c !== this);
    this.parentNode = null;
  }

  addEventListener(event: string, cb: () => void): void {
    const existing = this.listeners.get(event) ?? [];
    existing.push(cb);
    this.listeners.set(event, existing);
  }

  dispatch(event: string, payload?: unknown): void {
    for (const cb of this.listeners.get(event) ?? []) (cb as (e?: unknown) => void)(payload);
  }

  getBoundingClientRect(): { right: number; bottom: number; width: number; height: number } {
    return { right: 0, bottom: 0, width: 0, height: 0 };
  }

  querySelector(selector: string): FakeElement | null {
    if (!selector.startsWith('.')) return null;
    const className = selector.slice(1);
    for (const child of this.children) {
      if (child.classList.contains(className)) return child;
      const nested = child.querySelector(selector);
      if (nested) return nested;
    }
    return null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const results: FakeElement[] = [];
    if (!selector.startsWith('.')) return results;
    const className = selector.slice(1);
    for (const child of this.children) {
      if (child.classList.contains(className)) results.push(child);
      results.push(...child.querySelectorAll(selector));
    }
    return results;
  }
}

class FakeDocument {
  body: FakeElement;
  private elementsById = new Map<string, FakeElement>();

  constructor() {
    this.body = new FakeElement('body', this);
  }

  createElement(tagName: string): FakeElement {
    return new FakeElement(tagName, this);
  }

  getElementById(id: string): FakeElement {
    let el = this.elementsById.get(id);
    if (!el) {
      el = new FakeElement('div', this);
      this.elementsById.set(id, el);
    }
    return el;
  }

  addEventListener = vi.fn();
}

async function renderHistory(): Promise<FakeElement> {
  vi.resetModules();
  const doc = new FakeDocument();
  const container = doc.createElement('div');
  vi.stubGlobal('document', doc);

  const { renderSessionHistory } = await import('./session-history.js');
  renderSessionHistory(mockAppState.activeProject as never, container as never);
  return container;
}

beforeEach(() => {
  mockAppState.reset();
  vi.unstubAllGlobals();
});

describe('renderSessionHistory', () => {
  it('renders the provider name in the subtitle after the cost', async () => {
    const container = await renderHistory();
    const details = container.querySelector('.history-item-details');

    expect(details).not.toBeNull();
    expect(details?.textContent).toContain('$0.42');
    expect(details?.textContent).toContain('Codex CLI');
    expect(details?.textContent?.indexOf('$0.42')).toBeLessThan(details?.textContent?.indexOf('Codex CLI') ?? -1);
  });

  it('renders the provider name even when cost is missing', async () => {
    mockAppState.activeProject.sessionHistory[0].cost = null;
    const container = await renderHistory();
    const details = container.querySelector('.history-item-details');

    expect(details?.textContent).toContain('Codex CLI');
  });

  it('shows empty state when there is no history', async () => {
    mockAppState.activeProject.sessionHistory = [];
    const container = await renderHistory();
    const empty = container.querySelector('.history-empty');
    expect(empty?.textContent).toBe('No Codex CLI sessions yet');
  });

  it('renders search, bookmark filter, and clear buttons', async () => {
    const container = await renderHistory();
    expect(container.querySelector('.history-search')).not.toBeNull();
    expect(container.querySelector('.history-bookmark-filter')).not.toBeNull();
    expect(container.querySelector('.history-clear-btn')).not.toBeNull();
  });

  it('does not render a per-row remove button', async () => {
    const container = await renderHistory();
    expect(container.querySelector('.history-item')).not.toBeNull();
    expect(container.querySelector('.history-remove-btn')).toBeNull();
  });

  it('offers Remove from history in the right-click menu which removes the entry', async () => {
    vi.resetModules();
    const doc = new FakeDocument();
    const container = doc.createElement('div');
    vi.stubGlobal('document', doc);
    vi.stubGlobal('window', { innerWidth: 1000, innerHeight: 800 });

    const { renderSessionHistory } = await import('./session-history.js');
    renderSessionHistory(mockAppState.activeProject as never, container as never);

    const item = container.querySelector('.history-item');
    expect(item).not.toBeNull();
    item!.dispatch('contextmenu', { preventDefault() {}, stopPropagation() {}, clientX: 10, clientY: 10 });

    const removeItem = doc.body.querySelector('.danger');
    expect(removeItem?.textContent).toBe('Remove from history');

    removeItem!.dispatch('click', { stopPropagation() {} });
    expect(mockAppState.removeHistoryEntry).toHaveBeenCalledWith('p1', 'h1');
  });

  it('renders the running dot before the title, not after', async () => {
    vi.resetModules();
    const doc = new FakeDocument();
    const container = doc.createElement('div');
    vi.stubGlobal('document', doc);
    vi.stubGlobal('window', { innerWidth: 1000, innerHeight: 800 });

    mockAppState.activeProject.sessionHistory = [
      {
        id: 'h-live',
        name: 'Running session',
        providerId: 'codex',
        cliSessionId: 'cli-live',
        createdAt: '2026-03-31T08:00:00.000Z',
        state: 'active',
        liveSessionId: 's1',
        cost: null,
      },
    ];

    const { renderSessionHistory } = await import('./session-history.js');
    renderSessionHistory(mockAppState.activeProject as never, container as never);

    const name = container.querySelector('.history-item-name') as FakeElement | null;
    expect(name).not.toBeNull();
    const dot = name!.querySelector('.history-active-dot') as FakeElement | null;
    expect(dot).not.toBeNull();
    // The dot must precede the title node: a regression to appendChild (dot
    // after the title) must fail here.
    expect(name!.firstChild).toBe(dot);
  });

  it('omits Remove from history for the row of a running session', async () => {
    vi.resetModules();
    const doc = new FakeDocument();
    const container = doc.createElement('div');
    vi.stubGlobal('document', doc);
    vi.stubGlobal('window', { innerWidth: 1000, innerHeight: 800 });

    mockAppState.activeProject.sessionHistory = [
      {
        id: 'h-live',
        name: 'Running session',
        providerId: 'codex',
        cliSessionId: 'cli-live',
        createdAt: '2026-03-31T08:00:00.000Z',
        state: 'active',
        liveSessionId: 's1',
        cost: null,
      },
    ];

    const { renderSessionHistory } = await import('./session-history.js');
    renderSessionHistory(mockAppState.activeProject as never, container as never);

    const liveItem = container.querySelector('.history-item');
    expect(liveItem).not.toBeNull();
    liveItem!.dispatch('contextmenu', { preventDefault() {}, stopPropagation() {}, clientX: 10, clientY: 10 });

    expect(doc.body.querySelector('.danger')).toBeNull();
    const items = doc.body
      .querySelectorAll('.tab-context-menu-item')
      .map((el: FakeElement) => el.textContent);
    expect(items).toContain('Export session (zip)…');
  });

  it('isolates panel instances so closing one key keeps the other live', async () => {
    vi.resetModules();
    const doc = new FakeDocument();
    const sidebarContainer = doc.createElement('div');
    const dialogContainer = doc.createElement('div');
    vi.stubGlobal('document', doc);

    const { renderSessionHistory, closeSessionHistory } = await import('./session-history.js');
    const project = mockAppState.activeProject as never;

    renderSessionHistory(project, sidebarContainer as never);
    renderSessionHistory(project, dialogContainer as never, 'dialog');

    expect(sidebarContainer.querySelector('.history-list')).not.toBeNull();
    expect(dialogContainer.querySelector('.history-list')).not.toBeNull();

    closeSessionHistory(mockAppState.activeProject.id, 'dialog');

    expect(dialogContainer.innerHTML).toBe('');
    expect(sidebarContainer.querySelector('.history-list')).not.toBeNull();
  });

  it('closeSessionHistory without a key clears every panel for the project', async () => {
    vi.resetModules();
    const doc = new FakeDocument();
    const sidebarContainer = doc.createElement('div');
    const dialogContainer = doc.createElement('div');
    vi.stubGlobal('document', doc);

    const { renderSessionHistory, closeSessionHistory } = await import('./session-history.js');
    const project = mockAppState.activeProject as never;

    renderSessionHistory(project, sidebarContainer as never);
    renderSessionHistory(project, dialogContainer as never, 'dialog');

    closeSessionHistory(mockAppState.activeProject.id);

    expect(sidebarContainer.innerHTML).toBe('');
    expect(dialogContainer.innerHTML).toBe('');
  });
});

describe('crash badge', () => {
  it('renders a crash badge with the reason in the title for entries with exitReason', async () => {
    mockAppState.activeProject.sessionHistory[0].exitReason = 'unhandled_rejection';
    const container = await renderHistory();
    const badge = container.querySelector('.history-crash-badge');

    expect(badge).not.toBeNull();
    expect(badge?.title).toBe('Session ended unexpectedly: unhandled_rejection');
  });

  it('does not render a crash badge for entries without exitReason', async () => {
    const container = await renderHistory();
    expect(container.querySelector('.history-crash-badge')).toBeNull();
  });

  it('shows a resume action and process details for a crashed session', async () => {
    Object.assign(mockAppState.activeProject.sessionHistory[0], {
      exitReason: 'unhandled_rejection', exitCode: 1, processId: 2028,
    });
    const container = await renderHistory();
    const badge = container.querySelector('.history-crash-badge');
    expect(badge?.title).toContain('PID 2028');
    const resume = container.querySelector('.history-resume-btn');
    expect(resume?.textContent).toBe('Resume');
    resume!.dispatch('click', { stopPropagation() {} });
    expect(mockAppState.resumeFromHistorySafe).toHaveBeenCalledWith('p1', 'h1');
  });

  it('does not render a transcript-missing row (pruned before display)', async () => {
    Object.assign(mockAppState.activeProject.sessionHistory[0], {
      exitReason: 'unhandled_rejection', processId: 2028, transcriptAvailable: false,
    });
    const container = await renderHistory();
    expect(container.querySelector('.history-item')).toBeNull();
  });
});

describe('transcript-missing rows', () => {
  // The state layer removes a row when its transcript probe comes back empty;
  // the panel never shows it, and the toast explains why.
  it('never renders a transcript-missing row', async () => {
    Object.assign(mockAppState.activeProject.sessionHistory[0], { transcriptAvailable: false });
    const container = await renderHistory();
    expect(container.querySelector('.history-item')).toBeNull();
  });

  it('toasts the reason when a transcript-missing event arrives', async () => {
    vi.resetModules();
    const doc = new FakeDocument();
    vi.stubGlobal('document', doc);
    const { initSessionHistory } = await import('./session-history.js');
    initSessionHistory();

    // Payload-less defensive path (the history-changed idiom): still explain.
    mockAppState.emit('transcript-missing');

    const toast = doc.body.querySelector('.history-toast');
    expect(toast).not.toBeNull();
    expect(toast?.textContent).toBe('Transcript no longer on disk');
  });

  it('names the removed row in the toast when the payload carries its name', async () => {
    vi.resetModules();
    const doc = new FakeDocument();
    vi.stubGlobal('document', doc);
    const { initSessionHistory } = await import('./session-history.js');
    initSessionHistory();

    mockAppState.emit('transcript-missing', { projectId: 'p1', archivedId: 'h1', name: 'Codex session' });

    const toast = doc.body.querySelector('.history-toast');
    expect(toast?.textContent).toBe('Can\'t resume "Codex session": its transcript is no longer on disk.');
  });
});

describe('session history tool scope', () => {
  function row(id: string, providerId: string | undefined, extra: Record<string, unknown> = {}) {
    return {
      id,
      name: `${id} session`,
      providerId,
      cliSessionId: `cli-${id}`,
      createdAt: '2026-03-31T08:00:00.000Z',
      closedAt: '2026-03-31T09:00:00.000Z',
      cost: null,
      ...extra,
    };
  }

  function names(container: FakeElement): string[] {
    return container.querySelectorAll('.history-item-name').map((el) => el.textContent ?? '');
  }

  /** Render with the module's listeners attached, so appState events reach the panel. */
  async function renderLive(): Promise<FakeElement> {
    vi.resetModules();
    const doc = new FakeDocument();
    const container = doc.createElement('div');
    vi.stubGlobal('document', doc);
    const mod = await import('./session-history.js');
    mod.initSessionHistory();
    mod.renderSessionHistory(mockAppState.activeProject as never, container as never);
    return container;
  }

  beforeEach(() => {
    mockAppState.activeProject.sessionHistory = [
      row('codex1', 'codex'),
      row('claude1', 'claude'),
      row('legacy', undefined),
      row('bolt1', 'pi-bolt'),
    ];
  });

  it("lists only the project tool's rows and names the tool with the hidden count", async () => {
    const container = await renderHistory();
    expect(names(container)).toEqual(['codex1 session']);
    expect(container.querySelector('.history-scope-note')?.textContent)
      .toBe('Codex CLI sessions · 3 from other tools hidden');
  });

  it('treats a row without a provider as a Claude Code row', async () => {
    mockAppState.activeProject.defaultProvider = 'claude';
    const container = await renderHistory();
    expect(names(container).sort()).toEqual(['claude1 session', 'legacy session']);
  });

  it('falls back to the global default when the project has no tool of its own', async () => {
    mockAppState.activeProject.defaultProvider = undefined;
    mockAppState.preferences.defaultProvider = 'pi-bolt';
    const container = await renderHistory();
    expect(names(container)).toEqual(['bolt1 session']);
  });

  it('names the tool in the empty state and counts the hidden rows', async () => {
    mockAppState.activeProject.sessionHistory = [row('claude1', 'claude')];
    const container = await renderHistory();
    expect(container.querySelector('.history-empty')?.textContent)
      .toBe('No Codex CLI sessions yet (1 from other tools hidden)');
  });

  it('re-filters live when the project tool changes, and hidden rows come back unchanged', async () => {
    const container = await renderLive();
    expect(names(container)).toEqual(['codex1 session']);

    mockAppState.activeProject.defaultProvider = 'pi-bolt';
    mockAppState.emit('project-changed');
    expect(names(container)).toEqual(['bolt1 session']);

    mockAppState.activeProject.defaultProvider = 'codex';
    mockAppState.emit('project-changed');
    expect(names(container)).toEqual(['codex1 session']);
    expect(mockAppState.activeProject.sessionHistory).toHaveLength(4);
  });

  it('re-filters when the global default it falls back to changes', async () => {
    mockAppState.activeProject.defaultProvider = undefined;
    const container = await renderLive();
    expect(names(container).sort()).toEqual(['claude1 session', 'legacy session']);

    mockAppState.preferences.defaultProvider = 'pi-bolt';
    mockAppState.emit('preferences-changed');
    expect(names(container)).toEqual(['bolt1 session']);
  });

  it('does not re-render when an event leaves the tool unchanged', async () => {
    const container = await renderLive();
    const note = container.querySelector('.history-scope-note');
    mockAppState.emit('project-changed');
    mockAppState.emit('preferences-changed');
    expect(container.querySelector('.history-scope-note')).toBe(note);
  });

  it("Clear passes the panel's tool so other tools' rows are kept", async () => {
    const confirm = vi.fn();
    vi.doMock('./modal.js', () => ({ showConfirmDialog: confirm }));
    try {
      const container = await renderHistory();
      container.querySelector('.history-clear-btn')?.dispatch('click');
      expect(confirm).toHaveBeenCalledTimes(1);
      const [, message, opts] = confirm.mock.calls[0] as [string, string, { onConfirm: () => void }];
      expect(message).toContain('Codex CLI');
      opts.onConfirm();
      expect(mockAppState.clearSessionHistory).toHaveBeenCalledWith('p1', 'codex');
    } finally {
      vi.doUnmock('./modal.js');
    }
  });
});
