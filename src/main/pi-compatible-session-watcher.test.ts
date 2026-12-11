import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const electronMock = vi.hoisted(() => ({ destroyed: false }));
vi.mock('./main-window', () => ({
  getMainWindow: () => ({ isDestroyed: () => electronMock.destroyed }),
}));
vi.mock('./hook-status', () => ({ writeCliSessionId: vi.fn() }));

import { writeCliSessionId } from './hook-status';
import { createCompatibleSessionWatcher } from './pi-compatible-session-watcher';
import type { CompatibleSessionWatcher } from './pi-compatible-session-watcher';
import { SESSION_REPORT_FILENAME } from './session-report-extension';

/**
 * Report-based ownership (todos plan "pi-family default session store", P2).
 * Transcripts live in the CLI's own store - one folder shared by every tab in
 * the same cwd - and each tab's launch dir holds the report file its CLI's
 * session-report extension appends to. Real fs, fake timers (the 2 s poll).
 */

const mockWrite = vi.mocked(writeCliSessionId);
const onAdopted = vi.fn();
let root: string;
let store: string;
let watcher: CompatibleSessionWatcher;

function launchDir(ui: string): string {
  const dir = path.join(root, 'pi-sessions', ui);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** The transcript the CLI would write in its shared per-cwd store folder. */
function transcript(id: string): string {
  return path.join(store, `2026-12-10T00-00-00-000Z_${id}.jsonl`);
}

function report(dir: string, entry: Record<string, unknown>): void {
  fs.appendFileSync(path.join(dir, SESSION_REPORT_FILENAME), `${JSON.stringify({ v: 1, ...entry })}\n`);
}

function poll(): void {
  vi.advanceTimersByTime(2_000);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  electronMock.destroyed = false;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-report-watch-'));
  store = path.join(root, 'store', '--C--proj--');
  fs.mkdirSync(store, { recursive: true });
  watcher = createCompatibleSessionWatcher({ onAdopted });
  watcher.start();
});

afterEach(() => {
  watcher.stop();
  vi.useRealTimers();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('adoption from the session report', () => {
  it('adopts the id and transcript the report names, handing over the store folder', () => {
    const dir = launchDir('ui-1');
    watcher.registerPending('ui-1', '/proj', undefined, { sessionDir: dir });
    report(dir, { event: 'session_start', reason: 'startup', id: 'cli-a', file: transcript('cli-a') });
    poll();
    expect(mockWrite).toHaveBeenCalledWith('ui-1', 'cli-a');
    expect(onAdopted).toHaveBeenCalledWith('ui-1', 'cli-a', '/proj', undefined, store);
  });

  it('attributes two tabs in the same project by their own reports, never by the shared folder', () => {
    const a = launchDir('ui-a');
    const b = launchDir('ui-b');
    watcher.registerPending('ui-a', '/proj', undefined, { sessionDir: a });
    watcher.registerPending('ui-b', '/proj', undefined, { sessionDir: b });
    // Both transcripts land in the same store folder.
    fs.writeFileSync(transcript('cli-a'), '{}\n');
    fs.writeFileSync(transcript('cli-b'), '{}\n');
    report(b, { event: 'session_start', id: 'cli-b', file: transcript('cli-b') });
    report(a, { event: 'session_start', id: 'cli-a', file: transcript('cli-a') });
    poll();
    expect(mockWrite).toHaveBeenCalledWith('ui-a', 'cli-a');
    expect(mockWrite).toHaveBeenCalledWith('ui-b', 'cli-b');
    expect(mockWrite).toHaveBeenCalledTimes(2);
  });

  it('follows /new: the newest report line wins, and only for its own tab', () => {
    const a = launchDir('ui-a');
    const b = launchDir('ui-b');
    watcher.registerPending('ui-a', '/proj', undefined, { sessionDir: a });
    watcher.registerPending('ui-b', '/proj', undefined, { sessionDir: b });
    report(a, { event: 'session_start', reason: 'startup', id: 'cli-a1', file: transcript('cli-a1') });
    report(b, { event: 'session_start', reason: 'startup', id: 'cli-b1', file: transcript('cli-b1') });
    poll();
    // Tab A clears: Pi reports session_start/new, OMP session_switch/new.
    report(a, { event: 'session_switch', reason: 'new', id: 'cli-a2', file: transcript('cli-a2') });
    poll();
    expect(mockWrite).toHaveBeenLastCalledWith('ui-a', 'cli-a2');
    expect(mockWrite.mock.calls.filter((c) => c[0] === 'ui-b')).toEqual([['ui-b', 'cli-b1']]);
  });

  it('does not re-adopt an unchanged report on later polls', () => {
    const dir = launchDir('ui-1');
    watcher.registerPending('ui-1', '/proj', undefined, { sessionDir: dir });
    report(dir, { event: 'session_start', id: 'cli-a', file: transcript('cli-a') });
    poll();
    poll();
    poll();
    expect(mockWrite).toHaveBeenCalledTimes(1);
  });

  it('adopts an id with no file (--no-session, or OMP before its first write)', () => {
    const dir = launchDir('ui-1');
    watcher.registerPending('ui-1', '/proj', undefined, { sessionDir: dir });
    report(dir, { event: 'session_start', id: 'cli-a', file: null });
    poll();
    expect(mockWrite).toHaveBeenCalledWith('ui-1', 'cli-a');
    expect(onAdopted).toHaveBeenCalledWith('ui-1', 'cli-a', '/proj', undefined, undefined);
  });

  it('passes the profile configDir through to the follow-up wiring', () => {
    const dir = launchDir('ui-p');
    watcher.registerPending('ui-p', '/proj', '/profiles/work', { sessionDir: dir });
    report(dir, { event: 'session_start', id: 'cli-p', file: transcript('cli-p') });
    poll();
    expect(onAdopted).toHaveBeenCalledWith('ui-p', 'cli-p', '/proj', '/profiles/work', store);
  });
});

describe('resume', () => {
  it('keeps the seeded adoption when the resumed CLI reports the same file', () => {
    const dir = launchDir('ui-r');
    watcher.registerPending('ui-r', '/proj', undefined, { sessionDir: dir, knownCliId: 'cli-r', adoptedFile: transcript('cli-r') });
    report(dir, { event: 'session_start', reason: 'resume', id: 'cli-r', file: transcript('cli-r') });
    poll();
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it('re-adopts after /clear on a resumed tab', () => {
    const dir = launchDir('ui-r');
    watcher.registerPending('ui-r', '/proj', undefined, { sessionDir: dir, knownCliId: 'cli-r', adoptedFile: transcript('cli-r') });
    report(dir, { event: 'session_start', id: 'cli-r', file: transcript('cli-r') });
    report(dir, { event: 'session_start', reason: 'new', id: 'cli-n', file: transcript('cli-n') });
    poll();
    expect(mockWrite).toHaveBeenCalledWith('ui-r', 'cli-n');
  });
});

describe('report validation', () => {
  it('ignores malformed lines and takes the newest valid entry', () => {
    const dir = launchDir('ui-1');
    watcher.registerPending('ui-1', '/proj', undefined, { sessionDir: dir });
    report(dir, { event: 'session_start', id: 'cli-a', file: transcript('cli-a') });
    fs.appendFileSync(path.join(dir, SESSION_REPORT_FILENAME), 'not json\n{"id":"../evil"}\n{"v":1,"id":');
    poll();
    expect(mockWrite).toHaveBeenCalledWith('ui-1', 'cli-a');
  });

  it('never hands over a path that is not an absolute .jsonl transcript', () => {
    const dir = launchDir('ui-1');
    watcher.registerPending('ui-1', '/proj', undefined, { sessionDir: dir });
    report(dir, { event: 'session_start', id: 'cli-a', file: 'relative/x.jsonl' });
    poll();
    expect(onAdopted).toHaveBeenCalledWith('ui-1', 'cli-a', '/proj', undefined, undefined);
    report(dir, { event: 'session_start', reason: 'new', id: 'cli-b', file: path.join(root, 'secret.txt') });
    poll();
    expect(onAdopted).toHaveBeenLastCalledWith('ui-1', 'cli-b', '/proj', undefined, undefined);
  });
});

describe('registration lifecycle', () => {
  it('a re-spawn never re-adopts the previous launch report (removed at registration)', () => {
    const dir = launchDir('ui-1');
    report(dir, { event: 'session_start', id: 'cli-old', file: transcript('cli-old') });
    watcher.registerPending('ui-1', '/proj', undefined, { sessionDir: dir });
    expect(fs.existsSync(path.join(dir, SESSION_REPORT_FILENAME))).toBe(false);
    poll();
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it('adopts nothing after unregister', () => {
    const dir = launchDir('ui-1');
    watcher.registerPending('ui-1', '/proj', undefined, { sessionDir: dir });
    watcher.unregister('ui-1');
    report(dir, { event: 'session_start', id: 'cli-a', file: transcript('cli-a') });
    poll();
    expect(mockWrite).not.toHaveBeenCalled();
    expect(() => watcher.unregister('ui-1')).not.toThrow();
  });

  it('treats a registration without a sessionDir as a no-op', () => {
    watcher.registerPending('ui-1', '/proj', undefined, {});
    poll();
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it('retries an adoption whose id write failed', () => {
    const dir = launchDir('ui-1');
    watcher.registerPending('ui-1', '/proj', undefined, { sessionDir: dir });
    report(dir, { event: 'session_start', id: 'cli-a', file: transcript('cli-a') });
    mockWrite.mockImplementationOnce(() => { throw new Error('ENOSPC'); });
    poll();
    expect(onAdopted).not.toHaveBeenCalled();
    poll();
    expect(onAdopted).toHaveBeenCalledTimes(1);
  });

  it('logs once when no report arrives, and never guesses an adoption', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const dir = launchDir('ui-1');
    watcher.registerPending('ui-1', '/proj', undefined, { sessionDir: dir });
    fs.writeFileSync(transcript('cli-unreported'), '{}\n');
    vi.advanceTimersByTime(40_000);
    expect(mockWrite).not.toHaveBeenCalled();
    expect(warn.mock.calls.filter((c) => String(c[0]).includes('no session report'))).toHaveLength(1);
    warn.mockRestore();
  });

  it('does not scan while no window is available', () => {
    const dir = launchDir('ui-1');
    watcher.registerPending('ui-1', '/proj', undefined, { sessionDir: dir });
    report(dir, { event: 'session_start', id: 'cli-a', file: transcript('cli-a') });
    electronMock.destroyed = true;
    poll();
    expect(mockWrite).not.toHaveBeenCalled();
    electronMock.destroyed = false;
    poll();
    expect(mockWrite).toHaveBeenCalledTimes(1);
  });

  it('stop() clears every registration', () => {
    const dir = launchDir('ui-1');
    watcher.registerPending('ui-1', '/proj', undefined, { sessionDir: dir });
    watcher.stop();
    watcher.start();
    report(dir, { event: 'session_start', id: 'cli-a', file: transcript('cli-a') });
    poll();
    expect(mockWrite).not.toHaveBeenCalled();
  });
});
