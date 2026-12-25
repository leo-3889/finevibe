import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { BrowserTabInstance } from './types.js';

const mockState = vi.hoisted(() => ({
  activeProject: { id: 'proj-1', sessions: [] },
  preferences: {},
  addPlanSession: vi.fn(() => ({ id: 's-draw' })),
}));
vi.mock('../../state.js', () => ({ appState: mockState }));
vi.mock('../tab-bar/session-menu.js', () => ({ promptNewSession: vi.fn() }));
vi.mock('../terminal-pane.js', () => ({ setPendingPrompt: vi.fn() }));
vi.mock('./popover.js', () => ({ positionPopover: vi.fn() }));
vi.mock('./viewport.js', () => ({
  getViewportContext: (_inst: unknown, include: boolean) =>
    include ? ' [viewport: 1024×768 – Desktop]' : '',
}));

const resolvePlanModePreference = vi.fn<(prefs: unknown, id: string) => boolean>(() => true);
vi.mock('../../state/specialized-sessions.js', () => ({
  resolvePlanProvider: () => 'claude',
  resolvePlanModePreference,
}));

function makeStubInstance(overrides: Partial<Record<string, unknown>> = {}): BrowserTabInstance {
  return {
    drawInstructionInput: { value: 'Fix the button', dispatchEvent: () => {}, focus: () => {} } as unknown as HTMLTextAreaElement,
    urlInput: { value: 'https://example.com' } as HTMLInputElement,
    drawAttachDimsCheckbox: { checked: false } as HTMLInputElement,
    ...overrides,
  } as unknown as BrowserTabInstance;
}

describe('buildDrawPrompt', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('uses newlines on macOS', async () => {
    vi.stubGlobal('navigator', { platform: 'MacIntel' });
    const { buildDrawPrompt } = await import('./draw-mode.js');
    const instance = makeStubInstance();
    const result = buildDrawPrompt(instance, '/tmp/screenshot.png');
    expect(result).toBe(
      'Regarding the page at https://example.com:\n' +
      'See annotated screenshot: /tmp/screenshot.png\n' +
      'Fix the button'
    );
    vi.unstubAllGlobals();
  });

  it('uses pipe separators on Windows to avoid cmd.exe newline truncation', async () => {
    vi.stubGlobal('navigator', { platform: 'Win32' });
    const { buildDrawPrompt } = await import('./draw-mode.js');
    const instance = makeStubInstance();
    const result = buildDrawPrompt(instance, 'C:\\Users\\test\\AppData\\Local\\Temp\\screenshot.png');
    expect(result).not.toContain('\n');
    expect(result).toContain('See annotated screenshot: C:\\Users\\test\\AppData\\Local\\Temp\\screenshot.png');
    expect(result).toContain('Fix the button');
    expect(result).toContain('https://example.com');
    vi.unstubAllGlobals();
  });

  it('includes viewport context when checkbox is checked', async () => {
    vi.stubGlobal('navigator', { platform: 'MacIntel' });
    const { buildDrawPrompt } = await import('./draw-mode.js');
    const instance = makeStubInstance({ drawAttachDimsCheckbox: { checked: true } as HTMLInputElement });
    const result = buildDrawPrompt(instance, '/tmp/shot.png');
    expect(result).toContain('[viewport: 1024×768 – Desktop]');
    vi.unstubAllGlobals();
  });
});

describe('sendDrawToNewSession', () => {
  it('passes the config-derived plan-mode value (not a checkbox) to addPlanSession', async () => {
    vi.stubGlobal('navigator', { platform: 'MacIntel' });
    vi.stubGlobal('window', { finevibe: { browser: { saveScreenshot: async () => '/tmp/shot.png' } } });
    resolvePlanModePreference.mockReturnValueOnce(false);
    const { sendDrawToNewSession } = await import('./draw-mode.js');
    const instance = makeStubInstance({
      sessionId: 's1',
      webview: { capturePage: async () => ({ toDataURL: () => 'data:image/png;base64,x' }) },
      drawErrorEl: { style: {}, textContent: '' },
    });

    await sendDrawToNewSession(instance);

    expect(resolvePlanModePreference).toHaveBeenCalledWith(mockState.preferences, 'claude');
    expect(mockState.addPlanSession).toHaveBeenCalledWith('proj-1', 'Draw: Fix the button', false, undefined, undefined, { activate: true });
    vi.unstubAllGlobals();
  });
});

describe('draw error auto-hide timer (OPEN-64)', () => {
  it('a re-show restarts the timer instead of stacking a second one', async () => {
    vi.useFakeTimers();
    try {
      const { showDrawError } = await import('./draw-mode.js');
      const el = { textContent: '', style: { display: 'none' } };
      const instance = makeStubInstance({ drawErrorEl: el });
      showDrawError(instance, 'first');
      vi.advanceTimersByTime(3000);
      showDrawError(instance, 'second');
      vi.advanceTimersByTime(3000); // the first timer's deadline passes
      expect(el.style.display).toBe('block');
      expect(el.textContent).toBe('second');
      vi.advanceTimersByTime(1001);
      expect(el.style.display).toBe('none');
      expect(instance.drawErrorTimer).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('sendDrawToCustomSession', () => {
  it('opens the session in the project the capture started in', async () => {
    vi.stubGlobal('navigator', { platform: 'MacIntel' });
    vi.stubGlobal('window', { finevibe: { browser: { saveScreenshot: async () => '/tmp/shot.png' } } });
    const { sendDrawToCustomSession } = await import('./draw-mode.js');
    const { promptNewSession } = await import('../tab-bar/session-menu.js');
    const instance = makeStubInstance({
      sessionId: 's1',
      webview: {
        capturePage: async () => {
          mockState.activeProject = { id: 'proj-2', sessions: [] }; // the user switches meanwhile
          return { toDataURL: () => 'data:image/png;base64,x' };
        },
      },
      drawErrorEl: { style: {}, textContent: '' },
    });
    try {
      await sendDrawToCustomSession(instance);
      expect(promptNewSession).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ projectId: 'proj-1' }));
    } finally {
      mockState.activeProject = { id: 'proj-1', sessions: [] };
      vi.unstubAllGlobals();
    }
  });
});
