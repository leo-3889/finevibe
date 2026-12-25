import * as fs from 'fs';
import * as path from 'path';
import { app } from 'electron';
import { isWin } from './platform';
import { loadState } from './store';

/**
 * Per-launch directories for the Pi-compatible CLIs (Pi, Pi-Bolt, OMP).
 *
 * Every launch gets a directory of its own under userData, holding
 * FineVibe's per-tab files: the `.finevibe.json` sidecar (profile/cwd), the
 * session-report file the CLI's FineVibe extension appends to
 * (session-report-extension.ts - the ownership signal the watcher adopts
 * by), and the Windows `--append-system-prompt` file. The CLI's transcripts
 * go to its own default store (todos plan "pi-family default session store").
 *
 * Until 2026-12-10 the CLI was pointed here with `--session-dir`, so older
 * dirs also hold transcripts - for many, the only copy. Those stay
 * discoverable (search, history, resume) and are never pruned (P0).
 *
 * The directory is derived from the UI session id (deterministic), so it
 * survives a restart without any persisted mapping.
 *
 * Retention: dirs under a base are swept by pruneLaunchSessionDirs() —
 * at most once per base per process, deferred off the spawn path — when
 * EVERY timestamp they expose (sidecar `createdAt`, newest transcript,
 * dir mtime) is older than LAUNCH_SESSION_RETENTION_MS. A dir holding a
 * `*.jsonl` transcript is NEVER deleted, by the window or by the quota:
 * these dirs never enter the CLI store, so the transcript is the
 * conversation's only copy (todos plan "Pi family default session store",
 * P0). Only transcript-less dirs (aborted launches, sidecar/prompt files)
 * are collected. The sweep NEVER
 * deletes a dir registered with protectLaunchSessionDir(): a resumed
 * tab's dir is pre-existing and fully expired (its transcript lives in
 * the 30-60-day window), so without that exclusion the sweep scheduled
 * by the launch which resumes the tab deletes the transcript's only
 * copy (these dirs never enter the CLI store; docs/session-lifecycle.md).
 *
 * Legacy transcripts (default agent dir, profile trees, external CLI runs)
 * stay exactly where they are — nothing is moved or deleted; discovery
 * covers both locations.
 */

export type LaunchSessionProvider = 'pi' | 'omp' | 'pi-bolt';

/** A UI session id becomes a directory name; it must not escape the base dir. */
const UI_SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/** Base directory holding every per-launch session dir for one provider. */
export function launchSessionBaseDir(providerId: LaunchSessionProvider): string {
  const dirName = providerId === 'pi' ? 'pi-sessions' : providerId === 'omp' ? 'omp-sessions' : 'pi-bolt-sessions';
  return path.join(app.getPath('userData'), dirName);
}

/**
 * The exclusive per-launch session dir for one UI session. Unsafe id
 * characters are sanitized (never thrown — a weird id must not break a
 * spawn); the result is always inside the provider's base dir.
 *
 * S1-10: a bare sanitizer collapse is not injective — 'a:b' and 'a/b'
 * both map to 'a_b', and two concurrent sessions with colliding spellings
 * would share one "exclusive" dir (interleaved transcripts, crossed watcher
 * attribution, prune treating them as one). A rewritten id carries an
 * FNV-1a hash of the raw id; app-generated uuid ids match the regex and
 * keep their historical spelling.
 */
function fnv1aHex(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** The ONE id sanitizer: both launch planes must map an id 1:1, so they share it. */
function sanitizeUiSessionId(uiSessionId: string): string {
  return UI_SESSION_ID_RE.test(uiSessionId)
    ? uiSessionId
    : `${uiSessionId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 119)}-${fnv1aHex(uiSessionId)}`;
}

export function launchSessionDir(providerId: LaunchSessionProvider, uiSessionId: string): string {
  return path.join(launchSessionBaseDir(providerId), sanitizeUiSessionId(uiSessionId));
}

/**
 * The argv value for a Pi-compatible `--append-system-prompt`.
 *
 * Pi, Pi-Bolt and OMP accept a FILE PATH there ("append text or file
 * contents"), which is how a prompt carrying a double quote reaches the CLI
 * on Windows: an npm-installed CLI is a `.cmd` shim, so the spawn goes
 * through `cmd.exe`, and cmd has no escape for a literal `"` (pty-manager's
 * `quoteArgForCmdExe` rejects such argv rather than producing an injectable
 * command line), nor for a line break, which ends the command there. The
 * prompt is therefore written into the launch's own session dir — pruned with it — and referenced by path (Windows file names
 * can never contain a quote). POSIX launches and one-line quote-free prompts
 * stay inline.
 *
 * Inline values additionally carry the audit-108 path-spelling guard.
 */
export function systemPromptArg(prompt: string, sessionDir: string): string {
  // Row 129 review: on Windows the guard's leading newline is the byte the
  // `cmd.exe /c` fallback truncates at (cmd ends its command at the first
  // newline — provider-contracts.md), so a path-spelling prompt routes into
  // the session-dir file branch there exactly like a quoted prompt: the value
  // handed to the CLI is a file this launch just wrote, contents appended
  // verbatim, never re-resolved.
  if (isWin && (/["\r\n]/.test(prompt) || isPathSpellingFile(prompt))) {
    const file = path.join(sessionDir, 'system-prompt.md');
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(file, prompt, 'utf8');
    return file;
  }
  return guardPathSpelling(prompt);
}

/**
 * Audit 108 — silent prompt substitution. Pi, Pi-Bolt and OMP document
 * `--append-system-prompt` as "append text OR FILE CONTENTS": a single-line
 * value naming an existing file is REPLACED by that file's contents before it
 * reaches the model. A charter that happens to spell a path on the controller
 * (a persona pasted out of a repo, `docs/personas/cmo.md`) is therefore
 * silently swapped for that file — no warning anywhere. Verified live on
 * omp/18.15.0 and pi-bolt/1.4.0: with the file `/tmp/omp spike/quote"test.md`
 * holding the directive "reply with exactly ZISKAPPEND9", passing that path
 * plus `-p "say ok"` printed `ZISKAPPEND9`, the same value prefixed with a
 * newline printed `ok`, and `strace` shows the `openat` in the first run only
 * — the CLIs take any value containing a newline as literal text (omp's
 * resolver: `if (value.includes("\n")) return value`).
 *
 * The guard: a one-line prompt that IS an existing file gets a leading
 * newline, which flips every one of the three CLIs into text mode. Every
 * other prompt is returned byte-identical — in particular the Windows file
 * branch above needs no guard (file CONTENTS are appended verbatim, never
 * re-resolved). Cost is one `statSync` per single-line prompt per launch.
 *
 * Ceiling (ponytail): the stat runs against this process's cwd, so a
 * RELATIVE-path charter is matched against the app's cwd, not the launch cwd
 * the CLI resolves it from; absolute spellings — the ones that reach outside
 * the project — are covered, and a missed relative match restores exactly the
 * pre-fix behavior.
 */
function isPathSpellingFile(prompt: string): boolean {
  const trimmed = prompt.trim();
  if (trimmed.includes('\n')) return false;
  try {
    return fs.statSync(trimmed).isFile();
  } catch {
    // Not a readable path (ENOENT/ENOTDIR/ENAMETOOLONG…): the CLIs read it as
    // text themselves, so the prompt is already safe verbatim.
    return false;
  }
}

function guardPathSpelling(prompt: string): string {
  return isPathSpellingFile(prompt) ? `\n${prompt}` : prompt;
}

/**
 * Retention window for per-launch dirs. A launch's transcripts are the only
 * thing inside, and global search surfaces them by mtime, so a dir with no
 * activity for 30 days is dead weight: unbounded growth on disk plus ~2 sync
 * syscalls per dir on EVERY global session search (docs/performance.md).
 */
export const LAUNCH_SESSION_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** Upper bound on dirs examined per prune pass. scout-2: a candidate costs
 * ~5-6 sync syscalls (lstat + sidecar read + transcript readdir + per-jsonl
 * lstat), so the cap is sized for a bounded sweep, not the whole tree —
 * expired dirs beyond it converge over consecutive launches (documented
 * below). */
const PRUNE_SCAN_LIMIT = 200;

let pruneScanLimit = PRUNE_SCAN_LIMIT;

/** @internal Test-only: lower the per-pass scan bound; null restores the default. */
export function _setPruneScanLimitForTesting(limit: number | null): void {
  pruneScanLimit = limit ?? PRUNE_SCAN_LIMIT;
}

/** Bases already swept this process — pruning runs at most once per base. */
const prunedBases = new Set<string>();

/**
 * P1-16: per-launch dirs the sweep must never delete. Every Pi/OMP launch
 * registers its target dir here via ensureLaunchSessionDir BEFORE the sweep
 * it schedules can run; for a resume the target is the session's
 * pre-existing dir, whose transcript is the only copy. Protection lives for
 * the process — the sweep runs at most once per base per process, so one
 * registration per launch is enough.
 */
const protectedLaunchDirs = new Set<string>();

/** Sweep-identity key: absolute, case-folded on Windows (case-insensitive FS). */
function launchDirKey(dir: string): string {
  const resolved = path.resolve(dir);
  return isWin ? resolved.toLowerCase() : resolved;
}

/** Exclude a per-launch dir from the retention sweep for this process. */
export function protectLaunchSessionDir(dir: string): void {
  protectedLaunchDirs.add(launchDirKey(dir));
}

/** Create the per-launch dir (and its base) so the CLI never races us. */
export function ensureLaunchSessionDir(sessionDir: string): void {
  // Called on every Pi/OMP start/resume, strictly before the CLI is spawned,
  // so the first call is the earliest hook that is guaranteed to run in a
  // process that launches these CLIs.
  // P1-16: protect the target BEFORE the sweep is scheduled. On a resume
  // this dir is pre-existing and past the retention window; the sweep this
  // call defers to the next macrotask used to delete it — and with it the
  // resumed session's only transcript copy.
  protectLaunchSessionDir(sessionDir);
  pruneLaunchSessionDirsOnce(path.dirname(sessionDir));
  try {
    fs.mkdirSync(sessionDir, { recursive: true });
  } catch {
    // The CLI creates the dir on its first write; the watcher tolerates a
    // missing dir (empty listing) until it appears.
  }
}

function pruneLaunchSessionDirsOnce(base: string): void {
  if (prunedBases.has(base)) return;
  prunedBases.add(base);
  // scout-2 P2: the prune used to run SYNCHRONOUSLY on the spawn path — at
  // the scan bound that is thousands of sync syscalls between the user
  // pressing Enter and the CLI spawning. Retention is best-effort and the
  // spawn path is not; defer to the next macrotask, off the spawn, and
  // keep the sweep bounded (PRUNE_SCAN_LIMIT).
  setImmediate(() => {
    pruneLaunchSessionDirs(base).catch(() => {
      // Retention is best-effort; a failed sweep costs disk, never a launch.
    });
  });
}

/**
 * Delete transcript-less per-launch dirs under `base` with no activity inside
 * the retention window. A dir holding any `*.jsonl` is kept regardless of
 * age (P0). Returns the number removed.
 *
 * A dir is expired only when EVERY timestamp it exposes is older than the
 * window: the sidecar's `createdAt`, the newest `*.jsonl` mtime, and the dir's
 * own mtime (the last-activity proxy for dirs written before the sidecar
 * existed, and for dirs whose CLI never produced a transcript). Unknown ages
 * are never treated as expired.
 *
 * Safety: entries are lstat'ed, never stat'ed, so a symlinked dir is skipped
 * rather than followed, and every removal path is built by joining `base` with
 * one readdir name, i.e. it is strictly under `base`.
 *
 * Scan bound: at most `pruneScanLimit` dirs are examined per pass. On an
 * over-limit base the scan is ordered by dir mtime ascending (P2-57), so the
 * dirs it CAN examine are the oldest ones — the deletion candidates. By the
 * AND rule above a dir with an in-window mtime is undeletable, so the
 * unexamined mtime tail can only be young dirs; expired dirs that overflow
 * the bound are collected by the next launch's pass. Cost: one extra lstat
 * per dir (one syscall, no recursion), incurred only on over-limit bases.
 *
 * Yields to the event loop before each dir: the scan takes hundreds of ms on a
 * well-used base and runs while the window loads. One dir's checks and its
 * removal stay in a single synchronous block, so a launch that protects the dir
 * is seen either before the checks or not until the dir is gone.
 */
export async function pruneLaunchSessionDirs(base: string, now = Date.now()): Promise<number> {
  let names: string[];
  try {
    names = fs.readdirSync(base);
  } catch {
    return 0;
  }
  const cutoff = now - LAUNCH_SESSION_RETENTION_MS;
  let removed = 0;
  const scan = names.length > pruneScanLimit ? oldestDirsFirst(base, names) : names;
  for (const name of scan.slice(0, pruneScanLimit)) {
    await new Promise((resolve) => setImmediate(resolve));
    const dir = path.join(base, name);
    let dirStat: fs.Stats;
    try {
      dirStat = fs.lstatSync(dir);
    } catch {
      continue;
    }
    if (!dirStat.isDirectory()) continue;
    // P1-16: the dir of a live (or just-resumed) launch is never expired —
    // its launch, not its mtimes, owns it.
    if (protectedLaunchDirs.has(launchDirKey(dir))) continue;
    const newest = newestTranscriptMtime(dir);
    // P0: a transcript is the conversation's only copy — never expired.
    if (newest > 0) continue;
    const created = Date.parse(readLaunchSessionMeta(dir)?.createdAt ?? '');
    // created is NaN when the sidecar is missing or unparseable; the filter
    // drops it so such a dir ages on dir mtime alone. `newest` is not an age
    // here — the guard above already skipped every dir WITH a transcript.
    const ages = [created, dirStat.mtimeMs].filter(a => Number.isFinite(a) && a > 0);
    if (!ages.length || ages.some(a => a > cutoff)) continue;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      removed++;
    } catch {
      // Locked by the CLI on Windows, or vanished — retry next launch.
    }
  }
  return removed;
}

/**
 * A4: total-size quota per provider base. The 30-day window bounds dir
 * AGE; the quota bounds DISK: when a base exceeds it, expired dirs
 * (exactly the window sweep's AND predicate — young dirs always survive)
 * are evicted oldest-first by enforceLaunchSessionQuota().
 */
export const SESSIONS_QUOTA_BYTES = 2 * 1024 * 1024 * 1024;

/** A4: re-arm cadence of the startup/daily sweeps. */
const RETENTION_SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** One shared visit budget + truncated flag threaded through a scan. */
export interface ScanBudget {
  entries: number;
  truncated: boolean;
}

/** All recursive file bytes under one per-launch dir; symlinks ignored.
 *  Depth-capped at 5 levels (depth 0..4, OPEN-118): the result is a LOWER
 *  BOUND — files nested deeper than that are not counted. Transcripts live
 *  at known shallow depths and the quota sweep only needs an approximate
 *  total to rank eviction candidates; the cap keeps one pathological tree
 *  from turning the scan into an unbounded recursive walk.
 *  Asynchronous: sizing a used base takes over a second of file system calls.
 *  A5: exported — the storage report (ipc-handlers.ts `storage:scan`)
 *  reuses this walk; do not duplicate it there. It passes a `budget`, which
 *  bounds the walk by entries visited instead of by depth. */
export async function dirSizeBytes(dir: string, depth = 0, budget?: ScanBudget): Promise<number> {
  if (depth > 4 && !budget) return 0;
  let names: string[];
  try {
    names = await fs.promises.readdir(dir);
  } catch {
    return 0;
  }
  let bytes = 0;
  // One entry at a time on purpose: this is background work, and a fan-out
  // would fill the thread pool the rest of the app does its file I/O on.
  for (const name of names) {
    if (budget && budget.entries-- <= 0) {
      budget.truncated = true;
      break;
    }
    const file = path.join(dir, name);
    try {
      const st = await fs.promises.lstat(file);
      if (st.isFile()) bytes += st.size;
      else if (st.isDirectory()) bytes += await dirSizeBytes(file, depth + 1, budget);
    } catch {
      // Vanished between readdir and stat.
    }
  }
  return bytes;
}

/**
 * A4: bound `base` to `quotaBytes` after the window sweep. Only dirs the
 * window sweep's AND predicate calls expired are eviction candidates,
 * ordered by the oldest age each exposes (sidecar `createdAt`, fallback
 * the newest transcript mtime, fallback the dir mtime); young dirs
 * survive an over-quota base. The eviction scan is bounded by the same
 * `pruneScanLimit` as the window sweep — an in-window dir mtime already
 * makes a dir undeletable, so the unexamined tail cannot hold candidates
 * (P2-57's argument, reused verbatim); over-quota bases past the scan
 * bound converge over consecutive daily passes. The full-base size walk
 * runs only from the startup/daily arms (setImmediate, off any user
 * path). Returns the number of dirs removed.
 */
export async function enforceLaunchSessionQuota(
  base: string,
  quotaBytes = SESSIONS_QUOTA_BYTES,
  now = Date.now(),
): Promise<number> {
  let names: string[];
  try {
    names = fs.readdirSync(base);
  } catch {
    return 0;
  }
  let total = 0;
  const sizes = new Map<string, number>();
  for (const name of names) {
    const dir = path.join(base, name);
    try {
      if (!(await fs.promises.lstat(dir)).isDirectory()) continue;
    } catch {
      continue;
    }
    const size = await dirSizeBytes(dir);
    sizes.set(dir, size);
    total += size;
  }
  if (total <= quotaBytes) return 0;
  // Over quota (rare). Synchronous from here to the last removal: a launch must
  // not be able to protect or fill a dir between its checks and its eviction.
  const dirs = [...sizes.keys()];
  // Same bounded-scan rule as pruneLaunchSessionDirs: on an over-limit
  // base, order by dir mtime (one lstat per name) and examine at most
  // pruneScanLimit dirs.
  const scan = dirs.length > pruneScanLimit
    ? oldestDirsFirst(base, names).slice(0, pruneScanLimit).map((name) => path.join(base, name))
    : dirs;
  const cutoff = now - LAUNCH_SESSION_RETENTION_MS;
  const candidates: Array<{ dir: string; age: number; size: number }> = [];
  for (const dir of scan) {
    // P1-16: a live launch's dir is never an eviction candidate either.
    if (protectedLaunchDirs.has(launchDirKey(dir))) continue;
    let dirStat: fs.Stats;
    try {
      dirStat = fs.lstatSync(dir);
    } catch {
      continue;
    }
    if (!dirStat.isDirectory()) continue;
    const newest = newestTranscriptMtime(dir);
    // P0: the quota never evicts a transcript either — over-quota bases
    // keep their conversations and only shed transcript-less dirs.
    if (newest > 0) continue;
    const created = Date.parse(readLaunchSessionMeta(dir)?.createdAt ?? '');
    const ages = [created, dirStat.mtimeMs].filter((a) => Number.isFinite(a) && a > 0);
    // Deletion requires EVERY timestamp past the window — the exact
    // window-sweep predicate, quota included.
    if (!ages.length || ages.some((a) => a > cutoff)) continue;
    const age = Number.isFinite(created) ? created : dirStat.mtimeMs;
    candidates.push({ dir, age, size: sizes.get(dir) ?? 0 });
  }
  candidates.sort((a, b) => a.age - b.age);
  let removed = 0;
  for (const candidate of candidates) {
    if (total <= quotaBytes) break;
    try {
      fs.rmSync(candidate.dir, { recursive: true, force: true });
      total -= candidate.size;
      removed++;
    } catch {
      // Locked by the CLI on Windows, or vanished — retry next pass.
    }
  }
  return removed;
}

/**
 * A4: startup + daily retention sweeps for BOTH provider bases, mirroring
 * the per-launch arm (deferred to a `setImmediate`, off the boot path)
 * and re-arming every RETENTION_SWEEP_INTERVAL_MS. Each pass runs the
 * window sweep, then the quota. `onDaily` (main.ts passes
 * sweepEnumerationCaches) runs on every 24 h tick. Returns a stop handle;
 * the interval is unref'd, so the sweep never keeps the process alive.
 * The per-launch arm in ensureLaunchSessionDir() stays: it covers the
 * first launch long after boot on a base the boot sweep found missing.
 */
export function startSessionRetentionSweeps(onDaily?: () => void): () => void {
  const sweepAll = async () => {
    for (const providerId of ['pi', 'omp', 'pi-bolt'] as const) {
      const base = launchSessionBaseDir(providerId);
      try {
        await pruneLaunchSessionDirs(base);
        await enforceLaunchSessionQuota(base);
      } catch {
        // Retention is best-effort; a failed sweep costs disk, never the app.
      }
    }
  };
  setImmediate(() => void sweepAll());
  const timer = setInterval(() => {
    void sweepAll();
    try {
      onDaily?.();
    } catch {
      // Same best-effort contract for the co-scheduled cache sweep.
    }
  }, RETENTION_SWEEP_INTERVAL_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}

/**
 * readdir names whose dirs exist, ordered by mtime ascending (oldest first);
 * non-dirs and entries that vanish between readdir and lstat go last, so
 * they never displace an examination slot — the loop's lstat rules skip them
 * unchanged. One lstat per name — see the scan-bound note above.
 */
function oldestDirsFirst(base: string, names: string[]): string[] {
  const dated: Array<[name: string, mtimeMs: number]> = [];
  const rest: string[] = [];
  for (const name of names) {
    try {
      const st = fs.lstatSync(path.join(base, name));
      if (st.isDirectory()) dated.push([name, st.mtimeMs]);
      else rest.push(name);
    } catch {
      rest.push(name);
    }
  }
  dated.sort((a, b) => a[1] - b[1]);
  return dated.map(([name]) => name).concat(rest);
}

/** Newest `*.jsonl` mtime in a dir; 0 when there are none. Symlinks ignored. */
function newestTranscriptMtime(dir: string): number {
  let newest = 0;
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  for (const name of names) {
    if (!name.endsWith('.jsonl')) continue;
    try {
      const st = fs.lstatSync(path.join(dir, name));
      if (st.isFile() && st.mtimeMs > newest) newest = st.mtimeMs;
    } catch {
      // Vanished between readdir and stat.
    }
  }
  return newest;
}

/** Async twin of newestTranscriptMtime() for the per-search listing (PA-19). */
async function newestTranscriptMtimeAsync(dir: string): Promise<number> {
  let newest = 0;
  let names: string[];
  try {
    names = await fs.promises.readdir(dir);
  } catch {
    return 0;
  }
  for (const name of names) {
    if (!name.endsWith('.jsonl')) continue;
    try {
      const st = await fs.promises.lstat(path.join(dir, name));
      if (st.isFile() && st.mtimeMs > newest) newest = st.mtimeMs;
    } catch {
      // Vanished between readdir and stat.
    }
  }
  return newest;
}

export interface LaunchSessionMeta {
  providerId: LaunchSessionProvider;
  /** Project cwd the launch ran in. */
  cwd: string;
  /** Pinned profile config dir; undefined = the provider's default agent dir. */
  configDir?: string;
  createdAt: string;
}

const META_FILENAME = '.finevibe.json';

/** Record the launch's identity next to its transcripts (best-effort). */
export function writeLaunchSessionMeta(sessionDir: string, meta: LaunchSessionMeta): void {
  try {
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(path.join(sessionDir, META_FILENAME), JSON.stringify(meta));
  } catch {
    // Without the sidecar, global search shows these transcripts under the
    // default profile — degraded, not broken.
  }
}

/** Read a per-launch dir's sidecar; null when absent or malformed. */
export function readLaunchSessionMeta(sessionDir: string): LaunchSessionMeta | null {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(sessionDir, META_FILENAME), 'utf-8'));
    return normalizeMeta(raw);
  } catch {
    return null;
  }
}

function normalizeMeta(raw: unknown): LaunchSessionMeta | null {
  if (typeof (raw as LaunchSessionMeta)?.cwd !== 'string' || !(raw as LaunchSessionMeta).cwd) return null;
  const r = raw as Record<string, unknown>;
  return {
    providerId: r.providerId === 'omp' ? 'omp' : r.providerId === 'pi-bolt' ? 'pi-bolt' : 'pi',
    cwd: r.cwd as string,
    configDir: typeof r.configDir === 'string' && r.configDir ? r.configDir : undefined,
    createdAt: typeof r.createdAt === 'string' ? r.createdAt : new Date(0).toISOString(),
  };
}

// PA-19: the sidecar is written once at launch, but pi/OMP discovery used to
// readFileSync it per retained dir per search. Memoize per dir keyed by the
// dir's mtime: the listing already lstats every dir for the retention window,
// so a re-read costs one tuple compare. Any write into the dir (sidecar,
// transcript) bumps its mtime and conservatively invalidates the entry.
const metaCache = new Map<string, { dirMtimeMs: number; meta: LaunchSessionMeta | null }>();
const META_CACHE_MAX = 4000;

/**
 * Async, memoized sidecar read for global search. `dirMtimeMs` — the lstat
 * mtime the caller already paid for — is the cache key; stat is the fallback.
 */
export async function readLaunchSessionMetaCached(sessionDir: string, dirMtimeMs?: number): Promise<LaunchSessionMeta | null> {
  let mtimeMs = dirMtimeMs;
  if (mtimeMs === undefined) {
    try {
      mtimeMs = (await fs.promises.stat(sessionDir)).mtimeMs;
    } catch {
      return null;
    }
  }
  const hit = metaCache.get(sessionDir);
  if (hit && hit.dirMtimeMs === mtimeMs) {
    // S1-09: re-insert on hit — the eviction below drops the oldest
    // INSERTION, so without this the hottest dirs (recent launches,
    // scanned by every search) are evicted first at saturation.
    metaCache.delete(sessionDir);
    metaCache.set(sessionDir, hit);
    return hit.meta;
  }
  let meta: LaunchSessionMeta | null = null;
  try {
    meta = normalizeMeta(JSON.parse(await fs.promises.readFile(path.join(sessionDir, META_FILENAME), 'utf-8')));
  } catch {
    meta = null;
  }
  if (metaCache.size >= META_CACHE_MAX) {
    const oldest = metaCache.keys().next().value;
    if (oldest !== undefined) metaCache.delete(oldest);
  }
  metaCache.set(sessionDir, { dirMtimeMs: mtimeMs, meta });
  return meta;
}

/**
 * Per-launch session dirs under `base` that are inside the retention window,
 * with the lstat mtime the retention gate already paid for (the meta cache
 * key, PA-19).
 *
 * Runs on every global session search. A dir with an in-window mtime, or
 * holding any transcript, is listed: transcripts are never pruned (P0), so
 * an old conversation stays searchable. Only transcript-less dirs past the
 * window are skipped — they have nothing to surface. All fs calls are async (PA-19): the old readdirSync +
 * lstatSync sweep blocked main for hundreds of ms per query.
 */
export async function listLaunchSessionDirs(base: string, maxAgeMs = LAUNCH_SESSION_RETENTION_MS): Promise<Array<{ dir: string; mtimeMs: number }>> {
  let names: string[];
  try {
    names = await fs.promises.readdir(base);
  } catch {
    return [];
  }
  const cutoff = Date.now() - maxAgeMs;
  const out: Array<{ dir: string; mtimeMs: number }> = [];
  // S1-06: PA-19 made the syscalls async but kept the loop serial — at
  // AV-inflated stat costs a few hundred retained dirs serialized into
  // seconds of discovery latency per debounced search. Batch them (4
  // concurrent, the search permit-pool bound); lstat stays per-dir.
  const BATCH = 4;
  for (let i = 0; i < names.length; i += BATCH) {
    const settled = await Promise.all(names.slice(i, i + BATCH).map(async (name): Promise<{ dir: string; mtimeMs: number } | null> => {
      const dir = path.join(base, name);
      try {
        // lstat, not stat: a symlink in the search path is never followed.
        const st = await fs.promises.lstat(dir);
        if (!st.isDirectory()) return null;
        if (st.mtimeMs > cutoff) return { dir, mtimeMs: st.mtimeMs };
        return (await newestTranscriptMtimeAsync(dir)) > 0 ? { dir, mtimeMs: st.mtimeMs } : null;
      } catch {
        // Vanished between readdir and stat — skip.
        return null;
      }
    }));
    for (const r of settled) if (r) out.push(r);
  }
  return out;
}

/**
 * The profile id a config dir belongs to (for search descriptors), so a
 * transcript found in a per-launch dir resumes against the right login.
 * undefined = the default agent dir (or an unknown dir — never a guess).
 */
export function profileIdForConfigDir(providerId: LaunchSessionProvider, configDir: string | undefined): string | undefined {
  if (!configDir) return undefined;
  const resolved = path.resolve(configDir);
  try {
    for (const profile of loadState().profiles ?? []) {
      if (profile.providerId === providerId && path.resolve(profile.configDir) === resolved) {
        return profile.id;
      }
    }
  } catch {
    // Profiles unavailable — default profile.
  }
  return undefined;
}
