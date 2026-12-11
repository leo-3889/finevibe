// OPEN-40: what main does when the renderer process dies.
//
// C4S-08 reloaded the window on every non-clean exit, with no cap: a crash
// that repeats at boot (bad state.json, OOM on load) became a tight reload
// loop, nothing was logged, and the CLIs kept running with no tab (main has
// no re-attach path, and a reopened tab's `pty:create` kills and replaces the
// CLI it finds). This module caps the reloads, logs every death, and stops
// every PTY before a reload so no CLI is left without a tab.

/** Reloads allowed inside RENDERER_RELOAD_WINDOW_MS before main stops and asks. */
export const RENDERER_RELOAD_LIMIT = 3;
export const RENDERER_RELOAD_WINDOW_MS = 60_000;

export interface RenderProcessGoneDetails {
  reason: string;
  exitCode: number;
}

/**
 * Sliding-window reload budget: `tryReload()` returns true and records the
 * reload while fewer than RENDERER_RELOAD_LIMIT happened in the last window.
 * `reset()` is for an explicit user "Reload" after the budget ran out.
 */
export function createReloadBudget(now: () => number = Date.now): { tryReload(): boolean; reset(): void } {
  let stamps: number[] = [];
  return {
    tryReload(): boolean {
      const t = now();
      stamps = stamps.filter((s) => t - s < RENDERER_RELOAD_WINDOW_MS);
      if (stamps.length >= RENDERER_RELOAD_LIMIT) return false;
      stamps.push(t);
      return true;
    },
    reset(): void {
      stamps = [];
    },
  };
}

export interface RendererCrashDeps {
  log: (line: string) => void;
  killAllPtys: () => void;
  reload: () => void;
  quit: () => void;
  /** Non-blocking notice after an automatic reload. */
  notify: (message: string) => void;
  /** Ask the user once the budget is spent; resolves true for "Reload". */
  askReload: (message: string) => Promise<boolean>;
  isWindowAlive: () => boolean;
}

/** Build the `render-process-gone` handler. */
export function createRendererCrashHandler(
  deps: RendererCrashDeps,
  budget = createReloadBudget(),
): (details: RenderProcessGoneDetails) => Promise<void> {
  return async (details) => {
    if (details.reason === 'clean-exit') return;
    deps.log(`[renderer] render-process-gone reason=${details.reason} exitCode=${details.exitCode}`);
    if (!deps.isWindowAlive()) return;
    // Every CLI is stopped before the window comes back: the reloaded renderer
    // restores its tabs and resumes each conversation from its transcript.
    deps.killAllPtys();
    if (budget.tryReload()) {
      deps.reload();
      deps.notify(
        `The FineVibe window crashed (${details.reason}) and was reloaded. ` +
        'Running sessions were stopped; reopen a tab to resume its conversation.',
      );
      return;
    }
    deps.log(`[renderer] ${RENDERER_RELOAD_LIMIT} reloads within ${RENDERER_RELOAD_WINDOW_MS / 1000} s; asking before reloading again`);
    const again = await deps.askReload(
      `The FineVibe window crashed ${RENDERER_RELOAD_LIMIT + 1} times within ` +
      `${RENDERER_RELOAD_WINDOW_MS / 1000} seconds (last reason: ${details.reason}). ` +
      'Reload it again, or quit? The app log has the details.',
    );
    if (!deps.isWindowAlive()) return;
    if (again) {
      budget.reset();
      budget.tryReload();
      deps.reload();
    } else {
      deps.quit();
    }
  };
}
