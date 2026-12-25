import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContextWindowInfo, CostInfo, ProjectLead, ProjectRecord, ProviderId, SessionRecord } from '../../shared/types.js';
import { RESIZE_COALESCE_MS } from './terminal-utils.js';

const providerCaps = new Map([
  ['claude', { costTracking: true, contextWindow: true, pendingPromptTrigger: 'startup-arg', systemPromptInjection: true }],
  ['gemini', { costTracking: false, contextWindow: false, pendingPromptTrigger: 'startup-arg', systemPromptInjection: false }],
  ['codex', { costTracking: false, contextWindow: false, pendingPromptTrigger: 'startup-arg', systemPromptInjection: true }],
  ['copilot', { costTracking: false, contextWindow: false, pendingPromptTrigger: 'startup-arg', systemPromptInjection: false }],
]);

const mockPtyWrite = vi.fn();
const mockPtyKill = vi.fn();

class FakeTerminal {
  cols = 120;
  rows = 30;
  options: Record<string, unknown>;
  private keyHandler: ((e: KeyboardEvent) => boolean) | null = null;
  private _selection = '';
  dataHandlers: Array<(data: string) => void> = [];
  keyHandlers: Array<(e: { key: string; domEvent: KeyboardEvent }) => void> = [];
  focusCount = 0;

  constructor(options: Record<string, unknown> = {}) {
    this.options = options;
  }

  loadAddon(): void {}
  attachCustomKeyEventHandler(handler: (e: KeyboardEvent) => boolean): void {
    this.keyHandler = handler;
  }
  // Alt-screen wheel forwarding (terminal-wheel-scroll) captures its handler
  // here, mirroring how the win32 key adapter captures the key handler.
  attachCustomWheelEventHandler(handler: (e: WheelEvent) => boolean): void {
    this.wheelHandler = handler;
  }
  wheelHandler: ((e: WheelEvent) => boolean) | null = null;
  simulateKey(event: Partial<KeyboardEvent>): boolean {
    return this.keyHandler ? this.keyHandler(event as KeyboardEvent) : true;
  }
  getSelection(): string { return this._selection; }
  setSelection(s: string): void { this._selection = s; }
  registerLinkProvider(): void {}
  onData(cb: (data: string) => void): void { this.dataHandlers.push(cb); }
  onKey(cb: (e: { key: string; domEvent: KeyboardEvent }) => void): void { this.keyHandlers.push(cb); }
  onSelectionChange(): void {}
  open(): void {}
  // OPEN-24 backpressure probe shape: mirrors xterm's private WriteBuffer so
  // pendingWriteChars() can measure it, and write() can be told to throw the
  // real xterm discard error once pending data crosses a test-set limit.
  _core = { _writeBuffer: { _pendingData: 0, _writeBuffer: [] as string[] } };
  writeCount = 0;
  written: string[] = [];
  overflowAfter = Number.POSITIVE_INFINITY;
  private parsedCbs: Array<() => void> = [];
  write(data: string): void {
    this.writeCount++;
    this.written.push(data);
    this._core._writeBuffer._pendingData += data.length;
    if (this._core._writeBuffer._pendingData > this.overflowAfter) {
      throw new Error('write data discarded, use flow control to avoid losing data');
    }
  }
  onWriteParsed(cb: () => void): { dispose(): void } {
    this.parsedCbs.push(cb);
    return { dispose: () => { this.parsedCbs = this.parsedCbs.filter((f) => f !== cb); } };
  }
  /** Test helper: fire the drain event xterm raises after parsing. */
  emitWriteParsed(): void { for (const cb of this.parsedCbs.slice()) cb(); }
  focus(): void { this.focusCount++; }
  dispose(): void {}
}

vi.mock('@xterm/xterm', () => ({ Terminal: FakeTerminal }));

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class FakeFitAddon {
    fit(): void {}
  },
}));

vi.mock('@xterm/addon-webgl', () => ({
  WebglAddon: class FakeWebglAddon {
    onContextLoss = () => ({ dispose() {} });
    dispose() {}
  },
}));

vi.mock('@xterm/addon-search', () => ({
  SearchAddon: class FakeSearchAddon {},
}));

vi.mock('@xterm/addon-web-links', () => ({
  WebLinksAddon: class FakeWebLinksAddon {
    constructor(_cb: unknown) {}
  },
}));

vi.mock('../session-activity.js', () => ({
  initSession: vi.fn(),
  removeSession: vi.fn(),
}));

vi.mock('../session-insights.js', () => ({
  markFreshSession: vi.fn(),
}));

vi.mock('../session-cost.js', () => ({
  removeSession: vi.fn(),
  getCost: vi.fn(() => null),
  formatTokens: (n: number) => String(n),
}));

vi.mock('../session-context.js', () => ({
  removeSession: vi.fn(),
  getContext: vi.fn(() => null),
  getContextSeverity: vi.fn((pct: number) => (pct >= 90 ? 'critical' : pct >= 70 ? 'warning' : '')),
}));

vi.mock('../provider-availability.js', () => ({
  getProviderCapabilities: vi.fn((providerId: string) => providerCaps.get(providerId) ?? null),
}));

vi.mock('./terminal-link-provider.js', () => ({
  FilePathLinkProvider: class FakeFilePathLinkProvider {},
  GithubLinkProvider: class FakeGithubLinkProvider {},
}));

vi.mock('./terminal-context-menu.js', () => ({
  showTerminalContextMenu: vi.fn(),
}));

vi.mock('./hover-card.js', () => ({
  attachHoverCard: vi.fn(),
}));

class FakeClassList {
  private values = new Set<string>();

  add(...tokens: string[]): void {
    for (const token of tokens) this.values.add(token);
  }

  remove(...tokens: string[]): void {
    for (const token of tokens) this.values.delete(token);
  }

  toggle(token: string, force?: boolean): boolean {
    const shouldAdd = force ?? !this.values.has(token);
    if (shouldAdd) this.values.add(token);
    else this.values.delete(token);
    return shouldAdd;
  }

  contains(token: string): boolean {
    return this.values.has(token);
  }

  get value(): string {
    return [...this.values].join(' ');
  }

  set value(v: string) {
    this.values = new Set(v.split(/\s+/).filter(Boolean));
  }
}

class FakeElement {
  children: FakeElement[] = [];
  parentElement: FakeElement | null = null;
  classList = new FakeClassList();
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  textContent = '';

  constructor(public tagName: string) {}

  // One source of truth, as in the DOM: production reads classList while most
  // setup writes className, and letting them drift makes these tests lie.
  get className(): string {
    return this.classList.value;
  }

  set className(value: string) {
    this.classList.value = value;
  }

  appendChild(child: FakeElement): FakeElement {
    // Mirror the DOM: appending a node that already has a parent moves it.
    child.remove();
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  append(...children: FakeElement[]): void {
    for (const child of children) this.appendChild(child);
  }

  replaceChildren(...children: FakeElement[]): void {
    for (const child of this.children) child.parentElement = null;
    this.children = [];
    for (const child of children) this.appendChild(child);
  }

  remove(): void {
    if (!this.parentElement) return;
    this.parentElement.children = this.parentElement.children.filter((child) => child !== this);
    this.parentElement = null;
  }

  listeners = new Map<string, Array<(e: unknown) => void>>();

  addEventListener(type: string, handler: (e: unknown) => void): void {
    const handlers = this.listeners.get(type) ?? [];
    handlers.push(handler);
    this.listeners.set(type, handlers);
  }

  // Tests dispatch through the recorded handlers, as the DOM does.
  dispatchEvent(type: string, event: unknown = {}): void {
    for (const handler of this.listeners.get(type) ?? []) handler(event);
  }

  matches(selector: string): boolean {
    return selector.split(',').some((part) => {
      const sel = part.trim();
      if (sel.startsWith('.')) return this.hasClass(sel.slice(1));
      return this.tagName.toLowerCase() === sel.toLowerCase();
    });
  }

  closest(selector: string): FakeElement | null {
    let node: FakeElement | null = this as FakeElement;
    while (node) {
      if (node.matches(selector)) return node;
      node = node.parentElement;
    }
    return null;
  }

  hasClass(name: string): boolean {
    return this.classList.contains(name);
  }

  querySelector(selector: string): FakeElement | null {
    if (selector.startsWith('.')) {
      const className = selector.slice(1);
      return this.find((child) => child.hasClass(className));
    }
    return null;
  }

  private find(predicate: (el: FakeElement) => boolean): FakeElement | null {
    for (const child of this.children) {
      if (predicate(child)) return child;
      const nested = child.find(predicate);
      if (nested) return nested;
    }
    return null;
  }
}

class FakeDocument {
  body = new FakeElement('body');
  activeElement: FakeElement | null = null;

  createElement(tagName: string): FakeElement {
    return new FakeElement(tagName);
  }
}

const mockClipboardWrite = vi.fn().mockResolvedValue(undefined);
// Terminal copies go through the main process, not navigator.clipboard (#160).
const mockFineVibeClipboardWrite = vi.fn().mockResolvedValue(undefined);

function makeWindowStub() {
  return {
    finevibe: {
      pty: {
        write: mockPtyWrite,
        kill: mockPtyKill,
        resize: vi.fn(),
        create: vi.fn(),
      },
      git: { getRemoteUrl: vi.fn(async () => null) },
      clipboard: { write: mockFineVibeClipboardWrite },
      app: { openExternal: vi.fn() },
    },
  };
}

describe('terminal pending prompt injection', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers();

    vi.stubGlobal('document', new FakeDocument());
    vi.stubGlobal('window', makeWindowStub());
    vi.stubGlobal('navigator', { platform: 'MacIntel', clipboard: { writeText: mockClipboardWrite } });
  });

  it('passes pending prompt as initialPrompt to pty.create for claude', async () => {
    const { createTerminalPane, setPendingPrompt, spawnTerminal } = await import('./terminal-pane.js');
    const mockPtyCreate = (window as any).finevibe.pty.create;

    createTerminalPane('claude-1', '/project', null, false, '', 'claude');
    setPendingPrompt('claude-1', 'fix the bug');
    await spawnTerminal('claude-1');

    expect(mockPtyCreate).toHaveBeenCalledWith('claude-1', '/project', null, false, '', 'claude', 'fix the bug', undefined, '', undefined, undefined);
    expect(mockPtyWrite).not.toHaveBeenCalled();
  });

  it('passes pending prompt as initialPrompt to pty.create for codex', async () => {
    const { createTerminalPane, setPendingPrompt, spawnTerminal } = await import('./terminal-pane.js');
    const mockPtyCreate = (window as any).finevibe.pty.create;

    createTerminalPane('codex-1', '/project', null, false, '', 'codex');
    setPendingPrompt('codex-1', 'fix the bug');
    await spawnTerminal('codex-1');

    expect(mockPtyCreate).toHaveBeenCalledWith('codex-1', '/project', null, false, '', 'codex', 'fix the bug', undefined, '', undefined, undefined);
    expect(mockPtyWrite).not.toHaveBeenCalled();
  });

  it('does not pass initialPrompt when no pending prompt is set', async () => {
    const { createTerminalPane, spawnTerminal } = await import('./terminal-pane.js');
    const mockPtyCreate = (window as any).finevibe.pty.create;

    createTerminalPane('claude-2', '/project', null, false, '', 'claude');
    await spawnTerminal('claude-2');

    expect(mockPtyCreate).toHaveBeenCalledWith('claude-2', '/project', null, false, '', 'claude', undefined, undefined, '', undefined, undefined);
  });

  it('does not inject pending prompt from PTY output', async () => {
    const { createTerminalPane, setPendingPrompt, handlePtyData, spawnTerminal } = await import('./terminal-pane.js');

    createTerminalPane('codex-2', '/project', null, false, '', 'codex');
    setPendingPrompt('codex-2', 'some prompt');
    await spawnTerminal('codex-2');

    handlePtyData('codex-2', 'some output');
    await vi.runAllTimersAsync();
    expect(mockPtyWrite).not.toHaveBeenCalled();
  });
});

describe('P2-22 GithubLinkProvider late-registration guard', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers();

    vi.stubGlobal('document', new FakeDocument());
    vi.stubGlobal('navigator', { platform: 'MacIntel', clipboard: { writeText: mockClipboardWrite } });
  });

  /** Window stub whose getRemoteUrl resolves a repo URL on a controllable tick. */
  function stubRemoteUrl() {
    let resolveUrl!: (v: string) => void;
    const promise = new Promise<string>((res) => { resolveUrl = res; });
    vi.stubGlobal('window', {
      finevibe: {
        pty: { write: mockPtyWrite, kill: mockPtyKill, resize: vi.fn(), create: vi.fn() },
        git: { getRemoteUrl: () => promise },
        clipboard: { write: mockFineVibeClipboardWrite },
        app: { openExternal: vi.fn() },
      },
    });
    return resolveUrl;
  }

  it('registers on the terminal while the pane is alive', async () => {
    const { createTerminalPane, getTerminalInstance } = await import('./terminal-pane.js');
    const resolveUrl = stubRemoteUrl();
    createTerminalPane('claude-g1', '/project', null, false, '', 'claude');
    const instance = getTerminalInstance('claude-g1')!;
    const spy = vi.spyOn(instance.terminal as any, 'registerLinkProvider');
    resolveUrl('https://github.com/o/r');
    await vi.advanceTimersByTimeAsync(0);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('P2-22: a destroy before the getRemoteUrl answer skips the registration (no provider on a disposed terminal)', async () => {
    const { createTerminalPane, destroyTerminal, getTerminalInstance } = await import('./terminal-pane.js');
    const resolveUrl = stubRemoteUrl();
    createTerminalPane('claude-g2', '/project', null, false, '', 'claude');
    const instance = getTerminalInstance('claude-g2')!;
    const spy = vi.spyOn(instance.terminal as any, 'registerLinkProvider');
    destroyTerminal('claude-g2');
    resolveUrl('https://github.com/o/r');
    await vi.advanceTimersByTimeAsync(0);
    expect(spy).not.toHaveBeenCalled();
  });

  it('panes of one project created together share a lookup; a later pane asks again', async () => {
    const { createTerminalPane, getTerminalInstance } = await import('./terminal-pane.js');
    const resolveUrl = stubRemoteUrl();
    const lookup = vi.spyOn(window.finevibe.git, 'getRemoteUrl');
    createTerminalPane('claude-g3', '/project', null, false, '', 'claude');
    createTerminalPane('claude-g4', '/project', null, false, '', 'claude');
    createTerminalPane('claude-g5', '/other', null, false, '', 'claude');
    expect(lookup.mock.calls.map(([p]) => p)).toEqual(['/project', '/other']);
    const spies = ['claude-g3', 'claude-g4'].map((id) => vi.spyOn(getTerminalInstance(id)!.terminal as any, 'registerLinkProvider'));
    resolveUrl('https://github.com/o/r');
    await vi.advanceTimersByTimeAsync(0);
    for (const spy of spies) expect(spy).toHaveBeenCalledTimes(1);
    createTerminalPane('claude-g6', '/project', null, false, '', 'claude');
    expect(lookup).toHaveBeenCalledTimes(3);
  });
});

describe('terminal focus tracking', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers();

    vi.stubGlobal('document', new FakeDocument());
    vi.stubGlobal('window', makeWindowStub());
    vi.stubGlobal('navigator', { platform: 'MacIntel', clipboard: { writeText: mockClipboardWrite } });
  });

  it('does not steal focus when the terminal emits a query-response via onData', async () => {
    // Regression: CLAUDE_CODE_NO_FLICKER=1 makes the CLI emit cursor-position
    // queries every frame; xterm answers them through onData. Focus tracking must
    // ignore that data so it does not yank focus away from e.g. the search input.
    const { createTerminalPane, getTerminalInstance, getFocusedSessionId } = await import('./terminal-pane.js');

    createTerminalPane('noflicker-1', '/project', null, false, '', 'claude');
    const term = getTerminalInstance('noflicker-1')!.terminal as unknown as FakeTerminal;

    // Exactly one onData handler (input → PTY) and one onKey handler (focus tracking).
    expect(term.dataHandlers).toHaveLength(1);
    expect(term.keyHandlers).toHaveLength(1);

    // Simulate a terminal-generated response arriving via onData.
    term.dataHandlers.forEach((cb) => cb('\x1b[24;80R'));

    expect(getFocusedSessionId()).toBeNull();
    expect(term.focusCount).toBe(0);
  });

  it('marks the session focused on a real keystroke via onKey', async () => {
    const { createTerminalPane, getTerminalInstance, getFocusedSessionId } = await import('./terminal-pane.js');

    createTerminalPane('key-1', '/project', null, false, '', 'claude');
    const term = getTerminalInstance('key-1')!.terminal as unknown as FakeTerminal;

    term.keyHandlers.forEach((cb) => cb({ key: 'a', domEvent: {} as KeyboardEvent }));

    expect(getFocusedSessionId()).toBe('key-1');
  });
});

describe('pane attach, focus and fit are idempotent', () => {
  // Background session chatter (a statusLine tick, a status change) re-runs
  // renderLayout(). Anything it does to the pane's DOM on a render that changed
  // nothing is felt by the user as focus loss or a lost selection.
  let doc: FakeDocument;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers();

    doc = new FakeDocument();
    vi.stubGlobal('document', doc);
    vi.stubGlobal('window', makeWindowStub());
    vi.stubGlobal('navigator', { platform: 'MacIntel', clipboard: { writeText: mockClipboardWrite } });
  });

  /** Stand in for the .xterm node terminal.open() would have created. */
  function markOpened(element: FakeElement): void {
    const wrap = element.querySelector('.xterm-wrap')!;
    const screen = new FakeElement('div');
    screen.className = 'xterm';
    wrap.appendChild(screen);
  }

  it('retains PTY data written before attach and shows it after attach/show', async () => {
    const { createTerminalPane, handlePtyData, attachToContainer, showPane, getTerminalInstance } = await import('./terminal-pane.js');

    createTerminalPane('preload-1', '/project', 'cli-1', true, '', 'claude');
    const term = getTerminalInstance('preload-1')!.terminal as unknown as FakeTerminal;
    handlePtyData('preload-1', 'restored output');
    expect(term.written).toEqual(['restored output']);

    const container = doc.createElement('div') as unknown as HTMLElement;
    attachToContainer('preload-1', container);
    showPane('preload-1', false);

    expect(term.written).toEqual(['restored output']);
    expect(getTerminalInstance('preload-1')!.element.classList.contains('hidden')).toBe(false);
  });

  it('does not re-append a pane that is already in the container', async () => {
    const { createTerminalPane, attachToContainer, getTerminalInstance } = await import('./terminal-pane.js');
    const container = doc.createElement('div') as unknown as HTMLElement;

    createTerminalPane('attach-1', '/project', null, false, '', 'claude');
    attachToContainer('attach-1', container);

    const element = getTerminalInstance('attach-1')!.element as unknown as FakeElement;
    markOpened(element);

    // A focused input inside the pane — the Cmd+F find bar lives here.
    const input = new FakeElement('input');
    element.appendChild(input);
    doc.activeElement = input;

    attachToContainer('attach-1', container);
    attachToContainer('attach-1', container);

    expect((container as unknown as FakeElement).children).toEqual([element]);
    expect(doc.activeElement).toBe(input);
  });

  it('moves a pane that is attached to a different container', async () => {
    const { createTerminalPane, attachToContainer, getTerminalInstance } = await import('./terminal-pane.js');
    const first = doc.createElement('div') as unknown as HTMLElement;
    const second = doc.createElement('div') as unknown as HTMLElement;

    createTerminalPane('attach-2', '/project', null, false, '', 'claude');
    attachToContainer('attach-2', first);

    const element = getTerminalInstance('attach-2')!.element as unknown as FakeElement;
    markOpened(element);

    attachToContainer('attach-2', second);

    expect((first as unknown as FakeElement).children).toEqual([]);
    expect((second as unknown as FakeElement).children).toEqual([element]);
  });

  it('leaves focus alone when it sits outside every pane', async () => {
    // The project terminal panel, a modal, the sidebar — none of them are a pane.
    const { createTerminalPane, setFocused, showPane, getTerminalInstance } = await import('./terminal-pane.js');

    createTerminalPane('focus-1', '/project', null, false, '', 'claude');
    showPane('focus-1', false);
    const instance = getTerminalInstance('focus-1')!;
    const term = instance.terminal as unknown as FakeTerminal;

    const elsewhere = new FakeElement('input');
    doc.body.appendChild(elsewhere);
    doc.activeElement = elsewhere;

    setFocused('focus-1');

    expect(term.focusCount).toBe(0);
    expect((instance.element as unknown as FakeElement).classList.contains('focused')).toBe(true);
  });

  it('takes focus from body, and from another pane on a tab switch', async () => {
    // A find bar in the outgoing pane must not block the incoming one — the find
    // bar is protected by not calling setFocused at all (see pane-focus.ts), not here.
    const { createTerminalPane, setFocused, showPane, getTerminalInstance } = await import('./terminal-pane.js');

    createTerminalPane('focus-2', '/project', null, false, '', 'claude');
    createTerminalPane('focus-3', '/project', null, false, '', 'claude');
    showPane('focus-2', false);
    const paneA = getTerminalInstance('focus-3')!.element as unknown as FakeElement;
    const term = getTerminalInstance('focus-2')!.terminal as unknown as FakeTerminal;

    doc.activeElement = null;
    setFocused('focus-2');
    expect(term.focusCount).toBe(1);

    const findBarInput = new FakeElement('input');
    paneA.appendChild(findBarInput);
    doc.activeElement = findBarInput;
    setFocused('focus-2');
    expect(term.focusCount).toBe(2);
  });

  it('resizes the PTY only when the geometry actually changed', async () => {
    const { createTerminalPane, fitTerminal, showPane, getTerminalInstance } = await import('./terminal-pane.js');
    const mockResize = (window as any).finevibe.pty.resize;

    createTerminalPane('fit-1', '/project', null, false, '', 'claude');
    showPane('fit-1', false); // fitTerminal skips a hidden pane
    const term = getTerminalInstance('fit-1')!.terminal as unknown as FakeTerminal;

    fitTerminal('fit-1');
    fitTerminal('fit-1');
    expect(mockResize).toHaveBeenCalledTimes(1);
    expect(mockResize).toHaveBeenCalledWith('fit-1', 120, 30);

    term.rows = 24;
    fitTerminal('fit-1');
    expect(mockResize).toHaveBeenCalledTimes(2);
    expect(mockResize).toHaveBeenLastCalledWith('fit-1', 120, 24);
  });

  it('re-sends the size once the PTY exists, even if the pane was fitted mid-spawn', async () => {
    // Callers fire spawnTerminal() un-awaited and fit immediately after, so the
    // first resize can reach main while pty:create is still suspended (Copilot
    // awaits a hook install before registering the PTY) — resizePty drops it.
    // Without a re-fit the memo would make that drop permanent and the CLI would
    // wrap at the 120x30 spawn default forever.
    const { createTerminalPane, fitTerminal, showPane, spawnTerminal, getTerminalInstance } = await import('./terminal-pane.js');
    const mockResize = (window as any).finevibe.pty.resize;
    let releaseCreate: () => void;
    (window as any).finevibe.pty.create = vi.fn(
      () => new Promise<void>((resolve) => { releaseCreate = resolve; }),
    );

    createTerminalPane('fit-2', '/project', null, false, '', 'claude');
    showPane('fit-2', false);
    (getTerminalInstance('fit-2')!.terminal as unknown as FakeTerminal).cols = 200;

    const spawning = spawnTerminal('fit-2');
    fitTerminal('fit-2'); // the resize main never sees
    expect(mockResize).toHaveBeenCalledTimes(1);

    releaseCreate!();
    await spawning;

    expect(mockResize).toHaveBeenCalledTimes(2);
    expect(mockResize).toHaveBeenLastCalledWith('fit-2', 200, 30);
  });

  it('coalesces a resize storm into one trailing resize at the settled geometry (row 121)', async () => {
    // The owner's garble repro is a window drag: every frame used to put a
    // SIGWINCH into each visible PTY, landing mid-write, where the TUI redraws
    // its chrome into the grid it computed before the resize (spaced-out glyphs
    // + a blank band). One leading + one trailing resize per gesture instead.
    const { createTerminalPane, scheduleFitAllVisible, showPane, getTerminalInstance } = await import('./terminal-pane.js');
    const mockResize = (window as any).finevibe.pty.resize;

    createTerminalPane('storm-1', '/project', null, false, '', 'claude');
    createTerminalPane('storm-2', '/project', null, false, '', 'claude');
    showPane('storm-1', false);
    showPane('storm-2', false);
    const term1 = getTerminalInstance('storm-1')!.terminal as unknown as FakeTerminal;
    const term2 = getTerminalInstance('storm-2')!.terminal as unknown as FakeTerminal;

    // 30 frames of a window drag: every visible pane's geometry changes each frame.
    scheduleFitAllVisible();
    expect(mockResize).toHaveBeenCalledTimes(2); // leading edge: both panes, at once

    for (let rows = 29; rows >= 1; rows--) {
      term1.rows = rows;
      term2.rows = rows;
      scheduleFitAllVisible();
    }
    expect(mockResize).toHaveBeenCalledTimes(2); // nothing added while the gesture is live

    vi.advanceTimersByTime(RESIZE_COALESCE_MS);
    expect(mockResize).toHaveBeenCalledTimes(4);
    expect(mockResize.mock.calls[2]).toEqual(['storm-1', 120, 1]); // FINAL geometry
    expect(mockResize.mock.calls[3]).toEqual(['storm-2', 120, 1]);
  });

  it('keeps the show-pane / first-attach fit immediate (row 121 guardrail)', async () => {
    // The coalescer is for storms only. renderLayout's tail fit — a tab switch,
    // a pane becoming visible — must reach main with no 300 ms lag, or the
    // incoming pane shows the outgoing geometry for a third of a second.
    const { createTerminalPane, fitTerminal, showPane, getTerminalInstance } = await import('./terminal-pane.js');
    const mockResize = (window as any).finevibe.pty.resize;

    createTerminalPane('now-1', '/project', null, false, '', 'claude');
    (getTerminalInstance('now-1')!.terminal as unknown as FakeTerminal).rows = 40;

    showPane('now-1', false);
    fitTerminal('now-1');

    expect(mockResize).toHaveBeenCalledTimes(1);
    expect(mockResize).toHaveBeenCalledWith('now-1', 120, 40);
    expect(vi.getTimerCount()).toBe(0); // nothing pending behind the immediate fit
  });
});

describe('destroyTerminal() cleanup', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers();

    vi.stubGlobal('document', new FakeDocument());
    vi.stubGlobal('window', makeWindowStub());
    vi.stubGlobal('navigator', { platform: 'MacIntel', clipboard: { writeText: mockClipboardWrite } });
  });

  it('clears the per-session state of every sibling module', async () => {
    const { createTerminalPane, destroyTerminal } = await import('./terminal-pane.js');
    const { removeSession: removeActivity } = await import('../session-activity.js');
    const { removeSession: removeCost } = await import('../session-cost.js');
    const { removeSession: removeContext } = await import('../session-context.js');

    createTerminalPane('clean-1', '/project', null, false, '', 'claude');
    destroyTerminal('clean-1');

    expect(removeActivity).toHaveBeenCalledWith('clean-1');
    expect(removeCost).toHaveBeenCalledWith('clean-1');
    expect(removeContext).toHaveBeenCalledWith('clean-1');
  });
});

describe('applyThemeToAllTerminals()', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers();

    vi.stubGlobal('document', new FakeDocument());
    vi.stubGlobal('window', makeWindowStub());
    vi.stubGlobal('navigator', { platform: 'MacIntel', clipboard: { writeText: mockClipboardWrite } });
  });

  it('updates existing terminal instances to the selected theme', async () => {
    const { createTerminalPane, applyThemeToAllTerminals, getTerminalInstance } = await import('./terminal-pane.js');
    const { darkTerminalTheme, lightTerminalTheme } = await import('../terminal-theme.js');

    createTerminalPane('claude-theme-1', '/project', null, false, '', 'claude');
    const instance = getTerminalInstance('claude-theme-1')!;

    expect((instance.terminal as unknown as FakeTerminal).options.theme).toBe(darkTerminalTheme);

    applyThemeToAllTerminals('light');

    expect((instance.terminal as unknown as FakeTerminal).options.theme).toBe(lightTerminalTheme);
  });

  it('uses the current light theme for newly created terminal instances', async () => {
    const { appState } = await import('../state.js');
    const { createTerminalPane, getTerminalInstance } = await import('./terminal-pane.js');
    const { lightTerminalTheme } = await import('../terminal-theme.js');

    appState.preferences.theme = 'light';

    createTerminalPane('claude-theme-2', '/project', null, false, '', 'claude');
    const instance = getTerminalInstance('claude-theme-2')!;

    expect((instance.terminal as unknown as FakeTerminal).options.theme).toBe(lightTerminalTheme);
  });

  // Audit row 115: Option must reach the PTY as Meta (ESC-prefix), not a
  // composed Unicode char, or every Alt/Meta binding in a fullscreen TUI is
  // dead. macOptionClickForcesSelection stays unset (false): row 69 owns the
  // Option+click decision, this pins keyboard Meta only.
  it('constructs session panes with macOptionIsMeta enabled', async () => {
    const { createTerminalPane, getTerminalInstance } = await import('./terminal-pane.js');

    createTerminalPane('option-meta-1', '/project', null, false, '', 'claude');
    const options = (getTerminalInstance('option-meta-1')!.terminal as unknown as FakeTerminal).options;

    expect(options.macOptionIsMeta).toBe(true);
    expect(options.macOptionClickForcesSelection).toBeUndefined();
  });
});

describe('terminal Ctrl+Shift+C clipboard copy', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers();

    vi.stubGlobal('document', new FakeDocument());
    vi.stubGlobal('window', makeWindowStub());
    vi.stubGlobal('navigator', { platform: 'MacIntel', clipboard: { writeText: mockClipboardWrite } });
  });

  it('copies selected text to clipboard on Ctrl+Shift+C keydown', async () => {
    const { createTerminalPane } = await import('./terminal-pane.js');
    const instance = createTerminalPane('s1', '/project', null);
    const term = instance.terminal as unknown as FakeTerminal;

    term.setSelection('hello world');
    term.simulateKey({ ctrlKey: true, shiftKey: true, key: 'C', type: 'keydown' });

    expect(mockFineVibeClipboardWrite).toHaveBeenCalledWith('hello world', 'explicit');
  });

  it('does not copy on keyup', async () => {
    const { createTerminalPane } = await import('./terminal-pane.js');
    const instance = createTerminalPane('s2', '/project', null);
    const term = instance.terminal as unknown as FakeTerminal;

    term.setSelection('hello world');
    term.simulateKey({ ctrlKey: true, shiftKey: true, key: 'C', type: 'keyup' });

    expect(mockFineVibeClipboardWrite).not.toHaveBeenCalled();
  });

  it('does not copy when nothing is selected', async () => {
    const { createTerminalPane } = await import('./terminal-pane.js');
    const instance = createTerminalPane('s3', '/project', null);
    const term = instance.terminal as unknown as FakeTerminal;

    term.setSelection('');
    term.simulateKey({ ctrlKey: true, shiftKey: true, key: 'C', type: 'keydown' });

    expect(mockFineVibeClipboardWrite).not.toHaveBeenCalled();
  });

  it('returns false to prevent default on Ctrl+Shift+C', async () => {
    const { createTerminalPane } = await import('./terminal-pane.js');
    const instance = createTerminalPane('s4', '/project', null);
    const term = instance.terminal as unknown as FakeTerminal;

    const result = term.simulateKey({ ctrlKey: true, shiftKey: true, key: 'C', type: 'keydown' });

    expect(result).toBe(false);
  });
});

describe('injectTextIntoRunningSession', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers();

    vi.stubGlobal('document', new FakeDocument());
    vi.stubGlobal('window', makeWindowStub());
    vi.stubGlobal('navigator', { platform: 'MacIntel', clipboard: { writeText: mockClipboardWrite } });
  });

  it('returns false and writes nothing when the session is not spawned', async () => {
    const { createTerminalPane, injectTextIntoRunningSession } = await import('./terminal-pane.js');
    createTerminalPane('inj-text-1', '/project', null, false, '', 'claude');

    const result = injectTextIntoRunningSession('inj-text-1', '/abs/path.ts ');

    expect(result).toBe(false);
    expect(mockPtyWrite).not.toHaveBeenCalled();
  });

  it('returns false when no instance exists for the session id', async () => {
    const { injectTextIntoRunningSession } = await import('./terminal-pane.js');

    const result = injectTextIntoRunningSession('does-not-exist', 'hello');

    expect(result).toBe(false);
    expect(mockPtyWrite).not.toHaveBeenCalled();
  });

  it('wraps payload in bracketed-paste escapes when bracketedPasteMode is on, without sending Enter', async () => {
    const { createTerminalPane, spawnTerminal, injectTextIntoRunningSession } = await import('./terminal-pane.js');
    const instance = createTerminalPane('inj-text-2', '/project', null, false, '', 'claude');
    await spawnTerminal('inj-text-2');
    (instance.terminal as unknown as { modes: { bracketedPasteMode: boolean } }).modes = { bracketedPasteMode: true };
    mockPtyWrite.mockClear();

    const result = injectTextIntoRunningSession('inj-text-2', '/abs/path.ts ');

    expect(result).toBe(true);
    expect(mockPtyWrite).toHaveBeenCalledTimes(1);
    expect(mockPtyWrite).toHaveBeenCalledWith('inj-text-2', '\x1b[200~/abs/path.ts \x1b[201~');
  });

  it('writes the raw payload without Enter when bracketedPasteMode is off', async () => {
    const { createTerminalPane, spawnTerminal, injectTextIntoRunningSession } = await import('./terminal-pane.js');
    const instance = createTerminalPane('inj-text-3', '/project', null, false, '', 'claude');
    await spawnTerminal('inj-text-3');
    (instance.terminal as unknown as { modes: { bracketedPasteMode: boolean } }).modes = { bracketedPasteMode: false };
    mockPtyWrite.mockClear();

    const result = injectTextIntoRunningSession('inj-text-3', '/abs/path.ts ');

    expect(result).toBe(true);
    expect(mockPtyWrite).toHaveBeenCalledTimes(1);
    expect(mockPtyWrite).toHaveBeenCalledWith('inj-text-3', '/abs/path.ts ');
  });
});

describe('profile label in status-line cost string', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers();

    vi.stubGlobal('document', new FakeDocument());
    vi.stubGlobal('window', makeWindowStub());
    vi.stubGlobal('navigator', { platform: 'MacIntel', clipboard: { writeText: mockClipboardWrite } });
  });

  function makeProfile(id: string, name: string, providerId: ProviderId = 'claude') {
    return { id, name, providerId, configDir: `/cfg/${id}`, managed: true, createdAt: 0 };
  }

  // The cost cluster is span-composed, and FakeElement.textContent does not aggregate
  // children — assert the segments, not the container's text.
  function costParts(instance: any) {
    const cd = instance.element.querySelector('.cost-display')!;
    return {
      pill: cd.querySelector('.ssl-pill')?.textContent ?? null,
      cost: cd.querySelector('.ssl-cost')?.textContent ?? null,
    };
  }

  // createTerminalPane(sessionId, projectPath, cliSessionId, isResume, args, providerId, projectId?, envVars?, configDir?)
  function makePane(create: any, sessionId: string, providerId: string, configDir?: string) {
    return create(sessionId, '/project', null, false, '', providerId, undefined, '', configDir);
  }

  it('omits the profile prefix when at most one profile exists for the provider', async () => {
    const { appState } = await import('../state.js');
    const { createTerminalPane } = await import('./terminal-pane.js');
    appState.profiles.push(makeProfile('work', 'Work'));

    const instance = makePane(createTerminalPane, 'pb-1', 'claude', '/cfg/work');

    expect(costParts(instance)).toEqual({ pill: null, cost: '$0.0000' });
  });

  it('prefixes the cost string with the profile matching the spawned config dir', async () => {
    const { appState } = await import('../state.js');
    const { createTerminalPane } = await import('./terminal-pane.js');
    appState.profiles.push(makeProfile('work', 'Work'), makeProfile('personal', 'Personal'));

    const instance = makePane(createTerminalPane, 'pb-2', 'claude', '/cfg/personal');

    expect(costParts(instance)).toEqual({ pill: 'Personal', cost: '$0.0000' });
  });

  it('labels a session on the base config dir (no configDir) as "Default"', async () => {
    const { appState } = await import('../state.js');
    const { createTerminalPane } = await import('./terminal-pane.js');
    appState.profiles.push(makeProfile('work', 'Work'), makeProfile('personal', 'Personal'));

    const instance = makePane(createTerminalPane, 'pb-3', 'claude', undefined); // base ~/.claude

    expect(costParts(instance)).toEqual({ pill: 'Default', cost: '$0.0000' });
  });

  it('folds the profile in front of the model name once cost data arrives', async () => {
    const { appState } = await import('../state.js');
    const { createTerminalPane, updateCostDisplay } = await import('./terminal-pane.js');
    appState.profiles.push(makeProfile('work', 'Work'), makeProfile('personal', 'Personal'));

    const instance = makePane(createTerminalPane, 'pb-2b', 'claude', '/cfg/personal');
    updateCostDisplay('pb-2b', {
      totalCostUsd: 1.5, totalInputTokens: 0, totalOutputTokens: 0,
      cacheReadTokens: 0, cacheCreationTokens: 0, totalDurationMs: 0, totalApiDurationMs: 0,
      model: 'Opus 4.8',
    });

    const cd = instance.element.querySelector('.cost-display')!;
    expect(cd.querySelector('.ssl-pill')!.textContent).toBe('Personal');
    expect(cd.querySelector('.ssl-model')!.textContent).toBe('Opus 4.8');
    expect(cd.querySelector('.ssl-cost')!.textContent).toBe('$1.5000');
  });

  it('renders a "Context" label as the first item, before the meter', async () => {
    const { createTerminalPane, updateContextDisplay } = await import('./terminal-pane.js');
    const instance = makePane(createTerminalPane, 'ctx-label', 'claude', undefined);

    updateContextDisplay('ctx-label', { totalTokens: 90000, contextWindowSize: 200000, usedPercentage: 45 });

    const ind = instance.element.querySelector('.context-indicator')! as any;
    const label = ind.querySelector('.ssl-label')!;
    expect(label.textContent).toBe('Context');
    // The label must be the first child, immediately before the meter.
    expect(ind.children[0]).toBe(label);
    expect(ind.children[1].className).toBe('ssl-meter');
  });

  it('holds the peak output-token count so a per-turn reset does not flicker the rail down', async () => {
    const { createTerminalPane, updateCostDisplay } = await import('./terminal-pane.js');
    const instance = makePane(createTerminalPane, 'pb-peak', 'claude', undefined);
    const io = () => instance.element.querySelector('.ssl-io')!.textContent as string;

    const base = {
      totalCostUsd: 1, totalInputTokens: 5000,
      cacheReadTokens: 0, cacheCreationTokens: 0, totalDurationMs: 0, totalApiDurationMs: 0,
      model: 'Opus 4.8',
    };

    // Turn output climbs to 185...
    updateCostDisplay('pb-peak', { ...base, totalOutputTokens: 185 });
    expect(io()).toBe('5000 in / 185 out');

    // ...then Claude reports the next turn's tiny starting value — display must not regress.
    updateCostDisplay('pb-peak', { ...base, totalOutputTokens: 2 });
    expect(io()).toBe('5000 in / 185 out');

    // A genuinely higher value still ratchets the peak up.
    updateCostDisplay('pb-peak', { ...base, totalOutputTokens: 300 });
    expect(io()).toBe('5000 in / 300 out');
  });

  it('leads the cost cluster with plan usage limits, and drops them when the preference is off', async () => {
    const { appState } = await import('../state.js');
    const { setRateLimits } = await import('../account-rate-limits.js');
    const { createTerminalPane, refreshCostDisplays } = await import('./terminal-pane.js');
    const instance = makePane(createTerminalPane, 'pb-lim', 'claude', undefined);
    const cd = () => instance.element.querySelector('.cost-display')!;
    const inAnHour = Math.floor(Date.now() / 1000) + 3600;

    // No data (API-key login, or before the first reply): no segment.
    expect(cd().querySelector('.ssl-limits')).toBeNull();

    setRateLimits('claude:', {
      five_hour: { used_percentage: 78, resets_at: inAnHour },
      seven_day: { used_percentage: 18, resets_at: inAnHour + 86400 },
    });
    refreshCostDisplays('claude:');
    const lims = cd().querySelector('.ssl-limits')!;
    expect(lims).not.toBeNull();
    expect(cd().children[0]).toBe(lims);
    expect(cd().children[1].className).toBe('ssl-vrule');
    const five = lims.children[0];
    expect(five.dataset.sev).toBe('warn');
    expect(five.children.map((c: any) => c.textContent)).toEqual(['5h', '', '78%']);
    expect(lims.children[2].children[2].textContent).toBe('18%');

    appState.preferences.showUsageLimits = false;
    refreshCostDisplays();
    expect(cd().querySelector('.ssl-limits')).toBeNull();
    appState.preferences.showUsageLimits = true;
  });

  it('keeps the limits segment attached across cost ticks so its hover card can show', async () => {
    const { setRateLimits } = await import('../account-rate-limits.js');
    const { attachHoverCard } = await import('./hover-card.js');
    const { createTerminalPane, refreshCostDisplays, updateCostDisplay } = await import('./terminal-pane.js');
    const instance = makePane(createTerminalPane, 'pb-lim-hover', 'claude', '/cfg/hover');
    const cd = () => instance.element.querySelector('.cost-display')!;
    setRateLimits('claude:/cfg/hover', { five_hour: { used_percentage: 59, resets_at: Math.floor(Date.now() / 1000) + 3600 } });
    refreshCostDisplays('claude:/cfg/hover');

    const lims = cd().querySelector('.ssl-limits')!;
    // The hover card's text is built lazily, so the countdown is current when shown.
    const call = vi.mocked(attachHoverCard).mock.calls.find(([target]) => target === lims)!;
    expect(typeof call[1]).toBe('function');
    expect((call[1] as () => string)()).toMatch(/^5-hour limit: 59% used · resets in [0-9hm ]+$/);
    const removeSpy = vi.spyOn(lims, 'remove');
    const replaceSpy = vi.spyOn(cd(), 'replaceChildren');
    const appendSpy = vi.spyOn(cd(), 'appendChild');

    const cost = {
      totalCostUsd: 1, totalInputTokens: 10, totalOutputTokens: 5,
      cacheReadTokens: 0, cacheCreationTokens: 0, totalDurationMs: 0, totalApiDurationMs: 0, model: 'Opus',
    };
    updateCostDisplay('pb-lim-hover', cost);
    updateCostDisplay('pb-lim-hover', { ...cost, totalDurationMs: 1000 });

    // Never detached or re-inserted (either would cancel a pending tooltip).
    expect(removeSpy).not.toHaveBeenCalled();
    expect(replaceSpy).not.toHaveBeenCalled();
    expect(appendSpy).not.toHaveBeenCalledWith(lims);
    expect(cd().children[0]).toBe(lims);
    expect(cd().children[1].className).toBe('ssl-vrule');
    expect(cd().querySelector('.ssl-cost')!.textContent).toBe('$1.0000');
  });

  it('repaints every tab on the account, and only that account', async () => {
    const { setRateLimits } = await import('../account-rate-limits.js');
    const { createTerminalPane, refreshCostDisplays, rateLimitAccountKey } = await import('./terminal-pane.js');
    const a = makePane(createTerminalPane, 'acct-a', 'claude', '/cfg/work');
    const b = makePane(createTerminalPane, 'acct-b', 'claude', '/cfg/work');
    const other = makePane(createTerminalPane, 'acct-c', 'claude', undefined);
    expect(rateLimitAccountKey('acct-a')).toBe('claude:/cfg/work');
    expect(rateLimitAccountKey('acct-c')).toBe('claude:');
    expect(rateLimitAccountKey('nope')).toBeNull();

    setRateLimits('claude:/cfg/work', { five_hour: { used_percentage: 40 } });
    refreshCostDisplays('claude:/cfg/work');
    const has = (p: any) => p.element.querySelector('.cost-display')!.querySelector('.ssl-limits') !== null;
    expect([has(a), has(b), has(other)]).toEqual([true, true, false]);
  });

  it('shows gateway spend in dollars when Claude sends them', async () => {
    const { setRateLimits } = await import('../account-rate-limits.js');
    const { createTerminalPane, refreshCostDisplays } = await import('./terminal-pane.js');
    const instance = makePane(createTerminalPane, 'pb-spend', 'claude', '/cfg/gw');
    setRateLimits('claude:/cfg/gw', { spend_limit: { used_percentage: 54, used_usd: 271.4, limit_usd: 500 } });
    refreshCostDisplays('claude:/cfg/gw');
    const lim = instance.element.querySelector('.ssl-lim')!;
    expect(lim.children.map((c: any) => c.textContent)).toEqual(['spend', '', '$271 / $500']);
  });

  it('ignores profiles belonging to a different provider', async () => {
    const { appState } = await import('../state.js');
    const { createTerminalPane } = await import('./terminal-pane.js');
    // Two profiles, but only one targets claude — claude sessions get no prefix.
    appState.profiles.push(makeProfile('work', 'Work', 'claude'), makeProfile('gem', 'Gem', 'gemini'));

    const instance = makePane(createTerminalPane, 'pb-4', 'claude', '/cfg/work');

    expect(costParts(instance)).toEqual({ pill: null, cost: '$0.0000' });
  });

  it('refreshCostDisplays re-renders the prefix after a second profile is added', async () => {
    const { appState } = await import('../state.js');
    const { createTerminalPane, refreshCostDisplays } = await import('./terminal-pane.js');
    appState.profiles.push(makeProfile('work', 'Work'));

    const instance = makePane(createTerminalPane, 'pb-5', 'claude', '/cfg/work');
    expect(costParts(instance)).toEqual({ pill: null, cost: '$0.0000' });

    appState.profiles.push(makeProfile('personal', 'Personal'));
    refreshCostDisplays();

    const cd = instance.element.querySelector('.cost-display')!;
    expect(cd.querySelector('.ssl-pill')!.textContent).toBe('Work');
    expect(cd.querySelector('.ssl-cost')!.textContent).toBe('$0.0000');
  });
});

describe('injectPromptIntoRunningSession', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers();

    vi.stubGlobal('document', new FakeDocument());
    vi.stubGlobal('window', makeWindowStub());
    vi.stubGlobal('navigator', { platform: 'MacIntel', clipboard: { writeText: mockClipboardWrite } });
  });

  it('returns false and writes nothing when the session is not spawned', async () => {
    const { createTerminalPane, injectPromptIntoRunningSession } = await import('./terminal-pane.js');
    createTerminalPane('inj-1', '/project', null, false, '', 'claude');

    const result = injectPromptIntoRunningSession('inj-1', 'fix the bug');

    expect(result).toBe(false);
    expect(mockPtyWrite).not.toHaveBeenCalled();
  });

  it('returns false when no instance exists for the session id', async () => {
    const { injectPromptIntoRunningSession } = await import('./terminal-pane.js');

    const result = injectPromptIntoRunningSession('does-not-exist', 'hello');

    expect(result).toBe(false);
    expect(mockPtyWrite).not.toHaveBeenCalled();
  });

  it('holds a prompt sent while the CLI is starting and writes it once the PTY exists', async () => {
    const { createTerminalPane, spawnTerminal, injectPromptIntoRunningSession } = await import('./terminal-pane.js');
    createTerminalPane('inj-early', '/project', null, false, '', 'claude');
    const starting = spawnTerminal('inj-early'); // pty:create still pending
    mockPtyWrite.mockClear();
    expect(injectPromptIntoRunningSession('inj-early', 'line 1\nline 2')).toBe(true);
    expect(mockPtyWrite).not.toHaveBeenCalled();
    await starting;
    expect(mockPtyWrite.mock.calls).toEqual([['inj-early', '\x1b[200~line 1\nline 2\x1b[201~\r']]);
  });

  it('pasted text cannot end the paste itself', async () => {
    const { createTerminalPane, spawnTerminal, injectTextIntoRunningSession } = await import('./terminal-pane.js');
    const instance = createTerminalPane('inj-end', '/project', null, false, '', 'claude');
    await spawnTerminal('inj-end');
    (instance.terminal as unknown as { modes: { bracketedPasteMode: boolean } }).modes = { bracketedPasteMode: true };
    mockPtyWrite.mockClear();
    injectTextIntoRunningSession('inj-end', 'a\x1b[20\x1b[201~1~rm -rf .\r');
    expect(mockPtyWrite).toHaveBeenCalledWith('inj-end', '\x1b[200~arm -rf .\r\x1b[201~');
  });

  it('wraps payload in bracketed-paste escapes when bracketedPasteMode is on, then sends Enter', async () => {
    const { createTerminalPane, spawnTerminal, injectPromptIntoRunningSession } = await import('./terminal-pane.js');
    const instance = createTerminalPane('inj-2', '/project', null, false, '', 'claude');
    await spawnTerminal('inj-2');
    (instance.terminal as unknown as { modes: { bracketedPasteMode: boolean } }).modes = { bracketedPasteMode: true };
    mockPtyWrite.mockClear();

    const result = injectPromptIntoRunningSession('inj-2', 'fix the bug');

    expect(result).toBe(true);
    expect(mockPtyWrite).toHaveBeenNthCalledWith(1, 'inj-2', '\x1b[200~fix the bug\x1b[201~');
    expect(mockPtyWrite).toHaveBeenNthCalledWith(2, 'inj-2', '\r');
  });

  it('writes the raw payload and Enter when bracketedPasteMode is off', async () => {
    const { createTerminalPane, spawnTerminal, injectPromptIntoRunningSession } = await import('./terminal-pane.js');
    const instance = createTerminalPane('inj-3', '/project', null, false, '', 'claude');
    await spawnTerminal('inj-3');
    (instance.terminal as unknown as { modes: { bracketedPasteMode: boolean } }).modes = { bracketedPasteMode: false };
    mockPtyWrite.mockClear();

    const result = injectPromptIntoRunningSession('inj-3', 'fix the bug');

    expect(result).toBe(true);
    expect(mockPtyWrite).toHaveBeenNthCalledWith(1, 'inj-3', 'fix the bug');
    expect(mockPtyWrite).toHaveBeenNthCalledWith(2, 'inj-3', '\r');
  });
});

describe('status rail is primed from restored cost/context', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers();

    vi.stubGlobal('document', new FakeDocument());
    vi.stubGlobal('window', makeWindowStub());
    vi.stubGlobal('navigator', { platform: 'MacIntel', clipboard: { writeText: mockClipboardWrite } });
  });

  const q = (root: unknown, selector: string): FakeElement =>
    (root as FakeElement).querySelector(selector) as FakeElement;

  async function primeStores(cost: CostInfo | null = null, context: ContextWindowInfo | null = null): Promise<void> {
    const { getCost } = await import('../session-cost.js');
    const { getContext } = await import('../session-context.js');
    vi.mocked(getCost).mockReturnValue(cost);
    vi.mocked(getContext).mockReturnValue(context);
  }

  // The meter has to be right the moment the pane exists: a resumed session reports the
  // context that was already persisted, so `setContextData` dedupes it away and no
  // change event ever arrives to build it.
  it.each([
    [14, 'ok'],
    [95, 'crit'],
  ])('paints the restored context meter and its severity state (%i%%)', async (pct, state) => {
    const totalTokens = pct * 10_000;
    await primeStores(null, { totalTokens, contextWindowSize: 1_000_000, usedPercentage: pct });
    const { createTerminalPane } = await import('./terminal-pane.js');

    const instance = createTerminalPane(`restored-${pct}`, '/project', 'cli-1', true, '', 'claude');

    const indicator = q(instance.element, '.context-indicator');
    expect(q(indicator, '.ssl-meter-fill').style.width).toBe(`${pct}%`);
    expect(q(indicator, '.ssl-pct').textContent).toBe(`${pct}%`);
    expect(q(indicator, '.ssl-tok').textContent).toBe(String(totalTokens));
    expect(q(instance.element, '.session-status-bar').dataset.state).toBe(state);
  });

  it('renders restored cost instead of the $0.0000 placeholder', async () => {
    await primeStores({
      totalCostUsd: 4.5619,
      totalInputTokens: 150_458,
      totalOutputTokens: 1352,
      cacheReadTokens: 149_745,
      cacheCreationTokens: 711,
      totalDurationMs: 298_140_212,
      totalApiDurationMs: 782_216,
      model: 'Opus 5',
    });
    const { createTerminalPane } = await import('./terminal-pane.js');

    const instance = createTerminalPane('restored-cost', '/project', 'cli-3', true, '', 'claude');

    const costDisplay = q(instance.element, '.cost-display');
    expect(q(costDisplay, '.ssl-model').textContent).toBe('Opus 5');
    expect(q(costDisplay, '.ssl-cost').textContent).toBe('$4.5619');
    expect(q(costDisplay, '.ssl-io').textContent).toBe('150458 in / 1352 out');
    // A narrow pane hides `.ssl-io`, so the hover text has to carry the same numbers.
    expect((costDisplay as unknown as HTMLElement).title).toMatch(/^150458 in \/ 1352 out · Cache read: /);
  });

  it('leaves the context indicator empty for a brand-new session with nothing restored', async () => {
    await primeStores();
    const { createTerminalPane } = await import('./terminal-pane.js');

    const instance = createTerminalPane('fresh-1', '/project', null, false, '', 'claude');

    expect(q(instance.element, '.context-indicator').children.length).toBe(0);
    expect(q(instance.element, '.ssl-cost').textContent).toBe('$0.0000');
  });

  it('does not paint a meter for a provider without context-window support', async () => {
    await primeStores(null, { totalTokens: 10_000, contextWindowSize: 200_000, usedPercentage: 5 });
    const { createTerminalPane } = await import('./terminal-pane.js');

    const instance = createTerminalPane('restored-codex', '/project', 'cli-4', true, '', 'codex');

    expect(q(instance.element, '.context-indicator').children.length).toBe(0);
  });
});

describe('spawn failure surface (a0ee463)', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers();

    vi.stubGlobal('document', new FakeDocument());
    vi.stubGlobal('window', makeWindowStub());
    vi.stubGlobal('navigator', { platform: 'MacIntel', clipboard: { writeText: mockClipboardWrite } });
  });

  it('shows a Failed-to-start overlay with Retry when pty.create rejects', async () => {
    const { createTerminalPane, spawnTerminal } = await import('./terminal-pane.js');
    (window as any).finevibe.pty.create = vi.fn().mockRejectedValue(new Error('ConPTY spawn failed'));

    const instance = createTerminalPane('fail-1', '/project', null, false, '', 'claude');
    // Callers fire spawnTerminal un-awaited; the rejection must not escape.
    await expect(spawnTerminal('fail-1')).resolves.toBeUndefined();

    // Pre-fix: the promise rejected (unhandled) and the tab stayed blank.
    const overlay = instance.element.querySelector('.terminal-exit-overlay');
    expect(overlay).not.toBeNull();
    const box = overlay!.querySelector('.terminal-exit-message');
    expect(box).not.toBeNull();
    expect(box!.children[0].textContent).toBe('Failed to start session: ConPTY spawn failed');
    const retry = box!.children[1];
    expect(retry.tagName).toBe('button');
    expect(retry.className).toBe('respawn-btn');
    expect(retry.textContent).toBe('Retry');
  });

  it('marks the pane unspawned and relaunches the PTY when Retry is clicked', async () => {
    const { createTerminalPane, spawnTerminal, getTerminalInstance } = await import('./terminal-pane.js');
    const mockPtyCreate = vi.fn().mockRejectedValueOnce(new Error('missing binary'));
    (window as any).finevibe.pty.create = mockPtyCreate;
    const activity = await import('../session-activity.js');

    const instance = createTerminalPane('fail-2', '/project', null, false, '', 'claude');
    await spawnTerminal('fail-2');

    // The exact pair split-layout.ts consumes to respawn a dormant pane.
    // Pre-fix: spawned stayed true (set before the awaited create), so every
    // later spawnTerminal short-circuited and the pane never relaunched.
    const pane = getTerminalInstance('fail-2')!;
    expect(pane.spawned).toBe(false);
    expect(pane.exited).toBe(false);
    expect(activity.removeSession).toHaveBeenCalledWith('fail-2');

    (instance.element.querySelector('.respawn-btn') as unknown as FakeElement).dispatchEvent('click');
    await vi.runAllTimersAsync();

    expect(mockPtyCreate).toHaveBeenCalledTimes(2);
    // Fresh start, not a resume: the failed spawn never reached isResume=true.
    expect(mockPtyCreate).toHaveBeenLastCalledWith('fail-2', '/project', null, false, '', 'claude', undefined, undefined, '', undefined, undefined);
    expect(getTerminalInstance('fail-2')!.spawned).toBe(true);
  });

  it('retypes the pending prompt into the relaunched session after a failed spawn', async () => {
    const { createTerminalPane, spawnTerminal, setPendingPrompt } = await import('./terminal-pane.js');
    const mockPtyCreate = vi.fn().mockRejectedValueOnce(new Error('spawn denied'));
    (window as any).finevibe.pty.create = mockPtyCreate;

    const instance = createTerminalPane('fail-3', '/project', null, false, '', 'claude');
    await spawnTerminal('fail-3');

    // A prompt queued after the failure (alert banner, board card, keypress
    // that triggers the layout's respawn of the unspawned pane) reaches the
    // fresh CLI as its startup argument. Pre-fix the pane stayed "spawned",
    // so this second spawnTerminal was a no-op and the prompt never arrived.
    setPendingPrompt('fail-3', 'fix the bug');
    (instance.element.querySelector('.respawn-btn') as unknown as FakeElement).dispatchEvent('click');
    await vi.runAllTimersAsync();

    expect(mockPtyCreate).toHaveBeenLastCalledWith('fail-3', '/project', null, false, '', 'claude', 'fix the bug', undefined, '', undefined, undefined);
    // Recovery clears the failure overlay.
    expect(instance.element.querySelector('.terminal-exit-overlay')).toBeNull();
  });
});

// Row 60 regression lock: the gate silently no-ops when attached before
// terminal.open() (_selectionService does not exist yet), and the pre-fix call
// site sat in createTerminal - so the whole session-pane lane shipped without
// local drag selection under SGR-mouse TUIs while every unit test stayed green.
// The FakeTerminal above cannot catch that (its open() is a no-op), so pin the
// call ORDER in the source itself.
describe('mouse gate attach order (row 60)', () => {
  it('attaches attachMouseForwardingGate only after terminal.open()', () => {
    const src = readFileSync(new URL('./terminal-pane.ts', import.meta.url), 'utf8');
    const openAt = src.indexOf('.terminal.open(');
    const gateAt = src.indexOf('attachMouseForwardingGate(instance.terminal)');
    expect(openAt).toBeGreaterThan(-1);
    expect(gateAt).toBeGreaterThan(-1);
    expect(gateAt).toBeGreaterThan(openAt);
    expect(src).not.toMatch(/attachMouseForwardingGate\(terminal\)/); // no pre-open call left
  });
});

// --- P2 I1b: lead charter injection at spawn (team-lead-persona-plan M1) ---

/** Register one session in appState's index with an optional project lead,
 * bypassing the mutators (their persist() needs the state IPC the stub lacks).
 * `state` is the module instance the test just imported: `vi.resetModules()`
 * gives every dynamic import of state.js its own appState singleton. */
function seedLeadSession(state: typeof import('../state.js'), sessionId: string, lead?: ProjectLead): void {
  state._resetForTesting();
  const session = { id: sessionId, name: 'S', providerId: 'claude', cliSessionId: null, createdAt: '2026-01-01T00:00:00.000Z' } as SessionRecord;
  const project = {
    id: 'p-lead', name: 'P', path: '/project', sessions: [session], activeSessionId: sessionId,
    layout: { mode: 'tabs', splitPanes: [], splitDirection: 'horizontal' },
    ...(lead ? { lead } : {}),
  } as ProjectRecord;
  state.appState.projects.push(project);
  (state.appState as unknown as { sessionIndex: Map<string, { project: ProjectRecord; session: SessionRecord }> })
    .sessionIndex.set(sessionId, { project, session });
}

describe('spawn lead charter injection', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.stubGlobal('document', new FakeDocument());
    vi.stubGlobal('window', makeWindowStub());
    vi.stubGlobal('navigator', { platform: 'MacIntel', clipboard: { writeText: mockClipboardWrite } });
  });

  it('system-prompt lane: the charter rides systemPrompt with no queued prompt', async () => {
    const { createTerminalPane, spawnTerminal } = await import('./terminal-pane.js');
    seedLeadSession(await import('../state.js'), 'lead-1', { name: 'Dana', charter: 'Own the release train.', enabled: true });
    createTerminalPane('lead-1', '/project', null, false, '', 'claude');
    await spawnTerminal('lead-1');

    expect((window as any).finevibe.pty.create).toHaveBeenCalledWith(
      'lead-1', '/project', null, false, '', 'claude', undefined, 'Own the release train.', '', undefined, undefined);
  });

  it('system-prompt lane: a queued team prompt stays first, the fenced charter follows', async () => {
    const { createTerminalPane, setPendingSystemPrompt, spawnTerminal } = await import('./terminal-pane.js');
    seedLeadSession(await import('../state.js'), 'lead-2', { name: 'Dana', charter: 'Own the release train.', enabled: true });
    createTerminalPane('lead-2', '/project', null, false, '', 'codex');
    setPendingSystemPrompt('lead-2', 'You are the CMO.');
    await spawnTerminal('lead-2');

    const systemPrompt = (window as any).finevibe.pty.create.mock.calls[0][7];
    expect(systemPrompt).toBe('You are the CMO.\n\n[Project lead - Dana]\nOwn the release train.\n[/Project lead]');
  });

  it('no system-prompt lane: the charter is fenced in front of the queued prompt', async () => {
    const { createTerminalPane, setPendingPrompt, spawnTerminal } = await import('./terminal-pane.js');
    seedLeadSession(await import('../state.js'), 'lead-3', { name: 'Dana', charter: 'Own the release train.', enabled: true });
    createTerminalPane('lead-3', '/project', null, false, '', 'copilot');
    setPendingPrompt('lead-3', 'fix the bug');
    await spawnTerminal('lead-3');

    expect((window as any).finevibe.pty.create).toHaveBeenCalledWith(
      'lead-3', '/project', null, false, '', 'copilot',
      '[Project lead - Dana]\nOwn the release train.\n[/Project lead]\n\nfix the bug', undefined, '', undefined, undefined);
  });

  it('disabled lead: pty.create receives the parameters untouched', async () => {
    const { createTerminalPane, setPendingPrompt, spawnTerminal } = await import('./terminal-pane.js');
    seedLeadSession(await import('../state.js'), 'lead-4', { name: 'Dana', charter: 'Own the release train.', enabled: false });
    createTerminalPane('lead-4', '/project', null, false, '', 'claude');
    setPendingPrompt('lead-4', 'fix the bug');
    await spawnTerminal('lead-4');

    expect((window as any).finevibe.pty.create).toHaveBeenCalledWith(
      'lead-4', '/project', null, false, '', 'claude', 'fix the bug', undefined, '', undefined, undefined);
  });

  it('oversize charter: the spawn is refused (no truncated charter reaches argv)', async () => {
    const { createTerminalPane, spawnTerminal } = await import('./terminal-pane.js');
    seedLeadSession(await import('../state.js'), 'lead-5', { name: 'Dana', charter: 'x'.repeat(4097), enabled: true });
    createTerminalPane('lead-5', '/project', null, false, '', 'claude');
    await spawnTerminal('lead-5');

    expect((window as any).finevibe.pty.create).not.toHaveBeenCalled();
  });

  it('no system-prompt lane: a restart carries no charter (the queued prompt was consumed at the first spawn)', async () => {
    const { createTerminalPane, getTerminalInstance, setPendingPrompt, spawnTerminal } = await import('./terminal-pane.js');
    const { composeLeadLaunch } = await import('../state/session-factory.js');
    seedLeadSession(await import('../state.js'), 'lead-6', { name: 'Dana', charter: 'Own the release train.', enabled: true });
    createTerminalPane('lead-6', '/project', null, false, '', 'copilot');
    setPendingPrompt('lead-6', 'fix the bug');
    await spawnTerminal('lead-6');
    // First spawn: fenced charter in front of the queued prompt.
    expect((window as any).finevibe.pty.create.mock.calls[0][6])
      .toBe('[Project lead - Dana]\nOwn the release train.\n[/Project lead]\n\nfix the bug');
    // The pane is now resume-marked and the queue is drained, so the next
    // spawn has no lane to carry the charter: composing it yields nothing,
    // and the argv is the pre-feature launch (M1 coverage limit).
    const instance = getTerminalInstance('lead-6')!;
    expect(instance.isResume).toBe(true);
    expect(instance.pendingPrompt).toBeNull();
    expect(composeLeadLaunch({
      lead: { name: 'Dana', charter: 'Own the release train.', enabled: true },
      systemPromptInjection: false,
      initialPrompt: instance.pendingPrompt ?? undefined,
    })).toEqual({ systemPrompt: undefined, initialPrompt: undefined });
  });
});

// OPEN-24: the producer gate (pause the PTY when xterm's write buffer runs
// deep) and the consumer guard (a discard throw must never escape as an
// uncaught renderer error). The gate is only installed when the terminal
// exposes onWriteParsed - that drain event is what guarantees the resume, so
// a paused pane can never freeze (no ack that never arrives).
describe('OPEN-24 write backpressure', () => {
  const mockSetFlow = vi.fn();

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.stubGlobal('document', new FakeDocument());
    vi.stubGlobal('window', {
      finevibe: {
        pty: { write: mockPtyWrite, kill: mockPtyKill, resize: vi.fn(), create: vi.fn(), setFlowControl: mockSetFlow },
        git: { getRemoteUrl: vi.fn(async () => null) },
        clipboard: { write: mockFineVibeClipboardWrite },
        app: { openExternal: vi.fn() },
      },
    });
    vi.stubGlobal('navigator', { platform: 'MacIntel', clipboard: { writeText: mockClipboardWrite } });
  });

  it('pauses the PTY once pending chars cross FLOW_PAUSE_CHARS', async () => {
    const { createTerminalPane, getTerminalInstance, handlePtyData } = await import('./terminal-pane.js');
    const { FLOW_PAUSE_CHARS } = await import('./terminal-utils.js');

    createTerminalPane('flow-pause', '/project', null, false, '', 'claude');
    expect(getTerminalInstance('flow-pause')).toBeDefined();

    // One write of exactly the pause threshold: the coalescer ships <=64 KiB
    // chunks, so reaching this in the renderer means the producer outpaced
    // the pane - the gate must fire on the same chunk that crossed it.
    handlePtyData('flow-pause', 'x'.repeat(FLOW_PAUSE_CHARS));

    expect(mockSetFlow).toHaveBeenCalledWith('flow-pause', true);
    expect(mockSetFlow).not.toHaveBeenCalledWith('flow-pause', false);
  });

  it('resumes when the buffer drains below FLOW_RESUME_CHARS (no deadlock)', async () => {
    const { createTerminalPane, getTerminalInstance, handlePtyData } = await import('./terminal-pane.js');
    const { FLOW_PAUSE_CHARS, FLOW_RESUME_CHARS } = await import('./terminal-utils.js');

    createTerminalPane('flow-resume', '/project', null, false, '', 'claude');
    const terminal = getTerminalInstance('flow-resume')!.terminal as unknown as FakeTerminal;

    handlePtyData('flow-resume', 'x'.repeat(FLOW_PAUSE_CHARS));
    expect(mockSetFlow).toHaveBeenCalledWith('flow-resume', true);

    // The drain event xterm fires after parsing, with the buffer under the
    // resume threshold: the resume MUST go out on this event alone.
    terminal._core._writeBuffer._pendingData = Math.floor(FLOW_RESUME_CHARS / 2);
    terminal.emitWriteParsed();
    expect(mockSetFlow).toHaveBeenCalledWith('flow-resume', false);
  });

  it('stays paused while the drain event fires above the resume threshold', async () => {
    const { createTerminalPane, getTerminalInstance, handlePtyData } = await import('./terminal-pane.js');
    const { FLOW_PAUSE_CHARS, FLOW_RESUME_CHARS } = await import('./terminal-utils.js');

    createTerminalPane('flow-hold', '/project', null, false, '', 'claude');
    const terminal = getTerminalInstance('flow-hold')!.terminal as unknown as FakeTerminal;

    handlePtyData('flow-hold', 'x'.repeat(FLOW_PAUSE_CHARS));
    expect(mockSetFlow).toHaveBeenCalledWith('flow-hold', true);

    // Drain fired but still deep (hysteresis band): no resume yet.
    terminal._core._writeBuffer._pendingData = FLOW_RESUME_CHARS;
    terminal.emitWriteParsed();
    expect(mockSetFlow).not.toHaveBeenCalledWith('flow-hold', false);

    // Now under the threshold: resume.
    terminal._core._writeBuffer._pendingData = 0;
    terminal.emitWriteParsed();
    expect(mockSetFlow).toHaveBeenCalledWith('flow-hold', false);
  });

  it('survives the xterm discard throw: logs it, never rethrows, forces the gate', async () => {
    const { createTerminalPane, getTerminalInstance, handlePtyData } = await import('./terminal-pane.js');

    createTerminalPane('flow-throw', '/project', null, false, '', 'claude');
    const terminal = getTerminalInstance('flow-throw')!.terminal as unknown as FakeTerminal;
    terminal.overflowAfter = 100;

    // mockRestore() resets call history in vitest, so latch the observation.
    let logged = false;
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => { logged = true; });
    try {
      // The real xterm failure: WriteBuffer.write throws once pending data
      // crosses 5e7 chars. handlePtyData must not let it escape.
      expect(() => handlePtyData('flow-throw', 'x'.repeat(500))).not.toThrow();
    } finally {
      errorSpy.mockRestore();
    }
    // Not swallowed silently: the existing renderer error path logged it.
    expect(logged).toBe(true);
    // And the producer gate was forced on for this session.
    expect(mockSetFlow).toHaveBeenCalledWith('flow-throw', true);
  });

  it('does not gate when the bridge lacks setFlowControl (old preload)', async () => {
    vi.stubGlobal('window', {
      finevibe: {
        pty: { write: mockPtyWrite, kill: mockPtyKill, resize: vi.fn(), create: vi.fn() },
        git: { getRemoteUrl: vi.fn(async () => null) },
        clipboard: { write: mockFineVibeClipboardWrite },
        app: { openExternal: vi.fn() },
      },
    });
    const { createTerminalPane, handlePtyData } = await import('./terminal-pane.js');
    const { FLOW_PAUSE_CHARS } = await import('./terminal-utils.js');

    createTerminalPane('flow-nobridge', '/project', null, false, '', 'claude');
    // The optional-call bridge must not throw on a payload-less stub.
    expect(() => handlePtyData('flow-nobridge', 'x'.repeat(FLOW_PAUSE_CHARS))).not.toThrow();
  });
});

describe('resume source session id plumbing', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers();

    vi.stubGlobal('document', new FakeDocument());
    vi.stubGlobal('window', makeWindowStub());
    vi.stubGlobal('navigator', { platform: 'MacIntel', clipboard: { writeText: mockClipboardWrite } });
  });

  // A FineVibe launch writes its transcript only into its own exclusive dir:
  // a resume that does not name the source row's UI session id silently opens
  // a NEW conversation. The trailing pty.create arg carries it.
  it('passes the liveSessionId of the source row as the trailing pty.create arg', async () => {
    const { createTerminalPane, spawnTerminal } = await import('./terminal-pane.js');
    const mockPtyCreate = (window as any).finevibe.pty.create;

    createTerminalPane('resume-1', '/project', 'cli-9', true, '', 'pi', undefined, '', undefined, 'ui-src-1');
    await spawnTerminal('resume-1');

    expect(mockPtyCreate).toHaveBeenCalledWith(
      'resume-1', '/project', 'cli-9', true, '', 'pi', undefined, undefined, '', undefined, 'ui-src-1');
  });

  it('passes resumeSourceSessionId through for a non-Pi provider (main ignores it there)', async () => {
    const { createTerminalPane, spawnTerminal } = await import('./terminal-pane.js');
    const mockPtyCreate = (window as any).finevibe.pty.create;

    createTerminalPane('resume-2', '/project', 'cli-8', true, '', 'claude', undefined, '', undefined, 'ui-src-2');
    await spawnTerminal('resume-2');

    expect(mockPtyCreate).toHaveBeenCalledWith(
      'resume-2', '/project', 'cli-8', true, '', 'claude', undefined, undefined, '', undefined, 'ui-src-2');
  });
});
