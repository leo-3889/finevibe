import { beforeEach, describe, expect, it, vi } from 'vitest';

// sidebar.ts grabs a handful of DOM nodes at module load and pulls in a wide
// import graph; stub just enough of the browser globals so the module imports
// in the node test environment. We only exercise the pure profile-label helper.
class FakeElement {
  children: FakeElement[] = [];
  style: Record<string, string> = {};
  classList = { add() {}, remove() {}, toggle() {}, contains() { return false; } };
  dataset: Record<string, string> = {};
  appendChild(c: FakeElement) { this.children.push(c); return c; }
  addEventListener() {}
  removeEventListener() {}
  querySelector() { return null; }
  querySelectorAll() { return []; }
  setAttribute() {}
  getBoundingClientRect() { return { top: 0, height: 0 }; }
  focus() {}
  remove() {}
}

function stubDom() {
  const doc = {
    getElementById: () => new FakeElement(),
    createElement: () => new FakeElement(),
    addEventListener: () => {},
    body: new FakeElement(),
  };
  vi.stubGlobal('document', doc);
  vi.stubGlobal('window', { finevibe: {} });
}

// Capability table matching the real provider registry: claude, pi and omp
// are profile-capable, the rest are not.
vi.mock('../provider-availability.js', () => ({
  loadProviderMetas: vi.fn(async () => {}),
  loadProviderAvailability: vi.fn(async () => {}),
  hasMultipleAvailableProviders: vi.fn(() => false),
  getProviderAvailabilitySnapshot: vi.fn(() => null),
  getCachedProviderMetas: vi.fn(() => []),
  getAvailableProviderMetas: vi.fn(() => []),
  getTeamChatProviderMetas: vi.fn(() => []),
  getTeamCapableProviderIds: vi.fn(() => new Set()),
  getProviderCapabilities: vi.fn((id: string) => ({
    profiles: id === 'claude' || id === 'pi' || id === 'omp',
  })),
  getProviderDisplayName: vi.fn((id: string) => {
    const names: Record<string, string> = { claude: 'Claude Code', pi: 'Pi', omp: 'Oh my Pi' };
    return names[id] ?? id;
  }),
}));

describe('projectProfileBadge', () => {
  beforeEach(() => {
    vi.resetModules();
    stubDom();
  });

  function makeProfile(id: string, name: string, providerId = 'claude') {
    return { id, name, providerId, configDir: `/cfg/${id}`, managed: true, createdAt: 0 };
  }

  async function load() {
    const { projectProfileBadge } = await import('../profile-utils.js');
    const { appState } = await import('../state.js');
    return { projectProfileBadge, appState };
  }

  function seedTwoTools(appState: any) {
    appState.preferences.defaultProvider = 'claude';
    appState.profiles.push(
      makeProfile('work', 'Work', 'claude') as any,
      makeProfile('alt', 'Alt', 'claude') as any,
      makeProfile('home', 'Home', 'pi') as any,
    );
  }

  function makeProject(overrides: Record<string, unknown> = {}) {
    return { sessions: [], activeSessionId: null, ...overrides } as any;
  }

  it('hides the badge until more than one profile-capable profile exists', async () => {
    const { projectProfileBadge, appState } = await load();
    expect(projectProfileBadge(makeProject())).toBeUndefined();
    appState.profiles.push(makeProfile('work', 'Work') as any);
    expect(projectProfileBadge(makeProject({ defaultProfileId: 'work' }))).toBeUndefined();
  });

  it('hides the badge when the current tool has no profile concept', async () => {
    const { projectProfileBadge, appState } = await load();
    seedTwoTools(appState);
    appState.preferences.defaultProvider = 'gemini';
    expect(projectProfileBadge(makeProject({ defaultProfileId: 'work' }))).toBeUndefined();
  });

  it('pairs the tool with "Default" when nothing pins a profile', async () => {
    const { projectProfileBadge, appState } = await load();
    seedTwoTools(appState);
    appState.preferences.defaultProfiles = undefined;
    expect(projectProfileBadge(makeProject())).toEqual({ tool: 'Claude Code', profile: 'Default' });
  });

  it('applies the current tool\'s global default when the project has no pin', async () => {
    const { projectProfileBadge, appState } = await load();
    seedTwoTools(appState);
    appState.preferences.defaultProfiles = { claude: 'work' };
    expect(projectProfileBadge(makeProject({ defaultProfileId: undefined }))).toEqual({
      tool: 'Claude Code',
      profile: 'Work',
    });
  });

  it('outranks the tool default with the project pin', async () => {
    const { projectProfileBadge, appState } = await load();
    seedTwoTools(appState);
    appState.preferences.defaultProfiles = { claude: 'work' };
    // 'alt' is a Claude profile, so it survives the provider match and wins
    // over the tool's own default.
    expect(projectProfileBadge(makeProject({ defaultProfileId: 'alt' }))).toEqual({
      tool: 'Claude Code',
      profile: 'Alt',
    });
  });

  it('never shows a profile belonging to a different coding tool', async () => {
    const { projectProfileBadge, appState } = await load();
    seedTwoTools(appState);
    appState.preferences.defaultProfiles = {};
    // 'home' is a Pi profile while the project's tool is Claude: the stale pin
    // must not label the card "Home".
    expect(projectProfileBadge(makeProject({ defaultProfileId: 'home' }))).toEqual({
      tool: 'Claude Code',
      profile: 'Default',
    });
  });

  it('follows the active session\'s tool, not the project pin\'s tool', async () => {
    const { projectProfileBadge, appState } = await load();
    seedTwoTools(appState);
    appState.preferences.defaultProfiles = { pi: 'home' };
    const project = makeProject({
      sessions: [{ id: 's1', providerId: 'pi' }],
      activeSessionId: 's1',
      defaultProfileId: 'work',
    });
    expect(projectProfileBadge(project)).toEqual({ tool: 'Pi', profile: 'Default' });
  });

  it('labels an unknown profile id as "Default"', async () => {
    const { projectProfileBadge, appState } = await load();
    seedTwoTools(appState);
    expect(projectProfileBadge(makeProject({ defaultProfileId: 'ghost' }))).toEqual({
      tool: 'Claude Code',
      profile: 'Default',
    });
  });
});

describe('profile-utils', () => {
  beforeEach(() => {
    vi.resetModules();
    stubDom();
  });

  function makeProfile(id: string, name: string, providerId = 'claude') {
    return { id, name, providerId, configDir: `/cfg/${id}`, managed: true, createdAt: 0 };
  }

  it('scopes profile options to a single coding tool with bare names', async () => {
    const { providerProfileOptions } = await import('../profile-utils.js');
    const { appState } = await import('../state.js');
    appState.profiles.push(
      makeProfile('work', 'Work', 'claude') as any,
      makeProfile('home', 'Home', 'pi') as any,
      makeProfile('omp1', 'OMP Work', 'omp') as any,
      makeProfile('gem', 'Gem', 'gemini') as any,
    );
    expect(providerProfileOptions('claude')).toEqual([{ value: 'work', label: 'Work' }]);
    expect(providerProfileOptions('pi')).toEqual([{ value: 'home', label: 'Home' }]);
    expect(providerProfileOptions('omp')).toEqual([{ value: 'omp1', label: 'OMP Work' }]);
    expect(providerProfileOptions('gemini')).toEqual([]);
  });

  it('resolves the project provider from the active session, else the global default', async () => {
    const { projectProviderId } = await import('../profile-utils.js');
    const { appState } = await import('../state.js');
    appState.preferences.defaultProvider = 'claude';
    expect(projectProviderId({ sessions: [], activeSessionId: null } as any)).toBe('claude');
    expect(projectProviderId({ sessions: [{ id: 's1', providerId: 'omp' }], activeSessionId: 's1' } as any)).toBe('omp');
    expect(projectProviderId({ sessions: [{ id: 's1', providerId: 'omp' }], activeSessionId: 's2' } as any)).toBe('claude');
  });

  it('returns only profile-capable profiles', async () => {
    const { profileCapableProfiles } = await import('../profile-utils.js');
    const { appState } = await import('../state.js');
    appState.profiles.push(
      makeProfile('work', 'Work', 'claude') as any,
      makeProfile('home', 'Home', 'pi') as any,
      makeProfile('gem', 'Gem', 'gemini') as any,
    );
    expect(profileCapableProfiles().map((p) => p.id)).toEqual(['work', 'home']);
  });
});

describe('projectRenderOrder', () => {
  beforeEach(() => {
    vi.resetModules();
    stubDom();
  });

  async function load() {
    const sidebar = await import('./sidebar.js');
    return sidebar.projectRenderOrder;
  }

  function proj(id: string, favorite = false) {
    return { id, favorite } as any;
  }

  it('preserves project order — the active project is not pinned to the top', async () => {
    const projectRenderOrder = await load();
    const projects = [proj('a'), proj('b'), proj('c')];
    const plan = projectRenderOrder(projects, 'c');
    expect(plan.map((e) => e.project.id)).toEqual(['a', 'b', 'c']);
    expect(plan.map((e) => e.isActive)).toEqual([false, false, true]);
  });

  it('flags exactly the active project in place', async () => {
    const projectRenderOrder = await load();
    const plan = projectRenderOrder([proj('a'), proj('b'), proj('c')], 'b');
    expect(plan.map((e) => e.project.id)).toEqual(['a', 'b', 'c']);
    expect(plan.find((e) => e.isActive)?.project.id).toBe('b');
    expect(plan.filter((e) => e.isActive)).toHaveLength(1);
  });

  it('marks nothing active when activeProjectId is null or unknown', async () => {
    const projectRenderOrder = await load();
    expect(projectRenderOrder([proj('a'), proj('b')], null).some((e) => e.isActive)).toBe(false);
    expect(projectRenderOrder([proj('a'), proj('b')], 'ghost').some((e) => e.isActive)).toBe(false);
  });

  it('returns an empty plan for no projects', async () => {
    const projectRenderOrder = await load();
    expect(projectRenderOrder([], null)).toEqual([]);
  });

  it('sorts favorited projects above the rest; stored order is preserved inside each group', async () => {
    const projectRenderOrder = await load();
    const projects = [proj('a'), proj('b', true), proj('c'), proj('d', true)];
    const plan = projectRenderOrder(projects, 'c');
    // Stable on the favorite flag alone: b before d, a before c — no other rule.
    expect(plan.map((e) => e.project.id)).toEqual(['b', 'd', 'a', 'c']);
    expect(plan.map((e) => e.isActive)).toEqual([false, false, false, true]);
  });

  it('treats an absent favorite field as not favorited (old records)', async () => {
    const projectRenderOrder = await load();
    const plan = projectRenderOrder([{ id: 'a' }, { id: 'b', favorite: true }] as any, null);
    expect(plan.map((e) => e.project.id)).toEqual(['b', 'a']);
  });

  it('does not mutate the caller\'s array — stored order stays the drag-and-drop truth', async () => {
    const projectRenderOrder = await load();
    const projects = [proj('a', true), proj('b')];
    projectRenderOrder(projects, null);
    expect(projects.map((p) => p.id)).toEqual(['a', 'b']);
  });
});

// OPEN-150: the rename guard in render(). The flags were cleared only by the
// open input's own keydown/blur handlers, and removing a focused input from
// the DOM fires neither - a detached input would freeze render() forever.
// renameEditLive() is the decision the guard now makes on every repaint.
describe('renameEditLive (OPEN-150)', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  function stubSidebarDom(list: FakeElement) {
    const doc = {
      getElementById: (id: string) => (id === 'project-list' ? list : new FakeElement()),
      createElement: () => new FakeElement(),
      addEventListener: () => {},
      body: new FakeElement(),
    };
    vi.stubGlobal('document', doc);
    vi.stubGlobal('window', { finevibe: {} });
  }

  it('returns false when no rename is in progress', async () => {
    stubSidebarDom(new FakeElement());
    const { renameEditLive } = await import('./sidebar.js');
    expect(renameEditLive(null, null)).toBe(false);
  });

  it('returns true while the flagged rename input is still connected', async () => {
    const list = new FakeElement();
    list.querySelector = ((sel: string) =>
      (sel.includes('data-project-id="p1"') ? ({ connected: true } as unknown as Element) : null)) as FakeElement['querySelector'];
    stubSidebarDom(list);
    const { renameEditLive } = await import('./sidebar.js');
    expect(renameEditLive('p1', null)).toBe(true);
    expect(renameEditLive(null, 'f1')).toBe(false); // a folder id does not match the project selector
  });

  it('returns false once the input is detached, so render() may recover', async () => {
    stubSidebarDom(new FakeElement()); // querySelector -> null: input gone
    const { renameEditLive } = await import('./sidebar.js');
    expect(renameEditLive('p1', null)).toBe(false);
    expect(renameEditLive(null, 'f1')).toBe(false);
  });
});
