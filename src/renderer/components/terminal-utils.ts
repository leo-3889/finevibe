import type { Terminal } from '@xterm/xterm';
import { WebglAddon } from '@xterm/addon-webgl';
import { shortcutManager, canonicalAlnumKey } from '../shortcuts.js';
import { isMac, isWin } from '../platform.js';
import { appState } from '../state.js';
import type { ClipboardSource } from '../../shared/types.js';
import { FILE_PATH_DRAG_TYPE, NATIVE_FILES_DRAG_TYPE } from '../drag-types.js';
import { showAlertBanner } from './alert-banner.js';
import { rlog } from '../log.js';

type ExtraKeyHandler = (e: KeyboardEvent) => boolean | undefined;

// Renderer gate for the P0 paste-bench timing probes. The renderer is a
// sandboxed Browser World with no process.env, so the preload/devtools
// injection point is the global flag; the process.env form keeps the same
// gate usable under vitest's node env.
function clipboardTimingOn(): boolean {
  const g = globalThis as { __FINEVIBE_CLIPBOARD_TIMING__?: boolean; process?: { env?: Record<string, string | undefined> } };
  return g.__FINEVIBE_CLIPBOARD_TIMING__ === true || g.process?.env?.FINEVIBE_CLIPBOARD_TIMING === '1';
}

// Renderer gate for the WebGL escape hatch (same injection idiom as
// clipboardTimingOn: the renderer is a sandboxed Browser World with no
// process.env). GPU/compositor glyph garbling is diagnosed by re-rendering the
// pane with the DOM renderer: set the flag in devtools and spawn a new pane.
function domRendererForced(): boolean {
  const g = globalThis as { __FINEVIBE_DOM_RENDERER__?: boolean; process?: { env?: Record<string, string | undefined> } };
  return g.__FINEVIBE_DOM_RENDERER__ === true || g.process?.env?.FINEVIBE_DOM_RENDERER === '1';
}

/**
 * Row 121: cadence for the resize STORM paths (window resize, panel-height
 * drag). A SIGWINCH is a race with the TUI's in-flight frame: the CLI computes
 * its layout at the OLD column count, the winsize change lands mid-write, and
 * the redraw paints into the new grid — the owner's pi-bolt screenshot
 * (spaced-out chrome glyphs + a blank band above it). rAF coalescing
 * (C2R-18) only thins that to one resize per animation frame, i.e. ~60
 * SIGWINCH/s for as long as the pointer moves.
 *
 * Leading edge + trailing coalesce: the FIRST resize runs synchronously (a
 * single window drag, a maximize, a panel show must look instant), the rest of
 * the burst collapses into ONE trailing run at the settled geometry. A long
 * drag therefore lands ~1 resize per 300 ms instead of per frame.
 *
 * Deliberately NOT for the settled-geometry fits (first attach, tab switch /
 * show pane, drag END) — those call the fit directly; a 300 ms lag there is a
 * visible blank pane.
 */
export const RESIZE_COALESCE_MS = 300;

export interface ResizeCoalescer {
  /** Storm entry: leading-edge run if armed, (re)arm the trailing timer. */
  schedule(): void;
  /** Settled geometry: run now, drop any pending trailing run, re-arm. */
  flush(): void;
}

export function createResizeCoalescer(run: () => void, delayMs = RESIZE_COALESCE_MS): ResizeCoalescer {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let armed = true;
  return {
    schedule() {
      if (armed) {
        armed = false;
        run();
      }
      // The trailing run is kept even after a leading-edge run: the leading fit
      // reads geometry mid-gesture, and the trailing guarantee is what puts the
      // FINAL size on the wire. The `lastSize` memo in fitTerminal()/
      // fitActiveShell() makes the no-change case a local fit, not a resize.
      // Throttle (not debounce): during a continuous burst the timer keeps
      // its original deadline, so a long drag lands ~1 fit per window. A
      // debounce would fire only after the pointer stops and stretch xterm
      // across the whole gesture.
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        armed = true;
        run();
      }, delayMs);
    },
    flush() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      armed = true;
      run();
    },
  };
}

// Wraps text in bracketed-paste escapes when the shell has the mode enabled,
// so it's delivered as a paste rather than character-by-character input.
// ---- OPEN-24: PTY write backpressure ---------------------------------------
//
// xterm v6's WriteBuffer throws synchronously once pending data crosses 5e7
// chars ("write data discarded, use flow control to avoid losing data"); the
// throw escaped handlePtyData as an uncaught renderer error and the pane's
// output died silently. Two layers:
//
//   producer gate - pending chars crossing FLOW_PAUSE_CHARS ask main to
//     pause() the PTY (node-pty 1.1.0; owner-validated against ConPTY:
//     0 B/s paused vs 150-240 kB/s unpaused). onWriteParsed - the drain
//     signal - sends resume() once the buffer falls under FLOW_RESUME_CHARS.
//   consumer guard - try/catch around terminal.write so a throw can never
//     escape as an uncaught error. xterm discards the data either way, so
//     the gate is the real fix; this only makes the loss visible.
//
// Thresholds: pause at 8 MiB of chars = ~1/6 of xterm's 50 M-char discard
// limit, ~0.5 s of the coalescer's maximum output (64 KiB / 4 ms = 16 MiB/s),
// and small enough that the post-pause drain finishes in ~1-2 s. Resume at
// 1 MiB gives 8:1 hysteresis so the gate cannot flap on a steady stream.
//
// Deadlock guarantee: a pause is only ever sent when the terminal exposes
// onWriteParsed and the drain subscription was installed - the event that
// sends the resume. ipcRenderer.send preserves order, so pause-then-resume
// arrives in order. If the drain listener cannot be installed the gate stays
// OFF (today's behaviour) and only the consumer guard applies. A pane that is
// destroyed while paused has its PTY killed with it (destroyTerminal /
// closeShell), so no orphan stays paused.

export const FLOW_PAUSE_CHARS = 8 * 1024 * 1024;
export const FLOW_RESUME_CHARS = 1 * 1024 * 1024;

interface WriteFlowState {
  paused: boolean;
  parsedSub: { dispose(): void } | null;
}

// Keyed by Terminal: entries die with their terminal, so no cap is needed
// (a module-level Map would owe one to module-map-governance).
const writeFlowStates = new WeakMap<Terminal, WriteFlowState>();

/**
 * Pending chars in xterm's write buffer - the exact counter the 5e7 discard
 * throw compares (`WriteBuffer._pendingData`, reset on every full drain).
 * SAFETY: probe of xterm's private shape; every hop is optional-chained and
 * the typeof guard returns -1 on any drift, so a wrong-shape guess can never
 * dereference garbage. -1 means "unmeasurable" - callers must not gate on it.
 */
export function pendingWriteChars(terminal: Terminal): number {
  const wb = (terminal as unknown as {
    _core?: { _writeBuffer?: { _pendingData?: unknown } };
  })._core?._writeBuffer;
  return wb && typeof wb._pendingData === 'number' ? wb._pendingData : -1;
}

function sendFlow(sessionId: string | null, paused: boolean): void {
  // Remote (P2P guest) panes have no local PTY to gate - the peer cannot be
  // paused from here, so the consumer guard is their only layer.
  if (sessionId === null) return;
  // Optional call: test stubs (and any pre-setFlowControl bridge) lack it.
  window.finevibe.pty?.setFlowControl?.(sessionId, paused);
}

function requestFlow(terminal: Terminal, sessionId: string | null, paused: boolean): void {
  const state = writeFlowStates.get(terminal);
  if (!state) return;
  if (state.paused === paused) return;
  if (paused) {
    // Deadlock guarantee: never pause without an installed drain listener
    // that will send the resume. Missing onWriteParsed => gate stays off.
    if (!terminal.onWriteParsed) return;
    state.paused = true;
    state.parsedSub = terminal.onWriteParsed(() => {
      const chars = pendingWriteChars(terminal);
      // -1 (shape drift) must not resume-on-unknown; the drain listener is
      // re-armed on the next measurable write instead.
      if (chars >= 0 && chars < FLOW_RESUME_CHARS) {
        state.paused = false;
        state.parsedSub?.dispose();
        state.parsedSub = null;
        sendFlow(sessionId, false);
      }
    });
    sendFlow(sessionId, true);
  } else {
    state.paused = false;
    state.parsedSub?.dispose();
    state.parsedSub = null;
    sendFlow(sessionId, false);
  }
}

/**
 * The single write path for PTY-fed terminals (OPEN-24). Writes `data`, then
 * gates the producer on pending chars and survives an xterm throw: logged
 * through rlog (the existing renderer error path), never rethrown.
 */
export function writeWithBackpressure(terminal: Terminal, sessionId: string | null, data: string): void {
  let state = writeFlowStates.get(terminal);
  if (!state) {
    state = { paused: false, parsedSub: null };
    writeFlowStates.set(terminal, state);
  }
  try {
    terminal.write(data);
  } catch (err) {
    // xterm discards the data either way; log loudly so the pane's output
    // never dies silently, and force the producer gate on.
    rlog('error', `[terminal] xterm write discarded (backpressure overflow), session ${sessionId ?? 'remote'}:`, err);
    requestFlow(terminal, sessionId, true);
    return;
  }
  const chars = pendingWriteChars(terminal);
  if (chars >= FLOW_PAUSE_CHARS) requestFlow(terminal, sessionId, true);
}

const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';

/** Text that carries the end-of-paste code would close the paste early, and
 * everything after it would reach the CLI as typed keys. Repeated, because
 * removing one code can join the pieces of another. */
function stripPasteCodes(text: string): string {
  let out = text;
  for (let prev = ''; out !== prev;) {
    prev = out;
    out = out.replace(/(?:\x1b\[|\x9b)20[01]~/g, '');
  }
  return out;
}

/** The same guard for a paste xterm wrapped itself (plain-text paste): it
 * arrives as one `onData` string with the codes at both ends. */
export function cleanXtermPaste(data: string): string {
  if (!data.startsWith(PASTE_START) || !data.endsWith(PASTE_END) || data.length < PASTE_START.length + PASTE_END.length) return data;
  return PASTE_START + stripPasteCodes(data.slice(PASTE_START.length, -PASTE_END.length)) + PASTE_END;
}

/** `force`: the CLI is still starting and has not switched the mode on yet. Bare
 * text would submit a several-line prompt line by line. */
export function wrapBracketedPaste(terminal: Terminal, text: string, force = false): string {
  // `modes` is public API in @xterm/xterm 6.0.0 (xterm.d.ts:863, same read as
  // terminal-wheel-scroll.ts): the live SM/DECSET flags, no cast needed.
  return force || terminal.modes.bracketedPasteMode ? PASTE_START + stripPasteCodes(text) + PASTE_END : text;
}

// The byte a terminal receives for Ctrl+V (⌘V delivered as Ctrl+V): DC1.
const CTRL_V = '\x16';

// The Ctrl-equivalent byte each mac Edit chord becomes in the PTY — the same
// bytes a win/linux terminal sends for the same physical key: Ctrl+A
// beginning-of-line, Ctrl+C SIGINT, Ctrl+X the emacs C-x prefix (readline's
// kill-line is C-x C-k; 0x18 alone only arms the prefix), Ctrl+Z suspend.
// Looked up through `canonicalAlnumKey`, NOT `e.key`: a Cyrillic layout reports
// the key as 'с'/'а'/'х' and the chord would miss (row 92 follow-up).
const MAC_CHORD_BYTES: Record<string, string> = { a: '\x01', c: '\x03', x: '\x18', z: '\x1a' };

/**
 * Quote a filesystem path for the shell owning the PTY. Unquoted paths with
 * spaces reached the prompt as separate arguments — dropping `My File.pdf`
 * typed two tokens every provider reads as two missing files.
 * POSIX: single quotes, embedded `'` escaped as '\''; single quotes have no
 * toggle, so an embedded `"` rides through safely — the branch is sound.
 * Windows: double quotes, trailing `\` before the closing quote doubled so it
 * cannot swallow it. A path containing `"` is refused (null): cmd.exe toggles
 * its quoted state on every `"` and honours no escape for it, so `\"` CLOSES
 * the quoted region and leaves everything after it live — the old escape made
 * `x"y & calc.exe` arm `& calc.exe` on the command line. The spawn path
 * rejects quote-bearing arguments outright for the same reason
 * (main/pty-manager.ts, quoteArgForCmdExe); this quoter refuses the shape the
 * spawn path rejects (P1-20).
 */
export function quoteShellPath(p: string): string | null {
  if (p === '') return "''";
  if (!/[\s"'\\`$!*[\]?{}()&#|;<>=^~]/.test(p)) return p;
  if (isWin) {
    if (p.includes('"')) return null;
    let s = p;
    if (/\\$/.test(s)) s += '\\';
    return `"${s}"`;
  }
  return `'${p.replace(/'/g, `'\\''`)}'`;
}

/**
 * Quote a whole path list for one PTY write, splitting off what the shell
 * cannot carry: a refused path never reaches the prompt.
 */
function quotePathsForPty(paths: string[]): { text: string; refused: string[] } {
  const accepted: string[] = [];
  const refused: string[] = [];
  for (const p of paths) {
    const quoted = quoteShellPath(p);
    if (quoted === null) refused.push(p);
    else accepted.push(quoted);
  }
  return { text: accepted.join(' '), refused };
}

// The drop/paste twin of the spawn path's rejection (P1-20): a path cmd.exe
// cannot carry is refused, not injected. Surfaced the way live panes surface
// every other refusal — the pane alert banner.
// P4: the 8 Mi character text bound is a real content cut — the pane says
// so, the way it surfaces every other paste-path refusal (8 Mi = the plan's
// ~8 MiB, counted in UTF-16 characters).
function showTextTruncationNotice(): void {
  showAlertBanner({
    className: 'insight-alert-info',
    icon: '\u26A0',
    message:
      'Clipboard text is larger than the 8 Mi paste limit: only the first 8 Mi characters were sent.',
  });
}
function showQuoteRejection(paths: string[]): void {
  showAlertBanner({
    className: 'insight-alert-info',
    icon: '\u26A0',
    message:
      'Cannot pass a path containing a double quote through the Windows shell: ' +
      'cmd.exe has no escape for a literal quote. Refused: ' +
      paths.map((p) => `"${p}"`).join(', '),
  });
}

/**
 * Paths a drag carried: an internal file-tree drag holds the path outright, a
 * native OS drag (Explorer/Finder) exposes File objects whose real path the
 * preload resolves. Providers take attachments as paths, so the pane injects the
 * joined paths as if the user had typed them.
 */
function collectDroppedPaths(dt: DataTransfer | null): string[] {
  if (!dt) return [];
  const internal = dt.getData(FILE_PATH_DRAG_TYPE);
  if (internal) return [internal];
  const paths: string[] = [];
  for (const file of dt.files) {
    const path = window.finevibe.fs.getDroppedFilePath(file);
    if (path) paths.push(path);
  }
  return paths;
}

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

/**
 * Paths for pasted files. A file copied from Explorer/Finder already has a
 * filesystem path; a screenshot is an in-memory blob with none, so its bytes go to
 * main and come back as a temp path. Either way the PTY receives path text — the
 * same string a drop injects, and the only attachment shape all six providers read.
 */
async function pathsForPastedFiles(files: File[]): Promise<string[]> {
  const paths: string[] = [];
  for (const file of files) {
    const realPath = window.finevibe.fs.getDroppedFilePath(file);
    if (realPath) {
      paths.push(realPath);
      continue;
    }
    if (!file.type.startsWith('image/')) continue;
    const saved = await window.finevibe.clipboard.saveImage(await readAsDataUrl(file));
    if (saved) paths.push(saved);
  }
  return paths;
}

type PasteOutcome = 'files' | 'text' | 'passthrough' | 'empty';

/**
 * Paste into a running terminal, for every flavor the clipboard carries.
 *
 * - Files — a native paste event's file objects (screenshots, copied pictures,
 *   Explorer/Finder file copies) and main's file list (browser, macOS and Linux
 *   copies) — become path text, mirroring the drop handler so every provider
 *   takes them as attachments.
 * - Text is sent wrapped in bracketed paste; a rich-text copy with no plain text
 *   sends its markup source.
 * - A flavor neither side translates forwards a literal Ctrl+V so the CLI runs its
 *   own clipboard handling — in a plain terminal it would receive the keystroke;
 *   an empty clipboard sends nothing.
 *
 * `data` is a native paste event's DataTransfer — the paste route on all
 * three platforms since P1 (Windows Ctrl+V included). There, text is left to
 * xterm, which writes the clipboard string itself: only files need
 * intervention, and an event that carries nothing usable falls through to
 * main's read — the per-platform fallback for file lists Chromium does not
 * forward. Without `data` the read is the only source (context-menu Paste).
 */
export async function pasteIntoTerminal(
  terminal: Terminal,
  writeToPty: (data: string) => void,
  data?: DataTransfer | null
): Promise<PasteOutcome> {
  // Paste-request t0 for the renderer [paste-timing] stamps; 0 means off.
  const t0 = clipboardTimingOn() ? performance.now() : 0;
  if (data && data.files.length > 0) {
    const paths = await pathsForPastedFiles(Array.from(data.files));
    if (paths.length > 0) {
      const { text, refused } = quotePathsForPty(paths);
      if (refused.length > 0) showQuoteRejection(refused);
      if (text !== '') {
        writeToPty(wrapBracketedPaste(terminal, text + ' '));
        if (t0) rlog('log', `[paste-timing] renderer paste-event files +${(performance.now() - t0).toFixed(1)} ms`);
      }
      return 'files';
    }
  }
  if (data) {
    // Plain text is xterm's own paste path: it writes the clipboard string itself,
    // so writing here would double it. A markup-only copy has nothing for that
    // pipeline, and its source is the content a CLI can read.
    if (data.getData('text/plain').trim() !== '') return 'text';
    const html = data.getData('text/html').trim();
    if (html !== '') {
      writeToPty(wrapBracketedPaste(terminal, html));
      if (t0) rlog('log', `[paste-timing] renderer paste-event html +${(performance.now() - t0).toFixed(1)} ms`);
      return 'text';
    }
    // P1 fallback (docs/ui-conventions.md): the event carries no text, no
    // markup, and no file whose path resolves — exactly the shape of a copy
    // the paste event provably cannot serve: a Windows CF_HDROP-only copy, a
    // macOS NSFilenamesPboardType-only Finder copy, a Linux file-manager
    // copy whose `text/uri-list` Chromium does not hand over as `File`s.
    // Main's read below is the documented fallback for these, per platform.
  }

  const payload = await window.finevibe.clipboard.readForPaste();
  if (payload.textTruncated) showTextTruncationNotice();
  if (t0) rlog('log', `[paste-timing] renderer readForPaste +${(performance.now() - t0).toFixed(1)} ms (since paste request)`);
  // Wrapped so every main-read send stamps itself; the off path keeps the
  // original writeToPty reference.
  let outSub: { dispose(): void } | null = null;
  const send = t0
    ? (d: string) => {
        writeToPty(d);
        rlog('log', `[paste-timing] renderer pty:write sent +${(performance.now() - t0).toFixed(1)} ms`);
        if (!outSub && terminal.onWriteParsed) {
          const sub = terminal.onWriteParsed(() => {
            rlog('log', `[paste-timing] renderer first pty output +${(performance.now() - t0).toFixed(1)} ms`);
            sub.dispose();
          });
          outSub = sub;
        }
      }
    : writeToPty;
  const counts = () => {
    if (t0) rlog('log', '[paste-timing] counts clipboardRead=1 clipboardWrite=0');
  };
  const paths = payload.imagePath ? [...payload.files, payload.imagePath] : payload.files;
  // Files first, exactly as the native paste-event path above does: a file
  // manager copy leaves the file NAME as the clipboard's plain text (Explorer
  // sets FileName, Finder the display name), and that echo is a by-product —
  // the file list is the content. Preferring the text pasted `report.pdf`
  // where the same copy through a native paste event pasted its path.
  if (paths.length > 0) {
    const { text, refused } = quotePathsForPty(paths);
    if (refused.length > 0) showQuoteRejection(refused);
    if (text !== '') send(wrapBracketedPaste(terminal, text + ' '));
    counts();
    return 'files';
  }
  const text = payload.text.trim() !== '' ? payload.text : payload.html.trim();
  if (text !== '') {
    send(wrapBracketedPaste(terminal, text));
    counts();
    return 'text';
  }
  if (payload.hasContent) {
    send(CTRL_V);
    counts();
    return 'passthrough';
  }
  // A native paste event fired, so Chromium saw pasteable content; an empty
  // main-side read means flavors the app cannot enumerate — Wayland portal
  // permissions empty the readable set. The contract's answer is the CLI's
  // own paste, never a silent no-op.
  if (data) {
    send(CTRL_V);
    counts();
    return 'passthrough';
  }
  counts();
  return 'empty';
}

/**
 * Call after the terminal's element exists. Attachments pasted with ⌘V / Ctrl+V /
 * Ctrl+Shift+V — on Windows the Ctrl+V keystroke reaches this event too since
 * P1, so one handler serves all three platforms: xterm's own paste listener
 * lives on the textarea, moves text only, and consumes the keystroke, so a
 * pasted screenshot, a copied file and a markup-only copy all reach nothing.
 * Capture phase on the pane element sees the event first; a plain-text paste
 * is left to xterm, which writes it itself.
 */
export function attachImagePasteHandler(
  terminal: Terminal,
  element: HTMLElement,
  writeToPty: (data: string) => void
): void {
  element.addEventListener('paste', (e: ClipboardEvent) => {
    const data = e.clipboardData;
    if (!data) return;
    if (data.files.length === 0 && data.getData('text/plain').trim() !== '') return;
    e.preventDefault();
    void pasteIntoTerminal(terminal, writeToPty, data).catch(() => {});
  }, true);
}

/**
 * Call after the terminal's element exists. Dropping a file on a terminal types
 * its path into the PTY — the attachment shape every provider reads. `isReady`
 * keeps a dead PTY from accepting a drop (a session pane: spawned, not exited).
 */
export function attachFileDropHandler(
  terminal: Terminal,
  element: HTMLElement,
  writeToPty: (data: string) => void,
  isReady: () => boolean
): void {
  element.addEventListener('dragover', (e: DragEvent) => {
    if (!e.dataTransfer) return;
    const types = e.dataTransfer.types;
    if (!types.includes(FILE_PATH_DRAG_TYPE) && !types.includes(NATIVE_FILES_DRAG_TYPE)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    element.classList.add('drag-over');
  });
  element.addEventListener('dragleave', (e: DragEvent) => {
    const next = e.relatedTarget as Node | null;
    if (!next || !element.contains(next)) {
      element.classList.remove('drag-over');
    }
  });
  element.addEventListener('drop', (e: DragEvent) => {
    element.classList.remove('drag-over');
    // OPEN-128: suppress the browser default (navigate-to-file) even when no
    // path is extractable — the early return must not leak the default.
    e.preventDefault();
    const paths = collectDroppedPaths(e.dataTransfer);
    if (paths.length === 0) return;
    if (!isReady()) return;
    const { text, refused } = quotePathsForPty(paths);
    if (refused.length > 0) showQuoteRejection(refused);
    if (text === '') return;
    writeToPty(wrapBracketedPaste(terminal, text + ' '));
    terminal.focus();
  });
}

// Every terminal copy goes through the main process rather than
// navigator.clipboard, so every write that lands carries exactly one
// plain-text flavor (#160) — copies dropped by the budget or the
// unchanged-skip below, and failed fire-and-forget sends, land nothing.
// `source` is the caller's intent, not a mechanism: the main process
// decides what a selection-driven copy means per platform (Linux PRIMARY).
//
// P3: the write is fire-and-forget (`ipcRenderer.send` — no promise round
// trip cloning the whole selection string), a (text, source) pair that is
// byte-identical to the last one written is skipped, and a selection-driven
// copy past the ~256 Ki budget is deferred: a select-all of the scrollback
// must not serialize a multi-MB string on the renderer thread behind the
// user's next keystroke. The pair — not the text alone — is what the
// unchanged-skip compares: on Linux an explicit copy never sets PRIMARY, so
// a later selection-driven copy of the same string MUST still reach main,
// or middle-click paste loses the selection. Explicit copies are always
// sent: an invoked copy (Ctrl+C / Ctrl+Shift+C / menu) is never dropped.
const SELECTION_COPY_BUDGET_CHARS = 256 * 1024;
let lastCopied: { text: string; source: ClipboardSource } | null = null;

/** @internal Test-only: reset the unchanged-skip state (module singleton). */
export function _resetClipboardCopyStateForTesting(): void {
  lastCopied = null;
}

// TUI box pollution: a full-width TUI (pi-bolt, Claude CLI) draws box borders
// around the pane and xterm's getSelection() reproduces every line's right
// padding plus its closing border glyph verbatim, so a copy of prose comes
// back as prose + hundreds of spaces + a trailing border char. The box-drawing
// block U+2500-U+257F is stripped here; `copyText` is the single funnel for
// every clipboard copy path (Ctrl+C / Ctrl+Shift+C / context menu Copy /
// copy-on-select), so the cleanup lives at the top of that funnel.
const BOX_DRAWING_RE = /[\u2500-\u257F]/u;
const VERTICAL_BORDER_RE = /[\u2502\u2503\u2551\u250E\u250F]/u;
const TRAILING_BOX_RUN_RE = /[\s\u2500-\u257F]+$/u;
const TRAILING_WS_RE = /\s$/;
// The lookahead also refuses whitespace: a bare `\s+` backtracks to a shorter
// whitespace run, and the spec's `(?![box])` then sees a space (not a box glyph)
// and strips tree connector rows like `│   ├── src/` down to ` ├── src/`.
const LEADING_BORDER_RE = /^[\u2502\u2503\u2551\u250E\u250F]\s+(?![\s\u2500-\u257F])/u;

export function cleanTerminalSelection(raw: string): string {
  const kept: string[] = [];
  for (const rawLine of raw.replace(/\r\n?/g, '\n').split('\n')) {
    // ponytail: a line with no box glyph and no trailing whitespace is already
    // clean, so the common plain-prose line skips the classification pass
    // (measured 106 ms vs 543 ms on a 3.5 MB select-all).
    if (!BOX_DRAWING_RE.test(rawLine) && !TRAILING_WS_RE.test(rawLine)) {
      kept.push(rawLine);
      continue;
    }
    const nonWs = rawLine.replace(/\s+/gu, '');
    if (nonWs !== '' && [...nonWs].every((ch) => BOX_DRAWING_RE.test(ch))) {
      // Pure-border line: frame/separator rows (all box glyphs, at least one
      // not a vertical border) are dropped. A line of only vertical borders
      // is an empty content row inside the box: keep it as '' so paragraph
      // blank lines survive.
      if ([...nonWs].some((ch) => !VERTICAL_BORDER_RE.test(ch))) continue;
      kept.push('');
      continue;
    }
    kept.push(rawLine.replace(TRAILING_BOX_RUN_RE, '').replace(LEADING_BORDER_RE, ''));
  }
  // Trim leading/trailing empty lines of the whole result: a selection that
  // spans the box's top/bottom edges must not start or end with blank lines.
  let start = 0;
  let end = kept.length;
  while (start < end && kept[start] === '') start += 1;
  while (end > start && kept[end - 1] === '') end -= 1;
  return kept.slice(start, end).join('\n');
}

export function copyText(text: string, source: ClipboardSource = 'explicit'): void {
  // Clean BEFORE the empty check, the selection budget and the unchanged-skip:
  // the budget and the skip compare cleaned text, so an already-clean copy of
  // the same prose is still recognized as unchanged.
  text = cleanTerminalSelection(text);
  if (!text) return;
  const t0 = clipboardTimingOn() ? performance.now() : 0;
  if (source === 'selection' && text.length > SELECTION_COPY_BUDGET_CHARS) {
    if (t0) rlog('log', `[copy-timing] renderer clipboard write deferred past ${SELECTION_COPY_BUDGET_CHARS}-char budget (source=selection) counts clipboardWrite=0`);
    return;
  }
  if (lastCopied !== null && lastCopied.text === text && lastCopied.source === source) {
    if (t0) rlog('log', `[copy-timing] renderer clipboard write skipped unchanged (source=${source}) counts clipboardWrite=0`);
    return;
  }
  lastCopied = { text, source };
  try {
    window.finevibe.clipboard.write(text, source);
    if (t0) rlog('log', `[copy-timing] renderer clipboard write sent +${(performance.now() - t0).toFixed(1)} ms (source=${source}) counts clipboardWrite=1`);
  } catch (err) {
    rlog('warn', 'clipboard write failed', err);
  }
}

export function copySelection(terminal: Terminal, source?: ClipboardSource): void {
  copyText(terminal.getSelection(), source);
}

// Call after terminal.open(); the selection service doesn't fire before then.
export function attachCopyOnSelect(terminal: Terminal): void {
  terminal.onSelectionChange(() => {
    if (clipboardTimingOn()) rlog('log', '[copy-timing] renderer selection-change fired');
    if (!appState.preferences.copyOnSelect) return;
    copySelection(terminal, 'selection');
  });
}

/**
 * Call after terminal.open(). xterm's right-click handler parks the selection in
 * its hidden textarea and DOM-selects it so a native context-menu Copy can pick
 * it up, which leaves anything that later serializes that textarea free to write
 * the rich flavors that corrupt non-Latin text (#160).
 *
 * Collapse the selection rather than wiping the value: with nothing selected
 * Blink reports the copy command unavailable, and the contents stay intact for
 * xterm's IME CompositionHelper, which reads `textarea.value` back in a deferred
 * callback — clearing it would silently drop a CJK or Cyrillic candidate mid
 * composition, hitting exactly the users this fixes.
 */
export function collapseArmedTextareaOnContextMenu(terminal: Terminal): void {
  // xterm's own handler is on this element, so ours runs after the arming.
  terminal.element?.addEventListener('contextmenu', () => {
    terminal.textarea?.setSelectionRange(0, 0);
  });
}

type XtermCore = {
  _selectionService?: {
    shouldForceSelection?: (e: MouseEvent) => boolean;
  } & Record<string, unknown>;
  coreMouseService?: {
    triggerMouseEvent?: (e: { button: number; action: number; alt: boolean; shift?: boolean }) => boolean;
    __finevibeMouseGate?: boolean;
  } & Record<string, unknown>;
};

/**
 * Plain left-drag selects locally even under a TUI that grabs the mouse
 * (pi-bolt writes SGR 1000/1002/1003/1006; xterm forwards plain drags to the
 * app, so no selection ever existed and Copy opened greyed). VS Code's
 * mouseForwarding model: `shouldForceSelection` claims every plain left press
 * so xterm's mousedown gate skips forwarding and runs its own click/double/
 * triple select, and the matching left-button reports are swallowed at
 * `triggerMouseEvent` so a stray up/move from the document-level listeners
 * (bound after a forwarded right/middle down) can't leak to the app.
 * Alt+left, middle (1), hover (3) and wheel (4) stay forwarded. Right (2) stays
 * forwarded while nothing is selected; once a selection is live it is claimed so
 * the copy right-click lands locally instead of reaching the TUI (the button-2
 * clause below). The button-2 clause uses the public `terminal.hasSelection()`.
 * ponytail: touches xterm internals (_core._selectionService.shouldForceSelection, _core.coreMouseService.triggerMouseEvent), verified against @xterm/xterm 6.0.0, re-verify on upgrades.
 */
export function attachMouseForwardingGate(terminal: Terminal): void {
  // jsdom fakes and half-constructed terminals have no _core.
  // SAFETY: `_core` is xterm's runtime internal (public Terminal type omits it);
  // the shape below is the subset attachMouseForwardingGate actually touches.
  const core = (terminal as unknown as { _core?: XtermCore })._core;
  const selectionService = core?._selectionService;
  const mouseService = core?.coreMouseService;
  if (!selectionService?.shouldForceSelection || !mouseService?.triggerMouseEvent) return;
  if (mouseService.__finevibeMouseGate) return;

  const originalForceSelection = selectionService.shouldForceSelection;
  selectionService.shouldForceSelection = (e: MouseEvent) => {
    if (e.button === 0) {
      // Row 69 (owner decision): the "TUI mouse mode" preference INVERTS the
      // convention — plain-left forwards to mouse-tracking apps, local
      // selection is Shift+drag (the standard xterm chord), and on macOS
      // Option+drag selects too (the platform convention
      // macOptionClickForcesSelection cannot express in this renderer).
      // Read per press: the preference toggles live, no pane re-attach.
      if (appState.preferences.tuiMouseMode === true) {
        return e.shiftKey || (isMac && e.altKey);
      }
      if (!e.altKey) return true;
    }
    // A finished selection must survive the right-click that copies it, so the
    // press is claimed (not forwarded) whenever one is live — xterm's own
    // `SelectionService.handleMouseDown` returns early for button 2 with a
    // selection, so the drag stays intact for the context-menu/keyboard copy.
    // With no selection the original answer stands: right-click keeps forwarding
    // to the TUI (vim/pi right-click behavior unchanged).
    if (e.button === 2 && terminal.hasSelection()) return true;
    return originalForceSelection.call(selectionService, e);
  };

  const originalTrigger = mouseService.triggerMouseEvent;
  // xterm action codes: UP 0, DOWN 1, MOVE 32 (wheel reuses 0/1 with button 4).
  mouseService.triggerMouseEvent = (event) => {
    // Swallow the left-button reports only for presses that force-selection
    // CLAIMED — the claiming chord is per-mode (plain-left, or Shift/Option
    // under TUI mouse mode), so the swallow test reads the same preference.
    const localChord = appState.preferences.tuiMouseMode === true
      ? (event.shift === true || (isMac && event.alt))
      : !event.alt;
    return event.button === 0 && localChord && (event.action === 0 || event.action === 1 || event.action === 32)
      ? false
      : originalTrigger.call(mouseService, event);
  };

  mouseService.__finevibeMouseGate = true;
}

/**
 * Attaches shared key event handling to a terminal:
 * - Cmd/Ctrl+F: bubbles up to document (prevents xterm from consuming it)
 * - Ctrl+Shift+C: copies selected text to clipboard
 * - Windows Ctrl+C: copies if selection exists, otherwise passes through as SIGINT
 * - macOS Cmd+C/X/Z/A: the same contract, routed here because the Edit menu no
 *   longer claims those keys (main/menu.ts) and xterm writes nothing for a
 *   meta-only a/c/x/z. Needs `writeToPty` to deliver the bytes.
 * - Windows Ctrl+V: returns false WITHOUT preventDefault (P1) so Chromium's
 *   native paste event fires — xterm must not write the literal DC1, the
 *   paste event (attachImagePasteHandler + xterm's own paste) serves it.
 * - App accelerators: runs the shortcut dispatcher so a consumed key never
 *   reaches the PTY, while a handler that declines in the current context
 *   (Ctrl+L in a CLI terminal, Ctrl+R outside a browser tab) leaves the key
 *   to xterm as ordinary input.
 * - macOS Cmd+Left/Right: jumps to line start/end (sends Ctrl+A / Ctrl+E,
 *   like Terminal.app and iTerm2 — xterm's own `\x1b[1;9D` is ignored by CLIs).
 *
 * Pass an optional `extend` handler for terminal-specific key behavior.
 * Return false to suppress the key, undefined to fall through to default.
 */
export function attachClipboardCopyHandler(
  terminal: Terminal,
  extend?: ExtraKeyHandler,
  writeToPty?: (data: string) => void
): void {
  terminal.attachCustomKeyEventHandler((e) => {
    // Cmd/Ctrl+F: bubble to document for search
    if ((e.metaKey || e.ctrlKey) && e.key === 'f') return false;

    // Ctrl+Shift+C: copy selected text (all platforms)
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key === 'C') {
      if (e.type === 'keydown') copySelection(terminal);
      return false;
    }

    // Windows: Ctrl+C with selection → copy; without selection → SIGINT
    if (isWin && e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey && e.key === 'c') {
      // hasSelection() is a coordinate compare; getSelection() rebuilds the whole
      // string from the buffer, and this handler fires on keyup too.
      if (!terminal.hasSelection()) return true; // let xterm send \x03
      if (e.type === 'keydown') copySelection(terminal);
      return false;
    }

    // Windows: Ctrl+V → the native paste event (P1). Returning false keeps
    // xterm from writing the literal DC1 to the PTY; NOT calling
    // preventDefault lets Chromium fire the paste event, so
    // attachImagePasteHandler and xterm's paste pipeline serve the keystroke
    // — the path macOS/Linux already used. Main's clipboard read survives as
    // pasteIntoTerminal's fallback (CF_HDROP-only copies, the context menu).
    if (isWin && e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey && e.key === 'v') return false;

    // macOS (rows 92/70): the Edit menu hands Cmd+C/X/Z/A back to the
    // renderer, and xterm's mac mapping writes nothing for a meta-only a/c/x/z
    // (Keyboard.ts maps only Cmd+A to a buffer select-all), so the chords are
    // routed here. No "is a text field focused" test belongs here: xterm binds
    // this handler to its own helper textarea, so the terminal owns focus by
    // the time it runs.
    const macChord = isMac && e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey;
    // Physical key, so a Cyrillic/Greek/Arabic layout's Cmd+С/Х/А/З resolve as
    // the Latin letters the chord table is keyed by (row 92 follow-up: this read
    // `e.key`, so the chords missed on every non-Latin layout).
    const macChordKey = canonicalAlnumKey(e);
    // Cmd+C with a selection copies through main (#160) instead of Chromium's
    // native copy of the armed textarea, which adds the rich flavors that
    // corrupt non-Latin text — same reason Ctrl+Shift+C goes through main.
    if (macChord && macChordKey === 'c' && terminal.hasSelection()) {
      if (e.type === 'keydown') copySelection(terminal);
      // Stop Chromium's own edit command too: on the armed-copy path it would
      // overwrite what main just received, and the Cmd+X default would cut
      // xterm's helper textarea out from under the IME composition helper.
      e.preventDefault();
      return false;
    }
    // Without a selection Cmd+C is SIGINT; Cmd+A/X/Z become their Ctrl bytes,
    // matching what win/linux send for Ctrl+A/X/Z. Cmd+V stays untouched:
    // xterm leaves the meta-only keydown uncancelled, so Chromium fires the
    // native paste event attachImagePasteHandler and xterm's own paste
    // pipeline already serve.
    if (macChord && writeToPty) {
      const byte = MAC_CHORD_BYTES[macChordKey];
      if (byte !== undefined) {
        if (e.type === 'keydown') writeToPty(byte);
        e.preventDefault();
        return false;
      }
    }

    // App accelerators: run the dispatcher here (keydown only) so its
    // verdict decides xterm. A handler that acted consumed the key — the PTY
    // must not also get the bytes. A handler that declined (context guard)
    // leaves the event un-prevented, so xterm writes it to the PTY: readline
    // clear-screen and reverse-search work in Claude Code/Codex/Gemini/Pi
    // TUIs. keyup has no handler to run; suppress it for every registered
    // accelerator, as before.
    if (e.type === 'keydown' ? shortcutManager.matchEvent(e) : shortcutManager.matchesAnyShortcut(e)) return false;

    // macOS: Cmd+Left/Right → line start/end (after the shortcut check, so a
    // user-bound app shortcut wins). terminal.input() fires onData, which
    // every pane already forwards to its PTY.
    if (isMac && e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey
        && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      if (e.type === 'keydown') terminal.input(e.key === 'ArrowLeft' ? '\x01' : '\x05');
      e.preventDefault();
      return false;
    }

    return extend?.(e) ?? true;
  });
}

/** Registry entry for one terminal's renderer. */
interface RendererEntry {
  /** The live WebGL addon, or null when the terminal is on xterm's DOM renderer. */
  addon: WebglAddon | null;
  /**
   * Sticky once WebGL has proven unusable here (threw on load, or lost its GPU
   * context). `loadAddon` registers the addon before `activate()` throws, so a
   * retry strands a dead one on the terminal, and browsers cap live contexts.
   */
  webglUnavailable: boolean;
  /** Gave its context up to a terminal on screen; gets a new one when it is next shown. */
  parked: boolean;
}

/**
 * Every open terminal, so a renderer-affecting preference can be re-applied to
 * panes that already exist. Entries are removed by `releaseTerminalRenderer`,
 * which every pane calls before `terminal.dispose()` — xterm's `Terminal`
 * exposes no disposal event of its own (`onDispose` is on
 * `IDisposableWithEvent`, i.e. markers and decorations, not the terminal).
 */
const managedTerminals = new Map<Terminal, RendererEntry>();

/**
 * Live WebGL renderers to keep. Chromium allows 16 contexts per page and kills
 * the oldest beyond that, which `webglUnavailable` then makes permanent: every
 * terminal past the 16th cost an earlier one its fast renderer for good. Staying
 * under the limit means the hidden terminal that gives its context up is our
 * choice, and it gets a new one when it is shown again.
 */
export const MAX_WEBGL_TERMINALS = 14;

/**
 * Dispose a terminal's addon and free its GPU context. xterm's dispose only
 * drops the canvas, and an unreferenced context counts against Chromium's limit
 * until it is garbage-collected, so it is released explicitly.
 */
function dropWebgl(terminal: Terminal, entry: RendererEntry): void {
  if (!entry.addon) return;
  const canvas = terminal.element?.querySelector<HTMLCanvasElement>('.xterm-screen canvas:not(.xterm-link-layer)');
  entry.addon.dispose();
  entry.addon = null;
  // The canvas already holds a webgl2 context, so this returns it, never a new one.
  canvas?.getContext('webgl2')?.getExtension('WEBGL_lose_context')?.loseContext();
}

/** Free one context if at the cap: the longest-unshown terminal that is not on screen. */
function makeRoomForWebgl(): void {
  const live = [...managedTerminals].filter(([, entry]) => entry.addon);
  if (live.length < MAX_WEBGL_TERMINALS) return;
  // Panes are hidden by class, project shells by inline display. When every
  // holder is on screen nothing is taken away, and Chromium's own limit applies.
  const victim = live.find(([terminal]) => terminal.element?.closest('.hidden, [style*="display: none"]'));
  if (!victim) return;
  dropWebgl(...victim);
  victim[1].parked = true;
}

/**
 * Picks the renderer for one terminal from the current preferences.
 *
 * Disposing the addon is how xterm.js falls back to the DOM renderer — the same
 * mechanism used on GPU context loss, where keeping a dead texture atlas would
 * render black-box glyphs. We reuse it deliberately for `bidiTextEnabled`: the
 * WebGL renderer paints each cell independently from a glyph atlas and can
 * never reorder anything, while the DOM renderer emits one `inline-block` span
 * per style run, which the browser resolves with the Unicode bidi algorithm. So
 * the DOM renderer is the only way Hebrew/Arabic reads in the right direction
 * (xterm.js itself has no bidi support — xtermjs/xterm.js#701).
 *
 * `domRendererForced()` is the operator escape hatch (FINEVIBE_DOM_RENDERER=1) for
 * GPU/compositor glyph garbling: it pins every pane to the DOM renderer, the same
 * path bidi needs, so one check covers both.
 *
 * Idempotent, so callers can re-sync freely.
 */
function syncTerminalRenderer(terminal: Terminal, entry: RendererEntry): void {
  if (domRendererForced() || appState.preferences.bidiTextEnabled) {
    dropWebgl(terminal, entry);
    return;
  }

  if (entry.addon || entry.webglUnavailable || entry.parked) return;
  makeRoomForWebgl();
  try {
    const addon = new WebglAddon();
    terminal.loadAddon(addon);
    // Context loss stays a one-way fallback: re-creating a WebGL context on a
    // terminal whose GPU context just died is how you lose the next one too.
    addon.onContextLoss(() => {
      // Already dropped on purpose: that is not a failure.
      if (entry.addon !== addon) return;
      addon.dispose();
      entry.addon = null;
      entry.webglUnavailable = true;
    });
    entry.addon = addon;
  } catch {
    entry.webglUnavailable = true;
  }
}

/** How often streaming output may re-arm xterm's scrollbar hide timer (which runs 500 ms). */
export const SCROLLBAR_REVEAL_MS = 100;

/**
 * xterm reveals its overlay scrollbar on every scrolled line, and each reveal
 * cancels and restarts the timer that hides it again: a clearTimeout and a
 * setTimeout per line of CLI output. Once per `SCROLLBAR_REVEAL_MS` looks the
 * same, because the bar stays up for 500 ms after the last reveal. Hover and
 * drag keep working: they set their own flags, which stop the pending hide.
 * ponytail: touches xterm internals (_core._viewport._scrollableElement._reveal), verified against @xterm/xterm 6.0.0, re-verify on upgrades. A missing internal leaves xterm as it was.
 */
export function throttleScrollbarReveal(terminal: Terminal): void {
  // SAFETY: `_core` is xterm's runtime internal; every step is optional.
  const scrollable = (terminal as unknown as {
    _core?: { _viewport?: { _scrollableElement?: { _reveal?: () => void } } };
  })._core?._viewport?._scrollableElement;
  const reveal = scrollable?._reveal;
  if (!scrollable || !reveal) return;
  let last = -Infinity;
  scrollable._reveal = () => {
    const now = performance.now();
    if (now - last < SCROLLBAR_REVEAL_MS) return;
    last = now;
    reveal.call(scrollable);
  };
}

/** Call after terminal.open(). Registers the terminal and applies the preference. */
export function initTerminalRenderer(terminal: Terminal): void {
  if (!managedTerminals.has(terminal)) throttleScrollbarReveal(terminal);
  const entry = managedTerminals.get(terminal) ?? { addon: null, webglUnavailable: false, parked: false };
  managedTerminals.set(terminal, entry);
  syncTerminalRenderer(terminal, entry);
}

/**
 * Call when a terminal comes on screen: marks it the most recently shown and
 * gives it a WebGL renderer again if `makeRoomForWebgl` took it. No-op before
 * `initTerminalRenderer`.
 */
export function showTerminalRenderer(terminal: Terminal): void {
  const entry = managedTerminals.get(terminal);
  if (!entry) return;
  // Map order is the recency order.
  managedTerminals.delete(terminal);
  managedTerminals.set(terminal, entry);
  entry.parked = false;
  syncTerminalRenderer(terminal, entry);
}

/** Call before terminal.dispose() so a closed pane doesn't linger in the registry. */
export function releaseTerminalRenderer(terminal: Terminal): void {
  const entry = managedTerminals.get(terminal);
  if (entry) dropWebgl(terminal, entry);
  managedTerminals.delete(terminal);
}

/**
 * Re-applies renderer preferences to every open terminal. One call covers
 * session panes, project shells and remote panes alike, since they share this
 * registry — and it is cheap when nothing changed, because the per-terminal
 * sync early-returns on a renderer that already matches.
 */
export function syncTerminalRenderers(): void {
  for (const [terminal, entry] of managedTerminals) syncTerminalRenderer(terminal, entry);
}

/** @internal Test-only: reset all module state */
export function _resetForTesting(): void {
  managedTerminals.clear();
}
