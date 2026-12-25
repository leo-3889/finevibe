// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FieldDef, ModalOptions } from '../modal.js';

// The real modal.ts grabs the shared overlay at module load; mirror
// index.html's #modal-overlay skeleton (same pattern as modal.test.ts).
document.body.innerHTML = `
  <div id="modal-overlay" class="hidden">
    <div class="modal">
      <div id="modal-title"></div>
      <div id="modal-body"></div>
      <div id="modal-actions">
        <button id="modal-cancel" class="btn-secondary">Cancel</button>
        <button id="modal-confirm" class="btn-primary">Create</button>
      </div>
    </div>
  </div>`;

vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
  cb(0);
  return 1;
});

interface FakeSession {
  id: string;
  name: string;
}
interface FakeMember {
  id: string;
  name: string;
  role: string;
  systemPrompt: string;
  profileId?: string;
}

let activeProjectVal: Record<string, unknown> | null = null;
let projectsVal: Array<Record<string, unknown>> = [];
let teamMembersVal: FakeMember[] = [];
let profilesVal: Array<{ id: string; name: string; providerId: string }> = [];
let prefsVal: Record<string, unknown> = {};

const addSession = vi.fn((): FakeSession => ({ id: 's-plain', name: 'plain' }));
const toggleSwarm = vi.fn();
const addMcpInspectorSession = vi.fn();
const startTeamChat = vi.fn((): FakeSession => ({ id: 's-team', name: 'CMO - Session 1' }));
const getTeamMemberById = vi.fn((id: string): FakeMember | undefined =>
  teamMembersVal.find((m) => m.id === id),
);
const getProjectDefaultPersonaMember = vi.fn((projectId: string): FakeMember | undefined => {
  const p = projectsVal.find((x) => x.id === projectId);
  const id = p?.['defaultPersonaId'];
  if (typeof id !== 'string') return undefined;
  return teamMembersVal.find((m) => m.id === id);
});
const setProjectDefaultPersona = vi.fn((projectId: string, personaId: string | undefined) => {
  const p = projectsVal.find((x) => x.id === projectId);
  if (!p) return;
  if (personaId) p['defaultPersonaId'] = personaId;
  else delete p['defaultPersonaId'];
});

vi.mock('../../state.js', () => ({
  appState: {
    get activeProject() { return activeProjectVal; },
    get projects() { return projectsVal; },
    get team() { return { members: teamMembersVal }; },
    get profiles() { return profilesVal; },
    get preferences() { return prefsVal; },
    addSession,
    startTeamChat,
    getTeamMemberById,
    getProjectDefaultPersonaMember,
    setProjectDefaultPersona,
    toggleSwarm,
    addMcpInspectorSession,
  },
}));

const providerMetas = [
  { id: 'claude', displayName: 'Claude', capabilities: { profiles: true, systemPromptInjection: true, planModeArg: '--permission-mode plan' } },
  { id: 'codex', displayName: 'Codex', capabilities: { profiles: true, systemPromptInjection: true } },
  { id: 'gemini', displayName: 'Gemini', capabilities: { profiles: false, systemPromptInjection: false } },
  { id: 'pi', displayName: 'Pi', capabilities: { profiles: false, systemPromptInjection: false } },
];
let teamCapableVal = new Set(['claude']);

vi.mock('../../provider-availability.js', () => ({
  loadProviderAvailability: vi.fn(async () => {}),
  getProviderAvailabilitySnapshot: () => ({
    providers: providerMetas,
    availability: new Map(providerMetas.map((p) => [p.id, true])),
  }),
  getProviderCapabilities: (id: string) =>
    providerMetas.find((p) => p.id === id)?.capabilities ?? null,
  getTeamCapableProviderIds: () => teamCapableVal,
  getProviderDisplayName: (id: string) =>
    providerMetas.find((p) => p.id === id)?.displayName ?? id,
}));

vi.mock('../../profile-utils.js', () => ({ providerProfileOptions: () => [] }));
vi.mock('../join-dialog.js', () => ({ showJoinDialog: vi.fn() }));
vi.mock('./menu.js', () => ({
  hideTabContextMenu: vi.fn(),
  setActiveContextMenu: vi.fn(),
  positionMenu: vi.fn(),
}));
vi.mock('../terminal-pane.js', () => ({ setPendingPrompt: vi.fn() }));

// The field list and confirm callback the modal was opened with, captured by
// wrapping the REAL modal (so the rows are really rendered and the real
// closeModal/setModalError semantics apply).
const captured: {
  fields: FieldDef[];
  onConfirm: (values: Record<string, string>) => void | Promise<void>;
} = { fields: [], onConfirm: () => {} };

vi.mock('../modal.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../modal.js')>();
  return {
    ...actual,
    showModal: (
      title: string,
      fields: FieldDef[],
      onConfirm: (values: Record<string, string>) => void | Promise<void>,
      options?: ModalOptions,
    ) => {
      captured.fields = fields;
      captured.onConfirm = onConfirm;
      actual.showModal(title, fields, onConfirm, options);
    },
  };
});

// session-menu pulls appState/modal DOM handles at import time and every
// vi.mock above must be hoisted first — a static import cannot order itself
// after the mock + jsdom skeleton setup (repo's jsdom test pattern).
const { promptNewSession, quickNewSession } = await import('./session-menu.js');
const { closeModal } = await import('../modal.js');
const { setPendingPrompt } = await import('../terminal-pane.js');

const overlay = () => document.getElementById('modal-overlay')!;
const fieldIds = () => captured.fields.map((f) => f.id);
const field = (id: string) => captured.fields.find((f) => f.id === id);

function makeMember(over: Partial<FakeMember> = {}): FakeMember {
  return { id: 'm1', name: 'CMO', role: 'Marketing', systemPrompt: 'You are the CMO.', ...over };
}

function makeProject() {
  return {
    id: 'p1',
    name: 'P',
    path: '/p',
    sessions: [],
    activeSessionId: null,
    defaultArgs: undefined,
    defaultEnv: undefined,
    defaultProvider: undefined,
    defaultProfileId: undefined,
  };
}

/** The value bag the real modal's handleConfirm would collect. */
function values(over: Record<string, string> = {}): Record<string, string> {
  return {
    provider: 'claude',
    'session-name': 'Session 1',
    persona: '',
    'session-prompt': '',
    'session-args': '',
    'keep-args': 'false',
    'session-env': '',
    'keep-env': 'false',
    profile: '',
    ...over,
  };
}

async function confirmWith(over: Record<string, string> = {}): Promise<void> {
  await captured.onConfirm(values(over));
}

const personaWrapper = () =>
  document.getElementById('modal-persona')?.closest('.modal-field') as HTMLElement | null;
const promptWrapper = () =>
  document.getElementById('modal-session-prompt')?.closest('.modal-field') as HTMLElement | null;

beforeEach(async () => {
  vi.clearAllMocks();
  closeModal();
  teamCapableVal = new Set(['claude']);
  teamMembersVal = [];
  profilesVal = [];
  prefsVal = {};
  activeProjectVal = makeProject();
  projectsVal = [activeProjectVal];
  addSession.mockReturnValue({ id: 's-plain', name: 'plain' });
  startTeamChat.mockReturnValue({ id: 's-team', name: 'CMO - Session 1' });
});

describe('New Session modal persona/prompt rows', () => {
  it('inserts persona + prompt rows directly below Name when the team has members', async () => {
    teamMembersVal = [makeMember(), makeMember({ id: 'm2', name: 'CEO', role: 'Strategy' })];
    await promptNewSession();

    expect(fieldIds()).toEqual([
      'provider',
      'session-name',
      'persona',
      'session-prompt',
      'session-args',
      'keep-args',
      'plan-mode',
      'session-env',
      'keep-env',
    ]);

    const persona = field('persona')!;
    expect(persona.type).toBe('select');
    expect(persona.options).toEqual([
      { value: '', label: 'None' },
      { value: 'm1', label: 'CMO — Marketing' },
      { value: 'm2', label: 'CEO — Strategy' },
    ]);

    const prompt = field('session-prompt')!;
    expect(prompt.type).toBe('textarea');
    expect(prompt.rows).toBe(3);
    expect(prompt.placeholder).toBe('Add a custom prompt for this persona…');

    // Really rendered: custom-select for the persona, textarea for the prompt.
    expect(document.getElementById('modal-persona')).not.toBeNull();
    expect(document.getElementById('modal-session-prompt')?.tagName).toBe('TEXTAREA');
  });

  it('omits the persona + prompt rows when the team has no members', async () => {
    teamMembersVal = [];
    await promptNewSession();
    expect(fieldIds()).not.toContain('persona');
    expect(fieldIds()).not.toContain('session-prompt');
  });

  it('hides persona + prompt rows for a non-team-capable provider and restores on switch back', async () => {
    teamMembersVal = [makeMember()];
    await promptNewSession();

    expect(personaWrapper()!.style.display).toBe('');
    expect(promptWrapper()!.style.display).toBe('');

    field('provider')!.onSelectChange!('gemini');
    expect(personaWrapper()!.style.display).toBe('none');
    expect(promptWrapper()!.style.display).toBe('none');

    field('provider')!.onSelectChange!('claude');
    expect(personaWrapper()!.style.display).toBe('');
    expect(promptWrapper()!.style.display).toBe('');
  });

  it('launches the persona via startTeamChat with the modal name/args/env and delivers the prompt', async () => {
    teamMembersVal = [makeMember()];
    const onCreated = vi.fn();
    await promptNewSession(onCreated);

    await confirmWith({
      'session-name': 'Sprint review',
      persona: 'm1',
      'session-prompt': 'Review the sprint',
      'session-args': '--model sonnet',
      'keep-args': 'true',
    });

    expect(startTeamChat).toHaveBeenCalledWith('p1', teamMembersVal[0], 'claude', {
      name: 'Sprint review',
      args: '--model sonnet',
      envVars: undefined,
    });
    expect(addSession).not.toHaveBeenCalled();
    expect(setPendingPrompt).toHaveBeenCalledWith('s-team', 'Review the sprint');
    expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ id: 's-team' }));
    expect(overlay().classList.contains('hidden')).toBe(true);
    // keep-args persists exactly as on the plain path.
    expect(activeProjectVal!.defaultArgs).toBe('--model sonnet');
  });

  it('keeps the member-derived name when the name field is at its "Session {num}" default', async () => {
    teamMembersVal = [makeMember()];
    await promptNewSession();

    await confirmWith({ persona: 'm1' });

    expect(startTeamChat).toHaveBeenCalledWith('p1', teamMembersVal[0], 'claude', {
      name: undefined,
      args: undefined,
      envVars: undefined,
    });
  });

  it('surfaces a hard error and keeps the modal open when the persona cannot run', async () => {
    teamMembersVal = [makeMember()];
    startTeamChat.mockReturnValue(undefined as unknown as FakeSession);
    const onCreated = vi.fn();
    await promptNewSession(onCreated);

    await confirmWith({ persona: 'm1' });

    expect(overlay().classList.contains('hidden')).toBe(false);
    expect(document.querySelector('.modal-error')?.textContent).toBe("Claude can't run team personas");
    expect(addSession).not.toHaveBeenCalled();
    expect(setPendingPrompt).not.toHaveBeenCalled();
    expect(onCreated).not.toHaveBeenCalled();
  });

  it('surfaces the same hard error for a persona that was deleted mid-edit', async () => {
    teamMembersVal = [makeMember()];
    await promptNewSession();
    teamMembersVal = []; // member deleted after the modal opened

    await confirmWith({ persona: 'm1' });

    expect(startTeamChat).not.toHaveBeenCalled();
    expect(overlay().classList.contains('hidden')).toBe(false);
    expect(document.querySelector('.modal-error')).not.toBeNull();
  });

  it('plain path: addSession runs unchanged and the prompt lands via setPendingPrompt', async () => {
    teamMembersVal = [makeMember()];
    const onCreated = vi.fn();
    await promptNewSession(onCreated);

    await confirmWith({ 'session-prompt': 'hello', 'session-name': 'Plain' });

    expect(startTeamChat).not.toHaveBeenCalled();
    expect(addSession).toHaveBeenCalledWith('p1', 'Plain', undefined, 'claude', undefined, undefined, undefined);
    expect(setPendingPrompt).toHaveBeenCalledWith('s-plain', 'hello');
    expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ id: 's-plain' }));
  });

  it('empty prompt = no setPendingPrompt call', async () => {
    teamMembersVal = [makeMember()];
    await promptNewSession();
    await confirmWith({ 'session-name': 'Plain' });
    expect(setPendingPrompt).not.toHaveBeenCalled();
  });

  it('invalid env lines keep the modal open with the env error (unchanged guard)', async () => {
    teamMembersVal = [makeMember()];
    await promptNewSession();

    await confirmWith({ 'session-env': 'NOT AN ENV LINE' });

    expect(overlay().classList.contains('hidden')).toBe(false);
    expect(addSession).not.toHaveBeenCalled();
    expect(startTeamChat).not.toHaveBeenCalled();
  });

  it('a provider-owned env var is refused before spawn, naming the key', async () => {
    // Main drops these silently (the pinned profile owns them) and the only
    // signal was a main-process console line a packaged app never shows, so
    // the modal must block the spawn and say what to do instead. Exact-case
    // key: live on both POSIX (case-sensitive) and Windows (folded).
    await promptNewSession();

    await confirmWith({ 'session-env': 'CLAUDE_CONFIG_DIR=/other' });

    expect(overlay().classList.contains('hidden')).toBe(false);
    expect(addSession).not.toHaveBeenCalled();
    const err = document.getElementById('modal-error-session-env')!;
    expect(err.textContent).toContain('CLAUDE_CONFIG_DIR');
    expect(err.textContent).toMatch(/Profile/);
  });

  it('a provider-owned persona-session env var is refused too', async () => {
    teamMembersVal = [makeMember()];
    await promptNewSession();

    await confirmWith({ persona: 'm1', 'session-env': 'OMP_PROFILE=x' });

    expect(startTeamChat).not.toHaveBeenCalled();
    expect(document.getElementById('modal-error-session-env')!.textContent).toContain('OMP_PROFILE');
  });

  it('an inert lowercase variant on POSIX is not refused', async () => {
    // Mirrors findConflictingEnvKeys' S1-08 rule: a POSIX child env is
    // case-sensitive, so `claude_config_dir` reaches nothing and blocking it
    // would be an unactionable refusal.
    const { isWin } = await import('../../platform.js');
    await promptNewSession();

    await confirmWith({ 'session-env': 'claude_config_dir=/other' });

    expect(addSession).toHaveBeenCalledTimes(isWin ? 0 : 1);
  });

  it('a pinned persona explains the provider override via the provider field tooltip', async () => {
    profilesVal = [{ id: 'prof-1', name: 'Work', providerId: 'claude' }];
    teamMembersVal = [makeMember({ profileId: 'prof-1' })];
    await promptNewSession();

    const persona = field('persona')!;
    persona.onSelectChange!('m1');
    const providerWrapper = document.getElementById('modal-provider')!.closest<HTMLElement>('.modal-field')!;
    expect(providerWrapper.title).toBe('CMO is pinned to Claude; the pinned backend wins at launch.');

    persona.onSelectChange!('');
    expect(providerWrapper.title).toBe('');
  });

  it('preselects the project default persona and offers only members matching the project tool', async () => {
    teamCapableVal = new Set(['claude', 'codex']);
    profilesVal = [{ id: 'prof-codex', name: 'Codex Work', providerId: 'codex' }];
    teamMembersVal = [
      makeMember(),
      makeMember({ id: 'm2', name: 'CEO', role: 'Strategy' }),
      makeMember({ id: 'm3', name: 'Pinned', role: 'Codex', profileId: 'prof-codex' }),
    ];
    projectsVal[0]['defaultPersonaId'] = 'm2';
    await promptNewSession();

    const persona = field('persona')!;
    expect(persona.defaultValue).toBe('m2');
    expect(persona.options).toEqual([
      { value: '', label: 'None' },
      { value: 'm1', label: 'CMO — Marketing' },
      { value: 'm2', label: 'CEO — Strategy' },
    ]);
  });

  it('no member matches the project tool: offers all members and a pinned pick launches without saving the default', async () => {
    teamCapableVal = new Set(['claude', 'codex']);
    profilesVal = [{ id: 'prof-codex', name: 'Codex Work', providerId: 'codex' }];
    teamMembersVal = [
      makeMember({ id: 'm1', name: 'Alpha', role: 'Codex A', profileId: 'prof-codex' }),
      makeMember({ id: 'm2', name: 'Beta', role: 'Codex B', profileId: 'prof-codex' }),
    ];
    await promptNewSession();

    const persona = field('persona')!;
    // Zero matches falls back to the full member list (the pinned members run
    // on codex, the project tool is claude).
    expect(persona.options).toEqual([
      { value: '', label: 'None' },
      { value: 'm1', label: `Alpha \u2014 Codex A` },
      { value: 'm2', label: `Beta \u2014 Codex B` },
    ]);

    await confirmWith({ persona: 'm1' });

    expect(startTeamChat).toHaveBeenCalledWith('p1', teamMembersVal[0], 'claude', expect.anything());
    // A non-matching (pinned) pick never becomes the project default persona.
    expect(setProjectDefaultPersona).not.toHaveBeenCalled();
  });

  it('saving a matching persona makes it the project default persona', async () => {
    teamMembersVal = [makeMember()];
    await promptNewSession();

    await confirmWith({ persona: 'm1' });

    expect(setProjectDefaultPersona).toHaveBeenCalledWith('p1', 'm1');
    expect(projectsVal[0]['defaultPersonaId']).toBe('m1');
  });

  it('selecting None leaves the stored project default unchanged', async () => {
    teamMembersVal = [makeMember()];
    projectsVal[0]['defaultPersonaId'] = 'm1';
    await promptNewSession();

    await confirmWith({ persona: '' });

    expect(setProjectDefaultPersona).not.toHaveBeenCalled();
    expect(projectsVal[0]['defaultPersonaId']).toBe('m1');
    expect(addSession).toHaveBeenCalled();
  });

  it('a persona selected for a non-team-capable provider is ignored even when preselected', async () => {
    teamMembersVal = [makeMember()];
    projectsVal[0]['defaultPersonaId'] = 'm1';
    await promptNewSession();

    await confirmWith({ provider: 'pi', persona: 'm1' });

    expect(startTeamChat).not.toHaveBeenCalled();
    expect(setProjectDefaultPersona).not.toHaveBeenCalled();
    expect(addSession).toHaveBeenCalledWith('p1', 'Session 1', undefined, 'pi', undefined, undefined, undefined);
  });

  it('persona + plan mode forwards the plan flag in the spawn args', async () => {
    teamMembersVal = [makeMember()];
    await promptNewSession();

    await confirmWith({
      persona: 'm1',
      'session-args': '--model sonnet',
      'plan-mode': 'true',
    });

    expect(startTeamChat).toHaveBeenCalledWith('p1', teamMembersVal[0], 'claude', {
      name: undefined,
      args: '--model sonnet --permission-mode plan',
      envVars: undefined,
    });
  });
});

describe('quickNewSession project default persona', () => {
  it('starts team chat for the project default persona', () => {
    teamMembersVal = [makeMember()];
    projectsVal[0]['defaultPersonaId'] = 'm1';

    quickNewSession();

    expect(startTeamChat).toHaveBeenCalledWith('p1', teamMembersVal[0]);
    expect(addSession).not.toHaveBeenCalled();
  });

  it('falls back to a plain session when team chat cannot start', () => {
    teamMembersVal = [makeMember()];
    projectsVal[0]['defaultPersonaId'] = 'm1';
    startTeamChat.mockReturnValue(undefined as unknown as FakeSession);

    quickNewSession();

    expect(startTeamChat).toHaveBeenCalledWith('p1', teamMembersVal[0]);
    expect(addSession).toHaveBeenCalledWith('p1', expect.any(String));
  });
});

describe('New Session modal plan-mode row', () => {
  const planInput = () => document.getElementById('modal-plan-mode') as HTMLInputElement | null;
  const planWrapper = () => planInput()?.closest('.modal-field') as HTMLElement | null;

  it('inserts plan-mode after keep-args, ticked from the per-provider config (absent = true)', async () => {
    await promptNewSession();
    expect(fieldIds()).toEqual([
      'provider', 'session-name', 'session-args', 'keep-args', 'plan-mode', 'session-env', 'keep-env',
    ]);
    expect(field('plan-mode')!.type).toBe('checkbox');
    expect(planInput()!.checked).toBe(true);
    expect(planInput()!.disabled).toBe(false);
    expect(planWrapper()!.title).toBe('');
  });

  it('starts unticked when planModeDefaults disables the opening provider', async () => {
    prefsVal.planModeDefaults = { claude: false };
    await promptNewSession();
    expect(planInput()!.checked).toBe(false);
    expect(planInput()!.disabled).toBe(false);
  });

  it('greys the row (disabled, unticked, tooltip) for a provider without a plan flag and restores on switch', async () => {
    await promptNewSession();

    field('provider')!.onSelectChange!('pi');
    expect(planInput()!.disabled).toBe(true);
    expect(planInput()!.checked).toBe(false);
    expect(planWrapper()!.title).toBe('Provider does not support plan mode');
    expect(planWrapper()!.classList.contains('disabled')).toBe(true);

    field('provider')!.onSelectChange!('claude');
    expect(planInput()!.disabled).toBe(false);
    expect(planInput()!.checked).toBe(true);
    expect(planWrapper()!.title).toBe('');
    expect(planWrapper()!.classList.contains('disabled')).toBe(false);
  });

  it('appends the plan flag to the spawn args and keeps it out of persisted defaultArgs', async () => {
    await promptNewSession();
    await confirmWith({
      'session-name': 'Planned',
      'session-args': '--model sonnet',
      'keep-args': 'true',
      'plan-mode': 'true',
    });
    expect(addSession).toHaveBeenCalledWith('p1', 'Planned', '--model sonnet --permission-mode plan', 'claude', undefined, undefined, undefined);
    expect(activeProjectVal!.defaultArgs).toBe('--model sonnet');
  });

  it('forwards env vars alongside the plan flag (modal never routes through addPlanSession)', async () => {
    await promptNewSession();
    await confirmWith({ 'session-name': 'Planned', 'plan-mode': 'true', 'session-env': 'A=1' });
    expect(addSession).toHaveBeenCalledWith('p1', 'Planned', '--permission-mode plan', 'claude', undefined, 'A=1', undefined);
    expect(activeProjectVal!.defaultEnv).toBeUndefined();
  });

  it('drops the flag for an unsupported provider even when the value bag says true', async () => {
    await promptNewSession();
    await confirmWith({ 'session-name': 'Plain', provider: 'pi', 'plan-mode': 'true' });
    expect(addSession).toHaveBeenCalledWith('p1', 'Plain', undefined, 'pi', undefined, undefined, undefined);
  });
});

// N-row close (FEATURE_LEDGER_2026-10-26 §1): the "More" overflow menu was
// UNTESTED. Pins its exact item set (Swarm Layout / MCP Inspector /
// separator / Join Remote Session), the active-state label swap, and that an
// item click closes the menu before running the action.
describe('"More" menu', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    toggleSwarm.mockClear();
    addMcpInspectorSession.mockClear();
  });

  it('renders the three items and separator at the requested position', async () => {
    activeProjectVal = { id: 'p1', name: 'P', path: '/p', sessions: [], layout: { mode: 'grid' } };
    const { showMoreMenu } = await import('./session-menu.js');
    showMoreMenu(10, 20);
    const menu = document.querySelector<HTMLElement>('.tab-context-menu')!;
    expect(menu.style.left).toBe('10px');
    expect(menu.style.top).toBe('20px');
    const items = [...menu.querySelectorAll('.tab-context-menu-item')].map((i) => i.textContent);
    expect(items).toEqual(['Swarm Layout', 'MCP Inspector', 'Join Remote Session…']);
    expect(menu.querySelectorAll('.tab-context-menu-separator').length).toBe(1);
  });

  it('swaps the first label when the swarm layout is active, and runs toggleSwarm on click', async () => {
    activeProjectVal = { id: 'p1', name: 'P', path: '/p', sessions: [], layout: { mode: 'swarm' } };
    const { showMoreMenu } = await import('./session-menu.js');
    showMoreMenu(0, 0);
    const first = document.querySelector('.tab-context-menu-item')!;
    expect(first.textContent).toBe('Swarm Layout ✓');
    first.dispatchEvent(new Event('click', { bubbles: true }));
    expect(toggleSwarm).toHaveBeenCalledTimes(1);
  });

  it('MCP Inspector item opens the inspector session; Join opens the join dialog', async () => {
    activeProjectVal = { id: 'p1', name: 'P', path: '/p', sessions: [], layout: { mode: 'grid' } };
    const { showMoreMenu } = await import('./session-menu.js');
    showMoreMenu(0, 0);
    const [swarmItem, inspectorItem] = document.querySelectorAll('.tab-context-menu-item');
    inspectorItem!.dispatchEvent(new Event('click', { bubbles: true }));
    expect(addMcpInspectorSession).toHaveBeenCalledWith('p1', 'Inspector 1');
    void swarmItem;
    // Re-open for the join item (each click closes the previous menu).
    showMoreMenu(0, 0);
    const items2 = document.querySelectorAll('.tab-context-menu-item');
    items2[2].dispatchEvent(new Event('click', { bubbles: true }));
    const joinMock = (await import('../join-dialog.js')) as unknown as { showJoinDialog: ReturnType<typeof vi.fn> };
    expect(joinMock.showJoinDialog).toHaveBeenCalled();
  });
});
