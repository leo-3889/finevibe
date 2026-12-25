vi.mock('./session-search-index', () => ({ readSearchIndex: vi.fn(async () => null), writeSearchIndex: vi.fn(async () => {}), pruneSearchIndex: vi.fn(async () => {}) }));
import { vi, describe, it, expect, beforeEach } from 'vitest';
import type { CliProvider, TranscriptDescriptor, TranscriptDiscovery } from './providers/provider';
import type { ProviderId } from '../shared/types';

vi.mock('fs', () => ({
  promises: {
    stat: vi.fn(),
    realpath: vi.fn(),
  },
}));

const providersForTest: CliProvider[] = [];
vi.mock('./providers/registry', () => ({
  getAllProviders: () => providersForTest,
}));

import * as fs from 'fs';
import { readSearchIndex, writeSearchIndex, pruneSearchIndex } from './session-search-index';
import { searchSessions, _resetForTesting, DISCOVERY_TTL_MS, MAX_DISCOVERY_CACHE_ENTRIES, READ_DEADLINE_MS } from './session-deep-search';

const mockStat = vi.mocked(fs.promises.stat);
const mockRealpath = vi.mocked(fs.promises.realpath);

function makeStat(mtime: number): Awaited<ReturnType<typeof fs.promises.stat>> {
  return { mtimeMs: mtime } as Awaited<ReturnType<typeof fs.promises.stat>>;
}

// Concurrency gates for the cap tests: every indexTranscript call parks on a
// promise that ONLY the test resolves, so peak concurrency is a property the
// scheduler is forced to produce. The old `setTimeout(resolve, 1)` let the OS
// decide: under fork contention 1ms timers coalesce, every call completes
// before the next starts, peak === 1, and the lower bound goes RED with no
// regression.
async function waitFor(cond: () => boolean, label: string) {
  for (let i = 0; i < 2000 && !cond(); i++) await new Promise((r) => setTimeout(r, 0));
  expect(cond(), `timed out waiting for: ${label}`).toBe(true);
}

interface FakeProviderOpts {
  id: ProviderId;
  descriptors?: TranscriptDescriptor[];
  index?: Record<string, { text: string; cwd: string }>;
  /** Roots whose scan failed: the pass is reported incomplete (P2-70). */
  incompleteRoots?: string[];
  discoverThrows?: boolean;
  omitDiscover?: boolean;
  omitIndex?: boolean;
}

function discovery(descriptors: TranscriptDescriptor[], incompleteRoots: string[] = []): TranscriptDiscovery {
  return { descriptors, complete: incompleteRoots.length === 0, incompleteRoots };
}

function fakeProvider(opts: FakeProviderOpts): CliProvider {
  const provider: Partial<CliProvider> = {
    meta: { id: opts.id, displayName: opts.id, binaryName: opts.id, capabilities: {} as any, defaultContextWindowSize: 0 },
  };
  if (!opts.omitDiscover) {
    provider.discoverTranscripts = async () => {
      if (opts.discoverThrows) throw new Error('boom');
      return discovery(opts.descriptors ?? [], opts.incompleteRoots);
    };
  }
  if (!opts.omitIndex) {
    provider.indexTranscript = vi.fn(async (p: string) => opts.index?.[p] ?? { text: '', cwd: '' });
  }
  return provider as CliProvider;
}

beforeEach(() => {
  vi.mocked(readSearchIndex).mockReset().mockResolvedValue(null);
  vi.mocked(writeSearchIndex).mockReset().mockResolvedValue(undefined);
  vi.clearAllMocks();
  mockRealpath.mockImplementation((async (p: string) => p) as unknown as typeof fs.promises.realpath);
  _resetForTesting();
  providersForTest.length = 0;
});

describe('searchSessions()', () => {
  it('limits transcript indexing to four concurrent files per provider', async () => {
    let active = 0;
    let peak = 0;
    const parked: Array<() => void> = [];
    const provider = fakeProvider({
      id: 'claude',
      descriptors: Array.from({ length: 12 }, (_, i) => ({ cliSessionId: `s${i}`, transcriptPath: `/p${i}` })),
    });
    provider.indexTranscript = async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise<void>((resolve) => parked.push(resolve));
      active--;
      return { text: 'match', cwd: '' };
    };
    providersForTest.push(provider);
    mockStat.mockResolvedValue(makeStat(1));

    let finished = false;
    const search = searchSessions('match').then((r) => { finished = true; return r; });

    // Lower bound: four indexing calls sit in flight at once — none resolved
    // by the test yet — so peak > 1 is a scheduler property, not timer luck.
    await waitFor(() => parked.length >= 4, 'four indexing calls parked concurrently');
    expect(peak).toBeGreaterThan(1);

    // Upper bound: 12 descriptors are queued, so a fifth in-flight index
    // would mean the cap is gone — assert it before releasing anything.
    await Promise.resolve();
    expect(parked.length).toBe(4);

    // Release in waves; the cap must hold until the last transcript.
    while (!finished) {
      for (const resolve of parked.splice(0)) resolve();
      await new Promise((r) => setTimeout(r, 0));
    }
    await search;
    expect(peak).toBeLessThanOrEqual(4);
    expect(active).toBe(0);
  });

  it('returns empty when no providers are registered', async () => {
    expect(await searchSessions('hello')).toEqual([]);
  });

  it('returns empty when no providers implement discover/index', async () => {
    providersForTest.push(fakeProvider({ id: 'claude', omitDiscover: true }));
    providersForTest.push(fakeProvider({ id: 'codex', omitIndex: true }));
    expect(await searchSessions('hello')).toEqual([]);
  });

  it('skips providers whose discoverTranscripts throws', async () => {
    providersForTest.push(fakeProvider({ id: 'claude', discoverThrows: true }));
    providersForTest.push(fakeProvider({
      id: 'codex',
      descriptors: [{ cliSessionId: 'cx', transcriptPath: '/tx', projectCwd: '/p' }],
      index: { '/tx': { text: 'find me', cwd: '' } },
    }));
    mockStat.mockResolvedValue(makeStat(1));
    const results = await searchSessions('find me');
    expect(results).toHaveLength(1);
    expect(results[0].providerId).toBe('codex');
  });

  it('stamps providerId on each result and sorts merged hits by score desc', async () => {
    providersForTest.push(fakeProvider({
      id: 'claude',
      descriptors: [{ cliSessionId: 'cl-1', transcriptPath: '/cl-1', projectSlug: 'cl-slug' }],
      index: { '/cl-1': { text: 'only deploy here nothing else', cwd: '/a' } }, // partial → 25
    }));
    providersForTest.push(fakeProvider({
      id: 'codex',
      descriptors: [{ cliSessionId: 'cx-1', transcriptPath: '/cx-1', projectCwd: '/b' }],
      index: { '/cx-1': { text: 'deploy kubernetes cluster', cwd: '' } }, // exact → 100
    }));
    mockStat.mockResolvedValue(makeStat(1));

    const results = await searchSessions('deploy kubernetes');
    expect(results.map(r => r.providerId)).toEqual(['codex', 'claude']);
    expect(results[0].score).toBe(100);
    expect(results[0].cliSessionId).toBe('cx-1');
    expect(results[0].projectCwd).toBe('/b');
    expect(results[1].score).toBe(25);
    expect(results[1].projectCwd).toBe('/a');
    expect(results[1].projectSlug).toBe('cl-slug');
  });

  it('prefers descriptor.projectCwd over indexed cwd when both present', async () => {
    providersForTest.push(fakeProvider({
      id: 'gemini',
      descriptors: [{ cliSessionId: 'g1', transcriptPath: '/g', projectCwd: '/from-descriptor' }],
      index: { '/g': { text: 'searchable hit', cwd: '/from-index' } },
    }));
    mockStat.mockResolvedValue(makeStat(1));
    const results = await searchSessions('searchable hit');
    expect(results[0].projectCwd).toBe('/from-descriptor');
  });

  it('falls back to indexed cwd when descriptor has none', async () => {
    providersForTest.push(fakeProvider({
      id: 'claude',
      descriptors: [{ cliSessionId: 'c1', transcriptPath: '/c' }],
      index: { '/c': { text: 'searchable hit', cwd: '/from-index' } },
    }));
    mockStat.mockResolvedValue(makeStat(1));
    const results = await searchSessions('searchable hit');
    expect(results[0].projectCwd).toBe('/from-index');
  });

  it('caps results at 20 across all providers', async () => {
    const desc = (i: number): TranscriptDescriptor => ({ cliSessionId: `s${i}`, transcriptPath: `/p${i}` });
    const idx: Record<string, { text: string; cwd: string }> = {};
    const descsA: TranscriptDescriptor[] = [];
    const descsB: TranscriptDescriptor[] = [];
    for (let i = 0; i < 15; i++) {
      descsA.push(desc(i));
      idx[`/p${i}`] = { text: 'find me please', cwd: '' };
    }
    for (let i = 15; i < 30; i++) {
      descsB.push(desc(i));
      idx[`/p${i}`] = { text: 'find me please', cwd: '' };
    }
    providersForTest.push(fakeProvider({ id: 'claude', descriptors: descsA, index: idx }));
    providersForTest.push(fakeProvider({ id: 'codex', descriptors: descsB, index: idx }));
    mockStat.mockResolvedValue(makeStat(1));
    expect(await searchSessions('find me')).toHaveLength(20);
  });

  it('dedupes by (providerId, profileId, cliSessionId), keeping the highest-scoring hit', async () => {
    // Same Claude session indexed under two project slugs — both transcripts contain
    // the query but with different match strength. Only the higher-scoring one survives.
    providersForTest.push(fakeProvider({
      id: 'claude',
      descriptors: [
        { cliSessionId: 'dup', transcriptPath: '/slug-a/dup.jsonl', projectSlug: 'slug-a', projectCwd: '/a' },
        { cliSessionId: 'dup', transcriptPath: '/slug-b/dup.jsonl', projectSlug: 'slug-b', projectCwd: '/b' },
        { cliSessionId: 'unique', transcriptPath: '/slug-a/unique.jsonl', projectSlug: 'slug-a', projectCwd: '/a' },
      ],
      index: {
        '/slug-a/dup.jsonl': { text: 'deploy kubernetes cluster', cwd: '/a' }, // exact → 100
        '/slug-b/dup.jsonl': { text: 'only deploy here nothing else', cwd: '/b' }, // partial → 25
        '/slug-a/unique.jsonl': { text: 'deploy kubernetes cluster', cwd: '/a' }, // exact → 100
      },
    }));
    mockStat.mockResolvedValue(makeStat(1));

    const results = await searchSessions('deploy kubernetes');
    expect(results).toHaveLength(2);
    const dup = results.find(r => r.cliSessionId === 'dup');
    expect(dup).toBeDefined();
    expect(dup!.score).toBe(100);
    expect(dup!.projectSlug).toBe('slug-a');
  });

  it('keeps separate entries when the same cliSessionId appears under two profiles', async () => {
    // Copied history: the same session UUID legitimately exists in two
    // profile config dirs. Both must stay separately discoverable.
    providersForTest.push(fakeProvider({
      id: 'claude',
      descriptors: [
        { cliSessionId: 'dup', transcriptPath: '/one/dup.jsonl', profileId: 'one', projectCwd: '/one' },
        { cliSessionId: 'dup', transcriptPath: '/two/dup.jsonl', profileId: 'two', projectCwd: '/two' },
      ],
      index: {
        '/one/dup.jsonl': { text: 'find me', cwd: '/one' },
        '/two/dup.jsonl': { text: 'find me', cwd: '/two' },
      },
    }));
    mockStat.mockResolvedValue(makeStat(1));

    const results = await searchSessions('find me');
    expect(results).toHaveLength(2);
    expect(new Set(results.map(r => r.profileId))).toEqual(new Set(['one', 'two']));
    expect(new Set(results.map(r => r.projectCwd))).toEqual(new Set(['/one', '/two']));
  });

  it('keeps separate entries when different providers report the same cliSessionId', async () => {
    providersForTest.push(fakeProvider({
      id: 'claude',
      descriptors: [{ cliSessionId: 'shared-uuid', transcriptPath: '/cl', projectCwd: '/cl' }],
      index: { '/cl': { text: 'find me', cwd: '/cl' } },
    }));
    providersForTest.push(fakeProvider({
      id: 'codex',
      descriptors: [{ cliSessionId: 'shared-uuid', transcriptPath: '/cx', projectCwd: '/cx' }],
      index: { '/cx': { text: 'find me', cwd: '/cx' } },
    }));
    mockStat.mockResolvedValue(makeStat(1));

    const results = await searchSessions('find me');
    expect(results).toHaveLength(2);
    expect(new Set(results.map(r => r.providerId))).toEqual(new Set(['claude', 'codex']));
  });

  it('derives a name from the first transcript segment', async () => {
    const text = 'fix duplicate search rows in the palette\n---\nfollow-up message about something else with the find me query';
    providersForTest.push(fakeProvider({
      id: 'claude',
      descriptors: [{ cliSessionId: 'd1', transcriptPath: '/d1' }],
      index: { '/d1': { text, cwd: '/repo' } },
    }));
    mockStat.mockResolvedValue(makeStat(1));
    const results = await searchSessions('find me');
    expect(results[0].derivedName).toBe('fix duplicate search rows in the palette');
  });

  it('truncates long derived names with an ellipsis', async () => {
    const longLine = 'a'.repeat(200);
    providersForTest.push(fakeProvider({
      id: 'claude',
      descriptors: [{ cliSessionId: 'd2', transcriptPath: '/d2' }],
      index: { '/d2': { text: longLine + '\nfind me\n---\nmore', cwd: '' } },
    }));
    mockStat.mockResolvedValue(makeStat(1));
    const results = await searchSessions('find me');
    expect(results[0].derivedName).toMatch(/…$/);
    expect(results[0].derivedName!.length).toBeLessThanOrEqual(80);
  });

  it('caches indexed text by mtime and avoids re-indexing on second search', async () => {
    const indexSpy = vi.fn(async () => ({ text: 'cached body content', cwd: '/x' }));
    const provider: CliProvider = {
      meta: { id: 'claude', displayName: 'c', binaryName: 'c', capabilities: {} as any, defaultContextWindowSize: 0 },
      discoverTranscripts: async () => discovery([{ cliSessionId: 'a', transcriptPath: '/a' }]),
      indexTranscript: indexSpy,
    } as unknown as CliProvider;
    providersForTest.push(provider);
    mockStat.mockResolvedValue(makeStat(42));

    await searchSessions('cached body');
    await searchSessions('cached body');
    expect(indexSpy).toHaveBeenCalledTimes(1);
  });

  it('re-indexes when mtime changes', async () => {
    const indexSpy = vi.fn(async () => ({ text: 'updated body content', cwd: '/x' }));
    const provider: CliProvider = {
      meta: { id: 'claude', displayName: 'c', binaryName: 'c', capabilities: {} as any, defaultContextWindowSize: 0 },
      discoverTranscripts: async () => discovery([{ cliSessionId: 'a', transcriptPath: '/a' }]),
      indexTranscript: indexSpy,
    } as unknown as CliProvider;
    providersForTest.push(provider);
    mockStat
      .mockResolvedValueOnce(makeStat(100))
      .mockResolvedValueOnce(makeStat(200));
    await searchSessions('updated body');
    await searchSessions('updated body');
    expect(indexSpy).toHaveBeenCalledTimes(2);
  });

  it('keeps the derived index when a root scan reported incomplete (P2-70)', async () => {
    // The prune allow-list is over the WHOLE corpus: pruning off a partial
    // (or empty) descriptor list unlinks every index entry the scan failed
    // to see, and every later search re-reads the entire corpus. A root
    // whose readdir threw transiently must therefore suspend the prune.
    providersForTest.push(fakeProvider({
      id: 'claude',
      descriptors: [{ cliSessionId: 'a', transcriptPath: '/a' }],
      incompleteRoots: ['/mock/home/.claude/projects'],
      index: { '/a': { text: 'survivor body content', cwd: '' } },
    }));
    mockStat.mockResolvedValue(makeStat(1));
    const results = await searchSessions('survivor body');
    expect(results).toHaveLength(1); // the partial scan still answers
    expect(pruneSearchIndex).not.toHaveBeenCalled();
  });

  it('prunes with the full descriptor list on a complete pass', async () => {
    providersForTest.push(fakeProvider({
      id: 'claude',
      descriptors: [{ cliSessionId: 'a', transcriptPath: '/a' }],
      index: { '/a': { text: 'complete body content', cwd: '' } },
    }));
    mockStat.mockResolvedValue(makeStat(1));
    await searchSessions('complete body');
    expect(pruneSearchIndex).toHaveBeenCalledWith('claude', ['/a']);
  });

  // UI2-8: the prune is a full readdir of the provider's derived-index dir plus
  // an unlink per vanished source, and every search pass used to end with one —
  // a query burst (one pass per keystroke) paid a full sweep per keystroke.
  it('rate-limits pruning to one sweep per provider per interval', async () => {
    providersForTest.push(fakeProvider({
      id: 'claude',
      descriptors: [{ cliSessionId: 'a', transcriptPath: '/a' }],
      index: { '/a': { text: 'complete body content', cwd: '' } },
    }));
    providersForTest.push(fakeProvider({
      id: 'codex',
      descriptors: [{ cliSessionId: 'b', transcriptPath: '/b' }],
      index: { '/b': { text: 'complete body content', cwd: '' } },
    }));
    mockStat.mockResolvedValue(makeStat(1));

    let now = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      await searchSessions('complete body');
      expect(pruneSearchIndex).toHaveBeenCalledTimes(2); // one sweep per provider

      // A burst inside the window prunes nothing: the corpus has not changed.
      await searchSessions('complete body');
      await searchSessions('complete body');
      expect(pruneSearchIndex).toHaveBeenCalledTimes(2);

      // The budget is per provider and per window: 29 s is still throttled...
      now += 29_000;
      await searchSessions('complete body');
      expect(pruneSearchIndex).toHaveBeenCalledTimes(2);

      // ...and once each provider's 30 s window closes, both sweep again.
      now += 1_000;
      await searchSessions('complete body');
      expect(pruneSearchIndex).toHaveBeenCalledTimes(4);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('drops zero-score sessions', async () => {
    providersForTest.push(fakeProvider({
      id: 'claude',
      descriptors: [{ cliSessionId: 'a', transcriptPath: '/a' }],
      index: { '/a': { text: 'completely unrelated content', cwd: '' } },
    }));
    mockStat.mockResolvedValue(makeStat(1));
    expect(await searchSessions('zzz qqq')).toEqual([]);
  });

  it('snippet includes context around the match', async () => {
    const content = 'A'.repeat(70) + 'needle' + 'B'.repeat(70);
    providersForTest.push(fakeProvider({
      id: 'claude',
      descriptors: [{ cliSessionId: 'a', transcriptPath: '/a' }],
      index: { '/a': { text: content, cwd: '/repo' } },
    }));
    mockStat.mockResolvedValue(makeStat(1));
    const results = await searchSessions('needle');
    expect(results[0].snippet).toContain('needle');
    expect(results[0].snippet).toMatch(/…/);
  });

  it('gibberish query returns no results', async () => {
    providersForTest.push(fakeProvider({
      id: 'claude',
      descriptors: [{ cliSessionId: 'a', transcriptPath: '/a' }],
      index: { '/a': { text: 'please add some documentation and cover all cases very well', cwd: '' } },
    }));
    mockStat.mockResolvedValue(makeStat(1));
    expect(await searchSessions('asdcv')).toEqual([]);
  });
});


it('shares reads and keeps aggregate indexing concurrency at four across requests', async () => {
  let active = 0, peak = 0, finished = false;
  const parked: Array<() => void> = [];
  const provider = fakeProvider({ id: 'claude', descriptors: Array.from({length: 30}, (_, i) => ({cliSessionId: `s${i}`, transcriptPath: `/p${i}`})) });
  const index = vi.fn(async () => {
    peak = Math.max(peak, ++active);
    await new Promise<void>(resolve => parked.push(resolve));
    active--;
    return {text: 'shared match', cwd: ''};
  });
  provider.indexTranscript = index;
  providersForTest.push(provider); mockStat.mockResolvedValue(makeStat(1));
  const all = Promise.all([searchSessions('match'), searchSessions('shared')]).then(r => { finished = true; return r; });
  // Aggregate lower bound: both requests share the pool, so four indexings
  // from the pair are parked at once — forced by the test's gates, not 1ms
  // timer coalescing under fork contention.
  await waitFor(() => parked.length >= 4, 'aggregate pool saturated across both requests');
  expect(peak).toBe(4);
  // Aggregate upper bound: 60 queued paths across the two requests, and the
  // shared pool must never start a fifth indexing before one is released.
  await Promise.resolve();
  expect(parked.length).toBe(4);
  while (!finished) {
    for (const resolve of parked.splice(0)) resolve();
    await new Promise(r => setTimeout(r, 0));
  }
  await all;
  expect(peak).toBeLessThanOrEqual(4);
  expect(index).toHaveBeenCalledTimes(30);
});

it('reads that never settle give their slots back, and the search still answers', async () => {
  vi.useFakeTimers();
  try {
    const stalled = Array.from({ length: 4 }, (_, i) => ({ cliSessionId: `s${i}`, transcriptPath: `/stalled${i}` }));
    const provider = fakeProvider({ id: 'claude', descriptors: [...stalled, { cliSessionId: 'ok', transcriptPath: '/ok' }] });
    provider.indexTranscript = async (p: string) =>
      (p === '/ok' ? { text: 'find me here', cwd: '' } : new Promise<never>(() => {}));
    providersForTest.push(provider);
    mockStat.mockResolvedValue(makeStat(1));
    const search = searchSessions('find me');
    await vi.advanceTimersByTimeAsync(READ_DEADLINE_MS);
    expect((await search).map((r) => r.cliSessionId)).toEqual(['ok']);
  } finally {
    vi.useRealTimers();
  }
});

it('stops scheduling transcript reads after cancellation', async () => {
  const controller = new AbortController();
  const provider = fakeProvider({ id: 'claude', descriptors: Array.from({length: 1000}, (_, i) => ({cliSessionId: `s${i}`, transcriptPath: `/p${i}`})) });
  provider.indexTranscript = vi.fn(async () => { controller.abort(); return {text: 'match', cwd: ''}; });
  providersForTest.push(provider); mockStat.mockResolvedValue(makeStat(1));
  expect(await searchSessions('match', undefined, controller.signal)).toEqual([]);
  expect(provider.indexTranscript).toHaveBeenCalledTimes(4);
});

it('does not reparse unchanged transcripts when the corpus exceeds the memory cache', async () => {
  const disk = new Map<string, any>();
  vi.mocked(readSearchIndex).mockImplementation(async (_provider, source, version) => {
    const record = disk.get(source);
    return record?.mtime === version.mtime ? record : null;
  });
  vi.mocked(writeSearchIndex).mockImplementation(async (_provider, source, data) => { disk.set(source, data); });
  const provider = fakeProvider({ id: 'claude', descriptors: Array.from({length: 1000}, (_, i) => ({cliSessionId: `s${i}`, transcriptPath: `/p${i}`})) });
  provider.indexTranscript = vi.fn(async () => ({text: 'match ' + 'x'.repeat(51194), cwd: ''}));
  providersForTest.push(provider); mockStat.mockResolvedValue(makeStat(1));
  await searchSessions('match');
  await searchSessions('match');
  expect(provider.indexTranscript).toHaveBeenCalledTimes(1000);
  _resetForTesting();
  await searchSessions('match');
  expect(provider.indexTranscript).toHaveBeenCalledTimes(1000);
});

it('skips transcripts whose stat failed, without queueing them behind the read gate (PA-18)', async () => {
  // The batched preflight swallows the ENOENT: the dead path never reaches
  // the gate, the live one indexes normally.
  providersForTest.push(fakeProvider({
    id: 'claude',
    descriptors: [
      { cliSessionId: 'dead', transcriptPath: '/dead' },
      { cliSessionId: 'ok', transcriptPath: '/ok' },
    ],
    index: { '/ok': { text: 'find me here', cwd: '' } },
  }));
  mockStat.mockImplementation((async (p: unknown) => {
    if (String(p) === '/dead') throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return makeStat(1);
  }) as typeof fs.promises.stat);
  const results = await searchSessions('find me');
  expect(results.map(r => r.cliSessionId)).toEqual(['ok']);
});

it('starts provider discovery concurrently (PA-18)', async () => {
  // A parks in discovery until B has been discovered: a serial provider loop
  // deadlocks this test; the shared read gate (not serialization) bounds IO.
  let bDiscovered = false;
  let releaseA!: () => void;
  const aGate = new Promise<void>((resolve) => { releaseA = resolve; });

  const providerA = fakeProvider({
    id: 'claude',
    descriptors: [{ cliSessionId: 'a', transcriptPath: '/a' }],
    index: { '/a': { text: 'find me alpha', cwd: '' } },
  });
  const realDiscoverA = providerA.discoverTranscripts!;
  providerA.discoverTranscripts = async (signal?: AbortSignal) => {
    await aGate;
    return realDiscoverA.call(providerA, signal);
  };
  const providerB = fakeProvider({
    id: 'codex',
    descriptors: [{ cliSessionId: 'b', transcriptPath: '/b' }],
    index: { '/b': { text: 'find me beta', cwd: '' } },
  });
  const realDiscoverB = providerB.discoverTranscripts!;
  providerB.discoverTranscripts = async (signal?: AbortSignal) => {
    bDiscovered = true;
    return realDiscoverB.call(providerB, signal);
  };
  providersForTest.push(providerA, providerB);
  mockStat.mockResolvedValue(makeStat(1));

  const search = searchSessions('find me');
  await waitFor(() => bDiscovered, 'provider B discovery starts while provider A discovery is parked');
  releaseA();
  const results = await search;
  expect(results.map(r => r.providerId)).toEqual(['claude', 'codex']);
});
describe('searchSessions() with a project scope', () => {
  beforeEach(() => mockStat.mockResolvedValue(makeStat(1)));

  it('keeps only transcripts in the project root or below it', async () => {
    providersForTest.push(fakeProvider({
      id: 'claude',
      descriptors: [
        { cliSessionId: 'root', transcriptPath: '/root' },
        { cliSessionId: 'sub', transcriptPath: '/sub' },
        { cliSessionId: 'other', transcriptPath: '/other' },
        { cliSessionId: 'sibling', transcriptPath: '/sibling' },
      ],
      index: {
        '/root': { text: 'find me', cwd: '/dev/app' },
        '/sub': { text: 'find me', cwd: '/dev/app/src' },
        '/other': { text: 'find me', cwd: '/dev/website' },
        '/sibling': { text: 'find me', cwd: '/dev/app-legacy' },
      },
    }));
    const results = await searchSessions('find me', { projectPath: '/dev/app/' });
    expect(results.map(r => r.cliSessionId).sort()).toEqual(['root', 'sub']);
  });

  it('never indexes descriptors whose known cwd is outside the project', async () => {
    const provider = fakeProvider({
      id: 'codex',
      descriptors: [
        { cliSessionId: 'in', transcriptPath: '/in', projectCwd: '/dev/app' },
        { cliSessionId: 'out', transcriptPath: '/out', projectCwd: '/elsewhere' },
      ],
      index: { '/in': { text: 'find me', cwd: '' }, '/out': { text: 'find me', cwd: '' } },
    });
    providersForTest.push(provider);
    const indexTranscript = vi.mocked(provider.indexTranscript!);

    const results = await searchSessions('find me', { projectPath: '/dev/app' });
    expect(results.map(r => r.cliSessionId)).toEqual(['in']);
    expect(indexTranscript).toHaveBeenCalledTimes(1);
    expect(indexTranscript).toHaveBeenCalledWith('/in');
  });

  it('includes sessions the project already knows about even when their cwd differs', async () => {
    providersForTest.push(fakeProvider({
      id: 'codex',
      descriptors: [{ cliSessionId: 'moved', transcriptPath: '/moved', projectCwd: '/somewhere-else' }],
      index: { '/moved': { text: 'find me', cwd: '' } },
    }));
    const results = await searchSessions('find me', { projectPath: '/dev/app', cliSessionIds: ['moved'] });
    expect(results.map(r => r.cliSessionId)).toEqual(['moved']);
  });

  it('matches a Windows-style cwd against the project path regardless of separators', async () => {
    providersForTest.push(fakeProvider({
      id: 'claude',
      descriptors: [{ cliSessionId: 'win', transcriptPath: '/win' }],
      index: { '/win': { text: 'find me', cwd: 'C:\\dev\\app\\src' } },
    }));
    const results = await searchSessions('find me', { projectPath: 'C:/dev/app' });
    expect(results.map(r => r.cliSessionId)).toEqual(['win']);
  });

  it('matches transcripts recorded under the realpath of a symlinked project path', async () => {
    mockRealpath.mockImplementation((async () => '/private/tmp/work') as unknown as typeof fs.promises.realpath);
    providersForTest.push(fakeProvider({
      id: 'claude',
      descriptors: [{ cliSessionId: 'real', transcriptPath: '/real' }],
      index: { '/real': { text: 'find me', cwd: '/private/tmp/work' } },
    }));
    const results = await searchSessions('find me', { projectPath: '/tmp/work' });
    expect(results.map(r => r.cliSessionId)).toEqual(['real']);
  });

  it('treats a filesystem-root project as containing every absolute path, not as an empty prefix', async () => {
    providersForTest.push(fakeProvider({
      id: 'claude',
      descriptors: [{ cliSessionId: 'a', transcriptPath: '/a' }, { cliSessionId: 'rel', transcriptPath: '/rel' }],
      index: { '/a': { text: 'find me', cwd: '/dev/app' }, '/rel': { text: 'find me', cwd: 'relative/dir' } },
    }));
    const results = await searchSessions('find me', { projectPath: '/' });
    expect(results.map(r => r.cliSessionId)).toEqual(['a']);
  });

  it('skips Claude transcripts whose folder slug rules out the project, without reading them', async () => {
    const provider = fakeProvider({
      id: 'claude',
      descriptors: [
        { cliSessionId: 'in', transcriptPath: '/in', projectSlug: '-dev-app' },
        { cliSessionId: 'sub', transcriptPath: '/sub', projectSlug: '-dev-app-src' },
        { cliSessionId: 'out', transcriptPath: '/out', projectSlug: '-dev-website' },
      ],
      index: {
        '/in': { text: 'find me', cwd: '/dev/app' },
        '/sub': { text: 'find me', cwd: '/dev/app/src' },
        '/out': { text: 'find me', cwd: '/dev/website' },
      },
    });
    providersForTest.push(provider);

    const results = await searchSessions('find me', { projectPath: '/dev/app' });
    expect(results.map(r => r.cliSessionId).sort()).toEqual(['in', 'sub']);
    expect(vi.mocked(provider.indexTranscript!).mock.calls.map(([p]) => p).sort()).toEqual(['/in', '/sub']);
  });
});

describe('discovery memoisation (OPEN-26)', () => {
  /** A provider whose discoverTranscripts is a test-owned spy. */
  function countingProvider(id: ProviderId, discover: () => Promise<TranscriptDiscovery>): CliProvider {
    const provider = fakeProvider({ id });
    provider.discoverTranscripts = discover;
    return provider;
  }

  it('reuses a settled successful discovery across searches (no re-walk per keystroke)', async () => {
    const discover = vi.fn(async () => discovery([]));
    providersForTest.push(countingProvider('claude', discover));
    await searchSessions('q');
    await searchSessions('q');
    await searchSessions('q');
    expect(discover).toHaveBeenCalledTimes(1);
  });

  it('re-walks once the TTL expires', async () => {
    let now = 1_000_000;
    const dateSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const discover = vi.fn(async () => discovery([]));
      providersForTest.push(countingProvider('claude', discover));
      await searchSessions('q');
      now += DISCOVERY_TTL_MS - 1; // still inside: freshness is `now - at < TTL`
      await searchSessions('q');
      expect(discover).toHaveBeenCalledTimes(1);
      now += 2; // past the TTL
      await searchSessions('q');
      expect(discover).toHaveBeenCalledTimes(2);
    } finally {
      dateSpy.mockRestore();
    }
  });

  it('does not cache an aborted walk', async () => {
    let finish!: (d: TranscriptDiscovery) => void;
    let calls = 0;
    // Only the FIRST walk parks: the second (uncached) walk must simply
    // resolve, or the test would hang on its own discovery.
    const discover = vi.fn(() => (++calls === 1
      ? new Promise<TranscriptDiscovery>((res) => { finish = res; })
      : Promise.resolve(discovery([]))));
    providersForTest.push(countingProvider('claude', discover));
    const ac = new AbortController();
    const p = searchSessions('q', undefined, ac.signal);
    ac.abort();
    finish(discovery([])); // the walk settles AFTER the caller aborted
    await p;
    await searchSessions('q');
    expect(discover).toHaveBeenCalledTimes(2);
  });

  it('does not cache a failed walk (it re-walks next search)', async () => {
    const discover = vi.fn(async (): Promise<TranscriptDiscovery> => { throw new Error('boom'); });
    providersForTest.push(countingProvider('claude', discover));
    await searchSessions('q');
    await searchSessions('q');
    expect(discover).toHaveBeenCalledTimes(2);
  });

  it('does not cache an incomplete walk (a partial corpus must not persist)', async () => {
    const discover = vi.fn(async () => discovery([], ['/gone/root']));
    providersForTest.push(countingProvider('claude', discover));
    await searchSessions('q');
    await searchSessions('q');
    expect(discover).toHaveBeenCalledTimes(2);
  });

  it(`caps the cache at ${MAX_DISCOVERY_CACHE_ENTRIES} providers, evicting the oldest`, async () => {
    const discovers: Array<() => Promise<TranscriptDiscovery>> = [];
    for (let i = 0; i < MAX_DISCOVERY_CACHE_ENTRIES + 1; i++) {
      const d = vi.fn(async () => discovery([]));
      discovers.push(d);
      providersForTest.push(countingProvider(`p${i}` as ProviderId, d));
    }
    await searchSessions('q');
    for (const d of discovers) expect(d).toHaveBeenCalledTimes(1);
    await searchSessions('q');
    // The oldest entry (p0) was evicted by the cap: it re-walks. Everyone
    // else still hits the cache.
    expect(discovers[0]).toHaveBeenCalledTimes(2);
    expect(discovers[1]).toHaveBeenCalledTimes(1);
    expect(discovers[MAX_DISCOVERY_CACHE_ENTRIES]).toHaveBeenCalledTimes(1);
  });
});
