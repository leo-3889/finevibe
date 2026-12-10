import { vi, describe, it, expect, beforeEach } from 'vitest';

vi.mock('fs', () => ({
  existsSync: vi.fn(),
  mkdirSync: vi.fn(),
  writeFileSync: vi.fn(),
  promises: { readFile: vi.fn() },
}));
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
vi.mock('../session-report-extension', () => ({
  ensureSessionReportExtension: () => '/mock/ext/finevibe-session-report.ts',
  sessionReportPath: (dir: string) => `${dir}/session-report.ndjson`,
  SESSION_REPORT_ENV: 'FINEVIBE_SESSION_REPORT',
}));

vi.mock('../legacy-transcript-copy', () => ({
  copyLegacyTranscriptSync: vi.fn(),
  copyLegacyLaunchTranscripts: vi.fn(async () => ({ dirs: 1, copied: 2, pending: 0 })),
  isLaunchDirCopied: vi.fn(() => false),
}));

import { createPiCompatibleProvider } from './pi-compatible-provider';
import { findTranscriptPathInFlatDir, findTranscriptPathSync } from './pi-compatible-transcripts';
import { copyLegacyTranscriptSync, copyLegacyLaunchTranscripts, isLaunchDirCopied } from '../legacy-transcript-copy';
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
describe('ephemeral runs (lead review)', () => {
  it('noSession adds --no-session on a fresh launch and never on a resume', () => {
    const p = new TranscriptProvider();
    expect(p.buildArgs({ sessionId: 'ui-r', cliSessionId: null, isResume: false, extraArgs: '', noSession: true }))
      .toEqual(['-e', EXT, '--no-session']);
    expect(p.buildArgs({ sessionId: 'ui-r', cliSessionId: 'cli-1', isResume: true, extraArgs: '', noSession: true }))
      .not.toContain('--no-session');
  });
});
