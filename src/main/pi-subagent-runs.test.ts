import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { hasActiveSubagentRun, RUN_ALIVE_PID_TRUST_MS, RUN_DEADLINE_GRACE_MS } from './pi-subagent-runs';

const PARENT = path.join(os.tmpdir(), 'vb-parent', 'session.jsonl');
const OTHER = path.join(os.tmpdir(), 'vb-parent', 'other.jsonl');

interface FakeRun {
  state?: string;
  sessionId?: string;
  /** Omit (or set 0) to exercise the marker-mtime freshness fallback. */
  lastUpdate?: number;
  /** Process id recorded by the run (pi-subagents writes it for live runs). */
  pid?: number;
  /** Single-mode runs carry a deadline; workflow runs do not. */
  deadlineAt?: number;
  /** Write no status.json at all — only the `.active-runs` marker. */
  markerOnly?: boolean;
  /** Age the marker file (mtime) to this ms timestamp. */
  markerMtimeMs?: number;
}

/** Build a `<root>/async-subagent-runs` tree shaped like the extension's. */
function makeRoot(runs: Record<string, FakeRun>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vb-pisub-'));
  const runsDir = path.join(root, 'async-subagent-runs');
  fs.mkdirSync(path.join(runsDir, '.active-runs'), { recursive: true });
  for (const [runId, run] of Object.entries(runs)) {
    const marker = path.join(runsDir, '.active-runs', runId);
    fs.writeFileSync(marker, '');
    if (run.markerMtimeMs !== undefined) fs.utimesSync(marker, new Date(), new Date(run.markerMtimeMs));
    if (run.markerOnly) continue;
    fs.mkdirSync(path.join(runsDir, runId), { recursive: true });
    fs.writeFileSync(path.join(runsDir, runId, 'status.json'), JSON.stringify({
      runId,
      sessionId: run.sessionId ?? PARENT,
      state: run.state ?? 'running',
      ...(run.lastUpdate === undefined ? {} : { lastUpdate: run.lastUpdate }),
      ...(run.pid === undefined ? {} : { pid: run.pid }),
      ...(run.deadlineAt === undefined ? {} : { deadlineAt: run.deadlineAt }),
    }));
  }
  return root;
}

let root: string | null = null;
let savedOverride: string | undefined;

afterEach(() => {
  if (root) fs.rmSync(root, { recursive: true, force: true });
  root = null;
  if (savedOverride === undefined) delete process.env.PI_SUBAGENTS_TEMP_ROOT;
  else process.env.PI_SUBAGENTS_TEMP_ROOT = savedOverride;
});

function check(runs: Record<string, FakeRun>, target = PARENT, now = Date.now()): boolean {
  root = makeRoot(runs);
  savedOverride = process.env.PI_SUBAGENTS_TEMP_ROOT;
  process.env.PI_SUBAGENTS_TEMP_ROOT = root;
  return hasActiveSubagentRun(target, now);
}

describe('hasActiveSubagentRun', () => {
  it('counts a running child of this transcript', () => {
    expect(check({ r1: { state: 'running' } })).toBe(true);
    expect(check({ r1: { state: 'queued' } })).toBe(true);
  });

  it('ignores terminal runs and other sessions', () => {
    expect(check({ r1: { state: 'complete' } })).toBe(false);
    expect(check({ r1: { state: 'failed' } })).toBe(false);
    expect(check({ r1: { sessionId: OTHER } })).toBe(false);
  });

  it('ages out a run whose pid died and status stopped updating (a killed child)', () => {
    const stale = Date.now() - 11 * 60 * 1000;
    // 0x7FFFFFFF is beyond any real pid on Windows and Linux: the probe throws ESRCH.
    expect(check({ r1: { pid: 0x7FFFFFFF, lastUpdate: stale } })).toBe(false);
  });

  it('trusts an alive pid past the freshness window (no deadline: workflow run)', () => {
    // pi-subagents writes lastUpdate only at lifecycle transitions, so a long
    // lane ages out of the 10-min window while its process is still alive.
    const stale = Date.now() - 11 * 60 * 1000;
    expect(check({ r1: { pid: process.pid, lastUpdate: stale } })).toBe(true);
  });

  it('drops an alive-pid run only past its own deadline plus the grace', () => {
    const now = Date.now();
    // Deadline an hour ago: past deadline + RUN_DEADLINE_GRACE_MS even with a live pid.
    expect(check({ r1: { pid: process.pid, deadlineAt: now - RUN_DEADLINE_GRACE_MS - 60 * 60 * 1000 } }, PARENT, now)).toBe(false);
    // Deadline still ahead: the run counts.
    expect(check({ r1: { pid: process.pid, deadlineAt: now + 60 * 60 * 1000 } }, PARENT, now)).toBe(true);
  });

  it('drops an alive-pid workflow run just past the 24h trust ceiling', () => {
    const now = Date.now();
    expect(check({ r1: { pid: process.pid, lastUpdate: now - (RUN_ALIVE_PID_TRUST_MS + 1000) } }, PARENT, now)).toBe(false);
  });

  it('trusts an alive pid with no recorded lastUpdate (marker mtime decides)', () => {
    // No lastUpdate in status.json: the marker's fresh mtime is the fallback,
    // not a hard false - the alive branch must not compute now - 0.
    expect(check({ r1: { pid: process.pid, lastUpdate: 0 } })).toBe(true);
  });

  it('drops an alive-pid run with no lastUpdate once the marker ages past the ceiling', () => {
    expect(check({
      r1: { pid: process.pid, lastUpdate: 0, markerMtimeMs: Date.now() - (RUN_ALIVE_PID_TRUST_MS + 60 * 60 * 1000) },
    })).toBe(false);
  });

  it('ranks markers by mtime so a live run past the scan bound is never invisible', () => {
    const stale = Date.now() - 60 * 60 * 1000;
    const runs: Record<string, FakeRun> = {};
    for (let i = 0; i < 64; i++) {
      runs[`aaa${String(i).padStart(2, '0')}`] = { state: 'complete', markerMtimeMs: stale };
    }
    // The guarantee is the mtime sort: real utimesSync mtimes make zzz-live
    // the newest, so it is scanned first - deterministic under the fixed code.
    // The zzz name is a regression demonstration only on name-ordered
    // filesystems (typical NTFS); on hash-ordered ones (ext4) the sort is the
    // only thing that saves it.
    runs['zzz-live'] = { state: 'running', markerMtimeMs: Date.now() };
    expect(check(runs)).toBe(true);
  });

  it('keeps the old freshness rule when the pid is dead or absent', () => {
    const stale = Date.now() - 11 * 60 * 1000;
    expect(check({ r1: { pid: 0x7FFFFFFF, lastUpdate: Date.now() } })).toBe(true); // fresh: still trusted
    expect(check({ r1: { lastUpdate: stale } })).toBe(false); // no pid, stale: aged out
    expect(check({ r1: { lastUpdate: stale } }, PARENT, stale + 60_000)).toBe(true); // no pid, fresh at poll time
  });

  it('falls back to the marker mtime when status.json is missing', () => {
    expect(check({ r1: { markerOnly: true } })).toBe(true);
    expect(check({ r1: { markerOnly: true, markerMtimeMs: Date.now() - 11 * 60 * 1000 } })).toBe(false);
  });

  it('skips the tool-call alias directory', () => {
    expect(check({ 'tool-calls': { state: 'running' }, r2: { state: 'complete' } })).toBe(false);
  });

  it('is false when the extension has written no state at all', () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'vb-pisub-'));
    savedOverride = process.env.PI_SUBAGENTS_TEMP_ROOT;
    process.env.PI_SUBAGENTS_TEMP_ROOT = root;
    expect(hasActiveSubagentRun(PARENT)).toBe(false);
    expect(hasActiveSubagentRun('')).toBe(false);
  });
});

// The provider poll is where this matters: a finished parent turn + a running
// child must not surface as the completed tick.
describe('readTranscriptStatusSync holds completed for in-flight children', () => {
  it('reports working while a child runs and completes the moment it ends', async () => {
    const { readTranscriptStatusSync, _resetStatusTailCacheForTesting } = await import(
      './providers/pi-compatible-transcripts');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vb-tail-'));
    try {
      const file = path.join(dir, 't.jsonl');
      fs.writeFileSync(file, `${[
        JSON.stringify({ type: 'session', version: 3, id: 's1', cwd: dir }),
        JSON.stringify({ type: 'message', message: { role: 'user', content: 'go' } }),
        JSON.stringify({ type: 'message', message: { role: 'assistant', stopReason: 'stop' } }),
      ].join('\n')}\n`);
      _resetStatusTailCacheForTesting();

      root = makeRoot({ r1: { state: 'running', sessionId: file } });
      savedOverride = process.env.PI_SUBAGENTS_TEMP_ROOT;
      process.env.PI_SUBAGENTS_TEMP_ROOT = root;

      expect(readTranscriptStatusSync(file)).toBe('working');
      // The child finishes: the marker goes away, the transcript is untouched —
      // the cached transcript status must surface as completed immediately.
      fs.rmSync(path.join(root, 'async-subagent-runs', '.active-runs', 'r1'));
      expect(readTranscriptStatusSync(file)).toBe('completed');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
