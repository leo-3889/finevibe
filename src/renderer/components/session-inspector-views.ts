import { getEvents, getToolStats, getContextHistory, getCostDeltas } from '../session-inspector-state.js';
import type { InspectorEventType } from '../../shared/types.js';
import { getProviderCapabilities } from '../provider-availability.js';
import { inspectorState } from './session-inspector-state-ui.js';
import {
  emptyMessage,
  formatTokenCount,
  badgeLabel,
  escapeHtml,
  renderUnsupportedGuard,
  getInspectedProviderId,
} from './session-inspector-utils.js';
import { t } from '../i18n.js';

// --- Costs View ---

export function renderCosts(container: HTMLElement): void {
  if (renderUnsupportedGuard(container, 'costTracking', t('sessionInspector.costTracking'))) return;

  const events = getEvents(inspectorState.inspectedSessionId!);

  if (events.length === 0) {
    // pi-lens-ignore: no-inner-html — static markup; locale strings and numbers only
    container.innerHTML = `<div class="inspector-empty">${emptyMessage('events')}</div>`;
    return;
  }

  // Summary bar — scan backwards without copying the array.
  // OPEN-124: found flags, not 0-value sentinels — a genuine zero-cost or
  // zero-token snapshot is indistinguishable from "not found" otherwise.
  let totalCost = 0;
  let totalTokens = 0;
  let foundCost = false;
  let foundTokens = false;
  for (let i = events.length - 1; i >= 0; i--) {
    if (!foundCost && events[i].cost_snapshot) {
      totalCost = events[i].cost_snapshot!.total_cost_usd;
      foundCost = true;
    }
    if (!foundTokens && events[i].context_snapshot) {
      totalTokens = events[i].context_snapshot!.total_tokens;
      foundTokens = true;
    }
    if (foundCost && foundTokens) break;
  }

  const summary = document.createElement('div');
  summary.className = 'inspector-summary';
  // pi-lens-ignore: no-inner-html — static markup; locale labels and numbers only
  summary.innerHTML = `
    <div class="inspector-summary-item"><span class="inspector-summary-label">${t('sessionInspector.totalCost')}</span><span class="inspector-summary-value">$${totalCost.toFixed(4)}</span></div>
    <div class="inspector-summary-item"><span class="inspector-summary-label">${t('sessionInspector.totalTokens')}</span><span class="inspector-summary-value">${formatTokenCount(totalTokens)}</span></div>
  `;
  container.appendChild(summary);

  // Cost table
  const table = document.createElement('table');
  table.className = 'inspector-table';
  // pi-lens-ignore: no-inner-html — static header row; locale labels only
  table.innerHTML = `<thead><tr><th>#</th><th>${t('sessionInspector.colEvent')}</th><th>${t('sessionInspector.colTool')}</th><th>${t('sessionInspector.colCostDelta')}</th><th>${t('sessionInspector.colCumulative')}</th></tr></thead>`;
  const tbody = document.createElement('tbody');

  // Attribute each cost delta to the nearest preceding tool event,
  // since cost snapshots live on synthetic status_update events.
  const costDeltas = getCostDeltas(inspectorState.inspectedSessionId!);
  const toolRows: { index: number; type: InspectorEventType; tool: string | undefined; delta: number; cumulative: number }[] = [];
  const toolRowByIndex = new Map<number, typeof toolRows[number]>();

  for (const { index, delta } of costDeltas) {
    for (let j = index - 1; j >= 0; j--) {
      const t = events[j].type;
      if (t === 'tool_use' || t === 'tool_failure') {
        let row = toolRowByIndex.get(j);
        if (!row) {
          row = { index: j, type: t, tool: events[j].tool_name, delta: 0, cumulative: 0 };
          toolRows.push(row);
          toolRowByIndex.set(j, row);
        }
        row.delta += delta;
        row.cumulative = events[index].cost_snapshot!.total_cost_usd;
        break;
      }
    }
  }

  for (const row of toolRows) {
    if (row.delta === 0 && row.cumulative === 0) continue;
    const tr = document.createElement('tr');
    // OPEN-123/PA-34: built with textContent, not innerHTML -- badgeLabel and
    // the tool name need no escaping in a text sink, and the numerics are
    // toFixed output. EN rendering is byte-identical to the old template.
    const cellTexts = [
      String(row.index + 1),
      badgeLabel(row.type),
      row.tool || '-',
      `+$${row.delta.toFixed(4)}`,
      `$${row.cumulative.toFixed(4)}`,
    ];
    for (const text of cellTexts) {
      const td = document.createElement('td');
      td.textContent = text;
      tr.appendChild(td);
    }
    tbody.appendChild(tr);
  }

  table.appendChild(tbody);
  container.appendChild(table);
}

// --- Tools View ---

export function renderTools(container: HTMLElement): void {
  const stats = getToolStats(inspectorState.inspectedSessionId!);

  if (stats.length === 0) {
    // pi-lens-ignore: no-inner-html — static markup; locale string only
    container.innerHTML = `<div class="inspector-empty">${emptyMessage('toolCalls')}</div>`;
    return;
  }

  const caps = getProviderCapabilities(getInspectedProviderId());
  const showCost = caps?.costTracking !== false;

  const table = document.createElement('table');
  table.className = 'inspector-table';
  // pi-lens-ignore: no-inner-html — static header row; locale labels only
  table.innerHTML = `<thead><tr><th>${t('sessionInspector.colTool')}</th><th>${t('sessionInspector.colCalls')}</th><th>${t('sessionInspector.colFailures')}</th><th>${t('sessionInspector.colRate')}</th>${showCost ? `<th>${t('sessionInspector.colCost')}</th>` : ''}</tr></thead>`;
  const tbody = document.createElement('tbody');

  for (const s of stats) {
    const tr = document.createElement('tr');
    const rate = s.calls > 0 ? ((s.failures / s.calls) * 100).toFixed(0) : '0';
    // pi-lens-ignore: no-inner-html — tool name escaped; numerics are fixed numeric output
    tr.innerHTML = `
      <td>${escapeHtml(s.tool_name)}</td>
      <td>${s.calls}</td>
      <td>${s.failures}</td>
      <td>${rate}%</td>
      ${showCost ? `<td>$${s.totalCost.toFixed(4)}</td>` : ''}
    `;
    tbody.appendChild(tr);
  }

  table.appendChild(tbody);
  container.appendChild(table);

  // Bar chart for top 10 tools
  const maxCalls = stats[0]?.calls ?? 1;
  const chart = document.createElement('div');
  chart.className = 'inspector-bar-chart';

  for (const s of stats.slice(0, 10)) {
    const bar = document.createElement('div');
    bar.className = 'inspector-bar-row';
    const pct = (s.calls / maxCalls) * 100;
    // pi-lens-ignore: no-inner-html — tool name escaped; width is numeric percentage
    bar.innerHTML = `
      <span class="inspector-bar-label">${escapeHtml(s.tool_name)}</span>
      <div class="inspector-bar-track">
        <div class="inspector-bar-fill" style="width: ${pct}%"></div>
      </div>
      <span class="inspector-bar-count">${s.calls}</span>
    `;
    chart.appendChild(bar);
  }

  container.appendChild(chart);
}

// --- Context View ---

export function renderContext(container: HTMLElement): void {
  if (renderUnsupportedGuard(container, 'contextWindow', t('sessionInspector.contextWindowTracking'))) return;

  const history = getContextHistory(inspectorState.inspectedSessionId!);

  if (history.length === 0) {
    // pi-lens-ignore: no-inner-html — static markup; locale string only
    container.innerHTML = `<div class="inspector-empty">${emptyMessage('contextData')}</div>`;
    return;
  }

  const latest = history[history.length - 1];

  // Current gauge
  const gauge = document.createElement('div');
  gauge.className = 'inspector-context-gauge';
  const pct = latest.usedPercentage;
  const color = pct >= 90 ? 'var(--accent)' : pct >= 70 ? '#f4b400' : '#34a853';
  // pi-lens-ignore: no-inner-html — static gauge markup; locale label and numbers only
  gauge.innerHTML = `
    <div class="inspector-gauge-label">${t('sessionInspector.contextWindowUsage')}</div>
    <div class="inspector-gauge-bar">
      <div class="inspector-gauge-fill" style="width: ${pct}%; background: ${color}"></div>
    </div>
    <div class="inspector-gauge-text">${pct.toFixed(1)}% &middot; ${formatTokenCount(latest.totalTokens)} ${t('sessionInspector.tokensUnit')}</div>
  `;
  container.appendChild(gauge);

  // History SVG chart
  if (history.length >= 2) {
    const svgWidth = 320;
    const svgHeight = 160;
    const padding = { top: 10, right: 10, bottom: 25, left: 35 };
    const chartW = svgWidth - padding.left - padding.right;
    const chartH = svgHeight - padding.top - padding.bottom;

    const minTime = history[0].timestamp;
    const maxTime = history[history.length - 1].timestamp;
    const timeRange = maxTime - minTime || 1;

    const points = history.map(p => {
      const x = padding.left + ((p.timestamp - minTime) / timeRange) * chartW;
      const y = padding.top + chartH - (p.usedPercentage / 100) * chartH;
      return { x, y };
    });

    const polylinePoints = points.map(p => `${p.x},${p.y}`).join(' ');
    const areaPoints = `${padding.left},${padding.top + chartH} ` + polylinePoints + ` ${points[points.length - 1].x},${padding.top + chartH}`;

    // Time labels
    const durationMin = (maxTime - minTime) / 60000;
    const midLabel = (durationMin / 2).toFixed(0) + 'm';
    const endLabel = durationMin.toFixed(0) + 'm';

    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', `0 0 ${svgWidth} ${svgHeight}`);
    svg.setAttribute('class', 'inspector-context-chart');
    // pi-lens-ignore: no-inner-html — static SVG markup; chart coordinates are numeric
    svg.innerHTML = `
      <!-- Warning bands -->
      <rect x="${padding.left}" y="${padding.top}" width="${chartW}" height="${chartH * 0.05}" fill="rgba(233,69,96,0.1)" />
      <rect x="${padding.left}" y="${padding.top + chartH * 0.05}" width="${chartW}" height="${chartH * 0.15}" fill="rgba(244,180,0,0.08)" />
      <!-- Threshold lines -->
      <line x1="${padding.left}" y1="${padding.top + chartH * 0.05}" x2="${padding.left + chartW}" y2="${padding.top + chartH * 0.05}" stroke="var(--accent)" stroke-width="0.5" stroke-dasharray="3,3" opacity="0.5" />
      <line x1="${padding.left}" y1="${padding.top + chartH * 0.2}" x2="${padding.left + chartW}" y2="${padding.top + chartH * 0.2}" stroke="#f4b400" stroke-width="0.5" stroke-dasharray="3,3" opacity="0.5" />
      <!-- Area fill -->
      <polygon points="${areaPoints}" fill="rgba(66,133,244,0.15)" />
      <!-- Line -->
      <polyline points="${polylinePoints}" fill="none" stroke="#4285f4" stroke-width="1.5" />
      <!-- Y-axis labels -->
      <text x="${padding.left - 4}" y="${padding.top + 4}" fill="var(--text-muted)" font-size="9" text-anchor="end">100%</text>
      <text x="${padding.left - 4}" y="${padding.top + chartH * 0.2 + 3}" fill="var(--text-muted)" font-size="9" text-anchor="end">80%</text>
      <text x="${padding.left - 4}" y="${padding.top + chartH * 0.5 + 3}" fill="var(--text-muted)" font-size="9" text-anchor="end">50%</text>
      <text x="${padding.left - 4}" y="${padding.top + chartH}" fill="var(--text-muted)" font-size="9" text-anchor="end">0%</text>
      <!-- X-axis labels -->
      <text x="${padding.left}" y="${svgHeight - 4}" fill="var(--text-muted)" font-size="9" text-anchor="start">0m</text>
      <text x="${padding.left + chartW / 2}" y="${svgHeight - 4}" fill="var(--text-muted)" font-size="9" text-anchor="middle">${midLabel}</text>
      <text x="${padding.left + chartW}" y="${svgHeight - 4}" fill="var(--text-muted)" font-size="9" text-anchor="end">${endLabel}</text>
    `;
    container.appendChild(svg);
  }
}
