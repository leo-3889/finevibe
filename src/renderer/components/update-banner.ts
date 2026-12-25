import { onLocaleChange, t } from '../i18n.js';

export function initUpdateBanner(): void {
  const mainArea = document.getElementById('main-area');
  if (!mainArea) return;

  const banner = document.createElement('div');
  banner.id = 'update-banner';
  banner.className = 'hidden';
  mainArea.prepend(banner);

  const messageSpan = document.createElement('span');
  messageSpan.className = 'update-banner-message';
  banner.appendChild(messageSpan);

  const actionBtn = document.createElement('button');
  actionBtn.className = 'update-banner-btn hidden';
  banner.appendChild(actionBtn);

  // OPEN-64: one banner, one auto-hide timer; a newer message must not be
  // hidden by the timer of an older one.
  let hideTimer: ReturnType<typeof setTimeout> | undefined;
  // Text is passed as thunks so a locale switch re-translates what is showing.
  let translate: (() => void) | undefined;
  onLocaleChange(() => translate?.());
  function show(msg: () => string, btn?: { label: () => string; action: () => void }, autoHideMs?: number): void {
    clearTimeout(hideTimer);
    hideTimer = undefined;
    translate = () => {
      messageSpan.textContent = msg();
      if (btn) actionBtn.textContent = btn.label();
    };
    translate();
    banner.classList.remove('hidden');

    if (btn) {
      actionBtn.onclick = btn.action;
      actionBtn.classList.remove('hidden');
    } else {
      actionBtn.classList.add('hidden');
    }

    if (autoHideMs) {
      hideTimer = setTimeout(() => banner.classList.add('hidden'), autoHideMs);
    }
  }

  let latestVersion = '';
  // C4S-05: a mid-download `update:error` must surface — without this the
  // banner sits on the last "Downloading… 42%" forever.
  let downloading = false;
  // OPEN-218: a progress event can trail the download's end. Once it failed or
  // finished, only a new `update:available` may show progress again; otherwise
  // the late event replaces the final message with a bar that never moves.
  let settled = false;

  window.finevibe.update.onAvailable((info) => {
    latestVersion = info.version;
    downloading = true;
    settled = false;
    show(() => t('update.downloading', { version: info.version }));
  });

  window.finevibe.update.onDownloadProgress((info) => {
    if (settled) return;
    // A renderer reloaded mid-download never saw `available`; the error path
    // still has to know that a download is in flight.
    downloading = true;
    const version = latestVersion;
    show(() => version
      ? t('update.progress', { version, percent: info.percent })
      : t('update.progressUnknownVersion', { percent: info.percent }));
  });

  // From the Restart click until the app quits or the installer fails to start.
  let installing = false;
  const restartButton = {
    label: () => t('update.restart'),
    action: () => {
      installing = true;
      window.finevibe.update.install().catch(installFailed);
    },
  };
  function installFailed(): void {
    if (!installing) return;
    installing = false;
    show(() => t('update.installFailed'), restartButton);
  }

  window.finevibe.update.onDownloaded((info) => {
    downloading = false;
    settled = true;
    show(() => t('update.ready', { version: info.version }), restartButton);
  });

  window.finevibe.update.onError(() => {
    // Check failures stay silent (the About pane reports them); a failure
    // DURING a download replaces the stalled progress banner, then clears.
    if (installing) { installFailed(); return; }
    if (!downloading) return;
    downloading = false;
    settled = true;
    latestVersion = '';
    show(() => t('update.downloadFailed'), undefined, 5000);
  });
}
