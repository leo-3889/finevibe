import { vi } from 'vitest';
import * as path from 'path';
import { isWin } from '../platform';

vi.mock('fs', () => ({
  existsSync: vi.fn(),
  statSync: vi.fn(() => { throw new Error('ENOENT'); }),
}));

vi.mock('os', () => ({
  homedir: () => '/mock/home',
}));

vi.mock('child_process', () => ({
  execSync: vi.fn(),
  execFileSync: vi.fn(),
  execFile: vi.fn(),
}));

vi.mock('../pty-manager', () => ({
  getFullPath: vi.fn(() => isWin ? '/usr/local/bin;/usr/bin' : '/usr/local/bin:/usr/bin'),
  getFullPathAsync: vi.fn(() => Promise.resolve('')),
}));

vi.mock('../copilot-config', () => ({
  getCopilotConfig: vi.fn(async () => ({ mcpServers: [], agents: [], skills: [], commands: [] })),
  AGENT_EXT: '.agent.md',
}));

vi.mock('../config-watcher', () => ({
  startConfigWatcher: vi.fn(),
  stopConfigWatcher: vi.fn(),
}));

vi.mock('../copilot-hooks', () => ({
  installCopilotHooks: vi.fn(),
  validateCopilotHooks: vi.fn(() => ({ statusLine: 'finevibe', hooks: 'complete', hookDetails: {} })),
  cleanupCopilotHooks: vi.fn(),
  SESSION_ID_VAR: 'FINEVIBE_SESSION_ID',
}));

vi.mock('./agent-files', () => ({
  writeAgentFile: vi.fn(async (dir: string, slug: string, _content: string, ext: string) => ({
    filePath: `${dir}/${slug}${ext}`,
  })),
  deleteAgentFile: vi.fn(async () => undefined),
}));

import * as fs from 'fs';
import { execFileSync } from 'child_process';
import { CopilotProvider, _resetCachedPath } from './copilot-provider';
import { getCopilotConfig } from '../copilot-config';
import { startConfigWatcher, stopConfigWatcher } from '../config-watcher';
import { installCopilotHooks, validateCopilotHooks, cleanupCopilotHooks } from '../copilot-hooks';
import { writeAgentFile, deleteAgentFile } from './agent-files';
import { invalidateBinaryCache } from './resolve-binary';

const mockStatSync = vi.mocked(fs.statSync);
const mockExistsSync = vi.mocked(fs.existsSync);
const mockExecFileSync = vi.mocked(execFileSync);
const fileStat = { isFile: () => true } as fs.Stats;
const mockGetCopilotConfig = vi.mocked(getCopilotConfig);
const mockStartConfigWatcher = vi.mocked(startConfigWatcher);
const mockStopConfigWatcher = vi.mocked(stopConfigWatcher);
const mockInstallCopilotHooks = vi.mocked(installCopilotHooks);
const mockValidateCopilotHooks = vi.mocked(validateCopilotHooks);
const mockCleanupCopilotHooks = vi.mocked(cleanupCopilotHooks);

let provider: CopilotProvider;

beforeEach(() => {
  vi.clearAllMocks();
  // Order-independence: clearAllMocks keeps IMPLEMENTATIONS - a shuffled
  // predecessor's statSync/execFileSync probe answers leaked into this case.
  mockStatSync.mockReset();
  mockExecFileSync.mockReset();
  mockExistsSync.mockReset();
  mockStatSync.mockImplementation(() => { throw new Error('ENOENT'); });
  _resetCachedPath();
  invalidateBinaryCache();
  provider = new CopilotProvider();
});

describe('meta', () => {
  it('has correct id, displayName, and binaryName', () => {
    expect(provider.meta.id).toBe('copilot');
    expect(provider.meta.displayName).toBe('GitHub Copilot');
    expect(provider.meta.binaryName).toBe('copilot');
  });

  it('has sessionResume and hookStatus capabilities enabled', () => {
    const caps = provider.meta.capabilities;
    expect(caps.sessionResume).toBe(true);
    expect(caps.costTracking).toBe(false);
    expect(caps.contextWindow).toBe(false);
    expect(caps.hookStatus).toBe(true);
    expect(caps.mcpWritable).toBe(false);
    expect(caps.shiftEnterNewline).toBe(false);
    expect(caps.pendingPromptTrigger).toBe('startup-arg');
    expect(caps.planModeArg).toBe('--mode plan');
  });

  it('has defaultContextWindowSize of 128,000', () => {
    expect(provider.meta.defaultContextWindowSize).toBe(128_000);
  });
});

describe('resolveBinaryPath', () => {
  const firstCandidate = isWin
    ? path.join('/mock/home', 'AppData', 'Roaming', 'npm', 'copilot.cmd')
    : '/usr/local/bin/copilot';

  it('returns candidate path when statSync finds a file', () => {
    mockStatSync.mockImplementation((p) => {
      if (p === firstCandidate) return fileStat;
      throw new Error('ENOENT');
    });
    expect(provider.resolveBinaryPath()).toBe(firstCandidate);
  });

  it(`falls back to ${isWin ? 'where' : 'which'} copilot when no candidate exists`, () => {
    mockExecFileSync.mockReturnValue('/some/other/path/copilot\n' as any);
    expect(provider.resolveBinaryPath()).toBe('/some/other/path/copilot');
  });

  it('falls back to bare "copilot" when both candidate and which fail', () => {
    mockExecFileSync.mockImplementation(() => { throw new Error('not found'); });
    expect(provider.resolveBinaryPath()).toBe('copilot');
  });

  it('caches result on subsequent calls while the binary exists', () => {
    mockStatSync.mockImplementation((p) => {
      if (p === firstCandidate) return fileStat;
      throw new Error('ENOENT');
    });
    provider.resolveBinaryPath();
    const probesAfterFirst = mockExecFileSync.mock.calls.length;
    // P2-26: cache hit = one stat, zero subprocess re-probes.
    expect(provider.resolveBinaryPath()).toBe(firstCandidate);
    expect(mockExecFileSync).toHaveBeenCalledTimes(probesAfterFirst);
  });

  it('re-resolves when the cached binary disappears', () => {
    mockStatSync.mockImplementation((p) => {
      if (p === firstCandidate) return fileStat;
      throw new Error('ENOENT');
    });
    provider.resolveBinaryPath();
    mockStatSync.mockImplementation(() => { throw new Error('ENOENT'); });
    mockExecFileSync.mockReturnValue('/some/other/path/copilot\n' as any);
    expect(provider.resolveBinaryPath()).toBe('/some/other/path/copilot');
  });
});

describe('validatePrerequisites', () => {
  const validateCandidate = isWin
    ? path.join('/mock/home', 'AppData', 'Roaming', 'npm', 'copilot.cmd')
    : '/opt/homebrew/bin/copilot';

  it('returns true when binary found via statSync', () => {
    mockStatSync.mockImplementation((p) => {
      if (p === validateCandidate) return fileStat;
      throw new Error('ENOENT');
    });
    expect(provider.validatePrerequisites()).toBe(true);
  });

  it('returns true when binary found via which', () => {
    mockExistsSync.mockReturnValue(false);
    mockExecFileSync.mockReturnValue('/resolved/copilot\n' as any);
    expect(provider.validatePrerequisites()).toBe(true);
  });

  it('returns false when binary not found anywhere', () => {
    mockExistsSync.mockReturnValue(false);
    mockExecFileSync.mockImplementation(() => { throw new Error('not found'); });
    expect(provider.validatePrerequisites()).toBe(false);
  });
});

describe('buildEnv', () => {
  it('sets PATH to the augmented PATH', () => {
    const env = provider.buildEnv('sess-123', {});
    expect(env.PATH).toBe(isWin ? '/usr/local/bin;/usr/bin' : '/usr/local/bin:/usr/bin');
  });

  it('sets FINEVIBE_SESSION_ID to the session ID', () => {
    const env = provider.buildEnv('sess-123', {});
    expect(env.FINEVIBE_SESSION_ID).toBe('sess-123');
  });

  it('preserves existing env vars', () => {
    const env = provider.buildEnv('sess-123', { SOME_VAR: '/custom', OTHER: 'val' });
    expect(env.SOME_VAR).toBe('/custom');
    expect(env.OTHER).toBe('val');
  });

  it('drops an inherited COPILOT_HOME (P2-85 ambient twin)', () => {
    // The per-session drop in env-vars.ts gates renderer-supplied vars; an
    // ambient COPILOT_HOME in the app's own environment reached the child
    // via baseEnv and relocated the CLI data tree away from every consumer.
    const env = provider.buildEnv('sess-123', { COPILOT_HOME: '/foreign' });
    expect(env.COPILOT_HOME).toBeUndefined();
  });
});

describe('buildArgs', () => {
  it('returns ["--resume=<id>"] when isResume=true with cliSessionId', () => {
    const args = provider.buildArgs({ sessionId: 'sess-1', cliSessionId: 'sid-1', isResume: true, extraArgs: '' });
    expect(args).toEqual(['--resume=sid-1']);
  });

  it('returns [] when isResume=false with cliSessionId (no continue-in-place)', () => {
    const args = provider.buildArgs({ sessionId: 'sess-1', cliSessionId: 'sid-1', isResume: false, extraArgs: '' });
    expect(args).toEqual([]);
  });

  it('returns [] when cliSessionId is null', () => {
    const args = provider.buildArgs({ sessionId: 'sess-1', cliSessionId: null, isResume: false, extraArgs: '' });
    expect(args).toEqual([]);
  });

  it('passes initialPrompt as -i arg when not resuming', () => {
    const args = provider.buildArgs({ sessionId: 'sess-1', cliSessionId: null, isResume: false, extraArgs: '', initialPrompt: 'fix the bug' });
    expect(args).toEqual(['-i', 'fix the bug']);
  });

  it('passes the queued prompt on the resume branch too (terminal-pane hands it over for every startup-arg provider)', () => {
    const args = provider.buildArgs({ sessionId: 'sess-1', cliSessionId: 'sid-1', isResume: true, extraArgs: '', initialPrompt: 'fix the bug' });
    expect(args).toEqual(['--resume=sid-1', '-i', 'fix the bug']);
  });

  it('splits extraArgs on whitespace and appends', () => {
    const args = provider.buildArgs({ sessionId: 'sess-1', cliSessionId: null, isResume: false, extraArgs: '--model gpt-5.2  --autopilot' });
    expect(args).toEqual(['--model', 'gpt-5.2', '--autopilot']);
  });

  it('combines resume args and extra args', () => {
    const args = provider.buildArgs({ sessionId: 'sess-1', cliSessionId: 'sid-1', isResume: true, extraArgs: '--model gpt-5.2' });
    expect(args).toEqual(['--resume=sid-1', '--model', 'gpt-5.2']);
  });

  it('tokenizes quoted extra args (spaces stay inside one argument)', () => {
    const args = provider.buildArgs({ sessionId: 'sess-1', cliSessionId: null, isResume: false, extraArgs: '--model "my model"' });
    expect(args).toEqual(['--model', 'my model']);
  });

  it('preserves empty quoted extra args', () => {
    const args = provider.buildArgs({ sessionId: 'sess-1', cliSessionId: null, isResume: false, extraArgs: '--flag ""' });
    expect(args).toEqual(['--flag', '']);
  });

  it('does not emit a system-prompt flag (Copilot CLI has none; team chat is gated off this provider)', () => {
    const args = provider.buildArgs({ sessionId: 'sess-1', cliSessionId: null, isResume: false, extraArgs: '', systemPrompt: 'You are the CMO.' });
    expect(args).not.toContain('--system-prompt');
    expect(args).not.toContain('You are the CMO.');
  });

  it('declares systemPromptInjection capability as false', () => {
    expect(provider.meta.capabilities.systemPromptInjection).toBe(false);
  });
});

describe('getShiftEnterSequence', () => {
  it('returns null', () => {
    expect(provider.getShiftEnterSequence()).toBeNull();
  });
});

describe('hooks integration', () => {
  it('installHooks delegates to installCopilotHooks with projectPath', async () => {
    await provider.installHooks(null, '/some/project');
    expect(mockInstallCopilotHooks).toHaveBeenCalledWith('/some/project');
  });

  it('validateSettings delegates to validateCopilotHooks with projectPath', () => {
    const result = provider.validateSettings('/some/project');
    expect(mockValidateCopilotHooks).toHaveBeenCalledWith('/some/project');
    expect(result).toEqual({ statusLine: 'finevibe', hooks: 'complete', hookDetails: {} });
  });

  it('cleanup calls cleanupCopilotHooks and stopConfigWatcher', () => {
    provider.cleanup();
    expect(mockStopConfigWatcher).toHaveBeenCalled();
    expect(mockCleanupCopilotHooks).toHaveBeenCalled();
  });

  it('reinstallSettings delegates to installCopilotHooks', () => {
    provider.reinstallSettings();
    expect(mockInstallCopilotHooks).toHaveBeenCalled();
  });

  // P2-55: the banner is validated against the session's project — the
  // Fix Settings CTA must repair THAT project, not the user-scope /
  // last-installed fallback.
  it('reinstallSettings repairs the banner project', () => {
    provider.reinstallSettings(undefined, '/some/project');
    expect(mockInstallCopilotHooks).toHaveBeenCalledWith('/some/project');
  });
});

describe('agent install/remove', () => {
  const agentsDir = path.join('/mock/home', '.copilot', 'agents');

  it('installAgent writes <slug>.agent.md (Copilot CLI native extension)', async () => {
    const result = await provider.installAgent('cmo', '---\nname: cmo\n---\nhi');
    expect(writeAgentFile).toHaveBeenCalledWith(agentsDir, 'cmo', '---\nname: cmo\n---\nhi', '.agent.md');
    expect(result.filePath).toBe(`${agentsDir}/cmo.agent.md`);
  });

  it('removeAgent deletes <slug>.agent.md', async () => {
    await provider.removeAgent('cmo');
    expect(deleteAgentFile).toHaveBeenCalledWith(agentsDir, 'cmo', '.agent.md');
  });
});

describe('other methods', () => {
  it('getConfig delegates to copilot config reader', async () => {
    const config = { mcpServers: [{ name: 'a', url: 'b', status: 'configured', scope: 'user' as const, filePath: '/x' }], agents: [], skills: [], commands: [] };
    mockGetCopilotConfig.mockResolvedValueOnce(config);
    await expect(provider.getConfig('/some/path')).resolves.toEqual(config);
    expect(mockGetCopilotConfig).toHaveBeenCalledWith('/some/path');
  });

  it('installStatusScripts does not throw', () => {
    expect(() => provider.installStatusScripts()).not.toThrow();
  });

  it('starts a copilot config watcher', () => {
    const win = { id: 1 } as any;
    provider.startConfigWatcher(win, '/project');
    expect(mockStartConfigWatcher).toHaveBeenCalledWith(win, '/project', 'copilot');
  });
});

describe('getTranscriptPath', () => {
  const uuid = '0f8e2f6a-1e2c-4a44-9b3f-2a1d0c9b8a77';

  it('resolves the session-state events file for a session id', () => {
    mockExistsSync.mockReturnValue(true);

    expect(provider.getTranscriptPath(uuid, '/proj'))
      .toBe(path.join('/mock/home', '.copilot', 'session-state', uuid, 'events.jsonl'));
  });

  it('refuses a session id that is a path, not a directory name', () => {
    // The caller sees only "exists"/"missing", which is the oracle a `../` id
    // is after; the id gate runs before the join, so nothing is probed.
    mockExistsSync.mockReturnValue(true);

    expect(provider.getTranscriptPath('../../.ssh', '/proj')).toBeNull();
    expect(provider.getTranscriptPath('.hidden', '/proj')).toBeNull();
    expect(provider.getTranscriptPath(`${uuid}/events`, '/proj')).toBeNull();
    expect(mockExistsSync).not.toHaveBeenCalled();
  });
});
