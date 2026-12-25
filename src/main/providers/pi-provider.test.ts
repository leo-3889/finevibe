import { vi, describe, it, expect, beforeEach } from 'vitest';

// The P4 copy itself is covered in legacy-transcript-copy.test; here a copy
// "fails", so a resume names the launch-dir file it found.
vi.mock('../legacy-transcript-copy', () => ({ isLaunchDirCopied: () => false, copyLegacyTranscriptSync: () => null, copyLegacyLaunchTranscripts: async () => null, launchDirCopiedFiles: () => new Set<string>(), findLegacyTranscriptInUnmarkedDirs: () => null }));
vi.mock('fs', () => ({
  existsSync: vi.fn(),
  mkdirSync: vi.fn(),
  writeFileSync: vi.fn(),
  // getConfig walks the agent dir with the sync safe-read helpers.
  readdirSync: vi.fn(() => { throw new Error('ENOENT'); }),
  readFileSync: vi.fn(() => { throw new Error('ENOENT'); }),
  promises: { readFile: vi.fn() },
}));
vi.mock('os', () => ({ homedir: () => '/mock/home', tmpdir: () => '/mock/tmp' }));
vi.mock('../pty-manager', () => ({ getFullPath: () => '/usr/local/bin:/usr/bin' }));
vi.mock('./resolve-binary', () => ({ resolveBinary: vi.fn(), validateBinaryExists: vi.fn(), validateBinaryExistsAsync: vi.fn(async () => true) }));
vi.mock('../pi-session-watcher', () => ({
  startPiSessionWatcher: vi.fn(),
  registerPendingPiSession: vi.fn(),
  unregisterPiSession: vi.fn(),
  stopPiSessionWatcher: vi.fn(),
}));
vi.mock('./pi-compatible-transcripts', () => ({
  createCompatibleTranscriptModule: (dir: string) => ({
    agentDir: (configDir?: string) => configDir ?? dir,
    sessionsRoot: (configDir?: string) => require('path').join(configDir ?? dir, 'sessions'),
  }),
  findTranscriptPathSync: vi.fn(),
  findTranscriptPathInFlatDir: vi.fn(() => null),
  scanTranscriptSessionsRoot: vi.fn(),
  indexCompatibleTranscript: vi.fn(),
  readTranscriptStatusSync: vi.fn(),
  readSessionExitReasonSync: vi.fn(),
  readTranscriptTitleWithSessionInfoSync: vi.fn(),
  sessionDirOverride: vi.fn(() => undefined),
}));

import * as fs from 'fs';
import * as path from 'path';
import { resolveBinary, validateBinaryExists } from './resolve-binary';
import { startPiSessionWatcher, registerPendingPiSession, unregisterPiSession } from '../pi-session-watcher';
import { PiProvider, _resetCachedPath } from './pi-provider';
import { findTranscriptPathSync, findTranscriptPathInFlatDir, readTranscriptStatusSync, readSessionExitReasonSync, readTranscriptTitleWithSessionInfoSync } from './pi-compatible-transcripts';
const mockReadFile = vi.mocked(fs.promises.readFile);
const mockReadFileSync = vi.mocked(fs.readFileSync as unknown as (p: string) => string);
const mockReaddirSync = vi.mocked(fs.readdirSync as unknown as (p: string) => string[]);
const mockResolveBinary = vi.mocked(resolveBinary);
const mockValidateBinaryExists = vi.mocked(validateBinaryExists);
const mockStartPiSessionWatcher = vi.mocked(startPiSessionWatcher);
const mockRegisterPendingPiSession = vi.mocked(registerPendingPiSession);
const mockUnregisterPiSession = vi.mocked(unregisterPiSession);

/** userData served by test/electron-stub.ts — 'electron' is aliased to it in vitest.config.ts. */
const MOCK_USER_DATA = '/mock/app-path';
/** The agent dir the Pi wrapper pins as its config-dir root (~/.pi/agent). */
const AGENT_DIR = path.join('/mock/home', '.pi', 'agent');
/** Normalize host separators for path comparisons in mocked fs answers. */
const n = (p: string) => p.replace(/\\/g, '/');
/** The session-report extension path every launch passes with `-e`. */
const EXT = path.join(MOCK_USER_DATA, 'cli-extensions', 'finevibe-session-report.ts');
/** The exclusive per-launch session dir a UI session id maps to (launch-session-dir.ts). */
const sessionDirFor = (uiSessionId: string) => path.join(MOCK_USER_DATA, 'pi-sessions', uiSessionId);

let provider: PiProvider;

beforeEach(() => {
  vi.clearAllMocks();
  // clearAllMocks keeps implementations: re-arm the safe-read defaults so a
  // per-test mockImplementation cannot leak into the next case.
  mockReadFile.mockReset();
  mockReadFileSync.mockReset().mockImplementation(() => { throw new Error('ENOENT'); });
  mockReaddirSync.mockReset().mockImplementation(() => { throw new Error('ENOENT'); });
  _resetCachedPath();
  provider = new PiProvider();
});

describe('meta', () => {
  it('has correct id, displayName, and binaryName', () => {
    expect(provider.meta.id).toBe('pi');
    expect(provider.meta.displayName).toBe('Pi');
    expect(provider.meta.binaryName).toBe('pi');
  });

  it('declares resume + system-prompt injection, no hooks/cost/context', () => {
    const caps = provider.meta.capabilities;
    expect(caps.sessionResume).toBe(true);
    expect(caps.costTracking).toBe(false);
    expect(caps.polledStatus).toBe(true);
    expect(caps.hookStatus).toBe(false);
    expect(caps.shiftEnterNewline).toBe(false);
    expect(caps.pendingPromptTrigger).toBe('startup-arg');
    expect(caps.systemPromptInjection).toBe(true);
    // Permanent non-goal: the Pi author explicitly rejects a built-in plan mode
    // (pi-mono blog + README) — the UI shows a disabled checkbox with a tooltip.
    expect(caps.planModeArg).toBeUndefined();
  });

  it('has defaultContextWindowSize of 200,000', () => {
    expect(provider.meta.defaultContextWindowSize).toBe(200_000);
  });
});

describe('resolveBinaryPath / validatePrerequisites', () => {
  it('delegates to the binary helpers with "pi"', () => {
    mockResolveBinary.mockReturnValue('/bin/pi');
    expect(provider.resolveBinaryPath()).toBe('/bin/pi');
    expect(mockResolveBinary).toHaveBeenCalledWith('pi', expect.anything());
    mockValidateBinaryExists.mockReturnValue(true);
    expect(provider.validatePrerequisites()).toBe(true);
    expect(mockValidateBinaryExists).toHaveBeenCalledWith('pi');
  });
});

describe('buildEnv', () => {
  it('sets PATH to the augmented PATH and preserves existing vars', () => {
    const env = provider.buildEnv('sess-1', { FOO: 'bar' });
    expect(env.PATH).toBe('/usr/local/bin:/usr/bin');
    expect(env.FOO).toBe('bar');
    expect(env.PI_CODING_AGENT_DIR).toBeUndefined();
    // T2: the on-host hook block reads the session id from this var (inert
    // locally; forwarded into the remote command by remoteEnvPrefix).
    expect(env.FINEVIBE_SESSION_ID).toBe('sess-1');
  });

  it('sets PI_CODING_AGENT_DIR when a configDir is given', () => {
    const env = provider.buildEnv('sess-1', {}, { configDir: '/profiles/work' });
    expect(env.PI_CODING_AGENT_DIR).toBe('/profiles/work');
  });

  it('strips inherited profile and storage selectors case-insensitively', () => {
    const env = provider.buildEnv('sess-1', {
      Pi_Config_Dir: '/inherited',
      pi_profile: 'work',
      PI_CODING_AGENT_SESSION_DIR: '/sessions',
      SAFE: 'yes',
    });
    expect(env.PI_CONFIG_DIR).toBeUndefined();
    expect(env.Pi_Config_Dir).toBeUndefined();
    expect(env.PI_PROFILE).toBeUndefined();
    expect(env.pi_profile).toBeUndefined();
    // The user's own session-folder choice is kept: the CLI honours it and
    // FineVibe's lookups follow it (owner decision, 2026-12-09).
    expect(env.PI_CODING_AGENT_SESSION_DIR).toBe('/sessions');
    // The per-tab report file the session-report extension appends to.
    expect(env.FINEVIBE_SESSION_REPORT).toBe(path.join(sessionDirFor('sess-1'), 'session-report.ndjson'));
    expect(env.SAFE).toBe('yes');
  });

  it('keeps the pinned profile when a configDir is given (default vs custom)', () => {
    const env = provider.buildEnv('sess-1', { PI_CODING_AGENT_DIR: '/inherited' }, { configDir: '/profiles/work' });
    expect(env.PI_CODING_AGENT_DIR).toBe('/profiles/work');
  });
});

describe('buildArgs', () => {
  it('always starts with the exclusive per-launch --session-dir', () => {
    expect(provider.buildArgs({ sessionId: 'sess-1', cliSessionId: null, isResume: false, extraArgs: '' }))
      .toEqual(['-e', EXT]);
  });

  it('returns ["--session", id] after the session dir when resuming', () => {
    expect(provider.buildArgs({ sessionId: 'sess-1', cliSessionId: 'sid-1', isResume: true, extraArgs: '' }))
      .toEqual(['-e', EXT, '--session', 'sid-1']);
  });

  it('omits --session when isResume=false', () => {
    expect(provider.buildArgs({ sessionId: 'sess-1', cliSessionId: 'sid-1', isResume: false, extraArgs: '' }))
      .toEqual(['-e', EXT]);
  });

  it('splits extraArgs on whitespace and appends', () => {
    expect(provider.buildArgs({ sessionId: 'sess-1', cliSessionId: null, isResume: false, extraArgs: '--provider olla  --model thinking' }))
      .toEqual(['-e', EXT, '--provider', 'olla', '--model', 'thinking']);
  });

  it('appends --append-system-prompt when systemPrompt is provided', () => {
    expect(provider.buildArgs({ sessionId: 'sess-1', cliSessionId: null, isResume: false, extraArgs: '', systemPrompt: 'You are the CMO.' }))
      .toEqual(['-e', EXT, '--append-system-prompt', 'You are the CMO.']);
  });

  it('appends initialPrompt as a positional message arg', () => {
    expect(provider.buildArgs({ sessionId: 'sess-1', cliSessionId: null, isResume: false, extraArgs: '', initialPrompt: 'Fix the bug' }))
      .toEqual(['-e', EXT, 'Fix the bug']);
  });

  it('combines resume, extraArgs, systemPrompt, and initialPrompt', () => {
    expect(provider.buildArgs({ sessionId: 'sess-1', cliSessionId: 'sid-1', isResume: true, extraArgs: '--model x', systemPrompt: 'sp', initialPrompt: 'go' }))
      .toEqual(['-e', EXT, '--session', 'sid-1', '--model', 'x', '--append-system-prompt', 'sp', 'go']);
  });

  it('tokenizes quoted extra args (spaces stay inside one argument)', () => {
    expect(provider.buildArgs({ sessionId: 'sess-1', cliSessionId: null, isResume: false, extraArgs: '--append-system-prompt "Use concise replies"' }))
      .toEqual(['-e', EXT, '--append-system-prompt', 'Use concise replies']);
  });

  it('preserves empty quoted extra args', () => {
    expect(provider.buildArgs({ sessionId: 'sess-1', cliSessionId: null, isResume: false, extraArgs: '--flag ""' }))
      .toEqual(['-e', EXT, '--flag', '']);
  });

  it('keeps a system prompt starting with option characters as one argument', () => {
    expect(provider.buildArgs({ sessionId: 'sess-1', cliSessionId: null, isResume: false, extraArgs: '', systemPrompt: '--foo bar' }))
      .toEqual(['-e', EXT, '--append-system-prompt', '--foo bar']);
  });

  it('keeps an initial prompt starting with option characters as one argument', () => {
    expect(provider.buildArgs({ sessionId: 'sess-1', cliSessionId: null, isResume: false, extraArgs: '', initialPrompt: '--foo' }))
      .toEqual(['-e', EXT, ' --foo']);
  });

  it('a fresh launch pins no id and passes no --session-dir: the CLI store and the report own it', () => {
    provider.onSessionStarted!('ui-9', '/proj', {} as any);
    expect(provider.buildArgs({ sessionId: 'ui-9', cliSessionId: null, isResume: false, extraArgs: '' }))
      .toEqual(['-e', EXT]);
  });

  it('resumes the target established by onSessionResumed', () => {
    provider.onSessionResumed!('ui-10', '/proj', {} as any, undefined, 'cli-10');
    expect(provider.buildArgs({ sessionId: 'ui-10', cliSessionId: 'cli-10', isResume: true, extraArgs: '' }))
      .toEqual(['-e', EXT, '--session', 'cli-10']);
  });
});

describe('no-op lifecycle methods', () => {
  it('installHooks resolves without side effects', async () => {
    await expect(provider.installHooks()).resolves.toBeUndefined();
  });

  it('installStatusScripts / cleanup / reinstallSettings do not throw', () => {
    expect(() => provider.installStatusScripts()).not.toThrow();
    expect(() => provider.cleanup()).not.toThrow();
    expect(() => provider.reinstallSettings()).not.toThrow();
  });

  it('validateSettings reports complete (Pi has no hooks or status line)', () => {
    expect(provider.validateSettings()).toEqual({ statusLine: 'finevibe', hooks: 'complete', hookDetails: {} });
  });

  it('getShiftEnterSequence returns null', () => {
    expect(provider.getShiftEnterSequence()).toBeNull();
  });
});

describe('session id discovery hooks', () => {
  it('onSessionStarted starts the watcher and registers the pending session', () => {
    // No seed and no pinned id: the CLI writes its own store and the
    // session-report extension names the transcript.
    provider.onSessionStarted!('ui-1', '/proj', {} as any, '/profiles/work');
    expect(mockStartPiSessionWatcher).toHaveBeenCalled();
    expect(mockRegisterPendingPiSession).toHaveBeenCalledWith('ui-1', '/proj', '/profiles/work', {
      sessionDir: sessionDirFor('ui-1'),
    });
  });

  it('onSessionExited unregisters the pending session', () => {
    provider.onSessionExited!('ui-1');
    expect(mockUnregisterPiSession).toHaveBeenCalledWith('ui-1');
  });

  it('onSessionResumed registers the known cli id as an adopted entry', () => {
    vi.mocked(findTranscriptPathInFlatDir).mockReturnValueOnce('/mock/launch/ui-4/cli-9.jsonl');
    provider.onSessionResumed!('ui-4', '/proj', {} as any, '/profiles/work', 'cli-9');
    expect(mockRegisterPendingPiSession).toHaveBeenCalledWith('ui-4', '/proj', '/profiles/work', {
      sessionDir: sessionDirFor('ui-4'),
      knownCliId: 'cli-9',
      adoptedFile: '/mock/launch/ui-4/cli-9.jsonl',
    });
    // The launch's own dir is searched first for the adopted transcript.
    expect(findTranscriptPathInFlatDir).toHaveBeenCalledWith(sessionDirFor('ui-4'), 'cli-9', '/proj');
  });
});

describe('getConfig', () => {
  it('surfaces MCP servers from mcp.json', async () => {
    mockReadFile.mockResolvedValueOnce(JSON.stringify({
      mcpServers: { agentmemory: { command: 'npx', args: ['-y', 'pkg'] } },
    }) as any);
    const config = await provider.getConfig('/some/path');
    expect(config.mcpServers).toHaveLength(1);
    expect(config.mcpServers[0].name).toBe('agentmemory');
    expect(config.mcpServers[0].url).toBe('npx -y pkg');
    expect(config.mcpServers[0].scope).toBe('user');
    expect(config.agents).toEqual([]);
  });

  it('skips a null server entry without wiping the valid ones', async () => {
    mockReadFile.mockResolvedValueOnce(JSON.stringify({
      mcpServers: { good: { command: 'npx', args: ['-y', 'pkg'] }, broken: null },
    }) as any);
    const config = await provider.getConfig('/some/path');
    expect(config.mcpServers).toHaveLength(1);
    expect(config.mcpServers[0].name).toBe('good');
  });

  it('returns an empty config when mcp.json is missing', async () => {
    mockReadFile.mockRejectedValueOnce(new Error('ENOENT'));
    const config = await provider.getConfig('/some/path');
    expect(config).toEqual({ mcpServers: [], agents: [], skills: [], commands: [] });
    // Pi/Pi-Bolt now walk every section, so nothing is declared unread.
    expect(config.unreadSections).toBeUndefined();
  });

  it('reads agents, skills and prompt commands from the agent dir as user scope', async () => {
    mockReaddirSync.mockImplementation(((dirPath: string) => {
      if (n(String(dirPath)) === n(path.join(AGENT_DIR, 'agents'))) return ['agent-a.md'];
      if (n(String(dirPath)) === n(path.join(AGENT_DIR, 'skills'))) return ['skill-a'];
      if (n(String(dirPath)) === n(path.join(AGENT_DIR, 'prompts'))) return ['cmd-a.md', 'notes.txt'];
      throw new Error('ENOENT');
    }) as never);
    mockReadFileSync.mockImplementation(((inputPath: string) => {
      const file = n(String(inputPath));
      if (file === n(path.join(AGENT_DIR, 'agents', 'agent-a.md'))) return '---\nname: AgentA\n---\nbody';
      if (file === n(path.join(AGENT_DIR, 'skills', 'skill-a', 'SKILL.md'))) return '---\nname: SkillA\ndescription: A skill\n---\n';
      if (file === n(path.join(AGENT_DIR, 'prompts', 'cmd-a.md'))) return '---\nname: CmdA\ndescription: Ship it\n---\n';
      throw new Error('ENOENT');
    }) as never);

    const config = await provider.getConfig('/project');
    expect(config.agents).toEqual([
      { name: 'AgentA', model: '', category: 'plugin', scope: 'user', filePath: path.join(AGENT_DIR, 'agents', 'agent-a.md') },
    ]);
    expect(config.skills).toEqual([
      { name: 'SkillA', description: 'A skill', scope: 'user', filePath: path.join(AGENT_DIR, 'skills', 'skill-a', 'SKILL.md') },
    ]);
    expect(config.commands).toEqual([
      { name: 'CmdA', description: 'Ship it', scope: 'user', filePath: path.join(AGENT_DIR, 'prompts', 'cmd-a.md') },
    ]);
    expect(config.unreadSections).toBeUndefined();
  });

  it('adds project .pi entries, all scoped project, when trust.json marks the project trusted', async () => {
    const projectRoot = path.resolve('/project');
    mockReadFileSync.mockImplementation(((inputPath: string) => {
      const file = n(String(inputPath));
      if (file === n(path.join(AGENT_DIR, 'trust.json'))) return JSON.stringify({ [projectRoot]: true });
      if (file === n(path.join(projectRoot, '.pi', 'skills', 'proj-skill', 'SKILL.md'))) return '---\nname: ProjSkill\n---\n';
      if (file === n(path.join(projectRoot, '.pi', 'prompts', 'proj-cmd.md'))) return '---\ndescription: Project cmd\n---\n';
      throw new Error('ENOENT');
    }) as never);
    mockReaddirSync.mockImplementation(((dirPath: string) => {
      const dir = n(String(dirPath));
      if (dir === n(path.join(projectRoot, '.pi', 'skills'))) return ['proj-skill'];
      if (dir === n(path.join(projectRoot, '.pi', 'prompts'))) return ['proj-cmd.md'];
      throw new Error('ENOENT');
    }) as never);
    mockReadFile.mockImplementation(((inputPath: string) => {
      const file = n(String(inputPath));
      if (file === n(path.join(AGENT_DIR, 'mcp.json'))) return Promise.resolve(JSON.stringify({ mcpServers: { userSrv: { command: 'npx' } } }));
      if (file === n(path.join(projectRoot, '.pi', 'mcp.json'))) return Promise.resolve(JSON.stringify({ mcpServers: { projSrv: { url: 'http://proj' } } }));
      return Promise.reject(new Error('ENOENT'));
    }) as never);

    const config = await provider.getConfig('/project');
    expect(config.mcpServers).toEqual([
      { name: 'userSrv', url: 'npx', status: 'configured', scope: 'user', filePath: path.join(AGENT_DIR, 'mcp.json') },
      { name: 'projSrv', url: 'http://proj', status: 'configured', scope: 'project', filePath: path.join(projectRoot, '.pi', 'mcp.json') },
    ]);
    expect(config.skills).toEqual([
      { name: 'ProjSkill', description: '', scope: 'project', filePath: path.join(projectRoot, '.pi', 'skills', 'proj-skill', 'SKILL.md') },
    ]);
    expect(config.commands).toEqual([
      { name: 'proj-cmd', description: 'Project cmd', scope: 'project', filePath: path.join(projectRoot, '.pi', 'prompts', 'proj-cmd.md') },
    ]);
  });

  it('reads no project .pi entries when trust.json is absent or false', async () => {
    const projectRoot = path.resolve('/project');
    mockReaddirSync.mockImplementation(((dirPath: string) => {
      const dir = n(String(dirPath));
      if (dir === n(path.join(projectRoot, '.pi', 'skills'))) return ['proj-skill'];
      if (dir === n(path.join(projectRoot, '.pi', 'prompts'))) return ['proj-cmd.md'];
      throw new Error('ENOENT');
    }) as never);
    mockReadFileSync.mockImplementation(((inputPath: string) => {
      if (n(String(inputPath)) === n(path.join(AGENT_DIR, 'trust.json'))) return JSON.stringify({ [projectRoot]: false });
      throw new Error('ENOENT');
    }) as never);

    const config = await provider.getConfig('/project');
    expect(config.skills).toEqual([]);
    expect(config.commands).toEqual([]);
    expect(config.mcpServers).toEqual([]);
  });

  it.runIf(process.platform === 'win32')('matches a trust.json key written with different separators', async () => {
    const projectRoot = path.resolve('/project');
    // The CLI may key trust.json with forward slashes instead of backslashes.
    const trustKey = projectRoot.replace(/\\/g, '/');
    mockReadFileSync.mockImplementation(((inputPath: string) => {
      if (n(String(inputPath)) === n(path.join(AGENT_DIR, 'trust.json'))) return JSON.stringify({ [trustKey]: true });
      throw new Error('ENOENT');
    }) as never);
    mockReaddirSync.mockImplementation(((dirPath: string) => {
      const dir = n(String(dirPath));
      if (dir === n(path.join(projectRoot, '.pi', 'prompts'))) return ['proj-cmd.md'];
      throw new Error('ENOENT');
    }) as never);

    const config = await provider.getConfig(projectRoot);
    expect(config.commands).toEqual([
      { name: 'proj-cmd', description: '', scope: 'project', filePath: path.join(projectRoot, '.pi', 'prompts', 'proj-cmd.md') },
    ]);
  });
});

describe('readSessionTitle', () => {
  it('adopts the newest session_info name from the given transcript path', () => {
    vi.mocked(readTranscriptTitleWithSessionInfoSync).mockReturnValue('Refactor auth module');

    expect(provider.readSessionTitle!('/sessions/dir-a/2026.jsonl')).toBe('Refactor auth module');
    expect(readTranscriptTitleWithSessionInfoSync).toHaveBeenCalledWith('/sessions/dir-a/2026.jsonl');
  });

  it('returns null when the transcript carries no session name', () => {
    vi.mocked(readTranscriptTitleWithSessionInfoSync).mockReturnValue(null);

    expect(provider.readSessionTitle!('/sessions/dir-a/2026.jsonl')).toBeNull();
  });

  it('declares selfTitles so transcript-sync mirrors the title', () => {
    expect(provider.meta.capabilities.selfTitles).toBe(true);
  });
});

describe('readSessionStatus', () => {
  it('derives status from the given transcript tail', () => {
    vi.mocked(readTranscriptStatusSync).mockReturnValue('completed');

    expect(provider.readSessionStatus!('/sessions/dir-a/2026.jsonl')).toBe('completed');
    expect(readTranscriptStatusSync).toHaveBeenCalledWith('/sessions/dir-a/2026.jsonl');
  });

  it('returns null when the tail yields no status', () => {
    vi.mocked(readTranscriptStatusSync).mockReturnValue(null);

    expect(provider.readSessionStatus!('/sessions/dir-a/2026.jsonl')).toBeNull();
  });
});

describe('readSessionExitReason', () => {
  it('reads the exit reason from the given transcript path', () => {
    vi.mocked(readSessionExitReasonSync).mockReturnValue({ reason: 'unhandled_rejection', kind: 'fatal' });

    expect(provider.readSessionExitReason!('/sessions/dir-a/2026.jsonl')).toEqual({ reason: 'unhandled_rejection', kind: 'fatal' });
    expect(readSessionExitReasonSync).toHaveBeenCalledWith('/sessions/dir-a/2026.jsonl');
  });

  it('returns null when the transcript has no session_exit', () => {
    vi.mocked(readSessionExitReasonSync).mockReturnValue(null);

    expect(provider.readSessionExitReason!('/sessions/dir-a/2026.jsonl')).toBeNull();
  });
});

describe('getTranscriptPath', () => {
  it('resolves the transcript path the sync caches and reads from', () => {
    vi.mocked(findTranscriptPathSync).mockReturnValue('/sessions/dir-a/2026.jsonl');

    expect(provider.getTranscriptPath!('cli-9', '/proj', '/profiles/work')).toBe('/sessions/dir-a/2026.jsonl');
    expect(findTranscriptPathSync).toHaveBeenCalledWith(expect.any(Function), 'cli-9', '/proj', '/profiles/work');
  });

});
