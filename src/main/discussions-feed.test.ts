import { beforeEach, describe, expect, it, vi } from 'vitest';

const netFetch = vi.hoisted(() => vi.fn());
vi.mock('electron', () => ({ net: { fetch: netFetch } }));

import { DISCUSSIONS_MAX_BYTES, fetchDiscussionTimestamps } from './discussions-feed';

const entry = (published: string, content = '') =>
  `<entry><published>${published}</published><updated>2026-12-31T00:00:00+00:00</updated><content type="html">${content}</content></entry>`;
const feed = (...entries: string[]) => `<?xml version="1.0"?><feed><updated>2026-12-31T00:00:00Z</updated>${entries.join('')}</feed>`;

beforeEach(() => netFetch.mockReset());

describe('fetchDiscussionTimestamps', () => {
  it('reads the publication times from the feed of the fork, without cookies', async () => {
    netFetch.mockResolvedValue(new Response(feed(entry('2026-11-07T19:43:09+00:00'), entry('2026-11-01T08:00:00Z'))));

    expect(await fetchDiscussionTimestamps()).toEqual(['2026-11-07T19:43:09+00:00', '2026-11-01T08:00:00Z']);
    expect(netFetch).toHaveBeenCalledWith(
      'https://github.com/leo-3889/finevibe/discussions.atom?discussions_q=sort:date_created',
      expect.objectContaining({ credentials: 'omit', signal: expect.any(AbortSignal) }),
    );
  });

  it('a feed without posts, and post text that quotes the tag, add nothing', async () => {
    netFetch.mockResolvedValueOnce(new Response(feed()));
    expect(await fetchDiscussionTimestamps()).toEqual([]);

    const quoted = '&lt;published&gt;2030-01-01T00:00:00Z&lt;/published&gt;';
    netFetch.mockResolvedValueOnce(new Response(feed(entry('2026-11-01T08:00:00Z', quoted), entry('not a date'))));
    expect(await fetchDiscussionTimestamps()).toEqual(['2026-11-01T08:00:00Z']);
  });

  it('answers empty when GitHub refuses or the network fails', async () => {
    netFetch.mockResolvedValueOnce(new Response(feed(entry('2026-11-01T08:00:00Z')), { status: 404 }));
    expect(await fetchDiscussionTimestamps()).toEqual([]);

    netFetch.mockRejectedValueOnce(new Error('net::ERR_INTERNET_DISCONNECTED'));
    expect(await fetchDiscussionTimestamps()).toEqual([]);
  });

  it('stops reading an endless body at the cap and keeps the newest entries', async () => {
    const head = new TextEncoder().encode(feed(entry('2026-11-01T08:00:00Z')));
    const filler = new Uint8Array(64 * 1024).fill(0x20);
    let sent = 0;
    const cancel = vi.fn();
    netFetch.mockResolvedValue(new Response(new ReadableStream({
      pull(c) { c.enqueue(sent === 0 ? head : filler); sent += filler.byteLength; },
      cancel,
    })));

    expect(await fetchDiscussionTimestamps()).toEqual(['2026-11-01T08:00:00Z']);
    expect(cancel).toHaveBeenCalled();
    expect(sent).toBeLessThan(DISCUSSIONS_MAX_BYTES * 2);
  });
});
