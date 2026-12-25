import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// Real fs (no partial mock): the OPEN-90 config-resource tests build fixtures
// in a temp dir, and nothing in the resume/search suites ever relied on the
// old existsSync/mkdirSync stubs (every fs consumer on those paths is mocked
// at module level below).
vi.mock('../pty-manager', () => ({ getFullPath: () => '/usr/local/bin:/usr/bin' }));
vi.mock('./resolve-binary', () => ({
  resolveBinary: vi.fn(() => '/bin/pi'),
  resolveBinaryAsync: vi.fn(async () => '/bin/pi'),
  validateBinaryExists: vi.fn(() => true),
  validateBinaryExistsAsync: vi.fn(async () => true),
}));
vi.mock('../hook-status', () => ({ writeCliSessionId: vi.fn() }));
vi.mock('../launch-session-dir', () => ({
  launchSessionDir: (id: string, uiSessionId: string) => `/mock/${id}-sessions/${uiSessionId}`,
  launchSessionBaseDir: (id: string) => `/mock/${id}-sessions`,
  ensureLaunchSessionDir: vi.fn(),
  writeLaunchSessionMeta: vi.fn(),
  readLaunchSessionMetaCached: vi.fn(),
  listLaunchSessionDirs: vi.fn(async () => []),
  profileIdForConfigDir: vi.fn(),
  systemPromptArg: (_prompt: string, dir: string) => `${dir}/system-prompt.md`,
}));
vi.mock('./pi-compatible-transcripts', () => ({
  findTranscriptPathSync: vi.fn(() => null),
  findTranscriptPathInFlatDir: vi.fn(() => null),
  scanTranscriptSessionsRoot: vi.fn(),
  scanFlatSessionDir: vi.fn(),
  indexCompatibleTranscript: vi.fn(),
  readTranscriptStatusSync: vi.fn(),
  readSessionExitReasonSync: vi.fn(),
  sessionDirOverride: vi.fn(() => undefined),
}));
// Test seam for OPEN-72c: the default matches the real fallback (default root
// only, profiles unavailable); individual tests expand it with profile roots.
vi.mock('./transcript-utils', async () => {
  const actual = await vi.importActual<typeof import('./transcript-utils')>('./transcript-utils');
  return {
    ...actual,
    collectProfileRoots: vi.fn((_providerId: string, defaultRoot: string) => new Map([[defaultRoot, undefined]])),
  };
});
vi.mock('../session-report-extension', () => ({
  ensureSessionReportExtension: () => '/mock/ext/finevibe-session-report.ts',
  sessionReportPath: (dir: string) => `${dir}/session-report.ndjson`,
  SESSION_REPORT_ENV: 'FINEVIBE_SESSION_REPORT',
}));

vi.mock('../legacy-transcript-copy', () => ({
  copyLegacyTranscriptSync: vi.fn(),
  copyLegacyLaunchTranscripts: vi.fn(async () => ({ dirs: 1, copied: 2, pending: 0 })),
  isLaunchDirCopied: vi.fn(() => false),
  launchDirCopiedFiles: vi.fn(() => new Set<string>()),
  findLegacyTranscriptInUnmarkedDirs: vi.fn(() => null),
}));

import { createPiCompatibleProvider, MAX_NPM_SKILL_PACKAGES } from './pi-compatible-provider';
import { findTranscriptPathInFlatDir, findTranscriptPathSync, scanFlatSessionDir, sessionDirOverride } from './pi-compatible-transcripts';
import { collectProfileRoots } from './transcript-utils';
import { copyLegacyTranscriptSync, copyLegacyLaunchTranscripts, isLaunchDirCopied, launchDirCopiedFiles, findLegacyTranscriptInUnmarkedDirs } from '../legacy-transcript-copy';
import { listLaunchSessionDirs } from '../launch-session-dir';

/**
 * The shared Pi-compatible factory has no test file of its own; the three
 * provider wrappers each re-assert the same lifecycle. This suite pins the
 * resume contract the factory owns once: WHICH transcript the resume argv
 * names, and which dir the launch state keeps for a later `/clear`.
 */
const registerPending = vi.fn();
const watcher = {
  start: vi.fn(),
  registerPending,
  unregister: vi.fn(),
  stop: vi.fn(),
};

const EXT = '/mock/ext/finevibe-session-report.ts';

const TranscriptProvider = createPiCompatibleProvider({
  id: 'pi',
  displayName: 'Pi',
  binaryName: 'pi',
  watcher: watcher as never,
  sessionsRoot: () => '/mock/agent/sessions',
  readTitle: () => null,
  resumeFlag: '--session',
  readsSettingsSessionDir: true,
  copiesLegacyTranscripts: true,
  discoverSharedRoots: true,
});

type TranscriptProviderInstance = InstanceType<typeof TranscriptProvider>;
let provider: TranscriptProviderInstance;

beforeEach(() => {
  vi.clearAllMocks();
  // clearAllMocks keeps implementations, so a per-test resolution stub would
  // leak into the next case (and the bare-id case below would then see a path).
  vi.mocked(findTranscriptPathInFlatDir).mockReset().mockReturnValue(null);
  vi.mocked(findTranscriptPathSync).mockReset().mockReturnValue(null);
  vi.mocked(copyLegacyTranscriptSync).mockReset().mockImplementation(
    (file: string) => `/mock/agent/sessions/--proj--/${file.split('/').pop()}`
  );
  vi.mocked(isLaunchDirCopied).mockReset().mockReturnValue(false);
  vi.mocked(launchDirCopiedFiles).mockReset().mockReturnValue(new Set<string>());
  vi.mocked(findLegacyTranscriptInUnmarkedDirs).mockReset().mockReturnValue(null);
  vi.mocked(collectProfileRoots).mockReset().mockImplementation(
    (_providerId: string, defaultRoot: string) => new Map([[defaultRoot, undefined]])
  );
  provider = new TranscriptProvider();
});

/** The transcript a source launch wrote, keyed by the dir that holds it. */
function transcriptIn(dir: string, cliSessionId: string): string {
  return `${dir}/2026-01-01T00-00-00_${cliSessionId}.jsonl`;
}

describe('resume with a source launch dir', () => {
  const sourceDir = '/mock/pi-sessions/ui-old';
  const onlyInSource = (): void => {
    vi.mocked(findTranscriptPathInFlatDir).mockImplementation(
      (dir, cliSessionId) => (dir === sourceDir ? transcriptIn(dir, cliSessionId) : null)
    );
  };

  it('copies a legacy-only transcript into the CLI store and resumes the copy (P4)', () => {
    onlyInSource();
    provider.onSessionResumed!('ui-new', '/proj', {} as never, undefined, 'cli-9', { sourceSessionDir: sourceDir });

    // The copy goes to the agent dir of the resumed profile (sessions root's parent).
    expect(copyLegacyTranscriptSync).toHaveBeenCalledWith(transcriptIn(sourceDir, 'cli-9'), '/mock/agent', true);
    expect(provider.buildArgs({ sessionId: 'ui-new', cliSessionId: 'cli-9', isResume: true, extraArgs: '' }))
      .toEqual(['-e', EXT, '--session', '/mock/agent/sessions/--proj--/2026-01-01T00-00-00_cli-9.jsonl']);
  });

  it('resumes the store transcript first and never touches the legacy dir', () => {
    onlyInSource();
    vi.mocked(findTranscriptPathSync).mockReturnValue('/mock/agent/sessions/--proj--/x_cli-9.jsonl');

    provider.onSessionResumed!('ui-new', '/proj', {} as never, undefined, 'cli-9', { sourceSessionDir: sourceDir });

    expect(vi.mocked(findTranscriptPathInFlatDir).mock.calls.map((c) => c[0])).not.toContain(sourceDir);
    expect(copyLegacyTranscriptSync).not.toHaveBeenCalled();
    expect(provider.buildArgs({ sessionId: 'ui-new', cliSessionId: 'cli-9', isResume: true, extraArgs: '' }))
      .toContain('/mock/agent/sessions/--proj--/x_cli-9.jsonl');
  });

  it('resumes the legacy file in place when the copy fails', () => {
    onlyInSource();
    vi.mocked(copyLegacyTranscriptSync).mockReturnValue(null);
    provider.onSessionResumed!('ui-new', '/proj', {} as never, undefined, 'cli-9', { sourceSessionDir: sourceDir });
    expect(provider.buildArgs({ sessionId: 'ui-new', cliSessionId: 'cli-9', isResume: true, extraArgs: '' }))
      .toEqual(['-e', EXT, '--session', transcriptIn(sourceDir, 'cli-9')]);
  });

  it('falls back to the bare id when the source dir holds no such transcript', () => {
    provider.onSessionResumed!('ui-new', '/proj', {} as never, undefined, 'cli-9', { sourceSessionDir: '/mock/pi-sessions/gone' });
    expect(copyLegacyTranscriptSync).not.toHaveBeenCalled();
    expect(provider.buildArgs({ sessionId: 'ui-new', cliSessionId: 'cli-9', isResume: true, extraArgs: '' }))
      .toEqual(['-e', EXT, '--session', 'cli-9']);
  });

  it('keeps the launch dir as the sessionDir and seeds the store copy as adopted', () => {
    onlyInSource();
    provider.onSessionResumed!('ui-new', '/proj', {} as never, '/profiles/work', 'cli-9', { sourceSessionDir: sourceDir });

    expect(copyLegacyTranscriptSync).toHaveBeenCalledWith(transcriptIn(sourceDir, 'cli-9'), '/mock/agent', true);
    expect(registerPending).toHaveBeenCalledWith('ui-new', '/proj', '/profiles/work', {
      sessionDir: '/mock/pi-sessions/ui-new',
      knownCliId: 'cli-9',
      adoptedFile: '/mock/agent/sessions/--proj--/2026-01-01T00-00-00_cli-9.jsonl',
    });
  });
});

describe('legacy transcript copy (P4)', () => {
  it('copies from the provider base into the agent dir of each sidecar profile', async () => {
    await expect(provider.copyLegacyTranscripts()).resolves.toEqual({ dirs: 1, copied: 2, pending: 0 });
    const [base, agentDirOf, readsSettings] = vi.mocked(copyLegacyLaunchTranscripts).mock.calls[0];
    expect(base).toBe('/mock/pi-sessions');
    expect(agentDirOf(undefined)).toBe('/mock/agent');
    expect(readsSettings).toBe(true);
  });

  it('is a no-op for a provider that keeps legacy dirs in place (OMP)', async () => {
    const Omp = createPiCompatibleProvider({
      id: 'omp', displayName: 'OMP', binaryName: 'omp', watcher: watcher as never,
      sessionsRoot: () => '/mock/omp/sessions', readTitle: () => null, resumeFlag: '--resume',
      readsSettingsSessionDir: false, copiesLegacyTranscripts: false, discoverSharedRoots: true,
    });
    const omp = new Omp();
    await expect(omp.copyLegacyTranscripts()).resolves.toBeNull();
    omp.onSessionResumed!('ui-o', '/proj', {} as never, undefined, 'cli-o', { sourceSessionDir: sourceDirOmp() });
    expect(copyLegacyTranscriptSync).not.toHaveBeenCalled();
  });

  it('global search skips a launch dir already copied into the store', async () => {
    vi.mocked(listLaunchSessionDirs).mockResolvedValueOnce([
      { dir: '/mock/pi-sessions/copied', mtimeMs: 1 },
      { dir: '/mock/pi-sessions/kept', mtimeMs: 1 },
    ]);
    vi.mocked(isLaunchDirCopied).mockImplementation((dir: string) => dir.endsWith('copied'));
    const scanned: string[] = [];
    const { scanFlatSessionDir } = await import('./pi-compatible-transcripts');
    vi.mocked(scanFlatSessionDir).mockImplementation(async (dir: string) => { scanned.push(dir); return []; });
    await provider.discoverTranscripts();
    expect(scanned).toContain('/mock/pi-sessions/kept');
    expect(scanned).not.toContain('/mock/pi-sessions/copied');
  });
});

function sourceDirOmp(): string {
  vi.mocked(findTranscriptPathInFlatDir).mockImplementation(
    (dir, cliSessionId) => (dir === '/mock/omp-sessions/ui-old' ? transcriptIn(dir, cliSessionId) : null)
  );
  return '/mock/omp-sessions/ui-old';
}

describe('resume without a source launch dir (legacy callers)', () => {
  it('resumes the bare id exactly as before', () => {
    provider.onSessionResumed!('ui-10', '/proj', {} as never, undefined, 'cli-10');
    expect(provider.buildArgs({ sessionId: 'ui-10', cliSessionId: 'cli-10', isResume: true, extraArgs: '' }))
      .toEqual(['-e', EXT, '--session', 'cli-10']);
  });

  it('a restored tab whose own launch dir holds a legacy transcript resumes the store copy', () => {
    // Tabs restored at startup keep their UI id, so their own launch dir is
    // the legacy dir: it must not shadow the store (audit 2026-12-10).
    vi.mocked(findTranscriptPathInFlatDir).mockImplementation(
      (dir) => (dir === '/mock/pi-sessions/ui-11' ? '/mock/pi-sessions/ui-11/x_cli-11.jsonl' : null)
    );
    provider.onSessionResumed!('ui-11', '/proj', {} as never, undefined, 'cli-11');
    expect(copyLegacyTranscriptSync).toHaveBeenCalledWith('/mock/pi-sessions/ui-11/x_cli-11.jsonl', '/mock/agent', true);
    expect(provider.buildArgs({ sessionId: 'ui-11', cliSessionId: 'cli-11', isResume: true, extraArgs: '' }))
      .toEqual(['-e', EXT, '--session', '/mock/agent/sessions/--proj--/x_cli-11.jsonl']);
  });
});

describe('getTranscriptPath order', () => {
  it('a legacy launch dir is consulted only after the CLI store', () => {
    vi.mocked(findTranscriptPathInFlatDir).mockReturnValue('/mock/pi-sessions/ui-1/x_cli-1.jsonl');
    vi.mocked(findTranscriptPathSync).mockReturnValue('/mock/agent/sessions/--proj--/x_cli-1.jsonl');
    expect(provider.getTranscriptPath('cli-1', '/proj', undefined, '/mock/pi-sessions/ui-1'))
      .toBe('/mock/agent/sessions/--proj--/x_cli-1.jsonl');
    vi.mocked(findTranscriptPathSync).mockReturnValue(null);
    expect(provider.getTranscriptPath('cli-1', '/proj', undefined, '/mock/pi-sessions/ui-1'))
      .toBe('/mock/pi-sessions/ui-1/x_cli-1.jsonl');
  });

  it('a store folder handed over by the watcher is checked first (cheap exact hit)', () => {
    vi.mocked(findTranscriptPathInFlatDir).mockReturnValue('/mock/agent/sessions/--proj--/x_cli-1.jsonl');
    expect(provider.getTranscriptPath('cli-1', '/proj', undefined, '/mock/agent/sessions/--proj--'))
      .toBe('/mock/agent/sessions/--proj--/x_cli-1.jsonl');
    expect(findTranscriptPathSync).not.toHaveBeenCalled();
  });
});
describe('OPEN-72a: resume falls back to any unmarked legacy dir', () => {
  it('copies a legacy transcript found outside the known dirs instead of dead-ending on the bare id', () => {
    // No sourceSessionDir, transcript lives in some other pre-move row's dir
    // the boot copy has not reached yet: the broad scan is the last candidate
    // before the bare id.
    vi.mocked(findLegacyTranscriptInUnmarkedDirs).mockReturnValue('/mock/pi-sessions/ui-old/x_cli-9.jsonl');
    provider.onSessionResumed!('ui-new', '/proj', {} as never, undefined, 'cli-9');
    expect(findLegacyTranscriptInUnmarkedDirs).toHaveBeenCalledWith(
      '/mock/pi-sessions', 'cli-9', '/proj', ['/mock/pi-sessions/ui-new'],
    );
    expect(copyLegacyTranscriptSync).toHaveBeenCalledWith('/mock/pi-sessions/ui-old/x_cli-9.jsonl', '/mock/agent', true);
    expect(provider.buildArgs({ sessionId: 'ui-new', cliSessionId: 'cli-9', isResume: true, extraArgs: '' }))
      .toEqual(['-e', EXT, '--session', '/mock/agent/sessions/--proj--/x_cli-9.jsonl']);
  });

  it('a dir-holding provider (OMP) never runs the broad scan', () => {
    const Omp = createPiCompatibleProvider({
      id: 'omp', displayName: 'OMP', binaryName: 'omp', watcher: watcher as never,
      sessionsRoot: () => '/mock/omp/sessions', readTitle: () => null, resumeFlag: '--resume',
      readsSettingsSessionDir: false, copiesLegacyTranscripts: false, discoverSharedRoots: true,
    });
    new Omp().onSessionResumed!('ui-o', '/proj', {} as never, undefined, 'cli-o');
    expect(findLegacyTranscriptInUnmarkedDirs).not.toHaveBeenCalled();
  });
});

describe('OPEN-72b: search skips files an incomplete copy pass already stored', () => {
  it('filters copied basenames out of a partial launch dir and keeps the rest', async () => {
    vi.mocked(listLaunchSessionDirs).mockResolvedValueOnce([{ dir: '/mock/pi-sessions/partial', mtimeMs: 1 }]);
    vi.mocked(launchDirCopiedFiles).mockReturnValue(new Set(['2026-01-01_copied.jsonl']));
    vi.mocked(scanFlatSessionDir).mockResolvedValue([
      { cliSessionId: 'copied', transcriptPath: '/mock/pi-sessions/partial/2026-01-01_copied.jsonl' },
      { cliSessionId: 'kept', transcriptPath: '/mock/pi-sessions/partial/2026-01-02_kept.jsonl' },
    ]);
    const result = await provider.discoverTranscripts();
    expect(result.descriptors.map((d) => d.transcriptPath)).toEqual(['/mock/pi-sessions/partial/2026-01-02_kept.jsonl']);
  });
});

describe('OPEN-72c: global search scans every profile override folder', () => {
  // A factory whose sessionsRoot honours configDir, so a profile root maps
  // back to its own agent dir the way production does (the shared factory
  // above pins one constant root).
  const ProfileAware = createPiCompatibleProvider({
    id: 'pi', displayName: 'Pi', binaryName: 'pi', watcher: watcher as never,
    sessionsRoot: (cd?: string) => (cd ? path.join(cd, 'sessions') : '/mock/agent/sessions'),
    readTitle: () => null, resumeFlag: '--session', readsSettingsSessionDir: true,
    copiesLegacyTranscripts: false, discoverSharedRoots: true,
  });

  it('scans a profile agent dir override, tagged with its profile', async () => {
    vi.mocked(collectProfileRoots).mockReturnValue(new Map([
      ['/mock/agent/sessions', undefined],
      ['/mock/profile-agent/sessions', 'p1'],
    ]));
    // Normalize separators: path.dirname yields backslashes on Windows.
    vi.mocked(sessionDirOverride).mockImplementation((agentDir: string) =>
      String(agentDir).replace(/\\/g, '/') === '/mock/profile-agent' ? '/mock/profile-flat' : undefined);
    const scanned: Array<[string, string | undefined]> = [];
    vi.mocked(scanFlatSessionDir).mockImplementation(async (dir: string, profileId) => {
      scanned.push([dir, profileId]);
      return [];
    });
    await new ProfileAware().discoverTranscripts();
    expect(scanned).toContainEqual(['/mock/profile-flat', 'p1']);
  });

  it('scans one folder once when the env override resolves every agent dir to it', async () => {
    vi.mocked(collectProfileRoots).mockReturnValue(new Map([
      ['/mock/agent/sessions', undefined],
      ['/mock/profile-agent/sessions', 'p1'],
    ]));
    vi.mocked(sessionDirOverride).mockReturnValue('/mock/env-flat');
    const scanned: string[] = [];
    vi.mocked(scanFlatSessionDir).mockImplementation(async (dir: string) => { scanned.push(dir); return []; });
    await provider.discoverTranscripts();
    expect(scanned).toEqual(['/mock/env-flat']);
  });
});

describe('OPEN-90: config reader walks the documented resource sources', () => {
  let fixture: string;
  const ConfigReader = createPiCompatibleProvider({
    id: 'pi', displayName: 'Pi', binaryName: 'pi', watcher: watcher as never,
    sessionsRoot: () => '/mock/agent/sessions', readTitle: () => null, resumeFlag: '--session',
    readsSettingsSessionDir: true, copiesLegacyTranscripts: false, discoverSharedRoots: false,
    mcpConfigDir: () => fixture,
  });

  beforeEach(() => {
    fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-open90-'));
  });
  afterEach(() => {
    fs.rmSync(fixture, { recursive: true, force: true });
  });

  function writeSkill(baseDir: string, name: string): string {
    const skillDir = path.join(baseDir, name);
    fs.mkdirSync(skillDir, { recursive: true });
    const file = path.join(skillDir, 'SKILL.md');
    fs.writeFileSync(file, `---\nname: ${name}\ndescription: desc-${name}\n---\n# ${name}\n`);
    return file;
  }

  function writeCommand(file: string, name: string): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `---\nname: ${name}\ndescription: desc-${name}\n---\n# ${name}\n`);
  }

  const reader = (): InstanceType<typeof ConfigReader> => new ConfigReader();

  it('resolves the settings.json skills/prompts arrays (relative paths, both scopes when trusted)', async () => {
    const project = path.join(fixture, 'proj');
    fs.mkdirSync(project, { recursive: true });
    fs.mkdirSync(path.join(fixture, 'extra-skills'), { recursive: true });
    writeSkill(path.join(fixture, 'extra-skills'), 'user-array-skill');
    writeCommand(path.join(fixture, 'extra-prompt.md'), 'user-array-command');
    fs.writeFileSync(path.join(fixture, 'settings.json'), JSON.stringify({
      skills: ['extra-skills', 'missing-dir', 42],
      prompts: ['extra-prompt.md'],
    }));
    fs.writeFileSync(path.join(fixture, 'trust.json'), JSON.stringify({ [project]: true }));
    fs.mkdirSync(path.join(project, '.pi'), { recursive: true });
    writeSkill(path.join(project, '.pi', 'proj-skills'), 'project-array-skill');
    writeCommand(path.join(project, '.pi', 'proj-prompt.md'), 'project-array-command');
    fs.writeFileSync(path.join(project, '.pi', 'settings.json'), JSON.stringify({
      skills: ['proj-skills'],
      prompts: ['proj-prompt.md'],
    }));
    const config = await reader().getConfig(project, fixture);
    expect(config.skills.map((s) => [s.name, s.scope])).toContainEqual(['user-array-skill', 'user']);
    expect(config.skills.map((s) => [s.name, s.scope])).toContainEqual(['project-array-skill', 'project']);
    expect(config.commands.map((c) => [c.name, c.scope])).toContainEqual(['user-array-command', 'user']);
    expect(config.commands.map((c) => [c.name, c.scope])).toContainEqual(['project-array-command', 'project']);
  });

  it('walks ancestor .agents/skills of a trusted project, stopping at the git root', async () => {
    const repo = path.join(fixture, 'repo');
    const project = path.join(repo, 'sub', 'proj');
    fs.mkdirSync(project, { recursive: true });
    fs.mkdirSync(path.join(repo, '.git'));
    writeSkill(path.join(repo, '.agents', 'skills'), 'git-root-skill');
    writeSkill(path.join(fixture, '.agents', 'skills'), 'above-git-root-skill');
    fs.writeFileSync(path.join(fixture, 'trust.json'), JSON.stringify({ [project]: true }));
    const config = await reader().getConfig(project, fixture);
    const names = config.skills.map((s) => s.name);
    expect(names).toContain('git-root-skill');
    expect(names).not.toContain('above-git-root-skill');
    const gitRootSkill = config.skills.find((s) => s.name === 'git-root-skill')!;
    expect(gitRootSkill.scope).toBe('project');
    // The walk itself is bounded even without a git root.
    const wandered = path.join(fixture, 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l', 'm', 'n', 'o', 'p', 'q', 'r');
    fs.mkdirSync(wandered, { recursive: true });
    const untrusted = await reader().getConfig(wandered, fixture);
    expect(untrusted.skills.map((s) => s.name)).not.toContain('git-root-skill');
  });

  it('scans npm-package skills bounded: direct packages only, capped, no dependency recursion', async () => {
    const nodeModules = path.join(fixture, 'npm', 'node_modules');
    writeSkill(path.join(nodeModules, 'aaa-pkg', 'skills'), 'npm-package-skill');
    writeSkill(path.join(nodeModules, '@scope', 'pkg-b', 'skills'), 'scoped-npm-skill');
    // A dependency of aaa-pkg: never walked (no recursion into package deps).
    writeSkill(path.join(nodeModules, 'aaa-pkg', 'node_modules', 'dep-pkg', 'skills'), 'dep-skill');
    // Beyond the cap (alphabetical): @scope/pkg-b + aaa-pkg + zz-000..zz-061
    // fill the 64-package budget; zz-062 and zz-063 must not be scanned.
    for (let i = 0; i < MAX_NPM_SKILL_PACKAGES + 2; i++) {
      const label = String(i).padStart(3, '0');
      writeSkill(path.join(nodeModules, `zz-${label}`, 'skills'), `zz-skill-${label}`);
    }
    const config = await reader().getConfig(path.join(fixture, 'proj'), fixture);
    const names = config.skills.map((s) => s.name);
    expect(names).toContain('npm-package-skill');
    expect(names).toContain('scoped-npm-skill');
    expect(names).not.toContain('dep-skill');
    expect(names).toContain('zz-skill-061');
    expect(names).not.toContain('zz-skill-062');
    expect(names).not.toContain('zz-skill-063');
  });

  it('a missing agent dir yields empty sections, never a throw', async () => {
    const config = await reader().getConfig(path.join(fixture, 'gone'), path.join(fixture, 'gone-agent'));
    expect(config.skills).toEqual([]);
    expect(config.commands).toEqual([]);
  });
});

describe('ephemeral runs (lead review)', () => {
  it('noSession adds --no-session on a fresh launch and never on a resume', () => {
    const p = new TranscriptProvider();
    expect(p.buildArgs({ sessionId: 'ui-r', cliSessionId: null, isResume: false, extraArgs: '', noSession: true }))
      .toEqual(['-e', EXT, '--no-session']);
    expect(p.buildArgs({ sessionId: 'ui-r', cliSessionId: 'cli-1', isResume: true, extraArgs: '', noSession: true }))
      .not.toContain('--no-session');
  });
});
