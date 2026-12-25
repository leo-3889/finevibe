/**
 * Row 18: the STATUS_DIR lane is push-first.
 *
 * The mirror of `hook-status.test.ts`: that file mocks `fs` and proves the
 * status MAPPING; this one runs the REAL filesystem in a temp dir (fake timers
 * and a fake chokidar, so "the watch delivered this" is provable without
 * waiting on inotify) and proves the LANE:
 *
 *   - a write is forwarded inside the coalescing window, i.e. WITHOUT advancing
 *     to the next safety-net tick — only the push path can have delivered it;
 *   - the safety-net sweep still catches a write the watcher never reported;
 *   - quit tears the lane down: nothing flushes afterwards.
 */
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import * as path from 'path';
import { isWin } from './platform';

// Real temp root the suite writes into; os.tmpdir() is repointed BEFORE
// hook-status evaluates, so its module-level STATUS_DIR lands inside it.
const TMP_ROOT = vi.hoisted(() => {
  const nodeFs = require('fs') as typeof import('fs');
  const base = process.env.TMPDIR || process.env.TEMP || '/tmp';
  return nodeFs.mkdtempSync(`${base}/fv-push-${process.pid}-`);
});

vi.mock('os', () => ({ tmpdir: () => TMP_ROOT, homedir: () => '/home/test' }));
vi.mock('electron', () => ({ BrowserWindow: {} }));

const chokidarFake = vi.hoisted(() => {
  const state = {
    addCalls: [] as string[],
    closeCalls: 0,
    all: null as null | ((event: string, changedPath: string) => void),
    error: null as null | ((err: unknown) => void),
  };
  class FakeFSWatcher {
    on(event: string, handler: (...args: never[]) => void): this {
      if (event === 'all') state.all = handler as (event: string, p: string) => void;
      if (event === 'error') state.error = handler as (err: unknown) => void;
      return this;
    }
    add(dir: string): this { state.addCalls.push(dir); return this; }
    close(): Promise<void> { state.closeCalls++; return Promise.resolve(); }
  }
  return { state, FakeFSWatcher };
});
vi.mock('chokidar', () => ({ FSWatcher: chokidarFake.FakeFSWatcher }));

import * as fs from 'fs';
import {
  PUSH_DEBOUNCE_MS,
  SAFETY_NET_POLL_MS,
  WATCHER_DOWN_POLL_MS,
  STATUS_DIR,
  startWatching,
  registerSession,
  cleanupAll,
} from './hook-status';

const chokidarState = chokidarFake.state;
const statusFile = (name: string): string => path.join(STATUS_DIR, name);
const sid = 'push-sess-1';

const sent: Array<[string, unknown[]]> = [];
const win = {
  isDestroyed: () => false,
  webContents: { send: (channel: string, ...args: unknown[]) => { sent.push([channel, args]); } },
} as never;

function write(name: string, content: string): void {
  fs.writeFileSync(statusFile(name), content);
}

/** Emit one watch event the way chokidar does: a full path. */
function emit(name: string): void {
  chokidarState.all?.('change', statusFile(name));
}

/** Run the coalescing window to its end — and nothing else. */
function flushPushWindow(): void {
  vi.advanceTimersByTime(PUSH_DEBOUNCE_MS);
}

/**
 * One REAL event-loop turn. The hoisted block runs at module load — before any
 * `vi.useFakeTimers()` — so it captures the un-patched `setImmediate` (the file
 * never fakes it, but binding it directly is cheaper than trusting that).
 *
 * Fake timers cannot yield to the libuv poll phase, and that is exactly where
 * the sweep's `fs.promises` completions land; this is the only drive that can
 * observe them.
 */
const realTurn = vi.hoisted(() => {
  const immediate = globalThis.setImmediate;
  return (): Promise<void> => new Promise<void>((resolve) => { immediate(resolve); });
});

/**
 * Ceiling on the real-I/O wait, in REAL milliseconds (`process.hrtime`, not the
 * faked `Date`). Bound by elapsed time, never by turn count: a turn is not a
 * fixed cost — `setTimeout(…, 1)` measured ~10 ms/turn here (Windows clock
 * granularity), which turned a "1.5 s" budget into a 15 s hang. A `setImmediate`
 * turn is sub-millisecond, so the loop costs what the fs takes, not the OS timer
 * quantum.
 */
const REAL_IO_BUDGET_MS = 2000;

/** Fire the safety-net sweep's tick. Async because that tick starts real fs
 * work — asserting on its result needs `settle()` as well. */
async function runSweep(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
}

/**
 * Wait for the fs work the tick started.
 *
 * A sweep is `await fs.promises.readdir` → batched `await fs.promises.stat`, and
 * those completions are real I/O events, not microtasks. The drive this replaces
 * — one `advanceTimersByTimeAsync(ms)` then 25 pumps of 0 ms — handed the event
 * loop only a few hundred ms of real time, so on a loaded machine the readdir
 * was still in flight when the assertion ran: "expected [] to deeply equal
 * [Array(1)]" at the pre-fix :231 and :260 (PA-09), red single-shot, green on
 * re-run. That is a test-side observation race, not a production race: the sweep
 * is correct, only its drive was racing. Machine load now changes how long the fs
 * takes, never the outcome.
 *
 * No extra fake time is advanced while waiting, so "the push window delivered
 * nothing" stays exactly as provable as before: `flushPushWindow` still needs no
 * pump at all, and that asymmetry is what the push tests are built on.
 */
async function settle(delivered: () => boolean): Promise<void> {
  const deadline = process.hrtime.bigint() + BigInt(REAL_IO_BUDGET_MS) * 1_000_000n;
  while (!delivered() && process.hrtime.bigint() < deadline) await realTurn();
}

function sendsFor(channel: string): unknown[][] {
  return sent.filter(([c]) => c === channel).map(([, args]) => args);
}

beforeEach(() => {
  // Timers are fake (the coalescing window and the sweeps must be
  // deterministic); the microtask/nextTick queues are deliberately NOT faked,
  // because the safety-net sweep reads the real filesystem through
  // `fs.promises` and those callbacks have to reach the event loop.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  sent.length = 0;
  chokidarState.addCalls = [];
  chokidarState.closeCalls = 0;
  chokidarState.all = null;
  chokidarState.error = null;
  cleanupAll();
  fs.mkdirSync(STATUS_DIR, { recursive: true, mode: 0o700 });
});

afterEach(() => {
  cleanupAll();
  vi.useRealTimers();
});

afterAll(() => {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

describe('hook-status push lane (row 18)', () => {
  it('pins the documented cadences: 150 ms window, 30 s safety net, 2 s watcher-down', () => {
    // HOOKS.md "Delivery timing (contract)" states these numbers; the
    // arithmetic (push window << safety net << the renderer's 10 min
    // STOP_FALLBACK_MS backstop) only holds at these values.
    expect(PUSH_DEBOUNCE_MS).toBe(150);
    expect(SAFETY_NET_POLL_MS).toBe(30_000);
    expect(WATCHER_DOWN_POLL_MS).toBe(2_000);
  });

  it('watches STATUS_DIR through chokidar', () => {
    startWatching(win);
    registerSession(sid);

    expect(chokidarState.addCalls).toContain(STATUS_DIR);
  });

  it('forwards a write inside the coalescing window — no safety-net tick elapsed', () => {
    startWatching(win);
    registerSession(sid);

    write(`${sid}.status`, 'PostToolUse:working');
    emit(`${sid}.status`);
    flushPushWindow();

    // The whole test advanced PUSH_DEBOUNCE_MS; the sweep first runs at 30 s,
    // so this delivery can only have come from the push lane.
    expect(sendsFor('session:hookStatus')).toEqual([[sid, 'working', 'PostToolUse']]);
  });

  it('coalesces a burst on one file into a single delivery of the final content', () => {
    startWatching(win);
    registerSession(sid);

    write(`${sid}.status`, 'PostToolUse:working');
    emit(`${sid}.status`);
    vi.advanceTimersByTime(40); // same window: the tmp+mv / truncate+write pair
    write(`${sid}.status`, 'Stop:completed');
    emit(`${sid}.status`);
    flushPushWindow();

    expect(sendsFor('session:hookStatus')).toEqual([[sid, 'completed', 'Stop']]);
  });

  it('ignores the atomic-write temp name (.status.tmp) entirely', () => {
    startWatching(win);
    registerSession(sid);

    write(`${sid}.status.tmp`, 'Stop:completed');
    emit(`${sid}.status.tmp`);
    flushPushWindow();

    expect(sent).toEqual([]);
  });

  it('keeps the .subagents suppression on the push lane (real bytes, never forwarded)', () => {
    startWatching(win);
    registerSession(sid);

    write(`${sid}.subagents`, JSON.stringify({ n: 2, t: Date.now() }));
    emit(`${sid}.subagents`);
    flushPushWindow();

    expect(sent).toEqual([]);
  });

  it('delivers a .toolfailure once and unlinks it for real', () => {
    startWatching(win);
    registerSession(sid);

    const name = `${sid}-abc123.toolfailure`;
    write(name, JSON.stringify({ tool_name: 'Bash', tool_input: {}, error: 'exit 127' }));
    emit(name);
    flushPushWindow();

    expect(sendsFor('session:toolFailure')).toEqual([[sid, { tool_name: 'Bash', tool_input: {}, error: 'exit 127' }]]);
    expect(fs.existsSync(statusFile(name))).toBe(false);
  });

  it('reads an append-only .events burst in one pass with no lost records', () => {
    startWatching(win);
    registerSession(sid);

    const name = `${sid}.events`;
    write(name, `${JSON.stringify({ type: 'pre_tool_use', tool: 'Bash' })}\n`);
    emit(name);
    vi.advanceTimersByTime(30);
    fs.appendFileSync(statusFile(name), `${JSON.stringify({ type: 'post_tool_use', tool: 'Bash' })}\n`);
    emit(name);
    flushPushWindow();

    const events = sendsFor('session:inspectorEvents').flatMap(([, list]) => list as unknown[]);
    expect(events.map((e) => (e as { type: string }).type)).toEqual(['pre_tool_use', 'post_tool_use']);
  });

  it('safety net: a write the watcher never reported is delivered on the sweep', async () => {
    startWatching(win);
    registerSession(sid);

    // Synthetic dropped event: the bytes land, no watch event is emitted.
    write(`${sid}.status`, 'Stop:completed');
    flushPushWindow();
    expect(sent).toEqual([]);

    await runSweep(SAFETY_NET_POLL_MS);
    await settle(() => sent.length > 0);
    expect(sendsFor('session:hookStatus')).toEqual([[sid, 'completed', 'Stop']]);
  });

  it('safety net: a write during a push delivery is not taken for the delivered one', async () => {
    // The next write lands while the first one is delivered; its watch event is lost.
    const writingWin = {
      isDestroyed: () => false,
      webContents: {
        send: (channel: string, ...args: unknown[]) => {
          sent.push([channel, args]);
          if (args[1] === 'working') write(`${sid}.status`, 'Stop:completed');
        },
      },
    } as never;
    startWatching(writingWin);
    registerSession(sid);
    write(`${sid}.status`, 'PostToolUse:working');
    fs.utimesSync(statusFile(`${sid}.status`), 1000, 1000);
    emit(`${sid}.status`);
    flushPushWindow();
    for (let i = 0; i < 20; i++) await realTurn();

    await runSweep(SAFETY_NET_POLL_MS);
    await settle(() => sent.length > 1);
    expect(sendsFor('session:hookStatus').map((s) => s[1])).toEqual(['working', 'completed']);
  });

  it('teardown on quit: watcher closed, queued push dropped, nothing fires later', async () => {
    startWatching(win);
    registerSession(sid);

    write(`${sid}.status`, 'PostToolUse:working');
    emit(`${sid}.status`); // queued, window not elapsed
    cleanupAll();

    expect(chokidarState.closeCalls).toBeGreaterThan(0);

    // No settle() here: cleanupAll() cleared the interval and the push lane, so
    // no sweep can start at all — this assertion has no real fs work to wait for.
    await runSweep(SAFETY_NET_POLL_MS * 2);
    expect(sent).toEqual([]);
  });

  it('a dead watcher falls back to the fast sweep and re-arms (PA-09)', async () => {
    startWatching(win);
    registerSession(sid);

    chokidarState.error?.(new Error('EMFILE: too many open files'));
    write(`${sid}.status`, 'Stop:completed');

    // No push lane: the 150 ms window delivers nothing…
    flushPushWindow();
    expect(sent).toEqual([]);
    // …the 2 s sweep does, and the watch is re-armed five seconds later.
    await runSweep(WATCHER_DOWN_POLL_MS);
    await settle(() => sent.length > 0);
    expect(sendsFor('session:hookStatus')).toEqual([[sid, 'completed', 'Stop']]);

    // The re-arm is a synchronous `new FSWatcher().on('all', …)` on a fake
    // timer, so it needs no real-I/O wait — settle() only returns early.
    await runSweep(5_000);
    await settle(() => chokidarState.all !== null);
    expect(chokidarState.all).not.toBeNull();
  });

  it('ignores writes for sessions that are not registered', () => {
    startWatching(win);

    write(`${sid}.status`, 'PostToolUse:working');
    emit(`${sid}.status`);
    flushPushWindow();

    expect(sent).toEqual([]);
  });
});

describe('getStatusDir on the repointed tmpdir', () => {
  it('keeps the uid suffix inside the suite tmp root', () => {
    const uid = !isWin && typeof process.getuid === 'function' ? process.getuid() : undefined;
    expect(STATUS_DIR).toBe(path.join(TMP_ROOT, uid === undefined ? 'finevibe' : `finevibe-${uid}`));
  });
});
