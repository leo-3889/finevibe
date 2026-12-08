import { Terminal } from '@xterm/xterm';
import { attachWin32TerminalKeys, unlatchWin32Key } from './win32-terminal-keys.js';
import { isWin } from '../platform.js';
import { getTerminalTheme } from '../terminal-theme.js';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { initSession, removeSession } from '../session-activity.js';
import { markFreshSession } from '../session-insights.js';
import { removeSession as removeCostSession, formatTokens, getCost, type CostInfo } from '../session-cost.js';
import { removeSession as removeContextSession, getContext, getContextSeverity, type ContextWindowInfo } from '../session-context.js';
import { getRateLimits, formatResetIn, type LimitKey, type LimitWindow } from '../account-rate-limits.js';
import type { ProviderId } from '../types.js';
import { getProviderCapabilities } from '../provider-availability.js';
import { appState } from '../state.js';
import { composeLeadLaunch } from '../state/session-factory.js';
import { TERMINAL_MAC_OPTION_IS_META, TERMINAL_SCROLLBACK } from './terminal-shared.js';
import { openExternal } from '../open-external.js';
import { FilePathLinkProvider, GithubLinkProvider } from './terminal-link-provider.js';
import { attachAltScreenWheelScroll } from './terminal-wheel-scroll.js';
import { attachClipboardCopyHandler, attachCopyOnSelect, attachFileDropHandler, attachImagePasteHandler, attachMouseForwardingGate, collapseArmedTextareaOnContextMenu, createResizeCoalescer, initTerminalRenderer, wrapBracketedPaste , releaseTerminalRenderer, writeWithBackpressure} from './terminal-utils.js';
import { showTerminalContextMenu } from './terminal-context-menu.js';
import { attachHoverCard } from './hover-card.js';
import { forwardResize } from '../sharing/share-manager.js';
import { destroySearchBar } from './search-bar.js';

interface TerminalInstance {
  terminal: Terminal;
  fitAddon: FitAddon;
  searchAddon: SearchAddon;
  element: HTMLDivElement;
  sessionId: string;
  projectPath: string;
  cliSessionId: string | null;
  providerId: ProviderId;
  args: string;
  envVars: string;
  /** Resolved profile config dir (CLAUDE_CONFIG_DIR), or undefined for the default ~/.claude. */
  configDir?: string;
  /** Source row's UI session id when this pane resumes a FineVibe launch:
   * main resolves the transcript in that launch's exclusive dir. */
  resumeSourceSessionId?: string;
  isResume: boolean;
  wasResumed: boolean;
  spawned: boolean;
  /** True only once `pty:create` has resolved, i.e. main has a PTY registered
   * for this session. `spawned` is set BEFORE the await (it guards re-entry),
   * so anything that writes to the PTY must gate on this flag. */
  ptyReady: boolean;
  exited: boolean;
  pendingPrompt: string | null;
  pendingSystemPrompt: string | null;
  pendingPromptTimer: ReturnType<typeof setTimeout> | null;
  /** `cols`x`rows` last sent to the PTY, so a no-op fit doesn't make the CLI redraw. */
  lastSize: string | null;
  /**
   * Peak output-token count seen this session, used to render a stable "out"
   * figure. Claude's `context_window.total_output_tokens` is per-turn, not
   * cumulative — it ramps up while a response streams (2 → … → final) and
   * resets low at each new turn. Holding the peak keeps the rail from
   * flickering down to a tiny number on every turn boundary.
   */
  peakOutputTokens: number;
  /**
   * The usage-limits segment, cached across cost ticks: the cost cluster is
   * rebuilt on nearly every statusLine payload, while the limits only change
   * when the account's data or the preference does (see refreshCostDisplays).
   */
  limitsSeg: HTMLElement | null;
  limitsStale: boolean;
}

const instances = new Map<string, TerminalInstance>();

// Row 121 trace gates (mirror of pty-manager RESIZE_TRACE; the renderer is a
// sandboxed world with no process.env, so the global flag is the injection
// point — same idiom as __FINEVIBE_CLIPBOARD_TIMING__, terminal-utils.ts).
function resizeTraceOn(): boolean {
  return (globalThis as { __FINEVIBE_RESIZE_TRACE__?: boolean }).__FINEVIBE_RESIZE_TRACE__ === true;
}

/** Pending xterm write-buffer depth (H2 probe). xterm INTERNAL: -1 when the
 * private layout moves in a future version. */
function writeQueueDepth(terminal: Terminal): number {
  // SAFETY: probe of xterm's private write-buffer shape; every hop is
  // optional-chained and the Array.isArray guard returns -1 on any drift,
  // so a wrong-shape guess can never dereference garbage.
  const core = (terminal as unknown as { _core?: { _writeBuffer?: { _writeBuffer?: unknown[] } } })._core?._writeBuffer?._writeBuffer;
  return Array.isArray(core) ? core.length : -1;
}
let focusedSessionId: string | null = null;

export function createTerminalPane(
  sessionId: string,
  projectPath: string,
  cliSessionId: string | null,
  isResume: boolean = false,
  args: string = '',
  providerId: ProviderId = 'claude',
  projectId?: string,
  envVars: string = '',
  configDir?: string,
  resumeSourceSessionId?: string
): TerminalInstance {
  if (instances.has(sessionId)) {
    return instances.get(sessionId)!;
  }

  const element = document.createElement('div');
  element.className = 'terminal-pane hidden';
  element.dataset.sessionId = sessionId;

  const xtermWrap = document.createElement('div');
  xtermWrap.className = 'xterm-wrap';
  element.appendChild(xtermWrap);

  const statusBar = document.createElement('div');
  statusBar.className = 'session-status-bar';
  const contextIndicator = document.createElement('div');
  contextIndicator.className = 'context-indicator';
  const costDisplay = document.createElement('div');
  costDisplay.className = 'cost-display';
  const caps = getProviderCapabilities(providerId);
  // The `$0.0000` placeholder is painted below by updateCostDisplay, which owns this
  // node's DOM — the two must not render the profile label differently.
  costDisplay.classList.toggle('hidden', caps?.costTracking === false);
  contextIndicator.classList.toggle('hidden', caps?.contextWindow === false);
  statusBar.appendChild(contextIndicator);
  statusBar.appendChild(costDisplay);
  element.appendChild(statusBar);

  const terminal = new Terminal({
    theme: getTerminalTheme(appState.preferences.theme ?? 'dark'),
    fontSize: 14,
    fontFamily: "'JetBrains Mono', 'Fira Code', 'SF Mono', Menlo, monospace",
    scrollback: TERMINAL_SCROLLBACK,
    macOptionIsMeta: TERMINAL_MAC_OPTION_IS_META,
    cursorBlink: true,
    allowProposedApi: true,
    linkHandler: {
      activate: (event, uri) => {
        if (event.metaKey || event.ctrlKey) {
          void openExternal(uri);
        }
      },
    },
  });

  const fitAddon = new FitAddon();
  terminal.loadAddon(fitAddon);

  const searchAddon = new SearchAddon();
  terminal.loadAddon(searchAddon);

  terminal.loadAddon(new WebLinksAddon((event, url) => {
    if (event.metaKey || event.ctrlKey) {
      void openExternal(url);
    }
  }));

  const writeToPty = (data: string) => window.finevibe.pty.write(sessionId, data);
  // Local Windows PTY: ConPTY advertises win32-input-mode (`?9001h`) as the
  // first output bytes at spawn, before this parser exists — latch it at
  // creation so Escape never goes out as a bare ESC to the armed ConPTY.
  const handleWin32Key = attachWin32TerminalKeys(terminal, writeToPty, { latchKey: sessionId, latched: isWin });
  // ConPTY eats a VT-native app's mouse modes, so a fullscreen TUI (pi-bolt,
  // Claude CLI) never gets wheel reports: xterm's alt-screen fallback turns each
  // notch into an Up/Down arrow and the CLI browses prompt history instead of
  // scrolling the log. Send the wheel reports the terminal would have sent.
  attachAltScreenWheelScroll(terminal, writeToPty);

  // Send CSI u encoding for Shift+Enter so Claude CLI treats it as newline
  attachClipboardCopyHandler(terminal, (e) => {
    const handled = handleWin32Key(e);
    if (handled !== undefined) return handled;
    if (e.shiftKey && e.key === 'Enter') {
      if (e.type === 'keydown') window.finevibe.pty.write(sessionId, '\x1b[13;2u');
      e.preventDefault();
      return false;
    }
  }, writeToPty);
  attachImagePasteHandler(terminal, element, writeToPty);

  const instance: TerminalInstance = {
    terminal,
    fitAddon,
    searchAddon,
    element,
    sessionId,
    projectPath,
    cliSessionId,
    providerId,
    args,
    envVars,
    configDir,
    resumeSourceSessionId,
    isResume,
    wasResumed: isResume,
    spawned: false,
    ptyReady: false,
    exited: false,
    pendingPrompt: null,
    pendingSystemPrompt: null,
    pendingPromptTimer: null,
    lastSize: null,
    peakOutputTokens: 0,
    limitsSeg: null,
    limitsStale: true,
  };

  instances.set(sessionId, instance);

  // Paint the rail. A store with a silent `restore*` seeder has to be *pulled* by any
  // consumer that builds its DOM lazily — a push-only consumer is only correct if its DOM
  // provably predates every event, and this one does not. Without the pull a resumed
  // session keeps an empty (CSS `:empty` → hidden) meter indefinitely: `setContextData`
  // dedupes on identical values and a resume reports exactly what was persisted at quit,
  // so `onContextChange` never fires. Cost would self-heal on its own (its dedupe includes
  // the ticking duration), but goes through the same call so `updateCostDisplay` stays the
  // single renderer of this node — it paints the `$0.0000` placeholder when cost is null.
  updateCostDisplay(sessionId, getCost(sessionId));
  const restoredContext = getContext(sessionId);
  if (restoredContext) updateContextDisplay(sessionId, restoredContext);

  // Register file path link provider for Cmd+Click
  if (projectId) {
    terminal.registerLinkProvider(new FilePathLinkProvider(projectId, projectPath, terminal));
  }

  // Register GitHub #123 link provider
  // P2-22: the async getRemoteUrl resolves after destroyTerminal may already
  // have disposed this terminal (or createTerminalPane replaced it). Register
  // only while the map still holds THIS instance - xterm-6 tolerates it, but
  // a provider on a disposed terminal is a dead closure holding the tree.
  window.finevibe.git.getRemoteUrl(projectPath).then((repoUrl) => {
    if (repoUrl && instances.get(sessionId)?.terminal === terminal) {
      terminal.registerLinkProvider(new GithubLinkProvider(repoUrl, terminal));
    }
  });

  // Handle user input → PTY
  terminal.onData((data) => {
    window.finevibe.pty.write(sessionId, data);
  });

  // Focus tracking. Capture phase: under a mouse-grabbing TUI the gated
  // selection path stopPropagation()s at xterm's element, so a bubble
  // listener on this pane would never fire.
  element.addEventListener('mousedown', () => {
    setFocused(sessionId);
  }, true);
  // Use onKey (real keystrokes only), NOT onData: onData also fires for
  // terminal-generated responses to query escape sequences (e.g. cursor-position
  // reports under CLAUDE_CODE_NO_FLICKER=1), which would otherwise steal focus
  // back to the terminal on every frame.
  terminal.onKey(() => {
    if (focusedSessionId !== sessionId) {
      setFocused(sessionId);
    }
  });

  attachFileDropHandler(terminal, element, writeToPty, () => instance.ptyReady && !instance.exited);
  // NOTE: the mouse-forwarding gate is NOT attached here - _selectionService
  // is constructed inside terminal.open(), and attaching earlier is a silent
  // no-op (row 60 regressed exactly this way in production for months). It
  // lives in attachToContainer(), right after open().

  // pi-bolt et al. enable SGR mouse reporting (1006): xterm forwards the
  // right-mousedown as an escape report via triggerDataEvent(report, true),
  // which fires onUserInput and clears the selection before contextmenu fires
  // — Copy opened greyed out. Snapshot the selection in the capture phase
  // (this wrap is an ancestor of xterm's element, so this runs first).
  let selectionAtRightMousedown = '';
  xtermWrap.addEventListener('mousedown', (e) => {
    // ctrl+click synthesizes a button-0 contextmenu; any other press clears the
    // snapshot so an abandoned right-click can't enable a stale Copy later.
    if (e.button === 2 || (e.button === 0 && e.ctrlKey)) selectionAtRightMousedown = terminal.getSelection();
    else selectionAtRightMousedown = '';
  }, true);
  xtermWrap.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    const snapshot = selectionAtRightMousedown;
    selectionAtRightMousedown = '';
    showTerminalContextMenu(e.clientX, e.clientY, terminal, writeToPty, snapshot);
  });

  return instance;
}

export function getTerminalInstance(sessionId: string): TerminalInstance | undefined {
  return instances.get(sessionId);
}

export function applyThemeToAllTerminals(theme: 'dark' | 'light'): void {
  const termTheme = getTerminalTheme(theme);
  for (const instance of instances.values()) {
    instance.terminal.options.theme = termTheme;
  }
}

export function setPendingPrompt(sessionId: string, prompt: string): void {
  const instance = instances.get(sessionId);
  if (instance) {
    instance.pendingPrompt = prompt;
  }
}

export function setPendingSystemPrompt(sessionId: string, prompt: string): void {
  const instance = instances.get(sessionId);
  if (instance) {
    instance.pendingSystemPrompt = prompt;
  }
}

export function injectTextIntoRunningSession(sessionId: string, text: string): boolean {
  const instance = instances.get(sessionId);
  if (!instance || !instance.spawned || instance.exited) return false;
  window.finevibe.pty.write(sessionId, wrapBracketedPaste(instance.terminal, text));
  return true;
}

export function injectPromptIntoRunningSession(sessionId: string, prompt: string): boolean {
  if (!injectTextIntoRunningSession(sessionId, prompt)) return false;
  window.finevibe.pty.write(sessionId, '\r');
  return true;
}

function clearPendingPromptTimer(instance: TerminalInstance): void {
  if (instance.pendingPromptTimer) {
    clearTimeout(instance.pendingPromptTimer);
    instance.pendingPromptTimer = null;
  }
}


export async function spawnTerminal(sessionId: string): Promise<void> {
  const instance = instances.get(sessionId);
  if (!instance || instance.spawned) return;

  instance.spawned = true;
  instance.exited = false;

  // Remove any exit overlay
  const overlay = instance.element.querySelector('.terminal-exit-overlay');
  if (overlay) overlay.remove();

  if (!instance.isResume) {
    markFreshSession(sessionId);
  }
  initSession(sessionId);
  let initialPrompt: string | undefined;
  if (instance.pendingPrompt && getProviderCapabilities(instance.providerId)?.pendingPromptTrigger === 'startup-arg') {
    initialPrompt = instance.pendingPrompt;
  }
  let systemPrompt: string | undefined;
  if (instance.pendingSystemPrompt) {
    systemPrompt = instance.pendingSystemPrompt;
  }
  // Lead charter injection (team-lead-persona-plan M1): the single spawn choke
  // point, so every provider launch in an enabled-lead project carries the
  // charter and an absent/disabled lead costs zero argv delta.
  const lead = appState.findSessionWithProject(sessionId)?.project.lead;
  try {
    const launch = composeLeadLaunch({
      lead,
      systemPromptInjection: getProviderCapabilities(instance.providerId)?.systemPromptInjection === true,
      systemPrompt,
      initialPrompt,
    });
    // The queued prompts are consumed here, not above: an oversize-charter
    // refusal must leave them intact for the overlay's Retry spawn.
    if (launch.initialPrompt) instance.pendingPrompt = null;
    if (launch.systemPrompt) instance.pendingSystemPrompt = null;
    // Trailing arg: the source row's UI session id for a resume of a
    // FineVibe launch - main resolves the transcript in that launch's
    // exclusive dir (non-Pi providers: main ignores it).
    await window.finevibe.pty.create(sessionId, instance.projectPath, instance.cliSessionId, instance.isResume, instance.args, instance.providerId, launch.initialPrompt, launch.systemPrompt, instance.envVars, instance.configDir, instance.resumeSourceSessionId);
  } catch (err) {
    // pty:create rejected (missing binary, ConPTY failure, provider spawn
    // error). Callers fire spawnTerminal un-awaited, so a throw here becomes
    // an unhandled rejection and the tab sits blank with no explanation.
    instance.spawned = false;
    instance.ptyReady = false;
    removeSession(sessionId);
    const failOverlay = document.createElement('div');
    failOverlay.className = 'terminal-exit-overlay';
    const box = document.createElement('div');
    box.className = 'terminal-exit-message';
    const line = document.createElement('div');
    line.textContent = `Failed to start session: ${err instanceof Error ? err.message : String(err)}`;
    const retry = document.createElement('button');
    retry.className = 'respawn-btn';
    retry.textContent = 'Retry';
    retry.addEventListener('click', () => void spawnTerminal(sessionId));
    box.appendChild(line);
    box.appendChild(retry);
    failOverlay.appendChild(box);
    instance.element.appendChild(failOverlay);
    return;
  }
  // From here main has a registered PTY. Before this line `spawned` was
  // already true while `pty:create` was suspended (Copilot awaits a hook
  // install), and a file dropped into the pane was written to nothing.
  instance.ptyReady = true;
  instance.isResume = true; // subsequent spawns (e.g. Restart Session) should resume

  // Callers fire this un-awaited and fit the pane immediately after, so that fit
  // can reach the main process while `pty:create` is still suspended (Copilot
  // awaits a hook install before registering the PTY) — `resizePty` drops a
  // resize for a session it has never heard of. The PTY also starts at the
  // hardcoded spawn default, not at whatever the previous one was sized to. So
  // forget the memo and re-fit now that a PTY definitely exists.
  instance.lastSize = null;
  fitTerminal(sessionId);
}

/**
 * Put a pane in `container`, opening xterm into it on first attach.
 *
 * Idempotent by design: a pane already in `container` is left alone, because
 * `appendChild` on a node that is already a child removes and re-inserts it —
 * which blurs whatever is focused inside (the Cmd+F find bar lives in the pane,
 * see `search-bar.ts`) and collapses an in-progress selection. `renderLayout()`
 * runs on every `session-changed`, so a render that changed nothing must touch
 * nothing. DOM order among the panes laid out together is corrected separately,
 * by `ensurePaneOrder` in `split-layout.ts`.
 */
export function attachToContainer(sessionId: string, container: HTMLElement): void {
  const instance = instances.get(sessionId);
  if (!instance) return;

  const xtermWrap = instance.element.querySelector('.xterm-wrap')!;
  if (!xtermWrap.querySelector('.xterm')) {
    container.appendChild(instance.element);
    instance.terminal.open(xtermWrap as HTMLElement);

    attachCopyOnSelect(instance.terminal);
    collapseArmedTextareaOnContextMenu(instance.terminal);
    initTerminalRenderer(instance.terminal);
    // After open(), or it no-ops (see the note in createTerminal): plain-left
    // drag must stay a LOCAL selection even under SGR-mouse TUIs (rows 60/69).
    attachMouseForwardingGate(instance.terminal);
  } else if (instance.element.parentElement !== container) {
    container.appendChild(instance.element);
  }
}

export function showPane(sessionId: string, split: boolean): void {
  const instance = instances.get(sessionId);
  if (!instance) return;
  instance.element.classList.remove('hidden');
  if (split) {
    instance.element.classList.add('split');
  } else {
    instance.element.classList.remove('split');
  }
}

export function hideAllPanes(): void {
  for (const [, instance] of instances) {
    instance.element.classList.add('hidden');
    instance.element.classList.remove('swarm-dimmed', 'swarm-unread');
  }
}

export function fitTerminal(sessionId: string): void {
  const instance = instances.get(sessionId);
  if (!instance || instance.element.classList.contains('hidden')) return;

  try {
    instance.fitAddon.fit();
    const { cols, rows } = instance.terminal;
    // Row 121 trace (see pty-manager.ts RESIZE_TRACE): a fit with queue>0 is
    // a synchronous grid change landing AHEAD of queued writes (H2); cols:2/
    // rows:1 is the minimized-window geometry (H5). The _core write-buffer
    // probe is an xterm INTERNAL — future xterm versions report -1
    // (ponytail: accepted, the grid fields are the payload).
    if (resizeTraceOn()) {
      const wrap = instance.element.querySelector('.xterm-wrap');
      console.log(`[fv-resize] ${JSON.stringify({ ev: 'fit', sid: sessionId, cols, rows, lastSize: instance.lastSize, parentH: wrap ? wrap.clientHeight : -1, queue: writeQueueDepth(instance.terminal), t: Date.now() })}`);
    }
    // renderLayout() ends in a fitAllVisible(), and a redundant resize makes the
    // CLI redraw underneath an in-progress selection.
    const size = `${cols}x${rows}`;
    if (size === instance.lastSize) return;
    instance.lastSize = size;
    window.finevibe.pty.resize(sessionId, cols, rows);
    // S3-02 host side: the pane resize leg ended at the local PTY — remote
    // guests were laid out to a geometry the host no longer has (the
    // share-manager onResize hook existed, nothing called it).
    // broadcastResize is a no-op for sessions that are not shared.
    forwardResize(sessionId, cols, rows);
  } catch {
    // Element not yet visible
  }
}

export function fitAllVisible(): void {
  for (const [sessionId, instance] of instances) {
    if (!instance.element.classList.contains('hidden')) {
      fitTerminal(sessionId);
    }
  }
}

// Row 121: the coalesced twin of fitAllVisible, for the resize STORMS only —
// the window `resize` listener (split-layout) and the shell-panel height drag
// (project-terminal), which fire for as long as the pointer moves. fitAllVisible
// itself stays immediate: it is the settled-geometry primitive (renderLayout
// tail = tab switch / show pane, first attach, spawn, drag end), and a 300 ms
// lag there is a visible blank pane.
const fitAllVisibleCoalescer = createResizeCoalescer(fitAllVisible);

export function scheduleFitAllVisible(): void {
  fitAllVisibleCoalescer.schedule();
}

export function getSearchAddon(sessionId: string): SearchAddon | undefined {
  return instances.get(sessionId)?.searchAddon;
}

export function getFocusedSessionId(): string | null {
  return focusedSessionId;
}

export function setFocused(sessionId: string): void {
  focusedSessionId = sessionId;

  // Only move DOM focus if it's currently on a session terminal (or nothing).
  // This prevents stealing focus from the project terminal panel, modals, etc.
  //
  // It deliberately does NOT try to spare the Cmd+F find bar, which lives *inside*
  // the pane (search-bar.ts) and so is indistinguishable from the terminal here.
  // That is `focusPane` in split-layout.ts's job: a render the user didn't ask for
  // never reaches this function at all.
  const activeEl = document.activeElement;
  const shouldFocusTerminal =
    !activeEl ||
    activeEl === document.body ||
    !!activeEl.closest('.terminal-pane');

  for (const [id, instance] of instances) {
    if (id === sessionId) {
      instance.element.classList.add('focused');
      if (shouldFocusTerminal) {
        instance.terminal.focus();
      }
    } else {
      instance.element.classList.remove('focused');
    }
  }
}

export function handlePtyData(sessionId: string, data: string): void {
  const instance = instances.get(sessionId);
  if (instance) {
    // Row 121 trace: `cols/rows` here is the grid the chunk lands in — any
    // value differing from the last accepted resize for this sid is the
    // spawn-vs-pane geometry gap (H1); buf:'alternate' marks the
    // never-reflows amplifier (H3).
    if (resizeTraceOn()) {
      console.log(`[fv-resize] ${JSON.stringify({ ev: 'data', sid: sessionId, bytes: data.length, cols: instance.terminal.cols, rows: instance.terminal.rows, buf: instance.terminal.buffer.active.type, queue: writeQueueDepth(instance.terminal), t: Date.now() })}`);
    }
    // OPEN-24: backpressure-gated write - survives xterm's 5e7-char discard
    // throw and asks main to pause the PTY when the queue runs deep.
    writeWithBackpressure(instance.terminal, sessionId, data);
  }
}

export function destroyTerminal(sessionId: string): void {
  const instance = instances.get(sessionId);
  if (!instance) return;

  // S3-08: Cmd+F registers a bar keyed by session id (searchBars map,
  // search-bar.ts) holding DOM + xterm search backend + live results
  // subscription; session ids are fresh UUIDs, so a bar left behind here is
  // retained for the renderer's whole lifetime — per CLOSED TAB. Every
  // other pane owner (closeShell, destroyAllShells) calls destroySearchBar;
  // this pane was the outlier. Run it before dispose(): clearing
  // decorations touches the live terminal.
  destroySearchBar(sessionId);
  clearPendingPromptTimer(instance);
  window.finevibe.pty.kill(sessionId);
  releaseTerminalRenderer(instance.terminal);
  instance.terminal.dispose();
  instance.element.remove();
  instances.delete(sessionId);
  // C2R-13: the win32-input-mode latch is keyed by this session id (attach
  // site line ~131); ids are fresh UUIDs, so the latch must die with the
  // pane or the set grows one string per closed Windows PTY.
  unlatchWin32Key(sessionId);
  // A destroyed pane must not stay "focused": the rail and the keyboard
  // routing read this id to decide where a paste/keystroke belongs.
  if (focusedSessionId === sessionId) focusedSessionId = null;
  removeSession(sessionId);
  removeCostSession(sessionId);
  removeContextSession(sessionId);
}

function showStatusBar(instance: TerminalInstance): void {
  const bar = instance.element.querySelector('.session-status-bar');
  if (bar) bar.classList.remove('hidden');
}

/**
 * Display name of the profile backing this session, or null when there is only a single
 * (implicit) profile for the provider and the label would be noise. Keyed off the
 * session's `configDir` — the exact dir threaded into the PTY spawn — so the label can
 * never disagree with the config the running session actually uses. No matching dir
 * (undefined → base ~/.claude) is labeled "Default".
 */
function resolveProfileName(providerId: ProviderId, configDir?: string): string | null {
  const providerProfiles = appState.profiles.filter((p) => p.providerId === providerId);
  if (providerProfiles.length <= 1) return null;
  const profile = configDir ? providerProfiles.find((p) => p.configDir === configDir) : undefined;
  return profile?.name ?? 'Default';
}

/**
 * Account a pane's plan usage limits belong to: provider plus the profile's
 * config dir, the exact dir threaded into the PTY spawn ('' = the provider's
 * default dir). The provider keeps a non-Claude pane on a default dir from
 * showing the default Claude login's numbers.
 */
function accountKeyOf(instance: TerminalInstance): string {
  return `${instance.providerId}:${instance.configDir ?? ''}`;
}

/** The usage-limits account of a session this module owns, else null. */
export function rateLimitAccountKey(sessionId: string): string | null {
  const instance = instances.get(sessionId);
  return instance ? accountKeyOf(instance) : null;
}

/**
 * Re-render open panes' cost clusters from their last known cost, including a
 * fresh usage-limits segment. All panes after a profile or preference change;
 * only `accountKey`'s panes after its limits change (they are per account).
 */
export function refreshCostDisplays(accountKey?: string): void {
  for (const instance of instances.values()) {
    if (getProviderCapabilities(instance.providerId)?.costTracking === false) continue;
    if (accountKey !== undefined && accountKeyOf(instance) !== accountKey) continue;
    instance.limitsStale = true;
    updateCostDisplay(instance.sessionId, getCost(instance.sessionId));
  }
}

/** Rail colour state shared by the context meter and the limit bars (same 70/90 cut-offs). */
function railSeverity(pct: number): 'ok' | 'warn' | 'crit' {
  const severity = getContextSeverity(pct);
  return severity === 'critical' ? 'crit' : severity === 'warning' ? 'warn' : 'ok';
}

function span(className: string, text?: string): HTMLSpanElement {
  const el = document.createElement('span');
  el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

/** Append `nodes` to `parent` with a `·` between each. */
function appendDotted(parent: HTMLElement, nodes: HTMLElement[]): void {
  nodes.forEach((node, i) => {
    if (i > 0) parent.appendChild(span('ssl-dot', '·'));
    parent.appendChild(node);
  });
}

const LIMIT_LABELS: Record<LimitKey, { short: string; long: string }> = {
  five_hour: { short: '5h', long: '5-hour limit' },
  seven_day: { short: '7d', long: '7-day limit' },
  spend_limit: { short: 'spend', long: 'Spend limit' },
};

function formatUsd(n: number): string {
  return `$${Math.round(n).toLocaleString()}`;
}

/** `$271 / $500` for a gateway spend window that carries dollars, else null. */
function spendText(w: LimitWindow, sep: string): string | null {
  return w.usedUsd !== undefined && w.limitUsd !== undefined ? `${formatUsd(w.usedUsd)}${sep}${formatUsd(w.limitUsd)}` : null;
}

function usageLimitsTooltip(accountKey: string): string {
  return getRateLimits(accountKey).map((w) => {
    const pct = `${Math.round(w.usedPercentage)}%`;
    const spend = spendText(w, ' of ');
    const used = spend ? `${spend} (${pct})` : `${pct} used`;
    const reset = w.resetsAt !== undefined ? ` · resets in ${formatResetIn(w.resetsAt)}` : '';
    return `${LIMIT_LABELS[w.key].long}: ${used}${reset}`;
  }).join('\n');
}

/**
 * Plan usage limits segment: `5h ▬ 42% · 7d ▬ 18%` (or `spend ▬ $271 / $500`).
 * Null when the preference is off or Claude sent no live windows for this
 * account (API-key logins, before any tab's first reply), so the segment and
 * its rule disappear. Its hover card text is built when the card opens so the
 * reset countdown is current; the node survives cost ticks (see `limitsSeg`).
 */
function buildUsageLimits(accountKey: string): HTMLElement | null {
  if (appState.preferences.showUsageLimits === false) return null;
  const windows = getRateLimits(accountKey);
  if (windows.length === 0) return null;

  const seg = span('ssl-limits seg');
  appendDotted(seg, windows.map((w) => {
    const lim = span('ssl-lim');
    lim.dataset.sev = railSeverity(w.usedPercentage);
    const mini = span('ssl-mini');
    const fill = span('ssl-mini-fill');
    fill.style.width = `${w.usedPercentage}%`;
    mini.appendChild(fill);
    lim.append(
      span('ssl-lim-key', LIMIT_LABELS[w.key].short),
      mini,
      span('ssl-lim-val', spendText(w, ' / ') ?? `${Math.round(w.usedPercentage)}%`),
    );
    return lim;
  }));
  // The app's hover card, not a native `title`, which never showed on this segment.
  // Text is built when the card opens, so the reset countdown is current.
  attachHoverCard(seg, () => usageLimitsTooltip(accountKey));
  return seg;
}

/** One node of the status rail: a text segment reconciled in place, or a prebuilt
 * node (the usage-limits segment) carried over by identity. */
type RailSegment = { className: string; textContent: string } | { element: HTMLElement };

export function updateCostDisplay(sessionId: string, cost: CostInfo | null): void {
  const instance = instances.get(sessionId);
  if (!instance) return;
  if (getProviderCapabilities(instance.providerId)?.costTracking === false) return;
  const el = instance.element.querySelector('.cost-display') as HTMLElement | null;
  if (!el) return;

  // `total_output_tokens` is per-turn and regresses at each turn boundary;
  // hold the session peak so the displayed "out" only ever ratchets up.
  if (cost) instance.peakOutputTokens = Math.max(instance.peakOutputTokens, cost.totalOutputTokens);
  const outTokens = instance.peakOutputTokens;

  // Reconcile the rail's right cluster in place: [usage limits] | [profile pill]
  // · [model] · [cost] | [in/out]. Separators are only inserted between segments
  // that are actually present.
  // Children that match by position and class are reused, so unchanged segments
  // keep their node identity across the ~1/s cost ticks (a full rebuild churned
  // the DOM on every tick).
  // Rebuilt only when refreshCostDisplays marks it stale, never on a cost tick:
  // it carries a hover listener and a reset countdown that must survive them.
  if (instance.limitsStale) {
    instance.limitsSeg = buildUsageLimits(accountKeyOf(instance));
    instance.limitsStale = false;
  }
  const textSegments: { className: string; textContent: string }[] = [];
  const profileName = resolveProfileName(instance.providerId, instance.configDir);
  if (profileName) textSegments.push({ className: 'ssl-pill', textContent: profileName });
  if (cost?.model) textSegments.push({ className: 'ssl-model seg', textContent: cost.model });
  textSegments.push({ className: 'ssl-cost seg', textContent: `$${(cost?.totalCostUsd ?? 0).toFixed(4)}` });

  const desired: RailSegment[] = [];
  if (instance.limitsSeg) {
    // A separate cluster, so a rule rather than the dots between the rest.
    desired.push({ element: instance.limitsSeg }, { className: 'ssl-vrule', textContent: '' });
  }
  textSegments.forEach((seg, i) => {
    if (i > 0) desired.push({ className: 'ssl-dot', textContent: '·' });
    desired.push(seg);
  });
  if (cost && (cost.totalInputTokens > 0 || outTokens > 0)) {
    desired.push({ className: 'ssl-vrule', textContent: '' });
    desired.push({
      className: 'ssl-io seg',
      textContent: `${formatTokens(cost.totalInputTokens)} in / ${formatTokens(outTokens)} out`,
    });
  }

  const existing = Array.from(el.children) as HTMLElement[];
  const next: HTMLElement[] = [];
  desired.forEach((d, i) => {
    if ('element' in d) {
      next.push(d.element);
      return;
    }
    const node = existing[i];
    if (node && node.className === d.className) {
      if (node.textContent !== d.textContent) node.textContent = d.textContent;
      next.push(node);
    } else {
      const fresh = document.createElement('span');
      fresh.className = d.className;
      fresh.textContent = d.textContent;
      next.push(fresh);
    }
  });
  // Touch only what changed: keep the common prefix (index 0 is the usage-limits
  // segment when present) and re-append from the first divergence. This runs on
  // nearly every statusLine payload, and detaching the segment under the pointer
  // — via replaceChildren() or a re-append — cancels the hover card it opened.
  let shared = 0;
  while (shared < next.length && shared < existing.length && existing[shared] === next[shared]) shared++;
  for (const node of existing.slice(shared)) node.remove();
  for (const node of next.slice(shared)) el.appendChild(node);

  if (cost && (cost.totalInputTokens > 0 || outTokens > 0)) {
    const durationSec = (cost.totalDurationMs / 1000).toFixed(1);
    const apiDurationSec = (cost.totalApiDurationMs / 1000).toFixed(1);
    el.title = `Cache read: ${formatTokens(cost.cacheReadTokens)} · Cache create: ${formatTokens(cost.cacheCreationTokens)} · Duration: ${durationSec}s · API: ${apiDurationSec}s`;
  } else {
    el.title = '';
  }
  showStatusBar(instance);
}

export function updateContextDisplay(sessionId: string, info: ContextWindowInfo): void {
  const instance = instances.get(sessionId);
  if (!instance) return;
  if (getProviderCapabilities(instance.providerId)?.contextWindow === false) return;
  const el = instance.element.querySelector('.context-indicator') as HTMLElement | null;
  if (!el) return;

  // Lazily build the rail's left cluster once (graphical meter + % + tokens),
  // then update values in place so the meter width can transition smoothly.
  let fill = el.querySelector('.ssl-meter-fill') as HTMLElement | null;
  if (!fill) {
    el.replaceChildren();
    const label = document.createElement('span');
    label.className = 'ssl-label';
    label.textContent = 'Context';
    const meter = document.createElement('div');
    meter.className = 'ssl-meter';
    fill = document.createElement('div');
    fill.className = 'ssl-meter-fill';
    meter.appendChild(fill);
    const pctEl = document.createElement('span');
    pctEl.className = 'ssl-pct';
    const tokEl = document.createElement('span');
    tokEl.className = 'ssl-tok';
    el.append(label, meter, pctEl, tokEl);
  }

  const pct = Math.min(Math.round(info.usedPercentage), 100);
  fill.style.width = `${pct}%`;
  (el.querySelector('.ssl-pct') as HTMLElement).textContent = `${pct}%`;
  (el.querySelector('.ssl-tok') as HTMLElement).textContent = formatTokens(info.totalTokens);
  el.title = `${info.totalTokens.toLocaleString()} / ${info.contextWindowSize.toLocaleString()} tokens`;

  // Context-fill state drives the meter hue (iris → amber → red) on the whole bar.
  const state = railSeverity(pct);
  const bar = instance.element.querySelector('.session-status-bar') as HTMLElement | null;
  if (bar) bar.dataset.state = state;

  showStatusBar(instance);
}
