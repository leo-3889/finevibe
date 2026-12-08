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
  seedLaunchTranscript: vi.fn(),
}));

import { createPiCompatibleProvider } from './pi-compatible-provider';
import { findTranscriptPathInFlatDir, findTranscriptPathSync } from './pi-compatible-transcripts';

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

const TranscriptProvider = createPiCompatibleProvider({
  id: 'pi',
  displayName: 'Pi',
  binaryName: 'pi',
  watcher: watcher as never,
  sessionsRoot: () => '/mock/agent/sessions',
  readTitle: () => null,
  resumeFlag: '--session',
  pinsSessionId: true,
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
  provider = new TranscriptProvider();
});

/** The transcript a source launch wrote, keyed by the dir that holds it. */
function transcriptIn(dir: string, cliSessionId: string): string {
  return `${dir}/2026-01-01T00-00-00_${cliSessionId}.jsonl`;
}

describe('resume with a source launch dir', () => {
  it('resumes the transcript the source launch wrote, by absolute path', () => {
    const sourceDir = '/mock/pi-sessions/ui-old';
    const sourceFile = transcriptIn(sourceDir, 'cli-9');
    vi.mocked(findTranscriptPathInFlatDir).mockImplementation(
      (dir, cliSessionId) => (dir === sourceDir ? transcriptIn(dir, cliSessionId) : null)
    );

    provider.onSessionResumed!('ui-new', '/proj', {} as never, undefined, 'cli-9', { sourceSessionDir: sourceDir });

    // The CLI resolves `--session` only inside --session-dir: a bare id in a
    // dir lacking it fails with stderr "No session found matching '<id>'"
    // (pi-bolt 1.7.0, --print path; TUI failure path UNVERIFIED-RUNTIME).
    // The transcript lives in the source launch's exclusive dir, which the
    // new launch's --session-dir cannot see.
    expect(provider.buildArgs({ sessionId: 'ui-new', cliSessionId: 'cli-9', isResume: true, extraArgs: '' }))
      .toEqual(['--session-dir', '/mock/pi-sessions/ui-new', '--session', sourceFile]);
  });

  it('consults the source dir before the new launch dir and the legacy tree', () => {
    const sourceDir = '/mock/pi-sessions/ui-old';
    vi.mocked(findTranscriptPathInFlatDir).mockImplementation(
      (dir, cliSessionId) => (dir === sourceDir ? transcriptIn(dir, cliSessionId) : null)
    );
    vi.mocked(findTranscriptPathSync).mockReturnValue('/mock/agent/sessions/legacy/cli-9.jsonl');

    provider.onSessionResumed!('ui-new', '/proj', {} as never, undefined, 'cli-9', { sourceSessionDir: sourceDir });

    expect(vi.mocked(findTranscriptPathInFlatDir).mock.calls[0][0]).toBe(sourceDir);
    // The legacy fallback must not shadow the source dir's own transcript.
    expect(provider.buildArgs({ sessionId: 'ui-new', cliSessionId: 'cli-9', isResume: true, extraArgs: '' }))
      .toContain(transcriptIn(sourceDir, 'cli-9'));
    expect(findTranscriptPathSync).not.toHaveBeenCalled();
  });

  it('falls back to the bare id when the source dir holds no such transcript', () => {
    provider.onSessionResumed!('ui-new', '/proj', {} as never, undefined, 'cli-9', { sourceSessionDir: '/mock/pi-sessions/gone' });
    expect(provider.buildArgs({ sessionId: 'ui-new', cliSessionId: 'cli-9', isResume: true, extraArgs: '' }))
      .toEqual(['--session-dir', '/mock/pi-sessions/ui-new', '--session', 'cli-9']);
  });

  it('keeps the launch dir as the sessionDir so a later /clear is re-adopted', () => {
    const sourceDir = '/mock/pi-sessions/ui-old';
    const sourceFile = transcriptIn(sourceDir, 'cli-9');
    vi.mocked(findTranscriptPathInFlatDir).mockImplementation(
      (dir, cliSessionId) => (dir === sourceDir ? transcriptIn(dir, cliSessionId) : null)
    );

    provider.onSessionResumed!('ui-new', '/proj', {} as never, '/profiles/work', 'cli-9', { sourceSessionDir: sourceDir });

    // The watcher owns the NEW dir only: the /clear transcript appears there
    // under a new id and is adopted from there, never from the source dir.
    expect(registerPending).toHaveBeenCalledWith('ui-new', '/proj', '/profiles/work', {
      sessionDir: '/mock/pi-sessions/ui-new',
      knownCliId: 'cli-9',
      adoptedFile: sourceFile,
    });
  });
});

describe('resume without a source launch dir (legacy callers)', () => {
  it('resumes the bare id exactly as before', () => {
    provider.onSessionResumed!('ui-10', '/proj', {} as never, undefined, 'cli-10');
    expect(provider.buildArgs({ sessionId: 'ui-10', cliSessionId: 'cli-10', isResume: true, extraArgs: '' }))
      .toEqual(['--session-dir', '/mock/pi-sessions/ui-10', '--session', 'cli-10']);
  });

  it('still resolves a transcript in the launch dir (post-/clear resume)', () => {
    vi.mocked(findTranscriptPathInFlatDir).mockReturnValue('/mock/pi-sessions/ui-11/cli-11.jsonl');
    provider.onSessionResumed!('ui-11', '/proj', {} as never, undefined, 'cli-11');
    expect(provider.buildArgs({ sessionId: 'ui-11', cliSessionId: 'cli-11', isResume: true, extraArgs: '' }))
      .toEqual(['--session-dir', '/mock/pi-sessions/ui-11', '--session', '/mock/pi-sessions/ui-11/cli-11.jsonl']);
  });
});