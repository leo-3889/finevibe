// @vitest-environment jsdom
// OPEN-6-B: the appearance section's save path had no test file at all. Every
// appearance preference is written by ONE `appState.setPreferences(patch)` call
// (C3RP-11) and `bidiTextEnabled` is a key in that patch, so the pin that
// matters is what the patch contains — an accidental extra key here persists a
// value the user never touched, and an accidental split re-themes every terminal
// once per key. Also pinned: the form refs survive a failing write, so a retry
// sends the same patch.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PreferencesContext, SectionController } from './section.js';

type Action = NonNullable<SectionController['save']>; // also fits destroy()

type FakeSelect = {
  id: string;
  options: Array<{ value: string; label: string }>;
  value: string | undefined;
  element: HTMLElement;
  getValue: () => string | undefined;
  setValue: (next: string) => void;
  destroy: ReturnType<typeof vi.fn>;
};

// Bound directly to the hoisted vi.fn (a property of a hoisted const is
// initialized by the time a hoisted vi.mock factory runs, but the property
// reference goes stale across a module-cache reset).
const createCustomSelect = vi.fn();
vi.mock('../custom-select.js', () => ({ createCustomSelect }));

const selectState = new Map<string, FakeSelect>();
const appState = {
  preferences: { bidiTextEnabled: false, showUsageLimits: true, boardCardMetrics: true } as Record<string, unknown>,
  sidebarView: vi.fn((_key: string) => false),
  on: vi.fn(() => () => undefined),
  setPreference: vi.fn(),
  setPreferences: vi.fn(),
};
vi.mock('../../state.js', () => ({ appState }));

const applyZoom = vi.fn();
const getZoomFactor = vi.fn(() => 1);
vi.mock('../../zoom.js', () => ({
  applyZoom,
  getZoomFactor,
  ZOOM_STEPS: [0.75, 0.9, 1.0, 1.1, 1.25, 1.5, 1.75, 2.0],
}));

function makeState(id: string, options: Array<{ value: string; label: string }>, initialValue?: string): FakeSelect {
  const element = document.createElement('div');
  element.dataset.testId = id;
  const select: FakeSelect = {
    id,
    options,
    value: initialValue ?? options[0]?.value,
    element,
    getValue: () => select.value,
    setValue: (next: string) => { select.value = next; },
    destroy: vi.fn(),
  };
  return select;
}

createCustomSelect.mockImplementation((id: string, options: Array<{ value: string; label: string }>, initialValue?: string) => {
  const select = makeState(id, options, initialValue);
  selectState.set(id, select);
  return select;
});

beforeEach(() => {
  vi.clearAllMocks();
  selectState.clear();
  createCustomSelect.mockImplementation(
    (id: string, options: Array<{ value: string; label: string }>, initialValue?: string) => {
      const select = makeState(id, options, initialValue);
      selectState.set(id, select);
      return select;
    },
  );
  appState.on.mockImplementation(() => () => undefined);
  appState.sidebarView.mockImplementation((_key: string) => false);
  appState.preferences.bidiTextEnabled = false;
  appState.preferences.showUsageLimits = true;
  appState.preferences.boardCardMetrics = true;
  delete appState.preferences.activeSessionStatuses;
  document.body.innerHTML = '';
});

async function mount(opts: { preferences?: Record<string, unknown>; views?: readonly string[] } = {}) {
  // One instance at a time: duplicate ids in the document make a scoped
  // `#id` lookup resolve to the previous mount's element.
  document.body.replaceChildren();
  Object.assign(appState.preferences, opts.preferences ?? {});
  appState.sidebarView.mockImplementation((key: string) => opts.views?.includes(key) ?? false);
  const { createAppearanceSection } = await import('./appearance-section.js');
  const { t } = await import('../../i18n.js');
  const container = document.createElement('div');
  document.body.appendChild(container);
  const ctx: PreferencesContext = {
    isActiveSection: () => true,
    rerenderSection: () => undefined,
    setSetupBadge: () => undefined,
    getActiveProject: () => null,
    beginRecorder: () => undefined,
    endRecorder: () => undefined,
    originalTheme: 'dark',
  };
  const controller = createAppearanceSection(ctx);
  controller.render(container);
  const save: Action = () => controller.save!();
  const destroy: Action = () => controller.destroy!();
  const checkbox = (id: string) => {
    const el = container.querySelector<HTMLInputElement>(`[id="${id}"]`);
    if (!el) throw new Error(`missing checkbox: ${id}`);
    return el;
  };
  return { save, destroy, controller, container, t, checkbox, select: (id: string) => selectState.get(id)! };
}

describe('appearance section: one batched write', () => {
  it('writes the bidi flip inside a single setPreferences patch, with no per-key writes', async () => {
    const { save, checkbox } = await mount();

    checkbox('pref-bidi-text').checked = true;
    save();

    // One call, everything the form shows. setPreference() here would be a
    // second persist + preferences-changed per key (the C3RP-11 bug).
    expect(appState.setPreferences).toHaveBeenCalledTimes(1);
    expect(appState.setPreferences.mock.calls[0][0]).toEqual({
      theme: 'dark',
      sidebarViews: {
        fileTree: false, gitPanel: false, sessionHistory: false, discussions: false, activeSessions: false,
      },
      activeSessionStatuses: { working: true, waiting: false, input: true, completed: true, ready: false, stopped: false },
      bidiTextEnabled: true,
    });
    // Diff-included keys are absent when untouched (see the board-metrics case).
    expect(appState.setPreferences.mock.calls[0][0]).not.toHaveProperty('boardCardMetrics');
    expect(appState.setPreference).not.toHaveBeenCalled();
  });

  it('keeps unsaved edits when the section is shown again', async () => {
    const { controller, checkbox, select, container } = await mount();
    select('pref-theme').setValue('light');
    for (const id of ['pref-bidi-text', 'pref-sidebar-gitPanel', 'pref-active-status-ready']) checkbox(id).checked = true;
    checkbox('pref-board-card-metrics').checked = false;
    container.replaceChildren();
    controller.render(container);
    controller.save!();
    const patch = appState.setPreferences.mock.calls[0][0];
    expect(patch).toMatchObject({ theme: 'light', bidiTextEnabled: true, boardCardMetrics: false });
    expect(patch.sidebarViews.gitPanel).toBe(true);
    expect(patch.activeSessionStatuses.ready).toBe(true);
  });

  it('seeds the bidi checkbox from the stored preference and round-trips both directions', async () => {
    const seeded = await mount({ preferences: { bidiTextEnabled: true } });
    expect(seeded.checkbox('pref-bidi-text').checked).toBe(true);
    seeded.checkbox('pref-bidi-text').checked = false;
    seeded.save();
    expect(appState.setPreferences.mock.calls[0][0].bidiTextEnabled).toBe(false);

    const unset = await mount({ preferences: { bidiTextEnabled: undefined } }); // absent key → `?? false`
    expect(unset.checkbox('pref-bidi-text').checked).toBe(false);
    unset.checkbox('pref-bidi-text').checked = true;
    unset.save();
    expect(appState.setPreferences.mock.calls[1][0].bidiTextEnabled).toBe(true);
  });

  it('carries the real sidebar, theme and board-metrics selections through the same patch', async () => {
    const { save, checkbox, select } = await mount({ views: ['gitPanel'] });
    select('pref-theme').setValue('light');
    checkbox('pref-bidi-text').checked = true;
    // Seeded from boardCardMetrics ?? true, so a flip is what reaches the patch.
    expect(checkbox('pref-board-card-metrics').checked).toBe(true);
    checkbox('pref-board-card-metrics').checked = false;
    save();

    const patch = appState.setPreferences.mock.calls[0][0];
    expect(patch.theme).toBe('light');
    expect(patch.bidiTextEnabled).toBe(true);
    expect(patch.boardCardMetrics).toBe(false);
    // View values come from appState.sidebarView() at render time.
    expect(patch.sidebarViews).toEqual({
      fileTree: false, gitPanel: true, sessionHistory: false, discussions: false, activeSessions: false,
    });
  });

  it('writes showUsageLimits in the same patch, and only when it differs from the stored value (OPEN-214)', async () => {
    const { save, checkbox } = await mount();

    // Untouched: the checkbox already matches the preference, so no extra write.
    checkbox('pref-usage-limits').checked = true;
    save();
    expect(appState.setPreference).not.toHaveBeenCalled();
    expect(appState.setPreferences.mock.calls[0][0]).not.toHaveProperty('showUsageLimits');

    // Flipped: part of the one batched write, no second persist + emit.
    checkbox('pref-usage-limits').checked = false;
    save();
    expect(appState.setPreference).not.toHaveBeenCalled();
    expect(appState.setPreferences).toHaveBeenCalledTimes(2);
    expect(appState.setPreferences.mock.calls[1][0].showUsageLimits).toBe(false);
  });

  it('seeds the six Active Session status rows from the stored set and round-trips them', async () => {
    // Absent key → the default set (`waiting`, `ready` and `stopped` off), and the
    // save writes all six back in the same batched patch.
    const seeded = await mount();
    expect(seeded.checkbox('pref-active-status-working').checked).toBe(true);
    expect(seeded.checkbox('pref-active-status-waiting').checked).toBe(false);
    expect(seeded.checkbox('pref-active-status-input').checked).toBe(true);
    expect(seeded.checkbox('pref-active-status-completed').checked).toBe(true);
    expect(seeded.checkbox('pref-active-status-ready').checked).toBe(false);
    expect(seeded.checkbox('pref-active-status-stopped').checked).toBe(false);
    seeded.checkbox('pref-active-status-waiting').checked = true;
    seeded.save();
    expect(appState.setPreferences).toHaveBeenCalledTimes(1);
    expect(appState.setPreferences.mock.calls[0][0].activeSessionStatuses).toEqual({
      working: true, waiting: true, input: true, completed: true, ready: false, stopped: false,
    });

    const stored = await mount({
      preferences: { activeSessionStatuses: { working: false, waiting: true, input: false, completed: false } },
    });
    expect(stored.checkbox('pref-active-status-working').checked).toBe(false);
    expect(stored.checkbox('pref-active-status-waiting').checked).toBe(true);
    // A four-key save predating `ready`/`stopped`: the missing rows seed off and
    // the save writes the full six.
    expect(stored.checkbox('pref-active-status-ready').checked).toBe(false);
    expect(stored.checkbox('pref-active-status-stopped').checked).toBe(false);
    stored.checkbox('pref-active-status-completed').checked = true;
    stored.save();
    expect(appState.setPreferences.mock.calls[1][0].activeSessionStatuses).toEqual({
      working: false, waiting: true, input: false, completed: true, ready: false, stopped: false,
    });

    // Ticking the two newest rows is what makes stopped sessions listable.
    const both = await mount({
      preferences: { activeSessionStatuses: { working: false, waiting: false, input: false, completed: false, ready: true, stopped: true } },
    });
    expect(both.checkbox('pref-active-status-ready').checked).toBe(true);
    expect(both.checkbox('pref-active-status-stopped').checked).toBe(true);
  });

  it('keeps every other value intact when the write fails, so a retry sends the same patch', async () => {
    const { save, checkbox, select } = await mount({ views: ['fileTree'] });
    checkbox('pref-bidi-text').checked = true;
    select('pref-zoom').setValue('1.25');

    appState.setPreferences.mockImplementationOnce(() => {
      throw new Error('persist failed');
    });
    // The failure is not swallowed here: preferences-modal's save() loop has no
    // try/catch, so it decides what a throw costs the other sections.
    expect(() => save()).toThrow('persist failed');
    expect(appState.setPreferences).toHaveBeenCalledTimes(1);

    // Nothing consumed on the way out: same DOM state, and the refs are still
    // bound, so a retry writes exactly the same values.
    const retry = () => { save(); return appState.setPreferences.mock.calls[1][0]; };
    expect(retry()).toEqual({
      theme: 'dark',
      sidebarViews: {
        fileTree: true, gitPanel: false, sessionHistory: false, discussions: false, activeSessions: false,
      },
      activeSessionStatuses: { working: true, waiting: false, input: true, completed: true, ready: false, stopped: false },
      bidiTextEnabled: true,
    });
    // Zoom is applied live by its own onChange, never part of the saved patch.
    expect(retry()).not.toHaveProperty('zoom');
    expect(appState.setPreferences).toHaveBeenCalledTimes(3);
  });

  it('releases every control on destroy, so a later save writes nothing (OPEN-225)', async () => {
    const { save, destroy, checkbox } = await mount();
    checkbox('pref-bidi-text').checked = true;
    checkbox('pref-usage-limits').checked = false;
    checkbox('pref-board-card-metrics').checked = false;
    destroy();
    save();

    expect(appState.setPreferences.mock.calls[0][0]).toEqual({});
    expect(appState.setPreference).not.toHaveBeenCalled();
  });
});
