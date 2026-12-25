// Remote terminal pane — xterm.js instance with no backing PTY,
// receiving data from a WebRTC data channel (P2P session sharing).

import { Terminal } from '@xterm/xterm';
import { getTerminalTheme } from '../terminal-theme.js';
import { FitAddon } from '@xterm/addon-fit';
import type { ShareMode } from '../../shared/sharing-types.js';
import { appState } from '../state.js';
import { attachClipboardCopyHandler, attachCopyOnSelect, attachMouseForwardingGate, initTerminalRenderer , releaseTerminalRenderer, showTerminalRenderer, writeWithBackpressure } from './terminal-utils.js';
import { attachWin32TerminalKeys, unlatchWin32Key } from './win32-terminal-keys.js';
import { showTerminalContextMenu } from './terminal-context-menu.js';
import { TERMINAL_MAC_OPTION_IS_META, TERMINAL_SCROLLBACK } from './terminal-shared.js';
import { t } from '../i18n.js';

interface RemoteTerminalInstance {
  terminal: Terminal;
  fitAddon: FitAddon;
  element: HTMLDivElement;
  sessionId: string;
  mode: ShareMode;
}

const instances = new Map<string, RemoteTerminalInstance>();

export function createRemoteTerminalPane(
  sessionId: string,
  mode: ShareMode,
  cols: number,
  rows: number,
  onInput: (data: string) => void,
): RemoteTerminalInstance {
  if (instances.has(sessionId)) {
    return instances.get(sessionId)!;
  }

  const element = document.createElement('div');
  element.className = 'terminal-pane hidden';
  element.dataset.sessionId = sessionId;

  const xtermWrap = document.createElement('div');
  xtermWrap.className = 'xterm-wrap';
  element.appendChild(xtermWrap);

  // Status bar showing remote session info
  const statusBar = document.createElement('div');
  statusBar.className = 'session-status-bar remote-status-bar';
  const modeLabel = document.createElement('div');
  modeLabel.className = 'remote-mode-label';
  modeLabel.textContent = mode === 'readonly' ? t('remoteTerminal.modeReadonly') : t('remoteTerminal.modeReadwrite');
  const disconnectBtn = document.createElement('button');
  disconnectBtn.className = 'remote-disconnect-btn';
  disconnectBtn.textContent = t('remoteTerminal.disconnect');
  disconnectBtn.addEventListener('click', () => {
    // Import dynamically to avoid circular dependency
    import('../sharing/share-manager.js').then(({ disconnectRemoteSession }) => {
      disconnectRemoteSession(sessionId);
    });
  });
  statusBar.appendChild(modeLabel);
  statusBar.appendChild(disconnectBtn);
  element.appendChild(statusBar);
  // Copy / Select all / Paste on right-click, same as local panes. Read-only
  // panes get a write function that drops everything: the menu's Paste must
  // not reach a peer's PTY through a viewer.
  // Snapshot the selection at right-mousedown (capture phase, before xterm
  // runs): with SGR mouse reporting (pi-bolt) xterm forwards the right-click
  // as a report, which fires onUserInput and clears the selection before the
  // contextmenu event — without the snapshot Copy opens greyed out.
  let selectionAtRightMousedown = '';
  element.addEventListener('mousedown', (e: MouseEvent) => {
    // ctrl+click synthesizes a button-0 contextmenu; any other press clears the
    // snapshot so an abandoned right-click can't enable a stale Copy later.
    if (e.button === 2 || (e.button === 0 && e.ctrlKey)) selectionAtRightMousedown = terminal.getSelection();
    else selectionAtRightMousedown = '';
  }, true);
  element.addEventListener('contextmenu', (e: MouseEvent) => {
    e.preventDefault();
    const snapshot = selectionAtRightMousedown;
    selectionAtRightMousedown = '';
    showTerminalContextMenu(
      e.clientX,
      e.clientY,
      terminal,
      mode === 'readwrite' ? onInput : () => {},
      snapshot,
    );
  });
  const terminal = new Terminal({
    theme: getTerminalTheme(appState.preferences.theme ?? 'dark'),
    fontSize: 14,
    fontFamily: "'JetBrains Mono', 'Fira Code', 'SF Mono', Menlo, monospace",
    scrollback: TERMINAL_SCROLLBACK,
    macOptionIsMeta: TERMINAL_MAC_OPTION_IS_META,
    cursorBlink: mode === 'readwrite',
    allowProposedApi: true,
    disableStdin: mode === 'readonly',
    cols,
    rows,
  });

  const fitAddon = new FitAddon();
  terminal.loadAddon(fitAddon);

  // Handle user input — only in readwrite mode
  if (mode === 'readwrite') {
    terminal.onData((data) => {
      onInput(data);
    });
    // The guest pane renders the host's PTY output, so the host's ConPTY
    // win32-input-mode (?9001h) arrives here through writeRemoteData; while it
    // is armed, a bare ESC forwarded to the host stalls in ConPTY's parser and VT
    // arrows split into text. Encode the affected keys as INPUT_RECORDs. The
    // host OS is unknown, so the pane latches only on a real ?9001h sighting —
    // keyed by session id, so a guest pane re-created on a live host session
    // starts encoded (a re-attached xterm cannot re-arm ConPTY, and the mode
    // never comes back off). macOS/Linux hosts never emit mode 9001: inert.
    const handleWin32Key = attachWin32TerminalKeys(terminal, onInput, { latchKey: `remote:${sessionId}` });
    // Rows 92/70 follow-up: this pane had ONLY the win32 encoder, so on a mac
    // the Edit-menu chords came back dead (the menu hands Cmd+C/X/Z/A to the
    // renderer and xterm writes no byte for a meta-only chord) and Ctrl+Shift+C
    // copied nothing from a guest pane. Same wiring as the local panes
    // (terminal-pane.ts / project-terminal.ts): the encoder rides along as the
    // `extend` handler, because xterm keeps ONE custom key handler — the last
    // attach wins, so both chords must live behind this single call.
    attachClipboardCopyHandler(terminal, handleWin32Key, onInput);
  }

  const instance: RemoteTerminalInstance = {
    terminal,
    fitAddon,
    element,
    sessionId,
    mode,
  };

  instances.set(sessionId, instance);
  return instance;
}

export function getRemoteTerminalInstance(sessionId: string): RemoteTerminalInstance | undefined {
  return instances.get(sessionId);
}

/** Idempotent — see `attachToContainer` in `terminal-pane.ts` for why that matters. */
export function attachRemoteToContainer(sessionId: string, container: HTMLElement): void {
  const instance = instances.get(sessionId);
  if (!instance) return;

  const xtermWrap = instance.element.querySelector('.xterm-wrap')!;
  if (!xtermWrap.querySelector('.xterm')) {
    container.appendChild(instance.element);
    instance.terminal.open(xtermWrap as HTMLElement);
    attachCopyOnSelect(instance.terminal);
    attachMouseForwardingGate(instance.terminal);

    initTerminalRenderer(instance.terminal);
  } else if (instance.element.parentElement !== container) {
    container.appendChild(instance.element);
  }
}

export function showRemotePane(sessionId: string, split: boolean): void {
  const instance = instances.get(sessionId);
  if (!instance) return;
  instance.element.classList.remove('hidden');
  showTerminalRenderer(instance.terminal);
  if (split) {
    instance.element.classList.add('split');
  } else {
    instance.element.classList.remove('split');
  }
}

export function hideAllRemotePanes(): void {
  for (const [, instance] of instances) {
    instance.element.classList.add('hidden');
    instance.element.classList.remove('swarm-dimmed', 'swarm-unread');
  }
}

export function writeRemoteData(sessionId: string, data: string): void {
  const instance = instances.get(sessionId);
  if (instance) {
    // OPEN-24 consumer guard. sessionId is null on purpose: a P2P guest pane
    // has no local PTY for main to pause - the peer is the producer and is
    // not gateable from here.
    writeWithBackpressure(instance.terminal, null, data);
  }
}
/**
 * S3-02: apply a host-driven resize. The protocol (sharing-types resize),
 * the host sender (peer-host) and the guest API (peer-guest onResize) all
 * existed, but the join flow registered no onResize handler and this module
 * exported no resize — the guest pane stayed frozen at join-time cols, so
 * host window/split resizes re-wrapped every incoming line and garbled
 * full-screen TUI output for the rest of the session.
 */
export function resizeRemoteTerminal(sessionId: string, cols: number, rows: number): void {
  const instance = instances.get(sessionId);
  if (!instance) return;
  try {
    instance.terminal.resize(cols, rows);
  } catch {
    // xterm throws when the element is detached mid-teardown.
  }
}

export function showRemoteEndOverlay(sessionId: string): void {
  const instance = instances.get(sessionId);
  if (!instance) return;

  // Don't add duplicate overlays
  if (instance.element.querySelector('.terminal-exit-overlay')) return;

  const overlay = document.createElement('div');
  overlay.className = 'terminal-exit-overlay';
  overlay.innerHTML = `
    <div class="exit-message">
      <span>Remote session ended</span>
    </div>
  `;
  instance.element.appendChild(overlay);
}

export function applyThemeToAllRemoteTerminals(theme: 'dark' | 'light'): void {
  const termTheme = getTerminalTheme(theme);
  for (const instance of instances.values()) {
    instance.terminal.options.theme = termTheme;
  }
}

export function destroyRemoteTerminal(sessionId: string): void {
  const instance = instances.get(sessionId);
  if (!instance) return;

  releaseTerminalRenderer(instance.terminal);
  instance.terminal.dispose();
  // C2R-13: release this session's mode-9001 latch entry (the attach above keys
  // it `remote:<sessionId>`), otherwise every shared pane viewed by this
  // renderer leaves a permanent entry in the module-level set.
  unlatchWin32Key(`remote:${sessionId}`);
  instance.element.remove();
  instances.delete(sessionId);
}

export function _resetForTesting(): void {
  for (const [sessionId] of instances) {
    destroyRemoteTerminal(sessionId);
  }
  instances.clear();
}
