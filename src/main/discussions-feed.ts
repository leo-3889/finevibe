/**
 * The fork's GitHub Discussions feed, read in main.
 *
 * github.com sends no `Access-Control-Allow-Origin` on the feed, so the renderer
 * (`app://finevibe`) can never read it. The URL is fixed here: the renderer asks
 * for the timestamps, it does not choose what main fetches.
 */
import { net } from 'electron';
import { DISCUSSIONS_BASE_URL, DISCUSSIONS_SORT_QUERY } from '../shared/constants';

export const DISCUSSIONS_FEED_URL = `${DISCUSSIONS_BASE_URL}.atom${DISCUSSIONS_SORT_QUERY}`;
export const DISCUSSIONS_FETCH_TIMEOUT_MS = 15_000;
/** A real 25-entry feed is about 40 KB. Entries come newest first, so a cut tail only loses old ones. */
export const DISCUSSIONS_MAX_BYTES = 1024 * 1024;

// Post bodies are entity-escaped in the feed, so a post cannot forge this tag.
const PUBLISHED_RE = /<published>\s*(\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:\d{2}))\s*<\/published>/g;

async function readCapped(body: ReadableStream<Uint8Array>): Promise<string> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (size < DISCUSSIONS_MAX_BYTES) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks).toString('utf8');
    chunks.push(value);
    size += value.byteLength;
  }
  void reader.cancel().catch(() => {});
  return Buffer.concat(chunks).subarray(0, DISCUSSIONS_MAX_BYTES).toString('utf8');
}

/** Publication times of the listed discussions; empty when offline or GitHub refuses. Never rejects. */
export async function fetchDiscussionTimestamps(): Promise<string[]> {
  try {
    const res = await net.fetch(DISCUSSIONS_FEED_URL, {
      credentials: 'omit',
      signal: AbortSignal.timeout(DISCUSSIONS_FETCH_TIMEOUT_MS),
    });
    if (!res.ok || !res.body) return [];
    return Array.from((await readCapped(res.body)).matchAll(PUBLISHED_RE), (m) => m[1]);
  } catch {
    return []; // offline, timeout: the next hourly poll tries again
  }
}
