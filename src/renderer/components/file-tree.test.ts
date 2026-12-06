// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest';

// PA-30 pins the entryCache LRU. The cache helpers are pure module state,
// so every DOM-flavored import of file-tree.ts is stubbed to keep the
// module graph importable without the app's IPC surface.
vi.mock('../state.js', () => ({
  appState: { on: vi.fn(() => () => {}), preferences: {} },
}));
vi.mock('../open-file-reader.js', () => ({ openFileReaderChecked: vi.fn() }));
vi.mock('../file-url.js', () => ({ pathToFileURL: (p: string) => `file://${p}` }));
vi.mock('./board/board-context-menu.js', () => ({ showContextMenu: vi.fn() }));
vi.mock('./modal.js', () => ({ showConfirmModal: vi.fn(), showPropertiesDialog: vi.fn() }));
vi.mock('../platform.js', () => ({ isMac: false, isWin: true, isLinux: false }));

import { _cacheForTesting, _resetForTesting, sortEntries, type DirEntry } from './file-tree.js';

function entry(name: string): DirEntry {
  return { name, path: `/p/${name}`, isDirectory: false };
}

function dirEntry(name: string): DirEntry {
  return { name, path: `/p/${name}`, isDirectory: true };
}

// Pins the collator semantics sortEntries relies on. The comparator used to build a
// fresh Intl.Collator per comparison (44x slower); hoisting it is order-identical, but
// a plain < / > comparison is NOT, and this is the test that catches that refactor.
describe('sortEntries ordering', () => {
  it('sorts directories first, then names base-alphabetically rather than by code unit', () => {
    const sorted = sortEntries([
      entry('note.md'),
      dirEntry('beta'),
      entry('apple.ts'),
      dirEntry('alpha'),
      entry('Äger.ts'),
      entry('Zebra.ts'),
    ]).map((e) => e.name);
    // 'Äger' base-compares as 'ager', which sorts before 'apple'. A plain < would
    // put 'Zebra.ts' first ('Z' is 0x5A, below 'a' at 0x61) and 'Äger.ts' last
    // ('Ä' is 0xC4), reordering the tree users see.
    expect(sorted).toEqual(['alpha', 'beta', 'Äger.ts', 'apple.ts', 'note.md', 'Zebra.ts']);
  });

  it('keeps directories ahead of files regardless of name', () => {
    const sorted = sortEntries([entry('aaa.txt'), dirEntry('zzz'), entry('bbb.txt')]).map((e) => e.name);
    expect(sorted).toEqual(['zzz', 'aaa.txt', 'bbb.txt']);
  });
});

describe('entryCache LRU cap (PA-30)', () => {
  beforeEach(() => {
    _resetForTesting();
  });

  it('caps the cache at the configured directory count, evicting the oldest', () => {
    const cap = _cacheForTesting.max;
    for (let i = 0; i < cap + 1; i++) _cacheForTesting.set(`/d${i}`, [entry(`f${i}`)]);
    expect(_cacheForTesting.size()).toBe(cap);
    expect(_cacheForTesting.keys()).not.toContain('/d0');
    expect(_cacheForTesting.get(`/d${cap}`)).toBeDefined();
  });

  it('touches on hit: a recently read directory survives the next eviction', () => {
    const cap = _cacheForTesting.max;
    for (let i = 0; i < cap; i++) _cacheForTesting.set(`/d${i}`, [entry(`f${i}`)]);
    // Hit on /d0 moves it to most-recent; the next overflow must evict /d1.
    expect(_cacheForTesting.get('/d0')).toBeDefined();
    _cacheForTesting.set('/fresh', [entry('x')]);
    expect(_cacheForTesting.size()).toBe(cap);
    expect(_cacheForTesting.get('/d0')).toBeDefined();
    expect(_cacheForTesting.keys()).not.toContain('/d1');
    expect(_cacheForTesting.keys()).toContain('/fresh');
  });

  it('re-inserting an existing directory updates in place without growing', () => {
    _cacheForTesting.set('/d', [entry('a')]);
    _cacheForTesting.set('/d', [entry('b')]);
    expect(_cacheForTesting.size()).toBe(1);
    expect(_cacheForTesting.get('/d')![0].name).toBe('b');
  });
});
