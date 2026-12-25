import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { STOP_INFLIGHT_TRUST_MS } from '../shared/constants';

/**
 * Pi, Pi-Bolt and OMP run their children through the `pi-subagents` extension,
 * which keeps its async-run bookkeeping OUTSIDE the transcript, under
 * `<tmp>/pi-subagents-<scope>/async-subagent-runs/` (override:
 * `PI_SUBAGENTS_TEMP_ROOT`). While a run is queued or running it leaves a marker
 * in `.active-runs/<runId>`, and `<runId>/status.json` carries the PARENT
 * session's transcript path as `sessionId`, plus `state` and `lastUpdate`.
 *
 * The parent transcript records `stopReason: "stop"` the moment the model hands
 * off to a background run, so a transcript-only poll says `completed` — the ✓ —
 * while children are still running. This answers "is anything still in flight
 * for this transcript?" so the poll can hold `working` instead.
 *
 * Cost: called only when the transcript yields `completed`, and the poller
 * already gates reads on the transcript's (mtime,size) tuple, so an idle session
 * costs nothing and no cache is needed. Scope segments are derived (never a scan
 * of the whole temp dir), so a child spawned by a different user is simply not
 * seen — the status then stays exactly what the transcript says.
 *
 * Trust depends on the recorded `pid`: a run whose pid is alive is trusted up
 * to its own ceiling (its `deadlineAt` plus RUN_DEADLINE_GRACE_MS for a
 * single-mode run, else RUN_ALIVE_PID_TRUST_MS for a workflow run) because
 * pi-subagents writes `lastUpdate` only at lifecycle transitions (no
 * heartbeat), so a long lane ages out of any short freshness window while it
 * is still running. A run with no pid or a dead pid falls back to the 10-minute
 * STOP_INFLIGHT_TRUST_MS window (the same 10-min window the renderer's Stop
 * backstop uses): a killed child must not wedge the tab in `working`.
 */

/** Ceiling for an alive-pid run WITH a deadline: its own deadline plus this grace. */
export const RUN_DEADLINE_GRACE_MS = 60_000;
/**
 * Ceiling for an alive-pid run WITHOUT a deadline (workflow runs): mirrors
 * pi-subagents' own staleAlivePidMs (24 h). Without this an in-flight run is
 * dropped once `lastUpdate` ages out (and `lastUpdate` is written only at
 * lifecycle transitions, never as a heartbeat).
 */
export const RUN_ALIVE_PID_TRUST_MS = 24 * 60 * 60 * 1000;

const ACTIVE_INDEX_DIR = '.active-runs';
/** Sub-directory of the index holding tool-call aliases, not run markers. */
const TOOL_CALL_INDEX_DIR = 'tool-calls';
// ponytail: markers exist only for queued/running runs (concurrency is capped at
// single digits); the bound is a guard against a stale index, not a scaling knob.
const MAX_RUNS_SCANNED = 64;

/** Mirror of the extension's temp-scope segment (uid on POSIX, username elsewhere). */
function scopeSegment(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned || 'unknown';
}

function tempRootCandidates(): string[] {
  const override = process.env.PI_SUBAGENTS_TEMP_ROOT?.trim();
  if (override) return [path.resolve(override)];
  const roots: string[] = [];
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  if (uid !== undefined) roots.push(`uid-${uid}`);
  for (const key of ['USERNAME', 'USER', 'LOGNAME']) {
    const value = process.env[key];
    if (value) { roots.push(`user-${scopeSegment(value)}`); break; }
  }
  try { roots.push(`user-${scopeSegment(os.userInfo().username)}`); } catch { /* no user info */ }
  const home = process.env.USERPROFILE ?? process.env.HOME ?? (() => { try { return os.homedir(); } catch { return ''; } })();
  if (home) roots.push(`home-${scopeSegment(home)}`);
  return [...new Set(roots)].map(seg => path.join(os.tmpdir(), `pi-subagents-${seg}`));
}

function normalizePath(value: string): string {
  const cleaned = path.normalize(value);
  return process.platform === 'win32' ? cleaned.toLowerCase() : cleaned;
}

/** Whether a recorded pid names a live process. EPERM/EACCES = exists, not probeable. */
function pidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM' || (err as NodeJS.ErrnoException)?.code === 'EACCES';
  }
}

/** Whether one `.active-runs` marker belongs to `target` and is still live. */
function isLiveRun(runsDir: string, runId: string, target: string, now: number): boolean {
  let lastUpdate = 0;
  let pid: number | undefined;
  let deadlineAt: number | undefined;
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(runsDir, runId, 'status.json'), 'utf-8')) as
      { sessionId?: unknown; state?: unknown; lastUpdate?: unknown; pid?: unknown; deadlineAt?: unknown };
    if (raw.state !== 'queued' && raw.state !== 'running') return false;
    if (normalizePath(String(raw.sessionId ?? '')) !== target) return false;
    if (typeof raw.lastUpdate === 'number' && raw.lastUpdate > 0) lastUpdate = raw.lastUpdate;
    if (typeof raw.pid === 'number' && raw.pid > 0) pid = raw.pid;
    if (typeof raw.deadlineAt === 'number' && raw.deadlineAt > 0) deadlineAt = raw.deadlineAt;
  } catch {
    // status.json missing or mid-write: the marker's own mtime is all we have.
  }
  // Effective freshness, resolved before either branch: when status.json
  // records no usable lastUpdate (missing or non-positive), the marker's own
  // mtime is the only freshness signal an alive-pid run has too - without this
  // the alive branch computed now - 0 and returned false, skipping the
  // fallback the dead-pid branch gets.
  if (!lastUpdate) {
    try { lastUpdate = fs.statSync(path.join(runsDir, ACTIVE_INDEX_DIR, runId)).mtimeMs; } catch { /* stays 0 */ }
  }
  // A live pid outranks lastUpdate age: the extension writes lastUpdate only at
  // lifecycle transitions, so an in-flight long lane ages out of the freshness
  // window while still running. Trust it up to its own ceiling instead.
  if (pid !== undefined && pidIsAlive(pid)) {
    if (deadlineAt !== undefined) return now < deadlineAt + RUN_DEADLINE_GRACE_MS;
    return lastUpdate > 0 && now - lastUpdate < RUN_ALIVE_PID_TRUST_MS;
  }
  // No pid or a dead pid: the killed-child wedge guard, the old freshness rule.
  if (!lastUpdate) return false;
  return now - lastUpdate < STOP_INFLIGHT_TRUST_MS;
}

/** True while a pi-subagents run is queued or running for this parent transcript. */
export function hasActiveSubagentRun(transcriptPath: string, now = Date.now()): boolean {
  const target = normalizePath(transcriptPath);
  for (const root of tempRootCandidates()) {
    const runsDir = path.join(root, 'async-subagent-runs');
    let markers: string[];
    try {
      markers = fs.readdirSync(path.join(runsDir, ACTIVE_INDEX_DIR));
    } catch {
      continue; // no extension state for this scope
    }
    // Newest marker mtime first: readdir order is filesystem-dependent, and a
    // live run past the slice bound must never be invisible. A stat failure
    // sorts the marker oldest rather than throwing.
    const ranked = markers
      .map(runId => {
        let mtimeMs = -Infinity;
        try { mtimeMs = fs.statSync(path.join(runsDir, ACTIVE_INDEX_DIR, runId)).mtimeMs; } catch { /* unstat-able: oldest */ }
        return { runId, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const { runId } of ranked.slice(0, MAX_RUNS_SCANNED)) {
      if (runId === TOOL_CALL_INDEX_DIR) continue;
      if (isLiveRun(runsDir, runId, target, now)) return true;
    }
  }
  return false;
}
