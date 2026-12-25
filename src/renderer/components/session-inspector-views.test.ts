// @vitest-environment jsdom
// session-inspector-views.ts renders three inspector panes (Costs / Tools /
// Context) from the aggregated session-inspector-state. The aggregation itself
// has its own suite; these tests stand in canned aggregates and assert what the
// panes decide: which summary numbers get picked out of the event stream, how
// cost deltas are attributed to the tool call that caused them, which columns
// the provider capabilities allow, and when the SVG history chart appears.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContextDataPoint, InspectorEvent, InspectorEventType, ToolUsageStats } from '../../shared/types.js';

const h = vi.hoisted(() => ({
  events: [] as InspectorEvent[],
  stats: [] as ToolUsageStats[],
  history: [] as ContextDataPoint[],
  deltas: [] as { index: number; delta: number }[],
  caps: undefined as Record<string, unknown> | undefined,
  providerId: 'claude',
  displayName: 'Claude Code',
  resumed: false,
}));

vi.mock('../state.js', () => ({
  appState: {
    get activeProject() {
      return { sessions: [{ id: 's1', providerId: h.providerId, type: 'cli' }] };
    },
  },
}));
vi.mock('./terminal-pane.js', () => ({ getTerminalInstance: () => (h.resumed ? { wasResumed: true } : null) }));
vi.mock('../provider-availability.js', () => ({
  getProviderCapabilities: () => h.caps,
  getProviderDisplayName: () => h.displayName,
}));
vi.mock('../session-inspector-state.js', () => ({
  getEvents: () => h.events,
  getToolStats: () => h.stats,
  getContextHistory: () => h.history,
  getCostDeltas: () => h.deltas,
}));

import { renderCosts, renderTools, renderContext } from './session-inspector-views.js';
import { inspectorState } from './session-inspector-state-ui.js';

function ev(type: InspectorEventType, extra: Partial<InspectorEvent> = {}): InspectorEvent {
  return { type, timestamp: 0, hookEvent: type, ...extra };
}

function container(): HTMLElement {
  const el = document.createElement('div');
  document.body.appendChild(el);
  return el;
}

function rows(el: HTMLElement): string[] {
  // Per-cell join: renderCosts builds its rows with textContent (no
  // inter-cell whitespace text nodes), renderTools still uses an innerHTML
  // template (whitespace collapses to one space per cell boundary).
  return [...el.querySelectorAll('tbody tr')].map((tr) =>
    [...tr.querySelectorAll('td')]
      .map((td) => (td.textContent ?? '').replace(/\s+/g, ' ').trim())
      .join(' '),
  );
}

beforeEach(() => {
  h.events = [];
  h.stats = [];
  h.history = [];
  h.deltas = [];
  h.caps = undefined;
  h.providerId = 'claude';
  h.displayName = 'Claude Code';
  h.resumed = false;
  inspectorState.inspectedSessionId = 's1';
});

describe('renderCosts', () => {
  it('stops with the unsupported guard when the provider has no cost tracking', () => {
    h.caps = { costTracking: false };
    const el = container();
    renderCosts(el);
    expect(el.textContent).toContain('Cost tracking is not supported for Claude Code sessions');
    expect(el.querySelector('table')).toBeNull();
  });

  it('shows the empty state when the session has no events', () => {
    const el = container();
    renderCosts(el);
    expect(el.querySelector('.inspector-empty')?.textContent).toBe('No events yet');
  });

  it('reads the totals from the newest snapshots, walking backwards', () => {
    h.events = [
      ev('user_prompt', { cost_snapshot: { total_cost_usd: 1, total_duration_ms: 0 } }),
      ev('tool_use', { cost_snapshot: { total_cost_usd: 2, total_duration_ms: 0 } }),
      // Newest event carries no snapshot; the scan must fall through to the one before.
      ev('stop', { context_snapshot: { total_tokens: 2500, context_window_size: 8000, used_percentage: 30 } }),
    ];
    const el = container();
    renderCosts(el);

    const values = [...el.querySelectorAll('.inspector-summary-value')].map((n) => n.textContent);
    expect(values).toEqual(['$2.0000', '3K']);
  });

  it('attributes each cost delta to the nearest preceding tool call', () => {
    h.events = [
      ev('tool_use', { tool_name: 'Bash' }),
      ev('status_update', { cost_snapshot: { total_cost_usd: 0.5, total_duration_ms: 0 } }),
      ev('tool_use', { tool_name: 'Read' }),
      ev('status_update', { cost_snapshot: { total_cost_usd: 1.25, total_duration_ms: 0 } }),
    ];
    h.deltas = [
      { index: 1, delta: 0.5 },
      { index: 3, delta: 0.75 },
    ];
    const el = container();
    renderCosts(el);

    expect(rows(el)).toEqual([
      '1 Tool Bash +$0.5000 $0.5000',
      '3 Tool Read +$0.7500 $1.2500',
    ]);
  });

  it('sums several deltas onto the one tool call they follow', () => {
    h.events = [
      ev('tool_use', { tool_name: 'Bash' }),
      ev('status_update', { cost_snapshot: { total_cost_usd: 0.5, total_duration_ms: 0 } }),
      ev('status_update', { cost_snapshot: { total_cost_usd: 1.25, total_duration_ms: 0 } }),
    ];
    h.deltas = [
      { index: 1, delta: 0.5 },
      { index: 2, delta: 0.75 },
    ];
    const el = container();
    renderCosts(el);

    expect(rows(el)).toEqual(['1 Tool Bash +$1.2500 $1.2500']);
  });

  it('skips deltas with no preceding tool event and rows that carry no cost at all', () => {
    h.events = [
      ev('status_update', { cost_snapshot: { total_cost_usd: 0, total_duration_ms: 0 } }),
      ev('status_update', { cost_snapshot: { total_cost_usd: 3, total_duration_ms: 0 } }),
      ev('tool_failure', { tool_name: 'Grep' }),
      ev('status_update', { cost_snapshot: { total_cost_usd: 4, total_duration_ms: 0 } }),
    ];
    h.deltas = [
      { index: 0, delta: 0 }, // no preceding tool -> dropped
      { index: 1, delta: 3 }, // no preceding tool -> dropped
      { index: 3, delta: 1 }, // attributed to the failure
    ];
    const el = container();
    renderCosts(el);

    expect(rows(el)).toEqual(['3 Failure Grep +$1.0000 $4.0000']);
  });

  it('renders a dash for a tool call with no name and escapes the tool name', () => {
    h.events = [
      ev('tool_use'),
      ev('status_update', { cost_snapshot: { total_cost_usd: 1, total_duration_ms: 0 } }),
    ];
    h.deltas = [{ index: 1, delta: 1 }];
    const el = container();
    renderCosts(el);
    expect(rows(el)).toEqual(['1 Tool - +$1.0000 $1.0000']);

    const el2 = container();
    h.events = [ev('tool_use', { tool_name: '<img src=x onerror=alert(1)>' })];
    h.deltas = [{ index: 0, delta: 0.0001 }];
    h.events.push(ev('status_update', { cost_snapshot: { total_cost_usd: 0.0001, total_duration_ms: 0 } }));
    h.deltas = [{ index: 1, delta: 0.0001 }];
    renderCosts(el2);
    expect(el2.querySelector('tbody img')).toBeNull();
    expect(el2.querySelector('tbody')!.textContent).toContain('<img src=x onerror=alert(1)>');
  });
});

describe('renderTools', () => {
  it('shows the empty state when no tool was called', () => {
    const el = container();
    renderTools(el);
    expect(el.querySelector('.inspector-empty')?.textContent).toBe('No tool calls yet');
  });

  it('renders calls, failures, rate and cost per tool', () => {
    h.stats = [
      { tool_name: 'Bash', calls: 8, failures: 2, totalCost: 1.5 },
      { tool_name: 'Read', calls: 4, failures: 0, totalCost: 0.25 },
    ];
    const el = container();
    renderTools(el);

    expect(el.querySelector('thead')!.textContent).toContain('Cost');
    expect(rows(el)).toEqual(['Bash 8 2 25% $1.5000', 'Read 4 0 0% $0.2500']);
  });

  it('reports a zero rate for a tool that was never called successfully', () => {
    h.stats = [{ tool_name: 'Bash', calls: 0, failures: 0, totalCost: 0 }];
    const el = container();
    renderTools(el);
    expect(rows(el)).toEqual(['Bash 0 0 0% $0.0000']);
  });

  it('drops the cost column when the provider reports no cost tracking', () => {
    h.caps = { costTracking: false };
    h.stats = [{ tool_name: 'Bash', calls: 1, failures: 0, totalCost: 1.5 }];
    const el = container();
    renderTools(el);

    expect(el.querySelector('thead')!.textContent).not.toContain('Cost');
    expect(el.querySelectorAll('tbody tr td')).toHaveLength(4);
    expect(el.textContent).not.toContain('$');
  });

  it('charts the ten busiest tools, scaled against the busiest one', () => {
    h.stats = Array.from({ length: 12 }, (_, i) => ({
      tool_name: `t${i}`,
      calls: 10 - i,
      failures: 0,
      totalCost: 0,
    }));
    const el = container();
    renderTools(el);

    const bars = [...el.querySelectorAll<HTMLElement>('.inspector-bar-row')];
    expect(bars).toHaveLength(10);
    expect(bars[0].querySelector<HTMLElement>('.inspector-bar-fill')!.style.width).toBe('100%');
    expect(bars[1].querySelector<HTMLElement>('.inspector-bar-fill')!.style.width).toBe('90%');
    expect(bars.at(-1)!.querySelector('.inspector-bar-label')!.textContent).toBe('t9');
  });

  it('escapes tool names in the table and the chart', () => {
    h.stats = [{ tool_name: '<b>x</b>', calls: 1, failures: 0, totalCost: 0 }];
    const el = container();
    renderTools(el);
    expect(el.querySelector('b')).toBeNull();
    expect(el.textContent).toContain('<b>x</b>');
  });
});

describe('renderContext', () => {
  it('stops with the unsupported guard when the provider has no context tracking', () => {
    h.caps = { contextWindow: false };
    const el = container();
    renderContext(el);
    expect(el.textContent).toContain('Context window tracking is not supported for Claude Code sessions');
    expect(el.querySelector('.inspector-context-gauge')).toBeNull();
  });

  it('shows the empty state when there is no context data', () => {
    const el = container();
    renderContext(el);
    expect(el.querySelector('.inspector-empty')?.textContent).toBe('No context data yet');
  });

  it('colors the gauge by usage band and skips the chart for a single sample', () => {
    h.history = [{ timestamp: 1000, usedPercentage: 95, totalTokens: 1500 }];
    const el = container();
    renderContext(el);

    const fill = el.querySelector<HTMLElement>('.inspector-gauge-fill')!;
    expect(fill.style.width).toBe('95%');
    expect(fill.style.background).toBe('var(--accent)');
    expect(el.querySelector('.inspector-gauge-text')!.textContent).toContain('95.0% · 2K tokens');
    expect(el.querySelector('svg')).toBeNull();
  });

  it('uses the warning and ok colors below the accent band', () => {
    h.history = [{ timestamp: 1, usedPercentage: 75, totalTokens: 10 }];
    const warn = container();
    renderContext(warn);
    // jsdom normalizes the hex literals to rgb() on read-back.
    expect(warn.querySelector<HTMLElement>('.inspector-gauge-fill')!.style.background).toBe('rgb(244, 180, 0)');

    h.history = [{ timestamp: 1, usedPercentage: 10, totalTokens: 10 }];
    const ok = container();
    renderContext(ok);
    expect(ok.querySelector<HTMLElement>('.inspector-gauge-fill')!.style.background).toBe('rgb(52, 168, 83)');
  });

  it('draws the history chart with an area, a line and time labels once two samples exist', () => {
    h.history = [
      { timestamp: 0, usedPercentage: 10, totalTokens: 100 },
      { timestamp: 120_000, usedPercentage: 50, totalTokens: 500 },
    ];
    const el = container();
    renderContext(el);

    const svg = el.querySelector('svg.inspector-context-chart');
    expect(svg).not.toBeNull();
    expect(svg!.getAttribute('viewBox')).toBe('0 0 320 160');
    // Two samples two minutes apart: 0m -> 1m -> 2m.
    const labels = [...svg!.querySelectorAll('text')].map((t) => t.textContent);
    expect(labels).toContain('0m');
    expect(labels).toContain('1m');
    expect(labels).toContain('2m');

    const pts = (svg!.querySelector('polyline')!.getAttribute('points') ?? '').split(' ').map((p) => p.split(',').map(Number));
    expect(pts).toHaveLength(2);
    // Oldest sample first; rising usage plots further up the chart.
    expect(pts[0][0]).toBeLessThan(pts[1][0]);
    expect(pts[0][1]).toBeGreaterThan(pts[1][1]);
    // The area fill closes the line back down to the baseline at both ends.
    const area = (svg!.querySelector('polygon')!.getAttribute('points') ?? '').split(' ').map((p) => p.split(',').map(Number));
    expect(area).toHaveLength(4);
    expect(area[0][1]).toBe(area[3][1]);
    expect(area[3][0]).toBe(pts[1][0]);
  });

  it('does not divide by zero when every sample shares a timestamp', () => {
    h.history = [
      { timestamp: 5, usedPercentage: 20, totalTokens: 1 },
      { timestamp: 5, usedPercentage: 40, totalTokens: 2 },
    ];
    const el = container();
    renderContext(el);
    const svg = el.querySelector('svg')!;
    // Same instant => the fallback range of 1 keeps the samples on one edge
    // instead of producing NaN coordinates.
    const pts = (svg.querySelector('polyline')!.getAttribute('points') ?? '').split(' ').map((p) => p.split(',').map(Number));
    expect(pts.flat().every((n) => Number.isFinite(n))).toBe(true);
    expect(pts[0][0]).toBe(pts[1][0]);
    expect(pts[0][1]).toBeGreaterThan(pts[1][1]);
  });
});