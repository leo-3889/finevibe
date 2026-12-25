import { createModalShell, createModalButton } from './modal-shell.js';
import { bindModalDismiss } from './modal-manager.js';
import { createCustomSelect, type CustomSelectInstance } from './custom-select.js';
import type { ChromeProfile, ChromeImportProgress, ChromeImportResult } from '../../shared/types.js';
import { isLinux } from '../platform.js';
import { t } from '../i18n.js';

let cleanupFn: (() => void) | null = null;
// CI-10: the live generation's full dismiss (disposed flag + both progress
// subscriptions + onClosed). A re-open runs it; `cleanupFn` alone only tore the
// DOM wiring down.
let dismissActive: (() => void) | null = null;

// Module scope: a dismissed modal detaches its import; a re-opened modal
// must not start a second concurrent run on the same profile/partition.
let importInFlight = false;
// UI2-6: the open itself is async (the profile scan is awaited mid-build), so
// the open is single-flighted: a second click while a scan runs must not
// build the modal a second time on the cached overlay.
let openInFlight = false;

export function showChromeImportModal(onClosed?: () => void): Promise<void> {
  if (openInFlight) return Promise.resolve();
  openInFlight = true;
  return openChromeImportModal(onClosed).finally(() => { openInFlight = false; });
}

async function openChromeImportModal(onClosed?: () => void): Promise<void> {
  // CI-10: a re-open dismisses the previous generation completely — its
  // `disposed` flag, BOTH progress subscriptions and its onClosed. The old
  // `cleanupFn?.()` alone left an in-flight import subscribed to progress
  // events that kept writing into the shared (cached) overlay's detached DOM,
  // and left the caller's onClosed unfired.
  dismissActive?.();
  dismissActive = null;
  cleanupFn?.();
  cleanupFn = null;

  // P2-109: dismissal detaches an in-flight import — progress events must
  // stop writing into detached DOM, and late promise continuations must
  // not touch it either.
  let disposed = false;
  let unsubProgress: (() => void) | null = null;
  let liveUnsub: (() => void) | null = null;

  // Declared before the first await: this generation's cleanup closure reads it.
  let select: CustomSelectInstance | null = null;

  const { overlay, body, actions, titleEl } = createModalShell({
    id: 'chrome-import-overlay',
    title: t('chromeImport.title'),
  });
  body.innerHTML = '';
  actions.innerHTML = '';
  titleEl.textContent = t('chromeImport.title');

  const intro = document.createElement('div');
  intro.className = 'chrome-import-intro';
  intro.textContent = t('chromeImport.intro');
  body.appendChild(intro);

  const profileLabel = document.createElement('div');
  profileLabel.className = 'chrome-import-label';
  profileLabel.textContent = t('chromeImport.profileLabel');
  body.appendChild(profileLabel);

  const profileSlot = document.createElement('div');
  profileSlot.className = 'chrome-import-profile-slot';
  body.appendChild(profileSlot);

  const note = document.createElement('div');
  note.className = 'chrome-import-note';
  body.appendChild(note);

  const progressBox = document.createElement('div');
  progressBox.className = 'chrome-import-progress';
  progressBox.style.display = 'none';
  body.appendChild(progressBox);

  const statusLine = document.createElement('div');
  statusLine.className = 'chrome-import-status';
  progressBox.appendChild(statusLine);

  const cookiesBar = document.createElement('div');
  cookiesBar.className = 'chrome-import-bar';
  const cookiesLabel = document.createElement('span');
  cookiesLabel.className = 'chrome-import-bar-label';
  cookiesLabel.textContent = t('chromeImport.cookiesLabel');
  const cookiesCounts = document.createElement('span');
  cookiesCounts.className = 'chrome-import-bar-counts';
  cookiesCounts.textContent = '0 / 0';
  const barTrack = document.createElement('div');
  barTrack.className = 'chrome-import-bar-track';
  const barFill = document.createElement('div');
  barFill.className = 'chrome-import-bar-fill';
  barTrack.appendChild(barFill);
  cookiesBar.append(cookiesLabel, cookiesCounts, barTrack);
  cookiesBar.style.display = 'none';
  progressBox.appendChild(cookiesBar);

  const cancelBtn = createModalButton(t('chromeImport.cancel'), false);
  const importBtn = createModalButton(t('chromeImport.import'), true);
  actions.appendChild(cancelBtn);
  actions.appendChild(importBtn);

  // UI2-6: dismissal wiring and this generation's cleanup are installed
  // synchronously, BEFORE the profile scan's await — a dismissal during the
  // scan tears the listeners down immediately, and the continuations below
  // check `disposed` instead of writing into a detached modal.
  cancelBtn.addEventListener('click', close);
  const teardownDismiss = bindModalDismiss({ overlay, onClose: close });
  cleanupFn = () => {
    select?.destroy();
    teardownDismiss();
    liveUnsub?.();
    liveUnsub = null;
    // CI-10: the import's own progress subscription has to be part of the
    // teardown, so any path that drops this generation detaches the run.
    unsubProgress?.();
    unsubProgress = null;
  };
  // Hoisted `close` below: the module-level dismiss points at this generation.
  dismissActive = close;

  // Load profiles
  let profiles: ChromeProfile[] = [];
  try {
    profiles = await window.finevibe.chromeImport.listProfiles();
  } catch (err) {
    note.textContent = t('chromeImport.readFailed', { error: (err as Error).message });
  }
  if (disposed) return; // dismissed mid-scan: this generation is already torn down
  if (profiles.length === 0) {
    note.textContent = t('chromeImport.notFound');
    importBtn.disabled = true;
  } else {
    select = createCustomSelect(
      'chrome-import-profile-select',
      profiles.map((p) => ({ value: p.id, label: p.displayName })),
      profiles[0]!.id,
    );
    profileSlot.appendChild(select.element);

    note.append(
      t('chromeImport.macNoteBefore'),
      Object.assign(document.createElement('strong'), { textContent: 'Chrome Safe Storage' }),
      t('chromeImport.macNoteMiddle'),
      Object.assign(document.createElement('em'), { textContent: 'Allow' }),
      t('chromeImport.macNoteAfter'),
    );
    if (isLinux) {
      note.append(
        t('chromeImport.linuxNoteBefore'),
        Object.assign(document.createElement('code'), { textContent: 'secret-tool' }),
        t('chromeImport.linuxNoteMiddle'),
        Object.assign(document.createElement('code'), { textContent: 'libsecret-tools' }),
        t('chromeImport.linuxNoteAfter'),
        Object.assign(document.createElement('code'), { textContent: 'secret-tool' }),
        t('chromeImport.linuxNoteEnd'),
      );
    }

    importBtn.addEventListener('click', async () => {
      importBtn.disabled = true;
      cancelBtn.disabled = true;

      progressBox.style.display = 'block';
      cookiesBar.style.display = 'flex';
      statusLine.textContent = t('chromeImport.stageStarting');

      unsubProgress = window.finevibe.chromeImport.onProgress((p: ChromeImportProgress) => {
        if (p.stage === 'starting') statusLine.textContent = t('chromeImport.stageReading');
        else if (p.stage === 'copy') statusLine.textContent = t('chromeImport.stageCopying');
        else if (p.stage === 'cookies') {
          const total = p.total ?? 0;
          const done = p.done ?? 0;
          updateBar(cookiesBar, done, total);
          statusLine.textContent = t('chromeImport.stageImporting', { done, total });
        } else if (p.stage === 'done') {
          statusLine.textContent = t('chromeImport.stageDone');
        } else if (p.stage === 'error') {
          statusLine.textContent = t('chromeImport.stageError', { message: p.message || t('chromeImport.unknownError') });
        }
      });

      importInFlight = true;
      let result: ChromeImportResult | null = null;
      let runErr: Error | null = null;
      try {
        result = await window.finevibe.chromeImport.run({
          profileId: select!.getValue(),
        });
      } catch (err) {
        runErr = err as Error;
      }
      importInFlight = false;
      unsubProgress?.();
      unsubProgress = null;
      if (disposed) return; // modal dismissed mid-import: detached, no DOM writes

      if (runErr) {
        statusLine.textContent = t('chromeImport.failed', { message: runErr.message });
        cancelBtn.disabled = false;
        cancelBtn.textContent = t('chromeImport.close');
        return;
      }

      // Replace progress with summary
      progressBox.innerHTML = '';
      const summary = document.createElement('div');
      summary.className = 'chrome-import-summary';
      const lines: string[] = [t('chromeImport.summaryImported', { count: result!.cookieCount })];
      // Label matches the skip channel in decrypt.ts: Chrome 127+ on Windows
      // writes the v20 App-Bound prefix, so "v11" here was never true. The
      // result field stays `skippedV11` (stable IPC shape).
      if (result!.skippedV11 > 0) lines.push(t('chromeImport.summarySkipped', { count: result!.skippedV11 }));
      if (result!.errors.length > 0) {
        // P2-49: show the actual reasons (e.g. keychain denial), not a bare
        // error count that lets a failed import read as a success.
        const shown = result!.errors.slice(0, 3).join(' · ');
        lines.push(result!.errors.length > 3 ? `${shown} ${t('chromeImport.summaryMoreErrors', { count: result!.errors.length - 3 })}` : shown);
      }
      const warnings = result!.warnings ?? [];
      if (warnings.length > 0) {
        // P2-49: non-fatal key problems (Linux keyring diagnosis on a
        // `peanuts`-legacy success) must reach the user without
        // failing an import that delivered cookies.
        lines.push(`${t('chromeImport.summaryWarning', { message: warnings.slice(0, 2).join(' · ') })}${warnings.length > 2 ? ` ${t('chromeImport.summaryMoreWarnings', { count: warnings.length - 2 })}` : ''}`);
      }
      summary.textContent = lines.join(' · ');
      progressBox.appendChild(summary);

      importBtn.style.display = 'none';
      cancelBtn.disabled = false;
      cancelBtn.textContent = t('chromeImport.done');
    });
  }

  function close() {
    disposed = true;
    // P2-109: detach the in-flight import now — no cancel channel exists in
    // main, so dismissal stops all renderer writes for this run immediately.
    unsubProgress?.();
    unsubProgress = null;
    overlay.style.display = 'none';
    cleanupFn?.();
    cleanupFn = null;
    // CI-10: only clear the module pointer while it is still ours — a close
    // that races a re-open must not unregister the newer generation.
    if (dismissActive === close) dismissActive = null;
    onClosed?.();
  }

  // P2-109: re-open while a detached import is still running — offer live
  // progress of that run, not a second concurrent import.
  if (importInFlight) {
    importBtn.disabled = true;
    note.textContent = t('chromeImport.alreadyRunning');
    progressBox.style.display = 'block';
    statusLine.textContent = t('chromeImport.importRunning');
    liveUnsub = window.finevibe.chromeImport.onProgress((p: ChromeImportProgress) => {
      if (p.stage === 'cookies') {
        cookiesBar.style.display = 'flex';
        updateBar(cookiesBar, p.done ?? 0, p.total ?? 0);
        statusLine.textContent = t('chromeImport.stageImporting', { done: p.done ?? 0, total: p.total ?? 0 });
      } else if (p.stage === 'done' || p.stage === 'error') {
        liveUnsub?.();
        liveUnsub = null;
        importBtn.disabled = false;
        statusLine.textContent = p.stage === 'done' ? t('chromeImport.previousFinished') : t('chromeImport.stageError', { message: p.message || t('chromeImport.unknownError') });
      }
    });
  }

  overlay.style.display = 'flex';
}

function updateBar(bar: HTMLElement, done: number, total: number): void {
  const counts = bar.querySelector('.chrome-import-bar-counts');
  if (counts) counts.textContent = `${done} / ${total}`;
  const fill = bar.querySelector<HTMLElement>('.chrome-import-bar-fill');
  if (fill) fill.style.width = total > 0 ? `${Math.min(100, (done / total) * 100)}%` : '0%';
}
