import * as fs from 'fs';
import * as path from 'path';
import type { BrowserWindow } from 'electron';
import type { CliProvider, TranscriptDiscovery } from './provider';
import type { CliProviderMeta, CliSessionStatus, McpServer, ProviderConfig, SettingsValidationResult } from '../../shared/types';
import { removeEnvKey } from '../../shared/env-vars';
import { tokenizeArgs } from '../../shared/launch-args';
import { getFullPath } from '../pty-manager';
import type { CompatibleSessionWatcher } from '../pi-compatible-session-watcher';
import { resolveBinary, resolveBinaryAsync, validateBinaryExists, validateBinaryExistsAsync } from './resolve-binary';
import { collectProfileRoots, TranscriptDiscoveryScan } from './transcript-utils';
import { findTranscriptPathSync, findTranscriptPathInFlatDir, scanTranscriptSessionsRoot, scanFlatSessionDir, indexCompatibleTranscript, readTranscriptStatusSync, readSessionExitReasonSync, sessionDirOverride } from './pi-compatible-transcripts';
import type { SessionExitReason } from './pi-compatible-transcripts';
import { launchSessionDir, launchSessionBaseDir, ensureLaunchSessionDir, writeLaunchSessionMeta, readLaunchSessionMetaCached, listLaunchSessionDirs, profileIdForConfigDir, systemPromptArg } from '../launch-session-dir';
import type { LaunchSessionProvider } from '../launch-session-dir';
import { ensureSessionReportExtension, sessionReportPath, SESSION_REPORT_ENV } from '../session-report-extension';
import { copyLegacyLaunchTranscripts, copyLegacyTranscriptSync, isLaunchDirCopied } from '../legacy-transcript-copy';
import type { LegacyCopyResult } from '../legacy-transcript-copy';

/**
 * The ONE implementation of the three Pi-compatible providers — Pi, Pi-Bolt
 * and Oh my Pi (audit row 27: Pi and Pi-Bolt were a 0.70-similarity clone
 * pair, row 109: their `launchStates` shapes had drifted). It follows the
 * idiom already used for the transcript readers
 * (`pi-compatible-transcripts.createCompatibleTranscriptModule`) and the
 * session watchers (`provider-session-watcher.createProviderSessionWatcher`):
 * one parameterized body, thin per-provider wrappers that name their own
 * binary, roots, watcher and flags.
 *
 * What the three share (all Pi-compatible on disk): transcripts in the CLI's
 * own default store with ownership reported per tab by the session-report
 * extension (session-report-extension.ts), the Pi transcript
 * format readers, the profile/config-dir model (`PI_CODING_AGENT_DIR`), the
 * tokenized extra args, the positional initial prompt,
 * `--append-system-prompt` with the Windows file redirect, and the
 * watcher/launch-state lifecycle. Each provider's `*-provider.ts` wrapper
 * keeps its own documentation of the deltas.
 */
export interface PiCompatibleProviderConfig {
  /** Provider id; doubles as the launch-session-dir provider key + sidecar id. */
  id: LaunchSessionProvider;
  displayName: string;
  binaryName: string;
  /** The provider's session watcher (per-provider module; see *-session-watcher.ts). */
  watcher: CompatibleSessionWatcher;
  /** Root of the provider's legacy (non-launch-dir) transcript tree. */
  sessionsRoot: (configDir?: string) => string;
  /** The CLI's own title reader (Pi: `session_info`, OMP: head `title`). */
  readTitle: (transcriptPath: string) => string | null;
  /** Resume flag spelling: Pi/Pi-Bolt `--session <path|id>`, OMP `--resume <path|id>`. */
  resumeFlag: '--session' | '--resume';
  /**
   * The CLI reads a `sessionDir` from its settings.json (Pi, Pi-Bolt). OMP
   * honours only the PI_CODING_AGENT_SESSION_DIR env var (its config is YAML).
   */
  readsSettingsSessionDir: boolean;
  /**
   * Copy legacy launch-dir transcripts into the CLI store (P4). True for Pi
   * and Pi-Bolt (pi's per-cwd folder rule); false for OMP, whose folder rule
   * is not re-implemented - its legacy dirs stay discoverable in place.
   */
  copiesLegacyTranscripts: boolean;
  /**
   * Agent dir holding the Pi `mcp.json` this provider reads (`getConfig`), or
   * undefined when the provider's config is not surfaceable in the
   * ProviderConfig shape (OMP's `config.yml`) — which also clears the
   * `configReading` capability.
   */
  mcpConfigDir?: (configDir?: string) => string;
  /**
   * Enumerate the provider's default + per-profile roots in global search.
   * False for Pi-Bolt: it shares Pi's `~/.pi/agent` tree, so the Pi provider
   * owns that corpus and Pi-Bolt lists only its own launch dirs
   * (never double-list, docs/provider-contracts.md).
   */
  discoverSharedRoots: boolean;
  /** Env keys this provider strips on top of Pi's shared profile/storage set. */
  extraEnvKeysToRemove?: string[];
  /** The CLI's native plan-mode startup flag, only ever set when probe-verified. */
  planModeArg?: string;
}

/**
 * Per-launch identity, established by onSessionStarted/onSessionResumed
 * BEFORE spawnPty runs (the pty:create handler calls the hook first):
 *  - sessionDir: the tab's launch dir under userData. It holds FineVibe's
 *    own files (sidecar, report, Windows prompt file) - never the CLI's
 *    transcripts, which go to the CLI's default store.
 *  - knownCliId: the id a resume was started with; null on a fresh launch
 *    (the CLI generates it and the report names it).
 *  - resumeTarget: the transcript to resume - the resolved path when the file
 *    is still on disk (the CLIs append to it in place), else the bare id.
 */
interface PiCompatibleLaunchState {
  sessionDir: string;
  knownCliId: string | null;
  resumeTarget: string | null;
}

/**
 * Every Pi-compatible provider relocates the same Pi selectors: the profile
 * FineVibe pins is the single effective agent dir. PI_CODING_AGENT_SESSION_DIR
 * is deliberately NOT stripped - it is the user's own session-folder choice,
 * which the CLI honours and lookups follow (sessionDirOverride).
 */
const SHARED_ENV_KEYS_TO_REMOVE = ['PI_CODING_AGENT_DIR', 'PI_CONFIG_DIR', 'PI_PROFILE'];

export function createPiCompatibleProvider(config: PiCompatibleProviderConfig) {
  // Per-provider state: the factory runs once per wrapper module, so this is
  // that provider's module-level state. Keyed by UI session id, dropped on
  // session exit and on provider stop (module-map-governance `teardown`).
  // This one Map is the governance-reviewed collection for all three
  // Pi-compatible providers (module-map-governance.test.ts): it is indented,
  // so the scanner deliberately does not list it, and its `teardown` bound is
  // the factory's own two drops — onSessionExited per key, cleanup() on quit
  // (main.ts calls every provider's cleanup).
  const launchStates = new Map<string, PiCompatibleLaunchState>();
  const binaryCache = { path: null as string | null };
  const envKeysToRemove = [...SHARED_ENV_KEYS_TO_REMOVE, ...(config.extraEnvKeysToRemove ?? [])];

  return class PiCompatibleProvider implements CliProvider {
    /** @internal Test-only: reset the cached binary path. */
    static resetBinaryCache(): void {
      binaryCache.path = null;
    }

    readonly meta: CliProviderMeta = {
      id: config.id,
      displayName: config.displayName,
      binaryName: config.binaryName,
      capabilities: {
        sessionResume: true,
        costTracking: false,
        contextWindow: false,
        hookStatus: false,
        configReading: config.mcpConfigDir !== undefined,
        shiftEnterNewline: false,
        pendingPromptTrigger: 'startup-arg',
        systemPromptInjection: true,
        profiles: true,
        selfTitles: true,
        polledStatus: true,
        ...(config.planModeArg ? { planModeArg: config.planModeArg } : {}),
      },
      defaultContextWindowSize: 200_000,
    };

    resolveBinaryPath(): string {
      return resolveBinary(config.binaryName, binaryCache);
    }

    // Row 17: spawn-lane twin — the cold path spawns `which` (and
    // `npm prefix -g` on Windows); sync that blocked main in front of every
    // first Pi/Pi-Bolt/OMP spawn of a launch.
    resolveBinaryPathAsync(): Promise<string> {
      return resolveBinaryAsync(config.binaryName, binaryCache);
    }

    validatePrerequisites(): boolean {
      return validateBinaryExists(config.binaryName);
    }

    // PA-01: async twin so boot can probe every provider concurrently.
    validatePrerequisitesAsync(): Promise<boolean> {
      return validateBinaryExistsAsync(config.binaryName);
    }

    buildEnv(sessionId: string, baseEnv: Record<string, string>, opts?: { configDir?: string; pathEnv?: string }): Record<string, string> {
      const env = { ...baseEnv };
      env.PATH = opts?.pathEnv ?? getFullPath();
      // Host-side hook block (per-host providers plan §3): the merged on-host
      // hooks read the FineVibe session id from this var. Inert on a local
      // launch — none of these CLIs has a local hook system.
      env.FINEVIBE_SESSION_ID = sessionId;
      // Strip inherited profile/storage selectors case-insensitively so the
      // pinned profile (below) is the single effective identity: a native
      // profile or relocated dir in the user's global environment must not
      // silently repoint the child away from the tree FineVibe tracks.
      for (const key of envKeysToRemove) removeEnvKey(env, key);
      if (opts?.configDir) {
        // Pi's equivalent of CLAUDE_CONFIG_DIR — relocates the whole agent dir
        // (Pi-Bolt shares the tree; OMP honors the same variable).
        env.PI_CODING_AGENT_DIR = opts.configDir;
      }
      // The per-tab report file the session-report extension appends to.
      const sessionDir = launchStates.get(sessionId)?.sessionDir ?? launchSessionDir(config.id, sessionId);
      env[SESSION_REPORT_ENV] = sessionReportPath(sessionDir);
      return env;
    }

    buildArgs(opts: { sessionId: string; cliSessionId: string | null; isResume: boolean; extraArgs: string; initialPrompt?: string; systemPrompt?: string; noSession?: boolean }): string[] {
      const args: string[] = [];
      const state = launchStates.get(opts.sessionId);
      const sessionDir = state?.sessionDir ?? launchSessionDir(config.id, opts.sessionId);
      // No `--session-dir`: the CLI writes to its own default store (or the
      // user's override). The extension reports which transcript is this
      // tab's; an explicit `-e` loads even under `--no-extensions`.
      args.push('-e', ensureSessionReportExtension());
      if (opts.isResume && opts.cliSessionId) {
        // Resume the exact transcript: the resolved path when it is still on
        // disk (the CLI appends to it in place), else the bare id, which the
        // CLI resolves in its default store for this cwd.
        args.push(config.resumeFlag, state?.resumeTarget ?? opts.cliSessionId);
      } else if (opts.noSession) {
        // Ephemeral run (lead review): the CLI's store is what its resume
        // pickers list, so a hidden run must write no transcript there.
        // Verified on pi 1.7.0 and omp 18.12.6 (todos plan P1e).
        args.push('--no-session');
      }
      if (opts.extraArgs) {
        args.push(...tokenizeArgs(opts.extraArgs));
      }
      if (opts.systemPrompt) {
        args.push('--append-system-prompt', systemPromptArg(opts.systemPrompt, sessionDir));
      }
      if (opts.initialPrompt) {
        // All three take the initial prompt as a positional message arg.
        args.push(opts.initialPrompt);
      }
      return args;
    }

    // None of these CLIs has a hook system — nothing to install or tear down.
    async installHooks(): Promise<void> {}

    installStatusScripts(): void {}

    cleanup(): void {
      config.watcher.stop();
      launchStates.clear();
    }

    reinstallSettings(): void {}

    async getConfig(_projectPath: string, configDir?: string): Promise<ProviderConfig> {
      const empty: ProviderConfig = { mcpServers: [], agents: [], skills: [], commands: [] };
      if (!config.mcpConfigDir) {
        // The provider's config is a format ProviderConfig cannot surface
        // (OMP's config.yml) — report an empty config rather than guess.
        return empty;
      }
      // Pi's settings.json only carries display prefs (theme, quietStartup, …);
      // its MCP servers live in mcp.json — the only config the ProviderConfig
      // shape can surface. Read it from the pinned profile's own agent tree:
      // falling back to the default dir for a profiled project would surface a
      // different login's servers, tokens included.
      const mcpPath = path.join(config.mcpConfigDir(configDir ? path.resolve(configDir) : undefined), 'mcp.json');
      try {
        const raw = JSON.parse(await fs.promises.readFile(mcpPath, 'utf-8'));
        const servers = raw?.mcpServers;
        if (!servers || typeof servers !== 'object') return empty;
        const mcpServers: McpServer[] = Object
          .entries(servers as Record<string, unknown>)
          // A null/malformed entry must not throw and wipe the valid ones.
          .filter(([, cfg]) => typeof cfg === 'string' || (cfg !== null && typeof cfg === 'object'))
          .map(([name, cfg]) => ({
            name,
            url: serverUrl(cfg),
            status: 'configured',
            scope: 'user',
            filePath: mcpPath,
          }));
        return { ...empty, mcpServers };
      } catch {
        return empty;
      }
    }

    getShiftEnterSequence(): string | null {
      return null;
    }

    validateSettings(): SettingsValidationResult {
      // Nothing to validate — no hooks, no status line.
      return { statusLine: 'finevibe', hooks: 'complete', hookDetails: {} };
    }

    // No hook system reports the session id: the session-report extension
    // does. The watcher adopts whatever this tab's report names - the CLI's
    // own transcript in its default store - and follows `/new` / `/clear`.
    onSessionStarted(sessionId: string, cwd: string, _win: BrowserWindow, configDir?: string): void {
      const sessionDir = launchSessionDir(config.id, sessionId);
      launchStates.set(sessionId, { sessionDir, knownCliId: null, resumeTarget: null });
      ensureLaunchSessionDir(sessionDir);
      writeLaunchSessionMeta(sessionDir, { providerId: config.id, cwd, configDir, createdAt: new Date().toISOString() });
      config.watcher.start();
      config.watcher.registerPending(sessionId, cwd, configDir, { sessionDir });
    }

    // A resumed session already knows its cli id, so it is seeded as an
    // ADOPTED entry (known id + its existing transcript path). The report the
    // resumed CLI writes at startup names the same file (no re-adoption); a
    // later `/clear` reports a new one, which is adopted.
    onSessionResumed(sessionId: string, cwd: string, _win: BrowserWindow, configDir: string | undefined, cliSessionId: string, opts?: { sourceSessionDir?: string }): void {
      const sessionDir = launchSessionDir(config.id, sessionId);
      // Where the resumed conversation lives: the CLI's own store first
      // (every launch since the move, plus legacy transcripts already copied
      // there, P4). A row launched before the move whose transcript is still
      // only in its source tab's launch dir (FineVibe used to pass
      // `--session-dir`) is copied into the store now, so the resume appends
      // to the store copy; the legacy file is the fallback when the copy fails.
      // A tab restored at startup keeps its UI id, so its own launch dir can
      // be the legacy dir too: both are legacy candidates, never shadowing
      // the store.
      const inStore = this.getTranscriptPath(cliSessionId, cwd, configDir);
      const legacyFile = inStore
        ? null
        : [opts?.sourceSessionDir, sessionDir]
          .filter((d): d is string => !!d)
          .map((d) => findTranscriptPathInFlatDir(d, cliSessionId, cwd))
          .find((f): f is string => !!f) ?? null;
      const copied = legacyFile && config.copiesLegacyTranscripts
        ? copyLegacyTranscriptSync(legacyFile, path.dirname(config.sessionsRoot(configDir)), config.readsSettingsSessionDir)
        : null;
      const adoptedFile = inStore ?? copied ?? legacyFile;
      launchStates.set(sessionId, { sessionDir, knownCliId: cliSessionId, resumeTarget: adoptedFile ?? cliSessionId });
      ensureLaunchSessionDir(sessionDir);
      writeLaunchSessionMeta(sessionDir, { providerId: config.id, cwd, configDir, createdAt: new Date().toISOString() });
      config.watcher.start();
      config.watcher.registerPending(sessionId, cwd, configDir, { sessionDir, knownCliId: cliSessionId, adoptedFile: adoptedFile ?? undefined });
    }

    onSessionExited(sessionId: string): void {
      launchStates.delete(sessionId);
      config.watcher.unregister(sessionId);
    }

    /** The id a resumed launch was started with (null on a fresh launch). */
    getLaunchCliSessionId(sessionId: string): string | null {
      return launchStates.get(sessionId)?.knownCliId ?? null;
    }

    getTranscriptPath(cliSessionId: string, projectPath: string, configDir?: string, sessionDir?: string): string | null {
      // `sessionDir` is either the folder the watcher saw the transcript in
      // (a CLI store folder: checked first, it is the cheap exact hit) or one
      // of FineVibe's legacy launch dirs. A legacy dir is checked LAST: once
      // its transcript is copied into the store (P4) the store copy is the
      // live one, and the legacy file is a stale snapshot.
      const legacyDir = sessionDir !== undefined
        && path.dirname(path.resolve(sessionDir)) === path.resolve(launchSessionBaseDir(config.id));
      if (sessionDir && !legacyDir) {
        const inDir = findTranscriptPathInFlatDir(sessionDir, cliSessionId, projectPath);
        if (inDir) return inDir;
      }
      // The CLI's default store. A pinned profile's configDir relocates the
      // agent tree: the scan runs under <configDir>/sessions. The P2-113
      // renderer gate lives at the IPC boundary (ipc-handlers), not here -
      // every main-side caller threads a configDir it resolved from app state.
      const inStore = findTranscriptPathSync(config.sessionsRoot, cliSessionId, projectPath, configDir);
      if (inStore) return inStore;
      // The user's own session-folder override (flat, shared by every
      // project, so the header cwd must match).
      const override = this.sessionDirOverride(configDir, projectPath);
      const inOverride = override ? findTranscriptPathInFlatDir(override, cliSessionId, projectPath, true) : null;
      if (inOverride) return inOverride;
      return legacyDir && sessionDir ? findTranscriptPathInFlatDir(sessionDir, cliSessionId, projectPath) : null;
    }

    /** The user's session-folder override for this agent dir, if any. */
    sessionDirOverride(configDir: string | undefined, cwd: string | undefined): string | undefined {
      return sessionDirOverride(path.dirname(config.sessionsRoot(configDir)), cwd, config.readsSettingsSessionDir);
    }

    /** The CLI's own session name from a resolved transcript path. */
    readSessionTitle(transcriptPath: string): string | null {
      return config.readTitle(transcriptPath);
    }

    /**
     * Derive the session's status from a resolved transcript path (no hooks).
     * The merged transcript-sync resolves the path once via
     * getTranscriptPath() and polls this for polledStatus providers.
     */
    readSessionStatus(transcriptPath: string): CliSessionStatus | null {
      return readTranscriptStatusSync(transcriptPath);
    }

    /**
     * The CLI's own explanation of an abnormal exit, from the trailing
     * `session_exit` entry of a resolved transcript path. The pty:create exit
     * callback reads this on a non-zero exit before the session is torn down,
     * so the renderer can surface why the CLI died.
     */
    readSessionExitReason(transcriptPath: string): SessionExitReason | null {
      return readSessionExitReasonSync(transcriptPath);
    }

    async discoverTranscripts(signal?: AbortSignal): Promise<TranscriptDiscovery> {
      const scan = new TranscriptDiscoveryScan();
      // The default agent dir plus every profile's config dir, so global search
      // surfaces transcripts created under an isolated profile. Each root
      // carries its profileId (undefined = default) so resume can reopen
      // against the right config dir. A root whose scan throws (other than
      // "root missing") marks the pass incomplete (P2-70).
      if (config.discoverSharedRoots) {
        for (const [root, profileId] of collectProfileRoots(config.id, config.sessionsRoot(), 'sessions')) {
          if (signal?.aborted) break;
          await scan.collect(root, async () => {
            scan.descriptors.push(...await scanTranscriptSessionsRoot(root, profileId, signal));
          });
        }
        // The user's session-folder override (flat), when one is set globally.
        const override = this.sessionDirOverride(undefined, undefined);
        if (override && !signal?.aborted) {
          await scan.collect(override, async () => {
            scan.descriptors.push(...await scanFlatSessionDir(override, undefined, signal));
          });
        }
      }
      // Plus every per-launch dir this app created before the move to the CLI
      // default store (flat layout; P0 keeps any dir holding a transcript).
      // A dir whose transcripts were copied into the store (P4 marker) is
      // skipped: the store copy is the one listed.
      // The sidecar carries each dir's profile.
      // Async sweep + mtime-keyed meta cache (PA-19): the sidecar is written
      // once at launch, so per-search re-reads were pure overhead.
      for (const { dir: sessionDir, mtimeMs } of await listLaunchSessionDirs(launchSessionBaseDir(config.id))) {
        if (signal?.aborted) break;
        if (isLaunchDirCopied(sessionDir)) continue;
        const meta = await readLaunchSessionMetaCached(sessionDir, mtimeMs);
        const profileId = profileIdForConfigDir(config.id, meta?.configDir);
        await scan.collect(sessionDir, async () => {
          scan.descriptors.push(...await scanFlatSessionDir(sessionDir, profileId, signal));
        });
      }
      return scan.result();
    }

    /**
     * One pass of the P4 copy: legacy launch-dir transcripts into the CLI
     * store, for the provider's own base dir. Idempotent (main.ts runs it at
     * boot); null for a provider that keeps its legacy dirs in place (OMP).
     */
    async copyLegacyTranscripts(): Promise<LegacyCopyResult | null> {
      if (!config.copiesLegacyTranscripts) return null;
      return copyLegacyLaunchTranscripts(
        launchSessionBaseDir(config.id),
        (configDir) => path.dirname(config.sessionsRoot(configDir)),
        config.readsSettingsSessionDir,
      );
    }

    async indexTranscript(transcriptPath: string): Promise<{ text: string; cwd: string }> {
      return indexCompatibleTranscript(transcriptPath);
    }
  };
}

/** Flatten one mcp.json server entry to the display string ProviderConfig carries. */
function serverUrl(cfg: unknown): string {
  if (typeof cfg === 'string') return cfg;
  const c = cfg as { url?: unknown; command?: unknown; args?: unknown };
  if (typeof c.url === 'string' && c.url) return c.url;
  return [typeof c.command === 'string' ? c.command : undefined,
    ...(Array.isArray(c.args) ? c.args.filter((a): a is string => typeof a === 'string') : [])]
    .filter(Boolean).join(' ');
}
