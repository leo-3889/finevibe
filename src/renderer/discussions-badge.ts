import { appState } from './state.js';
import { DISCUSSIONS_BASE_URL, DISCUSSIONS_SORT_QUERY } from '../shared/constants.js';
import { stopInterval, type IntervalHandle } from '../shared/async-utils.js';

export const DISCUSSIONS_URL = DISCUSSIONS_BASE_URL + DISCUSSIONS_SORT_QUERY;
const POLL_INTERVAL = 3_600_000;

type ChangeCallback = () => void;

let newCount = 0;
let latestTimestamp: string | null = null;
const pollTimer: IntervalHandle = { id: null };
const listeners: ChangeCallback[] = [];
// C3RP-09: a feed fetch slower than the poll interval must not overlap itself.
let inFlight = false;

function notify(): void {
  for (const cb of listeners) cb();
}

async function poll(): Promise<void> {
  if (inFlight) return;
  inFlight = true;
  try {
    // Main fetches the feed: github.com refuses cross-origin reads from here.
    const timestamps = await window.finevibe.app.getDiscussionTimestamps();
    if (timestamps.length === 0) return;
    latestTimestamp = timestamps.reduce((a, b) => (b > a ? b : a));

    const lastSeen = appState.discussionsLastSeen;
    const prevCount = newCount;
    newCount = lastSeen ? timestamps.filter(t => t > lastSeen).length : timestamps.length;
    if (newCount !== prevCount) notify();
  } catch {
    // Main already absorbs network errors; this is an app tearing down.
  } finally {
    inFlight = false;
  }
}

function startInterval(): void {
  if (pollTimer.id) return;
  // A visibilitychange before load() would poll with an empty lastSeen and
  // count every entry as new; the state-loaded subscription starts it instead.
  if (!appState.loaded) return;
  if (document.hidden) return;
  poll();
  pollTimer.id = setInterval(poll, POLL_INTERVAL);
}

export function init(): void {
  appState.on('state-loaded', () => startInterval());

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      stopInterval(pollTimer);
    } else {
      startInterval();
    }
  });
}

export function getNewCount(): number {
  return newCount;
}

export function markSeen(): void {
  if (latestTimestamp) {
    appState.setDiscussionsLastSeen(latestTimestamp);
  }
  newCount = 0;
  notify();
}

export function onChange(callback: ChangeCallback): () => void {
  listeners.push(callback);
  return () => {
    const idx = listeners.indexOf(callback);
    if (idx !== -1) listeners.splice(idx, 1);
  };
}

/** @internal Test-only: reset all module state */
export function _resetForTesting(): void {
  newCount = 0;
  latestTimestamp = null;
  stopInterval(pollTimer);
  inFlight = false;
  listeners.length = 0;
}
