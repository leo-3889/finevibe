// Share dialog — host-side UI for sharing a session via P2P.

import type { ShareMode } from '../../shared/sharing-types.js';
import { shareSession, acceptShareAnswer, endShare } from '../sharing/share-manager.js';
import { isSharing, isConnected } from '../sharing/peer-host.js';
import { generateShareKey } from '../sharing/share-crypto.js';
import { isWin, isMac } from '../platform.js';
import { bindModalDismiss } from './modal-manager.js';
import { t } from '../i18n.js';

// A share that dies at ICE ('failed') carries no actionable error text, and on
// Windows/macOS the usual cause is an OS network gate the user answered wrong:
// Chromium's first RTCPeerConnection triggers a Defender Firewall inbound-allow
// prompt (electron#23756), and macOS 15+ gates local-network access behind a
// TCC prompt (Apple TN3179). Cancel/Don't Allow makes joins fail silently, so
// show the recovery step for the running OS. Computed at call time so a
// language switch is picked up without a restart.
function platformGateHint(): string {
  if (isWin) return t('shareDialog.firewallHint');
  if (isMac) return t('shareDialog.macNetworkHint');
  return '';
}

let activeOverlay: HTMLElement | null = null;
let activeDismiss: (() => void) | null = null;
let pendingShareSessionId: string | null = null;

export function showShareDialog(sessionId: string): void {
  closeShareDialog();

  const overlay = document.createElement('div');
  overlay.className = 'share-overlay';
  activeOverlay = overlay;

  const dialog = document.createElement('div');
  dialog.className = 'share-dialog';

  let selectedMode: ShareMode = 'readonly';

  // Title
  const title = document.createElement('h3');
  title.textContent = t('shareDialog.title');
  dialog.appendChild(title);

  // ── Phase 1: Permission + Disclaimers ──

  const phase1 = document.createElement('div');
  phase1.className = 'share-phase';

  const notice = document.createElement('div');
  notice.className = 'share-notice';
  notice.textContent = t('shareDialog.scrollbackNotice');
  phase1.appendChild(notice);

  const rwWarning = document.createElement('div');
  rwWarning.className = 'share-notice hidden';
  rwWarning.textContent = t('shareDialog.rwWarning');
  phase1.appendChild(rwWarning);

  const modeSection = document.createElement('div');
  modeSection.className = 'share-section';

  const modeLabel = document.createElement('div');
  modeLabel.className = 'share-label';
  modeLabel.textContent = t('shareDialog.accessLevel');
  modeSection.appendChild(modeLabel);

  const modeGroup = document.createElement('div');
  modeGroup.className = 'share-radio-group';

  const readonlyRadio = createRadio('share-mode', 'readonly', t('shareDialog.modeReadonly'), true);
  const readwriteRadio = createRadio('share-mode', 'readwrite', t('shareDialog.modeReadwrite'), false);
  modeGroup.appendChild(readonlyRadio);
  modeGroup.appendChild(readwriteRadio);
  modeSection.appendChild(modeGroup);

  modeGroup.addEventListener('change', (e) => {
    const value = (e.target as HTMLInputElement).value as ShareMode;
    selectedMode = value;
    rwWarning.classList.toggle('hidden', value !== 'readwrite');
  });

  phase1.appendChild(modeSection);
  dialog.appendChild(phase1);

  // ── Phase 2: Share key + Codes ──

  const phase2 = document.createElement('div');
  phase2.className = 'share-phase hidden';

  const pinSection = document.createElement('div');
  pinSection.className = 'share-section';

  const pinLabel = document.createElement('div');
  pinLabel.className = 'share-label';
  pinLabel.textContent = t('shareDialog.pinLabel');

  const pinInput = document.createElement('input');
  pinInput.className = 'share-pin-input';
  pinInput.value = generateShareKey();
  pinInput.readOnly = true;
  pinSection.appendChild(pinLabel);
  pinSection.appendChild(pinInput);
  const copyKeyBtn = document.createElement('button');
  copyKeyBtn.className = 'btn-secondary share-btn';
  copyKeyBtn.textContent = t('shareDialog.copyKey');
  copyKeyBtn.addEventListener('click', () => {
    navigator.clipboard.writeText(pinInput.value);
    copyKeyBtn.textContent = t('shareDialog.copied');
    setTimeout(() => { copyKeyBtn.textContent = t('shareDialog.copyKey'); }, 1500);
  });
  pinSection.appendChild(copyKeyBtn);
  phase2.appendChild(pinSection);

  // Offer code (hidden until generated)
  const offerSection = document.createElement('div');
  offerSection.className = 'share-section hidden';

  const offerLabel = document.createElement('div');
  offerLabel.className = 'share-label';
  offerLabel.textContent = t('shareDialog.offerLabel');
  offerSection.appendChild(offerLabel);

  const offerTextarea = document.createElement('textarea');
  offerTextarea.className = 'share-code';
  offerTextarea.readOnly = true;
  offerTextarea.rows = 3;
  offerSection.appendChild(offerTextarea);

  const copyOfferBtn = document.createElement('button');
  copyOfferBtn.className = 'btn-secondary share-btn';
  copyOfferBtn.textContent = t('shareDialog.copyCode');
  copyOfferBtn.addEventListener('click', () => {
    navigator.clipboard.writeText(offerTextarea.value);
    copyOfferBtn.textContent = t('shareDialog.copied');
    setTimeout(() => { copyOfferBtn.textContent = t('shareDialog.copyCode'); }, 1500);
  });
  offerSection.appendChild(copyOfferBtn);
  phase2.appendChild(offerSection);

  // Answer code (hidden until offer generated)
  const answerSection = document.createElement('div');
  answerSection.className = 'share-section hidden';

  const answerLabel = document.createElement('div');
  answerLabel.className = 'share-label';
  answerLabel.textContent = t('shareDialog.answerLabel');
  answerSection.appendChild(answerLabel);

  const answerTextarea = document.createElement('textarea');
  answerTextarea.className = 'share-code';
  answerTextarea.rows = 3;
  answerTextarea.placeholder = t('shareDialog.answerPlaceholder');
  answerSection.appendChild(answerTextarea);
  phase2.appendChild(answerSection);

  dialog.appendChild(phase2);

  // Status area
  const statusEl = document.createElement('div');
  statusEl.className = 'share-status';
  dialog.appendChild(statusEl);

  // ── Action buttons (always at bottom) ──

  const actions = document.createElement('div');
  actions.className = 'share-actions';

  const closeBtn = document.createElement('button');
  closeBtn.className = 'btn-secondary share-btn';
  closeBtn.textContent = t('shareDialog.cancel');
  closeBtn.addEventListener('click', closeShareDialog);

  const backBtn = document.createElement('button');
  backBtn.className = 'btn-secondary share-btn hidden';
  backBtn.textContent = t('shareDialog.back');

  const nextBtn = document.createElement('button');
  nextBtn.className = 'btn-primary share-btn';
  nextBtn.textContent = t('shareDialog.next');

  const startBtn = document.createElement('button');
  startBtn.className = 'btn-primary share-btn hidden';
  startBtn.textContent = t('shareDialog.startSharing');

  const connectBtn = document.createElement('button');
  connectBtn.className = 'btn-primary share-btn hidden';
  connectBtn.textContent = t('shareDialog.connect');
  connectBtn.disabled = true;

  actions.appendChild(closeBtn);
  actions.appendChild(backBtn);
  actions.appendChild(nextBtn);
  actions.appendChild(startBtn);
  actions.appendChild(connectBtn);
  dialog.appendChild(actions);

  overlay.appendChild(dialog);
  document.body.appendChild(overlay);

  // ── Phase navigation ──

  nextBtn.addEventListener('click', () => {
    phase1.classList.add('hidden');
    phase2.classList.remove('hidden');
    nextBtn.classList.add('hidden');
    backBtn.classList.remove('hidden');
    startBtn.classList.remove('hidden');
    pinInput.focus();
  });

  backBtn.addEventListener('click', () => {
    phase2.classList.add('hidden');
    phase1.classList.remove('hidden');
    backBtn.classList.add('hidden');
    startBtn.classList.add('hidden');
    nextBtn.classList.remove('hidden');
    statusEl.textContent = '';
  });

  // Enable Connect only when answer code is entered
  answerTextarea.addEventListener('input', () => {
    connectBtn.disabled = !answerTextarea.value.trim();
  });

  // Connect handler (registered once, guarded by disabled state)
  connectBtn.addEventListener('click', async () => {
    const answer = answerTextarea.value.trim();
    if (!answer) return;
    try {
      await acceptShareAnswer(sessionId, answer);
      connectBtn.disabled = true;
      connectBtn.textContent = t('shareDialog.connecting');
      answerTextarea.readOnly = true;
      statusEl.textContent = t('shareDialog.establishing');
    } catch (err) {
      statusEl.textContent = err instanceof Error ? err.message : t('shareDialog.invalidResponseCode');
    }
  });

  // ── Handle Escape + overlay background click (capture-phase ESC) ──

  activeDismiss = bindModalDismiss({ overlay, onClose: closeShareDialog });

  // ── Start sharing flow ──

  startBtn.addEventListener('click', async () => {
    const pin = pinInput.value;

    startBtn.disabled = true;
    startBtn.textContent = t('shareDialog.generatingButton');
    statusEl.textContent = t('shareDialog.generatingStatus');

    pendingShareSessionId = sessionId;

    try {
      const { offer, handle } = await shareSession(sessionId, selectedMode, pin);

      pinInput.readOnly = true;
      pinLabel.textContent = t('shareDialog.pinLabelReady');
      offerTextarea.value = offer;
      offerSection.classList.remove('hidden');
      answerSection.classList.remove('hidden');
      startBtn.classList.add('hidden');
      backBtn.classList.add('hidden');
      connectBtn.classList.remove('hidden');
      statusEl.textContent = t('shareDialog.waitingForPeer');

      handle.onConnected(() => {
        closeShareDialog();
      });

      handle.onAuthFailed((reason: string) => {
        statusEl.textContent = t('shareDialog.authFailed', { reason });
        connectBtn.disabled = false;
        connectBtn.textContent = t('shareDialog.connect');
        answerTextarea.value = '';
        answerTextarea.readOnly = false;
      });

      // peer-host treats ICE 'failed' as terminal and tears the peer down,
      // which surfaces here as a disconnect. The dialog is only open during
      // the handshake (onConnected closes it), so every disconnect it sees is
      // a connection that did not make it — replace the stale waiting text and
      // point at the OS gate that most often causes it.
      let gateHintShown = false;
      handle.onDisconnected(() => {
        if (activeOverlay !== overlay || gateHintShown) return;
        gateHintShown = true;
        statusEl.textContent = t('shareDialog.connectionFailed');
        const gateHint = platformGateHint();
        if (!gateHint) return;
        const hint = document.createElement('div');
        hint.className = 'share-notice';
        hint.textContent = gateHint;
        statusEl.appendChild(hint);
      });
    } catch (err) {
      if (pendingShareSessionId && isSharing(pendingShareSessionId)) {
        endShare(pendingShareSessionId);
      }
      pendingShareSessionId = null;
      statusEl.textContent = `${t('shareDialog.errorPrefix')}: ${err instanceof Error ? err.message : t('shareDialog.unknownError')}`;
      startBtn.disabled = false;
      startBtn.textContent = t('shareDialog.startSharing');
    }
  });
}

export function closeShareDialog(): void {
  if (activeDismiss) {
    activeDismiss();
    activeDismiss = null;
  }
  if (activeOverlay) {
    activeOverlay.remove();
    activeOverlay = null;
  }
  if (pendingShareSessionId && isSharing(pendingShareSessionId) && !isConnected(pendingShareSessionId)) {
    endShare(pendingShareSessionId);
  }
  pendingShareSessionId = null;
}

function createRadio(name: string, value: string, labelText: string, checked: boolean): HTMLElement {
  const wrapper = document.createElement('label');
  wrapper.className = 'share-radio-label';
  const input = document.createElement('input');
  input.type = 'radio';
  input.name = name;
  input.value = value;
  input.checked = checked;
  const span = document.createElement('span');
  span.textContent = labelText;
  wrapper.appendChild(input);
  wrapper.appendChild(span);
  return wrapper;
}
