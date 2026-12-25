// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockMatchesAnyShortcut, mockMatchEvent, mockPlatform, mockPreferences, mockActiveSession, webglState } = vi.hoisted(() => ({
  mockMatchesAnyShortcut: vi.fn((..._args: unknown[]) => false),
  mockMatchEvent: vi.fn((..._args: unknown[]) => false),
  mockPlatform: { isMac: false, isWin: false, isLinux: true },
  mockPreferences: { copyOnSelect: false, bidiTextEnabled: false } as { copyOnSelect: boolean; bidiTextEnabled: boolean },
  // The pane-alert banner attaches to the active session's mounted pane
  // (P1-20 rejections surface there).
  mockActiveSession: { current: null as { id: string } | null },
  webglState: {
    shouldThrow: false,
    lastInstance: null as null | { dispose: ReturnType<typeof vi.fn>; fireContextLoss: () => void },
  },
}));
// Partial: the manager is stubbed (its handlers are app wiring), while
// `canonicalAlnumKey` — the physical-key rule the mac chords now resolve
// through — must stay the real one, or this file would test a copy of it.
vi.mock('../shortcuts.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../shortcuts.js')>()),
  shortcutManager: {
    matchesAnyShortcut: (...args: unknown[]) => mockMatchesAnyShortcut(...args),
    matchEvent: (...args: unknown[]) => mockMatchEvent(...args),
  },
}));
vi.mock('../platform.js', () => ({
  get isMac() { return mockPlatform.isMac; },
  get isWin() { return mockPlatform.isWin; },
  get isLinux() { return mockPlatform.isLinux; },
}));
vi.mock('../state.js', () => ({
  appState: {
    get preferences() { return mockPreferences; },
    get activeSession() { return mockActiveSession.current; },
    on: () => {},
  },
}));
vi.mock('@xterm/addon-webgl', () => ({
  WebglAddon: class {
    private listener: (() => void) | null = null;
    dispose = vi.fn();
    onContextLoss = (listener: () => void) => {
      this.listener = listener;
      return { dispose() {} };
    };
    constructor() {
      if (webglState.shouldThrow) throw new Error('no webgl');
      webglState.lastInstance = {
        dispose: this.dispose,
        fireContextLoss: () => this.listener?.(),
      };
    }
  },
}));

import { Terminal } from '@xterm/xterm';
import { attachClipboardCopyHandler, attachCopyOnSelect, attachFileDropHandler, attachImagePasteHandler, attachMouseForwardingGate, cleanTerminalSelection, collapseArmedTextareaOnContextMenu, copySelection, copyText, createResizeCoalescer, initTerminalRenderer, MAX_WEBGL_TERMINALS, releaseTerminalRenderer, SCROLLBAR_REVEAL_MS, showTerminalRenderer, syncTerminalRenderers, throttleScrollbarReveal, pasteIntoTerminal, quoteShellPath, RESIZE_COALESCE_MS, _resetClipboardCopyStateForTesting, _resetForTesting as resetRendererRegistry } from './terminal-utils.js';

const mockClipboardWrite = vi.fn().mockResolvedValue(undefined);
// P3: clipboard writes are fire-and-forget `ipcRenderer.send` — void, no
// promise round trip (the invoke twin paid a structured-clone reply per copy).
const mockFineVibeClipboardWrite = vi.fn();
const mockReadForPaste = vi.fn();
const mockSaveImage = vi.fn();
const mockGetDroppedFilePath = vi.fn();

// What main reports for a clipboard read; every case overrides what it varies on.
function pastePayload(
  overrides: Partial<{ text: string; html: string; files: string[]; imagePath: string | null; hasContent: boolean; textTruncated?: boolean }> = {}
) {
  return { text: '', html: '', files: [], imagePath: null, hasContent: false, ...overrides };
}

// Stand-in for the DataTransfer of a native paste event.
function fakeDataTransfer(files: File[] = [], text = '', html = ''): DataTransfer {
  return {
    files,
    types: files.length > 0 ? ['Files'] : html ? ['text/html'] : ['text/plain'],
    getData: (type: string) => (type === 'text/plain' ? text : type === 'text/html' ? html : ''),
    dropEffect: '',
    preventDefault: vi.fn(),
  } as unknown as DataTransfer;
}

// Mount the pane shape the pane-alert banner attaches to.
function mountPaneForBanner(): HTMLElement {
  const pane = document.createElement('div');
  pane.className = 'terminal-pane';
  pane.dataset.sessionId = 't1';
  const wrap = document.createElement('div');
  wrap.className = 'xterm-wrap';
  pane.appendChild(wrap);
  document.body.appendChild(pane);
  mockActiveSession.current = { id: 't1' };
  return pane;
}

afterEach(() => {
  document.body.innerHTML = '';
  mockActiveSession.current = null;
});

// Stand-in for the pane element the paste/drop handlers are attached to.
class FakeElement {
  private listeners = new Map<string, ((e: any) => void)[]>();
  classList = { add: vi.fn(), remove: vi.fn() };
  contains(node: unknown): boolean { return node === this; }
  addEventListener(type: string, fn: (e: any) => void): void {
    const existing = this.listeners.get(type) ?? [];
    existing.push(fn);
    this.listeners.set(type, existing);
  }
  fire(type: string, event: unknown): void {
    for (const fn of this.listeners.get(type) ?? []) fn(event);
  }
}

class FakeTerminal {
  private keyHandler: ((e: KeyboardEvent) => boolean) | null = null;
  private selectionListener: (() => void) | null = null;
  private _selection = '';
  modes = { bracketedPasteMode: false };
  input = vi.fn();

  attachCustomKeyEventHandler(handler: (e: KeyboardEvent) => boolean): void {
    this.keyHandler = handler;
  }
  simulateKey(event: Partial<KeyboardEvent>): boolean {
    return this.keyHandler ? this.keyHandler(event as KeyboardEvent) : true;
  }
  onSelectionChange(listener: () => void): { dispose(): void } {
    this.selectionListener = listener;
    return { dispose: () => { this.selectionListener = null; } };
  }
  fireSelectionChange(): void { this.selectionListener?.(); }
  getSelection(): string { return this._selection; }
  hasSelection(): boolean { return this._selection.length > 0; }
  setSelection(s: string): void { this._selection = s; }

  // Stand-ins for the DOM nodes xterm exposes once opened.
  element?: { addEventListener(type: string, fn: () => void): void };
  textarea?: { value: string; selectionRange: null | [number, number]; setSelectionRange(s: number, e: number): void };
  private contextMenuListener: (() => void) | null = null;
  focus = vi.fn();

  open(): void {
    this.textarea = {
      value: '',
      selectionRange: null,
      setSelectionRange(start: number, end: number) { this.selectionRange = [start, end]; },
    };
    this.element = {
      addEventListener: (type: string, fn: () => void) => {
        if (type === 'contextmenu') this.contextMenuListener = fn;
      },
    };
  }
  fireContextMenu(): void { this.contextMenuListener?.(); }
}

function stubPlatform(platform: string) {
  vi.stubGlobal('navigator', {
    platform,
    clipboard: { writeText: mockClipboardWrite },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockReadForPaste.mockResolvedValue(pastePayload());
  mockSaveImage.mockResolvedValue(null);
  mockGetDroppedFilePath.mockReturnValue('');
  mockMatchesAnyShortcut.mockReturnValue(false);
  mockMatchEvent.mockReturnValue(false);
  mockPreferences.copyOnSelect = false;
  vi.stubGlobal('window', {
    finevibe: {
      clipboard: {
        write: mockFineVibeClipboardWrite,
        readForPaste: mockReadForPaste,
        saveImage: mockSaveImage,
      },
      fs: { getDroppedFilePath: mockGetDroppedFilePath },
    },
  });
});

describe('attachClipboardCopyHandler (macOS)', () => {
  beforeEach(() => {
    stubPlatform('MacIntel');
    mockPlatform.isMac = true;
    mockPlatform.isWin = false;
  });

  it('copies selected text to clipboard on Ctrl+Shift+C keydown', () => {
    const terminal = new FakeTerminal();
    attachClipboardCopyHandler(terminal as any);

    terminal.setSelection('hello');
    terminal.simulateKey({ ctrlKey: true, shiftKey: true, key: 'C', type: 'keydown' });

    expect(mockFineVibeClipboardWrite).toHaveBeenCalledWith('hello', 'explicit');
    // #160: no copy path may touch navigator.clipboard — the main process
    // writes a single plain-text flavor, Chromium's copy also writes rich ones.
    expect(mockClipboardWrite).not.toHaveBeenCalled();
  });

  it('does not copy on keyup', () => {
    const terminal = new FakeTerminal();
    attachClipboardCopyHandler(terminal as any);

    terminal.setSelection('hello');
    terminal.simulateKey({ ctrlKey: true, shiftKey: true, key: 'C', type: 'keyup' });

    expect(mockFineVibeClipboardWrite).not.toHaveBeenCalled();
  });

  it('does not copy when nothing is selected', () => {
    const terminal = new FakeTerminal();
    attachClipboardCopyHandler(terminal as any);

    terminal.setSelection('');
    terminal.simulateKey({ ctrlKey: true, shiftKey: true, key: 'C', type: 'keydown' });

    expect(mockFineVibeClipboardWrite).not.toHaveBeenCalled();
  });

  it('returns false on Ctrl+Shift+C to prevent default', () => {
    const terminal = new FakeTerminal();
    attachClipboardCopyHandler(terminal as any);

    const result = terminal.simulateKey({ ctrlKey: true, shiftKey: true, key: 'C', type: 'keydown' });

    expect(result).toBe(false);
  });

  it('returns false on Ctrl+F to let document handle search', () => {
    const terminal = new FakeTerminal();
    attachClipboardCopyHandler(terminal as any);

    const result = terminal.simulateKey({ ctrlKey: true, key: 'f', type: 'keydown' });

    expect(result).toBe(false);
  });

  it('returns true for unhandled keys', () => {
    const terminal = new FakeTerminal();
    attachClipboardCopyHandler(terminal as any);

    const result = terminal.simulateKey({ key: 'a', type: 'keydown' });

    expect(result).toBe(true);
  });

  it('delegates unhandled keys to extend handler', () => {
    const terminal = new FakeTerminal();
    const extend = vi.fn().mockReturnValue(false);
    attachClipboardCopyHandler(terminal as any, extend);

    terminal.simulateKey({ key: 'Enter', shiftKey: true, type: 'keydown' });

    expect(extend).toHaveBeenCalled();
  });

  it('returns true when extend handler returns undefined', () => {
    const terminal = new FakeTerminal();
    attachClipboardCopyHandler(terminal as any, () => undefined);

    const result = terminal.simulateKey({ key: 'a', type: 'keydown' });

    expect(result).toBe(true);
  });

  it('does not intercept Ctrl+C (lets xterm send SIGINT)', () => {
    const terminal = new FakeTerminal();
    attachClipboardCopyHandler(terminal as any);

    terminal.setSelection('hello');
    const result = terminal.simulateKey({ ctrlKey: true, key: 'c', type: 'keydown' });

    expect(result).toBe(true);
    expect(mockFineVibeClipboardWrite).not.toHaveBeenCalled();
  });

  it('does not intercept Ctrl+V (lets xterm send control char)', () => {
    const terminal = new FakeTerminal();
    const writeToPty = vi.fn();
    attachClipboardCopyHandler(terminal as any, undefined, writeToPty);

    const result = terminal.simulateKey({ ctrlKey: true, key: 'v', type: 'keydown' });

    expect(result).toBe(true);
    expect(writeToPty).not.toHaveBeenCalled();
  });

  // Row 92/70: menu.ts hands Cmd+C/X/Z/A back to the renderer, so this handler
  // owns them. The mac runtime route (menu → renderer) is UNVERIFIED-RUNTIME;
  // these pin the handler's verdict for the keydown xterm will deliver.
  it('Cmd+C with a selection copies through main and suppresses the native copy', () => {
    const terminal = new FakeTerminal();
    const writeToPty = vi.fn();
    attachClipboardCopyHandler(terminal as any, undefined, writeToPty);

    terminal.setSelection('mac-copy');
    const preventDefault = vi.fn();
    const result = terminal.simulateKey({ metaKey: true, key: 'c', type: 'keydown', preventDefault });

    expect(mockFineVibeClipboardWrite).toHaveBeenCalledWith('mac-copy', 'explicit');
    expect(mockClipboardWrite).not.toHaveBeenCalled();
    // No SIGINT alongside the copy, and the default edit command is stopped so
    // Chromium cannot re-copy the (unarmed) helper textarea over this write.
    expect(writeToPty).not.toHaveBeenCalled();
    expect(preventDefault).toHaveBeenCalled();
    expect(result).toBe(false);
  });

  it('Cmd+C with a selection copies on keydown only, but stays suppressed on keyup', () => {
    const terminal = new FakeTerminal();
    attachClipboardCopyHandler(terminal as any);

    terminal.setSelection('mac-keyup');
    const result = terminal.simulateKey({ metaKey: true, key: 'c', type: 'keyup', preventDefault: vi.fn() });

    expect(mockFineVibeClipboardWrite).not.toHaveBeenCalled();
    expect(result).toBe(false);
  });

  it('Cmd+C with no selection sends SIGINT to the PTY', () => {
    const terminal = new FakeTerminal();
    const writeToPty = vi.fn();
    attachClipboardCopyHandler(terminal as any, undefined, writeToPty);

    terminal.setSelection('');
    const preventDefault = vi.fn();
    const result = terminal.simulateKey({ metaKey: true, key: 'c', type: 'keydown', preventDefault });

    // xterm's mac mapping writes nothing for a meta-only 'c', so the byte is
    // written here rather than left to xterm.
    expect(writeToPty).toHaveBeenCalledWith('\x03');
    expect(mockFineVibeClipboardWrite).not.toHaveBeenCalled();
    expect(preventDefault).toHaveBeenCalled();
    expect(result).toBe(false);
  });

  it('Cmd+C with no selection writes the byte on keydown only', () => {
    const terminal = new FakeTerminal();
    const writeToPty = vi.fn();
    attachClipboardCopyHandler(terminal as any, undefined, writeToPty);

    const result = terminal.simulateKey({ metaKey: true, key: 'c', type: 'keyup', preventDefault: vi.fn() });

    expect(writeToPty).not.toHaveBeenCalled();
    expect(result).toBe(false);
  });

  it('Cmd+A/X/Z forward their Ctrl bytes, matching win/linux Ctrl+A/X/Z', () => {
    const terminal = new FakeTerminal();
    const writeToPty = vi.fn();
    attachClipboardCopyHandler(terminal as any, undefined, writeToPty);
    const preventDefault = vi.fn();

    expect(terminal.simulateKey({ metaKey: true, key: 'a', type: 'keydown', preventDefault })).toBe(false);
    expect(terminal.simulateKey({ metaKey: true, key: 'x', type: 'keydown', preventDefault })).toBe(false);
    expect(terminal.simulateKey({ metaKey: true, key: 'z', type: 'keydown', preventDefault })).toBe(false);

    expect(writeToPty.mock.calls).toEqual([['\x01'], ['\x18'], ['\x1a']]);
    expect(mockFineVibeClipboardWrite).not.toHaveBeenCalled();
    // Cmd+A select-all / Cmd+X cut must not reach the helper textarea either.
    expect(preventDefault).toHaveBeenCalledTimes(3);
  });

  it('Cmd+A forwards the byte even with a selection (it is readline, not select-all)', () => {
    const terminal = new FakeTerminal();
    const writeToPty = vi.fn();
    attachClipboardCopyHandler(terminal as any, undefined, writeToPty);

    terminal.setSelection('selectable');
    terminal.simulateKey({ metaKey: true, key: 'a', type: 'keydown', preventDefault: vi.fn() });

    expect(writeToPty).toHaveBeenCalledWith('\x01');
    expect(mockFineVibeClipboardWrite).not.toHaveBeenCalled();
  });

  // Cmd+V must survive untouched: xterm leaves the meta-only keydown
  // uncancelled so Chromium fires the native paste event
  // (attachImagePasteHandler + xterm's own paste pipeline).
  it('leaves Cmd+V to the native paste event', () => {
    const terminal = new FakeTerminal();
    const writeToPty = vi.fn();
    attachClipboardCopyHandler(terminal as any, undefined, writeToPty);

    const preventDefault = vi.fn();
    const result = terminal.simulateKey({ metaKey: true, key: 'v', type: 'keydown', preventDefault });

    expect(result).toBe(true);
    expect(preventDefault).not.toHaveBeenCalled();
    expect(writeToPty).not.toHaveBeenCalled();
    expect(mockReadForPaste).not.toHaveBeenCalled();
  });

  it('Cmd+Shift+C still copies', () => {
    const terminal = new FakeTerminal();
    const writeToPty = vi.fn();
    attachClipboardCopyHandler(terminal as any, undefined, writeToPty);

    terminal.setSelection('shift-cmd-copy');
    const result = terminal.simulateKey({ metaKey: true, shiftKey: true, key: 'C', type: 'keydown' });

    expect(mockFineVibeClipboardWrite).toHaveBeenCalledWith('shift-cmd-copy', 'explicit');
    expect(writeToPty).not.toHaveBeenCalled();
    expect(result).toBe(false);
  });

  it('does not forward Ctrl-only or modified chords (xterm already sends those bytes)', () => {
    const terminal = new FakeTerminal();
    const writeToPty = vi.fn();
    attachClipboardCopyHandler(terminal as any, undefined, writeToPty);

    terminal.setSelection('sel');
    // Ctrl+A is xterm's own \x01 mapping; Ctrl+C is SIGINT; Ctrl+Shift+C is the
    // existing copy path — none may be double-written here.
    expect(terminal.simulateKey({ ctrlKey: true, key: 'a', type: 'keydown' })).toBe(true);
    expect(terminal.simulateKey({ ctrlKey: true, key: 'c', type: 'keydown' })).toBe(true);
    expect(terminal.simulateKey({ metaKey: true, ctrlKey: true, key: 'a', type: 'keydown' })).toBe(true);
    expect(terminal.simulateKey({ metaKey: true, altKey: true, key: 'a', type: 'keydown' })).toBe(true);

    expect(writeToPty).not.toHaveBeenCalled();
  });

  // Row 92 follow-up: the chord table used to read `e.key`, and a Cyrillic
  // layout reports the layout's character for the physical key ('И' on the
  // physical C), so every mac Edit chord missed on a non-Latin keyboard.
  // `e.code` is layout-independent (the rule `shortcuts.ts` already used).
  it('resolves mac chords from the physical key on a non-Latin layout', () => {
    const terminal = new FakeTerminal();
    const writeToPty = vi.fn();
    attachClipboardCopyHandler(terminal as any, undefined, writeToPty);

    // No selection: Cmd+И is the SIGINT byte, exactly like Cmd+C.
    expect(terminal.simulateKey({ metaKey: true, key: 'И', code: 'KeyC', type: 'keydown', preventDefault: vi.fn() })).toBe(false);
    expect(writeToPty).toHaveBeenLastCalledWith('\x03');

    // Cmd+Х (physical X) still reaches readline's C-x prefix.
    expect(terminal.simulateKey({ metaKey: true, key: 'Х', code: 'KeyX', type: 'keydown', preventDefault: vi.fn() })).toBe(false);
    expect(writeToPty).toHaveBeenLastCalledWith('\x18');
    expect(writeToPty).toHaveBeenCalledTimes(2);
  });

  it('copies a selection with a non-Latin-layout Cmd+C', () => {
    const terminal = new FakeTerminal();
    const writeToPty = vi.fn();
    attachClipboardCopyHandler(terminal as any, undefined, writeToPty);

    terminal.setSelection('cyrillic-copy');
    const preventDefault = vi.fn();
    const result = terminal.simulateKey({ metaKey: true, key: 'И', code: 'KeyC', type: 'keydown', preventDefault });

    expect(result).toBe(false);
    expect(mockFineVibeClipboardWrite).toHaveBeenCalledWith('cyrillic-copy', 'explicit');
    expect(writeToPty).not.toHaveBeenCalled();
    expect(preventDefault).toHaveBeenCalledTimes(1);
  });

  it('leaves unhandled mac keys alone', () => {
    const terminal = new FakeTerminal();
    const writeToPty = vi.fn();
    attachClipboardCopyHandler(terminal as any, undefined, writeToPty);

    expect(terminal.simulateKey({ metaKey: true, key: 't', type: 'keydown' })).toBe(true);
    expect(terminal.simulateKey({ key: 'a', type: 'keydown' })).toBe(true);
    expect(writeToPty).not.toHaveBeenCalled();
  });

  it('forwards nothing when the caller passes no PTY writer', () => {
    // Two-arg callers keep xterm's pre-existing behavior instead of having the
    // key swallowed by a byte write that cannot land.
    const terminal = new FakeTerminal();
    attachClipboardCopyHandler(terminal as any);

    terminal.setSelection('');
    const result = terminal.simulateKey({ metaKey: true, key: 'c', type: 'keydown' });

    expect(result).toBe(true);
    expect(mockFineVibeClipboardWrite).not.toHaveBeenCalled();
  });
  it.each([
    ['ArrowLeft', '\x01'],
    ['ArrowRight', '\x05'],
  ])('sends line motion for Cmd+%s on keydown', (key, seq) => {
    const terminal = new FakeTerminal();
    attachClipboardCopyHandler(terminal as any);

    const preventDefault = vi.fn();
    const result = terminal.simulateKey({ metaKey: true, key, type: 'keydown', preventDefault });

    expect(result).toBe(false);
    expect(preventDefault).toHaveBeenCalled();
    expect(terminal.input).toHaveBeenCalledWith(seq);
  });

  it('suppresses Cmd+Arrow keyup without sending input', () => {
    const terminal = new FakeTerminal();
    attachClipboardCopyHandler(terminal as any);

    const result = terminal.simulateKey({ metaKey: true, key: 'ArrowLeft', type: 'keyup', preventDefault: vi.fn() });

    expect(result).toBe(false);
    expect(terminal.input).not.toHaveBeenCalled();
  });

  it('leaves Shift+Cmd+Arrow to xterm', () => {
    const terminal = new FakeTerminal();
    attachClipboardCopyHandler(terminal as any);

    const result = terminal.simulateKey({ metaKey: true, shiftKey: true, key: 'ArrowLeft', type: 'keydown' });

    expect(result).toBe(true);
    expect(terminal.input).not.toHaveBeenCalled();
  });
});

describe('attachClipboardCopyHandler (non-mac Edit chords unchanged)', () => {
  beforeEach(() => {
    stubPlatform('Linux');
    mockPlatform.isMac = false;
    mockPlatform.isWin = false;
    mockPlatform.isLinux = true;
  });

  it('does not treat meta chords as mac Edit chords on Linux', () => {
    const terminal = new FakeTerminal();
    const writeToPty = vi.fn();
    attachClipboardCopyHandler(terminal as any, undefined, writeToPty);

    terminal.setSelection('linux-sel');
    for (const key of ['c', 'a', 'x', 'z']) {
      expect(terminal.simulateKey({ metaKey: true, key, type: 'keydown' })).toBe(true);
    }

    expect(writeToPty).not.toHaveBeenCalled();
    expect(mockFineVibeClipboardWrite).not.toHaveBeenCalled();
  });

  it('keeps the Windows Ctrl+C selection contract', () => {
    stubPlatform('Win32');
    mockPlatform.isWin = true;
    mockPlatform.isLinux = false;

    const terminal = new FakeTerminal();
    const writeToPty = vi.fn();
    attachClipboardCopyHandler(terminal as any, undefined, writeToPty);

    terminal.setSelection('win-sel');
    expect(terminal.simulateKey({ ctrlKey: true, key: 'c', type: 'keydown' })).toBe(false);
    expect(mockFineVibeClipboardWrite).toHaveBeenCalledWith('win-sel', 'explicit');

    terminal.setSelection('');
    expect(terminal.simulateKey({ ctrlKey: true, key: 'c', type: 'keyup' })).toBe(true);
    expect(writeToPty).not.toHaveBeenCalled();
  });
});

describe('attachClipboardCopyHandler (Windows)', () => {
  beforeEach(() => {
    stubPlatform('Win32');
    mockPlatform.isMac = false;
    mockPlatform.isWin = true;
  });

  it('Ctrl+C copies selection and returns false', () => {
    const terminal = new FakeTerminal();
    attachClipboardCopyHandler(terminal as any);

    terminal.setSelection('selected text');
    const result = terminal.simulateKey({ ctrlKey: true, key: 'c', type: 'keydown' });

    expect(result).toBe(false);
    expect(mockFineVibeClipboardWrite).toHaveBeenCalledWith('selected text', 'explicit');
    expect(mockClipboardWrite).not.toHaveBeenCalled();
  });

  it('Ctrl+C without selection returns true (SIGINT passthrough)', () => {
    const terminal = new FakeTerminal();
    attachClipboardCopyHandler(terminal as any);

    terminal.setSelection('');
    const result = terminal.simulateKey({ ctrlKey: true, key: 'c', type: 'keydown' });

    expect(result).toBe(true);
    expect(mockFineVibeClipboardWrite).not.toHaveBeenCalled();
  });

  it('Ctrl+C does not copy on keyup', () => {
    const terminal = new FakeTerminal();
    attachClipboardCopyHandler(terminal as any);

    terminal.setSelection('text');
    const result = terminal.simulateKey({ ctrlKey: true, key: 'c', type: 'keyup' });

    expect(result).toBe(false);
    expect(mockFineVibeClipboardWrite).not.toHaveBeenCalled();
  });

  // P1: Windows stops intercepting Ctrl+V. Returning false keeps xterm from
  // writing the literal DC1 to the PTY; NOT calling preventDefault lets
  // Chromium fire the native paste event, which attachImagePasteHandler and
  // xterm's own paste pipeline serve — the path macOS/Linux already used.
  // The keystroke itself touches neither the PTY nor the clipboard.
  it('Ctrl+V returns false and does not preventDefault (native paste fires)', () => {
    const terminal = new FakeTerminal();
    attachClipboardCopyHandler(terminal as any);

    const preventDefault = vi.fn();
    const result = terminal.simulateKey({ ctrlKey: true, key: 'v', type: 'keydown', preventDefault });

    expect(result).toBe(false);
    expect(preventDefault).not.toHaveBeenCalled();
  });

  it('Ctrl+V issues zero clipboard IPCs and writes no bytes at the keystroke', () => {
    const terminal = new FakeTerminal();
    const writeToPty = vi.fn();
    attachClipboardCopyHandler(terminal as any, undefined, writeToPty as any);

    terminal.simulateKey({ ctrlKey: true, key: 'v', type: 'keydown', preventDefault: vi.fn() });

    expect(writeToPty).not.toHaveBeenCalled();
    expect(mockReadForPaste).not.toHaveBeenCalled();
  });

  it('Ctrl+V on keyup is suppressed the same way', () => {
    const terminal = new FakeTerminal();
    attachClipboardCopyHandler(terminal as any);

    const result = terminal.simulateKey({ ctrlKey: true, key: 'v', type: 'keyup', preventDefault: vi.fn() });

    expect(result).toBe(false);
    expect(mockReadForPaste).not.toHaveBeenCalled();
  });
  it('Ctrl+Shift+C still works for copy', () => {
    const terminal = new FakeTerminal();
    attachClipboardCopyHandler(terminal as any);

    terminal.setSelection('shift-copy');
    const result = terminal.simulateKey({ ctrlKey: true, shiftKey: true, key: 'C', type: 'keydown' });

    expect(result).toBe(false);
    expect(mockFineVibeClipboardWrite).toHaveBeenCalledWith('shift-copy', 'explicit');
    expect(mockClipboardWrite).not.toHaveBeenCalled();
  });
});

describe('attachClipboardCopyHandler app shortcut suppression', () => {
  beforeEach(() => {
    stubPlatform('Win32');
    mockPlatform.isMac = false;
    mockPlatform.isWin = true;
  });

  it('returns false when key matches a registered app shortcut', () => {
    const terminal = new FakeTerminal();
    mockMatchEvent.mockReturnValue(true); // handler acted: key consumed
    attachClipboardCopyHandler(terminal as any);

    const result = terminal.simulateKey({ ctrlKey: true, key: 'j', type: 'keydown' });

    expect(result).toBe(false);
  });

  it('falls through to default when key does not match any shortcut', () => {
    const terminal = new FakeTerminal();
    attachClipboardCopyHandler(terminal as any);

    const result = terminal.simulateKey({ key: 'a', type: 'keydown' });

    expect(result).toBe(true);
  });

  it('sends Ctrl+L to the PTY in a CLI terminal (goto-line handler declines)', () => {
    // matchEvent false = the accelerator matched but the handler no-oped
    // (no file-reader session) and did NOT preventDefault. Returning true
    // here is what lets \x0c reach readline — the Ctrl+L dead-key bug.
    const terminal = new FakeTerminal();
    mockMatchEvent.mockReturnValue(false);
    attachClipboardCopyHandler(terminal as any);

    const result = terminal.simulateKey({ ctrlKey: true, key: 'l', type: 'keydown' });

    expect(mockMatchEvent).toHaveBeenCalled();
    expect(result).toBe(true);
  });

  it('suppresses Ctrl+L for a file-reader session (goto-line handler acts)', () => {
    const terminal = new FakeTerminal();
    mockMatchEvent.mockReturnValue(true);
    attachClipboardCopyHandler(terminal as any);

    const result = terminal.simulateKey({ ctrlKey: true, key: 'l', type: 'keydown' });

    expect(result).toBe(false);
  });

  it('sends Ctrl+R to the PTY outside a browser tab and suppresses it inside one', () => {
    // browser-reload declines for non-browser sessions (Ctrl+R is readline
    // reverse-search); it acts for browser-tab sessions.
    const terminal = new FakeTerminal();
    attachClipboardCopyHandler(terminal as any);

    mockMatchEvent.mockReturnValue(false);
    expect(terminal.simulateKey({ ctrlKey: true, key: 'r', type: 'keydown' })).toBe(true);

    mockMatchEvent.mockReturnValue(true);
    expect(terminal.simulateKey({ ctrlKey: true, key: 'r', type: 'keydown' })).toBe(false);
  });

  it('suppresses keyup of any registered accelerator via matchesAnyShortcut', () => {
    // keyup has no handler to run; it stays suppressed for registered
    // accelerators so xterm never processes a consumed shortcut's release.
    const terminal = new FakeTerminal();
    mockMatchesAnyShortcut.mockReturnValue(true);
    attachClipboardCopyHandler(terminal as any);

    const result = terminal.simulateKey({ ctrlKey: true, key: 'j', type: 'keyup' });

    expect(mockMatchEvent).not.toHaveBeenCalled();
    expect(result).toBe(false);
  });
});

describe('attachCopyOnSelect', () => {
  it('does not write to clipboard when copyOnSelect preference is off', () => {
    const terminal = new FakeTerminal();
    attachCopyOnSelect(terminal as any);

    terminal.setSelection('hello');
    terminal.fireSelectionChange();

    expect(mockFineVibeClipboardWrite).not.toHaveBeenCalled();
  });

  it('writes selection to clipboard when copyOnSelect is on and selection is non-empty', () => {
    mockPreferences.copyOnSelect = true;
    const terminal = new FakeTerminal();
    attachCopyOnSelect(terminal as any);

    terminal.setSelection('selected');
    terminal.fireSelectionChange();

    expect(mockFineVibeClipboardWrite).toHaveBeenCalledWith('selected', 'selection');
    expect(mockClipboardWrite).not.toHaveBeenCalled();
  });

  it('does not write to clipboard when copyOnSelect is on but selection is empty', () => {
    mockPreferences.copyOnSelect = true;
    const terminal = new FakeTerminal();
    attachCopyOnSelect(terminal as any);

    terminal.setSelection('');
    terminal.fireSelectionChange();

    expect(mockFineVibeClipboardWrite).not.toHaveBeenCalled();
  });
});


// P3: copy pays one fire-and-forget write per completed selection, zero when
// the (text, source) pair is unchanged, and nothing past the 256 Ki budget
// for a selection-driven copy. The pair comparison is what keeps the Linux
// PRIMARY contract: an explicit copy of the same string must not suppress
// the later selection-driven write, or middle-click paste loses the
// selection (docs/ui-conventions.md).
describe('copyText / copySelection (P3)', () => {
  beforeEach(() => {
    _resetClipboardCopyStateForTesting();
  });

  it('writes once per selection and zero when the selection text is unchanged', () => {
    const terminal = new FakeTerminal();
    terminal.setSelection('first');
    copySelection(terminal as unknown as Terminal, 'selection');
    copySelection(terminal as unknown as Terminal, 'selection');
    expect(mockFineVibeClipboardWrite).toHaveBeenCalledTimes(1);

    terminal.setSelection('second');
    copySelection(terminal as unknown as Terminal, 'selection');
    expect(mockFineVibeClipboardWrite).toHaveBeenCalledTimes(2);
    expect(mockFineVibeClipboardWrite).toHaveBeenLastCalledWith('second', 'selection');
  });

  it('an explicit copy of the same text does not suppress a later selection write (PRIMARY contract)', () => {
    copyText('same', 'explicit');
    copyText('same', 'selection');
    expect(mockFineVibeClipboardWrite).toHaveBeenCalledTimes(2);
    expect(mockFineVibeClipboardWrite).toHaveBeenNthCalledWith(1, 'same', 'explicit');
    expect(mockFineVibeClipboardWrite).toHaveBeenNthCalledWith(2, 'same', 'selection');
  });

  it('defers a selection-driven copy past the 256 Ki budget; explicit copies always write', () => {
    const huge = 'x'.repeat(256 * 1024 + 1);
    copyText(huge, 'selection');
    expect(mockFineVibeClipboardWrite).not.toHaveBeenCalled();

    copyText(huge, 'explicit');
    expect(mockFineVibeClipboardWrite).toHaveBeenCalledWith(huge, 'explicit');
  });

  it('a selection copy just inside the budget writes', () => {
    copyText('y'.repeat(256 * 1024), 'selection');
    expect(mockFineVibeClipboardWrite).toHaveBeenCalledTimes(1);
  });
});

// TUI box pollution: a full-width TUI draws box borders around the pane and
// xterm's getSelection() reproduces every line's right padding plus its
// closing border glyph, so a copy of prose comes back polluted. The cleanup
// runs at the top of the copyText funnel (see terminal-utils.ts).
describe('cleanTerminalSelection (TUI box pollution)', () => {
  beforeEach(() => {
    _resetClipboardCopyStateForTesting();
  });

  // A realistic polluted sample: prose + ~padding + closing │, a blank row of
  // spaces + │, a row ending ┃ (pi-bolt mixes border glyphs), one row with
  // leading-space content.
  const polluted = [
    `Hello world${' '.repeat(50)}\u2502`,
    ` ${' '.repeat(50)}\u2502`,
    `Some note\u2503`,
    `  indented content`,
  ].join('\n');

  it('strips right padding and closing border glyphs, keeps blank content rows', () => {
    expect(cleanTerminalSelection(polluted)).toBe('Hello world\n\nSome note\n  indented content');
  });

  it('drops pure frame lines; a boxed table row keeps its cell content', () => {
    const framed = `\u256D${'\u2500'.repeat(8)}\u256E\n\u2502 foo \u2502 bar \u2502\n\u2570${'\u2500'.repeat(8)}\u256F`;
    expect(cleanTerminalSelection(framed)).toBe('foo \u2502 bar');
    expect(cleanTerminalSelection(`\u251C\u2500\u2500\u253C\u2500\u2500\u2524`)).toBe('');
  });

  it('does not strip tree connector rows', () => {
    expect(cleanTerminalSelection('\u2502   \u251C\u2500\u2500 src/')).toBe('\u2502   \u251C\u2500\u2500 src/');
  });

  it('leaves plain text unchanged and trims trailing spaces', () => {
    expect(cleanTerminalSelection('line one\nline two')).toBe('line one\nline two');
    expect(cleanTerminalSelection('trailing   ')).toBe('trailing');
  });

  it('strips a boxed selection left border', () => {
    expect(cleanTerminalSelection('\u2502 text')).toBe('text');
  });

  it('copyText applies the cleanup before writing', () => {
    copyText(polluted, 'explicit');
    expect(mockFineVibeClipboardWrite).toHaveBeenCalledTimes(1);
    expect(mockFineVibeClipboardWrite).toHaveBeenCalledWith('Hello world\n\nSome note\n  indented content', 'explicit');
  });

  it('unchanged-skip compares cleaned text: polluted then clean copy writes once', () => {
    const terminal = new FakeTerminal();
    terminal.setSelection(polluted);
    copySelection(terminal as unknown as Terminal, 'selection');
    terminal.setSelection('Hello world\n\nSome note\n  indented content');
    copySelection(terminal as unknown as Terminal, 'selection');
    expect(mockFineVibeClipboardWrite).toHaveBeenCalledTimes(1);
    expect(mockFineVibeClipboardWrite).toHaveBeenCalledWith('Hello world\n\nSome note\n  indented content', 'selection');
  });

  it('leaves ASCII pipe tables untouched (markdown, not box drawing)', () => {
    const table = '| a | b |\n| --- | --- |\n| 1 | 2 |';
    expect(cleanTerminalSelection(table)).toBe(table);
  });

  it('is idempotent and normalizes CRLF/CR', () => {
    const cleaned = cleanTerminalSelection(polluted);
    expect(cleanTerminalSelection(cleaned)).toBe(cleaned);
    expect(cleanTerminalSelection('line one\r\n\r\nline two\r\n')).toBe('line one\n\nline two');
    expect(cleanTerminalSelection('a\rb')).toBe('a\nb');
  });

  it('strips the heavy ║ border and leaves nested tree rows alone', () => {
    expect(cleanTerminalSelection(`note${' '.repeat(30)}\u2551`)).toBe('note');
    expect(cleanTerminalSelection('\u2502 \u2502 text')).toBe('\u2502 \u2502 text');
  });

  it('budget compares cleaned text: a polluted selection over 256Ki that cleans under is written', () => {
    // 300 rows of `x` + 900 padding spaces + `│` (~270 KB raw) clean to 300
    // short lines (~600 chars): over the budget raw, under it cleaned, so the
    // write must happen — moving the budget check before cleaning breaks this.
    const raw = Array.from({ length: 300 }, () => `x${' '.repeat(900)}\u2502`).join('\n');
    expect(raw.length).toBeGreaterThan(256 * 1024);
    copyText(raw, 'selection');
    expect(mockFineVibeClipboardWrite).toHaveBeenCalledTimes(1);
    expect(mockFineVibeClipboardWrite).toHaveBeenCalledWith(Array.from({ length: 300 }, () => 'x').join('\n'), 'selection');
  });
});
describe('initTerminalRenderer', () => {
  const makeTerminal = () => ({ loadAddon: vi.fn() });

  beforeEach(() => {
    webglState.shouldThrow = false;
    webglState.lastInstance = null;
    mockPreferences.bidiTextEnabled = false;
    resetRendererRegistry();
  });

  it('loads the addon and subscribes to onContextLoss', () => {
    const terminal = makeTerminal();
    initTerminalRenderer(terminal as any);

    expect(terminal.loadAddon).toHaveBeenCalledTimes(1);
    expect(webglState.lastInstance).not.toBeNull();
  });

  it('context loss disposes the addon and never re-creates it', () => {
    const terminal = makeTerminal();
    initTerminalRenderer(terminal as any);

    webglState.lastInstance!.fireContextLoss();
    expect(webglState.lastInstance!.dispose).toHaveBeenCalledTimes(1);

    // Re-creating a context on a terminal whose GPU context just died is how
    // you lose the next one too, so the fallback is one-way.
    syncTerminalRenderers();
    expect(terminal.loadAddon).toHaveBeenCalledTimes(1);
  });

  it('skips the addon entirely under the DOM-renderer escape hatch', () => {
    // The probe for GPU glyph garbling: no addon means xterm keeps the DOM
    // renderer, so a clean render proves the GPU path was at fault.
    (globalThis as { __FINEVIBE_DOM_RENDERER__?: boolean }).__FINEVIBE_DOM_RENDERER__ = true;
    try {
      const terminal = { loadAddon: vi.fn() };
      initTerminalRenderer(terminal as any);
      expect(terminal.loadAddon).not.toHaveBeenCalled();
    } finally {
      delete (globalThis as { __FINEVIBE_DOM_RENDERER__?: boolean }).__FINEVIBE_DOM_RENDERER__;
    }
  });

  it('falls back silently when WebGL is unavailable', () => {
    webglState.shouldThrow = true;
    const terminal = makeTerminal();

    expect(() => initTerminalRenderer(terminal as any)).not.toThrow();
    expect(terminal.loadAddon).not.toHaveBeenCalled();

    webglState.shouldThrow = false;
    syncTerminalRenderers();
    expect(terminal.loadAddon).not.toHaveBeenCalled();
  });

  it('skips WebGL entirely when bidi text is enabled', () => {
    mockPreferences.bidiTextEnabled = true;
    const terminal = makeTerminal();

    initTerminalRenderer(terminal as any);

    expect(terminal.loadAddon).not.toHaveBeenCalled();
    expect(webglState.lastInstance).toBeNull();
  });

  it('disposes WebGL when bidi text is turned on, and reloads when turned off', () => {
    const terminal = makeTerminal();
    initTerminalRenderer(terminal as any);
    const first = webglState.lastInstance!;

    mockPreferences.bidiTextEnabled = true;
    syncTerminalRenderers();
    expect(first.dispose).toHaveBeenCalledTimes(1);

    mockPreferences.bidiTextEnabled = false;
    syncTerminalRenderers();
    expect(terminal.loadAddon).toHaveBeenCalledTimes(2);
    expect(webglState.lastInstance).not.toBe(first);
  });

  it('re-syncing an unchanged preference is a no-op', () => {
    const terminal = makeTerminal();
    initTerminalRenderer(terminal as any);

    syncTerminalRenderers();
    syncTerminalRenderers();

    expect(terminal.loadAddon).toHaveBeenCalledTimes(1);
    expect(webglState.lastInstance!.dispose).not.toHaveBeenCalled();
  });

  it('stops tracking a terminal once its pane releases it', () => {
    const terminal = makeTerminal();
    initTerminalRenderer(terminal as any);
    const addon = webglState.lastInstance!;

    releaseTerminalRenderer(terminal as any);
    expect(addon.dispose).toHaveBeenCalledTimes(1);

    // Released terminals are gone from the registry, so a later sweep skips them.
    mockPreferences.bidiTextEnabled = true;
    syncTerminalRenderers();
    expect(addon.dispose).toHaveBeenCalledTimes(1);
    expect(terminal.loadAddon).toHaveBeenCalledTimes(1);
  });
});

describe('WebGL renderer cap', () => {
  const pane = () => {
    const wrap = document.createElement('div');
    const element = wrap.appendChild(document.createElement('div'));
    return { loadAddon: vi.fn(), element, wrap };
  };
  const open = (n: number) => Array.from({ length: n }, () => {
    const p = pane();
    initTerminalRenderer(p as any);
    return { ...p, addon: webglState.lastInstance!, terminal: p as any };
  });

  beforeEach(() => {
    webglState.shouldThrow = false;
    mockPreferences.bidiTextEnabled = false;
    resetRendererRegistry();
  });

  it('takes the renderer of the longest-unshown hidden terminal and gives it back when shown', () => {
    const panes = open(MAX_WEBGL_TERMINALS);
    for (const p of panes) p.wrap.classList.add('hidden');
    showTerminalRenderer(panes[0].terminal);

    const [extra] = open(1);
    expect(extra.loadAddon).toHaveBeenCalledTimes(1);
    expect(panes[0].addon.dispose).not.toHaveBeenCalled();
    expect(panes[1].addon.dispose).toHaveBeenCalledTimes(1);

    // A preference sweep must not hand hidden terminals their renderer back.
    syncTerminalRenderers();
    expect(panes[1].loadAddon).toHaveBeenCalledTimes(1);

    showTerminalRenderer(panes[1].terminal);
    expect(panes[1].loadAddon).toHaveBeenCalledTimes(2);
    expect(panes[2].addon.dispose).toHaveBeenCalledTimes(1);
  });

  it('counts a project shell hidden by inline display as hidden', () => {
    const panes = open(MAX_WEBGL_TERMINALS);
    panes[5].wrap.style.display = 'none';
    open(1);
    expect(panes[5].addon.dispose).toHaveBeenCalledTimes(1);
  });

  it('never takes a renderer from a terminal on screen', () => {
    const panes = open(MAX_WEBGL_TERMINALS + 2);
    for (const p of panes) expect(p.addon.dispose).not.toHaveBeenCalled();
  });

  it('a late context-loss event from a dropped renderer does not disable WebGL', () => {
    const panes = open(MAX_WEBGL_TERMINALS);
    panes[0].wrap.classList.add('hidden');
    open(1);
    panes[0].addon.fireContextLoss();
    showTerminalRenderer(panes[0].terminal);
    expect(panes[0].loadAddon).toHaveBeenCalledTimes(2);
  });
});

describe('collapseArmedTextareaOnContextMenu', () => {
  // xterm parks the selection in its hidden textarea on right-click so a native
  // context-menu Copy can serialize it — the path that corrupts non-Latin text.
  it("collapses the selection xterm armed in its hidden textarea", () => {
    const terminal = new FakeTerminal();
    terminal.open();
    collapseArmedTextareaOnContextMenu(terminal as any);
    terminal.textarea!.value = 'Проверка';

    terminal.fireContextMenu();

    expect(terminal.textarea!.selectionRange).toEqual([0, 0]);
  });

  // xterm's IME CompositionHelper reads textarea.value back in a deferred
  // callback; wiping it would drop a candidate mid-composition.
  it('leaves the textarea contents intact for an in-flight IME composition', () => {
    const terminal = new FakeTerminal();
    terminal.open();
    collapseArmedTextareaOnContextMenu(terminal as any);
    terminal.textarea!.value = '你好';

    terminal.fireContextMenu();

    expect(terminal.textarea!.value).toBe('你好');
  });

  it('is a no-op for a terminal that was never opened', () => {
    expect(() => collapseArmedTextareaOnContextMenu(new FakeTerminal() as any)).not.toThrow();
  });
});

describe('pasteIntoTerminal (native paste event)', () => {
  beforeEach(() => {
    mockPlatform.isMac = false;
    mockPlatform.isWin = true;
  });

  it('turns a pasted screenshot into an injected temp path', async () => {
    const terminal = new FakeTerminal();
    const writeToPty = vi.fn();
    const shot = new File([new Uint8Array([137, 80, 78, 71])], 'image.png', { type: 'image/png' });
    mockSaveImage.mockResolvedValue('/tmp/finevibe-paste/paste-42.png');

    const outcome = await pasteIntoTerminal(terminal as any, writeToPty, fakeDataTransfer([shot]));

    expect(outcome).toBe('files');
    expect(mockSaveImage).toHaveBeenCalledWith(expect.stringMatching(/^data:image\/png;base64,/));
    expect(writeToPty).toHaveBeenCalledWith('/tmp/finevibe-paste/paste-42.png ');
  });

  it('injects the real path of a copied file without re-saving its bytes', async () => {
    const terminal = new FakeTerminal();
    const writeToPty = vi.fn();
    const file = new File([new Uint8Array([1])], 'diagram.png', { type: 'image/png' });
    mockGetDroppedFilePath.mockReturnValue('C:\\repo\\diagram.png');

    await pasteIntoTerminal(terminal as any, writeToPty, fakeDataTransfer([file]));

    expect(mockSaveImage).not.toHaveBeenCalled();
    expect(writeToPty).toHaveBeenCalledWith('"C:\\repo\\diagram.png" ');
  });

  it('wraps an injected attachment path in bracketed paste when the mode is on', async () => {
    const terminal = new FakeTerminal();
    terminal.modes.bracketedPasteMode = true;
    const writeToPty = vi.fn();
    const file = new File([new Uint8Array([1])], 'shot.png', { type: 'image/png' });
    mockSaveImage.mockResolvedValue('/tmp/paste-1.png');

    await pasteIntoTerminal(terminal as any, writeToPty, fakeDataTransfer([file]));

    expect(writeToPty).toHaveBeenCalledWith('\x1b[200~/tmp/paste-1.png \x1b[201~');
  });

  // Text is xterm's own paste path; intercepting it would double-write the PTY.
  it('leaves a text-only paste to xterm', async () => {
    const terminal = new FakeTerminal();
    const writeToPty = vi.fn();

    const outcome = await pasteIntoTerminal(terminal as any, writeToPty, fakeDataTransfer([], 'hello'));

    expect(outcome).toBe('text');
    expect(writeToPty).not.toHaveBeenCalled();
    expect(mockReadForPaste).not.toHaveBeenCalled();
  });

  // A rich-text copy with no plain text has nothing for xterm's text pipeline.
  it('sends the markup source of a markup-only paste event', async () => {
    const terminal = new FakeTerminal();
    const writeToPty = vi.fn();

    const outcome = await pasteIntoTerminal(terminal as any, writeToPty, fakeDataTransfer([], '', '<p>hello</p>'));

    expect(outcome).toBe('text');
    expect(writeToPty).toHaveBeenCalledWith('<p>hello</p>');
  });

  it('refuses a pasted file whose Windows path carries a double quote (P1-20)', async () => {
    const pane = mountPaneForBanner();
    const terminal = new FakeTerminal();
    const writeToPty = vi.fn();
    const file = new File([new Uint8Array([1])], 'x"y & calc.exe', { type: 'image/png' });
    mockGetDroppedFilePath.mockReturnValue('C:\\x"y & calc.exe');

    const outcome = await pasteIntoTerminal(terminal as any, writeToPty, fakeDataTransfer([file]));

    // The spawn path rejects quote-bearing args outright; the paste twin
    // must inject nothing and say why.
    expect(outcome).toBe('files');
    expect(writeToPty).not.toHaveBeenCalled();
    expect(pane.querySelector('.insight-alert-message')?.textContent).toContain('x"y & calc.exe');
  });
});

describe('pasteIntoTerminal (main clipboard read)', () => {
  it('injects a clipboard file list as paths, exactly like a drop', async () => {
    const terminal = new FakeTerminal();
    const writeToPty = vi.fn();
    mockReadForPaste.mockResolvedValue(pastePayload({ files: ['/tmp/report.pdf', '/tmp/data.csv'] }));

    const outcome = await pasteIntoTerminal(terminal as any, writeToPty);

    expect(outcome).toBe('files');
    expect(writeToPty).toHaveBeenCalledWith('/tmp/report.pdf /tmp/data.csv ');
  });

  // Flag-on twin of the test above: with the injection flag set the
  // main-read branch stamps [paste-timing] lines; every other test in this
  // file runs with the flag off and asserts the silent path by passing.
  it('logs paste-timing lines when the clipboard timing flag is on', async () => {
    (globalThis as { __FINEVIBE_CLIPBOARD_TIMING__?: boolean }).__FINEVIBE_CLIPBOARD_TIMING__ = true;
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const terminal = new FakeTerminal();
      const writeToPty = vi.fn();
      mockReadForPaste.mockResolvedValue(pastePayload({ text: 'notes' }));

      const outcome = await pasteIntoTerminal(terminal as any, writeToPty);

      const lines = log.mock.calls.map((call) => String(call[0]));
      expect(outcome).toBe('text');
      expect(writeToPty).toHaveBeenCalledWith('notes');
      expect(lines.some((l) => l.startsWith('[paste-timing] renderer readForPaste +'))).toBe(true);
      expect(lines.some((l) => l.startsWith('[paste-timing] renderer pty:write sent +'))).toBe(true);
      expect(lines).toContain('[paste-timing] counts clipboardRead=1 clipboardWrite=0');
    } finally {
      delete (globalThis as { __FINEVIBE_CLIPBOARD_TIMING__?: boolean }).__FINEVIBE_CLIPBOARD_TIMING__;
      log.mockRestore();
    }
  });

  it('sends markup source when a rich-text copy carries no plain text', async () => {
    const terminal = new FakeTerminal();
    const writeToPty = vi.fn();
    mockReadForPaste.mockResolvedValue(pastePayload({ html: '<b>notes</b>', hasContent: true }));

    const outcome = await pasteIntoTerminal(terminal as any, writeToPty);

    expect(outcome).toBe('text');
    expect(writeToPty).toHaveBeenCalledWith('<b>notes</b>');
  });

  // Word and browser copies ship HTML next to plain text; the CLI wants the text.
  it('prefers plain text over the markup of the same copy', async () => {
    const terminal = new FakeTerminal();
    const writeToPty = vi.fn();
    mockReadForPaste.mockResolvedValue(pastePayload({ text: 'notes', html: '<b>notes</b>' }));

    await pasteIntoTerminal(terminal as any, writeToPty);

    expect(writeToPty).toHaveBeenCalledWith('notes');
  });

  // A file-manager copy leaves the file NAME as plain text (Explorer sets
  // FileName, Finder the display name). The native paste-event path treats the
  // files as the content for the same copy; the main-read path must agree.
  it('prefers a file list over the name echo a file-manager copy leaves as text', async () => {
    const terminal = new FakeTerminal();
    const writeToPty = vi.fn();
    mockReadForPaste.mockResolvedValue(pastePayload({ text: 'report.pdf', files: ['/tmp/report.pdf'] }));

    const outcome = await pasteIntoTerminal(terminal as any, writeToPty);

    expect(outcome).toBe('files');
    expect(writeToPty).toHaveBeenCalledWith('/tmp/report.pdf ');
  });

  it('appends a materialised image to the file list it injects', async () => {
    const terminal = new FakeTerminal();
    const writeToPty = vi.fn();
    mockReadForPaste.mockResolvedValue(pastePayload({ files: ['/tmp/note.md'], imagePath: '/tmp/finevibe-paste/paste-9.png' }));

    const outcome = await pasteIntoTerminal(terminal as any, writeToPty);

    expect(outcome).toBe('files');
    expect(writeToPty).toHaveBeenCalledWith('/tmp/note.md /tmp/finevibe-paste/paste-9.png ');
  });

  it('forwards a literal Ctrl+V for a flavor neither side translates', async () => {
    const terminal = new FakeTerminal();
    const writeToPty = vi.fn();
    mockReadForPaste.mockResolvedValue(pastePayload({ hasContent: true }));

    const outcome = await pasteIntoTerminal(terminal as any, writeToPty);

    expect(outcome).toBe('passthrough');
    expect(writeToPty).toHaveBeenCalledWith('\x16');
  });

  it('sends nothing for an empty clipboard', async () => {
    const terminal = new FakeTerminal();
    const writeToPty = vi.fn();

    const outcome = await pasteIntoTerminal(terminal as any, writeToPty);

    expect(outcome).toBe('empty');
    expect(writeToPty).not.toHaveBeenCalled();
  });

  it('refuses the quoted paths of a clipboard file list and keeps the rest (P1-20)', async () => {
    mockPlatform.isWin = true;
    const pane = mountPaneForBanner();
    const terminal = new FakeTerminal();
    const writeToPty = vi.fn();
    mockReadForPaste.mockResolvedValue(pastePayload({
      files: ['C:\\x"y & calc.exe', 'C:\\ok.md'],
      hasContent: true,
    }));

    const outcome = await pasteIntoTerminal(terminal as any, writeToPty);

    expect(outcome).toBe('files');
    expect(writeToPty).toHaveBeenCalledWith('"C:\\ok.md" ');
    expect(pane.querySelector('.insight-alert-message')?.textContent).toContain('x"y & calc.exe');
    mockPlatform.isWin = false;
  });
});

  // P4: the 8 Mi character cap is a real content cut, so the pane says so —
  // the way every other paste-path refusal is surfaced.
  it('surfaces a truncation notice for a capped clipboard text (P4)', async () => {
    const pane = mountPaneForBanner();
    const terminal = new FakeTerminal();
    const writeToPty = vi.fn();
    mockReadForPaste.mockResolvedValue(pastePayload({ text: 'x'.repeat(16), hasContent: true, textTruncated: true }));

    const outcome = await pasteIntoTerminal(terminal as any, writeToPty);

    expect(outcome).toBe('text');
    expect(writeToPty).toHaveBeenCalledWith('x'.repeat(16));
    expect(pane.querySelector('.insight-alert-message')?.textContent).toContain('8 Mi');
  });


describe('attachImagePasteHandler', () => {
  it('claims a paste carrying files before xterm consumes the keystroke', () => {
    const terminal = new FakeTerminal();
    const element = new FakeElement();
    const writeToPty = vi.fn();
    const preventDefault = vi.fn();
    attachImagePasteHandler(terminal as any, element as any, writeToPty);
    const shot = new File([new Uint8Array([1])], 'shot.png', { type: 'image/png' });
    mockSaveImage.mockResolvedValue('/tmp/paste-7.png');

    element.fire('paste', { clipboardData: fakeDataTransfer([shot]), preventDefault });

    expect(preventDefault).toHaveBeenCalled();
    return vi.waitFor(() => expect(writeToPty).toHaveBeenCalledWith('/tmp/paste-7.png '));
  });

  it('ignores a text-only paste so xterm pastes it', () => {
    const terminal = new FakeTerminal();
    const element = new FakeElement();
    const writeToPty = vi.fn();
    const preventDefault = vi.fn();
    attachImagePasteHandler(terminal as any, element as any, writeToPty);

    element.fire('paste', { clipboardData: fakeDataTransfer([], 'text'), preventDefault });

    expect(preventDefault).not.toHaveBeenCalled();
    expect(writeToPty).not.toHaveBeenCalled();
  });

  it('claims a markup-only paste so the CLI receives the markup', () => {
    const terminal = new FakeTerminal();
    const element = new FakeElement();
    const writeToPty = vi.fn();
    const preventDefault = vi.fn();
    attachImagePasteHandler(terminal as any, element as any, writeToPty);

    element.fire('paste', { clipboardData: fakeDataTransfer([], '', '<em>hi</em>'), preventDefault });

    expect(preventDefault).toHaveBeenCalled();
    return vi.waitFor(() => expect(writeToPty).toHaveBeenCalledWith('<em>hi</em>'));
  });
});

// P1: one paste path on all three platforms. The Windows Ctrl+V keystroke
// now lands here through Chromium's native paste event, exactly like macOS
// ⌘V and Linux Ctrl+Shift+V: text is xterm's, files are the event's, and
// main's clipboard read runs only for the shapes the event provably cannot
// serve (Windows CF_HDROP-only, macOS NSFilenames-only, Linux file-manager
// copies; docs/ui-conventions.md paste contract).
describe('attachImagePasteHandler (P1 one native paste path per platform)', () => {
  function mountPastePane() {
    const terminal = new FakeTerminal();
    const element = new FakeElement();
    const writeToPty = vi.fn();
    attachImagePasteHandler(terminal as any, element as any, writeToPty);
    return { element, writeToPty };
  }

  it('a plain-text paste issues zero clipboard IPCs and stays un-prevented for xterm', () => {
    const { element, writeToPty } = mountPastePane();
    const preventDefault = vi.fn();

    element.fire('paste', { clipboardData: fakeDataTransfer([], 'hello'), preventDefault });

    expect(preventDefault).not.toHaveBeenCalled();
    expect(writeToPty).not.toHaveBeenCalled();
    expect(mockReadForPaste).not.toHaveBeenCalled();
  });

  it('falls back to the main read when the event carries no usable payload (file-manager copies)', async () => {
    const { element, writeToPty } = mountPastePane();
    // A Nautilus copy: Chromium forwards no File objects, and the plain text
    // is the name echo. Main's `text/uri-list` read is the documented route.
    mockReadForPaste.mockResolvedValue(pastePayload({ text: 'report.pdf', files: ['/tmp/report.pdf'], hasContent: true }));

    element.fire('paste', { clipboardData: fakeDataTransfer(), preventDefault: vi.fn() });

    await vi.waitFor(() => expect(writeToPty).toHaveBeenCalledWith('/tmp/report.pdf '));
    expect(mockReadForPaste).toHaveBeenCalledTimes(1);
  });

  it('forwards Ctrl+V when the event proves content main cannot read (Wayland portals)', async () => {
    const { element, writeToPty } = mountPastePane();
    // Portal permissions can empty the readable format set: the empty main
    // read must degrade to the CLI's own paste, never to a silent no-op.
    mockReadForPaste.mockResolvedValue(pastePayload());

    element.fire('paste', { clipboardData: fakeDataTransfer(), preventDefault: vi.fn() });

    await vi.waitFor(() => expect(writeToPty).toHaveBeenCalledWith('\x16'));
  });
});

describe('attachFileDropHandler', () => {
  const droppedFile = () => new File([new Uint8Array([2])], 'photo.jpg', { type: 'image/jpeg' });

  beforeEach(() => {
    // The stubbed dropped paths below are Windows-shaped; match the shell.
    mockPlatform.isMac = false;
    mockPlatform.isWin = true;
  });

  it('types a dropped file path into a live terminal', () => {
    const terminal = new FakeTerminal();
    const element = new FakeElement();
    const writeToPty = vi.fn();
    mockGetDroppedFilePath.mockReturnValue('C:\\repo\\photo.jpg');
    attachFileDropHandler(terminal as any, element as any, writeToPty, () => true);

    element.fire('drop', { dataTransfer: fakeDataTransfer([droppedFile()]), preventDefault: vi.fn() });

    expect(writeToPty).toHaveBeenCalledWith('"C:\\repo\\photo.jpg" ');
    expect(terminal.focus).toHaveBeenCalled();
  });

  it('quotes a dropped path with spaces into a single token', () => {
    const terminal = new FakeTerminal();
    const element = new FakeElement();
    const writeToPty = vi.fn();
    mockGetDroppedFilePath.mockReturnValue('C:\\My Docs\\photo.jpg');
    attachFileDropHandler(terminal as any, element as any, writeToPty, () => true);

    element.fire('drop', { dataTransfer: fakeDataTransfer([droppedFile()]), preventDefault: vi.fn() });

    expect(writeToPty).toHaveBeenCalledWith('"C:\\My Docs\\photo.jpg" ');
  });

  it('leaves a plain POSIX path unquoted', () => {
    mockPlatform.isWin = false;
    const terminal = new FakeTerminal();
    const element = new FakeElement();
    const writeToPty = vi.fn();
    mockGetDroppedFilePath.mockReturnValue('/home/u/photo.jpg');
    attachFileDropHandler(terminal as any, element as any, writeToPty, () => true);

    element.fire('drop', { dataTransfer: fakeDataTransfer([droppedFile()]), preventDefault: vi.fn() });

    expect(writeToPty).toHaveBeenCalledWith('/home/u/photo.jpg ');
  });

  it('ignores a drop on a terminal whose PTY is gone', () => {
    const terminal = new FakeTerminal();
    const element = new FakeElement();
    const writeToPty = vi.fn();
    mockGetDroppedFilePath.mockReturnValue('C:\\repo\\photo.jpg');
    attachFileDropHandler(terminal as any, element as any, writeToPty, () => false);

    element.fire('drop', { dataTransfer: fakeDataTransfer([droppedFile()]), preventDefault: vi.fn() });

    expect(writeToPty).not.toHaveBeenCalled();
  });

  it('ignores a drag carrying no files so the drop is left to Chromium', () => {
    const terminal = new FakeTerminal();
    const element = new FakeElement();
    const preventDefault = vi.fn();
    attachFileDropHandler(terminal as any, element as any, vi.fn(), () => true);

    element.fire('dragover', { dataTransfer: fakeDataTransfer([], 'some text'), preventDefault });

    expect(preventDefault).not.toHaveBeenCalled();
  });

  // OPEN-128: a drop with no extractable path must still suppress Chromium's
  // default (navigate-to-file), or dropping stray text opens it as a URL/file.
  it('prevents the browser default on a drop that carries no path', () => {
    const terminal = new FakeTerminal();
    const element = new FakeElement();
    const writeToPty = vi.fn();
    mockGetDroppedFilePath.mockReturnValue('');
    attachFileDropHandler(terminal as any, element as any, writeToPty, () => true);
    const preventDefault = vi.fn();

    element.fire('drop', { dataTransfer: fakeDataTransfer([], 'some text'), preventDefault });

    expect(preventDefault).toHaveBeenCalled();
    expect(writeToPty).not.toHaveBeenCalled();
  });

  it('refuses a dropped Windows path carrying a double quote, surfacing the rejection (P1-20)', () => {
    const pane = mountPaneForBanner();
    const terminal = new FakeTerminal();
    const element = new FakeElement();
    const writeToPty = vi.fn();
    mockGetDroppedFilePath.mockReturnValue('C:\\x"y & calc.exe');
    attachFileDropHandler(terminal as any, element as any, writeToPty, () => true);

    element.fire('drop', { dataTransfer: fakeDataTransfer([droppedFile()]), preventDefault: vi.fn() });

    // cmd.exe toggles quoting on every `"`: nothing reaches the prompt, and
    // the pane shows the refusal the spawn path makes.
    expect(writeToPty).not.toHaveBeenCalled();
    expect(terminal.focus).not.toHaveBeenCalled();
    expect(pane.querySelector('.insight-alert-message')?.textContent).toContain('x"y & calc.exe');
  });

  it('types the accepted paths of a mixed drop and flags the refused one', () => {
    const pane = mountPaneForBanner();
    const terminal = new FakeTerminal();
    const element = new FakeElement();
    const writeToPty = vi.fn();
    mockGetDroppedFilePath
      .mockReturnValueOnce('C:\\x"y & calc.exe')
      .mockReturnValueOnce('C:\\repo\\photo.jpg');
    const file = () => new File([new Uint8Array([2])], 'photo.jpg', { type: 'image/jpeg' });
    attachFileDropHandler(terminal as any, element as any, writeToPty, () => true);

    element.fire('drop', { dataTransfer: fakeDataTransfer([file(), file()]), preventDefault: vi.fn() });

    expect(writeToPty).toHaveBeenCalledWith('"C:\\repo\\photo.jpg" ');
    expect(pane.querySelector('.insight-alert-message')?.textContent).toContain('x"y & calc.exe');
  });
});

describe('quoteShellPath', () => {
  afterEach(() => {
    mockPlatform.isWin = false;
  });

  it('leaves shell-safe paths untouched', () => {
    expect(quoteShellPath('photo.jpg')).toBe('photo.jpg');
    expect(quoteShellPath('/home/u/a-b_c.2.txt')).toBe('/home/u/a-b_c.2.txt');
  });

  it('quotes an empty path so it survives as one token', () => {
    expect(quoteShellPath('')).toBe("''");
  });

  it('POSIX: single-quotes spaces and escapes embedded single quotes', () => {
    mockPlatform.isWin = false;
    expect(quoteShellPath('My File.pdf')).toBe("'My File.pdf'");
    expect(quoteShellPath("it's.txt")).toBe("'it'\\''s.txt'");
    expect(quoteShellPath('a$b.txt')).toBe("'a$b.txt'");
    expect(quoteShellPath('a`b.txt')).toBe("'a`b.txt'");
    // Single quotes carry a literal double quote safely — the POSIX branch
    // is sound and keeps quoting what the Windows branch refuses.
    expect(quoteShellPath('a"b.txt')).toBe("'a\"b.txt'");
  });

  it('Windows: double-quotes spaces and doubles a trailing backslash', () => {
    mockPlatform.isWin = true;
    expect(quoteShellPath('C:\\My Docs\\a.txt')).toBe('"C:\\My Docs\\a.txt"');
    // A trailing backslash must not swallow the closing quote.
    expect(quoteShellPath('C:\\My Dir\\')).toBe('"C:\\My Dir\\\\"');
  });

  it('Windows: refuses a path containing a double quote (P1-20)', () => {
    // The spawn path rejects quote-bearing args outright (pty-manager's
    // quoteArgForCmdExe): cmd.exe toggles quoting on every `"` and honours
    // no escape, so the old `\"` form CLOSED the quoted region and left
    // `y & calc.exe` live on the command line. The quoter refuses the shape
    // the spawn path refuses; null tells the caller to reject, not inject.
    mockPlatform.isWin = true;
    expect(quoteShellPath('C:\\a"b.txt')).toBeNull();
    expect(quoteShellPath('x"y & calc.exe')).toBeNull();
  });
});
describe('throttleScrollbarReveal', () => {
  it('reveals once per window however many lines scroll, then again', () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
    const scrollable = { shown: 0, _reveal() { this.shown++; } };
    throttleScrollbarReveal({ _core: { _viewport: { _scrollableElement: scrollable } } } as any);
    for (let i = 0; i < 50; i++) scrollable._reveal();
    expect(scrollable.shown).toBe(1);
    now.mockReturnValue(1000 + SCROLLBAR_REVEAL_MS);
    scrollable._reveal();
    expect(scrollable.shown).toBe(2);
    now.mockRestore();
  });

  it('leaves a terminal without the internal alone', () => {
    expect(() => throttleScrollbarReveal({} as any)).not.toThrow();
  });

  it('xterm still has the internal it hooks', () => {
    const src = readFileSync('node_modules/@xterm/xterm/lib/xterm.mjs', 'utf8');
    for (const name of ['_viewport', '_scrollableElement', '_reveal()']) expect(src).toContain(name);
  });
});

describe('attachMouseForwardingGate', () => {
  function makeFakeTerminal() {
    const forwarded: unknown[] = [];
    // The public Terminal.hasSelection() the button-2 clause reads; mutable so a
    // test pins both answers without mounting a buffer.
    const selection = { has: false };
    const terminal = {
      hasSelection: () => selection.has,
      _core: {
        coreMouseService: {
          triggerMouseEvent(event: { button: number; action: number; alt: boolean }) {
            forwarded.push(event);
            return true;
          },
        },
        _selectionService: {
          // The real one is mac/options dependent; a shiftKey check is enough
          // to prove the wrapper delegates rather than always forcing. The
          // this-guard pins the .call() this-preservation contract: calling
          // the original detached throws and fails the suite.
          __originalMarker: true,
          shouldForceSelection(this: { __originalMarker?: boolean }, e: MouseEvent) {
            if (!('__originalMarker' in this)) throw new Error('wrapper lost this');
            return e.shiftKey;
          },
        },
      },
    };
    return { terminal: terminal as any, forwarded, selection };
  }

  it('swallows plain left DOWN/UP/MOVE without reaching the original', () => {
    const { terminal, forwarded } = makeFakeTerminal();
    attachMouseForwardingGate(terminal);
    const trigger = terminal._core.coreMouseService.triggerMouseEvent;
    // xterm action codes: DOWN 1, UP 0, MOVE 32.
    for (const action of [1, 0, 32]) {
      expect(trigger({ button: 0, action, alt: false })).toBe(false);
    }
    expect(forwarded).toHaveLength(0);
  });

  it('forwards wheel, right, middle, alt-left and hover to the original', () => {
    const { terminal, forwarded } = makeFakeTerminal();
    attachMouseForwardingGate(terminal);
    const trigger = terminal._core.coreMouseService.triggerMouseEvent;
    expect(trigger({ button: 4, action: 1, alt: false })).toBe(true); // wheel
    expect(trigger({ button: 2, action: 1, alt: false })).toBe(true); // right
    expect(trigger({ button: 1, action: 1, alt: false })).toBe(true); // middle
    expect(trigger({ button: 0, action: 1, alt: true })).toBe(true);  // alt+left
    expect(trigger({ button: 3, action: 32, alt: false })).toBe(true); // hover
    expect(forwarded).toHaveLength(5);
  });

  it('forces the native selection only for a plain left press', () => {
    const { terminal } = makeFakeTerminal();
    attachMouseForwardingGate(terminal);
    const force = terminal._core._selectionService.shouldForceSelection;
    expect(force(new MouseEvent('mousedown', { button: 0 }))).toBe(true);
    // Alt+left stays the app escape hatch: the original (shift-only) answer stands.
    expect(force(new MouseEvent('mousedown', { button: 0, altKey: true }))).toBe(false);
    expect(force(new MouseEvent('mousedown', { button: 0, altKey: true, shiftKey: true }))).toBe(true);
    expect(force(new MouseEvent('mousedown', { button: 2 }))).toBe(false);
  });

  it('row 69 TUI mouse mode: plain-left forwards to the app, Shift+drag selects', () => {
    const prefs = mockPreferences as { tuiMouseMode?: boolean };
    const prev = prefs.tuiMouseMode;
    prefs.tuiMouseMode = true;
    try {
      const { terminal, forwarded } = makeFakeTerminal();
      attachMouseForwardingGate(terminal);
      const force = terminal._core._selectionService.shouldForceSelection;
      // Plain left is NO LONGER claimed — it reaches the mouse-tracking TUI.
      expect(force(new MouseEvent('mousedown', { button: 0 }))).toBe(false);
      // Shift+drag is the selection chord; Alt+left keeps app semantics on
      // non-mac (the mac Option+drag clause is isMac-gated; jsdom is non-mac).
      expect(force(new MouseEvent('mousedown', { button: 0, shiftKey: true }))).toBe(true);
      expect(force(new MouseEvent('mousedown', { button: 0, altKey: true }))).toBe(false);
      const trigger = terminal._core.coreMouseService.triggerMouseEvent;
      expect(trigger({ button: 0, action: 1, alt: false })).toBe(true); // plain DOWN → app
      expect(trigger({ button: 0, action: 1, alt: false, shift: true })).toBe(false); // selection press swallowed
      expect(forwarded).toHaveLength(1);
    } finally {
      prefs.tuiMouseMode = prev;
    }
  });

  it('claims the right-click copy while a selection is live', () => {
    const { terminal, selection } = makeFakeTerminal();
    attachMouseForwardingGate(terminal);
    const force = terminal._core._selectionService.shouldForceSelection;
    // A finished drag must survive the right-click that copies it: the press is
    // claimed, so xterm never forwards it and the selection stays readable.
    selection.has = true;
    expect(force(new MouseEvent('mousedown', { button: 2 }))).toBe(true);
  });

  it('forwards the right-click to the TUI when nothing is selected', () => {
    const { terminal } = makeFakeTerminal();
    attachMouseForwardingGate(terminal);
    const force = terminal._core._selectionService.shouldForceSelection;
    // No selection: the original (shift-only) answer stands, so vim/pi right-click
    // behavior is exactly as before this clause.
    expect(force(new MouseEvent('mousedown', { button: 2 }))).toBe(false);
    expect(force(new MouseEvent('mousedown', { button: 2, shiftKey: true }))).toBe(true);
  });

  it('is idempotent: a second attach adds no second swallow layer', () => {
    const { terminal, forwarded } = makeFakeTerminal();
    attachMouseForwardingGate(terminal);
    const trigger = terminal._core.coreMouseService.triggerMouseEvent;
    const force = terminal._core._selectionService.shouldForceSelection;
    attachMouseForwardingGate(terminal);
    expect(terminal._core.coreMouseService.triggerMouseEvent).toBe(trigger);
    expect(terminal._core._selectionService.shouldForceSelection).toBe(force);
    expect(trigger({ button: 0, action: 1, alt: false })).toBe(false);
    expect(forwarded).toHaveLength(0);
  });

  it('is a no-op on a terminal without _core (jsdom fakes)', () => {
    expect(() => attachMouseForwardingGate({} as any)).not.toThrow();
  });

  // Rows 60/69 upgrade belt: every fake above hand-builds the seam names, so an
  // @xterm/xterm 6 -> 7 rename of _selectionService/coreMouseService keeps them
  // green while the real helper silently no-ops on its missing-seam guard. A real
  // mounted Terminal pins both the seam names and the behavior delta on the object
  // production actually patches.
  it('patches the real xterm seams after open()', () => {
    // The file-level beforeEach stubs `window` to the bridge-only shape the fakes
    // read; a real Terminal needs the jsdom window (it takes `document` off it).
    const view = document.defaultView as any;
    vi.stubGlobal('window', view);
    // jsdom ships no matchMedia; xterm's CoreBrowserService reads it off the
    // parent window for the DPR.
    view.matchMedia = () => ({
      matches: false, addListener: () => {}, removeListener: () => {},
      addEventListener: () => {}, removeEventListener: () => {},
    });
    const terminal = new Terminal();
    try {
      // _selectionService is constructed inside open() — attaching earlier is the
      // documented no-op, which is why every call site attaches after open().
      expect((terminal as any)._core?._selectionService).toBeUndefined();
      attachMouseForwardingGate(terminal);

      terminal.open(document.createElement('div'));
      const core = (terminal as any)._core;
      const mouse = core.coreMouseService;
      // With no protocol active the original forwards nothing, so there would be
      // no delta to pin: ANY is what a mouse-grabbing TUI (fzf --mouse, lazygit,
      // btop, vim mouse=) puts the service into.
      mouse.activeProtocol = 'ANY';

      // Original contract: mac → altKey && macOptionClickForcesSelection, else →
      // shiftKey. Both falsy for a plain press, so the drag goes to the TUI.
      const plainLeft = new MouseEvent('mousedown', { button: 0 });
      expect(core._selectionService.shouldForceSelection(plainLeft)).toBe(false);
      expect(mouse.triggerMouseEvent({ button: 0, action: 1, alt: false, col: 0, row: 0 })).toBe(true);

      attachMouseForwardingGate(terminal);

      expect(core._selectionService.shouldForceSelection(plainLeft)).toBe(true);
      expect(mouse.triggerMouseEvent({ button: 0, action: 1, alt: false, col: 0, row: 0 })).toBe(false);
      // Wheel stays forwarded; Alt+left stays the app escape hatch (the wrapper
      // delegates, and the original says no for a shift-less press on either OS).
      expect(mouse.triggerMouseEvent({ button: 4, action: 1, alt: false, col: 0, row: 0 })).toBe(true);
      expect(core._selectionService.shouldForceSelection(new MouseEvent('mousedown', { button: 0, altKey: true }))).toBe(false);
      expect(mouse.__finevibeMouseGate).toBe(true);
    } finally {
      terminal.dispose();
      delete view.matchMedia;
      vi.unstubAllGlobals();
    }
  });
});

// Row 121: the shared resize cadence for the STORM paths (window resize, panel
// drag). Leading edge keeps the first resize of a gesture instant; the burst
// collapses into ONE trailing run at the settled geometry, so a TUI gets a
// SIGWINCH every ~300 ms instead of every animation frame (the mid-write
// resize is what paints the spaced-out-glyph + blank-band garble).
describe('createResizeCoalescer() (row 121)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('runs the first resize immediately, with nothing left pending', () => {
    const run = vi.fn();
    const coalescer = createResizeCoalescer(run);

    coalescer.schedule();

    expect(run).toHaveBeenCalledTimes(1);
  });

  it('coalesces a burst into the leading run plus ONE trailing run at the final geometry', () => {
    const sizes: string[] = [];
    let size = '120x30';
    const coalescer = createResizeCoalescer(() => sizes.push(size));

    // A window drag: 30 geometries inside the window, as the frames arrive.
    coalescer.schedule();
    for (let i = 1; i <= 29; i++) {
      size = `120x${30 - i}`;
      coalescer.schedule();
    }
    expect(sizes).toEqual(['120x30']);

    vi.advanceTimersByTime(RESIZE_COALESCE_MS);
    expect(sizes).toEqual(['120x30', '120x1']);
  });

  it('re-arms once a burst settles, so the next gesture leads immediately again', () => {
    const run = vi.fn();
    const coalescer = createResizeCoalescer(run);

    coalescer.schedule();
    vi.advanceTimersByTime(RESIZE_COALESCE_MS);
    expect(run).toHaveBeenCalledTimes(2);

    // A tab switch right after a window resize must not wait 300 ms.
    coalescer.schedule();
    expect(run).toHaveBeenCalledTimes(3);
  });

  it('flush() runs the settled fit once and drops the pending trailing run', () => {
    const run = vi.fn();
    const coalescer = createResizeCoalescer(run);

    coalescer.schedule(); // leading
    coalescer.schedule(); // mid-drag, coalesced
    coalescer.flush(); // pointerup

    vi.advanceTimersByTime(RESIZE_COALESCE_MS);
    expect(run).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

});


// The registry maps each live Terminal to its WebglAddon; a dispose without a
// release leaks the addon and its GPU context for the whole app lifetime, and
// no runtime test can see it (the map is module state, the leak is silent).
describe('renderer registry release order', () => {
  it.each(['./project-terminal.ts', './remote-terminal-pane.ts', './terminal-pane.ts'])(
    'releases every terminal before disposing it in %s', (file) => {
      const src = readFileSync(new URL(file, import.meta.url), 'utf8');
      let prevDispose = -1;
      let seen = 0;
      for (const m of src.matchAll(/instance\.terminal\.dispose\(\)/g)) {
        const release = src.lastIndexOf('releaseTerminalRenderer(', m.index);
        expect(release, `dispose at offset ${m.index} has no releaseTerminalRenderer before it`).toBeGreaterThan(prevDispose);
        prevDispose = m.index;
        seen++;
      }
      expect(seen).toBeGreaterThan(0);
    },
  );
});
describe('cleanXtermPaste', () => {
  it('removes paste codes inside a paste xterm wrapped, and touches nothing else', async () => {
    const { cleanXtermPaste } = await import('./terminal-utils.js');
    expect(cleanXtermPaste('\x1b[200~a\x1b[201~b\x1b[201~')).toBe('\x1b[200~ab\x1b[201~');
    for (const data of ['a', '\x1b[A', '\x1b[200~plain\x1b[201~', '\x1b[201~']) expect(cleanXtermPaste(data)).toBe(data);
  });
});
