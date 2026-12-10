import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('./main-window', () => ({ getMainWindow: () => ({ isDestroyed: () => false }) }));
vi.mock('./hook-status', () => ({ writeCliSessionId: vi.fn() }));
const mockRegisterTranscriptSync = vi.hoisted(() => vi.fn());
vi.mock('./session-transcript-sync', () => ({ registerTranscriptSync: mockRegisterTranscriptSync }));

import { writeCliSessionId } from './hook-status';
import {
  registerPendingPiBoltSession,
  unregisterPiBoltSession,
  startPiBoltSessionWatcher,
  stopPiBoltSessionWatcher,
} from './pi-bolt-session-watcher';
import { SESSION_REPORT_FILENAME } from './session-report-extension';

/**
 * Wrapper wiring only: the report-based adoption itself is covered once in
 * pi-compatible-session-watcher.test.ts. This pins that an adopted pi-bolt
 * session reaches the transcript sync under the 'pi-bolt' provider id, with
 * the store folder that holds its transcript.
 */
let root: string;

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-pi-bolt-watch-'));
  startPiBoltSessionWatcher();
});

afterEach(() => {
  stopPiBoltSessionWatcher();
  vi.useRealTimers();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('pi-bolt-session-watcher', () => {
  it('hands an adopted session to the transcript sync under its provider id', () => {
    const dir = path.join(root, 'pi-bolt-sessions', 'ui-1');
    fs.mkdirSync(dir, { recursive: true });
    const store = path.join(root, 'store', 'proj');
    const transcript = path.join(store, '2026-12-10T00-00-00-000Z_cli-1.jsonl');
    registerPendingPiBoltSession('ui-1', '/proj', '/profiles/work', { sessionDir: dir });
    fs.appendFileSync(path.join(dir, SESSION_REPORT_FILENAME), JSON.stringify({ v: 1, event: 'session_start', id: 'cli-1', file: transcript }) + '\n');
    vi.advanceTimersByTime(2_000);
    expect(writeCliSessionId).toHaveBeenCalledWith('ui-1', 'cli-1');
    expect(mockRegisterTranscriptSync).toHaveBeenCalledWith('ui-1', 'pi-bolt', 'cli-1', '/proj', '/profiles/work', { sessionDir: store });
  });

  it('adopts nothing once the session is unregistered', () => {
    const dir = path.join(root, 'pi-bolt-sessions', 'ui-2');
    fs.mkdirSync(dir, { recursive: true });
    registerPendingPiBoltSession('ui-2', '/proj', undefined, { sessionDir: dir });
    unregisterPiBoltSession('ui-2');
    fs.appendFileSync(path.join(dir, SESSION_REPORT_FILENAME), JSON.stringify({ v: 1, id: 'cli-2', file: null }) + '\n');
    vi.advanceTimersByTime(2_000);
    expect(writeCliSessionId).not.toHaveBeenCalled();
  });
});
