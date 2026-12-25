// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Profile, TeamMember } from '../../../shared/types.js';

let projectsVal: Array<Record<string, unknown>> = [];
let activeProjectVal: Record<string, unknown> | undefined;
let profilesVal: Profile[] = [];
let prefsVal: Record<string, unknown> = {};
let membersVal: TeamMember[] = [];
let matchesToolVal = true;

function member(over: Partial<TeamMember> = {}): TeamMember {
  return {
    id: 'm1',
    name: 'CMO',
    role: 'Marketing',
    systemPrompt: 'You are the CMO.',
    source: 'custom',
    createdAt: 0,
    updatedAt: 0,
    ...over,
  };
}

const setProjectDefaultPersona = vi.fn((projectId: string, personaId: string | undefined) => {
  const project = projectsVal.find((p) => p.id === projectId);
  if (!project) return;
  if (personaId) project['defaultPersonaId'] = personaId;
  else delete project['defaultPersonaId'];
});

const getProjectDefaultPersonaMember = vi.fn((projectId: string): TeamMember | undefined => {
  const project = projectsVal.find((p) => p.id === projectId);
  const id = project?.['defaultPersonaId'];
  if (typeof id !== 'string' || !matchesToolVal) return undefined;
  return membersVal.find((m) => m.id === id);
});

vi.mock('../../state.js', () => ({
  appState: {
    get projects() { return projectsVal; },
    get activeProject() { return activeProjectVal; },
    get profiles() { return profilesVal; },
    get preferences() { return prefsVal; },
    getTeamMembers: () => membersVal,
    getProjectDefaultPersonaMember,
    setProjectDefaultPersona,
  },
}));

vi.mock('../../state/team-state.js', () => ({
  resolvePinnedTeamProfile: () => undefined,
  memberMatchesProjectTool: () => matchesToolVal,
}));

vi.mock('../project-tab/project-tool.js', () => ({
  getProjectTool: () => 'claude',
  getProjectToolName: () => 'Claude',
}));

vi.mock('../../provider-availability.js', () => ({
  getTeamCapableProviderIds: () => new Set(['claude']),
  getProviderDisplayName: (id: string) => id,
}));

vi.mock('../../i18n.js', () => ({
  t: (key: string, vars?: Record<string, string>) =>
    vars ? `${key}:${Object.values(vars).join(',')}` : key,
}));

vi.mock('../modal.js', () => ({ showConfirmModal: vi.fn() }));
vi.mock('./member-modal.js', () => ({ showTeamMemberModal: vi.fn() }));
vi.mock('./member-sessions-modal.js', () => ({ showMemberSessionsModal: vi.fn() }));
vi.mock('./chat-control.js', () => ({
  buildTeamChatControl: () => {
    const el = document.createElement('div');
    el.className = 'chat-stub';
    return el;
  },
}));

const { createMemberCard } = await import('./member-card.js');
const { renderTeam } = await import('./team-view.js');

beforeEach(() => {
  vi.clearAllMocks();
  document.body.innerHTML = '';
  matchesToolVal = true;
  membersVal = [];
  profilesVal = [];
  prefsVal = {};
  activeProjectVal = { id: 'p1', name: 'P', path: '/p', sessions: [], defaultProvider: 'claude' };
  projectsVal = [activeProjectVal];
});

describe('member card project default persona', () => {
  it('marks the current default and toggles Clear default', () => {
    const m = member();
    membersVal = [m];
    activeProjectVal!['defaultPersonaId'] = m.id;
    const card = createMemberCard(m, 'p1');

    const badge = card.querySelector('.team-card-default-badge');
    expect(badge?.textContent).toBe('team.card.defaultBadge');
    const btn = card.querySelector<HTMLButtonElement>('.team-card-default-btn')!;
    expect(btn.textContent).toBe('team.card.clearDefaultButton');
    expect(btn.disabled).toBe(false);

    btn.dispatchEvent(new Event('click'));
    expect(setProjectDefaultPersona).toHaveBeenCalledWith('p1', undefined);
  });

  it('offers Set as default for a matching non-default member', () => {
    const m = member();
    membersVal = [m];
    const card = createMemberCard(m, 'p1');

    expect(card.querySelector('.team-card-default-badge')).toBeNull();
    const btn = card.querySelector<HTMLButtonElement>('.team-card-default-btn')!;
    expect(btn.textContent).toBe('team.card.setDefaultButton');
    btn.dispatchEvent(new Event('click'));
    expect(setProjectDefaultPersona).toHaveBeenCalledWith('p1', m.id);
  });

  it('disables Set as default with a tool tooltip for an incompatible member', () => {
    matchesToolVal = false;
    const m = member();
    membersVal = [m];
    const card = createMemberCard(m, 'p1');

    const btn = card.querySelector<HTMLButtonElement>('.team-card-default-btn')!;
    expect(btn.disabled).toBe(true);
    expect(btn.title).toBe('team.card.defaultUnsupportedTooltip:Claude');
    btn.dispatchEvent(new Event('click'));
    expect(setProjectDefaultPersona).not.toHaveBeenCalled();
  });

  it('keeps Clear default usable, with the tool tooltip, when the stored default no longer matches the tool', () => {
    matchesToolVal = false;
    const m = member();
    membersVal = [m];
    activeProjectVal!['defaultPersonaId'] = m.id;
    const card = createMemberCard(m, 'p1');

    const btn = card.querySelector<HTMLButtonElement>('.team-card-default-btn')!;
    // A stored-but-incompatible default stays clearable: the pin outlived a
    // tool switch, and only the user (or removeTeamMember) untangles it.
    expect(btn.textContent).toBe('team.card.clearDefaultButton');
    expect(btn.disabled).toBe(false);
    expect(btn.title).toBe('team.card.defaultUnsupportedTooltip:Claude');
    btn.dispatchEvent(new Event('click'));
    expect(setProjectDefaultPersona).toHaveBeenCalledWith('p1', undefined);
  });
});

describe('team view header default persona', () => {
  it('shows the active default persona name, then None after it is cleared', () => {
    const m = member();
    membersVal = [m];
    activeProjectVal!['defaultPersonaId'] = m.id;
    const container = document.createElement('div');
    renderTeam(container);

    expect(container.querySelector('.team-header-default')?.textContent).toBe('team.header.defaultPersona:CMO');

    delete activeProjectVal!['defaultPersonaId'];
    renderTeam(container);
    expect(container.querySelector('.team-header-default')?.textContent).toBe('team.header.defaultNone');
  });
});
