import { beforeEach, describe, expect, it, vi } from 'vitest';

// The Setup section checks the local machine: every provider binary is probed
// through the un-routed checkBinary channel, and the local-only validations
// (settings.validate) run. The multi-host scope select this file used to pin
// is gone with the feature.


const mockState = vi.hoisted(() => ({
  preferences: { defaultProvider: 'claude' } as Record<string, unknown>,
  setPreference: vi.fn(),
}));
const selects = vi.hoisted(() => new Map<string, { getValue(): string; setValue(v: string): void; destroyed: number }>());

vi.mock('../../state.js', () => ({ appState: mockState }));
vi.mock('../../provider-availability.js', () => ({
  loadProviderAvailability: vi.fn(async () => {}),
  getProviderAvailabilitySnapshot: () => ({
    providers: [{ id: 'claude', displayName: 'Claude Code' }, { id: 'pi', displayName: 'Pi' }],
    availability: new Map(),
  }),
}));
vi.mock('../../state/specialized-sessions.js', () => ({
  isPlanModeSupported: (id: string) => id === 'claude',
  resolvePlanModePreference: () => true,
}));
vi.mock('../custom-select.js', () => ({
  createCustomSelect: (id: string, _options: unknown[], initial: string, onChange?: (v: string) => void) => {
    let value = initial;
    const element = makeElement('div');
    element.className = 'custom-select';
    element.dataset.selectId = id;
    const instance = {
      element,
      getValue: () => value,
      setValue(v: string) { value = v; onChange?.(v); },
      destroyed: 0,
      destroy() { instance.destroyed += 1; },
    };
    selects.set(id, instance);
    return instance;
  },
}));

type ListenerMap = Record<string, Array<(...args: unknown[]) => void>>;

function makeElement(tagName = 'div'): Record<string, any> {
  const children: Record<string, any>[] = [];
  const listeners: ListenerMap = {};
  const element: Record<string, any> = {
    tagName,
    children,
    style: {},
    dataset: {},
    classList: { add() {} },
    querySelector: () => null,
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

let activeProject: { name: string; path: string } | null = null;
// No shipped provider is project-scoped AND cost-tracking; the section must cope.
const PROJECT_META = { id: 'copilot', displayName: 'Copilot', binaryName: 'copilot', capabilities: { profiles: false, costTracking: true, hookStatus: true, hookScope: 'project' } };
let metas: unknown[] = META;

const ctx = {
  isActiveSection: () => true,
  rerenderSection: vi.fn(),
  setSetupBadge: vi.fn(),
  getActiveProject: (): { name: string; path: string } | null => activeProject,
};

async function render() {
  const { createSetupSection } = await import('./setup-section.js');
  const container = makeElement('div');
  const section = createSetupSection(ctx as any);
  await section.render(container as unknown as HTMLElement);
  return { container, section };
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  selects.clear();
  activeProject = null;
  metas = META;
  mockState.preferences = { defaultProvider: 'claude' };
  checkBinary.mockResolvedValue(true);
  validate.mockResolvedValue({ statusLine: 'finevibe', hooks: 'complete', hookDetails: {} });

  vi.stubGlobal('document', { createElement: (t: string) => makeElement(t) });
  vi.stubGlobal('window', {
    finevibe: {
      provider: { listProviders: async () => metas, checkBinary },
      settings: { validate, reinstall },
    },
  });
});

describe('Setup section', () => {
  it('local run probes every provider binary and runs the local settings validation', async () => {
    const { container } = await render();
    // checkBinary is called WITHOUT a second arg at all (byte-identical wire)
    expect(checkBinary).toHaveBeenCalledWith('claude');
    expect(checkBinary).toHaveBeenCalledWith('pi');
    expect(validate).toHaveBeenCalled();
    expect(collect(container, 'setup-provider-header').map((n) => n.textContent)).toEqual(['Claude Code', 'Pi']);
  });

  it('renders the default coding tool block first, then the checks (no scope row)', async () => {
    const { container } = await render();
    expect(container.children.map((c: Record<string, any>) => c.className)).toEqual(['setup-default-tool', 'setup-section']);
    const select = collect(container, 'custom-select')[0];
    expect(select.dataset.selectId).toBe('pref-default-provider');
    expect(selects.get('pref-default-provider')!.getValue()).toBe('claude');
  });

  it('falls back to Claude Code when no default coding tool is stored', async () => {
    mockState.preferences = {};
    await render();
    expect(selects.get('pref-default-provider')!.getValue()).toBe('claude');
  });

  it('save() persists the selected default coding tool, and only when it changed', async () => {
    const { section } = await render();
    section.save!();
    expect(mockState.setPreference).not.toHaveBeenCalled();
    selects.get('pref-default-provider')!.setValue('pi');
    section.save!();
    expect(mockState.setPreference).toHaveBeenCalledWith('defaultProvider', 'pi');
  });

  it('an unsaved pick survives the re-render after a Fix; destroy() tears the select down', async () => {
    const { section } = await render();
    selects.get('pref-default-provider')!.setValue('pi');
    const first = selects.get('pref-default-provider')!;
    await section.render(makeElement('div') as unknown as HTMLElement);
    expect(first.destroyed).toBe(1);
    expect(selects.get('pref-default-provider')!.getValue()).toBe('pi');
    section.destroy!();
    expect(selects.get('pref-default-provider')!.destroyed).toBe(1);
  });

  it('a missing status line offers the local Fix, which reinstalls and re-renders', async () => {
    validate.mockResolvedValue({ statusLine: 'missing', hooks: 'complete', hookDetails: {} });
    const { container } = await render();
    const rows = collect(container, 'setup-check-row');
    const fixButtons = rows.map((r) => collect(r, 'setup-fix-btn')[0]).filter(Boolean);
    expect(fixButtons.length).toBe(1);
    const [btn] = fixButtons;
    btn.dispatchEvent({ type: 'click' });
    await new Promise((r) => setTimeout(r, 0));
    expect(reinstall).toHaveBeenCalledWith('claude', undefined, undefined);
    expect(ctx.rerenderSection).toHaveBeenCalledWith('setup');
  });

  it('OPEN-212: with no project open, a project-scoped provider shows neutral rows, not a green verdict', async () => {
    metas = [PROJECT_META];
    const { container } = await render();
    expect(validate).not.toHaveBeenCalled();
    const statuses = collect(container, 'setup-check-status').map((n) => [n.className, n.textContent]);
    expect(statuses).toEqual([
      ['setup-check-status ok', 'Installed'],
      ['setup-check-status kept', 'Per-project'],
      ['setup-check-status kept', 'Per-project'],
    ]);
    expect(collect(container, 'setup-fix-btn')).toHaveLength(0);
  });

  it('OPEN-213: every Fix of a project-scoped provider targets the open project', async () => {
    metas = [PROJECT_META];
    activeProject = { name: 'Demo', path: '/demo' };
    validate.mockResolvedValue({ statusLine: 'missing', hooks: 'missing', hookDetails: {} });
    const { container } = await render();
    expect(validate).toHaveBeenCalledWith('copilot', '/demo');
    const buttons = collect(container, 'setup-fix-btn');
    expect(buttons).toHaveLength(3); // status line, hooks, Fix All
    for (const btn of buttons) btn.dispatchEvent({ type: 'click' });
    await new Promise((r) => setTimeout(r, 0));
    expect(reinstall.mock.calls).toEqual(Array(3).fill(['copilot', undefined, '/demo']));
  });

  it('OPEN-246: a kept status line with broken hooks offers the hooks Fix only, no Fix All', async () => {
    metas = [META[0]];
    validate.mockResolvedValue({ statusLine: 'foreign', userKeptStatusLine: true, hooks: 'partial', hookDetails: {} });
    const { container } = await render();
    expect(collect(container, 'setup-check-status').map((n) => n.textContent))
      .toEqual(['Installed', 'Kept your choice', 'Some hooks missing']);
    expect(collect(container, 'setup-fix-btn')).toHaveLength(1);
    expect(collect(container, 'setup-fix-all-row')).toHaveLength(0);
  });
});
