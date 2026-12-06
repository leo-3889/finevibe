// @vitest-environment jsdom
// grid.ts is the project-tab Overview surface: it owns the gridstack instance,
// the per-widget layout record, and the tile chrome (title + refresh/settings/
// remove actions). gridstack itself is a layout engine that needs a real CSS
// box model, so it is faked here; what the tests assert is everything grid.ts
// decides around it - which widgets survive, what the tile exposes, what the
// change callback receives, and what gets torn down.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OverviewLayout, OverviewWidget, OverviewWidgetType } from '../../../shared/types.js';
import type { WidgetHost, WidgetInstance } from './widgets/widget-host.js';

const h = vi.hoisted(() => {
  let seq = 0;
  const metas: {
    type: string;
    displayName: string;
    defaultSize: { w: number; h: number };
    defaultConfig: Record<string, unknown>;
    factory: (host: WidgetHost) => WidgetInstance;
    hasSettings: boolean;
  }[] = [];
  return {
    metas,
    /** Captured per created instance, in creation order. */
    instances: [] as { host: WidgetHost; element: HTMLElement; destroy: ReturnType<typeof vi.fn>; refresh?: ReturnType<typeof vi.fn> }[],
    /** Captured hosts, in creation order. */
    hosts: [] as WidgetHost[],
    /** Last gridstack instance created by the module under test. */
    grid: null as null | {
      nodes: { id?: unknown; x?: unknown; y?: unknown; w?: unknown; h?: unknown }[];
      handlers: Record<string, ((e?: unknown) => void)[]>;
      added: Record<string, unknown>[];
      removed: HTMLElement[];
      destroyArgs: unknown[][];
      moveArgs: [boolean, boolean][];
      resizeArgs: boolean[];
      batchArgs: unknown[];
    },
    /** Override the value gridstack.addWidget returns (null => placement fails). */
    addWidgetResult: undefined as unknown,
    /** When true the tile is built without its `.grid-stack-item-content` slot. */
    noContentSlot: false,
    /** When set, grid.save() returns this instead of the tracked nodes. */
    saveOverride: undefined as unknown,
    nextId() {
      seq += 1;
      return `w${seq}`;
    },
  };
});

vi.mock('gridstack', () => ({
  GridStack: {
    init(_options: unknown, el: HTMLElement) {
      const g = {
        nodes: [] as { id?: unknown; x?: unknown; y?: unknown; w?: unknown; h?: unknown }[],
        handlers: {} as Record<string, ((e?: unknown) => void)[]>,
        added: [] as Record<string, unknown>[],
        removed: [] as HTMLElement[],
        destroyArgs: [] as unknown[][],
        moveArgs: [] as [boolean, boolean][],
        resizeArgs: [] as boolean[],
        batchArgs: [] as unknown[],
        addWidget(widgetOpts: Record<string, unknown>): HTMLElement | null {
          g.added.push(widgetOpts);
          if (h.addWidgetResult !== undefined) return h.addWidgetResult as HTMLElement | null;
          const itemEl = document.createElement('div');
          itemEl.className = 'grid-stack-item';
          itemEl.dataset.gsId = String(widgetOpts.id);
          // gridstack appends the tile to its container; the tests query the DOM.
          el.appendChild(itemEl);
          if (h.noContentSlot) return itemEl;
          const content = document.createElement('div');
          content.className = 'grid-stack-item-content';
          itemEl.appendChild(content);
          g.nodes.push({
            id: widgetOpts.id,
            x: widgetOpts.x,
            y: widgetOpts.y,
            w: widgetOpts.w,
            h: widgetOpts.h,
          });
          return itemEl;
        },
        save(): unknown {
          return h.saveOverride !== undefined ? h.saveOverride : g.nodes;
        },
        removeWidget(itemEl: HTMLElement): void {
          g.removed.push(itemEl);
          itemEl.remove();
          g.nodes = g.nodes.filter((n) => n.id !== itemEl.dataset.gsId);
        },
        destroy(...args: unknown[]): void {
          g.destroyArgs.push(args);
        },
        enableMove(on: boolean): void {
          g.moveArgs.push([on, false]);
        },
        enableResize(on: boolean): void {
          g.resizeArgs.push(on);
        },
        batchUpdate(on?: unknown): void {
          g.batchArgs.push(on);
        },
        on(event: string, cb: (e?: unknown) => void): void {
          (g.handlers[event] ??= []).push(cb);
        },
      };
      h.grid = g;
      return g;
    },
  },
}));

vi.mock('../../log.js', () => ({ rlog: vi.fn() }));
vi.mock('../../state.js', () => ({ appState: { on: () => () => {}, emit: () => {} } }));
vi.mock('./widgets/widget-registry.js', () => ({
  getWidgetMeta: (type: OverviewWidgetType) => h.metas.find((m) => m.type === type),
  listWidgetTypes: () => h.metas,
}));

import { createProjectTabGrid } from './grid.js';
import { rlog } from '../../log.js';

/** Minimal widget instance: records its host so tests can drive the host API. */
function makeFactory() {
  return (host: WidgetHost): WidgetInstance => {
    const element = document.createElement('div');
    element.className = `widget-${host.widgetType}`;
    const destroy = vi.fn();
    const refresh = vi.fn();
    const instance: WidgetInstance = { element, destroy, refresh };
    h.instances.push({ host, element, destroy: instance.destroy, refresh });
    h.hosts.push(host);
    return instance;
  };
}

function registerMeta(type: string, opts: { hasSettings?: boolean; defaultConfig?: Record<string, unknown>; size?: { w: number; h: number } } = {}) {
  h.metas.push({
    type,
    displayName: `Display ${type}`,
    defaultSize: opts.size ?? { w: 6, h: 8 },
    defaultConfig: opts.defaultConfig ?? {},
    factory: makeFactory(),
    hasSettings: opts.hasSettings ?? false,
  });
}

function widget(id: string, type: OverviewWidgetType, extra: Partial<OverviewWidget> = {}): OverviewWidget {
  return { id, type, x: 1, y: 2, w: 3, h: 4, config: { seed: id }, ...extra };
}

function layoutOf(widgets: OverviewWidget[]): OverviewLayout {
  return { gridVersion: 1, widgets };
}

let rootEl: HTMLElement;
let onChange: ReturnType<typeof vi.fn>;
let onOpenSettings: ReturnType<typeof vi.fn>;
let uuid = 0;

function build(layout: OverviewLayout) {
  return createProjectTabGrid({
    projectId: 'p1',
    rootEl,
    initialLayout: layout,
    onChange,
    onOpenSettings,
  });
}

function fireGridChange(): void {
  for (const cb of [...(h.grid?.handlers.change ?? [])]) cb();
}

beforeEach(() => {
  vi.useFakeTimers();
  h.metas.length = 0;
  h.instances.length = 0;
  h.hosts.length = 0;
  h.grid = null;
  h.addWidgetResult = undefined;
  h.noContentSlot = false;
  h.saveOverride = undefined;
  uuid = 0;
  registerMeta('readiness', { defaultConfig: { threshold: 5 } });
  registerMeta('sessions', { hasSettings: true, defaultConfig: { limit: 5 }, size: { w: 4, h: 6 } });
  rootEl = document.createElement('div');
  document.body.appendChild(rootEl);
  onChange = vi.fn();
  onOpenSettings = vi.fn();
  vi.stubGlobal('crypto', { randomUUID: () => `uuid-${(uuid += 1)}` });
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  rootEl.remove();
});

describe('createProjectTabGrid - initial layout', () => {
  it('drops widgets whose type is no longer in the registry and mounts the rest', () => {
    const grid = build(layoutOf([widget('a', 'readiness'), widget('ghost', 'gone-widget' as OverviewWidgetType)]));

    expect(rootEl.classList.contains('grid-stack')).toBe(true);
    expect(rootEl.classList.contains('project-tab-grid')).toBe(true);
    const tiles = rootEl.querySelectorAll('.widget-tile');
    expect(tiles).toHaveLength(1);
    expect(tiles[0].querySelector('.widget-title')?.textContent).toBe('Display readiness');
    expect(grid.isEditMode()).toBe(false);
    // Placement happens before the change listener is attached, so opening a
    // tab must not report a change.
    expect(onChange).not.toHaveBeenCalled();
  });

  it('wraps the initial batch in batchUpdate so placement does not emit per-widget changes', () => {
    build(layoutOf([widget('a', 'readiness'), widget('b', 'sessions')]));
    expect(h.grid?.batchArgs).toEqual([undefined, false]);
  });

  it('shows the settings gear only for widgets that declare settings', () => {
    build(layoutOf([widget('a', 'readiness'), widget('b', 'sessions')]));
    const tiles = [...rootEl.querySelectorAll<HTMLElement>('.widget-tile')];
    expect(tiles[0].querySelectorAll('.widget-action-btn')).toHaveLength(2); // refresh + remove
    expect(tiles[1].querySelectorAll('.widget-action-btn')).toHaveLength(3); // + gear
  });
});

describe('createProjectTabGrid - tile actions', () => {
  it('remove destroys the instance, drops the tile and reports the widget as gone', () => {
    build(layoutOf([widget('a', 'readiness')]));
    const tile = rootEl.querySelector<HTMLElement>('.widget-tile')!;
    const removeBtn = tile.querySelector<HTMLElement>('.widget-action-remove')!;
    const instance = h.instances[0];

    removeBtn.click();

    expect(instance.destroy).toHaveBeenCalledTimes(1);
    expect(h.grid?.removed).toHaveLength(1);
    expect(rootEl.querySelectorAll('.widget-tile')).toHaveLength(0);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0][0]).toEqual({ gridVersion: 1, widgets: [] });
  });

  it('refresh button refreshes only that tile and does not bubble out of the header', () => {
    build(layoutOf([widget('a', 'readiness'), widget('b', 'sessions')]));
    const tiles = [...rootEl.querySelectorAll<HTMLElement>('.widget-tile')];
    const header = tiles[1].querySelector<HTMLElement>('.widget-drag-handle')!;
    let bubbled = 0;
    header.addEventListener('click', () => {
      bubbled += 1;
    });

    tiles[1].querySelector<HTMLElement>('.widget-action-btn')!.click();

    expect(h.instances[1].refresh).toHaveBeenCalledTimes(1);
    expect(h.instances[0].refresh).not.toHaveBeenCalled();
    expect(bubbled).toBe(0);
  });

  it('gear opens the settings dialog for that widget only', () => {
    build(layoutOf([widget('a', 'readiness'), widget('b', 'sessions')]));
    const gear = [...rootEl.querySelectorAll<HTMLElement>('.widget-tile')][1]
      .querySelectorAll<HTMLElement>('.widget-action-btn')[1];

    gear.click();

    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    expect(onOpenSettings.mock.calls[0][0]).toMatchObject({ id: 'b', type: 'sessions' });
  });

  it('removeWidget for an unknown id is a no-op', () => {
    const grid = build(layoutOf([widget('a', 'readiness')]));
    grid.removeWidget('nope');
    expect(h.grid?.removed).toHaveLength(0);
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe('createProjectTabGrid - addWidget', () => {
  it('appends a tile at the registry default size, scrolls it into view and reports it', () => {
    const grid = build(layoutOf([]));
    grid.addWidget('sessions' as OverviewWidgetType);

    expect(h.grid?.added[0]).toMatchObject({ id: 'uuid-1', w: 4, h: 6, autoPosition: true });
    expect(rootEl.querySelectorAll('.widget-tile')).toHaveLength(1);
    expect(Element.prototype.scrollIntoView).toHaveBeenCalledWith({ block: 'nearest', behavior: 'smooth' });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0][0].widgets[0]).toMatchObject({
      id: 'uuid-1',
      type: 'sessions',
      w: 4,
      h: 6,
      config: { limit: 5 },
    });
  });

  it('ignores a widget type that is not registered', () => {
    const grid = build(layoutOf([]));
    grid.addWidget('nope' as OverviewWidgetType);
    expect(h.grid?.added).toHaveLength(0);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('rolls the record back when gridstack refuses the placement, so no ghost widget persists', () => {
    h.addWidgetResult = null;
    build(layoutOf([])).addWidget('readiness' as OverviewWidgetType);

    // The failure is flushed immediately (not debounced) and the layout stays empty,
    // otherwise the tile has no DOM to remove and the record could never be removed.
    expect(rootEl.querySelectorAll('.widget-tile')).toHaveLength(0);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0][0]).toEqual({ gridVersion: 1, widgets: [] });
    expect(Element.prototype.scrollIntoView).not.toHaveBeenCalled();
  });

  it('treats a tile without a content slot as a failed placement', () => {
    h.noContentSlot = true;
    build(layoutOf([])).addWidget('readiness' as OverviewWidgetType);

    expect(onChange.mock.calls[0][0]).toEqual({ gridVersion: 1, widgets: [] });
    expect(vi.mocked(rlog).mock.calls.some((c) => String(c[1]).includes('grid-stack-item-content'))).toBe(true);
  });
});

describe('createProjectTabGrid - config updates', () => {
  it('merges the patch, remounts the body and reports the merged config', () => {
    const grid = build(layoutOf([widget('a', 'readiness')]));
    const before = h.instances[0];

    grid.updateWidgetConfig('a', { threshold: 9 });

    expect(before.destroy).toHaveBeenCalledTimes(1);
    expect(h.instances).toHaveLength(2);
    // Fresh element replaces the old one inside the same tile body.
    const body = rootEl.querySelector<HTMLElement>('.widget-body')!;
    expect(body.children).toHaveLength(1);
    expect(body.contains(before.element)).toBe(false);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0][0].widgets[0].config).toEqual({ seed: 'a', threshold: 9 });
  });

  it('is a no-op for an unknown widget id', () => {
    const grid = build(layoutOf([widget('a', 'readiness')]));
    grid.updateWidgetConfig('nope', { threshold: 9 });
    expect(h.instances).toHaveLength(1);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('host.getConfig reads the live (patched) config, not the factory-time snapshot', () => {
    const grid = build(layoutOf([widget('a', 'readiness')]));
    expect(h.hosts[0].getConfig()).toEqual({ seed: 'a' });
    grid.updateWidgetConfig('a', { threshold: 9 });
    expect(h.hosts[1].getConfig()).toEqual({ seed: 'a', threshold: 9 });
  });

  it('host.setConfig routes through the same merge + remount path', () => {
    build(layoutOf([widget('a', 'readiness')]));
    h.hosts[0].setConfig({ threshold: 7 });
    expect(onChange.mock.calls[0][0].widgets[0].config).toEqual({ seed: 'a', threshold: 7 });
    expect(h.instances).toHaveLength(2);
  });

  it('host.openSettings and host.requestRefresh reach the widget record and its instance', () => {
    build(layoutOf([widget('a', 'sessions')]));
    h.hosts[0].openSettings();
    h.hosts[0].requestRefresh();
    expect(onOpenSettings).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }));
    expect(h.instances[0].refresh).toHaveBeenCalledTimes(1);
  });
});

describe('createProjectTabGrid - change reporting', () => {
  it('debounces gridstack change events and coalesces bursts into one payload', () => {
    build(layoutOf([widget('a', 'readiness')]));
    onChange.mockClear();

    fireGridChange();
    fireGridChange();
    vi.advanceTimersByTime(399);
    expect(onChange).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('reports geometry moved by gridstack', () => {
    build(layoutOf([widget('a', 'readiness')]));
    onChange.mockClear();
    h.grid!.nodes[0] = { id: 'a', x: 4, y: 6, w: 8, h: 2 };

    fireGridChange();
    vi.advanceTimersByTime(400);

    expect(onChange.mock.calls[0][0].widgets[0]).toMatchObject({ id: 'a', x: 4, y: 6, w: 8, h: 2 });
  });

  it('a synchronous flush cancels a still-pending debounced change', () => {
    const grid = build(layoutOf([widget('a', 'readiness'), widget('b', 'sessions')]));
    onChange.mockClear();
    fireGridChange();

    // The immediate path must clear the timer, or the stale payload lands after.
    grid.removeWidget('a');
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0][0].widgets.map((w: OverviewWidget) => w.id)).toEqual(['b']);

    vi.advanceTimersByTime(1000);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('keeps the stored geometry when gridstack reports nothing usable for a widget', () => {
    build(layoutOf([widget('a', 'readiness')]));
    onChange.mockClear();
    // Node present but with non-numeric geometry, and a second widget with no node.
    h.grid!.nodes[0] = { id: 'a', x: '4', y: null, w: undefined, h: {} };

    fireGridChange();
    vi.advanceTimersByTime(400);

    expect(onChange.mock.calls[0][0].widgets[0]).toMatchObject({ id: 'a', x: 1, y: 2, w: 3, h: 4 });
  });
});

describe('createProjectTabGrid - edit mode', () => {
  it('toggles drag/resize affordances and the root class with the mode', () => {
    const grid = build(layoutOf([]));

    grid.setEditMode(true);
    expect(grid.isEditMode()).toBe(true);
    expect(rootEl.classList.contains('edit-mode')).toBe(true);
    expect(h.grid?.moveArgs.at(-1)).toEqual([true, false]);
    expect(h.grid?.resizeArgs.at(-1)).toBe(true);

    grid.setEditMode(false);
    expect(grid.isEditMode()).toBe(false);
    expect(rootEl.classList.contains('edit-mode')).toBe(false);
    expect(h.grid?.moveArgs.at(-1)).toEqual([false, false]);
    expect(h.grid?.resizeArgs.at(-1)).toBe(false);
  });
});

describe('createProjectTabGrid - destroy', () => {
  it('destroys every instance, tears the grid down and cancels a pending change', () => {
    const grid = build(layoutOf([widget('a', 'readiness'), widget('b', 'sessions')]));
    onChange.mockClear();
    fireGridChange();

    grid.destroy();

    expect(h.instances.map((i) => i.destroy)).toHaveLength(2);
    expect(h.instances[0].destroy).toHaveBeenCalledTimes(1);
    expect(h.instances[1].destroy).toHaveBeenCalledTimes(1);
    expect(h.grid?.destroyArgs).toEqual([[false]]);

    vi.advanceTimersByTime(5000);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('is idempotent', () => {
    const grid = build(layoutOf([widget('a', 'readiness')]));
    grid.destroy();
    grid.destroy();
    expect(h.grid?.destroyArgs).toHaveLength(1);
  });
});