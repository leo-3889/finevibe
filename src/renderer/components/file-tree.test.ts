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

import { _cacheForTesting, _resetForTesting, sortEntries, createEntry, type DirEntry } from './file-tree.js';
import { FILE_PATH_DRAG_TYPE } from '../drag-types.js';

function entry(name: string): DirEntry {
  return { name, path: `/p/${name}`, isDirectory: false };
}

function dirEntry(name: string): DirEntry {
  return { name, path: `/p/${name}`, isDirectory: true };
}

// The drag-start contract (OPEN-71): a file row must publish its path under
// the internal drag type AND under text/plain (the terminal drop path reads
// FILE_PATH_DRAG_TYPE first, text/plain is the interop fallback), with
// effectAllowed=copy. Silently dropping either format breaks drag-to-terminal.
describe('file-tree dragstart (OPEN-71)', () => {
  function dragstartOn(row: HTMLElement): { types: Map<string, string>; effectAllowed: string } {
    const types = new Map<string, string>();
    const dataTransfer = {
      effectAllowed: '',
      setData: (type: string, value: string) => { types.set(type, value); },
      getData: (type: string) => types.get(type) ?? '',
    };
    const event = new Event('dragstart', { bubbles: true });
    Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
    row.dispatchEvent(event);
    return { types, effectAllowed: dataTransfer.effectAllowed };
  }

  it('a file row sets FILE_PATH_DRAG_TYPE and text/plain to the entry path, effectAllowed copy', () => {
    const [row] = createEntry('p1', 0, entry('note.md'));
    expect((row as HTMLElement).draggable).toBe(true);
    const { types, effectAllowed } = dragstartOn(row as HTMLElement);
    expect(types.get(FILE_PATH_DRAG_TYPE)).toBe('/p/note.md');
    expect(types.get('text/plain')).toBe('/p/note.md');
    expect(effectAllowed).toBe('copy');
  });

  it('a dragstart without a dataTransfer is a no-op, not a throw', () => {
    const [row] = createEntry('p1', 0, entry('note.md'));
    expect(() => row.dispatchEvent(new Event('dragstart', { bubbles: true }))).not.toThrow();
  });
});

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
