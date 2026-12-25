// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

// OPEN-251: the dialog's tests fake the host and the host's tests have no
// dialog, so neither saw the dialog end the share it had just connected. This
// one runs the real dialog, share-manager and host; only WebRTC is fake.

vi.mock('../state.js', () => ({ appState: { on: vi.fn() } }));
vi.mock('./remote-terminal-pane.js', () => ({}));
vi.mock('./terminal-pane.js', () => ({
  getTerminalInstance: () => ({ terminal: { cols: 80, rows: 24, loadAddon: vi.fn() }, sessionId: 'name' }),
}));
vi.mock('@xterm/addon-serialize', () => ({
  SerializeAddon: class { serialize() { return 'scrollback'; } dispose() {} },
}));
const sent = vi.hoisted(() => [] as { type: string }[]);
vi.mock('../sharing/webrtc-utils.js', () => ({
  ICE_CONFIG: {},
  sendMessage: (_dc: unknown, msg: { type: string }) => { sent.push(msg); },
  waitForIceGathering: async () => {},
  encodeConnectionCode: async () => 'offer',
  decodeConnectionCode: async () => ({ type: 'answer', sdp: 'v=0' }),
}));
vi.mock('../sharing/share-crypto.js', () => ({
  generateShareKey: () => '0123456789abcdef0123456789abcdef',
  validateShareKey: () => null,
  generateChallenge: () => new Uint8Array(32),
  computeChallengeResponse: async () => 'ok',
  bytesToHex: () => 'ff',
}));

import { showShareDialog } from './share-dialog.js';
import { _resetForTesting, isConnected, isSharing } from '../sharing/peer-host.js';

let dc: { onopen?: () => void; onmessage?: (e: { data: string }) => void; close: () => void; readyState: string; bufferedAmount: number };

beforeEach(() => {
  _resetForTesting();
  sent.length = 0;
  document.body.innerHTML = '';
  vi.stubGlobal('RTCPeerConnection', class {
    createDataChannel() { dc = { close() {}, readyState: 'open', bufferedAmount: 0 }; return dc; }
    createOffer = async () => ({});
    setLocalDescription = async () => {};
    close() {}
  });
});

describe('sharing through the real dialog and host', () => {
  it('keeps the share alive when the guest connects and the dialog closes itself', async () => {
    showShareDialog('s1');
    const buttons = [...document.querySelectorAll<HTMLButtonElement>('.share-actions button')];
    buttons[2].click(); // next
    buttons[3].click(); // start sharing
    await vi.waitFor(() => expect(document.querySelector<HTMLTextAreaElement>('.share-code')!.value).toBe('offer'));

    dc.onopen!();
    dc.onmessage!({ data: JSON.stringify({ type: 'auth-response', response: 'ok' }) });
    await vi.waitFor(() => expect(document.querySelector('.share-overlay')).toBeNull());

    expect(isSharing('s1')).toBe(true);
    expect(isConnected('s1')).toBe(true);
    expect(sent.map((m) => m.type)).toEqual(['auth-challenge', 'auth-result', 'init']);
    _resetForTesting();
  });
});
