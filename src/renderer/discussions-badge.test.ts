// Stub document for non-browser test environment
vi.stubGlobal('document', {
  hidden: false,
  addEventListener: vi.fn(),
});

const { mockAppState, appStateListeners } = vi.hoisted(() => {
  const listeners = new Map<string, Array<() => void>>();
  return {
    appStateListeners: listeners,
    mockAppState: {
      loaded: true,
      discussionsLastSeen: undefined as string | undefined,
      setDiscussionsLastSeen: vi.fn((ts: string) => { mockAppState.discussionsLastSeen = ts; }),
      on: vi.fn((event: string, cb: () => void) => {
        if (!listeners.has(event)) listeners.set(event, []);
        listeners.get(event)!.push(cb);
      }),
    },
  };
});

vi.mock('./state', () => ({ appState: mockAppState }));

const mockFeed = vi.fn<() => Promise<string[]>>();
vi.stubGlobal('window', { finevibe: { app: { getDiscussionTimestamps: mockFeed } } });

import {
  init,
  getNewCount,
  markSeen,
  onChange,
  _resetForTesting,
  DISCUSSIONS_URL,
} from './discussions-badge';

beforeEach(() => {
  _resetForTesting();
  mockAppState.discussionsLastSeen = undefined;
  mockAppState.setDiscussionsLastSeen.mockClear();
  mockAppState.on.mockReset();
  appStateListeners.clear();
  mockFeed.mockReset();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('discussions-badge', () => {
  it('starts with count 0', () => {
    expect(getNewCount()).toBe(0);
  });

  it('counts all entries as new when no lastSeen is set', async () => {
    const feed = ['2026-04-12T10:00:00Z', '2026-04-11T09:00:00Z'];
    mockFeed.mockResolvedValueOnce(feed);

    init();
    // Fire state-loaded to trigger poll
    for (const cb of appStateListeners.get('state-loaded') ?? []) cb();
    await vi.advanceTimersByTimeAsync(0);

    expect(getNewCount()).toBe(2);
  });

  it('counts only entries newer than lastSeen', async () => {
    mockAppState.discussionsLastSeen = '2026-04-11T12:00:00Z';
    const feed = [
      '2026-04-12T10:00:00Z',
      '2026-04-11T09:00:00Z',
      '2026-04-10T08:00:00Z',
    ];
    mockFeed.mockResolvedValueOnce(feed);

    init();
    for (const cb of appStateListeners.get('state-loaded') ?? []) cb();
    await vi.advanceTimersByTimeAsync(0);

    expect(getNewCount()).toBe(1);
  });

  it('markSeen resets count and persists latest timestamp', async () => {
    const feed = ['2026-04-12T10:00:00Z', '2026-04-11T09:00:00Z'];
    mockFeed.mockResolvedValueOnce(feed);

    init();
    for (const cb of appStateListeners.get('state-loaded') ?? []) cb();
    await vi.advanceTimersByTimeAsync(0);
    expect(getNewCount()).toBe(2);

    markSeen();
    expect(getNewCount()).toBe(0);
    expect(mockAppState.setDiscussionsLastSeen).toHaveBeenCalledWith('2026-04-12T10:00:00Z');
  });

  it('notifies listeners on poll', async () => {
    const feed = ['2026-04-12T10:00:00Z'];
    mockFeed.mockResolvedValueOnce(feed);

    init();
    const cb = vi.fn();
    onChange(cb);
    for (const cb of appStateListeners.get('state-loaded') ?? []) cb();
    await vi.advanceTimersByTimeAsync(0);

    expect(cb).toHaveBeenCalled();
  });

  it('notifies listeners on markSeen', async () => {
    const feed = ['2026-04-12T10:00:00Z'];
    mockFeed.mockResolvedValueOnce(feed);

    init();
    for (const cb of appStateListeners.get('state-loaded') ?? []) cb();
    await vi.advanceTimersByTimeAsync(0);

    const cb = vi.fn();
    onChange(cb);
    markSeen();
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it('unsubscribe stops notifications', async () => {
    const feed = ['2026-04-12T10:00:00Z'];
    mockFeed.mockResolvedValueOnce(feed);

    init();
    const cb = vi.fn();
    const unsub = onChange(cb);
    unsub();

    for (const cb of appStateListeners.get('state-loaded') ?? []) cb();
    await vi.advanceTimersByTimeAsync(0);

    expect(cb).not.toHaveBeenCalled();
  });

  it('silently handles fetch errors', async () => {
    mockFeed.mockRejectedValueOnce(new Error('network error'));

    init();
    for (const cb of appStateListeners.get('state-loaded') ?? []) cb();
    await vi.advanceTimersByTimeAsync(0);

    expect(getNewCount()).toBe(0);
  });

  it('handles empty feed gracefully', async () => {
    mockFeed.mockResolvedValueOnce([]);

    init();
    for (const cb of appStateListeners.get('state-loaded') ?? []) cb();
    await vi.advanceTimersByTimeAsync(0);

    expect(getNewCount()).toBe(0);
  });

  // C3RP-09: a feed fetch slower than the poll interval used to overlap itself.
  it('does not start a poll while one is in flight', async () => {
    let release: (res: string[]) => void = () => {};
    mockFeed.mockImplementation(() => new Promise(resolve => { release = resolve; }));

    init();
    for (const cb of appStateListeners.get('state-loaded') ?? []) cb();
    await vi.advanceTimersByTimeAsync(0);
    expect(mockFeed).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(3_600_000); // next tick with the first fetch parked
    expect(mockFeed).toHaveBeenCalledTimes(1);

    release(['2026-04-12T10:00:00Z']);
    await vi.advanceTimersByTimeAsync(0);
    expect(getNewCount()).toBe(1);

    // The gate disarms in the finally: the following tick polls again.
    vi.advanceTimersByTime(3_600_000);
    expect(mockFeed).toHaveBeenCalledTimes(2);
  });
});

it('the card opens the discussions of the fork', () => {
  expect(DISCUSSIONS_URL).toBe('https://github.com/leo-3889/finevibe/discussions?discussions_q=sort:date_created');
});
