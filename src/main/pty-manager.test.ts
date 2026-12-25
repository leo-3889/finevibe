import { vi } from 'vitest';
import { promisify } from 'util';
import * as path from 'path';
import type * as PlatformModule from './platform';
import { isLinux, isMac, isWin } from './platform';

const { mockSpawn, mockWrite, mockResize, mockKill, mockPause, mockResume, mockExecSync, mockExecFile, mockNvmDefaultNodeBinDir, mockKeychainIsolation, mockKeychainIsolationAsync } = vi.hoisted(() => ({
  mockSpawn: vi.fn(),
  mockWrite: vi.fn(),
  mockResize: vi.fn(),
  mockKill: vi.fn(),
  // OPEN-24 producer gate: node-pty 1.1.0 pause()/resume() on the PTY handle.
  mockPause: vi.fn(),
  mockResume: vi.fn(),
  // Loosely typed on purpose: suites program it with both `()` and `(cmd)`
  // implementations, the way the real execSync overloads allow.
  mockExecSync: vi.fn((..._args: any[]): string => { throw new Error('not found'); }),
  mockExecFile: vi.fn(),
  mockKeychainIsolation: vi.fn(() => ({ status: 'supported' as 'supported' | 'unsupported' | 'unknown', version: null as string | null })),
  mockKeychainIsolationAsync: vi.fn(async () => ({ status: 'supported' as 'supported' | 'unsupported' | 'unknown', version: null as string | null })),
  mockNvmDefaultNodeBinDir: vi.fn(() => null as string | null),
}));

// pty-manager promisifies execFile and destructures `{ stdout }`. Real execFile
// carries a util.promisify.custom implementation that resolves that shape; a
// bare vi.fn() resolves with the raw callback arguments instead, so the mock
// needs the same wrapper. It is attached in a SYNCHRONOUS hoisted block (before
// this file's own imports run, so before pty-manager promisifies execFile) and
// keyed with the registered symbol directly — awaiting an import here would
// land the assignment after the module was already wired.
vi.hoisted(() => {
  const execFile = mockExecFile as unknown as (
    cmd: string,
    args: readonly string[],
    options: unknown,
    cb: (err: unknown, stdout?: string, stderr?: string) => void,
  ) => void;
  (mockExecFile as unknown as Record<symbol, unknown>)[Symbol.for('nodejs.util.promisify.custom')] = (
    command: string,
    args: readonly string[],
    options: unknown,
  ): Promise<{ stdout: string }> => new Promise((resolve, reject) => {
    execFile(command, args, options, (err, stdout) => {
      if (err) reject(err); else resolve({ stdout: stdout ?? '' });
    });
  });
  return {};
});

vi.mock('node-pty', () => ({
  default: { spawn: mockSpawn },
  spawn: mockSpawn,
}));

// `execSync` is a hoisted fn, not a fresh vi.fn() per factory call: suites that
// re-import pty-manager through vi.resetModules() (the win/darwin PATH suites)
// must program the SAME function object the module closed over.
vi.mock('child_process', () => ({
  execSync: mockExecSync,
  execFile: mockExecFile,
}));

vi.mock('os', () => ({
  homedir: () => '/mock/home',
  tmpdir: () => '/tmp',
}));

vi.mock('fs', () => ({
  existsSync: vi.fn(() => false),
  statSync: vi.fn(() => { throw new Error('ENOENT'); }),
  mkdirSync: vi.fn(),
  writeFileSync: vi.fn(),
  readFileSync: vi.fn(() => { throw new Error('ENOENT'); }),
  readdirSync: vi.fn(() => { throw new Error('ENOENT'); }),
  readlinkSync: vi.fn(() => { throw new Error('ENOENT'); }),
  // Row 17: the spawn lane reads through fs.promises (binary-probe stat, the
  // Windows shim body). Default: every path missing, like the sync mocks.
  promises: {
    stat: vi.fn(() => Promise.reject(new Error('ENOENT'))),
    readFile: vi.fn(() => Promise.reject(new Error('ENOENT'))),
    writeFile: vi.fn(() => Promise.resolve()),
  },
}));

// The session-report extension the Pi family loads with `-e` (never written here).
vi.mock('./session-report-extension', () => ({
  ensureSessionReportExtension: () => '/mock/ext/finevibe-session-report.ts',
  sessionReportPath: (dir: string) => `${dir}/session-report.ndjson`,
  SESSION_REPORT_ENV: 'FINEVIBE_SESSION_REPORT',
}));
vi.mock('./providers/nvm', () => ({
  nvmDefaultNodeBinDir: mockNvmDefaultNodeBinDir,
  findBinaryInNvm: vi.fn(() => null),
}));

vi.mock('./claude-keychain', () => ({
  getKeychainIsolationStatus: mockKeychainIsolation,
  // Row 17: the spawn lane gates profile launches on the async twin. Separate
  // spies per twin (review 8dddea9a 🟡5): a test asserts the SPAWN LANE calls
  // the async twin and never the sync one — one knob for both let a regression
  // to the blocking sync probe pass every test.
  getKeychainIsolationStatusAsync: mockKeychainIsolationAsync,
}));

// P1-14: the per-spawn profile install goes through settings-guard's consent
// gate (foreign statusLine + prior Keep => no overwrite). The spawn-path
// contract asserted here is the delegation itself; the gate's consent
// semantics are pinned in settings-guard.test.ts.
const mockGuardedProfileInstall = vi.hoisted(() => vi.fn());
vi.mock('./settings-guard', () => ({
  guardedProfileInstall: mockGuardedProfileInstall,
  guardedInstall: vi.fn(),
  validateSettings: vi.fn(() => ({})),
  reinstallSettings: vi.fn(),
  shouldWarnStatusLine: vi.fn(() => false),
}));

import * as fs from 'fs';
import { spawnPty, writePty, resizePty, killPty, killAllPtys, getPtyCwd, getRegistryPath, getFullPath, resetPathCache, resolveWindowsShell, withUtf8Locale, resolveLaunchSpec, setPtyFlow, LaunchSpecError } from './pty-manager';
import { SPAWN_REJECTED_EXIT_REASON } from '../shared/constants';
import { getProvider, initProviders } from './providers/registry';

const mockExistsSync = vi.mocked(fs.existsSync);
const mockStatSync = vi.mocked(fs.statSync);
const fileStat = { isFile: () => true } as fs.Stats;

function createMockPtyProcess() {
  const dataCallbacks: ((data: string) => void)[] = [];
  const exitCallbacks: ((info: { exitCode: number; signal?: number }) => void)[] = [];
  const proc = {
    onData: vi.fn((cb: (data: string) => void) => { dataCallbacks.push(cb); }),
    onExit: vi.fn((cb: (info: { exitCode: number; signal?: number }) => void) => { exitCallbacks.push(cb); }),
    write: mockWrite,
    resize: mockResize,
    kill: mockKill,
    pause: mockPause,
    resume: mockResume,
    _emitData: (data: string) => dataCallbacks.forEach(cb => cb(data)),
    _emitExit: (exitCode: number, signal?: number) => exitCallbacks.forEach(cb => cb({ exitCode, signal })),
  };
  return proc;
}

beforeEach(() => {
  vi.clearAllMocks();
  // Order-independence: clearAllMocks keeps IMPLEMENTATIONS - a shuffled
  // predecessor's statSync (binary probe answers, e.g. the npm claude.cmd
  // fixture at :225) made the resolver hand spawnPty a full path where this
  // case expects the bare binary. Also drop the module-level PATH/binary
  // caches so every case resolves from scratch.
  mockStatSync.mockReset();
  // Row 17: the spawn lane probes through promisified execFile (`which`, the
  // login-shell PATH read). Default answer: the probe failed, so every
  // resolution takes the same fallback path the sync `execSync` mock produced
  // ('not found'). Cases that need an answer program `mockExecFile` themselves.
  mockExecFile.mockImplementation((_cmd: string, _args: unknown, _opts: unknown, cb: (err: unknown, stdout?: string) => void) => {
    if (typeof cb === 'function') cb(new Error('not found'));
  });
  resetPathCache();
  mockExistsSync.mockReturnValue(false);
  mockKeychainIsolation.mockReturnValue({ status: 'supported', version: null });
  mockKeychainIsolationAsync.mockResolvedValue({ status: 'supported', version: null });
  initProviders();
});

describe('spawnPty', () => {
  // Row 17 (audit census): the whole pty:create → spawn chain is async. Every
  // `execSync` on that chain blocks the main process for its whole duration —
  // the login-shell PATH probe (0.2-1.5 s on nvm boxes), `which` (3 s cap),
  // `npm prefix -g` (5 s cap), `claude --version` (3 s cap) — which is the
  // owner-reported dev-launch lag. This pins the chain shape: a spawn with a
  // cold PATH/binary cache answers with probes on execFile, never execSync.
  it('runs no execSync between the launch request and the spawn', async () => {
    const proc = createMockPtyProcess();
    mockSpawn.mockReturnValue(proc);

    await spawnPty('no-exec-sync', '/project', null, false, '', 'claude', 'hello', undefined, '', vi.fn(), vi.fn());

    expect(mockSpawn).toHaveBeenCalledTimes(1);
    expect(mockExecSync).not.toHaveBeenCalled();
  });

  // Row 17: the PATH snapshot the child env carries is the same login-shell
  // PATH the sync lane computed (shared cache, same composition) — it is now
  // awaited BEFORE the spec is built, so the 0.2-1.5 s probe never blocks main.
  // POSIX login-shell lane only: on Windows the snapshot comes from the registry
  // payload instead, and that lane has its own suite below ("Row 73").
  it.runIf(process.platform !== 'win32')('hands the awaited PATH snapshot to the provider env builder', async () => {
    resetPathCache();
    vi.stubEnv('PATH', '/usr/bin');
    mockExecFile.mockImplementation(((
      _cmd: string, _args: unknown, _opts: unknown,
      cb: (err: unknown, stdout?: string) => void,
    ) => cb(null, '__VY_PATH_BEGIN__/login/bin:/usr/bin__VY_PATH_END__\n')) as never);
    const proc = createMockPtyProcess();
    mockSpawn.mockReturnValue(proc);

    await spawnPty('path-lane', '/project', null, false, '', 'claude', undefined, undefined, '', vi.fn(), vi.fn());

    expect(mockSpawn.mock.calls[0][2]).toMatchObject({ env: expect.objectContaining({ PATH: '/login/bin:/usr/bin' }) });
    vi.unstubAllEnvs();
  });

  // Row 17 + P2-26: the binary memo is keyed on the login-shell PATH. Keyed on
  // the raw process PATH, an nvm/PF user's launch resolved against a PATH the
  // CLI is not actually started with.
  it.runIf(process.platform !== 'win32')('keys the binary memo on the resolved login PATH, not process.env.PATH', async () => {
    resetPathCache();
    vi.stubEnv('PATH', '/raw/path');
    mockExecFile.mockImplementation(((
      cmd: string, args: readonly string[], _opts: unknown,
      cb: (err: unknown, stdout?: string) => void,
    ) => {
      if (cmd === 'which' && args[0] === 'claude') cb(null, '/login/bin/claude\n');
      else if (args?.[0] === '-ilc') cb(null, '__VY_PATH_BEGIN__/login/bin__VY_PATH_END__\n');
      else cb(new Error('not found'));
    }) as never);
    const proc = createMockPtyProcess();
    mockSpawn.mockReturnValue(proc);

    await spawnPty('binary-lane', '/project', null, false, '', 'claude', undefined, undefined, '', vi.fn(), vi.fn());

    const probeEnv = (mockExecFile.mock.calls.find((c) => c[0] === 'which')?.[2] as { env?: Record<string, string> } | undefined)?.env;
    expect(probeEnv?.PATH).toContain('/login/bin');
    expect(probeEnv?.PATH).not.toBe('/raw/path');
    vi.unstubAllEnvs();
  });
  it('spawns a PTY process with correct args', async () => {
    const proc = createMockPtyProcess();
    mockSpawn.mockReturnValue(proc);

    await spawnPty('s1', '/project', null, false, '', 'claude', undefined, undefined, '', vi.fn(), vi.fn());

    if (isWin) {
      // OPEN-61: the cmd.exe fallback is a STRING command line (node-pty appends
      // string args raw); every token quoted inside one double outer wrap.
      expect(mockSpawn).toHaveBeenCalledWith(
        'cmd.exe',
        '/d /s /c ""claude""',
        expect.objectContaining({
          cwd: '/project',
          name: 'xterm-256color',
          cols: 120,
          rows: 30,
        }),
      );
    } else {
      expect(mockSpawn).toHaveBeenCalledWith(
        'claude',
        [],
        expect.objectContaining({
          cwd: '/project',
          name: 'xterm-256color',
          cols: 120,
          rows: 30,
        }),
      );
    }
  });

  it('adds -r flag when resuming with cliSessionId', async () => {
    const proc = createMockPtyProcess();
    mockSpawn.mockReturnValue(proc);

    await spawnPty('s1', '/project', 'claude-123', true, '', 'claude', undefined, undefined, '', vi.fn(), vi.fn());

    if (isWin) {
      expect(mockSpawn).toHaveBeenCalledWith(
        'cmd.exe',
        '/d /s /c ""claude" "-r" "claude-123""',
        expect.any(Object),
      );
    } else {
      expect(mockSpawn).toHaveBeenCalledWith(
        'claude',
        ['-r', 'claude-123'],
        expect.any(Object),
      );
    }
  });

  it('adds --session-id flag when not resuming', async () => {
    const proc = createMockPtyProcess();
    mockSpawn.mockReturnValue(proc);

    await spawnPty('s1', '/project', 'claude-123', false, '', 'claude', undefined, undefined, '', vi.fn(), vi.fn());

    if (isWin) {
      expect(mockSpawn).toHaveBeenCalledWith(
        'cmd.exe',
        '/d /s /c ""claude" "--session-id" "claude-123""',
        expect.any(Object),
      );
    } else {
      expect(mockSpawn).toHaveBeenCalledWith(
        'claude',
        ['--session-id', 'claude-123'],
        expect.any(Object),
      );
    }
  });

  it('splits extraArgs into individual args', async () => {
    const proc = createMockPtyProcess();
    mockSpawn.mockReturnValue(proc);

    await spawnPty('s1', '/project', null, false, '--verbose --debug', 'claude', undefined, undefined, '', vi.fn(), vi.fn());


    if (isWin) {
      expect(mockSpawn).toHaveBeenCalledWith(
        'cmd.exe',
        '/d /s /c ""claude" "--verbose" "--debug""',
        expect.any(Object),
      );
    } else {
      expect(mockSpawn).toHaveBeenCalledWith(
        'claude',
        ['--verbose', '--debug'],
        expect.any(Object),
      );
    }
  });

  it('forwards PTY data to callback', async () => {
    const proc = createMockPtyProcess();
    mockSpawn.mockReturnValue(proc);
    const onData = vi.fn();

    await spawnPty('s1', '/project', null, false, '', 'claude', undefined, undefined, '', onData, vi.fn());
    proc._emitData('hello');

    expect(onData).toHaveBeenCalledWith('hello');
  });

  it('forwards exit event to callback', async () => {
    const proc = createMockPtyProcess();
    (proc as unknown as { pid: number }).pid = 2028;
    mockSpawn.mockReturnValue(proc);
    const onExit = vi.fn();

    await spawnPty('s1', '/project', null, false, '', 'claude', undefined, undefined, '', vi.fn(), onExit);
    proc._emitExit(0, 0);

    expect(onExit).toHaveBeenCalledWith(0, 0, 2028);
  });

  it('uses resolved claude path when found', async () => {
    // Must reset modules to clear cachedClaudePath from prior tests
    vi.resetModules();
    const expectedPath = isWin
      ? path.join('/mock/home', 'AppData', 'Roaming', 'npm', 'claude.cmd')
      : '/usr/local/bin/claude';
    mockStatSync.mockImplementation((p) => {
      if (String(p) === expectedPath) return fileStat;
      throw new Error('ENOENT');
    });
    // Row 17: the spawn lane stats through fs.promises, so the async resolver
    // needs the same answer the sync mock gives.
    const promises = vi.mocked(fs.promises);
    promises.stat.mockImplementation(async (p) => {
      if (String(p) === expectedPath) return fileStat;
      throw new Error('ENOENT');
    });
    const proc = createMockPtyProcess();
    mockSpawn.mockReturnValue(proc);

    const { initProviders: freshInit } = await import('./providers/registry');
    const { spawnPty: freshSpawnPty } = await import('./pty-manager');
    freshInit();
    await freshSpawnPty('s1', '/project', null, false, '', 'claude', undefined, undefined, '', vi.fn(), vi.fn());

    if (isWin) {
      // On Windows, .cmd files are wrapped into a string cmd.exe command line (OPEN-61)
      expect(mockSpawn).toHaveBeenCalledWith(
        'cmd.exe',
        `/d /s /c ""${expectedPath}""`,
        expect.any(Object),
      );
    } else {
      expect(mockSpawn).toHaveBeenCalledWith(
        expectedPath,
        [],
        expect.any(Object),
      );
    }
  });

  it('sets required env vars', async () => {
    const proc = createMockPtyProcess();
    mockSpawn.mockReturnValue(proc);

    await spawnPty('s1', '/project', null, false, '', 'claude', undefined, undefined, '', vi.fn(), vi.fn());

    const env = mockSpawn.mock.calls[0][2].env;
    expect(env.CLAUDE_IDE_SESSION_ID).toBe('s1');
    expect(env.CLAUDE_CODE).toBeUndefined();
  });

  it('merges user-provided env vars into the spawn environment', async () => {
    const proc = createMockPtyProcess();
    mockSpawn.mockReturnValue(proc);

    await spawnPty('s1', '/project', null, false, '', 'claude', undefined, undefined, 'FOO=bar\nBAZ=qux', vi.fn(), vi.fn());

    const env = mockSpawn.mock.calls[0][2].env;
    expect(env.FOO).toBe('bar');
    expect(env.BAZ).toBe('qux');
    // provider-set vars remain when not overridden
    expect(env.CLAUDE_IDE_SESSION_ID).toBe('s1');
  });

  it('lets user env vars override provider-set vars (user wins)', async () => {
    const proc = createMockPtyProcess();
    mockSpawn.mockReturnValue(proc);

    await spawnPty('s1', '/project', null, false, '', 'claude', undefined, undefined, 'PATH=/custom/bin', vi.fn(), vi.fn());

    const env = mockSpawn.mock.calls[0][2].env;
    expect(env.PATH).toBe('/custom/bin');
  });

  it('augments PATH with extra directories', async () => {
    const proc = createMockPtyProcess();
    mockSpawn.mockReturnValue(proc);

    await spawnPty('s1', '/project', null, false, '', 'claude', undefined, undefined, '', vi.fn(), vi.fn());

    const envPath = mockSpawn.mock.calls[0][2].env.PATH;
    if (isWin) {
      expect(envPath).toContain(path.join('/mock/home', 'AppData', 'Roaming', 'npm'));
    } else {
      expect(envPath).toContain('/usr/local/bin');
      expect(envPath).toContain('/opt/homebrew/bin');
      expect(envPath).toContain('/mock/home/.local/bin');
    }
  });

  it('rejects unsupported extra args before spawning (actionable message, spawn-rejected, no PTY)', async () => {
    const onData = vi.fn();
    const onExit = vi.fn();
    await spawnPty('s1', '/project', null, false, '--no-session', 'omp', undefined, undefined, '', onData, onExit);

    expect(mockSpawn).not.toHaveBeenCalled();
    expect(onData).toHaveBeenCalledTimes(1);
    expect(onData.mock.calls[0][0]).toContain('--no-session');
    // The sentinel — not a bare exit code — is what tells the renderer the
    // pane must survive so the "remove these options" message stays readable.
    expect(onExit).toHaveBeenCalledWith(1, undefined, undefined, SPAWN_REJECTED_EXIT_REASON);
  });

  it('reports a genuine exit code 1 as a plain process exit (no spawn-rejected sentinel)', async () => {
    const proc = createMockPtyProcess();
    (proc as unknown as { pid: number }).pid = 2028;
    mockSpawn.mockReturnValue(proc);
    const onExit = vi.fn();

    await spawnPty('s1', '/project', null, false, '', 'claude', undefined, undefined, '', vi.fn(), onExit);
    proc._emitExit(1, 0);

    // Exactly three positional args: a 4th would tell the renderer to keep the
    // pane, which is exactly wrong for a process that really died.
    expect(onExit).toHaveBeenCalledWith(1, 0, 2028);
  });

  it('reports a Claude profile blocked by keychain isolation as spawn-rejected (no PTY)', async () => {
    mockKeychainIsolation.mockReturnValue({ status: 'unsupported', version: '2.1.19' });
    mockKeychainIsolationAsync.mockResolvedValue({ status: 'unsupported', version: '2.1.19' });
    const onData = vi.fn();
    const onExit = vi.fn();

    await spawnPty('s1', '/project', null, false, '', 'claude', undefined, undefined, '', onData, onExit, '/profiles/work');

    // Review 8dddea9a 🟡5: the spawn lane must gate on the ASYNC twin — the
    // sync one re-blocks the main process (3 s `which` + 3 s `--version` +
    // N x `security`) and is exactly what row 17 removed.
    expect(mockKeychainIsolationAsync).toHaveBeenCalled();
    expect(mockKeychainIsolation).not.toHaveBeenCalled();
    expect(mockSpawn).not.toHaveBeenCalled();
    expect(onData).toHaveBeenCalledTimes(1);
    expect(onData.mock.calls[0][0]).toContain('keychain login, mixing the accounts');
    expect(onExit).toHaveBeenCalledWith(1, undefined, undefined, SPAWN_REJECTED_EXIT_REASON);
  });

  // P1-14: the profile install must not run raw at spawn — it goes through
  // settings-guard's consent gate so a foreign statusLine in the profile
  // dir (e.g. with a prior Keep) is never silently overwritten.
  it('routes a profile-pinned Claude spawn through the consent-gated profile install', async () => {
    const proc = createMockPtyProcess();
    mockSpawn.mockReturnValue(proc);

    await spawnPty('s1', '/project', null, false, '', 'claude', undefined, undefined, '', vi.fn(), vi.fn(), '/profiles/work');

    expect(mockGuardedProfileInstall).toHaveBeenCalledWith('/profiles/work');
    expect(mockSpawn).toHaveBeenCalledTimes(1);
  });

  it('never runs the profile install for a default-dir Claude spawn', async () => {
    const proc = createMockPtyProcess();
    mockSpawn.mockReturnValue(proc);

    await spawnPty('s1', '/project', null, false, '', 'claude', undefined, undefined, '', vi.fn(), vi.fn());

    expect(mockGuardedProfileInstall).not.toHaveBeenCalled();
  });

  it('never runs the profile install for a non-Claude profile session', async () => {
    const proc = createMockPtyProcess();
    mockSpawn.mockReturnValue(proc);

    await spawnPty('s1', '/project', null, false, '', 'pi', undefined, undefined, '', vi.fn(), vi.fn(), '/profiles/work');

    expect(mockGuardedProfileInstall).not.toHaveBeenCalled();
  });

  it('runs no profile install when the keychain guardrail blocks the spawn', async () => {
    mockKeychainIsolation.mockReturnValue({ status: 'unsupported', version: '2.1.19' });
    mockKeychainIsolationAsync.mockResolvedValue({ status: 'unsupported', version: '2.1.19' });

    await spawnPty('s1', '/project', null, false, '', 'claude', undefined, undefined, '', vi.fn(), vi.fn(), '/profiles/work');

    expect(mockGuardedProfileInstall).not.toHaveBeenCalled();
  });

  it('spawns with tokenized (quoted) extra args', async () => {
    const proc = createMockPtyProcess();
    mockSpawn.mockReturnValue(proc);

    await spawnPty('s1', '/project', null, false, '--append-system-prompt "Use concise replies"', 'omp', undefined, undefined, '', vi.fn(), vi.fn());

    if (isWin) {
      expect(mockSpawn).toHaveBeenCalledWith(
        'cmd.exe',
        '/d /s /c ""omp" "-e" "/mock/ext/finevibe-session-report.ts" "--append-system-prompt" "Use concise replies""',
        expect.any(Object),
      );
    } else {
      expect(mockSpawn).toHaveBeenCalledWith(
        'omp',
        ['-e', '/mock/ext/finevibe-session-report.ts', '--append-system-prompt', 'Use concise replies'],
        expect.any(Object),
      );
    }
  });
});

describe('resolveLaunchSpec (T2)', () => {
  const base = { sessionId: 's1', cliSessionId: null, isResume: false, extraArgs: '', providerId: 'omp' as const, envVars: '' };

  it('resolves executable, argv, env, profile identity and default storage mode', async () => {
    const spec = resolveLaunchSpec({ ...base, extraArgs: '--model opus', configDir: '/profiles/work' });
    expect(spec.executable).toBe('omp');
    expect(spec.argv).toEqual(['-e', '/mock/ext/finevibe-session-report.ts', '--model', 'opus']);
    expect(spec.env.PI_CODING_AGENT_DIR).toBe('/profiles/work');
    expect(spec.providerId).toBe('omp');
    expect(spec.configDir).toBe('/profiles/work');
    expect(spec.storageMode).toBe('default');
  });

  it('resolves the default agent dir (no configDir) with storage mode default', async () => {
    const spec = resolveLaunchSpec(base);
    expect(spec.configDir).toBeUndefined();
    expect(spec.env.PI_CODING_AGENT_DIR).toBeUndefined();
    expect(spec.storageMode).toBe('default');
  });

  it('noSession asks the provider for an ephemeral run (lead review) without tripping the extra-args guard', async () => {
    const spec = resolveLaunchSpec({ ...base, noSession: true });
    expect(spec.argv).toContain('--no-session');
    expect(resolveLaunchSpec(base).argv).not.toContain('--no-session');
  });

  it('rejects profile, storage and session-identity flags in extra args', async () => {
    for (const extra of ['--profile work', '--profile=work', '--session-dir /x', '--session-dir=/x', '--no-session', '--session-id abc', '--session abc', '--resume abc', '-r', '-c', '--continue']) {
      expect(() => resolveLaunchSpec({ ...base, extraArgs: extra })).toThrow(LaunchSpecError);
    }
  });

  it('rejects a custom session storage env var with an actionable message', async () => {
    expect(() => resolveLaunchSpec({ ...base, envVars: 'PI_CODING_AGENT_SESSION_DIR=/other' }))
      .toThrow(/PI_CODING_AGENT_SESSION_DIR/);
  });

  it('keeps the pinned profile when user env tries to override it', async () => {
    const spec = resolveLaunchSpec({ ...base, envVars: 'PI_CODING_AGENT_DIR=/other\nOMP_PROFILE=intruder', configDir: '/profiles/work' });
    expect(spec.env.PI_CODING_AGENT_DIR).toBe('/profiles/work');
    expect(spec.env.OMP_PROFILE).toBeUndefined();
  });

  it('reports each dropped provider-owned var with what it controls and where to set it', async () => {
    // The drop is silent in a packaged app (no main console), so the one
    // signal must name the key AND be actionable.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      resolveLaunchSpec({ ...base, envVars: 'CLAUDE_CONFIG_DIR=/other\nOMP_PROFILE=intruder\nANTHROPIC_API_KEY=sk', configDir: '/profiles/work' });
      const line = warn.mock.calls.map(c => String(c[0])).join('\n');
      expect(line).toContain('CLAUDE_CONFIG_DIR (relocates the Claude config tree');
      expect(line).toContain('OMP_PROFILE (selects an Oh my Pi profile');
      expect(line).toContain('remove them from the session environment');
      expect(line).not.toContain('ANTHROPIC_API_KEY');
    } finally {
      warn.mockRestore();
    }
  });

  it('leaves an inert lowercase provider-owned var alone on POSIX', async () => {
    // S1-08: the POSIX child env is case-sensitive, so `pi_profile` reaches
    // nothing; folding it into the drop list warned on every session start
    // about a variable with no effect.
    const spec = resolveLaunchSpec({ ...base, envVars: 'pi_profile=lowercase' });
    expect(spec.env.pi_profile).toBe(isWin ? undefined : 'lowercase');
  });

  it('strips an inherited native profile selector from the child environment', async () => {
    process.env.OMP_PROFILE = 'inherited';
    try {
      const spec = resolveLaunchSpec(base);
      expect(spec.env.OMP_PROFILE).toBeUndefined();
    } finally {
      delete process.env.OMP_PROFILE;
    }
  });
});

describe('writePty', () => {
  it('writes to existing PTY', async () => {
    const proc = createMockPtyProcess();
    mockSpawn.mockReturnValue(proc);
    await spawnPty('s1', '/project', null, false, '', 'claude', undefined, undefined, '', vi.fn(), vi.fn());

    writePty('s1', 'input');
    expect(mockWrite).toHaveBeenCalledWith('input');
  });

  it('does nothing for unknown session', async () => {
    writePty('unknown', 'input');
    expect(mockWrite).not.toHaveBeenCalled();
  });
});

describe('resizePty', () => {
  it('resizes existing PTY', async () => {
    const proc = createMockPtyProcess();
    mockSpawn.mockReturnValue(proc);
    await spawnPty('s1', '/project', null, false, '', 'claude', undefined, undefined, '', vi.fn(), vi.fn());

    resizePty('s1', 200, 50);
    expect(mockResize).toHaveBeenCalledWith(200, 50);
  });

  // Regression test for #70: node-pty on Windows throws synchronously from
  // WindowsPtyAgent.resize when the underlying child has exited. Before the
  // fix, this crashed the main process and killed every open session.
  it('swallows errors from node-pty on already-exited PTY (issue #70)', async () => {
    const proc = createMockPtyProcess();
    mockSpawn.mockReturnValue(proc);
    await spawnPty('s1', '/project', null, false, '', 'claude', undefined, undefined, '', vi.fn(), vi.fn());

    mockResize.mockImplementationOnce(() => {
      throw new Error('Cannot resize a pty that has already exited');
    });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(() => resizePty('s1', 120, 30)).not.toThrow();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('s1'));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('resizePty'));
    warnSpy.mockRestore();

    // After an "already exited" error the handle must be dropped —
    // a subsequent resize on the same session is a no-op.
    mockResize.mockClear();
    resizePty('s1', 80, 24);
    expect(mockResize).not.toHaveBeenCalled();
  });

  // The map is pruned ONLY when the error signals process exit. A transient
  // or unknown error must leave the handle intact so retries can succeed,
  // otherwise the session would silently become unresponsive.
  it('keeps the handle on transient (non-exit) errors (issue #70 review)', async () => {
    const proc = createMockPtyProcess();
    mockSpawn.mockReturnValue(proc);
    await spawnPty('s1', '/project', null, false, '', 'claude', undefined, undefined, '', vi.fn(), vi.fn());

    mockResize.mockImplementationOnce(() => {
      throw new Error('EBUSY: some transient failure');
    });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(() => resizePty('s1', 120, 30)).not.toThrow();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('s1'));
    warnSpy.mockRestore();

    // Handle is still registered — a subsequent successful resize must go through.
    mockResize.mockClear();
    resizePty('s1', 80, 24);
    expect(mockResize).toHaveBeenCalledWith(80, 24);
  });
});

describe('writePty error handling (issue #70)', () => {
  it('swallows errors when writing to an already-exited PTY', async () => {
    const proc = createMockPtyProcess();
    mockSpawn.mockReturnValue(proc);
    await spawnPty('s1', '/project', null, false, '', 'claude', undefined, undefined, '', vi.fn(), vi.fn());

    mockWrite.mockImplementationOnce(() => {
      throw new Error('Cannot write to a pty that has already exited');
    });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(() => writePty('s1', 'hello')).not.toThrow();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('s1'));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('writePty'));
    warnSpy.mockRestore();

    // Handle dropped — subsequent write is a no-op.
    mockWrite.mockClear();
    writePty('s1', 'again');
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it('keeps the handle on transient (non-exit) errors (issue #70 review)', async () => {
    const proc = createMockPtyProcess();
    mockSpawn.mockReturnValue(proc);
    await spawnPty('s1', '/project', null, false, '', 'claude', undefined, undefined, '', vi.fn(), vi.fn());

    mockWrite.mockImplementationOnce(() => {
      throw new Error('EAGAIN: resource temporarily unavailable');
    });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(() => writePty('s1', 'hello')).not.toThrow();
    warnSpy.mockRestore();

    // Handle still registered — subsequent successful write must go through.
    mockWrite.mockClear();
    writePty('s1', 'again');
    expect(mockWrite).toHaveBeenCalledWith('again');
  });

  // OPEN-99: a non-Error throw from node-pty must be stringified in the warn
  // line, not read as `.message` (which logs the literal "undefined" and
  // hides the failure). Same convention as the killPty suite.
  it('stringifies a non-Error write throw in the warn line (OPEN-99)', async () => {
    const proc = createMockPtyProcess();
    proc.write = (() => {
      throw 'write-failed-raw';
    }) as unknown as typeof proc.write;
    mockSpawn.mockReturnValue(proc);
    await spawnPty('write-raw-throw', '/project', null, false, '', 'claude', undefined, undefined, '', vi.fn(), vi.fn());
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    writePty('write-raw-throw', 'hello');
    const logged = String(warnSpy.mock.calls[0]?.[0] ?? '');
    expect(logged).toContain('write-failed-raw');
    expect(logged).not.toContain('undefined');
    warnSpy.mockRestore();
  });

  // Security-review follow-up: sessionId arrives from the renderer over IPC
  // and must be sanitised in log output so that crafted values (newlines,
  // ANSI escape sequences) cannot confuse log consumers.
  it('sanitises sessionId with control characters in log output', async () => {
    const proc = createMockPtyProcess();
    mockSpawn.mockReturnValue(proc);
    const hostileId = "evil\n[pty-manager] fake log line\x1b[31m";
    await spawnPty(hostileId, '/project', null, false, '', 'claude', undefined, undefined, '', vi.fn(), vi.fn());

    mockWrite.mockImplementationOnce(() => {
      throw new Error('Cannot write to a pty that has already exited');
    });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    writePty(hostileId, 'hello');

    expect(warnSpy).toHaveBeenCalledTimes(1);
    const logged = warnSpy.mock.calls[0][0] as string;
    // Raw newline/ESC must not appear in the logged string — JSON.stringify
    // must have escaped them.
    expect(logged).not.toMatch(/\n(?!$)/);
    expect(logged).not.toContain('\x1b');
    expect(logged).toContain('\\n');
    warnSpy.mockRestore();
  });
});

describe('killPty error handling (issue #70)', () => {
  it('swallows errors when killing an already-exited PTY and still drops the handle', async () => {
    const proc = createMockPtyProcess();
    mockSpawn.mockReturnValue(proc);
    await spawnPty('s1', '/project', null, false, '', 'claude', undefined, undefined, '', vi.fn(), vi.fn());

    mockKill.mockImplementationOnce(() => {
      throw new Error('Cannot kill a pty that has already exited');
    });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(() => killPty('s1')).not.toThrow();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('s1'));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('killPty'));
    // After kill (even if it throws), a subsequent resize must be a no-op —
    // the handle is gone, so mockResize must not be called.
    mockResize.mockClear();
    resizePty('s1', 120, 30);
    expect(mockResize).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  // OPEN-96: only an "already exited" error proves the process is gone.
  // A transient kill failure (ESRCH race, resource error) must keep the
  // handle so a retry can still reach the process — dropping it would
  // orphan the CLI with no exit path and no way to kill it later.
  it('keeps the handle on a transient (non-exit) kill error and reports failure (OPEN-96)', async () => {
    const proc = createMockPtyProcess();
    const killSpy = vi.fn(() => {
      throw new Error('ESRCH: unknown process error');
    });
    proc.kill = killSpy;
    mockSpawn.mockReturnValue(proc);
    await spawnPty('kill-transient', '/project', null, false, '', 'claude', undefined, undefined, '', vi.fn(), vi.fn());
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(killPty('kill-transient')).toBe(false);
    // Handle survived: a second kill attempt still reaches the process.
    expect(killPty('kill-transient')).toBe(false);
    expect(killSpy).toHaveBeenCalledTimes(2);
    warnSpy.mockRestore();
  });

  // OPEN-99: a non-Error throw (node-pty can surface raw values on some
  // platforms) must be stringified in the log line, not read as `.message`
  // (which would log the literal "undefined" and hide the failure).
  it('stringifies a non-Error kill throw in the warn line (OPEN-99)', async () => {
    const proc = createMockPtyProcess();
    proc.kill = (() => {
      throw 'kill-failed-raw';
    }) as unknown as typeof proc.kill;
    mockSpawn.mockReturnValue(proc);
    await spawnPty('kill-raw-throw', '/project', null, false, '', 'claude', undefined, undefined, '', vi.fn(), vi.fn());
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(killPty('kill-raw-throw')).toBe(false);
    const logged = String(warnSpy.mock.calls[0]?.[0] ?? '');
    expect(logged).toContain('kill-failed-raw');
    expect(logged).not.toContain('undefined');
    warnSpy.mockRestore();
  });
});

describe('killPty', () => {
  it('kills and removes PTY', async () => {
    const proc = createMockPtyProcess();
    mockSpawn.mockReturnValue(proc);
    await spawnPty('s1', '/project', null, false, '', 'claude', undefined, undefined, '', vi.fn(), vi.fn());

    killPty('s1');
    expect(mockKill).toHaveBeenCalled();

    // Writing after kill should be a no-op
    mockWrite.mockClear();
    writePty('s1', 'input');
    expect(mockWrite).not.toHaveBeenCalled();
  });
});

// The quit path (main.ts `before-quit` -> killAllPtys): every live PTY must be
// killed and deregistered, not just the first (OPEN-71; previously only a
// mocked dep in renderer-crash.test.ts exercised the name).
describe('killAllPtys (quit path)', () => {
  it('kills every live PTY and deregisters each one', async () => {
    const procs = [createMockPtyProcess(), createMockPtyProcess(), createMockPtyProcess()];
    // Per-instance kill spies: the shared module mockKill would also count
    // any PTY an earlier test left in the registry, which this test does not
    // own. killPty reads `process.kill` at call time, so the override lands.
    const killSpies = procs.map((proc) => {
      const spy = vi.fn();
      proc.kill = spy;
      return spy;
    });
    for (const [i, proc] of procs.entries()) {
      mockSpawn.mockReturnValueOnce(proc);
      await spawnPty(`s${i}`, '/project', null, false, '', 'claude', undefined, undefined, '', vi.fn(), vi.fn());
    }

    killAllPtys();

    for (const spy of killSpies) expect(spy).toHaveBeenCalledTimes(1);
    // Deregistration is the observable proof each session is really gone:
    // a write to any killed id must be a no-op.
    mockWrite.mockClear();
    for (let i = 0; i < procs.length; i++) writePty(`s${i}`, 'input');
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it('is a no-op on an empty registry', () => {
    expect(() => killAllPtys()).not.toThrow();
    expect(mockKill).not.toHaveBeenCalled();
  });

  // OPEN-98: a spawn still awaiting (slow PATH probe / hook install) has no
  // entry in `ptys` yet, so iterating the registry alone misses it — the
  // shutdown would leave an orphaned CLI. killAllPtys must also record a
  // pending kill for every in-flight id; the spawn tears itself down on
  // registration.
  it('disarms a spawn still in flight, so it cannot orphan a CLI (OPEN-98)', async () => {
    const proc = createMockPtyProcess();
    const killSpy = vi.fn();
    proc.kill = killSpy;
    mockSpawn.mockReturnValue(proc);

    const copilot = getProvider('copilot');
    vi.spyOn(copilot, 'installHooks').mockImplementation(async () => {
      // App shutdown lands while the spawn is still awaiting: the id is in
      // spawningInFlight but not yet in `ptys`.
      killAllPtys();
    });

    await spawnPty('shutdown-inflight', '/project', null, false, '', 'copilot', undefined, undefined, '', vi.fn(), vi.fn());

    // The PTY was spawned once and killed the moment it registered.
    expect(mockSpawn).toHaveBeenCalledTimes(1);
    expect(killSpy).toHaveBeenCalledTimes(1);
    // Gone from the registry: no live handle an orphaned CLI could write to.
    mockWrite.mockClear();
    writePty('shutdown-inflight', 'input');
    expect(mockWrite).not.toHaveBeenCalled();
  });
});

// OPEN-97: spawnShellPty registers the session BEFORE pty.spawn. A spawn
// throw used to escape with the session still inside the known-session gate
// (hook-status), so status files for a dead id kept being ingested and
// pushed. The catch must unregister and rethrow.
describe('spawnShellPty spawn failure (OPEN-97)', () => {
  afterEach(() => {
    vi.doUnmock('./hook-status');
    vi.resetModules();
  });

  it('unregisters the session and rethrows when pty.spawn throws', async () => {
    const unregisterSession = vi.fn();
    vi.resetModules();
    vi.doMock('./hook-status', async (importOriginal) => ({
      ...(await importOriginal<typeof import('./hook-status')>()),
      unregisterSession,
    }));
    const pm = await import('./pty-manager');
    mockSpawn.mockImplementationOnce(() => {
      throw new Error('shell spawn exploded');
    });

    await expect(pm.spawnShellPty('shell-spawn-fail', '/project', vi.fn(), vi.fn()))
      .rejects.toThrow('shell spawn exploded');
    expect(unregisterSession).toHaveBeenCalledWith('shell-spawn-fail');
  });
});

describe('closing a tab during a Retry', () => {
  it('stops the old PTY and the one still being started', async () => {
    const old = createMockPtyProcess();
    old.kill = vi.fn();
    mockSpawn.mockReturnValueOnce(old);
    await spawnPty('retry', '/project', null, false, '', 'copilot', undefined, undefined, '', vi.fn(), vi.fn());

    const replacement = createMockPtyProcess();
    replacement.kill = vi.fn();
    mockSpawn.mockReturnValueOnce(replacement);
    vi.spyOn(getProvider('copilot'), 'installHooks').mockImplementationOnce(async () => { killPty('retry'); });
    await spawnPty('retry', '/project', null, false, '', 'copilot', undefined, undefined, '', vi.fn(), vi.fn());
    expect(old.kill).toHaveBeenCalledTimes(1);
    expect(replacement.kill).toHaveBeenCalledTimes(1);

    // The kill is spent: a later launch under the same id lives.
    const next = createMockPtyProcess();
    next.kill = vi.fn();
    mockSpawn.mockReturnValueOnce(next);
    await spawnPty('retry', '/project', null, false, '', 'copilot', undefined, undefined, '', vi.fn(), vi.fn());
    expect(next.kill).not.toHaveBeenCalled();
    killPty('retry');
  });
});

describe('stale kills (no spawn in flight)', () => {
  it('does not kill a resumed PTY when the kill arrives after the old PTY exited', async () => {
    const proc = createMockPtyProcess();
    mockSpawn.mockReturnValueOnce(proc);
    await spawnPty('resumed', '/project', null, false, '', 'claude', undefined, undefined, '', vi.fn(), vi.fn());
    proc._emitExit(1); // crash: the PTY is gone from the registry

    // A late kill for the crashed session: nothing is spawning for this id,
    // so the kill addresses a PTY that no longer exists. Remembering it
    // used to tear down the next PTY resumed under the same id.
    expect(killPty('resumed')).toBe(false);
    expect(mockKill).not.toHaveBeenCalled();

    const resumed = createMockPtyProcess();
    mockSpawn.mockReturnValueOnce(resumed);
    await spawnPty('resumed', '/project', 'cli-1', true, '', 'claude', undefined, undefined, '', vi.fn(), vi.fn());
    expect(mockKill).not.toHaveBeenCalled();
    mockWrite.mockClear();
    writePty('resumed', 'input');
    expect(mockWrite).toHaveBeenCalledWith('input');
  });

  it('ignores a kill for an id that was never spawned, so a later spawn survives', async () => {
    expect(killPty('never-spawned')).toBe(false);

    const proc = createMockPtyProcess();
    mockSpawn.mockReturnValueOnce(proc);
    await spawnPty('never-spawned', '/project', null, false, '', 'claude', undefined, undefined, '', vi.fn(), vi.fn());
    expect(mockKill).not.toHaveBeenCalled();
    mockWrite.mockClear();
    writePty('never-spawned', 'input');
    expect(mockWrite).toHaveBeenCalledWith('input');
  });
});

describe('killPty arriving while spawnPty is still awaiting', () => {
  it('kills the PTY the moment it registers instead of orphaning the CLI', async () => {
    const proc = createMockPtyProcess();
    mockSpawn.mockReturnValue(proc);

    // The renderer drops the session while spawnPty is awaiting the Copilot
    // hook install — the kill lands inside the in-flight window, so it is
    // remembered and the new PTY is torn down as soon as it registers.
    const copilot = getProvider('copilot');
    vi.spyOn(copilot, 'installHooks').mockImplementation(async () => {
      expect(killPty('pending-kill')).toBe(false);
    });
    await spawnPty('pending-kill', '/project', null, false, '', 'copilot', undefined, undefined, '', vi.fn(), vi.fn());

    expect(mockSpawn).toHaveBeenCalledTimes(1);
    expect(mockKill).toHaveBeenCalledTimes(1);

    // And deregistered: no live handle an orphaned CLI could keep writing to.
    mockWrite.mockClear();
    writePty('pending-kill', 'input');
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it('drops the pending kill when the attempt never spawns, so a retry survives', async () => {
    // The kill lands inside the in-flight window, then pty.spawn fails:
    // there is nothing to kill, and the flag must not leak to the retry.
    const copilot = getProvider('copilot');
    let killedOnce = false;
    vi.spyOn(copilot, 'installHooks').mockImplementation(async () => {
      if (!killedOnce) {
        killedOnce = true;
        expect(killPty('retry-after-failure')).toBe(false);
      }
    });
    mockSpawn.mockImplementationOnce(() => {
      throw new Error('spawn failed');
    });

    await expect(
      spawnPty('retry-after-failure', '/project', null, false, '', 'copilot', undefined, undefined, '', vi.fn(), vi.fn()),
    ).rejects.toThrow('spawn failed');

    // The user fixes the problem and re-spawns the same session id: the kill
    // that belonged to the failed attempt must not tear down the new CLI.
    const proc = createMockPtyProcess();
    mockSpawn.mockReturnValueOnce(proc);
    await spawnPty('retry-after-failure', '/project', null, false, '', 'copilot', undefined, undefined, '', vi.fn(), vi.fn());
    expect(mockSpawn).toHaveBeenCalledTimes(2);
    expect(mockKill).not.toHaveBeenCalled();
    mockWrite.mockClear();
    writePty('retry-after-failure', 'input');
    expect(mockWrite).toHaveBeenCalledWith('input');
  });
});

describe('PTY replacement exit ordering', () => {
  it('suppresses only the replaced process when the new process exits first', async () => {
    const oldProc = createMockPtyProcess();
    const newProc = createMockPtyProcess();
    mockSpawn.mockReturnValueOnce(oldProc).mockReturnValueOnce(newProc);
    const oldExit = vi.fn();
    const newExit = vi.fn();
    await spawnPty('replacement-order', '/project', null, false, '', 'claude', undefined, undefined, '', vi.fn(), oldExit);
    await spawnPty('replacement-order', '/project', null, false, '', 'claude', undefined, undefined, '', vi.fn(), newExit);
    newProc._emitExit(1);
    oldProc._emitExit(0);
    expect(newExit).toHaveBeenCalledWith(1, undefined, undefined);
    expect(oldExit).not.toHaveBeenCalled();
  });

  it('suppresses a synchronous exit emitted by kill during replacement', async () => {
    const oldProc = createMockPtyProcess();
    const newProc = createMockPtyProcess();
    mockSpawn.mockReturnValueOnce(oldProc).mockReturnValueOnce(newProc);
    const oldExit = vi.fn();
    const newExit = vi.fn();
    await spawnPty('replacement-sync', '/project', null, false, '', 'claude', undefined, undefined, '', vi.fn(), oldExit);
    mockKill.mockImplementationOnce(() => oldProc._emitExit(0));
    await spawnPty('replacement-sync', '/project', null, false, '', 'claude', undefined, undefined, '', vi.fn(), newExit);
    expect(oldExit).not.toHaveBeenCalled();
    newProc._emitExit(1);
    expect(newExit).toHaveBeenCalledWith(1, undefined, undefined);
  });
});

describe('getPtyCwd', () => {
  it('returns null for unknown session', async () => {
    const result = await getPtyCwd('unknown');
    expect(result).toBeNull();
  });

  it('returns cwd of deepest child process', async () => {
    const proc = createMockPtyProcess();
    (proc as unknown as { pid: number }).pid = 1000;
    mockSpawn.mockReturnValue(proc);
    await spawnPty('s1', '/project', null, false, '', 'claude', undefined, undefined, '', vi.fn(), vi.fn());

    if (isWin) {
      // On Windows, getPtyCwd always returns null (not supported)
      const result = await getPtyCwd('s1');
      expect(result).toBeNull();
      return;
    }

    // pgrep for pid 1000 returns child 2000
    mockExecFile.mockImplementationOnce((_cmd: string, args: string[], _opts: unknown, callback: (err: Error | null, stdout: string) => void) => {
      if (args[1] === '1000') callback(null, '2000\n');
      return undefined as never;
    });

    // pgrep for pid 2000 returns no children (error)
    mockExecFile.mockImplementationOnce((_cmd: string, _args: string[], _opts: unknown, callback: (err: Error | null, stdout: string) => void) => {
      callback(new Error('no children'), '');
      return undefined as never;
    });

    // lsof for pid 2000
    mockExecFile.mockImplementationOnce((_cmd: string, _args: string[], _opts: unknown, callback: (err: Error | null, stdout: string) => void) => {
      callback(null, 'p2000\nfcwd\nn/some/worktree/path\n');
      return undefined as never;
    });

    if (isLinux) {
      // The Linux implementation reads `/proc/<pid>/cwd` — it never calls lsof, so
      // the mocks below (the macOS shape) can never satisfy it: on the Linux
      // runner the readlink hit a real ENOENT, the implementation logged
      // `[pty-manager] /proc cwd readlink failed for pid 2000` and answered null.
      // Stub the readlink seam so the assertion exercises the real Linux path.
      const readlink = vi.spyOn(fs, 'readlinkSync').mockImplementation((target) => {
        if (String(target) === '/proc/2000/cwd') return '/some/worktree/path';
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      });
      try {
        expect(await getPtyCwd('s1')).toBe('/some/worktree/path');
      } finally {
        readlink.mockRestore();
      }
      return;
    }

    const result = await getPtyCwd('s1');
    expect(result).toBe('/some/worktree/path');
  });

  it('returns null when lsof fails', async () => {
    const proc = createMockPtyProcess();
    (proc as unknown as { pid: number }).pid = 1000;
    mockSpawn.mockReturnValue(proc);
    await spawnPty('s2', '/project', null, false, '', 'claude', undefined, undefined, '', vi.fn(), vi.fn());

    // pgrep returns no children
    mockExecFile.mockImplementationOnce((_cmd: string, _args: string[], _opts: unknown, callback: (err: Error | null, stdout: string) => void) => {
      callback(new Error('no children'), '');
      return undefined as never;
    });

    // lsof fails
    mockExecFile.mockImplementationOnce((_cmd: string, _args: string[], _opts: unknown, callback: (err: Error | null, stdout: string) => void) => {
      callback(new Error('lsof failed'), '');
      return undefined as never;
    });

    const result = await getPtyCwd('s2');
    expect(result).toBeNull();
  });
});


// pty-manager promisifies execFile for the async PATH probes and destructures
// `{ stdout }` — the shape the real execFile's util.promisify.custom
// implementation resolves (the hoisted block at the top of this file installs
// the same wrapper on the mock, before any module promisifies it).

// Row 73: the registry PATH read is Windows-only, and isWin/pathSep are baked at
// module load, so the Windows build of pty-manager needs a fresh module registry
// with the platform seam pinned (the same idiom the darwin suite below uses).
// Static-import gating left the whole suite skipped on Linux/mac CI — exactly
// how the OEM-code-page bug shipped.
async function importWinPtyManager() {
  vi.resetModules();
  vi.doMock('./platform', async (importOriginal) => ({
    ...(await importOriginal<typeof PlatformModule>()),
    isWin: true,
    isMac: false,
    isLinux: false,
    pathSep: ';',
    whichCmd: 'where',
    utf8LocaleEnv: {},
  }));
  const pm = await import('./pty-manager');
  // Import-time probes (provider registry, keychain status) also reach execSync,
  // and the getPtyCwd suite leaves queued `mockImplementationOnce` answers on
  // these hoisted mocks — `clearAllMocks`/`mockClear` keep that queue, so a
  // stale `lsof` answer would otherwise reply to the registry spawn (and only
  // under full-file ordering). Reset the state, then restore the factory default
  // the statically-imported suites rely on. The hoisted mock objects themselves
  // are untouched, so the child_process factory and the promisify wrapper still
  // point at them.
  mockExecSync.mockReset();
  mockExecSync.mockImplementation(() => {
    throw new Error('not found');
  });
  mockExecFile.mockReset();
  return { pm, execSync: mockExecSync, execFile: mockExecFile };
}

describe('getRegistryPath (row 73 registry decode)', () => {
  afterEach(() => {
    vi.doUnmock('./platform');
    vi.resetModules();
    vi.unstubAllEnvs();
    mockExecSync.mockImplementation(() => {
      throw new Error('not found');
    });
  });

  // The payload shape PowerShell returns for [HKLM system PATH, HKCU user PATH].
  // Windows PowerShell 5.1 escapes non-ASCII to \uXXXX (pure ASCII stdout);
  // PowerShell 7 on a UTF-8 console emits the raw characters. Both are UTF-8
  // bytes by contract now — under `reg query` the same directories arrived in
  // the console OEM code page (cp866 / cp932 / cp936) and decoded as mojibake.
  it('reads both hives in one PowerShell call that pins UTF-8 output', async () => {
    const { pm, execSync } = await importWinPtyManager();
    execSync.mockReturnValue('["C:\\\\Windows","C:\\\\Users\\\\test\\\\AppData\\\\Roaming\\\\npm"]');

    expect(pm.getRegistryPath()).toBe('C:\\Windows;C:\\Users\\test\\AppData\\Roaming\\npm');

    expect(execSync).toHaveBeenCalledTimes(1);
    const [cmd, opts] = execSync.mock.calls[0] as unknown as [string, { encoding: string; timeout: number }];
    expect(cmd).toContain('[Console]::OutputEncoding=[Text.Encoding]::UTF8');
    expect(cmd).toContain('Session Manager\\Environment');
    expect(cmd).toContain("'HKCU:\\Environment'");
    expect(cmd).toContain('ConvertTo-Json');
    expect(cmd).not.toContain('reg query');
    expect(opts.encoding).toBe('utf-8');
  });

  it('decodes the \\uXXXX payload Windows PowerShell 5.1 emits (Cyrillic profile dir)', async () => {
    const { pm, execSync } = await importWinPtyManager();
    execSync.mockReturnValue('["C:\\\\Program Files\\\\\\u041e\\u0431\\u0449\\u0438\\u0435",""]');

    expect(pm.getRegistryPath()).toBe('C:\\Program Files\\Общие');
  });

  it('decodes raw UTF-8 Cyrillic/CJK output (PowerShell 7 on a UTF-8 console)', async () => {
    const { pm, execSync } = await importWinPtyManager();
    execSync.mockReturnValue('["C:\\\\Program Files\\\\Общие","C:\\\\Users\\\\用户\\\\bin"]');

    expect(pm.getRegistryPath()).toBe('C:\\Program Files\\Общие;C:\\Users\\用户\\bin');
  });

  it('tolerates the BOM redirected PowerShell output can carry', async () => {
    const { pm, execSync } = await importWinPtyManager();
    execSync.mockReturnValue('\uFEFF["C:\\\\Windows","C:\\\\Users\\\\test\\\\AppData\\\\Roaming\\\\npm"]');

    expect(pm.getRegistryPath()).toContain('C:\\Users\\test\\AppData\\Roaming\\npm');
  });

  it('expands %VAR% references the registry left raw', async () => {
    const { pm, execSync } = await importWinPtyManager();
    process.env.SystemRoot = 'C:\\Windows';
    execSync.mockReturnValue('["%SystemRoot%\\\\system32;%SystemRoot%",""]');

    const result = pm.getRegistryPath();

    expect(result).toBe('C:\\Windows\\system32;C:\\Windows');
    expect(result).not.toContain('%SystemRoot%');
  });

  it('drops a null or empty hive — a missing HKCU Environment\\Path is normal', async () => {
    const { pm, execSync } = await importWinPtyManager();
    execSync.mockReturnValue('[null,"C:\\\\Users\\\\test\\\\AppData\\\\Roaming\\\\npm"]');

    expect(pm.getRegistryPath()).toBe('C:\\Users\\test\\AppData\\Roaming\\npm');
  });

  it('returns an empty string when PowerShell is unavailable', async () => {
    const { pm, execSync } = await importWinPtyManager();
    execSync.mockImplementation(() => { throw new Error('access denied'); });

    expect(pm.getRegistryPath()).toBe('');
  });

  it('returns an empty string for a payload that is not JSON', async () => {
    const { pm, execSync } = await importWinPtyManager();
    execSync.mockReturnValue('Get-ItemProperty : Cannot find path ...');

    expect(pm.getRegistryPath()).toBe('');
  });

  // Row 73 follow-up: ConstrainedLanguage / WDAC boxes START PowerShell and let
  // it refuse the property read, so the JSON path used to fail OPEN — the
  // registry contributed zero and a provider living on a registry-only
  // directory read as uninstalled. reg.exe is not subject to the language mode.
  it('falls back to the reg query read when PowerShell is refused (ConstrainedLanguage)', async () => {
    const { pm, execSync } = await importWinPtyManager();
    process.env.SystemRoot = 'C:\\Windows';
    execSync.mockImplementation((cmd: unknown) => {
      const command = String(cmd);
      if (command.startsWith('powershell.exe')) {
        throw new Error('Cannot set property. Property setting is supported only on core types in this language mode.');
      }
      if (command.includes('HKLM')) return '\r\n    Path    REG_EXPAND_SZ    C:\\Windows\\system32;%SystemRoot%\\twain_32\r\n\r\n';
      if (command.includes('HKCU')) return '\r\n    Path    REG_SZ    C:\\Users\\test\\AppData\\Roaming\\npm\r\n';
      throw new Error('not found');
    });

    expect(pm.getRegistryPath())
      .toBe('C:\\Windows\\system32;C:\\Windows\\twain_32;C:\\Users\\test\\AppData\\Roaming\\npm');

    // Both hives, per hive one call, ASCII intact, %VAR% still expanded.
    const commands = execSync.mock.calls.map(([cmd]) => String(cmd));
    expect(commands.filter((cmd) => cmd.startsWith('reg query'))).toHaveLength(2);
    expect(commands[0]).toContain('powershell.exe');
    expect(commands[1]).toContain('"HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment"');
    expect(commands[2]).toContain('"HKCU\\Environment"');
  });

  // The other face of the same box: PowerShell RUNS and answers `[null,null]`
  // because the language mode refused the property read, not because the hives
  // are empty. Falling back on the empty payload is what closes that face.
  it('falls back to the reg query read when PowerShell answers with empty hives', async () => {
    const { pm, execSync } = await importWinPtyManager();
    execSync.mockImplementation((cmd: unknown) => {
      const command = String(cmd);
      if (command.startsWith('powershell.exe')) return '[null,null]';
      if (command.includes('HKLM')) return '    Path    REG_SZ    C:\\Windows\\system32\r\n';
      throw new Error('not found');
    });

    expect(pm.getRegistryPath()).toBe('C:\\Windows\\system32');
  });

  // The consumer half of the row: a provider installed under a non-ASCII
  // directory is only found if the decoded path reaches the PATH getFullPath
  // hands the binary probes — sync and async twins must agree.
  it('feeds the decoded non-ASCII directory to getFullPath, sync and async', async () => {
    const payload = '["C:\\\\Program Files\\\\Общие\\\\bin",null]';
    vi.stubEnv('PATH', 'C:\\Windows\\System32');

    const sync = await importWinPtyManager();
    sync.execSync.mockReturnValue(payload);
    const syncPath = sync.pm.getFullPath();

    expect(syncPath).toContain('C:\\Program Files\\Общие\\bin');
    expect(syncPath.startsWith('C:\\Windows\\System32')).toBe(true);

    const async_ = await importWinPtyManager();
    // The mock's util.promisify.custom wrapper (installed in the hoisted block
    // above) is what makes `const { stdout } = await execFileP(…)` read the
    // payload here exactly as it does in production.
    expect((mockExecFile as unknown as Record<symbol, unknown>)[promisify.custom]).toBeTypeOf('function');
    async_.execFile.mockImplementation((_cmd: string, _args: unknown, _opts: unknown, cb: (err: unknown, stdout?: string) => void) => {
      cb(null, payload);
      return undefined as never;
    });
    const asyncPath = await async_.pm.getFullPathAsync();

    expect(asyncPath).toContain('C:\\Program Files\\Общие\\bin');
    // The async twin must spawn the locator, never the shell probe.
    expect(async_.execFile.mock.calls[0][0]).toBe('powershell.exe');
    expect(async_.execSync).not.toHaveBeenCalled();
  });

  // Row 73 follow-up, async twin: PowerShell throws (ConstrainedLanguage /
  // WDAC / no PowerShell at all) and the pre-wave `reg query` read still knows
  // where the provider CLIs live.
  it('falls back to the reg query read in getFullPathAsync when PowerShell throws', async () => {
    vi.stubEnv('PATH', 'C:\\Windows\\System32');
    const async_ = await importWinPtyManager();
    async_.execFile.mockImplementation((cmd: string, args: unknown, _opts: unknown, cb: (err: unknown, stdout?: string) => void) => {
      if (cmd === 'powershell.exe') {
        cb(new Error('Property setting is supported only on core types in this language mode.'));
        return;
      }
      const hive = String((args as string[])[1]);
      cb(null, hive.includes('HKLM')
        ? '    Path    REG_EXPAND_SZ    C:\\Windows\\system32\r\n'
        : '    Path    REG_SZ    C:\\Users\\test\\AppData\\Roaming\\npm\r\n');
    });

    const asyncPath = await async_.pm.getFullPathAsync();

    expect(asyncPath).toContain('C:\\Windows\\System32');
    expect(asyncPath).toContain('C:\\Windows\\system32');
    expect(asyncPath).toContain('C:\\Users\\test\\AppData\\Roaming\\npm');
    expect(async_.execFile.mock.calls.map(([cmd]) => cmd)).toEqual(['powershell.exe', 'reg', 'reg']);
  });

  if (!isWin) {
    it('returns empty string on non-Windows', async () => {
      expect(getRegistryPath()).toBe('');
    });
  }
});

describe('getFullPath (macOS)', () => {
  if (isWin) {
    // Exercise getFullPath's darwin branch on Windows: fresh-import pty-manager
    // with the platform seam pinned to macOS (isWin/pathSep are read at module
    // load), the login-shell probe mocked through child_process, $SHELL/$PATH
    // stubbed, and os.homedir mocked to '/mock/home'. Mirrors the Windows
    // registry suite above: feed execSync output, assert the resulting PATH.
    // Static import cannot work here: the platform constants are baked at
    // module load, so the darwin build of pty-manager needs a fresh module
    // registry (test-case exception to the static-import rule).
    async function importDarwinPtyManager() {
      vi.resetModules();
      vi.doMock('./platform', async (importOriginal) => ({
        ...(await importOriginal<typeof PlatformModule>()),
        isWin: false,
        isMac: true,
        isLinux: false,
        pathSep: ':',
        whichCmd: 'which',
        utf8LocaleEnv: { LC_CTYPE: 'UTF-8' },
      }));
      const cp = await import('child_process');
      const pm = await import('./pty-manager');
      return { pm, execSync: vi.mocked(cp.execSync) };
    }

    afterEach(() => {
      vi.doUnmock('./platform');
      vi.resetModules();
      vi.unstubAllEnvs();
      // The child_process mock instance survives resetModules (the factory
      // result is cached), so restore its factory default for the suites
      // that run on the statically-imported pty-manager.
      mockExecSync.mockImplementation(() => {
        throw new Error('not found');
      });
    });

    beforeEach(() => {
      mockNvmDefaultNodeBinDir.mockReturnValue(null);
      vi.stubEnv('SHELL', '/bin/zsh');
      vi.stubEnv('PATH', '/usr/bin:/bin');
    });

    it('parses PATH from output with plugin garbage around the marker block', async () => {
      const { pm, execSync } = await importDarwinPtyManager();
      execSync.mockImplementation(() =>
        'p10k instant prompt noise\n' +
        '\x1b[?2004h__VY_PATH_BEGIN__/opt/homebrew/bin:/usr/local/bin__VY_PATH_END__\n' +
        'trailing zshrc chatter\n',
      );
      expect(pm.getFullPath()).toBe('/opt/homebrew/bin:/usr/local/bin');
    });

    it('asks fish in fish syntax: it rejects ${PATH}', async () => {
      vi.stubEnv('SHELL', '/usr/bin/fish');
      const { pm, execSync } = await importDarwinPtyManager();
      execSync.mockReturnValue('__VY_PATH_BEGIN__/home/u/.cargo/bin:/usr/bin__VY_PATH_END__\n');
      expect(pm.getFullPath()).toBe('/home/u/.cargo/bin:/usr/bin');
      expect(execSync.mock.calls[0][0]).toBe("/usr/bin/fish -ilc 'echo __VY_PATH_BEGIN__(string join : $PATH)__VY_PATH_END__'");
    });

    it('invokes $SHELL with -ilc and the marker echo (regression guard: do not drop -i)', async () => {
      const { pm, execSync } = await importDarwinPtyManager();
      execSync.mockReturnValue('__VY_PATH_BEGIN__/usr/bin__VY_PATH_END__\n');
      expect(pm.getFullPath()).toBe('/usr/bin');
      expect(execSync).toHaveBeenCalledTimes(1);
      const [cmd, opts] = execSync.mock.calls[0] as unknown as [string, { env: Record<string, string | undefined>; timeout: number }];
      expect(cmd).toBe('/bin/zsh -ilc \'echo "__VY_PATH_BEGIN__${PATH}__VY_PATH_END__"\'');
      // A Finder/Dock-launched app must probe with HOME pinned to the real home
      // dir (os seam: '/mock/home') so .zshrc/.zprofile resolve.
      expect(opts.env.HOME).toBe('/mock/home');
      expect(opts.timeout).toBe(8000);
    });

    it('falls back to inherited PATH + well-known dirs + nvm bin when the login shell probe fails', async () => {
      const { pm, execSync } = await importDarwinPtyManager();
      execSync.mockImplementation(() => {
        throw new Error('login shell unavailable');
      });
      mockNvmDefaultNodeBinDir.mockReturnValue('/mock/home/.nvm/versions/node/v24.11.1/bin');
      const result = pm.getFullPath();
      expect(result.startsWith('/usr/bin:/bin:')).toBe(true);
      for (const dir of [
        '/usr/local/bin',
        '/opt/homebrew/bin',
        '/usr/local/sbin',
        '/opt/homebrew/sbin',
        path.join('/mock/home', '.local', 'bin'),
        path.join('/mock/home', '.npm-global', 'bin'),
        '/mock/home/.nvm/versions/node/v24.11.1/bin',
      ]) {
        expect(result).toContain(dir);
      }
    });

    it('omits the nvm bin dir from the fallback PATH when nvm is not installed', async () => {
      const { pm, execSync } = await importDarwinPtyManager();
      execSync.mockImplementation(() => {
        throw new Error('login shell unavailable');
      });
      const result = pm.getFullPath();
      expect(result).not.toContain('.nvm');
      expect(result).toContain('/opt/homebrew/bin');
    });

    it('caches both successful and fallback results; resetPathCache allows retry', async () => {
      const { pm, execSync } = await importDarwinPtyManager();
      execSync.mockImplementation(() => {
        throw new Error('timeout');
      });
      pm.getFullPath(); // probe fails → fallback, cached
      pm.getFullPath();
      expect(execSync).toHaveBeenCalledTimes(1);

      pm.resetPathCache();
      execSync.mockImplementation(() => '__VY_PATH_BEGIN__/usr/bin__VY_PATH_END__');
      expect(pm.getFullPath()).toBe('/usr/bin');
      expect(execSync).toHaveBeenCalledTimes(2);
    });

    return;
  }

  beforeEach(() => {
    resetPathCache();
    mockNvmDefaultNodeBinDir.mockReturnValue(null);
    mockExecSync.mockImplementation(() => { throw new Error('not found'); });
  });

  it('parses PATH from output with plugin garbage around the marker block', async () => {
    mockExecSync.mockImplementation(() =>
      'p10k instant prompt noise\n' +
      '\x1b[?2004h__VY_PATH_BEGIN__/opt/homebrew/bin:/usr/local/bin__VY_PATH_END__\n' +
      'trailing zshrc chatter\n',
    );
    const result = getFullPath();
    expect(result).toBe('/opt/homebrew/bin:/usr/local/bin');
  });

  it('invokes the shell with -ilc (regression guard: do not drop -i)', async () => {
    mockExecSync.mockImplementation((cmd: string) => {
      expect(cmd).toContain('-ilc');
      return '__VY_PATH_BEGIN__/usr/bin__VY_PATH_END__\n';
    });
    getFullPath();
    expect(mockExecSync).toHaveBeenCalled();
  });

  it('caches both successful and fallback results; resetPathCache allows retry', async () => {
    mockExecSync.mockImplementation(() => { throw new Error('timeout'); });
    getFullPath();
    getFullPath();
    expect(mockExecSync).toHaveBeenCalledTimes(1);

    resetPathCache();
    mockExecSync.mockImplementation(() => '__VY_PATH_BEGIN__/usr/bin__VY_PATH_END__');
    const second = getFullPath();
    expect(second).toBe('/usr/bin');
    expect(mockExecSync).toHaveBeenCalledTimes(2);
  });

  it('appends nvm default node bin to the fallback PATH when discoverable', async () => {
    mockNvmDefaultNodeBinDir.mockReturnValue('/mock/home/.nvm/versions/node/v24.11.1/bin');
    mockExecSync.mockImplementation(() => { throw new Error('no shell'); });
    const result = getFullPath();
    expect(result).toContain('/mock/home/.nvm/versions/node/v24.11.1/bin');
    expect(result).toContain('/opt/homebrew/bin');
  });
});

describe('POSIX shell defaults and Linux cwd probing (mocked platform)', () => {
  // Platform constants are baked at module load, so the linux/darwin builds
  // need a fresh module registry with './platform' pinned — same seam as the
  // darwin getFullPath suite above (test-case exception to static imports).
  async function importPosixPtyManager(platform: 'linux' | 'darwin') {
    vi.resetModules();
    vi.doMock('./platform', async (importOriginal) => ({
      ...(await importOriginal<typeof PlatformModule>()),
      isWin: false,
      isMac: platform === 'darwin',
      isLinux: platform === 'linux',
      pathSep: ':',
      whichCmd: 'which',
      utf8LocaleEnv: platform === 'darwin' ? { LC_CTYPE: 'UTF-8' } : { LANG: 'C.UTF-8' },
    }));
    // canonicalPath is host-path-sensitive (Windows path.resolve turns '/x'
    // into 'C:\x'); stub the seam so cwd assertions stay native.
    vi.doMock('./fs-utils', async (importOriginal) => ({
      ...(await importOriginal<typeof import('./fs-utils')>()),
      canonicalPath: (p: string) => p,
    }));
    const cp = await import('child_process');
    const fsp = await import('fs');
    const pm = await import('./pty-manager');
    return {
      pm,
      execSync: vi.mocked(cp.execSync),
      execFile: vi.mocked(cp.execFile),
      readlinkSync: vi.mocked(fsp.readlinkSync),
      existsSync: vi.mocked(fsp.existsSync),
    };
  }

  afterEach(() => {
    vi.doUnmock('./platform');
    vi.doUnmock('./fs-utils');
    vi.resetModules();
    vi.unstubAllEnvs();
    mockExecSync.mockImplementation(() => {
      throw new Error('not found');
    });
  });

  beforeEach(() => {
    vi.stubEnv('SHELL', '');
    vi.stubEnv('PATH', '/usr/bin:/bin');
    mockNvmDefaultNodeBinDir.mockReturnValue(null);
  });

  it('probes /bin/sh on Linux when $SHELL is unset', async () => {
    const { pm, execSync } = await importPosixPtyManager('linux');
    // Row 17: this suite programs the SYNC PATH probe.
    resetPathCache();
    execSync.mockReturnValue('__VY_PATH_BEGIN__/usr/bin__VY_PATH_END__\n');
    expect(pm.getFullPath()).toBe('/usr/bin');
    // Not calls[0]: on a Linux host the imported module graph runs its own
    // `python3 --version` probe first, so index 0 was that probe in CI
    // (`expected 'python3 --version' to match /^\/bin\/sh -ilc /`). The assertion
    // is about WHICH login shell was probed, so select the probe by shape.
    const probe = execSync.mock.calls.map((call) => String(call[0])).find((call) => / -ilc /.test(call));
    expect(probe).toMatch(/^\/bin\/sh -ilc /);
  });

  it('keeps the /bin/zsh probe on macOS when $SHELL is unset', async () => {
    const { pm, execSync } = await importPosixPtyManager('darwin');
    resetPathCache();
    execSync.mockReturnValue('__VY_PATH_BEGIN__/usr/bin__VY_PATH_END__\n');
    expect(pm.getFullPath()).toBe('/usr/bin');
    const probe = execSync.mock.calls.map((call) => String(call[0])).find((call) => / -ilc /.test(call));
    expect(probe).toMatch(/^\/bin\/zsh -ilc /);
  });

  it('spawns /bin/bash for the shell tab on Linux when $SHELL is unset and bash exists', async () => {
    const { pm, existsSync } = await importPosixPtyManager('linux');
    existsSync.mockImplementation((p) => String(p) === '/bin/bash');
    mockSpawn.mockReturnValue(createMockPtyProcess());
    await pm.spawnShellPty('sh-bash', '/project', vi.fn(), vi.fn());
    expect(mockSpawn.mock.calls[0][0]).toBe('/bin/bash');
  });

  it('falls back to /bin/sh for the shell tab on Linux without bash', async () => {
    const { pm, existsSync } = await importPosixPtyManager('linux');
    existsSync.mockReturnValue(false);
    mockSpawn.mockReturnValue(createMockPtyProcess());
    await pm.spawnShellPty('sh-plain', '/project', vi.fn(), vi.fn());
    expect(mockSpawn.mock.calls[0][0]).toBe('/bin/sh');
  });

  it('keeps /bin/zsh for the shell tab on macOS when $SHELL is unset', async () => {
    const { pm } = await importPosixPtyManager('darwin');
    mockSpawn.mockReturnValue(createMockPtyProcess());
    await pm.spawnShellPty('sh-mac', '/project', vi.fn(), vi.fn());
    expect(mockSpawn.mock.calls[0][0]).toBe('/bin/zsh');
  });

  it('reads /proc/<pid>/cwd for getPtyCwd on Linux and never spawns lsof', async () => {
    const { pm, execFile, readlinkSync } = await importPosixPtyManager('linux');
    // mockClear (clearAllMocks) does not drop queued mockImplementationOnce
    // entries; suites that early-return on this host can leave stale ones.
    // The reset also drops the beforeEach default (a failing probe), which the
    // async spawnShellPty below needs before it reaches pgrep (row 17).
    execFile.mockReset();
    execFile.mockImplementation(((_cmd: string, _args: unknown, _opts: unknown, cb: (err: unknown, stdout?: string) => void) => {
      if (typeof cb === 'function') cb(new Error('not found'));
    }) as never);
    const proc = createMockPtyProcess();
    (proc as unknown as { pid: number }).pid = 1000;
    mockSpawn.mockReturnValue(proc);
    await pm.spawnShellPty('cwd-linux', '/project', vi.fn(), vi.fn());

    // pgrep: pid 1000 has child 2000, which has no children of its own.
    execFile
      .mockImplementationOnce(((_cmd: string, args: string[], _opts: unknown, cb: (e: Error | null, out: string) => void) => {
        cb(null, args[1] === '1000' ? '2000\n' : '');
        return undefined as never;
      }) as never)
      .mockImplementationOnce(((_cmd: string, _args: string[], _opts: unknown, cb: (e: Error | null, out: string) => void) => {
        cb(new Error('no children'), '');
        return undefined as never;
      }) as never);
    readlinkSync.mockReturnValue('/some/worktree/path');

    expect(await pm.getPtyCwd('cwd-linux')).toBe('/some/worktree/path');
    expect(readlinkSync).toHaveBeenCalledWith('/proc/2000/cwd');
    expect(execFile.mock.calls.every(([cmd]) => cmd !== 'lsof')).toBe(true);
  });

  it('returns null for getPtyCwd on Linux when the /proc readlink fails', async () => {
    const { pm, execFile, readlinkSync } = await importPosixPtyManager('linux');
    execFile.mockReset();
    execFile.mockImplementation(((_cmd: string, _args: unknown, _opts: unknown, cb: (err: unknown, stdout?: string) => void) => {
      if (typeof cb === 'function') cb(new Error('not found'));
    }) as never);

    const proc = createMockPtyProcess();
    (proc as unknown as { pid: number }).pid = 1000;
    mockSpawn.mockReturnValue(proc);
    await pm.spawnShellPty('cwd-fail', '/project', vi.fn(), vi.fn());

    execFile.mockImplementationOnce(((_cmd: string, _args: string[], _opts: unknown, cb: (e: Error | null, out: string) => void) => {
      cb(new Error('no children'), '');
      return undefined as never;
    }) as never);
    readlinkSync.mockImplementation(() => {
      throw new Error('ENOENT');
    });

    expect(await pm.getPtyCwd('cwd-fail')).toBeNull();
    expect(execFile.mock.calls.every(([cmd]) => cmd !== 'lsof')).toBe(true);
  });
});

describe('resolveWindowsShell', () => {
  if (isWin) {
    it('wraps .cmd files with cmd.exe /c', async () => {
      const result = resolveWindowsShell('C:\\Users\\test\\npm\\claude.cmd', ['--help']);
      expect(result).toEqual({
        shell: 'cmd.exe',
        args: '/d /s /c ""C:\\Users\\test\\npm\\claude.cmd" "--help""',
      });
    });

    it('wraps .bat files with cmd.exe /c', async () => {
      const result = resolveWindowsShell('C:\\tools\\run.bat', ['-v']);
      expect(result).toEqual({
        shell: 'cmd.exe',
        args: '/d /s /c ""C:\\tools\\run.bat" "-v""',
      });
    });

    it('wraps .ps1 files with powershell.exe', async () => {
      const result = resolveWindowsShell('C:\\scripts\\tool.ps1', ['arg1']);
      expect(result).toEqual({
        shell: 'powershell.exe',
        args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'C:\\scripts\\tool.ps1', 'arg1'],
      });
    });

    it('passes .exe files through unchanged', async () => {
      const result = resolveWindowsShell('C:\\tools\\claude.exe', ['--help']);
      expect(result).toEqual({
        shell: 'C:\\tools\\claude.exe',
        args: ['--help'],
      });
    });

    it('wraps bare binary names with cmd.exe /c', async () => {
      const result = resolveWindowsShell('claude', ['--help']);
      expect(result).toEqual({
        shell: 'cmd.exe',
        args: '/d /s /c ""claude" "--help""',
      });
    });

    it('wraps absolute extensionless paths with cmd.exe /c', async () => {
      const result = resolveWindowsShell('C:\\tools\\claude', ['--help']);
      expect(result).toEqual({
        shell: 'cmd.exe',
        args: '/d /s /c ""C:\\tools\\claude" "--help""',
      });
    });

    // OPEN-61 regression (reproduced on real cmd.exe, 2026-12-16): a spaced
    // shim path plus a spaced argument must arrive at the target as two intact
    // tokens. The verified form is a STRING command line (node-pty appends it
    // raw; its array path escapes every quote) with EVERY token quoted inside
    // one double outer wrap, stripped by /s.
    it('keeps a spaced shim path and spaced args intact as one quoted token each', async () => {
      const result = resolveWindowsShell('C:\\Program Files\\npm\\my cli.cmd', ['hello world', '--flag']);
      expect(result).toEqual({
        shell: 'cmd.exe',
        args: '/d /s /c ""C:\\Program Files\\npm\\my cli.cmd" "hello world" "--flag""',
      });
    });

  // Regression guard for the cmd.exe argv-injection finding.
  //
  // A whitespace-free token carrying `&` / `|` / `<` / `>` / `^` must never
  // reach cmd.exe outside a quoted region, or an attacker-controlled argument
  // runs a second command. OPEN-61 changed the mechanism: the cmd.exe fallback
  // now builds the WHOLE command line itself (string args, node-pty appends
  // raw) with every token quoted inside one double outer wrap that /s strips.

  /**
   * The command cmd.exe parses after /s strips the outer quote pair: drop the
   * `/d /s /c "` prefix and the single trailing `"` wrap (the tokens inside are
   * already individually quoted by quoteArgForCmdExe).
   */
  const cmdPayload = (args: string[] | string): string => {
    if (typeof args !== 'string') throw new Error('cmd.exe branch must return a string command line');
    const prefix = '/d /s /c "';
    if (!args.startsWith(prefix) || !args.endsWith('"')) {
      throw new Error(`unexpected cmd.exe command line shape: ${args}`);
    }
    return args.slice(prefix.length, -1);
  };

  /**
   * Everything cmd.exe would see outside a quoted region. cmd toggles its quoted
   * state on every `"` and honours no escape for it, so a backslash before a
   * quote does NOT keep the region closed — modelling that correctly is the whole
   * point of these tests.
   */
  const unquotedContent = (line: string): string => {
    let out = '';
    let inQuotes = false;
    for (const c of line) {
      if (c === '"') inQuotes = !inQuotes;
      else if (!inQuotes) out += c;
    }
    return out;
  };

  it('pre-quotes a whitespace-free arg carrying cmd metacharacters', async () => {
    const r = resolveWindowsShell('C:\\tools\\claude.cmd', ['--append-system-prompt=a&calc.exe']);
    expect(cmdPayload(r.args)).toBe('"C:\\tools\\claude.cmd" "--append-system-prompt=a&calc.exe"');
  });

  it('leaves no cmd metacharacter outside quotes in the final command line', async () => {
    for (const payload of ['a&calc.exe', 'a&&b', 'a|calc.exe', 'a||b', 'a>b.txt', 'a^&b']) {
      const r = resolveWindowsShell('C:\\tools\\claude.cmd', [payload]);
      const bare = unquotedContent(cmdPayload(r.args));
      expect(bare).not.toMatch(/[&|<>^]/);
    }
  });

  // cmd.exe has no representation for a literal double quote, so the argument is
  // refused rather than escaped into an injectable command line.
  it('rejects an argument with several lines: cmd.exe would run the rest', () => {
    expect(() => resolveWindowsShell('C:\\tools\\claude.cmd', ['first\ncalc.exe'])).toThrow(/several lines/);
  });

  it('rejects an argument containing a double quote', async () => {
    expect(() => resolveWindowsShell('C:\\tools\\claude.cmd', ['x"y&calc.exe'])).toThrow(/double quote/);
  });

  it('quotes the binary path itself when it carries a metacharacter', async () => {
    const r = resolveWindowsShell('C:\\tools\\a&b.cmd', ['--help']);
    const line = cmdPayload(r.args);
    expect(unquotedContent(line)).not.toContain('&');
  });

  it('quotes EVERY token (the /s + double-wrap form requires each token quoted)', async () => {
    const r = resolveWindowsShell('C:\\tools\\claude.cmd', ['--help', 'plain.txt']);
    expect(r.args).toBe('/d /s /c ""C:\\tools\\claude.cmd" "--help" "plain.txt""');
  });

  // npm-shim direct spawn: cmd.exe truncates multi-line args at the first
  // newline and word-splits quoted ones (the Ask-AI fragmentation), so
  // resolveWindowsShell parses the shim and spawns its real target.
  describe('npm shim direct spawn', () => {
    const mockReadFileSync = vi.mocked(fs.readFileSync);
    const NPM_DIR = 'C:\\Users\\test\\AppData\\Roaming\\npm';
    const npmShim = `${NPM_DIR}\\codex.cmd`;
    const codexJs = `${NPM_DIR}\\node_modules\\@openai\\codex\\bin\\codex.js`;
    // The real npm cmd-shim template.
    const npmShimBody = [
      '@ECHO off',
      'GOTO start',
      ':find_dp0',
      'SET dp0=%~dp0',
      'EXIT /b',
      ':start',
      'SETLOCAL',
      'CALL :find_dp0',
      'IF EXIST "%dp0%\\node.exe" (',
      '  SET "_prog=%dp0%\\node.exe"',
      ') ELSE (',
      '  SET "_prog=node"',
      '  SET PATHEXT=%PATHEXT:;.JS;=;%',
      ')',
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*',
    ].join('\r\n');

    /** Only the given files exist; readFileSync serves only the listed shims. */
    const withFiles = (shims: Record<string, string>, existing: string[]) => {
      const lower = existing.map((p) => p.toLowerCase());
      mockExistsSync.mockImplementation((p) => lower.includes(String(p).toLowerCase()));
      mockReadFileSync.mockImplementation((p) => {
        const body = shims[String(p)];
        if (body === undefined) throw new Error('ENOENT');
        return body as never;
      });
      // Row 17: the spawn lane reads the same body through fs.promises.
      vi.mocked(fs.promises.readFile).mockImplementation(async (p) => {
        const body = shims[String(p)];
        if (body === undefined) throw new Error('ENOENT');
        return body as never;
      });
    };

    afterEach(() => {
      mockExistsSync.mockImplementation(() => false);
      mockReadFileSync.mockImplementation(() => {
        throw new Error('ENOENT');
      });
      vi.mocked(fs.promises.readFile).mockImplementation(() => Promise.reject(new Error('ENOENT')));
    });

    // Row 17: the spawn lane (spawnPty → resolveWindowsShellAsync) parses the
    // same shim to the same target, with the body read off fs.promises so no
    // sync file read lands between the launch request and the spawn.
    it('the async spawn lane parses the same shim and reads it through fs.promises', async () => {
      withFiles({ [npmShim]: npmShimBody }, [codexJs]);
      const prompt = 'Regarding the following diff snippet from `a.ts`:\n\n```diff\n- x\n```\n\nfix "this"';
      const { resolveWindowsShellAsync } = await import('./pty-manager');
      const r = await resolveWindowsShellAsync(npmShim, ['--help', prompt]);
      expect(r).toEqual({ shell: 'node', args: [codexJs, '--help', prompt] });
      expect(fs.promises.readFile).toHaveBeenCalledWith(npmShim, 'utf8');
      expect(mockReadFileSync).not.toHaveBeenCalled();
    });

    it('the async lane falls back to cmd.exe exactly where the sync lane does', async () => {
      const bat = 'C:\\tools\\weird.bat';
      withFiles({ [bat]: '@echo off\r\necho hi\r\n' }, []);
      const { resolveWindowsShellAsync } = await import('./pty-manager');
      expect((await resolveWindowsShellAsync(bat, ['--help'])).shell).toBe('cmd.exe');
    });

    it('spawns node + script directly; multi-line/quote prompts survive raw', async () => {
      withFiles({ [npmShim]: npmShimBody }, [codexJs]); // no node.exe beside the shim
      const prompt = 'Regarding the following diff snippet from `a.ts`:\n\n```diff\n- x\n```\n\nfix "this"';
      const r = resolveWindowsShell(npmShim, ['--help', prompt]);
      expect(r.shell).toBe('node');
      expect(r.args).toEqual([codexJs, '--help', prompt]);
    });

    it('prefers the node.exe beside the shim', async () => {
      const localNode = path.join(NPM_DIR, 'node.exe');
      withFiles({ [npmShim]: npmShimBody }, [codexJs, localNode]);
      const r = resolveWindowsShell(npmShim, ['x']);
      expect(r.shell).toBe(localNode);
    });

    it('spawns a quoted exe shim directly', async () => {
      const bat = 'C:\\tools\\tool.bat';
      withFiles({ [bat]: '@echo off\r\n"C:\\tools\\mytool.exe" %*\r\n' }, ['C:\\tools\\mytool.exe']);
      const r = resolveWindowsShell(bat, ['a b']);
      expect(r).toEqual({ shell: 'C:\\tools\\mytool.exe', args: ['a b'] });
    });

    it('resolves the extensionless npm launcher through its .cmd sibling', async () => {
      const bare = `${NPM_DIR}\\codex`;
      withFiles({ [`${bare}.cmd`]: npmShimBody }, [codexJs]);
      const r = resolveWindowsShell(bare, ['go']);
      expect(r).toEqual({ shell: 'node', args: [codexJs, 'go'] });
    });

    it('falls back to cmd.exe for a shim without a %* launch line', async () => {
      const bat = 'C:\\tools\\weird.bat';
      withFiles({ [bat]: '@echo off\r\necho hi\r\n' }, []);
      const r = resolveWindowsShell(bat, ['--help']);
      expect(r.shell).toBe('cmd.exe');
    });

    it('falls back on an unknown variable, and never on a missing script', async () => {
      const bat = 'C:\\tools\\vars.bat';
      withFiles({ [bat]: '"%FOO%\\tool.exe" %*\r\n' }, []);
      expect(resolveWindowsShell(bat, ['--help']).shell).toBe('cmd.exe');
      withFiles({ [npmShim]: npmShimBody }, []); // codex.js missing → fallback
      expect(resolveWindowsShell(npmShim, ['--help']).shell).toBe('cmd.exe');
    });
  });
  } else {
    it('passes through unchanged on non-Windows', async () => {
      const result = resolveWindowsShell('/usr/local/bin/claude', ['--help']);
      expect(result).toEqual({
        shell: '/usr/local/bin/claude',
        args: ['--help'],
      });
    });
  }
});

// Audit R114: the cmd.exe quote rejection is a launch-spec rejection, not an
// internal error. The wrapping used to be resolved AFTER the session was
// registered and its hooks installed, so the throw escaped spawnPty as a
// rejection of a channel the renderer never awaits: a blank pane, and the only
// readable reason was the generic `Failed to prepare the launch: Error: …` — the
// per-provider hint (a native-.exe binary, or a Pi-compatible provider loading a
// prompt FILE) was lost with the exception class.
describe('Windows quoted-prompt launch rejection (audit R114)', () => {
  // Platform constants are baked at module load, so the win32 build needs a
  // fresh module registry with './platform' pinned — the same seam as the
  // darwin and posix suites above (test-case exception to the static-import
  // rule). Unconditional on purpose: this Windows-only class must also run on
  // the POSIX dev host, where it would otherwise never be exercised.
  async function importWinPtyManager() {
    const registerSession = vi.fn();
    vi.resetModules();
    vi.doMock('./platform', async (importOriginal) => ({
      ...(await importOriginal<typeof PlatformModule>()),
      isWin: true,
      isMac: false,
      isLinux: false,
      pathSep: '\\',
      whichCmd: 'where',
      utf8LocaleEnv: {},
    }));
    // registerSession is the first side effect spawnPty runs once the spec is
    // resolved; the spy proves the rejection lands BEFORE it.
    vi.doMock('./hook-status', async (importOriginal) => ({
      ...(await importOriginal<typeof import('./hook-status')>()),
      registerSession,
    }));
    const registry = await import('./providers/registry');
    registry.initProviders();
    const pm = await import('./pty-manager');
    return { pm, registerSession };
  }

  afterEach(() => {
    vi.doUnmock('./platform');
    vi.doUnmock('./hook-status');
    vi.resetModules();
  });

  it('rejects a quote-bearing prompt with the actionable spec message before any side effect', async () => {
    const { pm, registerSession } = await importWinPtyManager();
    const onData = vi.fn();
    const onExit = vi.fn();

    await pm.spawnPty('win-quote', '/project', null, false, '', 'claude', undefined, 'focus on "auth.ts"', '', onData, onExit);

    const pane = String(onData.mock.calls[0]?.[0] ?? '');
    expect(pane).toContain('double quote');
    expect(pane).toContain('prompt file');
    expect(pane).not.toContain('Failed to prepare the launch');
    // The spawn-rejected sentinel keeps the pane open with the message readable
    // instead of archiving a crash for a session that never spawned.
    expect(onExit).toHaveBeenCalledWith(1, undefined, undefined, SPAWN_REJECTED_EXIT_REASON);
    expect(mockSpawn).not.toHaveBeenCalled();
    expect(registerSession).not.toHaveBeenCalled();
  });
});

describe('withUtf8Locale (issues #157, #160)', () => {
  // Only one branch runs per platform; spelling the delta once keeps each test
  // to a single expectation.
  const added = isWin ? {} : isMac ? { LC_CTYPE: 'UTF-8' } : { LANG: 'C.UTF-8' };

  it('fills in a UTF-8 locale when the environment carries none', async () => {
    expect(withUtf8Locale({ PATH: '/usr/bin' })).toEqual({ PATH: '/usr/bin', ...added });
  });

  it.each(['LC_ALL', 'LC_CTYPE', 'LANG'])('leaves a user-set %s untouched', (key) => {
    const env = { PATH: '/usr/bin', [key]: 'ru_RU.ISO8859-5' };

    expect(withUtf8Locale(env)).toEqual(env);
  });

  it.each(['C', 'POSIX', 'c', 'posix'])('overrides a bare %s locale', (locale) => {
    expect(withUtf8Locale({ LANG: locale })).toEqual({ LANG: locale, ...added });
  });

  // POSIX precedence: LC_ALL wins, so the session really is in the C locale.
  it('overrides a charset-naming LANG when LC_ALL is bare C', async () => {
    const env = { LC_ALL: 'C', LANG: 'ru_RU.UTF-8' };

    expect(withUtf8Locale(env)).toEqual({ ...env, ...added });
  });

  it('does not mutate the env it is given', async () => {
    const env = { PATH: '/usr/bin' };

    withUtf8Locale(env);

    expect(env).toEqual({ PATH: '/usr/bin' });
  });
});

// OPEN-24 producer gate: the renderer's backpressure signal pauses/resumes
// the session's PTY (node-pty 1.1.0). Without pause(), a high-output command
// fills xterm's write buffer past its 5e7-char discard threshold and the pane
// dies silently. These pin the delegation, the unknown-session no-op, and the
// Windows "already exited" sync-throw survival (microsoft/node-pty#887).
describe('setPtyFlow', () => {
  it('pauses and resumes the registered PTY', async () => {
    const proc = createMockPtyProcess();
    mockSpawn.mockReturnValue(proc);

    await spawnPty('flow-1', '/project', null, false, '', 'claude', undefined, undefined, '', vi.fn(), vi.fn());

    setPtyFlow('flow-1', true);
    expect(proc.pause).toHaveBeenCalledTimes(1);
    expect(proc.resume).not.toHaveBeenCalled();

    setPtyFlow('flow-1', false);
    expect(proc.resume).toHaveBeenCalledTimes(1);
    expect(proc.pause).toHaveBeenCalledTimes(1);
  });

  it('is a no-op for an unknown session', () => {
    expect(() => setPtyFlow('ghost-session', true)).not.toThrow();
    expect(() => setPtyFlow('ghost-session', false)).not.toThrow();
    expect(proc0PauseNotCalled());
    function proc0PauseNotCalled() {
      // No PTY was ever registered for this id in this case, so nothing may
      // have been paused: mockPause keeps its call count from prior cases via
      // clearAllMocks, and this case never spawned.
      expect(mockPause).not.toHaveBeenCalled();
    }
  });

  it('survives an exited-PTY sync throw and prunes the handle', async () => {
    const proc = createMockPtyProcess();
    proc.pause.mockImplementationOnce(() => {
      throw new Error('Cannot write to a pty that has already exited');
    });
    mockSpawn.mockReturnValue(proc);

    await spawnPty('flow-2', '/project', null, false, '', 'claude', undefined, undefined, '', vi.fn(), vi.fn());

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(() => setPtyFlow('flow-2', true)).not.toThrow();
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
    // Pruned: the dead handle must not keep answering flow signals.
    mockPause.mockClear();
    setPtyFlow('flow-2', true);
    expect(mockPause).not.toHaveBeenCalled();
  });
});
