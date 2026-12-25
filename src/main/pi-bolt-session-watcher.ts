import { createCompatibleSessionWatcher } from './pi-compatible-session-watcher';
import type { RegisterPendingOptions } from './pi-compatible-session-watcher';
import { registerTranscriptSync } from './session-transcript-sync';

/**
 * Pi-Bolt (the AOT-compiled fork of Pi) has no hook system to report session
 * IDs back to the host app, and — being a Pi fork built from Pi v1.4.0 — it
 * writes the same transcript format into the same `~/.pi/agent` tree Pi uses.
 *
 * Thin wrapper over the shared Pi-compatible watcher (see
 * pi-compatible-session-watcher.ts), registered under the `pi-bolt` provider
 * id. Every launch loads the session-report extension, so ownership is
 * reported per tab: the watcher adopts exactly the transcript the tab's
 * report names - the shared tree is safe because adoption is keyed by the
 * tab's report, not by the folder or the provider.
 * `registerTranscriptSync` mirrors BOTH title and status for Pi-Bolt, but
 * the capability is declared by the provider, not this wrapper: the
 * pi-compatible provider declares `capabilities.selfTitles` / `polledStatus`
 * plus the matching readers, and `registerTranscriptSync` derives what to
 * poll from those capabilities AND the readers' presence. `selfTitles` means
 * the CLI names its own sessions: it writes a `session_info` name (set via
 * `--name`, `/name`, or extensions calling `pi.setSessionName()`), which a
 * tab adopts and keeps across a restart (the restored-session title-only
 * mirror, see docs/session-lifecycle.md).
 */
const watcher = createCompatibleSessionWatcher({
  onAdopted: (uiSessionId, cliSessionId, projectPath, configDir, sessionDir) =>
    registerTranscriptSync(uiSessionId, 'pi-bolt', cliSessionId, projectPath, configDir, { sessionDir }),
});

export function startPiBoltSessionWatcher(): void {
  watcher.start();
}

export function registerPendingPiBoltSession(sessionId: string, projectPath: string, configDir: string | undefined, opts?: RegisterPendingOptions): void {
  watcher.registerPending(sessionId, projectPath, configDir, opts);
}

export function unregisterPiBoltSession(sessionId: string): void {
  watcher.unregister(sessionId);
}

export function stopPiBoltSessionWatcher(): void {
  watcher.stop();
}
