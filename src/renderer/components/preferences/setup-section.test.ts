import { beforeEach, describe, expect, it, vi } from 'vitest';

// The Setup section checks the local machine: every provider binary is probed
// through the un-routed checkBinary channel, and the local-only validations
// (settings.validate) run. The multi-host scope select this file used to pin
// is gone with the feature.


type ListenerMap = Record<string, Array<(...args: unknown[]) => void>>;

function makeElement(tagName = 'div'): Record<string, any> {
  const children: Record<string, any>[] = [];
  const listeners: ListenerMap = {};
  const element: Record<string, any> = {
    tagName,
    children,
    style: {},
    className: '',
    textContent: '',
    innerHTML: '',
    appendChild(child: Record<string, any>) { children.push(child); return child; },
    addEventListener(event: string, cb: (...args: unknown[]) => void) { (listeners[event] ??= []).push(cb); },
    dispatchEvent(event: { type: string }) { for (const cb of listeners[event.type] ?? []) cb(event); },
  };
  return element;
}

function collect(root: Record<string, any>, cls: string): Record<string, any>[] {
  const out: Record<string, any>[] = [];
  for (const c of root.children ?? []) {
    const tokens = String(c.className ?? '').split(/\s+/);
    if (tokens.includes(cls)) out.push(c);
    out.push(...collect(c, cls));
  }
  return out;
}

const META = [
  { id: 'claude', displayName: 'Claude Code', binaryName: 'claude', capabilities: { profiles: true, costTracking: true, hookStatus: true, contextWindow: true } },
  { id: 'pi', displayName: 'Pi', binaryName: 'pi', capabilities: { profiles: true, costTracking: false, hookStatus: true } },
];

const checkBinary = vi.fn();
const validate = vi.fn();
const reinstall = vi.fn();

const ctx = {
  isActiveSection: () => true,
  rerenderSection: vi.fn(),
  setSetupBadge: vi.fn(),
  getActiveProject: () => null,
};

async function render() {
  const { createSetupSection } = await import('./setup-section.js');
  const container = makeElement('div');
  await createSetupSection(ctx as any).render(container);
  return container;
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  checkBinary.mockResolvedValue(true);
  validate.mockResolvedValue({ statusLine: 'finevibe', hooks: 'complete', hookDetails: {} });

  vi.stubGlobal('document', { createElement: (t: string) => makeElement(t) });
  vi.stubGlobal('window', {
    finevibe: {
      provider: { listProviders: async () => META, checkBinary },
      settings: { validate, reinstall },
    },
  });
});

describe('Setup section', () => {
  it('local run probes every provider binary and runs the local settings validation', async () => {
    const container = await render();
    // checkBinary is called WITHOUT a second arg at all (byte-identical wire)
    expect(checkBinary).toHaveBeenCalledWith('claude');
    expect(checkBinary).toHaveBeenCalledWith('pi');
    expect(validate).toHaveBeenCalled();
    expect(collect(container, 'setup-provider-header').map((n) => n.textContent)).toEqual(['Claude Code', 'Pi']);
  });

  it('renders the section as the first child (no scope row above it)', async () => {
    const container = await render();
    expect(container.children[0].className).toContain('setup-section');
  });

  it('a missing status line offers the local Fix, which reinstalls and re-renders', async () => {
    validate.mockResolvedValue({ statusLine: 'missing', hooks: 'complete', hookDetails: {} });
    const container = await render();
    const rows = collect(container, 'setup-check-row');
    const fixButtons = rows.map((r) => collect(r, 'setup-fix-btn')[0]).filter(Boolean);
    expect(fixButtons.length).toBe(1);
    const [btn] = fixButtons;
    btn.dispatchEvent({ type: 'click' });
    await new Promise((r) => setTimeout(r, 0));
    expect(reinstall).toHaveBeenCalledWith('claude', undefined, undefined);
    expect(ctx.rerenderSection).toHaveBeenCalledWith('setup');
  });
});
