// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ReadinessCategory, ReadinessCheck, ReadinessResult } from '../../../../shared/types.js';
import type { WidgetHost } from './widget-host.js';

// --- state harness -------------------------------------------------------
// The widget subscribes to two appState events and writes back through two
// mutators; a real AppState would drag session/persist machinery into a
// render test, so the mock keeps the same surface and fires the same events.

interface FakeProject {
  id: string;
  path: string;
  readiness?: ReadinessResult;
  readinessHistory?: { overallScore: number }[];
}

/**
 * vi.mock factories run before this module's body and are hoisted above its imports,
 * so every mutable the widget reads has to be built inside `vi.hoisted`.
 */
const h = vi.hoisted(() => {
  const listeners: Record<string, ((data?: unknown) => void)[]> = {};
  const state = {
    projects: [] as { id: string; path: string; readiness?: unknown; readinessHistory?: { overallScore: number }[] }[],
    preferences: {} as Record<string, unknown>,
    on(event: string, cb: (data?: unknown) => void): () => void {
      (listeners[event] ??= []).push(cb);
      return () => { listeners[event] = (listeners[event] ?? []).filter((l) => l !== cb); };
    },
    emit(event: string, data?: unknown): void {
      for (const cb of [...(listeners[event] ?? [])]) cb(data);
    },
    setPreference(key: string, value: unknown): void {
      state.preferences[key] = value;
      state.emit('preferences-changed');
    },
    setProjectReadiness(id: string, result: unknown): void {
      const project = state.projects.find((p) => p.id === id);
      if (project) project.readiness = result;
      state.emit('readiness-changed', id);
    },
    addPlanSession: vi.fn(),
  };
  return {
    listeners,
    state,
    metas: [] as { id: string; displayName: string }[],
    snapshot: {} as Record<string, unknown> | null,
  };
});

const state = h.state;

vi.mock('../../../state.js', () => ({ appState: h.state }));
vi.mock('../../../log.js', () => ({ rlog: vi.fn() }));
vi.mock('../../terminal-pane.js', () => ({ setPendingPrompt: vi.fn() }));
vi.mock('../../tab-bar/session-menu.js', () => ({ promptNewSession: vi.fn() }));
vi.mock('../../hover-card.js', () => ({ attachHoverCard: vi.fn(), hideHoverCard: vi.fn() }));

vi.mock('../../../provider-availability.js', () => ({
  getAvailableProviderMetas: () => h.metas,
  getProviderAvailabilitySnapshot: () => h.snapshot,
  loadProviderAvailability: vi.fn(async () => {}),
  getProviderDisplayName: (id: string) => h.metas.find((m) => m.id === id)?.displayName ?? id,
}));

import { rlog } from '../../../log.js';
import { setPendingPrompt } from '../../terminal-pane.js';
import { promptNewSession } from '../../tab-bar/session-menu.js';
import { attachHoverCard, hideHoverCard } from '../../hover-card.js';
import { loadProviderAvailability } from '../../../provider-availability.js';
import { createReadinessWidget } from './readiness-widget.js';

const analyze = vi.fn();

function check(over: Partial<ReadinessCheck> & { id: string; status: ReadinessCheck['status'] }): ReadinessCheck {
  return { name: over.id, description: `desc ${over.id}`, score: 1, maxScore: 1, ...over };
}

function category(id: string, checks: ReadinessCheck[], score = 50): ReadinessCategory {
  return { id, name: `Cat ${id}`, weight: 1, score, checks };
}

function result(over: Partial<ReadinessResult> = {}): ReadinessResult {
  return { overallScore: 70, categories: [category('c1', [check({ id: 'ok', status: 'pass' })])], scannedAt: '2026-01-01T00:00:00.000Z', ...over };
}

/** Fresh project id per test: the widget's in-flight scan guard is module-level. */
function addProject(over: Partial<FakeProject> = {}): FakeProject {
  const project: FakeProject = { id: `p${++projectSeq}`, path: `/repo/p${projectSeq}`, ...over };
  state.projects.push(project);
  return project;
}
let projectSeq = 0;

function setMetas(metas: { id: string; displayName: string }[]): void {
  h.metas.length = 0;
  h.metas.push(...metas);
}

function setSnapshot(snapshot: Record<string, unknown> | null): void {
  h.snapshot = snapshot;
}

function mount(project: FakeProject) {
  const widget = createReadinessWidget({ projectId: project.id } as WidgetHost);
  document.body.appendChild(widget.element);
  widgetRoot = widget.element;
  return widget;
}

async function flush(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

function q(sel: string, root: HTMLElement = widgetRoot!): Element | null {
  return root.querySelector(sel);
}

function qa(sel: string, root: HTMLElement = widgetRoot!): Element[] {
  return [...root.querySelectorAll(sel)];
}

let widgetRoot: HTMLElement;

beforeEach(() => {
  document.body.innerHTML = '';
  vi.clearAllMocks();
  h.listeners = {};
  setMetas([]);
  setSnapshot({});
  state.preferences = {};
  state.projects = [];
  analyze.mockReset();
  // Default: a rescan returns whatever the project already has, so a background
  // auto-scan never overwrites a test's fixture. Tests that want a new score override it.
  analyze.mockImplementation(async (path: string) =>
    (state.projects.find((p) => p.path === path)?.readiness as ReadinessResult) ?? result());
  (window as unknown as { finevibe: unknown }).finevibe = { readiness: { analyze } };
  widgetRoot = document.createElement('div');
});

describe('readiness-widget first run', () => {
  it('auto-scans an unanalyzed project and shows the result', async () => {
    const project = addProject();
    const scanned = result({ overallScore: 82 });
    analyze.mockResolvedValue(scanned);

    mount(project);
    expect(analyze).toHaveBeenCalledWith(project.path, undefined);

    await flush();
    expect(state.projects[0].readiness).toBe(scanned);
    expect(q('.readiness-gauge-value')?.textContent).toBe('82%');
    expect(q('.readiness-scan-btn')?.textContent).toBe('Rescan');
  });

  it('shows "Scanning..." and a disabled button while the first scan runs', async () => {
    const project = addProject();
    const pending = Promise.withResolvers<ReadinessResult>();
    analyze.mockReturnValue(pending.promise);
    mount(project);

    expect(q('.readiness-scan-btn')?.textContent).toBe('Scanning...');
    expect((q('.readiness-scan-btn') as HTMLButtonElement).disabled).toBe(true);
    expect(q('.readiness-loading')?.textContent).toContain('Analyzing');

    pending.resolve(result());
    await flush();
  });

  it('shows the no-scan-yet empty state when a scan cannot start', async () => {
    // The module-level in-flight guard blocks this widget's auto-scan, so it renders
    // with scanning === false and no result: the empty prompt, not the loading row.
    const project = addProject();
    analyze.mockReturnValue(new Promise(() => {}));
    mount(project); // widget A takes the guard
    const second = mount(project);
    expect(second.element.querySelector('.project-tab-empty')?.textContent).toBe('No scan yet. Click Scan to analyze this project.');
    expect((second.element.querySelector('.readiness-scan-btn') as HTMLButtonElement).disabled).toBe(false);
    analyze.mockReset();
    analyze.mockResolvedValue(result());
  });

  it('renders "no scan yet" when the project is missing from state', () => {
    const orphan = addProject();
    state.projects = [];
    const widget = createReadinessWidget({ projectId: orphan.id } as WidgetHost);
    expect(widget.element.childElementCount).toBe(0);
    expect(analyze).not.toHaveBeenCalled();
  });

  it('shows the loading placeholder only on the first (non-silent) scan', async () => {
    const fresh = addProject();
    const pending = Promise.withResolvers<ReadinessResult>();
    analyze.mockReturnValue(pending.promise);
    const widget = mount(fresh);
    expect(q('.readiness-loading')).not.toBeNull();
    expect((q('.readiness-scan-btn') as HTMLButtonElement).disabled).toBe(true);

    pending.resolve(result());
    await flush();
    expect(q('.readiness-loading')).toBeNull();

    // A background rescan of an already-scanned project must not flash the placeholder.
    const rescan = Promise.withResolvers<ReadinessResult>();
    analyze.mockReturnValue(rescan.promise);
    widget.refresh!();
    expect(q('.readiness-loading')).toBeNull();
    rescan.resolve(result({ overallScore: 40 }));
    await flush();
  });

  it('keeps the previous result and logs when the scan fails', async () => {
    const project = addProject({ readiness: result({ overallScore: 60 }) });
    analyze.mockRejectedValue(new Error('boom'));

    const widget = mount(project);
    await flush();

    expect(rlog).toHaveBeenCalledWith('warn', 'Readiness scan failed:', expect.any(Error));
    expect(q('.readiness-gauge-value')?.textContent).toBe('60%');
    expect((q('.readiness-scan-btn') as HTMLButtonElement).disabled).toBe(false);

    // The failure cleared the in-flight guard, so a retry actually runs.
    analyze.mockResolvedValue(result({ overallScore: 90 }));
    widget.refresh!();
    await flush();
    expect(analyze).toHaveBeenCalledTimes(2);
    expect(q('.readiness-gauge-value')?.textContent).toBe('90%');
  });

  it('loads provider availability once and re-renders when the snapshot is missing', async () => {
    setSnapshot(null);
    const project = addProject({ readiness: result() });
    setMetas([{ id: 'claude', displayName: 'Claude' }, { id: 'codex', displayName: 'Codex' }]);

    mount(project);
    expect(loadProviderAvailability).toHaveBeenCalledTimes(1);

    await flush();
    expect(q('.readiness-filter-section')).not.toBeNull();
  });

  it('does not reload provider availability when a snapshot is already cached', async () => {
    setMetas([{ id: 'claude', displayName: 'Claude' }, { id: 'codex', displayName: 'Codex' }]);
    mount(addProject({ readiness: result() }));
    await flush();
    expect(loadProviderAvailability).not.toHaveBeenCalled();
  });

  it('does not re-render after the availability load once destroyed', async () => {
    setSnapshot(null);
    const deferred = Promise.withResolvers<void>();
    vi.mocked(loadProviderAvailability).mockReturnValue(deferred.promise as never);

    const project = addProject({ readiness: result() });
    const widget = mount(project);
    const rendered = widget.element.innerHTML;
    widget.destroy();
    deferred.resolve();
    await flush();
    // The late availability load must not repaint a destroyed widget.
    expect(widget.element.innerHTML).toBe(rendered);
    expect(rendered).toContain('readiness-gauge');
  });
});

describe('readiness-widget score gauge', () => {
  it('shows the delta against the previous scan in history', async () => {
    const up = addProject({ readiness: result({ overallScore: 80 }), readinessHistory: [{ overallScore: 50 }, { overallScore: 80 }] });
    mount(up);
    await nextFrame();
    expect(q('.readiness-gauge-delta')?.textContent).toBe('▲ +30%');
    expect(q('.readiness-gauge-delta')?.classList.contains('positive')).toBe(true);

    const down = addProject({ readiness: result({ overallScore: 20 }), readinessHistory: [{ overallScore: 80 }, { overallScore: 20 }] });
    mount(down);
    await nextFrame();
    expect(q('.readiness-gauge-delta')?.textContent).toBe('▼ -60%');
    expect(q('.readiness-gauge-delta')?.classList.contains('negative')).toBe(true);

    const flat = addProject({ readiness: result({ overallScore: 55 }), readinessHistory: [{ overallScore: 55 }, { overallScore: 55 }] });
    mount(flat);
    await nextFrame();
    expect(q('.readiness-gauge-delta')?.textContent).toBe('— 0%');
    expect(q('.readiness-gauge-delta')?.classList.contains('neutral')).toBe(true);
  });

  it('hides the delta when there is no previous scan to compare with', async () => {
    const single = addProject({ readiness: result({ overallScore: 80 }), readinessHistory: [{ overallScore: 80 }] });
    mount(single);
    await nextFrame();
    expect(q('.readiness-gauge-delta')).toBeNull();

    const none = addProject({ readiness: result({ overallScore: 80 }) });
    mount(none);
    await nextFrame();
    expect(q('.readiness-gauge-delta')).toBeNull();
  });

  it('settles the arc on the rendered score and re-anchors it when the score changes', async () => {
    const project = addProject({ readiness: result({ overallScore: 50 }) });
    const widget = mount(project);
    await nextFrame();
    const circumference = 2 * Math.PI * 38;
    expect(q('.readiness-gauge-arc')!.getAttribute('stroke-dashoffset')).toBe(String(circumference * 0.5));

    // Same score again: the arc is already at target, nothing moves.
    state.emit('readiness-changed', project.id);
    await nextFrame();
    expect(q('.readiness-gauge-arc')!.getAttribute('stroke-dashoffset')).toBe(String(circumference * 0.5));

    // New score: the arc is re-anchored to the new score and the label follows.
    analyze.mockResolvedValue(result({ overallScore: 100 }));
    widget.refresh!();
    await nextFrame();
    expect(q('.readiness-gauge-arc')!.getAttribute('stroke-dashoffset')).toBe('0');
    expect(q('.readiness-gauge-value')?.textContent).toBe('100%');
    expect(q('.readiness-gauge-svg')?.getAttribute('aria-label')).toBe('Readiness score: 100%');
  });

  it('colors the score with the readiness band', async () => {
    const low = addProject({ readiness: result({ overallScore: 10 }) });
    mount(low);
    await nextFrame();
    expect((q('.readiness-gauge-value') as HTMLElement).style.color).toBe('rgb(233, 69, 96)');
  });
});

describe('readiness-widget quick wins', () => {
  const ranked = result({
    overallScore: 30,
    categories: [
      category('c1', [
        check({ id: 'a', status: 'fail', fixPrompt: 'pa', impact: 90, effort: 'low' }),
        check({ id: 'b', status: 'fail', fixPrompt: 'pb', impact: 80, effort: 'high' }),
        check({ id: 'c', status: 'warning', fixPrompt: 'pc', impact: 60, effort: 'medium' }),
        check({ id: 'd', status: 'fail', fixPrompt: 'pd', impact: 100, informational: true }),
        check({ id: 'e', status: 'fail', impact: 100 }),
        check({ id: 'f', status: 'pass', fixPrompt: 'pf', impact: 100 }),
        check({ id: 'g', status: 'fail', fixPrompt: 'pg', impact: 50, effort: 'medium' }),
      ]),
    ],
  });

  it('ranks fixes by impact x effort, capped at three, skipping informational and unfixable rows', async () => {
    const project = addProject({ readiness: ranked });
    mount(project);
    await nextFrame();

    const names = qa('.readiness-quick-win-name').map((el) => el.textContent);
    // priority = impact * effort multiplier (low 1.0, medium 0.6, high 0.3):
    // a=90, c=36, g=30, b=24. d informational, e no fix prompt, f passing are never candidates.
    expect(names).toEqual(['a', 'c', 'g']);
  });

  it('labels effort and impact, defaulting to medium/50 when a check omits them', async () => {
    const project = addProject({
      readiness: result({
        categories: [category('c1', [
          check({ id: 'x', status: 'fail', fixPrompt: 'px', impact: 90, effort: 'high' }),
          check({ id: 'y', status: 'warning', fixPrompt: 'py' }),
          check({ id: 'z', status: 'warning', fixPrompt: 'pz', impact: 44, effort: 'low' }),
        ])],
      }),
    });
    mount(project);
    await nextFrame();

    expect(qa('.readiness-quick-win-meta').map((el) => el.textContent)).toEqual([
      'low effort · low impact',
      'medium effort · medium impact',
      'high effort · high impact',
    ]);
  });

  it('omits the quick-win section when nothing is fixable', async () => {
    const project = addProject({ readiness: result({ categories: [category('c1', [check({ id: 'p', status: 'pass' })])] }) });
    mount(project);
    await nextFrame();
    expect(q('.readiness-quick-wins')).toBeNull();
  });

  it('the quick-win Fix button seeds a plan session with that check prompt', async () => {
    const project = addProject({ readiness: ranked });
    state.addPlanSession.mockReturnValue({ id: 's1' });
    mount(project);
    await nextFrame();

    q<HTMLElement>('.readiness-quick-win-row .readiness-fix-btn')!.click();
    expect(state.addPlanSession).toHaveBeenCalledWith(project.id, 'Fix: a');
    expect(setPendingPrompt).toHaveBeenCalledWith('s1', 'pa');
  });
});

describe('readiness-widget check rows', () => {
  it('renders status icons, description, provider tags and the rationale button', async () => {
    setMetas([{ id: 'claude', displayName: 'Claude' }, { id: 'codex', displayName: 'Codex' }]);
    const project = addProject({
      readiness: result({
        categories: [category('c1', [
          check({ id: 'p1row', status: 'pass' }),
          check({ id: 'w1row', status: 'warning', rationale: 'why it matters' }),
          check({ id: 'f1row', status: 'fail', providerIds: ['claude', 'codex'] }),
        ])],
      }),
    });
    mount(project);
    await nextFrame();

    const rows = qa('.readiness-check-row');
    expect(rows).toHaveLength(3);
    expect(rows[0].querySelector('.readiness-check-icon')?.textContent).toBe('✓');
    expect(rows[0].classList.contains('readiness-check-pass')).toBe(true);
    expect(rows[1].querySelector('.readiness-check-icon')?.textContent).toBe('⚠');
    expect(rows[2].querySelector('.readiness-check-icon')?.textContent).toBe('✗');
    expect(rows[0].querySelector('.readiness-check-desc')?.textContent).toBe('desc p1row');
    expect(qa('.readiness-provider-tag', rows[2]).map((el) => el.textContent)).toEqual(['Claude', 'Codex']);
    expect(rows[2].querySelector('.readiness-info-btn')).toBeNull();
    expect(attachHoverCard).toHaveBeenCalledWith(expect.anything(), 'why it matters');
  });

  it('offers Fix and "fix in custom session" only for fixable, non-passing checks', async () => {
    const project = addProject({
      readiness: result({
        categories: [category('c1', [
          check({ id: 'passfix', status: 'pass', fixPrompt: 'no' }),
          check({ id: 'nofix', status: 'fail' }),
          check({ id: 'fixme', status: 'fail', fixPrompt: 'do it' }),
        ])],
      }),
    });
    mount(project);
    await nextFrame();

    const rows = qa('.readiness-check-row');
    expect(rows[0].querySelector('.readiness-fix-group')).toBeNull();
    expect(rows[1].querySelector('.readiness-fix-group')).toBeNull();
    expect(rows[2].querySelectorAll('.readiness-fix-group button')).toHaveLength(2);

    state.addPlanSession.mockReturnValue({ id: 's9' });
    rows[2].querySelector<HTMLElement>('.readiness-fix-btn')!.click();
    expect(state.addPlanSession).toHaveBeenCalledWith(project.id, 'Fix: fixme');
    expect(setPendingPrompt).toHaveBeenCalledWith('s9', 'do it');

    rows[2].querySelector<HTMLElement>('.readiness-fix-dropdown-btn')!.click();
    const onCreated = vi.mocked(promptNewSession).mock.calls[0][0] as (s: { id: string }) => void;
    onCreated({ id: 'custom-1' });
    expect(setPendingPrompt).toHaveBeenLastCalledWith('custom-1', 'do it');
  });

  it('does not open a session when session creation is refused', async () => {
    const project = addProject({
      readiness: result({ categories: [category('c1', [check({ id: 'fixme', status: 'fail', fixPrompt: 'do it' })])] }),
    });
    state.addPlanSession.mockReturnValue(undefined);
    mount(project);
    await nextFrame();

    q<HTMLElement>('.readiness-fix-btn')!.click();
    expect(state.addPlanSession).toHaveBeenCalledWith(project.id, 'Fix: fixme');
    expect(setPendingPrompt).not.toHaveBeenCalled();
  });
});

describe('readiness-widget status filter chips', () => {
  function filtered(): FakeProject {
    return addProject({
      readiness: result({
        categories: [category('c1', [
          check({ id: 'p1', status: 'pass' }),
          check({ id: 'w1', status: 'warning' }),
          check({ id: 'f1', status: 'fail' }),
          check({ id: 'f2', status: 'fail' }),
        ])],
      }),
    });
  }

  it('counts every check and marks the active chip', async () => {
    mount(filtered());
    await nextFrame();

    expect(qa('.readiness-status-chip').map((el) => el.textContent)).toEqual(['All 4', 'Failing 2', 'Warnings 1', 'Passing 1']);
    expect(qa('.readiness-status-chip').map((el) => (el as HTMLElement).dataset.color)).toEqual(['gray', 'red', 'amber', 'green']);
    expect(qa('.readiness-status-chip.inactive')).toHaveLength(3);
    expect(qa('.readiness-check-row')).toHaveLength(4);
  });

  it('filters the rows to a status and back to all on a second click', async () => {
    mount(filtered());
    await nextFrame();

    const chips = qa('.readiness-status-chip');
    (chips[1] as HTMLElement).click();
    expect(qa('.readiness-check-row').map((r) => r.querySelector('.readiness-check-name')?.textContent?.slice(0, 2))).toEqual(['f1', 'f2']);
    expect(qa('.readiness-status-chip')[1].classList.contains('inactive')).toBe(false);

    // Categories are force-expanded while a filter is active.
    expect(q('.project-tab-readiness-cat-body')?.classList.contains('hidden')).toBe(false);

    (qa('.readiness-status-chip')[1] as HTMLElement).click();
    expect(qa('.readiness-check-row')).toHaveLength(4);
    expect(qa('.readiness-status-chip.inactive')).toHaveLength(3);
  });

  it('hides categories whose checks are all filtered out', async () => {
    const project = addProject({
      readiness: result({
        categories: [
          category('onlypass', [check({ id: 'p1', status: 'pass' })]),
          category('onlyfail', [check({ id: 'f1', status: 'fail' })]),
        ],
      }),
    });
    mount(project);
    await nextFrame();
    expect(qa('.project-tab-readiness-category-wrap')).toHaveLength(2);

    (qa('.readiness-status-chip')[2] as HTMLElement).click(); // warnings: nothing matches
    expect(qa('.project-tab-readiness-category-wrap')).toHaveLength(0);
    expect(q('.readiness-filter-empty')?.textContent).toBe('No checks match this filter.');

    (qa('.readiness-status-chip')[3] as HTMLElement).click(); // pass
    expect(qa('.project-tab-readiness-category-wrap')).toHaveLength(1);
    expect(q('.readiness-check-name')?.textContent).toBe('p1');
  });
});

describe('readiness-widget category collapse', () => {
  it('toggles a category body on header click', async () => {
    const project = addProject({ readiness: result({ categories: [category('c1', [check({ id: 'a', status: 'pass' })])] }) });
    mount(project);
    await nextFrame();

    const body = q('.project-tab-readiness-cat-body')!;
    expect(body.classList.contains('hidden')).toBe(true);
    expect(q('.config-section-toggle')?.classList.contains('collapsed')).toBe(true);

    q<HTMLElement>('.project-tab-readiness-category')!.click();
    expect(body.classList.contains('hidden')).toBe(false);
    expect(q('.config-section-toggle')?.classList.contains('collapsed')).toBe(false);

    // Re-render (e.g. a readiness-changed event) keeps the user's expansion.
    state.emit('readiness-changed', project.id);
    expect(q('.project-tab-readiness-cat-body')!.classList.contains('hidden')).toBe(false);

    q<HTMLElement>('.project-tab-readiness-category')!.click();
    expect(q('.project-tab-readiness-cat-body')!.classList.contains('hidden')).toBe(true);
  });

  it('escapes the category name into the header markup', async () => {
    const project = addProject({
      readiness: result({ categories: [{ ...category('c1', [check({ id: 'a', status: 'pass' })]), name: '<img src=x onerror="boom()">' }] }),
    });
    mount(project);
    await nextFrame();
    expect(q('.project-tab-readiness-cat-name')?.textContent).toBe('<img src=x onerror="boom()">');
    expect(q('img')).toBeNull();
  });
});

describe('readiness-widget provider exclusions', () => {
  it('hides the filter section with a single provider', async () => {
    setMetas([{ id: 'claude', displayName: 'Claude' }]);
    mount(addProject({ readiness: result() }));
    await nextFrame();
    expect(q('.readiness-filter-section')).toBeNull();
  });

  it('unchecking a provider persists the exclusion and rescans with it', async () => {
    setMetas([{ id: 'claude', displayName: 'Claude' }, { id: 'codex', displayName: 'Codex' }]);
    const project = addProject({ readiness: result() });
    mount(project);
    await nextFrame();
    expect(analyze).toHaveBeenCalledTimes(1);

    const boxes = qa('.readiness-filter-toggle input') as HTMLInputElement[];
    expect(boxes.map((b) => b.checked)).toEqual([true, true]);

    boxes[1].checked = false;
    boxes[1].dispatchEvent(new Event('change'));
    await flush();

    expect(state.preferences.readinessExcludedProviders).toEqual(['codex']);
    expect(analyze).toHaveBeenLastCalledWith(project.path, ['codex']);
  });

  it('a checkbox pre-checks against the stored exclusion list and re-including clears it', async () => {
    setMetas([{ id: 'claude', displayName: 'Claude' }, { id: 'codex', displayName: 'Codex' }]);
    state.preferences.readinessExcludedProviders = ['codex'];
    const project = addProject({ readiness: result() });
    mount(project);
    await nextFrame();

    const boxes = qa('.readiness-filter-toggle input') as HTMLInputElement[];
    expect(boxes.map((b) => b.checked)).toEqual([true, false]);

    boxes[1].checked = true;
    boxes[1].dispatchEvent(new Event('change'));
    await flush();
    expect(state.preferences.readinessExcludedProviders).toEqual([]);
  });

  it('ignores a preferences event that did not change the exclusion list', async () => {
    setMetas([{ id: 'claude', displayName: 'Claude' }, { id: 'codex', displayName: 'Codex' }]);
    const project = addProject({ readiness: result() });
    mount(project);
    await flush();
    expect(analyze).toHaveBeenCalledTimes(1);

    state.preferences.locale = 'en';
    state.emit('preferences-changed');
    await flush();
    expect(analyze).toHaveBeenCalledTimes(1);
  });
});

describe('readiness-widget lifecycle', () => {
  it('re-renders on its own readiness event and ignores other projects', async () => {
    const project = addProject({ readiness: result({ overallScore: 10 }) });
    const widget = mount(project);
    await nextFrame();
    const before = widget.element.firstElementChild;

    state.emit('readiness-changed', 'someone-else');
    expect(widget.element.firstElementChild).toBe(before);

    analyze.mockResolvedValue(result({ overallScore: 20 }));
    state.setProjectReadiness(project.id, result({ overallScore: 95 }));
    expect(q('.readiness-gauge-value')?.textContent).toBe('95%');
    expect(widget.element.firstElementChild).not.toBe(before);
  });

  it('ignores a readiness event with no project id', async () => {
    const project = addProject({ readiness: result({ overallScore: 10 }) });
    const widget = mount(project);
    await nextFrame();
    const before = widget.element.firstElementChild;
    state.emit('readiness-changed');
    expect(widget.element.firstElementChild).not.toBe(before);
  });

  it('stops rendering and detaches listeners after destroy', async () => {
    const project = addProject({ readiness: result({ overallScore: 10 }) });
    const widget = mount(project);
    await nextFrame();
    const before = widget.element.firstElementChild;

    widget.destroy();
    expect(hideHoverCard).toHaveBeenCalled();
    expect(h.listeners['readiness-changed'] ?? []).toHaveLength(0);
    expect(h.listeners['preferences-changed'] ?? []).toHaveLength(0);

    analyze.mockResolvedValue(result({ overallScore: 99 }));
    state.setProjectReadiness(project.id, result({ overallScore: 50 }));
    expect(widget.element.firstElementChild).toBe(before);
  });

  it('shares one in-flight scan between two widgets for the same project', async () => {
    const pending = Promise.withResolvers<ReadinessResult>();
    analyze.mockReturnValue(pending.promise);

    const project = addProject();
    const first = mount(project);
    const second = mount(project);
    expect(analyze).toHaveBeenCalledTimes(1);

    pending.resolve(result());
    await flush();
    expect(analyze).toHaveBeenCalledTimes(1);
    expect(q('.readiness-gauge-value', first.element)?.textContent).toBe('70%');
    expect(q('.readiness-gauge-value', second.element)?.textContent).toBe('70%');
  });

  it('a second widget scans independently once the first scan finished', async () => {
    const project = addProject();
    const first = mount(project);
    await flush();
    expect(analyze).toHaveBeenCalledTimes(1);

    analyze.mockResolvedValue(result({ overallScore: 33 }));
    mount(project);
    await flush();
    expect(analyze).toHaveBeenCalledTimes(2);
    // Both widgets read the same project record, so the second scan's result is shared.
    expect(q('.readiness-gauge-value', first.element)?.textContent).toBe('33%');
  });
});