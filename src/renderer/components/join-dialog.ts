// Join dialog — guest-side UI for joining a shared P2P session.

import { joinRemoteSession } from '../sharing/share-manager.js';
import { appState } from '../state.js';
import { DecryptionError, validateShareKey } from '../sharing/share-crypto.js';
import { bindModalDismiss } from './modal-manager.js';
import { t } from '../i18n.js';

let activeOverlay: HTMLElement | null = null;
let activeDismiss: (() => void) | null = null;

export function showJoinDialog(): void {
  closeJoinDialog();

  const project = appState.activeProject;
  if (!project) return;

  const overlay = document.createElement('div');
  overlay.className = 'share-overlay';
  activeOverlay = overlay;

  const dialog = document.createElement('div');
  dialog.className = 'share-dialog';

  // Title
  const title = document.createElement('h3');
  title.textContent = t('joinDialog.title');
  dialog.appendChild(title);

  // Offer input section (share key + code paste together)
  const offerSection = document.createElement('div');
  offerSection.className = 'share-section';

  const pinLabel = document.createElement('div');
  pinLabel.className = 'share-label';
  pinLabel.textContent = t('joinDialog.pinLabel');
  offerSection.appendChild(pinLabel);

  const pinInput = document.createElement('input');
  pinInput.className = 'share-pin-input';
  pinInput.autocomplete = 'off';
  pinInput.placeholder = t('joinDialog.pinPlaceholder');
  offerSection.appendChild(pinInput);

  const offerLabel = document.createElement('div');
  offerLabel.className = 'share-label share-label-spaced';
  offerLabel.textContent = t('joinDialog.offerLabel');
  offerSection.appendChild(offerLabel);

  const offerTextarea = document.createElement('textarea');
  offerTextarea.className = 'share-code';
  offerTextarea.rows = 3;
  offerTextarea.placeholder = t('joinDialog.offerPlaceholder');
  offerSection.appendChild(offerTextarea);
  dialog.appendChild(offerSection);

  // Status area
  const statusEl = document.createElement('div');
  statusEl.className = 'share-status';
  dialog.appendChild(statusEl);

  // Answer section (hidden initially)
  const answerSection = document.createElement('div');
  answerSection.className = 'share-section hidden';

  const answerLabel = document.createElement('div');
  answerLabel.className = 'share-label';
  answerLabel.textContent = t('joinDialog.answerLabel');
  answerSection.appendChild(answerLabel);

  const answerTextarea = document.createElement('textarea');
  answerTextarea.className = 'share-code';
  answerTextarea.readOnly = true;
  answerTextarea.rows = 3;
  answerSection.appendChild(answerTextarea);

  const copyAnswerBtn = document.createElement('button');
  copyAnswerBtn.className = 'btn-secondary share-btn';
  copyAnswerBtn.textContent = t('joinDialog.copyResponse');
  copyAnswerBtn.addEventListener('click', () => {
    navigator.clipboard.writeText(answerTextarea.value);
    copyAnswerBtn.textContent = t('joinDialog.copied');
    setTimeout(() => { copyAnswerBtn.textContent = t('joinDialog.copyResponse'); }, 1500);
  });
  answerSection.appendChild(copyAnswerBtn);
  dialog.appendChild(answerSection);

  // Action buttons
  const actions = document.createElement('div');
  actions.className = 'share-actions';

  const joinBtn = document.createElement('button');
  joinBtn.className = 'btn-primary share-btn';
  joinBtn.textContent = t('joinDialog.join');

  const closeBtn = document.createElement('button');
  closeBtn.className = 'btn-secondary share-btn';
  closeBtn.textContent = t('joinDialog.cancel');
  closeBtn.addEventListener('click', closeJoinDialog);

  actions.appendChild(closeBtn);
  actions.appendChild(joinBtn);
  dialog.appendChild(actions);

  overlay.appendChild(dialog);
  document.body.appendChild(overlay);

  // ESC + overlay background click close the dialog (capture-phase ESC so it
  // works over a focused terminal and never leaks to the PTY).
  activeDismiss = bindModalDismiss({ overlay, onClose: closeJoinDialog });

  // Join flow
  joinBtn.addEventListener('click', async () => {
    const pin = pinInput.value.trim();
    const pinError = validateShareKey(pin);
    if (pinError) {
      statusEl.textContent = pinError;
      return;
    }
    const offer = offerTextarea.value.trim();
    if (!offer) {
      statusEl.textContent = t('joinDialog.needOffer');
      return;
    }

    joinBtn.disabled = true;
    joinBtn.textContent = t('joinDialog.connecting');
    statusEl.textContent = t('joinDialog.generating');
    offerTextarea.readOnly = true;
    pinInput.readOnly = true;

    try {
      const { answer } = await joinRemoteSession(project.id, offer, pin, closeJoinDialog, (reason, detail) => {
        // C5R-03: the host rejected our answer (wrong PIN on their side)
        // or ended the share mid-wait. Mirror the host twin in
        // share-dialog: note it in the status line and restore controls
        // so the user can close (a retry needs a fresh code from the host).
        statusEl.textContent = reason === 'auth-failed'
          ? `${t('joinDialog.authFailed')}${detail ? `: ${detail}` : ''}`
          : t('joinDialog.shareEnded');
        joinBtn.disabled = false;
        joinBtn.textContent = t('joinDialog.join');
        closeBtn.textContent = t('joinDialog.close');
        offerTextarea.readOnly = false;
        pinInput.readOnly = false;
      });

      answerTextarea.value = answer;
      answerSection.classList.remove('hidden');
      statusEl.textContent = t('joinDialog.sendResponse');

      closeBtn.textContent = t('joinDialog.close');
    } catch (err) {
      if (err instanceof DecryptionError) {
        statusEl.textContent = t('joinDialog.decryptError');
      } else {
        statusEl.textContent = `${t('joinDialog.errorPrefix')}: ${err instanceof Error ? err.message : t('joinDialog.invalidCode')}`;
      }
      joinBtn.disabled = false;
      joinBtn.textContent = t('joinDialog.join');
      offerTextarea.readOnly = false;
      pinInput.readOnly = false;
    }
  });
}

export function closeJoinDialog(): void {
  if (activeDismiss) {
    activeDismiss();
    activeDismiss = null;
  }
  if (activeOverlay) {
    activeOverlay.remove();
    activeOverlay = null;
  }
}
