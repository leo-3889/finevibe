import * as fs from 'fs';
import type { DeepSearchResult, DeepSearchScope } from '../shared/types';
import { isPathUnder } from '../shared/platform';
import type { CliProvider, TranscriptDiscovery } from './providers/provider';
import { getAllProviders } from './providers/registry';
import { readSearchIndex, writeSearchIndex, pruneSearchIndex } from './session-search-index';
import { TRANSCRIPT_IO_CONCURRENCY, TRANSCRIPT_TEXT_SEPARATOR, claudeProjectSlug, mapWithConcurrency } from './providers/transcript-utils';

const MAX_DERIVED_NAME_LENGTH = 80;

const MAX_CACHE_ENTRIES = 500;
// Counts both original and lowercased text. V8 string storage may use more
// bytes than this character count; this still bounds retained payload size.
const MAX_CACHE_CHARS = 8 * 1024 * 1024;

// UI2-8: a prune sweeps the provider's whole derived-index directory (one
// readdir plus an unlink per vanished source). Every search pass ends with
// one, so a query burst paid a full sweep per keystroke. The index only gains
// garbage when transcripts disappear, so one sweep per provider per interval
// is enough; the gate is claimed per provider, so a shared budget cannot let
// one chatty provider starve the others.
const PRUNE_MIN_INTERVAL_MS = 30_000;
const lastPruneAt = new Map<string, number>();

// OPEN-26: discovery is query- and scope-independent, yet every keystroke's
// search re-walked every provider's transcript tree. Memoise ONLY settled
// SUCCESSFUL walks: complete (no failed root), not aborted, did not throw.
// A failure or an abort must re-walk next time; an incomplete walk must not
// poison the cache (it would prune/serve a partial corpus). Keyed by
// provider.meta.id - at most one entry per provider, so the FIFO cap of 16
// is headroom, not a policy; TTL bounds staleness (new transcripts appear
// within DISCOVERY_TTL_MS of a search that triggers a walk).
export const DISCOVERY_TTL_MS = 30_000;
export const MAX_DISCOVERY_CACHE_ENTRIES = 16;
const discoveryCache = new Map<string, { at: number; discovery: TranscriptDiscovery }>();

/** Claim this provider's prune slot; false while the last sweep is still fresh. */
function claimPruneSlot(providerId: string, now: number): boolean {
  const last = lastPruneAt.get(providerId);
  if (last !== undefined && now - last < PRUNE_MIN_INTERVAL_MS) return false;
  lastPruneAt.set(providerId, now);
  return true;
}

interface CacheEntry {
  text: string;
  textLower: string;
  cwd: string;
  mtime: number;
  size?: number;
  ctime?: number;
}

const textCache = new Map<string, CacheEntry>();
let cacheChars = 0;

function evictOldest(): void {
  const oldest = textCache.keys().next().value;
  if (oldest === undefined) return;
  const entry = textCache.get(oldest)!;
  cacheChars -= entry.text.length + entry.textLower.length;
  textCache.delete(oldest);
}

export function _resetForTesting(): void {
  textCache.clear();
  cacheChars = 0;
  activeReads = 0;
  drainReadQueue();
  inFlight.clear();
  lastPruneAt.clear();
  discoveryCache.clear();
}

// A stalled read (offline network share) never settles and cannot be cancelled.
// Without a limit, four of them hold every permit until the app restarts.
export const READ_DEADLINE_MS = 15_000;

let activeReads = 0;
/** Queued reads resolve true on a permit hand-off, false when an abort drains the queue. */
const readWaiters: Array<(granted: boolean) => void> = [];
const inFlight = new Map<string, Promise<CacheEntry>>();

/** A read whose caller aborted; rejects the queued item so its permit returns. */
class ReadAbortedError extends Error {
  constructor() { super('Transcript read aborted'); }
}

/**
 * Race `work` against `signal`. The fs promises have no deadline of their own
 * and cannot be cancelled: a stalled read (offline SMB/NFS home, a
 * filter-driver lock) never settles, and four of them pinned the whole gate
 * permanently. The raced-away promise keeps running in the background, but
 * its permit comes back to the pool (P2-71).
 */
function raceAbort<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) return Promise.reject(new ReadAbortedError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new ReadAbortedError());
    signal.addEventListener('abort', onAbort, { once: true });
    const clear = (): void => signal.removeEventListener('abort', onAbort);
    work.then(
      (value) => { clear(); resolve(value); },
      (err) => { clear(); reject(err); },
    );
  });
}

/** Take a permit, or queue. Resolves false only when a drain wakes the item. */
function acquirePermit(): Promise<boolean> {
  if (activeReads < TRANSCRIPT_IO_CONCURRENCY) {
    activeReads++;
    return Promise.resolve(true);
  }
  return new Promise<boolean>(resolve => { readWaiters.push(resolve); });
}

/** Hand the permit to the next item, or give it back to the pool. */
function releasePermit(): void {
  const next = readWaiters.shift();
  if (next) next(true);
  else activeReads--;
}

/**
 * Wake every queued item with no permit (P2-71): cancellation has to end the
 * whole queue, not just the items already in flight, or a search aborted
 * behind four stalled reads leaves items parked forever. A woken item that
 * is not itself aborted was drained by a *different* search's cancellation,
 * so it goes back to the queue; an aborted one rejects.
 */
function drainReadQueue(): void {
  while (readWaiters.length) readWaiters.shift()!(false);
}

/** Resolve holding exactly one permit; throw (holding none) on abort. */
async function acquireRead(signal?: AbortSignal): Promise<void> {
  for (;;) {
    if (await acquirePermit()) return;
    if (signal?.aborted) throw new ReadAbortedError();
  }
}

async function getCachedIndex(provider: CliProvider, transcriptPath: string, signal?: AbortSignal, version?: StatVersion): Promise<CacheEntry> {
  const key = `${provider.meta.id}:${transcriptPath}`;
  const pending = inFlight.get(key);
  // C2M-06: co-waiters race THEIR OWN signal - the shared work below is
  // abort-free, so an unrelated search cancelling can never reject this one.
  if (pending) return raceAbort(pending, signal);
  // C2M-06: the shared work used to be built with the FIRST caller's
  // signal: that caller aborting (previous search superseded, window closed)
  // rejected the promise every co-waiter from a DIFFERENT, live search was
  // awaiting, silently dropping the transcript from their pass. The work
  // runs signal-less; the creator's abort detaches its own await, the read
  // completes for the cache and every remaining waiter.
  const work = (async () => {
    await acquireRead();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        readIndex(provider, transcriptPath, undefined, version),
        // Past the limit this pass skips the transcript; a late result still lands in the cache.
        new Promise<CacheEntry>((resolve) => {
          timer = setTimeout(() => resolve({ text: '', textLower: '', cwd: '', mtime: 0 }), READ_DEADLINE_MS);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      releasePermit();
    }
  })();
  inFlight.set(key, work);
  try { return await raceAbort(work, signal); } finally { if (inFlight.get(key) === work) inFlight.delete(key); }
}

/** The (mtime,size,ctime) tuple a CacheEntry validates against. */
interface StatVersion {
  mtime: number;
  size: number;
  ctime: number;
}

function statVersion(st: { mtimeMs: number; size: number; ctimeMs: number }): StatVersion {
  return { mtime: st.mtimeMs, size: st.size, ctime: st.ctimeMs };
}

async function readIndex(provider: CliProvider, transcriptPath: string, signal?: AbortSignal, version?: StatVersion): Promise<CacheEntry> {
  try {
    // PA-18: discovery's batched stat preflight carries the version tuple so
    // the per-transcript stat through the read gate is gone.
    const v = version ?? statVersion(await raceAbort(fs.promises.stat(transcriptPath), signal));
    const key = `${provider.meta.id}:${transcriptPath}`;
    const cached = textCache.get(key);
    if (cached && cached.mtime === v.mtime && cached.size === v.size && cached.ctime === v.ctime) {
      // Move-to-end for true LRU semantics on cache hits.
      textCache.delete(key);
      textCache.set(key, cached);
      return cached;
    }

    const saved = await raceAbort(readSearchIndex(provider.meta.id, transcriptPath, v), signal);
    const { text, cwd } = saved ?? await raceAbort(provider.indexTranscript!(transcriptPath), signal);
    if (!saved) await raceAbort(writeSearchIndex(provider.meta.id, transcriptPath, { text, cwd, ...v }), signal);
    const entry: CacheEntry = { text, textLower: text.toLowerCase(), cwd, ...v };
    const old = textCache.get(key);
    if (old) {
      cacheChars -= old.text.length + old.textLower.length;
      textCache.delete(key);
    }
    const size = entry.text.length + entry.textLower.length;
    if (size <= MAX_CACHE_CHARS) {
      while (textCache.size >= MAX_CACHE_ENTRIES || cacheChars + size > MAX_CACHE_CHARS) evictOldest();
      textCache.set(key, entry);
      cacheChars += size;
    }
    return entry;
  } catch (err) {
    // An abort is not a read failure: reject so the queued item ends now and
    // its permit returns to the pool. Every other failure keeps the empty
    // entry — one unreadable transcript must not fail the whole search.
    if (signal?.aborted) throw err;
    return { text: '', textLower: '', cwd: '', mtime: 0 };
  }
}

/** Unify separators and drop trailing ones (the filesystem root becomes '', which `isPathUnder` treats as containing every absolute path). */
function normalizeDir(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '');
}

/**
 * The scope's project roots: the path as the user added it plus its realpath. CLIs record
 * the resolved `process.cwd()`, so a project added through a symlink would otherwise match nothing.
 */
async function projectRoots(projectPath: string): Promise<string[]> {
  const roots = [normalizeDir(projectPath)];
  try {
    const real = normalizeDir(await fs.promises.realpath(projectPath));
    if (real !== roots[0]) roots.push(real);
  } catch { /* missing or unreadable — the given path is all we have */ }
  return roots;
}

/** True when `cwd` is one of the project roots or anywhere beneath one, ignoring separator style. */
function inProject(cwd: string, roots: string[]): boolean {
  if (!cwd) return false;
  const dir = normalizeDir(cwd);
  return roots.some((root) => isPathUnder(dir, root));
}

function scoreFuzzy(textLower: string, query: string): number {
  const q = query.toLowerCase().trim();
  if (!q) return 0;
  if (textLower.includes(q)) return 100;

  const words = q.split(/\s+/).filter(Boolean);
  const matched = words.filter(w => textLower.includes(w));
  if (matched.length === words.length) return 80;
  if (matched.length > 0) return Math.round((matched.length / words.length) * 50);
  return 0;
}

function deriveName(text: string): string | undefined {
  const separator = text.indexOf(TRANSCRIPT_TEXT_SEPARATOR);
  const first = (separator < 0 ? text : text.slice(0, separator)).trim();
  if (!first) return undefined;
  const oneLine = first.replace(/\s+/g, ' ');
  return oneLine.length > MAX_DERIVED_NAME_LENGTH
    ? `${Buffer.from(oneLine.slice(0, MAX_DERIVED_NAME_LENGTH - 1).trimEnd()).toString('utf8')}…`
    : Buffer.from(oneLine).toString('utf8');
}

function extractSnippet(text: string, textLower: string, query: string): string {
  const q = query.toLowerCase().trim();
  let idx = textLower.indexOf(q);
  if (idx === -1) {
    const firstWord = q.split(/\s+/)[0];
    idx = firstWord ? textLower.indexOf(firstWord) : -1;
  }
  if (idx === -1) idx = 0;

  const RADIUS = 60;
  const start = Math.max(0, idx - RADIUS);
  const end = Math.min(text.length, idx + Math.min(q.length, 120) + RADIUS);
  let snippet = text.slice(start, end).replace(/\n+/g, ' ').trim();
  if (start > 0) snippet = `…${snippet}`;
  if (end < text.length) snippet = `${snippet}…`;
  // Copy the short slice so it cannot retain the complete transcript backing string.
  return Buffer.from(snippet).toString('utf8');
}

const STAT_CHUNK = 64;

/**
 * PA-18: batched stat sweep over the discovered transcripts, run OUTSIDE the
 * read gate — stats are cheap metadata reads, and serializing a full corpus
 * through the 4-permit gate dominated the hot query. Resolves a per-path
 * preflight: the memory-cache entry on a version match (the hot keystroke
 * case — resolves without ever touching the gate), the fresh version tuple
 * on a miss, and NO entry for a path whose stat failed (unreadable this
 * pass, exactly as the old in-gate stat ENOENT produced an empty entry).
 */
async function preflightTranscripts(
  provider: CliProvider,
  paths: string[],
  signal?: AbortSignal,
): Promise<Map<string, { entry: CacheEntry } | { version: StatVersion }>> {
  const preflighted = new Map<string, { entry: CacheEntry } | { version: StatVersion }>();
  for (let i = 0; i < paths.length; i += STAT_CHUNK) {
    if (signal?.aborted) break;
    const chunk = paths.slice(i, i + STAT_CHUNK);
    const stats = await raceAbort(
      Promise.all(chunk.map(p => fs.promises.stat(p).then(statVersion, () => null))),
      signal,
    );
    for (let j = 0; j < chunk.length; j++) {
      const version = stats[j];
      if (!version) continue;
      const key = `${provider.meta.id}:${chunk[j]}`;
      const cached = textCache.get(key);
      if (cached && cached.mtime === version.mtime && cached.size === version.size && cached.ctime === version.ctime) {
        // Move-to-end for LRU, as readIndex did on in-gate hits.
        textCache.delete(key);
        textCache.set(key, cached);
        preflighted.set(chunk[j], { entry: cached });
      } else {
        preflighted.set(chunk[j], { version });
      }
    }
  }
  return preflighted;
}

/**
 * OPEN-26: the provider's discovery, memoised per provider.meta.id for
 * DISCOVERY_TTL_MS. Returns null when the walk failed or the caller aborted
 * mid-walk - both re-walk next time. Only a complete, settled, non-aborted
 * walk is cached; the stale entry is dropped BEFORE the walk so a failure
 * never leaves the old one to serve past its TTL.
 */
async function discoverWithCache(
  provider: CliProvider,
  signal?: AbortSignal,
): Promise<TranscriptDiscovery | null> {
  const key = provider.meta.id;
  const now = Date.now();
  const cached = discoveryCache.get(key);
  if (cached && now - cached.at < DISCOVERY_TTL_MS) return cached.discovery;
  discoveryCache.delete(key);
  let discovery: TranscriptDiscovery;
  try { discovery = await provider.discoverTranscripts!(signal); }
  catch { return null; }
  // An aborted walk is not a settled success: never cache it (the audit
  // predicate), even when the provider completed the walk anyway.
  if (signal?.aborted) return discovery;
  if (discovery.complete) {
    discoveryCache.set(key, { at: Date.now(), discovery });
    while (discoveryCache.size > MAX_DISCOVERY_CACHE_ENTRIES) {
      const oldest = discoveryCache.keys().next().value;
      if (oldest === undefined) break;
      discoveryCache.delete(oldest);
    }
  }
  return discovery;
}

interface ResolvedScope {
  roots: string[];
  /** `claudeProjectSlug` of each root; '' for the filesystem root, which rules nothing out. */
  claudeSlugs: string[];
  cliSessionIds: Set<string>;
}

async function searchOneProvider(
  provider: CliProvider,
  query: string,
  scope?: ResolvedScope,
  signal?: AbortSignal,
): Promise<DeepSearchResult[]> {
  if (!provider.discoverTranscripts || !provider.indexTranscript || signal?.aborted) return [];
  const discovery = await discoverWithCache(provider, signal);
  if (!discovery) return [];
  if (signal?.aborted) return [];
  const allDescriptors = discovery.descriptors;
  // Narrow before reading any file: a known cwd decides now. Claude descriptors carry
  // only the folder slug, which is lossy, so it can rule a transcript out but not in.
  const keep = (id: string, cwd: string): boolean =>
    !scope || scope.cliSessionIds.has(id) || inProject(cwd, scope.roots);
  const descriptors = allDescriptors.filter((d) => {
    if (d.projectCwd) return keep(d.cliSessionId, d.projectCwd);
    if (!scope || provider.meta.id !== 'claude' || !d.projectSlug) return true;
    return scope.cliSessionIds.has(d.cliSessionId) || scope.claudeSlugs.some((slug) =>
      slug === '' || d.projectSlug === slug || d.projectSlug!.startsWith(slug + '-'));
  });
  let preflighted: Map<string, { entry: CacheEntry } | { version: StatVersion }>;
  try {
    preflighted = await preflightTranscripts(provider, descriptors.map(d => d.transcriptPath), signal);
  } catch {
    // Aborted mid-sweep: this provider contributes nothing, like a failed discovery.
    return [];
  }
  if (signal?.aborted) return [];
  // Only compact results escape each worker; evicted transcript text can be collected immediately.
  // The same CLI session id can legitimately appear under two profiles (copied
  // history), so the dedup key is profile + cliSessionId; provider is already
  // scoped to this call.
  const best = new Map<string, DeepSearchResult>();
  await mapWithConcurrency(descriptors, TRANSCRIPT_IO_CONCURRENCY, async (desc) => {
    if (signal?.aborted) return;
    const pre = preflighted.get(desc.transcriptPath);
    if (!pre) return; // stat failed: not searchable in this pass
    let entry: CacheEntry;
    if ('entry' in pre) {
      entry = pre.entry;
    } else {
      try {
        entry = await getCachedIndex(provider, desc.transcriptPath, signal, pre.version);
      } catch {
        // Aborted, or a read that failed even after the abort race ended it:
        // this transcript is simply not searchable in this pass.
        return;
      }
    }
    if (signal?.aborted || !entry.textLower) return;
    // A scoped search also checks the cwd the index just read: a descriptor's
    // own projectCwd is optional, and Claude's folder slug alone cannot rule a
    // transcript in.
    if (!desc.projectCwd && !keep(desc.cliSessionId, entry.cwd)) return;
    const score = scoreFuzzy(entry.textLower, query);
    const identity = `${desc.profileId ?? ''}\u0000${desc.cliSessionId}`;
    const previous = best.get(identity);
    if (!score || (previous && previous.score >= score)) return;
    best.set(identity, {
      providerId: provider.meta.id, cliSessionId: desc.cliSessionId,
      projectSlug: desc.projectSlug ?? '', projectCwd: desc.projectCwd || entry.cwd,
      snippet: extractSnippet(entry.text, entry.textLower, query), score,
      derivedName: deriveName(entry.text), profileId: desc.profileId,
    });
  });
  // A root whose scan threw is not evidence its transcripts are gone: pruning
  // off a partial list unlinks the provider's whole derived index, and every
  // later search then re-reads the entire corpus. Keep the index and say so —
  // one warn per failed root (P2-70).
  for (const root of discovery.incompleteRoots) {
    console.warn(`[session-search] transcript discovery incomplete for ${provider.meta.id} (${root}); keeping the derived index`);
  }
  if (!signal?.aborted && discovery.complete && claimPruneSlot(provider.meta.id, Date.now())) {
    // Prune off the FULL discovery list, never the scoped subset: a scoped search
    // that only saw one project's paths would otherwise drop every other index entry.
    await pruneSearchIndex(provider.meta.id, allDescriptors.map(d => d.transcriptPath));
  }
  return [...best.values()];
}

/** Searches every provider's transcripts, or only one project's when `scope` is given. */
export async function searchSessions(
  query: string,
  scope?: DeepSearchScope,
  signal?: AbortSignal,
): Promise<DeepSearchResult[]> {
  if (!query.trim() || signal?.aborted) return [];
  let resolved: ResolvedScope | undefined;
  if (scope) {
    const roots = await projectRoots(scope.projectPath);
    resolved = { roots, claudeSlugs: roots.map(claudeProjectSlug), cliSessionIds: new Set(scope.cliSessionIds) };
  }
  // Cancellation has to reach the items queued behind the read gate, not
  // only the ones in flight (P2-71).
  const onAbort = signal && (() => drainReadQueue());
  if (signal && onAbort) signal.addEventListener('abort', onAbort, { once: true });
  try {
    // PA-18: provider discovery runs concurrently; the module-global read
    // gate is the shared permit pool, so aggregate transcript reads stay
    // capped at TRANSCRIPT_IO_CONCURRENCY — the old serial loop just
    // serialized six discovery sweeps on top of that cap.
    const perProvider = await Promise.all(
      getAllProviders().map(provider => searchOneProvider(provider, query, resolved, signal)),
    );
    const results = perProvider.flat();
    results.sort((a, b) => b.score - a.score);
    return signal?.aborted ? [] : results.slice(0, 20);
  } finally {
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }
}
