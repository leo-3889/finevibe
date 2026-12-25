// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ArchivedSession, ProviderId } from '../../../shared/types.js';

vi.mock('../../provider-availability.js', () => ({
  getProviderDisplayName: (id: string) => ({ claude: 'Claude Code', 'pi-bolt': 'Pi-Bolt', codex: 'Codex CLI' } as Record<string, string>)[id] ?? id,
  loadProviderAvailability: vi.fn(async () => {}),
  getProviderCapabilities: vi.fn(),
  hasMultipleAvailableProviders: vi.fn(() => false),
}));

import { appState, _resetForTesting } from '../../state.js';
import { getProjectTool, getProjectToolName, isToolRow } from './project-tool.js';

function row(name: string, providerId: ProviderId | undefined, extra: Partial<ArchivedSession> = {}): ArchivedSession {
  return {
    id: name,
    name,
    providerId: providerId as ProviderId,
    cliSessionId: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    closedAt: '2026-12-01T01:00:00.000Z',
    cost: null,
    ...extra,
  };
}

function setup(tool?: ProviderId, history: ArchivedSession[] = []): { projectId: string } {
  _resetForTesting();
  document.body.innerHTML = '';
  (window as unknown as { finevibe: unknown }).finevibe = {
    store: { load: vi.fn(async () => null), save: vi.fn() },
  };
  const project = appState.addProject('Test', '/test');
  project.defaultProvider = tool;
  project.sessionHistory = history;
  return { projectId: project.id };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('project-tool', () => {
  it("uses the project's tool, else the global default, else Claude Code", () => {
    const host = setup('pi-bolt');
    expect(getProjectTool(host.projectId)).toBe('pi-bolt');
    expect(getProjectToolName(host.projectId)).toBe('Pi-Bolt');

    appState.projects[0].defaultProvider = undefined;
    appState.preferences.defaultProvider = 'codex';
    expect(getProjectTool(host.projectId)).toBe('codex');

    appState.preferences.defaultProvider = undefined;
    expect(getProjectTool('no-such-project')).toBe('claude');
  });

  it('treats a history row without a provider as a Claude Code row (the pre-multi-provider default)', () => {
    expect(isToolRow(row('legacy', undefined), 'claude')).toBe(true);
    expect(isToolRow(row('legacy', undefined), 'pi')).toBe(false);
    expect(isToolRow(row('bolt', 'pi-bolt'), 'pi-bolt')).toBe(true);
  });
});