/**
 * Loads and initialises the updater after the window is up. `electron-updater`
 * takes about a third of a second to load, and nothing needs it at launch: the
 * first check runs 10 s after `initAutoUpdater`.
 */
const LOAD_DELAY_MS = 5_000;

type AutoUpdaterModule = typeof import('./auto-updater');

let timer: ReturnType<typeof setTimeout> | null = null;
let loading: Promise<AutoUpdaterModule> | null = null;
let dispose: (() => void) | null = null;
let disposed = false;

/** The updater, initialised exactly once. A manual check before the timer loads it early. */
export function loadAutoUpdater(): Promise<AutoUpdaterModule> {
  return loading ??= import('./auto-updater').then((module) => {
    // Quitting: init would re-arm timers the quit cleanup already cleared.
    if (!disposed) dispose = module.initAutoUpdater();
    return module;
  });
}

/** Call once the window exists. Waits on nothing, so no failed boot step can skip it. */
export function scheduleAutoUpdater(): void {
  timer = setTimeout(() => {
    loadAutoUpdater().catch((err) => console.error('[auto-updater] failed to load', err));
  }, LOAD_DELAY_MS);
}

export function disposeAutoUpdater(): void {
  disposed = true;
  if (timer) clearTimeout(timer);
  dispose?.();
  dispose = null;
}
