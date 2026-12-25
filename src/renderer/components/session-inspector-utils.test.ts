// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';

vi.mock('../shortcuts.js', () => ({
  shortcutManager: { matchesAnyShortcut: () => false },
}));

vi.mock('./terminal-context-menu.js', () => ({
  showTerminalContextMenu: vi.fn(),
}));

import { createToolInputEl, formatRelativeTime, isMcpToolEvent, badgeLabel, parseMcpToolName } from './session-inspector-utils.js';

describe('parseMcpToolName', () => {
  it('parses Claude MCP tool names into server and tool labels', () => {
    expect(parseMcpToolName('mcp__memory__create_entities')).toEqual({
      rawToolName: 'mcp__memory__create_entities',
      server: 'memory',
      tool: 'create_entities',
      displayLabel: 'memory / create_entities',
    });
  });

  it('returns null for non-MCP or malformed tool names', () => {
    expect(parseMcpToolName('Bash')).toBeNull();
    expect(parseMcpToolName('mcp__memory')).toBeNull();
    expect(parseMcpToolName('mcp____tool')).toBeNull();
  });
});

describe('isMcpToolEvent', () => {
  it('only marks documented Claude tool hook event types as MCP tool events', () => {
    expect(isMcpToolEvent({ type: 'pre_tool_use', tool_name: 'mcp__github__search_repositories' })).toBe(true);
    expect(isMcpToolEvent({ type: 'permission_request', tool_name: 'mcp__github__search_repositories' })).toBe(true);
    expect(isMcpToolEvent({ type: 'permission_denied', tool_name: 'mcp__github__search_repositories' })).toBe(true);
    expect(isMcpToolEvent({ type: 'session_start', tool_name: 'mcp__github__search_repositories' })).toBe(false);
    expect(isMcpToolEvent({ type: 'tool_use', tool_name: 'Bash' })).toBe(false);
  });
});

// C5R-09: the 2000-char preview slice must not end mid astral-plane pair —
// the lone high surrogate renders as U+FFFD (the intent chunkByUtf8Bytes
// documents for the byte-slicing path).
describe('createToolInputEl truncation', () => {
  it('drops a high surrogate split at the 2000-char boundary', () => {
    // JSON.stringify adds quotes: 1 + 1998 pad + high surrogate at index 1999.
    const el = createToolInputEl('x'.repeat(1998) + '\u{1F600}');
    const text = el.textContent ?? '';
    expect(text.length).toBeLessThanOrEqual(2000 + 4);
    expect(text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(text.endsWith('\n...')).toBe(true);
  });

  it('leaves short inputs untouched', () => {
    const el = createToolInputEl({ a: 1 });
    expect(el.textContent).toBe(JSON.stringify({ a: 1 }, null, 2));
  });
});

// OPEN-129: durations past an hour must not grow unbounded minutes.
describe('formatRelativeTime', () => {
  it('formats sub-hour durations as mm:ss', () => {
    expect(formatRelativeTime(0)).toBe('00:00');
    expect(formatRelativeTime(65_000)).toBe('01:05');
  });

  it('adds an hours branch past 59 minutes', () => {
    expect(formatRelativeTime(3_600_000)).toBe('1:00:00');
    expect(formatRelativeTime(3_665_000)).toBe('1:01:05');
  });
});

// OPEN-123: badgeLabel returns the raw string; escaping belongs to the call
// sites -- session-inspector-timeline.ts renders it via textContent, and the
// cost table in session-inspector-views.ts builds its rows with textContent
// as well (the event type is a narrowed InspectorEventType union). The
// default must therefore stay un-escaped.
describe('badgeLabel', () => {
  it('returns the raw type for unknown event types', () => {
    expect(badgeLabel('some_future_event')).toBe('some_future_event');
  });

  it('maps known types to their short labels', () => {
    expect(badgeLabel('user_prompt')).toBe('Prompt');
  });
});
